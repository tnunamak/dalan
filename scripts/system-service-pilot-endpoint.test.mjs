// Copyright The Dalan Contributors
// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {once} from 'node:events';
import {accessSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {decideAdmission,listenPilot,requestPilot} from './system-service-pilot-endpoint.mjs';

const who=process.getuid?.()??0;
const owner={identity:'fixture-enrolled',role:'owner',epoch:2,grant:'owner-grant',serverUid:who};
const policy={identity:'fixture-enrolled',epoch:2,grants:{owner:{uid:who,id:'owner-grant'},t3:{uid:who,id:'t3-grant'}}};
test('pilot decision binds exact role, UID result, identity, epoch and grant',()=>{
  const check=(request,peer,role='owner')=>decideAdmission(role,request,policy,peer);
  assert.deepEqual(check(owner,'match'),{ok:true});
  assert.deepEqual(check({...owner,role:'t3',grant:'t3-grant'},'match','t3'),{ok:true});
  assert.equal(check(owner,'wrong').reason,'peer_uid_mismatch');
  assert.equal(check(owner,'unreadable').reason,'peer_credentials_unreadable');
  assert.equal(check(owner,'match','t3').reason,'wrong_role_socket');
  assert.equal(check({...owner,identity:'other'},'match').reason,'enrolled_identity_mismatch');
  assert.equal(check({...owner,epoch:1},'match').reason,'stale_selection_epoch');
  assert.equal(check({...owner,grant:'t3-grant'},'match').reason,'role_grant_mismatch');
});
const unix=process.platform!=='win32';
test('pilot client never falls back and rejects an epoch change during the connection',{skip:!unix},async t=>{
  const dir=mkdtempSync(join(tmpdir(),'dalan-pilot-')),path=join(dir,'owner.sock');
  let current=policy;
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const none=await requestPilot({path:join(dir,'missing.sock'),...owner});
  assert.equal(none.reason,'pinned_endpoint_unavailable');
  const server=listenPilot({role:'owner',path,readSelection:()=>current,readPeer:async()=>{
    current={...current,epoch:current.epoch+1};return 'match';
  }});
  t.after(()=>server.close());
  await once(server,'listening');
  assert.equal((await requestPilot({path,...owner},async()=> 'match')).reason,'stale_selection_epoch');
});
let kernel=process.platform==='linux';
try {accessSync('/usr/bin/python3');} catch {kernel=false;}
test('actual Linux peer credentials for the single available UID',{skip:kernel?false:'requires Linux and the Ubuntu Python 3 baseline'},async t=>{
  const dir=mkdtempSync(join(tmpdir(),'dalan-pilot-kernel-')),path=join(dir,'t3.sock');
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const server=listenPilot({role:'t3',path,readSelection:()=>policy});
  t.after(()=>server.close());
  await once(server,'listening');
  assert.deepEqual(await requestPilot({path,...owner,role:'t3',grant:'t3-grant'}),{ok:true});
});
test('actual Linux peer from a second UID',{skip:'no second independently enrolled fixture UID authorized'},()=>{});
