import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import * as bridge from '../src/acp-bridge.mjs';
import {defaultPath} from '../src/paths.mjs';
import {adminSocketPath} from '../src/admin-socket.mjs';
import {harness} from './fault-cancel-finish-e2e.mjs';
import {startAdapter} from './acp-client.mjs';

test('native follow-up has an anchored directive and a session-derived handle',()=>{
  const work='fixture_prev_1234';
  const a=bridge.nativeContinuingHandle('fixture-session-one');
  assert.match(a,/^sg_[a-f0-9]{64}$/);
  assert.equal(bridge.nativeContinuingHandle('fixture-session-one'),a);
  assert.notEqual(bridge.nativeContinuingHandle('fixture-session-two'),a);
  assert.equal(bridge.parseNativeFollow('Just mention '+work+' here.'),null);
  assert.deepEqual(bridge.parseNativeFollow('Follow-up '+work+'\nKeep '+work+' in the text.'),
    {prior:work,brief:'Keep '+work+' in the text.'});
  assert.throws(()=>bridge.parseNativeFollow('Follow-up '+work),/No work was submitted/);
});

test('real ACP reopen and exact linked follow-up use the owner socket', {timeout:60_000}, async()=>{
  const h=await harness('native-continuing',{legacyHome:true});
  const socket=adminSocketPath(defaultPath(h.home,'.local/share/dot-bridge'));
  const secretFile=defaultPath(h.home,'.config/dot-bridge/acp-secret');
  const env={HOME:h.home,DALAN_HOME:h.home,DOT_ACP_SOCKET:socket,DOT_ACP_SECRET_FILE:secretFile,
    DOT_ACP_STATE_DIR:join(h.home,'acp'),DOT_ACP_WORKER:'dot',DOT_ACP_HEARTBEAT_MS:'300'};
  const apps=[];
  const spawn=async()=>{
    const a=startAdapter(env,h.home);apps.push(a);
    assert.ok(await a.init());return a;
  };
  const rows=()=>h.inspect(s=>s.db.prepare('SELECT request_id FROM assignments ORDER BY rowid').all().map(x=>x.request_id));
  const firstText='Summarize this inert note about fixture parking spaces.';
  async function stop(a) {a.kill('SIGKILL');await a.exited;}
  try {
    await h.start();
    const a=await spawn(), session=(await a.newSession(h.home)).sessionId;
    assert.ok(session);
    const lost=a.prompt(session,firstText);
    await h.waitFor(()=>rows().length===1,'first durable admission');
    const [first]=rows();
    const secret=(await readFile(secretFile,'utf8')).trim();
    const firstToken=bridge.ownerToken(secret,first);
    const initial=await h.admin('/get?id='+first+'&peek=1',null,{'x-owner-capability':firstToken});
    assert.equal(initial.status,200);
    assert.equal(initial.body.subagent_id,bridge.nativeContinuingHandle(session));
    await stop(a);await lost;
    const original=h.inspect(s=>{
      const c=s.claim(first,'fixture worker');
      return s.finish(first,c.claim_id,'completed','First result','Original fixture answer.');
    });
    const b=await spawn();
    assert.ok((await b.loadSession(session,h.home)).result);
    assert.equal((await b.prompt(session,'Continue where you left off.')).result.stopReason,'end_turn');
    assert.ok(b.rawText('agent_message_chunk').includes('Original fixture answer.'));
    assert.deepEqual(rows(),[first]);
    assert.equal((await b.prompt(session,'Recover '+first)).result.stopReason,'end_turn');
    const unknown=await b.prompt(session,'Recover fixture_unknown_work');
    assert.match(unknown.error?.message??'',/cannot recover the named work/);
    assert.deepEqual(rows(),[first]);
    const nextText='Follow-up '+first+'\nImprove the exact answer for '+first+' with one more example.';
    const follow=b.prompt(session,nextText);
    await h.waitFor(()=>rows().length===2,'second durable admission');
    const [,second]=rows();
    const secondToken=bridge.ownerToken(secret,second);
    assert.notEqual(secondToken,firstToken);
    const linked=await h.admin('/get?id='+second+'&peek=1',null,{'x-owner-capability':secondToken});
    assert.equal(linked.status,200);
    assert.equal(linked.body.subagent_id,initial.body.subagent_id);
    assert.equal(linked.body.follows.request_id,first);
    assert.ok(linked.body.assignment.brief.includes('Improve the exact answer for '+first));
    assert.ok(!linked.body.assignment.brief.includes('Follow-up '+first));
    const history=await h.admin('/subagent?id='+linked.body.subagent_id,null,{'x-owner-capability':firstToken});
    assert.equal(history.status,200);
    assert.deepEqual(history.body.work.map(x=>x.request_id),[first,second]);
    assert.equal(history.body.work[0].report.receipt_id,original.receipt_id);
    assert.notEqual((await h.admin('/get?id='+second+'&peek=1',null,{'x-owner-capability':firstToken})).status,200);
    h.inspect(s=>{
      const c=s.claim(second,'fixture worker');
      s.finish(second,c.claim_id,'completed','Follow-up result','Second fixture answer.');
    });
    assert.equal((await follow).result.stopReason,'end_turn');
    assert.equal((await b.prompt(session,nextText)).result.stopReason,'end_turn');
    assert.deepEqual(rows(),[first,second]);
    const c=await spawn(), foreign=(await c.newSession(h.home)).sessionId;
    const refused=await c.prompt(foreign,nextText);
    assert.match(refused.error?.message??'',/does not own the named completed work/);
    assert.deepEqual(rows(),[first,second]);
    h.beginPassedTeardown();
  } finally {
    for(const a of apps)if(a.child.exitCode===null)await stop(a);
    await h.close();
  }
});

test('owner projection distinguishes keyed queued withdrawal from other cancelled or requeued states',async()=>{
  const {Store}=await import('../src/store.mjs');
  const {mkdtemp,rm}=await import('node:fs/promises');
  const {tmpdir}=await import('node:os');
  const dir=await mkdtemp(join(tmpdir(),'dalan-native-queued-withdrawal-'));
  const db=new Store(join(dir,'bridge.db'));
  try {
    const cases=['fixture_keyed','fixture_legacy','fixture_requeued'];
    for(const request_id of cases)db.submit({schema_version:1,request_id,brief:'Read-only fixture',inputs:[],
      expected_output:'One finding',execution_scope:'read-only'},{mode:'none'},'','fixture-owner');
    const [keyed,legacy,requeued]=cases;
    assert.equal(db.cancelIfQueued(keyed,{key:'fixture-key',owner:'fixture-owner'}).disposition,'withdrawn_while_queued');
    assert.deepEqual(db.ownerOfferView(keyed),{state:'terminal',status:'cancelled',withdrawal_disposition:'withdrawn_while_queued'});
    assert.deepEqual(db.offerView(keyed),{state:'terminal',status:'cancelled'});
    db.cancelIfQueued(legacy);
    assert.deepEqual(db.ownerOfferView(legacy),{state:'terminal',status:'cancelled'});
    db.claim(requeued,'fixture');
    db.abandon(requeued,{actor:'system',reason:'lease_expired'});
    assert.equal(db.cancelIfQueued(requeued,{key:'fixture-key',owner:'fixture-owner'}).disposition,'already_accepted');
    assert.equal(db.ownerOfferView(requeued).withdrawal_disposition,undefined);
    assert.equal(db.ownerOfferView(requeued).state,'queued');
  } finally {db.db.close();await rm(dir,{recursive:true,force:true});}
});

test('native ACP restart reports a lost queued withdrawal receipt without making _r2', {timeout:60_000},async()=>{
  const h=await harness('native-queued-withdrawal',{legacyHome:true});
  const secretFile=defaultPath(h.home,'.config/dot-bridge/acp-secret');
  const env={HOME:h.home,DALAN_HOME:h.home,DOT_ACP_SOCKET:adminSocketPath(defaultPath(h.home,'.local/share/dot-bridge')),
    DOT_ACP_SECRET_FILE:secretFile,DOT_ACP_STATE_DIR:join(h.home,'acp'),DOT_ACP_WORKER:'dot',DOT_ACP_HEARTBEAT_MS:'300'};
  const apps=[];
  const start=async()=>{const app=startAdapter(env,h.home);apps.push(app);assert.ok(await app.init());return app;};
  const rows=()=>h.inspect(s=>s.db.prepare('SELECT request_id FROM assignments ORDER BY rowid').all().map(x=>x.request_id));
  const stop=async app=>{app.kill('SIGKILL');await app.exited;};
  try {
    await h.start();
    const a=await start(), session=(await a.newSession(h.home)).sessionId;
    const text='Summarize the sample queue note.';
    const lost=a.prompt(session,text);
    await h.waitFor(()=>rows().length===1,'first native assignment');
    const [id]=rows(), secret=(await readFile(secretFile,'utf8')).trim();
    await stop(a);await lost;
    const auth={'x-owner-capability':bridge.ownerToken(secret,id)}, command={id,command_key:'fixture-withdraw-'+id};
    // Discard the reply to model a requester crash after the store transaction commits.
    await h.admin('/cancel-if-queued',command,auth);
    const recovered=await h.admin('/cancel-if-queued',command,auth);
    assert.equal(recovered.body.disposition,'withdrawn_while_queued');
    const owner=await h.admin('/get?id='+id+'&peek=1',null,auth);
    assert.deepEqual(owner.body.offer,{state:'terminal',status:'cancelled',withdrawal_disposition:'withdrawn_while_queued'});
    assert.notEqual((await h.admin('/get?id='+id+'&peek=1',null,{})).status,200);
    const b=await start();await b.loadSession(session,h.home);
    for(const prompt of ['Continue where you left off.','Recover '+id,text]){
      const reply=await b.prompt(session,prompt);
      assert.match(reply.error?.message??'',/withdrawn_while_queued/);
      assert.deepEqual(rows(),[id]);
    }
    const next=(await b.newSession(h.home)).sessionId;
    const expiring=b.prompt(next,'Summarize the separate expiry fixture.');
    await h.waitFor(()=>rows().length===2,'second native assignment');
    const expired=rows()[1];
    h.inspect(s=>{
      s.db.prepare("UPDATE assignments SET valid_until='2000-01-01T00:00:00Z',valid_until_source='explicit' WHERE request_id=?").run(expired);
      s.sweepExpired();
    });
    await h.waitFor(()=>rows().includes(expired+'_r2'),'ordinary expiry retry');
    h.inspect(s=>{const c=s.claim(expired+'_r2','fixture');s.finish(expired+'_r2',c.claim_id,'completed','done','expiry retry done');});
    assert.equal((await expiring).result?.stopReason,'end_turn');
    h.beginPassedTeardown();
  } finally {
    for(const app of apps)if(app.child.exitCode===null)await stop(app);
    await h.close();
  }
});
