import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSettlementClock } from '../src/w4-clock.mjs';

const first='CAFEBABE-0001-4000-8000-AAAAAAAAAAAA';
const second='CAFEBABE-0002-4000-8000-BBBBBBBBBBBB';
const U=2000;
function fixture(t) {
  const home=mkdtempSync(join(tmpdir(),'w4-darwin-boot-'));
  t.after(()=>rmSync(home,{recursive:true,force:true}));
  const file=join(home,'clock.sqlite');
  const time={wall:Date.parse('2026-12-19T00:00:00Z'),mono:10000};
  function open(platform,sysctl) {
    const db=new DatabaseSync(file);
    const tx=action=>{
      db.exec('BEGIN IMMEDIATE');
      try {const result=action();db.exec('COMMIT');return result;}
      catch(error) {db.exec('ROLLBACK');throw error;}
    };
    const store={db,leaseBootId:null,suspendNow:null,wallClockNow:()=>time.wall,monotonicNow:()=>time.mono,
      stamp:()=>new Date(time.wall).toISOString(),transaction:tx};
    const clock=createSettlementClock(store,{uncertaintyMs:U,platform,sysctl});
    return {clock,advance:()=>tx(clock.advanceInTransaction),close:()=>db.close()};
  }
  return {open,time};
}
test('a valid native Darwin boot identity carries W4 across restart; a reboot or an unexplained gap stops it for the steady window',t=>{
  const {open,time}=fixture(t);
  let calls=0;
  const firstRead=(binary,args,options)=>{
    calls++;
    assert.equal(binary,'/usr/sbin/sysctl');
    assert.deepEqual(args,['-n','kern.bootsessionuuid']);
    assert.equal(options.timeout,1000);
    assert.equal(options.maxBuffer,256);
    assert.equal(options.killSignal,'SIGKILL');
    return first+'\n';
  };
  let f=open('darwin',firstRead);
  assert.equal(f.advance().status,'verified');
  f.close();
  time.mono+=3000;time.wall+=3000;
  f=open('darwin',()=>first.toLowerCase()+'\n');
  assert.equal(f.clock.read().status,'verified');
  assert.equal(f.clock.status().clock.step_witness_platform,'unavailable');
  time.wall+=3600000;
  assert.equal(f.advance().status,'unverified');
  time.mono+=120000;time.wall+=120000;
  assert.equal(f.advance().status,'draining','without a suspend witness a steady window ends the stop');
  f.close();
  time.mono=10;
  f=open('darwin',()=>second+'\n');
  assert.equal(f.clock.read().reason,'boot_changed');
  assert.throws(()=>f.clock.assertGrant(null,'cannot grant'),{code:'clock_unverified',reason:'boot_changed'});
  assert.equal(f.clock.attest('fixture').status,'draining');
  f.close();
  assert.equal(calls,1,'read the kernel identity once per bridge open');
});
test('unreadable Darwin boot identity is a typed hold and never becomes a process-local anchor',t=>{
  const {open}=fixture(t);
  for(const sysctl of [
    ()=>{throw Error('native probe unavailable');},
    ()=>'',()=>first+'\n'+second,()=> '00000000-0000-0000-0000-000000000000\n',()=>first+'\n'+' '.repeat(300),()=>first+'\n\n',
  ]) {
    const f=open('darwin',sysctl);
    assert.deepEqual([f.clock.status().clock.state,f.clock.read().reason],['clock_unverified','boot_identity_unavailable']);
    assert.throws(()=>f.clock.assertGrant(null,'cannot grant'),{code:'clock_unverified',reason:'boot_identity_unavailable'});
    assert.equal(f.advance().reason,'boot_identity_unavailable');
    assert.equal(f.clock.hasAnchor(),false);
    assert.throws(()=>f.clock.attest('fixture'),{code:'clock_unverified',reason:'boot_identity_unavailable'});
    f.close();
  }
  let calls=0;
  let current=open('darwin',()=>first);
  assert.equal(current.advance().status,'verified');
  const high=current.clock.status().clock.high_water;
  current.close();
  current=open('darwin',()=>null);
  assert.equal(current.advance().reason,'boot_identity_unavailable');
  assert.equal(current.clock.status().clock.high_water,high);
  assert.equal(current.clock.status().clock.monitor,'clock_monitor_unverified');
  current.close();
  const linux=fixture(t).open('linux',()=>{calls++;throw Error('Darwin probe called on Linux');});
  assert.equal(linux.advance().status,'verified');
  assert.equal(calls,0);
  linux.close();
});
