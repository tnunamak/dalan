// v3:482: the owner inbox position is keyed on the paired installation and its incarnation; a restore advances the
// incarnation, and the older incarnation's cursor cannot acknowledge. With no installation paired the position keeps its
// one-owner fallback label. (Perfect clones are not claimed: v3:482.)
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Store} from '../src/store.mjs';
import {OWNER_INBOX_INSTALLATION} from '../src/w2-owner-inbox-stream.mjs';
import {ISOLATION,generateReceiptKeyPair,pairInstallation} from '../src/w2-installation.mjs';

const payload=id=>({schema_version:1,request_id:id,brief:'fence '+id,inputs:[],expected_output:'test',execution_scope:'read-only'});
function fixture() {
  const store=new Store(':memory:');
  const submit=id=>store.submit(payload(id),{mode:'none'},'env','owner',false,null,'normal',{source:'agent'});
  for(const id of ['req_fence_a','req_fence_b']) { submit(id); const c=store.claim(id,'dot'); store.finish(id,c.claim_id,'completed','done','done'); }
  const pair=()=>store.transaction(()=>pairInstallation(store.db,{owner:'owner',harness:'claude',receiptPublicKeyPem:generateReceiptKeyPair().publicKeyPem,isolation:ISOLATION.isolated,now:Date.now()}));
  const receipt=({position,through,limit,witness})=>({position,through,limit,witness});
  return {store,pair,receipt};
}

test('with no paired installation the position keeps the one-owner label',()=>{
  const {store,receipt}=fixture();
  store.acknowledgeOwnerInboxPage(receipt(store.readOwnerInboxPage()));
  assert.deepEqual(store.db.prepare('SELECT installation_ref FROM w2_inbox_positions').all().map(r=>r.installation_ref),[OWNER_INBOX_INSTALLATION]);
});

test('the position is keyed on the paired installation and its incarnation',()=>{
  const {store,pair,receipt}=fixture();
  const first=pair();
  store.acknowledgeOwnerInboxPage(receipt(store.readOwnerInboxPage()));
  const [row]=store.db.prepare('SELECT installation_ref FROM w2_inbox_positions').all();
  assert.equal(row.installation_ref,`${first.installationId}_i1`);
});

test('a restored older incarnation\'s cursor cannot acknowledge; a fresh read from the new incarnation can',()=>{
  const {store,pair,receipt}=fixture();
  pair();
  const old=store.readOwnerInboxPage();            // the page the older incarnation held
  const restored=pair();                            // restore: incarnation 2, predecessor fenced
  assert.equal(restored.incarnation,2);
  assert.throws(()=>store.acknowledgeOwnerInboxPage(receipt(old)),/w2_inbox_snapshot_changed/);
  assert.equal(store.db.prepare('SELECT count(*) n FROM w2_inbox_positions').get().n,0,'the refused acknowledgement stores nothing');
  const fresh=store.readOwnerInboxPage();
  assert.notEqual(fresh.witness,old.witness);
  assert.equal(store.acknowledgeOwnerInboxPage(receipt(fresh)).position,fresh.through);
  assert.equal(store.db.prepare('SELECT installation_ref FROM w2_inbox_positions').get().installation_ref.endsWith('_i2'),true);
});
