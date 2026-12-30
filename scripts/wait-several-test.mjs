// `dalan wait ID ID …` against a stand-in bridge: it waits side by side, stops early for a question, and names a failed read.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-several-'));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));
const IDS = ['req_several_01', 'req_several_02', 'req_several_03'];
let count = 0;
// answers: ID -> function that writes the reply. A missing one never answers, like a job that is still running.
async function wait(answers, ids = IDS, seconds = '60') {
  const home = path.join(tmp, `h${count++}`); fs.mkdirSync(home);
  const env = { ...process.env, HOME: home, DALAN_HOME: home, NO_COLOR: '1' }; delete env.npm_command;
  const root = spawnSync(process.execPath, ['bin/dalan.mjs', 'paths', '--data-root'], { env, encoding: 'utf8' }).stdout.trim();
  fs.mkdirSync(path.join(root, 'receipts'), { recursive: true, mode: 0o700 });
  for (const id of IDS) fs.writeFileSync(path.join(root, 'receipts', createHash('sha256').update(id).digest('hex') + '.json'),
    JSON.stringify({ request_id: id, token: 't'.repeat(64), body: '', delivery: 'none' }) + '\n', { mode: 0o600 });
  const asked = [], server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname !== '/wait') { res.statusCode = 404; return res.end('{"error":"not here"}'); }
    const id = url.searchParams.get('id'); asked.push([id, url.searchParams.get('peek'), url.searchParams.get('reader')]);
    res.setHeader('content-type', 'application/json');
    answers[id]?.(res, asked);
  });
  await new Promise(resolve => server.listen(path.join(root, 'admin.sock'), resolve));
  const child = spawn(process.execPath, ['bin/dalan.mjs', 'wait', ...ids, '--timeout', seconds, '--json'], { env });
  let stdout = '', stderr = '';
  child.stdout.on('data', b => { stdout += b; }); child.stderr.on('data', b => { stderr += b; });
  const code = await new Promise(resolve => child.on('close', resolve));
  server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  return { code, stderr, asked, value: stdout ? JSON.parse(stdout) : null };
}
const say = (status, id, more = {}) => res => res.end(JSON.stringify({ request_id: id, status, ...more }));

// Started here, because it takes 21 seconds: the other tests run meanwhile.
const silentFrom = Date.now(), silent = wait({}, [IDS[0]], '1').then(out => ({ ...out, ms: Date.now() - silentFrom }));

test('it asks for every job at once, marks nothing read and returns states without worker text', async () => {
  // No reply before all three have asked: a wait that goes one by one would hang here.
  const held = [], hold = id => (res, asked) => { held.push([res, id]); if (asked.length === 3) for (const [r, i] of held) say('finished', i, { report_summary: 'worker text' })(r); };
  const out = await wait(Object.fromEntries(IDS.map(id => [id, hold(id)])));
  assert.equal(out.code, 0, out.stderr);
  assert.deepEqual(out.value, { status: 'finished', jobs: IDS.map(request_id => ({ request_id, status: 'finished' })), open: [] });
  assert.ok(out.asked.every(([, peek, reader]) => peek === '1' && reader === null), JSON.stringify(out.asked));
});

test('a question ends the wait while other jobs still run', { timeout: 30_000 }, async () => {
  const out = await wait({ [IDS[1]]: say('question', IDS[1]) });
  assert.equal(out.code, 3, out.stderr);
  assert.equal(out.value.status, 'question');
  assert.deepEqual(out.value.jobs.map(job => job.status), ['timeout', 'question', 'timeout']);
  assert.deepEqual(out.value.open, IDS);
});

test('a read that fails ends the wait with that error, and one ID given twice is one job', { timeout: 30_000 }, async () => {
  const failed = await wait({ [IDS[0]]: res => { res.statusCode = 403; res.end('{"error":"this job is not yours"}'); } });
  assert.equal(failed.code, 1);
  assert.match(failed.stderr, /this job is not yours/);
  const twice = await wait({ [IDS[0]]: say('finished', IDS[0]) }, [IDS[0], IDS[0]]);
  assert.equal(twice.code, 0, twice.stderr);
  assert.equal(twice.asked.length, 1);
  assert.equal(twice.value.jobs.length, 1);
});

test('a restart of Dalan in the middle does not end the wait, for one job or several', { timeout: 60_000 }, async () => {
  for (const ids of [[IDS[0]], IDS.slice(0, 2)]) {
    // The first call of each job loses its connection, as when the bridge stops. Then Dalan says twice that it is not ready yet.
    const calls = new Map(), flaky = id => (res, asked) => { calls.set(id, (calls.get(id) ?? 0) + 1); const n = calls.get(id); if (n === 1) res.destroy();
      else if (n < 4) { res.statusCode = 503; res.end(JSON.stringify({ code: n === 2 ? 'bridge_quiescing' : 'service_updating', error: 'wait a moment' })); } else say('cancelled', id)(res, asked); };
    const out = await wait(Object.fromEntries(ids.map(id => [id, flaky(id)])), ids);
    assert.equal(out.value?.status, 'cancelled', out.stderr);
    assert.deepEqual([...calls.values()], ids.map(() => 4));
  }
});

test('a Dalan that is not running at the start is reported at once', { timeout: 30_000 }, () => {
  const home = path.join(tmp, 'off'); fs.mkdirSync(home);
  const env = { ...process.env, HOME: home, DALAN_HOME: home, NO_COLOR: '1' }; delete env.npm_command;
  const root = spawnSync(process.execPath, ['bin/dalan.mjs', 'paths', '--data-root'], { env, encoding: 'utf8' }).stdout.trim();
  fs.mkdirSync(path.join(root, 'receipts'), { recursive: true, mode: 0o700 });
  for (const id of IDS) fs.writeFileSync(path.join(root, 'receipts', createHash('sha256').update(id).digest('hex') + '.json'), JSON.stringify({ request_id: id, token: 't'.repeat(64), body: '', delivery: 'none' }) + '\n', { mode: 0o600 });
  for (const ids of [IDS.slice(0, 1), IDS]) {
    const from = Date.now(), run = spawnSync(process.execPath, ['bin/dalan.mjs', 'wait', ...ids, '--timeout', '60'], { env, encoding: 'utf8' });
    assert.notEqual(run.status, 0); assert.ok(Date.now() - from < 5000, `took ${Date.now() - from} ms`);
  }
});

test('waiting through a restart keeps to its own time and to what a restart needs', async () => {
  const { waitThroughRestart } = await import('../src/admin-http-client.mjs');
  let time = 0; const clock = { now: () => time, sleep: async ms => { time += ms; } }, lost = code => Object.assign(new Error('gone'), { kind: 'transport', code });
  await assert.rejects(waitThroughRestart(async () => { throw lost('ECONNREFUSED'); }, 600, clock), /gone/); assert.equal(time, 0, 'not running at the start: said at once');
  const left = []; let n = 0;
  assert.equal(await waitThroughRestart(async seconds => { left.push(seconds); if (!n++) { time += 400_000; throw lost(); } if (n < 5) throw lost('ECONNREFUSED'); return 'done'; }, 600, clock), 'done');
  assert.deepEqual(left, [600, 198, 196, 194, 192], 'it asks again with the time that is left');
  time = 0; n = 0; await assert.rejects(waitThroughRestart(async () => { if (!n++) time += 400_000; throw lost(); }, 3600, clock), /gone/); assert.equal(time, 550_000, 'two and a half minutes away is not a restart');
  time = 0; await assert.rejects(waitThroughRestart(async () => { throw Object.assign(new Error('not yours'), { kind: 'http', http_status: 403 }); }, 600, clock), /not yours/); assert.equal(time, 0);
});

test('a wait for one job ends by itself when Dalan takes the call and never answers', { timeout: 60_000 }, async () => {
  const out = await silent;
  assert.notEqual(out.code, 0); assert.match(out.stderr, /did not answer/); assert.ok(out.ms < 40_000, `took ${out.ms} ms`);
});
