// The first job that an agent sends through its tools, from a session that this Dalan has no record of, as in a trial.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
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

test('a send that itself names the session or how the result returns is still refused when that cannot be done', async t => {
  const w = await world();
  for (const wish of [{ consumer: `session:claude:${SESSION}` }, { return_to: 'none' }, { return_to: `resume:claude:${SESSION}` }]) {
    const { refused, value } = await call(t, w, 'dalan_submit', { brief: 'mode:answer', worker: 'w1', execution: 'none', ...wish });
    assert.equal(refused, true, JSON.stringify(value));
    assert.equal(value.code, 'consumer_unreachable');
  }
});
