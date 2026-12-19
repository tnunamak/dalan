import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Store } from './store.mjs';
import {submitAfter,heldView} from './held-followups.mjs';

const owner='synthetic-material-owner',epoch=Date.UTC(2026,0,1);
const bytes='inert exact work bytes';
const job=(request_id,changes={})=>({
  schema_version:1,request_id,brief:bytes,inputs:[],
  expected_output:'Report',execution_scope:'read-only',scope_paths:['fixture.txt'],
  protocol:{profile:'job-v0',source:'fixture',scope:'read-only',policy:'fixture',destination:'owner',retain_until_ms:epoch+3600000},
  ...changes,
});
const repo='fixture/material';
const checks={ [repo]: {checks:{unit:{argv:['never-run-unit']},format:{argv:['never-run-format']}},
  verification_plan:{id:'fixture',version:1,checks:[],acceptance_checks:['unit','format']}} };
function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'material-revision-'));
  const store=new Store(join(dir,'store.db'),{now:()=>epoch,readOwnerVerificationConfig:()=>checks});
  t.after(()=>{store.db.close();rmSync(dir,{recursive:true,force:true});});
  return {store,submit(p,execution='worker'){if(p.protocol===undefined){p={...p};delete p.protocol;}store.submit(p,{mode:'none'},null,owner,false,null,'normal',null,p,null,'dot',execution);}};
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

test('excluded paths bind material identity independently of the remaining allow-list',t=>{
  const {store,submit}=fixture(t);
  const a={path:'fixture-old.txt',reason:'fixture exclusion'},b={path:'fixture-other.txt',reason:'fixture exclusion'};
  for(const [id,excluded] of [['exclude_one',[a]],['exclude_two',[b]],['exclude_both',[a,b]],['exclude_permuted',[b,{reason:a.reason,path:a.path},a]],['exclude_empty',[]]])
    submit(job(id,{scope_excluded:excluded}));
  submit(job('exclude_absent'));
  const read=id=>store.ownerMaterialRevision(id,owner);
  assert.notEqual(read('exclude_one'),read('exclude_two'));
  assert.notEqual(read('exclude_one'),read('exclude_both'));
  assert.equal(read('exclude_both'),read('exclude_permuted'));
  assert.equal(read('exclude_empty'),read('exclude_absent'));
});

test('mandatory check membership and execution order bind identity without consulting current config',t=>{
  const {store,submit}=fixture(t);
  const base={protocol:undefined,execution_scope:'implementation',inputs:[{github_repo:repo,base_sha:'a'.repeat(40)}]};
  for(const [id,required] of [['required_one',['unit']],['required_two',['format']],['required_both',['unit','format']],
    ['required_reversed',['format','unit']],['required_duplicate',['unit','unit','format']],['required_empty',[]]])
    submit(job(id,{...base,required_acceptance_checks:required}),'host');
  submit(job('required_absent',base),'host');
  store.readOwnerVerificationConfig=()=>{throw new Error('the owner read must not reread mutable check configuration');};
  const read=id=>store.ownerMaterialRevision(id,owner);
  assert.notEqual(read('required_one'),read('required_two'));
  assert.notEqual(read('required_one'),read('required_both'));
  assert.notEqual(read('required_both'),read('required_reversed'));
  assert.equal(read('required_both'),read('required_duplicate'));
  assert.equal(read('required_empty'),read('required_absent'));
});

test('ordered repository inputs are not normalized as a set',t=>{
  const {store,submit}=fixture(t);
  const a={github_repo:'fixture/a',base_sha:'a'.repeat(40)},b={github_repo:'fixture/b',base_sha:'b'.repeat(40)};
  submit(job('ordered_one',{protocol:undefined,inputs:[a,b]}));
  submit(job('ordered_two',{protocol:undefined,inputs:[b,a]}));
  assert.notEqual(store.ownerMaterialRevision('ordered_one',owner),store.ownerMaterialRevision('ordered_two',owner));
});

test('material test registration preserves prior qualification ordinals and binds the current policy',()=>{
  const text=readFileSync(new URL('../scripts/test-segments.json',import.meta.url),'utf8');
  const policy=JSON.parse(readFileSync(new URL('../scripts/test-qualification-policy.json',import.meta.url),'utf8'));
  const manifest=JSON.parse(text), previous=manifest.indexOf('node --test src/t3-wait-transport.test.mjs');
  const added=manifest.indexOf('node --test src/material-revision.test.mjs');
  assert.ok(previous>=0&&added>previous,'a new test must not shift existing ordinals');
  assert.equal(policy.manifest_sha256,createHash('sha256').update(text).digest('hex'));
  assert.ok(![...policy.host,...policy.local,...policy.loopback].includes(added+1));
});

test('material projection does not expose an operator peek or a held unadmitted proposal',t=>{
  const {store,submit}=fixture(t);
  const admitted='material_admitted', held='material_held';
  submit(job(admitted,{protocol:undefined}));
  const {protocol,...proposal}=job(held);
  assert.equal(submitAfter(store,{assignment:proposal,after:{prior_id:admitted,prior_token:owner},
    owner_token:owner,consumer:'owner-digest'}).status,'held');
  assert.equal(heldView(store.db,held).status,'held');
  const checks=[];
  const read=store.ownerMaterialRevision.bind(store);
  store.ownerMaterialRevision=(id,token)=>{checks.push(id);return read(id,token);};
  assert.deepEqual(store.ownerMaterialRevisionProjection(admitted,owner,{operatorPeek:true}),{});
  assert.deepEqual(store.ownerMaterialRevisionProjection(admitted,owner),{});
  assert.deepEqual(store.ownerMaterialRevisionProjection(held,owner,{operatorPeek:false}),{});
  assert.deepEqual(checks,[],'omitted projections never touch the owner material read');
  assert.throws(()=>store.ownerMaterialRevisionProjection(admitted,'foreign-fixture-owner',{operatorPeek:false}),{owner_access_unavailable:true});
  assert.deepEqual(store.ownerMaterialRevisionProjection(admitted,owner,{operatorPeek:false}),{material_revision:read(admitted,owner)});
});
