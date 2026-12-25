import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import test from 'node:test';

const cli = fs.readFileSync(new URL('../bin/dalan.mjs', import.meta.url), 'utf8');
const call = "    const result = await (await import('../src/service.mjs')).serviceMain(process.argv.slice(3));";
const start = cli.indexOf(call);
const end = cli.indexOf('\n  }\n  catch (error)', start);
assert.ok(start >= 0 && end > start, 'the service CLI success boundary must be present');

// Execute the real CLI result handling in a child process with only the updater
// result supplied by a fixture. No service is contacted or changed.
const boundary = cli.slice(start, end).replace(call, '    const result = await serviceMain(process.argv.slice(3));');
function status(action, flags, result) {
  const script = `
    process.argv = ${JSON.stringify(['node', 'dalan', 'service', action, ...flags])};
    const automaticRecovery = false;
    const RECOVERY_HELD_EXIT = 42;
    const serviceMain = async () => (${JSON.stringify(result)});
    ${boundary}
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
  assert.ifError(child.error);
  assert.equal(child.signal, null);
  assert.equal(child.stderr, '', child.stderr);
  return child.status;
}

test('service update exits unsuccessfully for refused, rolled-back or unconfirmed update results', () => {
  for (const outcome of [
    'failed', 'managed_entry_drift', 'skipped_failed_release', 'rolled_back',
    'rollback_failed', 'rollback_unverified', 'commit_uncertain',
    'candidate_migration_failed', 'update_incompatible', 'connector_refresh_required',
    'data_format_change_requires_yes', 'future_unknown_outcome'
  ]) {
    for (const flags of [[], ['--json']]) assert.equal(status('update', flags, { outcome }), 1, outcome);
  }
  assert.equal(status('update', [], null), 1, 'no confirmation');
});

test('service update preserves successful and informational exit statuses', () => {
  for (const outcome of ['updated', 'up_to_date']) {
    for (const flags of [[], ['--json']]) assert.equal(status('update', flags, { outcome }), 0, outcome);
  }
  assert.equal(status('update', ['--check'], { outcome: 'update_available' }), 0);
  assert.equal(status('update', ['--check', '--json'], { outcome: 'up_to_date' }), 0);
  assert.equal(status('update', ['--check'], { outcome: 'failed' }), 1);
  assert.equal(status('update', [], { outcome: 'update_available' }), 1);
  assert.equal(status('update', ['--help'], null), 0);
  assert.equal(status('status', [], { outcome: 'commit_uncertain' }), 0);
});
