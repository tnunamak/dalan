// Publication route qualification record (target-architecture-v3:445, :476, :503-525). The first route to qualify is a create-once
// branch on GitHub.com for Git SHA-1 repositories. Its record lives in its own kind and directory, not in route-records.mjs, because it
// is a publication route, not a worker or requester route. The record is read-only here: nothing in this module writes it.
import fs from 'node:fs';

export const PUBLICATION_ROUTE_ID = 'github-create-once';
export const PUBLICATION_ROUTE_FILE = new URL('./publication-routes/github-create-once.json', import.meta.url);
export const ROUTE_EFFECTS = ['branch_create_once', 'draft_pr'];
export const ROUTE_NAMESPACE = 'refs/heads/dalan/v1/';
export const RECEIPT_KINDS = ['amendment', 'live'];
// An amendment receipt fences drafts only when its record states the Amendment 8 takeover-disabled sentence, exactly, or carries
// the structured equivalent (takeover: 'disabled', services: 1, logins: 1). Naming v3:476 alone does not fence.
export const FENCE_STATEMENT = 'takeover disabled: one owner service, one gh login';
export const fencesDrafts = receipt => receipt?.kind === 'amendment' &&
  (typeof receipt.evidence_ref === 'string' && receipt.evidence_ref.includes(FENCE_STATEMENT) ||
   receipt.takeover === 'disabled' && receipt.services === 1 && receipt.logins === 1);
export const ROUTE_STATES = ['qualified_fenced', 'qualified', 'not_run'];
const text = value => typeof value === 'string' && value.trim() !== '';

/** Problems that make one receipt unusable as evidence. A live receipt names a bridge work id and the published branch and head. */
export function receiptProblems(record, receipt) {
  const tag = `${record.route_id}/${receipt?.receipt_id ?? '?'}`, out = [];
  if (!receipt || typeof receipt !== 'object') return [`${tag}: receipt is not an object`];
  for (const key of ['receipt_id', 'issuer', 'date', 'evidence_ref']) if (!text(receipt[key])) out.push(`${tag}: no ${key}`);
  if (!RECEIPT_KINDS.includes(receipt.kind)) out.push(`${tag}: unknown kind ${receipt.kind}`);
  if (receipt.kind === 'live') {
    if (!text(receipt.work_id)) out.push(`${tag}: a live receipt names the work id`);
    const p = receipt.publication;
    if (!p || !/^refs\/heads\/dalan\//.test(p.branch_ref ?? '') || !/^[a-f0-9]{40}$/.test(p.head_sha ?? ''))
      out.push(`${tag}: a live receipt names the published branch ref and head sha from materialize-audit.jsonl`);
  }
  return out;
}

/** {qualified, fenced, reasons}. Qualified for branch_create_once with an amendment or a live receipt; fenced (drafts) only with the takeover-disabled statement. */
export function publicationRouteDecision(record) {
  const reasons = [];
  if (record?.route_id !== PUBLICATION_ROUTE_ID) reasons.push(`route_id must be ${PUBLICATION_ROUTE_ID}`);
  if (record?.forge !== 'github.com' || record?.object_format !== 'sha1') reasons.push('the route covers github.com and sha1 only');
  if (record?.namespace !== ROUTE_NAMESPACE) reasons.push(`namespace must be ${ROUTE_NAMESPACE}`);
  if (JSON.stringify(record?.effects) !== JSON.stringify(ROUTE_EFFECTS)) reasons.push(`effects must be ${ROUTE_EFFECTS.join(', ')}`);
  const receipts = Array.isArray(record?.receipts) ? record.receipts : [];
  if (!receipts.length) return {qualified: false, fenced: false, reasons: ['not_run', ...reasons]};
  const usable = receipts.filter(r => !receiptProblems(record, r).length);
  for (const r of receipts) reasons.push(...receiptProblems(record, r));
  if (reasons.length) return {qualified: false, fenced: false, reasons};
  const fenced = usable.some(fencesDrafts);
  const qualified = usable.some(r => r.kind === 'amendment' || r.kind === 'live');
  return {qualified, fenced: qualified && fenced, reasons: qualified ? [] : ['not_run']};
}

export const stateFor = decision => decision.fenced ? 'qualified_fenced' : decision.qualified ? 'qualified' : 'not_run';

/** The state written in the file must equal the decision: a record cannot claim more, or less, than its receipts earn. */
export function stateProblems(record) {
  const decision = publicationRouteDecision(record), expected = stateFor(decision);
  return record.state === expected ? [] : [`${record.route_id}: state is ${record.state}, but its receipts decide ${expected}${decision.reasons.length ? ` (${decision.reasons.join('; ')})` : ''}`];
}

/** {state, receipt_id} for the binding record: the state the record's receipts earn, and the first usable receipt that earns it (null if none). */
export function publicationRouteReceipt(repo, {recordFile = PUBLICATION_ROUTE_FILE} = {}) {
  const decision = publicationRouteQualified(repo, {recordFile});
  if (!decision.qualified) return {state: 'not_run', receipt_id: null};
  let record;
  try { record = JSON.parse(fs.readFileSync(recordFile, 'utf8')); } catch { return {state: 'not_run', receipt_id: null}; }
  const usable = (Array.isArray(record?.receipts) ? record.receipts : []).filter(r => !receiptProblems(record, r).length);
  const earning = (decision.fenced ? usable.find(fencesDrafts) : null) ?? usable[0];
  return {state: stateFor(decision), receipt_id: earning?.receipt_id ?? null};
}

/**
 * The decision for one repository. Reads the record read-only. Only a github.com owner/name repository is on this route; anything else,
 * and a record that cannot be read or whose state disagrees with its receipts, is not qualified.
 */
export function publicationRouteQualified(repo, {recordFile = PUBLICATION_ROUTE_FILE} = {}) {
  const parts = typeof repo === 'string' ? repo.split('/') : [];
  if (parts.length === 3 && parts[0] === 'github.com') parts.shift();
  if (parts.length !== 2 || !parts.every(p => /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(p))) return {qualified: false, fenced: false, reasons: ['route_unsupported']};
  let record;
  try { record = JSON.parse(fs.readFileSync(recordFile, 'utf8')); }
  catch { return {qualified: false, fenced: false, reasons: ['route_record_unreadable']}; }
  const decision = publicationRouteDecision(record), problems = stateProblems(record);
  return problems.length ? {qualified: false, fenced: false, reasons: problems} : decision;
}
