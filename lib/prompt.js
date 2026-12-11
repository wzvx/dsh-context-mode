/**
 * The one static system-prompt section.
 *
 * Static is a requirement, not a style choice: a section whose text changes
 * between steps invalidates the provider's cached prompt prefix. Anything
 * dynamic (a state block, a recall block) is delivered as an injected message
 * instead.
 */

const BATCHING = `When you already know every command a step needs, pass them together to ctx_batch and ask for the parts you care about: one call instead of several, and only the matching sections come back. When each result decides the next command, keep the calls separate.`;

/**
 * Render the section for one configuration.
 *
 * The ctx_batch paragraph is the only optional part: an A/B run can turn it off
 * (`batchingGuidance: false`) without changing anything else, which is what
 * makes a two-arm comparison meaningful.
 * @param {{ batchingGuidance?: boolean }} [options]
 * @returns {string} the static prompt section.
 */
export function instructions(options = {}) {
  return options.batchingGuidance === false ? INSTRUCTIONS.replace(BATCHING + '\n\n', '') : INSTRUCTIONS;
}

export const INSTRUCTIONS = `context-mode keeps large tool output out of the conversation.

When a step counts, sums, filters or finds something in more than about 20 lines of data (logs, test or build output, big JSON or CSV, long files, web pages), use ctx_execute and print only the answer, not a raw shell or read result.

When you already know every command a step needs, pass them together to ctx_batch and ask for the parts you care about: one call instead of several, and only the matching sections come back. When each result decides the next command, keep the calls separate.

A large tool result is indexed and replaced by its best-matching parts plus a ctx_search pointer; the full text stays searchable. The same holds for files and URLs stored with ctx_index. Prefer ctx_search with several queries at once. A pointer names a source; read that source in order with queries:[""] and page it with the offset from its More: line.

A full-file read over the read limit is denied. Read the file with offset and limit, or run ctx_execute with file set and print only what you need.

After a compaction, call ctx_resume before repeating earlier work. Use normal tools for small output and for edits.`;