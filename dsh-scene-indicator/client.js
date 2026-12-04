window.__ModuleLoader__.load({
  id: '@local/dsh-scene-indicator',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useEffect, useState } = React;

    // UI 文案字典：接入宿主 locale 服务（zh/en 基线字典必须成对提供）。
    const NS = 'dsh-scene-indicator';
    const DICTS = {
      zh: {
        label: '场景：',
        lock: '（本会话）',
        updated: '更新时间：{v}',
        settingsHint: '点击打开设置页',
      },
      en: {
        label: 'Scene: ',
        lock: ' (this session)',
        updated: 'Updated: {v}',
        settingsHint: 'Click to open the settings page',
      },
    };

    function settingsUrlOf() {
      try {
        const g = globalThis.__DSH_SCENE_INDICATOR__;
        return (g && typeof g.settings === 'string') ? g.settings : null;
      } catch { return null; }
    }

    function SceneBadge(t) {
      // v0.9：徽章按会话隔离。值来源优先级：
      // 1) 槽位运行时 props 的 useProjection('sceneLock')（宿主投影 wire.view 推送，本会话值）
      // 2) props.sessionId 存在时轮询 /api/state?sessionId=<id>（本会话值）
      // 两者都拿不到 → 不渲染（绝不回退到全局「最近活跃」语义）。
      return function Badge(props) {
        const sessionId = props && typeof props.sessionId === 'string' ? props.sessionId : '';
        // 非 hook 兜底函数：props 缺 useProjection 时调用的是普通函数，不违反 hooks 规则
        const useProjection = (props && typeof props.useProjection === 'function')
          ? props.useProjection
          : () => undefined;
        const proj = useProjection('sceneLock');
        const lockScene = proj && typeof proj === 'object' ? proj.scene : undefined;

        const [state, setState] = useState(null);
        useEffect(() => {
          if (lockScene) {
            setState({ available: true, scene: lockScene, via: 'projection' });
            return;
          }
          if (!sessionId) { setState(null); return; }
          let alive = true;
          let goodBase = null;
          let timer = null;
          let currentPoll = 30000;
          const candidates = [];
          try { candidates.push(location.origin + '/dsh-scene-indicator/api'); } catch { /* ignore */ }
          try {
            const g = globalThis.__DSH_SCENE_INDICATOR__;
            if (g && typeof g.api === 'string') candidates.push(g.api);
          } catch { /* ignore */ }
          const tick = async () => {
            if (!candidates.length) return;
            const bases = goodBase ? [goodBase, ...candidates.filter((b) => b !== goodBase)] : candidates;
            for (const base of bases) {
              try {
                const res = await fetch(base + '/state?sessionId=' + encodeURIComponent(sessionId), { cache: 'no-store' });
                if (!res.ok) continue;
                const data = await res.json().catch(() => null);
                if (!alive) return;
                goodBase = base;
                if (data && data.available && data.config?.badgeEnabled !== false) {
                  setState({ ...data, via: 'api' });
                } else {
                  setState(null);
                }
                const poll = Number(data?.config?.pollMs);
                if (Number.isFinite(poll) && poll >= 5000 && poll !== currentPoll) {
                  currentPoll = poll;
                  clearInterval(timer);
                  timer = setInterval(tick, currentPoll);
                }
                return;
              } catch { /* 该候选失败：试下一个 */ }
            }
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
        }, [lockScene, sessionId]);

        if (!state || !(state.available && state.scene)) return null;
        const displayScene = state.scene;
        const settingsUrl = settingsUrlOf();
        const title = [
          t('lock'),
          settingsUrl ? t('settingsHint') : '',
        ].filter(Boolean).join('\n');
        return h('span', {
          className: 'dsh-scene-chip' + (settingsUrl ? ' dsh-scene-chip-clickable' : ''),
          title,
          onClick: settingsUrl ? () => { try { window.open(settingsUrl, '_blank', 'noopener'); } catch { /* ignore */ } } : undefined,
        },
        h('span', { className: 'dsh-scene-arrow', 'aria-hidden': true }, '▸'),
        h('span', null, t('label')),
        h('span', { className: 'dsh-scene-name' }, displayScene));
      };
    }

    const CSS = [
      '.dsh-scene-chip{display:inline-flex;align-items:center;gap:6px;max-width:280px;height:22px;padding:0 8px;border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.12));border-radius:999px;background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-secondary,#5c6370);font-size:12px;line-height:20px;white-space:nowrap;overflow:hidden;cursor:default}',
      '.dsh-scene-chip.dsh-scene-chip-clickable{cursor:pointer}',
      '.dsh-scene-chip.dsh-scene-chip-clickable:hover{border-color:var(--dsw-alias-brand-primary,#4f7cff)}',
      '.dsh-scene-chip .dsh-scene-arrow{color:var(--dsw-alias-brand-primary,#4f7cff);font-size:12px;line-height:20px}',
      '.dsh-scene-chip .dsh-scene-name{color:var(--dsw-alias-label-primary,#1f2329);font-weight:600;overflow:hidden;text-overflow:ellipsis}',
    ].join('');

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, DICTS));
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
          // 槽位框架会把「当前会话 id」传给 inject 工厂并并入条目 props（宿主 render 传 {}，
          // 不自己注入就拿不到会话 id——徽章会静默不渲染）
          inject: (sessionId) => ({ sessionId }),
        }, SceneBadge(t)));
      },
    };
  },
});
