/**
 * settings.js — 插件设置：配置读写（~/.dsh/scene-indicator.json）与校验。
 *
 * 设计沿用 dsh-video-storyboard 的验证过的模式：
 *  - 配置是本地 JSON 文件，页面只改文件，运行逻辑按 mtime/每次现读取值；
 *  - 未知字段保留、坏值回默认、写文件用临时文件 + rename 原子替换；
 *  - 没有秘密字段（无 key），GET 可以全量返回。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

/** 默认值；与历史行为保持一致（V0 的 30s 轮询；状态文件注入上限 2026-12-01 用户定 16KB）。 */
export const DEFAULTS = Object.freeze({
  badgeEnabled: true,
  injectEnabled: true,
  injectOncePerSession: true,
  maxSceneBytes: 8192,
  maxStateBytes: 16384,
  includeStateFile: true,
  hitLogEnabled: true,
  qaLogEnabled: true,
  maxTurnsPerSession: 20,
  sceneBudgetBytes: 4096,
  stateBudgetBytes: 10240,
  pollMs: 30000,
});

export const LIMITS = Object.freeze({
  maxSceneBytes: { min: 1024, max: 65536 },
  maxStateBytes: { min: 512, max: 32768 },
  maxTurnsPerSession: { min: 0, max: 100 },
  sceneBudgetBytes: { min: 1024, max: 16384 },
  stateBudgetBytes: { min: 2048, max: 32768 },
  pollMs: { min: 5000, max: 300000 },
});

export function dshHome(env = process.env) {
  return env.DSH_HOME || join(env.USERPROFILE || env.HOME || homedir(), '.dsh');
}

export function configPath(env = process.env) {
  return join(dshHome(env), 'scene-indicator.json');
}

/** 读一个 JSON 对象；坏文件返回 {} 并留下人话错误。 */
function readObject(path) {
  if (!existsSync(path)) return { data: {}, error: null, exists: false };
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { data: {}, error: '配置文件不是 JSON 对象', exists: true };
    }
    return { data: raw, error: null, exists: true };
  } catch (e) {
    return { data: {}, error: `JSON 解析失败：${e?.message ?? e}`, exists: true };
  }
}

/** 原子写；父目录不存在就建。 */
function writeObject(path, data) {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
    renameSync(tmp, path);
  } finally {
    if (existsSync(tmp)) rmSync(tmp, { force: true });
  }
}

function bool(value, field) {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') throw new Error(`${field} 必须是布尔值`);
  return value;
}

function intIn(value, field, limits) {
  if (value === undefined) return undefined;
  if (value === '' || value === null) return undefined; // 清掉 = 恢复默认
  const n = Number(value);
  if (!Number.isInteger(n) || n < limits.min || n > limits.max) {
    throw new Error(`${field} 必须是 ${limits.min}-${limits.max} 的整数`);
  }
  return n;
}

/** 读配置并与默认值合并；坏值回落默认（不抛，避免一次手改搞挂注入）。 */
export function readSceneConfig(env = process.env) {
  const { data, error, exists } = readObject(configPath(env));
  const out = { ...DEFAULTS };
  if (typeof data.badgeEnabled === 'boolean') out.badgeEnabled = data.badgeEnabled;
  if (typeof data.injectEnabled === 'boolean') out.injectEnabled = data.injectEnabled;
  if (typeof data.injectOncePerSession === 'boolean') out.injectOncePerSession = data.injectOncePerSession;
  if (typeof data.includeStateFile === 'boolean') out.includeStateFile = data.includeStateFile;
  if (typeof data.hitLogEnabled === 'boolean') out.hitLogEnabled = data.hitLogEnabled;
  if (typeof data.qaLogEnabled === 'boolean') out.qaLogEnabled = data.qaLogEnabled;
  for (const key of ['maxSceneBytes', 'maxStateBytes', 'maxTurnsPerSession', 'sceneBudgetBytes', 'stateBudgetBytes', 'pollMs']) {
    const n = Number(data[key]);
    if (Number.isInteger(n) && n >= LIMITS[key].min && n <= LIMITS[key].max) out[key] = n;
  }
  return { ...out, path: configPath(env), exists, error };
}

/** 写入设置页字段；未知字段原样保留；空值删除该键恢复默认。 */
export function writeSceneConfig(patch = {}, env = process.env) {
  const path = configPath(env);
  const { data } = readObject(path);
  const next = { ...data };
  const badgeEnabled = bool(patch.badgeEnabled, 'badgeEnabled');
  const injectEnabled = bool(patch.injectEnabled, 'injectEnabled');
  const injectOncePerSession = bool(patch.injectOncePerSession, 'injectOncePerSession');
  const includeStateFile = bool(patch.includeStateFile, 'includeStateFile');
  const hitLogEnabled = bool(patch.hitLogEnabled, 'hitLogEnabled');
  const qaLogEnabled = bool(patch.qaLogEnabled, 'qaLogEnabled');
  if (badgeEnabled !== undefined) {
    if (badgeEnabled === DEFAULTS.badgeEnabled) delete next.badgeEnabled;
    else next.badgeEnabled = badgeEnabled;
  }
  if (injectEnabled !== undefined) {
    if (injectEnabled === DEFAULTS.injectEnabled) delete next.injectEnabled;
    else next.injectEnabled = injectEnabled;
  }
  if (injectOncePerSession !== undefined) {
    if (injectOncePerSession === DEFAULTS.injectOncePerSession) delete next.injectOncePerSession;
    else next.injectOncePerSession = injectOncePerSession;
  }
  if (includeStateFile !== undefined) {
    if (includeStateFile === DEFAULTS.includeStateFile) delete next.includeStateFile;
    else next.includeStateFile = includeStateFile;
  }
  if (hitLogEnabled !== undefined) {
    if (hitLogEnabled === DEFAULTS.hitLogEnabled) delete next.hitLogEnabled;
    else next.hitLogEnabled = hitLogEnabled;
  }
  if (qaLogEnabled !== undefined) {
    if (qaLogEnabled === DEFAULTS.qaLogEnabled) delete next.qaLogEnabled;
    else next.qaLogEnabled = qaLogEnabled;
  }
  for (const key of ['maxSceneBytes', 'maxStateBytes', 'maxTurnsPerSession', 'sceneBudgetBytes', 'stateBudgetBytes', 'pollMs']) {
    if (patch[key] === undefined) continue;
    if (patch[key] === '' || patch[key] === null) {
      delete next[key];
      continue;
    }
    const n = intIn(patch[key], key, LIMITS[key]);
    if (n === DEFAULTS[key]) delete next[key];
    else next[key] = n;
  }
  writeObject(path, next);
  return readSceneConfig(env);
}
