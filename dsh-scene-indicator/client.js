window.__ModuleLoader__.load({
  id: '@local/dsh-scene-indicator',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useEffect, useState } = React;

    // UI 文案字典：接入宿主 locale 服务（zh/en 基线字典必须成对提供）。
    // 注意：locale/zh.json、en.json 只放 meta（插件管理器用），运行时文案在这里
    // 维护，避免两份清单漂移。占位符 {v} 由 t(key, { v }) 填充。
    const NS = 'dsh-scene-indicator';
    const DICTS = {
      zh: {
        label: '场景：',
        basis: '依据：{v}',
        sticky: '粘性场景：{v}',
        updated: '更新时间：{v}',
        settingsHint: '点击打开设置页',
        age: '{v} 天前',
        stickyMark: '（粘性）',
      },
      en: {
        label: 'Scene: ',
        basis: 'Basis: {v}',
        sticky: 'Sticky scene: {v}',
        updated: 'Updated: {v}',
        settingsHint: 'Click to open the settings page',
        age: '{v}d ago',
        stickyMark: ' (sticky)',
      },
    };

    function SceneBadge(t) {
      // 设置页地址：宿主经 index-inject 注入；读取放在渲染路径里（模块加载时序不保证，
      // 全局可能在页面启动后才填上），且绝不能进 useEffect 作用域——渲染体引用会炸。
      function settingsUrlOf() {
        try {
          const g = globalThis.__DSH_SCENE_INDICATOR__;
          return (g && typeof g.settings === 'string') ? g.settings : null;
        } catch { return null; }
      }
      return function Badge() {
        const [state, setState] = useState(null);
        useEffect(() => {
          let alive = true;
          let goodBase = null;
          let timer = null;
          let currentPoll = 30000;
          // 候选顺序：1) 同源相对路径（dsh-app:// 渲染器走桌面转发器，无 CORS 问题）
          //            2) 注入的绝对地址（浏览器直连模式；需宿主带 CORS 头）
          const candidates = [];
          try { candidates.push(location.origin + '/dsh-scene-indicator/api'); } catch { /* ignore */ }
          const g = globalThis.__DSH_SCENE_INDICATOR__;
          if (g && typeof g.api === 'string') candidates.push(g.api);
          const tick = async () => {
            if (!candidates.length) return;
            const bases = goodBase ? [goodBase, ...candidates.filter((b) => b !== goodBase)] : candidates;
            for (const base of bases) {
              try {
                const res = await fetch(base + '/state', { cache: 'no-store' });
                if (!res.ok) continue; // 404 等：试下一个候选
                const data = await res.json().catch(() => null);
                if (!alive) return;
                goodBase = base; // 这条通路可用，记住
                if (data && data.available && data.config?.badgeEnabled !== false) {
                  setState(data);
                } else {
                  // 数据源明确说没有场景、或徽章被设置关掉：如实消失
                  setState(null);
                }
                // 轮询间隔跟随设置（变了就重建定时器）
                const poll = Number(data?.config?.pollMs);
                if (Number.isFinite(poll) && poll >= 5000 && poll !== currentPoll) {
                  currentPoll = poll;
                  clearInterval(timer);
                  timer = setInterval(tick, currentPoll);
                }
                return;
              } catch { /* 该候选失败（CORS/网络）：试下一个 */ }
            }
            // 全部失败：保留上一次成功值，不闪没
          };
          void tick();
          timer = setInterval(tick, currentPoll);
          const refresh = () => void tick();
          const onVisible = () => { if (document.visibilityState === 'visible') void tick(); };
          window.addEventListener('focus', refresh);
          document.addEventListener('visibilitychange', onVisible);
          return () => {
            alive = false;
            clearInterval(timer);
            window.removeEventListener('focus', refresh);
            document.removeEventListener('visibilitychange', onVisible);
          };
        }, []);

        if (!state || !(state.badgeScene || state.scene)) return null;
        // v0.6：徽章显示「本轮」（超 24h 标「N 天前」）；本轮缺失才显示粘性（标「粘性」）
        const displayScene = state.badgeScene || state.scene;
        let mark = '';
        if (state.badgeSource === 'sticky') {
          mark = t('stickyMark');
        } else if (state.badgeSource === 'turn' && state.badgeFresh === false && state.badgeUpdatedAt) {
          const ms = Date.parse(state.badgeUpdatedAt.replace(' ', 'T'));
          if (Number.isFinite(ms)) {
            const days = Math.max(1, Math.floor((Date.now() - ms) / 86400000));
            mark = t('age', { v: days });
          }
        }
        const settingsUrl = settingsUrlOf();
        const title = [
          state.basis ? t('basis', { v: state.basis }) : '',
          state.sticky && state.sticky !== displayScene ? t('sticky', { v: state.sticky }) : '',
          state.updatedAt ? t('updated', { v: state.updatedAt }) : '',
          settingsUrl ? t('settingsHint') : '',
        ].filter(Boolean).join('\n');
        return h('span', {
          className: 'dsh-scene-chip' + (settingsUrl ? ' dsh-scene-chip-clickable' : ''),
          title,
          onClick: settingsUrl ? () => { try { window.open(settingsUrl, '_blank', 'noopener'); } catch { /* ignore */ } } : undefined,
        },
          h('span', { className: 'dsh-scene-arrow', 'aria-hidden': true }, '▸'),
          h('span', null, t('label')),
          h('span', { className: 'dsh-scene-name' }, displayScene),
          mark ? h('span', { className: 'dsh-scene-mark' }, mark) : null);
      };
    }

    const CSS = [
      '.dsh-scene-chip{display:inline-flex;align-items:center;gap:6px;max-width:280px;height:22px;padding:0 8px;border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.12));border-radius:999px;background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-secondary,#5c6370);font-size:12px;line-height:20px;white-space:nowrap;overflow:hidden;cursor:default}',
      '.dsh-scene-chip.dsh-scene-chip-clickable{cursor:pointer}',
      '.dsh-scene-chip.dsh-scene-chip-clickable:hover{border-color:var(--dsw-alias-brand-primary,#4f7cff)}',
      '.dsh-scene-chip .dsh-scene-arrow{color:var(--dsw-alias-brand-primary,#4f7cff);font-size:12px;line-height:20px}',
      '.dsh-scene-chip .dsh-scene-name{color:var(--dsw-alias-label-primary,#1f2329);font-weight:600;overflow:hidden;text-overflow:ellipsis}',
      '.dsh-scene-chip .dsh-scene-mark{color:var(--dsw-alias-warning,rgb(217,147,26));font-size:11px;line-height:20px}',
    ].join('');

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        // 注册文案字典；effect 管理 disposer，卸载插件时回收
        ctx.effect(() => ctx.locale.register(NS, DICTS));
        // bind 返回稳定引用，调用时读取当前语言，切换语言后随 LocaleFace revision 重渲染
        const t = ctx.locale.bind(NS);
        ctx.effect(() => {
          if (typeof document === 'undefined' || document.getElementById('dsh-scene-chip-style')) return;
          const style = document.createElement('style');
          style.id = 'dsh-scene-chip-style';
          style.textContent = CSS;
          document.head.appendChild(style);
          return () => style.remove();
        });
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock', id: 'dsh-scene-indicator', order: 5,
        }, SceneBadge(t)));
      },
    };
  },
});
