#!/usr/bin/env node
import { managedControl } from '../src/activation-admission.mjs';
import { defaultPath } from '../src/paths.mjs';
import { readEnv } from '../src/env.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { bridgeHealth } from '../src/host-health.mjs';
import { adminSocketPath } from '../src/admin-socket.mjs';

const root = defaultPath(os.homedir(),'.local/share/dot-bridge');
const control=managedControl(os.homedir());
const healthFile = control ? path.join(control,'client','health.json')
  : readEnv('DALAN_HEALTH_FILE') || path.join(root, 'health.json');
const temporary = `${healthFile}.${process.pid}`;
try {
  const health = await bridgeHealth({ socketPath: adminSocketPath(root), drainerFile: readEnv('DALAN_DRAINER_HEALTH_FILE') });
  fs.writeFileSync(temporary, JSON.stringify(health) + '\n', { mode: 0o600 });
  fs.renameSync(temporary, healthFile);
} catch {
  fs.rmSync(temporary, { force: true });
  fs.rmSync(healthFile, { force: true });
  console.error('dalan-heartbeat: local health check failed');
  process.exitCode = 1;
}
if (!process.exitCode) {
  try {
    const { stdout } = await promisify(execFile)(process.execPath, [fileURLToPath(new URL('./dot-deadman.mjs', import.meta.url)), 'heartbeat'], {
      env: { ...process.env, DALAN_HEALTH_FILE: healthFile, DOT_BRIDGE_HEALTH_FILE: healthFile }, timeout: 10000,
    });
    process.stdout.write(stdout);
  } catch {
    console.error('dalan-heartbeat: external heartbeat failed');
    process.exitCode = 1;
  }
}
