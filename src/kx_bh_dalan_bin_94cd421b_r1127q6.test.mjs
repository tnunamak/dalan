import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

function alertFixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'dalan-alert-arity-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'bin')); mkdirSync(join(root, 'src'));
  const cli = join(root, 'bin', 'dot-alert.mjs');
  copyFileSync(new URL('../bin/dot-alert.mjs', import.meta.url), cli);
  writeFileSync(join(root, 'src', 'alerts.mjs'), "export async function publishAlert(...args) { console.log(JSON.stringify(args.slice(0, 2))); }");
  return (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 5000 });
}

test('unquoted extra alert words are refused before the publisher runs', t => {
  const invoke = alertFixture(t);
  const invalid = invoke('fixture title', 'truncated', 'body');
  assert.ifError(invalid.error);
  assert.equal(invalid.status, 2, invalid.stdout + invalid.stderr);
  assert.equal(invalid.stdout, '');
  assert.match(invalid.stderr, /usage: dalan-alert TITLE MESSAGE/);
  const valid = invoke('fixture title', 'intact body');
  assert.ifError(valid.error);
  assert.equal(valid.status, 0, valid.stderr);
  assert.deepEqual(JSON.parse(valid.stdout.split('\n')[0]), ['fixture title', 'intact body']);
});

test('blank alert fields are refused and valid content keeps its whitespace', t => {
  const invoke = alertFixture(t);
  for (const args of [[' \t', 'message'], ['title', '\n ']]) {
    const result = invoke(...args);
    assert.ifError(result.error);
    assert.equal(result.status, 2, result.stdout + result.stderr);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /usage: dalan-alert TITLE MESSAGE/);
  }
  const args = [' title ', ' body\n'];
  const result = invoke(...args);
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout.split('\n')[0]), args);
});
