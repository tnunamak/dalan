// Amendment 14, part 3: one exact directory generation is reclaimed only with every gate read at the moment of removal,
// and a restart never turns a half-finished reclaim into a removal that skipped a gate.
import assert from 'node:assert/strict';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Store } from './store.mjs';
import { WorkspaceReclaimer, registerWorkspaceDirectory } from './workspace-reclaim.mjs';

const base = path.join(os.homedir(), '.tmp');
mkdirSync(base, { recursive: true });
const start = Date.parse('2026-12-19T00:00:00Z');
const worker = 'dot', subject = 'local-principal', id = 'job-1';

function fixture(t, { gate = { enabled: true }, enabled = true, qualified = true, linkedMirror = false } = {}) {
  const root = mkdtempSync(path.join(base, 'dalan-reclaim-'));
  const worktrees = path.join(root, 'worktrees');
  mkdirSync(worktrees);
  const file = path.join(root, 'store.db');
  const stores = [];
  let inFlight = false;
  const open = () => {
    const store = new Store(file, { now: () => start, capacity: 8, limits: { leaseMs: 3_600_000, laneCapacity: 8 }, ...(gate ? { workspaceReclaimGate: gate } : {}) });
    stores.push(store);
    return store;
  };
  const store = open();
  t.after(() => { for (const s of stores) if (s.db.isOpen) s.db.close(); try { chmodSync(worktrees, 0o700); } catch { /* removed */ } rmSync(root, { recursive: true, force: true }); });
  store.submit({ schema_version: 1, request_id: id, brief: 'Reclaim fixture.', inputs: [], expected_output: 'Result', execution_scope: 'read-only' }, { mode: 'none' }, null, 'owner', ...Array(24).fill(undefined), 'owner-digest');
  const grant = store.claim(id, 'run', subject, 8, null, worker, 'acq-1', 60_000);
  store.finish(id, grant.claim_id, 'completed', 'done', 'The fixture finished and reports a concrete result.');
  const dir = path.join(worktrees, id);
  mkdirSync(dir);
  writeFileSync(path.join(dir, 'work.txt'), 'local work');
  const mirrorRoot = path.join(root, 'mirrors');
  const mirror = path.join(mirrorRoot, 'owner-repo.git');
  const entry = path.join(mirror, 'worktrees', id);
  const neighbor = path.join(mirror, 'worktrees', 'unrelated-fixture');
  if (linkedMirror) {
    mkdirSync(entry, { recursive: true });
    mkdirSync(neighbor);
    writeFileSync(path.join(dir, '.git'), 'gitdir: '+entry+'\n');
    writeFileSync(path.join(entry, 'gitdir'), path.join(dir,'.git')+'\n');
    writeFileSync(path.join(neighbor,'gitdir'), path.join(worktrees,'unrelated-fixture','.git')+'\n');
  }
  const generation = registerWorkspaceDirectory(store.db, { worker, root: worktrees, name: id, requestId: id, claimId: grant.claim_id, epoch: grant.epoch, now: start, ...(linkedMirror ? { mirrorRoot, mirror } : {}) });
  store.db.prepare('INSERT INTO workspaces(request_id,claim_id,base_sha,path,created_at) VALUES(?,?,?,?,?)').run(id, grant.claim_id, 'a'.repeat(40), dir, 'x');
  if (qualified) store.db.prepare("INSERT INTO check_jobs(id,request_id,claim_id,check_id,diff_sha256,status,started_at,finished_at,stop_verified) VALUES('run-1',?,?,'unit','d','finished','s','f',1)").run(id, grant.claim_id);
  const reclaimerFor = s => new WorkspaceReclaimer(s, { enabled, root: worktrees, ...(linkedMirror ? { mirrorRoot } : {}), inFlight: () => inFlight });
  return { store, open, worktrees, dir, entry, neighbor, grant, generation, reclaimerFor, quarantine: path.join(worktrees, `.reclaim-${generation}`),
    exactOf: s => reclaimerFor(s).exactFor(id, grant.claim_id, grant.epoch, generation), setInFlight: v => { inFlight = v; },
    ledger: s => s.db.prepare('SELECT state,reason FROM workspace_reclaims').all().map(r => ({ ...r })), registeredRow: () => store.db.prepare('SELECT count(*) n FROM workspaces').get().n };
}

test('a qualifying exact directory is removed and acknowledged once; replay touches nothing, even a new directory at the same name', t => {
  const f = fixture(t);
  const reclaimer = f.reclaimerFor(f.store), exact = f.exactOf(f.store);
  assert.deepEqual(reclaimer.reclaim(exact), { reclaimed: true, acked: true });
  assert.equal(existsSync(f.dir), false);
  assert.equal(existsSync(f.quarantine), false);
  assert.deepEqual(f.ledger(f.store), [{ state: 'acked', reason: null }]);
  assert.equal(f.registeredRow(), 0, 'the registry row of that directory goes with it');
  // A later directory under the same name is another generation (unregistered): the old receipt never reaches it.
  mkdirSync(f.dir);
  writeFileSync(path.join(f.dir, 'newer.txt'), 'newer');
  assert.deepEqual(reclaimer.reclaim(exact), { reclaimed: true, acked: true, replay: true });
  assert.equal(existsSync(path.join(f.dir, 'newer.txt')), true);
});

test('off by default: with the opt-in absent or false nothing is removed and nothing is registered', t => {
  const f = fixture(t, { enabled: false });
  assert.deepEqual(f.reclaimerFor(f.store).reclaim(f.exactOf(f.store)), { reclaimed: false, reason: 'disabled' });
  assert.equal(existsSync(path.join(f.dir, 'work.txt')), true);
  const off = fixture(t, { gate: null });
  assert.deepEqual(new WorkspaceReclaimer(off.store, { root: off.worktrees }).reclaim(off.exactOf(off.store)), { reclaimed: false, reason: 'disabled' });
  assert.equal(existsSync(path.join(off.dir, 'work.txt')), true);
});

function refuses(name, reason, change) {
  test(`refused, nothing removed: ${name}`, t => {
    const f = fixture(t);
    change(f);
    const result = f.reclaimerFor(f.store).reclaim(f.exactOf(f.store));
    assert.deepEqual({ ...result }, { reclaimed: false, reason });
    assert.equal(existsSync(path.join(f.dir, 'work.txt')) || existsSync(path.join(f.quarantine, 'work.txt')), true, 'the directory is intact');
    assert.equal(existsSync(f.quarantine), false, 'nothing was moved');
    assert.ok(f.ledger(f.store).every(row => row.state !== 'acked'));
  });
}
refuses('a check whose stop is not verified', 'no_stop_proof', f => f.store.db.prepare("UPDATE check_jobs SET stop_verified=NULL").run());
refuses('a check that is still running', 'no_stop_proof', f => f.store.db.prepare("UPDATE check_jobs SET status='running'").run());
refuses('no check and an unrecorded start (a workspace tool ran)', 'no_stop_proof', f => {
  f.store.db.prepare('DELETE FROM check_jobs').run();
  f.store.db.prepare('UPDATE claims SET first_workspace_tool_at=? WHERE request_id=?').run('2026-12-19T00:00:00.000Z', id);
});
refuses('a stop-unproved hold is still open', 'not_released', f =>
  f.store.db.prepare("INSERT INTO stop_unproved_holds(request_id,claim_id,epoch,worker,subject,reason,held_at) VALUES(?,?,?,?,?,'lease_expired','t')").run(id, f.grant.claim_id, f.grant.epoch, worker, subject));
refuses('an artifact of the claim is not sealed (no durable custody)', 'no_custody', f =>
  f.store.db.prepare("INSERT INTO artifacts(id,request_id,claim_id,kind,path,size,sealed,created_at) VALUES('art-1',?,?,'patch','p',1,0,'t')").run(id, f.grant.claim_id));
refuses('the job has no stored outcome yet', 'no_custody', f => {
  f.store.db.exec('PRAGMA foreign_keys=OFF');
  f.store.db.prepare("UPDATE assignments SET status='queued' WHERE request_id=?").run(id);
});
refuses('a check or other use is in flight in this process', 'pending_use', f => f.setInFlight(true));
refuses('a held input still names a sealed artifact of this job', 'retention_hold', f => {
  f.store.db.exec('PRAGMA foreign_keys=OFF');
  f.store.db.prepare("INSERT INTO artifacts(id,request_id,claim_id,kind,path,size,sha256,sealed,created_at) VALUES('art-2',?,?,'patch','p2',1,'s',1,'t')").run(id, f.grant.claim_id);
  f.store.db.prepare(`INSERT INTO job_input_bindings(request_id,alias,kind,input_id,store_id,owner_hash,scope,issuer,generation,audience,projection,immutable_mode,due_ms,hold_until_ms,binding_sha256,bound_at)
    VALUES('other','in','artifact_file','art-2','s','o','sc','i',1,'a','p','m',?,?, 'b','t')`).run(1, start + 3_600_000);
});
refuses('a verification of the stored result is still open', 'verified_reader', f => {
  f.store.db.exec('PRAGMA foreign_keys=OFF');
  const receipt = f.store.db.prepare('SELECT receipt_id FROM reports WHERE request_id=?').get(id).receipt_id;
  f.store.db.prepare("INSERT INTO delegated_result_obligations(report_id,request_id,kind,state,operation_id,created_at,updated_at) VALUES(?,?,'verification','open','op-1','t','t')").run(receipt, id);
});
refuses('the directory was replaced by another one (new identity, same name)', 'identity_changed', f => {
  renameSync(f.dir, path.join(f.worktrees, 'old-aside'));
  mkdirSync(f.dir);
  writeFileSync(path.join(f.dir, 'work.txt'), 'someone else');
});
refuses('the directory name is now a symlink', 'identity_changed', f => {
  renameSync(f.dir, path.join(f.worktrees, 'old-aside'));
  symlinkSync(path.join(f.worktrees, 'old-aside'), f.dir);
});

test('the exact name must match: another generation, epoch, claim, root, worker or bridge names no directory', t => {
  const f = fixture(t);
  const reclaimer = f.reclaimerFor(f.store), exact = f.exactOf(f.store);
  for (const wrong of [{ directoryGeneration: 'dir_other' }, { epoch: '2' }, { claim: 'claim_other' }, { root: path.join(f.worktrees, 'elsewhere') }, { worker: 'other' }, { bridge: 'bridge_other' }, { request: 'job-2' }]) {
    assert.deepEqual({ ...reclaimer.reclaim({ ...exact, ...wrong }) }, { reclaimed: false, reason: 'not_registered' }, JSON.stringify(wrong));
  }
  assert.equal(existsSync(path.join(f.dir, 'work.txt')), true);
  assert.equal(registerWorkspaceDirectory(f.store.db, { worker, root: f.worktrees, name: 'a/b', requestId: id, claimId: 'c', epoch: 1, now: start }), null, 'a nested name is never registered');
  symlinkSync(f.dir, path.join(f.worktrees, 'link'));
  assert.equal(registerWorkspaceDirectory(f.store.db, { worker, root: f.worktrees, name: 'link', requestId: id, claimId: 'c', epoch: 1, now: start }), null, 'a symlink is never registered');
});

test('restart between stop evidence and reclaim: every gate is read again, so a missing one still refuses', t => {
  const f = fixture(t, { qualified: false });
  f.store.db.prepare("INSERT INTO check_jobs(id,request_id,claim_id,check_id,diff_sha256,status,started_at,finished_at) VALUES('run-1',?,?,'unit','d','finished','s','f')").run(id, f.grant.claim_id);
  assert.equal(f.reclaimerFor(f.store).reclaim(f.exactOf(f.store)).reason, 'no_stop_proof');
  f.store.db.close();
  const restarted = f.open();
  assert.equal(f.reclaimerFor(restarted).reclaim(f.exactOf(restarted)).reason, 'no_stop_proof', 'a restart is not stop evidence');
  assert.equal(existsSync(path.join(f.dir, 'work.txt')), true);
  // The stop evidence arrives after a restart; only then, and only because it is recorded, does the reclaim go through.
  restarted.db.prepare('UPDATE check_jobs SET stop_verified=1').run();
  restarted.db.close();
  const again = f.open();
  assert.deepEqual(f.reclaimerFor(again).reclaim(f.exactOf(again)), { reclaimed: true, acked: true });
});

test('crash after the move, before the delete: restart finishes only with every gate and the registered identity', t => {
  const f = fixture(t);
  // The earlier process wrote its progress, moved the directory to its quarantine name and died.
  const before = f.reclaimerFor(f.store), exact = f.exactOf(f.store);
  f.store.db.prepare("INSERT INTO workspace_reclaims(request_id,claim_id,epoch,directory_generation,state,proof,updated_at) VALUES(?,?,?,?,'removing','{}',1)").run(id, f.grant.claim_id, f.grant.epoch, f.generation);
  renameSync(f.dir, f.quarantine);
  // A gate that appeared meanwhile: the quarantined directory is left alone and nothing is acknowledged.
  f.store.db.prepare("UPDATE check_jobs SET stop_verified=NULL").run();
  f.store.db.close();
  const restarted = f.open();
  assert.equal(f.reclaimerFor(restarted).reclaim(exact).reason, 'directory_absent');
  assert.equal(existsSync(path.join(f.quarantine, 'work.txt')), true, 'quarantine untouched without the gates');
  assert.deepEqual(f.ledger(restarted), [{ state: 'removing', reason: null }]);
  // With the gates back, a different object under the quarantine name is never deleted; the registered one is.
  restarted.db.prepare("UPDATE check_jobs SET stop_verified=1").run();
  renameSync(f.quarantine, path.join(f.worktrees, 'aside'));
  mkdirSync(f.quarantine);
  assert.equal(f.reclaimerFor(restarted).reclaim(exact).reason, 'quarantine_identity_changed');
  assert.equal(existsSync(f.quarantine), true);
  assert.equal(f.ledger(restarted)[0].state, 'blocked');
  rmSync(f.quarantine, { recursive: true });
  renameSync(path.join(f.worktrees, 'aside'), f.quarantine);
  restarted.db.prepare("UPDATE workspace_reclaims SET state='removing'").run();
  assert.deepEqual(f.reclaimerFor(restarted).reclaim(exact), { reclaimed: true, acked: true });
  assert.deepEqual(readdirSync(f.worktrees), []);
  void before;
});

test('crash after the delete, before the acknowledgment: absence is acknowledged only after a fresh check, never invented', t => {
  const f = fixture(t);
  const exact = f.exactOf(f.store), key = [id, f.grant.claim_id, f.grant.epoch, f.generation];
  // An absence nobody started removing is not acknowledged.
  rmSync(f.dir, { recursive: true });
  assert.deepEqual(f.reclaimerFor(f.store).reclaim(exact), { reclaimed: false, reason: 'directory_absent' });
  assert.deepEqual(f.ledger(f.store), []);
  // The ledger says removing and the directory and quarantine are gone, but a gate fails after the restart: no acknowledgment.
  f.store.db.prepare("INSERT INTO workspace_reclaims(request_id,claim_id,epoch,directory_generation,state,proof,updated_at) VALUES(?,?,?,?,'removing','{}',1)").run(...key);
  f.store.db.prepare("UPDATE check_jobs SET stop_verified=NULL").run();
  f.store.db.close();
  const restarted = f.open();
  assert.deepEqual(f.reclaimerFor(restarted).reclaim(exact), { reclaimed: false, reason: 'directory_absent' });
  assert.equal(f.ledger(restarted)[0].state, 'removing');
  restarted.db.prepare("UPDATE check_jobs SET stop_verified=1").run();
  // A different directory now stands at the name: it is not the registered generation, so it is neither removed nor acknowledged over.
  mkdirSync(f.dir);
  writeFileSync(path.join(f.dir, 'newer.txt'), 'newer');
  assert.deepEqual(f.reclaimerFor(restarted).reclaim(exact), { reclaimed: false, reason: 'identity_changed' });
  assert.equal(existsSync(path.join(f.dir, 'newer.txt')), true);
  rmSync(f.dir, { recursive: true });
  assert.deepEqual(f.reclaimerFor(restarted).reclaim(exact), { reclaimed: true, acked: true });
});

test('a failed removal fails closed: the directory stays, the reason is recorded, and a later call can retry', t => {
  const f = fixture(t);
  chmodSync(f.worktrees, 0o500); // the move cannot happen
  const blocked = f.reclaimerFor(f.store).reclaim(f.exactOf(f.store));
  assert.equal(blocked.reclaimed, false);
  assert.match(blocked.reason, /^removal_failed:/);
  chmodSync(f.worktrees, 0o700);
  assert.equal(existsSync(path.join(f.dir, 'work.txt')), true);
  assert.equal(f.ledger(f.store)[0].state, 'blocked');
  assert.deepEqual(f.reclaimerFor(f.store).reclaim(f.exactOf(f.store)), { reclaimed: true, acked: true });
  assert.equal(lstatSync(f.worktrees).isDirectory(), true);
});

test('exact linked-mirror reclaim prunes just the registered row after both checkout names are absent', t => {
  const f=fixture(t,{linkedMirror:true});
  const r=f.reclaimerFor(f.store), exact=f.exactOf(f.store);
  assert.deepEqual(r.reclaim(exact),{reclaimed:true,acked:true});
  assert.equal(existsSync(f.dir),false);
  assert.equal(existsSync(f.quarantine),false);
  assert.equal(existsSync(f.entry),false);
  assert.equal(existsSync(path.join(f.neighbor,'gitdir')),true,'an unrelated missing checkout is not globally pruned');
  assert.equal(f.registeredRow(),0);
});

test('a mirror row with another checkout path or generation cannot authorize any removal', t => {
  for (const changes of ['path','generation']) {
    const f=fixture(t,{linkedMirror:true});
    if(changes==='path') writeFileSync(path.join(f.entry,'gitdir'),path.join(f.worktrees,'unrelated-fixture','.git')+'\n');
    else {
      renameSync(f.entry,f.entry+'.original');
      mkdirSync(f.entry);
      writeFileSync(path.join(f.entry,'gitdir'),path.join(f.dir,'.git')+'\n');
    }
    assert.equal(f.reclaimerFor(f.store).reclaim(f.exactOf(f.store)).reason,'mirror_binding_unproved');
    assert.equal(existsSync(path.join(f.dir,'work.txt')),true);
    assert.equal(existsSync(path.join(f.entry,'gitdir')),true);
    assert.equal(f.registeredRow(),1);
  }
});

test('linked mirror recovery keeps admin evidence until the exact quarantined folder is removed', t => {
  const f=fixture(t,{linkedMirror:true});
  const exact=f.exactOf(f.store);
  f.store.db.prepare(`INSERT INTO workspace_reclaims(request_id,claim_id,epoch,directory_generation,state,proof,updated_at)
    VALUES(?,?,?,?,'removing',?,?)`).run(exact.request,exact.claim,Number(exact.epoch),exact.directoryGeneration,'{}',start);
  renameSync(f.dir,f.quarantine);
  f.store.db.close();
  const reopened=f.open(), reclaim=f.reclaimerFor(reopened);
  f.setInFlight(true);
  assert.equal(reclaim.reclaim(exact).reason,'directory_absent');
  assert.equal(existsSync(f.quarantine),true);
  assert.equal(existsSync(f.entry),true);
  f.setInFlight(false);
  assert.deepEqual(reclaim.reclaim(exact),{reclaimed:true,acked:true});
  assert.equal(existsSync(f.quarantine),false);
  assert.equal(existsSync(f.entry),false);
  assert.equal(existsSync(f.neighbor),true);
});
