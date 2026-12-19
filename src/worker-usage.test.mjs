import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Store} from './store.mjs';
import {projectAdmission} from './mcp-stdio.mjs';
import {parseWorkerUsage} from './worker-runs.mjs';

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

test('the track record gives cost per accepted result from worker-reported usage',()=>{
  const store=new Store(':memory:',{now:()=>Date.parse('2030-01-02T00:00:00Z')});
  try {
    const claims={};
    const job=(id,usage,{accept=false,scope='implementation'}={})=>{
      store.submit({schema_version:1,request_id:id,execution_scope:scope,brief:'Synthetic',inputs:[],expected_output:'Result'},{mode:'none'},null,'dot');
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
      totals:{tokens:5100,cost_usd:2,wall_ms:180000},
      per_accepted:{tokens:2550,cost_usd:2,wall_ms:180000},
      models:{'model-a':2,'model-b':1}});
    assert.deepEqual(projectAdmission({track_record:record}).track_record.cost_per_accepted,record.cost_per_accepted);
    const view=store.workerRunsFor('a1').worker_usage;
    assert.deepEqual(view,{model:'model-a',input_tokens:1000,output_tokens:200,cost_usd:0.5,wall_ms:60000,created_at:view.created_at,source:'worker_reported'});
    // A report is final: a later usage call for the same claim changes nothing.
    store.recordWorkerUsage('a1',claims.a1,parseWorkerUsage({cost_usd:100}));
    assert.equal(store.trackRecord('dot','implementation').cost_per_accepted.totals.cost_usd,2);
  } finally {store.db.close();}
});
