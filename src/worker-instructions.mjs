import fs from 'node:fs';
import path from 'node:path';

// Guidance for a worker client that loads instruction files, such as opencode's "instructions" list.
// opencode's own prompt suggests an `execute` tool that the opencode worker recipe denies (it runs code that can
// reach the network); a model that follows the suggestion writes the call as text and stops. This text prevents that.
// `dalan try` and the service setup both write it next to resource-url, so one recipe path works for both.
export const EARLY_CHECKPOINT_GUIDANCE = 'Checkpoint in one line right after you read this brief.';
export const CHECKPOINT_GUIDANCE = `${EARLY_CHECKPOINT_GUIDANCE} Save a checkpoint after each substantive step and before your run ends; the next claim of this job receives the latest one as recovery.checkpoint.`;
export const WORKER_QUESTION_GUIDANCE_DIRECT = 'When a choice blocks the job, ask the owner with ask_question. Asking ends your run on that job: release the claim at once and pick other work. When the answer arrives the job comes back to the queue; whoever claims it gets the answer in the claim reply and calls consume_answer before continuing. Do not finish blocked with needs_decision while you can still ask.';
export const WORKER_QUESTION_GUIDANCE = 'When a choice blocks the job, use list_tools and call_tool_write to ask the owner with ask_question. Asking ends your run on that job: release the claim at once and pick other work. When the answer arrives the job comes back to the queue; whoever claims it gets the answer in the claim reply and calls consume_answer before continuing. Do not finish blocked with needs_decision while you can still ask.';

// What a worker is told when it asks for work and no job is ready. Each ask costs its owner allowance, so a worker that has
// nothing left may end, and one at work does not ask all the time. waiting: messages, notes or other work in the same answer.
export const nothingReady = ({ holds, waiting }) => [
  holds ? 'No new job is ready right now. Go on with the work you hold.' : waiting ? 'No new job is ready right now.' : 'No new job is ready and you hold none.',
  waiting ? 'Handle what else is in this answer.' : null,
  holds ? 'You can still take more: ask again when a job of yours ends, or in about 1 minute.'
    : `${waiting ? 'After that you' : 'You'} can end this run; the next wake or planned run looks again.`,
].filter(Boolean).join(' ');

export const WORKER_INSTRUCTIONS = `# Dalan worker

You work for a Dalan bridge. Its tools are MCP tools such as \`list_pending\`, \`get\`, \`claim\`, \`progress\` and \`finish\`. Your client may show them with the server's name in front, such as \`local_claim\`.

- Call tools only as structured tool calls. Never write a tool call as text.
- ${WORKER_QUESTION_GUIDANCE}
- If your run budget is ending and you have no result, for a non-revisioned job use \`release\` when available, with the exact held request, claim and epoch. A note beginning \`QUESTION:\` or \`BLOCKED:\` follows normal progress forwarding. Do not use release for a provider safety refusal.
- ${EARLY_CHECKPOINT_GUIDANCE} Call \`checkpoint\` (directly, or through \`call_tool_write\` if it is not in your tool list) with a key, a short summary and any artifact_ids, and checkpoint again after each substantive step. On \`claim\` or \`get\`, read \`recovery.checkpoint\` first and continue from it; it never carries your earlier conversation.
- There is no \`execute\` tool for this worker. Call every tool directly.
- If no Dalan tool is in your tool list yet, call \`opencode_list_mcp_resources\` once; the Dalan tools are then available.
`;

export const WORKER_INSTRUCTIONS_FILE = 'worker-instructions.md';

// Writes the guidance into a bridge home (mode 0600), replacing an older copy.
// The caller must choose a trusted parent path and keep it stable during the write.
export function writeWorkerInstructions(home, { fs: io = fs } = {}) {
  if (!io.lstatSync(path.resolve(home)).isDirectory()) throw new Error('bridge home must be a directory');
  const file = path.join(home, WORKER_INSTRUCTIONS_FILE);
  const temp = path.join(home, `.${WORKER_INSTRUCTIONS_FILE}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`);
  let fd;
  let created = false;
  try {
    // Exclusivity refuses a pre-existing name (including a symlink). All writes
    // and mode changes use this descriptor, never the published target path.
    fd = io.openSync(temp, 'wx', 0o600);
    created = true;
    io.writeFileSync(fd, WORKER_INSTRUCTIONS);
    io.fchmodSync(fd, 0o600);
    io.fsyncSync(fd);
    io.closeSync(fd);
    fd = undefined;
    // A sibling rename replaces the target name, including a symlink itself.
    io.renameSync(temp, file);
    created = false;
  } catch (error) {
    if (fd !== undefined) { try { io.closeSync(fd); } catch {} }
    // Do not remove a name we failed to create exclusively.
    if (created) { try { io.rmSync(temp, { force: true }); } catch {} }
    throw error;
  }
  return file;
}
