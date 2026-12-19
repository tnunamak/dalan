import assert from 'node:assert/strict';
import {test} from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {Store} from '../src/store.mjs';
import {parseWorkers} from '../src/workers.mjs';
import {routingPolicy} from '../src/pull-queue.mjs';
import {w1Live,W1_DISCOVERY_WINDOW_M,W1_DISCOVERY_SLICES_PER_CALL} from '../src/w1-chooser.mjs';
const dir=fs.mkdtempSync(path.join(os.homedir(),'.tmp','pull-dest-'));
const declaration={provider:'Fixture provider',operator:'Fixture owner',data_categories:['assignment'],retention:'one day',training:'none',terms:'v1'};
let connections={alpha:['conn-alpha'],beta:['conn-beta']},provider='Fixture provider';
// alpha declares it cannot act outside Dalan, so an owner abandon is freed on the fence basis (W1-46) and the job regrants below.
const profile=()=>parseWorkers({workers:{alpha:{unmediated_effects:false,destination:{...declaration,provider}},beta:{destination:declaration}},default_execution:'worker'},{builtin:true,builtinConnectionIds:worker=>connections[worker]});
let current=profile(),now=Date.now();
const store=new Store(path.join(dir,'store.db'),{workers:current,destinationProfile:()=>current,connectionIsLive:id=>Object.values(connections).flat().includes(id),now:()=>now});
const admit=(worker,payload,execution,revision)=>{const snap=store.destinationSnapshot(worker,execution,payload);if(snap.revision!==revision||!snap.policy.allowed||!connections[worker].length)throw new Error('destination changed');};
const payload={schema_version:1,request_id:'req_policy_destination',brief:'Read supplied text.',inputs:[],execution_scope:'read-only',expected_output:'Report'};
const routing=routingPolicy({version:1,allowed_workers:['alpha','beta'],deadline_at:new Date(now+3600000).toISOString()},payload);
const opts={delivery:{mode:'none'},environmentId:'',execution:'worker',review:false,priority:'normal',meta:null,consumer:'owner-digest'};
try {
  const approvals=Object.fromEntries(routing.allowed_workers.map(worker=>[worker,store.destinationSnapshot(worker,'worker',payload).revision]));
  store.pullQueue.submit(payload,payload,opts,routing,approvals,'owner');
  assert.equal(store.pullQueue.list('alpha',admit).items.length,1);
  provider='Changed provider';current=profile();
  assert.equal(store.pullQueue.list('alpha',admit).items.length,0);
  assert.throws(()=>store.pullQueue.get(payload.request_id,'alpha',admit),/not found/);
  const acquire=(extra={})=>store.pullQueue.acquire(payload.request_id,{worker:'alpha',subject:'subject',connectionId:'conn-alpha',claimant:'run',acquisitionId:'first-acquisition',capacity:10,preflight:null,leaseMs:1000,admit,...extra});
  assert.throws(()=>acquire(),/destination changed/);assert.equal(store.hasAssignment(payload.request_id),false);
  provider=declaration.provider;current=profile();
  assert.throws(()=>acquire({connectionId:'unapproved-connection'}),/connection_not_live/);assert.equal(store.hasAssignment(payload.request_id),false);
  connections.alpha=['conn-alpha','conn-new'];current=profile();assert.equal(store.pullQueue.list('alpha',admit).items.length,0);
  assert.throws(()=>acquire(),/destination changed/);assert.equal(store.hasAssignment(payload.request_id),false);
  connections.alpha=['conn-alpha'];current=profile();const grant=acquire();
  assert.equal(store.get(payload.request_id).valid_until,routing.deadline_at);
  assert.equal(store.destinationApproval(payload.request_id).revision,approvals.alpha);
  assert.equal(store.get(payload.request_id).claim.connection_id,'conn-alpha');
  // A lost reply is still recoverable after an owner edits destination metadata,
  // as on ordinary claims. Changing the approved connection set is different.
  provider='Changed after grant';current=profile();
  assert.equal(acquire().claim_id,grant.claim_id);
  connections.alpha=['conn-alpha','conn-new'];current=profile();
  assert.throws(()=>acquire(),/approved connection set changed/);
  connections.alpha=['conn-alpha'];provider=declaration.provider;current=profile();
  // An acquired slot stays bound to the same child. Ordinary abandonment and
  // regrant produce a fresh epoch for that worker, never a second child.
  store.abandon(payload.request_id,{actor:'operator',reason:'worker stopped'});
  now+=1001;
  const renewed=store.claim(payload.request_id,'new-run','subject',10,null,'alpha','second-acquisition',store.limits.leaseMs,null,'conn-alpha');
  assert.equal(renewed.epoch,2);assert.notEqual(renewed.claim_id,grant.claim_id);
  assert.equal(store.pullQueue.row(payload.request_id).child_request_id,payload.request_id);
  assert.throws(()=>store.claim(payload.request_id,'rival','subject',10,null,'beta','rival',store.limits.leaseMs,null,'conn-beta'),/not found|invalid claim/);
  store.cancel(payload.request_id,'owner stopped');assert.equal(store.get(payload.request_id).status,'cancelled');
  assert.throws(()=>acquire(),/finished or cancelled/);
  const bounded=routingPolicy({...routing,deadline_at:new Date(now+7200000).toISOString()},{...payload,valid_until:new Date(now+1000).toISOString()});assert.equal(Date.parse(bounded.deadline_at),now+1000);
  assert.throws(()=>routingPolicy({...routing,fan_out:2},payload),/fan_out/);
  assert.throws(()=>routingPolicy({...routing,worker_class:'any'},payload),/supported fields/);
  assert.throws(()=>routingPolicy(routing,{...payload,execution_scope:'implementation'}),/read-only/);
  const expiring={...payload,request_id:'req_policy_deadline'},deadline=new Date(now+1000).toISOString();
  store.pullQueue.submit(expiring,expiring,opts,{...routing,deadline_at:deadline},approvals,'owner');
  now+=1001;
  assert.equal(store.get(expiring.request_id).status,'cancelled');
  assert.ok(!store.pullQueue.list('alpha',admit).items.some(item=>item.request_id===expiring.request_id));
  assert.throws(()=>store.pullQueue.get(expiring.request_id,'alpha',admit),/not found/);
  assert.throws(()=>store.pullQueue.acquire(expiring.request_id,{worker:'alpha',subject:'subject',connectionId:'conn-alpha',claimant:'run',acquisitionId:'expired',capacity:10,preflight:null,admit}),/deadline expired/);
  assert.equal(store.hasAssignment(expiring.request_id),false);
  assert.ok(store.sweepExpired().includes(expiring.request_id));
  assert.equal(store.pullQueue.row(expiring.request_id).cancelled_reason,'expired');
  assert.equal(store.sweepExpired().includes(expiring.request_id),false);
  const queued={...payload,request_id:'req_policy_pending_owner'};store.pullQueue.submit(queued,queued,opts,routing,approvals,'owner');
  assert.equal(store.ownerInbox(queued.request_id).brief,queued.brief);assert.equal(store.markInboxRead(queued.request_id,'test'),false);
  assert.equal(store.cancelIfQueued(queued.request_id).cancelled,true);assert.equal(store.cancelIfQueued(queued.request_id).cancelled,false);
  assert.equal(store.markInboxRead(queued.request_id,'test'),true);assert.equal(store.ownerInbox(queued.request_id).read,true);
  assert.equal(store.markInboxRead(queued.request_id,'test'),false);
  console.log('PASS built-in candidate approval/provider/connection drift, ordinary child regrant, deadline bound and pending owner lifecycle');
} finally {store.db.close();fs.rmSync(dir,{recursive:true,force:true});}

function queueFixture(t) {
  const directory=fs.mkdtempSync(path.join(os.homedir(),'.tmp','pull-queue-test-'));
  let clock=Date.parse('2026-11-28T12:00:00.000Z');
  const db=new Store(path.join(directory,'store.db'),{now:()=>clock});
  t.after(()=>{db.db.close();fs.rmSync(directory,{recursive:true,force:true});});
  const queue=db.pullQueue;
  const submit=(request_id,{priority='normal',brief=payload.brief}={})=>{
    const assignment={...payload,request_id,brief};
    const policy={...routing,deadline_at:new Date(clock+1000).toISOString()};
    queue.submit(assignment,assignment,{...opts,priority},policy,{},'owner');
  };
  return {queue,submit,batch:fn=>db.inTransaction(fn),expire:()=>{clock+=1000;}};
}

test('a work offer that expires during admission has no claim guidance', t=>{
  const {queue,submit,expire}=queueFixture(t);
  submit('req_expires_now');
  assert.throws(()=>queue.get('req_expires_now','alpha',expire),/assignment not found/);
});

test('routing rejects impossible dates and cursors outside canonical encoding', t=>{
  const policy={...routing,deadline_at:'2026-02-30T12:00:00+02:30'};
  const {queue}=queueFixture(t);
  const cursor=queue.cursor('alpha',[1,0,1]);
  const results=[
    ()=>routingPolicy(policy,payload),
    ()=>routingPolicy({...routing,deadline_at:'2028-02-29T24:00:00Z'},payload),
    ()=>routingPolicy(routing,{...payload,valid_until:'2026-02-30T00:00:00Z'}),
    ()=>queue.readCursor('alpha',cursor+'='),
    ()=>queue.readCursor('alpha',cursor+'='.repeat(128)),
    ()=>queue.readCursor('alpha',cursor.replace('pullpage_','unrelated')),
  ];
  for(const run of results) assert.throws(run,/deadline_at|valid_until|assignment not found/);
  assert.equal(routingPolicy({...routing,deadline_at:'2028-02-29T12:00:00+02:30'},payload).deadline_at,'2028-02-29T09:30:00.000Z');
  assert.deepEqual(queue.readCursor('alpha',cursor),[1,0,1]);
});

test('sweeping an expired order preserves its non-owner cancellation attribution', t=>{
  const {queue,submit,expire}=queueFixture(t);
  submit('req_owner_reason');
  queue.cancel('req_owner_reason','expired');
  assert.equal(queue.inbox('req_owner_reason').cancelled_by_owner,true);
  submit('req_swept_expiry');
  expire();
  const before=queue.inbox('req_swept_expiry');
  assert.deepEqual(queue.sweepExpired(),['req_swept_expiry']);
  const after=queue.inbox('req_swept_expiry');
  for(const view of [before,after]) {
    assert.equal(view.cancelled_reason,'expired');
    assert.equal(view.cancelled_by_owner,false);
    assert.equal(view.failure_type,'expired');
  }
});

test('a filtered work page caps admission checks and resumes after the last scanned row', t=>{
  const {queue,submit,batch}=queueFixture(t);
  batch(()=>{
    for(let i=0;i<205;i++) submit(`req_filtered_${i}`,{brief:'Filtered'});
    submit('req_visible_background',{priority:'background',brief:'Visible'});
  });
  let attempts=0;
  const admit=(_worker,assignment)=>{
    attempts++;
    if(assignment.brief==='Filtered') throw new Error('filtered');
  };
  const page=queue.list('alpha',admit);
  if(w1Live()) {
    // W1 (M-501, M-496): page one leads with the pull domain's next grant even when it lies beyond the rows one page scans, and
    // judges each scanned row again (discovery and the listing-order check), so the admission checks exceed the scan cap of 200
    // by a bounded amount: the scan rows plus at most one discovery pass of W1_DISCOVERY_SLICES_PER_CALL windows of
    // W1_DISCOVERY_WINDOW_M rows for each of the two execution kinds. The scan still stops at its cap and resumes after it.
    assert.ok(attempts>=200&&attempts<=200+2*W1_DISCOVERY_WINDOW_M*W1_DISCOVERY_SLICES_PER_CALL,`bounded admission checks: ${attempts}`);
    assert.deepEqual(page.items.map(item=>item.request_id),['req_visible_background'],'page one leads with the domain head found beyond the scan');
    assert.ok(page.next_page_request_id);
    const before=attempts;
    submit('req_outside_snapshot',{brief:'Visible'});
    const next=queue.list('alpha',admit,page.next_page_request_id);
    assert.deepEqual(next.items,[],'the head listed on page one is left out of the later page; the filtered rows stay filtered');
    assert.equal(next.next_page_request_id,null);
    assert.ok(attempts-before<=200,`the resumed page scans only the rows after the last scanned one: ${attempts-before}`);
    return;
  }
  assert.equal(attempts,200);
  assert.deepEqual(page.items,[]);
  assert.ok(page.next_page_request_id);
  submit('req_outside_snapshot',{brief:'Visible'});
  const next=queue.list('alpha',admit,page.next_page_request_id);
  assert.deepEqual(next.items.map(item=>item.request_id),['req_visible_background']);
  assert.equal(next.next_page_request_id,null);
  assert.equal(attempts,206);
});
