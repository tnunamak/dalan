import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compactThreadList } from './t3-control.mjs';
import { createArgs, readArgs, threadSendArgs, waitArgs } from './t3.mjs';

test('thread listing keeps its byte ceiling even when no entries fit', () => {
  const fixture = { threads: [{ id: 'fixture', title: 'Review the notes', updatedAt: '2026-12-01' }] };
  const tiny = compactThreadList(fixture, { budget: 8 });
  assert.deepEqual(tiny.threads, []);
  assert.equal(tiny.total, 1);
  assert.equal(tiny.truncated, true);
  assert.equal(compactThreadList(fixture).shown, 1);
});

test('thread option builders reject malformed numeric arguments and keep integers', () => {
  assert.throws(() => readArgs({ thread: 'fixture', turns: 1.5 }), /--turns requires/);
  assert.throws(() => createArgs({ max_chars: '4000' }), /--max-chars requires/);
  assert.throws(() => threadSendArgs({ thread: 'fixture', timeout: -1 }), /--timeout requires/);
  assert.throws(() => waitArgs({ thread: 'fixture', timeout: 0 }), /--timeout requires/);
  assert.deepEqual(readArgs({ thread: 'fixture', turns: 2 }).slice(-2), ['--turns', '2']);
});
