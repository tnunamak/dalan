import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defaultPath } from '../src/paths.mjs';
import { probeCandidate } from '../src/service-update-runtime.mjs';

const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-probe-fixture-'));
try {
  const home = path.join(parent, 'home');
  const repo = path.join(parent, 'candidate');
  const scratchBase = path.join(parent, 'scratch');
  fs.mkdirSync(path.join(home, '.config', 'dot-bridge'), { recursive: true });
  fs.mkdirSync(repo);
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ version: '0.0.0' }));
  fs.writeFileSync(path.join(home, '.config', 'dot-bridge', 'as.json'), JSON.stringify({ public_url: 'https://fixture.invalid' }));
  const run = (willStop, guardCloses = true, guard = null) => {
    let count = 0;
    return probeCandidate(home, {}, repo, {
      scratchBase,
      serviceEnvironment: async () => ({}),
      probeService: async () => {
        assert.equal(guard, null, 'an unsettled catalog guard must not reach the ordinary probe');
        return { ok: true };
      },
      guardTimeoutMs: 150,
      stopBounds: { termTimeoutMs: 1, killTimeoutMs: 1 },
      spawn() {
        count += 1;
        const child = Object.assign(new EventEmitter(), {
          pid: 1234, exitCode: null, signalCode: null,
          stdout: new EventEmitter(), stderr: new EventEmitter(),
          kill(signal) {
            if (guard && count === 1) guard.signals.push(signal);
            if (willStop) { this.exitCode = 0; this.emit('close'); }
          },
        });
        if (guard) {
          guard.spawns += 1;
          assert.equal(guard.spawns, 1, 'must not start an unguarded candidate');
          guard.child = child;
        }
        if (count === 1 && guardCloses) setImmediate(() => {
          child.stderr.emit('data', Buffer.from('service catalog guard mismatch'));
          child.exitCode = 1;
          child.emit('close');
        });
        return child;
      },
    });
  };
  assert.deepEqual(await run(true), { ok: true });
  assert.deepEqual(fs.readdirSync(scratchBase), []);
  await assert.rejects(run(false), /temporary files were retained/);
  const retained = fs.readdirSync(scratchBase);
  assert.equal(retained.length, 1);
  fs.rmSync(path.join(scratchBase, retained[0]), { recursive: true });
  const guard = { signals: [], spawns: 0 };
  await assert.rejects(run(false, false, guard), /did not enforce the service catalog pin before timeout/);
  assert.deepEqual(guard.signals, ['SIGTERM', 'SIGKILL']);
  assert.equal(guard.spawns, 1);
  assert.equal(guard.child.exitCode, null);
  assert.equal(guard.child.signalCode, null);
  const guardScratch = fs.readdirSync(scratchBase);
  assert.equal(guardScratch.length, 1);
  const pin = defaultPath(path.join(scratchBase, guardScratch[0]), '.config/dot-bridge', 'service-catalog.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(pin, 'utf8')), { version: '0.0.0', catalogs: {} });
} finally {
  fs.rmSync(parent, { recursive: true, force: true });
}
