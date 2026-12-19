import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import test from 'node:test';
import {firstWorkerPlan,newFirstWorkerSetup,advanceFirstWorkerSetup,openFirstWorkerSetup} from '../src/service-setup-journal.mjs';

const binding={bridge:'fixture-bridge',worker:'fixture-worker'};
const options={id:()=> 'fixture-setup'};
const observe=(state,extra={})=>({...binding,state,...extra});
const advance=(a,state,extra)=>advanceFirstWorkerSetup(a,observe(state,extra));
const ready=()=> {
  let j=newFirstWorkerSetup(binding,options);
  j=advance(j,'waiting_for_route');
  j=advance(j,'service_ready',{install_receipt:'fixture-install'});
  j=advance(j,'waiting_for_worker_signin',{pairing_ref:'fixture-pairing'});
  return advance(j,'waiting_for_owner_confirmation');
};

test('planning is read-only and a fresh journal fixes one stable smoke identity',()=>{
  assert.deepEqual(firstWorkerPlan(binding),{setup_version:1,...binding,state:'plan'});
  assert.equal(newFirstWorkerSetup(binding,options).smoke_request_id,'setup-smoke-fixture-setup');
});
test('pairing proof and independent owner confirmation are mandatory before submitting',()=>{
  const j=ready();
  assert.throws(()=>advance(j,'paired',{pairing_ref:'fixture-other',confirmed:true}),/pairing_not_confirmed/);
  assert.throws(()=>advance(j,'paired',{pairing_ref:'fixture-pairing',confirmed:true,revoked:true}),/pairing_not_confirmed/);
  assert.throws(()=>advance(j,'paired',{pairing_ref:'fixture-pairing'}),/pairing_not_confirmed/);
  assert.throws(()=>advance(j,'smoke_submitted',{request_id:j.smoke_request_id}),/out of order/);
});
test('wait timeouts retain the exact smoke request and a verified state requires positive proof',()=>{
  let j=advance(ready(),'paired',{pairing_ref:'fixture-pairing',confirmed:true});
  const target={request_id:j.smoke_request_id};
  j=advance(j,'smoke_submitted',target);
  j=advance(j,'timed_out',{reason:'worker_not_observed'});
  assert.equal(j.cursor,'smoke_submitted');
  assert.throws(()=>advance(j,'waiting_for_worker',{request_id:'different-job'}),/smoke_inconclusive/);
  j=advance(j,'waiting_for_worker',target);
  const proof={...target,claim_worker:binding.worker,claim_receipt:'test-claim',result_receipt:'test-report',outcome:'completed'};
  assert.throws(()=>advance(j,'verified',proof),/smoke_inconclusive/);
  assert.throws(()=>advance(j,'verified',{...proof,authoritative:true,cancelled:true}),/smoke_inconclusive/);
  assert.throws(()=>advance(j,'verified',{...proof,authoritative:true,claim_worker:'another-worker'}),/smoke_inconclusive/);
  assert.equal(advance(j,'verified',{...proof,authoritative:true}).state,'verified');
});
test('journal serializes setup and resumes without persisting connector details',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'setup-journal-fixture-'));
  let j;
  try {
    j=openFirstWorkerSetup(dir,binding);
    assert.equal(j.read(),null);
    const initial=j.start(options);
    assert.throws(()=>openFirstWorkerSetup(dir,binding),/already running/);
    j.advance(observe('waiting_for_route',{ignored_detail:'do-not-persist'}));
    j.advance(observe('partial',{reason:'route_approval_required'})); j.close();
    assert.throws(()=>openFirstWorkerSetup(dir,{...binding,worker:'other-worker'}),/wrong_bridge_or_worker/);
    j=openFirstWorkerSetup(dir,binding);
    assert.equal(j.start().setup_id,initial.setup_id);
    assert.equal(j.read().state,'partial');
    const file=path.join(dir,'first-worker-setup.json');
    assert.equal(fs.statSync(file).mode&0o777,0o600);
    assert.ok(!fs.readFileSync(file,'utf8').includes('do-not-persist'));
  } finally { j?.close(); fs.rmSync(dir,{recursive:true,force:true}); }
});

test('restored journals reject unknown fields, forged readiness and leaked connection data',()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'setup-state-fixture-'));
  try {
    const file=path.join(dir,'first-worker-setup.json');
    const row=newFirstWorkerSetup(binding,options);
    for (const invalid of [
      {...row, connection_url:'synthetic url placeholder'},
      {...row, state:'verified',cursor:'verified'},
      {...row, state:'partial',blocker:'arbitrary hint'},
      {...row,state:'plan',install_receipt:'premature'},
      {...row,updated_at:'not a time'},
      {...row,state:'partial',cursor:'verified',blocker:'outcome_unknown'},
    ]) {
      fs.writeFileSync(file,JSON.stringify(invalid),{mode:0o600});
      assert.throws(()=>openFirstWorkerSetup(dir,binding),/invalid setup journal/);
    }
    fs.writeFileSync(file,JSON.stringify(row),{mode:0o600});
    const reopened=openFirstWorkerSetup(dir,binding); reopened.close();
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});

test('the preview CLI never initializes the supplied bridge home or reports readiness',async()=>{
  const { spawnSync }=await import('node:child_process');
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'setup-preview-fixture-'));
  try {
    const home=path.join(temp,'bridge');
    const args=['bin/dalan.mjs','service','setup','--worker',binding.worker,'--first-job','--plan','--home',home,'--json'];
    const child=spawnSync(process.execPath,args,{cwd:process.cwd(),env:{...process.env,HOME:temp},encoding:'utf8'});
    assert.equal(child.status,0,child.stderr);
    const value=JSON.parse(child.stdout);
    assert.equal(value.state,'plan');
    assert.equal(value.first_job,'not_submitted');
    assert.equal(value.worker,binding.worker);
    assert.equal(fs.existsSync(home),false);
  } finally { fs.rmSync(temp,{recursive:true,force:true}); }
});

test('injected setup survives each lost reply, with one separately approved pairing and one exact proof', async()=>{
  const {runFirstWorkerSetup}=await import('../src/service-setup-runner.mjs');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'setup-runner-fixture-'));
  let installed=false,started=false,approved=false,submitted=false,visible=true,routeAllowed=false;
  let independent=false,explicit=false,wrongProof=false,foreignDecision=false,foreignStart=false,unsolicitedConfirm=false;
  const writes=[], waits=[];
  let queuedProof=false;
  const reply=(target,status,extra={})=>({...binding,setup_id:target.setup_id,status,...extra});
  const pairingRef='fixture-pairing';
  const installReceipt='fixture-install';
  const api={
    readRoute:t=>reply(t,routeAllowed?'approved':'unapproved',{route_ref:'fixture-route'}),
    readInstall:t=>reply(t,installed&&visible?'ready':'absent',{route_approved:true,install_receipt:installReceipt}),
    install:t=>{assert.equal(t.route_ref,'fixture-route');writes.push('install');installed=true;throw Error('lost install URL http://private.invalid/secret');},
    readPairingStart:t=>reply(t,started&&visible?'started':'absent',{pairing_ref:pairingRef,...(foreignStart?{setup_id:'foreign'}:{})}),
    beginPairing:()=>{writes.push('begin');started=true;throw Error('lost pairing code');},
    readPairing:t=>reply(t,approved&&visible||unsolicitedConfirm?'confirmed':'sign_in_observed',{pairing_ref:pairingRef,owner_approved:approved||unsolicitedConfirm}),
    readOwnerDecision:t=>reply(t,'observed',{pairing_ref:foreignDecision?'other-pairing':pairingRef,independent_match:independent,
      explicit_approval:explicit,display_code:'private-fixture-code'}),
    approvePairing:t=>{assert.equal(t.pairing_ref,pairingRef);assert.equal(Object.hasOwn(t,'display_code'),false);writes.push('approve');approved=true;throw Error('lost approval reply');},
    readSmoke:t=>reply(t,submitted&&visible?(queuedProof?'queued':'completed'):'absent',{request_id:t.request_id,
      claim_worker:wrongProof?'other-worker':binding.worker,claim_receipt:'fixture-claim',result_receipt:'fixture-report',authoritative:true}),
    waitForSmoke:t=>{assert.equal(t.timeout_seconds,4);waits.push(t.request_id);throw Error('synthetic lost wait reply');},
    submitSmoke:t=>{
      writes.push(t.request_id);
      assert.equal(t.job.execution,'none');assert.equal(t.job.consumer,'owner-digest');assert.deepEqual(t.job.inputs,[]);
      submitted=true;throw Error('synthetic lost response');
    },
  };
  async function run(){
    const j=openFirstWorkerSetup(dir,binding);
    try {return await runFirstWorkerSetup(j,api,options);} finally {j.close();}
  }
  try {
    assert.equal((await run()).blocker,'route_approval_required');assert.deepEqual(writes,[]);
    routeAllowed=true;
    assert.equal((await run()).pending_write,'install');
    visible=false;assert.equal((await run()).pending_write,'install');assert.deepEqual(writes,['install']);
    visible=true;assert.equal((await run()).pending_write,'begin_pairing');
    foreignStart=true;assert.equal((await run()).blocker,'wrong_bridge_or_worker');
    foreignStart=false;visible=false;assert.equal((await run()).pending_write,'begin_pairing');assert.deepEqual(writes,['install','begin']);
    visible=true;unsolicitedConfirm=true;assert.equal((await run()).blocker,'pairing_not_confirmed');
    unsolicitedConfirm=false;explicit=true;assert.equal((await run()).blocker,'pairing_not_confirmed');
    independent=true;foreignDecision=true;assert.equal((await run()).blocker,'wrong_bridge_or_worker');
    foreignDecision=false;assert.equal((await run()).pending_write,'approve_pairing');
    visible=false;assert.equal((await run()).pending_write,'approve_pairing');assert.deepEqual(writes,['install','begin','approve']);
    visible=true;const unknown=await run();
    assert.equal(unknown.pending_write,'submit_smoke');
    assert.deepEqual(writes,['install','begin','approve',unknown.smoke_request_id]);
    visible=false;assert.equal((await run()).pending_write,'submit_smoke');
    visible=true;queuedProof=true;
    assert.equal((await run()).blocker,'worker_not_observed');
    assert.deepEqual(waits,[unknown.smoke_request_id]);
    assert.deepEqual(writes,['install','begin','approve',unknown.smoke_request_id]);
    queuedProof=false;wrongProof=true;assert.equal((await run()).blocker,'smoke_inconclusive');
    wrongProof=false;
    const verified=await run();assert.equal(verified.state,'verified');
    assert.deepEqual(writes,['install','begin','approve',verified.smoke_request_id]);
    assert.doesNotMatch(fs.readFileSync(path.join(dir,'first-worker-setup.json'),'utf8'),/secret|private-fixture-code|https?:/);
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});

test('setup CLI dispatcher preserves read-only preview and never invents a production adapter', async()=>{
  const {firstJobSetupMain}=await import('../src/service-setup-cli.mjs');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'setup-dispatch-fixture-'));
  const argv=['--worker',binding.worker,'--first-job','--home',dir,'--json'];
  const output=[], calls=[];
  const out=text=>output.push(JSON.parse(text));
  const openAdapters=async target=>{
    assert.deepEqual(target,{home:dir,worker:binding.worker});
    calls.push('open');
    return {...binding,home:dir,api:{
      readRoute:()=>{calls.push('readRoute');return {...binding,status:'not_approved'};},
      install:()=>{throw Error('route must not be installed');},
    }};
  };
  try {
    assert.equal((await firstJobSetupMain([...argv,'--plan'],{out,openAdapters})).state,'plan');
    assert.deepEqual(calls,[]);
    assert.deepEqual(fs.readdirSync(dir),[]);
    assert.equal((await firstJobSetupMain(argv,{out})).blocker,'setup_adapter_unavailable');
    assert.deepEqual(fs.readdirSync(dir),[]);
    assert.equal((await firstJobSetupMain(argv,{out,openAdapters,options})).blocker,'route_approval_required');
    assert.deepEqual(calls,['open','readRoute']);
    assert.equal(output.at(-1).state,'partial');
    assert.doesNotMatch(JSON.stringify(output.at(-1)),/fixture-bridge|http/);
  } finally {fs.rmSync(dir,{recursive:true,force:true});}
});
