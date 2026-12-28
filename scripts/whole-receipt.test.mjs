// The receipt of a job on the sender's computer is whole or not there, and a note may start with a dash. No bridge runs here.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';

const root = fileURLToPath(new URL('..', import.meta.url)), home = fs.mkdtempSync(path.join(os.tmpdir(), 'whole-receipt-'));
after(() => fs.rmSync(home, { recursive: true, force: true }));
const config = path.join(home, '.config/dot-bridge'), receipts = path.join(home, '.local/share/dot-bridge/receipts');
fs.mkdirSync(config, { recursive: true, mode: 0o700 });
fs.writeFileSync(path.join(config, 'workers.json'), JSON.stringify({ workers: { dot: { connections: [{ issuer: 'https://fixture.invalid', subject: 'fixture', client_id: 'fixture' }] } } }), { mode: 0o600 });
// Writes half of the receipt; then the disk is full, or the command is killed.
const cut = path.join(home, 'cut.cjs');
fs.writeFileSync(cut, `const fs = require('node:fs'), write = fs.writeSync;
const half = (fd, text) => { write(fd, text.slice(0, text.length >> 1)); if (process.env.FIXTURE_CUT === 'kill') process.kill(process.pid, 'SIGKILL'); throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }); };
for (const name of ['writeSync', 'writeFileSync']) { const real = fs[name]; fs[name] = (to, text, ...rest) => typeof to === 'number' && /^\\{"request_id"/.test(text) ? half(to, text) : real(to, text, ...rest); }
require('node:module').syncBuiltinESMExports();`);
const env = { ...process.env, HOME: home, DALAN_CONSUMER: 'owner-digest', DOT_BRIDGE_PORT: '1' };
for (const name of ['DALAN_HOME', 'DOT_BRIDGE_HOME', 'CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID', 'T3CODE_THREAD_ID']) delete env[name];
const dalan = (args, input, more = {}) => spawnSync(process.execPath, [...(more.FIXTURE_CUT ? ['--require', cut] : []), 'bin/dalan.mjs', ...args], { cwd: root, env: { ...env, ...more }, input, encoding: 'utf8', timeout: 20000 });

for (const how of ['full', 'kill']) test(`a job whose receipt was cut (${how}) can be sent again with the same ID`, () => {
  const job = JSON.stringify({ schema_version: 1, request_id: `req_whole_receipt_${how}`, brief: 'Look at this', inputs: [], expected_output: 'findings', execution_scope: 'read-only' });
  const first = dalan(['submit', '--stdin', '--json'], job, { FIXTURE_CUT: how });
  if (how === 'kill') assert.equal(first.signal, 'SIGKILL', first.stderr); else assert.match(first.stderr, /no space left|disk/i);
  const saved = () => fs.readdirSync(receipts).filter(name => name.endsWith('.json'));
  const before = saved().length;
  const second = dalan(['submit', '--stdin', '--json'], job);
  assert.doesNotMatch(second.stderr, /JSON|Unexpected end/); assert.equal(saved().length, before + 1);
  for (const name of saved()) { const file = path.join(receipts, name); assert.match(JSON.parse(fs.readFileSync(file, 'utf8')).token, /^[a-f0-9]{64}$/); assert.equal(fs.statSync(file).mode & 0o777, 0o600); }
});

test('a note that starts with a dash is refused with the way to send it', () => {
  const note = dalan(['note', 'req_whole_receipt_full', '- check the second file']);
  assert.notEqual(note.status, 0); assert.match(note.stderr, /dash.*standard input.* note req_whole_receipt_full --stdin/);
});
