import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

const source = fs.readFileSync(new URL('../src/t3.mjs', import.meta.url), 'utf8');
const start = source.indexOf('export function callT3(');
const end = source.indexOf('\nfunction add(', start);
assert.ok(start >= 0 && end > start);

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
  const child = Object.assign(new EventEmitter(), { pid: 12345, stdin: new PassThrough(),
    stdout: new PassThrough(), stderr: new PassThrough(), unref() {} });
  let executing = true;
  const signals = [];
  const callT3 = runInNewContext(source.slice(start + 'export '.length, end) + '\ncallT3;', {
    spawn: () => child,
    t3Bin: () => 'fake-cli',
    t3Origin: 'fixture',
    process: { platform: 'linux', kill: (...args) => signals.push(args) },
    setTimeout,
    clearTimeout,
    performance: { now: Date.now },
    fs: {
      readdirSync: () => executing ? ['12346'] : [],
      readFileSync: () => '12346 (fixture) D 1 12345',
    },
    parseJsonBody: JSON.parse,
  });
  const advance = async ms => {
    t.mock.timers.tick(ms);
    await Promise.resolve();
    await Promise.resolve();
  };
  return { child, callT3, advance, signals, finishGroup: () => { executing = false; } };
}

test('a leader close cannot wait indefinitely for a process group that never settles', async t => {
  const { child, callT3, advance, signals, finishGroup } = fixture(t);
  let failure;
  const outcome = callT3(['threads', 'inspect'], '', { timeoutMs: 50 })
    .catch(error => { failure = error; });
  child.stdout.write('{"ok":true,"data":{}}');
  child.emit('close', 0, null);
  await advance(50);
  await advance(1000);
  try {
    assert.equal(failure?.code, 'T3_PROCESS_CLEANUP_UNCONFIRMED');
    assert.match(failure?.message, /cleanup unconfirmed/);
    assert.deepEqual(signals[0], [-12345, 'SIGKILL']);
  } finally {
    finishGroup();
    await advance(20);
    await outcome;
  }
});

test('the command settles as unconfirmed when its child never closes after timeout', async t => {
  const { child, callT3, advance, finishGroup } = fixture(t);
  let failure;
  const outcome = callT3(['threads', 'inspect'], '', { timeoutMs: 50 })
    .catch(error => { failure = error; });
  await advance(50);
  await advance(1000);
  try {
    assert.equal(failure?.code, 'T3_PROCESS_CLEANUP_UNCONFIRMED');
    assert.match(failure?.message, /timeout/);
    assert.ok(child.stdout.destroyed, 'abandon the unresponsive subprocess streams');
  } finally {
    finishGroup();
    child.emit('close', null, 'SIGKILL');
    await outcome;
  }
});
