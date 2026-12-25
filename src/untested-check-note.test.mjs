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
const { untestedCheckNote } = await import('./check-readiness.mjs');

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
