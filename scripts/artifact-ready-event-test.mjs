// Node 24. Offline real Store/Workspace test for V2-84: artifact_ready continuing events.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';

const sha=b=>createHash('sha256').update(b).digest('hex');
const dir=fs.mkdtempSync(join(tmpdir(),'artifact-ready-'));
process.env.DOT_BRIDGE_WORKSPACE_ROOT=join(dir,'workspace');
let store;
try {
  const {Store}=await import('../src/store.mjs');
  const {Workspace}=await import('../src/workspace.mjs');
  store=new Store(join(dir,'s.sqlite'));
  const workspace=new Workspace(store,false),owner='ready-owner',subject='ready-subject',worker='dot',id='ready_job_one';
  const payload={schema_version:1,request_id:id,brief:'Artifact ready events',inputs:[],execution_scope:'implementation',expected_output:'fixture'};
  store.submit(payload,{mode:'none'},null,owner,false,null,'normal',null,payload,null,'dot','worker');
  const grant=store.claim(id,'ready-claimant',subject,20,null,worker,'acq-'+id,1000);
  const events=(opts={})=>store.continuingEvents(id,owner,opts).events;
  const ready=()=>events().filter(e=>e.kind==='artifact_ready');
  const notes=()=>store.db.prepare('SELECT COUNT(*) n FROM notifications').get().n;
  const noteCount=notes();
  const seal=(alias,text)=>{
    const bytes=Buffer.from(text),half=Math.ceil(bytes.length/2);
    workspace.chunk(id,grant.claim_id,subject,alias,0,bytes.subarray(0,half).toString('base64'),false,undefined,worker);
    assert.equal(ready().length,alias==='art_ready_first'?0:1,'no event per chunk');
    workspace.chunk(id,grant.claim_id,subject,alias,half,bytes.subarray(half).toString('base64'),true,sha(bytes),worker);
    return bytes;
  };
  const a=seal('art_ready_first','first artifact bytes');
  const b=seal('art_ready_second','second artifact, longer bytes');
  const got=ready();
  assert.equal(got.length,2);
  // The event names the listed artifact id the requester reads with, not the worker's upload alias.
  const listed=alias=>store.db.prepare('SELECT id FROM artifacts WHERE request_id=? AND client_artifact_id=?').get(id,alias).id;
  assert.notEqual(listed('art_ready_first'),'art_ready_first','fixture must tell the listed id from the alias');
  assert.deepEqual(got.map(e=>[e.artifact_id,e.sha256,e.size,e.request_id,e.epoch]),
    [[listed('art_ready_first'),sha(a),a.length,id,grant.epoch],[listed('art_ready_second'),sha(b),b.length,id,grant.epoch]]);
  assert.ok(got.every(e=>'revision' in e));
  // Replay of the final chunk (same bytes) is idempotent.
  workspace.chunk(id,grant.claim_id,subject,'art_ready_first',a.length-Math.floor(a.length/2),a.subarray(Math.ceil(a.length/2)).toString('base64'),true,sha(a),worker);
  assert.equal(ready().length,2);
  assert.equal(store.continuingEvents(id,owner,{kind:'artifact_ready'}).events.length,2);
  assert.equal(notes(),noteCount,'no wake or notification');
  assert.equal(store.db.prepare("SELECT COUNT(*) n FROM lifecycle_events WHERE request_id=? AND type='artifact_ready'").get(id).n,0);
  const {ownerWakeEnvelope}=await import('../src/owner-wake-envelope.mjs');
  assert.equal(ownerWakeEnvelope({bridge_scope:'bridge_scope_x',event:got[0]}).type,'dev.dalan.owner.job.artifact_ready');
  console.log('artifact-ready-event-test: ok');
} finally { try{store?.db.close();}catch{} fs.rmSync(dir,{recursive:true,force:true}); }
