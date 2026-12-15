// The CLI shows a settlement_capacity_full refusal's typed fields exactly as the bridge sent them (v3 W4.1).
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { adminSocketPath, ensureAdminSocketDir } from '../src/admin-socket.mjs';
import { defaultPath } from '../src/paths.mjs';

async function runCli(refusal, ...args) {
  const home = await mkdtemp(join(tmpdir(), 'w4cc-'));
  const data = defaultPath(home, '.local/share/dot-bridge');
  const socket = adminSocketPath(data);
  const server = createServer((req, res) => {
    req.resume();
    req.on('end', () => { res.writeHead(400, { 'content-type': 'application/json' }); res.end(JSON.stringify(refusal)); });
  });
  try {
    await mkdir(data, { recursive: true, mode: 0o700 });
    await mkdir(defaultPath(home, '.config/dot-bridge'), { recursive: true, mode: 0o700 });
    await writeFile(defaultPath(home, '.config/dot-bridge/operator.key'), 'k'.repeat(32), { mode: 0o600 });
    ensureAdminSocketDir(socket);
    server.listen(socket);
    await once(server, 'listening');
    const env = { PATH: process.env.PATH, HOME: home, DALAN_HOME: home };
    return await new Promise(done => execFile(process.execPath, ['bin/dalan.mjs', ...args, '--json'], { env, timeout: 15_000 },
      (error, stdout, stderr) => done({ code: error?.code ?? 0, stderr })));
  } finally { server.close(); await rm(home, { recursive: true, force: true }); }
}
const body = stderr => JSON.parse(stderr.trim().split('\n').at(-1));

test('A relationship-scope capacity refusal shows its scope and no invented subreason', async () => {
  const r = await runCli({ error: 'settlement_capacity_full: relationship full', code: 'settlement_capacity_full', scope: 'relationship' }, 'settlement', 'reconcile', 'req_held_0001');
  const out = body(r.stderr);
  assert.equal(out.code, 'settlement_capacity_full');
  assert.equal(out.scope, 'relationship');
  assert.equal('subreason' in out, false, JSON.stringify(out));
});

test('A repair-held capacity refusal keeps its subreason and no scope', async () => {
  const r = await runCli({ error: 'settlement_capacity_full: held', code: 'settlement_capacity_full', subreason: 'repair_held_capacity' }, 'settlement', 'reconcile', 'req_held_0001');
  const out = body(r.stderr);
  assert.deepEqual([out.code, out.subreason, 'scope' in out], ['settlement_capacity_full', 'repair_held_capacity', false]);
});
