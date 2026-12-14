#!/usr/bin/env node
// Execute the README's first submission with a stub CLI, preserving its argument boundaries.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const readme = fs.readFileSync(new URL('../README.md', import.meta.url), 'utf8');
const heading = '## Give your connected agent a job';
const start = readme.indexOf(heading);
const section = start < 0 ? '' : readme.slice(start + heading.length).split('\n## ')[0];
const block = [...section.matchAll(/```sh\n([\s\S]*?)```/g)][0]?.[1];
const brief = block?.match(/--brief "([^"\n]+)"/)?.[1];

function hasShell(name) {
  return spawnSync(name, ['-c', 'exit 0']).status === 0;
}

function runSnippet(shell) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'readme-first-job-'));
  try {
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    const stub = path.join(bin, 'dalan');
    // NUL separators retain argument boundaries, including the brief's spaces.
    fs.writeFileSync(stub, `#!/bin/sh\nfor a in "$@"; do printf '%s\\0' "$a"; done > '${path.join(dir, 'argv.bin')}'\n`, { mode: 0o755 });
    const result = spawnSync(shell, ['-s'], {
      input: block, encoding: 'utf8', cwd: dir,
      env: { PATH: `${bin}${path.delimiter}${path.dirname(process.execPath)}${path.delimiter}/usr/bin:/bin`, HOME: dir },
    });
    const argv = fs.existsSync(path.join(dir, 'argv.bin')) ? fs.readFileSync(path.join(dir, 'argv.bin'), 'utf8').split('\0').slice(0, -1) : null;
    return { result, argv };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('the README first-job section has one explicit submission command', () => {
  assert.ok(start >= 0, 'first-job section is missing');
  assert.match(block ?? '', /^dalan submit /);
  assert.ok(brief, 'the brief must be one nonempty quoted argument');
});

for (const shell of ['bash', 'zsh']) {
  test(`${shell}: the published first-job command preserves the CLI arguments`, { skip: !hasShell(shell) && `${shell} not installed` }, () => {
    const { result, argv } = runSnippet(shell);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(argv, ['submit', '--worker', 'assistant', '--execution', 'none', '--deliver', 'none', '--brief', brief]);
  });
}

test('repository quickstart separates its read-only submission from the dry run', () => {
  const section = readme.split('## Repository jobs and pull requests')[1]?.split('### Apply or publish a patch')[0] ?? '';
  const sample = section.match(/```json\n([\s\S]*?)```/)?.[1] ?? '';
  assert.ok(sample, 'repository quickstart needs a complete pinned example');
  const example = JSON.parse(sample);
  assert.deepEqual([example.schema_version, example.execution_scope, example.scope_paths], [1, 'read-only', ['README.md']]);
  assert.deepEqual(example.inputs, [{ github_repo: 'OWNER/REPO', base_sha: 'FULL_PUSHED_COMMIT_SHA' }]);
  assert.equal(example.request_id, 'NEW_REQUEST_ID');
  assert.deepEqual(section.split('\n').filter(line => line.startsWith('dalan submit ')), [
    'dalan submit --worker assistant --execution none --deliver none --file repository-job.json --dry-run',
    'dalan submit --worker assistant --execution none --deliver none --file repository-job.json --json',
  ]);
});

test('Gemini example keeps the assignment schema version, one ID and the returned wait ID', () => {
  const guide = fs.readFileSync(new URL('../docs/clients/gemini-cli.md', import.meta.url), 'utf8');
  const sample = guide.match(/```json\n([\s\S]*?)```/)?.[1] ?? '';
  const { assignment } = JSON.parse(sample);
  assert.equal(assignment.schema_version, 1);
  assert.equal(assignment.request_id, 'NEW_REQUEST_ID');
  assert.equal([...sample.matchAll(/"request_id"\s*:/g)].length, 1);
  assert.match(guide, /\{"request_id":"REQUEST_ID","timeout_seconds":30\}/);
});
