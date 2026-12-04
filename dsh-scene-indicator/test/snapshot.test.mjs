/**
 * dsh-scene-indicator 宿主侧快照逻辑回归测试（v0.9：会话锁模型）。
 * 运行：ELECTRON_RUN_AS_NODE=1 "<DSH 可执行文件>" test/snapshot.test.mjs
 * （普通 node 也可跑，逻辑不依赖宿主。）
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, statSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const mod = await import(new URL('../index.js', import.meta.url).href);
const {
  sessionDirPath, sessionFilePath, safeSessionFileName, parseSessionFile, readSessionLock,
  cleanStaleSessionFiles, buildJudgeNote, buildLockState, buildUsageMeter, buildNudgeText,
  extractSceneKeywords, buildKeywordMap, buildDriftText, buildQaLine, qaLogPath,
  rotateIfOversize, buildArchiveMove, compressTicketPath, buildCompressNote,
  listSceneFiles, diffSceneFiles, buildChangesText, hitsPath, formatBeijing, buildHitLine,
  snapshotOnce, buildLockSnapshot, messageText,
} = mod;

const ROOT = mkdtempSync(join(tmpdir(), 'dsh-scene-test-'));
mkdirSync(join(ROOT, 'scenes'), { recursive: true });
mkdirSync(join(ROOT, '会话'), { recursive: true });

let pass = 0;
let fail = 0;
function ok(cond, label) {
  if (cond) { pass++; console.log('PASS ' + label); }
  else { fail++; console.log('FAIL ' + label); }
}

// ---- v0.9：会话锁文件 ----
ok(safeSessionFileName('session_abc-123') === 'session_abc-123', 'safeSessionFileName 保留安全字符');
ok(safeSessionFileName('a/b\\c:d*e?f"g<h>i|j') === 'a_b_c_d_e_f_g_h_i_j', 'safeSessionFileName 替换非法字符');
ok(sessionFilePath(ROOT, 's1').startsWith(join(ROOT, '会话')), 'sessionFilePath 落在 会话/ 目录');

const lockText = ['- 场景：做饭', '- 依据：关键词「番茄炒蛋」', '- 时间：2026-12-02 10:00'].join('\n');
let p = parseSessionFile(lockText);
ok(p && p.scene === '做饭' && p.basis === '关键词「番茄炒蛋」' && p.time === '2026-12-02 10:00', 'parseSessionFile 解析三行');
ok(parseSessionFile('只有一句闲话') === null, 'parseSessionFile 无场景行返回 null');
ok(parseSessionFile('') === null, 'parseSessionFile 空文本返回 null');

writeFileSync(sessionFilePath(ROOT, 's1'), lockText, 'utf8');
ok(readSessionLock(ROOT, 's1') === '做饭', 'readSessionLock 读到场景名');
ok(readSessionLock(ROOT, 's2') === null, 'readSessionLock 无文件返回 null');
ok(readSessionLock(ROOT, '') === null, 'readSessionLock 空会话 id 返回 null');

// 清理：15 天未动的锁文件被删
writeFileSync(sessionFilePath(ROOT, 's-old'), lockText, 'utf8');
const oldTime = new Date(Date.now() - 16 * 24 * 3600 * 1000);
utimesSync(sessionFilePath(ROOT, 's-old'), oldTime, oldTime);
const removed = cleanStaleSessionFiles(ROOT);
ok(removed.includes('s-old.md'), 'cleanStaleSessionFiles 删 15 天未动锁文件');
ok(!removed.includes('s1.md'), 'cleanStaleSessionFiles 保留新锁文件');
ok(cleanStaleSessionFiles(join(ROOT, '无此目录')).length === 0, 'cleanStaleSessionFiles 目录不存在返回空');

// ---- v0.9：判定提示与锁状态 ----
ok(buildJudgeNote('', '会话/s1.md').includes('尚未判定') && buildJudgeNote('', '会话/s1.md').includes('会话/s1.md'),
  'buildJudgeNote 未判定版含三档判定与路径占位');
ok(buildJudgeNote('做饭', '会话/s1.md').includes('已锁定场景：做饭') && buildJudgeNote('做饭', '会话/s1.md').includes('绝不切换场景'),
  'buildJudgeNote 锁定版含锁定与硬拦');
// ---- v0.10：单向上锁（_通用 未定态可升级） ----
ok(buildJudgeNote('_通用', '会话/s1.md').includes('暂锁') && buildJudgeNote('_通用', '会话/s1.md').includes('升级判定')
  && !buildJudgeNote('_通用', '会话/s1.md').includes('绝不切换场景'),
  'buildJudgeNote _通用 锁版：升级判定、无「绝不切换」');
ok(buildLockState('_通用', '会话/s1.md').includes('暂锁') && buildLockState('_通用', '会话/s1.md').includes('升级'),
  'buildLockState _通用 暂锁版');
ok(buildLockState('', '会话/s1.md').includes('尚未判定'), 'buildLockState 未判定');
ok(buildLockState('做饭', '会话/s1.md').includes('本会话锁定场景：做饭'), 'buildLockState 锁定');

// ---- v0.9：用量表 / nudge / 留痕 ----
const meter = buildUsageMeter(3000, 8000, { sceneBudgetBytes: 4096, stateBudgetBytes: 10240 });
ok(meter.includes('状态文件 8000/10240') && meter.includes('场景文件 3000/4096'), 'buildUsageMeter 双文件占比');
ok(buildUsageMeter(3000, null).includes('场景文件') && !buildUsageMeter(3000, null).includes('状态文件'),
  'buildUsageMeter 无状态文件只报场景');

ok(buildNudgeText(10, 20) === '', 'nudge 未到阈值空');
ok(buildNudgeText(20, 20).includes('建议提醒') && buildNudgeText(20, 20).includes('20'), 'nudge 温和措辞');
ok(buildNudgeText(30, 20).includes('必须提醒'), 'nudge ≥30 强措辞');
ok(buildNudgeText(20, 0) === '', 'nudge 阈值 0=关（软阈值不触发）');
ok(buildNudgeText(30, 0).includes('必须提醒'), 'nudge 硬阈值 30 不随开关关闭');

// ---- v0.9：偏离词表 ----
const kw = extractSceneKeywords('## 触发\n- **关键词**：番茄炒蛋、火候，蒸鱼；米饭/面食\n\n## 回答方式\n…');
ok(kw.includes('番茄炒蛋') && kw.includes('火候') && kw.includes('蒸鱼') && kw.includes('米饭'), 'extractSceneKeywords 顿号/逗号/分号/斜杠分隔');
ok(kw.filter((k) => k === '番茄炒蛋').length === 1, 'extractSceneKeywords 去重');
ok(extractSceneKeywords('## 触发\n- **关键词**：炒、炖、蒸\n').includes('蒸') === false, 'extractSceneKeywords 单字词项剔除（防误伤，如「炒」会命中「吵架」）');
ok(extractSceneKeywords('没有关键词行').length === 0, 'extractSceneKeywords 无关键词行返回空');

const kwMap = new Map([['做饭', ['番茄炒蛋', '火候']], ['报税', ['报税', '个税']]]);
ok(buildDriftText('番茄炒蛋怎么做', '做饭', kwMap) === '', 'drift 含本场景词不拦截');
ok(buildDriftText('帮我算个税', '做饭', kwMap).includes('报税'), 'drift 命中其他场景词项拦截');
ok(buildDriftText('随便聊聊', '做饭', kwMap) === '', 'drift 无命中不拦截');
ok(buildDriftText('帮我算个税', '', kwMap) === '', 'drift 无锁不拦截');
// ---- v0.10：锁=_通用 报升级候选 ----
ok(buildDriftText('帮我算个税', '_通用', kwMap).includes('疑似升级候选') && buildDriftText('帮我算个税', '_通用', kwMap).includes('报税'),
  'drift 锁=_通用 报升级候选');
ok(!buildDriftText('帮我算个税', '_通用', kwMap).includes('疑似偏离'), 'drift 锁=_通用 不报偏离');
ok(buildDriftText('随便聊聊', '_通用', kwMap) === '', 'drift 锁=_通用 无命中不报');

const qa = JSON.parse(buildQaLine(Date.parse('2026-12-02T02:00:00Z'), '做饭', 3, ' 问'.repeat(100), ' 答'.repeat(200), 'done'));
ok(qa.t === '2026-12-02 10:00:00', 'buildQaLine 北京时间');
ok(qa.scene === '做饭' && qa.turn === 3 && qa.reason === 'done', 'buildQaLine 字段');
ok(qa.q.length === 81 && qa.q.endsWith('…'), 'buildQaLine 截断带省略号（q≤80 字 + …）');
ok(qa.a.length === 161 && qa.a.endsWith('…'), 'buildQaLine 截断带省略号（a≤160 字 + …）');
const qa2 = JSON.parse(buildQaLine(Date.now(), '', 1, '短', '短答', { kind: 'stop' }));
ok(qa2.reason === '{"kind":"stop"}', 'buildQaLine 对象 reason 转 JSON 文本');

ok(qaLogPath().includes('scene-qa.jsonl'), 'qaLogPath 指向 DSH_HOME 下 jsonl');

// 轮转
const rt = join(ROOT, 'rotate-test.jsonl');
writeFileSync(rt, 'x'.repeat(2000), 'utf8');
ok(rotateIfOversize(rt, 1024) === true && statSync(rt + '.1').size > 0, 'rotateIfOversize 超限轮转成 .1');
writeFileSync(rt, '小文件', 'utf8');
ok(rotateIfOversize(rt, 1024) === false, 'rotateIfOversize 未超限不轮转');

// ---- v0.9：流水自动归档 ----
const stateOk = [
  '## 骨架段（常驻）',
  '目标：测试',
  '',
  '## 最近操作对象',
  '- 2026-12-02 10:00 第一条',
  '- 2026-12-02 09:00 第二条',
  '- 2026-12-02 08:00 第三条',
].join('\n');
ok(buildArchiveMove(ROOT, '做饭/状态.md', stateOk, 10) === null, 'archiveMove 未超上限返回 null');
const stateOver = [
  '## 骨架段（常驻）',
  '目标：测试',
  '',
  '## 最近操作对象',
  '- 2026-12-02 10:00 第一条',
  '- 2026-12-02 09:00 第二条',
  '- 2026-12-02 08:00 第三条',
].join('\n');
const moved = buildArchiveMove(ROOT, '做饭/状态.md', stateOver, 2);
ok(moved !== null && moved.toMoveText.includes('第三条') && !moved.newStateText.includes('第三条'),
  'archiveMove 挪走最旧一条');
ok(moved.newStateText.includes('骨架段') && moved.newStateText.includes('第一条') && moved.newStateText.includes('第二条'),
  'archiveMove 保骨架与其余条目原样');
ok(moved.archiveRel.startsWith('做饭/归档-') && moved.archiveRel.endsWith('.md'), 'archiveMove 归档路径=同目录归档-日期');

// ---- v0.9：压缩工单 ----
ok(compressTicketPath(ROOT).replace(/\\/g, '/').endsWith('scenes/_待压缩.md'), 'compressTicketPath 位置正确');
const note = buildCompressNote('- 做饭/状态.md 超限 3000 字符');
ok(note.includes('压缩工单') && note.includes('只挪不消失') && note.includes('清空'), 'buildCompressNote 强指令');

// ---- v0.9：主快照（未判定 / 锁定 / 缺失） ----
writeFileSync(join(ROOT, 'scenes', '做饭.md'), '> 状态文件：做饭/状态.md\n\n## 触发\n- **关键词**：番茄炒蛋、火候\n\n## 回答方式\n给克数和火候。', 'utf8');
writeFileSync(join(ROOT, 'scenes', '_通用.md'), '## 触发\n- 兜底场景\n\n## 回答方式\n按 AGENTS.md 直接答。', 'utf8');
mkdirSync(join(ROOT, '做饭'), { recursive: true });
writeFileSync(join(ROOT, '做饭', '状态.md'), stateOk, 'utf8');

const cfgDef = { maxSceneBytes: 8192, maxStateBytes: 16384, includeStateFile: true, sceneBudgetBytes: 4096, stateBudgetBytes: 10240 };

let snap = buildLockSnapshot(ROOT, null, cfgDef, '会话/s1.md');
ok(snap.includes('尚未判定') && snap.includes('场景索引') && snap.includes('候选'), '未判定快照：提示+索引+候选');
ok(!snap.includes('给克数和火候') && !snap.includes('做饭/状态.md'), '未判定快照不注入任何场景/状态文件');

snap = buildLockSnapshot(ROOT, '做饭', cfgDef, '会话/s1.md');
ok(snap.includes('本会话锁定场景：做饭') && snap.includes('给克数和火候'), '锁定快照：锁状态+场景文件');
ok(snap.includes('做饭/状态.md') && snap.includes('状态文件 ') && snap.includes('/10240'), '锁定快照：状态文件+用量表');
ok(snap.includes('番茄炒蛋') && snap.includes('候选'), '锁定快照：索引+候选');
ok(buildLockSnapshot(ROOT, '做饭', cfgDef, '会话/s1.md') === snap, '锁定快照幂等（同输入同输出）');

snap = buildLockSnapshot(ROOT, '不存在的场景', cfgDef, '会话/s1.md');
ok(snap.includes('场景文件缺失'), '锁定但场景文件缺失：明说缺失');

// ---- v0.10：单向上锁（_通用 快照） ----
snap = buildLockSnapshot(ROOT, '_通用', cfgDef, '会话/s1.md');
ok(snap.includes('暂锁') && snap.includes('升级判定'), '_通用 锁定快照：升级判定提示');
ok(snap.includes('按 AGENTS.md 直接答'), '_通用 锁定快照：注入 _通用.md 内容');

// ---- v0.8 保留：变更通知 / 命中行 / snapshotOnce ----
ok(messageText({ content: '你好' }) === '你好', 'messageText：字符串 content');
ok(messageText({ content: [{ type: 'text', text: '甲' }, { type: 'text', text: '乙' }] }) === '甲乙',
  'messageText：块数组 content（user/message 的 data 形状）');
ok(messageText({ content: [{ type: 'reasoning', text: '思考中' }, { type: 'text', text: '正式回答' }] }) === '正式回答',
  'messageText：跳过 reasoning 思考块');
ok(messageText({ content: [{ type: 'image' }, { type: 'text', text: '带图' }] }) === '带图',
  'messageText：跳过无文本块');
ok(messageText(undefined) === '', 'messageText：空返回空');
const names = listSceneFiles(ROOT);
ok(Array.isArray(names) && names.includes('做饭.md'), 'listSceneFiles 列场景文件');
const d1 = diffSceneFiles(['a.md'], ['b.md']);
ok(d1.added[0] === 'b.md' && d1.removed[0] === 'a.md', 'diffSceneFiles 增删归位');
ok(buildChangesText(diffSceneFiles(['a.md'], ['a.md'])) === '', 'buildChangesText 无变更空');
ok(buildChangesText(d1).includes('新增场景：scenes/b.md'), 'buildChangesText 通知文案');
const hl = JSON.parse(buildHitLine('做饭', Date.parse('2026-12-02T02:00:00Z')));
ok(hl.scene === '做饭' && hl.t === '2026-12-02 10:00:00', 'buildHitLine v0.9：场景=会话锁+北京时间');
ok(typeof hitsPath() === 'string' && hitsPath().includes('scene-hits.jsonl'), 'hitsPath 正确');
ok(formatBeijing(Date.parse('2026-12-02T02:00:00Z')) === '2026-12-02 10:00:00', 'formatBeijing 北京时间');

{
  const gate = { key: '', text: '' };
  let calls = 0;
  const compute = () => { calls++; return '快照v1'; };
  ok(snapshotOnce(gate, 'k1', compute) === '快照v1' && calls === 1, 'snapshotOnce 首次现算');
  ok(snapshotOnce(gate, 'k1', compute) === '快照v1' && calls === 1, 'snapshotOnce 同指纹走缓存');
  ok(snapshotOnce(gate, 'k2', compute) === '快照v1' && calls === 2, 'snapshotOnce 指纹变化重算');
}

rmSync(ROOT, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
