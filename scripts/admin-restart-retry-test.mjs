// A caller that asks the bridge for something while it restarts gets its answer once the bridge is back, not an error.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { retryableAdminMutationRefusal } from '../src/admin-http-client.mjs';
import { requesterErrorFields } from '../src/requester-advice.mjs';
import os from 'node:os';
import path from 'node:path';
import { adminRequestThroughRestart } from '../src/acp-bridge.mjs';

const scratch = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'rr-'));
test.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
process.env.DOT_ACP_RESTART_RETRY_STEP_MS = '40';

const listen = (socket, handler) => new Promise(resolve => { const server = http.createServer(handler); server.listen(socket, () => resolve(server)); });
const json = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
const closeServer = server => new Promise(resolve => { server.closeAllConnections?.(); server.close(resolve); });

test('a restart in the middle of a call (socket gone, then quiescing, then open) ends with the answer', async () => {
  process.env.DOT_ACP_RESTART_RETRY_MS = '5000';
  const socket = path.join(scratch, 'a.sock');
  let quiescingAnswers = 0, writes = 0;
  const call = adminRequestThroughRestart(socket, '/submit', { method: 'POST', payload: { id: 'x' } });
  await new Promise(resolve => setTimeout(resolve, 250)); // the socket does not exist yet: the bridge is down
  const server = await listen(socket, (req, res) => {
    req.resume();
    if (quiescingAnswers < 2) { quiescingAnswers++; return json(res, 503, { code:'bridge_quiescing', request_certainty:'declined', error:'bridge_quiescing: bridge paused for a restart; retry after it reopens.' }); }
    writes++; json(res, 200, { ok: true });
  });
  try {
    assert.deepEqual(await call, { ok: true });
    assert.equal(quiescingAnswers, 2);
    assert.equal(writes, 1, 'the write reached the bridge once, after it reopened');
  } finally { await closeServer(server); }
});

test('a write that was sent and then timed out is not repeated', async () => {
  process.env.DOT_ACP_RESTART_RETRY_MS = '5000';
  const socket = path.join(scratch, 'b.sock');
  let seen = 0;
  const server = await listen(socket, req => { req.resume(); seen++; /* never answers */ });
  try {
    await assert.rejects(adminRequestThroughRestart(socket, '/submit', { method: 'POST', payload: { id: 'y' }, timeoutMs: 150 }), e => e.kind === 'transport');
    assert.equal(seen, 1);
  } finally { await closeServer(server); }
});

test('a read that timed out is repeated, and the budget ends the retrying', async () => {
  process.env.DOT_ACP_RESTART_RETRY_MS = '5000';
  const socket = path.join(scratch, 'c.sock');
  let seen = 0;
  const server = await listen(socket, (req, res) => { req.resume(); seen++; if (seen >= 2) json(res, 200, { counts: [] }); });
  try {
    assert.deepEqual(await adminRequestThroughRestart(socket, '/status', { timeoutMs: 150 }), { counts: [] });
    assert.equal(seen, 2);
  } finally { await closeServer(server); }
});

test('restart retry spends the configured budget without scheduling a retry beyond it', async () => {
  process.env.DOT_ACP_RESTART_RETRY_MS = '300';
  let time = 0;
  const attempts = [], sleeps = [];
  const absent = Object.assign(new Error('fixture socket absent'), {code:'ENOENT',kind:'transport',request_certainty:'not_sent'});
  await assert.rejects(adminRequestThroughRestart(path.join(scratch, 'nobody.sock'), '/status', {}, {
    now: () => time,
    sleep: async ms => { sleeps.push(ms); time += ms; },
    request: async () => { attempts.push(time); if (time > 300) assert.fail('attempt beyond restart budget'); throw absent; },
  }), error => error === absent);
  assert.deepEqual(attempts, [0, 40, 80, 120, 160, 200, 240, 280]);
  assert.deepEqual(sleeps, Array(7).fill(40));
});

test('the default admin deadline allows a busy host: a 6 s answer is not a deadline error', async () => {
  delete process.env.DOT_ACP_HTTP_TIMEOUT_MS;
  process.env.DOT_ACP_RESTART_RETRY_MS = '0';
  const socket = path.join(scratch, 'd.sock');
  const server = await listen(socket, (req, res) => { req.resume(); setTimeout(() => json(res, 200, { ok: 1 }), 5500); });
  try { assert.deepEqual(await adminRequestThroughRestart(socket, '/status'), { ok: 1 }); }
  finally { await closeServer(server); }
});

// Scripted Node request/socket events exercise the real response parser and
// retry loop without creating any listener or contacting a service.
function scriptedAdmin(t, steps) {
  let count = 0, time = 0;
  const original = http.request;
  t.after(() => { http.request = original; });
  http.request = (_options, receive) => {
    const req = new EventEmitter();
    req.destroy = () => {};
    req.end = () => queueMicrotask(() => {
      const step = steps[count++];
      assert.ok(step, 'unexpected mutation retry');
      const socket = new EventEmitter();
      socket.connecting = true;
      req.emit('socket', socket);
      if (step.connected) {
        socket.connecting = false;
        socket.emit('connect');
      }
      if (step.error) return req.emit('error', step.error);
      const reply = new EventEmitter();
      reply.statusCode = step.status;
      reply.headers = {};
      receive(reply);
      reply.emit('data', Buffer.from(JSON.stringify(step.body)));
      reply.emit('end');
    });
    return req;
  };
  return {
    count: () => count,
    call: (method = 'POST') => adminRequestThroughRestart(path.join(scratch, 'fixture.sock'), '/submit',
      { method, payload: { id: 'inert-fixture' } }, { now: () => time, sleep: async ms => { time += ms; } }),
  };
}
const success = { connected:true, status:200, body:{ ok:true } };
const paused = 'bridge_quiescing: bridge paused for a restart; retry after it reopens.';
const connectError = () => Object.assign(new Error('fixture connect refused'), { code:'ECONNREFUSED', syscall:'connect' });

test('fake admin: actual pre-connect refusal and confirmed quiescing can retry', async t => {
  const transport = scriptedAdmin(t, [
    { error:connectError() },
    { connected:true, status:503, body:{ code:'bridge_quiescing', request_certainty:'declined', error:'paused' } },
    success,
  ]);
  assert.deepEqual(await transport.call(), { ok:true });
  assert.equal(transport.count(), 3);
});

for (const [label, fault] of [
  ['same text without code', { connected:true, status:503, body:{ error:paused, request_certainty:'declined' } }],
  ['unrelated refusal code in 503', { connected:true, status:503, body:{ error:paused, code:'unknown_request', request_certainty:'declined' } }],
  ['no explicit decline', { connected:true, status:503, body:{ error:paused, code:'bridge_quiescing' } }],
  ['wrong status', { connected:true, status:502, body:{ error:paused, code:'bridge_quiescing', request_certainty:'declined' } }],
  ['transport error after connect', { connected:true, error:connectError() }],
  ['transport message without connect evidence', { error:Object.assign(new Error('ENOENT'),{ code:'ENOENT' }) }],
]) test(`fake admin: ${label} is unconfirmed and not retried`, async t => {
  const transport = scriptedAdmin(t, [fault, success]);
  await assert.rejects(transport.call(), error => {
    assert.equal(retryableAdminMutationRefusal(error), false, 'ACP outer submit loop must also refuse a retry');
    const fields = requesterErrorFields(error, { mutationSent:true, action:'submit' });
    assert.equal(fields.request_certainty, 'unconfirmed');
    assert.equal(fields.code, 'owner_result_unconfirmed');
    return true;
  });
  assert.equal(transport.count(), 1);
});

test('fake admin: expired retry budget preserves the exact distinction between unsent and declined', async t => {
  const saved = process.env.DOT_ACP_RESTART_RETRY_MS;
  process.env.DOT_ACP_RESTART_RETRY_MS = '0';
  t.after(() => {
    if (saved === undefined) delete process.env.DOT_ACP_RESTART_RETRY_MS;
    else process.env.DOT_ACP_RESTART_RETRY_MS = saved;
  });
  const transport = scriptedAdmin(t, [
    { error:connectError() },
    { connected:true, status:503, body:{ code:'bridge_quiescing', request_certainty:'declined', error:'fixture diagnostic' } },
  ]);
  const fields = error => requesterErrorFields(error, { mutationSent:true, action:'submit' });
  await assert.rejects(transport.call(), error => fields(error).request_certainty === 'not_sent');
  await assert.rejects(transport.call(), error => {
    assert.equal(fields(error).request_certainty, 'declined');
    assert.equal(fields(error).code, 'bridge_quiescing');
    assert.doesNotMatch(fields(error).error, /fixture diagnostic/);
    return true;
  });
  assert.equal(transport.count(), 2);
});

test('fake admin: a GET still retries a transport failure after connection', async t => {
  const transport = scriptedAdmin(t, [{ connected:true, error:new Error('fixture reply lost') }, success]);
  assert.deepEqual(await transport.call('GET'), { ok:true });
  assert.equal(transport.count(), 2);
});

test('fake admin: official sealed GET response retries without a mutation decline', async t => {
  const transport = scriptedAdmin(t, [
    {connected:true,status:503,body:{code:'bridge_quiescing',error:paused,retryable:true}},
    success,
  ]);
  assert.deepEqual(await transport.call('GET'),{ok:true});
  assert.equal(transport.count(),2);
});

test('fake admin: official quiescing GET honors a nonretryable reply', async t => {
  const transport = scriptedAdmin(t, [
    {connected:true,status:503,body:{code:'bridge_quiescing',error:paused,retryable:false}},
    success,
  ]);
  await assert.rejects(transport.call('GET'),{http_status:503});
  assert.equal(transport.count(),1);
});

test('fake admin: quiescing text alone does not earn a GET retry', async t => {
  const transport = scriptedAdmin(t, [
    {connected:true,status:503,body:{error:paused,retryable:true}},
    success,
  ]);
  await assert.rejects(transport.call('GET'),{http_status:503});
  assert.equal(transport.count(),1);
});

async function fixtureConflict(reconciledRow) {
  const source=fs.readFileSync(new URL('../bin/dot-acp-agent.mjs',import.meta.url),'utf8');
  const start=source.indexOf('async function acquire('), end=source.indexOf('async function resultText(',start);
  assert.ok(start>=0&&end>start);
  const requests=[], reads=[];
  const ctl={abort:new AbortController()};
  // Execute only acquisition with fake reads, request sink, and memory-only persisted intent.
  // Importing the actual ACP entry point would start an adapter.
  const deps={
    explicitReadIntent:()=>null, sha256:x=>x, MAX_ATTEMPTS:6, SUBMIT_RETRIES:2,
    attemptId:(root,attempt)=>attempt===1?root:root+'_r'+attempt,
    readRow:async id=>{reads.push(id);return reads.length===1?null:reconciledRow;},
    CONFIGURED_WORKER:'dot',WORKER:'dot',bridgeRefusal:()=>null,IN_FLIGHT_CAP:2,VALID_MS:60_000,
    prepareAssignmentWithContext:async ()=>({assignment:{inputs:[]}}),
    tokenFor:()=> 'fixture-token',
    call:async (route,_id,opts)=>{
      requests.push(route);
      if(route==='/status')return {default_worker:'dot'};
      if(route==='/submit-preview')return {verdict:'admissible'};
      assert.equal(route,'/submit');
      assert.equal(opts.payload.owner_token,'fixture-token');
      throw Object.assign(new Error('request_id conflict'),{kind:'http',http_status:409});
    },
    SUBMIT_DEADLINE_MS:1000,currentTurn:()=>true,publishPending:()=>{},
    withoutNote:x=>x,assertReadIntent:()=>{},isKeyedWithdrawal:()=>false,
    attachedAdmission:row=>row.status,storedRepositoryContext:()=>null,
    unconfirmedSubmit:()=>Object.assign(new Error('unconfirmed'),{code:'owner_result_unconfirmed'}),
    Refusal:Error,
  };
  const acquire=new Function(...Object.keys(deps),`${source.slice(start,end)}; return acquire;`)(...Object.values(deps));
  try {return {result:await acquire({}, {root:true,requestRoot:'fixture-rid',brief:'fixture'},ctl),requests,reads,ctl};}
  catch(error) {return {error,requests,reads,ctl};}
}

test('fake admin: untyped conflict reads back only the exact admission without sending again', async () => {
  const absent=await fixtureConflict(null);
  assert.deepEqual(absent.requests,['/status','/submit-preview','/submit']);
  assert.deepEqual(absent.reads,['fixture-rid','fixture-rid']);
  assert.equal(absent.error?.code,'owner_result_unconfirmed');
  assert.equal(absent.ctl.pending?.rid,'fixture-rid');
  assert.equal(absent.ctl.pending?.submission_pending,true);

  const matching=await fixtureConflict({status:'queued',assignment:{brief:'fixture'}});
  assert.deepEqual(matching.requests,['/status','/submit-preview','/submit']);
  assert.deepEqual(matching.reads,['fixture-rid','fixture-rid']);
  assert.equal(matching.result?.rid,'fixture-rid');
  assert.equal(matching.result?.admission,'queued');

  const competing=await fixtureConflict({status:'queued',assignment:{brief:'other'}});
  assert.deepEqual(competing.requests,['/status','/submit-preview','/submit']);
  assert.deepEqual(competing.reads,['fixture-rid','fixture-rid']);
  assert.match(competing.error?.message,/different brief/);
});
