import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { wakeCommand } from './wake-cli.mjs';
import { isDiskFull, plainDiskFull } from './disk-full.mjs';

const cli = fs.readFileSync(new URL('../bin/dot-worker.mjs', import.meta.url), 'utf8');
const slice = (from, to) => {
  const start = cli.indexOf(from), end = cli.indexOf(to, start + from.length);
  assert.ok(start >= 0 && end > start, 'the exact CLI section must be present');
  return cli.slice(start, end);
};

async function interceptedWake(args, expectedRoute, response) {
  const logs = [], process = {};
  // Exercise the installed CLI's actual terminal error path with an injected command and output sink.
  const invoke = new Function('main', 'json', 'console', 'process', 'VERDICT_EXIT', 'humanError', 'isDiskFull', 'plainDiskFull',
    `return ${cli.slice(cli.indexOf('main().catch('))}`);
  await invoke(() => wakeCommand(args,{
    request:async (route,method) => {
      assert.equal(route, '/w2/wake/' + expectedRoute);
      assert.equal(method, 'POST');
      return response;
    },
  }), true, {error:text => logs.push(JSON.parse(text))}, process, {}, () => assert.fail('expected JSON'), isDiskFull, plainDiskFull);
  return { status:process.exitCode??0, errors:logs };
}

test('explicit wake pair fails with a stable code on HTTP-success refusal or unknown reason', async () => {
  const refused = await interceptedWake(['pair','--json'],'pair',{ok:false,reason:'isolation_not_a_separate_account'});
  assert.equal(refused.status,1);
  assert.equal(refused.errors[0].code,'isolation_not_a_separate_account');
  const invalid = await interceptedWake(['pair'],'pair',{ok:false,reason:'Unstructured runner failure\nnot a code'});
  assert.equal(invalid.status,1);
  assert.equal(invalid.errors[0].code,'bridge_refused');
  assert.doesNotMatch(invalid.errors[0].error,/Unstructured runner/);
  assert.equal((await interceptedWake(['pair'],'pair',{ok:true,installation_id:'paired'})).status,0);
});

test('explicit wake policy fails with the typed bridge validation reason', async () => {
  for (const [flags, reason] of [
    [['--quiet','25:00-26:00'], 'invalid_quiet_interval'],
    [['--presence-required'], 'invalid_presence_rule'],
    [['--zone','Not/A_Zone'], 'invalid_time_zone'],
    [['--max-per-chain','1'], 'invalid_cap'],
  ]) {
    const refused = await interceptedWake(['policy', ...flags],'policy',{ok:false,reason});
    assert.equal(refused.status,1,reason);
    assert.equal(refused.errors[0].code,reason);
  }
  assert.equal((await interceptedWake(['policy','--zone','UTC'],'policy',{ok:true,generation:1})).status,0);
});

test('wake presence-hook refusal and already-depaired are successful no-ops', async () => {
  const call = (args,response) => wakeCommand(args,{request:async () => response});
  assert.deepEqual(await call(['present'],{ok:false,reason:'not_present'}),{ok:false,reason:'not_present'});
  assert.deepEqual(await call(['depair'],{ok:true,already:true}),{ok:true,already:true});
});

async function interceptedMaterialize(flags,fake,{json=true}={}) {
  const process = {cwd:() => '/fixture'};
  const body = slice("    case 'materialize': {","    case 'wake': {");
  const run = new Function('args','sinks','process','json',`return (async () => {
    const { readMaterializeGrant, defaultPath, receipt, materialize, request, publicationLedgerOver, path,
      newOperationNote, publicationReasonHelp, REFUSED_BEFORE_WRITE } = sinks;
    const home='/fixture'; let result, plainOutput=false;
    switch('materialize') { ${body} }
    return { result, plainOutput, status:process.exitCode??0 };
  })()`);
  return run(['req_test',...flags],{
    readMaterializeGrant:() => {},
    defaultPath:() => '/fixture/grant',
    receipt:() => ({token:'fixture'}),
    materialize:async ({dryRun}) => { assert.equal(dryRun,flags.includes('--dry-run')); return structuredClone(fake); },
    request:async (_route,method) => {assert.equal(method,'GET'); return {};},
    publicationLedgerOver:() => ({}),
    path,
    newOperationNote:() => null,
    publicationReasonHelp:() => '',
    REFUSED_BEFORE_WRITE:'refused_before_write',
  },process,json);
}

test('materialize reports typed refusal and exits nonzero only for the real attempt', async () => {
  const refused = {repo:'owner/repo',base_sha:'base',files:[],published:false,
    decision:{push:false,reason:'report_not_completed'},outcome:'refused_before_write',refusal:'report_not_completed'};
  const real = await interceptedMaterialize([],refused);
  assert.equal(real.status,1);
  assert.equal(real.result.outcome,'refused_before_write');
  assert.equal(real.result.refusal,'report_not_completed');
  const human = await interceptedMaterialize([],refused,{json:false});
  assert.equal(human.status,1);
  assert.match(human.result,/Not published: report_not_completed/);
  const preview = await interceptedMaterialize(['--dry-run'],refused,{json:false});
  assert.equal(preview.status,0);
  assert.match(preview.result,/Dry run only/);
  const reused = await interceptedMaterialize([],{repo:'owner/repo',base_sha:'base',files:[],branch:'dalan/example',published:true,reused:true,
    decision:{push:true,reason:'standing_grant'}});
  assert.equal(reused.status,0);
  assert.equal(reused.result.branch,'dalan/example');
});
