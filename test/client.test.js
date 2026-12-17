import test from 'node:test';
import assert from 'node:assert/strict';

test('the client registers a header chip whose click opens the call list', async () => {
  let captured = null;
  let clipboardUsed = 0;
  globalThis.window = {
    innerWidth: 1280,
    addEventListener() {},
    removeEventListener() {},
    __ModuleLoader__: {
      load(descriptor) {
        captured = descriptor;
      },
    },
  };
  globalThis.document = {
    hidden: false,
    addEventListener() {},
    removeEventListener() {},
  };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      clipboard: {
        async writeText() {
          clipboardUsed += 1;
        },
      },
    },
  });
  await import(`../client.js?test=` + Date.now());

  assert.ok(captured !== null, 'client.js registers a module');
  assert.equal(captured.id, 'dsh-context-mode');

  const react = {
    createElement(type, props, ...children) {
      return { type, props: { ...(props ?? {}), children } };
    },
    useState(initial) {
      const slot = react.states.shift();
      return [slot === undefined ? initial : slot, () => {}];
    },
    useEffect() {},
    useRef() {
      return { current: null };
    },
    useCallback(fn) {
      return fn;
    },
  };
  react.states = [];

  const app = captured.factory((name) => {
    assert.equal(name, 'react');
    return react;
  });

  const registrations = [];
  const dictionaries = {};
  const ctx = {
    slots: {
      inject(name, callback) {
        callback();
      },
      register(meta, component) {
        registrations.push({ meta, component });
        return () => {};
      },
    },
    locale: {
      register(namespace, dicts) {
        dictionaries[namespace] = dicts;
      },
      bind(namespace) {
        // The Host translator reads the active locale on every call; resolve late.
        return (key) => dictionaries[namespace]?.zh?.[key] ?? key;
      },
    },
  };
  app.apply(ctx);

  const { meta, component } = registrations[0];
  assert.equal(meta.id, 'dsh-context-mode-savings');
  // The slot component is a thin wrapper; invoking it yields the real chip tree.
  const renderChip = () => {
    const wrapper = component({ sessionId: 'session-x' });
    return wrapper.type(wrapper.props);
  };

  // Idle chip: summary unknown, panel closed.
  react.states = [null, false];
  const idle = findNodes(renderChip(), (node) => node.type === 'button');
  assert.equal(idle.length, 1, 'the chip renders exactly one button');
  assert.equal(idle[0].props.className, 'ctxm-chip');
  assert.equal(idle[0].props['aria-haspopup'], 'dialog');
  assert.equal(idle[0].props['aria-expanded'], 'false');
  assert.equal(idle[0].props.children[0], 'ctx —');

  // Clicking must not touch the clipboard any more.
  await idle[0].props.onClick({ currentTarget: { getBoundingClientRect: () => ({ bottom: 40, right: 900 }) } });
  assert.equal(clipboardUsed, 0, 'the chip no longer copies a hint');

  // Open panel: summary present, rows listed.
  react.states = [
    {
      pct: 64.9,
      calls: 192,
      saved: 174_500,
      produced: 409_600,
      returned: 145_000,
      effectiveSaved: 160_000,
      cappedProduced: 300_000,
      topShare: 0.62,
      topBytes: 186_000,
      topTool: 'fl_bash',
      medianPct: 41.2,
      reducedCalls: 87,
      over1MB: 0,
      byTool: [
        { tool: 'fl_bash', bytes: 97_800, returned: 59_600, share: 61.5 },
        { tool: 'grep', bytes: 58_700, returned: 5_700, share: 36.9 },
      ],
      caps: {
        tools: { pwsh: 193536, powershell: 193536, bash: 193536, fl_bash: 125536 },
        shells: [
          { tool: 'pwsh', perStreamBytes: 64000, source: 'settings' },
          { tool: 'fl_bash', perStreamBytes: 30000, source: 'plugin-settings' },
        ],
        terminalBytes: 262144, readBytes: 51200, webChars: 200000, searchBytes: 65536,
      },
    },
    true,
  ];
  const openTree = renderChip();
  const openChip = findNodes(openTree, (node) => node.props !== undefined && node.props.className === 'ctxm-chip');
  assert.equal(openChip[0].props.children[0], 'ctx 64.9%', 'the folded chip shows the compression ratio');
  const panel = findNodes(openTree, (node) => node.props !== undefined && node.props.className === 'ctxm-panel');
  assert.equal(panel.length, 1, 'an open chip renders one panel');
  const head = panel[0].props.children[0];
  assert.equal(head.props.className, 'ctxm-head');
  // Left group: "净节省" and its bytes adjacent, no right-aligned number.
  const savedGroup = head.props.children[0];
  assert.equal(savedGroup.props.className, 'ctxm-head-saved');
  assert.equal(savedGroup.props.children[0].props.children[0], '净节省');
  assert.equal(savedGroup.props.children[1].props.children[0], '156.3 KB');
  // Right: the labelled compression-ratio block, unchanged.
  assert.equal(head.props.children[1].props.className, 'ctxm-pct ctxm-pct-big');
  assert.equal(head.props.children[1].props.title, '压缩比');
  assert.equal(head.props.children[1].props.children[0].props.children[0], '压缩比');
  assert.equal(head.props.children[1].props.children[1].props.children[0], '64.9%');
  const tree = panel[0].props.children[1];
  assert.equal(tree.props.className, 'ctxm-tree');
  const treeRoot = findNodes(tree, (node) => node.props !== undefined && node.props.className === 'ctxm-tree-root');
  assert.equal(treeRoot[0].props.children[0], '工具返回给插件的输出 400.0 KB · 192 次调用');
  const branchLabels = findNodes(tree, (node) => node.props !== undefined && node.props.className === 'ctxm-branch-label')
    .map((node) => node.props.children[0].props.children[0]);
  assert.deepEqual(branchLabels, ['DeepSeek Harness 原生路径', 'context-mode 路径']);
  const branchBodies = findNodes(tree, (node) => node.props !== undefined && node.props.className === 'ctxm-branch-body')
    .map((node) => node.props.children[0]);
  // native path = cappedProduced, plugin path = returned, and the two "rest" amounts differ.
  assert.equal(branchBodies[0], '尾部超限截断，进上下文 293.0 KB，其余 107.0 KB 写 spill 文件');
  assert.equal(branchBodies[1], '提炼要点，进上下文 141.6 KB，其余 258.4 KB 入库，可按需检索');
  // Every branch is exactly two rows (label + detail); a single long line is the bug we fixed.
  const branchNodes = findNodes(tree, (node) => node.props !== undefined && node.props.className === 'ctxm-branch ctxm-branch-native'
    || (node.props !== undefined && node.props.className === 'ctxm-branch ctxm-branch-plugin'));
  assert.equal(branchNodes.length, 2);
  for (const branch of branchNodes) assert.equal(branch.props.children.length, 2, 'label row + detail row');
  const capLine = findNodes(tree, (node) => node.props !== undefined && node.props.className === 'ctxm-note');
  assert.equal(capLine[0].props.children[0], '净节省估算上限:DSH默认终端(pwsh/bash)每流64KB; fl_bash默认每流30KB;持久终端256 KB - read 50KB - web 200 K字符');
  // No arithmetic line: net saved is Σ per-call clamp, so it need not equal capped − returned
  // and side by side it reads as a miscalculation. capNote is the last line of the tree.
  const collectText = (node) => {
    if (typeof node === 'string') return node;
    if (node === null || typeof node !== 'object' || node.props === undefined) return '';
    const children = node.props.children;
    return (Array.isArray(children) ? children : [children]).map(collectText).join(' ');
  };
  assert.doesNotMatch(collectText(tree), /对比：|≈/);
  assert.equal(panel[0].props.children[2].props.children[0], '压缩比 64.9% · 其中 62% 来自 1 次调用（181.6 KB） · 典型单次中位数 41.2%（87 次有减少的调用）');
  const rows = findNodes(panel[0], (node) => node.props !== undefined && node.props.className === 'ctxm-row');
  assert.equal(rows.length, 2, 'the panel lists one row per recent call');
  assert.equal(rows[0].props.children[0].props.children[0], 'fl_bash');
  assert.equal(rows[0].props.children[1].props.children[0], '95.5 KB → 58.2 KB');
  assert.equal(rows[0].props.children[1].props.title, '产出 → 进上下文（产出是工具返回给插件的字节；pwsh/bash 已含 DSH 每流截断，fl_bash 已含 fl-bash 每流截断）');
  assert.equal(rows[0].props.children[2].props.className, 'ctxm-pct');
  assert.equal(rows[0].props.children[2].props.children[0], '39%');
  assert.equal(rows[0].props.children[3].props.className, 'ctxm-share');
  assert.equal(rows[0].props.children[3].props.children[0], '61.5%');

  // Zero reducing calls: no "median 0%" claim — only the labelled compression ratio.
  const degraded = {
    pct: 64.9, calls: 192, produced: 409_600, effectiveSaved: 160_000, cappedProduced: 300_000,
    returned: 145_000, topShare: 0.62, topBytes: 186_000, medianPct: 0, reducedCalls: 0,
    byTool: [],
  };
  react.states = [degraded, true];
  const noMedian = findNodes(renderChip(), (node) => node.props !== undefined && node.props.className === 'ctxm-dist');
  assert.equal(noMedian[0].props.children[0], '压缩比 64.9% · 其中 62% 来自 1 次调用（181.6 KB）');
  assert.doesNotMatch(noMedian[0].props.children[0], /中位数/);
  react.states = [{ ...degraded, topShare: 0 }, true];
  const ratioOnly = findNodes(renderChip(), (node) => node.props !== undefined && node.props.className === 'ctxm-dist');
  assert.equal(ratioOnly[0].props.children[0], '压缩比 64.9%');

  // Nothing to save: no fork at all, a single line instead.
  react.states = [{
    pct: 0, calls: 12, produced: 145_000, effectiveSaved: 0, cappedProduced: 145_000, returned: 145_000,
    topShare: 0, topBytes: 0, medianPct: 0, reducedCalls: 0, byTool: [],
  }, true];
  const flatTree = renderChip();
  const flatLine = findNodes(flatTree, (node) => node.props !== undefined && node.props.className === 'ctxm-tree-line');
  assert.equal(flatLine[0].props.children[0], '暂无可省：输出未超原生上限');
  assert.equal(findNodes(flatTree, (node) => node.props !== undefined && node.props.className === 'ctxm-branch').length, 0,
    'a session with nothing to save must not render the fork');

  // A continued conversation: totals span old + current, with the current session
  // called out separately instead of showing 0 after the new session id appears.
  react.states = [{
    pct: 64.9, calls: 250, saved: 220_000, produced: 500_000, returned: 175_000,
    effectiveSaved: 200_000, cappedProduced: 380_000, topShare: 0.62, topBytes: 186_000,
    medianPct: 41.2, reducedCalls: 87, over1MB: 0, byTool: [],
    oldSessions: 1, sessionCount: 2,
    current: { calls: 58, produced: 90_000, returned: 30_000, saved: 60_000, pct: 66.7, effectiveSaved: 60_000, cappedProduced: 90_000 },
  }, true];
  const continuedTree = renderChip();
  const continuedChip = findNodes(continuedTree, (node) => node.props !== undefined && node.props.className === 'ctxm-chip');
  assert.equal(continuedChip[0].props.title.startsWith('本次对话累计 · 净节省 '), true,
    'the folded chip title names the conversation scope');
  const scopeLine = findNodes(continuedTree, (node) => node.props !== undefined && node.props.className === 'ctxm-scope');
  assert.equal(scopeLine[0].props.children[0], '本次对话累计 · 含 1 个旧会话');
  const currentLine = findNodes(continuedTree, (node) => node.props !== undefined && node.props.className === 'ctxm-current');
  assert.equal(currentLine[0].props.children[0], '当前会话：58 次调用 · 压缩比 66.7%');

  // A single-session chip does not show the conversation-scope lines.
  const plainPanel = findNodes(openTree, (node) => node.props !== undefined && node.props.className === 'ctxm-panel');
  assert.equal(findNodes(plainPanel[0], (node) => node.props !== undefined && node.props.className === 'ctxm-scope').length, 0);

  const chips = findNodes(openTree, (node) => node.type === 'button');
  assert.equal(chips[0].props['aria-expanded'], 'true');
  assert.equal(chips[0].props.title, '净节省 156.3 KB · 工具输出 400.0 KB · 估算上限后 293.0 KB → 进上下文 141.6 KB · 192 次调用');

  delete globalThis.window;
  delete globalThis.document;
});

test('the chip follows the Host language and ships no hard-coded Chinese', async () => {
  let captured = null;
  globalThis.window = {
    innerWidth: 1280,
    addEventListener() {},
    removeEventListener() {},
    __ModuleLoader__: { load(descriptor) { captured = descriptor; } },
  };
  globalThis.document = { hidden: false, addEventListener() {}, removeEventListener() {} };
  await import(`../client.js?en=` + Date.now());

  const react = {
    createElement(type, props, ...children) { return { type, props: { ...(props ?? {}), children } }; },
    useState(initial) {
      const slot = react.states.shift();
      return [slot === undefined ? initial : slot, () => {}];
    },
    useEffect() {},
    useRef() { return { current: null }; },
    useCallback(fn) { return fn; },
    states: [],
  };
  react.states = [
    {
      pct: 58.7,
      calls: 297,
      saved: 207_969,
      produced: 1_200_000,
      returned: 372_400,
      effectiveSaved: 240_000,
      cappedProduced: 902_000,
      topShare: 0.55,
      topBytes: 137_216,
      topTool: 'fl_bash',
      medianPct: 41.2,
      reducedCalls: 87,
      over1MB: 0,
      byTool: [{ tool: 'fl_bash', bytes: 137_216, returned: 97_996, share: 15.2 }],
      caps: {
        tools: { pwsh: 193536, powershell: 193536, bash: 193536, fl_bash: 125536 },
        shells: [
          { tool: 'pwsh', perStreamBytes: 64000, source: 'settings' },
          { tool: 'fl_bash', perStreamBytes: 30000, source: 'plugin-settings' },
        ],
        terminalBytes: 262144, readBytes: 51200, webChars: 200000, searchBytes: 65536,
      },
    },
    true,
  ];

  const dictionaries = {};
  let component = null;
  const ctx = {
    slots: {
      inject(name, callback) { callback(); },
      register(meta, registered) { component = registered; return () => {}; },
    },
    locale: {
      register(namespace, dicts) { dictionaries[namespace] = dicts; },
      bind(namespace) { return (key) => dictionaries[namespace]?.en?.[key] ?? key; },
    },
  };
  captured.factory(() => react).apply(ctx);

  const wrapper = component({ sessionId: 'session-x' });
  const tree = wrapper.type(wrapper.props);
  const enChip = findNodes(tree, (node) => node.props !== undefined && node.props.className === 'ctxm-chip');
  assert.equal(enChip[0].props.children[0], 'ctx 58.7%');
  assert.equal(enChip[0].props.title, 'net saved 234.4 KB · tool output 1.1 MB · after the estimate cap 880.9 KB → in context 363.7 KB · 297 calls');
  const panel = findNodes(tree, (node) => node.props !== undefined && node.props.className === 'ctxm-panel');
  assert.equal(panel.length, 1);
  const head = panel[0].props.children[0];
  const enSaved = head.props.children[0];
  assert.equal(enSaved.props.children[0].props.children[0], 'Net saved');
  assert.equal(enSaved.props.children[1].props.children[0], '234.4 KB');
  const panelTree = panel[0].props.children[1];
  assert.equal(panelTree.props.className, 'ctxm-tree');
  const enRoot = findNodes(panelTree, (node) => node.props !== undefined && node.props.className === 'ctxm-tree-root');
  assert.equal(enRoot[0].props.children[0], 'tool output seen by the plugin 1.1 MB · 297 calls');
  const enLabels = findNodes(panelTree, (node) => node.props !== undefined && node.props.className === 'ctxm-branch-label')
    .map((node) => node.props.children[0].props.children[0]);
  assert.deepEqual(enLabels, ['DeepSeek Harness native path', 'context-mode path']);
  const enBodies = findNodes(panelTree, (node) => node.props !== undefined && node.props.className === 'ctxm-branch-body')
    .map((node) => node.props.children[0]);
  assert.equal(enBodies[0], 'tail truncated past the cap, in context 880.9 KB; the other 291.0 KB written to spill files');
  assert.equal(enBodies[1], 'distilled key points, in context 363.7 KB; the other 808.2 KB indexed and searchable');
  const enCapLine = findNodes(panelTree, (node) => node.props !== undefined && node.props.className === 'ctxm-note');
  assert.equal(enCapLine[0].props.children[0], 'net-saved estimate cap (not a plugin truncation): pwsh 64,000 B/stream (follows the DSH terminal setting) · fl_bash 30,000 B/stream (fl-bash plugin setting) · persistent terminal 256 KiB · read 50 KiB · web 200 K chars');
  const enBranchNodes = findNodes(panelTree, (node) => node.props !== undefined
    && (node.props.className === 'ctxm-branch ctxm-branch-native' || node.props.className === 'ctxm-branch ctxm-branch-plugin'));
  assert.equal(enBranchNodes.length, 2);
  for (const branch of enBranchNodes) assert.equal(branch.props.children.length, 2, 'label row + detail row');
  const enCollectText = (node) => {
    if (typeof node === 'string') return node;
    if (node === null || typeof node !== 'object' || node.props === undefined) return '';
    const children = node.props.children;
    return (Array.isArray(children) ? children : [children]).map(enCollectText).join(' ');
  };
  assert.doesNotMatch(enCollectText(panelTree), /vs native:|≈/);
  assert.equal(panel[0].props.children[2].props.children[0], 'compression 58.7% · 55% of it came from 1 call (134.0 KB) · median per call 41.2% (87 calls with a reduction)');
  assert.equal(head.props.children[1].props.title, 'compression');
  assert.equal(head.props.children[1].props.children[0].props.children[0], 'compression');
  assert.equal(head.props.children[1].props.children[1].props.children[0], '58.7%');
  // Zero reducing calls: the median clause disappears instead of "median 0%".
  react.states = [{
    pct: 58.7, calls: 297, produced: 1_200_000, effectiveSaved: 240_000, cappedProduced: 902_000,
    returned: 372_400, topShare: 0.55, topBytes: 137_216, medianPct: 0, reducedCalls: 0,
    byTool: [],
  }, true];
  const degradedTree = wrapper.type(wrapper.props);
  const degradedDist = findNodes(degradedTree, (node) => node.props !== undefined && node.props.className === 'ctxm-dist');
  assert.equal(degradedDist[0].props.children[0], 'compression 58.7% · 55% of it came from 1 call (134.0 KB)');
  assert.doesNotMatch(degradedDist[0].props.children[0], /median/);

  // Nothing to save: one flat line, no fork, in English too.
  react.states = [{
    pct: 0, calls: 12, produced: 372_400, effectiveSaved: 0, cappedProduced: 372_400, returned: 372_400,
    topShare: 0, topBytes: 0, medianPct: 0, reducedCalls: 0, byTool: [],
  }, true];
  const flatTree = wrapper.type(wrapper.props);
  const flatLine = findNodes(flatTree, (node) => node.props !== undefined && node.props.className === 'ctxm-tree-line');
  assert.equal(flatLine[0].props.children[0], 'nothing to save: output stayed under the native cap');
  assert.equal(findNodes(flatTree, (node) => node.props !== undefined && node.props.className === 'ctxm-branch').length, 0,
    'a session with nothing to save must not render the fork');
  assert.doesNotMatch(JSON.stringify(flatTree), /[\u4e00-\u9fff]/, 'an English Host must not render Chinese copy');

  // Continued-conversation copy also follows the English Host.
  react.states = [{
    pct: 60, calls: 300, saved: 120_000, produced: 500_000, returned: 200_000,
    effectiveSaved: 110_000, cappedProduced: 380_000, topShare: 0.55, topBytes: 150_000,
    medianPct: 40, reducedCalls: 50, over1MB: 0, byTool: [],
    oldSessions: 1, sessionCount: 2,
    current: { calls: 120, produced: 80_000, returned: 40_000, saved: 40_000, pct: 50, effectiveSaved: 40_000, cappedProduced: 80_000 },
  }, true];
  const continuedTree = wrapper.type(wrapper.props);
  const continuedChip = findNodes(continuedTree, (node) => node.props !== undefined && node.props.className === 'ctxm-chip');
  assert.equal(continuedChip[0].props.title.startsWith('conversation cumulative · '), true);
  const continuedScope = findNodes(continuedTree, (node) => node.props !== undefined && node.props.className === 'ctxm-scope');
  assert.equal(continuedScope[0].props.children[0], 'conversation cumulative · including 1 old session');
  const continuedCurrent = findNodes(continuedTree, (node) => node.props !== undefined && node.props.className === 'ctxm-current');
  assert.equal(continuedCurrent[0].props.children[0], 'this session: 120 calls · 50% compression');
  assert.doesNotMatch(JSON.stringify(continuedTree), /[\u4e00-\u9fff]/, 'the scoped copy stays English');

  delete globalThis.window;
  delete globalThis.document;
});

function findNodes(node, match) {
  const out = [];
  const walk = (current) => {
    if (current === null || typeof current !== 'object') return;
    if (match(current)) out.push(current);
    const children = current.props?.children;
    const list = Array.isArray(children) ? children : children === undefined ? [] : [children];
    for (const child of list) walk(child);
  };
  walk(node);
  return out;
}
