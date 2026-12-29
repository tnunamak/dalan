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
async function wait(answers, ids = IDS) {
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
  const child = spawn(process.execPath, ['bin/dalan.mjs', 'wait', ...ids, '--timeout', '60', '--json'], { env });
  let stdout = '', stderr = '';
  child.stdout.on('data', b => { stdout += b; }); child.stderr.on('data', b => { stderr += b; });
  const code = await new Promise(resolve => child.on('close', resolve));
  server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  return { code, stderr, asked, value: stdout ? JSON.parse(stdout) : null };
}
const say = (status, id, more = {}) => res => res.end(JSON.stringify({ request_id: id, status, ...more }));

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
