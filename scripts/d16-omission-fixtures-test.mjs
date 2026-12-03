// D16: packed repository admission and reattach context name what the worker can see.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { packRepoDiff, storedRepositoryContext } from '../src/acp-context.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'd16-omission-'));
const repo = path.join(root, 'repo');
const outside = path.join(root, 'outside');
fs.mkdirSync(repo);
fs.mkdirSync(outside);
const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();

try {
  git('init', '-q');
  git('config', 'user.email', 'd16-fixture@example.invalid');
  git('config', 'user.name', 'D16 fixture');
  fs.writeFileSync(path.join(repo, 'tracked.txt'), 'base line\n');
  git('add', 'tracked.txt');
  git('commit', '-qm', 'fixture base');
  const base = git('rev-parse', 'HEAD');

  const credentialsMarker = 'D16-OMITTED-CREDENTIALS-CONTENT';
  const outsideMarker = 'D16-OMITTED-OUTSIDE-CONTENT';
  fs.writeFileSync(path.join(repo, 'credentials.json'), `${credentialsMarker}\n`);
  const outsideTarget = path.join(outside, 'target.txt');
  fs.writeFileSync(outsideTarget, `${outsideMarker}\n`);
  fs.symlinkSync(outsideTarget, path.join(repo, 'outside-link'));
  fs.appendFileSync(path.join(repo, 'tracked.txt'), 'D16-TRACKED-CHANGE\n');

  const assignment = {
    schema_version: 1,
    request_id: 'd16-omission-fixture',
    brief: 'Review the local change.',
    expected_output: 'A short review.',
    inputs: [{ github_repo: 'fixture/d16-omission', base_sha: base, head_sha: base }],
    scope_paths: ['.'],
    execution_scope: 'read-only',
    valid_until: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
  };
  const packed = await packRepoDiff(repo, assignment, base, 'No repository context was packed.');
  const text = packed.brief;
  assert.ok(text.includes(base), `packed context must name pushed commit ${base}`);
  assert.ok(text.includes('omitted: credentials.json (sensitive)'), 'must identify omitted credentials file');
  assert.ok(text.includes('omitted: outside-link (symlink)'), 'must identify omitted outside symlink');
  assert.ok(!text.includes(credentialsMarker), 'credentials contents must not be packed');
  assert.ok(!text.includes(outsideMarker), 'symlink target contents must not be packed');
  assert.ok(!text.includes(outsideTarget), 'symlink target path must not be packed');
  assert.ok(text.includes('D16-TRACKED-CHANGE'), 'ordinary local change must still be packed');

  const fallback = storedRepositoryContext(assignment);
  assert.ok(fallback.includes('fixture/d16-omission'), 'fallback must name repository');
  assert.ok(fallback.includes(base), 'fallback must name pushed commit');
  assert.match(fallback, /will not see/, 'fallback must state what worker will not see');
  assert.match(storedRepositoryContext({ inputs: [] }), /will not see/, 'no-repository fallback must state what worker will not see');
  console.log('d16-omission-fixtures-test: ok');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
