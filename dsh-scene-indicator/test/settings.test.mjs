/**
 * dsh-scene-indicator 设置模块回归测试：配置校验、默认值、原子写、坏文件容错。
 * 运行：ELECTRON_RUN_AS_NODE=1 "<DSH 可执行文件>" test/settings.test.mjs
 */
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const OLD_HOME = process.env.DSH_HOME;
const HOME = mkdtempSync(join(tmpdir(), 'dsh-scene-cfg-'));
process.env.DSH_HOME = HOME;

const s = await import(new URL('../settings.js', import.meta.url).href);
const cfgPath = s.configPath();

let pass = 0;
let fail = 0;
function ok(cond, label) {
  if (cond) { pass++; console.log('PASS ' + label); }
  else { fail++; console.log('FAIL ' + label); }
}

// 无配置文件 → 全默认
let cfg = s.readSceneConfig();
ok(cfg.badgeEnabled === true && cfg.injectEnabled === true && cfg.maxSceneBytes === 8192 && cfg.pollMs === 30000,
  '无配置文件时全默认');
ok(cfg.includeStateFile === true && cfg.maxStateBytes === 16384, 'v0.4 新配置默认：状态文件注入开、上限 16384（2026-12-01 用户定）');
ok(cfg.injectOncePerSession === true, 'v0.7 新配置默认：仅新会话首条注入（省 token）');
ok(cfg.hitLogEnabled === true, 'v0.8 新配置默认：命中日志开');
ok(cfg.qaLogEnabled === true && cfg.maxTurnsPerSession === 20, 'v0.9 新配置默认：问答留痕开、20 轮提示');
ok(cfg.sceneBudgetBytes === 4096 && cfg.stateBudgetBytes === 10240, 'v0.9 预算默认：场景 4096 / 状态骨架 10240');
ok(cfg.exists === false && cfg.error === null, '无配置文件时无错误');

// 写入 + 读回
s.writeSceneConfig({ badgeEnabled: false, maxSceneBytes: 4096, pollMs: 15000, includeStateFile: false, maxStateBytes: 2048, injectOncePerSession: false });
cfg = s.readSceneConfig();
ok(cfg.badgeEnabled === false && cfg.maxSceneBytes === 4096 && cfg.pollMs === 15000 && cfg.injectEnabled === true,
  '写入后读回（未写字段保持默认）');
ok(cfg.includeStateFile === false && cfg.maxStateBytes === 2048, '状态文件注入开关与上限写入后读回');
ok(cfg.injectOncePerSession === false, 'injectOncePerSession 写入后读回');
ok(cfg.exists === true && cfg.error === null, '文件存在且无错误');

// 空值 = 恢复默认（删键）
s.writeSceneConfig({ maxSceneBytes: '', maxStateBytes: '' });
cfg = s.readSceneConfig();
ok(cfg.maxSceneBytes === 8192 && cfg.maxStateBytes === 16384, '空值恢复默认');

// 文件里的未知字段保留（设置页不删不认识的东西；patch 里的未知字段则被忽略）
writeFileSync(cfgPath, JSON.stringify({ badgeEnabled: true, futureField: 42 }), 'utf8');
s.writeSceneConfig({ pollMs: 60000, sneaky: 'x' });
const raw = JSON.parse(readFileSync(cfgPath, 'utf8'));
ok(raw.futureField === 42 && raw.pollMs === 60000 && raw.sneaky === undefined,
  '文件里未知字段保留、patch 里未知字段被忽略');

// 非法值拒绝
let threw = false;
try { s.writeSceneConfig({ pollMs: 100 }); } catch { threw = true; }
ok(threw, '越界 pollMs 被拒绝');
threw = false;
try { s.writeSceneConfig({ maxStateBytes: 100 }); } catch { threw = true; }
ok(threw, '越界 maxStateBytes 被拒绝');
threw = false;
try { s.writeSceneConfig({ badgeEnabled: 'yes' }); } catch { threw = true; }
ok(threw, '非布尔 badgeEnabled 被拒绝');
threw = false;
try { s.writeSceneConfig({ includeStateFile: 'yes' }); } catch { threw = true; }
ok(threw, '非布尔 includeStateFile 被拒绝');
threw = false;
try { s.writeSceneConfig({ injectOncePerSession: 'yes' }); } catch { threw = true; }
ok(threw, '非布尔 injectOncePerSession 被拒绝');
threw = false;
try { s.writeSceneConfig({ hitLogEnabled: 'yes' }); } catch { threw = true; }
ok(threw, '非布尔 hitLogEnabled 被拒绝');
s.writeSceneConfig({ hitLogEnabled: false });
cfg = s.readSceneConfig();
ok(cfg.hitLogEnabled === false, 'hitLogEnabled 写入后读回');
s.writeSceneConfig({ hitLogEnabled: true });
ok(s.readSceneConfig().hitLogEnabled === true, 'hitLogEnabled 写回 true');
s.writeSceneConfig({ qaLogEnabled: false, maxTurnsPerSession: 0, sceneBudgetBytes: 2048, stateBudgetBytes: 8192 });
cfg = s.readSceneConfig();
ok(cfg.qaLogEnabled === false && cfg.maxTurnsPerSession === 0, 'v0.9 新键写入后读回（留痕关、提示关=0）');
ok(cfg.sceneBudgetBytes === 2048 && cfg.stateBudgetBytes === 8192, 'v0.9 预算键写入后读回');
threw = false;
try { s.writeSceneConfig({ maxTurnsPerSession: 101 }); } catch { threw = true; }
ok(threw, '越界 maxTurnsPerSession 被拒绝');
threw = false;
try { s.writeSceneConfig({ qaLogEnabled: 'yes' }); } catch { threw = true; }
ok(threw, '非布尔 qaLogEnabled 被拒绝');

// 坏 JSON 文件 → 默认 + 人话错误
writeFileSync(cfgPath, '{ not json', 'utf8');
cfg = s.readSceneConfig();
ok(cfg.badgeEnabled === true && cfg.maxSceneBytes === 8192, '坏文件回落默认');
ok(typeof cfg.error === 'string' && cfg.error.includes('JSON'), '坏文件带人话错误');

// 坏文件仍可被设置页修复
s.writeSceneConfig({ badgeEnabled: true, injectEnabled: false });
cfg = s.readSceneConfig();
ok(cfg.injectEnabled === false && cfg.error === null, '坏文件可被写入修复');

rmSync(HOME, { recursive: true, force: true });
if (OLD_HOME === undefined) delete process.env.DSH_HOME;
else process.env.DSH_HOME = OLD_HOME;

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
