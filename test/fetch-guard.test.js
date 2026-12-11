import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SsrfError, bareHost, guardedFetch, isBlockedAddress, resetFakeIpProbe, resolveChecked,
} from '../lib/fetch-guard.js';

const PUBLIC = [{ address: '93.184.216.34', family: 4 }];
const publicLookup = async () => PUBLIC;
const noProbe = async () => false;

test('private, loopback and metadata ranges are blocked', () => {
  for (const address of [
    '127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254',
    '100.64.0.1', '198.18.0.5', '0.0.0.0', '240.0.0.1', '255.255.255.255',
    '::1', '::', 'fc00::1', 'fd12:3456::1', 'fe80::1', 'fec0::1', '64:ff9b:1::10.0.0.1',
    '64:ff9b::10.0.0.1', '2002:0a00:0001::1', 'not-an-address',
  ]) {
    assert.equal(isBlockedAddress(address), true, address);
  }
});

test('public addresses pass', () => {
  for (const address of ['8.8.8.8', '1.1.1.1', '93.184.216.34', '2606:4700:4700::1111']) {
    assert.equal(isBlockedAddress(address), false, address);
  }
});

test('bareHost strips IPv6 brackets and the root dot', () => {
  assert.equal(bareHost('[::1]'), '::1');
  assert.equal(bareHost('Example.COM.'), 'example.com');
});

test('an IP literal is checked without any DNS lookup', async () => {
  let called = 0;
  const lookupImpl = async () => { called += 1; return PUBLIC; };
  await assert.rejects(() => resolveChecked('127.0.0.1', { lookupImpl }), SsrfError);
  await assert.rejects(() => resolveChecked('[::1]', { lookupImpl }), SsrfError);
  assert.equal(called, 0);
  const ok = await resolveChecked('93.184.216.34', { lookupImpl });
  assert.equal(ok[0].address, '93.184.216.34');
  assert.equal(called, 0);
});

test('a name resolving to any private address is rejected', async () => {
  let probed = 0;
  const lookupImpl = async () => [{ address: '8.8.8.8', family: 4 }, { address: '10.0.0.5', family: 4 }];
  await assert.rejects(
    () => resolveChecked('mixed.example', { lookupImpl, probeFakeIp: async () => { probed += 1; return false; } }),
    (err) => err instanceof SsrfError && err.code === 'SSRF' && /Blocked private address mixed\.example/.test(err.message),
  );
  assert.equal(probed, 0, 'the fake-IP probe is not consulted for a non-pool address');
});

test('a name resolving public addresses passes', async () => {
  const addrs = await resolveChecked('example.com', { lookupImpl: publicLookup, probeFakeIp: noProbe });
  assert.equal(addrs[0].address, '93.184.216.34');
  assert.equal(addrs[0].family, 4);
});

test('Fake-IP answers are exempt only behind a Fake-IP resolver', async () => {
  resetFakeIpProbe();
  const lookupImpl = async () => [{ address: '198.18.0.7', family: 4 }];
  await assert.rejects(
    () => resolveChecked('docs.example', { lookupImpl, probeFakeIp: async () => false }),
    SsrfError,
  );
  const addrs = await resolveChecked('docs.example', { lookupImpl, probeFakeIp: async () => true });
  assert.equal(addrs[0].address, '198.18.0.7');
});

test('guardedFetch refuses a private target before any request', async () => {
  let requests = 0;
  const requestImpl = async () => { requests += 1; return { status: 200, headers: {}, text: '', url: '' }; };
  await assert.rejects(() => guardedFetch('http://127.0.0.1:8080/admin', { requestImpl }), SsrfError);
  await assert.rejects(() => guardedFetch('http://169.254.169.254/latest/meta-data/', { requestImpl }), SsrfError);
  await assert.rejects(() => guardedFetch('file:///etc/passwd', { requestImpl }), /Only http\(s\) URLs/);
  assert.equal(requests, 0);
});

test('every redirect hop is re-validated', async () => {
  const seen = [];
  const requestImpl = async (url, address) => {
    seen.push(address + url.pathname);
    return { status: 302, headers: { location: 'http://10.0.0.1/internal' }, text: '', url: url.href };
  };
  await assert.rejects(
    () => guardedFetch('https://public.example/start', { requestImpl, lookupImpl: publicLookup, probeFakeIp: noProbe }),
    SsrfError,
  );
  assert.deepEqual(seen, ['93.184.216.34/start'], 'the public hop is fetched once, the private hop is refused');
});

test('a public redirect chain is followed and the hop cap is enforced', async () => {
  const requestImpl = async (url) => ({
    status: 302, headers: { location: '/next' }, text: '', url: url.href,
  });
  await assert.rejects(
    () => guardedFetch('https://public.example/start', {
      requestImpl, lookupImpl: publicLookup, probeFakeIp: noProbe, maxHops: 2,
    }),
    /Too many redirects \(more than 2\)/,
  );
  let hops = 0;
  const okImpl = async (url) => {
    hops += 1;
    return hops < 3
      ? { status: 301, headers: { location: 'https://public.example/page' + hops }, text: '', url: url.href }
      : { status: 200, headers: { 'content-type': 'text/html' }, text: '<html>ok</html>', url: url.href };
  };
  const res = await guardedFetch('https://public.example/start', {
    requestImpl: okImpl, lookupImpl: publicLookup, probeFakeIp: noProbe,
  });
  assert.equal(res.status, 200);
  assert.equal(res.text, '<html>ok</html>');
  assert.equal(hops, 3);
});
