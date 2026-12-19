import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { probeService } from '../src/service-update-runtime.mjs';

test('the admin probe destroys an active response at its configured absolute deadline', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-probe-deadline-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const config = path.join(home, '.config', 'dot-bridge');
  fs.mkdirSync(config, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(config, 'operator.key'), 'synthetic-fixture', { mode: 0o600 });
  fs.writeFileSync(path.join(config, 'workers.json'), '{"workers":{"dot":{}}}');
  fs.writeFileSync(path.join(home, 'package.json'), '{"version":"0.9.90"}');

  t.mock.timers.enable({ apis: ['setTimeout'] });
  const response = new EventEmitter();
  const request = new EventEmitter();
  const destructions = [];
  request.end = () => {};
  request.destroy = error => { destructions.push(error); request.emit('error', error); };
  const transport = t.mock.method(http, 'request', (_options, receive) => {
    receive(response);
    return request;
  });

  const pending = probeService(home, { repo: home }, { timeout: 50 });
  // Attach a handler up front so an early fixture failure cannot leak a rejection.
  const outcome = pending.then(() => null, error => error);
  assert.equal(transport.mock.callCount(), 1, 'the probe must reach the fake admin transport');
  try {
    for (const delta of [20, 20, 9]) {
      t.mock.timers.tick(delta);
      response.emit('data', Buffer.from(' '));
      assert.equal(destructions.length, 0, 'do not cancel before the configured deadline');
    }
    // The fake transport never emits an idle timeout; only the absolute timer can cancel it.
    t.mock.timers.tick(1);
    assert.equal(destructions.length, 1, 'the active request must be destroyed at exactly 50 ms');
  } finally {
    // Restore globals before yielding: this file is also imported by the transport smoke.
    t.mock.timers.reset();
    t.mock.restoreAll();
  }
  const error = await outcome;
  assert.equal(error, destructions[0]);
  assert.equal(error.code, 'ETIMEDOUT');
});
