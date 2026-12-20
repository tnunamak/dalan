#!/usr/bin/env node
// Exercise exact historical implementations as separate Node processes against
// the same fictional database. No compatibility result is inferred from SQL.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Store, SUPPORTED_SCHEMA_VERSION } from '../src/store.mjs';

const source = resolve(process.argv[2] ?? '.');
// A database only moves forward: a Dalan that predates a schema refuses to open it. So each
// predecessor opens the database first, oldest first, and current source then upgrades it.
const versions = [
  // The pre-series release still reads the same report using prose only.
  ['pre-series','a9fd0f91f9d387d1f9e4db7ccc657b338f213742','unknown'],
  // The immediate predecessor already understands the typed report.
  ['typed-parent','d21fb9f6aaf6f0e99260f85d17be414b1b8fa289','usage_cap'],
];
const scratch=mkdtempSync(join(tmpdir(),'failure-predecessors-'));
const file=join(scratch,'bridge.db');
const typed='fixture_typed_existing', audit='fixture_new_audit';
const start=(store,id)=>{
  store.submit({schema_version:1,request_id:id,brief:'Inert downgrade report',inputs:[],execution_scope:'read-only',
    expected_output:'fixture'},{mode:'none'},null,'fixture-owner');
  return store.claim(id,'fixture-worker','local-principal',10).claim_id;
};
const write=(store,id,claim,summary,result,type)=>
  store.finish(id,claim,'failed',summary,result,'local-principal',null,'dot',null,null,null,[],[],type);
function subprocess(bin,args,opts={}) {
  const r=spawnSync(bin,args,{encoding:null,maxBuffer:128*1024*1024,...opts});
  if(r.error) throw r.error;
  assert.equal(r.status,0,`${bin} ${args.slice(0,2).join(' ')}: ${r.stderr?.toString()}\n${r.stdout?.toString()}`);
  return r.stdout;
}
const probe=`
import assert from 'node:assert/strict';
const [moduleURL,db,tag]=process.argv.slice(1);
const {Store}=await import(moduleURL);
const store=new Store(db);
try{
  const add=id=>{
    store.submit({schema_version:1,request_id:id,brief:'Inert predecessor',inputs:[],
      execution_scope:'read-only',expected_output:'fixture'},{mode:'none'},null,'fixture-owner');
    return store.claim(id,'fixture-worker','local-principal',10).claim_id;
  };
  const finish=(id,claim,summary,result)=>
    store.finish(id,claim,'failed',summary,result,'local-principal',null,'dot');
  const normal=tag+'_normal';
  const normalReceipt=finish(normal,add(normal),'rate limit','fictional predecessor output');
  assert.equal(store.get(normal).report.receipt_id,normalReceipt.receipt_id);
  const late=tag+'_audit',claim=add(late);
  store.cancel(late,'owner cancelled');
  assert.throws(()=>finish(late,claim,'older audit','fictional predecessor audit'),/assignment_cancelled/);
  assert.equal(store.get(late).late_evidence.summary,'older audit');
  assert.equal(store.get(late).report,null);
} finally { store.db.close(); }
`;
try {
  for(const [tag,sha] of versions){
    const dir=join(scratch,tag);mkdirSync(dir);
    assert.equal(subprocess('git',['-C',source,'rev-parse',`${sha}^{commit}`]).toString().trim(),sha);
    subprocess('tar',['-xf','-','-C',dir],{input:subprocess('git',['-C',source,'archive',sha])});
    if(existsSync(resolve('node_modules'))) symlinkSync(resolve('node_modules'),join(dir,'node_modules'),'dir');
    subprocess(process.execPath,['--input-type=module','-e',probe,pathToFileURL(join(dir,'src/store.mjs')).href,file,tag],
      {cwd:dir,env:{...process.env,NODE_OPTIONS:`--import=${join(dir,'src/test-support/fixture-consumer-preload.mjs')}`,
        DALAN_CONSUMER:'owner-digest',DALAN_TEST_UNIT_SUFFIX:`${process.env.DALAN_TEST_UNIT_SUFFIX??'failure-type'}-${tag}`,
        DALAN_HOST_CHECK_UNIT_SUFFIX:`${process.env.DALAN_HOST_CHECK_UNIT_SUFFIX??'failure-type'}-${tag}`}});
    console.log(`${tag} ${sha}: opened, read and finished normal and late fixture jobs`);
  }

  const store=new Store(file);
  try {
    assert.equal(store.db.prepare('PRAGMA user_version').get().user_version,SUPPORTED_SCHEMA_VERSION);
    for(const [tag] of versions){
      assert.equal(store.get(tag+'_normal').failure_type,'usage_break');
      assert.equal(store.get(tag+'_normal').report.result,'fictional predecessor output');
      assert.equal(store.get(tag+'_audit').late_evidence.summary,'older audit');
      const row=store.db.prepare('SELECT full_fields_v2_sha256,failure_type FROM late_evidence WHERE request_id=?').get(tag+'_audit');
      assert.equal(row.full_fields_v2_sha256,null);
      assert.equal(row.failure_type,null);
    }
    write(store,typed,start(store,typed),'ordinary fixture','ordinary result','usage_cap');
    assert.equal(store.get(typed).failure_type,'usage_cap');
    const newAuditClaim=start(store,audit);
    store.cancel(audit,'owner cancelled');
    assert.throws(()=>write(store,audit,newAuditClaim,'first audit','ordinary retained evidence','usage_cap'),/assignment_cancelled/);
    assert.equal(store.get(audit).late_evidence.failure_type,'usage_cap');
    assert.throws(()=>write(store,audit,newAuditClaim,'first audi','tordinary retained evidence','usage_cap'),/different output was already kept/);
    console.log('current source: upgraded predecessor writes and retained typed and field-bound audit evidence');
  } finally { store.db.close(); }
} finally {rmSync(scratch,{recursive:true,force:true});}
