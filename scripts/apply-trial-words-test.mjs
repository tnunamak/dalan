import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

test('apply advice uses the trial command without changing non-trial or JSON advice', () => {
  const cliSource = readFileSync(new URL('../bin/dot-worker.mjs', import.meta.url), 'utf8');
  const apply = cliSource.slice(cliSource.indexOf("    case 'apply': {"), cliSource.indexOf("    case 'integrate':"));
  // Match the local command selector, not the real bridge or any apply effect.
  const selector = /const applyCli=([^;]+);/.exec(apply)?.[1];
  assert.ok(selector, 'an apply-specific, trial-aware display command is missing');
  const name = (json, trial) => Function('json', 'isTrialHome', 'home', 'dalanCommand', 'return ' + selector)(
    json, () => trial, '/fixture', () => "DALAN_HOME='/fixture' npx @tnunamak/dalan");
  assert.equal(name(false, true), "DALAN_HOME='/fixture' npx @tnunamak/dalan");
  assert.equal(name(false, false), 'dalan');
  assert.equal(name(true, true), 'dalan');
  // The fixed audit reason is not a command for the person; leave it unchanged.
  const advice = apply.replace("reason:'released by the owner (dalan apply --release)'", '');
  assert.doesNotMatch(advice, /\bdalan (?:apply|get|artifact) /);
  assert.match(apply, /helpCommand:applyCli/);
  const options = cliSource.slice(cliSource.indexOf('function refuseUnknownOptions('),
    cliSource.indexOf('function refuseParsedUnknown('));
  assert.equal(options.split('See the options with: ${helpCommand}').length - 1, 2);
  assert.match(apply, /reason:'released by the owner \(dalan apply --release\)'/);
});
