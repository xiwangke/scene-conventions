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
ok(cfg.includeStateFile === true && cfg.maxStateBytes === 8192, 'v0.4 新配置默认：状态文件注入开、上限 8192');
ok(cfg.exists === false && cfg.error === null, '无配置文件时无错误');

// 写入 + 读回
s.writeSceneConfig({ badgeEnabled: false, maxSceneBytes: 4096, pollMs: 15000, includeStateFile: false, maxStateBytes: 2048 });
cfg = s.readSceneConfig();
ok(cfg.badgeEnabled === false && cfg.maxSceneBytes === 4096 && cfg.pollMs === 15000 && cfg.injectEnabled === true,
  '写入后读回（未写字段保持默认）');
ok(cfg.includeStateFile === false && cfg.maxStateBytes === 2048, '状态文件注入开关与上限写入后读回');
ok(cfg.exists === true && cfg.error === null, '文件存在且无错误');

// 空值 = 恢复默认（删键）
s.writeSceneConfig({ maxSceneBytes: '', maxStateBytes: '' });
cfg = s.readSceneConfig();
ok(cfg.maxSceneBytes === 8192 && cfg.maxStateBytes === 8192, '空值恢复默认');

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
