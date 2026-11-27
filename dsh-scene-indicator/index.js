/**
 * dsh-scene-indicator 宿主半侧：
 *  - 监听 session/event 记录最近活跃会话
 *  - 经 workingDirectory.get(session) 找到会话工作区，读 状态.md
 *  - 在 GUI 的 webServer 上挂 /dsh-scene-indicator/api/state，
 *    并通过 webserver/index-inject 把 API 地址注入页面全局（徽章用）
 *  - v0.2 新增「真正拦截注入」：在每个 agent 的作用域注册动态运行时上下文
 *    （systemPrompt.context），宿主在每次步骤准入前重新求值，把 状态.md
 *    指向的场景文件内容作为 runtime-context 快照注入会话。
 *  - v0.4 新增「每轮判定强化」：快照改为四段——判定提示（静态，点破「注入
 *    标签 ≠ 判定结论」）→ 场景约定文件 → 场景状态文件（场景头部声明了
 *    「状态文件」才注入）→ 候选清单。候选清单变化罕见；状态文件按协议每轮
 *    更新，所以带状态文件的场景每轮会追加一条替换快照——这是「AI 每轮都
 *    带着最新进度」的刻意代价，可在设置页关掉（injectStateFile=false）。
 *  - v0.4.1 修复设置页 404：设置页与 API 是平级路径，此前只给 API 注册了
 *    webServer 路由前缀（点徽章打开设置页必 404）；现在两个前缀都注册，
 *    路径分发抽成 classifyPath 并有回归测试。
 *  - v0.5 判定第 2 档从「关键词两轮」升级为「模型分类」：快照新增第五段
 *    「场景索引」——全部常用/冷门场景的触发段（按级别排序，休眠与下划线
 *    文件不进索引），AI 对照索引做语义分类，不再逐文件关键词匹配。
 *    分类由主 agent 的判定步承担（本身就是一次模型推理），不做独立调用。
 *  - v0.6 徽章数据源不再按时间回落：徽章永远显示「本轮」（超过 24 小时标
 *    「N 天前」），只有本轮缺失才显示粘性（标「粘性」）；注入侧保持 24 小时
 *    回落（新会话隔天注入主线场景比注入昨天的插曲更合理）。parseStatus
 *    拆出徽章专用字段（badgeScene/badgeSource/badgeFresh/badgeUpdatedAt）。
 *
 * webServer 冷启动时可能晚于本插件就绪（激活顺序不保证），
 * 所以像 dsh-video-storyboard 的 settings 页那样用 ctx.inject(['webServer'])
 * 动态注入：服务一到就把路由挂上，而不是 apply 时一次硬探测就放弃。
 * （2026-11-17 实报：重启后徽章消失，API 404，插件行却 active——就是时序问题。）
 *
 * 注入侧的机制依据（对着安装里的源码核对的，2026-11-17）：
 *  - agent/created 是 serial 事件，监听器抛错会失败整个会话创建 → 监听器内部
 *    必须吞掉一切异常；
 *  - agent.ctx.systemPrompt.context() 是作用域注册，随 agent 销毁自动解绑；
 *    text 支持同步函数，loop 在 assemble 与每次准入刷新（refreshContext）时
 *    重新求值，空字符串不注入；
 *  - loop 的 RuntimeContextProjection 用深比较抑制：快照文本不变就不追加消息
 *    （零 token），变了才追加一条「替换此前快照」的 user 消息。所以快照文本里
 *    绝不能带「本轮时间/依据」这类每轮必变的值，否则每轮都会追加一条。
 */
import { readFile } from 'node:fs/promises';
import { readdirSync, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { readSceneConfig, writeSceneConfig } from './settings.js';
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
const STATUS_FILE = '状态.md';
const SCENES_DIR = 'scenes';
const SCENE_CONTEXT_NAME = 'scene:current';
/** 紧跟工作区/沙箱/审批等运行时上下文之后（130），在进程级路径（200）之前。 */
const SCENE_CONTEXT_ORDER = 130;
/** 注入字节上限默认值（设置页可改，见 settings.js）。 */
const DEFAULT_MAX_SCENE_BYTES = 8192;
/** 场景状态文件注入的默认字节上限（设置页可改）。 */
const DEFAULT_MAX_STATE_BYTES = 8192;
/** 候选清单注入字节上限（固定；清单不设行数上限、靠 7 天清理，超字节上限才截断）。 */
const CANDIDATE_MAX_BYTES = 4096;
const CANDIDATE_FILE = '_候选.md';
/** 场景索引（模型分类输入）注入字节上限；索引只在 scenes/ 目录变化时变。 */
const INDEX_MAX_BYTES = 4096;
/** 「本轮」超过 24 小时失效，回落到粘性场景（防 AI 忘了更新本轮时快照永远陈旧）。 */
const TURN_FRESH_MS = 24 * 3600 * 1000;

/**
 * 每轮判定提示：静态文本，不带时间、不带场景名——否则快照每轮变化。
 * 它存在的理由是实测病根：模型把注入的「当前场景：X」当成已完成的判定，
 * 于是沿用旧标签不再重判。这里必须点破：标签只是上轮落盘结果。
 */
const JUDGE_NOTE = [
  '⚠ 场景判定提示（每轮生效）：',
  '- 下面的「当前场景」只是上轮判定落盘的结果，不是本轮判定。每条用户消息都要按工作区 AGENTS.md 协议重新判定场景：路径 > 模型分类（对照下方场景索引做语义分类） > 粘性 > 兜底，命中即停；分类拿不准就走 _通用，不要硬选。',
  '- 判定完把结果写进根 状态.md 的「本轮」三行；回答完按协议把一句话结论写进场景状态文件（新会话第一条还要先读状态文件）。',
  '- 回复前自检：本轮主题要不要在 scenes/_候选.md 落一条；命中清单 = 同一主题第 2 次出现，直接建场景。',
].join('\n');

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

export function parseStatus(text) {
  if (!text) return null;
  const pick = (re) => {
    const m = text.match(re);
    return m ? m[1].trim() : '';
  };
  // 「本轮」三行允许列表格式（`- 本轮场景：xxx`）或裸行格式（`本轮场景：xxx`）。
  // 只容忍行首一个列表标记，且空白只吃空格/Tab——不能吃换行，
  // 否则 `\s*` 会跨行贪婪匹配到别的段里的同名行。
  const LIST = '(?:[-*][ \\t]*)?';
  const stickyScene = pick(new RegExp('^' + LIST + '当前场景[:：]\\s*(.+)$', 'm'));
  const turnScene = pick(new RegExp('^' + LIST + '本轮场景[:：]\\s*(.+)$', 'm'));
  // 「本轮」超过 24 小时失效：注入回落粘性（防 AI 忘了更新本轮时快照永远陈旧）。
  let turnFresh = false;
  let turnTime = '';
  if (turnScene) {
    turnTime = pick(new RegExp('^' + LIST + '本轮时间[:：]\\s*(.+)$', 'm'));
    const t = Date.parse(turnTime.replace(' ', 'T'));
    turnFresh = Number.isFinite(t) && Date.now() - t < TURN_FRESH_MS;
  }
  // 注入场景（v0.5 口径不变）：本轮新鲜优先，否则回落粘性。
  const scene = (turnScene && turnFresh) ? turnScene : (stickyScene || '');
  // 徽章场景（v0.6）：有本轮就显示本轮（带新鲜度标记），不按时间回落；
  // 只有本轮缺失才显示粘性（按缺失回落），供纯粘性工作区使用。
  const badgeScene = turnScene || stickyScene || '';
  const badgeSource = turnScene ? 'turn' : (stickyScene ? 'sticky' : '');
  if (!scene && !badgeScene) return null;
  const out = {
    scene,
    basis: '',
    updatedAt: '',
    sticky: stickyScene || '',
    badgeScene,
    badgeSource,
    badgeFresh: turnScene ? turnFresh : null,
    badgeUpdatedAt: turnScene ? turnTime : '',
  };
  if (turnScene && turnFresh) {
    out.basis = pick(new RegExp('^' + LIST + '本轮依据[:：]\\s*(.+)$', 'm'));
    out.updatedAt = turnTime;
  } else if (stickyScene) {
    out.basis = pick(new RegExp('^' + LIST + '依据[:：]\\s*(.+)$', 'm'));
    out.updatedAt = pick(new RegExp('^' + LIST + '更新时间[:：]\\s*(.+)$', 'm'));
  }
  return out;
}

/**
 * 同步读文件，每次现读、不缓存：快照提供者在每次步骤准入时被调用，文件都是
 * 几 KB 的小文件，现读的成本可忽略；而 mtime+size 缓存有一个真实存在的坑——
 * 同毫秒（同 tick）内连续重写同尺寸文件会命中旧内容，AI 用工具快速连续编辑
 * 状态.md 时就会注入过期场景。宁可每次读，也不要陈旧读。
 * 读失败返回 null（文件可能稍后被创建/修复）。
 */
function readNow(path) {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

/**
 * 路径 → 处理分支（web 处理函数与回归测试共用）。
 * v0.4.1 修复：设置页与 API 是平级路径，v0.3.0~0.4.0 只给 API 注册了路由
 * 前缀，设置页永远 404；现在两个前缀都注册，本函数保证每个分支都被覆盖。
 */
export function classifyPath(pathname) {
  if (pathname === SETTINGS_PREFIX) return 'page';
  if (pathname.startsWith(SETTINGS_API + '/')) return 'settings-api';
  if (pathname.startsWith(API_PREFIX + '/')) return 'badge-api';
  return null;
}

/** 场景名要拼进文件路径：拒绝路径分隔符和 Windows 非法字符，防目录穿越。 */
function safeSceneName(scene) {
  const s = String(scene ?? '').trim();
  if (!s || s.length > 64) return '';
  if (/[\\/:*?"<>|]/.test(s) || s === '.' || s === '..') return '';
  return s;
}

/**
 * 场景索引：所有可判定场景（常用/冷门）的「触发」段 + 级别，供判定第 2 档
 * 模型语义分类使用。「休眠」级只认路径与粘性，不进索引；下划线开头的机制
 * 文件（_通用/_模板/_候选/_归档）与 README.md（scenes/ 的说明文档）不进
 * 索引。索引只在 scenes/ 变化时变，快照深比较下场景不变时零额外 token。
 */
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
    // 触发标题必须独占行首（^），防止匹配到正文/表格里被反引号引用的 `## 触发` 字样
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

/**
 * 生成当前场景快照文本。返回 '' 表示工作区没有机制文件（不注入，零成本）。
 *
 * v0.5 起快照五段：判定提示（静态）→ 场景索引（模型分类输入）→ 场景约定
 * 文件 → 场景状态文件（场景头部声明「状态文件」才注入，可配置关掉）→ 候选
 * 清单。状态文件按协议每轮更新，因此带状态文件的场景快照每轮变化、每轮追加
 * 一条替换消息——这是「AI 每轮都带着最新进度、新会话自带前因后果」的刻意
 * 代价，设置页可关。
 *
 * 稳定性要求（其余部分）：判定提示与场景文件内容都是静态文本；候选清单只在
 * 登记 / 建场景时变；绝不包含本轮时间 / 依据——否则 AI 每轮更新 状态.md 都
 * 会让快照变化，日志和 token 都膨胀。
 */
export function buildSceneSnapshot(dir, opts = {}) {
  if (!dir) return '';
  const maxSceneBytes = Number.isFinite(opts.maxSceneBytes) ? opts.maxSceneBytes : DEFAULT_MAX_SCENE_BYTES;
  const maxStateBytes = Number.isFinite(opts.maxStateBytes) ? opts.maxStateBytes : DEFAULT_MAX_STATE_BYTES;
  const includeState = opts.includeStateFile !== false;
  const status = readNow(join(dir, STATUS_FILE));
  const parsed = status ? parseStatus(status) : null;
  if (!parsed || !parsed.scene) return '';
  const sceneName = safeSceneName(parsed.scene);
  if (!sceneName) return '';
  const relFile = SCENES_DIR + '/' + sceneName + '.md';
  const content = readNow(join(dir, relFile));
  const parts = [JUDGE_NOTE];
  // 场景索引：判定第 2 档（模型分类）的输入——全部常用/冷门场景的触发段。
  const index = buildSceneIndex(dir);
  if (index) {
    parts.push(`场景索引（判定第 2 档模型分类的输入：全部可判定场景的触发段，按级别排序；休眠与下划线文件不进索引）：\n\n${index}`);
  }
  if (content == null) {
    // 场景没有约定文件（如被删掉文件的临时场景）：只注入场景名，仍能告诉模型当前在哪个场景
    parts.push(`当前场景：${sceneName}\n\n（工作区没有 ${relFile}，dsh-scene-indicator 只注入场景名。）`);
  } else {
    const body = capBody(content, maxSceneBytes, relFile);
    parts.push(`当前场景：${sceneName}\n\n下面是工作区 ${relFile} 的场景约定，由 dsh-scene-indicator 自动注入并随 状态.md 更新：\n\n${body}`);
    // 场景状态文件：进度 / 交接 / 最近操作对象。新会话「前因后果」的来源。
    if (includeState) {
      const stateFile = declaredStateFile(content);
      if (stateFile) {
        const stateText = readNow(join(dir, stateFile));
        if (stateText != null) {
          parts.push(`下面是该场景的状态文件 ${stateFile}（进度 / 交接 / 最近操作对象；协议要求每轮更新，完整内容以文件为准）：\n\n${capBody(stateText, maxStateBytes, stateFile)}`);
        }
      }
    }
  }
  // 候选清单：判定「第 2 次出现」的唯一依据，注入后 AI 不必再自觉去读文件。
  const candidate = readNow(join(dir, SCENES_DIR, CANDIDATE_FILE));
  if (candidate != null) {
    const relCandidate = SCENES_DIR + '/' + CANDIDATE_FILE;
    parts.push(`候选场景清单 ${relCandidate}（判定「同一主题第 2 次出现」的唯一依据；命中 = 第 2 次，直接建场景）：\n\n${capBody(candidate, CANDIDATE_MAX_BYTES, relCandidate)}`);
  }
  return parts.join('\n\n');
}

/** 超长截断并注明完整文件位置。 */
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

function json(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body),
    // 桌面渲染器从自定义协议源（dsh-app://app）加载页面，绝对 URL 请求是跨源的；
    // 该接口只读、无密钥，放开 CORS 作为绝对地址兜底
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

export function apply(ctx) {
  const disposers = [];
  let lastSessionId = null;
  let wired = false;      // 注入监听器是否挂上（设置页诊断用）
  let settingsUrl = null; // webServer 到达后填设置页 URL（工具与徽章点击用）

  // ---------- v0：徽章数据（最近活跃会话 + webServer API） ----------

  // 最近活跃会话：跟会话日志走，不轮询（dsh-video-storyboard 验证过的模式）
  if (typeof ctx.on === 'function') {
    try {
      const offSessionEvent = ctx.on('session/event', (session) => {
        const id = session?.header?.id ?? session?.id;
        if (id) lastSessionId = id;
      });
      if (typeof offSessionEvent === 'function') disposers.push(offSessionEvent);
    } catch { /* 没有 session/event 的宿主：徽章无数据，静默 */ }
  }

  /**
   * 冷启动兜底：会话恢复时不重放 session/event（dsh-session 文档明确），
   * 所以重启后事件监听器可能一直拿不到会话 id。这里枚举活会话，
   * 取第一个工作区里有 状态.md 的作为种子（同工作区共享同一份场景文件）。
   */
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
        try {
          const text = await readFile(join(dir, STATUS_FILE), 'utf8');
          if (parseStatus(text)) {
            lastSessionId = s.header?.id ?? s.id;
            return;
          }
        } catch { /* 该会话工作区没有 状态.md，试下一个 */ }
      }
    } catch { /* 枚举失败：静默，等 session/event */ }
  }
  void seedSessionId();

  async function readScene() {
    if (!lastSessionId) await seedSessionId();
    if (!lastSessionId) return { available: false, reason: 'no-active-session' };
    const sc = serviceOf(ctx, 'sessionController');
    const wd = serviceOf(ctx, 'workingDirectory');
    let session = null;
    if (sc && typeof sc.resolveAgent === 'function') {
      try {
        session = (await sc.resolveAgent(lastSessionId))?.agent?.session ?? null;
      } catch { session = null; }
    }
    if (!session) return { available: false, reason: 'session-unresolved' };
    let dir = null;
    try {
      dir = wd && typeof wd.get === 'function' ? wd.get(session) : null;
    } catch { dir = null; }
    if (!dir) return { available: false, reason: 'no-working-directory' };
    let text = null;
    try {
      text = await readFile(join(dir, STATUS_FILE), 'utf8');
    } catch { /* 没有 状态.md */ }
    const parsed = parseStatus(text);
    if (!parsed) return { available: false, reason: 'no-scene', dir };
    return { available: true, dir, ...parsed };
  }

  /** webCtx 是注入了 webServer 的上下文；返回清理函数，失败返回 null。 */
  function setupWeb(webCtx) {
    const webServer = serviceOf(webCtx, 'webServer');
    if (!webServer || typeof webServer.register !== 'function') return null;

    const handle = async (req, res) => {
      try {
        const url = new URL(req.url || '/', 'http://127.0.0.1');
        const branch = classifyPath(url.pathname);
        // ---- 设置页（本机 token 校验；无密钥字段） ----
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
                updatedAt: scene?.available ? scene.updatedAt : null,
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
        // ---- 徽章数据 ----
        if (branch !== 'badge-api') return json(res, 404, { error: 'not found' });
        const action = url.pathname.slice(API_PREFIX.length);
        if (req.method === 'GET' && action === '/state') {
          const scene = await readScene();
          return json(res, 200, { ...scene, config: readSceneConfig() });
        }
        return json(res, 404, { error: 'not found' });
      } catch (e) {
        const message = String(e?.message ?? e).slice(0, 300);
        if (!res.headersSent) json(res, 400, { error: message });
        else res.end();
      }
    };

    // v0.4.1：设置页与 API 是平级路径（不像 video-storyboard 那样 API 挂在
    // 设置页路径之下），必须分别注册两个前缀——v0.3.0~0.4.0 只注册了 API
    // 前缀，点徽章打开的设置页永远 404。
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

  // webServer 可能晚于插件就绪：动态 inject，服务一到就挂（video-storyboard 同款模式）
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

  // ---------- v0.2：场景内容拦截注入（agent 作用域动态运行时上下文） ----------

  // agent -> 该 agent 作用域上场景上下文注册的 disposer。
  // 两份所有权：agent 销毁时 agent.ctx 自己解绑（我们只从表里删记录，不再调
  // disposer，避免双调）；插件卸载时由插件侧主动解绑（下方 dispose）。
  const perAgentOffs = new Map();

  function wireSceneInjection() {
    // 注意：这里绝不能急取 workingDirectory——本插件 apply 时该服务可能还没
    // 就绪（激活顺序不保证），急取为空会让 agent/created 监听器整个不注册，
    // 且静默无日志。workingDirectory 一律在快照求值里懒解析。
    if (typeof ctx.on !== 'function') return;

    const offCreated = ctx.on('agent/created', ({ agent }) => {
      // agent/created 是 serial 模式：监听器抛错会失败整个会话创建，
      // 所以这里一切异常都吞掉，只记日志。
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
        const off = sp.context({
          name: SCENE_CONTEXT_NAME,
          order: SCENE_CONTEXT_ORDER,
          interpolate: false, // 场景文件可能含 {{...}}，保持原样
          required: true,     // 即使宿主禁用可选运行时上下文，场景约定也要在
          text: () => {
            // 同步求值：每次 assemble 与准入刷新时被调用，必须快、绝不能抛。
            try {
              const cfg = readSceneConfig();
              if (!cfg.injectEnabled) return '';
              const wd = serviceOf(ctx, 'workingDirectory');
              if (!wd || typeof wd.get !== 'function') return '';
              let dir = null;
              try { dir = wd.get(agent.session); } catch { dir = null; }
              return dir ? buildSceneSnapshot(dir, cfg) : '';
            } catch (e) {
              try {
                ctx?.logger?.warn?.('[dsh-scene-indicator] scene snapshot failed: ' + String(e?.message ?? e));
              } catch { /* ignore */ }
              return '';
            }
          },
        });
        if (typeof off === 'function') {
          perAgentOffs.set(agent, off);
          try {
            ctx?.logger?.info?.('[dsh-scene-indicator] scene context registered for agent ' + String(agent?.id ?? agent?.session?.header?.id ?? '?'));
          } catch { /* ignore */ }
        }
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
      // agent.ctx 的作用域注册已随之解绑；这里只清记录，避免插件卸载时双调 disposer
      perAgentOffs.delete(agent);
    });
    if (typeof offDisposed === 'function') disposers.push(offDisposed);
  }

  try {
    wireSceneInjection();
    // 启动可观测性：监听器挂上没有，看宿主日志就知道（静默失败难查）
    try {
      ctx?.logger?.info?.('[dsh-scene-indicator] scene injection wired (v0.5.0, judge-note + scene-index + scene-file + state-file + candidate-list)');
    } catch { /* ignore */ }
  } catch (e) {
    ctx?.logger?.warn?.('[dsh-scene-indicator] scene injection unavailable: ' + String(e?.message ?? e));
  }

  // ---------- v0.3：设置页工具（AI/用户可打开本机设置页） ----------
  // 注册是异步的（动态 import dsh-tools），失败只影响工具入口，不影响徽章与注入；
  // 设置页仍可经徽章点击或注入的全局地址打开。
  void (async () => {
    try {
      const tools = serviceOf(ctx, 'tools');
      if (!tools || typeof tools.register !== 'function') return;
      let defineTool = null;
      try {
        const mod = await import('@deepseek-ai/dsh-tools');
        defineTool = mod?.defineTool ?? null;
      } catch { defineTool = null; }
      if (!defineTool) {
        try {
          ctx?.logger?.warn?.('[dsh-scene-indicator] dsh-tools unavailable; settings tool skipped');
        } catch { /* ignore */ }
        return;
      }
      const offTool = tools.register(defineTool({
        name: 'scene_indicator_settings',
        description: 'Open the local dsh-scene-indicator settings page (badge on/off, injection on/off, '
          + 'injection size cap, badge poll interval, diagnostics). Returns a tokenized local URL; '
          + 'settings take effect immediately.',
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
    } catch (e) {
      try {
        ctx?.logger?.warn?.('[dsh-scene-indicator] settings tool unavailable: ' + String(e?.message ?? e));
      } catch { /* ignore */ }
    }
  })();

  return () => {
    for (const off of perAgentOffs.values()) {
      try { off(); } catch { /* ignore */ }
    }
    perAgentOffs.clear();
    for (const dispose of disposers.reverse()) {
      try { dispose(); } catch { /* ignore */ }
    }
  };
}
