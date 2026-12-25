// The first job that an agent sends through its tools, from a session that this Dalan has no record of, as in a trial.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { defaultPath } from './paths.mjs';
import { stopChild } from './test-support/process.mjs';
import { bin, world } from './test-support/worker-run-world.mjs';

// One tool call through the real program, in a Claude Code session of its own.
async function call(t, w, name, args) {
  const { DALAN_CONSUMER, NODE_OPTIONS, CODEX_THREAD_ID, ...env } = w.cliEnv;
  const child = spawn(process.execPath, [bin, 'mcp'], { cwd: w.seen, env: { ...env, CLAUDE_CODE_SESSION_ID: SESSION }, stdio: ['pipe', 'pipe', 'ignore'] });
  t.after(() => stopChild(child));
  const reply = new Promise((resolve, reject) => {
    let out = '';
    child.once('close', () => reject(new Error(`no reply: ${out}`)));
    child.stdout.on('data', chunk => { out += chunk; const found = out.split('\n').slice(0, -1).map(line => JSON.parse(line)).find(frame => frame.id === 2); if (found) resolve(found.result); });
  });
  for (const frame of [{ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'x', version: '1' } } },
    { method: 'notifications/initialized' }, { id: 2, method: 'tools/call', params: { name, arguments: args } }]) child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`);
  const result = await reply;
  child.stdin.end();
  return { refused: result.isError === true, value: JSON.parse(result.content[0].text) };
}
const SESSION = randomUUID();

test('a first job is accepted, says how its result comes back, and is not sent twice', async t => {
  const w = await world(), job = { brief: 'mode:answer', worker: 'w1', execution: 'none' };
  const first = await call(t, w, 'dalan_submit', job), id = first.value.request_id;
  t.after(() => w.cli('cancel', id).catch(() => {}));
  assert.equal(first.refused, false, JSON.stringify(first.value));
  assert.equal(first.value.status, 'queued');
  assert.match(first.value.result_return, new RegExp(`^Nobody is woken when the result is there\\. Call dalan_wait with request_id ${id} now`));
  const again = await call(t, w, 'dalan_submit', job);
  assert.equal(again.refused, false, JSON.stringify(again.value));
  assert.equal(again.value.request_id, id);
  assert.equal(again.value.duplicate, true);
  assert.match(again.value.result_return, /^Nobody is woken/);
  assert.equal(JSON.parse(await w.cli('jobs', '--json', '--status', 'queued')).jobs.length, 1);
});

test('a forecast gives the answer that the send gets, and stores nothing', async t => {
  const w = await world(), job = { brief: 'mode:answer', worker: 'w1', execution: 'none' };
  const jobs = async () => JSON.parse(await w.cli('jobs', '--json')).jobs.length;
  const before = await jobs();
  const forecast = await call(t, w, 'dalan_forecast', job);
  assert.equal(forecast.refused, false, JSON.stringify(forecast.value));
  assert.notEqual(forecast.value.verdict, 'reject', JSON.stringify(forecast.value));
  assert.doesNotMatch(JSON.stringify(forecast.value), /consumer_unreachable|Nobody is woken/);
  assert.equal(await jobs(), before);
  const sent = await call(t, w, 'dalan_submit', job);
  t.after(() => w.cli('cancel', sent.value.request_id).catch(() => {}));
  assert.equal(sent.refused, false, JSON.stringify(sent.value));
  const named = await call(t, w, 'dalan_forecast', { ...job, consumer: `session:claude:${SESSION}` });
  assert.match(JSON.stringify(named.value), /consumer_unreachable/, 'a wish of its own is refused in the forecast too');
});

test('a send that itself names the session or how the result returns is still refused when that cannot be done', async t => {
  const w = await world();
  for (const wish of [{ consumer: `session:claude:${SESSION}` }, { return_to: 'none' }, { return_to: `resume:claude:${SESSION}` }]) {
    const { refused, value } = await call(t, w, 'dalan_submit', { brief: 'mode:answer', worker: 'w1', execution: 'none', ...wish });
    assert.equal(refused, true, JSON.stringify(value));
    assert.equal(value.code, 'consumer_unreachable');
  }
});

test('an ID that is taken is refused: by another session\'s job, and for other content', async t => {
  const w = await world(), id = `req_first_${randomUUID().slice(0, 8)}`, file = path.join(defaultPath(w.home, '.local/share/dot-bridge'), 'bridge.db');
  const job = brief => ({ worker: 'w1', execution: 'none', assignment: { schema_version: 1, request_id: id, brief, inputs: [], expected_output: 'A result.', execution_scope: 'read-only' } });
  const kept = to => {
    const db = new DatabaseSync(file, { timeout: 5000 });
    try {
      if (to) db.prepare('UPDATE assignments SET consumer=? WHERE request_id=?').run(to, id);
      return { ...db.prepare('SELECT consumer, payload FROM assignments WHERE request_id=?').get(id) };
    } finally { db.close(); }
  };
  const first = await call(t, w, 'dalan_submit', job('mode:answer'));
  t.after(() => w.cli('cancel', id).catch(() => {}));
  assert.equal(first.refused, false, JSON.stringify(first.value));
  assert.match(first.value.result_return, /^Nobody is woken/);
  const refused = async (brief, why) => {
    const { refused, value } = await call(t, w, 'dalan_submit', job(brief));
    assert.equal(refused, true, JSON.stringify(value));
    assert.match(JSON.stringify(value), why);
    assert.doesNotMatch(JSON.stringify(value), /Nobody is woken/);
  };
  await refused('mode:other', /conflict/);
  const other = kept(`session:claude:${randomUUID()}`);
  assert.match(other.payload, /mode:answer/);
  await refused('mode:answer', /consumer_changed/);
  assert.deepEqual(kept(), other);
});

test('a dry run says nothing about a result that will not come', async t => {
  const { value } = await call(t, await world(), 'dalan_submit', { brief: 'mode:answer', worker: 'w1', execution: 'none', dry_run: true });
  assert.doesNotMatch(JSON.stringify(value), /Nobody is woken/);
});
