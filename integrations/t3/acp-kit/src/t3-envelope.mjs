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
function withoutFeedbackLine(text) {
  const trimmed = text.trimEnd(), found = FEEDBACK_LINES.find(({ end }) => trimmed.endsWith(end));
  return found ? trimmed.slice(0, -found.line.length - 1) : text;
}
// A folder list is generated only as the final block. The sentence and each entry are one line; names and paths cannot
// contain angle brackets. A truncated list has a final 'Not listed' row, even if none of the entries fit.
const FOLDER_SENTENCE = 'This project spans several folders. Each Git repository has its own history and branches: run Git commands inside the repository you change, and commit each one separately.';
function beforeWorkspaceFolders(text, insideEnvelope = false) {
  const trimmed = text.trimEnd(), start = trimmed.lastIndexOf('\n<workspace_folders>\n');
  if (start < 0) return null;
  const lines = trimmed.slice(start + 1).split('\n');
  if (lines.at(-1) !== '</workspace_folders>' || lines.length < 4) return null;
  const sentence = lines[1];
  if (sentence !== FOLDER_SENTENCE && (!insideEnvelope || !sentence || /[<>\x00-\x1f\x7f\u2028\u2029]/u.test(sentence) || sentence.startsWith('- '))) return null;
  let entries = lines.slice(2, -1);
  if (entries[0]?.startsWith('- Your working directory: ')) {
    if (!/^- Your working directory: [^<>\x00-\x1f\x7f\u2028\u2029]+$/u.test(entries[0])) return null;
    entries = entries.slice(1);
  }
  const omitted = /^- Not listed: [1-9]\d* more$/.test(entries.at(-1) ?? '');
  if (omitted) entries = entries.slice(0, -1);
  if ((!entries.length && !omitted) || !entries.every(line => /^- [^<>`\x00-\x1f\x7f\u2028\u2029]+ \((?:Git repository|folder)\): [^<>\x00-\x1f\x7f\u2028\u2029]+$/u.test(line))) return null;
  return trimmed.slice(0, start).trimEnd();
}
// A known request envelope may carry updated runtime/linking copy, but a folder block adds no new root by itself.
const FOLDER_TAIL_PREFIX = /^\s*<runtime_info>(?:(?!<\/runtime_info>)[\s\S])*<\/runtime_info>(?:\s*<pull_request_linking>(?:(?!<\/pull_request_linking>)[\s\S])*<\/pull_request_linking>)?\s*$/;
const isTrailingT3 = text => {
  const before = beforeWorkspaceFolders(text, true);
  return before === null ? TRAILING_T3_BLOCKS.test(withoutFeedbackLine(text)) : FOLDER_TAIL_PREFIX.test(withoutFeedbackLine(before));
};
const CLOSE = '</user_request>';
export function unwrapUserRequest(prompt) {
  const head = INSTRUCTIONS.exec(prompt);
  if (!head) return prompt;
  const rest = prompt.slice(head[0].length);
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

// runtimeInstructions.ts supplies this as a separate final text block, not part of the user's text. Check its generated
// shape and recognizable copy before dropping it; never cut at an embedded tag.
const RUNTIME_INFO = /^<runtime_info>In case you're asked: you are running in T3 Code through the [^<>\n]+ harness[^<>\n]*\. No need to mention this otherwise\. You can embed (images and videos|images, video, and audio) in your response using Markdown with absolute file paths\.<\/runtime_info>$/;
const PR_LINKING = /^<pull_request_linking>\nWhen the t3-code MCP server exposes link_pull_request, you must use it to register every pull request [\s\S]+call unwatch_pull_request first so the thread returns to their inbox\.\n<\/pull_request_linking>$/;
const CURRENT_RUNTIME_INFO = /^<runtime_info>In case you're asked: you are running in T3 Code through the [^<>\r\n]+ harness(?:(?:, as | with )[^<>\r\n]+)?\. No need to mention this otherwise\. You can embed images, video, and audio(?: in your response)? using Markdown image syntax with absolute file paths\. (?:Link any other file you produce using its absolute path|Link every other file you cite or produce by its absolute path, as in \[http\.ts:42\]\(\/abs\/path\/http\.ts:42\),) so the user can open it in T3 Code's files viewer\.<\/runtime_info>$/;
// The newer footer uses literal placeholders in its example and adds a second line.
const CURRENT_PR_LINKING = /^<pull_request_linking>\n?Link each PR you create, take over, or push to:(?:[^<>\r\n]|<full URL>|<SHA>|<state>)* Before handback, call unwatch_pull_request on any PR you watch\.(?: When pull_request_\* tools are listed,[^<>\r\n]* pull_request_create links for you\.\nIf available, call link_issue for each issue you take on or file, even via CLI; skip issues you only read\.)?\n?<\/pull_request_linking>$/;
// A runtime block split by the transport has one newline between the text parts when joined; the generated copy itself
// uses two. Only this boundary is normalized for a validated folder tail.
function isWorkspaceRuntimeTail(block) {
  const before = beforeWorkspaceFolders(block);
  return before !== null && isRuntimeCopy(withoutFeedbackLine(before).replace(/<\/runtime_info>\n(?=<pull_request_linking>)/, '</runtime_info>\n\n'));
}
export function isT3RuntimeBlock(block) {
  return isWorkspaceRuntimeTail(block) || isRuntimeCopy(withoutFeedbackLine(block));
}
function isRuntimeCopy(text) {
  const split = text.indexOf('\n\n');
  const finalInfo = split < 0 ? text : text.slice(0, split);
  const info = RUNTIME_INFO.exec(finalInfo);
  if (CURRENT_RUNTIME_INFO.test(finalInfo)) {
    return split < 0 || CURRENT_PR_LINKING.test(text.slice(split + 2));
  }
  if (!info) return false;
  if (split >= 0) return PR_LINKING.test(text.slice(split + 2));
  // Newer T3 delegation can send runtime_info as its own full final block.
  return info[1] === 'images, video, and audio';
}

// The user's text from a prompt's content blocks. One user block is never discarded, even if it looks like the runtime block.
export function promptText(blocks) {
  const texts = blocks.filter(b => b.type === 'text').map(b => b.text);
  // The folder list may follow the feedback line in the same block, or in separate text blocks. Keep the request's
  // exact boundary: a generated tail starts at a later block, or after the generated blank line within a block.
  const joined = texts.join('\n');
  const workspace = beforeWorkspaceFolders(joined, true);
  if (workspace !== null && INSTRUCTIONS.test(joined)) return unwrapUserRequest(joined);
  if (workspace !== null) {
    for (let i = texts.length - 1; i >= 0; i--) {
      const text = texts[i];
      if (i > 0 && text.startsWith('<runtime_info>') && isWorkspaceRuntimeTail(texts.slice(i).join('\n'))) return texts.slice(0, i).join('\n');
      for (let at = text.lastIndexOf('\n\n<runtime_info>'); at >= 0; at = at === 0 ? -1 : text.lastIndexOf('\n\n<runtime_info>', at - 1)) {
        const prefix = [...texts.slice(0, i), text.slice(0, at)].join('\n');
        if (prefix.trim() && isWorkspaceRuntimeTail([text.slice(at + 2), ...texts.slice(i + 1)].join('\n'))) return prefix;
      }
    }
  }
  if (texts.length > 2 && CURRENT_RUNTIME_INFO.test(texts.at(-2)) && CURRENT_PR_LINKING.test(texts.at(-1))) {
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
const agentAttribution = /^\[T3 Code: the agent in T3 thread "[^"\n]{1,300}" sent this message, not the user\.\][ \t]*\r?\n(?:[ \t]*\r?\n)*/;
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
