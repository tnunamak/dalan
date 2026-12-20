// Amendment 14, part 3: reclaim one exact workspace directory, and nothing else. Default off. Never called by a route or a timer.
// A directory is named by (bridge, worker, storage root, request, claim, epoch, directory generation). The generation is
// registered when the directory is created, with the identity (device, inode, birth time) it had then. A reclaim needs, read
// again at the moment of removal: a verified stop or non-start, a released allocation, durable custody of what the claim
// produced, no pending use, no retention hold, no verified reader, and the directory on disk still being that generation.
// A ledger row is a record of progress, never authority: after a restart every gate is read again before any removal, and an
// acknowledgment follows only a fresh check that the directory and its quarantine name are both absent.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { canPrepareWorkspaceReclaim } from './executor-readiness-boundary.mjs';

export function migrateWorkspaceReclaim(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS workspace_directory_generations(
      request_id TEXT NOT NULL, claim_id TEXT NOT NULL, epoch INTEGER NOT NULL, directory_generation TEXT NOT NULL,
      worker TEXT NOT NULL, root TEXT NOT NULL, name TEXT NOT NULL, dev TEXT NOT NULL, ino TEXT NOT NULL, birth_ms INTEGER NOT NULL, registered_at INTEGER NOT NULL,
      PRIMARY KEY(request_id,claim_id,epoch,directory_generation));
    CREATE TABLE IF NOT EXISTS workspace_mirror_generations(
      directory_generation TEXT PRIMARY KEY, entry_path TEXT NOT NULL,
      dev TEXT NOT NULL, ino TEXT NOT NULL, birth_ms INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS workspace_reclaims(
      request_id TEXT NOT NULL, claim_id TEXT NOT NULL, epoch INTEGER NOT NULL, directory_generation TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('removing','acked','blocked')), proof TEXT NOT NULL, reason TEXT, updated_at INTEGER NOT NULL,
      PRIMARY KEY(request_id,claim_id,epoch,directory_generation));`);
}

const identityOf = stat => ({ dev: String(stat.dev), ino: String(stat.ino), birth_ms: Math.trunc(stat.birthtimeMs) });
const lstatOrNull = file => { try { return fs.lstatSync(file); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } };

// Only the exact Git administrative row belonging to the registered
// directory may be removed. No invocation of repository-wide Git prune.
function smallPointer(file) {
  const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
  try {
    const stat=fs.fstatSync(fd);
    if(!stat.isFile()||stat.size<1||stat.size>8192) return null;
    const bytes=Buffer.alloc(stat.size+1);
    if(fs.readSync(fd,bytes)!==stat.size) return null;
    return bytes.subarray(0,stat.size).toString('utf8').trim();
  } finally {fs.closeSync(fd);}
}
function observeMirrorEntry(mirrorRoot,entry,checkout,name) {
  try {
    const parent=path.dirname(entry), mirror=path.dirname(parent);
    if(!path.isAbsolute(mirrorRoot)||!mirror.startsWith(mirrorRoot+path.sep)||
       parent!==path.join(mirror,'worktrees')||entry!==path.join(parent,name)||
       fs.realpathSync(parent)!==parent) return null;
    const stat=lstatOrNull(entry);
    if(!stat?.isDirectory()||fs.realpathSync(entry)!==entry||
       smallPointer(path.join(entry,'gitdir'))!==path.join(checkout,'.git')) return null;
    return identityOf(stat);
  } catch {return null;}
}
const matchesIdentity=(a,b)=>!!a&&a.dev===b.dev&&a.ino===b.ino&&a.birth_ms===b.birth_ms;

// Record the directory just created for this claim. Returns its generation, or null when the directory is not a plain directory
// directly under the root (a symlink or a nested name is never registered, so it can never be reclaimed).
export function registerWorkspaceDirectory(db, { worker, root, name, requestId, claimId, epoch, now, mirrorRoot, mirror }) {
  if (!name || name.includes(path.sep) || name === '.' || name === '..') return null;
  const stat = lstatOrNull(path.join(root, name));
  if (!stat?.isDirectory()) return null;
  const generation = `dir_${randomUUID()}`, id = identityOf(stat);
  if(mirrorRoot!==undefined) {
    const checkout=path.join(root,name), entry=mirror&&path.join(mirror,'worktrees',name);
    const admin=entry&&observeMirrorEntry(mirrorRoot,entry,checkout,name);
    try {if(!admin||smallPointer(path.join(checkout,'.git'))!=='gitdir: '+entry)return null;}
    catch {return null;}
    db.prepare('INSERT INTO workspace_mirror_generations(directory_generation,entry_path,dev,ino,birth_ms) VALUES(?,?,?,?,?)')
      .run(generation,entry,admin.dev,admin.ino,admin.birth_ms);
  }
  db.prepare('INSERT INTO workspace_directory_generations(request_id,claim_id,epoch,directory_generation,worker,root,name,dev,ino,birth_ms,registered_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
    .run(requestId, claimId, epoch, generation, worker, root, name, id.dev, id.ino, id.birth_ms, now);
  return generation;
}

export function bridgeInstanceId(db) {
  const row = db.prepare("SELECT value FROM bridge_state WHERE key='bridge_instance_id'").get();
  if (row) return row.value;
  const id = `bridge_${randomUUID()}`;
  db.prepare("INSERT INTO bridge_state(key,value) VALUES('bridge_instance_id',?) ON CONFLICT(key) DO NOTHING").run(id);
  return db.prepare("SELECT value FROM bridge_state WHERE key='bridge_instance_id'").get().value;
}

export class WorkspaceReclaimer {
  // inFlight(requestId): true while this process runs a check, materialization, cleanup or verification on the request.
  constructor(store, { enabled = false, root, mirrorRoot, inFlight = () => false, now = () => store.nowMs() } = {}) {
    Object.assign(this, { store, enabled: enabled === true, root, mirrorRoot, inFlight, now });
  }

  // Everything below is read from bridge records and the directory itself, never from the caller.
  gates(db, exact) {
    const { request: requestId, claim: claimId } = exact, epoch = Number(exact.epoch);
    const a = db.prepare('SELECT status,cancelled_at FROM assignments WHERE request_id=?').get(requestId);
    const held = db.prepare('SELECT claim_id,epoch,state,first_workspace_tool_at FROM claims WHERE request_id=?').get(requestId);
    const jobs = db.prepare('SELECT status,stop_verified FROM check_jobs WHERE request_id=? AND claim_id=?').all(requestId, claimId);
    const holdsSeat = !!held && held.claim_id === claimId && held.epoch === epoch && held.state === 'active' && a?.status === 'claimed';
    const openStopHold = !!db.prepare('SELECT 1 FROM stop_unproved_holds WHERE request_id=? AND claim_id=? AND resolved_at IS NULL').get(requestId, claimId);
    const allocationReleased = !!a && !holdsSeat && !openStopHold;
    const everyStopVerified = jobs.length > 0 && jobs.every(job => job.status !== 'running' && job.stop_verified === 1);
    // A non-start needs the exact epoch to still be the current claim row, ended, with no workspace tool and no check ever started.
    const neverStarted = jobs.length === 0 && !!held && held.claim_id === claimId && held.epoch === epoch && !holdsSeat && held.first_workspace_tool_at === null;
    const localProof = everyStopVerified ? 'verified_stop' : neverStarted ? 'verified_non_start' : 'none';
    const nowMs = this.now();
    const terminal = !!a && (a.status === 'finished' || a.status === 'cancelled' || !!a.cancelled_at);
    const hasReport = !!db.prepare('SELECT 1 FROM reports WHERE request_id=?').get(requestId);
    const unsealed = !!db.prepare('SELECT 1 FROM artifacts WHERE request_id=? AND claim_id=? AND (sealed IS NOT 1 OR sha256 IS NULL)').get(requestId, claimId);
    // Custody: the job is over, its outcome is stored (or it was cancelled) and nothing of this claim is still being staged.
    const durableCustody = terminal && (hasReport || a.status === 'cancelled' || !!a.cancelled_at) && !unsealed;
    const noPendingUse = !this.inFlight(requestId) && !jobs.some(job => job.status === 'running');
    // A held input or a promised W2 terminal result still needs bytes of this job. (Artifact retention is about artifact files, not the checkout.)
    const noRetentionHold = !(
      db.prepare('SELECT 1 FROM job_input_bindings h JOIN artifacts x ON x.id=h.input_id WHERE x.request_id=? AND h.hold_until_ms>?').get(requestId, nowMs) ||
      db.prepare('SELECT 1 FROM w2_return_terminal t JOIN artifacts x ON x.id=t.artifact_id WHERE x.request_id=? AND t.expires_ms>?').get(requestId, nowMs));
    const noVerifiedReader = !db.prepare(`SELECT 1 FROM delegated_result_obligations WHERE kind='verification' AND state IN ('open','unresolved')
      AND report_id=(SELECT receipt_id FROM reports WHERE request_id=?)`).get(requestId);
    return { allocationReleased, localProof, durableCustody, noPendingUse, noRetentionHold, noVerifiedReader };
  }

  // The first refusing gate, or null when every gate holds for this exact directory right now.
  evaluate(exact) {
    const db = this.store.db;
    if (!this.enabled) return { reason: 'disabled' };
    const registered = db.prepare('SELECT * FROM workspace_directory_generations WHERE request_id=? AND claim_id=? AND epoch=? AND directory_generation=?')
      .get(exact.request, exact.claim, Number(exact.epoch), exact.directoryGeneration);
    if (!registered || registered.root !== exact.root || registered.worker !== exact.worker || exact.root !== this.root || exact.bridge !== bridgeInstanceId(db)) return { reason: 'not_registered' };
    const stat = lstatOrNull(path.join(registered.root, registered.name));
    const sameIdentity = stat?.isDirectory() && !stat.isSymbolicLink() && String(stat.dev) === registered.dev && String(stat.ino) === registered.ino && Math.trunc(stat.birthtimeMs) === registered.birth_ms;
    const gates = this.gates(db, exact);
    const receipt = { ...exact, localProof: gates.localProof };
    const observedIdentity = sameIdentity ? { ...exact } : null;
    if (!canPrepareWorkspaceReclaim({ enabled: true, exact, receipt, observedIdentity, ...gates })) {
      if (!stat) return { reason: 'directory_absent', registered };
      if (!sameIdentity) return { reason: 'identity_changed', registered };
      const failed = Object.entries({ no_stop_proof: gates.localProof !== 'none', not_released: gates.allocationReleased, no_custody: gates.durableCustody,
        pending_use: gates.noPendingUse, retention_hold: gates.noRetentionHold, verified_reader: gates.noVerifiedReader }).find(([, ok]) => !ok);
      return { reason: failed?.[0] ?? 'not_qualified', registered };
    }
    return { reason: null, registered, stat };
  }

  // The exact name of a registered directory generation, or null.
  exactFor(requestId, claimId, epoch, directoryGeneration) {
    const db = this.store.db;
    const row = db.prepare('SELECT worker,root FROM workspace_directory_generations WHERE request_id=? AND claim_id=? AND epoch=? AND directory_generation=?').get(requestId, claimId, epoch, directoryGeneration);
    return row ? { bridge: bridgeInstanceId(db), worker: row.worker, root: row.root, request: requestId, claim: claimId, epoch: String(epoch), directoryGeneration } : null;
  }

  // Reclaim, or resume a reclaim that an earlier process left in progress. Every call re-evaluates every gate.
  reclaim(exact) {
    const db = this.store.db, key = [exact.request, exact.claim, Number(exact.epoch), exact.directoryGeneration];
    const prior = db.prepare('SELECT state,proof FROM workspace_reclaims WHERE request_id=? AND claim_id=? AND epoch=? AND directory_generation=?').get(...key);
    if (prior?.state === 'acked') return { reclaimed: true, acked: true, replay: true };
    const verdict = this.evaluate(exact);
    const registered = verdict.registered;
    const target = registered && path.join(registered.root, registered.name);
    const quarantine = registered && path.join(registered.root, `.reclaim-${exact.directoryGeneration}`);
    const needsMirror=this.mirrorRoot!==undefined;
    const mirror=registered&&needsMirror&&db.prepare('SELECT * FROM workspace_mirror_generations WHERE directory_generation=?').get(exact.directoryGeneration);
    let absenceRecorded=false;
    try {absenceRecorded=JSON.parse(prior?.proof??'null')?.checkout_absent===true;} catch {}
    const exactMirror=()=>mirror&&matchesIdentity(observeMirrorEntry(this.mirrorRoot,mirror.entry_path,target,registered.name),mirror);
    const commitAck=()=>{
      if(!needsMirror)return this.ack(exact,registered);
      if(lstatOrNull(target)!==null||lstatOrNull(quarantine)!==null||!this.gatesHold(exact))
        return this.block(exact,'mirror_prune_not_qualified');
      // A deleted admin row is resumable only after exact checkout absence
      // was witnessed while that exact row was still linked and present.
      if(absenceRecorded&&lstatOrNull(mirror.entry_path)===null)return this.ack(exact,registered);
      if(!exactMirror())return this.block(exact,'mirror_binding_unproved');
      const witnessed=db.prepare(`UPDATE workspace_reclaims SET proof=json_set(proof,'$.checkout_absent',json('true'))
        WHERE request_id=? AND claim_id=? AND epoch=? AND directory_generation=? AND state='removing'`).run(...key);
      if(witnessed.changes!==1)return this.block(exact,'mirror_prune_not_qualified');
      if(lstatOrNull(target)!==null||lstatOrNull(quarantine)!==null||!exactMirror())
        return this.block(exact,'mirror_prune_not_qualified');
      try {fs.rmSync(mirror.entry_path,{recursive:true,force:false});}
      catch {return this.block(exact,'mirror_prune_failed');}
      return lstatOrNull(mirror.entry_path)===null&&lstatOrNull(target)===null&&lstatOrNull(quarantine)===null
        ?this.ack(exact,registered):this.block(exact,'mirror_prune_not_qualified');
    };
    if(registered&&needsMirror){
      const row=db.prepare('SELECT path,claim_id FROM workspaces WHERE request_id=?').get(exact.request);
      if(!mirror||row?.path!==target||row.claim_id!==exact.claim||
         (!exactMirror()&&!(absenceRecorded&&verdict.reason==='directory_absent'&&lstatOrNull(quarantine)===null&&lstatOrNull(mirror.entry_path)===null)))
        return {reclaimed:false,reason:'mirror_binding_unproved'};
      if(verdict.reason===null){
        try {if(smallPointer(path.join(target,'.git'))!=='gitdir: '+mirror.entry_path)return {reclaimed:false,reason:'mirror_binding_unproved'};}
        catch {return {reclaimed:false,reason:'mirror_binding_unproved'};}
      }
    }
    if (verdict.reason === 'directory_absent') {
      // Absence may be acknowledged only for an exact reclaim that this ledger started, with the quarantine name absent too, and
      // only once the gates that justified starting still hold (so a directory that never was reclaimed is never "acknowledged").
      if (prior?.state !== 'removing' || !this.gatesHold(exact)) return { reclaimed: false, reason: 'directory_absent' };
      const left = lstatOrNull(quarantine);
      if (left !== null) {
        // A crash between the move and the delete: finish only if what waits under the quarantine name is the registered directory.
        const same = left.isDirectory() && String(left.ino) === registered.ino && String(left.dev) === registered.dev && Math.trunc(left.birthtimeMs) === registered.birth_ms;
        if (!same) return this.block(exact, 'quarantine_identity_changed');
        try { fs.rmSync(quarantine, { recursive: true, force: true }); } catch (error) { return this.block(exact, `removal_failed:${error.code ?? error.message}`); }
        if (lstatOrNull(quarantine) !== null) return this.block(exact, 'not_absent_after_removal');
      }
      return commitAck();
    }
    if (verdict.reason !== null) return { reclaimed: false, reason: verdict.reason };
    // Record progress before the first removal step, so a crash is recoverable and never silent.
    this.store.transaction(() => db.prepare(`INSERT INTO workspace_reclaims(request_id,claim_id,epoch,directory_generation,state,proof,updated_at) VALUES(?,?,?,?,'removing',?,?)
      ON CONFLICT DO UPDATE SET state='removing',reason=NULL,updated_at=excluded.updated_at WHERE state<>'acked'`)
      .run(...key, JSON.stringify({ exact, proof: this.gates(db, exact).localProof }), this.now()));
    try {
      // Identity is checked at the moment of the move and again on what was moved: a directory swapped in between is never deleted.
      const expected = verdict.registered;
      const before = lstatOrNull(target);
      if (!before || String(before.ino) !== expected.ino || String(before.dev) !== expected.dev || Math.trunc(before.birthtimeMs) !== expected.birth_ms) return this.block(exact, 'identity_changed');
      if (lstatOrNull(quarantine) !== null) return this.block(exact, 'quarantine_name_occupied');
      fs.renameSync(target, quarantine);
      const moved = lstatOrNull(quarantine);
      if (!moved?.isDirectory() || String(moved.ino) !== expected.ino || String(moved.dev) !== expected.dev || Math.trunc(moved.birthtimeMs) !== expected.birth_ms) {
        // Not the registered directory. Put it back untouched if its old name is free, and delete nothing.
        if (lstatOrNull(target) === null) { try { fs.renameSync(quarantine, target); } catch { /* it stays quarantined, undeleted */ } }
        return this.block(exact, 'identity_changed');
      }
      fs.rmSync(quarantine, { recursive: true, force: true });
    } catch (error) {
      return this.block(exact, `removal_failed:${error.code ?? error.message}`);
    }
    if (lstatOrNull(target) !== null || lstatOrNull(quarantine) !== null) return this.block(exact, 'not_absent_after_removal');
    return commitAck();
  }

  gatesHold(exact) {
    // Same gates as evaluate, without a directory: for acknowledging an absence a crash left unacknowledged.
    const gates = this.gates(this.store.db, exact);
    return canPrepareWorkspaceReclaim({ enabled: true, exact, receipt: { ...exact, localProof: gates.localProof }, observedIdentity: { ...exact }, ...gates });
  }

  block(exact, reason) {
    this.store.transaction(() => this.store.db.prepare(`UPDATE workspace_reclaims SET state='blocked',reason=?,updated_at=? WHERE request_id=? AND claim_id=? AND epoch=? AND directory_generation=? AND state<>'acked'`)
      .run(reason, this.now(), exact.request, exact.claim, Number(exact.epoch), exact.directoryGeneration));
    return { reclaimed: false, reason };
  }

  ack(exact, registered) {
    const db = this.store.db;
    this.store.transaction(() => {
      db.prepare(`UPDATE workspace_reclaims SET state='acked',reason=NULL,updated_at=? WHERE request_id=? AND claim_id=? AND epoch=? AND directory_generation=?`)
        .run(this.now(), exact.request, exact.claim, Number(exact.epoch), exact.directoryGeneration);
      // The registry row of the workspace that named this directory goes with it; a different path or claim is left alone.
      db.prepare('DELETE FROM workspaces WHERE request_id=? AND claim_id=? AND path=?').run(exact.request, exact.claim, path.join(registered.root, registered.name));
    });
    return { reclaimed: true, acked: true };
  }
}
