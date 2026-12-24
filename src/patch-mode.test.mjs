// A patch may carry ordinary files only. Git reads a file's mode as an octal number, so a link can be spelled in many ways.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { scratchDir } from './test-support/scratch.mjs';
import { readOrdinary, validateIntegrationPatch } from './workspace.mjs';

const dir = scratchDir('mode-');
const git = (...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@localhost', ...args], { encoding: 'utf8' });
git('init', '-q'); fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n'); git('add', '-A'); git('commit', '-qm', 'one');
const patch = mode => `diff --git a/go.work b/go.work\nnew file mode ${mode}\n--- /dev/null\n+++ b/go.work\n@@ -0,0 +1 @@\n+/dev/zero\n\\ No newline at end of file\n`;
const check = mode => validateIntegrationPatch(dir, patch(mode), { execution_scope: 'implementation', scope_paths: ['.'] });

test('a link is refused however its mode is spelled', () => {
  for (const mode of ['120000', '0120000', '00000120000', '120001', '120777', ' 120000', '\t120000', '+120000', '120000 x', '160000', '0160000', '040000', '010000', '777777120000', '', '644', '0', '777'])
    assert.throws(() => check(mode), /symlink, submodule or rename denied/, JSON.stringify(mode));
  for (const mode of ['100644', '100755', '0100644', '100664', '100644\r']) assert.deepEqual(check(mode), ['go.work'], JSON.stringify(mode));
});

test('a link to a device, a pipe or a folder is not read', { skip: process.platform === 'win32' && 'needs links and pipes' }, () => {
  const at = name => path.join(dir, name);
  fs.symlinkSync('/dev/zero', at('zero')); execFileSync('mkfifo', [at('pipe')]); fs.mkdirSync(at('folder'));
  for (const name of ['zero', 'pipe', 'folder', 'absent']) assert.equal(readOrdinary(at(name)), null, name);
  // It calls itself an ordinary file of size 0 and has terabytes.
  if (process.platform === 'linux') { fs.symlinkSync('/proc/self/pagemap', at('pages')); assert.equal(readOrdinary(at('pages')).length, 0); }
  assert.equal(readOrdinary(at('a.txt')).toString(), 'a\n');
});
