import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import * as envOptions from './env.mjs';
import * as disk from './disk-floor.mjs';
import { createT3Destination } from './destinations/t3.mjs';
import { t3Bin, t3CliPath } from './t3.mjs';

test('disk threshold distinguishes absent/invalid values, positive decimal bytes, and explicit fixture zero',()=>{
  const floor = values => disk.workspaceDiskFloor(values,{warn:()=>{}});
  assert.equal(floor({}),disk.MIN_FREE_BYTES_DEFAULT);
  for (const raw of ['','  ','-1','Infinity','1e2','1.5','9007199254740992','0'])
    assert.equal(floor({NODE_ENV:'production',DALAN_MIN_FREE_BYTES:raw}),disk.MIN_FREE_BYTES_DEFAULT,raw);
  assert.equal(floor({DALAN_MIN_FREE_BYTES:'1073741824'}),1073741824);
  assert.equal(floor({DALAN_MIN_FREE_BYTES:'0'}),0);
});

test('fixture env requires an in-process capability, not an environment label or a clock filename',()=>{
  const real={NODE_ENV:'production',DALAN_TEST_REQUESTER_ROUTE:'fixture',DALAN_CRASH_AT:'fixture',
    CONFORMANCE_CLOCK_FILE:'/fixture/absent',DALAN_ALLOW_PRIVATE_WEBHOOKS:'1'};
  const fixture={...real,NODE_ENV:'test'};
  for (const name of ['DALAN_TEST_REQUESTER_ROUTE','DALAN_CRASH_AT','DALAN_ALLOW_PRIVATE_WEBHOOKS']) {
    assert.equal(envOptions.readFixtureEnv(name,real),undefined);
    assert.equal(envOptions.readFixtureEnv(name,fixture),real[name]);
  }
  assert.equal(envOptions.fixtureClockOptions(fixture),undefined,'a path string is not the loaded clock');
  const child=spawnSync(process.execPath,['--input-type=module','-e',`
    import {readFixtureEnv,fixtureClockOptions} from './src/env.mjs';
    if (readFixtureEnv('DALAN_TEST_REQUESTER_ROUTE')!==undefined||fixtureClockOptions()!==undefined) process.exitCode=1;
  `],{env:{...process.env,NODE_OPTIONS:'',...fixture},encoding:'utf8'});
  assert.equal(child.status,0,child.stderr);
});

test('production dry-run is held and cannot use a configured fixture executable',async()=>{
  const env={NODE_ENV:'production',DALAN_T3_DRY_RUN:'1',DALAN_T3CODE_BIN:process.execPath};
  const id='fixture-env-request', item={id:'evt_fixture',kind:'t3',request_id:id};
  const row={request_id:id,thread_id:'fixture_thread',environment_id:'fixture_env',target_worker:'dot',
    delivery_mode:'t3:fixture_thread',status:'finished',report:{outcome:'completed',summary:'fixture'}};
  const trusted=state=>createT3Destination({env:{...env,NODE_ENV:state},quiet:()=>null,
    store:{get:()=>row,paused:()=>false,deliveryAttemptIsCurrent:()=>true},
    inspectThread:async()=>({state:'active'}),
    callT3:async()=>assert.fail('fixture must not dispatch'),
    w2Wake:{claimThread:()=>assert.fail('fixture simulation must not claim real acceptance')},
  });
  const held=await trusted('production').send(item,{started:{attempts:0,attempt_id:'fixture_attempt'}});
  assert.equal(held.state,'suppressed');
  assert.equal(held.sendStarted,false);
  assert.equal((await trusted('test').send(item,{started:{attempts:0,attempt_id:'fixture_attempt'}})).state,'delivered');
  assert.throws(()=>t3Bin(env),{code:'DALAN_T3_FIXTURE_ONLY'});
  assert.equal(t3Bin({...env,NODE_ENV:'test'}),process.execPath);
  assert.equal(t3Bin({NODE_ENV:'production'}),t3CliPath);
});

// Credentials in this synthetic URL force rejection before any DNS lookup or network use.
test('a private webhook fixture flag alone does not bypass the protocol check',()=>{
  const script=`
    import {sendWebhook} from './src/webhooks.mjs';
    const result=await sendWebhook('http://fixture@fixture.invalid',null,null,null,null)
      .then(()=>null,error=>error.message);
    if(result!=='HTTPS required')process.exitCode=1;
  `;
  for(const env of [{NODE_ENV:'production',NODE_OPTIONS:process.env.NODE_OPTIONS},
    {NODE_ENV:'test',NODE_OPTIONS:''}]) {
    const result=spawnSync(process.execPath,['--input-type=module','-e',script],{
      env:{...process.env,...env,DALAN_ALLOW_PRIVATE_WEBHOOKS:'1'},encoding:'utf8',
    });
    assert.equal(result.status,0,result.stderr);
  }
});
