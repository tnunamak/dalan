import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import * as disk from '../src/disk-floor.mjs';
import {buildDoctorLayers} from '../src/doctor-layers.mjs';

const source=file=>fs.readFileSync(new URL(file,import.meta.url),'utf8');
const readModule=()=>import('../src/numeric-settings.mjs').catch(error=>{
  if(error.code!=='ERR_MODULE_NOT_FOUND')throw error;
  return {}; // Exact before-image: these helpers do not exist yet.
});
function fragment(text,start,end) {
  const begin=text.indexOf(start), finish=text.indexOf(end,begin+start.length);
  assert(begin>=0&&finish>begin);
  return text.slice(begin,finish);
}
test('submit validates the supplied timeout before the first effect, including without wait',async()=>{
  const cli=source('../bin/dot-worker.mjs'), numeric=await readModule();
  const parse=fragment(cli,'function refuseUnknownOptions(','// Whether a bridge listens');
  const prelude=fragment(cli,"    case 'submit': {\n",'      let activeW2=null;').split('\n').slice(1).join('\n');
  const lists=cli.match(/^const SUBMIT_FLAGS=.*\nconst SUBMIT_VALUES=.*$/m)?.[0];
  assert(lists);
  let calls=0;
  const run=args=>vm.runInNewContext(`${lists}\n${parse}\n${prelude}\nnext(typeof submitTimeout==='undefined'?null:submitTimeout)`,
    {args,parseSubmitTimeout:numeric.parseSubmitTimeout,next:value=>{calls++;return value;}});
  for(const args of [['--timeout'],['--timeout','--dry-run'],['--timeout','0'],['--timeout','3601'],['--timeout','Infinity'],
    ['--wait','--timeout','1.1'],['--timeout',' 1'],['--timeout','1\n'],['--timeout','9007199254740993']])
    assert.throws(()=>run(args),{local_code:'invalid_submit_timeout'});
  assert.equal(calls,0);
  assert.equal(run(['--wait','--timeout','3600']),3600);
  assert.equal(run(['--timeout','1']),1);
  assert.equal(run([]),null);
  assert.equal(calls,3);
});
test('an invalid disk floor cannot enter pressure maintenance and doctor does not substitute a different value',async()=>{
  const workspace=source('../src/workspace.mjs');
  const selector=workspace.match(/^const minFreeBytes=.*$/m)?.[0];assert(selector);
  const room=fragment(workspace,'  async makeRoom(', '  // One terminal row');
  let freeChecks=0, cleanup=0;
  const run=(value,existing=false)=>vm.runInNewContext(`${selector}\n({${room}}).makeRoom.call(fake,'fixture')`,{
    ...disk,readEnv:()=>value,fake:{store:{db:{prepare:()=>({get:()=>existing ? {present:1} : undefined})}},
      freeBytes:async()=>{freeChecks++;return 10;},cleanupExpired:async()=>{cleanup++;}},
  });
  // Existing workspace readers pass through makeRoom but need no disk-pressure decision.
  // An invalid floor does not block those reads or trigger storage inspection or cleanup.
  await run('Infinity',true);
  assert.equal(freeChecks,0);assert.equal(cleanup,0);
  for(const bad of ['Infinity','NaN','-1','0.1','',' 1 ','9007199254740993']) {
    await assert.rejects(run(bad),{code:'invalid_disk_floor'});
  }
  assert.equal(freeChecks,0);assert.equal(cleanup,0);
  await run('0');assert.equal(cleanup,0);
  await run('11');assert.equal(cleanup,1);
  assert.equal(disk.diskFloorBytes(undefined),disk.MIN_FREE_BYTES_DEFAULT);
  assert.equal(disk.diskFloorBytes('0'),0);
  const sweep=fragment(workspace,'  async sweepExpired(log) {','    const now=');
  let reachedMaintenance=false;
  await assert.rejects(vm.runInNewContext(`${selector}\n({${sweep} next(); }}).sweepExpired()`,
    {...disk,readEnv:()=> 'Infinity',next:()=>{reachedMaintenance=true;}}),{code:'invalid_disk_floor'});
  assert.equal(reachedMaintenance,false);
  assert.match(source('../bin/dot-worker.mjs'),/diskFloor=diskFloorBytes\(readEnv\('DALAN_MIN_FREE_BYTES'\)\)/);

  const f=buildDoctorLayers({homeSelected:true,running:true,snapshot:{},diskFree:1,diskFloor:null});
  const home=f.layers.find(x=>x.name==='home_platform_service');
  assert(home?.findings.some(x=>x.reason==='invalid_disk_floor'));
  assert(!home?.findings.some(x=>x.id==='disk_low'));
});
test('timer setup preserves documented off/small/default values and rejects Node timer overflows',async()=>{
  const numeric=await readModule(), server=source('../src/server.mjs'), workspace=source('../src/workspace.mjs');
  const loop=server.match(/^const loopbackProbeMs=.*$/m)?.[0];assert(loop);
  const held=server.match(/^const heldRecheckMs=.*$/m)?.[0]??'const heldRecheckMs=Number(readEnv(\'DALAN_T3_HELD_RECHECK_MS\'))||15000;';
  const finish=workspace.match(/^const CHECK_BEFORE_FINISH=.*$/m)?.[0];assert(finish);
  const run=(line,name,value)=>vm.runInNewContext(`${line}\n${name}`,
    {...numeric,readEnv:()=>value,process:{env:{DALAN_FINISH_CHECK_WAIT_MS:value}}});
  for(const [line,name,absent,zero,minimum] of [[loop,'loopbackProbeMs',30000,0,1000],
    [held,'heldRecheckMs',15000,15000,10],[finish,'CHECK_BEFORE_FINISH_WAIT_MS',330000,330000,1]]) {
    for(const value of ['-1','0.1','2147483648','Infinity','NaN',''])
      assert.throws(()=>run(line,name,value),{code:'invalid_interval_setting'});
    assert.equal(run(line,name,undefined),absent);
    assert.equal(run(line,name,'0'),zero);
    assert.equal(run(line,name,String(minimum)),minimum);
    assert.equal(run(line,name,'2147483647'),2147483647);
  }
  assert.throws(()=>run(loop,'loopbackProbeMs','999'),{code:'invalid_interval_setting'});
  assert.match(server,/setInterval\(releaseHeldWakes,heldRecheckMs\)/);
});
