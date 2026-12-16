import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeHost } from './fake-host.js';
import { resolveConfig } from '../lib/config.js';
import { withStore } from '../lib/db.js';
import { resolveProject } from '../lib/project.js';
import { byteLen } from '../lib/util.js';

function harness(config = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ctx-mode-plugin-'));
  const dataDir = mkdtempSync(join(tmpdir(), 'ctx-mode-plugindata-'));
  const host = makeHost({ dir, dataDir, config });
  const signal = new AbortController().signal;
  const exec = { agent: host.agent, signal, callId: 'call-x' };
  return {
    dir,
    dataDir,
    host,
    signal,
    exec,
    cleanup: () => {
      rmSync(dir, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

const ALLOW = async () => ({ kind: 'allow' });

const SCHEMA_KEYWORDS = new Set([
  'type', 'oneOf', 'properties', 'required', 'additionalProperties', 'items', 'enum', 'const',
  'description', 'title', 'default', 'examples',
]);

function assertSupportedSchema(node, path) {
  assert.equal(typeof node, 'object');
  assert.ok(node !== null);
  for (const key of Object.keys(node)) {
    assert.ok(SCHEMA_KEYWORDS.has(key), `${path}.${key} is not in the Harness schema subset`);
  }
  if (node.properties !== undefined) {
    for (const [key, child] of Object.entries(node.properties)) assertSupportedSchema(child, `${path}.${key}`);
  }
  if (node.items !== undefined) assertSupportedSchema(node.items, `${path}[]`);
  if (node.oneOf !== undefined) node.oneOf.forEach((child, index) => assertSupportedSchema(child, `${path}.oneOf[${index}]`));
}

test('every tool schema stays inside the Harness JSON-schema subset', () => {
  const h = harness();
  try {
    for (const definition of h.host.registrations.tools) {
      assertSupportedSchema(definition.parameters, `${definition.name}.parameters`);
      assertSupportedSchema(definition.output.schema, `${definition.name}.output`);
      if (definition.parameters.required !== undefined) assert.ok(Array.isArray(definition.parameters.required));
    }
  } finally {
    h.cleanup();
  }
});

test('apply registers seven tools, one static section and every hook', () => {
  const h = harness();
  try {
    const names = h.host.registrations.tools.map((definition) => definition.name);
    assert.deepEqual(names, ['ctx_execute', 'ctx_batch', 'ctx_index', 'ctx_search', 'ctx_resume', 'ctx_stats', 'ctx_purge']);
    for (const definition of h.host.registrations.tools) {
      assert.equal(typeof definition.execute, 'function');
      assert.equal(typeof definition.output.render, 'function');
      assert.equal(typeof definition.description, 'string');
      assert.ok(definition.description.length > 50);
    }
    assert.equal(h.host.registrations.sections.length, 1);
    const section = h.host.registrations.sections[0];
    assert.equal(section.name, 'context-mode:instructions');
    assert.ok(byteLen(section.text) <= 2048, `${byteLen(section.text)}`);
    assert.equal(section.text, h.host.registrations.sections[0].text);
    const counts = Object.fromEntries([...h.host.registrations.listeners.entries()].map(([key, list]) => [key, list.length]));
    assert.equal(counts['tools/pre-execute'], 1);
    assert.equal(counts['tools/post-execute'], 1);
    assert.equal(counts['tools/result'], 1);
    assert.equal(counts['session/event'], 1);
    assert.equal(counts['agent/created'], 1);
    assert.equal(counts['agent/inbox/claimed'], 2);
    assert.ok(h.host.registrations.effects.length >= 7);
  } finally {
    h.cleanup();
  }
});

test('pre-execute denies an unranged big read and allows a ranged one', async () => {
  const h = harness();
  try {
    writeFileSync(join(h.dir, 'big.txt'), 'a'.repeat(30000), 'utf8');
    const policy = h.host.listener('tools/pre-execute');
    const denied = await policy({ name: 'read', arguments: { file_path: 'big.txt' }, agent: h.host.agent, signal: h.signal }, ALLOW);
    assert.equal(denied.kind, 'deny');
    assert.ok(denied.reason.includes('30000-byte file'));
    assert.ok(denied.reason.includes('offset and limit'));
    assert.ok(denied.reason.includes('ctx_execute'));
    const ranged = await policy({ name: 'read', arguments: { file_path: 'big.txt', offset: 0 }, agent: h.host.agent, signal: h.signal }, ALLOW);
    assert.equal(ranged.kind, 'allow');
    const small = await policy({ name: 'read', arguments: { file_path: 'small.txt' }, agent: h.host.agent, signal: h.signal }, ALLOW);
    assert.equal(small.kind, 'allow');
  } finally {
    h.cleanup();
  }
});

test('post-execute indexes a big result, replaces it, and the full text stays searchable', async () => {
  const h = harness();
  try {
    const body = `needle-marker\n${Array.from({ length: 2000 }, (_, i) => `line ${i} ${'q'.repeat(40)}`).join('\n')}`;
    const replace = h.host.listener('tools/post-execute');
    const decision = await replace(
      { name: 'fl_bash', arguments: { command: 'cat build.log' }, callId: 'c1', agent: h.host.agent, signal: h.signal },
      { isError: false, content: [{ type: 'text', text: body }], value: {} },
      async () => ({ kind: 'accept' }),
    );
    assert.equal(decision.kind, 'accept');
    const replacement = decision.content[0].text;
    assert.ok(replacement.includes('Cut, '), replacement.slice(-160));
    assert.ok(replacement.trim().split('\n').at(-1).startsWith('Cut, '));
    assert.ok(replacement.includes('ctx_search'));
    assert.ok(byteLen(replacement) < 2048, `${byteLen(replacement)}`);
    const handle = /source:"(s[0-9a-z]+)"/.exec(replacement)[1];
    const search = h.host.tool('ctx_search');
    const ordered = await search.execute({ queries: [''], source: handle }, h.exec);
    assert.ok(ordered.text.includes('needle-marker'), ordered.text.slice(0, 120));

    const eventCount = await new Promise((resolve, reject) => {
      import('../lib/db.js').then(async ({ withStore }) => {
        try {
          const { resolveProject } = await import('../lib/project.js');
          const project = resolveProject(h.dir, h.dataDir);
          resolve(await withStore(project, (store) => Number(store.raw.prepare('SELECT COUNT(*) AS n FROM events WHERE call_id = ?').get('c1').n)));
        } catch (error) {
          reject(error);
        }
      });
    });
    assert.equal(eventCount, 1, 'the replace hook wrote exactly one row');
  } finally {
    h.cleanup();
  }
});

test('re-producing unread indexed content is flagged and reading it back counts as reuse', async () => {
  const h = harness();
  try {
    const body = `dup-marker\n${Array.from({ length: 2000 }, (_, i) => `row ${i} ${'z'.repeat(40)}`).join('\n')}`;
    const replace = h.host.listener('tools/post-execute');
    const run = (callId) => replace(
      { name: 'fl_bash', arguments: { command: 'cat big.log' }, callId, agent: h.host.agent, signal: h.signal },
      { isError: false, content: [{ type: 'text', text: body }], value: {} },
      async () => ({ kind: 'accept' }),
    );
    const first = await run('dup-1');
    assert.equal(first.kind, 'accept');
    const second = await run('dup-2');
    assert.equal(second.kind, 'accept');
    const project = resolveProject(h.dir, h.dataDir);
    const rows = () => withStore(project, (store) => store.raw.prepare('SELECT id, origin, access_count, duplicate_of FROM sources ORDER BY id').all());
    let stored = await rows();
    assert.equal(stored.length, 2);
    assert.equal(stored[0].origin, 'replace');
    assert.equal(Number(stored[0].access_count), 0);
    assert.equal(stored[1].duplicate_of, stored[0].id, 'the second identical result points at the unread copy');
    // Read the first source back: it is now accessed, so a later identical run copies the unread second one instead.
    const handle = /source:"(s[0-9a-z]+)"/.exec(first.content[0].text)[1];
    const search = h.host.tool('ctx_search');
    await search.execute({ queries: [''], source: handle }, { ...h.exec, callId: 'call-read' });
    stored = await rows();
    assert.equal(Number(stored[0].access_count), 1, 'the ordered read is recorded');
    await run('dup-3');
    stored = await rows();
    assert.equal(stored.length, 3);
    assert.equal(stored[1].duplicate_of, stored[0].id);
    assert.equal(stored[2].duplicate_of, stored[1].id, 'the newest unread copy is the duplicate candidate');
    assert.equal(Number(stored[2].access_count), 0);
  } finally {
    h.cleanup();
  }
});
test('a replaced call writes no second journal row from the result observer', async () => {
  const h = harness();
  try {
    const replace = h.host.listener('tools/post-execute');
    const result = { isError: false, content: [{ type: 'text', text: 'x'.repeat(20000) }], value: {} };
    const exec = { name: 'fl_bash', arguments: { command: 'cat big' }, callId: 'c2', agent: h.host.agent, signal: h.signal };
    await replace(exec, result, async () => ({ kind: 'accept' }));
    await h.host.emit('tools/result', exec, result);
    const count = await (async () => {
      const { withStore } = await import('../lib/db.js');
      const { resolveProject } = await import('../lib/project.js');
      return withStore(resolveProject(h.dir, h.dataDir), (store) => Number(store.raw.prepare('SELECT COUNT(*) AS n FROM events WHERE call_id = ?').get('c2').n));
    })();
    assert.equal(count, 1);
  } finally {
    h.cleanup();
  }
});

test('compaction injects a bounded state block and the next prompt a recall block', async () => {
  const h = harness();
  try {
    const agent = h.host.agent;
    await h.host.emit('agent/inbox/claimed', {
      agent,
      message: { source: { kind: 'user' }, content: [{ type: 'text', text: 'fix the flaky login test' }] },
      turn: 1,
    });
    await h.host.emit('tools/result',
      { name: 'bash', arguments: { command: 'npm test' }, callId: 'c3', agent, signal: h.signal },
      { isError: true, content: [{ type: 'text', text: 'test failed: login timeout' }] },
    );
    await h.host.emit('session/event', agent.session, { type: 'compaction/end', seq: 50, data: { compactionId: 'cmp-1' } });
    assert.equal(agent.injected.length, 1);
    const state = agent.injected[0].content[0].text;
    assert.ok(state.startsWith('<context_mode_state'), state.slice(0, 80));
    assert.ok(state.includes('now: fix the flaky login test'));
    assert.ok(state.includes('error #'));
    assert.ok(byteLen(state) <= 2048, `${byteLen(state)}`);
    assert.equal(agent.injected[0].source.kind, 'context-mode');

    await h.host.emit('agent/inbox/claimed', {
      agent,
      message: { source: { kind: 'user' }, content: [{ type: 'text', text: 'why does the login test time out' }] },
      turn: 2,
    });
    assert.equal(agent.injected.length, 2);
    const recall = agent.injected[1].content[0].text;
    assert.ok(recall.startsWith('<context_mode_recall>'), recall.slice(0, 80));
    assert.ok(recall.includes('login'));
    assert.ok(byteLen(recall) <= 2048, `${byteLen(recall)}`);
  } finally {
    h.cleanup();
  }
});

test('a resumed session gets one ctx_resume hint', async () => {
  const h = harness();
  try {
    const agent = h.host.agent;
    await h.host.emit('agent/inbox/claimed', {
      agent,
      message: { source: { kind: 'user' }, content: [{ type: 'text', text: 'earlier work' }] },
      turn: 1,
    });
    await h.host.emit('agent/created', { agent, source: 'resume', signal: h.signal });
    assert.equal(agent.injected.length, 1);
    assert.match(agent.injected[0].content[0].text, /Call ctx_resume/);
  } finally {
    h.cleanup();
  }
});

test('built-in exemptions always include skill and merge user extras', () => {
  const base = resolveConfig({});
  assert.ok(base.exemptTools.includes('skill'));
  assert.ok(base.exemptTools.includes('todo_write'));
  const merged = resolveConfig({ exemptTools: ['fl_bash', 'fl_bash', 'skill'] });
  assert.ok(merged.exemptTools.includes('skill'));
  assert.equal(merged.exemptTools.filter((name) => name === 'fl_bash').length, 1);
});

test('an invalid injection cap falls back to the per-tool Host caps', () => {
  assert.equal(resolveConfig({}).injectionCapBytes, null);
  // "abc" used to fall back to outputCap and silently cap every tool at 16 KiB.
  assert.equal(resolveConfig({ injectionCapBytes: 'abc' }).injectionCapBytes, null);
  assert.equal(resolveConfig({ injectionCapBytes: -5 }).injectionCapBytes, null);
  assert.equal(resolveConfig({ injectionCapBytes: 8192 }).injectionCapBytes, 8192);
  assert.equal(resolveConfig({ injectionCapBytes: 1e12 }).injectionCapBytes, 67108864);
});

test('the package ships a Web client half for the header chip', () => {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(manifest.exports['./client'], './client.js');
  assert.ok(manifest.files.includes('client.js'));
  assert.equal(manifest.dsh.client.platform, 'web');
  assert.equal(manifest.dsh.client.immediately, true);
  assert.ok(manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-conversation'));
});

test('skill results stay verbatim while data results still shrink', async () => {
  const h = harness();
  try {
    const replace = h.host.listener('tools/post-execute');
    const body = 'instruction line\n'.repeat(300);
    const skill = await replace(
      { name: 'skill', arguments: { name: 'dsh-doc' }, callId: 'sk1', agent: h.host.agent, signal: h.signal },
      { isError: false, content: [{ type: 'text', text: body }], value: {} },
      ALLOW,
    );
    assert.ok(skill.kind === 'allow' || skill.kind === 'accept');
    assert.equal(skill.content, undefined, 'skill output must not be replaced');
    const bash = await replace(
      { name: 'fl_bash', arguments: { command: 'cat log' }, callId: 'sk2', agent: h.host.agent, signal: h.signal },
      { isError: false, content: [{ type: 'text', text: body }], value: {} },
      ALLOW,
    );
    assert.equal(bash.kind, 'accept');
    assert.match(bash.content[0].text, /Cut, /);
  } finally {
    h.cleanup();
  }
});

test('config.exemptTools adds to the built-in exemptions', async () => {
  const h = harness({ exemptTools: ['fl_bash'] });
  try {
    const replace = h.host.listener('tools/post-execute');
    const decision = await replace(
      { name: 'fl_bash', arguments: { command: 'cat log' }, callId: 'ex1', agent: h.host.agent, signal: h.signal },
      { isError: false, content: [{ type: 'text', text: 'y'.repeat(8000) }], value: {} },
      ALLOW,
    );
    assert.ok(decision.kind === 'allow' || decision.kind === 'accept');
    assert.equal(decision.content, undefined);
  } finally {
    h.cleanup();
  }
});
