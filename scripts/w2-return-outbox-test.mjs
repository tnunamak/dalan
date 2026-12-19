// W2a-18 (audit ruling on v3:352): the w2_return_terminal row, written in the same transaction as the finish, is the notification
// intent: the result notification is committed with it, and the bridge's delivery loop (store.due, store.startAttempt) is the outbox.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {fakeRunner,fakeSupervisorEdition,fakeSupervisorProof} from './w2-fake-runner.mjs';

const home=fs.mkdtempSync(path.join(os.tmpdir(),'dalan-w2-outbox-'));
process.env.HOME=home; // src/workspace.mjs reads HOME at import
process.env.DOT_BRIDGE_MIN_FREE_BYTES='0';
process.on('exit',()=>fs.rmSync(home,{recursive:true,force:true}));
const {Store}=await import('../src/store.mjs');
const {createW2Wake,sessionFingerprint}=await import('../src/w2-wake-service.mjs');
const {W24_PARTS}=await import('../src/w2-route-qualification.mjs');

const T0=Date.now()-60000, MIN=60000, SESSION='11111111-2222-4333-8444-555555555555';
const limits={intervalMs:10*MIN,maxCount:3,silenceMs:20*MIN,leaseMs:60*MIN};
let n=0;
function harness(t,capacity=10) {
  const w={clock:{now:T0}};
  const store=new Store(path.join(home,`bridge-${++n}.db`),{now:()=>w.clock.now,capacity,limits});
  t.after(()=>store.db.close());
  const dir=fs.mkdtempSync(path.join(home,'run-'));
  const transcript=path.join(dir,'s.jsonl');
  fs.writeFileSync(transcript,JSON.stringify({type:'assistant',sessionId:SESSION,uuid:'last-1'})+'\n');
  const runner=fakeRunner(w,{});
  const wake=createW2Wake({store,clock:()=>w.clock.now,talk:runner.talk,bridgeUid:1000,runnerFile:'/x',resumeCli:'/y',stateDir:dir,
    autoContinuationEnabled:true,resumeConfigs:()=>[{configDir:'/o/.claude',home:'/o',configExplicit:false}],checkResumeTools:()=>({ok:true,servers:['dalan']}),
    observeSessionFingerprint:inst=>sessionFingerprint(inst,fakeSupervisorEdition),observeSupervisor:fakeSupervisorProof(sessionFingerprint),
    inspectSession:async id=>id===SESSION?{state:'active',record:{transcript_path:transcript,cwd:'/o/p',config_dir:'/o/.claude',home:'/o',config_explicit:false}}:{state:'unknown'}});
  // A W2.4 pass is recorded for every part (v3:60), or no session binding is qualified.
  const pair=wake.pair;
  wake.pair=async options=>{const result=await pair(options);if(result.ok)for(const part of W24_PARTS)
    assert.equal(wake.w24Record({part,evidenceRef:`fixture-w24-${part}`}).ok,true);return result;};
  const submit=id=>{
    const submitArgs=[{schema_version:1,request_id:id,brief:'outbox',inputs:[],expected_output:'one',execution_scope:'read-only'},
      {mode:'resume',address:`claude:${SESSION}`},'','owner'];
    // Store.submit's named consumer mirrors the synthetic requesting session, not the worker.
    submitArgs[28]=`session:claude:${SESSION}`;
    store.submit(...submitArgs);
    return store.claim(id,'worker-a','sub-a',capacity);
  };
  const finish=(id,claim)=>store.finish(id,claim.claim_id,'completed','done','ok','sub-a',{artifacts:[]},'dot');
  const route=`resume:claude:${SESSION}`;
  const send=async row=>{
    const prompt=`Dalan result for request ${row.requestId}.`;
    return wake.deliver({harness:'claude',sessionId:SESSION,prompt,effectId:JSON.stringify([row.requestId,row.eventId]),kind:'resume',route,revision:0,
      authorizeStart:()=>true,claim:ctx=>{
        store.w2Effects.bind({owner:'owner',kind:'continue',route,enabled:true,maxUnitCost:1});
        const r=store.w2Effects.reserve({owner:'owner',requestId:row.requestId,eventId:row.eventId,kind:'continue',route,caller:'receiver',
          bodyDigest:createHash('sha256').update(prompt).digest('hex'),cost:1,...ctx});
        if(r.state!=='reserved'||r.replayed) return {state:r.state,reason:r.reason};
        return store.w2Effects.markSending(r.effectKey)?{state:'sending',effectKey:r.effectKey}:{state:'refused',reason:'inbox_only:window_expired'};
      }});
  };
  return {store,wake,runner,submit,finish,send,w};
}
const terminalRows=store=>store.db.prepare('SELECT request_id FROM w2_return_terminal').all().map(r=>r.request_id);

const notificationIds=(store,id)=>store.db.prepare("SELECT id FROM notifications WHERE request_id=? AND kind='t3'").all(id).map(r=>r.id);
const dueIds=(store,id)=>store.due().filter(i=>i.request_id===id).map(i=>i.id);

test('W2a-18 (a): a finish commits the terminal row and its notification together, and the delivery query finds it',t=>{
  const h=harness(t);
  const claim=h.submit('req_out_a');
  assert.deepEqual(dueIds(h.store,'req_out_a'),[]);
  h.finish('req_out_a',claim);
  assert.deepEqual(terminalRows(h.store),['req_out_a']);
  const ids=notificationIds(h.store,'req_out_a');
  assert.equal(ids.length,1);
  assert.deepEqual(dueIds(h.store,'req_out_a'),ids,'store.due(), the query the delivery loop runs, returns it');
});

test('W2a-18 (b): a failure inside the finish transaction leaves neither row nor notification, and the delivery query finds nothing',t=>{
  const h=harness(t);
  const claim=h.submit('req_out_b');
  // The result notification is written after the terminal row inside the same finish transaction: failing there is a failure
  // after the row was written and before commit.
  h.store.db.exec(`CREATE TRIGGER inject_after_terminal BEFORE INSERT ON notifications WHEN (SELECT count(*) FROM w2_return_terminal)>0
    BEGIN SELECT RAISE(ABORT,'injected failure before commit'); END`);
  assert.throws(()=>h.finish('req_out_b',claim),/injected failure before commit/);
  h.store.db.exec('DROP TRIGGER inject_after_terminal');
  assert.equal(h.store.get('req_out_b').status,'claimed','the state change rolled back');
  assert.deepEqual(terminalRows(h.store),[],'the terminal row rolled back with it');
  assert.deepEqual(notificationIds(h.store,'req_out_b'),[]);
  assert.deepEqual(dueIds(h.store,'req_out_b'),[]);
});

test('W2a-18 (c): delivering the same notification twice sends once',async t=>{
  const h=harness(t);
  h.wake.policy({timeZone:'UTC'}); await h.wake.pair({isolation:'isolated-account'}); h.wake.on();
  const claim=h.submit('req_out_c'); h.finish('req_out_c',claim);
  h.w.clock.now+=1000;
  const [item]=h.store.due().filter(i=>i.request_id==='req_out_c');
  assert.ok(h.store.startAttempt(item.id,null),'the loop claims the notification once');
  assert.equal(h.store.startAttempt(item.id,null),null,'a second claim of the same notification is refused');
  const row={requestId:item.request_id,eventId:item.id};
  const first=await h.send(row);
  assert.equal(first.state,'delivered',JSON.stringify(first));
  assert.equal((await h.send(row)).state,'delivered','a replay is answered from the ledger');
  assert.equal(h.runner.calls.ownerTurns,1,'one notification, one send');
});

test('a committed terminal and intent release the worker without any owner delivery ACK',t=>{
  const h=harness(t,1);
  const id='req_ack_not_veto', grant=h.submit(id);
  h.finish(id,grant);
  const [notification]=notificationIds(h.store,id);
  const original=h.store.readW2Inbox(id,'owner');
  assert.equal(original.state,'terminal');
  assert.equal(h.store.db.prepare('SELECT state FROM notifications WHERE id=?').get(notification).state,'pending');
  assert.equal(h.store.db.prepare("SELECT count(*) n FROM claims c JOIN assignments a USING(request_id) WHERE c.request_id=? AND c.state='active' AND a.status='claimed'").get(id).n,0);
  assert.ok(h.submit('req_ack_next_lane').claim_id,'a subsequent grant does not wait for the first result ACK');
  assert.deepEqual(h.store.readW2Inbox(id,'owner'),original);
  assert.equal(h.runner.calls.talks,0,'no receiver had to run');
});
