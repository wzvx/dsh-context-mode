/**
 * Small shared helpers: UTF-8 byte accounting and code-point-safe caps.
 */

/** UTF-8 byte length of a string. */
export function byteLen(text) {
  return Buffer.byteLength(String(text ?? ''), 'utf8');
}

/**
 * Longest prefix of `text` whose UTF-8 bytes fit `max`, never splitting a
 * surrogate pair.
 */
export function capBytes(text, max) {
  const s = String(text ?? '');
  if (max <= 0) return '';
  if (byteLen(s) <= max) return s;
  let used = 0;
  let i = 0;
  while (i < s.length) {
    const cp = s.codePointAt(i);
    const ch = String.fromCodePoint(cp);
    const bytes = Buffer.byteLength(ch, 'utf8');
    if (used + bytes > max) break;
    used += bytes;
    i += ch.length;
  }
  return s.slice(0, i);
}

/** Strip one leading UTF-8 BOM. */
export function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** Fold whitespace runs outside quotes to one space (the command dedup key). */
export function canonicalText(text) {
  const s = String(text ?? '');
  let out = '';
  let quote = '';
  let pendingSpace = false;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (quote !== '') {
      out += ch;
      if (ch === '\\' && quote === '"' && i + 1 < s.length) {
        out += s[i + 1];
        i += 1;
      } else if (ch === quote) {
        quote = '';
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      if (pendingSpace && out !== '') out += ' ';
      pendingSpace = false;
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      pendingSpace = true;
      continue;
    }
    if (pendingSpace && out !== '') out += ' ';
    pendingSpace = false;
    out += ch;
  }
  return out.trim();
}

/** First line of a text, trimmed. */
export function firstLine(text) {
  const s = String(text ?? '');
  const nl = s.indexOf('\n');
  return (nl < 0 ? s : s.slice(0, nl)).trim();
}

/** A short, single-line representation for error/report text. */
export function oneLine(text, max = 200) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

/** Coerce a possibly-bigint SQLite integer to a safe number. */
export function toNumber(value) {
  if (typeof value === 'bigint') return Number(value);
  return Number(value ?? 0);
}