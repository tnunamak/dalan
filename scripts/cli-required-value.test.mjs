import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {metaFields,normalizeMeta} from '../src/objectives.mjs';
import { parsedCommandOptions } from '../src/cli-options.mjs';

test('a required submit value cannot consume the preview switch', () => {
  for (const option of ['--objective-key','--timeout','--file','--brief','--producer-thread']) {
    const parsed=parsedCommandOptions('submit',[option,'--dry-run','--json']);
    assert.equal(parsed.has('--dry-run'),true);
    assert.equal(parsed.has('--json'),true);
    assert.throws(()=>parsed.assertRequiredValues(),{local_code:'missing_option_value',option});
  }
});

test('a required option at the end produces a typed local usage error', () => {
  const parsed=parsedCommandOptions('submit',['--brief']);
  assert.throws(()=>parsed.assertRequiredValues(),{local_code:'missing_option_value',option:'--brief'});
});

test('well-formed preview, submission and flag-looking values keep their modes', () => {
  for (const [argv,preview] of [
    [['--objective-key=--worker-push','--dry-run'],true],
    [['--objective-key','fixture','--json'],false],
    [['--objective-key','-1','--dry-run'],true],
    [['--objective-key','fixture','--dry-run','--json'],true],
  ]) {
    const parsed=parsedCommandOptions('submit',argv);
    assert.doesNotThrow(()=>parsed.assertRequiredValues?.());
    assert.equal(parsed.has('--dry-run'),preview);
    if(!argv[0].includes('=')) assert.equal(parsed.value(argv[0]),argv[1]);
    else assert.equal(parsed.value('--objective-key'),'--worker-push');
  }
  const wake=parsedCommandOptions('wake',['w24','record','installation','--evidence=--clarify','--json']);
  assert.doesNotThrow(()=>wake.assertRequiredValues?.());
  assert.equal(wake.value('--evidence'),'--clarify');
  assert.equal(wake.has('--clarify'),false);
});


test('recognized options never become implicit values across command families', () => {
  for(const [command,argv,option,next] of [
    ['submit',['--objective-key','--worker-push'],'--objective-key','--worker-push'],
    ['submit',['--objective-key','--timeout=3'],'--objective-key','--timeout'],
    ['wake',['on','--harness','--clarify'],'--harness','--clarify'],
    ['inbox',['--consumer','--all'],'--consumer','--all'],
    ['approve',['fixture-job','--revision','--decline'],'--revision','--decline'],
    ['wait',['fixture-job','--timeout','--drained'],'--timeout','--drained'],
    ['tell',['--worker','--work','fixture-job'],'--worker','--work'],
    ['untell',['--worker','--json'],'--worker','--json'],
    ['decide',['fixture-job','accepted','--note','--actor-kind','fixture'],'--note','--actor-kind'],
  ]) {
    const parsed=parsedCommandOptions(command,argv);
    assert.equal(parsed.has(next),true);
    assert.throws(()=>parsed.assertRequiredValues(),{local_code:'missing_option_value',option});
  }
});

test('explicit submit timeouts are checked before either dispatch mode', () => {
  const accepted=[];
  const choose=argv=>{
    const parsed=parsedCommandOptions('submit',argv);
    parsed.assertRequiredValues();
    accepted.push(parsed.has('--dry-run')?'preview':parsed.has('--wait')?'wait':'submit');
  };
  for (const timeout of ['bogus','0','3601','-1','2.5','1e2','']) {
    assert.throws(()=>choose(['--timeout',timeout]),{local_code:'invalid_timeout',option:'--timeout'});
    assert.throws(()=>choose(['--timeout',timeout,'--wait']),{local_code:'invalid_timeout',option:'--timeout'});
  }
  assert.deepEqual(accepted,[]);
  choose(['--timeout','1']);
  choose(['--timeout=3600','--wait']);
  choose(['--timeout','42','--dry-run']);
  assert.deepEqual(accepted,['submit','wait','preview']);
  assert.doesNotThrow(()=>parsedCommandOptions('wait',['--drained','--timeout','86400']).assertRequiredValues());
  assert.throws(()=>parsedCommandOptions('wait',['--timeout','86400']).assertRequiredValues(),{local_code:'invalid_timeout'});
});

test('opaque submit metadata preserves only explicit switch-looking values through to the fake request sink',()=>{
  const source=readFileSync(new URL('../bin/dot-worker.mjs',import.meta.url),'utf8');
  const fragment=(start,end)=>{
    const a=source.indexOf(start),b=source.indexOf(end,a);
    assert(a>=0&&b>a);
    return source.slice(a,b);
  };
  const worker=fragment("      if(parsedArgs.has('--worker')", '\n');
  const metadata=fragment("      for(const flag of ['--objective-key'",'      // --revises');
  const outgoing=fragment('      const meta=Object.fromEntries(metaFields.map', '\n');
  const observed=[];
  const run=argv=>{
    const parsedArgs=parsedCommandOptions('submit',argv);
    parsedArgs.assertRequiredValues();
    const option=flag=>parsedArgs.value(flag);
    return runInNewContext([worker,metadata,outgoing,"sink({meta,preview:parsedArgs.has('--dry-run'),push:parsedArgs.has('--worker-push')})"].join('\n'),
      {parsedArgs,option,worker:option('--worker'),normalizeMeta,metaFields,savedMeta:()=>({}),
        sink:payload=>observed.push(JSON.parse(JSON.stringify(payload)))});
  };
  for(const args of [
    ['--objective-key','--dry-run'],['--revision','--worker-push'],['--revision','--unrecognized'],
    ['--objective-key','--unrecognized','--objective-key=--dry-run'],
    ['--objective-key='],['--revision='],['--revision=--'+'x'.repeat(511)],
    ['--task-kind=--worker-push'],['--source=--json'],['--source=fixture'],['--worker=--json'],
  ]) assert.throws(()=>run(args),undefined,args.join(' '));
  assert.deepEqual(observed,[]);
  run(['--objective-key=--dry-run','--revision=--worker-push','--source=agent','--json']);
  run(['--objective-key=--unrecognized','--revision','fixture','--dry-run']);
  assert.deepEqual(observed,[
    {meta:{objective_key:'--dry-run',revision:'--worker-push',task_kind:null,source:'agent'},preview:false,push:false},
    {meta:{objective_key:'--unrecognized',revision:'fixture',task_kind:null,source:'agent'},preview:true,push:false},
  ]);
});
