window.__ModuleLoader__.load({
  id: 'dsh-context-mode',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useCallback, useEffect, useRef, useState } = React;

    const ZH = {
      title: '上下文节省：点击查看调用明细',
      aria: '上下文节省，点击查看调用明细',
      empty: '本会话暂无调用记录',
      loading: '读取中…',
      failed: '无法读取本会话统计',
      close: '关闭',
      calls: '次调用',
      keptOut: '节省',
      produced: '产出',
      returned: '返回',
      recent: '按工具合计',
      totalKeptOut: '节省合计',
      noSession: '没有取到 session id',
      badPayload: '返回格式异常',
      unreachable: '请求失败',
      noRows: '还没有可显示的调用',
    };

    const EN = {
      title: 'Context savings: click for the call list',
      aria: 'Context savings, click to open the call list',
      empty: 'No calls in this session yet',
      loading: 'Loading…',
      failed: 'Session stats unavailable',
      close: 'Close',
      calls: 'calls',
      keptOut: 'kept out',
      produced: 'produced',
      returned: 'returned',
      recent: 'Per tool',
      totalKeptOut: 'Kept out',
      noSession: 'no session id in props',
      badPayload: 'unexpected payload',
      unreachable: 'request failed',
      noRows: 'No calls to show yet',
    };

    const CSS = `
      .ctxm-wrap { display: inline-flex; align-items: center; }
      .ctxm-chip {
        display: inline-flex; align-items: center; gap: 4px;
        font: inherit; font-size: 11px; line-height: 1; font-variant-numeric: tabular-nums;
        padding: 4px 7px; border-radius: 999px; cursor: pointer;
        border: 1px solid color-mix(in oklab, currentColor 22%, transparent);
        background: color-mix(in oklab, currentColor 8%, transparent);
        color: inherit; opacity: .82;
      }
      .ctxm-chip:hover { opacity: 1; border-color: color-mix(in oklab, currentColor 40%, transparent); }
      .ctxm-chip:focus-visible { outline: 2px solid color-mix(in oklab, currentColor 55%, transparent); outline-offset: 2px; }
      .ctxm-panel {
        /* The Host's design-system accent: skins override this alias (the Claude
           skin sets #d97757), so the chip follows whichever theme is active. */
        --ctxm-accent: var(--dsw-alias-brand-primary, var(--dsh-accent, var(--dsh-accent-color, #4D6BFE)));
        position: fixed; z-index: 2147483000; box-sizing: border-box;
        width: 330px; max-height: min(58vh, 460px); overflow: auto;
        padding: 10px 12px; border-radius: 10px; text-align: left;
        font: inherit; font-size: 12px; line-height: 1.45;
        color: var(--dsh-fg, #eee); background: var(--dsh-bg-elevated, #1d1f24);
        border: 1px solid color-mix(in oklab, currentColor 18%, transparent);
        box-shadow: 0 12px 32px rgba(0, 0, 0, .34);
      }
      /* Head and rows share one grid so every percentage lands in one column. */
      .ctxm-head, .ctxm-row {
        display: grid; grid-template-columns: minmax(0, 1fr) auto 50px;
        align-items: baseline; gap: 8px;
      }
      .ctxm-head { margin-bottom: 2px; }
      .ctxm-headline { font-weight: 600; }
      .ctxm-sub { opacity: .62; font-size: 11px; font-variant-numeric: tabular-nums; margin-bottom: 6px; }
      .ctxm-rows { display: flex; flex-direction: column; gap: 2px; margin-top: 8px; }
      .ctxm-row { padding: 3px 0; border-top: 1px solid color-mix(in oklab, currentColor 9%, transparent); }
      .ctxm-tool { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .ctxm-num { font-variant-numeric: tabular-nums; opacity: .78; white-space: nowrap; }
      .ctxm-pct { color: var(--ctxm-accent); font-weight: 600; font-variant-numeric: tabular-nums; text-align: right; white-space: nowrap; }
      .ctxm-pct-big { font-size: 16px; font-weight: 700; letter-spacing: -.01em; }
      .ctxm-none { opacity: .6; margin-top: 8px; }
    `;

    function formatBytes(value) {
      const n = Number(value) || 0;
      if (n >= 1073741824) return (n / 1073741824).toFixed(1) + ' GB';
      if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
      if (n >= 1024) return (n / 1024).toFixed(1) + ' KB';
      return n + ' B';
    }

    /** The slot hands us a session id, but its exact shape varies by peer version. */
    function resolveSessionId(props) {
      const seen = [props && props.sessionId, props && props.id, props && props.session && props.session.id];
      for (const value of seen) {
        if (typeof value === 'string' && value.trim() !== '') return value.trim();
      }
      return '';
    }

    function rate(produced, returned) {
      const p = Number(produced) || 0;
      const r = Number(returned) || 0;
      if (p <= 0) return '0%';
      return Math.max(0, 100 - Math.round((r / p) * 100)) + '%';
    }

    function SavingsChip(props) {
      const [summary, setSummary] = useState(null);
      const [open, setOpen] = useState(false);
      const anchor = useRef(null);
      const seq = useRef(0);
      const sessionId = resolveSessionId(props);
      const t = props.t;

      const load = useCallback(async () => {
        if (sessionId === '') return;
        const token = ++seq.current;
        try {
          const response = await fetch('/api/dsh-context-mode/stats?session=' + encodeURIComponent(sessionId), {
            headers: { accept: 'application/json' },
          });
          if (!response.ok) {
            if (token === seq.current) setSummary({ error: 'HTTP ' + response.status });
            return;
          }
          const data = await response.json();
          if (token !== seq.current) return;
          if (data && data.ok === true) {
            setSummary({
              pct: Number(data.pct) || 0,
              calls: Number(data.calls) || 0,
              saved: Number(data.saved) || 0,
              produced: Number(data.produced) || 0,
              returned: Number(data.returned) || 0,
              byTool: Array.isArray(data.byTool) ? data.byTool : [],
            });
          } else {
            setSummary({ error: 'bad payload' });
          }
        } catch {
          if (token === seq.current) setSummary({ error: 'unreachable' });
        }
      }, [sessionId]);

      useEffect(() => {
        load();
        const timer = setInterval(() => {
          if (typeof document === 'undefined' || !document.hidden) load();
        }, 15000);
        const onFocus = () => load();
        window.addEventListener('focus', onFocus);
        document.addEventListener('visibilitychange', onFocus);
        return () => {
          clearInterval(timer);
          window.removeEventListener('focus', onFocus);
          document.removeEventListener('visibilitychange', onFocus);
        };
      }, [load]);

      useEffect(() => {
        if (!open) return undefined;
        const onDown = (event) => {
          const node = anchor.current;
          if (node && event && typeof node.contains === 'function' && node.contains(event.target)) return;
          setOpen(false);
        };
        const onKey = (event) => {
          if (event && event.key === 'Escape') setOpen(false);
        };
        document.addEventListener('mousedown', onDown);
        document.addEventListener('keydown', onKey);
        return () => {
          document.removeEventListener('mousedown', onDown);
          document.removeEventListener('keydown', onKey);
        };
      }, [open]);

      const onToggle = (event) => {
        const box = event && event.currentTarget && event.currentTarget.getBoundingClientRect
          ? event.currentTarget.getBoundingClientRect()
          : null;
        anchor.current = box === null ? null : { box, node: event.currentTarget };
        setOpen(!open);
        if (!open) load();
      };

      const failed = summary !== null && typeof summary.error === 'string';
      const ok = summary !== null && typeof summary.pct === 'number';
      const label = ok ? 'ctx ' + summary.pct + '%' : 'ctx —';
      const title = ok
        ? t('keptOut') + ' ' + formatBytes(summary.saved) + ' · ' + summary.calls + ' ' + t('calls')
        : failed ? t('failed') + ' (' + summary.error + ')' : t('empty');

      const rows = [];
      if (open) {
        const anchorRect = anchor.current && anchor.current.box;
        const style = anchorRect
          ? { top: Math.round(anchorRect.bottom + 8) + 'px', right: Math.max(8, Math.round(window.innerWidth - anchorRect.right)) + 'px' }
          : { top: '48px', right: '12px' };
        const head = ok
          ? [
            h('div', { className: 'ctxm-head' },
              h('span', { className: 'ctxm-headline' }, t('totalKeptOut')),
              h('span', { className: 'ctxm-num' }, formatBytes(summary.produced) + ' → ' + formatBytes(summary.returned)),
              h('span', { className: 'ctxm-pct ctxm-pct-big' }, summary.pct + '%')),
            h('div', { className: 'ctxm-sub' }, t('recent') + ' · ' + summary.calls + ' ' + t('calls')),
          ]
          : [h('div', { className: 'ctxm-headline' }, failed ? t('failed') : t('loading'))];
        const rowsData = ok && Array.isArray(summary.byTool) ? summary.byTool : [];
        const errText = failed
          ? (summary.error === 'bad payload' ? t('badPayload')
            : summary.error === 'unreachable' ? t('unreachable') : summary.error)
          : '';
        const body = failed
          ? [h('div', { className: 'ctxm-none' }, sessionId === '' ? t('noSession') : errText + ' · ' + sessionId)]
          : rowsData.length > 0
            ? rowsData.map((row, i) => h('div', { className: 'ctxm-row', key: 'r' + i },
              h('span', { className: 'ctxm-tool' }, String(row.tool || '?')),
              h('span', { className: 'ctxm-num' }, formatBytes(row.bytes) + ' → ' + formatBytes(row.returned)),
              h('span', { className: 'ctxm-pct' }, rate(row.bytes, row.returned))))
            : [h('div', { className: 'ctxm-none' }, t('noRows'))];
        rows.push(h('div', {
          className: 'ctxm-panel',
          style,
          role: 'dialog',
          'aria-label': t('title'),
        },
        ...head,
        h('div', { className: 'ctxm-rows' }, ...body)));
      }

      return h('span', { className: 'ctxm-wrap' },
        h('style', null, CSS),
        h('button', {
          type: 'button',
          className: 'ctxm-chip',
          title,
          'aria-label': t('aria'),
          'aria-haspopup': 'dialog',
          'aria-expanded': open ? 'true' : 'false',
          onClick: onToggle,
        }, label),
        ...rows);
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        // Bind first: the bound translator reads the active locale on every
        // call, so a Host language switch re-renders through the slot.
        let t = (key) => ZH[key] ?? key;
        try {
          t = ctx.locale.bind('dsh-context-mode');
          const register = () => ctx.locale.register('dsh-context-mode', { en: EN, zh: ZH });
          if (typeof ctx.effect === 'function') ctx.effect(register, 'context-mode: chip copy');
          else register();
        } catch {
          /* keep the built-in strings when no locale service is installed */
        }
        const Chip = (props) => h(SavingsChip, { ...props, t });
        ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
          name: 'conversation.session.header.utilities',
          id: 'dsh-context-mode-savings',
          order: 25,
          label: 'Context savings',
        }, Chip));
      },
    };
  },
});
