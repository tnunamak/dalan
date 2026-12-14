import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createW2InboxPositions,migrateW2InboxPositions } from '../src/w2-inbox-question.mjs';

test('two installations advance independent owner recovery positions', t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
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
