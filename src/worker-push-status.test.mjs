import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Store} from './store.mjs';
import {formatStatusSummary} from './status-summary.mjs';
import {parseWorkers} from './workers.mjs';
import {workerPushStatus} from './worker-push-status.mjs';
const assignment=request_id=>({schema_version:1,request_id,brief:'Inert status input',inputs:[],execution_scope:'read-only',expected_output:'one observation'});
const at=ms=>new Date(ms).toISOString();

test('per-worker push statuses exclude blocked/claimed work and remain observational',()=>{
  const dir=mkdtempSync(join(tmpdir(),'dalan-push-status-fixture-'));
  let now=Date.parse('2026-12-05T00:00:00.000Z');
  const connections=worker=>({issuer:'inert',subject:worker+'_subject',client_id:'fixture'});
  const names=['ready','expired','poller','quiet','revoked','untouched'];
  const workers=parseWorkers({workers:Object.fromEntries(names.map(w=>[w,{connections:[connections(w)]}])),default_execution:'none'});
  const store=new Store(join(dir,'bridge.db'),{workers,now:()=>now});
  const submit=(id,w)=>store.submit(assignment(id),{mode:'none'},null,'fixture owner',false,null,'normal',null,assignment(id),null,w);
  const sub=(w,expiry)=>store.subscribe('sub_'+w,'https://fixture.invalid/hook','inert fixture secret',at(expiry),connections(w).subject,w,connections(w));
  try{
    for(const w of names.filter(w=>w!=='untouched'))submit('fixture_'+w,w);
    sub('ready',now+60_000);sub('expired',now+1_000);sub('revoked',now+60_000);
    store.unsubscribe('sub_revoked');
    store.recordWorkerCall(connections('poller').subject,'list_pending','poller');
    store.claim('fixture_quiet','claimer',connections('quiet').subject,8,undefined,'quiet');
    submit('fixture_blocked','quiet');
    store.db.prepare("INSERT INTO pr_claim_blocks VALUES(?,?,?,?)").run('fixture_blocked','pinned','observed',at(now));
    now+=2_000;
    const by=store.status().by_worker;
    assert.equal(by.ready.event_subscription.state,'live_verified');
    assert.equal(by.ready.queued_without_active_subscription,false);
    assert.equal(by.expired.event_subscription.state,'expired');
    assert.equal(by.expired.event_subscription.last_expired_at,at(now-1000));
    assert.equal(by.expired.event_subscription.alert,'queued_without_previously_verified_push');
    assert.equal(by.revoked.event_subscription.state,'revoked');
    assert.equal(by.poller.event_subscription.state,'polling_observed_push_unverified');
    assert.ok(by.poller.event_subscription.last_poll_at);
    assert.equal(by.poller.event_subscription.alert,'queued_without_known_live_push');
    assert.equal(by.quiet.event_subscription.eligible_queued,0);
    assert.equal(by.quiet.event_subscription.alert,null);
    assert.equal(by.untouched.event_subscription.alert,null);
    assert(!JSON.stringify(by.expired.event_subscription).includes('fixture.invalid'));
    const printed=formatStatusSummary(store.status(),{home:dir,now});
    assert.match(printed,/Worker expired: .*no verified push \(last subscription expired\)/);
    assert.match(printed,/Worker poller: .*no verified push \(polling observed\)/);
    assert.doesNotMatch(printed,/Worker quiet: .*no verified push/);
    assert.equal(store.get('fixture_expired').status,'queued');
  }finally{store.db.close();rmSync(dir,{recursive:true,force:true});}
});
test('unmanaged route labels the observation without naming a provider failure',()=>{
  const s=workerPushStatus({eligible:1,liveCount:0,last:null,lastPoll:null,lastExpiry:null,now:0,routeManaged:false});
  assert.equal(s.state,'unmanaged');
  assert.equal(s.alert,'queued_without_known_live_push');
  assert.equal(s.last_verified_at,null);
});

test('owner worker adapter status does not fabricate negotiation or expose private route fields',async()=>{
  const {workerAdapterStatus}=await import('./worker-adapter-status.mjs');
  assert.deepEqual(workerAdapterStatus(),{adapter:null,registered:false,negotiated_version:null,qualification_readiness:'unknown'});
  assert.deepEqual(workerAdapterStatus({adapter:'mcp'}),{adapter:'mcp',registered:false,negotiated_version:null,qualification_readiness:'unknown'});
  const registration={adapter:'mcp',registered:true,negotiated_version:'1.0',qualification_readiness:'ready',
    destination:'https://private.invalid',connection_id:'not for display',secret:'not for display'};
  assert.deepEqual(workerAdapterStatus({adapter:'mcp',registration}),
    {adapter:'mcp',registered:true,negotiated_version:'1.0',qualification_readiness:'ready'});
  assert.equal(workerAdapterStatus({adapter:'registry-questions-v1',registration}).qualification_readiness,'unknown');
  assert.equal(workerAdapterStatus({adapter:'mcp',registration:{...registration,negotiated_version:null}}).qualification_readiness,'unknown');
  assert.equal(workerAdapterStatus({adapter:'mcp',registration:{...registration,qualification_readiness:'unqualified'}}).qualification_readiness,'unqualified');
  assert.equal(workerAdapterStatus({adapter:'unregistered',registration}).adapter,null);
});
