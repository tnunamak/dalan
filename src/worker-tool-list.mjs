// Which list of worker tools this bridge advertises.
// A hosted client keeps the tool list its owner approved. When the list changes, even by one optional field or a word in a
// description, the client can refuse every call until the owner refreshes the connector there; those calls never reach the
// bridge. So a release does not change the list by itself: it stays the one of 0.9.98, byte for byte
// (scripts/worker-tool-list-test.mjs), until the owner sets DALAN_WORKER_TOOL_LIST. A later addition gets a new name here.
// The bridge accepts the newer fields under either list.
export const WORKER_TOOL_LISTS = Object.freeze(['0.9.98', '0.9.99']);
export const NOTE_ACKS_HINT = ' Send up to 16 note_acks from exact get; malformed list shape rejects the entire call.';
const ADDED_IN_0_9_99 = Object.freeze({
  progress: ['note_acks'],
  release: ['end_context'],
  finish: ['note_acks', 'usage', 'failure_type'],
});

export function selectWorkerToolList(value) {
  const list = value || WORKER_TOOL_LISTS[0];
  if (!WORKER_TOOL_LISTS.includes(list)) throw new Error(`DALAN_WORKER_TOOL_LIST must be ${WORKER_TOOL_LISTS.join(' or ')}`);
  return list;
}

/** The advertised copy of `tools` for one list. The given definitions, which validate calls, are not changed. */
export function advertiseToolList(tools, list) {
  if (list !== '0.9.98') return tools;
  return tools.map(tool => {
    const added = ADDED_IN_0_9_99[tool.name];
    if (!added) return tool;
    const properties = Object.fromEntries(Object.entries(tool.inputSchema.properties).filter(([field]) => !added.includes(field)));
    return { ...tool, description: tool.description.replace(NOTE_ACKS_HINT, ''), inputSchema: { ...tool.inputSchema, properties } };
  });
}
