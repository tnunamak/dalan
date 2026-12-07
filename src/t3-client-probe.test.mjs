import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createT3ClientMonitor,t3ClientStatus,verifyT3Client} from './t3.mjs';

test('startup logging is not a command-line version and does not reach the JSON probe',async()=>{
  const calls=[];
  const file='/fixture/desktop-launcher';
  await assert.rejects(verifyT3Client(file,async(_file,args)=>{
    calls.push(args); return 'desktop startup logging';
  }),error=>error.code==='t3_client_not_cli'&&error.message.includes(file)&&error.message.includes('DALAN_T3CODE_BIN'));
  assert.deepEqual(calls,[['--version']]);
});

test('a version alone is insufficient; the JSON response must use the CLI envelope',async()=>{
  await assert.rejects(verifyT3Client('/fixture/pretender',async(_file,args)=>args[0]==='--version'?'1.2.3':'{"message":"startup"}'),
    error=>error.code==='t3_client_not_cli');
});

test('an explicit executable is resolved, and a fake CLI answers both probes',async()=>{
  const previous=process.env.DALAN_T3CODE_BIN;
  try {
    process.env.DALAN_T3CODE_BIN=process.execPath;
    assert.deepEqual(t3ClientStatus(),{path:process.execPath,probe:'not_probed',version:null,probed_at:null});
    const seen=[];
    assert.equal(await verifyT3Client(process.execPath,async(file,args)=>{
      assert.equal(file,process.execPath); seen.push(args);
      return args[0]==='--version'?'0.3.0\n':'{"ok":true,"data":{"path":"/fixture/config.json"}}\n';
    }),process.execPath);
    assert.deepEqual(seen,[['--version'],['--json','config','path']]);
    process.env.DALAN_T3CODE_BIN='relative-fake';
    assert.deepEqual(t3ClientStatus(),{path:null,probe:'invalid_config',version:null,probed_at:null});
  } finally {
    if(previous===undefined)delete process.env.DALAN_T3CODE_BIN;
    else process.env.DALAN_T3CODE_BIN=previous;
  }
});

test('a client failure clears only on a fresh successful fake probe',async()=>{
  let broken=false,calls=0,when=0;
  const file='/fixture/t3code';
  const monitor=createT3ClientMonitor({
    resolve:()=>({path:file,missing:'not_found',configured:file}),
    clock:()=>new Date(++when*1000).toISOString(),
    isFixture:()=>false,
    inspect:async(path)=>{
      assert.equal(path,file); calls++;
      if(broken)throw Object.assign(new Error('fixture fails'),{code:'t3_client_not_cli'});
      return '1.2.3';
    }
  });
  assert.equal(await monitor.ensure(),file);
  assert.deepEqual(monitor.status(),{path:file,probe:'verified',version:'1.2.3',probed_at:'1970-01-01T00:00:01.000Z'});
  assert.equal(await monitor.ensure(),file);
  assert.equal(calls,1,'ordinary calls share the successful probe');
  broken=true;
  const [failure,other]=await Promise.all([monitor.refresh(),monitor.refresh()]);
  assert.deepEqual(failure,{path:file,probe:'not_cli',version:null,probed_at:'1970-01-01T00:00:02.000Z'});
  assert.deepEqual(other,failure);
  assert.equal(calls,2,'overlapping refreshes share a single probe');
  await assert.rejects(monitor.ensure(),{code:'t3_client_not_cli'});
  broken=false;
  assert.equal((await monitor.refresh()).probe,'verified');
  assert.equal(await monitor.ensure(),file);
  assert.equal(calls,3,'recovery came from a new probe, not a cached success');
});
