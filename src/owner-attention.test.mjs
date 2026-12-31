import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { formatStatusSummary, formatStatusScreen } from './status-summary.mjs';
import { ownerAttention, bindOwnerAttention } from './owner-attention.mjs';
import { migrateW2Effects, createW2Effects } from './w2-effects.mjs';
import { migrateAgentMessages } from './agent-messages.mjs';
import { migrateAgentCalls, placeKey } from './agent-calls.mjs';

const ledgerFor=db=>{
  migrateW2Effects(db);
  const effects=createW2Effects({db,clock:()=>Date.now(),rootOf:id=>id,readyOf:()=>null,gates:{check:()=>null}});
  const transact=fn=>{db.exec('BEGIN IMMEDIATE');try{const r=fn();db.exec('COMMIT');return r;}catch(e){if(db.isTransaction)db.exec('ROLLBACK');throw e;}};
  return {effects,transact};
};
function fixture(t,threadId) {
  const db=new DatabaseSync(':memory:');
  db.exec('CREATE TABLE bridge_state(key TEXT PRIMARY KEY,value TEXT)');
  db.exec('CREATE TABLE messages(message_id TEXT)');migrateAgentMessages(db);migrateAgentCalls(db,0);
  const calls=[],logs=[];
  let reply={written:true}, paused=false, ahead=0, available=()=>true;
  const led=ledgerFor(db);
  const create=id=>(bindOwnerAttention(db,led.effects,id),ownerAttention({...led,db,where:id=>({state:db.prepare('SELECT state FROM agent_messages WHERE message_id=?').get(id).state==='delivered'?'handed_over':'waiting',reason:null}),admit:message=>db.prepare('INSERT INTO agent_message_places(message_id,place) VALUES(?,?)').run(message,id===null?null:placeKey({client:'t3',thread:id})),threadId:id,log:x=>logs.push(x),sanitize:(title,message)=>({title,message}),
    stamp:()=>new Date(Date.now()+ahead).toISOString(),available:()=>available(),paused:()=>paused,send:async args=>{calls.push(args);if(reply instanceof Error)throw reply;return reply;}}));
  t.after(()=>db.close());
  return {db,create,calls,logs,availability:fn=>{available=fn;},later:ms=>{ahead+=ms;},pause:value=>{paused=value;},route:create(threadId),reply:x=>{reply=x;}};
}
test('missing destination logs, stays unresolved, and never tries a fallback',async t=>{
  const h=fixture(t,null);
  assert.equal(await h.route.alert('Attention','fixture','test'),false);
  assert.equal(h.logs.length,1);assert.deepEqual(h.calls,[]);
  assert.equal(h.route.status().state,'unresolved');
  assert.equal((await h.route.notify('dot','fixture','key')).state,'waiting','the message waits in the inbox');
  assert.deepEqual(h.calls,[]);
});
test('a positive T3 receipt is distinct from a written message; one episode sends once',async t=>{
  const h=fixture(t,'lead-thread');
  h.reply({state:'accepted'});
  assert.equal(await h.route.alert('Attention','fixture','episode'),true);
  assert.equal(h.route.status().items[0].state,'accepted');
  assert.equal(await h.create('lead-thread').alert('Attention','fixture','episode'),true);
  assert.equal(h.calls.length,1);
  assert.deepEqual(h.calls[0],{threadId:'lead-thread',message:'Attention\nfixture',mode:'queue'});
  h.reply({written:true});
  assert.equal(await h.route.alert('Attention','again','episode-2'),true);
  assert.ok(h.route.status().items.some(x=>x.state==='written'));
});
test('refusals and missing receipts never become successful alerts or worker notifications',async t=>{
  const h=fixture(t,'lead-thread');
  h.reply({ok:false});
  assert.equal(await h.route.alert('Attention','fixture','episode'),false);
  assert.equal(h.route.status().state,'unresolved');
  h.reply(null);
  const first=await h.route.notify('dot','fixture','key');
  assert.equal(first.state,'waiting');
  h.reply({written:true});
  assert.deepEqual(await h.create('lead-thread').notify('dot','fixture','key'),first);await h.route.flushNotes();
  assert.equal(h.calls.length,2,'uncertain send does not fall back or retry without evidence');
  const sent=await h.route.notify('dot','fixture','new-key');
  assert.equal(sent.state,'handed_over');
  assert.deepEqual(await h.route.notify('dot','fixture','new-key'),sent);
  assert.equal(h.calls.length,3);
});

test('paused direct notices never dispatch or spend an attention reservation and remain retryable',async t=>{
  const h=fixture(t,'lead-thread');
  h.pause(true);
  assert.deepEqual(await h.route.alertResult('Attention','fixture','paused-alert'),{ok:false,disposition:'delivery_paused'});
  assert.equal((await h.route.notify('dot','fixture','paused-note')).state,'waiting');
  assert.equal(h.route.status().items.length,0);
  assert.equal(h.calls.length,0);
  h.pause(false);
  assert.equal(await h.route.alert('Attention','fixture','paused-alert'),true);
  await h.route.flushNotes();
  assert.equal((await h.route.notify('dot','fixture','paused-note')).state,'handed_over');
  h.pause(true);
  // Reading old receipts (including an exact notify replay) is not a new send.
  assert.equal(await h.route.alert('Attention','fixture','paused-alert'),true);
  assert.equal((await h.route.notify('dot','fixture','paused-note')).state,'handed_over');
  assert.equal(h.route.status().items.length,2);
  assert.equal(h.calls.length,2);
});
test('a pause at the last moment before a message goes out keeps it saved, and it goes out later',async t=>{
  const h=fixture(t,'lead-thread');
  let reads=0;
  h.availability(()=>{if(++reads===2) h.pause(true);return true;});
  assert.equal((await h.route.notify('dot','fixture','held-note')).state,'waiting');
  assert.ok(reads>=2);
  assert.equal(h.calls.length,0);
  h.pause(false);
  h.later(3600_000);await h.route.flushNotes();
  assert.equal((await h.route.notify('dot','fixture','held-note')).state,'handed_over');
  assert.equal(h.calls.length,1);
});

test('a pause detected at the last transport boundary settles as a definite non-send',async t=>{
  const h=fixture(t,'lead-thread');
  let reads=0;
  h.availability(()=>{if(++reads===2) h.pause(true);return true;});
  assert.deepEqual(await h.route.alertResult('Attention','fixture','late-pause'),{ok:false,disposition:'delivery_paused',notAccepted:true});
  assert.equal(h.calls.length,0);
  assert.deepEqual(h.route.status().items.map(x=>x.state),['unresolved']);
  h.pause(false);
  assert.equal(await h.route.alert('Attention','fixture','late-pause'),true);
  assert.equal(h.calls.length,1);
});

// A pure observation fixture: only persisted continuation/checkpoint facts,
// no Store claim, release, authority, transport, process or owner notification.
import * as ownerAlerts from './alerts.mjs';
import { migrateFinishContinuations } from './finish-continuation.mjs';
import { migrateWorkRecovery } from './work-recovery.mjs';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function notesAlertFixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'dalan-notes-alert-fixture-')), file=join(dir,'db');
  let db=new DatabaseSync(file);
  db.exec(`CREATE TABLE assignments(request_id TEXT PRIMARY KEY,status TEXT,cancelled_at TEXT,valid_until TEXT,payload TEXT,target_worker TEXT);
    CREATE TABLE claims(request_id TEXT PRIMARY KEY,claim_id TEXT,state TEXT);
    CREATE TABLE job_deletions(request_id TEXT PRIMARY KEY);
    CREATE TABLE artifacts(request_id TEXT,kind TEXT,origin_epoch INTEGER,sealed INTEGER,sha256 TEXT,size INTEGER);
    CREATE TABLE alert_cursors(name TEXT PRIMARY KEY,value INTEGER NOT NULL);
    CREATE TABLE alert_episodes(condition TEXT PRIMARY KEY,active INTEGER,started_at TEXT,last_change_at TEXT,attention_sent_at TEXT);
    INSERT INTO assignments(request_id,status,cancelled_at,valid_until,payload,target_worker) VALUES('fixture-notes-job','queued',NULL,NULL,'{"execution_scope":"implementation"}','dot')`);
  migrateFinishContinuations(db);migrateWorkRecovery(db);
  const calls=[], stamp=()=> '2026-12-01T00:10:00.000Z', id='fixture-notes-job';
  let accepted=true;
  const tick=async()=> {
    // On the unchanged base this alert pass has no such observer at all.
    await ownerAlerts.notesOnlyContinuationAlerts?.({db,stamp},async(title,text,key,options)=>{
      calls.push({title,text,key,options});return accepted;
    });
  };
  const step=(epoch,{refs=[],continued=1}={})=>{
    const saved=db.prepare('SELECT COALESCE(max(seq),0) n FROM work_checkpoints WHERE request_id=?').get(id).n;
    db.prepare("INSERT INTO finish_continuations(request_id,claim_id,epoch,worker,checkpoint_seq,saved_at,state,continued_with_checkpoint,report_json) VALUES(?,?,?,?,?,?,'continued',?,'{}')")
      .run(id,'fixture-claim-'+epoch,epoch,'fixture-worker',saved,stamp(),continued);
    db.prepare('INSERT INTO work_checkpoints(request_id,worker,epoch,operation,intent,summary,artifact_refs,accepted_at) VALUES(?,?,?,?,?,?,?,?)')
      .run(id,'fixture-worker',epoch,'fixture-step-'+epoch,'fixture-intent','PRIVATE FIXTURE NOTE '+epoch,JSON.stringify(refs),`2026-12-01T00:0${epoch}:00.000Z`);
  };
  const artifact=(epoch,kind,sha256,size=10)=>db.prepare('INSERT INTO artifacts VALUES(?,?,?,1,?,?)').run(id,kind,epoch,sha256,size);
  t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
  return {id,calls,step,artifact,tick,scope:v=>db.prepare("UPDATE assignments SET payload=json_object('execution_scope',?)").run(v),accept:v=>{accepted=v;},reopen:()=>{db.close();db=new DatabaseSync(file);}};
}

test('notes-only continuation alert observes three saved turns, reuses one exact owner-alert key and persists acceptance',async t=>{
  const f=notesAlertFixture(t);
  f.step(1);f.step(2);await f.tick();assert.equal(f.calls.length,0);
  f.step(3);f.accept(false);await f.tick();
  assert.equal(f.calls.length,1);
  assert.match(f.calls[0].text,/fixture-notes-job/);
  assert.match(f.calls[0].text,/3 continuation/);
  assert.match(f.calls[0].text,/2026-12-01T00:03:00.000Z/);
  assert.match(f.calls[0].text,/dalan get fixture-notes-job/);
  assert.doesNotMatch(f.calls[0].text,/PRIVATE FIXTURE NOTE/);
  assert.equal(f.calls[0].options.requestId,f.id);
  f.reopen();f.accept(true);await f.tick();
  assert.equal(f.calls.length,2);
  assert.equal(f.calls[1].key,f.calls[0].key);
  f.reopen();f.step(4);f.step(5);f.step(6);await f.tick();
  assert.equal(f.calls.length,2,'accepted once per job, even after restart');
});

test('notes-only continuation alert resets on newly sealed files or patches, not a repeated artifact or note',async t=>{
  const f=notesAlertFixture(t), file='a'.repeat(64), patch='b'.repeat(64);
  f.step(1);f.step(2);f.artifact(3,'upload',file);f.step(3,{refs:[{sha256:file,size:10}]});
  await f.tick();assert.equal(f.calls.length,0);
  f.step(4);f.artifact(5,'patch',patch);f.step(5);
  f.step(6);f.artifact(7,'patch',patch);f.step(7);
  f.reopen();await f.tick();assert.equal(f.calls.length,0);
  f.step(8);await f.tick();
  assert.equal(f.calls.length,1);
  assert.match(f.calls[0].text,/3 continuation/);
});

test('notes-only continuation alert starts again after a different continuation, not after a lapsed turn',async t=>{
  const f=notesAlertFixture(t);
  f.step(1);f.step(2);f.step(3,{continued:0});f.step(4);
  await f.tick();assert.equal(f.calls.length,0);
  f.step(6);await f.tick();assert.equal(f.calls.length,0);
  f.step(8);await f.tick();assert.equal(f.calls.length,1,'turns 5 and 7 saved nothing either');
  assert.match(f.calls[0].text,/3 continuation/);
});

test('notes-only continuation alert is not silenced by an old sealed file of unknown origin',async t=>{
  const f=notesAlertFixture(t);
  f.artifact(null,'upload','c'.repeat(64));f.artifact(1,'patch',null);
  f.step(1);f.step(2);f.step(3);await f.tick();
  assert.equal(f.calls.length,1);
});

test('notes-only continuation alert leaves a job that only reads alone: its notes are its progress',async t=>{
  const f=notesAlertFixture(t);
  f.scope('read-only');
  for(let epoch=1;epoch<=5;epoch++)f.step(epoch);
  await f.tick();assert.equal(f.calls.length,0);
  f.scope('implementation');await f.tick();assert.equal(f.calls.length,1);
});
test('an alert about a message asks for nothing any more once that message has arrived',async t=>{
  const h=fixture(t,'lead-thread');
  h.db.exec("CREATE TABLE notifications(id TEXT PRIMARY KEY,kind TEXT,state TEXT);CREATE TABLE held_followups(request_id TEXT PRIMARY KEY,state TEXT);INSERT INTO notifications VALUES('evt_1','blocker','pending')");
  h.reply(new Error('nobody answers'));
  await h.route.alert('Attention','fixture','alert:delivery_preparation_failed:evt_1:unavailable');
  const waits=h.route.status();
  assert.equal(waits.state,'unresolved');assert.notEqual(waits.recovery.state,'unknown');
  h.db.exec("UPDATE notifications SET state='delivered'");
  const over=h.route.status();
  assert.equal(over.state,'ready');assert.equal(over.reason,null);
  assert.equal(over.recovery.state,'unknown','there is no send left to look into');
  assert.equal(over.items.length,1,'the list still shows it');
});

test('a refused message about unread results is no alert that stays: the next try has another name',async t=>{
  const h=fixture(t,'lead-thread');
  for(const [name,state] of [['unread:1','rejected_before_accept'],['alert:fixture','rejected_before_accept']]) {
    h.reply({written:true}); await h.route.alert('Attention','fixture',name);
    h.db.prepare('UPDATE w2_effects SET state=? WHERE event_id=?').run(state,name);
    if(name==='unread:1') assert.notEqual(h.route.status().state,'unresolved');
  }
  assert.equal(h.route.status().state,'unresolved','a refused alert still stays');
});

test('a refused unread reminder has one warning after two days, cleared by a later accepted reminder',async t=>{
  const h=fixture(t,'lead-thread'), day=24*60*60*1000, now=Date.now();
  const row=async (id,at,state)=>{
    h.reply({written:true}); await h.route.alert('Attention','fixture',id);
    h.db.prepare('UPDATE w2_effects SET state=?,updated_ms=? WHERE event_id=?').run(state,at,id);
  };
  await row('unread:1',now-day,'rejected_before_accept');
  assert.equal(h.route.status().unread_reminder_stale,undefined);
  await row('unread:2',now-3*day,'rejected_before_accept');
  assert.equal(h.route.status().unread_reminder_stale.since,new Date(now-3*day).toISOString());
  for(const display of [formatStatusSummary,formatStatusScreen]) {
    const words=display({owner_attention:h.route.status()},{home:'/fixture',now});
    const lines=words.split('\n').filter(line=>line.includes('unread-result reminder was refused'));
    assert.equal(lines.length,1); assert.match(lines[0],/Check the worker-notes route.*status --all --json/);
  }
  assert.notEqual(h.route.status().state,'unresolved');
  await row('unread:3',now-day/2,'host_accepted');
  assert.equal(h.route.status().unread_reminder_stale,undefined);
});

// The route used by the daily unread note is tested with the same in-memory wire.
test('unread route distinguishes a refusal from a lost answer and keeps the latter on restart',async t=>{
  const h=fixture(t,'lead-thread'), route=h.route.unreadRoute;
  h.pause(true);assert.equal(route.ready(),false);
  assert.equal(h.calls.length,0);
  h.pause(false);assert.equal(route.ready(),true);
  h.reply({state:'refused'});
  assert.equal(await route.tell('unread:100','practice unread note'),'stored');
  assert.equal(h.calls.length,1);
  h.reply(null);
  assert.equal(await route.tell('unread:200','practice unread note'),'uncertain');
  assert.equal(h.calls.length,2);
  const restarted=h.create('lead-thread').unreadRoute;
  assert.equal(restarted.state('unread:200'),'uncertain');
  h.reply({written:true});
  assert.equal(await restarted.tell('unread:200','practice unread note'),'uncertain');
  assert.equal(h.calls.length,2,'no new send after a lost reply');
});
