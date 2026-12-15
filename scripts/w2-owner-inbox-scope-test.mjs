#!/usr/bin/env node
// W2b-40: one independently scoped inbox position per installation and scope generation (v3 W2.4 P1-2: "One independently
// scoped position per installation and scope generation; no cross-binding ACK, no auto-transfer").
// W2b-46: failed effects are parked with their durable reason and never turned into acceptance (v3 W2.4 P2-4: "Park bounded
// failed effects with durable reason; continue other items and never turn bad input into acceptance.").
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../src/store.mjs';
import {ISOLATION,generateReceiptKeyPair,pairInstallation} from '../src/w2-installation.mjs';
import {OWNER_INBOX_INSTALLATION,OWNER_INBOX_SCOPE_GENERATION,inboxScopeFor,ownerInboxStream} from '../src/w2-owner-inbox-stream.mjs';

const dir=mkdtempSync(join(process.env.TMPDIR??tmpdir(),'w2-scope-'));
const payload=id=>({schema_version:1,request_id:id,brief:'scope '+id,inputs:[],expected_output:'test',execution_scope:'read-only'});
const none={mode:'none'}, meta={source:'agent'};
try {
  const store=new Store(join(dir,'bridge.db'));
  const submit=id=>store.submit(payload(id),none,'env','owner',false,null,'normal',meta);
  const pair=(harness,now)=>store.transaction(()=>pairInstallation(store.db,{owner:'owner',harness,receiptPublicKeyPem:generateReceiptKeyPair().publicKeyPem,isolation:ISOLATION.isolated,osUid:1,now}));
  const positions=()=>store.db.prepare('SELECT installation_ref,stream_ref,after_seq FROM w2_inbox_positions ORDER BY installation_ref,stream_ref').all();
  const stream=caller=>ownerInboxStream(store,caller);
  const receipt=page=>({position:page.position,through:page.through,limit:page.limit,witness:page.witness,installation:page.installation,scope_generation:page.scope_generation});

  // No installation paired: the constants, as before.
  assert.deepEqual(inboxScopeFor({db:store.db}),{installation:OWNER_INBOX_INSTALLATION,generation:OWNER_INBOX_SCOPE_GENERATION});

  submit('req_sc_a'); const ca=store.claim('req_sc_a','dot'); store.finish('req_sc_a',ca.claim_id,'completed','done','done');
  const fallback=stream({}).read();
  assert.equal(fallback.installation,OWNER_INBOX_INSTALLATION); assert.equal(fallback.scope_generation,OWNER_INBOX_SCOPE_GENERATION);

  // One paired installation: its id and incarnation are the scope.
  const a=pair('claude',1000), b=pair('codex',1001);
  assert.deepEqual(inboxScopeFor({db:store.db,installationId:a.installationId}),{installation:a.installationId,generation:1});
  // Two active installations and none named is ambiguous: the constants, never a guess.
  assert.equal(inboxScopeFor({db:store.db}).installation,OWNER_INBOX_INSTALLATION);
  assert.throws(()=>inboxScopeFor({db:store.db,installationId:'not-paired'}),/w2_inbox_not_authorized/);

  // Two readers hold independent positions over the same stream.
  const pa=stream({installationId:a.installationId}).read(), pb=stream({installationId:b.installationId}).read();
  assert.equal(pa.installation,a.installationId); assert.ok(pa.events.length>0);
  assert.deepEqual(pb.events,pa.events);
  stream({installationId:a.installationId}).acknowledge(receipt(pa));
  assert.equal(stream({installationId:a.installationId}).read().events.length,0,'A has read it');
  assert.deepEqual(stream({installationId:b.installationId}).read().events,pa.events,'B has not');

  // An acknowledgement made under another installation is refused and moves nothing.
  const before=JSON.stringify(positions());
  submit('req_sc_b'); const cb=store.claim('req_sc_b','dot'); store.finish('req_sc_b',cb.claim_id,'completed','done','done');
  const pa2=stream({installationId:a.installationId}).read();
  assert.throws(()=>stream({installationId:b.installationId}).acknowledge(receipt(pa2)),/w2_inbox_not_authorized/);
  assert.equal(JSON.stringify(positions()),before,'both positions are unchanged');

  // An older client sends no installation field. With exactly one installation paired, its receipt is that installation's.
  const solo=mkdtempSync(join(dir,'solo-')), soloStore=new Store(join(solo,'bridge.db'));
  soloStore.submit(payload('req_sc_s'),none,'env','owner',false,null,'normal',meta); const cs=soloStore.claim('req_sc_s','dot'); soloStore.finish('req_sc_s',cs.claim_id,'completed','done','done');
  const only=soloStore.transaction(()=>pairInstallation(soloStore.db,{owner:'owner',harness:'claude',receiptPublicKeyPem:generateReceiptKeyPair().publicKeyPem,isolation:ISOLATION.isolated,osUid:1,now:1000}));
  const bare=page=>({position:page.position,through:page.through,limit:page.limit,witness:page.witness});
  const sp=ownerInboxStream(soloStore,{}).read();
  assert.equal(sp.installation,only.installationId); assert.ok(sp.events.length>0);
  ownerInboxStream(soloStore,{}).acknowledge(bare(sp));
  assert.equal(ownerInboxStream(soloStore,{}).read().events.length,0,'a receipt with no installation field advances the sole installation');
  // It does not widen what is refused: a named other installation, a stale generation, and ambiguity with two installations.
  assert.throws(()=>ownerInboxStream(soloStore,{}).acknowledge({...bare(sp),installation:'not-this-one'}),/w2_inbox_not_authorized/);
  assert.throws(()=>ownerInboxStream(soloStore,{}).acknowledge({...bare(sp),scope_generation:only.incarnation+1}),/w2_inbox_not_authorized/);
  assert.throws(()=>stream({installationId:b.installationId}).acknowledge(bare(stream({installationId:b.installationId}).read())),/w2_inbox_not_authorized/,'two installations active: a bare receipt is attributed to no one');

  // After a scope-generation bump the old page's receipt is refused; the new generation starts a fresh position.
  const old=stream({installationId:a.installationId}).read();
  const again=pair('claude',2000); assert.equal(again.incarnation,2);
  assert.deepEqual(inboxScopeFor({db:store.db,installationId:a.installationId}),{installation:a.installationId,generation:2});
  assert.throws(()=>stream({installationId:a.installationId}).acknowledge(receipt(old)),/w2_inbox_not_authorized/);
  assert.equal(JSON.stringify(positions()),before);
  assert.ok(stream({installationId:a.installationId}).read().events.length>0,'a new generation re-reads, nothing is lost');

  // W2b-46: a malformed event and a failed effect between two good events for one job.
  const owner=stream({installationId:b.installationId});
  owner.acknowledge(receipt(owner.read()));
  submit('req_sc_g'); const cg=store.claim('req_sc_g','dot'); store.progress('req_sc_g',cg.claim_id,'BLOCKED: need input','local-principal',true);
  store.db.prepare("INSERT INTO continuing_events(request_id,kind,at,source,reason) VALUES('req_sc_g','working','2032-01-01T00:00:00.000Z','live','question:ask:bad id!')").run();
  store.finish('req_sc_g',cg.claim_id,'completed','done','done');
  store.db.prepare("INSERT INTO w2_bindings VALUES('bind_sc','owner','continue','resume:fixture',1,1,0,1,1)").run();
  const effect=(key,state,reason,at)=>store.db.prepare(`INSERT INTO w2_effects(effect_key,owner_ref,request_id,revision,event_id,action_kind,binding_id,generation,body_digest,root_ref,caller,cost,state,reason,ready_ms,expires_ms,reserved_ms,updated_ms)
    VALUES(?,'owner','req_sc_g',1,?,'continue','bind_sc',1,'d','r','receiver',0,?,?,?,?,?,?)`).run(key,'ev_'+key,state,reason,at,at+1000,at,at);
  effect('eff_sc_held','held','resume session unknown',20); effect('eff_sc_failed','rejected_before_accept','host refused',10); effect('eff_sc_used','used',null,5);
  const page=owner.read();
  assert.deepEqual(page.events.filter(e=>e.requestId==='req_sc_g').map(e=>e.kind),['blocked','completed'],'the good items deliver in order');
  assert.deepEqual(page.gaps.map(g=>g.reason),['malformed_event'],'the malformed event is parked with its reason');
  assert.deepEqual(page.parked_effects.map(p=>[p.effectKey,p.state,p.reason,p.requestId]),
    [['eff_sc_failed','rejected_before_accept','host refused','req_sc_g'],['eff_sc_held','held','resume session unknown','req_sc_g']],'failed effects are listed in order with their reasons; a used one is not parked');
  owner.acknowledge(receipt(page));
  const dispositions=store.db.prepare('SELECT disposition,reason FROM w2_inbox_dispositions WHERE installation_ref=?').all(b.installationId);
  assert.ok(dispositions.some(d=>d.disposition==='parked'&&d.reason==='malformed_event'));
  assert.ok(!dispositions.some(d=>d.disposition==='accepted'&&d.reason==='malformed_event'));
  assert.deepEqual(store.db.prepare("SELECT effect_key,state FROM w2_effects WHERE state IN ('held','rejected_before_accept') ORDER BY effect_key").all().map(r=>[r.effect_key,r.state]),
    [['eff_sc_failed','rejected_before_accept'],['eff_sc_held','held']],'an acknowledgement never changes a failed effect');
  assert.equal(owner.read().parked_effects.length,2,'still parked after the acknowledgement');
  console.log('PASS owner inbox scope and parked effects');
} finally { rmSync(dir,{recursive:true,force:true}); }
