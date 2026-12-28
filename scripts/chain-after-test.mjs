import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { scheduler } from 'node:timers/promises';
import { test } from 'node:test';
import { fixtureEnv } from '../src/test-support/fixture-env.mjs';
import { Store } from '../src/store.mjs';
import { recordSession } from '../src/wake.mjs';

// A real bridge and the real CLI: a job submitted with --after is held out of sight of workers, then released, or cancelled, when
// the job it waits for ends.
const repo = path.resolve(new URL('..', import.meta.url).pathname);
const brief = 'Second step.\nKeep this paragraph unchanged.';
const job = (request_id) => JSON.stringify({ request_id, schema_version: 1, brief, inputs: [], expected_output: 'One line', execution_scope: 'read-only' });

function bridge() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-after-'));
  const env = { ...fixtureEnv(home), HOME: home, DALAN_HOME: home, DALAN_PORT: '0', DALAN_ALLOW_INSECURE_PUBLIC: '1', DALAN_BIND_HOST: '127.0.0.1' };
  const state = { home, env, server: null, port: null, call: 0 };
  state.start = async () => {
    let output = '', errors = '';
    state.port = null;
    const server = spawn(process.execPath, ['src/server.mjs'], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
    state.server = server;
    state.closed = new Promise(resolve => server.once('exit', resolve));
    server.stdout.on('data', d => { output += d; const m = /^MCP listening on (?:127\.0\.0\.1|0\.0\.0\.0):(\d+)\r?$/m.exec(output); if (m) state.port = Number(m[1]); });
    server.stderr.on('data', d => { errors += d; });
    for (let i = 0; i < 400 && !state.port && server.exitCode === null; i++) await scheduler.wait(25);
    assert.ok(state.port, 'isolated bridge did not start: ' + errors);
    const config = ['dalan', 'dot-bridge'].map(dir => path.join(home, '.config', dir, 'env')).find(file => fs.existsSync(file));
    state.secret = /^BRIDGE_PATH_SECRET=(.+)$/m.exec(fs.readFileSync(config, 'utf8'))[1];
  };
  state.stop = async () => { if (state.server.exitCode === null) state.server.kill('SIGTERM'); await state.closed; };
  state.rpc = async (name, args) => {
    const reply = await fetch(`http://127.0.0.1:${state.port}/${state.secret}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++state.call, method: 'tools/call', params: { name, arguments: args } }) });
    const json = await reply.json();
    assert.equal(reply.status, 200);
    assert.equal(json.result.isError, false, JSON.stringify(json));
    return JSON.parse(json.result.content[0].text);
  };
  state.cli = (args, input, extra = {}) => spawnSync(process.execPath, ['bin/dalan.mjs', ...args, '--json'], { cwd: repo, env: { ...env, ...extra }, input, encoding: 'utf8', timeout: 20_000 });
  state.ok = result => { assert.ifError(result.error); assert.equal(result.status, 0, result.stdout + result.stderr); return JSON.parse(result.stdout); };
  state.submit = (id, extra = []) => state.cli(['submit', '--stdin', '--queue-anyway', ...extra], job(id));
  state.get = id => state.ok(state.cli(['get', id]));
  state.finish = async (id, outcome, result = 'result text') => {
    let claim;
    for (let i = 0; i < 40 && !claim; i++) {
      try { claim = await state.rpc('claim', { request_id: id, claimant: 'fixture' }); } catch (error) { if (i === 39) throw error; await scheduler.wait(250); }
    }
    await state.rpc('finish', { request_id: id, claim_id: claim.claim_id, outcome, result, summary: 'summary of ' + id });
  };
  // The release runs on a timer, so poll the owner read until the job leaves the held state.
  state.settled = async id => {
    for (let i = 0; i < 100; i++) { const read = state.get(id); if (read.status !== 'held') return read; await scheduler.wait(100); }
    throw new Error(`${id} stayed held`);
  };
  state.pending = async () => JSON.stringify(await state.rpc('list_pending', {}));
  state.dbFile = () => ['dalan', 'dot-bridge'].map(dir => path.join(home, '.local/share', dir, 'bridge.db')).find(file => fs.existsSync(file));
  state.cleanup = () => fs.rmSync(home, { recursive: true, force: true });
  return state;
}

test('a job held with --after is invisible to workers and starts, with the prior result, when the prior completes', async () => {
  const b = bridge();
  try {
    await b.start();
    b.ok(b.submit('req_after_prior'));
    const held = b.ok(b.submit('req_after_next', ['--after', 'req_after_prior', '--pass-result']));
    assert.equal(held.status, 'held');
    assert.equal(held.after, 'req_after_prior');
    assert.equal(b.get('req_after_next').status, 'held');
    assert.ok(!(await b.pending()).includes('req_after_next'), 'a held job must not be offered to workers');
    assert.equal(b.ok(b.submit('req_after_next', ['--after', 'req_after_prior', '--pass-result'])).status, 'held', 'a repeated submit answers the same');

    await b.finish('req_after_prior', 'completed', 'RESULT-TEXT-123');
    const released = await b.settled('req_after_next');
    assert.equal(released.status, 'queued');
    assert.equal(released.follows.request_id, 'req_after_prior');
    assert.ok(released.assignment.brief.startsWith(brief));
    assert.match(released.assignment.brief, /prior-result\.md/);
    assert.match(released.assignment.brief, /RESULT-TEXT-123/);
    assert.match(released.assignment.brief, /summary of req_after_prior/);
    assert.ok((await b.pending()).includes('req_after_next'), 'a released job is offered like any other');
    assert.equal(b.ok(b.submit('req_after_next', ['--after', 'req_after_prior', '--pass-result'])).status, 'queued', 'a repeat after release is a duplicate, not a second job');

    // A prior that already ended releases at once. It is a linked follow-up, so it carries the prior result even
    // without --pass-result (v3 Amendment 10, FOLLOW_CARRIES_PRIOR_RESULT), and only once with it.
    const direct = b.ok(b.submit('req_after_direct', ['--after', 'req_after_prior']));
    assert.equal(direct.status, 'queued');
    const read = b.get('req_after_direct');
    assert.equal(read.follows.request_id, 'req_after_prior');
    assert.ok(read.assignment.brief.startsWith(brief));
    assert.match(read.assignment.brief, /RESULT-TEXT-123/);
    assert.equal(released.assignment.brief.split('prior-result.md').length - 1, 1, 'a --pass-result release is not carried twice');
  } finally { await b.stop(); b.cleanup(); }
});

test('a prior result longer than the room is cut with a marker naming how to read all of it', async () => {
  const b = bridge();
  try {
    await b.start();
    b.ok(b.submit('req_cut_prior'));
    await b.finish('req_cut_prior', 'completed', 'x'.repeat(200_000));
    b.ok(b.submit('req_cut_next', ['--after', 'req_cut_prior', '--pass-result']));
    const read = b.get('req_cut_next');
    assert.equal(read.status, 'queued');
    assert.ok(Buffer.byteLength(read.assignment.brief) <= 65536);
    assert.match(read.assignment.brief, /\[truncated; read the full text with: dalan get req_cut_prior\]/);
  } finally { await b.stop(); b.cleanup(); }
});

test('a follow-up is cancelled when its prior does not complete, unless --on-failure run', async () => {
  const b = bridge();
  try {
    await b.start();
    for (const id of ['req_fail_prior_a', 'req_fail_prior_b']) b.ok(b.submit(id));
    b.ok(b.submit('req_fail_cancel', ['--after', 'req_fail_prior_a']));
    b.ok(b.submit('req_fail_run', ['--after', 'req_fail_prior_b', '--on-failure', 'run', '--pass-result']));
    await b.finish('req_fail_prior_a', 'failed');
    await b.finish('req_fail_prior_b', 'failed');
    const cancelled = await b.settled('req_fail_cancel');
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(cancelled.cancelled_reason, 'predecessor_not_completed: req_fail_prior_a ended failed');
    assert.ok(!(await b.pending()).includes('req_fail_cancel'));
    const ran = await b.settled('req_fail_run');
    assert.equal(ran.status, 'queued');
    assert.equal(ran.follows.request_id, 'req_fail_prior_b');
    assert.match(ran.assignment.brief, /Outcome: failed/);
  } finally { await b.stop(); b.cleanup(); }
});

test('cancelling a held job stops it for good, and a cancelled prior cancels its follow-up', async () => {
  const b = bridge();
  try {
    await b.start();
    b.ok(b.submit('req_cx_prior'));
    b.ok(b.submit('req_cx_held', ['--after', 'req_cx_prior']));
    b.ok(b.submit('req_cx_other', ['--after', 'req_cx_prior']));
    const waited = b.cli(['wait', 'req_cx_held', '--timeout', '1']);
    assert.equal(JSON.parse(waited.stdout).status, 'timeout', 'waiting on a held job is not finished');
    b.ok(b.cli(['cancel', 'req_cx_held']));
    assert.equal(b.get('req_cx_held').status, 'cancelled');
    b.ok(b.cli(['cancel', 'req_cx_prior']));
    const other = await b.settled('req_cx_other');
    assert.equal(other.status, 'cancelled');
    assert.equal(other.cancelled_reason, 'predecessor_not_completed: req_cx_prior ended cancelled');
    assert.equal(b.get('req_cx_held').status, 'cancelled');
    assert.ok(!(await b.pending()).includes('req_cx_held'));
    assert.equal(JSON.parse(b.cli(['wait', 'req_cx_other', '--timeout', '2']).stdout).status, 'cancelled');
  } finally { await b.stop(); b.cleanup(); }
});

test('a wait on a held job follows the released job to its result', async () => {
  const b = bridge();
  try {
    await b.start();
    b.ok(b.submit('req_wait_prior'));
    b.ok(b.submit('req_wait_next', ['--after', 'req_wait_prior']));
    const waiting = new Promise(resolve => {
      const child = spawn(process.execPath, ['bin/dalan.mjs', 'wait', 'req_wait_next', '--timeout', '30', '--json'], { cwd: repo, env: b.env, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = ''; child.stdout.on('data', d => { out += d; }); child.on('close', () => resolve(out));
    });
    await scheduler.wait(300);
    await b.finish('req_wait_prior', 'completed');
    await b.settled('req_wait_next');
    await b.finish('req_wait_next', 'completed', 'second result');
    assert.equal(JSON.parse(await waiting).status, 'finished');
  } finally { await b.stop(); b.cleanup(); }
});

test('after refuses a foreign prior, a chain deeper than 16, and a mix with follows', async () => {
  const b = bridge();
  try {
    await b.start();
    b.ok(b.submit('req_ref_prior'));
    const receiptFile = ['dalan', 'dot-bridge'].map(dir => path.join(b.home, '.local/share', dir, 'receipts', createHash('sha256').update('req_ref_prior').digest('hex') + '.json')).find(file => fs.existsSync(file));
    const original = fs.readFileSync(receiptFile, 'utf8');
    try {
      fs.writeFileSync(receiptFile, JSON.stringify({ ...JSON.parse(original), token: 'synthetic-wrong-owner' }));
      const forbidden = b.submit('req_ref_foreign', ['--after', 'req_ref_prior']);
      assert.notEqual(forbidden.status, 0);
      assert.equal(JSON.parse(forbidden.stderr).requester_advice[0].code, 'owner_access_unavailable');
    } finally { fs.writeFileSync(receiptFile, original); }
    const mixed = b.submit('req_ref_mixed', ['--after', 'req_ref_prior', '--follows', 'req_ref_prior']);
    assert.notEqual(mixed.status, 0);
    assert.match(mixed.stdout + mixed.stderr, /--after cannot be combined/);

    b.ok(b.submit('req_chain_00'));
    for (let i = 1; i <= 16; i++) assert.equal(b.ok(b.submit(`req_chain_${String(i).padStart(2, '0')}`, ['--after', `req_chain_${String(i - 1).padStart(2, '0')}`])).status, 'held');
    const deep = b.submit('req_chain_17', ['--after', 'req_chain_16']);
    assert.notEqual(deep.status, 0);
    assert.match(deep.stdout + deep.stderr, /chain_too_deep/);
  } finally { await b.stop(); b.cleanup(); }
});

test('a bridge that restarts releases a held job whose prior ended while it was down', async () => {
  const b = bridge();
  try {
    await b.start();
    b.ok(b.submit('req_down_prior'));
    b.ok(b.submit('req_down_next', ['--after', 'req_down_prior', '--pass-result']));
    b.ok(b.submit('req_down_cancelled_prior'));
    b.ok(b.submit('req_down_cancelled_next', ['--after', 'req_down_cancelled_prior']));
    await b.stop();
    const store = new Store(b.dbFile());
    const claim = store.claim('req_down_prior', 'fixture');
    store.finish('req_down_prior', claim.claim_id, 'completed', 'finished while down', 'DOWN-RESULT');
    store.cancel('req_down_cancelled_prior', 'test');
    const heldBody = store.db.prepare("SELECT submit_body FROM held_followups WHERE request_id='req_down_next'").get().submit_body;
    assert.match(heldBody, /^v1\./, 'a held submit is sealed with the store key');
    assert.doesNotMatch(heldBody, /owner_token|prior_token/, 'no owner capability is stored in plain text');
    store.db.close();
    await b.start();
    const released = await b.settled('req_down_next');
    assert.equal(released.status, 'queued');
    assert.match(released.assignment.brief, /DOWN-RESULT/);
    assert.equal((await b.settled('req_down_cancelled_next')).status, 'cancelled');
    await b.stop();
    const after = new Store(b.dbFile());
    const bodies = after.db.prepare("SELECT request_id,submit_body FROM held_followups WHERE request_id IN ('req_down_next','req_down_cancelled_next') ORDER BY request_id").all();
    after.db.close();
    assert.deepEqual(bodies.map(row => row.submit_body), ['{}', '{}'], 'a settled follow-up keeps no stored submit');
  } finally { await b.stop(); b.cleanup(); }
});

test('the held-follow-up table is added to an older database on open', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-after-upgrade-'));
  try {
    const file = path.join(home, 'bridge.db');
    let store = new Store(file);
    store.db.exec('DROP TABLE held_followups; PRAGMA user_version=82;');
    store.settlement.drain();store.db.close();
    store = new Store(file);
    assert.equal(store.db.prepare('PRAGMA user_version').get().user_version,92);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM held_followups').get().n, 0);
    store.db.close();
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('held and ordinary same-ID resends agree on harmless options and changed intent', async () => {
  const b=bridge();
  try {
    await b.start();
    b.ok(b.submit('req_retry_prior'));
    const cases=[
      ['unchanged',[],null,true],
      ['consumer-waits',['--consumer-waits'],null,true],
      ['none',['--deliver','none'],null,true],
      ['text',[],'Different fixture text.',false],
      ['worker',['--worker','fixture-other-worker'],null,false],
    ];
    for (const [name,extra,text,duplicate] of cases) {
      const ordinary='req_retry_o_'+name, held='req_retry_h_'+name;
      b.ok(b.submit(ordinary));
      b.ok(b.submit(held,['--after','req_retry_prior']));
      const retry=(id,chain)=>b.cli(['submit','--stdin','--queue-anyway',...chain,...extra],
        text ? JSON.stringify({...JSON.parse(job(id)),brief:text}) : job(id));
      const answers=[retry(ordinary,[]),retry(held,['--after','req_retry_prior'])];
      for (const answer of answers) {
        if(duplicate) assert.equal(b.ok(answer).duplicate,true,name);
        else assert.notEqual(answer.status,0,name+' should refuse changed intent');
      }
    }
    for(const [name,flag] of [['pass',['--pass-result']],['failure',['--on-failure','run']]]) {
      const id='req_retry_h_'+name;
      b.ok(b.submit(id,['--after','req_retry_prior']));
      assert.notEqual(b.submit(id,['--after','req_retry_prior',...flag]).status,0,'changed chain control');
      assert.equal(b.get(id).status,'held');
    }
  } finally { if(b.server)await b.stop(); b.cleanup(); }
});

test('cancelling a routed predecessor before acquire cancels its held child, even on failure run',async()=>{
  const b=bridge();
  try {
    await b.start();
    const policy=path.join(b.home,'fixture-routing.json');
    fs.writeFileSync(policy,JSON.stringify({routing:{version:1,allowed_workers:['dot'],deadline_at:new Date(Date.now()+600000).toISOString()}}));
    b.ok(b.cli(['submit','--stdin','--execution','none','--policy',policy],job('req_routed_cancel_prior'))); // a routed job takes no --queue-anyway
    b.ok(b.submit('req_routed_cancel_next',['--after','req_routed_cancel_prior','--on-failure','run']));
    b.ok(b.cli(['cancel','req_routed_cancel_prior']));
    const read=await b.settled('req_routed_cancel_next');
    assert.equal(read.status,'cancelled');
    assert.equal(read.cancelled_reason,'predecessor_not_completed: req_routed_cancel_prior ended cancelled');
    assert.ok(!(await b.pending()).includes('req_routed_cancel_next'));
  } finally { if(b.server)await b.stop(); b.cleanup(); }
});

test('a waiting job whose stored text cannot be opened keeps it, waits, and starts when it can', async () => {
  const b = bridge();
  try {
    await b.start();
    b.ok(b.submit('req_shut_prior'));
    b.ok(b.submit('req_shut_next', ['--after', 'req_shut_prior']));
    const change = (sql, ...values) => { const db = new DatabaseSync(b.dbFile()); try { db.exec('PRAGMA busy_timeout=5000'); return db.prepare(sql).run(...values); } finally { db.close(); } };
    const read = () => { const db = new DatabaseSync(b.dbFile(), { readOnly: true }); try { return db.prepare("SELECT submit_body,state,reason FROM held_followups WHERE request_id='req_shut_next'").get(); } finally { db.close(); } };
    const text = read().submit_body, shut = `not to be opened ${text.slice(0, 40)}`;
    change("UPDATE held_followups SET submit_body=? WHERE request_id='req_shut_next'", shut);
    await b.finish('req_shut_prior', 'completed');
    let now; for (let i = 0; i < 100 && !(now = read()).reason; i++) await scheduler.wait(100);
    assert.equal(now.state, 'held', now.reason);
    assert.equal(now.submit_body, shut, 'the stored text is still there');
    assert.equal(b.get('req_shut_next').start_refused.code, 'start_not_prepared');
    change("UPDATE held_followups SET submit_body=?,reason=NULL WHERE request_id='req_shut_next'", text);
    const started = await b.settled('req_shut_next');
    assert.equal(started.status, 'queued');
    assert.ok(started.assignment.brief.startsWith(brief));
  } finally { await b.stop(); b.cleanup(); }
});

test('a Claude Code session that something follows sends a waiting job like any other, and it starts after that session is gone', async () => {
  const b = bridge();
  try {
    await b.start();
    b.ok(b.submit('req_after_prior'));
    const session = '11111111-2222-4333-8444-555555555555', configDir = path.join(b.home, '.claude'), folder = path.join(configDir, 'projects', 'p');
    fs.mkdirSync(folder, { recursive: true });
    const transcriptPath = path.join(folder, `${session}.jsonl`);
    fs.writeFileSync(transcriptPath, JSON.stringify({ type: 'user', entrypoint: 'sdk-cli', timestamp: '2026-01-01T00:00:00.000Z' }) + '\n');
    recordSession(path.dirname(b.dbFile()), { pid: 2_000_000_302, sessionId: session, transcriptPath, configDir });
    const send = (id, extra) => b.cli(['submit', '--stdin', '--queue-anyway', ...extra], job(id), { CLAUDE_CODE_SESSION_ID: session, DALAN_CONSUMER: '' });
    assert.equal(b.ok(send('req_after_alone', [])).return_record?.mode, 'native_followed', 'the same session sends a job that waits for nothing');
    assert.equal(b.ok(send('req_after_next', ['--after', 'req_after_prior'])).status, 'held');
    fs.rmSync(configDir, { recursive: true, force: true });
    await b.finish('req_after_prior', 'completed');
    assert.equal((await b.settled('req_after_next')).status, 'queued');
    const db = new DatabaseSync(b.dbFile(), { readOnly: true });
    try { assert.equal(db.prepare('SELECT mode FROM w2_return_binding WHERE request_id=?').get('req_after_next').mode, 'native_followed'); } finally { db.close(); }
  } finally { await b.stop(); b.cleanup(); }
});
