import test from 'node:test';
import assert from 'node:assert/strict';
import {parseWorkerRuns} from './worker-runs.mjs';

test('worker-reported exits are whole OS exit statuses, including shell signal statuses', () => {
  for (const exit_code of [0, 1, 128, 137, 255])
    assert.equal(parseWorkerRuns([{command:'example',exit_code}]).runs[0].exit_code,exit_code);
  for (const exit_code of [-1, 256, Number.MAX_SAFE_INTEGER, 1.5])
    assert.throws(()=>parseWorkerRuns([{command:'example',exit_code}]),/invalid runs: exit_code/);
});

test('malformed source-pin refusal names only its schema fields, never supplied values', () => {
  const pin={request_id:'synthetic-request',claim_id:'synthetic-claim',repository:'invented/repository',
    commit:'a'.repeat(40),tree:'b'.repeat(40),selector_sha256:'c'.repeat(64)};
  const {tree,...missingTree}=pin;
  const cases=[
    ['not-an-object-marker','source_pin must be an object'],
    [missingTree,'missing field(s): tree'],
    [{...pin,commit:'bad-commit-marker'},'invalid field(s): commit'],
    [{...pin,'unexpected-key-marker':'unexpected-value-marker'},'extra field(s)'],
    [{...pin,selector_sha256:null},'invalid field(s): selector_sha256'],
  ];
  for(const [source_pin,detail] of cases) {
    assert.throws(()=>parseWorkerRuns([
      {command:'first',exit_code:0},
      {command:'second',exit_code:1,source_pin}
    ]),error=>{
      assert.equal(error.code,'worker_pin_invalid_receipt');
      assert.ok(error.message.includes('worker run 2'));
      assert.ok(error.message.includes(detail));
      assert.ok(error.message.includes('request_id, claim_id, repository, commit, tree, selector_sha256'));
      assert.ok(error.message.includes('send the same finish again without it'));
      for(const marker of ['not-an-object-marker','bad-commit-marker','unexpected-key-marker','unexpected-value-marker','synthetic-request','synthetic-claim','invented/repository']) {
        assert.ok(!error.message.includes(marker));
      }
      return true;
    });
  }
});
