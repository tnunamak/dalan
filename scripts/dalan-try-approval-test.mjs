// `dalan try` while a person answers for a worker: the answer goes to the code on the screen, also when it changes meanwhile.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { beginPairing, workJob } from '../src/demo-worker.mjs';
import { dalanBin, liveTry, runCwd, scrub, sleepMs, tryUrl } from '../src/test-support/try-world.mjs';

test('an approval goes to the code on the screen, never to a newer one that began meanwhile', { timeout: 120_000 }, async () => {
  const run = await liveTry('stale-approval');
  try {
    const url = await tryUrl(run);
    const jobId = (await run.until(/Job (req_[-\w]+) is queued for your worker/))[1];
    await run.until(/Waiting for your worker/);
    const first = await beginPairing(url, { redirect: 'http://localhost:43171/callback', clientName: 'first', timeoutMs: 500 });
    await run.until(new RegExp(`code\\s+${first.code}`));
    await run.until(/Approve this connection for worker "local"\? /);
    const second = await beginPairing(url, { redirect: 'http://localhost:43172/callback', clientName: 'second' });
    run.input.write('y\n');
    await run.until(/Approved\. Waiting for the worker to finish the job\./);
    assert.ok(!run.out.includes(second.code), 'the newer code was not offered in place of the one that was answered');
    await run.until(new RegExp(`code\\s+${second.code}`));
    await run.until(/More than one sign-in has asked for this worker/);
    assert.equal(await Promise.race([run.finished, sleepMs(300).then(() => 'running')]), 'running', `the bridge was stopped\n${scrub(run.out)}`);
    run.out = run.out.slice(run.out.lastIndexOf(second.code));
    await run.until(/Approve this connection for worker "local"\? /);
    // The first sign-in is current now. The command to approve the second one later does not end it by itself.
    run.input.write('n\n');
    await run.until(/Not approved\. Approve later with:\n  DALAN_HOME=(?:(?!--replace)[^\n])*\nadd --replace to end the current sign-in\n/);
    await workJob(url, await first.complete(), jobId, { claimant: 'stand-in', report: 'bridge first report' });
    await run.until(/Your worker finished req_[-\w]+\. Report:\n  \| bridge first report/);
    run.input.end();
    assert.deepEqual(await run.finished, {});
  } finally { await run.close(); }
});

test('an approval answered after the attempt was withdrawn is refreshed, not fatal', { timeout: 120_000 }, async () => {
  const run = await liveTry('withdrawn-approval');
  try {
    const url = await tryUrl(run);
    const jobId = (await run.until(/Job (req_[-\w]+) is queued for your worker/))[1];
    await run.until(/Waiting for your worker/);
    const first = await beginPairing(url, { redirect: 'http://localhost:43181/callback', clientName: 'first', timeoutMs: 500 });
    await run.until(new RegExp(`code\\s+${first.code}`));
    await run.until(/Approve this connection for worker "local"\? /);
    // Another terminal clears the unapproved attempts while the question is open.
    const reset = spawnSync(process.execPath, [dalanBin, 'connect', 'reset'], { env: { PATH: process.env.PATH, HOME: run.home, DALAN_LOOPBACK: '1', DALAN_AUTH_MODE: 'builtin', DALAN_PORT: String(run.port) }, cwd: runCwd, encoding: 'utf8' });
    assert.equal(reset.status, 0, reset.stderr);
    run.input.write('y\n');
    await run.until(/no longer waiting/);
    await run.until(/No other new attempt is waiting\. Start the sign-in again in your worker; its new code appears here\./);
    assert.equal(await Promise.race([run.finished, sleepMs(500).then(() => 'running')]), 'running', `the bridge was stopped\n${scrub(run.out)}`);
    run.out = '';
    const second = await beginPairing(url, { redirect: 'http://localhost:43182/callback', clientName: 'second' });
    await run.until(new RegExp(`code\\s+${second.code}`));
    await run.until(/Approve this connection for worker "local"\? /);
    run.input.write('y\n');
    await workJob(url, await second.complete(), jobId, { claimant: 'stand-in', report: 'bridge first report' });
    await run.until(/Your worker finished req_[-\w]+\. Report:\n  \| bridge first report/);
    run.input.end();
    assert.deepEqual(await run.finished, {});
  } finally { await run.close(); }
});

// The owner answers y; `try` has re-read the pending list and found the attempt current. The state then changes in the one
// moment before the approve command runs: the hook below fires after the prompt and after that re-read.
async function approveRaceRun(name, change) {
  let hook = null;
  const run = await liveTry(name, { beforeCommand: async args => { if (args[1] === 'approve' && hook) { const fire = hook; hook = null; await fire(); } } });
  const url = await tryUrl(run);
  const jobId = (await run.until(/Job (req_[-\w]+) is queued for your worker/))[1];
  await run.until(/Waiting for your worker/);
  const first = await beginPairing(url, { redirect: 'http://localhost:43191/callback', clientName: 'first', timeoutMs: 500 });
  await run.until(new RegExp(`code\\s+${first.code}`));
  await run.until(/Approve this connection for worker "local"\? /);
  const second = { pairing: null };
  hook = () => change({ run, url, second });
  run.input.write('y\n');
  await run.until(/no longer waiting/);
  assert.equal(await Promise.race([run.finished, sleepMs(300).then(() => 'running')]), 'running', `the bridge was stopped\n${scrub(run.out)}`);
  assert.doesNotMatch(run.out, /Approved\. Waiting/, 'the changed attempt was not approved');
  return { run, url, jobId, second };
}

test('an approval answered after the attempt expired says it expired and names the command to start a new one', { timeout: 120_000 }, async () => {
  let offset = 0;
  const clock = { now: () => Date.now() + offset, sleep: ms => sleepMs(Math.min(ms, 200)) };
  let hook = null;
  const run = await liveTry('expired-approval', { clock, beforeCommand: async args => { if (args[1] === 'approve' && hook) { const fire = hook; hook = null; await fire(); } } });
  try {
    const url = await tryUrl(run);
    await run.until(/Job (req_[-\w]+) is queued for your worker/);
    await run.until(/Waiting for your worker/);
    const first = await beginPairing(url, { redirect: 'http://localhost:43201/callback', clientName: 'first', timeoutMs: 500 });
    await run.until(new RegExp(`code\\s+${first.code}`));
    await run.until(/Approve this connection for worker "local"\? /);
    // Ten minutes pass: the bridge drops the attempt and the owner's clock moves on with it.
    hook = () => {
      const found = spawnSync('find', [run.home, '-name', 'as.sqlite'], { encoding: 'utf8' }).stdout.trim().split('\n')[0];
      const db = new DatabaseSync(found);
      db.prepare('UPDATE pairings SET expires_at=?').run(Date.now() - 1000);
      db.close();
      offset += 11 * 60_000;
    };
    run.input.write('y\n');
    await run.until(/That attempt expired after 10 minutes\./);
    assert.doesNotMatch(run.out, /no longer waiting/, 'an expired attempt is not called stale');
    await run.until(/connect start --worker local/);
    assert.match(run.out, /Start the sign-in again in your worker/);
  } finally { await run.close(); }
});

test('an attempt that vanishes between the re-read and the approval is refreshed, not fatal', { timeout: 120_000 }, async () => {
  const { run, url, jobId } = await approveRaceRun('vanish-between', async ({ run }) => {
    const reset = spawnSync(process.execPath, [dalanBin, 'connect', 'reset'], { env: { PATH: process.env.PATH, HOME: run.home, DALAN_LOOPBACK: '1', DALAN_AUTH_MODE: 'builtin', DALAN_PORT: String(run.port) }, cwd: runCwd, encoding: 'utf8' });
    assert.equal(reset.status, 0, reset.stderr);
  });
  try {
    run.out = '';
    const next = await beginPairing(url, { redirect: 'http://localhost:43192/callback', clientName: 'next' });
    await run.until(new RegExp(`code\\s+${next.code}`));
    await run.until(/Approve this connection for worker "local"\? /);
    run.input.write('y\n');
    await workJob(url, await next.complete(), jobId, { claimant: 'stand-in', report: 'bridge first report' });
    await run.until(/Your worker finished req_[-\w]+\. Report:\n  \| bridge first report/);
    run.input.end();
    assert.deepEqual(await run.finished, {});
  } finally { await run.close(); }
});

// The bridge approves a native attempt by its own code and never refuses it for a newer one. The owner answered y to the
// code on screen, so that code is approved; the attempt that began meanwhile is asked next.
test('a native attempt that a newer one follows before the approval runs is approved by its own code, then the newer is asked', { timeout: 120_000 }, async () => {
  let hook = null;
  const run = await liveTry('newer-between', { beforeCommand: async args => { if (args[1] === 'approve' && hook) { const fire = hook; hook = null; await fire(); } } });
  try {
    const url = await tryUrl(run);
    const jobId = (await run.until(/Job (req_[-\w]+) is queued for your worker/))[1];
    await run.until(/Waiting for your worker/);
    const first = await beginPairing(url, { redirect: 'http://localhost:43191/callback', clientName: 'first', timeoutMs: 500 });
    await run.until(new RegExp(`code\\s+${first.code}`));
    await run.until(/Approve this connection for worker "local"\? /);
    let second = null;
    hook = async () => { second = await beginPairing(url, { redirect: 'http://localhost:43193/callback', clientName: 'second' }); };
    run.input.write('y\n');
    await run.until(/Approved\. Waiting for the worker to finish the job\./);
    assert.doesNotMatch(run.out, /no longer waiting/);
    await run.until(new RegExp(`code\\s+${second.code}`));
    run.out = run.out.slice(run.out.lastIndexOf(second.code));
    await run.until(/Approve this connection for worker "local"\? /);
    run.input.write('y\n');
    await workJob(url, await second.complete(), jobId, { claimant: 'stand-in', report: 'bridge first report' });
    await run.until(/Your worker finished req_[-\w]+\. Report:\n  \| bridge first report/);
    run.input.end();
    assert.deepEqual(await run.finished, {});
  } finally { await run.close(); }
});
