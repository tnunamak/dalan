import assert from 'node:assert/strict';
import { test } from 'node:test';
import { waitForListening } from './try.mjs';

function fixture({ readyAt = Infinity, exitAt = Infinity, exitCode = null, signalCode = null, abortAt = Infinity } = {}) {
  let at = 0, sleeps = 0;
  const lines = [];
  const controller = new AbortController();
  const run = () => waitForListening({
    clock: { now: () => at, sleep: async ms => { at += ms; sleeps++; if (at >= abortAt) controller.abort(); } },
    signal: controller.signal,
    isListening: () => at >= readyAt,
    isExited: () => at >= exitAt,
    exitStatus: () => ({ exitCode, signalCode }),
    say: line => lines.push(line),
  });
  return { run, lines, time: () => at, sleeps: () => sleeps };
}

test('a live slow server listening at 25 seconds is accepted after exactly one notice', async () => {
  const f = fixture({ readyAt: 25_000 });
  assert.deepEqual(await f.run(), { ready: true, waitedMs: 25_000 });
  assert.equal(f.lines.length, 1);
  assert.match(f.lines[0], /still starting/i);
});

test('process exit at three seconds is reported immediately with exit code', async () => {
  const f = fixture({ exitAt: 3_000, exitCode: 7 });
  assert.deepEqual(await f.run(), { ready: false, waitedMs: 3_000, detail: 'the server process ended (exit code 7)' });
  assert.equal(f.lines.length, 0);
});

test('process ending with a signal reports that signal', async () => {
  const f = fixture({ exitAt: 3_000, signalCode: 'SIGTERM' });
  assert.deepEqual(await f.run(), { ready: false, waitedMs: 3_000, detail: 'the server process ended (signal SIGTERM)' });
  assert.equal(f.lines.length, 0);
});

test('a server that does not listen gives up at 60 seconds with one notice', async () => {
  const f = fixture();
  assert.deepEqual(await f.run(), { ready: false, waitedMs: 60_000, detail: 'the server did not start listening within 60 seconds' });
  assert.equal(f.lines.length, 1);
  assert.match(f.lines[0], /still starting/i);
});

test('a server listening immediately prints no extra line and never sleeps', async () => {
  const f = fixture({ readyAt: 0 });
  assert.deepEqual(await f.run(), { ready: true, waitedMs: 0 });
  assert.equal(f.sleeps(), 0);
  assert.deepEqual(f.lines, []);
});

test('abort during startup exits the wait promptly', async () => {
  const f = fixture({ abortAt: 3_000 });
  await assert.rejects(f.run(), { name: 'AbortError' });
  assert.equal(f.time(), 3_000);
  assert.deepEqual(f.lines, []);
});
