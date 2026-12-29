// What T3 Code puts around a user's text in session/prompt, and the identity token an adapter's caller puts first.
export const CONTINUE_PROMPT = 'Continue where you left off.'; // T3's restart continuation prompt (RestartContinuation.ts)

// T3's instruction envelope occurs at the start of the first text block:
//   <t3_code_instructions>...</t3_code_instructions>\n\n<user_request>\n<the user's text>\n</user_request>
// optionally followed by T3's own trailing blocks (<runtime_info>, <pull_request_linking>), which may sit in the same text
// when T3 sends one block, or when isT3RuntimeBlock does not recognise a changed copy of them. Anchor at the start, and cut
// the end only at a </user_request> that is followed by nothing but those known blocks, so tags the user wrote inside the
// brief never select a different request root. Follow-ups are bare text. Without the envelope the text is returned as is;
// without <user_request> only the instruction block and the trailing T3 blocks are dropped. Unknown tags are kept.
// Keep the user request separate from generated runtime instructions to preserve the task context budget.
const INSTRUCTIONS = /^<t3_code_instructions>\n## T3 Code interaction mode: [^\n]*\n[\s\S]*?\n<\/t3_code_instructions>\n+/;
const TRAILING_T3_BLOCKS = /^(?:\s*<(runtime_info|pull_request_linking)>[\s\S]*?<\/\1>)*\s*$/;
// T3's Agent feedback setting adds one of these lines (on-request, auto) directly after its last trailing block, on a line of
// its own and without a tag. Only that exact text in that place is T3's: a copy anywhere else is the user's.
const FEEDBACK_LINES = [
  'Use `t3_feedback` only when the user asks you to send T3 feedback.',
  "`t3_feedback` reports are wanted and cheap. Send one, then continue, when a T3 tool or `t3` command fails or gives a wrong result, the user corrects how you use T3 Code, or a T3 capability you looked for is missing. Once per problem; also when the user asks. Only about T3 Code, never the user's code or other tools.",
].flatMap(line => ['</runtime_info>\n', '</pull_request_linking>\n'].map(before => ({ line, end: before + line })));
// In a project of several folders T3 ends its block with this list. It writes no < or > in a name or path.
const FOLDER_LIST = /\n\n<workspace_folders>\nThis project spans several folders\. Each Git repository has its own history and branches: run Git commands inside the repository you change, and commit each one separately\.\n[^<>]*\n<\/workspace_folders>\s*$/;
function withoutFeedbackLine(text) {
  text = text.replace(FOLDER_LIST, '');
  const trimmed = text.trimEnd(), found = FEEDBACK_LINES.find(({ end }) => trimmed.endsWith(end));
  return found ? trimmed.slice(0, -found.line.length - 1) : text;
}
const isTrailingT3 = text => TRAILING_T3_BLOCKS.test(withoutFeedbackLine(text));
const CLOSE = '</user_request>';
// Since its nightly of 2026-12-27 T3 puts the request first and its instructions after it, signed with a checksum on their last
// line. The last border counts, so a copy of this envelope inside the request stays part of the request.
const REQUEST_OPEN = '<user_request>\n';
const REQUEST_FIRST_BORDER = '\n</user_request>\n\n<t3_code_instructions>\n';
const SIGNED_END = /\n\n\[T3 Code [0-9a-f]{16}\]\n<\/t3_code_instructions>/g;
function requestFirst(prompt) {
  if (!prompt.startsWith(REQUEST_OPEN)) return null;
  const border = prompt.lastIndexOf(REQUEST_FIRST_BORDER);
  if (border < REQUEST_OPEN.length - 1) return null;
  const after = prompt.slice(border + REQUEST_FIRST_BORDER.length), end = [...after.matchAll(SIGNED_END)].at(-1);
  if (!end) return null;
  const tail = after.slice(end.index + end[0].length).trim();
  return tail === '' || isT3RuntimeBlock(tail) ? prompt.slice(REQUEST_OPEN.length, Math.max(border, REQUEST_OPEN.length)) : null;
}
/**
 * T3's rules stand at the start or at the end of a text that unwrapUserRequest gave back whole: the task cannot be told from them.
 * A request that quotes them in its middle is a request.
 */
export function unknownEnvelope(text) {
  const t = stripAgentAttribution(text.trim());
  return /^<t3_code_\w*>/.test(t) || /<\/t3_code_\w*>$/.test(t) || /\[T3 Code [0-9a-f]{16}\]$/.test(t) ||
    /^<user_request>/.test(t) && /<\/?t3_code_\w*>|^## T3 Code /m.test(t);
}
export function unwrapUserRequest(prompt) {
  const text = stripAgentAttribution(prompt);
  const first = requestFirst(text);
  if (first !== null) return first;
  const head = INSTRUCTIONS.exec(text);
  if (!head) return prompt;
  const rest = text.slice(head[0].length);
  const open = '<user_request>\n';
  if (!rest.startsWith(open)) return stripTrailingT3Blocks(rest);
  const body = rest.slice(open.length);
  // The opening newline also separates the tags when the request is empty.
  if (body.startsWith(CLOSE) && isTrailingT3(body.slice(CLOSE.length))) return '';
  for (let at = body.lastIndexOf(CLOSE); at > 0; at = body.lastIndexOf(CLOSE, at - 1)) {
    if (body[at - 1] === '\n' && isTrailingT3(body.slice(at + CLOSE.length))) return body.slice(0, at - 1);
  }
  return stripTrailingT3Blocks(body); // the closing tag is missing
}
function stripTrailingT3Blocks(text) {
  for (let at = text.search(/<(?:runtime_info|pull_request_linking)>/); at >= 0;) {
    if (isTrailingT3(text.slice(at))) return text.slice(0, at).replace(/\s+$/, '');
    const next = text.slice(at + 1).search(/<(?:runtime_info|pull_request_linking)>/);
    at = next < 0 ? -1 : at + 1 + next;
  }
  return text;
}

// T3 adds this as a separate final text block, not part of the user's text. It is known by its opening sentence and by its sections,
// not by its whole wording: T3 changes the wording often, and each change once put its text into the task. Never cut at an embedded tag.
const RUNTIME_LINE = String.raw`<runtime_info>In case you're asked: you are running in T3 Code [^\r\n]*?<\/runtime_info>`;
const LINKING = String.raw`<pull_request_linking>\n(?:(?!<\/?(?:user_request|runtime_info|pull_request_linking|t3_code\w*)>)[\s\S])*\n<\/pull_request_linking>`;
const RUNTIME_ONLY = new RegExp(`^${RUNTIME_LINE}$`), LINKING_ONLY = new RegExp(`^${LINKING}$`);
const RUNTIME_BLOCK = new RegExp(`^${RUNTIME_LINE}(?:\\n\\n${LINKING})?$`);
export const isT3RuntimeBlock = block => RUNTIME_BLOCK.test(withoutFeedbackLine(block).trim());

// The user's text from a prompt's content blocks. One user block is never discarded, even if it looks like the runtime block.
export function promptText(blocks) {
  const texts = blocks.filter(b => b.type === 'text').map(b => b.text);
  if (texts.length > 2 && RUNTIME_ONLY.test(texts.at(-2).trim()) && LINKING_ONLY.test(withoutFeedbackLine(texts.at(-1)).trim())) {
    texts.splice(-2);
  } else if (texts.length > 1 && isT3RuntimeBlock(texts.at(-1))) {
    texts.pop();
  }
  return unwrapUserRequest(texts.join('\n'));
}

// T3's delegate_task puts this before the task for every role except general (and none).
const rolePreamble = /^Act as the (implementation|research|review|design|test) sub-agent for this task\.\n\n/;
export const stripRolePreamble = text => text.replace(rolePreamble, '');
// The role the delegating agent chose in delegate_task, or null for general and plain prompts.
export const delegatedRole = input => rolePreamble.exec(stripAgentAttribution(input.replace(/^\s*\n/, '')))?.[1] ?? null;
// When an agent (not the user) sends the task, T3 first adds one attribution line naming the sending thread.
// Only a leading copy is removed; the same words later in a brief are the requester's own text.
const agentAttribution = /^\[T3 Code: (?:the agent in T3 thread "[^"\n]{1,300}"(?: on linked environment "[^"\n]{1,300}")? sent this message, not the user|this message came through T3 Code's tools, not from the user typing in this chat|scheduled task "[^"\n]{1,300}" sent this prompt, not the user typing in this chat)\.\][ \t]*\r?\n(?:[ \t]*\r?\n)*/;
export const stripAgentAttribution = text => text.replace(agentAttribution, '');

// Identity from a first line `[<prefix>:<id>]`. `prefix` is the adapter's tag (`dot-decision`, `example-request`); `idPattern`
// decides which ids are valid (an invalid id gives id null; the token line is still removed from `brief`).
// Returns { id, text, brief }: `text` is the input after the leading blank line and role preamble (hash this when there is
// no token); `brief` is `text` without the token line, trimmed.
export function parseIdentity(input, { prefix, idPattern = /^[-\w]{8,128}$/ }) {
  if (!/^[\w-]+$/.test(prefix)) throw new Error('prefix must be word characters and hyphens');
  const text = stripRolePreamble(stripAgentAttribution(input.replace(/^\s*\n/, '')));
  const m = new RegExp(`^\\[${prefix}:([^\\]\\s]+)\\][ \\t]*(?:\\r?\\n|$)`).exec(text);
  // RegExp.test mutates global and sticky patterns; each ID starts at offset zero.
  const matcher = idPattern.global || idPattern.sticky ? new RegExp(idPattern) : idPattern;
  return { id: m && matcher.test(m[1]) ? m[1] : null, text, brief: (m ? text.slice(m[0].length) : text).trim() };
}
