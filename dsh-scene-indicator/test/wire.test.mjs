/**
 * dsh-scene-indicator 接线模拟测试：用宿主安装里真实的 cordis / dsh-scope /
 * dsh-system-prompt 库，模拟「插件 apply → agent/created → 组装」的完整链路，
 * 验证场景上下文注册确实进入组装结果。不依赖真实宿主进程。
 *
 * 运行：ELECTRON_RUN_AS_NODE=1 "<DSH 可执行文件>" test/wire.test.mjs
 * 需要宿主安装目录：优先用环境变量 DSH_SCENE_ASAR（指向
 * <DSH 安装>/node_modules/@deepseek-ai）；否则由 DSH_INSTALL_DIR 推导
 * （DSH 会话内自带该变量）。两者都没有时报错退出，不再写死本机路径。
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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

// ---- 夹具：工作区里有 状态.md + scenes/做饭.md ----
const FIXTURE = mkdtempSync(join(tmpdir(), 'dsh-scene-wire-'));
mkdirSync(join(FIXTURE, 'scenes'), { recursive: true });
const fresh = new Date().toISOString().slice(0, 16).replace('T', ' ');
writeFileSync(join(FIXTURE, '状态.md'), [
  '- 本轮场景：做饭',
  '- 本轮依据：关键词「番茄炒蛋」',
  `- 本轮时间：${fresh}`,
  '',
  '当前场景：报税',
].join('\n'), 'utf8');
writeFileSync(join(FIXTURE, 'scenes', '做饭.md'), '## 回答方式\n给克数和火候。', 'utf8');

function sceneSectionOf(assembly) {
  return (assembly?.contexts ?? []).find((c) => c.name === 'scene:current');
}

// ================= 场景 A：正常顺序（workingDirectory 先就绪） =================
{
  console.log('--- 场景 A：workingDirectory 先就绪 ---');
  const root = new Context();
  await root.plugin((ctx) => ctx.provide('workingDirectory', { get: () => FIXTURE }));
  await root.plugin(SystemPrompt, {});
  const disposePlugin = plugin.apply(root);

  const { ctx: scopedCtx } = createScope(root, { label: 'agent-a' });
  const fakeAgent = { ctx: scopedCtx, session: { fake: true } };
  root.emit('agent/created', { agent: fakeAgent, source: 'startup' });

  const assembly = await root.systemPrompt.assemble({ scope: scopeOf(scopedCtx), agent: fakeAgent });
  const scene = sceneSectionOf(assembly);
  ok(scene !== undefined, 'A: scene:current 注册进组装结果');
  ok(scene && scene.text.includes('当前场景：做饭'), 'A: 快照含场景名');
  ok(scene && scene.text.includes('给克数和火候'), 'A: 快照含场景文件内容');
  ok(scene && scene.text.includes('⚠ 场景判定提示'), 'A: 快照含每轮判定提示（v0.4）');

  // 卸载插件 → 注册被解绑
  disposePlugin();
  const after = await root.systemPrompt.assemble({ scope: scopeOf(scopedCtx), agent: fakeAgent });
  ok(sceneSectionOf(after) === undefined, 'A: 插件卸载后 scene:current 消失');
}

// ============ 场景 B：workingDirectory 晚于插件 apply（回归目标） ============
{
  console.log('--- 场景 B：workingDirectory 晚于插件 apply ---');
  const root = new Context();
  await root.plugin(SystemPrompt, {});
  // 插件 apply 时 workingDirectory 还不存在
  const disposePlugin = plugin.apply(root);

  const { ctx: scopedCtx } = createScope(root, { label: 'agent-b' });
  const fakeAgent = { ctx: scopedCtx, session: { fake: true } };
  // agent 创建时服务也还没有
  root.emit('agent/created', { agent: fakeAgent, source: 'startup' });

  // 服务在第一次组装前才到 —— 懒解析必须能拿到它
  await root.plugin((ctx) => ctx.provide('workingDirectory', { get: () => FIXTURE }));

  const assembly = await root.systemPrompt.assemble({ scope: scopeOf(scopedCtx), agent: fakeAgent });
  const scene = sceneSectionOf(assembly);
  ok(scene !== undefined, 'B: 晚到服务下 scene:current 仍注册进组装结果');
  ok(scene && scene.text.includes('当前场景：做饭'), 'B: 快照含场景名');

  disposePlugin();
  const after = await root.systemPrompt.assemble({ scope: scopeOf(scopedCtx), agent: fakeAgent });
  ok(sceneSectionOf(after) === undefined, 'B: 插件卸载后 scene:current 消失');
}

// ============ 场景 C：工作区无机制文件 → 空文本不注入 ============
{
  console.log('--- 场景 C：无机制文件 ---');
  const EMPTY = mkdtempSync(join(tmpdir(), 'dsh-scene-empty-'));
  const root = new Context();
  await root.plugin((ctx) => ctx.provide('workingDirectory', { get: () => EMPTY }));
  await root.plugin(SystemPrompt, {});
  plugin.apply(root);

  const { ctx: scopedCtx } = createScope(root, { label: 'agent-c' });
  const fakeAgent = { ctx: scopedCtx, session: { fake: true } };
  root.emit('agent/created', { agent: fakeAgent, source: 'startup' });

  const assembly = await root.systemPrompt.assemble({ scope: scopeOf(scopedCtx), agent: fakeAgent });
  const scene = sceneSectionOf(assembly);
  ok(scene === undefined || scene.text === '', 'C: 无机制文件时不产生内容');
}

rmSync(FIXTURE, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
