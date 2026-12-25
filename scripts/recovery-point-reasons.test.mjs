import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createRecoveryPointGate,backupCheckReason} from '../src/service-recovery-point.mjs';
import {formatStatusSummary} from '../src/status-summary.mjs';

test('backup reasons and timestamps are printed without changing verification state',()=>{
  const now=Date.parse('2026-12-25T12:00:00Z');
  const render=point=>formatStatusSummary({recovery_point:point},{now});
  const verified={state:'verified',verified_at:'2026-12-17T12:00:00Z',enforced:false};
  assert.match(render(verified),/verified at 2026-12-17T12:00:00.000Z \(checked 8 days ago\)/);
  assert.equal(verified.state,'verified');
  assert.doesNotMatch(render({...verified,verified_at:'2026-12-24T12:00:00Z'}),/checked .* days ago/);
  for(const [code,expected] of [
    ['restore_artifact_unverified','contents could not be verified'],
    ['restore_config_unverified','settings could not be verified'],
    ['restore_check_timeout','time limit'],
    ['restore_check_failed','did not complete successfully'],
    ['recovery_backup_changed','backup changed'],
    ['recovery_witness_changed','verification evidence changed'],
    ['recovery_serving_state_changed','state changed'],
    ['restore_fixture_unknown','unknown (restore_fixture_unknown)'],
  ]) {
    const rendered=render({state:'held',enforced:false,reason:backupCheckReason(code)});
    assert.ok(rendered.includes(expected),rendered);
  }
});

test('deferred backup check reports waiting time without running a check',()=>{
  const timers=[];
  const gate=createRecoveryPointGate({dbFile:'fixture'},{
    required:true,enforced:false,canCheck:()=>false,
    check:()=>assert.fail('deferred check must not run'),
    schedule:(fn,ms)=>timers.push({fn,ms}),
  });
  assert.equal(gate.attempt(),null);
  const point=gate.status();
  assert.equal(point.wait_reason,'check_deferred');
  assert.ok(Number.isFinite(Date.parse(point.waiting_since)));
  assert.ok(formatStatusSummary({recovery_point:point}).includes(point.waiting_since));
  assert.equal(gate.blocked(),false);
  assert.equal(timers[0].ms,30000);
});
