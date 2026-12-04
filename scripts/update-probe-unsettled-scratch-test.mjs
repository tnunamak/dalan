import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
  const run = (willStop) => {
    let count = 0;
    return probeCandidate(home, {}, repo, {
      scratchBase,
      serviceEnvironment: async () => ({}),
      probeService: async () => ({ ok: true }),
      stopBounds: { termTimeoutMs: 1, killTimeoutMs: 1 },
      spawn() {
        count += 1;
        const child = Object.assign(new EventEmitter(), {
          pid: 1234, exitCode: null, signalCode: null,
          stdout: new EventEmitter(), stderr: new EventEmitter(),
          kill() {
            if (willStop) { this.exitCode = 0; this.emit('close'); }
          },
        });
        if (count === 1) setImmediate(() => {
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
  assert.equal(fs.readdirSync(scratchBase).length, 1);
} finally {
  fs.rmSync(parent, { recursive: true, force: true });
}
