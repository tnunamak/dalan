import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Store} from '../src/store.mjs';
import {ClaimRecoveryError,runRecoverableClaim} from '../src/claim-recovery.mjs';
import {sdkHttpExchange} from '../src/mcp-sdk-http.mjs';

const id='req_claim_recovery_fixture',worker='dot',subject='local-principal',claimant='fixture',acquisitionId='one-attempt';
function fixture(fn) {
  const store=new Store(':memory:');
  store.submit({schema_version:1,request_id:id,brief:'Claim fixture',inputs:[],execution_scope:'read-only',expected_output:'result'}, {mode:'none'},null,'owner');
  const grant=()=>store.claim(id,claimant,subject,3,null,worker,acquisitionId);
  const inspect=()=>{
    const row=store.get(id);
    if(store.isExactClaimRetry(store.db.prepare('SELECT * FROM claims WHERE request_id=?').get(id),claimant,subject,acquisitionId))return 'original_grant_observed';
    return row.status==='queued'&&!row.claim?'queued_no_grant':null;
  };
  return Promise.resolve().then(()=>fn({store,grant,inspect})).finally(()=>store.db.close());
}
async function overSdk(dispatch) {
  const rpc={jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'claim',arguments:{request_id:id,claimant,acquisition_id:acquisitionId}}};
  const exchange=await sdkHttpExchange({rpc,headers:{'mcp-protocol-version':'2026-07-28'},dispatch:async message=>{
    let result;
    try {result={isError:false,structuredContent:await dispatch()};}
    catch(e) {if(!(e instanceof ClaimRecoveryError))throw e;result={isError:true,structuredContent:e.detail};}
    return {jsonrpc:'2.0',id:message.id,result};
  }});
  try{return (await exchange.response.json()).result;}
  finally{await exchange.close();}
}
test('failure before commit is typed only after an authorized queued observation',()=>fixture(async({store,grant,inspect})=>{
  const failure=await overSdk(()=>runRecoverableClaim(()=>{throw new TypeError('fixture fault');},{acquisitionId,inspect}));
  assert.deepEqual(failure,{isError:true,structuredContent:{code:'claim_retry_same_acquisition',boundary:'before_grant',
    claim_state:'queued_no_grant',retry:'same_acquisition_id'}});
  assert.equal(store.get(id).claim??null,null);
  const success=await overSdk(()=>runRecoverableClaim(()=>grant(),{acquisitionId,inspect}));
  assert.equal(success.isError,false);
  assert.equal(success.structuredContent.claim_id,store.get(id).claim.claim_id);
}));
test('failed reply after commit does not mint a second grant on exact retry',()=>fixture(async({store,grant,inspect})=>{
  const failure=await overSdk(()=>runRecoverableClaim(mark=>{mark('grant_transaction');grant();mark('prepare_reply');throw new TypeError('fixture fault');},{acquisitionId,inspect}));
  assert.equal(failure.structuredContent.claim_state,'original_grant_observed');
  assert.equal(failure.structuredContent.boundary,'prepare_reply');
  assert.equal(failure.structuredContent.worker_start,'unverified');
  assert.match(failure.structuredContent.guidance,/does not confirm.*started/i);
  const held=store.get(id).claim;
  const retry=await overSdk(()=>runRecoverableClaim(()=>grant(),{acquisitionId,inspect}));
  assert.equal(retry.structuredContent.claim_id,held.claim_id);
  assert.equal(retry.structuredContent.epoch,held.epoch);
  assert.equal(retry.structuredContent.duplicate,true);
  assert.equal(store.db.prepare("SELECT count(*) n FROM lifecycle_events WHERE request_id=? AND type='claimed'").get(id).n,1);
}));
test('an unavailable inspection cannot claim the job is queued; definitive refusals are unchanged',async()=>{
  const refused=new Error('assignment not found');
  await assert.rejects(runRecoverableClaim(()=>{throw refused;},{acquisitionId,inspect:()=>assert.fail('do not inspect')}),e=>e===refused);
  await assert.rejects(runRecoverableClaim(()=>{throw new TypeError('fault');},{acquisitionId,inspect:()=>{throw new Error('read unavailable');}}),
    e=>e.detail.code==='claim_reconcile_required'&&e.detail.claim_state==='unknown');
});

test('an escaped SDK dispatch failure carries verified claim recovery',()=>fixture(async({store,grant,inspect})=>{
  const rpc={jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'claim',arguments:{request_id:id,claimant,acquisition_id:acquisitionId}}};
  async function escapedFailure(commit) {
    const exchange=await sdkHttpExchange({rpc,headers:{'mcp-protocol-version':'2026-07-28'},
      dispatch(){if(commit)grant();throw new TypeError('fixture dispatch failure');},
      recoverDispatch(message){
        const e=new ClaimRecoveryError('sdk_dispatch',inspect());
        return {jsonrpc:'2.0',id:message.id,result:{isError:true,structuredContent:e.detail}};
      }});
    try{return await exchange.response.json();}
    finally{await exchange.close();}
  }
  const queued=await escapedFailure(false);
  assert.equal(queued.result?.structuredContent.claim_state,'queued_no_grant');
  assert.equal(store.get(id).claim??null,null);
  const committed=await escapedFailure(true);
  assert.equal(committed.result?.structuredContent.claim_state,'original_grant_observed');
  assert.equal(grant().claim_id,store.get(id).claim.claim_id);
  assert.equal(store.db.prepare("SELECT count(*) n FROM lifecycle_events WHERE request_id=? AND type='claimed'").get(id).n,1);
}));
