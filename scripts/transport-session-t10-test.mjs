#!/usr/bin/env node
// v3 T10: one known executor session owns several jobs; terminating that session affects only what it observably owns.
// The session is the MCP transport session the bridge issued on initialize (Mcp-Session-Id), never one inferred from timing.
import assert from 'node:assert/strict';
import net from 'node:net';
import {writeFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {Store} from '../src/store.mjs';
import {grantTransportSession,issueTransportSession,migrateTransportSessions} from '../src/transport-sessions.mjs';
import {harness} from './fault-cancel-finish-e2e.mjs';

const fixturePayload=id=>({schema_version:1,request_id:id,brief:'transport session fixture',inputs:[],expected_output:'one report',execution_scope:'read-only'});

test('a grant records only the session it was made on, never one matched by timestamp',()=>{
  const store=new Store(':memory:',{now:()=>1_800_000_000_000});
  try {
    for(const id of ['req_headered','req_bare']) store.submit(fixturePayload(id),'fixture-thread','fixture-environment','owner-'+id);
    const session=issueTransportSession(store.db,{worker:'dot',subject:'local-principal'},new Date(store.nowMs()));
    grantTransportSession.run(session,()=>store.claim('req_headered','fixture-worker','local-principal',4));
    store.claim('req_bare','fixture-worker','local-principal',4);
    const rows=store.db.prepare('SELECT request_id,claimed_at,transport_session_id FROM claims ORDER BY request_id').all();
    assert.equal(rows[0].claimed_at,rows[1].claimed_at,'both grants land at the same instant');
    assert.deepEqual(rows.map(r=>[r.request_id,r.transport_session_id]),[['req_bare',null],['req_headered',session]]);
    assert.equal(store.get('req_bare').claim.transport_session_id,null);
    // The migration is additive and repeatable.
    migrateTransportSessions(store.db);migrateTransportSessions(store.db);
  } finally { store.db.close(); }
});

test('ending one worker session leaves acknowledged, lost-reply and unfinished work distinct',{timeout:60_000},async()=>{
  const h=await harness('transport-session-t10',{legacyHome:true});
  let port,secret;
  const url=()=>'http://127.0.0.1:'+port+'/'+secret+'/mcp';
  async function post(body,session) {
    const headers={'content-type':'application/json',accept:'application/json, text/event-stream'};
    if(session)headers['mcp-session-id']=session;
    return fetch(url(),{method:'POST',headers,body:JSON.stringify(body),signal:AbortSignal.timeout(10000)});
  }
  async function initialize() {
    const response=await post({jsonrpc:'2.0',id:randomUUID(),method:'initialize',params:{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'fixture',version:'1'}}});
    assert.equal(response.status,200);
    const session=response.headers.get('mcp-session-id');
    assert.match(session??'',/^[\x21-\x7e]{16,}$/,'MCP requires visible ASCII session ids');
    await response.json();
    return session;
  }
  async function tool(name,args,session) {
    const response=await post({jsonrpc:'2.0',id:randomUUID(),method:'tools/call',params:{name,arguments:args}},session);
    assert.equal(response.status,200,name);
    const value=await response.json();assert.ok(!value.error,JSON.stringify(value));
    return value.result.isError?{error:value.result.content[0].text}:JSON.parse(value.result.content[0].text);
  }
  function del(session) {
    const headers=session?{'mcp-session-id':session}:{};
    return fetch(url(),{method:'DELETE',headers,signal:AbortSignal.timeout(10000)}).then(r=>r.status);
  }
  // The worker never reads the finish reply: the connection closes right after the request is flushed.
  function unreadFinish(args,session) {
    return new Promise((resolve,reject)=>{
      const socket=new net.Socket();socket.pause();
      socket.on('error',reject);
      socket.connect(port,'127.0.0.1',()=>{
        const body=JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'finish',arguments:args}});
        socket.write('POST /'+secret+'/mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\nMcp-Session-Id: '+session+
          '\r\nContent-Length: '+Buffer.byteLength(body)+'\r\nConnection: close\r\n\r\n'+body,error=>{
          if(error){socket.destroy();return reject(error);}
          assert.equal(socket.bytesRead,0,'finish reply unexpectedly read');
          socket.destroy();resolve();
        });
      });
    });
  }
  const db=fn=>h.inspect(s=>fn(s.db));
  try {
    await writeFile(h.home+'/.config/dot-bridge/limits.json',JSON.stringify({max_claimed_outer_assignments:8}),{mode:0o600});
    await h.start();
    ({port,secret}=h);
    assert.ok(port,'bridge port');

    const one=await initialize(),two=await initialize();
    assert.notEqual(one,two);
    const jobs={};
    for(const name of ['A','B','C','D','E','F']) {const f=h.fixture();await h.submit(f);jobs[name]=f;}
    const claim=(name,session)=>tool('claim',{request_id:jobs[name].id,claimant:'fixture-worker',acquisition_id:'t10-'+name},session);
    const granted={};
    for(const name of ['A','B','C']) granted[name]=await claim(name,one);
    granted.D=await claim('D',two);
    // A request without the header, landing together with a headered one, and a request with an id this bridge never
    // issued: both are served and both record an unknown session.
    [granted.E]=await Promise.all([claim('E',undefined),tool('get',{request_id:jobs.A.id},one)]);
    granted.F=await claim('F','not-a-session-this-bridge-issued');
    for(const name of Object.keys(granted)) assert.ok(granted[name].claim_id,name+': '+JSON.stringify(granted[name]));
    const session=async name=>(await h.ownerGet(jobs[name])).claim;
    for(const name of ['A','B','C']) assert.equal((await session(name)).transport_session_id,one,name);
    assert.equal((await session('D')).transport_session_id,two);
    assert.equal((await session('E')).transport_session_id,null,'no header records unknown, not a session guessed from timing');
    assert.equal((await session('F')).transport_session_id,null,'an unissued id records unknown');

    // A finishes and the owner acknowledges it.
    const finishA={request_id:jobs.A.id,claim_id:granted.A.claim_id,outcome:'completed',summary:'A done',result:'result A'};
    const reportA=await tool('finish',finishA,one);
    assert.ok(reportA.receipt_id,JSON.stringify(reportA));
    const accepted=await h.admin('/accept',{id:jobs.A.id,note:'fixture acknowledgement'},{'x-owner-capability':jobs.A.owner});
    assert.equal(accepted.status,200,JSON.stringify(accepted));
    // B finishes but its reply is lost.
    const finishB={request_id:jobs.B.id,claim_id:granted.B.claim_id,outcome:'completed',summary:'B done',result:'result B'};
    await unreadFinish(finishB,one);
    await h.waitFor(()=>db(d=>d.prepare('SELECT 1 FROM reports WHERE request_id=?').get(jobs.B.id)),'B report committed');

    // End session one, and only it.
    assert.equal(await del(one),200);
    assert.equal(await del(one),200,'ending an ended session is idempotent');
    assert.equal(await del('not-a-session-this-bridge-issued'),404);
    assert.equal(await del(undefined),405,'DELETE without a session stays unsupported');
    const ended=await post({jsonrpc:'2.0',id:randomUUID(),method:'ping'},one);
    assert.equal(ended.status,404,'MCP: a terminated session id gets 404 so the client starts a new session');
    await ended.text();

    // A's result and decision survive.
    const a=await h.ownerGet(jobs.A);
    assert.equal(a.status,'finished');assert.equal(a.report.result,'result A');assert.equal(a.report.receipt_id,reportA.receipt_id);
    assert.equal(a.decision.decision,'accepted');
    // B is recovered by exact retry from a new session, with one report and the original receipt.
    const three=await initialize();
    const retryB=await tool('finish',finishB,three);
    assert.ok(retryB.receipt_id,JSON.stringify(retryB));
    assert.equal(db(d=>d.prepare('SELECT count(*) n FROM reports WHERE request_id=?').get(jobs.B.id).n),1,'no duplicate report');
    assert.equal(retryB.receipt_id,db(d=>d.prepare('SELECT receipt_id FROM reports WHERE request_id=?').get(jobs.B.id).receipt_id));
    // C stays claimed and unresolved: not finished, failed, released or closed by the session's end.
    const c=await h.ownerGet(jobs.C);
    assert.equal(c.status,'claimed');assert.equal(c.report,null);assert.equal(c.failure_type,null);
    assert.equal(c.claim.state,'active');assert.equal(c.claim.claim_id,granted.C.claim_id);
    assert.equal(c.claim.transport_session_id,one);assert.ok(c.claim.transport_session_ended_at,'the owner sees the session end');
    assert.equal(db(d=>d.prepare("SELECT count(*) n FROM lifecycle_events WHERE request_id=? AND type IN ('abandoned','completed','cancelled')").get(jobs.C.id).n),0);
    // D, on the other session, is untouched.
    const d=await h.ownerGet(jobs.D);
    assert.equal(d.status,'claimed');assert.equal(d.claim.claim_id,granted.D.claim_id);
    assert.equal(d.claim.transport_session_id,two);assert.equal(d.claim.transport_session_ended_at,undefined);
    const stillTwo=await tool('get',{request_id:jobs.D.id},two);
    assert.equal(stillTwo.status,'claimed');
    // Nothing anywhere was closed as a lost session.
    assert.equal(db(d=>d.prepare("SELECT count(*) n FROM reports WHERE summary LIKE 'worker_session_lost:%' OR summary LIKE 'lease_expired_repeatedly:%'").get().n),0);
    h.beginPassedTeardown();
  } finally { await h.close(); }
});
