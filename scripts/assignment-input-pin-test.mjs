// A-20 (v3 line 42: keep approved input pins): the pin syntax every admission and workspace preparation shares.
// The exact refusals are what the owner and the requester are told, so each rule gets its own case.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assignmentInput, validRepo } from '../src/assignment-input.mjs';

const base = '1'.repeat(40);
const pinned = (input = {}, extra = {}) => ({ execution_scope: 'implementation', inputs: [{ github_repo: 'example-owner/example-repo', base_sha: base, ...input }], ...extra });
const refusal = (assignment, message) => assert.throws(() => assignmentInput(assignment), new RegExp(`^Error: ${message}$`));

test('an exact pin is returned as it was approved', () => {
  const assignment = pinned({ head_sha: '2'.repeat(40), input_patch: 'diff --git a/x b/x\n' });
  assert.equal(assignmentInput(assignment), assignment.inputs[0]);
  assert.equal(assignmentInput({ ...pinned(), execution_scope: 'read-only' }).base_sha, base);
});

test('the scope must be one of the two known scopes', () => {
  for (const scope of [undefined, '', 'admin', 'Implementation', 'write']) refusal(pinned({}, { execution_scope: scope }), 'invalid execution_scope: expected one of read-only, implementation');
});

test('exactly one input is required', () => {
  for (const inputs of [undefined, [], [pinned().inputs[0], pinned().inputs[0]]]) refusal({ execution_scope: 'read-only', inputs }, 'one pinned GitHub input required');
});

test('the base revision must be a full lowercase 40-character hash, never a branch, tag or abbreviation', () => {
  for (const sha of [undefined, '', 'main', 'v1.2.3', 'abc1234', '1'.repeat(39), '1'.repeat(41), 'A'.repeat(40), 'g'.repeat(40), ` ${base}`]) {
    refusal(pinned({ base_sha: sha }), 'github_repo and full base_sha required');
  }
});

test('the repository must be owner/name with no . or .. path segments', () => {
  for (const repo of [undefined, '', 'no-slash', 'a/b/c', '/b', 'a/', '../x', 'x/..', './x', 'x/.', 'a/b..c', 'a b/c', 'a/b?x', 'a\\b/c']) {
    assert.equal(validRepo(repo), false, String(repo));
    refusal(pinned({ github_repo: repo }), 'github_repo and full base_sha required');
  }
  for (const repo of ['example-owner/example-repo', 'a/b', 'A_b.c/d-e.f']) assert.equal(validRepo(repo), true, repo);
});

test('a head revision, when present, is also a full hash', () => {
  for (const sha of ['main', '2'.repeat(39), 'F'.repeat(40)]) refusal(pinned({ head_sha: sha }), 'invalid head SHA');
  assert.equal(assignmentInput(pinned({ head_sha: '2'.repeat(40) })).head_sha, '2'.repeat(40));
});

test('an input patch is text of at most 256 KiB measured in bytes', () => {
  for (const patch of [5, {}, ['x'], 'x'.repeat(262145), 'é'.repeat(131073)]) refusal(pinned({ input_patch: patch }), 'invalid input patch');
  assert.equal(assignmentInput(pinned({ input_patch: 'x'.repeat(262144) })).input_patch.length, 262144);
  assert.equal(assignmentInput(pinned({ input_patch: 'é'.repeat(131072) })).input_patch.length, 131072);
  assert.equal(assignmentInput(pinned({ input_patch: '' })).input_patch, '');
});
