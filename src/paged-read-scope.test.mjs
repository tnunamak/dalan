import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { validateSubmission } from './submission-policy.mjs';

const oneListLimit = 1024 * 1024;
const withheldFixture = 'safe/not-in-this-fixture-grant.txt';
const approved = Array.from({length: 4096}, (_, i) => {
  const stem = `safe/fixture-${String(i).padStart(4,'0')}-`;
  const target = i === 4095 ? 252 : 253;
  const fill = target - stem.length - '.txt'.length;
  return stem + 'é'.repeat(Math.floor(fill/2)) + 'a'.repeat(fill%2) + '.txt';
});
const oneByteOver = [...approved.slice(0,-1), approved.at(-1) + 'x'];
const task = paths => ({
  schema_version: 1,
  request_id: 'req_paged_read_fixture',
  brief: 'Review the selected files.',
  expected_output: 'A summary.',
  execution_scope: 'read-only',
  inputs: [{ github_repo: 'example/fixture', base_sha: 'a'.repeat(40) }],
  scope_paths: paths, read_paths: paths, read_list: paths,
});
const options = files => ({
  worker: 'dot', excludeSensitive: true, allowPagedReadScope: true,
  inheritedExclusions: [{ path: withheldFixture, reason: 'fixture exclusion' }],
  // Only synthetic directory entries, never a repository or a file read.
  scanInput: () => ({
    files: [...files, withheldFixture], regularFiles: [...files, withheldFixture],
    diffFiles: [], diff: '', symlinks: [],
  }),
});

test('paged read list uses its exact UTF-8 JSON byte boundary and round-trips safely', t => {
  const home = mkdtempSync(join(tmpdir(),'dalan-paged-read-fixture-'));
  const previousHome = process.env.HOME;
  const previousServiceHome = process.env.DALAN_HOME;
  process.env.HOME = home;
  process.env.DALAN_HOME = home;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousServiceHome === undefined) delete process.env.DALAN_HOME;
    else process.env.DALAN_HOME = previousServiceHome;
    rmSync(home,{ recursive: true, force: true });
  });

  const bytes = files => Buffer.byteLength(JSON.stringify(files),'utf8');
  assert.equal(bytes(approved), oneListLimit);
  assert.equal(bytes(oneByteOver), oneListLimit + 1);
  assert.ok(JSON.stringify(oneByteOver).length < oneListLimit, 'UTF-16 units must not pass the over-limit case');

  const response = validateSubmission(task(['safe']),options(approved));
  assert.equal(response.paged_read_scope,true);
  const encoded = JSON.stringify(response);
  const roundTrip = JSON.parse(encoded);
  assert.deepEqual(roundTrip,response);
  for (const field of ['scope_paths','read_paths','read_list']) {
    assert.deepEqual(roundTrip[field],approved);
    assert.equal(bytes(roundTrip[field]),oneListLimit);
  }
  assert.ok(Buffer.byteLength(encoded,'utf8') > oneListLimit,'the array limit is not a response limit');
  assert.ok(!Object.hasOwn(roundTrip,'scope_excluded'));
  assert.ok(!encoded.includes(withheldFixture));
  assert.throws(() => validateSubmission(task(['safe']),options(oneByteOver)),{code:'scope_representation_limit'});

  const named = [approved[0], approved.at(-1)];
  const narrow = validateSubmission(task(named),options(approved));
  assert.equal(narrow.paged_read_scope,undefined);
  assert.deepEqual(narrow.scope_paths,named);
  assert.throws(() => validateSubmission(task([withheldFixture]),options(approved)),/the prior assignment excluded this path/);
  const correction = validateSubmission(task(named),{...options(approved),pagedReadPrior:roundTrip});
  assert.equal(correction.paged_read_scope,true);
  for (const field of ['scope_paths','read_paths','read_list']) assert.deepEqual(correction[field],named);
});
