// Why a finished change has no pull request, in one line: for `dalan get`, `dalan wait`, `dalan steward status` and the notice to the
// sender. Nothing is decided here. The facts are the job, the worker's own words and what the steward wrote down about the job.
import { OWNER_SETTING } from './delegated-frozen-requirements.mjs';
import { changesGithubFiles } from './publication-binding.mjs';
import { redactOutput, stripAbsolutePaths } from './redaction.mjs';
import { hasSealedWorkspacePatch } from './implementation-patch-guidance.mjs';
import { implementationPatchNote } from './implementation-completion-words.mjs';
import { endedUnchanged } from './patch-evidence-binding.mjs';
import { openedByWorker, toldToOpen, workerNoPullRequestReason } from './worker-self-push.mjs';

const NEXT_PASS = 'Dalan tries to open the draft at its next pass';
const parse = text => { try { return JSON.parse(text) ?? {}; } catch { return {}; } };

// The steward's word on one job, read from its record: {state, reason, repo, opened}, or null when it has none yet.
export function stewardWord(record, id) {
  const publish = record.get(`publish:${id}`);
  if (publish) {
    const { reason, url, repo } = parse(publish.detail);
    return { state: publish.state, reason: reason ?? null, repo: repo ?? null, opened: publish.state === 'done' && !!url };
  }
  for (const action of ['ineligible', 'excluded']) {
    const row = record.get(`${action}:${id}`), detail = parse(row?.detail);
    if (row) return { state: 'terminal', reason: action === 'excluded' ? 'excluded' : detail.reason ?? null, repo: detail.repo ?? null, opened: false };
  }
  const waits = record.get(`owner_draft_wait:${id}`);
  return waits ? { state: 'retry', reason: 'max_open_drafts_reached', repo: parse(waits.detail).repo ?? null, opened: false } : null;
}

// The reasons that a sender can meet, in words. Another one keeps its code, which `dalan materialize` explains.
const WORDS = {
  publisher_credential_scope: repo => `Dalan's GitHub token may not write to ${repo}`,
  publisher_credential_missing: () => 'Dalan has no GitHub token to publish with',
  publication_not_requested: () => 'patch only was asked for',
  publication_intent_not_declared: () => 'the job asked for none, and the owner has no setting that opens one for it',
  automatic_draft_off: () => 'the owner no longer lets Dalan open drafts by itself here',
  repository_not_published: repo => `the owner has not let Dalan publish to ${repo}`,
  check_failed: () => "the owner's check failed",
  candidate_root_ancestor_untrusted: () => 'the owner check could not start because a folder above Dalan’s home is writable by others. Run dalan doctor to find and repair it, then submit again',
  check_receipt_absent: () => "the owner's check has not passed",
  github_files_changed: () => 'the change touches files under .github, which Dalan never publishes by itself',
  max_open_drafts_reached: () => 'Dalan waits until one of its open drafts is merged or closed',
  open_drafts_unknown: () => 'GitHub does not say how many drafts are open, so Dalan waits',
  already_on_target: () => 'the target branch already holds this change',
  already_in_pull_request: () => 'another open pull request already holds this change',
  already_decided: () => 'the result was already dealt with',
  result_already_decided: () => 'the result was already dealt with',
  revised: () => 'a later version of the job replaced it',
  excluded: () => "the owner's settings leave this job out",
  no_patch: () => 'the job has no patch',
};
// Null while the steward has not said no: the next pass tries it. The text of an error can hold a folder or an account, so it stays in the
// steward's record, and this line gives the code only.
function stewardSays(word, repo, where = '') {
  if (!word || word.state === 'intent') return null;
  if (word.state === 'done') return 'Dalan pushed a branch only, because the owner allows no draft';
  const known = Object.hasOwn(WORDS, word.reason ?? '') ? WORDS[word.reason](word.repo ?? repo ?? 'this repository') : null;
  if (known) return known;
  const why = /^[a-z][a-z0-9_]{0,63}$/.test(word.reason ?? '') ? word.reason : 'for a reason that is not shown here';
  return `${word.state === 'retry' ? 'Dalan could not open it yet and tries again' : 'Dalan did not open it'} (${why}${where})`;
}
// A home folder names an account, also when nothing follows it.
const HOME = /\/(?:home|Users)\/[^/\s"'`,;:)]+(?!\/)(?=$|[\s"'`,;:)])/g;
const said = reason => `the worker's reason: ${JSON.stringify(stripAbsolutePaths(redactOutput(reason).replace(HOME, 'a home folder'))).replace(/[\u0085\u2028\u2029]/g, ' ')}`;

// The files as the start of the sealed change names them. A long change can name more, so no hit is no promise.
function touchesGithub(evidence) {
  const names = [...String(evidence?.diff_preview ?? '').matchAll(/^diff --git "?a\/(.+?)"? "?b\/(.+?)"?$/gm)].flatMap(([, before, after]) => [before, after]);
  return changesGithubFiles(names);
}

// job: a finished job as Store.get gives it.
// steward: {word, publishes}, what the steward wrote down and whether it publishes this repository now. Without it, the line rests only
// on facts that no longer change once the job has finished.
export function noPullRequestLine(job, { steward = null } = {}) {
  if (job?.status !== 'finished' || job.review || job.assignment?.execution_scope !== 'implementation' || openedByWorker(job) || steward?.word?.opened) return null;
  const report = job.report ?? {}, asked = report.delegated_result?.requirements, repo = job.assignment.inputs?.find?.(input => typeof input?.github_repo === 'string')?.github_repo;
  if (!repo) return null; // no repository on GitHub: there is no pull request to miss
  const reason = workerNoPullRequestReason(report.result);
  const worker = reason ? said(reason) : toldToOpen(job) ? 'the worker gave no reason' : null;
  const line = why => `No pull request: ${[worker, why].filter(Boolean).join('; ')}.`;
  // A worker whose patch was refused can still finish. Then what was asked for is missing, and the message must not read as if it were there.
  if (asked?.publication === 'patch_only') {
    // A job reported as completed carries its own note about the missing patch; once is enough.
    if (implementationPatchNote(report, { stableNotice: true })) return null;
    return endedUnchanged(report.workspace_evidence) ? 'No patch: the job ended without a changed file, so nothing is attached.' : 'No pull request: patch only was asked for.';
  }
  if (!hasSealedWorkspacePatch(report.workspace_evidence)) return line(WORDS.no_patch());
  if (!['completed', 'done'].includes(report.outcome)) return line('the worker did not report the job as completed');
  if (asked?.publication === 'branch') return line('the job asked for a branch only');
  if (asked?.publication !== 'draft') return line(WORDS.publication_intent_not_declared());
  const byOwner = asked.publication_by === OWNER_SETTING, says = stewardSays(steward?.word, repo, '; see `dalan steward status`');
  if (says) return line(says);
  if (report.delegated_result.verification?.state === 'failed') return line(WORDS.check_failed());
  // The owner's setting is frozen with the job, so the steward has it. A draft that was only asked for needs a steward that publishes here.
  if (byOwner ? steward?.publishes !== false : steward?.publishes === true) return line(touchesGithub(report.workspace_evidence) ? WORDS.github_files_changed() : NEXT_PASS);
  const byHand = `run dalan materialize ${job.request_id} --dir DIR`;
  return line(steward ? `Dalan opens none by itself here; to open it, ${byHand}` : `if Dalan opens none by itself, ${byHand}`);
}

// What the steward keeps of a job that it read, so that its status can say the same without the bridge.
export const pullRequestFacts = job => ({ repo: job.assignment?.inputs?.[0]?.github_repo ?? null, reason: workerNoPullRequestReason(job.report?.result), told: toldToOpen(job) });
// These never had a change to publish, or another job took their place.
const NOT_MISSING = /^(?:worker_opened_pull_request|not_implementation|no_patch|revised|cancelled|finished_before_publish_since|owner_state_error.*)$/;
// The same line for `dalan steward status`, from the steward's record alone: it has the worker's reason since the pass that read the job.
export function recordedNoPullRequestLine(record, id) {
  const word = stewardWord(record, id);
  if (!word || word.opened || NOT_MISSING.test(word.reason ?? '')) return null;
  const facts = parse(record.get(`no_pull_request:${id}`)?.detail);
  const worker = facts.reason ? said(facts.reason) : facts.told ? 'the worker gave no reason' : null;
  return [worker, stewardSays(word, facts.repo) ?? NEXT_PASS].filter(Boolean).join('; ');
}
// Every job of the last days whose change has no pull request, the newest first.
const SHOWN_MS = 7 * 86_400_000;
export function recordedWithoutPullRequest(record, rows, nowMs = Date.now()) {
  const jobs = new Map();
  for (const row of rows) if (['publish', 'ineligible', 'excluded', 'owner_draft_wait'].includes(row.action) && nowMs - Date.parse(row.updated_at) < SHOWN_MS
    && !(jobs.get(row.object) > row.updated_at)) jobs.set(row.object, row.updated_at);
  return [...jobs].sort((a, b) => (a[1] < b[1] ? 1 : -1)).map(([job, since]) => ({ job, reason: recordedNoPullRequestLine(record, job), since })).filter(item => item.reason);
}
