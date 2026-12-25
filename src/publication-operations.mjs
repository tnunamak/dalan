import { randomUUID } from 'node:crypto';
import { encodePublicationRef } from './publication-ref.mjs';
import { continuingEvent } from './continuing-events.mjs';
import { governing } from './same-job-attempts.mjs';
import {bindingMismatch, publicationEffectChange, publicationEffectRefusals} from './publication-binding.mjs';
import { verifiedPreparedObject } from './publication-prepare.mjs';
import {migrateForgeObservations, readForgeObservations, recordForgeObservationInTransaction, summarizeForgeFleet} from './forge-observation-store.mjs';

// v3 W3.3/W3.4: one durable row per publication. The row holds the immutable intent, the branch and optional draft stages, one dispatch
// claim at a time, two never-reset deadlines and an append-only list of observations. The Store is the only clock and the only writer;
// every call here is one short transaction, and a caller sends to the forge only after a positive reply from `reserve`.
// This is the ledger, not a second idempotency service: the audit log (materialize-audit.jsonl) stays, the ledger is the authority.
export const PUBLICATION_ISSUE_MS = 10 * 60 * 1000;     // no fresh dispatch after this (v3:487: at most 15 minutes from the intent)
export const PUBLICATION_RECONCILE_MS = 15 * 60 * 1000; // an unresolved uncertain stage becomes publication_indeterminate here
export const PUBLICATION_CLAIM_MS = 2 * 60 * 1000;      // a dispatch claim not settled this long is treated as possibly sent
export const PUBLICATION_STAGES = Object.freeze(['reserved_branch', 'dispatched_branch', 'observed_branch', 'reserved_draft', 'dispatched_draft', 'observed_draft', 'dispatch_uncertain']);
export const PUBLICATION_TERMINALS = Object.freeze(['published', 'refused_before_write', 'no_change', 'publication_indeterminate', 'observed_conflict']);
// W3-18: why an owner's later selection became a new intent: a different base, or less than the earlier intent would have done.
// M-218 (v3:609): or the owner's explicit choice of a separate publication (dalan materialize --new-operation), for example after abandon_with_tombstone.
export const LINK_REASONS = Object.freeze(['owner_base', 'owner_narrowed', 'owner_new_target']);
export const PUBLICATION_RESOLUTIONS = Object.freeze(['accept_observed', 'proved_nonapplication', 'abandon_with_tombstone']);
// The effect each stage has reached: 0 nothing sent, 1 branch reserved, 2 branch sent, 3 branch seen, 4 draft reserved, 5 draft sent, 6 draft seen.
const RANK = Object.freeze({ reserved_branch: 1, dispatched_branch: 2, observed_branch: 3, reserved_draft: 4, dispatched_draft: 5, observed_draft: 6 });
const sha256 = /^[a-f0-9]{64}$/;
const sha40 = /^[a-f0-9]{40}$/, requestPattern = /^[-\w]{8,128}$/, repoPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const text = (value, max) => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max) : '';
const refuse = (code, extra = {}) => ({ ok: false, code, ...extra });

const storedEffect = op => op.binding ? JSON.parse(op.binding).effect : null;
const effectRefusal = code => refuse(code, { message: publicationEffectRefusals[code] });
const compareEffects = (before, after, linked) => {
  // A pair of old-style Store callers keeps its existing behavior. A modern selection cannot adopt an unbound row.
  if (before == null && after == null) return null;
  const transition = publicationEffectChange(before?.selected, after?.selected);
  if (transition === 'unbound') return effectRefusal('publication_effect_unbound');
  if (transition === 'widening') return effectRefusal('publication_effect_widening');
  if (transition === 'narrowing' && !linked) return effectRefusal('publication_effect_requires_owner_link');
  return null;
};

export const publicationOperationId = (requestId, generation) => requestId + '~' + generation;
export const publicationRequestOf = opId => { const match = /^([-\w]{8,128})~[1-9]\d{0,8}$/.exec(opId ?? ''); return match ? match[1] : null; };

export function migratePublicationOperations(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS publication_operations(
      op_id TEXT PRIMARY KEY, request_id TEXT NOT NULL, generation INTEGER NOT NULL CHECK(generation>=1),
      repo TEXT NOT NULL, intent_sha256 TEXT NOT NULL CHECK(length(intent_sha256)=64), intent_fields TEXT NOT NULL,
      branch_ref TEXT NOT NULL UNIQUE, commit_oid TEXT NOT NULL, epoch INTEGER NOT NULL DEFAULT 1,
      stage TEXT NOT NULL CHECK(stage IN ('reserved_branch','dispatched_branch','observed_branch','reserved_draft','dispatched_draft','observed_draft','dispatch_uncertain')),
      prior_stage TEXT, uncertain_stage TEXT CHECK(uncertain_stage IS NULL OR uncertain_stage IN ('branch','draft')),
      claim_id TEXT, claim_stage TEXT CHECK(claim_stage IS NULL OR claim_stage IN ('branch','draft')), claim_expires_ms INTEGER,
      terminal TEXT CHECK(terminal IS NULL OR terminal IN ('published','refused_before_write','no_change','publication_indeterminate','observed_conflict')),
      terminal_ms INTEGER, terminal_detail TEXT,
      issue_deadline_ms INTEGER NOT NULL, reconcile_deadline_ms INTEGER NOT NULL, created_ms INTEGER NOT NULL,
      pr_url TEXT, resolution TEXT, tombstone INTEGER NOT NULL DEFAULT 0 CHECK(tombstone IN (0,1)),
      UNIQUE(request_id,generation),
      CHECK(issue_deadline_ms<=created_ms+900000 AND reconcile_deadline_ms<=created_ms+900000 AND reconcile_deadline_ms>=issue_deadline_ms));
    CREATE TABLE IF NOT EXISTS publication_observations(
      op_id TEXT NOT NULL REFERENCES publication_operations(op_id), revision INTEGER NOT NULL CHECK(revision>=1),
      at_ms INTEGER NOT NULL, kind TEXT NOT NULL, stage TEXT, data TEXT NOT NULL, notice TEXT,
      PRIMARY KEY(op_id,revision));
    CREATE TRIGGER IF NOT EXISTS publication_observations_append_only_update BEFORE UPDATE ON publication_observations
      BEGIN SELECT RAISE(ABORT,'publication_observations_append_only'); END;
    CREATE TRIGGER IF NOT EXISTS publication_observations_append_only_delete BEFORE DELETE ON publication_observations
      BEGIN SELECT RAISE(ABORT,'publication_observations_append_only'); END;
    CREATE TRIGGER IF NOT EXISTS publication_operations_intent_fixed BEFORE UPDATE OF op_id,request_id,generation,repo,intent_sha256,intent_fields,branch_ref,commit_oid,issue_deadline_ms,reconcile_deadline_ms,created_ms ON publication_operations
      BEGIN SELECT RAISE(ABORT,'publication_intent_immutable'); END;
    CREATE TRIGGER IF NOT EXISTS publication_operations_no_delete BEFORE DELETE ON publication_operations
      BEGIN SELECT RAISE(ABORT,'publication_operations_kept'); END;`);
}

// W3-10, W3-29, W3-38: what the intent was read against (forge instance, repository and owner IDs, base ref and commit, policy revision,
// base_advance, route qualification, publisher principal, outgoing digest, scan rules). It is stored once with the intent, outside the
// ref hash, and is as immutable as the intent. Added after the table, so a row from an earlier version holds none.
export function migratePublicationBinding(db) {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('publication_operations') WHERE name='binding'").get()) db.exec('ALTER TABLE publication_operations ADD COLUMN binding TEXT');
  db.exec(`CREATE TRIGGER IF NOT EXISTS publication_operations_binding_fixed BEFORE UPDATE OF binding ON publication_operations
    BEGIN SELECT RAISE(ABORT,'publication_intent_immutable'); END;`);
  migrateForgePublicationLinks(db);
  migrateForgeObservations(db);
  // W3-18: a later owner selection is a new intent linked to the one it follows. The link is written once, with the new intent.
  if (!db.prepare("SELECT 1 FROM pragma_table_info('publication_operations') WHERE name='linked_from'").get()) db.exec('ALTER TABLE publication_operations ADD COLUMN linked_from TEXT');
  db.exec(`CREATE TRIGGER IF NOT EXISTS publication_operations_link_fixed BEFORE UPDATE OF linked_from ON publication_operations
    BEGIN SELECT RAISE(ABORT,'publication_intent_immutable'); END;
    CREATE INDEX IF NOT EXISTS publication_operations_selection_parent
      ON publication_operations(json_extract(linked_from,'$.from'));`);
}

const isOid = value => typeof value === 'string' && sha40.test(value);
const decodeObservationCut = detail => {
  try { const cut=JSON.parse(detail)?.forge_observation_cut;return Number.isSafeInteger(cut)&&cut>0?cut:null; } catch { return null; }
};

// A reservation proves authorization to attempt a send, not that a send
// happened. In particular, an expired unspent reservation is an uncertainty
// fence, not positive dispatch evidence.
export function hasDraftDispatchEvidence(op, observations = op?.observations) {
  if (op?.stage === 'dispatched_draft') return true;
  if (op?.stage !== 'observed_draft' && !(op?.stage === 'dispatch_uncertain' && op.uncertain_stage === 'draft')) return false;
  return Array.isArray(observations) && observations.some(row => row.stage === 'draft' && (
    (row.kind === 'draft_dispatch_sent' && row.data?.epoch === op.epoch)
    || (row.kind === 'draft' && row.data?.dispatch_proved === true && row.data?.epoch === op.epoch)
    // These older receipts already distinguish a real send from mere expiry.
    || (row.kind === 'dispatch_uncertain' && (row.data?.reason === 'no_positive_reply' ||
      (row.data?.reason === 'reconcile_deadline' && row.data?.was === 'dispatched_draft')))
  ));
}

// The old writer did not store a positive send receipt. Its exact terminal
// observation can identify a draft for readback, but never proves dispatch.
export function hasLegacyTerminalDraftHistory(op) {
  if (op?.terminal !== 'published' || op.stage !== 'observed_draft' ||
      op.terminal_detail?.stage !== 'observed_draft' || !repoPattern.test(op.repo ?? '') ||
      !Array.isArray(op.observations)) return false;
  const prefix = 'https://github.com/' + op.repo.toLowerCase() + '/pull/';
  if (!op.pr_url?.toLowerCase().startsWith(prefix) || !/^[1-9]\d*$/.test(op.pr_url.slice(prefix.length))) return false;
  const rows = op.observations.filter(row => row.stage === 'draft');
  // The old writer could attribute an exact observation after mere expiry;
  // that lineage cannot be recovered through the legacy-only path.
  if (rows.some(row => row.kind === 'dispatch_uncertain' &&
    (row.data?.reason === 'claim_not_settled' || row.data?.was === 'reserved_draft'))) return false;
  return rows.some(row => row.kind === 'draft' && row.data?.exact === true &&
    row.data.state === 'open' && row.data.attributable === true && row.data.epoch === op.epoch &&
    row.data.pr_url === op.pr_url && !Object.hasOwn(row.data, 'dispatch_proved'));
}


// An optional binding for a *new* operation only. Older operations retain their
// original authority and can finish, but can't be upgraded from a later claim.
export function migrateForgePublicationLinks(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS forge_publication_links(
      op_id TEXT PRIMARY KEY REFERENCES publication_operations(op_id),
      patch_sha256 TEXT NOT NULL CHECK(length(patch_sha256)=64)
    );
    CREATE TRIGGER IF NOT EXISTS forge_publication_link_fixed BEFORE UPDATE ON forge_publication_links
      BEGIN SELECT RAISE(ABORT,'forge_publication_link_immutable'); END;
    CREATE TRIGGER IF NOT EXISTS forge_publication_link_kept BEFORE DELETE ON forge_publication_links
      BEGIN SELECT RAISE(ABORT,'forge_publication_link_immutable'); END;`);
}

export function readPublicationSealedPatch(db,id) {
  const row=db.prepare(`SELECT a.payload,r.workspace_evidence,r.claim_id FROM assignments a
    JOIN reports r USING(request_id) WHERE a.request_id=? AND a.status='finished' AND r.outcome='completed' AND r.late=0`).get(id);
  if(!row)return null;
  try {
    const inputs=JSON.parse(row.payload).inputs, patch=JSON.parse(row.workspace_evidence)?.patch_artifact;
    const repo=inputs?.length===1?inputs[0]?.github_repo:null;
    if(typeof repo!=='string'||!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)||
       typeof patch?.artifact_id!=='string'||typeof patch.sha256!=='string'||!/^[a-f0-9]{64}$/.test(patch.sha256)||
       !Number.isSafeInteger(patch.size)||patch.size<1)return null;
    const sealed=db.prepare(`SELECT 1 FROM artifacts WHERE id=? AND request_id=? AND claim_id=?
      AND kind='patch' AND sealed=1 AND size=? AND sha256=?`).get(patch.artifact_id,id,row.claim_id,patch.size,patch.sha256);
    return sealed?{repo,patch_sha256:patch.sha256}:null;
  }catch{return null;}
}

export function createPublicationOperations({ db, clock, transaction, writeRefusal = null, readSealedPatch = () => null, verifyOwner }) {
  const assertForgeOwner = (requestId, ownerCapability) => {
    if(typeof verifyOwner!=='function') throw Object.assign(new Error('forge_observation_unauthorized'),{code:'forge_observation_unauthorized'});
    verifyOwner(requestId,ownerCapability);
  };
  const get = opId => db.prepare('SELECT * FROM publication_operations WHERE op_id=?').get(opId);
  const byRef = ref => db.prepare('SELECT * FROM publication_operations WHERE branch_ref=?').get(ref);
  const patchLink = opId => db.prepare('SELECT patch_sha256 FROM forge_publication_links WHERE op_id=?').get(opId)?.patch_sha256 ?? null;
  // A recorded branch-only selection withdraws its ancestors' permission to dispatch a draft.
  // Follow selection links only; an independently authorized --new-operation starts its own lineage.
  // The old record and claim are retained for evidence because a send could have crossed before the selection.
  const draftSuperseded = op => Boolean(db.prepare(`WITH RECURSIVE selections(op_id,generation,branch_only) AS (
    SELECT op_id,generation,0 FROM publication_operations WHERE op_id=?
    UNION ALL
    SELECT child.op_id,child.generation,
      COALESCE(json_extract(child.linked_from,'$.selected')='branch'
        AND json_extract(child.binding,'$.effect.selected')='branch',0)
    FROM selections parent JOIN publication_operations child
      ON json_extract(child.linked_from,'$.from')=parent.op_id
    WHERE parent.branch_only=0 AND child.request_id=? AND lower(child.repo)=lower(?)
      AND child.generation>parent.generation AND json_extract(child.linked_from,'$.reason') IN ('owner_base','owner_narrowed')
  ) SELECT 1 FROM selections WHERE branch_only=1 LIMIT 1`).get(op.op_id,op.request_id,op.repo));

  // Only the latest intent can answer for the job. A newer incomplete or
  // legacy intent must not make an older draft look current. Read facts as
  // they stood at completion; neither a loose owner's URL nor late legacy
  // observations can repair a missing original read-back.
  function currentForgeBinding(requestId) {
    const op = db.prepare('SELECT * FROM publication_operations WHERE request_id=? ORDER BY generation DESC LIMIT 1').get(requestId);
    if (!op || op.terminal!=='published' || op.stage!=='observed_draft' || op.tombstone ||
        !Number.isSafeInteger(op.terminal_ms) || !isOid(op.commit_oid) || !/^refs\/heads\/dalan\/v1\/[a-f0-9]{40}$/.test(op.branch_ref)) return null;
    const sealed = readSealedPatch(requestId), patch = patchLink(op.op_id);
    if (!patch || patch!==sealed?.patch_sha256 || op.repo.toLowerCase()!==sealed.repo.toLowerCase()) return null;
    const prefix='https://github.com/'+op.repo.toLowerCase()+'/pull/';
    if (typeof op.pr_url!=='string'||!op.pr_url.toLowerCase().startsWith(prefix)||!/^[1-9]\d{0,9}$/.test(op.pr_url.slice(prefix.length))) return null;
    const cut = decodeObservationCut(op.terminal_detail);
    if(cut===null)return null;
    const at = kind => db.prepare(`SELECT revision,at_ms,data FROM publication_observations
      WHERE op_id=? AND kind=? AND revision<=? ORDER BY revision DESC LIMIT 1`).get(op.op_id,kind,cut);
    try {
      const draft=at('draft'), branch=at('branch_head');
      if (!draft||!branch||branch.revision<=draft.revision) return null;
      const d=JSON.parse(draft.data), b=JSON.parse(branch.data);
      if (!(d.exact===true && d.attributable===true && d.epoch===op.epoch && d.state==='open' &&
            d.head===op.commit_oid && d.pr_url===op.pr_url && b.exact===true && b.head===op.commit_oid)) return null;
      return {job_status:'finished',request_id:requestId,patch_sha256:patch,repo:sealed.repo,
        head_sha:op.commit_oid,pr_url:op.pr_url,branch:op.branch_ref.slice('refs/heads/'.length),
        generation:op.generation,published_at:new Date(op.terminal_ms).toISOString()};
    } catch { return null; }
  }
  const revisionOf = opId => db.prepare('SELECT COALESCE(MAX(revision),0) AS n FROM publication_observations WHERE op_id=?').get(opId).n;
  const rankOf = op => RANK[op.stage] ?? RANK[op.prior_stage] ?? 0;
  const priorEffect = op => {
    const rank = rankOf(op);
    return rank >= 6 ? 'draft_observed' : rank >= 5 ? 'draft_sent' : rank >= 3 ? 'branch_observed' : rank >= 2 ? 'branch_sent' : 'none';
  };

  // The linked-evidence notice (v3:495): one idempotent typed event in the requester's feed when the job has a W2 return binding.
  // It names no new terminal and wakes nobody. A job with no binding records that the notice had no destination.
  function noticeFor(op, revision, stage) {
    const binding = db.prepare(`SELECT b.seconds,a.relationship_id,r.ended_at FROM w2_return_binding b JOIN assignments a USING(request_id)
      LEFT JOIN same_job_attempt_ledgers l ON l.job=a.request_id LEFT JOIN relationships r ON r.relationship_id=${governing('l','a.relationship_id')}
      WHERE b.request_id=?`).get(op.request_id);
    if (!binding) return 'no_destination';
    // Only the original W2 destination, and only while it holds its rights: its relationship has not ended and its kept-until time has not passed.
    // Otherwise the evidence is kept and recorded as undeliverable; it is never sent to another destination.
    const terminal = db.prepare('SELECT occurred_ms FROM w2_return_terminal WHERE request_id=?').get(op.request_id);
    if (binding.ended_at || (terminal && clock() >= terminal.occurred_ms + binding.seconds * 1000)) return 'undeliverable';
    // One notice per stage of evidence: the same fact read back again appends an observation and no second notice.
    if (db.prepare("SELECT 1 FROM publication_observations WHERE op_id=? AND stage=? AND notice='enqueued'").get(op.op_id, stage)) return 'already_noticed';
    const reason = 'op:' + op.op_id + ':r' + revision;
    if (!db.prepare("SELECT 1 FROM continuing_events WHERE request_id=? AND kind='publication_evidence' AND reason=?").get(op.request_id, reason)) {
      continuingEvent(db, op.request_id, 'publication_evidence', new Date(clock()).toISOString(), null, reason);
    }
    return 'enqueued';
  }

  function appendObservation(op, kind, stage, data, { notice = false } = {}) {
    const revision = revisionOf(op.op_id) + 1;
    db.prepare('INSERT INTO publication_observations(op_id,revision,at_ms,kind,stage,data,notice) VALUES(?,?,?,?,?,?,?)')
      .run(op.op_id, revision, clock(), kind, stage, JSON.stringify(data), notice ? noticeFor(op, revision, stage) : null);
    return revision;
  }
  const setTerminal = (op, terminal, detail) => {
    if (op.terminal) return;
    const linkedCut=terminal==='published'&&op.stage==='observed_draft'&&patchLink(op.op_id)?revisionOf(op.op_id):null;
    const terminalDetail=linkedCut===null?detail??{}:{...detail,forge_observation_cut:linkedCut};
    db.prepare('UPDATE publication_operations SET terminal=?,terminal_ms=?,terminal_detail=? WHERE op_id=? AND terminal IS NULL')
      .run(terminal, clock(), JSON.stringify(terminalDetail), op.op_id);
  };
  // W3.4 clock discontinuity: the latest instant this operation has recorded (reservation, current claim, any observation). A clock that reads
  // earlier than it cannot be trusted to time a fresh dispatch, so reserve and check refuse; observe and evidence stay allowed.
  const clockBehind = op => {
    const seen = db.prepare('SELECT MAX(at_ms) AS m FROM publication_observations WHERE op_id=?').get(op.op_id)?.m ?? 0;
    const claimed = op.claim_id ? op.claim_expires_ms - PUBLICATION_CLAIM_MS : 0;
    return clock() < Math.max(op.created_ms, seen, claimed);
  };
  // A claim that was never settled, or an uncertain stage past its bound, is resolved here by the Store clock, on any touch of the row.
  function sweep(op) {
    const now = clock();
    if (op.terminal) return get(op.op_id);
    if (op.claim_id && now >= op.claim_expires_ms) {
      db.prepare("UPDATE publication_operations SET stage='dispatch_uncertain',uncertain_stage=claim_stage,claim_id=NULL,claim_stage=NULL,claim_expires_ms=NULL WHERE op_id=?").run(op.op_id);
      appendObservation(op, 'dispatch_uncertain', op.claim_stage, { reason: 'claim_not_settled' });
      op = get(op.op_id);
    }
    // M-024 (v3:575, v3:600, v3:608): every row ends by its reconciliation bound, whatever stage a run left it at. A read-back effect with
    // nothing pending (an observed branch with no draft claimed, an observed draft) ends published. A stage sent or reserved and never read
    // back is the uncertain stage it is, so it ends publication_indeterminate just below and the owner can resolve it.
    if (!op.claim_id && op.stage !== 'dispatch_uncertain' && now >= op.reconcile_deadline_ms) {
      if (op.stage === 'observed_branch' || op.stage === 'observed_draft') {
        const wanted = op.binding ? JSON.parse(op.binding).effect?.selected : null;
        setTerminal(op, 'published', { stage: op.stage, bound: 'reconcile_deadline', ...(op.stage === 'observed_branch' && wanted === 'draft' ? { draft: 'not_created' } : {}) });
      } else {
        const pending = op.stage.endsWith('_draft') ? 'draft' : 'branch';
        db.prepare("UPDATE publication_operations SET stage='dispatch_uncertain',prior_stage=?,uncertain_stage=? WHERE op_id=?").run(op.stage, pending, op.op_id);
        appendObservation(op, 'dispatch_uncertain', pending, { reason: 'reconcile_deadline', was: op.stage });
      }
      op = get(op.op_id);
    }
    if (op.stage === 'dispatch_uncertain' && now >= op.reconcile_deadline_ms) {
      setTerminal(op, 'publication_indeterminate', { stage: op.uncertain_stage, target: op.branch_ref, prior_effect: priorEffect(op), fence: 'retained' });
      op = get(op.op_id);
    }
    return op;
  }
  const view = op => {
    if (!op) return null;
    const detail = op.terminal_detail ? JSON.parse(op.terminal_detail) : null;
    return {
      op_id: op.op_id, request_id: op.request_id, generation: op.generation, repo: op.repo, branch_ref: op.branch_ref, commit_oid: op.commit_oid,
      intent_sha256: op.intent_sha256, intent_fields: JSON.parse(op.intent_fields), binding: op.binding ? JSON.parse(op.binding) : null, linked_from: op.linked_from ? JSON.parse(op.linked_from) : null, epoch: op.epoch, stage: op.stage, uncertain_stage: op.uncertain_stage,
      prior_effect: priorEffect(op), terminal: op.terminal, terminal_detail: detail, issue_deadline_ms: op.issue_deadline_ms,
      reconcile_deadline_ms: op.reconcile_deadline_ms, created_ms: op.created_ms, pr_url: op.pr_url, tombstone: op.tombstone === 1,
      resolution: op.resolution ? JSON.parse(op.resolution) : null,
      observations: db.prepare('SELECT revision,at_ms,kind,stage,data,notice FROM publication_observations WHERE op_id=? ORDER BY revision').all(op.op_id)
        .map(row => ({ ...row, ...(row.kind === 'provider_nonapplication' ? { owner_stated: true } : {}), data: JSON.parse(row.data) })),
    };
  };
  const checkIntent = input => {
    const fields = input?.fields;
    let encoded;
    try { encoded = encodePublicationRef(fields); } catch (error) { return refuse('intent_invalid', { message: error.message }); }
    if (!requestPattern.test(input.request_id ?? '') || !Number.isSafeInteger(fields[9]) || !repoPattern.test(input.repo ?? '')) return refuse('intent_invalid', { message: 'request, generation and repository are required' });
    if (!isOid(fields[10])) return refuse('intent_invalid', { message: 'candidate commit is required' });
    // The intent names this job and this repository; a caller cannot reserve one job's ref under another's.
    if (fields[8] !== input.request_id || input.repo.toLowerCase() !== fields[2] + '/' + fields[3]) return refuse('intent_invalid', { message: 'the intent does not name this job and repository' });
    // The binding is optional for a caller that predates it; a caller that sends one sends a bounded record.
    const binding = input.binding ?? null;
    if (binding !== null && (typeof binding !== 'object' || Array.isArray(binding) || JSON.stringify(binding).length > 4096)) return refuse('intent_invalid', { message: 'the publication binding must be one small record' });
    if(binding?.outgoing?.closure_sha256!==undefined) {
      const out=binding.outgoing, digest=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
      if(out.commit!==fields[10]||out.parent!==fields[7]||out.ref!==encoded.ref||!isOid(out.tree)||
         ![out.head_digest,out.closure_sha256,out.scope_sha256,out.draft_sha256].every(digest))
        return refuse('intent_invalid',{message:'outgoing evidence must name the exact ref, commit, parent, tree and digests'});
    }
    if(binding?.prepared_object!==undefined&&(!verifiedPreparedObject(binding.prepared_object,{head:fields[10],parent:fields[7]})||
      binding.outgoing?.head_digest!==binding.prepared_object.sha256))return refuse('prepared_object_mismatch');
    // W3-18: the link to the intent an owner's later selection follows: {from, reason, declared, selected}, one small record.
    const link = input.link ?? null;
    const effects = ['branch', 'draft'];
    if (link !== null && (typeof link !== 'object' || Array.isArray(link) || publicationRequestOf(link.from) !== input.request_id || !LINK_REASONS.includes(link.reason)
      || !effects.includes(link.declared) || !effects.includes(link.selected))) return refuse('intent_invalid', { message: 'the link must name an earlier publication of this job, a reason and the two effects' });
    const patch = input.sealed_patch_sha256 ?? null;
    if (patch!==null && (typeof patch!=='string' || !sha256.test(patch)))
      return refuse('publication_sealed_patch_invalid');
    return { encoded, fields, binding, link, patch };
  };

  // W3-18: a later owner selection that changes the base or narrows the effect may start a new intent linked to the earlier one, and never
  // broadens what the job declared. The earlier intent is only read, never written.
  const checkLink = (link, input, fields) => {
    if (link.selected === 'draft' && link.declared === 'branch') return refuse('broadens_declared_effect', { message: 'the job declared a branch; a draft would do more' });
    const from = get(link.from);
    if (!from || from.request_id !== input.request_id || from.repo.toLowerCase() !== input.repo.toLowerCase() || from.generation >= fields[9]) return refuse('link_invalid', { message: 'the earlier publication is not one of this job and repository, or is not older' });
    const before = JSON.parse(from.intent_fields);
    const frozenEffect=from.binding?JSON.parse(from.binding).effect?.declared:null;
    if(frozenEffect&&frozenEffect!==link.declared)return refuse('broadens_declared_effect',{message:'the linked selection cannot change the original declared effect'});
    if(input.binding?.effect&&(input.binding.effect.declared!==link.declared||input.binding.effect.selected!==link.selected))
      return refuse('link_invalid',{message:'the linked selection must match the proposed binding'});
    if (link.reason === 'owner_new_target') {
      // A separate publication follows only settled ones of this job and repository: nothing in flight and no indeterminate send the owner has not
      // resolved. A conflict ends its lineage for good (v3:608), so it is settled: the new intent names another ref and sends nothing to the old one.
      // Rows already past their bound end first, in this transaction, so a stale open row never blocks the owner's choice (R-013).
      const repoKey = input.repo.toLowerCase(), now = clock();
      for (const row of db.prepare('SELECT op_id FROM publication_operations WHERE request_id=? AND lower(repo)=? AND terminal IS NULL AND ((claim_id IS NOT NULL AND claim_expires_ms<=?) OR reconcile_deadline_ms<=?)')
        .all(input.request_id, repoKey, now, now)) sweep(get(row.op_id));
      const open = db.prepare("SELECT generation,terminal,stage FROM publication_operations WHERE request_id=? AND lower(repo)=? AND (terminal IS NULL OR (terminal='publication_indeterminate' AND resolution IS NULL)) ORDER BY generation LIMIT 1").get(input.request_id, repoKey);
      if (open) return refuse('earlier_publication_unresolved', { message: 'generation ' + open.generation + ' of this job ' + (open.terminal
        ? 'ended publication_indeterminate and has not been resolved (dalan publication resolve ' + publicationOperationId(input.request_id, open.generation) + ' ...)'
        : 'is still in flight (' + open.stage + ')') });
    } else {
      if (link.reason === 'owner_base' && before[6] === fields[6] && before[7] === fields[7])
        return refuse('link_not_a_selection', { message: 'the base is the same' });
      if (link.reason === 'owner_narrowed' && link.selected !== 'branch')
        return refuse('link_not_a_selection', { message: 'the effect is not narrower than the earlier intent' });
      const old = storedEffect(from), next = input.binding?.effect;
      const blocked = compareEffects(old, next, true);
      if (blocked) return blocked;
      if (!old || !next) return effectRefusal('publication_effect_unbound');
      if (next.declared !== link.declared || next.selected !== link.selected)
        return refuse('link_invalid', { message: 'the linked effect must agree with the new binding' });
      if (link.reason === 'owner_narrowed' && old.selected !== 'draft')
        return refuse('link_not_a_selection', { message: 'the effect is not narrower than the earlier intent' });
      if (next.selected === 'draft' && draftSuperseded(from)) return effectRefusal('publication_effect_superseded');
    }
    return null;
  };

  return {
    // The stored operation for the caller that must check an old fact against it (who the publisher was when the branch was sent).
    peek: input => transaction(() => { const op = get(input?.op_id); return { ok: true, op: op ? view(sweep(op)) : null }; }),
    show: opId => transaction(() => { const op = get(opId); return view(op && sweep(op)); }),
    // Historical readback must not advance a publication or settle its deadlines.
    readStored: opId => view(get(opId)),
    // The bridge's periodic maintenance (v3:495): an unresolved operation reaches its bound without any caller touching it.
    // M-024: any row past its reconciliation bound is due, in every stage, not only an uncertain one; sweep gives it its one terminal.
    // Returns how many operations ended as publication_indeterminate in this pass; an operation that ends published is not counted (R-018).
    // Oldest bound first, and a row whose claim is still live is left out, since sweep cannot end it: neither can starve a later due row.
    sweepDue: () => transaction(() => {
      const now = clock(), due = db.prepare(`SELECT op_id FROM publication_operations WHERE terminal IS NULL AND
        ((claim_id IS NOT NULL AND claim_expires_ms<=?) OR (claim_id IS NULL AND reconcile_deadline_ms<=?)) ORDER BY reconcile_deadline_ms,op_id LIMIT 200`).all(now, now);
      let ended = 0;
      for (const { op_id } of due) if (sweep(get(op_id)).terminal === 'publication_indeterminate') ended++;
      return ended;
    }),
    latestForRequest: requestId => view(db.prepare(
      'SELECT * FROM publication_operations WHERE request_id=? ORDER BY generation DESC LIMIT 1').get(requestId)),
    currentForgeBinding: requestId => transaction(() => currentForgeBinding(requestId)),
    // Never accept the authority context or publication binding from a JSON
    // body. Verify this job's owner and use the current exact tuple under the
    // same Store transaction as both the append and its projected read.
    recordOwnerForgeObservation: (requestId, ownerCapability, observation, expectedBinding) => transaction(() => {
      assertForgeOwner(requestId,ownerCapability);
      const binding=currentForgeBinding(requestId);
      if(!binding) throw Object.assign(new Error('forge_observation_unqualified'),{code:'forge_observation_unqualified'});
      // The owner must echo the qualified read's fence. A legacy writer with
      // no fence cannot attribute a same-head observation to a new generation.
      if(!expectedBinding||typeof expectedBinding!=='object'||Array.isArray(expectedBinding)||
         Object.keys(expectedBinding).length!==2||typeof expectedBinding.branch!=='string'||
         !Number.isSafeInteger(expectedBinding.generation)||expectedBinding.generation<1)
        throw Object.assign(new Error('forge_observation_fence_required'),{code:'forge_observation_fence_required'});
      if(expectedBinding.branch!==binding.branch||expectedBinding.generation!==binding.generation)
        throw Object.assign(new Error('forge_observation_binding_mismatch'),{code:'forge_observation_binding_mismatch'});
      return recordForgeObservationInTransaction(db,observation,{
        binding,observer:{kind:'owner',subject:'job-owner'},now:clock(),
      });
    }),
    ownerForgeEvidence: (requestId, ownerCapability) => transaction(() => {
      assertForgeOwner(requestId,ownerCapability);
      const binding=currentForgeBinding(requestId);
      return {binding,generation_fence:1,...readForgeObservations(db,binding)};
    }),
    // Only the operator route exposes these aggregate counts. Hold a
    // consistent read of both the report sample and current publication.
    forgeFleetStatus: () => transaction(() => {
      const limit=1000;
      const rows=db.prepare(`SELECT a.request_id,json_extract(dr.fields,'$.verification.state') verification_state,
        json_extract(dr.fields,'$.verification.reason') verification_reason
        FROM reports r JOIN assignments a USING(request_id) LEFT JOIN delegated_results dr ON dr.report_id=r.receipt_id
        WHERE a.status='finished' AND r.outcome='completed' AND r.late=0
        ORDER BY r.created_at DESC,a.request_id DESC LIMIT ?`).all(limit+1);
      return summarizeForgeFleet(rows,id=>readForgeObservations(db,currentForgeBinding(id)).current,{limit});
    }),
    forRequest: requestId => db.prepare('SELECT op_id FROM publication_operations WHERE request_id=? ORDER BY generation').all(requestId)
      .map(row => get(row.op_id)).map(view),

    // Insert the intent (first call) and claim the next stage. Granted only when nothing else can be in flight, nothing ended the
    // operation and the deadline allows a fresh dispatch. Every refusal leaves zero writes to the forge to be made by the caller.
    reserve: input => transaction(() => {
      const denied=writeRefusal?.({request_id:input?.request_id,repo:input?.repo,effect:input?.stage,fields:input?.fields,binding:input?.binding,automatic:input?.automatic===true});
      if(denied)return refuse(denied);
      const stage = input?.stage;
      if (stage !== 'branch' && stage !== 'draft') return refuse('stage_invalid');
      const checked = checkIntent(input);
      if (checked.ok === false) return checked;
      const { encoded, fields, binding, link, patch } = checked;
      if (stage === 'draft' && binding?.effect?.selected === 'branch') return effectRefusal('publication_effect_widening');
      const generation = fields[9], opId = publicationOperationId(input.request_id, generation), now = clock();
      const held = byRef(encoded.ref);
      let op = held ?? get(opId);
      if (!op) {
        if (stage !== 'branch') return refuse('stage_order', { message: 'a draft needs its branch first' });
        const linkRefusal = link && checkLink(link, input, fields);
        if (linkRefusal) return linkRefusal;
        if (!link) {
          const previous = db.prepare('SELECT binding FROM publication_operations WHERE request_id=? AND lower(repo)=? AND generation<? ORDER BY generation DESC LIMIT 1')
            .get(input.request_id, input.repo.toLowerCase(), generation);
          if (previous) {
            const blocked = compareEffects(storedEffect(previous), binding?.effect, false);
            if (blocked) return blocked;
          }
        }
        if (patch!==null) {
          const sealed=readSealedPatch(input.request_id);
          if (patch!==sealed?.patch_sha256||sealed.repo.toLowerCase()!==input.repo.toLowerCase()) return refuse('publication_sealed_patch_mismatch');
        }
        db.prepare(`INSERT INTO publication_operations(op_id,request_id,generation,repo,intent_sha256,intent_fields,branch_ref,commit_oid,epoch,stage,
          claim_id,claim_stage,claim_expires_ms,issue_deadline_ms,reconcile_deadline_ms,created_ms,binding,linked_from) VALUES(?,?,?,?,?,?,?,?,1,'reserved_branch',?,'branch',?,?,?,?,?,?)`)
          .run(opId, input.request_id, generation, input.repo, encoded.sha256, JSON.stringify(fields), encoded.ref, fields[10], randomUUID(), now + PUBLICATION_CLAIM_MS,
            now + PUBLICATION_ISSUE_MS, now + PUBLICATION_RECONCILE_MS, now, binding === null ? null : JSON.stringify(binding), link ? JSON.stringify(link) : null);
        if(patch!==null)db.prepare('INSERT INTO forge_publication_links(op_id,patch_sha256) VALUES(?,?)').run(opId,patch);
        op = get(opId);
        return { ok: true, claim: op.claim_id, epoch: op.epoch, op: view(op) };
      }
      // The same ref, or the same (job, generation), is held by a different immutable intent: refuse, never overwrite or suffix.
      if (held && held.intent_sha256 !== encoded.sha256) return refuse('ref_held_by_other_intent', { op: view(op) });
      if (!held) return refuse('generation_conflict', { op: view(op) });
      const blocked = compareEffects(storedEffect(op), binding?.effect, false);
      if (blocked) return { ...blocked, op: view(op) };
      if(patch!==null){
        const original=patchLink(opId), current=readSealedPatch(input.request_id);
        if(original!==null&&(patch!==original||patch!==current?.patch_sha256||current.repo.toLowerCase()!==input.repo.toLowerCase()))
          return refuse('publication_sealed_patch_mismatch');
      }
      op = sweep(op);
      if (op.tombstone === 1) return refuse('tombstoned', { op: view(op) });
      if (op.terminal === 'published' && stage === 'branch') {
        // Published once and absent now: an external deletion. Report it, never recreate the ref (v3:478).
        appendObservation(op, 'branch_head', 'branch', { head: null, drifted: true });
        return refuse('branch_drifted', { op: view(op) });
      }
      if (op.terminal) return refuse('terminal', { terminal: op.terminal, op: view(op) });
      // The same publication is reserved again (the draft after the branch, or a run after a crash): what it was read against must
      // still be true. A different repository or owner ID, base, policy revision, base_advance or publisher principal refuses, with nothing sent.
      const storedBinding=op.binding?JSON.parse(op.binding):null;
      if(storedBinding?.outgoing?.closure_sha256&&!binding)return refuse('binding_changed',{changed:['outgoing'],op:view(op)});
      if (storedBinding && binding) {
        const changed = bindingMismatch(storedBinding, binding);
        if (changed.length) return refuse('binding_changed', { changed, op: view(op) });
      }
      if (clockBehind(op)) return refuse('clock_discontinuity', { op: view(op) });
      if (op.claim_id) return refuse('claim_active', { op: view(op) });
      if (op.stage === 'dispatch_uncertain') {
        if (stage === 'branch') appendObservation(op, 'branch_head', 'branch', { head: null });
        return refuse('dispatch_uncertain', { stage: op.uncertain_stage, op: view(op) });
      }
      if (stage === 'branch') {
        // A branch that was already sent or seen and is absent now is drifted, not missing: no second push.
        appendObservation(op, 'branch_head', 'branch', { head: null, drifted: rankOf(op) >= 2 });
        return rankOf(op) >= 2 ? refuse('branch_drifted', { op: view(op) }) : refuse('claim_unavailable', { op: view(op) });
      }
      if (rankOf(op) !== 3) return refuse(rankOf(op) > 3 ? 'draft_already_dispatched' : 'stage_order', { op: view(op) });
      if (draftSuperseded(op)) return { ...effectRefusal('publication_effect_superseded'), op: view(op) };
      if (now >= op.issue_deadline_ms) return refuse('issue_deadline_passed', { op: view(op) });
      // Each new claim of the same intent raises the epoch; it never goes down and nothing resets it (v3 Amendment 8, W3-42/48).
      db.prepare("UPDATE publication_operations SET stage='reserved_draft',prior_stage=?,claim_id=?,claim_stage='draft',claim_expires_ms=?,epoch=epoch+1 WHERE op_id=?")
        .run(op.stage, randomUUID(), now + PUBLICATION_CLAIM_MS, op.op_id);
      op = get(op.op_id);
      return { ok: true, claim: op.claim_id, epoch: op.epoch, op: view(op) };
    }),

    // The recheck made immediately before a send (v3 Amendment 8: epoch recheck is mandatory; takeover stays disabled). Granted only while
    // this exact claim, at this exact epoch, is still the current one and the lease has not lapsed. Writes nothing but the lapse itself.
    check: input => transaction(() => {
      let op = get(input?.op_id);
      if (!op) return refuse('no_operation');
      op = sweep(op);
      if (op.terminal) return refuse('terminal', { terminal: op.terminal, op: view(op) });
      if (!op.claim_id || op.claim_id !== input.claim || !Number.isSafeInteger(input.epoch) || op.epoch !== input.epoch) return refuse('claim_stale', { op: view(op) });
      const denied=writeRefusal?.({request_id:op.request_id,repo:op.repo,effect:op.claim_stage,fields:JSON.parse(op.intent_fields),binding:op.binding?JSON.parse(op.binding):null,automatic:input.automatic===true});
      if(denied)return refuse(denied,{op:view(op)});
      if (clockBehind(op)) return refuse('clock_discontinuity', { op: view(op) });
      // v3:600: the issue deadline bounds the send itself, not only the claim. A claim granted just before it sends nothing after it.
      if (clock() >= op.issue_deadline_ms) return refuse('issue_deadline_passed', { op: view(op) });
      if (op.claim_stage === 'draft' && draftSuperseded(op)) return { ...effectRefusal('publication_effect_superseded'), op: view(op) };
      return { ok: true, epoch: op.epoch, op: view(op) };
    }),

    // The outcome of the one send under a claim. `sent` means the forge answered positively; `unknown` means no answer or a lost one.
    settle: input => transaction(() => {
      const op = get(input?.op_id);
      if (!op) return refuse('no_operation');
      // A row that ended keeps its stage: a settle never moves it or records a second outcome (v3:575).
      if (op.terminal) return refuse('terminal', { terminal: op.terminal, op: view(op) });
      if (!op.claim_id || op.claim_id !== input.claim) return refuse('claim_not_active', { op: view(sweep(op)) });
      if (!['sent', 'unknown'].includes(input.outcome)) return refuse('outcome_invalid');
      const was = op.claim_stage;
      if (input.outcome === 'sent') {
        if (was === 'draft') appendObservation(op, 'draft_dispatch_sent', was, { epoch: op.epoch });
        db.prepare("UPDATE publication_operations SET stage=?,claim_id=NULL,claim_stage=NULL,claim_expires_ms=NULL WHERE op_id=?").run('dispatched_' + was, op.op_id);
      } else {
        db.prepare("UPDATE publication_operations SET stage='dispatch_uncertain',uncertain_stage=?,claim_id=NULL,claim_stage=NULL,claim_expires_ms=NULL WHERE op_id=?").run(was, op.op_id);
        appendObservation(op, 'dispatch_uncertain', was, { reason: 'no_positive_reply' });
      }
      return { ok: true, op: view(sweep(get(op.op_id))) };
    }),

    // Evidence read from the forge. Append-only. An exact match for the stored intent moves the stage forward; a contradictory head ends the
    // lineage; an absent branch decides nothing. Late exact evidence on an indeterminate operation also enqueues the linked notice.
    observe: input => transaction(() => {
      // A terminal ends the lineage, so the claim held at that moment is spent: no later settle or check can move the row (v3:575).
      const spendClaim = op => db.prepare('UPDATE publication_operations SET claim_id=NULL,claim_stage=NULL,claim_expires_ms=NULL WHERE op_id=? AND terminal IS NOT NULL').run(op.op_id);
      let op = get(input?.op_id);
      if (!op) return { ok: true, recorded: false, reason: 'no_operation' };
      op = sweep(op);
      const kind = input.kind;
      if (kind === 'branch_head') {
        const head = input.head ?? null;
        if (head !== null && !isOid(head)) return refuse('observation_invalid');
        const exact = head === op.commit_oid;
        const late = op.terminal === 'publication_indeterminate' && exact && op.uncertain_stage === 'branch';
        const revision = appendObservation(op, 'branch_head', 'branch', { head, exact }, { notice: late });
        if (exact) {
          // An exact head on the remote proves the send landed, even if its settle reply was lost: the claim is spent.
          // Once the operation ended as indeterminate, a late exact read-back is evidence and a notice; the owner accepts it (resolve).
          const promote = !op.terminal && (['reserved_branch', 'dispatched_branch'].includes(op.stage) || (op.stage === 'dispatch_uncertain' && op.uncertain_stage === 'branch'));
          if (promote) db.prepare("UPDATE publication_operations SET stage='observed_branch',uncertain_stage=NULL,claim_id=NULL,claim_stage=NULL,claim_expires_ms=NULL WHERE op_id=?").run(op.op_id);
        } else if (head !== null && (rankOf(op) >= 2 || op.stage === 'dispatch_uncertain' || op.claim_id) && !op.terminal) {
          setTerminal(op, 'observed_conflict', { stage: 'branch', expected: op.commit_oid, observed: head });
          spendClaim(op);
        }
        return { ok: true, recorded: true, revision, op: view(get(op.op_id)) };
      }
      if (kind === 'draft') {
        const exact = input.exact === true && typeof input.pr_url === 'string' && /^https:\/\/github\.com\/[^\s]{1,400}$/.test(input.pr_url);
        const attributable = hasDraftDispatchEvidence(view(op)) && (!op.pr_url || !exact || input.pr_url === op.pr_url);
        const late = op.terminal === 'publication_indeterminate' && exact && attributable && op.uncertain_stage === 'draft';
        // attributable and epoch say whether this read-back came under the current draft claim; accept_observed takes no other (v3:609).
        const revision = appendObservation(op, 'draft', 'draft', { pr_url: exact ? input.pr_url : null, exact, state: text(input.state, 32), ...(isOid(input.head)?{head:input.head}:{}), attributable, dispatch_proved: attributable, epoch: op.epoch }, { notice: late });
        if (exact && attributable) {
          const promote = !op.terminal && (op.stage === 'dispatched_draft' || (op.stage === 'dispatch_uncertain' && op.uncertain_stage === 'draft'));
          if (promote) db.prepare("UPDATE publication_operations SET stage='observed_draft',uncertain_stage=NULL,claim_id=NULL,claim_stage=NULL,claim_expires_ms=NULL,pr_url=? WHERE op_id=?").run(input.pr_url, op.op_id);
        }
        // A pull request at this ref with another head or base contradicts the intent: the lineage ends and nothing is sent again (W3-43).
        if (input.contradicts === true && !exact && !op.terminal && (attributable || op.claim_id)) {
          setTerminal(op, 'observed_conflict', { stage: 'draft', expected: op.commit_oid, observed: { pr_url: text(input.pr_url, 400) || null, head: isOid(input.head) ? input.head : null, base: text(input.base, 200) || null } });
          spendClaim(op);
        }
        return { ok: true, recorded: true, revision, op: view(get(op.op_id)) };
      }
      if (kind === 'provider_nonapplication') {
        // Affirmative provider evidence that a stage did not apply; absence of a record is never this.
        if (!['branch', 'draft'].includes(input.stage) || !text(input.evidence, 300)) return refuse('observation_invalid');
        const revision = appendObservation(op, 'provider_nonapplication', input.stage, { evidence: text(input.evidence, 300) });
        return { ok: true, recorded: true, revision, op: view(get(op.op_id)) };
      }
      if (kind === 'owner_consent') {
        // The owner's own choice to publish less than the requester declared (W3-17). Recorded against this intent; it changes no stage.
        if (input.consent !== 'branch_only' || input.declared !== 'draft' || input.published !== 'branch') return refuse('observation_invalid');
        const revision = appendObservation(op, 'owner_consent', null, { consent: 'branch_only', declared: 'draft', published: 'branch', note: text(input.note, 200) });
        return { ok: true, recorded: true, revision, op: view(get(op.op_id)) };
      }
      return refuse('observation_invalid');
    }),

    // The caller finished its work and read back an exact result: end the operation as published.
    complete: input => transaction(() => {
      let op = get(input?.op_id);
      if (!op) return refuse('no_operation');
      op = sweep(op);
      if (op.terminal) return op.terminal === 'published' ? { ok: true, op: view(op) } : refuse('terminal', { terminal: op.terminal, op: view(op) });
      if (op.claim_id || rankOf(op) < 3 || op.stage === 'dispatch_uncertain') return refuse('not_complete', { op: view(op) });
      setTerminal(op, 'published', { stage: op.stage });
      return { ok: true, op: view(get(op.op_id)) };
    }),

    // The owner settles an uncertain or indeterminate stage (v3:496). None of these writes to the forge.
    resolve: input => transaction(() => {
      let op = get(input?.op_id);
      if (!op) return refuse('no_operation');
      op = sweep(op);
      const action = input.action, reason = text(input.reason, 500);
      if (!PUBLICATION_RESOLUTIONS.includes(action)) return refuse('resolution_invalid');
      if (!reason) return refuse('reason_required');
      if (op.resolution) return JSON.parse(op.resolution).action === action ? { ok: true, op: view(op), repeated: true } : refuse('already_resolved', { op: view(op) });
      if (op.stage !== 'dispatch_uncertain') return refuse('nothing_to_resolve', { op: view(op) });
      const stage = op.uncertain_stage, seen = db.prepare('SELECT kind,stage,data FROM publication_observations WHERE op_id=? ORDER BY revision DESC').all(op.op_id)
        .map(row => ({ kind: row.kind, stage: row.stage, data: JSON.parse(row.data) }));
      const resolution = { action, reason, at_ms: clock(), stage };
      if (action === 'accept_observed') {
        // Only an effect that matches the stored intent exactly. A look-alike, an absence or a different head is refused. The branch ref is
        // derived from the intent, so an exact head on it is attributable; a draft read-back counts only if it came under the current draft
        // claim (its epoch), never one seen before that claim was granted.
        // A row recorded before attributable and epoch existed carries neither, and row.stage is 'draft' for every draft observation
        // (observe records it unconditionally), so nothing in such a row shows it was recorded under a draft claim rather than before
        // one was granted. It therefore cannot be accepted; a fresh exact read-back under the current claim records both fields.
        const underClaim = data => hasDraftDispatchEvidence(op, seen) && data.attributable === true && data.epoch === op.epoch;
        const match = stage === 'branch' ? seen.find(row => row.kind === 'branch_head' && row.data.exact === true)
          : seen.find(row => row.kind === 'draft' && row.stage === 'draft' && row.data.exact === true && underClaim(row.data));
        if (!match) return refuse('observation_does_not_match', { op: view(op) });
        db.prepare("UPDATE publication_operations SET stage=?,uncertain_stage=NULL,pr_url=COALESCE(?,pr_url),resolution=? WHERE op_id=?")
          .run('observed_' + stage, stage === 'draft' ? match.data.pr_url : null, JSON.stringify(resolution), op.op_id);
      } else if (action === 'proved_nonapplication') {
        // The evidence must be about this stage: a statement that the branch was not pushed says nothing about the draft.
        if (!seen.some(row => row.kind === 'provider_nonapplication' && row.stage === stage)) return refuse('no_affirmative_observation', { op: view(op) });
        // The stage did not apply, and the operation ends here (or stays ended, if it was already indeterminate): no automatic second attempt
        // for this lineage (v3:609). A branch that was never sent ends as refused_before_write. A draft that did not apply leaves the branch
        // already seen as the one effect, so the operation ends as published with the draft named; another draft needs a new owner intent
        // (a linked operation), never a fresh claim on this row.
        const back = op.prior_stage ?? 'reserved_branch', neverSent = (RANK[op.prior_stage] ?? 0) < 2;
        db.prepare('UPDATE publication_operations SET stage=?,uncertain_stage=NULL,resolution=? WHERE op_id=?').run(back, JSON.stringify(resolution), op.op_id);
        if (neverSent) setTerminal(op, 'refused_before_write', { stage, proved: 'nonapplication' });
        else setTerminal(op, 'published', { stage: 'branch', draft: 'proved_nonapplication' });
      } else {
        // Ends routine reconciliation, keeps the ref fenced and records that a late effect or duplicate may still appear.
        db.prepare('UPDATE publication_operations SET tombstone=1,resolution=? WHERE op_id=?').run(JSON.stringify({ ...resolution, residual_risk: 'late_effect_or_duplicate' }), op.op_id);
        setTerminal(op, 'publication_indeterminate', { stage, target: op.branch_ref, prior_effect: priorEffect(op), fence: 'retained', abandoned: true });
      }
      return { ok: true, op: view(get(op.op_id)) };
    }),
  };
}
