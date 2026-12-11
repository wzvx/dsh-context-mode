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
    { pct: 64.9, calls: 192, saved: 174_500, produced: 409_600, returned: 145_000, byTool: [{ tool: 'fl_bash', bytes: 97_800, returned: 59_600 }, { tool: 'grep', bytes: 58_700, returned: 5_700 }] },
    true,
  ];
  const openTree = renderChip();
  const panel = findNodes(openTree, (node) => node.props !== undefined && node.props.className === 'ctxm-panel');
  assert.equal(panel.length, 1, 'an open chip renders one panel');
  const head = panel[0].props.children[0];
  assert.equal(head.props.className, 'ctxm-head');
  assert.equal(head.props.children[0].props.children[0], '节省合计');
  assert.equal(head.props.children[1].props.children[0], '400.0 KB → 141.6 KB');
  assert.equal(head.props.children[2].props.className, 'ctxm-pct ctxm-pct-big');
  assert.equal(head.props.children[2].props.children[0], '64.9%');
  assert.equal(panel[0].props.children[1].props.children[0], '按工具合计 · 192 次调用');
  const rows = findNodes(panel[0], (node) => node.props !== undefined && node.props.className === 'ctxm-row');
  assert.equal(rows.length, 2, 'the panel lists one row per recent call');
  assert.equal(rows[0].props.children[0].props.children[0], 'fl_bash');
  assert.equal(rows[0].props.children[1].props.children[0], '95.5 KB → 58.2 KB');
  assert.equal(rows[0].props.children[2].props.className, 'ctxm-pct');
  assert.equal(rows[0].props.children[2].props.children[0], '39%');

  const chips = findNodes(openTree, (node) => node.type === 'button');
  assert.equal(chips[0].props['aria-expanded'], 'true');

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
    { pct: 58.7, calls: 297, saved: 207_969, produced: 902_000, returned: 372_400, byTool: [{ tool: 'fl_bash', bytes: 137_216, returned: 97_996 }] },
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
  const panel = findNodes(tree, (node) => node.props !== undefined && node.props.className === 'ctxm-panel');
  assert.equal(panel.length, 1);
  const head = panel[0].props.children[0];
  assert.equal(head.props.children[0].props.children[0], 'Kept out');
  assert.equal(panel[0].props.children[1].props.children[0], 'Per tool · 297 calls');
  assert.equal(head.props.children[2].props.children[0], '58.7%');
  assert.doesNotMatch(JSON.stringify(tree), /[\u4e00-\u9fff]/, 'an English Host must not render Chinese copy');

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
