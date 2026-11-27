/**
 * dsh-scene-indicator 宿主侧快照逻辑回归测试。
 * 运行：ELECTRON_RUN_AS_NODE=1 "<DSH 可执行文件>" test/snapshot.test.mjs
 * （DSH 的可执行文件即 Electron 本体；普通 node 也可跑，逻辑不依赖宿主。）
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const mod = await import(new URL('../index.js', import.meta.url).href);
const { parseStatus, buildSceneSnapshot } = mod;

const ROOT = mkdtempSync(join(tmpdir(), 'dsh-scene-test-'));
mkdirSync(join(ROOT, 'scenes'), { recursive: true });

let pass = 0;
let fail = 0;
function ok(cond, label) {
  if (cond) { pass++; console.log('PASS ' + label); }
  else { fail++; console.log('FAIL ' + label); }
}

// ---- parseStatus ----
const now = new Date();
const fresh = now.toISOString().slice(0, 16).replace('T', ' ');
const stale = new Date(Date.now() - 25 * 3600 * 1000).toISOString().slice(0, 16).replace('T', ' ');

const listStyle = [
  '- 本轮场景：做饭',
  '- 本轮依据：关键词「番茄炒蛋」',
  `- 本轮时间：${fresh}`,
  '',
  '当前场景：报税',
  '依据：用户点名',
  '更新时间：2026-11-17 09:00',
].join('\n');
let p = parseStatus(listStyle);
ok(p && p.scene === '做饭' && p.basis === '关键词「番茄炒蛋」' && p.sticky === '报税', 'parseStatus 列表格式+本轮新鲜');
p = parseStatus(listStyle.replace(`本轮时间：${fresh}`, `本轮时间：${stale}`));
ok(p && p.scene === '报税', 'parseStatus 本轮过期注入回落粘性');
ok(p && p.badgeScene === '做饭' && p.badgeSource === 'turn' && p.badgeFresh === false,
  'v0.6 徽章：本轮过期仍显示本轮，不按时间回落');
p = parseStatus('当前场景：旅行\n依据：关键词「将军山」\n更新时间：2026-11-17 10:00');
ok(p && p.scene === '旅行', 'parseStatus 无本轮直接粘性');
ok(p && p.badgeScene === '旅行' && p.badgeSource === 'sticky' && p.badgeFresh === null,
  'v0.6 徽章：无本轮按缺失回落粘性');
ok(parseStatus('随便一段没有场景的文本') === null, 'parseStatus 无场景返回 null');
ok(parseStatus('') === null, 'parseStatus 空文本返回 null');

// ---- buildSceneSnapshot ----
// A：本轮新鲜 + 场景文件存在
const stateA = [
  '- 本轮场景：做饭',
  '- 本轮依据：关键词「番茄炒蛋」',
  `- 本轮时间：${fresh}`,
  '',
  '当前场景：报税',
].join('\n');
writeFileSync(join(ROOT, '状态.md'), stateA, 'utf8');
writeFileSync(join(ROOT, 'scenes', '做饭.md'), '## 回答方式\n给克数和火候。', 'utf8');
let snap = buildSceneSnapshot(ROOT);
ok(snap.includes('当前场景：做饭'), '快照含场景名');
ok(snap.includes('给克数和火候'), '快照含场景文件内容');
ok(snap.includes('scenes/做饭.md'), '快照注明场景文件路径');
ok(snap.includes('⚠ 场景判定提示'), '快照含每轮判定提示（v0.4）');
ok(snap.includes('不是本轮判定'), '判定提示点破「注入标签 ≠ 判定结论」');
ok(!snap.includes('候选场景清单'), '无 _候选.md 时不注入候选段');
ok(!snap.includes(fresh), '快照不含本轮时间（稳定性）');
ok(!snap.includes('番茄炒蛋'), '快照不含本轮依据（稳定性）');
const snap2 = buildSceneSnapshot(ROOT);
ok(snap2 === snap, '快照幂等（同输入同输出）');

// B：本轮过期 → 粘性场景（报税），文件不存在 → 只注入场景名
const stateB = [
  '- 本轮场景：做饭',
  '- 本轮依据：关键词「番茄炒蛋」',
  `- 本轮时间：${stale}`,
  '',
  '当前场景：报税',
].join('\n');
writeFileSync(join(ROOT, '状态.md'), stateB, 'utf8');
snap = buildSceneSnapshot(ROOT);
ok(snap.includes('当前场景：报税'), '过期回落：快照用粘性场景');
ok(snap.includes('只注入场景名'), '场景文件缺失：明说只注入场景名');

// C：无 状态.md
rmSync(join(ROOT, '状态.md'), { force: true });
ok(buildSceneSnapshot(ROOT) === '', '无 状态.md 不注入');

// D：危险场景名拒绝
writeFileSync(join(ROOT, '状态.md'), '当前场景：../etc\n', 'utf8');
ok(buildSceneSnapshot(ROOT) === '', '危险场景名被拒绝');

// E：超长场景文件截断
const long = 'x'.repeat(9000);
writeFileSync(join(ROOT, '状态.md'), '当前场景：做饭\n', 'utf8');
writeFileSync(join(ROOT, 'scenes', '做饭.md'), long, 'utf8');
const t = new Date(Date.now() + 2000);
utimesSync(join(ROOT, 'scenes', '做饭.md'), t, t);
snap = buildSceneSnapshot(ROOT);
ok(snap.includes('已截断') && snap.length < 9000, '超长场景文件被截断并注明');

// F：无文件场景（如临时场景）
writeFileSync(join(ROOT, '状态.md'), '当前场景：临时甲\n', 'utf8');
snap = buildSceneSnapshot(ROOT);
ok(snap.includes('当前场景：临时甲') && snap.includes('只注入场景名'), '无文件场景只注入场景名');

// G：状态文件注入（场景头部声明「> 状态文件：」）
writeFileSync(join(ROOT, '状态.md'), '当前场景：做饭\n', 'utf8');
writeFileSync(join(ROOT, 'scenes', '做饭.md'),
  '> 状态文件：做饭/状态.md\n\n## 回答方式\n给克数和火候。', 'utf8');
mkdirSync(join(ROOT, '做饭'), { recursive: true });
writeFileSync(join(ROOT, '做饭', '状态.md'), '## 交接\n- 待办：试新烤箱。', 'utf8');
snap = buildSceneSnapshot(ROOT);
ok(snap.includes('做饭/状态.md'), '声明状态文件的场景注入状态文件段');
ok(snap.includes('待办：试新烤箱'), '状态文件内容进快照');
ok(!buildSceneSnapshot(ROOT, { includeStateFile: false }).includes('试新烤箱'),
  'includeStateFile=false 不注入状态文件');

// H：状态文件路径穿越 / 占位符拒绝（断言看注入段标记，场景文件正文里照样有声明行）
writeFileSync(join(ROOT, 'scenes', '做饭.md'),
  '> 状态文件：../../outside/状态.md\n\n## 回答方式\n给克数和火候。', 'utf8');
ok(!buildSceneSnapshot(ROOT).includes('状态文件 ../../outside'), '状态文件路径穿越被拒绝（无注入段）');
writeFileSync(join(ROOT, 'scenes', '做饭.md'),
  '> 状态文件：<项目文件夹>/状态.md（模板占位符）\n\n## 回答方式\n给克数和火候。', 'utf8');
ok(!buildSceneSnapshot(ROOT).includes('状态文件 <项目文件夹>'), '状态文件占位符声明被忽略（无注入段）');

// I：候选清单注入（变化罕见，但登记/建场景后快照会跟着变）
writeFileSync(join(ROOT, 'scenes', '_候选.md'),
  '| 主题 | 状态 |\n|---|---|\n| DSH 对话轨迹 | 跟踪中 |', 'utf8');
snap = buildSceneSnapshot(ROOT);
ok(snap.includes('候选场景清单') && snap.includes('DSH 对话轨迹'), '候选清单注入快照');
ok(buildSceneSnapshot(ROOT) === snap, '候选清单不变时快照保持幂等');

// J：场景索引（v0.5 模型分类输入）
writeFileSync(join(ROOT, '状态.md'), '当前场景：做饭\n', 'utf8');
writeFileSync(join(ROOT, 'scenes', '做饭.md'),
  '> 级别：常用\n\n## 触发\n- **关键词**：番茄炒蛋、火候\n\n## 回答方式\n给克数和火候。', 'utf8');
writeFileSync(join(ROOT, 'scenes', '报税.md'),
  '> 级别：冷门\n\n## 触发\n- **关键词**：报税、个税\n\n## 回答方式\n按年度申报口径。', 'utf8');
writeFileSync(join(ROOT, 'scenes', '休眠甲.md'),
  '> 级别：休眠\n\n## 触发\n- **关键词**：旧系统\n\n## 回答方式\n仅路径可触发。', 'utf8');
writeFileSync(join(ROOT, 'scenes', '_模板.md'), '## 触发\n模板\n', 'utf8');
writeFileSync(join(ROOT, 'scenes', 'README.md'),
  '四段缺一不可：\n\n| `## 触发` | 路径特征、关键词、任务形态 |\n\n## 场景级别\n说明。', 'utf8');
snap = buildSceneSnapshot(ROOT);
ok(snap.includes('场景索引'), 'v0.5 快照含场景索引段');
ok(snap.includes('[常用] 做饭') && snap.includes('番茄炒蛋'), '索引含常用场景触发段');
ok(snap.includes('[冷门] 报税') && snap.includes('个税'), '索引含冷门场景触发段');
ok(!snap.includes('休眠甲'), '休眠场景不进索引');
ok(!snap.includes('模板\n'), '下划线文件不进索引');
ok(!snap.includes('README'), 'scenes/README.md 不进索引');
ok(snap.indexOf('[常用] 做饭') < snap.indexOf('[冷门] 报税'), '索引按级别排序（常用在前）');

rmSync(ROOT, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
