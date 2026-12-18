import assert from 'node:assert/strict';
import { preflightPR } from '../src/pr-preflight.mjs';

let now = Date.parse('2026-10-07T20:00:00Z');
const sha = 'a'.repeat(40);
const assignment = {
  inputs: [{ github_repo: 'fixture/repo', base_sha: 'b'.repeat(40), head_sha: sha, pr_number: 1 }],
  prepared_at: new Date(now).toISOString(), valid_until: new Date(now + 7200000).toISOString(),
};
const options = read => ({ now: () => now, read });
const remote = { state: 'open', draft: false, merged: false, head: { sha, repo: { full_name: 'fixture/repo' } }, base: { sha: 'b'.repeat(40), repo: { full_name: 'fixture/repo' } } };
assert.equal(await preflightPR({ inputs: [] }), null);
assert.equal((await preflightPR(assignment, options(async () => remote))).head_sha, sha);
assert.equal((await preflightPR(assignment, options(async () => ({ ...remote, draft: true })))).draft, true);
for (const observation of [{}, { ...remote, state: 'closed' }, { ...remote, head: { ...remote.head, sha: 'c'.repeat(40) } }, { ...remote, base: { ...remote.base, sha: 'c'.repeat(40) } }, { ...remote, base: { ...remote.base, repo: { full_name: 'other/repo' } } }, { ...remote, head: { ...remote.head, repo: { full_name: 'other/repo' } } }, { ...remote, base: undefined }, { ...remote, head: { sha } }]) {
  await assert.rejects(preflightPR(assignment, options(async () => observation)), /unknown|open|mismatch|is_fork|repo_deleted/);
}
// R-130: a fork pull request, and one whose fork was deleted, are their own refusals with a fix. Neither is an infrastructure outage (retryable) nor "repository moved".
for (const [name, head, code] of [['fork', { ...remote.head, repo: { full_name: 'mallory/repo' } }, /pr_head_is_fork: .*Fix: push the branch to fixture\/repo/], ['deleted fork', { ...remote.head, repo: null }, /pr_head_repo_deleted: .*Fix: push the branch to fixture\/repo/]]) {
  let caught; try { await preflightPR(assignment, options(async () => ({ ...remote, head }))); } catch (error) { caught = error; }
  assert.match(caught?.message ?? '', code, name);
  assert.notEqual(caught.code, 'DOT_BRIDGE_INFRASTRUCTURE', name + ' is not retried as an outage');
  assert.doesNotMatch(caught.message, /repo_mismatch|pr_head_unknown/, name);
}
// R-004: a pull request from a fork is named as one (its head repository is not the pinned one), not reported as a pin that moved.
const fork = { ...remote, head: { ...remote.head, repo: { full_name: 'contributor/repo' } } };
await assert.rejects(preflightPR(assignment, options(async () => fork)), error => /pr_head_is_fork/.test(error.message) && /contributor\/repo/.test(error.message) && /fork/.test(error.message));
await assert.rejects(preflightPR(assignment, options(async () => ({ ...remote, base: { ...remote.base, repo: { full_name: 'other/repo' } } }))), /pr_base_repo_mismatch: pinned repository moved/);
await assert.rejects(preflightPR(assignment, options(async () => { throw new Error('fixture auth failure'); })), /auth failure/);
for (const primitive of ['primitive failure', 42, null, undefined]) {
  let caught; try { await preflightPR(assignment, options(async () => { throw primitive; })); } catch (error) { caught = error; }
  assert.equal(caught, primitive, 'primitive reader error must be rethrown unchanged');
}
await assert.rejects(preflightPR({ ...assignment, valid_until: new Date(now + 7200001).toISOString() }, options(async () => remote)), /validity/);
await assert.rejects(preflightPR({ ...assignment, objective_resolved: true }, options(async () => remote)), /resolved/);
for (const value of ['true', 1, 'yes', null]) await assert.rejects(preflightPR({ ...assignment, objective_resolved: value }, options(async () => remote)), /boolean/);
for (const input of [{ ...assignment.inputs[0], github_repo: './x' }, { ...assignment.inputs[0], base_sha: 'bad' }]) await assert.rejects(preflightPR({ ...assignment, inputs: [input] }, options(async () => remote)), /pinned/);
await assert.rejects(preflightPR(assignment, options(async () => { now += 7200001; return remote; })), /expired/);
console.log('PASS PR preflight: exact directly observed head, open/draft facts, unknown/moved/closed heads, validity and expiry during I/O');
