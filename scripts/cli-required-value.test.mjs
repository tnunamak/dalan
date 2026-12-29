import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { adminSocketPath, ensureAdminSocketDir } from '../src/admin-socket.mjs';
import { parsedCommandOptions, suggestedOption, unknownOptionMessage } from '../src/cli-options.mjs';
import { defaultPath } from '../src/paths.mjs';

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

test('a close misspelling of a first-job option names the right spelling with the form of its value', () => {
  for (const [command,typed,meant] of [
    ['submit','--wroker','--worker NAME'],
    ['submit','--brif','--brief TEXT'],
    ['submit','--wiat','--wait'],
    ['submit','--rpo','--repo OWNER/REPO'],
    ['wait','--timout','--timeout SECONDS'],
    ['submit','--wroker=fixture-worker','--worker=NAME'],
  ]) assert.equal(suggestedOption(command,typed),meant);
  const message=unknownOptionMessage('submit','--wroker=fixture-worker');
  assert.equal(message,'submit: unknown option "--wroker". Did you mean --worker=NAME? See the options with: dalan submit --help');
  assert.doesNotMatch(message,/fixture-worker/);
});

test('a weak, tied or other match keeps the command\'s own help', () => {
  for (const [command,typed] of [
    ['submit','--zzqqx'],        // nothing is close
    ['submit','--wake'],         // two edits from --base and from --wait alike
    ['submit','--revisoin'],     // closest to --revision, which is not a first-job option
    ['wait','--wroker'],         // --worker belongs to submit and tell, not to wait
    ['submit','--wait=1'],       // the name is right: only the value is unexpected
    ['submit','-w'],
  ]) {
    assert.equal(suggestedOption(command,typed),null);
    assert.equal(unknownOptionMessage(command,typed),`${command}: unknown option ${JSON.stringify(typed)}. See the options with: dalan ${command} --help`);
  }
  // Quoted text, a value after "=" and a request ID with one dash are not options, so nothing is offered for them.
  assert.deepEqual(parsedCommandOptions('submit',['--brief','--wroker','--file=--wroker']).unknown,[]);
  assert.deepEqual(parsedCommandOptions('wait',['-fixture-job-0001','--timeout','30']).unknown,[]);
});

test('a bad timeout keeps its bounds and its code and shows a retry in whole seconds', () => {
  for (const [command,argv,max,example] of [
    ['submit',['--timeout','2.5'],3600,3],
    ['submit',['--timeout','bogus'],3600,600],
    ['submit',['--timeout','0'],3600,1],
    ['wait',['fixture-job','--timeout','5000'],3600,3600],
    ['wait',['fixture-job','--drained','--timeout','90000.4'],86400,86400],
  ]) assert.throws(()=>parsedCommandOptions(command,argv).assertRequiredValues(),{local_code:'invalid_timeout',option:'--timeout',
    message:`${command}: --timeout must be a whole number from 1 to ${max} seconds, for example --timeout ${example}`});
});

test('the public CLI names the correction and sends nothing for a rejected first-job option', {timeout:60_000}, async () => {
  const home=await mkdtemp(join(tmpdir(),'dv-'));
  const data=defaultPath(home,'.local/share/dot-bridge');
  const socket=adminSocketPath(data);
  const credential=join(home,'acp-fixture');
  const requests=[];
  // A bridge that records every request: a rejected command must reach none of it, so it neither queues nor waits.
  const server=createServer((req,res)=>{ requests.push(`${req.method} ${req.url}`); res.writeHead(500,{'content-type':'application/json'}); res.end('{"error":"fixture"}'); });
  const env={PATH:process.env.PATH, HOME:home, DALAN_HOME:home, DOT_ACP_SECRET_FILE:credential};
  const cli=(...args)=>promisify(execFile)(process.execPath,['bin/dalan.mjs',...args],{env,timeout:15_000});
  const refused=(args,...patterns)=>assert.rejects(cli(...args),e=>{
    assert.equal(e.code,1);
    for (const pattern of patterns) assert.match(e.stderr,pattern);
    return true;
  });
  try {
    await mkdir(data,{recursive:true,mode:0o700});
    await writeFile(credential,'local fixture, not a real credential',{mode:0o600});
    ensureAdminSocketDir(socket);
    server.listen(socket);
    await once(server,'listening');
    await refused(['submit','--wroker','fixture-worker','--brief','A fixture question.'],/unknown option "--wroker"\. Did you mean --worker NAME\?/);
    await refused(['submit','--wroker=fixture-worker','--brief','A fixture question.'],/unknown option "--wroker"\. Did you mean --worker=NAME\?/);
    await assert.rejects(cli('submit','--wroker=fixture-worker','--brief','A fixture question.'),e=>!/Did you mean[^\n]*fixture-worker/.test(e.stderr));
    await refused(['wait','fixture-job-0001','--timout','30'],/unknown option "--timout"\. Did you mean --timeout SECONDS\?/);
    await refused(['wait','fixture-job-0001','--timeout','2.5'],/--timeout must be a whole number from 1 to 3600 seconds, for example --timeout 3/);
    await refused(['submit','--zzqqx','--brief','A fixture question.'],/unknown option "--zzqqx"\. See the options with: \S+ submit --help/);
    await refused(['submit','--brief','A fixture question.','--worker'],/--worker requires a value\. Use --worker=VALUE for a literal switch/);
    await assert.rejects(cli('submit','--wroker','fixture-worker','--brief','A fixture question.','--json'),e=>{
      const envelope=JSON.parse(e.stderr.trim().split('\n').pop());
      assert.equal(envelope.kind,'local');
      assert.match(envelope.error,/Did you mean --worker NAME\?/);
      return true;
    });
    await assert.rejects(cli('wait','fixture-job-0001','--timeout','2.5','--json'),e=>{
      assert.equal(JSON.parse(e.stderr.trim().split('\n').pop()).code,'invalid_timeout');
      return true;
    });
    const help=await cli('submit','--help');
    assert.match(help.stdout,/--worker NAME/);
    assert.deepEqual(requests,[]);
  } finally {
    server.close();
    await rm(home,{recursive:true,force:true});
  }
});
