import assert from 'node:assert/strict';
import {test} from 'node:test';
import {t3ClientStatus,verifyT3Client} from './t3.mjs';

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
    assert.deepEqual(t3ClientStatus(),{path:process.execPath,probe:'not_probed'});
    const seen=[];
    assert.equal(await verifyT3Client(process.execPath,async(file,args)=>{
      assert.equal(file,process.execPath); seen.push(args);
      return args[0]==='--version'?'0.3.0\n':'{"ok":true,"data":{"path":"/fixture/config.json"}}\n';
    }),process.execPath);
    assert.deepEqual(seen,[['--version'],['--json','config','path']]);
    process.env.DALAN_T3CODE_BIN='relative-fake';
    assert.deepEqual(t3ClientStatus(),{path:null,probe:'invalid_config'});
  } finally {
    if(previous===undefined)delete process.env.DALAN_T3CODE_BIN;
    else process.env.DALAN_T3CODE_BIN=previous;
  }
});
