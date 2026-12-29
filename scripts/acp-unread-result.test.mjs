import assert from 'node:assert/strict';
import {test} from 'node:test';
import {join} from 'node:path';
import {adminSocketPath} from '../src/admin-socket.mjs';
import {ownerToken,readOrCreateSecret} from '../src/owner-capability.mjs';
import {recordSender} from '../src/work-owner.mjs';
import {sessionPath,writeJsonPrivate} from '../integrations/t3/acp-kit/src/session-store.mjs';
import {startAdapter} from './acp-client.mjs';
import {fixture} from './acp-probe-fixture.mjs';
import {harness} from './fault-cancel-finish-e2e.mjs';

test('ACP shows only readable, unread results sent from its T3 thread, once', {timeout:30_000}, async()=>{
  const h=await harness('acp-notice',{legacyHome:true,isolatedServiceHome:true});
  const socket=adminSocketPath(join(h.home,'.local/share/dot-bridge'));
  const secretFile=join(h.home,'.config/dot-bridge/acp-secret'), secret=readOrCreateSecret(secretFile);
  const stateDir=join(h.home,'acp'), thread='fixture-current-thread', other='fixture-other-thread';
  const apps=[];
  const start=async(T3CODE_THREAD_ID)=>{
    const app=startAdapter({HOME:h.home,DALAN_HOME:h.home,DOT_ACP_SOCKET:socket,DOT_ACP_SECRET_FILE:secretFile,
      DOT_ACP_STATE_DIR:stateDir,DOT_ACP_WORKER:'dot',DOT_ACP_HEARTBEAT_MS:'100',T3CODE_THREAD_ID},h.home);
    apps.push(app);
    assert.ok(await app.init());
    return app;
  };
  const own='fixture_own_finished', later='fixture_later_finished', read='fixture_already_read';
  const foreign='fixture_other_finished', unavailable='fixture_wrong_capability';
  const noticeOf=app=>app.updates.filter(update=>/^Dalan has (?:an )?unread result/.test(update.content.text));
  function finish(store,id,sender,token=ownerToken(secret,id)) {
    recordSender(store,id,{thread:sender});
    store.submit({schema_version:1,request_id:id,brief:'An earlier job.',inputs:[],expected_output:'one answer',
      execution_scope:'read-only'},{mode:'none',consumer:'owner-digest'},'',token);
    const claim=store.claim(id,'fixture-worker');
    store.finish(id,claim.claim_id,'completed','Untrusted summary','Untrusted report');
  }
  try {
    await h.start();
    const first=await start(thread), {sessionId:earlier}=await first.newSession(h.home), {sessionId}=await first.newSession(h.home);
    h.inspect(store=>{
      finish(store,own,thread);
      finish(store,read,thread);
      finish(store,foreign,other);
      finish(store,unavailable,thread,'fixture-foreign-key');
      store.markInboxRead(read,'inbox-mark-read');
    });
    writeJsonPrivate(sessionPath(stateDir,earlier),{id:earlier,completed:[own,read,foreign,unavailable].map(rid=>({rid}))});
    async function turn(app,id,brief,check) {
      const pending=app.prompt(id,brief);
      let requestId;
      await h.waitFor(()=>{
        requestId=h.inspect(store=>store.db.prepare("SELECT request_id FROM assignments WHERE status='queued'").get()?.request_id);
        return requestId;
      },'the new offer can proceed independently of the reminder');
      if(check) await check();
      h.inspect(store=>{
        assert.equal(store.get(requestId).assignment.brief,brief);
        const claim=store.claim(requestId,'fixture-worker');
        store.finish(requestId,claim.claim_id,'completed','Fixture summary','Fixture answer');
      });
      assert.equal((await pending).result?.stopReason,'end_turn');
    }
    await turn(first,sessionId,'Summarize this practice note about parking.',async()=>{
      await h.waitFor(()=>noticeOf(first).length,'the ACP thread receives its unread-result reminder',4000);
      const [message]=noticeOf(first);
      assert.equal(message.sessionUpdate,'agent_message_chunk');
      assert.ok(message.content.text.includes(`dalan get ${own}`));
      for(const excluded of [read,foreign,unavailable,'Untrusted summary','Untrusted report'])
        assert.ok(!message.content.text.includes(excluded));
      assert.equal(h.inspect(store=>store.ownerInbox(own).consumed),false);
    });
    const restarted=await start(thread);
    assert.ok((await restarted.loadSession(sessionId,h.home)).result);
    h.inspect(store=>finish(store,later,thread));
    writeJsonPrivate(sessionPath(stateDir,earlier),{id:earlier,completed:[own,later].map(rid=>({rid}))});
    await turn(restarted,sessionId,'Summarize this practice note about books.',async()=>{
      await h.waitFor(()=>noticeOf(restarted).length,'the restarted adapter receives a new reminder',4000);
      assert.deepEqual(noticeOf(restarted).map(update=>update.content.text.match(/dalan get [-\w]+/g)),[[`dalan get ${later}`]]);
    });
    const empty=await start('fixture-empty-thread');
    assert.ok((await empty.loadSession(sessionId,h.home)).result);
    await turn(empty,sessionId,'Summarize this practice note about furniture.');
    assert.deepEqual(noticeOf(empty),[]);
    h.beginPassedTeardown();
  } finally {
    for(const app of apps) app.child.stdin.end();
    await Promise.all(apps.map(app=>app.exited));
    await h.close();
  }
});

test('a stalled unread lookup runs beside the work and ends silently with the prompt', {timeout:15_000}, async()=>{
  await fixture(async({adapter,cwd,env,hook})=>{
    const thread='fixture-waiting-thread', rid='fixture_unread_job';
    readOrCreateSecret(env.DOT_ACP_SECRET_FILE);
    const app=await adapter({T3CODE_THREAD_ID:thread});
    const {sessionId}=await app.newSession(cwd);
    writeJsonPrivate(sessionPath(env.DOT_ACP_STATE_DIR,sessionId),{id:sessionId,completed:[{rid}]});
    const {promise:started,resolve:begin}=Promise.withResolvers();
    let lookupClosed=false, submittedWhileLooking=false;
    hook(async({req,res,url,body,json})=>{
      if(url.pathname==='/owner-states') {
        assert.equal(body.notice_thread,thread);
        assert.equal(req.headers['x-operator-key'],undefined);
        res.on('close',()=>{lookupClosed=true;});
        begin();
        return true;
      }
      if(url.pathname==='/submit') {
        await started;
        submittedWhileLooking=!lookupClosed;
        json(res,{error:'fixture declined',code:'no_eligible_worker',request_certainty:'declined'},400);
        return true;
      }
      return false;
    });
    const reply=await app.prompt(sessionId,'Summarize this practice note about trees.');
    assert.ok(submittedWhileLooking);
    assert.match(reply.error?.message??'',/No worker may take this job/);
    assert.ok(!app.rawText('agent_message_chunk').includes(rid));
  });
});
