// W2b-55 (v3: "Cutover retains existing T3 delivery ... projecting the same result cannot double-continue"). A job whose delivery
// is the legacy t3:THREAD route, with the owner's wake switched on and a W2 binding enabled, is continued once: through T3. The
// resume destination, offered the same finished notification, starts nothing and reserves nothing, with a typed hold. The switch
// is passed explicitly (enabled) so the test does not depend on the release default.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {createT3Destination} from '../src/destinations/t3.mjs';
import {createResumeDestination} from '../src/destinations/resume.mjs';
import {createW2Effects,migrateW2Effects} from '../src/w2-effects.mjs';
import {migrateW2Installation} from '../src/w2-installation.mjs';
import {migrateW2OwnerPolicy} from '../src/w2-owner-policy.mjs';
// The W2 gate is open in this fixture: these tests drive the T3 transport; scripts/t3-w2-gate-test.mjs drives the gate.
const openT3Gate={claimThread:()=>({state:'sending',effectKey:'fixture'}),settleThread:()=>({ok:true})};

const offeredAt=1000, home='/fixture/bridge-home', started={attempt_id:'a1'};
const item={id:'n_t3job',request_id:'req_t3job_0001',kind:'t3'};
const thread={id:'thread-1',latestRun:{runId:'r1',ordinal:1}};
const generation={threadId:'thread-1',environmentId:'env-1',runId:'r1',ordinal:1};
function fixture() {
  const db=new DatabaseSync(':memory:');
  migrateW2Effects(db); migrateW2OwnerPolicy(db); migrateW2Installation(db);
  db.exec('CREATE TABLE continuing_subagent_jobs(subagent_id TEXT NOT NULL,request_id TEXT NOT NULL UNIQUE)'); // the resume prompt reads it
  const effects=createW2Effects({db,clock:()=>offeredAt,rootOf:id=>id,readyOf:()=>offeredAt,gates:{check:()=>null}});
  // The owner turned wake on, and a continue binding for the master route and for a session is enabled.
  effects.bind({owner:'owner',kind:'continue',route:'harness:claude',enabled:true,maxUnitCost:1});
  effects.bind({owner:'owner',kind:'continue',route:'resume:claude:d6b995f1-24c6-4acc-bdb3-3de17a247d37',enabled:true,maxUnitCost:1});
  const transaction=fn=>{db.exec('BEGIN IMMEDIATE');try{const o=fn();db.exec('COMMIT');return o;}catch(e){db.exec('ROLLBACK');throw e;}};
  const row={request_id:item.request_id,status:'finished',delivery_mode:'t3:thread-1',thread_id:'thread-1',environment_id:'env-1',target_worker:'w',
    created_at:new Date(offeredAt+1).toISOString(),parent_generation:JSON.stringify({...generation,harness:'claude',session_id:'d6b995f1-24c6-4acc-bdb3-3de17a247d37',bridge_home:home,offered_at:offeredAt}),report:{outcome:'completed',summary:'done'}};
  const held=[];
  const store={get:()=>row,paused:()=>false,deliveryAttemptIsCurrent:()=>true,breakNoticeMoot:()=>false,quietDelivery(){},
    holdDelivery:(id,reason)=>held.push([id,reason]),db,w2Effects:effects,transaction};
  const sends=[], runs=[];
  const t3=createT3Destination({w2Wake:openT3Gate,store,mainThreadIds:()=>[],callT3:async(...a)=>{sends.push(a);return {};},
    inspectThread:async()=>({state:'active',generation})});
  const entries=new Set();
  const resume=createResumeDestination({store,ackLedger:{key:(...a)=>JSON.stringify(a),has:k=>entries.has(k),record:k=>entries.add(k)},
    resumeBridgeHome:home,resumeCommands:{claude:['/fixture/never-start','{session_id}','{prompt}','{effect_id}']},now:()=>offeredAt,
    inspectResumeSession:async()=>({state:'active',harness:'claude',sessionId:'d6b995f1-24c6-4acc-bdb3-3de17a247d37',bridgeHome:home,createdAt:900,sessionClass:'terminal',nativeFollower:false}),
    runResume:async a=>{runs.push(a);return {state:'delivered'};}});
  return {db,row,store,t3,resume,sends,runs,held};
}
const effectCount=f=>f.db.prepare('SELECT count(*) n FROM w2_effects').get().n;

test('a legacy T3 job with wake on and a W2 binding is continued once: T3 sends, the resume path holds with a typed reason',async()=>{
  {
    // Worst case: the saved generation is also a valid resume generation for an enabled session, and that session is active.
    const f=fixture();
    const viaResume=await f.resume.send(item,{started});
    assert.notEqual(viaResume.state,'delivered');
    assert.deepEqual(f.held,[['n_t3job','resume binding changed']],'held with a typed reason, inbox keeps the result');
    assert.equal(f.runs.length,0,'the resume path never starts a session for a t3 job');
    assert.equal(effectCount(f),0,'and reserves no W2 effect');
    assert.equal((await f.resume.canAdmitContinuation(f.row)).ok,false);
    const viaT3=await f.t3.send(item,{started});
    assert.equal(viaT3.state,'delivered',JSON.stringify([viaT3,f.held])); assert.equal(f.sends.length,1,'exactly one continuation, through T3');
    assert.equal(f.runs.length,0); assert.equal(effectCount(f),0);
  }
});
