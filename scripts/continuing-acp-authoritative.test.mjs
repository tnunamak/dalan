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
  const secretFile=join(h.home,'fixture-owner-seed');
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
  } finally {
    for(const a of apps)if(a.child.exitCode===null)await stop(a);
    await h.close();
  }
});
