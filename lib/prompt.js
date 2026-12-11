/**
 * The one static system-prompt section.
 *
 * Static is a requirement, not a style choice: a section whose text changes
 * between steps invalidates the provider's cached prompt prefix. Anything
 * dynamic (a state block, a recall block) is delivered as an injected message
 * instead.
 */

/** The one paragraph an A/B run may switch off (see `instructions`). */
const MERGE_GUIDANCE = `When a step needs several independent commands, write one ctx_execute script instead of many shell calls and print only the parts you care about; when each result decides the next command, keep the calls separate. When each command's raw output has to stay separate and searchable, ctx_batch takes the commands plus the queries.`;

/** Every paragraph of the section, in order. One source: no text is duplicated. */
const PARAGRAPHS = [
  'context-mode keeps large tool output out of the conversation.',
  'When a step counts, sums, filters or finds something in more than about 20 lines of data (logs, test or build output, big JSON or CSV, long files, web pages), use ctx_execute and print only the answer, not a raw shell or read result.',
  MERGE_GUIDANCE,
  'A large tool result is indexed and replaced by its best-matching parts plus a ctx_search pointer; the full text stays searchable. The same holds for files and URLs stored with ctx_index. Prefer ctx_search with several queries at once. A pointer names a source; read that source in order with queries:[""] and page it with the offset from its More: line.',
  'A full-file read over the read limit is denied. Read the file with offset and limit, or run ctx_execute with file set and print only what you need.',
  'After a compaction, call ctx_resume before repeating earlier work. Use normal tools for small output and for edits.',
];

export const INSTRUCTIONS = PARAGRAPHS.join('\n\n');

/**
 * Render the section for one configuration.
 *
 * `batchingGuidance: false` drops the merge paragraph and nothing else, so a
 * two-arm comparison changes exactly one variable.
 * @param {{ batchingGuidance?: boolean }} [options]
 * @returns {string} the static prompt section.
 */
export function instructions(options = {}) {
  const paragraphs = options.batchingGuidance === false
    ? PARAGRAPHS.filter((paragraph) => paragraph !== MERGE_GUIDANCE)
    : PARAGRAPHS;
  return paragraphs.join('\n\n');
}
