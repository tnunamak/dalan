import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// F-4435db94: the runner's entry-point guard compared import.meta.url
// (canonical file URL: symlinks resolved, characters percent-encoded)
// against a raw `file://` + process.argv[1]. Invoked through a symlinked
// directory, the spellings differ, main() never runs, and the process
// exits 0 silently -- a false success with no checks run.
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('runner remains importable when argv names a non-file argument', () => {
  const cli = spawnSync(process.execPath, [
    '--input-type=module', '-e',
    'console.log(typeof (await import("./scripts/conformance/runner.mjs")).runTrace)',
    '--', 'conformance-arg-does-not-exist',
  ], { cwd: repo, encoding: 'utf8', timeout: 5_000 });
  assert.equal(cli.status, 0, cli.stderr || cli.stdout);
  assert.equal(cli.stdout.trim(), 'function');
});

test('runner runs when invoked through a symlinked path', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nr-4e9f9225-'));
  try {
    const link = path.join(dir, 'repo');
    fs.symlinkSync(repo, link, 'dir');
    const cli = spawnSync(process.execPath, [
      path.join(link, 'scripts', 'conformance', 'runner.mjs'),
      '--traces', 'T01', '--no-diagnostic',
    ], { cwd: repo, encoding: 'utf8', timeout: 120_000 });
    assert.match(
      cli.stdout,
      /GATE FAILURE: incomplete trace selection: expected all 42 manifest traces/,
      cli.stderr || cli.stdout,
    );
    assert.match(cli.stdout, /variant evidence missing/);
    assert.equal(cli.status, 1, cli.stderr || cli.stdout);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
