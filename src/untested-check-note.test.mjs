import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

// Both owner files are read from the home folder, so it is set before anything is imported.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'untested-note-'));
process.env.HOME = home; delete process.env.DALAN_CHECKS_FILE; delete process.env.DALAN_HOME;
test.after(() => fs.rmSync(home, { recursive: true, force: true }));
const { ownerChecksFile } = await import('./projects.mjs');
const { hostCheckAllowlistFile } = await import('./host-check-allowlist.mjs');
const { untestedCause, untestedCheckNote } = await import('./check-readiness.mjs');

const repo = 'test/fixture', job = { inputs: [{ github_repo: repo }], scope_paths: ['.'] };
const write = (file, value) => { assert.ok(file.startsWith(home), file); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 }); fs.chmodSync(file, 0o600); };
const own = (checks, allowed = Object.keys(checks).map(check_id => ({ repo, check_id }))) => {
  write(ownerChecksFile(), { [repo]: { checks } });
  write(hostCheckAllowlistFile(), { version: 1, checks: allowed });
  return untestedCheckNote(job);
};
const check = { argv: ['/usr/bin/true'] };

test('a repository whose checks a job must ask for by name says that nothing runs by itself', () => {
  const note = own({ 'ri-changed': check, 'console-changed': check });
  assert.equal(note, 'This job is untested: test/fixture has checks, but none that a job runs by itself. The owner can add one with `dalan checks enable test/fixture`. After that, a change sent under a new request ID can be tested.');
  assert.doesNotMatch(note, /ri-changed|console-changed/, 'the names of the checks stay with the owner');
});

test('nothing is said where no check is set up or allowed', () => {
  assert.equal(own({}), null);
  assert.equal(own({ 'ri-changed': check }, []), null, 'not allowed');
  assert.equal(own({ 'ri-changed': check }, [{ repo: 'test/fixture-two', check_id: 'ri-changed' }]), null, 'allowed for another repository');
  assert.equal(own({}, [{ repo, check_id: 'gone' }]), null, 'an allowed check that no longer exists');
});

test('a default check from an earlier version keeps its own sentence', () => {
  assert.match(own({ default: check, 'ri-changed': check }), /was enabled before jobs ran checks by themselves/);
});

test('the cause that is kept with the job is the first one that the owner or the sender would meet', () => {
  const cause = (checks, extra = {}, allowed) => { own(checks, allowed); return untestedCause({ ...job, ...extra }); };
  assert.equal(cause({}), 'no_check');
  assert.equal(cause({ 'ri-changed': check }, {}, []), 'no_check', 'a check that is not allowed is no check');
  assert.equal(cause({ 'ri-changed': check }), 'no_automatic_check');
  assert.equal(cause({ default: check, 'ri-changed': check }), 'default_check_not_automatic');
  // Declared prerequisites let a check start by itself under any name, so the cause is what stops this one job.
  const automatic = { 'changed-tests': { ...check, prerequisites: { binaries: ['bash'] } } };
  assert.equal(cause(automatic), 'host_checks_unavailable', 'host checks are off in this test');
  assert.doesNotMatch(own(automatic) ?? '', /none that a job runs by itself/);
  assert.equal(cause({ default: { ...check, runs_by_default: true } }), 'host_checks_unavailable');
  process.env.DALAN_HOST_CHECKS = '1';
  try {
    if (untestedCause(job) === 'host_checks_unavailable') return; // no systemd or cgroups here
    assert.equal(untestedCause({ ...job, scope_paths: ['src'] }), 'part_of_repository');
    assert.equal(untestedCause({ ...job, scope_excluded: [{ path: 'key.pem' }] }), 'files_held_back');
    assert.equal(untestedCause(job), 'check_not_ready');
  } finally { delete process.env.DALAN_HOST_CHECKS; }
});
