/**
 * SSRF guard for `ctx_index(url)`, following context-mode v2's
 * `src/core/sandbox/fetch.ts` model:
 *
 *   - only http(s);
 *   - resolve the URL's own host in this process and reject every address that
 *     is private, loopback, link-local, CGNAT, benchmark or reserved (IPv4,
 *     IPv6, plus the IPv4 carried inside NAT64 / 6to4 forms);
 *   - follow redirects as new hops, re-checking each one;
 *   - connect to the address that was checked (the lookup is pinned), so DNS
 *     cannot rebind between the check and the socket;
 *   - a Fake-IP DNS (Mihomo/Clash answers every name inside 198.18.0.0/15)
 *     is detected once per process and exempted for DNS-resolved names only.
 *
 * Proxy environment variables are not read: this plugin has never proxied
 * fetches, so there is no proxy hop to reason about.
 */

import { randomBytes } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';

const PRIVATE_RANGES = [
  ['127.0.0.0', 8, 'ipv4'], // loopback
  ['10.0.0.0', 8, 'ipv4'],
  ['172.16.0.0', 12, 'ipv4'],
  ['192.168.0.0', 16, 'ipv4'],
  ['169.254.0.0', 16, 'ipv4'], // link-local, cloud metadata
  ['0.0.0.0', 8, 'ipv4'], // "this network"
  ['100.64.0.0', 10, 'ipv4'], // CGNAT / shared address space (RFC 6598)
  ['198.18.0.0', 15, 'ipv4'], // benchmarking (RFC 2544)
  ['240.0.0.0', 4, 'ipv4'], // reserved and broadcast
  ['::1', 128, 'ipv6'],
  ['::', 128, 'ipv6'],
  ['::', 96, 'ipv6'], // IPv4-compatible ::a.b.c.d (deprecated)
  ['64:ff9b:1::', 48, 'ipv6'], // local-use NAT64 (RFC 8215)
  ['fc00::', 7, 'ipv6'],
  ['fe80::', 10, 'ipv6'],
  ['fec0::', 10, 'ipv6'], // site-local (RFC 3879)
];
const BLOCKED = new BlockList();
for (const [net, prefix, type] of PRIVATE_RANGES) BLOCKED.addSubnet(net, prefix, type);

const FAKE_IP_POOL = new BlockList();
FAKE_IP_POOL.addSubnet('198.18.0.0', 15, 'ipv4');
const FAKE_IP_PROBE_TLD = '.invalid';
const FAKE_IP_PROBE_MS = 1500;

export const FETCH_MAX_HOPS = 5;
export const FETCH_TIMEOUT_MS = 20000;
const UA = 'dsh-context-mode/0.1.0 (+https://github.com/dsh-context-mode)';

/** Raised when a URL or one of its redirect hops points at a private address. */
export class SsrfError extends Error {
  constructor(host) {
    super(`Blocked private address ${host}. Fix: use a public URL.`);
    this.name = 'SsrfError';
    this.code = 'SSRF';
    this.host = host;
  }
}

/** Strip the brackets a URL puts around an IPv6 literal. */
export function bareHost(hostname) {
  let host = String(hostname ?? '').trim().toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  return host.endsWith('.') ? host.slice(0, -1) : host;
}

function ipv6Words(address) {
  const zone = address.indexOf('%');
  const a = zone < 0 ? address : address.slice(0, zone);
  const words = (part) => {
    if (part === '') return [];
    const out = [];
    for (const w of part.split(':')) {
      if (w.includes('.')) {
        const q = w.split('.').map(Number);
        out.push(q[0] * 256 + q[1], q[2] * 256 + q[3]);
      } else out.push(Number.parseInt(w, 16));
    }
    return out;
  };
  const gap = a.indexOf('::');
  if (gap < 0) return words(a);
  const head = words(a.slice(0, gap));
  const tail = words(a.slice(gap + 2));
  return [...head, ...new Array(8 - head.length - tail.length).fill(0), ...tail];
}

function dotted(hi, lo) {
  return [hi >> 8, hi & 255, lo >> 8, lo & 255].join('.');
}

/** The IPv4 address a NAT64 (64:ff9b::/96) or 6to4 (2002::/16) address carries. */
function embeddedIpv4(address) {
  const w = ipv6Words(address);
  if (w[0] === 0x64 && w[1] === 0xff9b && w[2] === 0 && w[3] === 0 && w[4] === 0 && w[5] === 0) {
    return dotted(w[6], w[7]);
  }
  if (w[0] === 0x2002) return dotted(w[1], w[2]);
  return undefined;
}

/** True when the literal address may not be fetched (or is not an address at all). */
export function isBlockedAddress(address) {
  const family = isIP(String(address ?? ''));
  if (family === 0) return true;
  if (BLOCKED.check(address, family === 4 ? 'ipv4' : 'ipv6')) return true;
  if (family === 6) {
    const inner = embeddedIpv4(address);
    if (inner !== undefined && BLOCKED.check(inner, 'ipv4')) return true;
  }
  return false;
}

function inFakeIpPool(address) {
  return isIP(address) === 4 && FAKE_IP_POOL.check(address, 'ipv4');
}

let fakeIpProbe;
/** Learn once per process whether DNS answers every name inside the Fake-IP pool. */
export function probeFakeIp(lookupImpl = dnsLookup) {
  fakeIpProbe ??= new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), FAKE_IP_PROBE_MS);
    timer.unref();
    lookupImpl(randomBytes(8).toString('hex') + FAKE_IP_PROBE_TLD, { all: true }).then(
      (addrs) => resolve(addrs.length > 0 && addrs.every((a) => inFakeIpPool(a.address))),
      () => resolve(false),
    );
  });
  return fakeIpProbe;
}

/** Test seam: forget the learned Fake-IP answer. */
export function resetFakeIpProbe() {
  fakeIpProbe = undefined;
}

/**
 * Resolve a host and throw `SsrfError` when any resolved address is private.
 * IP literals are checked without a lookup.
 * @returns {Promise<{ address: string, family: number }[]>}
 */
export async function resolveChecked(hostname, options = {}) {
  const host = bareHost(hostname);
  const family = isIP(host);
  if (family !== 0) {
    if (isBlockedAddress(host)) throw new SsrfError(host);
    return [{ address: host, family }];
  }
  const lookupImpl = options.lookupImpl ?? dnsLookup;
  const probe = options.probeFakeIp ?? probeFakeIp;
  let addrs;
  try {
    addrs = await lookupImpl(host, { all: true });
  } catch (err) {
    throw new Error(`Could not resolve ${host}: ${err?.code ?? err?.message ?? 'lookup failed'}.`);
  }
  if (!Array.isArray(addrs) || addrs.length === 0) throw new Error(`Could not resolve ${host}.`);
  const pooled = addrs.filter((a) => inFakeIpPool(a.address));
  for (const a of addrs) {
    if (pooled.includes(a)) continue;
    if (isBlockedAddress(a.address)) throw new SsrfError(host);
  }
  if (pooled.length > 0) {
    const exempt = await probe(lookupImpl);
    if (!exempt) throw new SsrfError(host);
  }
  return addrs.map((a) => ({ address: a.address, family: a.family ?? isIP(a.address) }));
}

function assertHttpUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`Not a URL: ${String(raw).slice(0, 120)}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`Only http(s) URLs can be fetched, not ${url.protocol}`);
  }
  return url;
}

/** One GET against an address that already passed the guard; the lookup is pinned. */
function requestOnce(url, address, options) {
  return new Promise((resolve, reject) => {
    const secure = url.protocol === 'https:';
    const mod = secure ? https : http;
    const family = isIP(address);
    const req = mod.request(
      {
        method: 'GET',
        host: bareHost(url.hostname),
        port: url.port === '' ? (secure ? 443 : 80) : Number(url.port),
        path: (url.pathname || '/') + (url.search || ''),
        headers: { 'user-agent': UA, accept: '*/*', 'accept-encoding': 'identity' },
        lookup: (hostname, opts, cb) => cb(null, address, family),
        signal: options.signal,
      },
      (res) => {
        const type = String(res.headers['content-type'] ?? '');
        const head = { 'content-type': type, location: res.headers.location ?? '' };
        const cap = options.maxBytes * 4;
        const parts = [];
        let size = 0;
        let settled = false;
        const done = (fn, value) => {
          if (settled) return;
          settled = true;
          fn(value);
        };
        res.on('data', (chunk) => {
          if (settled) return;
          size += chunk.length;
          if (size > cap) {
            parts.push(chunk.subarray(0, chunk.length - (size - cap)));
            res.destroy();
            done(resolve, { status: res.statusCode ?? 0, headers: head, text: Buffer.concat(parts).toString('utf8'), url: url.href });
            return;
          }
          parts.push(chunk);
        });
        res.on('end', () => done(resolve, {
          status: res.statusCode ?? 0,
          headers: head,
          text: Buffer.concat(parts).toString('utf8'),
          url: url.href,
        }));
        res.on('error', (err) => done(reject, err));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

/**
 * Fetch a URL with redirects re-validated per hop.
 * @returns {Promise<{ status: number, headers: Record<string,string>, text: string, url: string }>}
 */
export async function guardedFetch(rawUrl, options = {}) {
  const maxBytes = options.maxBytes ?? 2 * 1024 * 1024;
  const maxHops = options.maxHops ?? FETCH_MAX_HOPS;
  const timeoutMs = options.timeoutMs ?? FETCH_TIMEOUT_MS;
  const requestImpl = options.requestImpl ?? requestOnce;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  const signal = controller.signal;
  try {
    let url = assertHttpUrl(rawUrl);
    for (let hop = 0; hop <= maxHops; hop += 1) {
      const addrs = await resolveChecked(url.hostname, options);
      const res = await requestImpl(url, addrs[0].address, { signal, maxBytes });
      const location = res.headers?.location;
      if ([301, 302, 303, 307, 308].includes(res.status) && location) {
        if (hop === maxHops) throw new Error(`Too many redirects (more than ${maxHops}).`);
        url = assertHttpUrl(new URL(location, url).href);
        continue;
      }
      return res;
    }
    throw new Error(`Too many redirects (more than ${maxHops}).`);
  } finally {
    clearTimeout(timer);
  }
}
