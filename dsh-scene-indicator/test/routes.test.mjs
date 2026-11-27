/**
 * dsh-scene-indicator 路由回归测试（v0.4.1）。
 * 病根：设置页 /dsh-scene-indicator/settings 与 API /dsh-scene-indicator/api
 * 是平级路径，v0.3.0~0.4.0 只给 API 注册了 webServer 前缀，设置页永远 404。
 * 这里验证：①每个处理分支的路径都落在已注册的前缀里；②分支归类本身正确。
 * 运行：node test/routes.test.mjs
 */
const mod = await import(new URL('../index.js', import.meta.url).href);
const { classifyPath, ROUTE_PREFIXES } = mod;

let pass = 0;
let fail = 0;
function ok(cond, label) {
  if (cond) { pass++; console.log('PASS ' + label); }
  else { fail++; console.log('FAIL ' + label); }
}

// 分支归类
ok(classifyPath('/dsh-scene-indicator/settings') === 'page', '设置页路径 → page');
ok(classifyPath('/dsh-scene-indicator/settings/api/state') === 'settings-api', '设置 API → settings-api');
ok(classifyPath('/dsh-scene-indicator/api/state') === 'badge-api', '徽章 API → badge-api');
ok(classifyPath('/dsh-scene-indicator/settingsx') === null, '相似但不匹配的路径 → null');
ok(classifyPath('/other') === null, '无关路径 → null');

// 每个分支的路径都必须落在某个已注册前缀里（这正是 0.3.0~0.4.0 的病）
const bases = [
  ['page', '/dsh-scene-indicator/settings'],
  ['settings-api', '/dsh-scene-indicator/settings/api'],
  ['badge-api', '/dsh-scene-indicator/api'],
];
for (const [branch, base] of bases) {
  ok(ROUTE_PREFIXES.some((p) => base.startsWith(p)), `分支 ${branch}（${base}）被已注册前缀覆盖`);
}
ok(ROUTE_PREFIXES.length >= 2, '设置页与 API 都注册了路由前缀');

console.log(`\n${pass} passed, ${fail} failed`);
if (fail > 0) process.exit(1);
