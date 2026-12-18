import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { migrateW2ReturnJournal } from '../src/w2-return-journal.mjs';
import { createW2InboxPositions,migrateW2InboxPositions } from '../src/w2-inbox-question.mjs';

const allowFixtureTamper=db=>db.exec(`DROP TRIGGER IF EXISTS w2_return_binding_no_update;DROP TRIGGER IF EXISTS w2_return_binding_no_direct_delete;
  DROP TRIGGER IF EXISTS w2_return_terminal_no_update;DROP TRIGGER IF EXISTS w2_return_terminal_no_direct_delete;`); // fixtures that simulate a damaged or restored journal

test('two installations advance independent owner recovery positions', t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  db.exec('CREATE TABLE assignments(request_id TEXT PRIMARY KEY, owner_hash TEXT)');
  migrateW2ReturnJournal(db);
  migrateW2InboxPositions(db);
  const scope=(owner,installation,filter='notice')=>({owner,installation,stream:'fixture-stream',filter});
  const first=scope('owner-a','installation-1'),second=scope('owner-a','installation-2'),other=scope('owner-b','installation-1');
  const events={
    'owner-a':[
      {sequence:1,kind:'progress',eventId:'e_1'},
      {sequence:2,kind:'notice',eventId:'e_2'},
      {sequence:3,kind:'notice',eventId:'e_3'}],
    'owner-b':[{sequence:8,kind:'notice',eventId:'e_8'}]
  };
  let enabled=true;
  const api=createW2InboxPositions({db,authorize:s=>enabled&&['owner-a','owner-b'].includes(s.owner),
    readRows:(s,{after,limit})=>events[s.owner].filter(e=>e.sequence>after).slice(0,limit)});
  const tx=fn=>{db.exec('BEGIN IMMEDIATE');try{const out=fn();db.exec('COMMIT');return out;}catch(error){db.exec('ROLLBACK');throw error;}};
  const empty=api.read(first,{limit:1});
  assert.deepEqual(empty.events,[]);
  assert.equal(empty.through,1);
  assert.equal(empty.hasMore,true);
  assert.equal(db.prepare('SELECT count(*) n FROM w2_inbox_positions').get().n,0);
  assert.throws(()=>tx(()=>api.acknowledge(second,empty)),/w2_inbox_snapshot_changed/u);
  assert.throws(()=>tx(()=>{api.acknowledge(first,empty);throw new Error('interrupted commit');}),/interrupted commit/u);
  assert.equal(api.read(first).position,0);
  assert.equal(tx(()=>api.acknowledge(first,empty)).position,1);
  assert.equal(tx(()=>api.acknowledge(first,empty)).replayed,true);
  assert.equal(api.read(second).position,0);
  assert.equal(api.read(other).position,0);
  assert.equal(api.read(scope('owner-a','installation-1','progress')).position,0);
  const onBoundary=api.read(first,{limit:1});
  events['owner-a'].push({sequence:4,kind:'notice',eventId:'e_4'});
  assert.equal(tx(()=>api.acknowledge(first,onBoundary)).position,2);
  assert.equal(api.read(first).through,4);
  const formerlySeen=api.read(other);
  enabled=false;
  assert.throws(()=>tx(()=>api.acknowledge(other,formerlySeen)),/w2_inbox_not_authorized/u);
  enabled=true;
  events['owner-a'][2].kind='not valid';
  assert.throws(()=>api.read(first),/w2_inbox_bad_source/u);
  assert.equal(tx(()=>api.acknowledge(other,formerlySeen)).position,8);
});


test('W2 cursor replay binds the entire acknowledged tuple without re-reading or advancing history',t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  db.exec('CREATE TABLE assignments(request_id TEXT PRIMARY KEY, owner_hash TEXT)');
  migrateW2ReturnJournal(db);
  migrateW2InboxPositions(db);
  const scope={owner:'owner-fixture',installation:'installation-fixture',stream:'cursor-fixture'};
  const events=[
    {sequence:1,kind:'notice',eventId:'metadata_1'},
    {sequence:2,kind:'notice',eventId:'metadata_2'}
  ];
  let reads=0;
  const open=()=>createW2InboxPositions({db,authorize:s=>s===scope,readRows:(_,{after,limit})=>{
    reads++;
    return events.filter(e=>e.sequence>after).slice(0,limit);
  }});
  let api=open();
  const tx=fn=>{db.exec('BEGIN IMMEDIATE');try{const result=fn();db.exec('COMMIT');return result;}catch(error){db.exec('ROLLBACK');throw error;}};
  const acknowledge=page=>tx(()=>api.acknowledge(scope,page));
  const stored=()=>db.prepare('SELECT after_seq,last_witness FROM w2_inbox_positions').get();
  const evidence=api.read(scope,{limit:1});
  assert.deepEqual(acknowledge(evidence),{position:1,replayed:false});
  const committed=stored();
  assert.throws(()=>acknowledge({...evidence,limit:2}),/w2_inbox_position_changed/u);
  assert.throws(()=>acknowledge({...evidence,position:1}),/w2_inbox_snapshot_changed/u);
  assert.throws(()=>acknowledge({...evidence,limit:0}),/w2_inbox_invalid_limit/u);
  assert.deepEqual(stored(),committed,'different metadata never advances or rewrites the committed position');
  events.shift(); // The previously acknowledged fixture row has already been pruned.
  api=open();
  const beforeReplay=reads;
  assert.deepEqual(acknowledge(evidence),{position:1,replayed:true});
  assert.equal(reads,beforeReplay,'an exact committed receipt remains read-free after wrapper reconstruction');
  assert.deepEqual(stored(),committed);
  assert.deepEqual(acknowledge(api.read(scope,{limit:1})),{position:2,replayed:false});
  const unchanged=api.read(scope,{limit:1});
  assert.equal(unchanged.position,unchanged.through);
  assert.deepEqual(acknowledge(unchanged),{position:2,replayed:false});
  events.push({sequence:3,kind:'notice',eventId:'metadata_3'});
  api=open();
  const beforeUnchangedReplay=reads;
  assert.deepEqual(acknowledge(unchanged),{position:2,replayed:true});
  assert.equal(reads,beforeUnchangedReplay,'a retry of the no-move acknowledgement does not scan new events');
});

test('a bare legacy W2 cursor witness preserves position without claiming exact echo verification',t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  db.exec('CREATE TABLE assignments(request_id TEXT PRIMARY KEY, owner_hash TEXT)');
  migrateW2ReturnJournal(db);
  migrateW2InboxPositions(db);
  const scope={owner:'legacy-fixture',installation:'install-fixture',stream:'legacy-cursor-fixture'};
  const metadata=[
    {sequence:1,kind:'notice',eventId:'legacy_1'},
    {sequence:2,kind:'notice',eventId:'legacy_2'}
  ];
  const api=createW2InboxPositions({db,authorize:s=>s===scope,
    readRows:(_,{after,limit})=>metadata.filter(e=>e.sequence>after).slice(0,limit)});
  const tx=fn=>{db.exec('BEGIN IMMEDIATE');try{const result=fn();db.exec('COMMIT');return result;}catch(error){db.exec('ROLLBACK');throw error;}};
  const prior=api.read(scope,{limit:1});
  db.prepare("INSERT INTO w2_inbox_positions(owner_ref,installation_ref,stream_ref,filter,after_seq,last_witness) VALUES(?,?,?,'*',?,?)")
    .run(scope.owner,scope.installation,scope.stream,1,prior.witness);
  const stored=()=>db.prepare('SELECT after_seq,last_witness FROM w2_inbox_positions').get();
  assert.throws(()=>tx(()=>api.acknowledge(scope,prior)),/w2_inbox_replay_requires_fresh_read/u);
  assert.deepEqual({...stored()},{after_seq:1,last_witness:prior.witness});
  // Only a fresh, independently checked receipt for the next page can advance this old checkpoint.
  const fresh=api.read(scope,{limit:1});
  assert.equal(fresh.position,1);
  assert.equal(fresh.through,2);
  assert.deepEqual(tx(()=>api.acknowledge(scope,fresh)),{position:2,replayed:false});
  assert.deepEqual(tx(()=>api.acknowledge(scope,fresh)),{position:2,replayed:true});
  assert.equal(stored().after_seq,2);
});

test('native W2 recovery pages survive reopen without acknowledging another installation or arming delivery', async t=>{
  const {mkdtempSync,rmSync}=await import('node:fs');
  const {tmpdir}=await import('node:os');
  const {join}=await import('node:path');
  const {Store}=await import('../src/store.mjs');
  const root=mkdtempSync(join(tmpdir(),'w2-inbox-positions-fixture-'));
  const clock=()=>Date.UTC(2034,0,1);
  const open=()=>new Store(join(root,'store.sqlite'),{now:clock});
  let store=open();
  t.after(()=>{store?.db.close();rmSync(root,{recursive:true,force:true});});
  function reopen() {store.db.close();store=open();}

  // Exercise the additive migration for an already-current database before native positions existed.
  store.db.exec('DROP TABLE IF EXISTS w2_inbox_positions');
  reopen();
  assert.equal(typeof store.readW2InboxPage,'function','native W2 Store recovery must be wired');
  assert.equal(store.db.prepare("SELECT count(*) n FROM pragma_table_info('w2_inbox_positions') WHERE name='request_id'").get().n,1);
  const owner='owner-a-fixture', other='owner-b-fixture', job='w2-inbox-job-a', next='w2-inbox-job-b', legacy='w2-inbox-legacy';
  function submit(id,token,w2=true) {
    const payload={schema_version:1,request_id:id,inputs:[],brief:'Fictional recovery page',
      execution_scope:'read-only',expected_output:'fixture only'};
    const args=[payload,{mode:'none'},null,token,false,null,'normal',null,payload,null,'dot','worker'];
    args[15]='fixture-submit';
    if(w2)args[27]={kind:'owner-report',seconds:60,minimum_seconds:60};
    store.submit(...args);
  }
  submit(job,owner);submit(next,other);submit(legacy,owner,false);
  // Every admission now seals a return record; a job admitted before that is a fixture with its binding removed.
  store.db.exec('DROP TRIGGER IF EXISTS w2_return_binding_no_direct_delete');store.db.prepare('DELETE FROM w2_return_binding WHERE request_id=?').run(legacy);

  const first={installation:'install-1',harness:'fixture-harness',kind:'result_accepted'};
  const second={...first,installation:'install-2'}, otherHarness={...first,harness:'second-harness'};
  const all={installation:first.installation,harness:first.harness};
  const utc=new Date(clock()).toISOString();
  const event=kind=>store.db.prepare(`INSERT INTO continuing_events(request_id,kind,at,source)
    VALUES(?,?,?,'inert-fixture')`).run(job,kind,utc).lastInsertRowid;
  event('unknown-detached-v0');
  const seal=event('accepted'); // Existing owner projection maps this to result_accepted.
  const notifications=()=>store.db.prepare('SELECT count(*) n FROM notifications').get().n;
  const positions=()=>store.db.prepare('SELECT count(*) n FROM w2_inbox_positions').get().n;
  const before=notifications();
  const read=(binding=first,limit=1)=>store.readW2InboxPage(job,owner,binding,{limit});
  const ack=(page,binding=first)=>store.acknowledgeW2InboxPage(job,owner,binding,page);
  assert.throws(()=>store.readW2InboxPage(job,other,first),/invalid owner capability/u);
  assert.throws(()=>store.readW2InboxPage(legacy,owner,first),/w2_inbox_unavailable/u);
  assert.throws(()=>store.readW2InboxPage(job,owner,{...first,harness:''}),/w2_inbox_invalid_binding/u);
  for(const malformed of [null, [], {...first, extra:'fixture'}]) {
    assert.throws(()=>store.readW2InboxPage(job,other,malformed),/invalid owner capability/u);
    assert.throws(()=>store.readW2InboxPage(job,owner,malformed),/w2_inbox_invalid_binding/u);
    assert.throws(()=>store.acknowledgeW2InboxPage(job,owner,malformed,{}),/w2_inbox_invalid_binding/u);
  }
  for(const malformed of [null, [], {limit:1, offset:9}])
    assert.throws(()=>store.readW2InboxPage(job,owner,first,malformed),/w2_inbox_invalid_options/u);
  assert.throws(()=>store.readW2InboxPage(job,owner,first,{limit:0}),/w2_inbox_invalid_limit/u);
  assert.equal(store.continuingEvents(job,owner,{after:0}).events.some(x=>x.kind==='result_accepted'),true);
  assert.equal(positions(),0,'read-only owner display and page preparation make no position');
  const filtered=read();
  assert.deepEqual(filtered.events,[]);
  assert.equal(filtered.hasMore,true);
  assert.equal(read(all,12).events.some(x=>x.kind==='unknown'),false);
  for(const position of [second,otherHarness,all])assert.throws(()=>ack(filtered,position),/w2_inbox_snapshot_changed/u);
  assert.throws(()=>store.acknowledgeW2InboxPage(next,other,first,filtered),/w2_inbox_snapshot_changed/u);
  assert.throws(()=>store.inTransaction(()=>{ack(filtered);throw new Error('cut before commit');}),/cut before commit/u);
  assert.equal(positions(),0);

  assert.equal(ack(filtered).position,filtered.through);
  const poison=read();
  assert.deepEqual(poison.events,[]);
  assert.equal(ack(poison).position,poison.through);
  const boundary=read();
  assert.deepEqual(boundary.events.map(x=>[x.sequence,x.kind]),[[Number(seal),'result_accepted']]);
  event('progress');
  assert.equal(ack(boundary).position,boundary.through);
  reopen();
  assert.equal(read().position,boundary.through);
  assert.equal(ack(boundary).replayed,true);
  assert.equal(read(second).position,0);
  assert.equal(read(otherHarness).position,0);
  assert.equal(read(all).position,0);
  assert.equal(store.readW2InboxPage(next,other,first).position,0);
  assert.equal(notifications(),before,'reading and acknowledging an inbox page must not queue a delivery');
  allowFixtureTamper(store.db);
  store.db.prepare('DELETE FROM w2_return_binding WHERE request_id=?').run(job);
  assert.equal(positions(),0,'cursor metadata is removed with its original W2 binding');
  assert.throws(()=>read(),/w2_inbox_unavailable/u);
});

test('settled carryovers and newly offered events share one page', t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  db.exec('CREATE TABLE assignments(request_id TEXT PRIMARY KEY, owner_hash TEXT)');
  migrateW2ReturnJournal(db);
  migrateW2InboxPositions(db);
  const scope={owner:'owner-a',installation:'installation-1',stream:'fixture-stream'};
  const event=sequence=>({sequence,kind:'notice',eventId:'e_'+sequence});
  let events=[{...event(1),visible:false,held:'verification_pending'}];
  const api=createW2InboxPositions({db,authorize:s=>s===scope,
    readRows:(_,{after,limit})=>events.filter(e=>e.sequence>after).slice(0,limit),
    recheck:(_,{sequence})=>events.find(e=>e.sequence===sequence)});
  const ack=page=>{
    db.exec('BEGIN');
    try { api.acknowledge(scope,page);db.exec('COMMIT'); }
    catch(error) { db.exec('ROLLBACK');throw error; }
  };
  ack(api.read(scope,{limit:1}));
  events=[event(1),event(2)];
  const carry=api.read(scope,{limit:1});
  assert.deepEqual(carry.events.map(e=>e.sequence),[1]);
  assert.equal(carry.through,1);
  assert.equal(carry.hasMore,true);
  ack(carry);
  const fresh=api.read(scope,{limit:1});
  assert.deepEqual(fresh.events.map(e=>e.sequence),[2]);
  assert.equal(fresh.through,2);
});
