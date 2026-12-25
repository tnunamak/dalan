#!/usr/bin/env node
// A worker whose own computer is full cannot start a shell. Its next jobs that need commands go to another worker, and the
// sender and the owner are told. A real bridge on a frozen clock with two workers that both ask for work.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ClockedBridge } from './w6a-clocked-bridge.mjs';
import { ableFirst } from '../src/worker-commands.mjs';

const FULL = 'reason: other, the shell fails before the command starts: No space left on device (os error 28)';
const job = id => JSON.stringify({ schema_version: 1, request_id: id, brief: 'Measure one thing.', inputs: [], expected_output: 'One number', execution_scope: 'read-only' });

test('a worker that could not run commands gets no job that needs them for an hour, or until it shows a command that ran', { timeout: 100_000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'cannot-run-'));
  const bridge = new ClockedBridge(root, { alpha: {}, beta: {} });
  t.after(async () => { await bridge.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  await bridge.start();
  const alpha = await bridge.pair('alpha'), beta = await bridge.pair('beta');
  const ask = async () => { for (let i = 0; i < 4; i++) { for (const w of [alpha, beta]) await bridge.tool(w.access, 'list_pending', {}); bridge.advance(1); await bridge.tick(); } };
  let n = 0;
  const send = (execution, ...more) => {
    const run = bridge.cli(['submit', '--stdin', '--json', '--execution', execution, '--consumer', 'owner-digest', ...more], job(`req_cannot_run_${++n}`));
    assert.equal(run.code, 0, run.stderr + run.stdout);
    const id = `req_cannot_run_${n}`, row = bridge.sql(`SELECT target_worker w FROM assignments WHERE request_id='${id}'`)[0];
    return { id, worker: row?.w ?? null, reply: run.stdout + run.stderr };
  };
  const end = async (who, id, report) => {
    const answer = await bridge.tool(who.access, 'claim', { request_id: id, claimant: 'run', acquisition_id: `acq-${id}` });
    assert.match(answer.text, /claim_id/, JSON.stringify(answer).slice(0, 600));
    const claim = JSON.parse(answer.text);
    const done = await bridge.tool(who.access, 'finish', { request_id: id, claim_id: claim.claim_id, result: 'See the summary.', ...report });
    assert.match(done.text, /"ok":true|recorded|receipt/, done.text);
  };
  const drop = sent => bridge.cli(['cancel', sent.id]);
  await ask();

  // A block for another reason changes nothing.
  await end(alpha, send('worker', '--worker', 'alpha').id, { outcome: 'blocked', summary: 'reason: tests_not_runnable, the job allows no command' });
  const before = send('worker', '--worker', 'alpha');
  assert.doesNotMatch(before.reply, /could not run commands/);
  await end(alpha, before.id, { outcome: 'blocked', summary: FULL });
  await ask();

  for (let i = 0; i < 2; i++) { const sent = send('worker'); assert.equal(sent.worker, 'beta', 'the other worker gets the job'); assert.doesNotMatch(sent.reply, /could not run commands/); drop(sent); }
  const named = send('worker', '--worker', 'alpha');
  assert.equal(named.worker, 'alpha', 'a named worker keeps its job');
  assert.match(named.reply, /alpha could not run commands at \d\d:\d\d UTC \(no space left\), and this job needs them\. It can still read and write code\. Worker \\"beta\\" has not reported this/);
  const preview = send('worker', '--worker', 'alpha', '--dry-run');
  assert.match(preview.reply, /alpha could not run commands/);
  const reading = send('none', '--worker', 'alpha');
  assert.doesNotMatch(reading.reply, /could not run commands/, 'a job without commands is sent as before');
  assert.match(bridge.cli(['status', '--all']).stdout, /Worker alpha could not run commands at \d\d:\d\d UTC \(no space left\)/);
  assert.match(bridge.cli(['status']).stdout, /alpha could not run commands at/);

  // A job that it completes proves nothing; a command with its exit code does.
  await end(alpha, reading.id, { outcome: 'completed', summary: 'read' });
  assert.match(bridge.cli(['status', '--all']).stdout, /alpha could not run commands/);
  await end(alpha, named.id, { outcome: 'completed', summary: 'measured', runs: [{ command: 'df', exit_code: 0, output_tail: '' }] });
  assert.doesNotMatch(bridge.cli(['status', '--all']).stdout, /could not run commands/);

  // Full again: after an hour without news the next job is let through.
  await end(alpha, send('worker', '--worker', 'alpha').id, { outcome: 'blocked', summary: FULL });
  assert.match(bridge.cli(['status', '--all']).stdout, /alpha could not run commands/);
  bridge.advance(61); await bridge.tick();
  assert.doesNotMatch(bridge.cli(['status', '--all']).stdout, /could not run commands/);
  assert.doesNotMatch(send('worker', '--worker', 'alpha').reply, /could not run commands/);
});

test('a worker that nobody has heard from is not put before one that is listening', () => {
  const full = { worker: 'alpha', evidenced_mode: 'poll' }, silent = { worker: 'beta', evidenced_mode: 'unknown' }, awake = { worker: 'gamma', evidenced_mode: 'push' };
  const lacks = c => (c.worker ?? c) === 'alpha';
  assert.deepEqual(ableFirst([full, silent], lacks), [full, silent]);
  assert.deepEqual(ableFirst([full, silent, awake], lacks), [silent, awake]);
  assert.deepEqual(ableFirst(['alpha', 'beta'], lacks), ['beta'], 'nobody listens yet');
  assert.deepEqual(ableFirst([full], lacks), [full], 'a job is never refused for this');
});
