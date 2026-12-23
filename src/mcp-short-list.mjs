// The short tool list of `dalan mcp`, chosen with DALAN_TOOLS=short (`dalan setup --client` writes it into a new entry).
// It shows ten everyday tools and `dalan_more`, the door to the rest. It changes what is shown and nothing else: every
// call goes through the frame handler given here, so each limit and refusal of a direct call stays, and a direct call
// to an unlisted name is answered as before. Workers have their own list in server.mjs, which this does not touch.

export const TOOLS_ENV = 'DALAN_TOOLS';
export const shortListOn = env => env?.[TOOLS_ENV] === 'short';

export const SHORT_LIST = Object.freeze(['dalan_submit', 'dalan_wait', 'dalan_result', 'dalan_questions',
  'dalan_answer', 'dalan_inbox', 'dalan_jobs', 'dalan_cancel', 'dalan_publish', 'dalan_status', 'dalan_more']);

export const SHORT_INSTRUCTIONS = 'Local requester tools for a Dalan bridge. To give a job to a worker, call dalan_submit, then dalan_wait, then dalan_result. On a waiting question call dalan_questions, dalan_answer, then dalan_wait again. At the start of a session, call dalan_inbox once: it lists finished results you have not read, including jobs from earlier sessions; tell the user about them. dalan_more reaches the other Dalan tools.';

// One flat form. Each name is a top-level argument that the full dalan_submit accepts; the server checks the values.
const text = description => ({ type: 'string', description });
const submitForm = {
  description: 'Give one job to a Dalan worker. Only brief is required. With repo and brief it is a reading job (a report, no patch); when the worker must change files, also set execution_scope to implementation. Returns the request_id to pass to dalan_wait. A refused job comes back with the reasons: change it and send again.',
  inputSchema: { type: 'object', additionalProperties: false, required: ['brief'], properties: {
    brief: text('The job, in plain words, used exactly as written.'),
    repo: text('GitHub owner/repo, when the job is about a repository.'),
    base: text('Where the work starts: a commit SHA, a branch or #N. Needs repo. Left out: the default branch. "working-tree" (read-only jobs) takes your tracked changes and unpushed commits along; use it only when your user asked for that work to be sent.'),
    execution_scope: { type: 'string', enum: ['read-only', 'implementation'], description: 'implementation when the worker must change files. Left out: read-only.' },
    publication: { type: 'string', enum: ['patch_only', 'branch', 'draft'], description: 'Set draft, with base_ref, when the user asks for a pull request; dalan_publish opens it later. Left out: nothing is published.' },
    base_ref: text('The target branch of the pull request, such as main. Needs repo.'),
    worker: text('Leave out unless the job needs one certain worker.'),
    follows: text('The request_id of a finished job that this one continues.'),
    after: text('The request_id of a job that must end before this one is sent.'),
    request_id: text('Leave out. To send the very same job again, repeat the ID you chose the first time (8 to 128 letters, digits, _ or -).'),
  } },
};

const MORE_TOOL = Object.freeze({
  name: 'dalan_more', title: 'Other Dalan tools',
  description: 'The other Dalan tools, such as messaging a running worker, adding a note to a job, or reading an exact file a job returned. No arguments: the names. tool: how to use it. tool and arguments ({} when it takes none): run it. It does not send, cancel, publish or remove a job, or record a verdict.',
  inputSchema: { type: 'object', additionalProperties: false, properties: {
    tool: text('A name from the list this tool gives.'),
    arguments: { type: 'object', description: 'The arguments of that tool.' },
  } },
  annotations: { title: 'Other Dalan tools', readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
});

// dalan_more runs these and no other, so a tool added to the full list stays shut until it is named here. A person who
// lets their agent call dalan_more without asking has allowed no more than this: reading, checking a job without
// sending it, and writing to a worker that already has one.
export const MORE_RUNS = Object.freeze(['dalan_forecast', 'dalan_tell', 'dalan_note', 'dalan_artifact', 'dalan_tools',
  'dalan_work_recover', 'dalan_work_artifact', 'dalan_work_questions', 'dalan_work_answer']);

// What to do instead of the others: each starts a job (which spends a worker's time and quota), ends or removes
// something, or records a verdict for the user. `listed` ones are shown by dalan_more; the rest are not, because a
// model that sees them tries them first.
const REFUSED = new Map([
  ['dalan_accept', { listed: true, why: 'A verdict on a result is yours to record', run: 'dalan accept REQUEST_ID (or: dalan reject REQUEST_ID)' }],
  ['dalan_untell', { listed: true, why: 'It removes a message', run: 'dalan untell MESSAGE_ID' }],
  ['dalan_correct', { listed: true, why: 'It sends a new job and closes the earlier result to acceptance', run: 'dalan submit --revises REQUEST_ID --brief TEXT' }],
  ['dalan_delegate', { why: 'It sends a job', run: 'dalan submit --brief TEXT', instead: 'dalan_submit' }],
  ['dalan_work_offer', { why: 'It sends a job', run: 'dalan submit --brief TEXT', instead: 'dalan_submit' }],
  ['dalan_work_follow', { why: 'It sends a job', run: 'dalan submit --follows REQUEST_ID --brief TEXT', instead: 'dalan_submit with follows' }],
  ['dalan_work_correct', { why: 'It cancels a job and sends another', run: 'dalan submit --revises REQUEST_ID --brief TEXT' }],
  ['dalan_work_withdraw', { why: 'It cancels a job', run: 'dalan cancel-if-queued REQUEST_ID', instead: 'dalan_cancel' }],
  ['dalan_work_use', { why: 'A verdict on a result is yours to record', run: 'dalan decide REQUEST_ID WORD' }],
]);
const UNDECIDED = { why: 'It is not one of the tools dalan_more may run', run: 'dalan help --all' };

const toolResult = (value, isError = false) => ({ content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
  ...(typeof value === 'string' ? {} : { structuredContent: value }), ...(isError ? { isError: true } : {}) });
const badRequest = error => toolResult({ error, request_certainty: 'not_sent' }, true);
const refusal = (name, { why, run, instead }) => toolResult({ code: 'not_run_by_dalan_more',
  error: `${why}, so dalan_more does not run ${name}. Nothing was done.`,
  ...(instead ? { use: `Call ${instead}.` } : {}), run_yourself: run, request_certainty: 'not_sent' }, true);
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// dalan_publish names the field where the full form of a job has it; the flat form has it at the top.
const shortForm = tool => (tool.name === 'dalan_submit' ? { ...tool, ...submitForm }
  : tool.name === 'dalan_publish' ? { ...tool, description: tool.description.replace('assignment.publication', 'publication') } : tool);

// Wrap the frame handler of mcp-stdio.mjs (`inner`) for one short-list session.
export function shortListHandler(inner) {
  // The full list as this request would get it, with the client's limits and its Tasks tool.
  const fullList = async (message, options) => (await inner({ ...message, method: 'tools/list' }, options)).result?.tools;

  // Returns a whole frame when the handler itself answered, or a tool result to wrap.
  async function more(message, options) {
    const { name: _door, arguments: given = {}, ...rest } = message.params;
    if (!isRecord(given)) return { result: badRequest('arguments must be an object') };
    if (Object.keys(given).some(key => key !== 'tool' && key !== 'arguments')) return { result: badRequest('dalan_more takes only tool and arguments; put the arguments of the other tool inside arguments') };
    // Small models ask for the names with tool "" or arguments {}.
    const name = given.tool === '' ? undefined : given.tool;
    const args = name === undefined && isRecord(given.arguments) && !Object.keys(given.arguments).length ? undefined : given.arguments;
    if (name === undefined && args !== undefined) return { result: badRequest('arguments needs tool') };
    const full = await fullList(message, options);
    if (name === undefined) {
      const run = full.filter(tool => MORE_RUNS.includes(tool.name)).map(tool => `${tool.name}: ${tool.title}`);
      const yours = full.filter(tool => REFUSED.get(tool.name)?.listed).map(tool => `${tool.name}: ${tool.title}. You run it: ${REFUSED.get(tool.name).run}`);
      return { result: toolResult([...run, '', 'Not run by dalan_more:', ...yours].join('\n')) };
    }
    if (name === 'dalan_more') return { result: badRequest('dalan_more does not run itself') };
    if (SHORT_LIST.includes(name)) return { result: badRequest(`call ${name} by its own name; dalan_more does not run it`) };
    const tool = full.find(row => row.name === name);
    const refused = MORE_RUNS.includes(name) ? undefined : REFUSED.get(name) ?? (tool ? UNDECIDED : undefined);
    if (!tool && !refused) return { result: badRequest('unknown tool; call dalan_more with no arguments for the names') };
    if (args === undefined) {
      if (refused) return { result: refusal(name, refused) };
      return { result: toolResult({ name, description: tool.description, inputSchema: tool.inputSchema }) };
    }
    const call = { ...message, params: { ...rest, name, arguments: args } };
    if (refused) {
      // Continuing tools: let the handler make its own checks (contract version, Tasks, arguments) and refuse in place
      // of the work itself. A Tasks request without the feature gets the handler's own refusal, which does nothing.
      if (name.startsWith('dalan_work_')) return { frame: await inner(call, { ...options, requesterWork: async () => refusal(name, refused) }) };
      if (name !== 'dalan_delegate' || tool) return { result: refusal(name, refused) };
    }
    return { frame: await inner(call, options) };
  }

  return async function handle(message, options = {}) {
    const method = message?.method;
    if (method === 'tools/call' && message.params?.name === 'dalan_more' && message.id !== undefined) {
      // The handler's reply to a ping carries the envelope of this protocol revision, or its refusal of the request.
      const envelope = await inner({ ...message, method: 'ping' }, options);
      if (!envelope?.result) return envelope;
      const answer = await more(message, options);
      return answer.frame ?? { ...envelope, result: { ...envelope.result, ...answer.result } };
    }
    const frame = await inner(message, options);
    if (!frame?.result) return frame;
    if (method === 'tools/list') {
      const byName = new Map([...frame.result.tools, MORE_TOOL].map(tool => [tool.name, shortForm(tool)]));
      return { ...frame, result: { ...frame.result, tools: SHORT_LIST.map(name => byName.get(name)) } };
    }
    if (method === 'initialize' || method === 'server/discover') {
      const profile = options.clientProfile?.instructions;
      return { ...frame, result: { ...frame.result, instructions: profile ? `${SHORT_INSTRUCTIONS} ${profile}` : SHORT_INSTRUCTIONS } };
    }
    return frame;
  };
}
