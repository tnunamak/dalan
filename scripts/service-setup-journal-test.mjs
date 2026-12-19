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

test('injected setup cannot submit before owner approval; uncertain submit reconciles the same job', async()=>{
  const {runFirstWorkerSetup}=await import('../src/service-setup-runner.mjs');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'setup-runner-fixture-'));
  const journal=openFirstWorkerSetup(dir,binding);
  let approved=false, acknowledged=false, submitted=[];
  const reply=(status,extra={})=>({...binding,status,...extra});
  const api={
    readRoute:()=>reply('approved',{route_ref:'fixture-route'}),
    install:()=>reply('ready',{route_approved:true,install_receipt:'fixture-install'}),
    beginPairing:()=>reply('started',{pairing_ref:'fixture-pairing'}),
    readPairing:()=>reply(approved?'confirmed':'sign_in_observed',{pairing_ref:'fixture-pairing',owner_approved:approved}),
    readSmoke:({request_id})=>reply(acknowledged?'completed':'absent',{request_id,
      claim_worker:binding.worker,claim_receipt:'fixture-claim',result_receipt:'fixture-report',authoritative:true}),
    submitSmoke:({request_id, job})=>{
      submitted.push({request_id,job});
      acknowledged=true;
      throw new Error('synthetic lost response');
    },
  };
  try {
    const stopped=await runFirstWorkerSetup(journal,api,options);
    assert.equal(stopped.blocker,'pairing_not_confirmed');
    assert.deepEqual(submitted,[]);
    approved=true;
    const unknown=await runFirstWorkerSetup(journal,api,options);
    assert.equal(unknown.blocker,'outcome_unknown');
    assert.equal(unknown.cursor,'paired');
    const verified=await runFirstWorkerSetup(journal,api,options);
    assert.equal(verified.state,'verified');
    assert.deepEqual(submitted.map(x=>x.request_id),[verified.smoke_request_id]);
    assert.equal(submitted[0].job.execution,'none');
    assert.equal(submitted[0].job.consumer,'owner-digest');
  } finally { journal.close(); fs.rmSync(dir,{recursive:true,force:true}); }
});
