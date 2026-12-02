import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createArgs, readArgs, threadSendArgs, waitArgs } from './t3.mjs';

test('thread option builders reject malformed numeric arguments and keep integers', () => {
  assert.throws(() => readArgs({ thread: 'fixture', turns: 1.5 }), /--turns requires/);
  assert.throws(() => createArgs({ max_chars: '4000' }), /--max-chars requires/);
  assert.throws(() => threadSendArgs({ thread: 'fixture', timeout: -1 }), /--timeout requires/);
  assert.throws(() => waitArgs({ thread: 'fixture', timeout: 0 }), /--timeout requires/);
  assert.deepEqual(readArgs({ thread: 'fixture', turns: 2 }).slice(-2), ['--turns', '2']);
});
