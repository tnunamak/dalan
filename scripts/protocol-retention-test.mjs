import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../src/store.mjs';
import {defineProtocolRetentionInTransaction as define,assertProtocolAvailable as guard,
  expireProtocolRetentionInTransaction as expire,expireDueProtocolRetention as sweep} from '../src/protocol-retention.mjs';
import {createJobRetention} from '../src/job-retention.mjs';
const dir=mkdtempSync(join(tmpdir(),'protocol-retention-')),file=join(dir,'isolated.sqlite');
let now=1800000000000,store;
const owner='offline-retention-owner',subject='offline-subject';
const open=()=>new Store(file,{now:()=>now});
function payload(id,deadline) {
  return {schema_version:1,request_id:id,brief:'Offline retention regression',inputs:[],scope_paths:[],
    execution_scope:'read-only',expected_output:'evidence',
    protocol:{profile:'job-v0',source:'source',scope:'scope',policy:'policy',destination:'owner',retain_until_ms:deadline}};
}
function submit(p) {
  return store.submit(p,{mode:'none'},null,owner,false,null,'normal',null,p,null,'dot','worker');
}
function claim(id) {
  return store.claim(id,'offline-claimant',subject,20,null,'dot','acquisition-'+id,10000,
    {key:'claim-'+id,revision:store.protocolRevision(id)});
}
const tomb=id=>store.db.prepare('SELECT * FROM job_retention_tombstones WHERE job=?').get(id);
const audit=id=>JSON.stringify({
  assignment:store.db.prepare('SELECT * FROM assignments WHERE request_id=?').get(id),
  claim:store.db.prepare('SELECT * FROM claims WHERE request_id=?').get(id),
  lifecycle:store.db.prepare('SELECT * FROM lifecycle_events WHERE request_id=? ORDER BY rowid').all(id),
  facts:store.protocolFacts(id),revision:store.protocolRevision(id)});
try {
  store=open();
  const id='deadline',deadline=now+100,original=payload(id,deadline);
  submit(original);const c=claim(id);
  assert.equal(guard(store,id),true,'submit installs its immutable retention policy atomically');
  assert.throws(()=>define(store,id),/transaction_required/);
  // Repeated definition retains the policy installed by native submit.
  store.transaction(()=>define(store,id));
  const policy=store.db.prepare('SELECT * FROM job_retention_policy WHERE job=?').get(id);
  assert.notEqual(policy.owner,owner);
  assert.equal(policy.owner,store.db.prepare('SELECT owner_hash FROM assignments WHERE request_id=?').get(id).owner_hash);
  assert.equal(policy.worker,'dot');assert.equal(policy.retain_until,deadline);
  assert.deepEqual(store.transaction(()=>define(store,id)),{...policy});
  const before=audit(id);
  now=deadline-1;assert.equal(guard(store,id),true);
  assert.deepEqual(store.transaction(()=>expire(store,id)),{deleted:false});
  assert.equal(audit(id),before);
  now=deadline;
  assert.ok(Date.parse(store.leaseExpiresAt(store.db.prepare('SELECT * FROM claims WHERE request_id=?').get(id)))>now);
  assert.throws(()=>store.transaction(()=>guard(store,id)),/TOMBSTONE/);
  assert.equal(tomb(id),undefined,'outer rollback removes attempted tombstone');
  assert.equal(audit(id),before,'retention does not invent native lifecycle or stop facts');
  assert.throws(()=>store.transaction(()=>guard(store,id)),/TOMBSTONE/);
  assert.throws(()=>guard(store,id),/TOMBSTONE/);
  assert.equal(tomb(id).native_status,'claimed');assert.equal(tomb(id).purge_pending,1);
  assert.throws(()=>store.note(id,'must not land'),/TOMBSTONE/);
  assert.throws(()=>store.cancelIfQueued(id),/TOMBSTONE/);
  assert.equal(store.ownerNotes(id).length,0);
  assert.equal(audit(id),before,'claim, payload, audit and revision retained');
  store.db.close();store=open();
  assert.throws(()=>guard(store,id),/TOMBSTONE/);
  const saved=JSON.stringify(tomb(id));
  assert.throws(()=>store.transaction(()=>{guard(store,id);submit(original);}),/TOMBSTONE/);
  assert.throws(()=>submit(payload(id,deadline+100000)),/TOMBSTONE/);
  assert.throws(()=>store.transaction(()=>define(store,id)),/TOMBSTONE/);
  assert.equal(JSON.stringify(tomb(id)),saved);assert.equal(audit(id),before);
  const missing='missing-policy';submit(payload(missing,now+1000));claim(missing);
  store.db.prepare('DELETE FROM job_retention_policy WHERE job=?').run(missing);
  assert.throws(()=>guard(store,missing),/retention_not_found/);
  assert.throws(()=>store.transaction(()=>expire(store,missing)),/retention_not_found/);
  // Real component API creates a deliberately mismatched registered policy,
  // modeling integration corruption without fake tables or patched Store methods.
  const wrong='wrong-policy';submit(payload(wrong,now+1000));claim(wrong);
  const row=store.db.prepare('SELECT owner_hash,target_worker FROM assignments WHERE request_id=?').get(wrong);
  store.db.prepare('DELETE FROM job_retention_policy WHERE job=?').run(wrong);
  const component=createJobRetention({db:store.db,clock:()=>now,authorize:()=>true,
    readState:()=>{throw new Error('not used');},fence:()=>false,purge:()=>false});
  store.transaction(()=>component.define({job:wrong,owner:row.owner_hash,worker:row.target_worker,retainUntil:now+2000}));
  assert.throws(()=>guard(store,wrong),/retention_conflict/);
  assert.throws(()=>store.transaction(()=>define(store,wrong)),/retention_conflict/);
  const terminal='terminal';submit(payload(terminal,now+100));const tc=claim(terminal);
  store.transaction(()=>define(store,terminal));
  store.finish(terminal,tc.claim_id,'completed','Finished',JSON.stringify({source:'source',policy:'policy'}),subject,null,'dot',{key:'finish',revision:store.protocolRevision(terminal),epoch:tc.epoch,args:{artifact_ids:[]}});
  const terminalAudit=audit(terminal);now+=100;
  assert.throws(()=>guard(store,terminal),/TOMBSTONE/);
  assert.equal(tomb(terminal).purge_pending,1);
  assert.equal(audit(terminal),terminalAudit);
  assert.equal(store.db.prepare('SELECT count(*) n FROM reports WHERE request_id=?').get(terminal).n,1);
  const legacy={...payload('legacy',now+100)};delete legacy.protocol;submit(legacy);
  assert.equal(guard(store,'legacy'),true);
  assert.equal(store.transaction(()=>define(store,'legacy')),null);
  assert.deepEqual(store.transaction(()=>expire(store,'legacy')),{deleted:false});
  assert.equal(tomb('legacy'),undefined);
  // M-170 (v3:495): maintenance tombstones an expired protocol job that nothing reads again, through the same transition
  // as a lazy read; a job inside its retention and a job whose policy conflicts are left as they are.
  const idle='idle-expired',young='idle-young';submit(payload(idle,now+100));submit(payload(young,now+100000));
  const idleAudit=audit(idle);now+=2000;
  assert.equal(tomb(idle),undefined,'nothing read the job');
  const swept=sweep(store);
  assert.deepEqual(swept.expired,[idle]);
  assert.deepEqual(swept.failed,[{job:wrong,reason:'retention_conflict'}],'a conflicting policy is reported, not tombstoned');
  assert.equal(tomb(idle).native_status,'queued');assert.equal(tomb(idle).purge_pending,1);
  assert.equal(tomb(young),undefined);
  assert.equal(audit(idle),idleAudit,'the sweep invents no lifecycle fact');
  assert.throws(()=>guard(store,idle),/TOMBSTONE/);
  // R-023: the conflicting job is reported once, not on every pass, and is not selected again.
  assert.deepEqual(sweep(store),{expired:[],failed:[],skipped:[]});
  // A due job the sweep cannot expire (no protocol binding) is recorded once as skipped and then left alone, and one
  // pass handles at most `limit` due jobs.
  const unbound='idle-unbound',first='idle-first',second='idle-second';
  submit(payload(unbound,now+100));submit(payload(first,now+200));submit(payload(second,now+300));now+=1000;
  const real=store.isProtocolJob;
  store.isProtocolJob=function(job){return job===unbound?false:real.apply(this,arguments);};
  try {
    assert.deepEqual(sweep(store,{limit:1}),{expired:[],failed:[],skipped:[unbound]});
    assert.equal(tomb(unbound),undefined);
    assert.deepEqual(sweep(store,{limit:1}),{expired:[first],failed:[],skipped:[]});
    assert.deepEqual(sweep(store),{expired:[second],failed:[],skipped:[]});
    assert.deepEqual(sweep(store),{expired:[],failed:[],skipped:[]});
  } finally {store.isProtocolJob=real;}
  assert.equal(tomb(unbound),undefined,'the skipped job is not tombstoned by the sweep');
  assert.deepEqual(sweep(store),{expired:[],failed:[],skipped:[]},'and is not selected again');
  // A failure whose skip record cannot be written is surfaced, not swallowed, and does not
  // starve later due jobs: with limit:1 the pass steps over the unrecordable head job.
  const head='skip-head',later='skip-later';
  submit(payload(head,now+100));submit(payload(later,now+200));now+=1000;
  store.db.prepare('UPDATE job_retention_policy SET worker=? WHERE job=?').run('other-worker',head);
  store.db.exec(`CREATE TRIGGER fail_skip_insert BEFORE INSERT ON protocol_retention_sweep_skips
    WHEN NEW.job='${head}' BEGIN SELECT RAISE(ABORT,'skip_insert_failed'); END`);
  try {
    const stepped=sweep(store,{limit:1});
    assert.deepEqual(stepped.expired,[later],'later due job expires despite the unrecordable head');
    assert.equal(stepped.failed.length,1);
    assert.equal(stepped.failed[0].job,head);
    assert.equal(stepped.failed[0].reason,'retention_conflict');
    assert.match(stepped.failed[0].skip_record_failed,/skip_insert_failed/,
      'the failed skip insert is surfaced on the failed entry');
    assert.equal(tomb(later).purge_pending,1);
  } finally {store.db.exec('DROP TRIGGER fail_skip_insert');}
  // Once the insert works again the head failure is recorded and reported once, as before.
  assert.deepEqual(sweep(store),{expired:[],failed:[{job:head,reason:'retention_conflict'}],skipped:[]});
  assert.deepEqual(sweep(store),{expired:[],failed:[],skipped:[]});
  assert.throws(()=>sweep(store,{limit:0}),/invalid_limit/);
  store.db.close();store=open();
  assert.deepEqual(sweep(store),{expired:[],failed:[],skipped:[]},'the disposition survives a restart');
  assert.deepEqual(sweep(store).expired,[]);
  console.log('PASS: native logical retention; native lookup/claim/submit guards and persistent policy');
} finally {store?.db.close();rmSync(dir,{recursive:true,force:true});}
