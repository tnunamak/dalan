// Amendment 15 (v3): the Store is the only issuer of the proof that one finished job may be published. The answer rests on the Store's own
// records and the owner's two files, read at the moment it is asked. A caller names a job and an effect; nothing it sends can turn a no
// into a yes. The answer is never stored and never reused for another write.
import { checkReceiptProblem, untestedResultProblem } from './owner-check-receipt.mjs';
import { OWNER_SETTING, actsOnOwnerSetting, bringsOneGithubInput, trustsWorker } from './delegated-frozen-requirements.mjs';
import { openedByWorker } from './worker-self-push.mjs';
import { workGrantProblem } from './publication-authority.mjs';
import { readPublicationSealedPatch } from './publication-operations.mjs';
import { localAttachmentPublicationRestriction } from './local-attachment-result.mjs';

// Did the job receive content from Dalan other than its one GitHub input? Such content can be private, and a public pull request would
// show it. A job that continues another (follow-up, correction, replacement) received that job's result.
export function foreignContent(db, id, assignment) {
  if (!bringsOneGithubInput(assignment)) return true;
  if (localAttachmentPublicationRestriction(db, id)) return true;
  return !!db.prepare(`SELECT 1 FROM job_revisions WHERE request_id=? UNION SELECT 1 FROM job_follows WHERE request_id=?
    UNION SELECT 1 FROM submit_supersedes WHERE request_id=?`).get(id, id, id);
}

// The requester's latest decision says the result is used or not wanted. `accepted` is not here: such a result still waits to be published.
const DEALT_WITH = new Set(['applied', 'useful_no_change', 'useful_negative', 'not_useful', 'stale']);
export const dealtWith = decision => DEALT_WITH.has(decision);

const EFFECTS = ['branch', 'draft'];
const no = code => ({ code });
/**
 * `got` is the Store's own current row for the job (Store.get), `bar` the shared rule of permission and route (publicationBar) with the
 * owner's files read now, `write` what a reserve or check wants to send. Returns {proof} or {code}.
 * `autoDraft` reads the owner's auto_draft setting now. A job that asked for nothing is published only while that setting names its branch.
 * A result of a worker that this setting trusts needs no passed check; the proof then says `untested`, and nothing else can make it say so.
 * `decision` is the latest decision on the result, read in the same transaction. Nothing is published on its own after the requester dealt
 * with the result: not at the start, not when a stopped publication resumes, not between the branch and the draft. `automatic` is how the
 * steward says that no person asked for this write; it can only add this refusal, and is needed for a job of the owner's setting. A person (or their agent) who names the job in
 * `dalan materialize` or dalan_publish makes a newer choice than the decision, for example to publish what they first applied and tried.
 * Without `write` the proof is only an answer to "may this start?" (bound_to_write false); reserve and check always pass their write.
 */
export function issuePublicationProof({ db, got, effect, bar, write = null, autoDraft = null, decision = null, automatic = false }) {
  const id = got?.request_id, assignment = got?.assignment, source = got?.publication_source, input = assignment?.inputs?.[0];
  const result = got?.report?.delegated_result, declared = result?.requirements?.publication;
  if (got?.status !== 'finished' || got.revised_by || got.cancellation_requested || got.authority_revoked ||
      got.report?.outcome !== 'completed' || got.report.late || ![undefined, true].includes(got.report.result_authority)) return no('result_not_current');
  // A job that asked for a branch never gets a pull request. One that asked for a draft gets its branch first.
  if (!source || source.operation !== declared || !EFFECTS.includes(declared) || !EFFECTS.includes(effect) ||
      effect === 'draft' && declared !== 'draft') return no('publication_not_requested');
  if (!source.base_ref) return no('publication_binding_unavailable');
  // A second pull request would only repeat the one the worker opened, whoever asks for it. That the worker was asked to open one is no
  // reason: it may have opened none.
  if (result.requirements.publication_by !== undefined && openedByWorker(got)) return no('worker_opened_pull_request');
  // Only the steward acts on the owner's setting and counts its drafts; for anyone else the job asked for nothing. The rule
  // is kept here, as every rule that must hold for each caller.
  const owner = automatic && result.requirements.publication_by === OWNER_SETTING ? autoDraft?.(input?.github_repo, id) : null;
  const named = owner?.branches.includes(source.base_ref) === true, bySetting = actsOnOwnerSetting(result.requirements, automatic, named);
  if (bySetting && !automatic) return no('publication_intent_not_declared');
  if (bySetting && !named) return no('automatic_draft_off');
  if (dealtWith(decision) && automatic) return no('result_already_decided');
  if (foreignContent(db, id, assignment)) return no('content_origin_not_public');
  const sealed = readPublicationSealedPatch(db, id);
  if (!sealed || !/^[a-f0-9]{40}$/.test(input.base_sha)) return no('check_receipt_absent');
  const pin = { id, sha256: sealed.patch_sha256, baseSha: input.base_sha }, untested = checkReceiptProblem(got, pin) !== null;
  // The worker that filed this report, not the one the job was first sent to.
  if (untested && (!trustsWorker(bySetting ? owner : null, got.report.worker) || untestedResultProblem(got, pin))) return no('check_receipt_absent');
  const repo = input.github_repo.toLowerCase();
  if (write) {
    const [, , owner, name, , , ref, base] = write.fields ?? [], outgoing = write.binding?.outgoing;
    if (write.repo?.toLowerCase() !== repo || owner + '/' + name !== repo || ref !== 'refs/heads/' + source.base_ref || base !== input.base_sha)
      return no('destination_not_input');
    // The commit that is sent holds exactly the tree that the owner's check ran on, or would have run on.
    if (outgoing?.tree !== result.candidate.git_tree || outgoing.parent !== input.base_sha) return no('check_receipt_absent');
  }
  const barred = bar(input.github_repo, effect);
  if (barred) return no(barred.code);
  const work = workGrantProblem(got.publication_authority, input.github_repo);
  if (work) return no(work);
  return { proof: Object.freeze({ work: id, repo, source: input.base_sha, report: got.report.receipt_id,
    relationship: got.publication_authority.relationship_id, execution: got.execution, delivery: source.delivery_adapter,
    operation: declared, source_sha256: source.source_sha256, effect, bound_to_write: write !== null, untested,
    execution_qualified: true, delivery_qualified: true, publication_qualified: true }) };
}
