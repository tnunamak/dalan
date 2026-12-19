import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';

const proof=await import('../src/rollback-owner-facts.mjs').catch(error=>{
  if(error.code==='ERR_MODULE_NOT_FOUND')return {};
  throw error;
});
const state=(schema,digit,cols=['id','state'])=>({digest_version:4,schema,fact_digest:digit.repeat(64),
  fact_shape:{grants:cols,limits:['key','value'],revocation:['id']},history_digest:'unchanged'});

test('rollback owner facts need exact equivalent state, not v1 counters or table rewrites',()=>{
  const before=state(90,'a'),exact={...before};
  assert.equal(proof.rollbackStoreRefusal({before,live:exact}),null);
  assert.equal(proof.rollbackStoreRefusal({before,live:{...exact,digest_version:1}}),'rollback_unverified');
  for(const key of ['grant','revocation','limits']) {
    assert.equal(proof.rollbackStoreRefusal({before,live:{...exact,fact_digest:'b'.repeat(64)},
      proof:{history_changed:true,counts_changed:true,rewritten_tables:[key]}}),'rollback_past_new_commit');
  }
  const after=state(91,'b',['id','state','extra']);
  assert.equal(proof.rollbackStoreRefusal({before,live:after}),'rollback_unverified');
  const expected={version:2,before,after};
  assert.equal(proof.rollbackStoreRefusal({before,live:after,proof:expected}),null);
  assert.equal(proof.rollbackStoreRefusal({before,live:state(91,'c'),proof:expected}),'rollback_past_new_commit');
  assert.equal(proof.rollbackStoreRefusal({before:state(90,'d'),live:after,proof:expected}),'rollback_unverified');
});

test('rollback owner facts refuses absent or unobservable live data without a separate namespace attestation',()=>{
  const check=options=>proof.rollbackStoreRefusal({before:null,live:null,oldAbsent:true,liveClear:true,savedClear:true,...options});
  assert.equal(check({}),null);
  assert.equal(check({oldAbsent:false}),'rollback_unverified');
  assert.equal(check({liveClear:false}),'rollback_unverified');
  assert.equal(check({savedClear:false}),'rollback_unverified');
  assert.equal(check({before:state(90,'a')}),'rollback_unverified');
  assert.equal(check({live:state(90,'a')}),'rollback_unverified');
});

test('rollback owner configuration allows only the exact generated catalog as a differing owner tree entry',()=>{
  const limits={path:'limits',type:'file',mode:0o600,sha256:'a'.repeat(64)};
  const generated={path:'catalog',type:'file',mode:0o600,sha256:'b'.repeat(64)};
  const check=(live,digest=generated.sha256)=>proof.rollbackConfigEqual([limits],live,'catalog',digest);
  assert.equal(check([limits]),true);
  assert.equal(check([generated,limits]),true);
  assert.equal(check([generated,limits],'c'.repeat(64)),false);
  assert.equal(check([generated,{...limits,sha256:'d'.repeat(64)}]),false);
  assert.equal(check([generated,limits,{path:'grant',type:'file'}]),false);
});

test('rollback source holds owner fact refusals without moving authority or replacing trees',()=>{
  const text=readFileSync(new URL('../src/service-update.mjs',import.meta.url),'utf8');
  const restore=text.slice(text.indexOf('function restoreFiles('),text.indexOf('function discardJournal('));
  assert.match(restore,/refuseRollbackPastNewRows\(home, tx\)/);
  assert.ok(restore.indexOf('refuseRollbackPastNewRows(home, tx)')<restore.indexOf('fence_release:tx.oldVersion'));
  assert.match(text,/if \(refusal\?\.ownerFactsHeld\) return \{ hold:refusal \}/);
  assert.match(text,/if\(refusal\?\.ownerFactsHeld\)return \{outcome:'held'/);
});
