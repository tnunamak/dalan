import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as binding from '../src/service-home-binding.mjs';
import { AsStore } from '../src/as-store.mjs';

const keyA='a'.repeat(64),keyB='b'.repeat(64);
function fixture(t) {
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'dalan-owner-binding-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const home=(name)=>{
    const home=path.join(root,name),config=path.join(home,'.config/dalan'),data=path.join(home,'.local/share/dalan');
    for(const p of [config,data])fs.mkdirSync(p,{recursive:true,mode:0o700});
    return {home,config,data};
  };
  return {root,home};
}
test('managed home stays pinned to its original operator, not the operating system user',t=>{
  const {home}=fixture(t),a=home('a'),b=home('b');
  const receipt={schema_version:1,home:a.home,unit:'fixture'};
  const owner=binding.bindManagedServiceOwner(a.home,a.config,a.data,keyA,receipt);
  assert.equal(binding.bindManagedServiceOwner(a.home,a.config,a.data,keyA,receipt),owner);
  assert.throws(()=>binding.bindManagedServiceOwner(a.home,a.config,a.data,keyB,receipt),{code:'service_owner_binding_mismatch'});
  assert.throws(()=>binding.bindManagedServiceOwner(b.home,b.config,a.data,keyA,{...receipt,home:b.home}),{code:'service_owner_binding_mismatch'});
  assert.throws(()=>binding.bindManagedServiceOwner(b.home,b.config,b.data,keyA,{...receipt,install_owner_sha256:owner}),{code:'service_owner_binding_mismatch'});
});

test('managed owner cannot reserve a new pairing without separately verified private delivery', t=>{
  const {root}=fixture(t); let now=1000;
  const store=new AsStore(path.join(root,'as.sqlite'),{now:()=>now,managedOwner:'fixture-owner'});
  t.after(()=>store.db.close());
  const window=store.openWindow('dot',1);
  const pairing=store.pairingFor('fixture-uid',{client_id:'fixture-client',client_name:'Fixture',redirect_uri:'https://fixture.invalid/callback',
    resource:'https://service.invalid/resource',scopes:'openid dalan.work',interaction_expires_at:40000},window);
  const plan={expected:'known-plan',digestOf:()=> 'known-plan'};
  assert.throws(()=>store.reserve(pairing.code,plan),{code:'private_invitation_unverified'});
  assert.equal(store.pairingByCode(pairing.code).state,'pending');
  assert.equal(store.activeConnection('dot'),undefined);
});

test('a managed install receipt must not disappear into unmanaged mode, and never contains the operator key',t=>{
  const {home}=fixture(t), a=home('receipt');
  const receipt={schema_version:1,home:a.home,unit:'fixture'};
  const owner=binding.bindManagedServiceOwner(a.home,a.config,a.data,keyA,receipt);
  assert.notEqual(owner,keyA);
  assert.doesNotMatch(fs.readFileSync(path.join(a.data,'service-owner-binding'),'utf8'),new RegExp(keyA));
  assert.throws(()=>binding.readManagedInstallReceipt(a.config,a.data),{code:'service_owner_binding_mismatch'});
});

test('the offline private-delivery adapter must name the exact invite and is rechecked on single-use approval', t=>{
  const {root}=fixture(t); let now=1000,bad='issuer',receiptId='receipt_fixture_01';
  const wanted={issuer:'fixture-owner',recipient:'fixture-selected-operator',role:'worker_operator'};
  const store=new AsStore(path.join(root,'as.sqlite'),{now:()=>now,managedOwner:wanted.issuer,
    privateInviteRecipient:worker=>worker==='dot'?wanted.recipient:null,
    // Model a trusted transport adapter here. This result is never available to a serving route.
    verifyPrivateDelivery:expected=>({...expected,id:receiptId,deliveredAt:1000,
      ...(bad?{[bad]:'does-not-match'}:{})}),
  });
  t.after(()=>store.db.close());
  const window=store.openWindow('dot',1);
  store.addStaticClient('fixture-client',{redirect_uris:['https://fixture.invalid/callback']});
  const attempt=uid=>store.pairingFor(uid,{client_id:'fixture-client',client_name:'Fixture',redirect_uri:'https://fixture.invalid/callback',
    resource:'https://service.invalid/resource',scopes:'openid dalan.work',interaction_expires_at:40000},window);
  const pairing=attempt('fixture-first'),plan={expected:'known-plan',digestOf:()=> 'known-plan'};
  for(bad of ['invite','issuer','recipient','role','worker','workerGeneration','pairing','client','expiresAt','deliveredAt']) {
    assert.throws(()=>store.reserve(pairing.code,plan),{code:'private_invitation_unverified'},bad);
    assert.equal(store.pairingByCode(pairing.code).state,'pending');
  }
  bad=null;
  assert.equal(store.reserve(pairing.code,plan),true);
  const commit=()=>store.commitApproval({code:pairing.code,worker:'dot',grantId:'fixture-grant',snapshot:pairing,replace:false,plan});
  bad='recipient';
  assert.throws(commit,{code:'private_invitation_unverified'},'a different delivery may not win between reservation and commit');
  assert.equal(store.activeConnection('dot'),undefined);
  bad=null;receiptId='receipt_fixture_02';
  assert.throws(commit,{code:'private_invitation_unverified'},'even a second valid receipt cannot replace the reserved one');
  receiptId='receipt_fixture_01';
  const approved=commit();
  assert.equal(store.activeConnection('dot').connection_id,approved.connection_id);
  assert.equal(store.finishPairing(pairing.uid),true);
  assert.equal(store.finishPairing(pairing.uid),false);
  const second=attempt('fixture-second');
  assert.throws(()=>store.reserve(second.code,plan),{code:'private_invitation_unverified'},'the same window and receipt cannot authorize another connection');
  now=40000;
  assert.equal(store.reserve(second.code,plan),false,'expiry equality is not valid');
  assert.equal(store.activeConnection('dot').connection_id,approved.connection_id,'a new pairing refusal leaves an established connection untouched');
});
