// Copyright The Dalan Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Workspace } from '../src/workspace.mjs';

test('a repository-root read grant still filters explicit exclusions on list and read', () => {
  // Fixture-only API guard coverage: no real checkout, Git metadata, or claim.
  // This does not test admission, scope size, or object isolation.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-scope-guard-'));
  try {
    fs.mkdirSync(path.join(dir, 'notes'));
    fs.writeFileSync(path.join(dir, 'notes', 'a.txt'), 'allowed fixture');
    fs.mkdirSync(path.join(dir, 'reserved'));
    fs.writeFileSync(path.join(dir, 'reserved', 'stand-in.txt'), 'synthetic marker');
    fs.writeFileSync(path.join(dir, 'z.txt'), 'second allowed fixture');
    const workspace = {
      ensure: () => ({
        dir,
        a: { assignment: {
          execution_scope: 'read-only',
          scope_paths: ['.'],
          scope_excluded: [{ path: 'reserved', reason: 'synthetic fixture' }],
        } },
      }),
    };
    const list = (p, limit, cursor) =>
      Workspace.prototype.list.call(workspace, 'fixture', 'fixture', 'fixture', p, limit, 'dot', cursor);
    const read = (p) => Workspace.prototype.read.call(workspace, 'fixture', 'fixture', 'fixture', p);
    assert.deepEqual(list('', 1), {
      files: ['notes/a.txt'], truncated: true, next_cursor: 'notes/a.txt',
    });
    assert.deepEqual(list('', 2, 'notes/a.txt'), { files: ['z.txt'], truncated: false });
    assert.equal(read('notes/a.txt').text, 'allowed fixture');
    assert.throws(() => list('reserved', 2), /path outside scope_paths/);
    assert.throws(() => read('reserved/stand-in.txt'), /path outside scope_paths/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
