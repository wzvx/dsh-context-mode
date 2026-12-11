/**
 * A small HTML-to-readable-text conversion for `ctx_index(url)`.
 *
 * This is deliberately not a full readability engine: scripts, styles, svg,
 * comments and tags are removed, block tags become line breaks, list items get
 * a dash, common entities are decoded, and whitespace is collapsed. The raw
 * HTML is indexed as a second source (`<label> (raw)`) only when it differs.
 */

const ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  rsquo: '’',
  lsquo: '‘',
  rdquo: '”',
  ldquo: '“',
  copy: '©',
  reg: '®',
  trade: '™',
  middot: '·',
};

function decodeEntities(text) {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      try {
        return String.fromCodePoint(Number.parseInt(hex, 16));
      } catch {
        return '';
      }
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      try {
        return String.fromCodePoint(Number.parseInt(dec, 10));
      } catch {
        return '';
      }
    })
    .replace(/&([a-z]+);/gi, (match, name) => ENTITIES[name.toLowerCase()] ?? match);
}

/**
 * Convert one HTML document to text.
 * @param {string} html
 * @returns {{ text: string, title: string }}
 */
export function htmlToText(html) {
  const source = String(html ?? '');
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(source);
  const title = titleMatch === null ? '' : decodeEntities(titleMatch[1]).replace(/\s+/g, ' ').trim();
  let text = source
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|noscript|template|svg|iframe)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<(br|hr)\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|section|article|header|footer|main|aside|nav|li|tr|h[1-6]|blockquote|pre|table|ul|ol|dl|dd|dt)>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '- ')
    .replace(/<td\b[^>]*>/gi, ' ')
    .replace(/<[^>]+>/g, '');
  text = decodeEntities(text);
  text = text
    .split('\n')
    .map((line) => line.replace(/[ \t\f\v]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { text, title };
}