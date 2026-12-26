import assert from 'node:assert/strict';
import test from 'node:test';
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
    [['--objective-key=--queue-anyway','--dry-run'],true],
    [['--objective-key','fixture','--json'],false],
    [['--objective-key','-1','--dry-run'],true],
    [['--objective-key','fixture','--dry-run','--json'],true],
  ]) {
    const parsed=parsedCommandOptions('submit',argv);
    assert.doesNotThrow(()=>parsed.assertRequiredValues?.());
    assert.equal(parsed.has('--dry-run'),preview);
    if(!argv[0].includes('=')) assert.equal(parsed.value(argv[0]),argv[1]);
    else assert.equal(parsed.value('--objective-key'),'--queue-anyway');
  }
  const wake=parsedCommandOptions('wake',['w24','record','installation','--evidence=--clarify','--json']);
  assert.doesNotThrow(()=>wake.assertRequiredValues?.());
  assert.equal(wake.value('--evidence'),'--clarify');
  assert.equal(wake.has('--clarify'),false);
});


test('recognized options never become implicit values across command families', () => {
  for(const [command,argv,option,next] of [
    ['submit',['--objective-key','--queue-anyway'],'--objective-key','--queue-anyway'],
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
