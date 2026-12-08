import assert from 'node:assert/strict';
import {fork} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {Store} from '../src/store.mjs';

// This is a synthetic fixture for the existing stores, not host-supervisor
// qualification. The disposable child attests its own test step.
if(process.argv[2]==='--fixture-child') {
  process.on('message',op=>{
    if(op==='stop') process.exit(0);
    if(op==='step') process.send({kind:'check-active'});
  });
} else test('a current child step can preserve the grant, but a dead or superseded child cannot',async()=>{
  const root=await mkdtemp(join(tmpdir(),'dalan-check-child-'));
  let now=Date.parse('2026-12-05T22:00:00Z');
  const store=new Store(join(root,'check.db'),{now:()=>now,limits:{leaseMs:100},resumeIdleMs:0});
  const id='req_fixture_child',subject='local-principal';
  const child=fork(new URL(import.meta.url),['--fixture-child'],{stdio:['ignore','ignore','ignore','ipc']});
  const exited=once(child,'exit');
  try {
    store.submit({schema_version:1,request_id:id,brief:'Run synthetic child test',inputs:[],expected_output:'Test result',execution_scope:'read-only'},
      {mode:'none'},null,'fixture-owner');
    const original=store.claim(id,'original',subject,6);
    const originalDeadline=Date.parse(store.get(id).claim.lease_expires_at);
    // Bind progress to one actual child response and the exact original grant.
    now+=75;
    const step=once(child,'message');
    child.send('step');
    assert.deepEqual((await step)[0],{kind:'check-active'});
    store.progress(id,original.claim_id,'Fixture child observed in an active check step.',subject);
    const extended=Date.parse(store.get(id).claim.lease_expires_at);
    assert.ok(extended>originalDeadline);
    now=originalDeadline+1;
    assert.equal(store.assertClaim(id,original.claim_id,subject,'dot').epoch,original.epoch);
    child.send('stop');
    await exited;
    // There is deliberately no callback after the child exits.
    now=extended;
    assert.throws(()=>store.progress(id,original.claim_id,'Late fixture step',subject),/lease_expired/);
    const successor=store.claim(id,'successor',subject,6);
    assert.equal(successor.epoch,original.epoch+1);
    const successorDeadline=store.get(id).claim.lease_expires_at;
    assert.throws(()=>store.progress(id,original.claim_id,'Old child cannot renew the successor',subject),/claim/);
    assert.equal(store.get(id).claim.lease_expires_at,successorDeadline);
  } finally {
    if(child.exitCode===null&&child.signalCode===null) child.kill('SIGKILL');
    await exited;
    store.db.close();
    await rm(root,{recursive:true,force:true});
  }
});
