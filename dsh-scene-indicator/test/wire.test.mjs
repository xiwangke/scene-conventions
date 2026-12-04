/**
 * dsh-scene-indicator 接线模拟测试（v0.9 会话锁模型）：用宿主安装里真实的
 * cordis / dsh-scope / dsh-system-prompt 库，模拟「插件 apply → agent/created →
 * 组装」链路，验证各上下文段注册与内容。不依赖真实宿主进程。
 *
 * 运行：ELECTRON_RUN_AS_NODE=1 "<DSH 可执行文件>" test/wire.test.mjs
 * 需要 DSH_SCENE_ASAR 或 DSH_INSTALL_DIR 定位宿主 @deepseek-ai 目录。
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const REAL_HOME = process.env.DSH_HOME;
const HOME = mkdtempSync(join(tmpdir(), 'dsh-scene-home-'));
process.env.DSH_HOME = HOME;

const ASAR = (process.env.DSH_SCENE_ASAR
  || (process.env.DSH_INSTALL_DIR ? join(process.env.DSH_INSTALL_DIR, '..') : ''))
  .replace(/\\/g, '/');
if (!ASAR) {
  console.error('❌ 找不到宿主的 @deepseek-ai 目录：请设置 DSH_SCENE_ASAR，或在 DSH 会话里运行（带 DSH_INSTALL_DIR）。');
  process.exit(1);
}
const { Context } = await import('file:///' + ASAR + '/cordis/lib/index.js');
const { createScope, scopeOf } = await import('file:///' + ASAR + '/dsh-scope/lib/index.js');
const { default: SystemPrompt } = await import('file:///' + ASAR + '/dsh-system-prompt/lib/index.js');
const plugin = await import(new URL('../index.js', import.meta.url).href);

let pass = 0;
let fail = 0;
function ok(cond, label) {
  if (cond) { pass++; console.log('PASS ' + label); }
  else { fail++; console.log('FAIL ' + label); }
}

// ---- 夹具 ----
const FIXTURE = mkdtempSync(join(tmpdir(), 'dsh-scene-wire-'));
mkdirSync(join(FIXTURE, 'scenes'), { recursive: true });
mkdirSync(join(FIXTURE, '会话'), { recursive: true });
mkdirSync(join(FIXTURE, '做饭'), { recursive: true });
writeFileSync(join(FIXTURE, 'scenes', '做饭.md'),
  '> 状态文件：做饭/状态.md\n\n## 触发\n- **关键词**：番茄炒蛋、火候\n\n## 回答方式\n给克数和火候。', 'utf8');
writeFileSync(join(FIXTURE, 'scenes', '报税.md'),
  '## 触发\n- **关键词**：报税、个税\n\n## 回答方式\n按年度申报口径。', 'utf8');
writeFileSync(join(FIXTURE, 'scenes', '_通用.md'),
  '## 触发\n- 兜底场景\n\n## 回答方式\n按 AGENTS.md 直接答。', 'utf8');
// 状态文件：骨架 + 12 条流水（>10，供自动归档验证）
const journal = ['# 做饭场景状态', '## 骨架段（常驻）', '目标：测试', '', '## 最近操作对象'];
for (let i = 12; i >= 1; i--) journal.push(`- 2026-12-02 10:0${i % 10} 第${i}条`);
writeFileSync(join(FIXTURE, '做饭', '状态.md'), journal.join('\n'), 'utf8');

function sectionOf(assembly, name) {
  return (assembly?.contexts ?? []).find((c) => c.name === name);
}
function makeAgent(root, label, sessionId) {
  const { ctx: scopedCtx } = createScope(root, { label });
  const fakeAgent = { ctx: scopedCtx, session: { id: sessionId } };
  root.emit('agent/created', { agent: fakeAgent, source: 'startup' });
  return fakeAgent;
}
async function assemble(root, agent) {
  return root.systemPrompt.assemble({ scope: scopeOf(agent.ctx), agent });
}
function lockPath(id) {
  return join(FIXTURE, '会话', id + '.md');
}
const lockText = (scene) => ['- 场景：' + scene, '- 依据：测试', '- 时间：2026-12-02 10:00'].join('\n');

// ================= 场景 A：未判定 → 写锁 → 锁出现重算一次并锁定 =================
{
  console.log('--- 场景 A：会话锁（无锁 → 有锁） ---');
  const root = new Context();
  await root.plugin((ctx) => ctx.provide('workingDirectory', { get: () => FIXTURE }));
  await root.plugin(SystemPrompt, {});
  const disposePlugin = plugin.apply(root);

  const agent = makeAgent(root, 'agent-a', 'sess-a');
  let assembly = await assemble(root, agent);
  let sec = sectionOf(assembly, 'scene:current');
  ok(sec !== undefined && sec.text.includes('尚未判定'), 'A: 无锁 → 未判定快照');
  ok(sec && !sec.text.includes('给克数和火候'), 'A: 未判定不注入场景文件');
  ok(sec && sec.text.includes('会话/sess-a.md'), 'A: 未判定含会话文件路径');

  // 模型首条判定后写锁 → 同 agent 下一步准入重算一次并锁定
  writeFileSync(lockPath('sess-a'), lockText('做饭'), 'utf8');
  assembly = await assemble(root, agent);
  sec = sectionOf(assembly, 'scene:current');
  ok(sec !== undefined && sec.text.includes('本会话锁定场景：做饭'), 'A: 锁出现 → 重算锁定快照');
  ok(sec && sec.text.includes('给克数和火候') && sec.text.includes('做饭/状态.md'), 'A: 锁定快照含场景文件+状态文件');

  // 锁内容不变 → 后续准入返回相同文本（零追加）；锁改场景 → 重算（纠错路径）
  writeFileSync(lockPath('sess-a'), lockText('做饭'), 'utf8');
  const afterSame = sectionOf(await assemble(root, agent), 'scene:current')?.text;
  ok(afterSame === sec.text, 'A: 锁内容不变时同 agent 返回缓存文本');
  writeFileSync(lockPath('sess-a'), lockText('报税'), 'utf8');
  const afterChanged = sectionOf(await assemble(root, agent), 'scene:current')?.text;
  ok(afterChanged !== undefined && afterChanged !== sec.text && afterChanged.includes('锁定场景：报税'),
    'A: 锁改场景 → 重算新快照（纠错路径）');

  // 首条注入时流水自动归档：12 条 → 11 条，最旧一条进归档
  const stateText = readFileSync(join(FIXTURE, '做饭', '状态.md'), 'utf8');
  const entries = (stateText.match(/^- /gm) || []).length;
  ok(entries === 11, 'A: 流水 12→11（插件挪走最旧一条）');
  const archive = readFileSync(join(FIXTURE, '做饭', '归档-' + plugin.formatBeijing().slice(0, 10) + '.md'), 'utf8');
  ok(archive.includes('第1条'), 'A: 最旧一条（第1条）进了归档文件');

  disposePlugin();
  const afterDispose = await assemble(root, agent);
  ok(sectionOf(afterDispose, 'scene:current') === undefined, 'A: 插件卸载后 scene:current 消失');
}

// ================= 场景 B：workingDirectory 晚到（回归） =================
{
  console.log('--- 场景 B：workingDirectory 晚到 ---');
  const root = new Context();
  await root.plugin(SystemPrompt, {});
  const disposePlugin = plugin.apply(root);
  const agent = makeAgent(root, 'agent-b', 'sess-b');
  await root.plugin((ctx) => ctx.provide('workingDirectory', { get: () => FIXTURE }));
  writeFileSync(lockPath('sess-b'), lockText('做饭'), 'utf8');
  const sec = sectionOf(await assemble(root, agent), 'scene:current');
  ok(sec !== undefined && sec.text.includes('本会话锁定场景：做饭'), 'B: 晚到服务仍可锁定注入');
  disposePlugin();
}

// ================= 场景 C：无机制文件 → 空文本不注入 =================
{
  console.log('--- 场景 C：无机制文件 ---');
  const EMPTY = mkdtempSync(join(tmpdir(), 'dsh-scene-empty-'));
  const root = new Context();
  await root.plugin((ctx) => ctx.provide('workingDirectory', { get: () => EMPTY }));
  await root.plugin(SystemPrompt, {});
  plugin.apply(root);
  const agent = makeAgent(root, 'agent-c', 'sess-c');
  const sec = sectionOf(await assemble(root, agent), 'scene:current');
  ok(sec === undefined || sec.text === '', 'C: 无机制文件不产生内容');
}

// ================= 场景 D：多 agent 各读各的锁 =================
{
  console.log('--- 场景 D：多会话隔离 ---');
  const root = new Context();
  await root.plugin((ctx) => ctx.provide('workingDirectory', { get: () => FIXTURE }));
  await root.plugin(SystemPrompt, {});
  plugin.apply(root);

  writeFileSync(lockPath('sess-d1'), lockText('做饭'), 'utf8');
  writeFileSync(lockPath('sess-d2'), lockText('报税'), 'utf8');
  const a1 = makeAgent(root, 'agent-d1', 'sess-d1');
  const a2 = makeAgent(root, 'agent-d2', 'sess-d2');
  const t1 = sectionOf(await assemble(root, a1), 'scene:current')?.text;
  const t2 = sectionOf(await assemble(root, a2), 'scene:current')?.text;
  ok(t1 !== undefined && t1.includes('锁定场景：做饭'), 'D: 会话1 锁做饭');
  ok(t2 !== undefined && t2.includes('锁定场景：报税'), 'D: 会话2 锁报税');
  ok(t1 !== t2, 'D: 两会话快照互不相同');
}

// ================= 场景 E：nudge / drift / compress 三段 =================
{
  console.log('--- 场景 E：nudge/drift/compress ---');
  const root = new Context();
  await root.plugin((ctx) => ctx.provide('workingDirectory', { get: () => FIXTURE }));
  await root.plugin(SystemPrompt, {});
  const disposePlugin = plugin.apply(root);
  const agent = makeAgent(root, 'agent-e', 'sess-e');

  // 段注册存在（初始文本为空）
  let assembly = await assemble(root, agent);
  ok(sectionOf(assembly, 'scene:nudge') !== undefined, 'E: scene:nudge 注册');
  ok(sectionOf(assembly, 'scene:drift') !== undefined, 'E: scene:drift 注册');
  ok(sectionOf(assembly, 'scene:compress') !== undefined, 'E: scene:compress 注册');
  ok(sectionOf(assembly, 'scene:nudge')?.text === '', 'E: nudge 未到阈值空文本');

  // 20 条用户消息 → nudge 温和措辞
  for (let i = 0; i < 20; i++) {
    root.emit('session/event', { header: { id: 'sess-e' } }, {
      type: 'user/message',
      data: { source: { kind: 'user' }, message: { content: [{ type: 'text', text: '第' + i + '个问题' }] } },
    });
  }
  assembly = await assemble(root, agent);
  const nudge = sectionOf(assembly, 'scene:nudge')?.text;
  ok(nudge !== undefined && nudge.includes('20') && nudge.includes('建议提醒'), 'E: 20 轮温和提示');

  // drift：锁做饭，用户消息含「报税」词项
  writeFileSync(lockPath('sess-e'), lockText('做饭'), 'utf8');
  root.emit('session/event', { header: { id: 'sess-e' } }, {
    type: 'user/message',
    data: { source: { kind: 'user' }, message: { content: [{ type: 'text', text: '帮我算个税' }] } },
  });
  assembly = await assemble(root, agent);
  const drift = sectionOf(assembly, 'scene:drift')?.text;
  ok(drift !== undefined && drift.includes('报税'), 'E: drift 拦截「算个税」');

  // compress：工单非空 → 强指令
  writeFileSync(join(FIXTURE, 'scenes', '_待压缩.md'), '- 做饭/状态.md 超限 3000 字符', 'utf8');
  assembly = await assemble(root, agent);
  const comp = sectionOf(assembly, 'scene:compress')?.text;
  ok(comp !== undefined && comp.includes('压缩工单') && comp.includes('只挪不消失'), 'E: 工单注入强指令');
  rmSync(join(FIXTURE, 'scenes', '_待压缩.md'), { force: true });

  disposePlugin();
}

// ================= 场景 F：单向上锁（_通用 → 升级） =================
{
  console.log('--- 场景 F：单向上锁（_通用 → 升级） ---');
  const root = new Context();
  await root.plugin((ctx) => ctx.provide('workingDirectory', { get: () => FIXTURE }));
  await root.plugin(SystemPrompt, {});
  const disposePlugin = plugin.apply(root);
  const agent = makeAgent(root, 'agent-f', 'sess-f');

  // 锁=_通用：快照带升级判定提示、不含「绝不切换」
  writeFileSync(lockPath('sess-f'), lockText('_通用'), 'utf8');
  let assembly = await assemble(root, agent);
  let sec = sectionOf(assembly, 'scene:current');
  ok(sec !== undefined && sec.text.includes('暂锁') && sec.text.includes('升级判定'), 'F: 锁=_通用 → 升级判定快照');
  ok(sec && !sec.text.includes('绝不切换场景'), 'F: _通用 快照不含「绝不切换」');
  ok(sec && sec.text.includes('按 AGENTS.md 直接答'), 'F: _通用 快照注入 _通用.md');

  // 升级：模型重写锁为做饭 → 重算并锁定（含场景文件）
  writeFileSync(lockPath('sess-f'), lockText('做饭'), 'utf8');
  assembly = await assemble(root, agent);
  sec = sectionOf(assembly, 'scene:current');
  ok(sec !== undefined && sec.text.includes('锁定场景：做饭') && sec.text.includes('给克数和火候'),
    'F: 升级重写锁 → 重算锁定快照');

  // drift：锁=_通用 命中其他场景词项 → 疑似升级候选（不报偏离）
  writeFileSync(lockPath('sess-f'), lockText('_通用'), 'utf8');
  root.emit('session/event', { header: { id: 'sess-f' } }, {
    type: 'user/message',
    data: { source: { kind: 'user' }, message: { content: [{ type: 'text', text: '帮我算个税' }] } },
  });
  assembly = await assemble(root, agent);
  const drift = sectionOf(assembly, 'scene:drift')?.text;
  ok(drift !== undefined && drift.includes('疑似升级候选') && drift.includes('报税'), 'F: 锁=_通用 drift 报升级候选');
  ok(drift !== undefined && !drift.includes('疑似偏离'), 'F: 锁=_通用 drift 不报偏离');

  disposePlugin();
}

rmSync(FIXTURE, { recursive: true, force: true });
rmSync(HOME, { recursive: true, force: true });
if (REAL_HOME === undefined) delete process.env.DSH_HOME;
else process.env.DSH_HOME = REAL_HOME;
console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
