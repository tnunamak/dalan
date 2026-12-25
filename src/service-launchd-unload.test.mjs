import assert from 'node:assert/strict';
import test from 'node:test';
import { unloadAgent } from './service-launchd.mjs';

const label = 'org.dalan.fixture';
const loaded = { status: 0, stdout: 'loaded' };
const absent = { status: 1, stderr: `Could not find service "${label}" in domain` };
const unknown = { status: 1, stderr: 'Unable to check service' };
const failed = { status: 5, stderr: 'bootout failed' };

function fake(replies) {
  const calls = [], waits = [];
  return { calls, waits, seams: { uid: 999, wait: ms => waits.push(ms),
    spawn: (_program, args, options) => {
      calls.push({ action: args[0], timeout: options.timeout });
      const next = replies.shift();
      assert.ok(next, 'unexpected extra launchctl call');
      return next;
    },
  }};
}

test('a failed unload is accepted only after explicit absence', () => {
  const f = fake([loaded, failed, loaded, absent]);
  assert.equal(unloadAgent({ label }, f.seams), true);
  assert.deepEqual(f.calls.map(x => x.action), ['print', 'bootout', 'print', 'print']);
  assert.equal(f.waits.length, 1);
  assert.ok(f.calls.slice(2).every(x => x.timeout <= 1000));
});

test('still loaded or uncertain remains a failure, after bounded rechecks', () => {
  for (const result of [loaded, unknown]) {
    const f = fake([loaded, failed, result, result, result]);
    assert.throws(() => unloadAgent({ label }, f.seams), /launchctl bootout .* failed \(exit 5\)/);
    assert.deepEqual(f.calls.map(x => x.action), ['print', 'bootout', 'print', 'print', 'print']);
    assert.equal(f.waits.length, 2);
    assert.ok(f.calls.slice(2).every(x => x.timeout <= 1000));
  }
});

test('successful unload and already absent service retain the old behavior', () => {
  const success = fake([loaded, loaded]);
  assert.equal(unloadAgent({ label }, success.seams), true);
  assert.deepEqual(success.calls.map(x => x.action), ['print', 'bootout']);
  assert.deepEqual(success.waits, []);
  const missing = fake([absent]);
  assert.equal(unloadAgent({ label }, missing.seams), false);
  assert.deepEqual(missing.calls.map(x => x.action), ['print']);
  assert.deepEqual(missing.waits, []);
});
