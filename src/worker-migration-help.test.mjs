import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commandHelp } from './cli-help.mjs';

test('worker migration help supplies the preflight and result checks without running migration', () => {
  const help = commandHelp('worker');
  assert.match(help, /migrate-repos\s+convert an old repository policy; stop the service first/);
  assert.match(help, /consistent backup/);
  assert.match(help, /own HOME and environment/);
  assert.match(help, /database and workers_file both point to that service/);
  assert.match(help, /dalan doctor --json and dalan worker list --json/);
  assert.match(help, /docs\/dalan-upgrade\.md#pre-upgrade-checklist/);
});
