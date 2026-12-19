import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Store } from '../src/store.mjs';
import { retainLifecycle } from '../src/lifecycle.mjs';
import { useStateCounts } from '../src/owner-use.mjs';

test('the first owner-use receipt survives rollup, response loss and reopening', () => {
  const dir=mkdtempSync(join(tmpdir(),'dalan-owner-use-rollup-')), db=join(dir,'store.db');
  const day=86400000, id='req_owner_use_rollup', revision='a'.repeat(40), receipt='example/fixture@use';
  let now=Date.parse('2026-12-01T00:00:00Z');
  const open=()=>new Store(db,{now:()=>now,random:()=>0.5,capacity:2});
  let s=open();
  try {
    s.submit({schema_version:1,request_id:id,brief:'rollup',inputs:[],expected_output:'one result',execution_scope:'read-only'},{mode:'none'},null,'owner');
    const c=s.claim(id,'dot','subject_a',6);
    s.finish(id,c.claim_id,'completed','done','original','subject_a');
    const report=s.get(id).report;
    const accepted=s.integrated(id,'recorded use',{revision,receipt});
    now+=2*day; assert.ok(retainLifecycle(s,1).rolled_up>0);
    assert.equal(s.db.prepare("SELECT count(*) n FROM lifecycle_events WHERE request_id=? AND type='integrated'").get(id).n,0);
    s.db.close(); s=null; s=open();
    const got=s.get(id), usage=got.use_states;
    assert.equal(got.report.receipt_id,report.receipt_id);
    assert.deepEqual(usage.used,{value:true,evidence:{revision,receipt,revision_known:true,actor:'fix-loop',at:accepted.integrated_at}});
    assert.equal(usage.verified.value,false); assert.equal(usage.landed.value,false); assert.equal(usage.fetched.value,false);
    assert.equal(useStateCounts(s.db,now).used,1);
    assert.equal(useStateCounts(s.db,now).used_revision_unknown,0);
    assert.deepEqual(s.integrated(id,null,{revision,receipt}),{...accepted,duplicate:true});
    assert.deepEqual(s.integrated(id,null,{revision,receipt:'different-reference@use'}),{...accepted,duplicate:true});
    assert.throws(()=>s.integrated(id,null,{revision:'b'.repeat(40),receipt}),/integrated_revision_conflict/);
    assert.equal(s.db.prepare('SELECT count(*) n FROM owner_use_receipts WHERE request_id=?').get(id).n,1);
  } finally {s?.db.close();rmSync(dir,{recursive:true,force:true});}
});
