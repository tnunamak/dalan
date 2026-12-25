// Copyright The Dalan Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { createHomeSize, measureFolders } from './home-size.mjs';
import { folderSizeLine, formatStatusSummary } from './status-summary.mjs';
import { scratchDir } from './test-support/scratch.mjs';

function home() {
  const root = fs.realpathSync(scratchDir('dalan-home-size-'));
  const put = (name, kib) => { const file = path.join(root, name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, Buffer.alloc(kib * 1024, 1)); return file; };
  put('data/bridge.db', 400); put('data/bridge.db-wal', 100);
  put('data/bridge.db.backup-20261224T155032Z.bak', 300);
  put('data/receipts/one.json', 50);
  const pack = put('work/mirrors/dot/repo.git/pack', 900);
  fs.mkdirSync(path.join(root, 'work/worktrees/job'), { recursive: true });
  fs.linkSync(pack, path.join(root, 'work/worktrees/job/same-pack'));
  put('elsewhere/not-ours', 5000);
  fs.symlinkSync(path.join(root, 'elsewhere'), path.join(root, 'work/link'));
  return { root, input: { folders: ['data', 'work', 'work/mirrors', 'missing'].map(name => path.join(root, name)), database: path.join(root, 'data/bridge.db'),
    parts: [[path.join(root, 'work/mirrors'), 'repository copies'], [path.join(root, 'work/worktrees'), 'job folders']] } };
}
// Directories and block sizes add a little on every file system.
const near = (bytes, kib) => assert.ok(bytes >= kib * 1024 && bytes < (kib + 120) * 1024, `${bytes} bytes for ${kib} KiB`);

test('the folders are counted once: no linked file twice, no nested folder twice, nothing behind a link', () => {
  const { input } = home();
  const size = measureFolders(input);
  assert.equal(size.complete, true);
  near(size.total_bytes, 1750);
  const parts = Object.fromEntries(size.parts.map(part => [part.name, part.bytes]));
  near(parts.database, 500); near(parts['database backups'], 300);
  // The shared file belongs to the part that the walk met first.
  near(parts['repository copies'] + parts['job folders'], 900);
});

test('the status names the size, its three largest parts and its age, and says when nothing is measured yet', async t => {
  const { input } = home();
  let clock = Date.parse('2026-12-25T10:00:00Z');
  const size = createHomeSize(input, { now: () => clock, firstMs: 1e8, everyMs: 1e8 });
  t.after(() => size.close());
  const line = status => formatStatusSummary({ folder_size: status }, { home: '/fixture', now: clock }).split('\n').find(text => text.startsWith('Folder size'));
  assert.equal(line(size.status()), 'Folder size: not measured yet');
  assert.equal(line(undefined), undefined, 'an older service sends none');
  const walking = size.measure();
  assert.equal(size.measure(), walking, 'one walk at a time');
  assert.equal(line(size.status()), 'Folder size: not measured yet', 'the status does not wait for the walk');
  await walking;
  clock += 5 * 60000;
  assert.match(line(size.status()), /^Folder size: 2 MB, most of it: (?:[a-z ]+ 1 MB(?:, )?){3} \(measured 5 min ago\)$/);
  assert.equal(folderSizeLine({ measured_at: '2026-12-25T10:00:00Z', total_bytes: 21.05e9, complete: false, parts: ['a', 'b', 'c', 'd'].map(name => ({ name, bytes: 2.14e9 })) }, { now: Date.parse('2026-12-25T13:00:00Z') }),
    'Folder size: at least 21.1 GB, most of it: a 2.1 GB, b 2.1 GB, c 2.1 GB (measured 3 h ago)');
});

test('a walk that fails keeps the last answer and lets the next one start', async t => {
  const { input } = home();
  let fail = false;
  const size = createHomeSize(input, { firstMs: 1e8, everyMs: 1e8, createWorker: input => { if (fail) throw new Error('no thread'); return createHomeSize.spawn(input); } });
  t.after(() => size.close());
  const first = await size.measure();
  assert.ok(first.total_bytes > 0);
  fail = true;
  assert.equal(await size.measure(), first);
  fail = false;
  assert.notEqual(await size.measure(), first);
});
