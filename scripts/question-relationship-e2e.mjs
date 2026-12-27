#!/usr/bin/env node
// B4 acceptance trace, registered in test-segments.json after R5 + R6 merged.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { DotBridgeAdapter } from './conformance/adapter-dot-bridge.mjs';
import { startT3ResultFixture } from '../src/test-support/t3-result-fixture.mjs';
import { createT3Destination } from '../src/destinations/t3.mjs';
import { classifyThread, threadGeneration } from '../src/t3.mjs';
import * as journal from '../src/answer-journal.mjs';
import { until, directoryChanges } from '../src/test-support/until.mjs';
import { turnWakeOn } from './lib/wake-on-fixture.mjs';
// The W2 gate is open in this fixture: these tests drive the T3 transport; scripts/t3-w2-gate-test.mjs drives the gate.
const openT3Gate={claimThread:()=>({state:'sending',effectKey:'fixture'}),settleThread:()=>({ok:true})};

const repo = path.resolve(new URL('..', import.meta.url).pathname);
const threadId = '00000000-0000-4000-8000-000000000041';
const failures = [];
function cut(mode, name, check, waits = '') {
  try { check(); console.log(`PASS ${mode}: ${name}`); }
  catch (error) {
    failures.push({ mode, name, waits, error: error.message });
    console.error(`FAIL ${mode}: ${name}${waits ? ` [waits on ${waits}]` : ''}: ${error.message}`);
  }
}
function cli(adapter, args, input) {
  return new Promise((resolve, reject) => {
    // Isolated HOME and environment: no inherited destination or live bridge configuration.
    const child = spawn(process.execPath, ['bin/dalan.mjs', ...args], {
      cwd: repo, env: { DALAN_CONSUMER: 'owner-digest', HOME: adapter.home, PATH: process.env.PATH, DALAN_LEGACY_PROFILE: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 15000);
    child.stdout.on('data', b => stdout += b);
    child.stderr.on('data', b => stderr += b);
    child.once('error', reject);
    child.once('close', (code, signal) => { clearTimeout(timer); resolve({ code, signal, stdout, stderr }); });
    child.stdin.end(input);
  });
}
const json = result => { assert.equal(result.code, 0, result.stderr); return JSON.parse(result.stdout); };
const value = result => { assert.ok(result.value, JSON.stringify(result)); return result.value; };

async function trace(mode) {
  const adapter = new DotBridgeAdapter();
  let receiver;
  try {
    await adapter.init(); await adapter.reset(); await adapter.killServer();
    const stub = path.join(adapter.home, 't3code');
    const stateFile = path.join(adapter.home, 'parent.json');
    const messagesFile = path.join(adapter.home, 'sent.jsonl');
    const parent = (status, ordinal) => fs.writeFileSync(stateFile, JSON.stringify({
      id: threadId, status: 'active', latestRun: { runId: `run-${ordinal}`, status, ordinal },
    }));
    // Parent reasoning has ended before the worker asks anything. No running parent is assumed.
    parent('completed', 1);
    fs.writeFileSync(stub, `#!/usr/bin/env node
const fs=require('fs'),path=require('path'),args=process.argv.slice(2),home=process.env.HOME;
if(args.includes('inspect')||args.includes('read')) {
 const thread=JSON.parse(fs.readFileSync(path.join(home,'parent.json')));
 thread.messages=fs.existsSync(path.join(home,'sent.jsonl'))?fs.readFileSync(path.join(home,'sent.jsonl'),'utf8').trim().split('\\n').filter(Boolean).map(line=>({role:'user',text:JSON.parse(line).text})):[];
 console.log(JSON.stringify({ok:true,data:{runtime:{environmentId:'fake-environment'},thread}}));
} else if(args.includes('send')) {
 let text='';process.stdin.on('data',b=>text+=b);process.stdin.on('end',()=>{
 fs.appendFileSync(path.join(home,'sent.jsonl'),JSON.stringify({thread:args[args.indexOf('--thread')+1],text})+'\\n');
 console.log(JSON.stringify({ok:true,data:{}}));});
} else process.exit(2);
`, { mode: 0o700 });
    receiver = await startT3ResultFixture({ home: adapter.home, threadId, fakeCommand: stub, messageFile: 'sent.jsonl' });
    Object.assign(adapter.serverEnv, receiver.env, {
      NODE_ENV: 'test', DOT_BRIDGE_T3_DRY_RUN: '0', DALAN_T3CODE_BIN: stub,
      DALAN_T3_HELD_RECHECK_MS: '10',
    });
    await adapter.startServer();
    // A T3 question or result starts a turn in the parent thread, so it is a wake: the owner turns wake on, with --clarify for
    // questions. Every job here is its own chain (at most a question and a result each) and all go to one thread.
    // A thread's wake is enabled only by a job submitted after `dalan wake on`; this bridge's clock is the test's, so step it.
    if (mode === 't3') {
      await turnWakeOn({ home: adapter.home, clarify: true, caps: { chain: 2, binding24h: 32, owner24h: 32 } });
      await adapter.control({ op: 'advance', to: adapter.now + 1 });
    }
    const messages = id => (fs.existsSync(messagesFile) ? fs.readFileSync(messagesFile, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [])
      .filter(row => row.text.includes(id));
    const receiptsDir = path.join(adapter.home, '.local/share/dot-bridge/receipts');
    const owner = id => JSON.parse(fs.readFileSync(path.join(receiptsDir, createHash('sha256').update(id).digest('hex') + '.json'))).token;
    async function resume(ordinal, notices) {
      const before = notices();
      parent('running', ordinal);
      if (mode === 't3') {
        // The release starts one try by itself. If that try fails, the bridge tries again when its retry is due. Here the clock
        // stands still and delivery rounds run only on a tick, so each round without a message moves the clock on and ticks.
        // The clock moves at most 40 s in all: the job's 60 s lease must not end.
        const label = `held wake dispatch after parent resumed at run ${ordinal}`;
        try {
          let moved = 0, told = '';
          for (const deadline = Date.now() + 90000; notices() <= before;) {
            const left = deadline - Date.now();
            if (left <= 0) throw new Error(`timed out after 90000 ms waiting for ${label}`);
            const arrived = await until(() => notices() > before, directoryChanges(adapter.home), { timeoutMs: Math.min(500, left), label })
              .then(() => true, () => false);
            if (arrived) break;
            // Say why a try failed: the job's row keeps the reason only until the next try.
            const failed = adapter.q("SELECT kind,state,attempts,last_error FROM notifications WHERE state<>'delivered' AND last_error<>''").map(row => JSON.stringify(row)).join(' ');
            if (failed && failed !== told) console.log(`NOTE ${mode}: no message yet after the parent resumed at run ${ordinal}: ${told = failed}`);
            if (moved < 40000) { moved += 500; await adapter.control({ op: 'advance', to: adapter.now + 500 }); }
            await adapter.tick();
          }
        } catch (error) {
          if (!error.message.endsWith(`waiting for ${label}`)) throw error;
          return error.message;
        }
      }
      await adapter.tick();
    }
    const revision = id => adapter.q1('SELECT revision FROM claim_command_revisions WHERE job=?', id).revision;
    const question = id => adapter.q1('SELECT * FROM job_questions WHERE request_id=? AND question_id=?', id, 'Q');
    let serial = 0;
    async function worker(name, job, extra = {}) {
      return value(await adapter.mcp('W1', name, {
        request_id: job.id, ...(job.grant ? { claim_id: job.grant.claim_id, epoch: job.grant.epoch } : {}),
        command_key: `demo-${++serial}`, expected_revision: revision(job.id), ...extra,
      }));
    }
    async function submit(suffix) {
      const id = `req_relationship_${mode}_${suffix}`;
      const assignment = { schema_version: 1, request_id: id, brief: 'Choose a format, then return it', inputs: [],
        expected_output: 'The selected format', execution_scope: 'read-only',
        protocol: { profile: 'job-v0', source: 'git:BASE', scope: 'read:fixture', policy: 'P0', destination: 'owner-inbox', retain_until_ms: adapter.baseMs + 3600000 } };
      json(await cli(adapter, ['submit', '--stdin', '--deliver', mode === 'cli' ? 'none' : `t3:${threadId}`, '--json'], JSON.stringify(assignment)));
      const job = { id };
      job.grant = await worker('claim', job, { claimant: 'demo', lease_ms: 60000 });
      return job;
    }
    async function ask(job) {
      await worker('ask_question', job, { question_id: 'Q', text: 'Return JSON or plain text?' });
    }
    function answer(job, text, capability = owner(job.id)) {
      return adapter.admin('POST', '/answer', {
        id: job.id, question_id: 'Q', text, command_key: 'answer:Q', expected_revision: revision(job.id),
      }, capability);
    }
    async function finish(job) {
      return worker('finish', job, { outcome: 'completed', summary: `Selected JSON for ${job.id}`,
        result: JSON.stringify({ source: 'git:BASE', policy: 'P0', format: 'JSON' }) });
    }
    const job = await submit('first');
    await ask(job);
    cut(mode, 'question after parent run ended', () => {
      assert.equal(JSON.parse(fs.readFileSync(stateFile)).latestRun.status, 'completed');
      assert.equal(question(job.id).answer, null);
      assert.equal(jsonQuestionCount(), 1);
    });
    function jsonQuestionCount() { return adapter.q1('SELECT count(*) n FROM job_questions WHERE request_id=?', job.id).n; }
    if (mode === 'cli') {
      const wake = await cli(adapter, ['wait', job.id, '--timeout', '1', '--json']);
      cut(mode, 'one question wake', () => { assert.equal(wake.code, 3, wake.stderr); assert.equal(JSON.parse(wake.stdout).status, 'question'); assert.equal(messages(job.id).length, 0); });
    } else {
      await adapter.tick(); await adapter.tick();
      cut(mode, 'one question wake', () => { assert.equal(messages(job.id).length, 1); assert.equal(messages(job.id)[0].thread, threadId); });
    }
    const questions = json(await cli(adapter, ['questions', job.id, '--json']));
    assert.equal(questions.questions[0].question_id, 'Q');
    // PR R5: the original envelope survives a committed answer whose reply was lost.
    const savedRevision = revision(job.id);
    const envelope = { id: job.id, question_id: 'Q', text: 'JSON', command_key: 'answer:Q', expected_revision: savedRevision };
    let original;
    {
      const prepared = await journal.prepare(job.id, 'Q', 'JSON', { receiptsDir, readRevision: async () => savedRevision });
      await assert.rejects(journal.send(prepared, {
        attempts: 1, post: async body => { original = value(await adapter.admin('POST', '/answer', body, owner(job.id))); throw Object.assign(new Error('reply lost after commit'), { kind: 'transport' }); },
        readQuestion: async () => question(job.id),
      }), /reply lost/);
    }
    await worker('renew_claim', job, { lease_ms: 60000 });
    const advanced = revision(job.id);
    assert.ok(advanced > savedRevision + 1, 'worker advanced revision after answer commit');
    fs.writeFileSync(adapter.ackFile, '0'); // The new preload starts its scheduler acknowledgment counter at zero.
    await adapter.control({ op: 'restart' }); // SIGKILL + respawn on the same SQLite file.
    const replay = await cli(adapter, ['answer', job.id, 'Q', 'JSON', '--json']);
    cut(mode, 'answer journal and CLI replay after kill at advanced revision', () => {
      const reply = json(replay);
      assert.equal(reply.revision, original.revision, 'replay returns the original receipt');
      const saved = JSON.parse(fs.readFileSync(path.join(receiptsDir, `${job.id}.answers/Q.json`)));
      assert.equal(saved.expected_revision, savedRevision); assert.equal(saved.key, envelope.command_key);
      assert.equal(saved.text_sha256, createHash('sha256').update('JSON').digest('hex'));
      assert.equal(Object.hasOwn(saved, 'text'), false, 'committed journal retains no plaintext');
      assert.equal(saved.state, 'committed');
      assert.equal(revision(job.id), advanced, 'replay does not mutate the job');
    }, 'R5');
    {
      const reconciled = await journal.reconcile(job.id, 'Q', { receiptsDir, readQuestion: async () => question(job.id) });
      assert.ok(['committed', 'confirmed'].includes(reconciled.state));
    }
    cut(mode, 'one committed answer', () => {
      assert.equal(question(job.id).answer, 'JSON');
      assert.equal(adapter.q1("SELECT count(*) n FROM claim_command_receipts WHERE job=? AND command_key='answer:Q'", job.id).n, 1);
      assert.equal(adapter.q1("SELECT count(*) n FROM protocol_events WHERE request_id=? AND event_type='answered'", job.id).n, 1);
    });
    const consumed = await worker('consume_answer', job, { question_id: 'Q' });
    cut(mode, 'consume_answer', () => { assert.equal(consumed.answer, 'JSON'); assert.ok(question(job.id).consumed_at); });
    await finish(job); await adapter.tick(); await adapter.tick();
    if (mode === 't3') {
      // The send runs in its own process. Each round ticks the bridge, then waits up to 500 ms for the stub to write the owner's
      // result, waking at once when it lands; a slow host that needs more ticks gets them, up to 15 s in all.
      const sent = () => messages(job.id).filter(row => row.text.includes('Fetch full report')).length;
      for (const deadline = Date.now() + 15000; sent() === 0 && Date.now() < deadline;) {
        await until(() => sent() > 0, directoryChanges(adapter.home), { timeoutMs: Math.min(500, Math.max(1, deadline - Date.now())), label: 'the result message' })
          .catch(() => adapter.tick());
      }
    }
    if (mode === 'cli') {
      const result = await cli(adapter, ['wait', job.id, '--timeout', '1', '--json']);
      cut(mode, 'finish returns only to eligible parent', () => { assert.equal(json(result).status, 'finished'); assert.equal(messages(job.id).length, 0); });
    } else cut(mode, 'finish returns only to eligible parent', () => {
      const results = messages(job.id).filter(row => row.text.includes('Fetch full report'));
      assert.equal(results.length, 1); assert.ok(messages(job.id).every(row => row.thread === threadId));
    });
    // Same stopped-parent trace in both modes. CLI leaves it unread; T3 must hold it durably.
    const held = await submit('held'); parent('interrupted', 2); await ask(held);
    await adapter.tick(); await adapter.tick();
    // PR R6: interrupted is held, not active or permanently suppressed.
    cut(mode, 'stopped parent holds question wake', () => {
      assert.equal(messages(held.id).length, 0);
      assert.equal(question(held.id).answer, null);
      if (mode === 't3') assert.ok(adapter.q("SELECT * FROM notifications WHERE request_id=? AND kind='wait' AND state='pending'", held.id).length);
    }, mode === 't3' ? 'R6' : '');
    const beforeQuestionResume = messages(held.id).length;
    const questionResumeError = await resume(3, () => messages(held.id).length);
    // PR R6: resume releases the held question once, under its original identity.
    cut(mode, 'held question delivered once on resume', () => {
      assert.equal(questionResumeError, undefined, questionResumeError);
      assert.equal(messages(held.id).length - beforeQuestionResume, mode === 't3' ? 1 : 0);
    }, mode === 't3' ? 'R6' : '');
    value(await answer(held, 'JSON'));
    await worker('consume_answer', held, { question_id: 'Q' });
    parent('interrupted', 4); await finish(held); await adapter.tick(); await adapter.tick();
    cut(mode, 'result retained while parent stopped', () => {
      assert.equal(adapter.q1('SELECT outcome FROM reports WHERE request_id=?', held.id).outcome, 'completed');
    });
    // PR R6: finishing while interrupted retains the result without waking the parent.
    cut(mode, 'stopped parent holds result wake', () => {
      assert.equal(messages(held.id).filter(row => row.text.includes('Fetch full report')).length, 0);
    }, mode === 't3' ? 'R6' : '');
    const beforeResultResume = messages(held.id).filter(row => row.text.includes('Fetch full report')).length;
    const resultResumeError = await resume(5, () => messages(held.id).filter(row => row.text.includes('Fetch full report')).length);
    // PR R6: retained result becomes eligible on resume, exactly once.
    cut(mode, 'held result delivered once on resume', () => {
      assert.equal(resultResumeError, undefined, resultResumeError);
      assert.equal(messages(held.id).filter(row => row.text.includes('Fetch full report')).length - beforeResultResume, mode === 't3' ? 1 : 0);
    }, mode === 't3' ? 'R6' : '');
    if (mode === 'cli') assert.equal(json(await cli(adapter, ['wait', held.id, '--timeout', '1', '--json'])).status, 'finished');
    const before = adapter.q1('SELECT * FROM reports WHERE request_id=?', job.id);
    const followup = await submit('followup');
    cut(mode, 'follow-up is a new job', () => {
      assert.notEqual(followup.id, job.id); assert.notEqual(followup.grant.claim_id, job.grant.claim_id);
      assert.deepEqual(adapter.q1('SELECT * FROM reports WHERE request_id=?', job.id), before);
      assert.equal(adapter.q1('SELECT count(*) n FROM job_questions WHERE request_id=?', followup.id).n, 0);
    });
    const other = await submit('concurrent');
    await ask(followup);
    await ask(other);
    const wrongOwner = await answer(other, 'JSON', owner(followup.id));
    cut(mode, 'concurrent questions require their own owner capability', () => {
      assert.notEqual(owner(followup.id), owner(other.id));
      assert.match(wrongOwner.error, /no job with this ID that you can read/);
      assert.equal(question(followup.id).answer, null);
      assert.equal(question(other.id).answer, null);
    });
    value(await answer(followup, 'JSON'));
    value(await answer(other, 'Plain text'));
    const followupAnswer = await worker('consume_answer', followup, { question_id: 'Q' });
    const otherAnswer = await worker('consume_answer', other, { question_id: 'Q' });
    cut(mode, 'concurrent questions on one parent keep their answers separate', () => {
      assert.equal(followupAnswer.answer, 'JSON');
      assert.equal(otherAnswer.answer, 'Plain text');
    });
    if (mode === 't3') {
      const row = adapter.q1('SELECT thread_id, environment_id, parent_generation FROM assignments WHERE request_id=?', job.id);
      const destination = createT3Destination({ w2Wake: openT3Gate, store: {},
        inspectThread: async (id, environmentId) => {
          assert.equal(id, threadId);
          assert.equal(environmentId, 'fake-environment');
          const thread = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
          return { ...classifyThread(thread), generation: threadGeneration(thread, environmentId) };
        },
      });
      const admission = await destination.canAdmitContinuation(row);
      cut(mode, 'destination reads the saved generation and admits the resumed parent', () => {
        assert.deepEqual(destination.readGeneration(row), {
          threadId, environmentId: 'fake-environment', runId: 'run-1', ordinal: 1,
        });
        assert.deepEqual(admission, { ok: true });
      }, 'R6');
    }
  } finally {
    await adapter.killServer();
    if (receiver) { receiver.beginPassedTeardown(); await receiver.close(); }
    await adapter.close();
  }
}
for (const mode of ['cli', 't3']) {
  try { await trace(mode); }
  catch (error) { failures.push({ mode, name: 'trace infrastructure', error: error.stack }); console.error(error); }
}
console.log(`B4 relationship e2e: ${failures.length} failed cuts`);
if (failures.length) process.exitCode = 1;
