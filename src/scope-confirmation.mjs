import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { refusalText } from './requester-advice.mjs';
import { resolveRequesterRoute } from './requester-route.mjs';
import { redactOutput } from './redaction.mjs';
import { reserveProposal } from './w4-obligation-kinds.mjs';
import { submissionLimits } from './submission-policy.mjs';

// v3 W6.2 fallback: a requester's submit that exceeds the relationship's standing scope is held as `confirmation_required`
// with an immutable preview, and runs only after the authenticated owner confirms that exact revision. The snapshot and
// revision follow destination_approvals; the row exists before the job does, so it cannot live in that table.
export const CONFIRMATION_TTL_MS = 15 * 60_000;

// The submit route already caps a job's instructions in UTF-8 bytes. As JSON one such byte can take six (\u0000), so this
// bound lets through every task that route admits, however it is written, and only stops one that came some other way.
const taskPreviewBytes = () => 8 * submissionLimits.instructions;

const canonical = value => Array.isArray(value) ? value.map(canonical)
  : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const sha = value => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');

export function migrateScopeConfirmations(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS scope_confirmations(
    id INTEGER PRIMARY KEY AUTOINCREMENT, request_id TEXT NOT NULL, owner_hash TEXT NOT NULL, revision TEXT NOT NULL,
    snapshot TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('pending','confirmed','consumed','declined','expired','superseded')),
    created_at TEXT NOT NULL, expires_ms INTEGER NOT NULL, settled_at TEXT, actor TEXT);
    CREATE INDEX IF NOT EXISTS scope_confirmations_request ON scope_confirmations(request_id,id);
    CREATE TRIGGER IF NOT EXISTS scope_confirmations_immutable BEFORE UPDATE OF request_id,owner_hash,revision,snapshot,created_at,expires_ms ON scope_confirmations
      BEGIN SELECT RAISE(ABORT,'scope confirmation snapshot is immutable'); END;
    CREATE TRIGGER IF NOT EXISTS scope_confirmations_no_delete BEFORE DELETE ON scope_confirmations
      BEGIN SELECT RAISE(ABORT,'scope confirmations are append-only'); END;`);
}

// The preview the owner sees. Nothing here is time-dependent, so the same request always has the same revision.
export function scopeSnapshot({ payload, worker, delivery, disclosure, execution, exceeds, relationship = null, admission = null }) {
  const selected={
    brief:payload.brief,expected_output:payload.expected_output,scope_text:payload.scope_text,
    inputs:(payload.inputs??[]).map(({github_repo,base_sha,head_sha})=>
      ({github_repo,...(base_sha?{base_sha}:{}),...(head_sha?{head_sha}:{})})),
  };
  const selectedBytes=JSON.stringify(selected);
  // Do not persist or approve a truncated preview.
  const task=Buffer.byteLength(selectedBytes)<=taskPreviewBytes()?redactOutput(selected):null;
  const reviewable=task!==null&&JSON.stringify(task)===selectedBytes;
  const identity = {
    schema_version: 3, operation: 'submit', operation_id: payload.request_id, relationship,
    admission: admission===null?null:'sha256:'+sha(admission),
    task_digest: 'sha256:' + sha(payload),
    // The submit boundary already bounds normalized instructions. Save only fields
    // needed to inspect this request, not the admission envelope or input contents.
    task: reviewable ? task : null,
    worker, recipients: { deliver: delivery },
    disclosure: disclosure ? { revision: disclosure.revision, declaration: disclosure.declaration } : null,
    scopes: { paths:payload.scope_paths??null, output_paths:payload.output_paths??null, repositories: (payload.inputs ?? []).flatMap(input => typeof input?.github_repo === 'string' ? [input.github_repo] : []),
      execution_scope: payload.execution_scope, execution },
    cost_ceiling: null, valid_until: payload.valid_until ?? null, exceeds: [...exceeds].sort()
  };
  return { ...identity, revision: 'sha256:' + sha(identity) };
}

function view(row, nowMs, {review=false}={}) {
  if(!row) return null;
  const {task,...scope}=JSON.parse(row.snapshot);
  return {request_id:row.request_id,revision:row.revision,preview_id:String(row.id),
    snapshot:review?{...scope,task}:scope,state:row.state,
    expires_at:new Date(row.expires_ms).toISOString(),expired:row.state==='pending'&&row.expires_ms<=nowMs};
}
const latest = (db, requestId, ownerHash = null) => db.prepare(
  `SELECT * FROM scope_confirmations WHERE request_id=?${ownerHash === null ? '' : ' AND owner_hash=?'} ORDER BY id DESC LIMIT 1`)
  .get(...(ownerHash === null ? [requestId] : [requestId, ownerHash]));

function error(code, detail, confirmation) {
  return Object.assign(new Error(refusalText(code, detail)), { code, confirmation });
}
const CONFIRMER = 'interactive_home_owner_v1';

// The owner CLI signs only after its interactive prompt (or its existing one-use
// guided handoff). This authenticates that trusted local path, not physical human
// presence against a process that can already read the owner's home.
export function scopeConfirmationProof(secret, preview, decision) {
  if (typeof secret !== 'string' || secret.length < 32 || !preview?.preview_id) return null;
  return createHmac('sha256',secret).update(JSON.stringify([
    'dalan:scope-confirmation:v1', preview.request_id, preview.preview_id, preview.revision, preview.expires_at, decision,
  ])).digest('hex');
}

// The shared local service key authenticates operational access only here;
// the independently signed CLI entry authenticates the tenant owner.
export function scopeConfirmationActor({operatorAuthenticated, headers, requestId, secret}) {
  return operatorAuthenticated===true&&resolveRequesterRoute({headers,body:{assignment:{request_id:requestId}},secret})==='cli'
    ? 'owner' : null;
}

function requireInteractiveOwner(evidence, preview, decision) {
  const expected=scopeConfirmationProof(evidence?.secret,preview,decision), proof=evidence?.proof;
  if(evidence?.role!=='owner'||!expected||typeof proof!=='string'||!/^[a-f0-9]{64}$/.test(proof)||
     !timingSafeEqual(Buffer.from(expected,'hex'),Buffer.from(proof,'hex')))
    throw error('human_confirmation_required','Confirm this preview from the authenticated owner terminal.');
}

// The held answers are returned, not thrown, so the row that records a hold commits before the requester is refused.
const held = (code, detail, confirmation) => ({ admitted: false, error: error(code, detail, confirmation) });

// Owner-side read of the current preview for one job.
export function currentConfirmation(db, requestId, nowMs) {
  return view(latest(db, requestId), nowMs);
}

// Only the exact operator + signed home-owner route can request the retained prose.
export function reviewConfirmation(db,{requestId,nowMs,operatorAuthenticated,headers,secret}) {
  if(scopeConfirmationActor({operatorAuthenticated,headers,requestId,secret})!=='owner')
    throw error('human_confirmation_required','Review held scope from the authenticated owner terminal.');
  return view(latest(db,requestId),nowMs,{review:true});
}

export function renderScopeConfirmation(held,{decision='confirm'}={}) {
  const s=held.snapshot??{};
  if(!s.task&&decision==='confirm')
    throw error('confirmation_stale','No complete reviewable task is held. Submit again with a bounded, non-sensitive description.');
  // Quote every requester-controlled field as data. Escape Unicode directional and
  // terminal controls as well as line breaks; none may redraw the approval prompt.
  const quote=(value)=>JSON.stringify(redactOutput(value??null))
    .replace(/[\p{Cf}\u007f-\u009f\u2028\u2029]/gu,c=>'\\u'+c.codePointAt(0).toString(16).padStart(4,'0'));
  const line=(key,value)=>key.padEnd(17)+' '+quote(value);
  const disclosure=s.disclosure?.declaration;
  return [
    line('operation',s.operation??'submit'),line('request',held.request_id),line('revision',held.revision),
    line('worker',s.worker),line('exceeds',s.exceeds),line('relationship',s.relationship),
    line('task',s.task?.brief),line('expected output',s.task?.expected_output),
    line('selected inputs',s.task?.inputs),line('scope description',s.task?.scope_text),
    line('repos',s.scopes?.repositories),line('paths',s.scopes?.paths),line('outputs',s.scopes?.output_paths),
    line('scope',s.scopes?.execution_scope),line('execution',s.scopes?.execution),
    line('deliver to',s.recipients?.deliver),
    line('disclosure revision',s.disclosure?.revision),
    line('operator',disclosure?.operator),line('provider',disclosure?.provider),
    line('disclosed data',disclosure?.data_categories??'not declared'),
    line('retention',disclosure?.retention??'not declared'),line('training',disclosure?.training),
    line('terms',disclosure?.terms),line('region',disclosure?.region),
    line('cost ceiling',s.cost_ceiling??'not established; no spend authority granted by this preview'),
    line('valid_until',s.valid_until),line('preview expires',held.expires_at),
  ].join('\n');
}

// Called inside the requester's submit transaction. {admitted:true} when the exact snapshot is confirmed; otherwise it records
// the snapshot as pending (superseding a different earlier preview) and returns the typed error for the caller to throw once the
// transaction has committed. A confirmation never outlives its expiry.
export function requireConfirmation(db, { snapshot, ownerHash, nowMs, stamp }) {
  const requestId = snapshot.operation_id, row = latest(db, requestId, ownerHash);
  if (row?.revision === snapshot.revision && row.expires_ms > nowMs && row.state === 'confirmed' && row.actor === CONFIRMER)
    return { admitted: true, binding: String(row.id), confirmation: view(row, nowMs) };
  if (row?.revision === snapshot.revision && row.expires_ms > nowMs && row.state === 'pending') {
    return held('confirmation_required', 'The owner has not confirmed this exact preview yet.', view(row, nowMs));
  }
  if (row?.revision === snapshot.revision && row.state === 'declined') return held('confirmation_declined', 'The owner declined this exact job.', view(row, nowMs));
  for (const open of db.prepare("SELECT id,state,expires_ms FROM scope_confirmations WHERE request_id=? AND owner_hash=? AND state IN ('pending','confirmed')").all(requestId, ownerHash)) {
    db.prepare('UPDATE scope_confirmations SET state=?,settled_at=? WHERE id=?').run(open.expires_ms <= nowMs ? 'expired' : 'superseded', stamp(), open.id);
  }
  const { lastInsertRowid } = db.prepare('INSERT INTO scope_confirmations(request_id,owner_hash,revision,snapshot,state,created_at,expires_ms) VALUES(?,?,?,?,?,?,?)')
    .run(requestId, ownerHash, snapshot.revision, JSON.stringify(snapshot), 'pending', stamp(), nowMs + CONFIRMATION_TTL_MS);
  // W4 'proposal': the pending preview is an open obligation, reserved in this submit transaction (refused when full).
  reserveProposal(db, { id: Number(lastInsertRowid), request_id: requestId, owner_hash: ownerHash, expires_ms: nowMs + CONFIRMATION_TTL_MS });
  return held('confirmation_required', 'This job is outside the worker relationship\'s standing scope (' + snapshot.exceeds.join(', ') + '); the owner must confirm the exact preview.', view(latest(db, requestId, ownerHash), nowMs));
}

// The owner's exact commit under one preview revision, or a decline. Only the authenticated local owner route calls this.
export function settleConfirmation(db, { requestId, revision, decision, nowMs, stamp, evidence }) {
  const row = latest(db, requestId);
  if (!row) throw new Error('no held job has this ID');
  if (!['confirm', 'decline'].includes(decision)) throw new Error('decision is confirm or decline');
  requireInteractiveOwner(evidence, view(row, nowMs), decision);
  if (row.expires_ms <= nowMs) {
    throw error('confirmation_stale', 'The preview expired before it was confirmed; no job was created. The requester submits again for a new preview.', view(latest(db, requestId), nowMs));
  }
  if (row.revision !== revision) throw error('confirmation_stale', 'The preview changed; review the current one.', view(row, nowMs));
  if (row.state !== 'pending') { // an exact repeat of a settled commit is answered again; a different decision is not applied
    if ((decision === 'confirm' ? ['confirmed', 'consumed'] : ['declined']).includes(row.state)) return view(row, nowMs);
    throw error('confirmation_stale', 'That preview is already ' + row.state + '; review the current one.', view(row, nowMs));
  }
  if(decision==='confirm'&&!JSON.parse(row.snapshot).task)
    throw error('confirmation_stale','No complete reviewable task is held. Submit again with a bounded, non-sensitive description.',view(row,nowMs));
  db.prepare('UPDATE scope_confirmations SET state=?,settled_at=?,actor=? WHERE id=?')
    .run(decision === 'confirm' ? 'confirmed' : 'declined', stamp(), CONFIRMER, row.id);
  return view(latest(db, requestId), nowMs);
}

// True when the job's latest preview was confirmed for this worker and repository; widens nothing else.
export function repoConfirmed(db, requestId, worker, repo) {
  if (typeof requestId !== 'string') return false;
  const row = db.prepare(`SELECT sc.* FROM scope_confirmations sc JOIN assignments a
    ON a.request_id=sc.request_id AND a.owner_hash=sc.owner_hash
    WHERE sc.request_id=? AND sc.state='consumed' ORDER BY sc.id DESC LIMIT 1`).get(requestId);
  if (!row || ![CONFIRMER,'operator'].includes(row.actor)) return false;
  const snapshot = JSON.parse(row.snapshot);
  return snapshot.worker === worker && snapshot.exceeds.includes('repo') && snapshot.scopes.repositories.includes(repo);
}

// In the same transaction that stores the job: the exact current confirmation admits one.
export function consumeConfirmation(db, { snapshot, ownerHash, binding, nowMs, stamp }) {
  const row=latest(db,snapshot.operation_id,ownerHash);
  if (!row || String(row.id)!==binding || row.revision!==snapshot.revision || row.snapshot!==JSON.stringify(snapshot) ||
      row.expires_ms<=nowMs || row.state!=='confirmed' || row.actor!==CONFIRMER)
    throw error('confirmation_stale','The exact confirmed scope is no longer current. Submit again for a new preview.',null);
  db.prepare("UPDATE scope_confirmations SET state='consumed',settled_at=? WHERE id=?").run(stamp(),row.id);
}
