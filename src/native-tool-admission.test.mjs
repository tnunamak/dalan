import assert from 'node:assert/strict';
import {test} from 'node:test';
import {parseRequiredCapabilities} from './execution.mjs';
import {createNativeToolAdmission, createToolProof} from './native-tool-proof.mjs';
import {Store} from './store.mjs';
import {parseWorkers} from './workers.mjs';

const plain=id=>({schema_version:1,request_id:id,brief:'A synthetic read job.',inputs:[],expected_output:'short report',execution_scope:'read-only'});
const owner='fixture-owner';
const search='web_search', fetch='web_fetch', both=[search,fetch];
const origin='fixture-only';
const base=Date.parse('2026-09-18T12:00:00Z');
const profile=parseWorkers({default_execution:'none',workers:{dot:{capabilities:both},older:{}}},{builtin:true});
const generationKey='subject:local-principal';

function fixture(t, issuer=true) {
  let now=base, generation=1, nonce=0;
  const route=()=>({id:'dot',realm:'fixture-realm',generation,adapterRevision:'fixture-adapter',catalogRevision:'fixture-catalog'});
  const proof=createToolProof({now:()=>now,ttlMs:100,nonce:()=>String(++nonce),
    issuer:issuer?async challenge=>({...challenge,markerVerified:true,origin}):null});
  const nativeToolAdmission=createNativeToolAdmission({proof,declaredFor:worker=>profile.workers.get(worker)?.capabilities,
    routeFor:(worker,key)=>worker==='dot'&&(key===undefined||key===generationKey)?route():null});
  const store=new Store(':memory:',{now:()=>now,workers:profile,nativeToolAdmission});
  t.after(()=>store.db.close());
  const submit=(id,required=null,worker='dot',payload=plain(id))=>
    store.submit(payload,{mode:'none'},null,owner,false,null,'normal',null,payload,null,worker,'none','none',required);
  return {store,proof,route,submit,advance:ms=>{now+=ms;},rotate:()=>{generation++;},
    verify:tool=>proof.observe(route(),tool,both)};
}

test('separate public retrieval requirements are additive and owner declarations are not proof',t=>{
  assert.deepEqual(parseRequiredCapabilities([search]),[search]);
  assert.deepEqual(parseRequiredCapabilities([fetch]),[fetch]);
  assert.deepEqual(parseRequiredCapabilities([search,fetch,search]),[fetch,search]);
  assert.throws(()=>parseRequiredCapabilities(['other_web_tool']),/invalid required_capabilities/);
  assert.deepEqual([...profile.workers.get('dot').capabilities],both);
  const {store,submit}=fixture(t,false);
  assert.deepEqual(store.nativeToolStatus('dot',[search]),[{capability:search,state:'unverified'}]);
  assert.deepEqual(store.nativeToolStatus('older',[search]),[{capability:search,state:'undeclared'}]);
  assert.throws(()=>submit('no_search_tool',[search]),{code:'required_tool_unavailable',required_tools:[search]});
  assert.equal(store.hasAssignment('no_search_tool'),false);
  submit('older_plain_job',null,'older');
  assert.ok(store.listPending('older',{generation:generationKey}).some(row=>row.request_id==='older_plain_job'));
  assert.equal(store.claim('older_plain_job','fixture-worker','local-principal',1,null,'older').assignment.request_id,'older_plain_job');
});

test('all requirements, same candidate and exact current credential are checked before any payload offer',async t=>{
  const f=fixture(t);
  await f.verify(search);
  assert.throws(()=>f.submit('search_and_fetch',both),{code:'required_tool_unavailable',required_tools:[fetch]});
  await f.verify(fetch);
  f.submit('search_and_fetch',both);
  assert.deepEqual(f.store.listPending('older',{generation:generationKey}),[]);
  assert.deepEqual(f.store.listPending('dot',{generation:'unexpected-credential'}),[]);
  assert.throws(()=>f.store.listPending('dot',{generation:null}),{code:'principal_unverified'});
  assert.deepEqual(f.store.ordinaryBatchReady('dot',1,'unexpected-credential'),[]);
  assert.equal(f.store.ordinaryBatchReady('dot',1,generationKey)[0].request_id,'search_and_fetch');
  const grant=f.store.claim('search_and_fetch','fixture-worker','local-principal',1,null,'dot');
  assert.equal(grant.assignment.request_id,'search_and_fetch');
});

test('expiry at the boundary hides the payload but keeps owned queued state and refuses a fresh claim',async t=>{
  const f=fixture(t);
  await f.verify(search);
  f.submit('expired_read_tool',[search]);
  assert.equal(f.store.listPending('dot',{generation:generationKey})[0].request_id,'expired_read_tool');
  f.advance(100);
  const before=f.store.get('expired_read_tool');
  assert.equal(before.status,'queued');
  assert.deepEqual(f.store.nativeToolStatus('dot',[search]),[{capability:search,state:'unverified'}]);
  assert.deepEqual(f.store.listPending('dot',{generation:generationKey}),[]);
  assert.deepEqual(f.store.ordinaryBatchReady('dot',1,generationKey),[]);
  assert.throws(()=>f.store.claim('expired_read_tool','fixture-worker','local-principal',1,null,'dot'),{code:'required_tool_unavailable'});
  const after=f.store.get('expired_read_tool');
  assert.equal(after.claim,undefined);
  assert.equal(after.valid_until,before.valid_until);
  assert.equal(after.status,'queued');
  assert.equal(after.report,null);
});

test('a provider generation change discards old proof without moving an existing job',async t=>{
  const f=fixture(t);
  await f.verify(fetch);
  f.submit('rotated_read_tool',[fetch]);
  f.rotate();
  assert.throws(()=>f.store.claim('rotated_read_tool','fixture-worker','local-principal',1,null,'dot'),{code:'required_tool_unavailable'});
  assert.equal(f.store.get('rotated_read_tool').target_worker,'dot');
  assert.equal(f.store.get('rotated_read_tool').claim,undefined);
  await f.verify(fetch);
  assert.equal(f.store.claim('rotated_read_tool','fixture-worker','local-principal',1,null,'dot').assignment.request_id,'rotated_read_tool');
});
