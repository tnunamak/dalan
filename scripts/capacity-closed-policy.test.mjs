import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readLimitsPolicy } from '../src/limits.mjs';
import { loadCapacity } from '../src/projects.mjs';

test('standalone capacity checks use the serving limits field grammar and retain legacy capacity bounds',t=>{
  const home=mkdtempSync(join(tmpdir(),'capacity-policy-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const file=join(home,'limits.json');
  const write=value=>writeFileSync(file,JSON.stringify(value),{mode:0o600});
  assert.equal(loadCapacity(file),1);
  write({max_claimed_outer_assigments:5});
  assert.throws(()=>readLimitsPolicy(file),{code:'LIMITS_POLICY_INVALID'});
  assert.throws(()=>loadCapacity(file),{code:'LIMITS_POLICY_INVALID'});
  write({stale_claim_ms:120000});
  assert.equal(loadCapacity(file),1);
  for(const max of [1,10]) {
    // Without a known profile, standalone config checks must not guess membership.
    write({max_claimed_outer_assignments:max,worker_max_claims:{fixture:0}});
    assert.equal(loadCapacity(file),max);
  }
  for(const max of [0,11,1.5,'2']) {
    write({max_claimed_outer_assignments:max});
    assert.throws(()=>loadCapacity(file),/invalid max_claimed_outer_assignments/);
  }
});
