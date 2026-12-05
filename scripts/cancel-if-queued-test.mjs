#!/usr/bin/env node
// Store-level proof for the ACP adapter's two bridge needs: atomic cancel-if-queued and a stable HMAC-derived owner token.
import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/store.mjs';
import { parseWorkers } from '../src/workers.mjs';
import { competingWrites } from './store-competing-writers.mjs';

const dir=mkdtempSync(join(tmpdir(),'dalan-bridge-cancel-if-queued-'));
const payload=id=>({schema_version:1,request_id:id,brief:'cancel if queued test',inputs:[],expected_output:'test',execution_scope:'read-only'});
const none={mode:'none'}, meta={source:'agent'};
try {
  const store=new Store(join(dir,'bridge.db'));
  // queued -> cancelled, once; the second call reports the state without changing it
  store.submit(payload('req_ciq_queued'),none,'env','owner',false,null,'normal',meta);
  assert.deepEqual(store.cancelIfQueued('req_ciq_queued'),{request_id:'req_ciq_queued',status:'cancelled',cancelled:true});
  assert.deepEqual(store.cancelIfQueued('req_ciq_queued'),{request_id:'req_ciq_queued',status:'cancelled',cancelled:false});
  assert.equal(store.get('req_ciq_queued').status,'cancelled');
  // claimed -> untouched, keeps running and can still finish
  store.submit(payload('req_ciq_claimed'),none,'env','owner',false,null,'normal',meta);
  const claim=store.claim('req_ciq_claimed','dot');
  assert.deepEqual(store.cancelIfQueued('req_ciq_claimed'),{request_id:'req_ciq_claimed',status:'claimed',cancelled:false});
  assert.equal(store.get('req_ciq_claimed').status,'claimed');
  assert.equal(store.get('req_ciq_claimed').cancelled_at,null);
  store.finish('req_ciq_claimed',claim.claim_id,'completed','done','done');
  // finished -> untouched
  assert.deepEqual(store.cancelIfQueued('req_ciq_claimed'),{request_id:'req_ciq_claimed',status:'finished',cancelled:false});
  assert.throws(()=>store.cancelIfQueued('req_ciq_missing'),/assignment not found/);
  // A separate connection holds an uncommitted claim while a cancel connection competes for the write lock.
  store.submit(payload('req_ciq_race'),none,'env','owner',false,null,'normal',meta);
  const claimWins=await competingWrites(join(dir,'bridge.db'),[
    {method:'claim',args:['req_ciq_race','dot'],holdMs:250},
    {method:'cancelIfQueued',args:['req_ciq_race',{key:'race-claim-first',owner:'owner'}]},
  ],{firstHoldsLock:true});
  assert.ok(claimWins[0].result?.claim_id);
  assert.equal(claimWins[1].result.disposition,'already_accepted');
  assert.equal(claimWins[1].result.offer_at_decision.state,'accepted');
  assert.equal(claimWins[1].result.cancelled,false);
  assert.deepEqual(store.cancelIfQueued('req_ciq_race',{key:'race-claim-first',owner:'owner'}),claimWins[1].result);
  assert.throws(()=>store.cancelIfQueued('req_ciq_race',{key:'race-claim-first',owner:'unrelated'}),/invalid owner capability/);
  assert.equal(store.get('req_ciq_race').cancelled_at,null);
  store.finish('req_ciq_race',claimWins[0].result.claim_id,'completed','done','done');
  // Reverse the lock winner: the claimant must observe committed cancellation and get no authority.
  store.submit(payload('req_ciq_cancel_wins'),none,'env','owner',false,null,'normal',meta);
  const cancelWins=await competingWrites(join(dir,'bridge.db'),[
    {method:'cancelIfQueued',args:['req_ciq_cancel_wins',{key:'race-withdraw-first',owner:'owner'}],holdMs:250},
    {method:'claim',args:['req_ciq_cancel_wins','dot']},
  ],{firstHoldsLock:true});
  assert.equal(cancelWins[0].result.disposition,'withdrawn_while_queued');
  assert.equal(cancelWins[0].result?.cancelled,true);
  assert.deepEqual(store.cancelIfQueued('req_ciq_cancel_wins',{key:'race-withdraw-first',owner:'owner'}),cancelWins[0].result);
  assert.throws(()=>store.cancelIfQueued('req_ciq_cancel_wins',{key:'different',owner:'owner'}),/KEY_CONFLICT/);
  assert.match(cancelWins[1].error,/assignment cancelled/);
  assert.ok(!store.get('req_ciq_cancel_wins').claim);
  const replayId='req_ciq_cancel_wins';
  const countCancelled=s=>s.db.prepare(
    "SELECT count(*) AS n FROM lifecycle_events WHERE request_id=? AND type='cancelled'"
  ).get(replayId).n;
  assert.equal(countCancelled(store),1,'the queued withdrawal writes one cancellation event');
  assert.deepEqual(store.cancelIfQueued(replayId),{request_id:replayId,status:'cancelled',cancelled:false});
  assert.equal(countCancelled(store),1,'an exact retry adds no cancellation event');
  const afterRace=new Store(join(dir,'bridge.db'));
  try {
    assert.equal(afterRace.get(replayId).status,'cancelled');
    assert.ok(!afterRace.get(replayId).claim,'the losing claimant left no durable grant');
    assert.deepEqual(afterRace.cancelIfQueued(replayId),{request_id:replayId,status:'cancelled',cancelled:false});
    assert.equal(countCancelled(afterRace),1,'a retry after reopen adds no cancellation event');
  } finally {afterRace.db.close();}
  store.finish('req_ciq_race',claimWins[0].result.claim_id,'completed','done','done');
  assert.equal(store.get('req_ciq_race').status,'finished');

  // Requeue releases the lane. It does not prove the first claimant stopped.
  const requeued='req_ciq_accepted_requeued';
  store.submit(payload(requeued),none,'env','owner',false,null,'normal',meta);
  store.claim(requeued,'dot');
  const previousAcceptance=store.offerView(requeued).accepted_at;
  assert.equal(store.abandon(requeued,{actor:'system',reason:'lease_expired'}).status,'queued');
  const attempt={key:'requeued-is-not-new',owner:'owner'};
  const afterRequeue=store.cancelIfQueued(requeued,attempt);
  assert.equal(afterRequeue.disposition,'already_accepted');
  assert.equal(afterRequeue.cancelled,false);
  assert.equal(afterRequeue.offer_at_decision.previous_acceptance_at,previousAcceptance);
  assert.equal(store.get(requeued).status,'queued');
  assert.deepEqual(store.cancelIfQueued(requeued,attempt),afterRequeue);

  // stable owner token: HMAC(secret, request_id) re-derives the same capability after any process restart
  const secret='adapter-secret', token=id=>createHmac('sha256',secret).update(id).digest('hex');
  const first=store.submit(payload('req_ciq_stable'),none,'env',token('req_ciq_stable'),false,null,'normal',meta);
  assert.deepEqual([first.status,first.duplicate],['queued',false]);
  store.db.close();
  const reopened=new Store(join(dir,'bridge.db'));
  const again=reopened.submit(payload('req_ciq_stable'),none,'env',token('req_ciq_stable'),false,null,'normal',meta);
  assert.deepEqual([again.status,again.duplicate],['queued',true],'same token and payload is idempotent');
  reopened.owner('req_ciq_stable',token('req_ciq_stable')); // the re-derived token reads it
  assert.throws(()=>reopened.owner('req_ciq_stable',token('another_request')),/invalid owner capability/);
  assert.throws(()=>reopened.submit({...payload('req_ciq_stable'),brief:'a different brief'},none,'env',token('req_ciq_stable'),false,null,'normal',meta),/request_id conflict/);
  assert.throws(()=>reopened.submit(payload('req_ciq_stable'),none,'env',token('wrong_secret_id'),false,null,'normal',meta),/request_id conflict/,'a different owner token conflicts');
  assert.deepEqual(reopened.cancelIfQueued('req_ciq_cancel_wins',{key:'race-withdraw-first',owner:'owner'}),cancelWins[0].result);
  reopened.db.close();

  const now=Date.now();
  const identity={issuer:'https://fixture.invalid',subject:'fixture worker',client_id:'fixture client'};
  const workers=parseWorkers({workers:{dot:{connections:[identity]},another:{connections:[{...identity,subject:'other'}]}}});
  const reservations=new Store(join(dir,'reservation.db'),{now:()=>now,workers,capacity:1});
  try {
    const id='req_ciq_reserved';
    const a=payload(id);
    reservations.subscribe('fixture-reservation','http://127.0.0.1:1/hook','local fixture material',
      new Date(now+60_000).toISOString(),identity.subject,'dot',identity);
    reservations.submit(a,none,'','owner',false,null,'normal',null,a,null,'dot',null,'none',...Array(10).fill(null),true);
    const reserved=reservations.offerView(id);
    assert.equal(reserved.state,'reserved');
    assert.equal(reserved.started_at,null);
    const grant=reservations.claim(id,'fixture',identity.subject,1,null,'dot');
    assert.equal(reservations.offerView(id).state,'accepted');
    reservations.recordToolActivity(id,identity.subject,'dot','read_file',{workspace:true,error:'fixture refusal',claimId:grant.claim_id});
    reservations.recordToolActivity(id,identity.subject,'dot','read_file',{workspace:true,claimId:'stale'});
    assert.equal(reservations.offerView(id).state,'accepted');
    reservations.recordToolActivity(id,identity.subject,'dot','get',{claimId:grant.claim_id});
    assert.equal(reservations.offerView(id).state,'accepted');
    reservations.recordToolActivity(id,identity.subject,'dot','read_file',{workspace:true,claimId:grant.claim_id});
    const started=reservations.offerView(id);
    assert.equal(started.state,'started');
    assert.equal(started.claim_epoch,grant.epoch);
    assert.equal(started.start_source,'successful_fenced_workspace_operation');
    assert.ok(!Object.hasOwn(started,'claim_id'));
    console.log('PASS keyed withdrawal replay and reservation, accepted lease, and fenced start evidence are distinct');
  } finally { reservations.db.close(); }
  // A reservation loses its lane credit immediately when the exact input is no longer available.
  let pinMaterialized=true;
  const pin='a'.repeat(40), caller='req_reserved_pin', filler='req_filler_ready';
  const credit=new Store(':memory:',{now:()=>now,workers,capacity:1,
    repositoryReady:snapshot=>snapshot.inputs.length===0||pinMaterialized});
  try {
    credit.subscribe('fixture-reservation','http://127.0.0.1:1/hook','local fixture material',
      new Date(now+60_000).toISOString(),identity.subject,'dot',identity);
    const waiting={...payload(caller),inputs:[{repo:'fixture/project',ref:pin,base_sha:pin}]};
    credit.submit(waiting,none,'','owner',false,null,'normal',null,waiting,null,'dot',null,'none',...Array(10).fill(null),true);
    credit.submit(payload(filler),none,'','owner',false,null,'background');
    assert.equal(credit.admissionReservation('dot')?.request_id,caller);
    assert.equal(credit.freeLanes(identity.subject,'dot'),0);
    pinMaterialized=false;
    assert.equal(credit.listPending('dot').some(row=>row.request_id===caller),false);
    assert.equal(credit.admissionReservation('dot'),null);
    assert.equal(credit.freeLanes(identity.subject,'dot'),1);
    const fillerClaim=credit.claim(filler,'fixture',identity.subject,1,null,'dot');
    assert.equal(credit.get(caller).status,'queued');
    credit.finish(filler,fillerClaim.claim_id,'completed','done','done',identity.subject,null,'dot');
    pinMaterialized=true;
    assert.equal(credit.listPending('dot')[0].request_id,caller);
    assert.ok(credit.claim(caller,'fixture',identity.subject,1,null,'dot').claim_id);
    console.log('PASS stale admission reservation relinquishes its lane while the exact input is unavailable');
  } finally { credit.db.close(); }
  // Real CLI subprocess + production SQLite Store. Replace only the Unix HTTP transport
  // with an in-process fixture, so this also runs where Unix socket listeners are blocked.
  const cliDb=join(dir,'cli.db'), fixture=join(dir,'transport.mjs'), ownerFile=join(dir,'owner-fixture');
  const fixtureMaterial=randomBytes(32).toString('hex');
  writeFileSync(ownerFile,fixtureMaterial,{mode:0o600});
  const nativeOwner=id=>createHmac('sha256',fixtureMaterial).update(id).digest('hex');
  const cliStore=new Store(cliDb);
  const ids=['queued','active','requeued','legacy'].map((_,i)=>'acp-'+String(i+1).repeat(24));
  for(const id of ids)cliStore.submit(payload(id),none,'env',nativeOwner(id),false,null,'normal',meta);
  cliStore.claim(ids[2],'dot');
  cliStore.abandon(ids[2],{actor:'system',reason:'lease_expired'});
  cliStore.claim(ids[1],'dot');
  cliStore.db.close();
  writeFileSync(fixture,`
    import http from 'node:http';
    import assert from 'node:assert/strict';
    import { EventEmitter } from 'node:events';
    import { Store } from ${JSON.stringify(new URL('../src/store.mjs',import.meta.url).href)};
    http.request=(opts,reply)=>{
      const req=new EventEmitter();
      req.setTimeout=()=>req;
      req.end=bytes=>queueMicrotask(()=>{
        const res=new EventEmitter();
        assert.equal(opts.path,'/cancel-if-queued');
        assert.equal(opts.method,'POST');
        const body=JSON.parse(bytes);
        const db=new Store(process.env.CIQ_TEST_DB);
        try {
          db.owner(body.id,opts.headers['x-owner-capability']);
          const result=db.cancelIfQueued(body.id,{key:body.command_key,owner:opts.headers['x-owner-capability']});
          res.statusCode=200;
          reply(res);
          res.emit('data',JSON.stringify({...result,transport_fixture:true}));
        } catch(error) {
          res.statusCode=400;
          reply(res);
          res.emit('data',JSON.stringify({error:error.message}));
        } finally { db.db.close(); }
        res.emit('end');
      });
      return req;
    };
  `);
  const cliPath=fileURLToPath(new URL('../bin/dalan.mjs',import.meta.url));
  const cli=(...args)=>spawnSync(process.execPath,['--import',fixture,cliPath,'cancel-if-queued',...args],{
    env:{PATH:process.env.PATH,HOME:dir,DALAN_HOME:dir,DOT_ACP_SECRET_FILE:ownerFile,CIQ_TEST_DB:cliDb},
    encoding:'utf8',timeout:5000,
  });
  const run=(...args)=>{
    const p=cli(...args,'--json');
    assert.equal(p.status,0,p.stderr||p.stdout);
    assert.ok(!p.stdout.includes(fixtureMaterial)&&!p.stderr.includes(fixtureMaterial));
    return JSON.parse(p.stdout);
  };
  const keyFor=id=>'withdraw-'+id;
  const firstReceipt=run(ids[0],'--command-key',keyFor(ids[0]));
  assert.deepEqual(firstReceipt,{request_id:ids[0],status:'cancelled',cancelled:true,disposition:'withdrawn_while_queued',
    offer_at_decision:{state:'queued',started_at:null},transport_fixture:true});
  assert.deepEqual(run(ids[0],'--command-key',keyFor(ids[0])),firstReceipt);
  const changed=cli(ids[0],'--command-key','different','--json');
  assert.notEqual(changed.status,0);
  assert.match(changed.stderr+changed.stdout,/KEY_CONFLICT/);
  for(const id of ids.slice(1,3)) {
    const observed=run(id,'--command-key',keyFor(id));
    assert.equal(observed.disposition,'already_accepted');
    assert.equal(observed.cancelled,false);
    assert.deepEqual(run(id,'--command-key',keyFor(id)),observed);
  }
  assert.deepEqual(run(ids[3]),{request_id:ids[3],status:'cancelled',cancelled:true,transport_fixture:true});
  assert.deepEqual(run(ids[3]),{request_id:ids[3],status:'cancelled',cancelled:false,transport_fixture:true});
  for(const bad of [[],[ids[3],'--command-key'],[ids[3],'--command-key','--json'],[ids[3],'--command-key',''],
    [ids[3],'--command-key','x'.repeat(129)],[ids[3],'--command-key','x','--command-key','y'],
    [ids[3],'--unknown'],[ids[3],ids[0]],[ids[3],'--json','--json']]) {
    const p=cli(...bad);
    assert.notEqual(p.status,0);
    assert.match(p.stderr+p.stdout,/usage: dalan cancel-if-queued/);
  }
  const help=cli('--help');
  assert.equal(help.status,0);
  assert.match(help.stdout,/--command-key/);
  console.log('PASS actual owner CLI keyed wire binding, durable receipt replay, active/requeued guards, legacy semantics and argument validation');
  console.log('PASS cancel-if-queued with competing writers is atomic and returns state; HMAC owner token is idempotent, and a changed payload conflicts');
} finally { rmSync(dir,{recursive:true,force:true}); }
