window.__ModuleLoader__.load({
  id: 'dsh-context-mode',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useCallback, useEffect, useRef, useState } = React;

    const ZH = {
      title: '上下文节省：点击查看调用明细',
      aria: '上下文节省，点击查看调用明细',
      empty: '暂无调用记录',
      loading: '读取中…',
      failed: '无法读取累计统计',
      close: '关闭',
      calls: '次调用',
      keptOut: '净节省',
      scopeLine: '本次对话累计 · 含 {n} 个旧会话',
      scopeLineOne: '本次对话累计 · 含 1 个旧会话',
      scopeTitle: '本次对话累计 · ',
      currentLine: '当前会话：{calls} 次调用 · 压缩比 {pct}%',
      currentEmpty: '当前会话：暂无调用',
      produced: '产出',
      returned: '返回',
      recent: '按工具合计',
      totalKeptOut: '节省合计',
      noSession: '没有取到 session id',
      badPayload: '返回格式异常',
      unreachable: '请求失败',
      noRows: '还没有可显示的调用',
      netSaved: '净节省',
      compression: '压缩比',
      raw: '工具输出',
      cappedAt: '估算上限后',
      inContext: '进上下文',
      rowNote: '产出 → 进上下文（产出是工具返回给插件的字节；pwsh/bash 已含 DSH 每流截断，fl_bash 已含 fl-bash 每流截断）',
      capNote: '净节省估算上限:DSH默认终端(pwsh/bash)每流64KB; fl_bash默认每流30KB;持久终端256 KB - read 50KB - web 200 K字符',
      capNoteLive: '净节省估算上限:DSH默认终端(pwsh/bash)每流64KB; fl_bash默认每流30KB;持久终端256 KB - read 50KB - web 200 K字符',
      capShell: '{tool} {bytes} B/流（{source}）',
      capSourceSettings: '跟随 DSH 终端设置',
      capSourceDefault: 'DSH 默认',
      capSourcePluginSettings: 'fl-bash 插件设置',
      capSourcePluginDefault: 'fl-bash 插件默认',
      treeRoot: '工具返回给插件的输出',
      nativePath: 'DeepSeek Harness 原生路径',
      pluginPath: 'context-mode 路径',
      nativeTail: '尾部超限截断，进上下文 {in}，其余 {rest} 写 spill 文件',
      pluginTail: '提炼要点，进上下文 {in}，其余 {rest} 入库，可按需检索',
      noBranch: '暂无可省：输出未超原生上限',
      distLine: '压缩比 {pct}% · 其中 {share}% 来自 1 次调用（{bytes}） · 典型单次中位数 {median}%（{reduced} 次有减少的调用）',
      distLinePlain: '压缩比 {pct}% · 典型单次中位数 {median}%（{reduced} 次有减少的调用）',
      distLineNoMedian: '压缩比 {pct}% · 其中 {share}% 来自 1 次调用（{bytes}）',
      ratioLine: '压缩比 {pct}%',
      share: '占比',
    };

    const EN = {
      title: 'Context savings: click for the call list',
      aria: 'Context savings, click to open the call list',
      empty: 'No calls recorded yet',
      loading: 'Loading…',
      failed: 'Cumulative stats unavailable',
      close: 'Close',
      calls: 'calls',
      keptOut: 'net saved',
      scopeLine: 'conversation cumulative · including {n} old sessions',
      scopeLineOne: 'conversation cumulative · including 1 old session',
      scopeTitle: 'conversation cumulative · ',
      currentLine: 'this session: {calls} calls · {pct}% compression',
      currentEmpty: 'this session: no calls yet',
      produced: 'produced',
      returned: 'returned',
      recent: 'Per tool',
      totalKeptOut: 'Kept out',
      noSession: 'no session id in props',
      badPayload: 'unexpected payload',
      unreachable: 'request failed',
      noRows: 'No calls to show yet',
      netSaved: 'Net saved',
      compression: 'compression',
      raw: 'tool output',
      cappedAt: 'after the estimate cap',
      inContext: 'in context',
      rowNote: 'produced → in context (produced is what the tool returned to the plugin; pwsh/bash already include DSH per-stream truncation and fl_bash includes fl-bash per-stream truncation)',
      capNote: 'net-saved estimate cap (not a plugin truncation): the DSH terminal setting only governs pwsh/bash (64,000 B per stream default); fl_bash defaults to 30,000 B per stream (fl-bash plugin) · persistent terminal 256 KiB · read 50 KiB · web 200K chars',
      capNoteLive: 'net-saved estimate cap (not a plugin truncation): {shells} · persistent terminal {terminal} · read {read} · web {web} chars',
      capShell: '{tool} {bytes} B/stream ({source})',
      capSourceSettings: 'follows the DSH terminal setting',
      capSourceDefault: 'DSH default',
      capSourcePluginSettings: 'fl-bash plugin setting',
      capSourcePluginDefault: 'fl-bash plugin default',
      treeRoot: 'tool output seen by the plugin',
      nativePath: 'DeepSeek Harness native path',
      pluginPath: 'context-mode path',
      nativeTail: 'tail truncated past the cap, in context {in}; the other {rest} written to spill files',
      pluginTail: 'distilled key points, in context {in}; the other {rest} indexed and searchable',
      noBranch: 'nothing to save: output stayed under the native cap',
      distLine: 'compression {pct}% · {share}% of it came from 1 call ({bytes}) · median per call {median}% ({reduced} calls with a reduction)',
      distLinePlain: 'compression {pct}% · median per call {median}% ({reduced} calls with a reduction)',
      distLineNoMedian: 'compression {pct}% · {share}% of it came from 1 call ({bytes})',
      ratioLine: 'compression {pct}%',
      share: 'share',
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
        width: min(380px, calc(100vw - 24px)); max-height: min(58vh, 460px); overflow: auto;
        padding: 10px; border-radius: 10px; text-align: left;
        font: inherit; font-size: 12px; line-height: 1.45;
        color: var(--dsh-fg, #eee); background: var(--dsh-bg-elevated, #1d1f24);
        border: 1px solid color-mix(in oklab, currentColor 18%, transparent);
        box-shadow: 0 12px 32px rgba(0, 0, 0, .34);
      }
      /* Left: net-saved label + bytes inline. Right: the compression-ratio block. */
      .ctxm-head {
        display: flex; align-items: flex-start; justify-content: space-between;
        gap: 10px; margin-bottom: 2px;
      }
      .ctxm-head-saved { display: flex; align-items: baseline; gap: 5px; min-width: 0; }
      .ctxm-head-label { font-size: 11px; opacity: .62; white-space: nowrap; }
      .ctxm-head-value { font-size: 12px; font-variant-numeric: tabular-nums; }
      .ctxm-row {
        display: grid; grid-template-columns: minmax(0, 1fr) auto 50px 40px;
        align-items: baseline; gap: 8px;
        padding: 3px 0; border-top: 1px solid color-mix(in oklab, currentColor 9%, transparent);
      }
      .ctxm-headline { font-weight: 600; }
      /* The plugin path and the native path are exclusive, not serial: draw them
         as a tree. Each branch is exactly two rows (label + detail): the detail
         wraps inside its own column under the label, never back left of the rail. */
      .ctxm-tree { margin: 4px 0 6px; font-variant-numeric: tabular-nums; }
      .ctxm-tree-root { font-size: 11.5px; opacity: .8; text-wrap: pretty; }
      .ctxm-branches { position: relative; margin: 4px 0 0 2px; }
      /* Stub joining the root line to the first branch, so root → ├ → └ is one rail. */
      .ctxm-branches::before {
        content: ''; position: absolute; left: 6px; top: -6px; height: 6px;
        border-left: 1px solid color-mix(in oklab, currentColor 38%, transparent);
      }
      .ctxm-branch { position: relative; margin-bottom: 4px; }
      .ctxm-branch:last-child { margin-bottom: 0; }
      .ctxm-branch::before {
        content: ''; position: absolute; left: 6px; top: 0; bottom: -4px;
        border-left: 1px solid color-mix(in oklab, currentColor 38%, transparent);
      }
      .ctxm-branch:last-child::before { bottom: auto; height: .78em; }
      .ctxm-branch::after {
        content: ''; position: absolute; left: 6px; top: .78em; width: 10px;
        border-top: 1px solid color-mix(in oklab, currentColor 38%, transparent);
        border-top-left-radius: 3px;
      }
      .ctxm-branch-label {
        position: relative; display: flex; align-items: center; gap: 5px;
        padding-left: 18px; font-size: 11px; opacity: .95; min-width: 0;
      }
      /* Label stays one line; if a brand name ever outgrows the panel it ellipsises
         instead of pushing the dot away or wrapping under the body text. */
      .ctxm-branch-name {
        min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      }
      .ctxm-branch-label::before {
        content: ''; width: 5px; height: 5px; border-radius: 50%; flex: none;
        background: color-mix(in oklab, currentColor 55%, transparent);
      }
      .ctxm-branch-plugin .ctxm-branch-label::before { background: var(--ctxm-accent); }
      .ctxm-branch-body {
        padding-left: 28px; font-size: 11px; line-height: 1.45;
        opacity: .68; overflow-wrap: anywhere; text-wrap: pretty;
      }
      .ctxm-tree-line { font-size: 11px; opacity: .68; }
      .ctxm-note { opacity: .5; font-size: 10px; line-height: 1.35; margin: 4px 0 0; }
      .ctxm-dist { opacity: .75; font-size: 11px; font-variant-numeric: tabular-nums; margin-bottom: 2px; }
      .ctxm-rows { display: flex; flex-direction: column; gap: 2px; margin-top: 8px; }
      .ctxm-tool { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .ctxm-num { font-variant-numeric: tabular-nums; opacity: .78; white-space: nowrap; }
      .ctxm-pct { color: var(--ctxm-accent); font-weight: 600; font-variant-numeric: tabular-nums; text-align: right; white-space: nowrap; }
      .ctxm-pct-big { font-size: 16px; font-weight: 700; letter-spacing: -.01em; }
      /* The big number is a ratio, not "saved": always label it. */
      .ctxm-pct-label { display: block; font-size: 9px; font-weight: 500; letter-spacing: 0; opacity: .55; line-height: 1.1; }
      .ctxm-pct-value { display: block; }
      .ctxm-share { opacity: .55; font-size: 11px; font-variant-numeric: tabular-nums; text-align: right; white-space: nowrap; }
      .ctxm-none { opacity: .6; margin-top: 8px; }
      .ctxm-scope { font-size: 11px; opacity: .68; margin: 4px 0 1px; }
      .ctxm-current { font-size: 11px; opacity: .52; margin-bottom: 2px; }
    `;

    function formatBytes(value) {
      const n = Number(value) || 0;
      if (n >= 1073741824) return (n / 1073741824).toFixed(1) + ' GB';
      if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
      if (n >= 1024) return (n / 1024).toFixed(1) + ' KB';
      return n + ' B';
    }

    /** Fill {name} placeholders from one dictionary line. */
    function fill(template, values) {
      return String(template).replace(/\{(\w+)\}/g, (whole, key) => (values[key] === undefined ? whole : String(values[key])));
    }

    function capSizeBytes(value) {
      const n = Number(value) || 0;
      return n >= 1024 && n % 1024 === 0 ? (n / 1024) + ' KiB' : n + ' B';
    }

    function capSizeChars(value) {
      const n = Number(value) || 0;
      return n >= 1000 && n % 1000 === 0 ? (n / 1000) + ' K' : String(n);
    }

    /** Live estimate caps from the payload; fall back to the static line if absent. */
    function capNoteFor(caps, t) {
      const shells = caps && Array.isArray(caps.shells) ? caps.shells : null;
      const terminal = caps ? Number(caps.terminalBytes) : 0;
      const read = caps ? Number(caps.readBytes) : 0;
      const web = caps ? Number(caps.webChars) : 0;
      if (!shells || shells.length === 0 || !(terminal > 0 && read > 0 && web > 0)) return t('capNote');
      if (!shells.every((shell) => shell && typeof shell.tool === 'string' && Number(shell.perStreamBytes) > 0)) return t('capNote');
      const sourceLabel = (source) => {
        if (source === 'settings') return t('capSourceSettings');
        if (source === 'plugin-settings') return t('capSourcePluginSettings');
        if (source === 'plugin-default') return t('capSourcePluginDefault');
        return t('capSourceDefault');
      };
      const shellText = shells.map((shell) => fill(t('capShell'), {
        tool: shell.tool,
        bytes: Number(shell.perStreamBytes).toLocaleString('en-US'),
        source: sourceLabel(shell.source),
      })).join(' · ');
      return fill(t('capNoteLive'), {
        shells: shellText,
        terminal: capSizeBytes(terminal),
        read: capSizeBytes(read),
        web: capSizeChars(web),
      });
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
              // Net account: the bytes that would really have entered the context.
              effectiveSaved: Number(data.effectiveSaved) || 0,
              cappedProduced: Number(data.cappedProduced) || 0,
              // Distribution: concentration, typical call, and big dumps.
              topShare: Number(data.topShare) || 0,
              topBytes: Number(data.topBytes) || 0,
              topTool: typeof data.topTool === 'string' ? data.topTool : '',
              medianPct: Number(data.medianPct) || 0,
              reducedCalls: Number(data.reducedCalls) || 0,
              over1MB: Number(data.over1MB) || 0,
              byTool: Array.isArray(data.byTool) ? data.byTool : [],
              caps: data.caps && typeof data.caps === 'object' ? data.caps : null,
              oldSessions: Number(data.oldSessions) || 0,
              sessionCount: Number(data.sessionCount) || 0,
              current: data.current && typeof data.current === 'object' ? {
                calls: Number(data.current.calls) || 0,
                produced: Number(data.current.produced) || 0,
                returned: Number(data.current.returned) || 0,
                saved: Number(data.current.saved) || 0,
                pct: Number(data.current.pct) || 0,
                effectiveSaved: Number(data.current.effectiveSaved) || 0,
                cappedProduced: Number(data.current.cappedProduced) || 0,
              } : null,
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
      const ok = summary !== null && typeof summary.effectiveSaved === 'number';
      const oldSessions = ok ? Number(summary.oldSessions) || 0 : 0;
      // Folded chip: the compression ratio (same pct as the panel). Empty/failed
      // sessions keep the dash instead of inventing a 0%.
      const label = ok ? 'ctx ' + summary.pct + '%' : 'ctx —';
      const baseTitle = ok
        ? t('keptOut') + ' ' + formatBytes(summary.effectiveSaved)
          + ' · ' + t('raw') + ' ' + formatBytes(summary.produced)
          + ' · ' + t('cappedAt') + ' ' + formatBytes(summary.cappedProduced)
          + ' → ' + t('inContext') + ' ' + formatBytes(summary.returned)
          + ' · ' + summary.calls + ' ' + t('calls')
        : failed ? t('failed') + ' (' + summary.error + ')' : t('empty');
      const title = oldSessions > 0 ? t('scopeTitle') + baseTitle : baseTitle;

      const rows = [];
      if (open) {
        const anchorRect = anchor.current && anchor.current.box;
        const style = anchorRect
          ? { top: Math.round(anchorRect.bottom + 8) + 'px', right: Math.max(8, Math.round(window.innerWidth - anchorRect.right)) + 'px' }
          : { top: '48px', right: '12px' };
        const topShare = Number(summary.topShare) || 0;
        // The compression ratio row is always labelled; the "one call owns most
        // of it" clause only shows when that is actually true (>= 50%).
        const reducedCalls = Number(summary.reducedCalls) || 0;
        // A "median 0%" over zero calls would be a lie: when nothing reduced,
        // drop the median clause and keep only the labelled compression ratio.
        const lineKey = topShare >= 0.5
          ? (reducedCalls > 0 ? 'distLine' : 'distLineNoMedian')
          : (reducedCalls > 0 ? 'distLinePlain' : 'ratioLine');
        const distribution = ok
          ? fill(t(lineKey), {
            pct: summary.pct,
            share: Math.round(topShare * 1000) / 10,
            bytes: formatBytes(summary.topBytes),
            median: summary.medianPct,
            reduced: reducedCalls,
          })
          : '';
        const produced = ok ? Number(summary.produced) || 0 : 0;
        const cappedProduced = ok ? Number(summary.cappedProduced) || 0 : 0;
        const returnedBytes = ok ? Number(summary.returned) || 0 : 0;
        const netSaved = ok ? Number(summary.effectiveSaved) || 0 : 0;
        // Two exclusive paths, not a serial chain: either the plugin is in the way
        // (indexed + preview) or it is not (the Host truncates and spills). Only
        // draw the fork when the plugin path actually keeps something out.
        const hasSavings = ok && netSaved > 0 && cappedProduced > returnedBytes;
        const emptyOutput = ok && produced <= 0;
        const tree = hasSavings
          ? h('div', { className: 'ctxm-tree' },
            h('div', { className: 'ctxm-tree-root' },
              t('treeRoot') + ' ' + formatBytes(produced) + ' · ' + summary.calls + ' ' + t('calls')),
            h('div', { className: 'ctxm-branches' },
              h('div', { className: 'ctxm-branch ctxm-branch-native' },
                h('div', { className: 'ctxm-branch-label' },
                  h('span', { className: 'ctxm-branch-name' }, t('nativePath'))),
                h('div', { className: 'ctxm-branch-body' }, fill(t('nativeTail'), {
                  in: formatBytes(cappedProduced),
                  rest: formatBytes(produced - cappedProduced),
                }))),
              h('div', { className: 'ctxm-branch ctxm-branch-plugin' },
                h('div', { className: 'ctxm-branch-label' },
                  h('span', { className: 'ctxm-branch-name' }, t('pluginPath'))),
                h('div', { className: 'ctxm-branch-body' }, fill(t('pluginTail'), {
                  in: formatBytes(returnedBytes),
                  rest: formatBytes(produced - returnedBytes),
                })))),
            h('div', { className: 'ctxm-note' }, capNoteFor(summary.caps, t)))
          : h('div', { className: 'ctxm-tree ctxm-tree-empty' },
            h('div', { className: 'ctxm-tree-line' }, t('noBranch')));
        const head = ok && !emptyOutput
          ? [
            h('div', { className: 'ctxm-head' },
              h('div', { className: 'ctxm-head-saved' },
                h('span', { className: 'ctxm-head-label' }, t('netSaved')),
                h('span', { className: 'ctxm-head-value' }, formatBytes(summary.effectiveSaved))),
              h('span', { className: 'ctxm-pct ctxm-pct-big', title: t('compression') },
                h('span', { className: 'ctxm-pct-label' }, t('compression')),
                h('span', { className: 'ctxm-pct-value' }, summary.pct + '%'))),
            tree,
            h('div', { className: 'ctxm-dist' }, distribution),
          ]
          : [h('div', { className: 'ctxm-headline' }, failed ? t('failed') : (ok ? t('empty') : t('loading')))];
        const scopeNote = ok && oldSessions > 0
          ? [
            h('div', { className: 'ctxm-scope', key: 'scope' },
              fill(t(oldSessions === 1 ? 'scopeLineOne' : 'scopeLine'), { n: oldSessions })),
            h('div', { className: 'ctxm-current', key: 'current' },
              summary.current && Number(summary.current.calls) > 0
                ? fill(t('currentLine'), {
                  calls: Number(summary.current.calls) || 0,
                  pct: Number(summary.current.pct) || 0,
                })
                : t('currentEmpty')),
          ]
          : [];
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
              h('span', { className: 'ctxm-num', title: t('rowNote') }, formatBytes(row.bytes) + ' → ' + formatBytes(row.returned)),
              h('span', { className: 'ctxm-pct' }, rate(row.bytes, row.returned)),
              h('span', { className: 'ctxm-share', title: t('share') }, typeof row.share === 'number' ? row.share + '%' : '')))
            : [h('div', { className: 'ctxm-none' }, t('noRows'))];
        rows.push(h('div', {
          className: 'ctxm-panel',
          style,
          role: 'dialog',
          'aria-label': t('title'),
        },
        ...head,
        ...scopeNote,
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
