import test from 'node:test';
import assert from 'node:assert/strict';
import { chunkText } from '../lib/chunk.js';
import { buildUnits } from '../lib/units.js';
import { capBytes, byteLen } from '../lib/util.js';

test('plain text splits on blank lines and never spans two blocks', () => {
  const text = 'alpha\nbeta\n\ngamma\n';
  const chunks = chunkText(text, 'text', 4096);
  assert.equal(chunks.length, 2);
  assert.equal(chunks[0].text, 'alpha\nbeta');
  assert.equal(chunks[1].text, 'gamma');
  assert.equal(chunks[0].ord, 0);
  assert.equal(chunks[1].ord, 1);
});

test('default cap cuts long lines on the byte boundary', () => {
  const line = 'x'.repeat(10000);
  const text = [line, 'tail'].join('\n');
  const chunks = chunkText(text, 'text', 4096);
  assert.ok(chunks.length >= 3);
  for (const chunk of chunks) assert.ok(byteLen(chunk.text) <= 4096, `${byteLen(chunk.text)} <= 4096`);
});

test('a small cap packs short lines but keeps one whole line up to 4096 bytes', () => {
  const short = Array.from({ length: 10 }, (_, i) => `line ${i} ${'a'.repeat(20)}`).join('\n');
  for (const chunk of chunkText(short, 'text', 100)) assert.ok(byteLen(chunk.text) <= 100);
  const long = 'b'.repeat(1000);
  const chunks = chunkText(long, 'text', 100);
  assert.equal(chunks.length, 1);
  assert.equal(byteLen(chunks[0].text), 1000);
});

test('markdown headings title their section and never share a chunk across headings', () => {
  const text = '# Alpha\none\n\n## Beta\ntwo\n\n# Gamma\nthree\n';
  const chunks = chunkText(text, 'md', 4096);
  const titles = chunks.map((chunk) => chunk.title);
  assert.deepEqual(titles, ['Alpha', 'Alpha > Beta', 'Gamma']);
  assert.ok(chunks[0].text.startsWith('# Alpha'));
  assert.ok(chunks[2].text.startsWith('# Gamma'));
});

test('a fitting fence stays whole', () => {
  const text = 'intro\n\n```js\nconst a = 1;\nconst b = 2;\n```\n\noutro\n';
  const chunks = chunkText(text, 'md', 4096);
  const fenceChunk = chunks.find((chunk) => chunk.text.includes('const a = 1;'));
  assert.ok(fenceChunk.text.includes('```js'));
  assert.ok(fenceChunk.text.includes('```'));
});

test('an oversized fence becomes valid fenced pieces', () => {
  const body = Array.from({ length: 40 }, (_, i) => `line ${i} ${'y'.repeat(30)}`).join('\n');
  const text = `# Code\n\n\`\`\`\n${body}\n\`\`\`\n`;
  const chunks = chunkText(text, 'md', 256);
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) {
    assert.ok(byteLen(chunk.text) <= 256, `${byteLen(chunk.text)} <= 256`);
    if (chunk.text.startsWith('```')) {
      assert.ok(chunk.text.endsWith('```'));
      assert.ok(chunk.text.split('\n').length >= 3);
    }
  }
});

test('CRLF is normalized and a BOM is stripped', () => {
  const chunks = chunkText('\uFEFFa\r\nb', 'text');
  assert.equal(chunks[0].text, 'a\nb');
});

test('an empty source has no chunks', () => {
  assert.deepEqual(chunkText('', 'text'), []);
  assert.deepEqual(chunkText('   \n\n ', 'text'), []);
});

test('line units keep indentation ancestors and whole lines', () => {
  const text = 'class A:\n    def run(self):\n        return 1\n';
  const units = buildUnits(text);
  assert.equal(units.length, 3);
  assert.equal(units[2].ord, 2);
  assert.ok(units[2].body.includes('class A:'));
  assert.ok(units[2].body.endsWith('        return 1'));
  assert.ok(byteLen(units[2].body) <= 2048);
});

test('capBytes never splits a surrogate pair', () => {
  const text = '😀😀😀';
  for (let max = 1; max <= 12; max += 1) {
    const cut = capBytes(text, max);
    assert.ok(byteLen(cut) <= max);
    assert.ok(!/[\uD800-\uDBFF]$/.test(cut));
  }
});