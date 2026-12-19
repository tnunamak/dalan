import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { recordPublication, readPublication, PUBLICATION_LOG } from './forge-verification.mjs';
import * as materialization from './patch-apply.mjs';

const repo='fixture/source', branch='dalan/test', id='fixture_approval';
const head='a'.repeat(40), base='b'.repeat(40), patch='c'.repeat(64);
const pub={request_id:id,repo,branch,generation:1,pr_url:'https://github.com/fixture/source/pull/1',head_sha:head,patch_sha256:patch};
const approval=(phase,destinations=[repo],extra={})=>({kind:'per_pr',head_sha:head,base_sha:base,patch_sha256:patch,
  approved_head_sha:head,destination_gate:{state:'on',opt_out:false,destinations,phase},...extra});
const fixture=t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'approval-receipt-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file=path.join(dir,'materialize.json');
  return {append:(changes,a)=>recordPublication(file,{...pub,...changes,approval:a}),
    read:()=>readPublication(file,id),count:()=>fs.readFileSync(path.join(dir,PUBLICATION_LOG),'utf8').trim().split('\n').length};
};
for(const changes of [{branch:'dalan/other'},{generation:2}]){
  test('approval cannot upgrade a different '+Object.keys(changes)[0],t=>{
    const f=fixture(t); f.append({}); f.append(changes,approval('pr'));
    assert.equal(f.count(),1);
    assert.equal(f.read().approval,undefined);
  });
}
test('approval evidence is monotonic across gate phases and matches canonical scope',t=>{
  const f=fixture(t);
  f.append({},approval('push',[repo,'fixture/other']));
  f.append({},approval('pr',['FIXTURE/OTHER','Fixture/Source',repo]));
  assert.equal(f.count(),2);
  assert.deepEqual(f.read().approval.destination_gate,{state:'on',opt_out:false,destinations:['fixture/other',repo],phase:'pr'});
  for (const change of [
    approval('push',['fixture/other',repo]),
    approval('pr',[repo]),
    approval('pr',['fixture/other',repo],{base_sha:'d'.repeat(40)}),
    approval('pr',['fixture/other',repo],{kind:'standing'}),
    approval('pr',['fixture/other',repo],{approved_head_sha:null}),
    approval('preview',['fixture/other',repo]),
    approval('pr',['FIXTURE/OTHER',repo]),
  ]) f.append({},change);
  assert.equal(f.count(),2);
  assert.equal(f.read().approval.destination_gate.phase,'pr');
});

test('preview reports that operation destination checks still happen at publication',()=>{
  const result=materialization.materializePreviewEvidence?.({preparedHead:head,stale:false,warnings:[]})??{prepared_head_sha:head};
  assert.equal(result.prepared_head_sha,head);
  assert.equal(result.operation_destination_checks,'pending_at_publication');
});

test('CLI gate evidence projects only typed refusal fields and recognized phases',()=>{
  const project=materialization.publicationGateErrorFields??(()=>({}));
  const gate={state:'on',opt_out:false,phase:'pr',refusal:'w4_class_missing',
    destinations:[repo,'https://example.invalid/hidden',null],trace:'fixture internal'};
  const result=project({local_code:'w4_class_missing',destination_gate:gate});
  assert.deepEqual(result,{destination_gate:{state:'on',opt_out:false,phase:'pr',refusal:'w4_class_missing',destinations:[repo,null,null]}});
  assert.deepEqual(project({local_code:'refused',destination_gate:gate}),{});
  assert.deepEqual(project({local_code:'w4_class_missing',destination_gate:{...gate,phase:'unrecognized'}}),{});
  assert.deepEqual(project({local_code:'approved_head_moved',destination_gate:{...gate,phase:'preflight',refusal:undefined}}),
    {destination_gate:{state:'on',opt_out:false,phase:'preflight',destinations:[repo,null,null]}});
});
