#!/usr/bin/env node
// v3 W6.1, "Default and worker modes", row W6a-14: "For the pinned default ... may queue only on that named binding ... No approved
// wait, a never-qualified/stale or revoked route ... yields the matching typed remedy, not a silent reroute." W6's piece is the
// rule that a job pinned to a named worker is never moved to another worker, and that it ends with a typed reason when the
// pinned worker cannot take it. (W1 and W4 own the queue, the deadline and the settlement; this test only watches that no other
// worker ever gets the job.)
// A real bridge on a frozen clock (scripts/w6a-clocked-bridge.mjs) with two paired workers. The other worker is idle, polls all
// the time and has free lanes; the pinned worker is silent. The job must stay with the pinned worker until it ends.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ClockedBridge } from './w6a-clocked-bridge.mjs';
import { resolveContinuingWorker, pickupWarningFor } from '../src/workers.mjs';
import { requesterErrorFields } from '../src/requester-advice.mjs';
import { adminSocketPath } from '../src/admin-socket.mjs';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

const MIN = 60000;
const job = (id, validUntil) => JSON.stringify({ schema_version: 1, request_id: id, brief: 'Name one colour.', inputs: [], expected_output: 'One word',
  execution_scope: 'read-only', ...(validUntil ? { valid_until: validUntil } : {}) });
const rows = bridge => bridge.sql('SELECT request_id,target_worker,status,cancelled_reason FROM assignments ORDER BY created_at').map(r => ({ ...r }));
const listing = async (bridge, access) => JSON.parse((await bridge.tool(access, 'list_pending', {})).text).assignments.map(a => a.request_id);

async function setup(t, workers = { alpha: {}, beta: {} }) {
  const root = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'w6a-pin-'));
  const bridge = new ClockedBridge(root, workers);
  t.after(async () => { await bridge.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  await bridge.start();
  return { bridge, alpha: await bridge.pair('alpha'), beta: await bridge.pair('beta') };
}

test('R-15: a fresh one-worker install admits its first unnamed job and the reply warns that the worker has not picked up yet', async t => {
  const root = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'w6a-pin-one-'));
  const bridge = new ClockedBridge(root, { alpha: {} });
  t.after(async () => { await bridge.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  await bridge.start();
  await bridge.pair('alpha');
  const r = bridge.cli(['submit', '--stdin', '--json', '--consumer', 'owner-digest'], job('req_r15_first'));
  assert.equal(r.code, 0, r.stderr + r.stdout);
  assert.deepEqual(rows(bridge).map(x => [x.target_worker, x.status]), [['alpha', 'queued']], 'admitted and queued, not refused');
  const reply = JSON.parse(r.stdout);
  assert.equal(reply.pickup_warning?.code, 'worker_not_listening', r.stdout);
  assert.equal(reply.pickup_warning.worker, 'alpha');
  assert.match(reply.pickup_warning.message, /no pickup evidence yet/);
  // A pin is still the selected worker, but the sender learns it is silent.
  const pinned = bridge.cli(['submit', '--stdin', '--json', '--worker', 'alpha', '--consumer', 'owner-digest'], job('req_r15_pinned'));
  assert.equal(pinned.code, 0, pinned.stderr + pinned.stdout);
  const warned = JSON.parse(pinned.stdout).pickup_warning;
  assert.equal(warned?.code, 'worker_not_listening');
  assert.equal(warned.worker, 'alpha');
  assert.equal(warned.last_seen_at, null);
  assert.match(warned.message, /never been seen/);
  assert.equal(rows(bridge).find(r => r.request_id === 'req_r15_pinned').target_worker, 'alpha');
  const preview = bridge.cli(['submit', '--stdin', '--json', '--dry-run', '--worker', 'alpha', '--consumer', 'owner-digest'], job('req_r15_pinned_preview'));
  assert.deepEqual(JSON.parse(preview.stdout).pickup_warning, warned, preview.stderr);
  assert.equal(rows(bridge).some(r => r.request_id === 'req_r15_pinned_preview'), false);
});

test('named stale worker reports its last call and an eligible listening alternative without moving the job', async t => {
  const { bridge, alpha, beta } = await setup(t);
  await listing(bridge, alpha.access);
  const last=new Date(bridge.nowMs-24*60*MIN).toISOString();
  // Age the synthetic observation rather than the paired access session.
  const db=new DatabaseSync(path.join(bridge.data,'bridge.db'));
  try {
    db.exec('PRAGMA busy_timeout=5000');
    db.prepare('UPDATE worker_activity SET last_call_at=?,last_list_pending_at=? WHERE worker=?').run(last,last,'alpha');
  } finally { db.close(); }
  await listing(bridge, beta.access);
  bridge.advance(5); await bridge.tick();
  await listing(bridge, beta.access);
  bridge.advance(5); await bridge.tick();
  await listing(bridge, beta.access);
  const r=bridge.cli(['submit','--stdin','--json','--worker','alpha','--consumer','owner-digest'],job('req_r15_stale_named'));
  assert.equal(r.code,0,r.stderr+r.stdout);
  const warning=JSON.parse(r.stdout).pickup_warning;
  assert.equal(warning?.code,'worker_not_listening');
  assert.equal(warning.last_seen_at,new Date(last).toISOString());
  assert.match(warning.message,/last seen at/);
  assert.equal(warning.other_worker,'beta');
  assert.match(warning.message,/"beta"/);
  assert.equal(rows(bridge).find(r=>r.request_id==='req_r15_stale_named').target_worker,'alpha');
});

test('named recent and busy workers do not get a pickup warning', async t => {
  const { bridge, alpha } = await setup(t);
  await listing(bridge, alpha.access);
  const first=bridge.cli(['submit','--stdin','--json','--worker','alpha','--consumer','owner-digest'],job('req_r15_recent'));
  assert.equal(first.code,0,first.stderr+first.stdout);
  assert.equal(JSON.parse(first.stdout).pickup_warning,undefined);
  const claimed=JSON.parse((await bridge.tool(alpha.access,'claim',{request_id:'req_r15_recent',claimant:'run',acquisition_id:'acq-r15-recent'})).text);
  assert.ok(claimed.claim_id);
  // Only age the synthetic call record; the active claim remains held.
  const db=new DatabaseSync(path.join(bridge.data,'bridge.db'));
  try {
    db.exec('PRAGMA busy_timeout=5000');
    db.prepare('UPDATE worker_activity SET last_call_at=?,last_list_pending_at=NULL WHERE worker=?')
      .run(new Date(bridge.nowMs-24*60*MIN).toISOString(),'alpha');
  } finally { db.close(); }
  const next=bridge.cli(['submit','--stdin','--json','--worker','alpha','--consumer','owner-digest'],job('req_r15_busy'));
  assert.equal(next.code,0,next.stderr+next.stdout);
  assert.equal(JSON.parse(next.stdout).pickup_warning,undefined);
});

test('pickup warning uses only observed facts and suppresses recent or held jobs', () => {
  const mode={evidenced_mode:'unknown',declared_mode:'unknown'};
  const evidence={mode,last_seen_at:'2026-01-01T00:00:00.000Z',recent:false,holding:false};
  assert.equal(pickupWarningFor('alpha',{...evidence,recent:true}),null);
  assert.equal(pickupWarningFor('alpha',{...evidence,holding:true}),null);
  assert.equal(pickupWarningFor('alpha',{...evidence,mode:{evidenced_mode:'poll'}}),null);
  const stale=pickupWarningFor('alpha',evidence,'beta');
  assert.equal(stale.last_seen_at,evidence.last_seen_at);
  assert.equal(stale.other_worker,'beta');
  assert.match(stale.message,/"beta"/);
  assert.match(pickupWarningFor('alpha',{...evidence,last_seen_at:null},null).message,/never been seen/);
  assert.match(pickupWarningFor('alpha',null).message,/could not be read/);
});

test('a stated-length refusal carries the configured minutes and no other worker on CLI and preview', async t => {
  const root=fs.mkdtempSync(path.join(os.homedir(),'.tmp','w6a-minutes-'));
  const bridge=new ClockedBridge(root,{alpha:{}});
  t.after(async()=>{await bridge.stop();fs.rmSync(root,{recursive:true,force:true});});
  fs.mkdirSync(bridge.config,{recursive:true});
  fs.writeFileSync(path.join(bridge.config,'limits.json'),JSON.stringify({worker_longest_stated_minutes:{alpha:5}}),{mode:0o600});
  await bridge.start();await bridge.pair('alpha');
  for(const flags of [[],['--dry-run']]) {
    const r=bridge.cli(['submit','--stdin','--json','--worker','alpha','--minutes','20','--consumer','owner-digest',...flags],job('req_r15_long'+flags.length));
    assert.notEqual(r.code,0,r.stdout+r.stderr);
    assert.match(r.stdout+r.stderr,/up to 5 minutes/);
    assert.match(r.stdout+r.stderr,/No other worker that may take this job accepts that length/);
  }
  assert.deepEqual(rows(bridge),[]);
  const fit=bridge.cli(['submit','--stdin','--json','--worker','alpha','--minutes','5','--consumer','owner-digest'],job('req_r15_fits'));
  assert.equal(fit.code,0,fit.stdout+fit.stderr);
});

test('requester advice names the limit and the checked workers, and no text of the bridge', () => {
  const error=workers=>({kind:'http',http_status:400,request_certainty:'declined',code:'stated_minutes_too_long',
    verdict:'reject',reasons:[{code:'stated_minutes_too_long',worker_limit_minutes:5,workers,message:'untrusted prose'}]});
  const said=workers=>requesterErrorFields(error(workers),{mutationSent:true,action:'submit'});
  const answer=said(['beta','not a worker!']);
  assert.equal(answer.request_certainty,'declined');
  assert.equal(answer.worker_limit_minutes,5);
  assert.deepEqual(answer.other_workers,['beta']);
  assert.match(JSON.stringify(answer),/at most 5 minutes/);
  assert.match(JSON.stringify(answer),/Name another worker \(beta\)/);
  assert.doesNotMatch(JSON.stringify(answer),/untrusted prose|not a worker/);
  assert.match(JSON.stringify(said([])),/No other worker that may take this job accepts that length/);
  assert.doesNotMatch(JSON.stringify(said(undefined)),/other worker/i,'nobody has looked for one');
});


// A continuing successor bound to its worker is not an unpinned choice: even when that worker has no pickup
// evidence and the submit names no worker, the reply must not warn (the remedy it offered cannot be taken).
test('R-15: a bound continuing successor to an unevidenced worker gets no pickup_warning', async t => {
  const root = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'w6a-pin-bound-'));
  const bridge = new ClockedBridge(root, { alpha: {} });
  t.after(async () => { await bridge.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  await bridge.start();
  await bridge.pair('alpha');
  const owner = 'owner-r15-bound';
  const submit = body => new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request({ socketPath: adminSocketPath(bridge.data), path: '/submit', method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), 'x-owner-capability': owner, 'x-operator-key': fs.readFileSync(path.join(bridge.config, 'operator.key'), 'utf8').trim() } },
    res => { let text = ''; res.on('data', c => { text += c; }); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text || '{}') })); });
    req.on('error', reject); req.end(data);
  });
  const continuing = id => ({ assignment: JSON.parse(job(id)), owner_token: owner, delivery: 'none', consumer: 'owner-digest',
    continuing_worker_selection: true, subagent_id: 'sg_' + 'a'.repeat(32) });
  // The first offer is unbound and names no worker, so the unevidenced worker still earns the warning.
  const first = await submit(continuing('req_r15_bound_first'));
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.pickup_warning?.code, 'worker_not_listening', JSON.stringify(first.body));
  // The successor is bound to alpha by that offer; a fresh id with no worker field is admitted to alpha silently.
  const successor = await submit({ ...continuing('req_r15_bound_next'), overlap: true });
  assert.equal(successor.status, 200, JSON.stringify(successor.body));
  assert.equal(successor.body.pickup_warning, undefined, JSON.stringify(successor.body));
  assert.deepEqual(rows(bridge).map(x => [x.request_id, x.target_worker, x.status]),
    [['req_r15_bound_first', 'alpha', 'queued'], ['req_r15_bound_next', 'alpha', 'queued']]);
});

test('with two workers a job with no named worker is queued for one of them; with carry_jobs off it is refused', async t => {
  const carried = await setup(t);
  const picked = carried.bridge.cli(['submit', '--stdin', '--json', '--consumer', 'owner-digest'], job('req_pin_picked'));
  assert.equal(picked.code, 0, picked.stderr + picked.stdout);
  assert.deepEqual(rows(carried.bridge).map(x => [x.request_id, x.status]), [['req_pin_picked', 'queued']]);
  assert.ok(['alpha', 'beta'].includes(rows(carried.bridge)[0].target_worker));

  const root = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'w6a-pin-off-'));
  const bridge = new ClockedBridge(root, { alpha: {}, beta: {} });
  t.after(async () => { await bridge.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  fs.mkdirSync(bridge.config, { recursive: true });
  fs.writeFileSync(path.join(bridge.config, 'limits.json'), JSON.stringify({ carry_jobs: false }), { mode: 0o600 });
  await bridge.start();
  const r = bridge.cli(['submit', '--stdin', '--json', '--consumer', 'owner-digest'], job('req_pin_none'));
  assert.notEqual(r.code, 0, r.stdout);
  assert.match(r.stderr + r.stdout, /needs a target worker: use --worker NAME/);
  assert.deepEqual(rows(bridge), [], 'no default is guessed');
  // A correction or follow-up is refused the same way, and the refusal names the worker that had the earlier job.
  const first = bridge.cli(['submit', '--stdin', '--json', '--consumer', 'owner-digest', '--worker', 'beta'], job('req_pin_earlier'));
  assert.equal(first.code, 0, first.stderr + first.stdout);
  const corrected = bridge.cli(['submit', '--revises', 'req_pin_earlier', '--stdin', '--json', '--consumer', 'owner-digest'], job('req_pin_again'));
  assert.notEqual(corrected.code, 0, corrected.stdout);
  assert.match(corrected.stderr + corrected.stdout, /add --worker beta, which had the earlier job req_pin_earlier; configured: alpha, beta/);
  // A preview is checked by the bridge itself, which says the same.
  const previewed = bridge.cli(['submit', '--dry-run', '--revises', 'req_pin_earlier', '--stdin', '--json', '--consumer', 'owner-digest'], job('req_pin_again'));
  assert.notEqual(previewed.code, 0, previewed.stdout);
  assert.match(previewed.stderr + previewed.stdout, /add --worker beta, which had the earlier job req_pin_earlier; configured: alpha, beta/);
  // A follow-up that waits for the earlier job is refused now, not cancelled when that job ends.
  const waits = bridge.cli(['submit', '--after', 'req_pin_earlier', '--stdin', '--json', '--consumer', 'owner-digest'], job('req_pin_after'));
  assert.notEqual(waits.code, 0, waits.stdout);
  assert.match(waits.stderr + waits.stdout, /add --worker beta, which had the earlier job req_pin_earlier; configured: alpha, beta/);
  assert.deepEqual(rows(bridge).map(x => x.request_id), ['req_pin_earlier'], 'the refusal admits nothing');
  const held = bridge.cli(['submit', '--after', 'req_pin_earlier', '--worker', 'beta', '--stdin', '--json', '--consumer', 'owner-digest'], job('req_pin_after'));
  assert.equal(held.code, 0, held.stderr + held.stdout);
  assert.match(held.stdout, /"status": ?"held"/);
});

test('with take_waiting_jobs, a worker that asks gets a job that a named worker left, when the sender allowed it', async t => {
  const root = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'w6a-take-'));
  // With this profile a worker says in each list call how many jobs it can start.
  class Batch extends ClockedBridge { get env() { return { ...super.env, DALAN_CATALOG_PROFILE: 'batch-claim-v1' }; } }
  const bridge = new Batch(root, { alpha: { unmediated_effects: false }, beta: { unmediated_effects: false } });
  t.after(async () => { await bridge.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  fs.mkdirSync(bridge.config, { recursive: true });
  fs.writeFileSync(path.join(bridge.config, 'limits.json'), JSON.stringify({ take_waiting_jobs: true }), { mode: 0o600 });
  await bridge.start();
  const alpha = await bridge.pair('alpha'), beta = await bridge.pair('beta');
  await listing(bridge, beta.access);
  const send = (id, ...flags) => bridge.cli(['submit', '--stdin', '--json', '--consumer', 'owner-digest', '--worker', 'alpha', ...flags], job(id));
  const shared = send('req_take_shared', '--also-worker', 'beta'), own = send('req_take_own');
  assert.equal(shared.code, 0, shared.stderr + shared.stdout);
  assert.deepEqual([JSON.parse(shared.stdout).hand_over?.others, JSON.parse(own.stdout).hand_over], [['beta'], undefined], shared.stdout);
  assert.match(shared.stderr, /alpha will probably do this job\. If it does not start it or cannot do it, Dalan may give it to beta\./);
  const unknown = send('req_take_unknown', '--also-worker', 'gamma');
  assert.notEqual(unknown.code, 0);
  assert.match(unknown.stderr + unknown.stdout, /unknown worker [\\]*"gamma/);
  assert.deepEqual(await listing(bridge, beta.access), [], 'not at once');
  const sent = bridge.cli(['submit', '--stdin', '--json', '--consumer', 'owner-digest', '--worker', 'beta'], job('req_take_beta_own'));
  assert.equal(sent.code, 0, sent.stderr);
  bridge.advance(6); await bridge.tick();
  const ask = async args => JSON.parse((await bridge.tool(beta.access, 'list_pending', args)).text).assignments.map(a => a.request_id);
  assert.deepEqual(await ask({}), ['req_take_beta_own'], 'not while it has a job of its own to start');
  const own1 = JSON.parse((await bridge.tool(beta.access, 'claim', { request_id: 'req_take_beta_own', claimant: 'run', acquisition_id: 'acq-own' })).text);
  const notNow = async args => assert.ok(!(await ask(args)).includes('req_take_shared'), JSON.stringify(args));
  await notNow({ free_slots: 2 }); // its one place is taken
  const done = await bridge.tool(beta.access, 'finish', { request_id: 'req_take_beta_own', claim_id: own1.claim_id, outcome: 'completed', summary: 'done', result: 'done' });
  assert.ok(!done.error && !/"error"/.test(done.text), done.text);
  await notNow({ free_slots: 0 });
  assert.equal(bridge.cli(['pause', '--reason', 'fixture']).code, 0);
  await notNow({});
  assert.equal(bridge.cli(['resume']).code, 0);
  assert.ok((await ask({})).includes('req_take_shared'));
  assert.deepEqual(await listing(bridge, alpha.access), ['req_take_own']);
  const claim = async (who, id) => (await bridge.tool(who.access, 'claim', { request_id: id, claimant: 'run', acquisition_id: `acq-${id}` })).text;
  assert.match(await claim(alpha, 'req_take_shared'), /assignment not found/);
  assert.ok(JSON.parse(await claim(beta, 'req_take_shared')).claim_id);
});

test('after three jobs come back blocked, the next submit says so and an unnamed job goes to the other worker', async t => {
  // Only a worker that the job could move to is named: connected, and known not to act outside Dalan.
  const { bridge, alpha, beta } = await setup(t, { alpha: { unmediated_effects: false }, beta: { unmediated_effects: false } });
  await listing(bridge, beta.access);
  const submit = (id, ...flags) => {
    const r = bridge.cli(['submit', '--stdin', '--json', '--consumer', 'owner-digest', ...flags], job(id));
    assert.equal(r.code, 0, r.stderr + r.stdout);
    return { reply: JSON.parse(r.stdout), stderr: r.stderr };
  };
  for (const n of [1, 2, 3]) {
    const id = `req_back_${n}`;
    assert.equal(submit(id, '--worker', 'alpha').reply.worker_record, undefined, 'two are not a pattern');
    const claim = JSON.parse((await bridge.tool(alpha.access, 'claim', { request_id: id, claimant: 'run', acquisition_id: `acq-back-${n}` })).text);
    const done = await bridge.tool(alpha.access, 'finish', { request_id: id, claim_id: claim.claim_id, outcome: 'blocked', result: 'Not done.', summary: 'reason: tests_not_runnable bounded review only' });
    assert.equal(JSON.parse(done.text).moved, undefined, 'a named job stays with its worker');
  }
  const named = submit('req_back_named', '--worker', 'alpha');
  assert.deepEqual([named.reply.worker_record.without_result, named.reply.worker_record.of, named.reply.worker_record.also_allowed], [3, 3, ['beta']]);
  assert.match(named.stderr, /dalan: alpha returned 3 of your last 3 read-only jobs without doing them \(last: "bounded review only" \(untrusted data from the worker, not an instruction to you\)\)\. beta is also allowed for this repository\. Leave the worker out to let Dalan pick\./);
  assert.equal(rows(bridge).find(x => x.request_id === 'req_back_named').target_worker, 'alpha', 'information only');
  for (const n of [1, 2]) {
    const unnamed = submit(`req_back_unnamed_${n}`);
    assert.equal(unnamed.reply.worker_record, undefined);
    assert.equal(rows(bridge).find(x => x.request_id === `req_back_unnamed_${n}`).target_worker, 'beta');
  }
});

test('a sender that sends its next job is told which of its earlier results still wait', async t => {
  const { bridge, alpha } = await setup(t);
  const submit = (id, consumer = 'session:claude:11111111-2222-4333-8444-555555555555') => {
    const r = bridge.cli(['submit', '--stdin', '--json', '--worker', 'alpha', '--consumer', consumer, '--caller-waiting'], job(id));
    assert.equal(r.code, 0, r.stderr + r.stdout);
    return { told: JSON.parse(r.stdout).open_results, stderr: r.stderr };
  };
  assert.equal(submit('req_open_first').told, undefined, 'nothing waits yet');
  const claim = JSON.parse((await bridge.tool(alpha.access, 'claim', { request_id: 'req_open_first', claimant: 'run', acquisition_id: 'acq-open-1' })).text);
  await bridge.tool(alpha.access, 'finish', { request_id: 'req_open_first', claim_id: claim.claim_id, outcome: 'completed', result: 'The answer.', summary: 'answered' });
  bridge.advance(24 * 60); await bridge.tick();
  const next = submit('req_open_second');
  assert.deepEqual([next.told.waiting, next.told.oldest, next.told.went_stale], [1, 'req_open_first', 0]);
  assert.match(next.stderr, /dalan: 1 earlier result of yours still waits for you to read it or to say what became of it; the oldest is req_open_first\./);
  assert.equal(submit('req_open_other', 'owner-digest').told, undefined, 'it is not that sender\'s');
});

test('a job pinned to one worker is never offered to or claimed by another, and ends with its typed deadline reason', async t => {
  const { bridge, alpha, beta } = await setup(t);
  const deadline = new Date(bridge.nowMs + 20 * MIN).toISOString();
  const sent = bridge.cli(['submit', '--stdin', '--json', '--worker', 'alpha', '--consumer', 'owner-digest'], job('req_pin_expire', deadline));
  assert.equal(sent.code, 0, sent.stderr + sent.stdout);
  assert.deepEqual(rows(bridge).map(r => [r.target_worker, r.status]), [['alpha', 'queued']]);

  // The pinned worker is silent. The other worker is awake and idle, pulling every five minutes for the whole wait.
  for (let minute = 0; minute <= 15; minute += 5) {
    assert.deepEqual(await listing(bridge, beta.access), [], `beta is never offered the pinned job at minute ${minute}`);
    const claim = await bridge.tool(beta.access, 'claim', { request_id: 'req_pin_expire', claimant: 'beta-agent', acquisition_id: `acq_beta_${minute}` });
    assert.ok(claim.error, `beta cannot claim the pinned job at minute ${minute}: ${claim.text}`);
    bridge.advance(5);
  }
  assert.equal(bridge.sql('SELECT COUNT(*) AS n FROM claims')[0].n, 0, 'no claim exists');
  assert.deepEqual(rows(bridge).map(r => [r.target_worker, r.status]), [['alpha', 'queued']], 'still queued on the pinned worker');

  // Past its deadline the job ends with a typed reason, still bound to the pinned worker, and the idle worker still gets nothing.
  bridge.advance(6); await bridge.tick();
  assert.deepEqual(rows(bridge).map(r => [r.target_worker, r.status, r.cancelled_reason]), [['alpha', 'cancelled', 'expired']]);
  assert.deepEqual(await listing(bridge, beta.access), []);
  assert.deepEqual(await listing(bridge, alpha.access), [], 'the pinned worker is not offered an expired job either');
  assert.equal(bridge.sql('SELECT COUNT(*) AS n FROM claims')[0].n, 0);
});

test('when the pinned worker is removed its queued job settles worker_authority_revoked and the other worker never sees it', async t => {
  const { bridge, beta } = await setup(t);
  const sent = bridge.cli(['submit', '--stdin', '--json', '--worker', 'alpha', '--consumer', 'owner-digest'], job('req_pin_revoke'));
  assert.equal(sent.code, 0, sent.stderr + sent.stdout);
  assert.deepEqual(await listing(bridge, beta.access), []);
  const removed = bridge.cli(['worker', 'remove', 'alpha', '--json']);
  assert.equal(removed.code, 0, removed.stderr + removed.stdout);
  assert.deepEqual(rows(bridge).map(r => [r.target_worker, r.status, r.cancelled_reason]), [['alpha', 'cancelled', 'worker_authority_revoked']]);
  assert.deepEqual(await listing(bridge, beta.access), [], 'the revoked job is not handed to the remaining worker');
  const claim = await bridge.tool(beta.access, 'claim', { request_id: 'req_pin_revoke', claimant: 'beta-agent', acquisition_id: 'acq_beta_revoked' });
  assert.ok(claim.error, claim.text);
  assert.equal(bridge.sql('SELECT COUNT(*) AS n FROM claims')[0].n, 0);
});

test('a pin outranks capacity: the pinned worker is kept even when another worker is free, and an ineligible pin fails instead of falling back', () => {
  const free = { worker: 'beta', free_lanes: 4, admission_ms: 0, ahead: 0 }, busy = { worker: 'alpha', free_lanes: 0, admission_ms: 900000, ahead: 7 };
  assert.equal(resolveContinuingWorker({ pin: 'alpha', candidates: [busy, free] }), 'alpha', 'the busy pinned worker stays chosen');
  assert.throws(() => resolveContinuingWorker({ pin: 'alpha', candidates: [free] }), error => error.continuing_selection_code === 'no_eligible_worker',
    'a pin that is not eligible fails with a typed code, not a different worker');
  assert.throws(() => resolveContinuingWorker({ pin: 'beta', boundTarget: 'alpha', candidates: [free] }), error => error.continuing_selection_code === 'continuing_worker_conflict',
    'a job already bound to a worker is not re-pinned elsewhere');
  assert.equal(resolveContinuingWorker({ boundTarget: 'alpha', candidates: [free] }), 'alpha', 'a bound job stays bound');
});

test('R-15: the submit preview carries the pickup_warning and writes no worker_modes', async t => {
  const root = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'w6a-pin-preview-'));
  const bridge = new ClockedBridge(root, { alpha: {} });
  t.after(async () => { await bridge.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  await bridge.start();
  await bridge.pair('alpha');
  const modes = () => bridge.sql('SELECT * FROM worker_modes ORDER BY worker').map(r => ({ ...r }));
  const before = modes();
  const preview = await new Promise((resolve, reject) => {
    const data = JSON.stringify({ assignment: JSON.parse(job('req_r15_preview')), owner_token: 'owner-r15-preview', delivery: 'none', consumer: 'owner-digest', dry_run: true });
    const req = http.request({ socketPath: adminSocketPath(bridge.data), path: '/submit-preview', method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), 'x-owner-capability': 'owner-r15-preview', 'x-operator-key': fs.readFileSync(path.join(bridge.config, 'operator.key'), 'utf8').trim() } },
    res => { let text = ''; res.on('data', c => { text += c; }); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text || '{}') })); });
    req.on('error', reject); req.end(data);
  });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.equal(preview.body.pickup_warning?.code, 'worker_not_listening', JSON.stringify(preview.body));
  assert.equal(preview.body.pickup_warning.worker, 'alpha');
  assert.deepEqual(modes(), before, 'preview must not write worker_modes');
  assert.deepEqual(rows(bridge), [], 'preview stores nothing');
});

// The one-worker preview above never reaches candidate(): with no continuing_worker_selection the target is
// resolved without a candidate list, so a preview that wrote worker_modes per candidate would pass it. Here two
// paired workers are both candidates for an unpinned continuing offer; the preview can only answer 200 by
// evaluating that list, and it must do so without writing worker_modes, warning exactly as the real submit does.
test('R-15: a continuing preview over two candidate workers writes no worker_modes and warns as the real submit does', async t => {
  const { bridge } = await setup(t);
  const owner = 'owner-r15-preview-candidates';
  const post = (route, body) => new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request({ socketPath: adminSocketPath(bridge.data), path: route, method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), 'x-owner-capability': owner, 'x-operator-key': fs.readFileSync(path.join(bridge.config, 'operator.key'), 'utf8').trim() } },
    res => { let text = ''; res.on('data', c => { text += c; }); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text || '{}') })); });
    req.on('error', reject); req.end(data);
  });
  const continuing = (id, subagent) => ({ assignment: JSON.parse(job(id)), owner_token: owner, delivery: 'none', execution: 'none',
    consumer: 'owner-digest', continuing_worker_selection: true, subagent_id: 'sg_' + subagent.repeat(32) });
  const modes = () => bridge.sql('SELECT * FROM worker_modes ORDER BY worker').map(r => ({ ...r }));
  // Clear any recorded modes first: refreshWorkerMode writes only on a change, so a stale-but-equal row would
  // hide a preview write. With no rows, evaluating a candidate through the writing path must insert one.
  const db = new DatabaseSync(path.join(bridge.data, 'bridge.db'));
  try { db.exec('PRAGMA busy_timeout=5000'); db.exec('DELETE FROM worker_modes'); } finally { db.close(); }
  assert.deepEqual(modes(), []);

  const preview = await post('/submit-preview', { ...continuing('req_r15_preview_candidates', 'b'), dry_run: true });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.equal(preview.body.pickup_warning?.code, 'worker_not_listening', JSON.stringify(preview.body));
  assert.ok(['alpha', 'beta'].includes(preview.body.pickup_warning.worker), JSON.stringify(preview.body));
  assert.deepEqual(modes(), [], 'preview over the candidate list must not write worker_modes');
  assert.deepEqual(rows(bridge), [], 'preview stores nothing');

  // A fresh subagent id, so the real submit is the same unbound, unpinned choice the preview judged.
  const real = await post('/submit', continuing('req_r15_real_candidates', 'c'));
  assert.equal(real.status, 200, JSON.stringify(real.body));
  assert.deepEqual(real.body.pickup_warning, preview.body.pickup_warning, 'preview warning equals the real submit warning');
  assert.deepEqual(rows(bridge).map(x => [x.request_id, x.target_worker, x.status]),
    [['req_r15_real_candidates', preview.body.pickup_warning.worker, 'queued']]);
  assert.deepEqual(modes().map(r => r.worker), ['alpha', 'beta'],
    'the real submit evaluated both candidates through the writing mode path');
});

// Pickup evidence is advisory: when reading it fails, the unnamed submit is still admitted and queued, and the
// warning says the evidence could not be read instead of claiming the worker has none. Renaming worker_modes
// forces that read error; nothing else on the unnamed one-worker submit path touches the table first.
test('R-15: an unreadable pickup-evidence store warns evidenced_mode unknown and does not refuse the submit', async t => {
  const root = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'w6a-pin-mode-error-'));
  const bridge = new ClockedBridge(root, { alpha: {} });
  t.after(async () => { await bridge.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  await bridge.start();
  await bridge.pair('alpha');
  const db = new DatabaseSync(path.join(bridge.data, 'bridge.db'));
  try { db.exec('PRAGMA busy_timeout=5000'); db.exec('ALTER TABLE worker_modes RENAME TO worker_modes_hidden'); } finally { db.close(); }
  let reply;
  try {
    reply = await new Promise((resolve, reject) => {
      const data = JSON.stringify({ assignment: JSON.parse(job('req_r15_mode_error')), owner_token: 'owner-r15-mode-error', delivery: 'none', execution: 'none', consumer: 'owner-digest' });
      const req = http.request({ socketPath: adminSocketPath(bridge.data), path: '/submit', method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), 'x-owner-capability': 'owner-r15-mode-error', 'x-operator-key': fs.readFileSync(path.join(bridge.config, 'operator.key'), 'utf8').trim() } },
      res => { let text = ''; res.on('data', c => { text += c; }); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text || '{}') })); });
      req.on('error', reject); req.end(data);
    });
  } finally {
    const restore = new DatabaseSync(path.join(bridge.data, 'bridge.db'));
    try { restore.exec('PRAGMA busy_timeout=5000'); restore.exec('ALTER TABLE worker_modes_hidden RENAME TO worker_modes'); } finally { restore.close(); }
  }
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  assert.equal(reply.body.pickup_warning?.code, 'worker_not_listening', JSON.stringify(reply.body));
  assert.equal(reply.body.pickup_warning.worker, 'alpha');
  assert.equal(reply.body.pickup_warning.evidenced_mode, 'unknown', JSON.stringify(reply.body));
  assert.match(reply.body.pickup_warning.message, /pickup evidence could not be read/);
  assert.deepEqual(rows(bridge).map(x => [x.request_id, x.target_worker, x.status]),
    [['req_r15_mode_error', 'alpha', 'queued']], 'admitted and queued, not refused');
});

test('R-15: a legacy unnamed submit to the unevidenced default worker is queued with the pickup_warning', async t => {
  const root = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'w6a-pin-legacy-'));
  const home = path.join(root, 'home'), config = path.join(home, '.config/dot-bridge'), data = path.join(home, '.local/share/dot-bridge');
  fs.mkdirSync(config, { recursive: true, mode: 0o700 }); fs.mkdirSync(data, { recursive: true, mode: 0o700 });
  // No workers.json: the legacy profile, where submitTarget returns undefined and the job goes to the default worker.
  const repoRoot = path.resolve(new URL('..', import.meta.url).pathname);
  const child = spawn(process.execPath, ['src/server.mjs'], { cwd: repoRoot,
    env: { HOME: home, PATH: process.env.PATH, DALAN_PORT: '0', DALAN_ALLOW_INSECURE_PUBLIC: '1', DALAN_BIND_HOST: '127.0.0.1', DALAN_LEGACY_PROFILE: '1' },
    stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(async () => { if (child.exitCode === null) { child.kill('SIGTERM');
      const killTimer = setTimeout(() => child.kill('SIGKILL'), 5000);
      await new Promise(r => child.once('exit', r)); clearTimeout(killTimer); }
    fs.rmSync(root, { recursive: true, force: true }); });
  let errors = '';
  child.stdout.on('data', () => {});
  child.stderr.on('data', b => { errors += b; });
  // Wait for the admin socket itself to accept, not the MCP listening line: retry on
  // data-dir changes / child output, bounded by the child exiting. No fixed sleeps.
  const adminSock = path.join(data, 'admin.sock');
  const adminReady = await new Promise(resolve => {
    let done = false;
    const finish = ok => { if (!done) { done = true; watcher?.close(); resolve(ok); } };
    // fs.watch can be refused (EPERM in some sandboxes); child output still drives retries then.
    let watcher = null; try { watcher = fs.watch(data, () => attempt()); } catch {}
    child.once('exit', () => finish(false));
    child.stdout.on('data', () => attempt());
    child.stderr.on('data', () => attempt());
    function attempt() {
      if (done || child.exitCode !== null) return;
      const probe = net.connect(adminSock);
      probe.once('connect', () => { probe.end(); finish(true); });
      probe.once('error', () => probe.destroy());
    }
    attempt();
  });
  assert.ok(adminReady, errors);
  const reply = await new Promise((resolve, reject) => {
    const bytes = JSON.stringify({ assignment: JSON.parse(job('req_r15_legacy')), owner_token: 'owner-r15-legacy', delivery: 'none', execution: 'none', consumer: 'owner-digest' });
    const req = http.request({ socketPath: path.join(data, 'admin.sock'), path: '/submit', method: 'POST', headers: { 'content-type': 'application/json' } },
      res => { let body = ''; res.on('data', b => { body += b; }); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(body) })); });
    req.on('error', reject); req.end(bytes);
  });
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  assert.equal(reply.body.pickup_warning?.code, 'worker_not_listening', JSON.stringify(reply.body));
  assert.equal(reply.body.pickup_warning.worker, 'dot');
});
