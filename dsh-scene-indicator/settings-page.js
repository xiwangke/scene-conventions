/**
 * settings-page.js — 设置页 HTML（独立页面，浏览器打开）。
 * 只有本机 webServer 提供，token 校验；无密钥字段。
 */
export function settingsPageHtml(token) {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>场景指示器 · 设置</title>
<style>
:root { color-scheme: light dark; }
body { font-family: system-ui, "Segoe UI", sans-serif; max-width: 640px; margin: 0 auto; padding: 24px 16px 48px; line-height: 1.6; }
h1 { font-size: 20px; margin-bottom: 4px; }
.sub { color: #888; font-size: 13px; margin-bottom: 24px; }
.field { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 12px 0; border-bottom: 1px solid rgba(128,128,128,.2); }
.field label { font-weight: 600; }
.field .hint { color: #888; font-size: 12px; margin-top: 2px; }
input[type=number] { width: 110px; padding: 6px 8px; font-size: 14px; border: 1px solid rgba(128,128,128,.4); border-radius: 6px; background: transparent; color: inherit; }
button#save { margin-top: 20px; padding: 8px 20px; font-size: 14px; border: none; border-radius: 6px; background: #4f7cff; color: #fff; cursor: pointer; }
button#save:disabled { opacity: .5; cursor: default; }
#msg { margin-top: 10px; font-size: 13px; min-height: 20px; }
#msg.ok { color: #2e9e5b; }
#msg.err { color: #d64545; }
h2 { font-size: 15px; margin-top: 28px; }
.diag { font-size: 13px; color: #888; }
.diag b { color: inherit; }
a { color: #4f7cff; }
</style>
</head>
<body>
<h1>dsh-scene-indicator · 设置</h1>
<div class="sub">配置保存在 <span id="cfg-path">…</span>。保存后立即生效（注入下一步准入、徽章下一轮询）。</div>

<div class="field">
  <div><label>场景徽章</label><div class="hint">输入框下方的「▸ 场景：X」提示</div></div>
  <input type="checkbox" id="badgeEnabled">
</div>
<div class="field">
  <div><label>场景约定注入</label><div class="hint">把 scenes/&lt;场景&gt;.md 内容注入会话上下文（机制核心）</div></div>
  <input type="checkbox" id="injectEnabled">
</div>
<div class="field">
  <div><label>仅新会话首条注入（省 token）</label><div class="hint">一个会话只在第一条消息注入一次，之后每轮零 token；会话内切场景由 AI 按协议自行读场景文件。关闭＝每轮刷新（v0.6 行为，状态文件每轮更新时每轮追加快照）</div></div>
  <input type="checkbox" id="injectOncePerSession">
</div>
<div class="field">
  <div><label>注入字节上限</label><div class="hint">场景文件超过则截断注入（1024–65536）</div></div>
  <input type="number" id="maxSceneBytes" min="1024" max="65536" step="1024">
</div>
<div class="field">
  <div><label>状态文件注入</label><div class="hint">场景头部声明「状态文件」时，把进度/交接/最近操作对象随会话首条快照注入（跨会话接力）。状态文件虽每轮更新，但会话内不重复注入、不重复计费</div></div>
  <input type="checkbox" id="includeStateFile">
</div>
<div class="field">
  <div><label>状态文件字节上限</label><div class="hint">状态文件超过则截断注入（512–32768；默认 16384）</div></div>
  <input type="number" id="maxStateBytes" min="512" max="32768" step="512">
</div>
<div class="field">
  <div><label>命中日志</label><div class="hint">「会话锁」出现时向 ~/.dsh/scene-hits.jsonl 追加一行（北京时间/场景），体检统计场景使用频率用；只写一行、不联网</div></div>
  <input type="checkbox" id="hitLogEnabled">
</div>
<div class="field">
  <div><label>问答留痕（强制落盘）</label><div class="hint">每轮结束向 ~/.dsh/scene-qa.jsonl 追加一行（问题前 80 字/回答前 160 字，1MB 轮转）——不依赖模型，保证每轮有原始记录</div></div>
  <input type="checkbox" id="qaLogEnabled">
</div>
<div class="field">
  <div><label>轮数提示阈值</label><div class="hint">达到后注入温和提醒（0=关；30 轮的强提醒写死不随此开关关闭）</div></div>
  <input type="number" id="maxTurnsPerSession" min="0" max="100" step="1">
</div>
<div class="field">
  <div><label>场景文件预算（字符）</label><div class="hint">体检按此诊断超限（1024–16384），超限走压缩工单</div></div>
  <input type="number" id="sceneBudgetBytes" min="1024" max="16384" step="512">
</div>
<div class="field">
  <div><label>状态文件预算（字符）</label><div class="hint">体检按此诊断超限（2048–32768），超限走压缩工单</div></div>
  <input type="number" id="stateBudgetBytes" min="2048" max="32768" step="512">
</div>
<div class="field">
  <div><label>徽章轮询间隔（毫秒）</label><div class="hint">徽章数据多久刷新一次（5000–300000）</div></div>
  <input type="number" id="pollMs" min="5000" max="300000" step="1000">
</div>

<button id="save">保存</button>
<div id="msg"></div>

<h2>诊断</h2>
<div class="diag" id="diag">加载中…</div>
<div class="diag"><a id="open-api" href="#" target="_blank" rel="noopener">打开徽章 API（原始 JSON）</a></div>

<script>
const TOKEN = ${JSON.stringify(token)};
const api = location.origin + '/dsh-scene-indicator/settings/api';
const els = {
  badgeEnabled: document.getElementById('badgeEnabled'),
  injectEnabled: document.getElementById('injectEnabled'),
  injectOncePerSession: document.getElementById('injectOncePerSession'),
  maxSceneBytes: document.getElementById('maxSceneBytes'),
  includeStateFile: document.getElementById('includeStateFile'),
  maxStateBytes: document.getElementById('maxStateBytes'),
  hitLogEnabled: document.getElementById('hitLogEnabled'),
  qaLogEnabled: document.getElementById('qaLogEnabled'),
  maxTurnsPerSession: document.getElementById('maxTurnsPerSession'),
  sceneBudgetBytes: document.getElementById('sceneBudgetBytes'),
  stateBudgetBytes: document.getElementById('stateBudgetBytes'),
  pollMs: document.getElementById('pollMs'),
  save: document.getElementById('save'),
  msg: document.getElementById('msg'),
  diag: document.getElementById('diag'),
  path: document.getElementById('cfg-path'),
  apiLink: document.getElementById('open-api'),
};
function say(text, ok) {
  els.msg.textContent = text;
  els.msg.className = ok ? 'ok' : 'err';
}
async function getJson(path, opts) {
  const res = await fetch(api + path, {
    headers: { 'x-settings-token': TOKEN, 'content-type': 'application/json' },
    ...opts,
  });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || ('HTTP ' + res.status));
  return res.json();
}
async function refresh() {
  try {
    const s = await getJson('/state');
    els.badgeEnabled.checked = s.config.badgeEnabled;
    els.injectEnabled.checked = s.config.injectEnabled;
    els.injectOncePerSession.checked = s.config.injectOncePerSession;
    els.maxSceneBytes.value = s.config.maxSceneBytes;
    els.includeStateFile.checked = s.config.includeStateFile;
    els.maxStateBytes.value = s.config.maxStateBytes;
    els.hitLogEnabled.checked = s.config.hitLogEnabled;
    els.qaLogEnabled.checked = s.config.qaLogEnabled;
    els.maxTurnsPerSession.value = s.config.maxTurnsPerSession;
    els.sceneBudgetBytes.value = s.config.sceneBudgetBytes;
    els.stateBudgetBytes.value = s.config.stateBudgetBytes;
    els.pollMs.value = s.config.pollMs;
    els.path.textContent = s.config.path;
    els.apiLink.href = location.origin + '/dsh-scene-indicator/api/state';
    const d = s.diag;
    els.diag.innerHTML = '注入监听已挂载：<b>' + (d.wired ? '是' : '否') + '</b> · 已注册 agent：<b>'
      + d.registeredAgents + '</b><br>当前场景：<b>'
      + (d.scene ? d.scene + '</b>（' + (d.updatedAt || '?') + '）' : '（无）')
      + (d.configError ? '<br>配置问题：' + d.configError : '');
  } catch (e) {
    els.diag.textContent = '读取失败：' + String(e?.message ?? e);
  }
}
els.save.addEventListener('click', async () => {
  els.save.disabled = true;
  say('保存中…', false);
  try {
    await getJson('/save', {
      method: 'POST',
      body: JSON.stringify({
        badgeEnabled: els.badgeEnabled.checked,
        injectEnabled: els.injectEnabled.checked,
        injectOncePerSession: els.injectOncePerSession.checked,
        maxSceneBytes: els.maxSceneBytes.value,
        includeStateFile: els.includeStateFile.checked,
        maxStateBytes: els.maxStateBytes.value,
        hitLogEnabled: els.hitLogEnabled.checked,
        qaLogEnabled: els.qaLogEnabled.checked,
        maxTurnsPerSession: els.maxTurnsPerSession.value,
        sceneBudgetBytes: els.sceneBudgetBytes.value,
        stateBudgetBytes: els.stateBudgetBytes.value,
        pollMs: els.pollMs.value,
      }),
    });
    say('已保存 ✅', true);
    await refresh();
  } catch (e) {
    say('保存失败：' + String(e?.message ?? e), false);
  } finally {
    els.save.disabled = false;
  }
});
refresh();
</script>
</body>
</html>`;
}
