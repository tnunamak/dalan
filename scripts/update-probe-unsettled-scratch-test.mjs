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
  const ambient = {
    HOME: path.join(parent, 'ambient-user'), DALAN_HOME: path.join(parent, 'ambient-service'),
    DALAN_BIND_HOST: '192.0.2.42', DALAN_PORT: '43210', DALAN_CATALOG_PROFILE: 'questions-v1',
  };
  const assertProbeEnv = env => {
    assert.equal(env.HOME, env.DALAN_HOME, 'both home variables must designate one probe scratch');
    assert.equal(path.dirname(env.HOME), scratchBase, 'probe scratch must be owned by this fixture');
    assert.match(path.basename(env.HOME), /^dalan-candidate-/);
    assert.notEqual(env.HOME, ambient.HOME);
    assert.notEqual(env.DALAN_HOME, ambient.DALAN_HOME);
    assert.equal(env.DALAN_BIND_HOST, '127.0.0.1', 'probe must bind to loopback');
    assert.equal(env.DALAN_PORT, '0', 'probe must request an ephemeral port');
    assert.equal(env.DALAN_CATALOG_PROFILE, ambient.DALAN_CATALOG_PROFILE, 'the permitted catalog setting survives');
  };
  const successfulEnvironments = [];
  const run = (willStop, guardCloses = true, guard = null, environments = []) => {
    let count = 0;
    return probeCandidate(home, {}, repo, {
      scratchBase,
      serviceEnvironment: async () => ({ ...ambient }),
      probeService: async (probeHome) => {
        assert.equal(guard, null, 'an unsettled catalog guard must not reach the ordinary probe');
        assert.equal(environments.length, 2, 'the guard and serving process both started');
        assert.equal(probeHome, environments[1].HOME, 'service probe uses the serving child scratch');
        return { ok: true };
      },
      guardTimeoutMs: 150,
      stopBounds: { termTimeoutMs: 1, killTimeoutMs: 1 },
      spawn(_command, _args, { env }) {
        assertProbeEnv(env);
        if (environments.length) assert.equal(env.HOME, environments[0].HOME, 'both children must share the guard scratch');
        environments.push({ ...env });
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
  assert.deepEqual(await run(true, true, null, successfulEnvironments), { ok: true });
  assert.equal(successfulEnvironments.length, 2);
  assert.throws(() => assertProbeEnv({ ...successfulEnvironments[1], HOME: ambient.HOME, DALAN_HOME: ambient.HOME }),
    /probe scratch must be owned by this fixture/);
  assert.throws(() => assertProbeEnv({ ...successfulEnvironments[0], DALAN_PORT: ambient.DALAN_PORT }), /ephemeral port/);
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
