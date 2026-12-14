import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {createW2EffectFence,migrateW2EffectFence} from '../src/w2-effect-permit.mjs';

const data=Buffer.from('redacted offline owner fixture');
const sha256=createHash('sha256').update(data).digest('hex');
const bind={occurrence:'event-1',owner:'owner-one',root:'root-one',binding:'binder-1',generation:'incarnation-a',
  session:'fixture-session',stopGeneration:1,reference:'fixture-blob',route:'native',expiry:900_000,
  kind:'continuation',cost:2,size:data.length,sha256};

function scenario(t) {
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  migrateW2EffectFence(db);
  let now=0, qualifies=true, cap=2, blob=data, reads=0;
  const api=createW2EffectFence({db,clock:()=>now,
    authorize:x=>({qualified:qualifies&&x.owner===bind.owner&&x.generation===bind.generation&&x.session===bind.session&&
      x.stopGeneration===bind.stopGeneration,cap}),
    loadBytes:()=>{reads++;return blob;}});
  const accept=x=>{db.exec('BEGIN IMMEDIATE');try{const out=api.accept(x);db.exec('COMMIT');return out;}catch(e){db.exec('ROLLBACK');throw e;}};
  return {db,accept,start:api.startRead,setTime:x=>{now=x;},setQualification:x=>{qualifies=x;},setCap:x=>{cap=x;},
    setBlob:x=>{blob=x;},reads:()=>reads};
}

test('native and receiver contenders share one qualified permit',t=>{
  const s=scenario(t);
  assert.equal(s.accept({...bind,occurrence:'opaque-event',route:'opaque-native'}).reason,'opaque_native_follow_only');
  assert.equal(s.accept({...bind,occurrence:'opaque-event',route:'receiver'}).reason,'occurrence_already_bound');
  assert.equal(s.accept({...bind,generation:'old-fixture'}).state,'withheld');
  assert.equal(s.accept({...bind,stopGeneration:0}).state,'withheld');
  assert.equal(s.accept(bind).state,'accepted');
  assert.equal(s.accept({...bind,route:'receiver'}).reason,'occurrence_already_bound');
  assert.equal(s.accept(bind).replayed,true);
  assert.equal(s.db.prepare('SELECT count(*) n FROM w2_offline_effects').get().n,2);
  assert.equal(s.db.prepare('SELECT sum(used) AS n FROM w2_offline_effect_budget').get().n,bind.cost);
  s.setQualification(false);
  assert.equal(s.accept(bind).state,'withheld');
  assert.equal(s.accept({...bind,occurrence:'event-2'}).state,'withheld');
});

test('accepted turn rechecks live reference at actual start',t=>{
  const s=scenario(t), queued=s.accept(bind);
  assert.deepEqual(Object.keys(queued).sort(),['reference','replayed','sha256','size','state']);
  s.setQualification(false);
  assert.deepEqual(s.start(bind),{state:'withheld',reason:'reference_unavailable'});
  assert.equal(s.reads(),0);
  s.setQualification(true);
  assert.deepEqual(s.start({...bind,session:'later-session'}),{state:'withheld',reason:'reference_unavailable'});
  s.setBlob(Buffer.from('different'));
  assert.deepEqual(s.start(bind),{state:'withheld',reason:'reference_unavailable'});
  s.setBlob(data);
  assert.deepEqual(s.start(bind),{state:'ready',bytes:data});
});

test('continuation and attention budgets are independently finite',t=>{
  const s=scenario(t);
  s.setCap(0);
  assert.equal(s.accept(bind).reason,'budget_unavailable');
  s.setCap(2);
  assert.equal(s.accept(bind).state,'accepted');
  s.setCap(10);
  assert.equal(s.accept({...bind,occurrence:'event-2'}).reason,'budget_unavailable');
  assert.equal(s.accept({...bind,occurrence:'event-attention',kind:'attention'}).state,'accepted');
  s.setTime(20*60_000);
  assert.equal(s.start(bind).reason,'reference_unavailable');
  assert.equal(s.accept({...bind,route:'receiver'}).state,'withheld');
  assert.equal(s.reads(),0);
});
