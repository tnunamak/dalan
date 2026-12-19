import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {Store} from './store.mjs';
import {projectAdmission} from './mcp-stdio.mjs';
import {parseFinishUsage,parseWorkerUsage} from './worker-runs.mjs';

test('finish usage is the worker\'s own bounded statement of what a job cost',()=>{
  assert.equal(parseWorkerUsage(undefined),null,'older workers send no usage');
  assert.deepEqual(parseWorkerUsage({model:'model-a',input_tokens:1200,output_tokens:300,cost_usd:0.42,wall_ms:60000}),
    {model:'model-a',input_tokens:1200,output_tokens:300,cost_usd:0.42,wall_ms:60000});
  assert.deepEqual(parseWorkerUsage({output_tokens:5}),{model:null,input_tokens:null,output_tokens:5,cost_usd:null,wall_ms:null});
  assert.throws(()=>parseWorkerUsage({}),/at least one/);
  assert.throws(()=>parseWorkerUsage([]),/invalid usage/);
  assert.throws(()=>parseWorkerUsage({tokens:5}),/invalid usage/);
  assert.throws(()=>parseWorkerUsage({input_tokens:-1}),/input_tokens/);
  assert.throws(()=>parseWorkerUsage({input_tokens:1.5}),/input_tokens/);
  assert.throws(()=>parseWorkerUsage({cost_usd:'1'}),/cost_usd/);
  assert.throws(()=>parseWorkerUsage({cost_usd:Number.NaN}),/cost_usd/);
  assert.throws(()=>parseWorkerUsage({wall_ms:25*3600*1000}),/wall_ms/);
  assert.throws(()=>parseWorkerUsage({model:'x'.repeat(200)}),/model/);
  assert.throws(()=>parseWorkerUsage({model:'two\nlines'}),/model/);
});

test('malformed new usage is refused, while an authenticated replay leaves ancillary usage alone',()=>{
  assert.throws(()=>parseFinishUsage({model:'two\nlines'},null),/invalid usage/);
  assert.equal(parseFinishUsage(undefined,null),null);
  assert.equal(parseFinishUsage({model:'two\nlines'},{receipt_id:'fixture'}),null);
  assert.equal(parseFinishUsage({cost_usd:7},{receipt_id:'fixture'}),null);
  assert.equal(parseFinishUsage({cost_usd:7},null).cost_usd,7);
});

test('an additive reopen keeps the earlier result and admits legacy and current telemetry',()=>{
  const path=mkdtempSync(join(tmpdir(),'usage-reopen-')), file=join(path,'fixture.db');
  let store=new Store(file);
  const finish=(id,usage)=>{
    store.submit({schema_version:1,request_id:id,execution_scope:'read-only',brief:'Fixture',inputs:[],expected_output:'Output',consumer:'owner-digest'},{mode:'none'},null,'dot');
    const claim=store.claim(id,'fixture','local-principal',10);
    if(usage) store.recordWorkerUsage(id,claim.claim_id,parseWorkerUsage(usage));
    return store.finish(id,claim.claim_id,'completed','observed','result','local-principal',null,'dot').receipt_id;
  };
  try{
    const before=finish('usage-migration-earlier');
    store.db.exec('DROP TABLE worker_usage');
    store.db.close();
    store=new Store(file);
    assert.equal(store.get('usage-migration-earlier').report.receipt_id,before);
    const without=finish('usage-migration-legacy');
    const withUsage=finish('usage-migration-reported',{model:'fixture',cost_usd:3});
    assert.equal(store.get('usage-migration-legacy').report.receipt_id,without);
    assert.equal(store.get('usage-migration-reported').report.receipt_id,withUsage);
    assert.equal(store.workerRunsFor('usage-migration-legacy').worker_usage,undefined);
    assert.equal(store.workerRunsFor('usage-migration-reported').worker_usage.cost_usd,3);
  } finally {try{store.db.close();}finally{rmSync(path,{recursive:true,force:true});}}
});

test('the track record gives cost per accepted result from worker-reported usage',()=>{
  const store=new Store(':memory:',{now:()=>Date.parse('2030-01-02T00:00:00Z')});
  try {
    const claims={};
    const job=(id,usage,{accept=false,scope='implementation'}={})=>{
      store.submit({schema_version:1,request_id:id,execution_scope:scope,brief:'Synthetic',inputs:[],expected_output:'Result',consumer:'owner-digest'},{mode:'none'},null,'dot');
      const c=store.claim(id,'fixture',undefined,'dot');
      claims[id]=c.claim_id;
      if(usage) store.recordWorkerUsage(id,c.claim_id,parseWorkerUsage(usage));
      store.finish(id,c.claim_id,'completed','fixture','report','local-principal',null,'dot');
      if(accept) store.decide(id,'accepted');
    };
    job('plain',null,{accept:true});
    assert.equal(Object.hasOwn(store.trackRecord('dot','implementation'),'cost_per_accepted'),false,'no reported usage keeps the old shape');
    assert.equal(Object.hasOwn(store.workerRunsFor('plain'),'worker_usage'),false);
    job('a1',{model:'model-a',input_tokens:1000,output_tokens:200,cost_usd:0.5,wall_ms:60000},{accept:true});
    // Not accepted: its spend still counts toward the accepted results.
    job('a2',{model:'model-a',input_tokens:3000,output_tokens:800,cost_usd:1.5,wall_ms:120000});
    job('b1',{model:'model-b',output_tokens:100},{accept:true});
    // Another kind of work keeps its own record.
    job('review',{model:'model-z',cost_usd:9},{accept:true,scope:'read-only'});
    const record=store.trackRecord('dot','implementation');
    assert.deepEqual(record.cost_per_accepted,{source:'worker_reported',finished:4,reported:3,accepted_reported:2,
      totals:{tokens:5000,cost_usd:2,wall_ms:180000},
      per_accepted:{tokens:5000,cost_usd:2,wall_ms:180000},
      coverage:Object.fromEntries(Object.entries({tokens:'tokens',cost_usd:'cost (USD)',wall_ms:'wall time (ms)'}).map(([key,label])=>[key,{
        per_accepted_label:'Reported '+label+' across eligible finished results per accepted result reporting that metric',
        reported:2,finished:4,accepted_reported:1,accepted_finished:3,incomplete_excluded:2,
        accepted_incomplete_excluded:2,outliers_excluded:0,accepted_outliers_excluded:0,state:'partial'}])),
      models:{'model-a':2,'model-b':1},other_model_reports:0});
    assert.deepEqual(projectAdmission({track_record:record}).track_record.cost_per_accepted,record.cost_per_accepted);
    const view=store.workerRunsFor('a1').worker_usage;
    assert.deepEqual(view,{model:'model-a',input_tokens:1000,output_tokens:200,cost_usd:0.5,wall_ms:60000,created_at:view.created_at,source:'worker_reported'});
    // A report is final: a later usage call for the same claim changes nothing.
    store.recordWorkerUsage('a1',claims.a1,parseWorkerUsage({cost_usd:100}));
    assert.equal(store.trackRecord('dot','implementation').cost_per_accepted.totals.cost_usd,2);
    for (const model of ['constructor','toString','__proto__','unique-a','unique-b','unique-c']) job(`named-${model}`,{model});
    const projected=projectAdmission({track_record:store.trackRecord('dot','implementation')}).track_record.cost_per_accepted;
    assert.equal(projected.models.constructor,1);
    assert.equal(projected.models.toString,1);
    assert.equal(Object.getOwnPropertyDescriptor(projected.models,'__proto__').value,1);
    assert.equal(Object.keys(projected.models).length,5);
    assert.equal(projected.other_model_reports,3);
    job('reported-extreme-figure',{input_tokens:500_000_000,output_tokens:10,cost_usd:5000,wall_ms:7*3600_000},{accept:true});
    const flagged=projectAdmission({track_record:store.trackRecord('dot','implementation')}).track_record.cost_per_accepted;
    for(const measure of ['tokens','cost_usd','wall_ms']){
      assert.equal(flagged.coverage[measure].outliers_excluded,1);
      assert.equal(flagged.coverage[measure].state,'outliers_excluded');
      assert.equal(flagged.coverage[measure].accepted_reported,1);
      assert.equal(flagged.coverage[measure].accepted_finished,4);
      assert.equal(flagged.coverage[measure].incomplete_excluded,8);
      assert.equal(flagged.coverage[measure].accepted_incomplete_excluded,2);
      assert.equal(flagged.coverage[measure].accepted_outliers_excluded,1);
    }
    assert.deepEqual(flagged.totals,{tokens:5000,cost_usd:2,wall_ms:180000});
    assert.deepEqual(flagged.per_accepted,{tokens:5000,cost_usd:2,wall_ms:180000});
    assert.equal(store.workerRunsFor('reported-extreme-figure').worker_usage.cost_usd,5000);
  } finally {store.db.close();}
});
