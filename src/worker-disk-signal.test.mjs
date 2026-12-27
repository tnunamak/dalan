import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {cannotRunCommands} from './worker-commands.mjs';
const now=Date.parse('2026-12-26T12:00:00Z');
const iso=ms=>new Date(now+ms).toISOString();
function fixture(t){const db=new DatabaseSync(':memory:');t.after(()=>db.close());db.exec(`CREATE TABLE progress(request_id,worker,note,created_at);CREATE TABLE reports(request_id,worker,outcome,summary,result,created_at,claim_id);CREATE TABLE worker_runs(request_id,claim_id);`);return db;}
test('a worker disk signal is exact, scoped, expiring, resets only on a newer measurement',t=>{
 const db=fixture(t),note=(worker,body,ts)=>db.prepare('INSERT INTO progress VALUES(?,?,?,?)').run('p',worker,body,iso(ts)),report=(worker,body,ts)=>db.prepare('INSERT INTO reports VALUES(?,?,?,?,?,?,?)').run('r',worker,'completed','summary',body,iso(ts),'c');
 note('dot','Free disk: 300 MB',-20000);assert.equal(cannotRunCommands(db,'dot',now).free_gb,.3);assert.equal(cannotRunCommands(db,'muse',now),null);
 note('dot','> Free disk: 9 GB\n```\nFree disk: 9 GB\n```',-10000);assert.equal(cannotRunCommands(db,'dot',now).free_gb,.3);
 report('dot','Done.\nFree disk: 3 GB',-5000);assert.equal(cannotRunCommands(db,'dot',now),null);
 report('dot','Free disk: 2.9 GB',-1000);assert.equal(cannotRunCommands(db,'dot',now).free_gb,2.9);
 assert.equal(cannotRunCommands(db,'dot',now+3600000),null);
});

import {Store} from './store.mjs';
import {withConsumer} from './test-support/fixture-consumer.mjs';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
test('low disk blocks only new implementation grants, including ready list and handoff selection',t=>{
  const dir=mkdtempSync(join(tmpdir(),'low-disk-'));let clock=now;
  const store=new Store(join(dir,'fixture.db'),{now:()=>clock});t.after(()=>{store.db.close();rmSync(dir,{recursive:true,force:true});});
  const submit=(id,scope)=>store.submit(...withConsumer(Store,[{schema_version:1,request_id:id,brief:'fixture',inputs:[],expected_output:'fixture',execution_scope:scope},{mode:'none'},null,'owner'],'owner-digest'));
  submit('held','implementation');const held=store.claim('held','worker','subject',5,null,'dot','same');
  submit('build','implementation');submit('reading','read-only');
  store.db.prepare('INSERT INTO progress(request_id,note,created_at,worker) VALUES(?,?,?,?)').run('held','Free disk: 0.3 GB',iso(0),'dot');
  assert.equal(store.get('held').status,'claimed');assert.equal(store.claim('held','worker','subject',5,null,'dot','same').claim_id,held.claim_id);
  const ids=store.listPending('dot',{assignmentsOnly:true}).map(x=>x.request_id);assert.ok(ids.includes('reading'));assert.ok(!ids.includes('build'));
  assert.equal(store.signalPendingCount('dot'),1);
  assert.ok(store.nextQueued(3,null,'dot').next_queued.every(x=>x.request_id!=='build'));
  assert.match(store.get('build').dalan_notice,/has 0.3 GB of free disk/);
  assert.throws(()=>store.claim('build','worker','subject',5,null,'dot','new'),/has 0.3 GB of free disk/);
  const r=store.claim('reading','worker','subject',5,null,'dot','read');assert.ok(r.claim_id);
  clock+=1000;store.db.prepare('INSERT INTO progress(request_id,note,created_at,worker) VALUES(?,?,?,?)').run('held','Free disk: 3 GB',iso(1000),'dot');
  assert.equal(store.get('build').dalan_notice,undefined);
  assert.ok(store.claim('build','worker','subject',5,null,'dot','new').claim_id);
});

import {cannotRunWarning} from './worker-commands.mjs';
import {formatStatusSummary} from './status-summary.mjs';
test('low disk suppresses new build wake events and batch grants, not reads; sender and status explain it',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'low-disk-batch-'));let clock=now;
  const store=new Store(join(dir,'fixture.db'),{now:()=>clock,w1QualifiedReservationWidth:8});t.after(()=>{store.db.close();rmSync(dir,{recursive:true,force:true});});
  const submit=(id,scope)=>store.submit(...withConsumer(Store,[{schema_version:1,request_id:id,brief:'fixture',inputs:[],expected_output:'fixture',execution_scope:scope},{mode:'none'},null,'owner'],'owner-digest'));
  submit('note-job','read-only');const held=store.claim('note-job','batch-fixture','local-principal',8,null,'dot','hold');
  store.progress('note-job',held.claim_id,'Free disk: 300 MB','local-principal',false,'dot');
  submit('build-first','implementation');submit('reading-next','read-only');
  const fake=id=>({kind:'event',wake_kind:'rewake',request_id:id,body:JSON.stringify({data:{request_id:id}})});
  assert.equal(store.workerWakeSourceReady(fake('build-first')),false);
  assert.equal(store.workerWakeSourceReady(fake('reading-next')),true);
  const sub=store.subscribe('disk-fixture','https://example.invalid/fixture','fixture',iso(3600000),'local-principal','dot');
  const row=store.db.prepare('SELECT * FROM subscriptions WHERE id=?').get('disk-fixture');
  const buildWake=store.queueEvent('build-first',row),readingWake=store.queueEvent('reading-next',row);
  const due=()=>store.due().map(wake=>wake.id);
  assert.ok(buildWake);
  assert.ok(due().includes(readingWake));assert.ok(!due().includes(buildWake),'the wake of a build waits while the disk is low');
  const args={next:2,available:2,worker:'dot',subject:'local-principal',claimant:'batch-fixture',connectionId:null,acquisitionId:'disk-batch',leaseMs:60_000};
  const batch=await store.claimBatch(args,(id,aid,mode)=>store.claim(id,args.claimant,args.subject,8,null,args.worker,aid,args.leaseMs,undefined,args.connectionId,mode));
  assert.deepEqual(batch.claims.map(c=>c.request_id),['reading-next']);
  assert.match(cannotRunWarning('dot',store.cannotRunCommands('dot')),/has 0.3 GB of free disk; build jobs wait or go to another worker/);
  assert.match(formatStatusSummary(store.status()),/has 0.3 GB of free disk/);
  assert.equal(store.get('build-first').status,'queued');
  clock+=60*60_000+1;
  assert.ok(due().includes(buildWake),'the wake goes out when the measurement is an hour old');
  clock=now+1000;
  assert.ok(!due().includes(buildWake));
  store.progress('note-job',held.claim_id,'Free disk: 12 GB','local-principal',false,'dot');
  assert.ok(due().includes(buildWake),'the wake goes out when the worker has room again');
});

test('a report that a command found no space left still counts beside a low disk line',t=>{
  const db=fixture(t);
  db.prepare('INSERT INTO reports VALUES(?,?,?,?,?,?,?)').run('r','dot','blocked','reason: tests_not_runnable, no space left on device','ENOSPC: no space left on device\nFree disk: 0.2 GB',iso(-1000),'c');
  assert.deepEqual(cannotRunCommands(db,'dot',now),{at:iso(-1000),reason:'no space left'});
});

test('a disk signal after batch planning gives the same refusal and next step as a direct claim',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'low-disk-race-'));let clock=now;
  const store=new Store(join(dir,'fixture.db'),{now:()=>clock,w1QualifiedReservationWidth:8});t.after(()=>{store.db.close();rmSync(dir,{recursive:true,force:true});});
  const submit=(id,scope)=>store.submit(...withConsumer(Store,[{schema_version:1,request_id:id,brief:'fixture',inputs:[],expected_output:'fixture',execution_scope:scope},{mode:'none'},null,'owner'],'owner-digest'));
  submit('disk-race-held','read-only');const held=store.claim('disk-race-held','batch-fixture','local-principal',8,null,'dot','hold');
  submit('disk-race-build','implementation');
  const args={next:1,available:1,worker:'dot',subject:'local-principal',claimant:'batch-fixture',connectionId:null,acquisitionId:'disk-race-batch',leaseMs:60_000};
  let directError;
  const batch=await store.claimBatch(args,(id,aid,mode)=>{
    clock+=1000;
    store.progress('disk-race-held',held.claim_id,'Free disk: 0.5 GB','local-principal',false,'dot');
    try {return store.claim(id,args.claimant,args.subject,8,null,args.worker,aid,args.leaseMs,undefined,args.connectionId,mode);}
    catch(error){directError=error;throw error;}
  });
  assert.equal(directError.code,'worker_low_disk');
  const [slot]=batch.acquisition_receipt.slots;
  assert.equal(slot.status,'not_granted');
  assert.equal(slot.reason,directError.code);
  assert.equal(slot.message,directError.message);
  assert.deepEqual((await store.claimBatch(args,()=>assert.fail('sealed batch replays, not grants'))).acquisition_receipt,batch.acquisition_receipt);
});
