import { WORKER_QUESTION_GUIDANCE } from './worker-instructions.mjs';

// The sentence a user gives their worker so it does one Dalan job and no other. `dalan try`, `dalan submit --brief` and
// the README all give this exact prompt, so it lives here once.
export const workerPrompt = requestId =>
  `Request ${requestId} is your only job: claim it with Dalan, do what its brief asks, report progress and finish it with the claim_id. Stop if it is missing or cancelled. Claim no other job.`;

// How a queued job starts when its worker neither polls nor gets a push. One line for every send, so it lives here once.
// The service does not know how the reader runs Dalan, so the CLI names its own command (`ownStartLine`).
const START = 'Start it: dalan worker run ';
export const ownStartLine = (line, dalan) => line.replace(START, () => `Start it: ${dalan} worker run `);
export const startLine = worker =>
  `Nothing shows that ${worker} is waiting for jobs. ${START.trimEnd()} ${worker} -- COMMAND (for example: -- opencode run --standalone --auto). Or tell the agent connected as ${worker}: "Take the next Dalan job."`;

// This is a local scheduling ceiling, not a grant, a wake source, or a tool permission.
export function standingWorkerPrompt({ maxConcurrent = 1 } = {}) {
  if (!Number.isSafeInteger(maxConcurrent) || maxConcurrent < 1 || maxConcurrent > 8) {
    throw new Error("worker concurrency must be an integer from 1 to 8");
  }
  return [
    "Call list_pending; stop when nothing is claimable and you have no valid continuation or message to handle.",
    "Read owner messages (dalan tell) using get and acknowledge them with ack_message.",
    `Claim only work you can start now: take one eligible batch, run at most ${maxConcurrent} concurrent jobs and no more than the bridge offers, and start every grant at once. Before you claim more, post progress on each job you hold with no work on it yet, finish it or release it. If the offer is a mixed queue, claim a listed job by its exact request_id. Use claim with a stable claimant and a fresh acquisition ID; retry uncertain calls with identical arguments and ID.`,
    "Use only live grants returned to this run or saved for its exact continuation. Call get with the grant, inspect owner notes and scope, and stop revoked, cancelled or expired work.",
    "Do only authorized scoped work. Use list_files and read_file for repository work, apply_patch only when edits are authorized, and workspace_result to check the workspace. Never broaden access, run offensive workflows, or start paid or external actions without required approval.",
    "Send progress after real work with the current claim ID; do not keep idle jobs alive.",
    // The default stable catalog hides direct ask_question/consume_answer, so use the
    // list_tools/call_tool_write guidance rather than naming the direct tools.
    WORKER_QUESTION_GUIDANCE,
    "Call finish with the result, evidence and limits. If it returns a valid already-claimed handoff, start it with that grant; otherwise repeat from list_pending. Refill only what you can start.",
  ].join("\n");
}

export function configuredStandingWorkerPrompt(profile, worker) {
  const setting = profile.workers.get(worker);
  if (!setting) throw new Error(`unknown worker "${worker}"`);
  const maxConcurrent = setting.maxConcurrent ?? 1;
  return { worker, max_concurrent: maxConcurrent, prompt: standingWorkerPrompt({ maxConcurrent }) };
}
