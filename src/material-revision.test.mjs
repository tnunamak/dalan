import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Store } from './store.mjs';

const owner='synthetic-material-owner',epoch=Date.UTC(2026,0,1);
const bytes='inert exact work bytes';
const job=(request_id,changes={})=>({
  schema_version:1,request_id,brief:bytes,inputs:[],
  expected_output:'Report',execution_scope:'read-only',scope_paths:['fixture.txt'],
  protocol:{profile:'job-v0',source:'fixture',scope:'read-only',policy:'fixture',destination:'owner',retain_until_ms:epoch+3600000},
  ...changes,
});
function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'material-revision-'));
  const store=new Store(join(dir,'store.db'),{now:()=>epoch});
  t.after(()=>{store.db.close();rmSync(dir,{recursive:true,force:true});});
  return {store,submit(p){store.submit(p,{mode:'none'},null,owner,false,null,'normal',null,p,null,'dot','worker');}};
}
test('material identity is canonical and binds the accepted work bytes, not the request ID or transport retention',t=>{
  const {store,submit}=fixture(t);
  const first=job('input_one');
  const same=job('input_two',{schema_version:2,
    protocol:{...first.protocol,retain_until_ms:epoch+7200000,destination:'another-owner-inbox'}});
  const changed=job('input_three',{brief:bytes+'\n'});
  const narrowed=job('input_four',{scope_paths:['other.txt']});
  for(const p of [first,same,changed,narrowed])submit(p);
  const read=id=>store.ownerMaterialRevision(id,owner);
  assert.match(read('input_one'),/^sha256:[0-9a-f]{64}$/);
  assert.equal(read('input_two'),read('input_one'));
  assert.notEqual(read('input_three'),read('input_one'));
  assert.notEqual(read('input_four'),read('input_one'));
  const payloadHash=store.db.prepare('SELECT payload_hash FROM assignments WHERE request_id=?');
  assert.notEqual(payloadHash.get('input_one').payload_hash,payloadHash.get('input_two').payload_hash);
  assert.throws(()=>store.ownerMaterialRevision('input_one','different-owner'),{owner_access_unavailable:true});
});
test('native claim and renewal move the protocol revision without changing material identity',t=>{
  const {store,submit}=fixture(t),id='input_native';
  submit(job(id));
  const before=store.ownerMaterialRevision(id,owner), initial=store.protocolRevision(id);
  const grant=store.claim(id,'material fixture','fixture-subject',8,null,'dot','fixture-acquire',60000,{key:'claim',revision:initial});
  assert.ok(grant.claim_id);
  assert.equal(store.protocolRevision(id),initial+1);
  assert.equal(store.ownerMaterialRevision(id,owner),before);
  const renewal=store.renewClaim(id,grant.claim_id,60000,{key:'renew',revision:initial+1,epoch:grant.epoch},'fixture-subject','dot');
  assert.equal(renewal.revision,initial+2);
  assert.equal(store.ownerMaterialRevision(id,owner),before);
});
