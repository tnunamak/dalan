// Every way in which the trial's first test job can end, and that the trial goes on after each. Real bridge processes.
// A job is queued, claimed, finished or cancelled; one that has ended can be deleted. That a worker finishes it as asked is in dalan-try-test.mjs.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { beginPairing, openSession } from '../src/demo-worker.mjs';
import { dalanBin, liveTry, runCwd, tryUrl } from '../src/test-support/try-world.mjs';

const STAYS_UP = /The bridge stays up\. Ctrl-C stops it\.\n[\s\S]*Leave this terminal and the worker's terminal open\./;
const cli = (run, ...args) => {
  const done = spawnSync(process.execPath, [dalanBin, ...args], { env: { PATH: process.env.PATH, HOME: run.home, DALAN_LOOPBACK: '1', DALAN_AUTH_MODE: 'builtin', DALAN_PORT: String(run.port) }, cwd: runCwd, encoding: 'utf8' });
  assert.equal(done.status, 0, done.stderr);
};
const queued = async run => {
  await Promise.race([run.until(/Waiting for the agent/), run.finished.then(({ error }) => { throw error ?? new Error('the trial ended'); })]);
  return /Job (req_[-\w]+) is queued for your worker/.exec(run.fullOut)[1];
};
const letIn = async run => {
  const url = await tryUrl(run), pairing = await beginPairing(url, { redirect: 'http://localhost:43191/callback', clientName: 'a worker' });
  await run.until(/Approve this connection for worker "local"\? /);
  run.input.write('y\n');
  return openSession(url, await pairing.complete());
};

test('cancelled before a worker was let in: the example is there, the trial says so once, and still lets the worker in', { timeout: 120_000 }, async () => {
  const run = await liveTry('ends-early');
  try {
    const id = await queued(run);
    assert.match(fs.readFileSync(path.join(run.home, 'example/package.json'), 'utf8'), /"name": "shop"/, 'the example is there before the first job is done');
    cli(run, 'cancel', id);
    await run.until(new RegExp(`The test job ${id} was cancelled, so no worker does it\\. The trial goes on without it\\. Your worker can still ask to be let in\\.`));
    await run.until(STAYS_UP); // before the worker is let in, which can also happen from another terminal
    await letIn(run);
    await run.until(/Approved\.\n/);
    assert.equal(run.fullOut.match(/The trial goes on without it/g).length, 1);
    assert.equal(run.fullOut.match(/The bridge stays up/g).length, 1);
    assert.doesNotMatch(run.fullOut, /Waiting for the worker to finish the job|Is this answer right/);
  } finally { await run.close(); }
});

test('cancelled while a worker had it: the trial ends its wait and shows what comes next', { timeout: 120_000 }, async () => {
  const run = await liveTry('ends-claimed');
  try {
    const id = await queued(run), call = await letIn(run);
    await call('claim', { request_id: id, claimant: 'a worker' });
    cli(run, 'cancel', id);
    await run.until(STAYS_UP);
    assert.match(run.fullOut, new RegExp(`The test job ${id} was cancelled, so no worker does it\\. The trial goes on without it\\.\n`));
    assert.doesNotMatch(run.fullOut, /Is this answer right/);
  } finally { await run.close(); }
});

test('cancelled and deleted between two looks: the trial does not read a job for ever that is gone', { timeout: 120_000 }, async () => {
  let run, id = null;
  run = await liveTry('ends-deleted', { beforeCommand: async args => {
    if (!id || args[0] !== 'get' || args[1] !== id) return;
    const gone = id;
    id = null;
    cli(run, 'cancel', gone);
    cli(run, 'delete', gone);
  } });
  try {
    const job = await queued(run);
    await letIn(run);
    await run.until(/Approved\. Waiting for the worker/);
    id = job;
    await run.until(STAYS_UP);
    assert.match(run.fullOut, new RegExp(`The test job ${job} was deleted, so no worker does it\\.`));
  } finally { await run.close(); }
});

test('finished without an answer: the trial shows the reason, asks for no acceptance and goes on', { timeout: 120_000 }, async () => {
  const run = await liveTry('ends-blocked');
  try {
    const id = await queued(run), call = await letIn(run), { claim_id } = await call('claim', { request_id: id, claimant: 'a worker' });
    await call('finish', { request_id: id, claim_id, outcome: 'blocked', summary: 'reason: other, the model is away', result: 'nothing' });
    await run.until(STAYS_UP);
    assert.match(run.fullOut, new RegExp(`Your worker did not complete ${id}\\. Outcome: blocked\\.`));
    assert.doesNotMatch(run.fullOut, /Is this answer right/);
  } finally { await run.close(); }
});
