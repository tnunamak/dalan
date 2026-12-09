// The integrated candidate runner is supplied by the owner. This file never
// starts the user's service manager or substitutes a fake admission as proof.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import test from 'node:test';

const runner = process.env.DALAN_ACTIVATION_CANDIDATE_RUNNER;
const preDecision = new Set(['intent','stop-accepted','stop-receipt','candidate-ready','step-19-before-decision','restore-files','old-health-before-admission','manager-restart-before-decision']);
const cuts = [...preDecision,'decision','step-20-after-decision','candidate-admission','manager-restart-after-decision'];

test('private-manager activation crash cuts', {
  skip: runner ? false : 'integrated candidate runner missing; no product admission proof'
}, () => {
  assert.ok(isAbsolute(runner),'explicit absolute runner path required');
  for (const cut of cuts) {
    const scratch=mkdtempSync(join(tmpdir(),'dalan-activation-cuts-'));
    try {
      const run=spawnSync(runner,[cut,scratch],{cwd:scratch,timeout:120_000,encoding:'utf8',
        env:{PATH:process.env.PATH,HOME:scratch,XDG_CONFIG_HOME:join(scratch,'config'),XDG_RUNTIME_DIR:join(scratch,'runtime')}});
      if(run.error)throw run.error;
      assert.equal(run.status,0,run.stderr);
      const observed=JSON.parse(run.stdout);
      assert.equal(observed.cut,cut);
      assert.equal(observed.manager,'private-user-systemd');
      assert.ok(observed.elapsed_ms>=0 && observed.elapsed_ms<=120_000);
      if(preDecision.has(cut)){
        assert.equal(observed.admission?.generation,'OLD');
        assert.equal(observed.admission?.route,'/submit-preview');
        assert.equal(observed.admission?.verdict,'admissible');
        assert.equal(observed.admission?.stored,false);
      }else assert.equal(observed.durable_generation,'NEW');
      assert.equal(observed.stale_commit_accepted,false);
      assert.equal(observed.acknowledged_state_lost,false);
    } finally { rmSync(scratch,{recursive:true,force:true}); }
  }
});
