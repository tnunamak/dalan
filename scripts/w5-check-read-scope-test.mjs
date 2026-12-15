#!/usr/bin/env node
// A build whose scope_paths name only part of a repository runs host checks only when the owner's check plan for that
// repository says check_read_scope "repository" (v3 W5.1 and W5.2: the owner's plan authorizes a check's read scope, and
// missing or invalid authority never falls through; ACC-06c). Without that, the narrowed build's checks stay refused, so a
// worker cannot make its own test print a file outside its scope. Withheld sensitive files stay refused either way.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-check-read-scope-'));
process.env.HOME = home;
process.env.DALAN_HOME = home;
const checksFile = path.join(home, '.config/dot-bridge/checks.json');
fs.mkdirSync(path.dirname(checksFile), { recursive: true });
process.env.DALAN_CHECKS_FILE = checksFile;
const REPO = 'example-owner/fixture';
const plan = (entry, mode = 0o600) => {
  fs.rmSync(checksFile, { force: true });
  if (entry !== undefined) fs.writeFileSync(checksFile, JSON.stringify({ [REPO]: entry }), { mode });
};

const { readScopeNarrowed, hostCheckRefusal, ownerWidensBuildReads } = await import('../src/host-execution-policy.mjs');
const { ownerCheckReadScope } = await import('../src/projects.mjs');
const { observeHostChecks } = await import('../src/check-readiness.mjs');

const build = (extra = {}) => ({ execution_scope: 'implementation', scope_paths: ['test'], inputs: [{ github_repo: REPO, base_sha: 'a'.repeat(40) }], ...extra });
const ISOLATION = /^scope_paths_read_isolation_unavailable/;

test.after(() => fs.rmSync(home, { recursive: true, force: true }));

test('without the owner opt-in a narrowed build reads only its scope, so its checks are refused', () => {
  for (const entry of [undefined, { checks: {} }]) {
    plan(entry);
    assert.equal(ownerCheckReadScope(REPO), null);
    assert.equal(ownerWidensBuildReads(build()), false);
    assert.equal(readScopeNarrowed(build()), true);
    assert.match(String(hostCheckRefusal(build())), ISOLATION);
  }
});

test('missing or invalid owner authority never falls through', () => {
  for (const value of [true, 'Repository', 'checkout', ['repository'], { scope: 'repository' }, null]) {
    plan({ checks: {}, check_read_scope: value });
    assert.equal(ownerCheckReadScope(REPO), null, JSON.stringify(value));
    assert.match(String(hostCheckRefusal(build())), ISOLATION, JSON.stringify(value));
  }
  // An owner file the bridge must not trust (not mode 0600) grants nothing.
  plan({ checks: {}, check_read_scope: 'repository' }, 0o644);
  assert.equal(ownerCheckReadScope(REPO), null);
  assert.match(String(hostCheckRefusal(build())), ISOLATION);
  // The opt-in names one repository; another repository's build is unaffected.
  plan({ checks: {}, check_read_scope: 'repository' });
  assert.match(String(hostCheckRefusal(build({ inputs: [{ github_repo: 'example-owner/other', base_sha: 'a'.repeat(40) }] }))), ISOLATION);
});

test('with the owner opt-in a narrowed build\'s checks read the whole pinned checkout', () => {
  plan({ checks: {}, check_read_scope: 'repository' });
  assert.equal(ownerCheckReadScope(REPO), 'repository');
  assert.equal(ownerWidensBuildReads(build()), true);
  assert.equal(readScopeNarrowed(build()), false);
  assert.doesNotMatch(String(hostCheckRefusal(build())), ISOLATION);
  const seen = observeHostChecks(build(), { specs: {}, refuse: () => null, readPinned: () => 'unknown' });
  assert.equal(seen.scope, 'repository_wide');
});

test('the opt-in never widens a read-only grant or a paged read', () => {
  plan({ checks: {}, check_read_scope: 'repository' });
  assert.equal(readScopeNarrowed(build({ execution_scope: 'read-only' })), true);
  assert.match(String(hostCheckRefusal(build({ execution_scope: 'read-only' }))), ISOLATION);
  assert.equal(readScopeNarrowed(build({ paged_read_scope: true })), true);
});

test('withheld sensitive files stay refused with the opt-in until they are proven absent', () => {
  plan({ checks: {}, check_read_scope: 'repository' });
  // Inside a build's scope, a hard-sensitive file and an owner sensitive_paths entry are recorded as scope_excluded at
  // admission. Outside the scope the check sandbox masks them instead (host-check-withheld-claim-test section 3b).
  for (const withheld of ['.env', 'plans/pricing.csv']) {
    const assignment = build({ scope_excluded: [{ path: withheld }] });
    assert.match(String(hostCheckRefusal(assignment, null, null, null, false)), ISOLATION, withheld);
    assert.doesNotMatch(String(hostCheckRefusal(assignment, null, null, null, true)), ISOLATION, withheld);
  }
});
