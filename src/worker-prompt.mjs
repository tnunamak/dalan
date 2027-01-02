import fs from 'node:fs';
import path from 'node:path';
import { WORKER_QUESTION_GUIDANCE } from './worker-instructions.mjs';

// The sentence a user gives their worker so it does one Dalan job and no other. `dalan try`, `dalan submit --brief` and
// the README all give this exact prompt, so it lives here once.
export const workerPrompt = requestId =>
  `Request ${requestId} is your only job: claim it with Dalan, do what its brief asks, report progress and finish it with the claim_id. Stop if it is missing or cancelled. Claim no other job.`;

// How a queued job starts when its worker neither polls nor gets a push. The cloud comes first: `worker run` under the name of a
// cloud agent would replace its sign-in. One line for every send, so it lives here once.
// The service does not know how the reader runs Dalan, so the CLI names its own command (`ownStartLine`).
const START = 'Start it: dalan worker run ';
export const ownStartLine = (line, dalan) => line.replace(START, () => `Start it: ${dalan} worker run `);
const COMMAND = '-- COMMAND (for example: -- opencode run --standalone --auto).';
// A `dalan worker run` that has ended takes nothing, and no agent sits behind its sign-in that could be told to.
export const stoppedLine = worker => `The runner of ${worker} (dalan worker run) is not running, so nobody takes this job now. ${START}${worker} ${COMMAND}`;
export const startLine = worker =>
  `Nothing shows that ${worker} is waiting for jobs. If it is an agent in the cloud that does not check on a schedule, such as ChatGPT, tell it there: "Take the next Dalan job." If it is an agent on this computer: ${START}${worker} ${COMMAND}`;

// A worker whose address takes the wakes while no agent calls back. Only a person can look into the app where it runs.
export const silentWakesLine = (worker, { since, count }, now = Date.now()) => {
  const minutes = Math.max(1, Math.floor((now - Date.parse(since)) / 60_000)), hours = Math.floor(minutes / 60);
  const ago = hours ? `${hours} ${hours === 1 ? 'hour' : 'hours'}` : `${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`;
  return `${worker} does not answer: Dalan has woken it ${count === 1 ? 'once' : `${count} times`} in the last ${ago}, and it has not called back. Open the app where ${worker} runs and write there: "${MANUAL_LINE}"`;
};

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

// What a hosted app can do by itself after its owner pastes one text into it. An app gets a text here only after a real run
// of that kind took and finished a job with nobody present; docs/pull-workers.md records the runs and what the vendors say.
const MANUAL_LINE = 'Take the next Dalan job.';
const STOP_LINE = 'Stop checking for Dalan jobs';
export const PICKUP_MINUTES = 15;
// What the trial tells a person to call its connector. Somebody can have both connectors, so the text names the right one.
export const TRIAL_CONNECTOR_NAME = 'Dalan Trial';
export const isTrialHome = home => Boolean(home) && fs.existsSync(path.join(home, '.dalan-trial'));
const PICKUP = {
  muse: {
    name: 'Muse',
    prompt: connector => [
      'Please set up a recurring task that takes my Dalan jobs, so that I do not have to ask you each time.',
      '',
      `Every ${PICKUP_MINUTES} minutes, use the ${connector} connector and do this:`,
      '1. Call list_pending. If no job is ready, stop there. Do nothing else and do not message me.',
      '2. If a job is ready, claim one job, read it with get and do what its brief asks. Send progress notes with its claim_id while you work.',
      '3. Call finish with the claim_id, the result and anything you could not do. Then stop. Take one job in each run.',
      'Message me only if a call fails in two runs in a row.',
      '',
      'If the connector needs a permission before it can do this without me, tell me which setting and where. Then tell me when the first check runs.',
      `When I say "${STOP_LINE}", delete this recurring task.`,
    ].join('\n'),
  },
  chatgpt: {
    name: 'ChatGPT',
    prompt: null,
    why: 'By default it asks you before it takes or finishes a job, so a scheduled check would stop and wait for you.',
  },
};
export const PICKUP_APPS = Object.keys(PICKUP);

export function pickupPrompt(app, { trial = false } = {}) {
  const known = Object.hasOwn(PICKUP, app) ? PICKUP[app] : null;
  if (!known) throw new Error(`unknown app "${app}"; use one of: ${PICKUP_APPS.join(', ')}`);
  return { app, every_minutes: known.prompt ? PICKUP_MINUTES : null, prompt: known.prompt?.(trial ? TRIAL_CONNECTOR_NAME : 'Dalan') ?? null, manual: MANUAL_LINE, ...(known.why ? { why: known.why } : {}) };
}

// The app behind a sign-in, by the label Dalan gives its exact redirect origin; null when this file says nothing about it.
export const pickupAppFor = label => PICKUP_APPS.find(app => PICKUP[app].name === label) ?? null;

// The words around the text, for the person who pastes it.
export function pickupLines(app, { trial = false } = {}) {
  const { prompt, why } = pickupPrompt(app, { trial }), { name } = PICKUP[app];
  if (!prompt) return `A ${name} chat does not take Dalan jobs by itself. ${why} For each job, tell ${name}: "${MANUAL_LINE}"`;
  return [
    `To have ${name} look for Dalan jobs every ${PICKUP_MINUTES} minutes, paste the indented text once in the chat where you connected Dalan:`,
    '',
    prompt.replace(/^(?=.)/gm, '  '),
    '',
    `A check can run late. Each check uses some of your ${name} allowance even when there is no job.`,
    `Look for the time of the first check in that chat. If ${name} asks for approval, jobs wait until you answer.`,
    `To start a job at once, tell ${name}: "${MANUAL_LINE}" To stop the checks, tell ${name}: "${STOP_LINE}".`,
  ].join('\n');
}
