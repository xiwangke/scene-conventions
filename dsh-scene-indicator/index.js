/**
 * dsh-scene-indicator 宿主半侧：
 *  - 监听 session/event 记录最近活跃会话，并做每轮问答留痕（jsonl）与轮数统计
 *  - 经 workingDirectory.get(session) 找到会话工作区，读「会话/<sessionId>.md」锁
 *  - 在 GUI 的 webServer 上挂 /dsh-scene-indicator/api/state 与设置页，
 *    并通过 webserver/index-inject 把地址注入页面全局
 *  - v0.2~v0.7 历史（拦截注入/判定提示/场景索引/徽章回落/仅首条注入）见归档记录
 *  - v0.8 场景目录变更通知（scene:changes）+ 命中日志（scene-hits.jsonl）
 *  - v0.9 一会话一场景（2026-12-02 用户拍板定稿）：
 *    · 场景锁 = 工作区「会话/<sessionId>.md」三行（模型首条判定后写，每轮重写刷 mtime；
 *      插件启动/agent 创建时清 15 天未动的锁文件）
 *    · 主快照 scene:current：无锁 → 判定提示+场景索引+候选清单（不注入任何场景文件）；
 *      有锁 → 锁状态+索引+场景文件+状态文件+候选清单+用量表；锁出现后重算一次并锁定
 *    · 辅助段：scene:changes（目录变更通知）/ scene:nudge（20/30 轮提示）/
 *      scene:drift（词表保守偏离拦截）/ scene:compress（_待压缩.md 工单强指令）
 *    · 问答留痕 ~/.dsh/scene-qa.jsonl：每轮 turn/end 写一行（1MB 轮转），不依赖模型
 *    · 流水自动归档：锁场景状态文件「最近操作对象」超 10 条时，插件首条注入时
 *      把最旧条目挪进同目录归档文件（append-only）
 *
 * webServer 冷启动时可能晚于本插件就绪（激活顺序不保证），
 * 所以用 ctx.inject(['webServer']) 动态注入：服务一到就把路由挂上。
 *
 * 注入侧机制依据（对着安装源码核对的，2026-11-17）：
 *  - agent/created 是 serial 事件，监听器抛错会失败整个会话创建 → 必须吞掉异常；
 *  - agent.ctx.systemPrompt.context() 是作用域注册，随 agent 销毁自动解绑；
 *    text 支持同步函数，每次 assemble 与准入刷新重新求值，空字符串不注入；
 *  - loop 的 RuntimeContextProjection 深比较抑制：文本不变零追加，变了才追加一条。
 */
import { readFile } from 'node:fs/promises';
import {
  appendFileSync, existsSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { dshHome, readSceneConfig, writeSceneConfig } from './settings.js';
import { settingsPageHtml } from './settings-page.js';

export const name = 'dsh-scene-indicator';

const API_PREFIX = '/dsh-scene-indicator/api';
export const SETTINGS_PREFIX = '/dsh-scene-indicator/settings';
export const ROUTE_PREFIXES = [API_PREFIX, SETTINGS_PREFIX];
const INDEX_GLOBAL = '__DSH_SCENE_INDICATOR__';
const SETTINGS_API = SETTINGS_PREFIX + '/api';
const SETTINGS_MAX_BODY = 16 * 1024;
/** 设置页 token：每次启动随机，页与 API 同进程校验；本页无密钥字段。 */
const SETTINGS_TOKEN = randomBytes(16).toString('hex');
const SCENES_DIR = 'scenes';
const SCENE_CONTEXT_NAME = 'scene:current';
/** 紧跟工作区/沙箱/审批等运行时上下文之后（130），在进程级路径（200）之前。 */
const SCENE_CONTEXT_ORDER = 130;
const SCENE_CHANGES_NAME = 'scene:changes';
const SCENE_CHANGES_ORDER = 131;
const SCENE_NUDGE_NAME = 'scene:nudge';
const SCENE_NUDGE_ORDER = 132;
const SCENE_DRIFT_NAME = 'scene:drift';
const SCENE_DRIFT_ORDER = 133;
const SCENE_COMPRESS_NAME = 'scene:compress';
const SCENE_COMPRESS_ORDER = 134;
/** 会话锁文件目录与命名（一会话一场景，2026-12-02 定）。 */
const SESSION_DIR = '会话';
/** 锁文件 mtime 超过 15 天未动 → 清理（Windows atime 不可靠，用户拍板用 mtime）。 */
const SESSION_MAX_AGE_MS = 15 * 24 * 3600 * 1000;
/** 注入字节上限默认值（设置页可改，见 settings.js）。 */
const DEFAULT_MAX_SCENE_BYTES = 8192;
const DEFAULT_MAX_STATE_BYTES = 16384;
/** 命中日志：DSH_HOME 下每行一条 JSON（v0.9 起场景值=会话锁）。 */
const HIT_LOG_FILE = 'scene-hits.jsonl';
/** 问答留痕（插件强制落盘）：DSH_HOME 下每行一条 JSON，1MB 轮转。 */
const QA_LOG_FILE = 'scene-qa.jsonl';
const QA_ROTATE_BYTES = 1024 * 1024;
/** 候选清单注入字节上限。 */
const CANDIDATE_MAX_BYTES = 4096;
const CANDIDATE_FILE = '_候选.md';
/** 压缩工单文件名（体检.py 写、插件注入、模型执行压缩后清空）。 */
const COMPRESS_TICKET = '_待压缩.md';
/** 场景索引注入字节上限。 */
const INDEX_MAX_BYTES = 4096;
/** 轮数硬提示阈值（写死 30；温和阈值 = 设置 maxTurnsPerSession，默认 20，0=关）。 */
const HARD_NUDGE_TURNS = 30;
/** 状态文件「最近操作对象」流水上限（超出由插件自动挪归档）。 */
const JOURNAL_MAX_ENTRIES = 10;

function serviceOf(ctx, name) {
  if (!ctx) return null;
  try {
    if (typeof ctx.get === 'function') {
      const viaGet = ctx.get(name);
      if (viaGet) return viaGet;
    }
  } catch { /* 没有 get()，或服务没注册 */ }
  try {
    return ctx[name] ?? null;
  } catch {
    return null;
  }
}

/** 同步读文件，每次现读、不缓存；读失败返回 null。 */
function readNow(path) {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

/** 场景名要拼进文件路径：拒绝路径分隔符和 Windows 非法字符，防目录穿越。 */
function safeSceneName(scene) {
  const s = String(scene ?? '').trim();
  if (!s || s.length > 64) return '';
  if (/[\\/:*?"<>|]/.test(s) || s === '.' || s === '..') return '';
  return s;
}

export function classifyPath(pathname) {
  if (pathname === SETTINGS_PREFIX) return 'page';
  if (pathname.startsWith(SETTINGS_API + '/')) return 'settings-api';
  if (pathname.startsWith(API_PREFIX + '/')) return 'badge-api';
  return null;
}

// ---------- 场景索引（v0.5，判定第 2 档输入） ----------

function buildSceneIndex(dir) {
  let entries = null;
  try {
    entries = readdirSync(join(dir, SCENES_DIR), { withFileTypes: true });
  } catch {
    return '';
  }
  const rows = [];
  for (const e of entries) {
    if (!e.isFile() || !e.name.endsWith('.md') || e.name.startsWith('_') || e.name === 'README.md') continue;
    const text = readNow(join(dir, SCENES_DIR, e.name));
    if (text == null) continue;
    const levelM = text.match(/^\s*>\s*级别[:：]\s*(\S+)\s*$/m);
    const level = levelM ? levelM[1] : '常用';
    if (level === '休眠') continue;
    const m = text.match(/^##\s*触发\s*([\s\S]*?)(?=\n^##\s|\s*\Z)/m);
    const trigger = m
      ? m[1].split('\n')
          .map((l) => l.replace(/^\s*[-*]\s+/, '').replace(/\*\*/g, '').replace(/\s+/g, ' ').trim())
          .filter(Boolean)
          .join('；')
      : '';
    rows.push({ level, name: e.name.replace(/\.md$/, ''), trigger });
  }
  if (!rows.length) return '';
  const rank = { 常用: 0, 冷门: 1 };
  rows.sort((a, b) => (rank[a.level] ?? 2) - (rank[b.level] ?? 2) || a.name.localeCompare(b.name, 'zh'));
  let text = rows.map((r) => `[${r.level}] ${r.name}${r.trigger ? '：' + r.trigger : ''}`).join('\n');
  if (text.length > INDEX_MAX_BYTES) {
    text = text.slice(0, INDEX_MAX_BYTES) + '\n……（场景过多，索引已截断；完整触发段见各 scenes/*.md）';
  }
  return text;
}

/** 超长截断并注明完整文件位置（最后保险；正常路径走压缩闭环，不依赖它）。 */
function capBody(content, maxBytes, relFile) {
  return content.length > maxBytes
    ? content.slice(0, maxBytes) + '\n……（文件过长，已截断，完整内容见 ' + relFile + '）'
    : content;
}

/** 场景文件头部「> 状态文件：<路径>」声明 → 相对路径；无声明或路径非法返回 null。 */
function declaredStateFile(sceneContent) {
  const m = sceneContent.match(/^\s*>+\s*状态文件[:：]\s*(\S+)\s*$/m);
  if (!m) return null;
  const p = m[1].trim();
  if (!p || isAbsolute(p) || p.includes('<') || p.includes('>')) return null;
  if (p.split(/[\\/]/).includes('..')) return null;
  return p;
}

// ---------- v0.9：会话锁（一会话一场景） ----------

export function sessionDirPath(dir) {
  return join(dir, SESSION_DIR);
}

export function safeSessionFileName(id) {
  const s = String(id ?? '').replace(/[\\/:*?"<>|]/g, '_').trim().slice(0, 96);
  return s || 'unknown';
}

export function sessionFilePath(dir, sessionId) {
  return join(sessionDirPath(dir), safeSessionFileName(sessionId) + '.md');
}

/** 解析会话锁文件三行；无「场景」行返回 null。 */
export function parseSessionFile(text) {
  if (!text) return null;
  const pick = (label) => {
    const m = text.match(new RegExp('^\\s*[-*][ \\t]*' + label + '[:：]\\s*(.+)$', 'm'));
    return m ? m[1].trim() : '';
  };
  const scene = pick('场景');
  if (!scene) return null;
  return { scene, basis: pick('依据'), time: pick('时间') };
}

/** 读会话锁 → 场景名或 null。 */
export function readSessionLock(dir, sessionId) {
  if (!dir || !sessionId) return null;
  const p = parseSessionFile(readNow(sessionFilePath(dir, sessionId)));
  return p ? p.scene : null;
}

/** 清理 mtime 超过 maxAgeMs 的锁文件；返回删除的文件名数组（目录不存在返回 []）。 */
export function cleanStaleSessionFiles(dir, now = Date.now(), maxAgeMs = SESSION_MAX_AGE_MS) {
  const removed = [];
  let entries = null;
  try {
    entries = readdirSync(sessionDirPath(dir), { withFileTypes: true });
  } catch {
    return removed;
  }
  for (const e of entries) {
    if (!e.isFile() || !e.name.endsWith('.md')) continue;
    const p = join(sessionDirPath(dir), e.name);
    try {
      if (now - statSync(p).mtimeMs > maxAgeMs) {
        unlinkSync(p);
        removed.push(e.name);
      }
    } catch { /* 单个文件失败不影响其他 */ }
  }
  return removed;
}

// ---------- v0.9：快照文案纯函数 ----------

/** 判定提示（未判定 / 暂锁 _通用 / 锁定具体场景三版）；静态文本、不带时间。 */
export function buildJudgeNote(lockedScene, sessionFileRel) {
  const rel = sessionFileRel || ('会话/' + safeSessionFileName('?') + '.md');
  let lockLine;
  if (!lockedScene) {
    lockLine = `- 本会话尚未判定。首条消息按三档判定（路径 > 模型分类（对照下方场景索引） > _通用），判定后立刻写会话文件 ${rel} 三行（\`- 场景：<名>\` / \`- 依据：<一句话>\` / \`- 时间：YYYY-MM-DD HH:mm\`）。`;
  } else if (lockedScene === '_通用') {
    lockLine = '- 本会话暂锁 `_通用`（未定态，单向上锁条款）。每轮做升级判定：三档信号任一命中——①路径（@ 文件/贴路径/明确要改某目录）②场景索引关键词命中 ③用户明说建场景/这是 XX 项目——立即重写会话文件三行为具体场景，下一条输出一次标签；拿不准继续 `_通用`，不硬凑。';
  } else {
    lockLine = `- 本会话已锁定场景：${lockedScene}（终态，单向上锁条款）。照常作答；绝不切换场景、绝不降级回 _通用、绝不为「顺手帮一下」读别的场景文件。`;
  }
  return [
    '⚠ 场景判定提示（一会话一场景，每轮生效）：',
    lockLine,
    lockedScene === '_通用'
      ? '- 会话内每轮做升级判定（见上）；升级到具体场景后即锁定，不再变更。'
      : '- 会话内每轮只做归属检查：话题仍属锁定场景 → 照常；明显偏离 → 不切不读，回答末尾提示「这是 X 场景的事，请开新会话再问」。',
    `- 答完后：锁定场景有状态文件的，写「最近操作对象」一行（一句话结论，新条目在最上）；重写会话文件同一内容（刷新修改时间，供插件 15 天清理判断）。`,
    '- 自进化：只追加不删改既有行，失效只能划掉 ~~失效（日期+原因）~~；「触发/已确认·习得」自动落盘，「回答方式/边界」提案制（流水提建议、用户同意才改）。',
    '- 文件预算：状态文件骨架 ≤10K 字符、场景文件 ≤4K 字符；压缩工单注入时按 scenes/README.md「压缩规则」压缩（只挪不消失），严禁截断删除。',
    '- 问答留痕：插件已每轮自动写 ~/.dsh/scene-qa.jsonl（问题/回答摘要），模糊指代（「上次那个表」）对不上状态文件时查它尾部。',
    '- 回复前自检：本轮主题要不要在 scenes/_候选.md 落一条；命中清单 = 同一主题第 2 次出现，直接建场景。',
  ].join('\n');
}

/** 锁状态行（未判定 / 暂锁 _通用 / 锁定具体场景）。 */
export function buildLockState(lockedScene, sessionFileRel) {
  const rel = sessionFileRel || '会话/<sessionId>.md';
  if (lockedScene === '_通用') return '本会话暂锁 `_通用`（未定态，命中三档信号可升级为具体场景；升级后即锁定）。';
  if (lockedScene) return `本会话锁定场景：${lockedScene}（会话文件 ${rel}）。`;
  return `本会话尚未判定：首条消息判定后请立刻写会话文件 ${rel}（三行：- 场景 / - 依据 / - 时间）。`;
}

/** 用量表一行：状态文件 X/Y 字符（P%）· 场景文件 A/B 字符（Q%）；stateLen 为 null 时省略状态部分。 */
export function buildUsageMeter(sceneLen, stateLen, cfg = {}) {
  const sb = Number(cfg.sceneBudgetBytes) || 4096;
  const tb = Number(cfg.stateBudgetBytes) || 10240;
  const pct = (n, b) => Math.round((n / b) * 100);
  const scenePart = `场景文件 ${sceneLen}/${sb} 字符（${pct(sceneLen, sb)}%）`;
  if (stateLen == null) return scenePart;
  return `状态文件 ${stateLen}/${tb} 字符（${pct(stateLen, tb)}%）· ${scenePart}`;
}

/** 轮数提示：>=30 强措辞；>=soft（且 soft>0）温和；否则 ''。 */
export function buildNudgeText(turns, soft = 20) {
  if (turns >= HARD_NUDGE_TURNS) {
    return '【会话轮数提示】本会话已达 30 轮。本轮回答必须提醒用户：开新会话（旧会话上下文过长，继续会导致场景文件内容被压缩）。';
  }
  if (soft > 0 && turns >= soft) {
    return `【会话轮数提示】本会话已 ${turns} 轮（阈值 ${soft}）。若当前问题已告一段落，建议提醒用户开新会话，避免上下文压缩影响场景内容。`;
  }
  return '';
}

/** 从场景文件「触发」段的「关键词」行提取词项（顿号/逗号/分号/空白分隔，≥2 字去重）。 */
export function extractSceneKeywords(sceneContent) {
  if (!sceneContent) return [];
  const m = sceneContent.match(/^##\s*触发\s*([\s\S]*?)(?=\n^##\s|\s*\Z)/m);
  const sec = m ? m[1] : '';
  const kwLine = sec.split('\n').find((l) => /关键词/.test(l));
  if (!kwLine) return [];
  const cleaned = kwLine.replace(/\*\*/g, '').replace(/^\s*[-*]\s*/, '').replace(/^关键词[:：]\s*/, '');
  const parts = cleaned.split(/[、，,；;\/\s]+/).map((s) => s.trim()).filter((s) => s.length >= 2);
  return [...new Set(parts)];
}

/** 场景名 → 关键词词项 的 Map；读不了返回空 Map。 */
export function buildKeywordMap(dir) {
  const map = new Map();
  const names = listSceneFiles(dir);
  if (!names) return map;
  for (const n of names) {
    const text = readNow(join(dir, SCENES_DIR, n));
    if (text == null) continue;
    const kws = extractSceneKeywords(text);
    if (kws.length) map.set(n.replace(/\.md$/, ''), kws);
  }
  return map;
}

/** 偏离保守拦截：含其他场景词项且不含锁定场景词项 → 提示文本；否则 ''。
 *  锁=_通用 时不报偏离（单向上锁条款）：报「疑似升级候选」供模型做升级判定。 */
export function buildDriftText(userText, lockedScene, keywordMap) {
  if (!userText || !lockedScene || !keywordMap || !keywordMap.size) return '';
  const locked = keywordMap.get(lockedScene) ?? [];
  if (locked.some((k) => userText.includes(k))) return '';
  const hits = [];
  for (const [name, kws] of keywordMap) {
    if (name === lockedScene) continue;
    if (kws.some((k) => userText.includes(k))) hits.push(name);
    if (hits.length >= 2) break;
  }
  if (!hits.length) return '';
  if (lockedScene === '_通用') {
    return `【疑似升级候选】用户消息疑似属于场景：${hits.join('、')}。当前锁=_通用（未定态）：若三档信号命中（路径/关键词/用户明说建场景），按单向上锁条款重写会话文件升级并输出一次标签；拿不准继续 _通用，不硬凑。`;
  }
  return `【疑似偏离】用户消息疑似属于场景：${hits.join('、')}。若确属偏离：不要切换场景、不要读其他场景文件，提醒用户开新会话再问。`;
}

/** 一行问答留痕 JSON（北京时间；q≤80 字、a≤160 字，截断带省略号标记）。 */
export function buildQaLine(t, scene, turn, q, a, reason) {
  const cut = (s, n) => {
    const x = String(s ?? '').replace(/\s+/g, ' ').trim();
    return x.length > n ? x.slice(0, n) + '…' : x;
  };
  const r = reason !== null && reason !== undefined && typeof reason === 'object'
    ? JSON.stringify(reason)
    : String(reason ?? '');
  return JSON.stringify({
    t: formatBeijing(t),
    scene: scene ?? '',
    turn: turn ?? 0,
    q: cut(q, 80),
    a: cut(a, 160),
    reason: r.slice(0, 40),
  });
}

/** 留痕文件路径。 */
export function qaLogPath(env = process.env) {
  return join(dshHome(env), QA_LOG_FILE);
}

/** 超限轮转：size > maxBytes 时 rename 成 `.1`（覆盖旧 .1）；返回是否轮转。 */
export function rotateIfOversize(path, maxBytes = QA_ROTATE_BYTES) {
  try {
    if (statSync(path).size <= maxBytes) return false;
    renameSync(path, path + '.1');
    return true;
  } catch {
    return false;
  }
}

/** 压缩工单路径。 */
export function compressTicketPath(dir) {
  return join(dir, SCENES_DIR, COMPRESS_TICKET);
}

/** 工单非空时的强制压缩指令。 */
export function buildCompressNote(ticketText) {
  return [
    '⚠ 压缩工单（scenes/_待压缩.md 非空，插件强制注入）：',
    ticketText,
    '请按 scenes/README.md「压缩规则」执行压缩——只挪不消失（被压内容一律挪进归档文件），完成后清空 _待压缩.md，并在场景状态文件流水留一行。',
  ].join('\n\n');
}

/**
 * 流水自动归档：解析状态文件「最近操作对象」段（`^- <时间> ` 开头的行块），
 * > JOURNAL_MAX_ENTRIES 条时抠出最旧一条 → { toMoveText, newStateText, archiveRel }；无溢出返回 null。
 * 只动该段内条目，骨架段原样保留。
 */
export function buildArchiveMove(dir, stateFileRel, stateText, maxEntries = JOURNAL_MAX_ENTRIES) {
  if (!dir || !stateFileRel || !stateText) return null;
  const m = stateText.match(/(?:^|\n)##\s*最近操作对象\s*\n/);
  if (!m) return null;
  const secStart = m.index + m[0].length;
  let secEnd = stateText.indexOf('\n## ', secStart);
  if (secEnd === -1) secEnd = stateText.length;
  const sec = stateText.slice(secStart, secEnd);
  const entryStarts = [];
  const re = /^-\s+\S/mg;
  let mm;
  while ((mm = re.exec(sec)) !== null) entryStarts.push(mm.index);
  if (entryStarts.length <= maxEntries) return null;
  const oldestStart = entryStarts[entryStarts.length - 1];
  let toMove = sec.slice(oldestStart).replace(/\s+$/, '');
  // 去掉被挪条目上方的空行
  let head = sec.slice(0, oldestStart).replace(/\s+$/, '');
  const newStateText = stateText.slice(0, secStart) + head + stateText.slice(secEnd);
  const dirRel = stateFileRel.includes('/') ? stateFileRel.slice(0, stateFileRel.lastIndexOf('/')) : '';
  const archiveRel = (dirRel ? dirRel + '/' : '') + '归档-' + formatBeijing().slice(0, 10) + '.md';
  return { toMoveText: toMove, newStateText, archiveRel };
}

/** 一行命中日志 JSON（v0.9：场景=会话锁；北京时间）。 */
export function buildHitLine(scene, t = Date.now()) {
  return JSON.stringify({ t: formatBeijing(t), scene: scene ?? '' });
}

// ---------- v0.8 保留：变更通知 ----------

export function listSceneFiles(dir) {
  if (!dir) return null;
  try {
    return readdirSync(join(dir, SCENES_DIR), { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith('.md') && !e.name.startsWith('_') && e.name !== 'README.md')
      .map((e) => e.name)
      .sort();
  } catch {
    return null;
  }
}

export function diffSceneFiles(prev, next) {
  const a = Array.isArray(prev) ? prev : [];
  const b = Array.isArray(next) ? next : [];
  return {
    added: b.filter((n) => !a.includes(n)),
    removed: a.filter((n) => !b.includes(n)),
  };
}

export function buildChangesText(diff) {
  const added = diff?.added ?? [];
  const removed = diff?.removed ?? [];
  if (!added.length && !removed.length) return '';
  const parts = ['【scene-conventions】本会话期间场景目录有变化：'];
  for (const n of added) parts.push(`- 新增场景：scenes/${n}（判定直接读该场景文件；场景索引下一会话注入更新）`);
  for (const n of removed) parts.push(`- 删除场景：scenes/${n}（本会话不再判定到它）`);
  return parts.join('\n');
}

export function hitsPath(env = process.env) {
  return join(dshHome(env), HIT_LOG_FILE);
}

// ---------- v0.9：徽章按会话隔离（wire.view 投影） ----------

/** 场景锁投影 key（客户端经 useProjection('sceneLock') 读取本会话值）。 */
export const SCENE_LOCK_PROJECTION_KEY = 'sceneLock';

/**
 * 会话锁投影定义：折叠 tool/call 事件——模型写 会话/<id>.md 时（write/write_file，
 * file_path 命中 会话/ 目录）从 arguments.content 解析「场景」行更新状态。
 * 已按宿主源码核实：tool/call 事件 data = { turn, step, callId, name, arguments }。
 * 锁文件是文件驱动而非事件驱动，投影只在模型当轮写锁时更新（历史锁在会话恢复时
 * 仍由插件文件读取路径兜底注入；徽章对恢复会话可能显示「未判定」，属已知边界）。
 * 单向上锁（v0.10）：投影同样覆盖「_通用 → 具体场景」的升级写锁——锁行变即推送，
 * 徽章与注入随升级立即更新。
 */
export const sceneLockProjectionDefinition = {
  key: SCENE_LOCK_PROJECTION_KEY,
  stateVersion: 1,
  apply(state, event) {
    if (!event || event.type !== 'tool/call') return state;
    const d = event.data ?? {};
    const name = String(d.name ?? '');
    const args = d.arguments ?? {};
    if ((name === 'write' || name === 'write_file') && args && typeof args === 'object') {
      const p = String(args.file_path ?? '');
      if (/会话[/\\][^/\\]+\.md$/.test(p)) {
        const parsed = parseSessionFile(String(args.content ?? ''));
        if (parsed && parsed.scene && parsed.scene !== state?.scene) {
          return { scene: parsed.scene, basis: parsed.basis, time: parsed.time };
        }
      }
    }
    return state;
  },
  wire: {
    summary: false,
    view: (state) => state ?? { scene: null },
  },
};

export function formatBeijing(ms = Date.now()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hourCycle: 'h23', hour12: false,
  }).formatToParts(new Date(ms));
  const g = (k) => (parts.find((p) => p.type === k)?.value ?? '');
  return `${g('year')}-${g('month')}-${g('day')} ${g('hour')}:${g('minute')}:${g('second')}`;
}

/**
 * 「会话内只注入一次」门卫（v0.7）。key 变化重算；空文本不记忆（下次继续试）。
 */
export function snapshotOnce(gate, key, compute) {
  if (gate.key === key) return gate.text;
  const text = compute();
  if (text) {
    gate.key = key;
    gate.text = text;
  }
  return text;
}

/**
 * v0.9 主快照：读会话锁决定注入内容。返回 '' 表示工作区未就绪（不注入，零成本）。
 */
export function buildLockSnapshot(dir, lock, cfg = {}, sessionFileRel) {
  if (!dir) return '';
  if (!existsSync(join(dir, SCENES_DIR))) return ''; // 机制未安装（无 scenes/）→ 不注入
  const locked = lock ? safeSceneName(lock) : '';
  const rel = sessionFileRel || ('会话/' + safeSessionFileName('?') + '.md');
  const parts = [buildJudgeNote(locked, rel), buildLockState(locked, rel)];
  const index = buildSceneIndex(dir);
  if (index) {
    parts.push('场景索引（判定第 2 档模型分类的输入：全部可判定场景的触发段，按级别排序；休眠与下划线文件不进索引）：\n\n' + index);
  }
  if (locked) {
    const sceneRel = SCENES_DIR + '/' + locked + '.md';
    const content = readNow(join(dir, sceneRel));
    if (content == null) {
      parts.push(`本会话锁定场景 ${locked}，但工作区没有 ${sceneRel}（场景文件缺失；请按协议处理，或开新会话重新判定）。`);
    } else {
      const body = capBody(content, Number(cfg.maxSceneBytes) || DEFAULT_MAX_SCENE_BYTES, sceneRel);
      parts.push(`下面是工作区 ${sceneRel} 的场景约定，由 dsh-scene-indicator 自动注入（本会话锁定场景：${locked}）：\n\n${body}`);
      if (cfg.includeStateFile !== false) {
        const stateFile = declaredStateFile(content);
        if (stateFile) {
          const stateText = readNow(join(dir, stateFile));
          if (stateText != null) {
            parts.push(`下面是该场景的状态文件 ${stateFile}（进度 / 交接 / 最近操作对象；协议要求每轮更新，完整内容以文件为准）：\n\n${capBody(stateText, Number(cfg.maxStateBytes) || DEFAULT_MAX_STATE_BYTES, stateFile)}`);
            parts.push(buildUsageMeter(content.length, stateText.length, cfg));
          }
        }
      }
    }
  }
  const candidate = readNow(join(dir, SCENES_DIR, CANDIDATE_FILE));
  if (candidate != null) {
    const relCandidate = SCENES_DIR + '/' + CANDIDATE_FILE;
    parts.push(`候选场景清单 ${relCandidate}（判定「同一主题第 2 次出现」的唯一依据；命中 = 第 2 次，直接建场景）：\n\n${capBody(candidate, CANDIDATE_MAX_BYTES, relCandidate)}`);
  }
  return parts.join('\n\n');
}

function json(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
    'access-control-allow-origin': '*',
  });
  res.end(body);
}

/** 读请求体（限制大小），JSON 解析失败报人话错误。 */
function readBody(req, max = SETTINGS_MAX_BODY) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > max) {
        reject(new Error('请求体太大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text) return resolve({});
      try { resolve(JSON.parse(text)); } catch { reject(new Error('请求体不是合法 JSON')); }
    });
    req.on('error', reject);
  });
}

/** 从 message 对象取纯文本（content 可能是数组块，也可能是字符串；跳过思考块与无文本块）。 */
export function messageText(message) {
  if (!message) return '';
  const c = message.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    return c.map((b) => {
      if (!b || b.type === 'reasoning') return '';
      return typeof b.text === 'string' ? b.text : '';
    }).join('');
  }
  return '';
}

export function apply(ctx) {
  const disposers = [];
  let lastSessionId = null;
  let wired = false;
  let settingsUrl = null;

  // ---------- v0.9：会话事件（最近活跃 + 轮数 + 偏离原料 + 问答留痕） ----------
  const qaStates = new Map();   // sessionId -> { q, a, turn, lastUser }
  const nudgeTurns = new Map(); // sessionId -> 用户消息计数

  if (typeof ctx.on === 'function') {
    try {
      const offSessionEvent = ctx.on('session/event', (session, event) => {
        try {
          const id = session?.header?.id ?? session?.id;
          if (id) lastSessionId = id;
          if (!event || typeof event.type !== 'string') return;
          if (event.type === 'user/message' && event?.data?.source?.kind === 'user') {
            if (!id) return;
            const st = qaStates.get(id) ?? { q: '', a: '', turn: 0, lastUser: '' };
            // user/message 的 data 本身就是消息（含 content）；assistant/message 才是 data.message
            const text = messageText(event?.data?.message ?? event?.data) || '';
            st.q = text;
            st.a = '';
            st.turn += 1;
            st.lastUser = String(text).slice(0, 500);
            qaStates.set(id, st);
            nudgeTurns.set(id, (nudgeTurns.get(id) ?? 0) + 1);
          } else if (event.type === 'assistant/message') {
            if (!id) return;
            const st = qaStates.get(id);
            if (st) st.a += messageText(event?.data?.message);
          } else if (event.type === 'turn/end') {
            if (!id) return;
            const st = qaStates.get(id);
            if (!st) return;
            if (st.q) {
              try {
                if (readSceneConfig().qaLogEnabled !== false) {
                  const wd = serviceOf(ctx, 'workingDirectory');
                  let lock = null;
                  if (wd && typeof wd.get === 'function') {
                    let dir = null;
                    try { dir = wd.get(session); } catch { dir = null; }
                    if (dir) lock = readSessionLock(dir, id);
                  }
                  const path = qaLogPath();
                  rotateIfOversize(path);
                  appendFileSync(path, buildQaLine(Date.now(), lock, st.turn, st.q, st.a, event?.data?.reason) + '\n', 'utf8');
                }
              } catch { /* 留痕失败不影响主流程 */ }
            }
            st.q = '';
            st.a = '';
          }
        } catch { /* 事件处理失败静默 */ }
      });
      if (typeof offSessionEvent === 'function') disposers.push(offSessionEvent);
    } catch { /* 没有 session/event：留痕与徽章无数据，静默 */ }
  }

  /** 会话 id（恢复同一会话 id 不变，锁不丢）。 */
  function sessionIdOf(agent) {
    return agent?.session?.header?.id ?? agent?.session?.id ?? '';
  }

  /** 冷启动兜底：枚举活会话做种子 + 顺手清理过期锁文件。 */
  async function seedSessionId() {
    if (lastSessionId) return;
    const sessions = serviceOf(ctx, 'sessions');
    const wd = serviceOf(ctx, 'workingDirectory');
    if (!sessions || typeof sessions.list !== 'function') return;
    if (!wd || typeof wd.get !== 'function') return;
    try {
      const list = await sessions.list();
      const arr = Array.isArray(list)
        ? list
        : (list && typeof list.values === 'function' ? [...list.values()] : []);
      for (const s of arr) {
        if (!s) continue;
        let dir = null;
        try { dir = wd.get(s); } catch { continue; }
        if (!dir) continue;
        try { cleanStaleSessionFiles(dir); } catch { /* ignore */ }
        const id = s.header?.id ?? s.id;
        if (id && !lastSessionId) lastSessionId = id;
      }
    } catch { /* 枚举失败：静默，等 session/event */ }
  }
  void seedSessionId();

  /** 读某会话的场景锁（徽章 API 与设置页诊断用）。 */
  async function readLockOf(sessionId) {
    if (!sessionId) return { available: false, reason: 'no-active-session' };
    const sc = serviceOf(ctx, 'sessionController');
    const wd = serviceOf(ctx, 'workingDirectory');
    let session = null;
    if (sc && typeof sc.resolveAgent === 'function') {
      try {
        session = (await sc.resolveAgent(sessionId))?.agent?.session ?? null;
      } catch { session = null; }
    }
    if (!session) return { available: false, reason: 'session-unresolved' };
    let dir = null;
    try {
      dir = wd && typeof wd.get === 'function' ? wd.get(session) : null;
    } catch { dir = null; }
    if (!dir) return { available: false, reason: 'no-working-directory' };
    const lock = readSessionLock(dir, sessionId);
    if (!lock) return { available: false, reason: 'no-lock', dir };
    return { available: true, dir, scene: lock, lock };
  }

  async function readScene() {
    if (!lastSessionId) await seedSessionId();
    return readLockOf(lastSessionId);
  }

  /** webCtx 是注入了 webServer 的上下文；返回清理函数，失败返回 null。 */
  function setupWeb(webCtx) {
    const webServer = serviceOf(webCtx, 'webServer');
    if (!webServer || typeof webServer.register !== 'function') return null;

    const handle = async (req, res) => {
      try {
        const url = new URL(req.url || '/', 'http://127.0.0.1');
        const branch = classifyPath(url.pathname);
        if (branch === 'page') {
          if (url.searchParams.get('token') !== SETTINGS_TOKEN) return json(res, 403, { error: 'token 无效' });
          const html = settingsPageHtml(SETTINGS_TOKEN);
          res.writeHead(200, {
            'content-type': 'text/html; charset=utf-8',
            'cache-control': 'no-store',
            'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'",
          });
          res.end(html);
          return;
        }
        if (branch === 'settings-api') {
          if (req.headers['x-settings-token'] !== SETTINGS_TOKEN) return json(res, 401, { error: 'token 无效' });
          const action = url.pathname.slice(SETTINGS_API.length);
          if (req.method === 'GET' && action === '/state') {
            const scene = await readScene();
            return json(res, 200, {
              config: readSceneConfig(),
              diag: {
                wired,
                registeredAgents: perAgentOffs.size,
                scene: scene?.available ? scene.scene : null,
                updatedAt: null,
              },
            });
          }
          if (req.method === 'POST' && action === '/save') {
            const body = await readBody(req);
            if (!body || typeof body !== 'object') throw new Error('请求体必须是对象');
            return json(res, 200, { config: writeSceneConfig(body) });
          }
          return json(res, 404, { error: 'not found' });
        }
        // ---- 徽章数据（会话锁；客户端优先走 wire/view，此 API 供诊断兜底） ----
        if (branch !== 'badge-api') return json(res, 404, { error: 'not found' });
        const action = url.pathname.slice(API_PREFIX.length);
        if (req.method === 'GET' && action === '/state') {
          const q = url.searchParams.get('sessionId');
          const scene = q ? await readLockOf(q) : await readScene();
          return json(res, 200, { ...scene, config: readSceneConfig() });
        }
        return json(res, 404, { error: 'not found' });
      } catch (e) {
        const message = String(e?.message ?? e).slice(0, 300);
        if (!res.headersSent) json(res, 400, { error: message });
        else res.end();
      }
    };

    const routeOffs = [];
    try {
      for (const prefix of ROUTE_PREFIXES) {
        routeOffs.push(webServer.register({ kind: 'prefix', path: prefix, handler: handle }));
      }
    } catch (e) {
      for (const off of routeOffs) { try { off(); } catch { /* ignore */ } }
      ctx?.logger?.warn?.('[dsh-scene-indicator] route unavailable: ' + String(e?.message ?? e));
      return null;
    }

    const origin = webServer.getOrigin?.() || ('http://127.0.0.1:' + webServer.port);
    settingsUrl = origin + SETTINGS_PREFIX + '?token=' + SETTINGS_TOKEN;
    let offIndex = null;
    if (typeof webCtx.on === 'function') {
      try {
        offIndex = webCtx.on('webserver/index-inject', (table) => {
          table.push({ kind: 'global', name: INDEX_GLOBAL, value: { api: origin + API_PREFIX, settings: settingsUrl } });
        });
      } catch (e) {
        ctx?.logger?.warn?.('[dsh-scene-indicator] index injection unavailable: ' + String(e?.message ?? e));
      }
    }

    return () => {
      try { offIndex?.(); } catch { /* ignore */ }
      for (const off of routeOffs) {
        try { off(); } catch { /* ignore */ }
      }
    };
  }

  if (typeof ctx.inject === 'function') {
    try {
      const off = ctx.inject(['webServer'], (webCtx) => {
        const clean = setupWeb(webCtx);
        if (typeof clean === 'function') disposers.push(clean);
      });
      if (typeof off === 'function') disposers.push(off);
    } catch (e) {
      ctx?.logger?.warn?.('[dsh-scene-indicator] webServer injection failed: ' + String(e?.message ?? e));
    }
  } else {
    const clean = setupWeb(ctx);
    if (typeof clean === 'function') disposers.push(clean);
  }

  // ---------- v0.9：agent 作用域注入（主快照 + 四段辅助） ----------

  const perAgentOffs = new Map();   // agent -> [disposer]
  const snapshotGates = new Map();  // agent -> { key, text }
  const changeGates = new Map();    // agent -> { names, text }
  const driftGates = new Map();     // agent -> { sig, map }
  const hitMarks = new Map();       // agent -> 已记锁名
  const archivedLocks = new Map();  // agent -> 已执行流水归档的锁名

  function workingDirOf(agent) {
    const wd = serviceOf(ctx, 'workingDirectory');
    if (!wd || typeof wd.get !== 'function') return null;
    try { return wd.get(agent.session); } catch { return null; }
  }

  /** 流水自动归档：只做一次（锁出现后的首次注入）；失败静默。 */
  function archiveJournalOnce(agent, dir, lock) {
    try {
      if (archivedLocks.get(agent) === lock) return;
      const sceneRel = SCENES_DIR + '/' + safeSceneName(lock) + '.md';
      const content = readNow(join(dir, sceneRel));
      if (content == null) return;
      const stateFile = declaredStateFile(content);
      if (!stateFile) return;
      const statePath = join(dir, stateFile);
      const stateText = readNow(statePath);
      if (stateText == null) return;
      const moved = buildArchiveMove(dir, stateFile, stateText);
      if (!moved) { archivedLocks.set(agent, lock); return; }
      appendFileSync(join(dir, moved.archiveRel), '\n' + moved.toMoveText + '\n', 'utf8');
      writeFileSync(statePath, moved.newStateText, 'utf8');
      archivedLocks.set(agent, lock);
    } catch { /* 归档失败静默；下次会话首条再试 */ }
  }

  function wireSceneInjection() {
    if (typeof ctx.on !== 'function') return;

    const offCreated = ctx.on('agent/created', ({ agent }) => {
      try {
        const aCtx = agent?.ctx;
        if (!aCtx || perAgentOffs.has(agent)) return;
        const sp = serviceOf(aCtx, 'systemPrompt');
        if (!sp || typeof sp.context !== 'function') {
          try {
            ctx?.logger?.warn?.('[dsh-scene-indicator] systemPrompt unavailable for agent scope; scene injection skipped');
          } catch { /* ignore */ }
          return;
        }
        const offs = [];
        // 顺手清理该会话工作区的过期锁文件（agent/created 时按规格执行）
        try {
          const dir0 = workingDirOf(agent);
          if (dir0) cleanStaleSessionFiles(dir0);
        } catch { /* ignore */ }

        // ---- 主快照 scene:current ----
        const off = sp.context({
          name: SCENE_CONTEXT_NAME,
          order: SCENE_CONTEXT_ORDER,
          interpolate: false,
          required: true,
          text: () => {
            try {
              const cfg = readSceneConfig();
              if (!cfg.injectEnabled) return '';
              const dir = workingDirOf(agent);
              if (!dir) return '';
              const sid = sessionIdOf(agent);
              const rel = '会话/' + safeSessionFileName(sid) + '.md';
              const lock = readSessionLock(dir, sid);
              // 命中日志（v0.9：场景=会话锁；每个 agent 每个锁记一次）
              if (cfg.hitLogEnabled !== false && lock) {
                try {
                  if (hitMarks.get(agent) !== lock) {
                    hitMarks.set(agent, lock);
                    appendFileSync(hitsPath(), buildHitLine(lock) + '\n', 'utf8');
                  }
                } catch { /* ignore */ }
              }
              if (!cfg.injectOncePerSession) {
                if (lock) archiveJournalOnce(agent, dir, lock);
                return buildLockSnapshot(dir, lock, cfg, rel);
              }
              let gate = snapshotGates.get(agent);
              if (!gate) {
                gate = { key: '', text: '' };
                snapshotGates.set(agent, gate);
              }
              // 锁名进指纹：锁从无到有 → 重算一次并锁定最终文本（v0.9）
              const key = JSON.stringify([
                cfg.maxSceneBytes, cfg.maxStateBytes, cfg.includeStateFile,
                cfg.sceneBudgetBytes, cfg.stateBudgetBytes, lock ?? '',
              ]);
              return snapshotOnce(gate, key, () => {
                if (lock) archiveJournalOnce(agent, dir, lock);
                return buildLockSnapshot(dir, lock, cfg, rel);
              });
            } catch (e) {
              try {
                ctx?.logger?.warn?.('[dsh-scene-indicator] scene snapshot failed: ' + String(e?.message ?? e));
              } catch { /* ignore */ }
              return '';
            }
          },
        });
        if (typeof off === 'function') offs.push(off);

        // ---- scene:changes（v0.8 保留） ----
        try {
          const offChanges = sp.context({
            name: SCENE_CHANGES_NAME,
            order: SCENE_CHANGES_ORDER,
            interpolate: false,
            required: true,
            text: () => {
              try {
                if (!readSceneConfig().injectEnabled) return '';
                const dir = workingDirOf(agent);
                if (!dir) return '';
                const names = listSceneFiles(dir);
                if (names == null) return '';
                let gate = changeGates.get(agent);
                if (!gate) {
                  gate = { names, text: '' };
                  changeGates.set(agent, gate);
                  return '';
                }
                if (gate.names.join('\n') === names.join('\n')) return gate.text;
                const text = buildChangesText(diffSceneFiles(gate.names, names));
                gate.names = names;
                gate.text = text;
                return text;
              } catch { return ''; }
            },
          });
          if (typeof offChanges === 'function') offs.push(offChanges);
        } catch { /* ignore */ }

        // ---- scene:nudge（20/30 轮提示） ----
        try {
          const offNudge = sp.context({
            name: SCENE_NUDGE_NAME,
            order: SCENE_NUDGE_ORDER,
            interpolate: false,
            required: true,
            text: () => {
              try {
                if (!readSceneConfig().injectEnabled) return '';
                const sid = sessionIdOf(agent);
                const turns = nudgeTurns.get(sid) ?? 0;
                return buildNudgeText(turns, readSceneConfig().maxTurnsPerSession);
              } catch { return ''; }
            },
          });
          if (typeof offNudge === 'function') offs.push(offNudge);
        } catch { /* ignore */ }

        // ---- scene:drift（词表保守偏离拦截） ----
        try {
          const offDrift = sp.context({
            name: SCENE_DRIFT_NAME,
            order: SCENE_DRIFT_ORDER,
            interpolate: false,
            required: true,
            text: () => {
              try {
                if (!readSceneConfig().injectEnabled) return '';
                const dir = workingDirOf(agent);
                if (!dir) return '';
                const sid = sessionIdOf(agent);
                const st = qaStates.get(sid);
                const userText = st?.lastUser ?? '';
                if (!userText) return '';
                const names = listSceneFiles(dir);
                if (names == null) return '';
                const sig = names.join('\n');
                let gate = driftGates.get(agent);
                if (!gate || gate.sig !== sig) {
                  gate = { sig, map: buildKeywordMap(dir) };
                  driftGates.set(agent, gate);
                }
                const lock = readSessionLock(dir, sid);
                return buildDriftText(userText, lock, gate.map);
              } catch { return ''; }
            },
          });
          if (typeof offDrift === 'function') offs.push(offDrift);
        } catch { /* ignore */ }

        // ---- scene:compress（压缩工单） ----
        try {
          const offCompress = sp.context({
            name: SCENE_COMPRESS_NAME,
            order: SCENE_COMPRESS_ORDER,
            interpolate: false,
            required: true,
            text: () => {
              try {
                if (!readSceneConfig().injectEnabled) return '';
                const dir = workingDirOf(agent);
                if (!dir) return '';
                const ticket = readNow(compressTicketPath(dir));
                return ticket && ticket.trim() ? buildCompressNote(ticket.trim()) : '';
              } catch { return ''; }
            },
          });
          if (typeof offCompress === 'function') offs.push(offCompress);
        } catch { /* ignore */ }

        perAgentOffs.set(agent, offs);
        try {
          ctx?.logger?.info?.('[dsh-scene-indicator] scene context registered for agent ' + String(agent?.id ?? sessionIdOf(agent) ?? '?'));
        } catch { /* ignore */ }
      } catch (e) {
        try {
          ctx?.logger?.warn?.('[dsh-scene-indicator] scene injection failed for agent: ' + String(e?.message ?? e));
        } catch { /* ignore */ }
      }
    });
    if (typeof offCreated === 'function') {
      disposers.push(offCreated);
      wired = true;
    }

    const offDisposed = ctx.on('agent/disposed', ({ agent }) => {
      perAgentOffs.delete(agent);
      snapshotGates.delete(agent);
      changeGates.delete(agent);
      driftGates.delete(agent);
      hitMarks.delete(agent);
      archivedLocks.delete(agent);
      const sid = sessionIdOf(agent);
      if (sid) {
        qaStates.delete(sid);
        nudgeTurns.delete(sid);
      }
    });
    if (typeof offDisposed === 'function') disposers.push(offDisposed);
  }

  try {
    wireSceneInjection();
    try {
      ctx?.logger?.info?.('[dsh-scene-indicator] scene injection wired (v0.9.0, session-lock + judge-note + scene-index + scene-file + state-file + candidate-list + changes + nudge + drift + compress + qa-log + hit-log)');
    } catch { /* ignore */ }
  } catch (e) {
    ctx?.logger?.warn?.('[dsh-scene-indicator] scene injection unavailable: ' + String(e?.message ?? e));
  }

  // ---------- v0.9：徽章 wire.view 投影注册（客户端 useProjection('sceneLock')） ----------
  try {
    const spj = serviceOf(ctx, 'sessionProjections');
    if (spj && typeof spj.register === 'function') {
      Promise.resolve(spj.register(sceneLockProjectionDefinition)).catch((e) => {
        try {
          ctx?.logger?.warn?.('[dsh-scene-indicator] sceneLock projection unavailable: ' + String(e?.message ?? e));
        } catch { /* ignore */ }
      });
    } else {
      try {
        ctx?.logger?.warn?.('[dsh-scene-indicator] sessionProjections service unavailable; badge falls back to per-session API poll');
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }

  // ---------- v0.3：设置页工具 ----------
  void (async () => {
    try {
      const tools = serviceOf(ctx, 'tools');
      if (!tools || typeof tools.register !== 'function') return;
      let defineTool = null;
      try {
        const mod = await import('@deepseek-ai/dsh-tools');
        defineTool = mod?.defineTool ?? null;
      } catch { defineTool = null; }
      if (!defineTool) return;
      const offTool = tools.register(defineTool({
        name: 'scene_indicator_settings',
        description: 'Open the local dsh-scene-indicator settings page (badge on/off, injection on/off, '
          + 'once-per-session injection, injection size caps, turn nudge threshold, budgets, logs, poll interval, diagnostics). '
          + 'Returns a tokenized local URL; settings take effect immediately.',
        parameters: {},
        output: {
          schema: {
            type: 'object',
            additionalProperties: false,
            properties: {
              url: { type: 'string', required: true },
              available: { type: 'boolean', required: true },
              text: { type: 'string', required: true },
            },
          },
          render(_args, value) {
            return [{ type: 'text', text: value.text }];
          },
        },
        timeoutMs: 10_000,
        isConcurrencySafe() { return true; },
        async execute() {
          if (!settingsUrl) {
            return {
              url: '',
              available: false,
              text: '设置页不可用：当前宿主没有本机 webServer（CLI 模式无页面）。'
                + '配置可手改 ' + readSceneConfig().path + ' 后重启生效。',
            };
          }
          return {
            url: settingsUrl,
            available: true,
            text: [
              '场景指示器设置页：',
              settingsUrl,
              '在浏览器打开；URL 里的 token 只在本机有效。',
              '设置保存到 scene-indicator.json，立即生效（注入下一步准入、徽章下一轮询）。',
            ].join('\n'),
          };
        },
      }));
      if (typeof offTool === 'function') disposers.push(offTool);
    } catch { /* 工具入口失败不影响徽章与注入 */ }
  })();

  return () => {
    for (const offs of perAgentOffs.values()) {
      for (const off of offs) {
        try { off(); } catch { /* ignore */ }
      }
    }
    perAgentOffs.clear();
    snapshotGates.clear();
    changeGates.clear();
    driftGates.clear();
    hitMarks.clear();
    archivedLocks.clear();
    qaStates.clear();
    nudgeTurns.clear();
    for (const dispose of disposers.reverse()) {
      try { dispose(); } catch { /* ignore */ }
    }
  };
}
