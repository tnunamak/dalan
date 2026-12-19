#!/usr/bin/env node
// The owner's inbox is a server-side stream: one stored position, witness-bound acknowledgement, visible filtering that
// still advances the cursor, typed gaps, and no consumption written by a read or an acknowledgement.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { OWNER_INBOX_OWNER, OWNER_INBOX_SCOPE_GENERATION } from '../src/w2-owner-inbox-stream.mjs';

const dir=mkdtempSync(join(tmpdir(),'dalan-owner-inbox-'));
const payload=id=>({schema_version:1,request_id:id,brief:'owner inbox '+id,inputs:[],expected_output:'test',execution_scope:'read-only'});
const none={mode:'none'}, meta={source:'agent'};
const file=join(dir,'bridge.db');
try {
  let store=new Store(file);
  const submit=id=>store.submit(payload(id),none,'env','owner',false,null,'normal',meta);
  const finish=id=>{ submit(id); const c=store.claim(id,'dot'); store.finish(id,c.claim_id,'completed','done','done'); };
  finish('req_oi_a'); finish('req_oi_b');
  submit('req_oi_c'); store.cancel('req_oi_c','test');
  // Causal order on one job: a blocker, then the finish.
  submit('req_oi_g'); const gc=store.claim('req_oi_g','dot'); store.progress('req_oi_g',gc.claim_id,'BLOCKED: need input','local-principal',true);
  store.finish('req_oi_g',gc.claim_id,'completed','done','done');
  // Submitted last: claims follow the queue's service order, so a job left queued must not stand ahead of one the test claims.
  submit('req_oi_queued'); // a queued job has no result: nothing for the inbox
  const consumed=()=>store.db.prepare("SELECT count(*) n FROM lifecycle_events WHERE type='consumed'").get().n;
  const positions=()=>store.db.prepare('SELECT * FROM w2_inbox_positions').all();
  const before=consumed();

  const page=store.readOwnerInboxPage();
  const ids=page.events.map(e=>e.requestId);
  assert.ok(['req_oi_a','req_oi_b','req_oi_g'].every(id=>ids.includes(id)),'finished and blocked results are in the stream');
  assert.ok(!ids.includes('req_oi_queued'));
  assert.ok(!ids.includes('req_oi_c'),'the owner own cancellation is not for this audience: skipped, not a gap');
  assert.ok(!(page.gaps??[]).length);
  const g=page.events.filter(e=>e.requestId==='req_oi_g');
  assert.deepEqual(g.map(e=>e.kind),['blocked','completed'],'causal order per job');
  assert.ok(g[0].sequence<g[1].sequence);
  assert.ok(page.events.every(e=>/^event_[0-9a-f]{64}$/.test(e.eventId)));
  // No ack, no stored position: the same items come back (recovery floor).
  assert.equal(positions().length,0);
  assert.deepEqual(store.readOwnerInboxPage().events,page.events);

  // The page witness is required, and a changed snapshot is refused.
  const receipt=({position,through,limit,witness})=>({position,through,limit,witness});
  assert.throws(()=>store.acknowledgeOwnerInboxPage({...receipt(page),witness:'0'.repeat(64)}),/w2_inbox_snapshot_changed/);
  assert.throws(()=>store.acknowledgeOwnerInboxPage({position:page.position,through:page.through,limit:page.limit}),/w2_inbox_invalid_receipt/);
  assert.throws(()=>store.acknowledgeOwnerInboxPage({...receipt(page),through:page.through+1}),/w2_inbox_snapshot_changed/);
  assert.equal(positions().length,0);
  // The owner reads and decides A between the page read and the acknowledgement.
  store.markInboxRead('req_oi_a','test'); store.decide('req_oi_a','accepted');
  assert.throws(()=>store.acknowledgeOwnerInboxPage(receipt(page)),/w2_inbox_snapshot_changed/);
  assert.equal(positions().length,0,'a refused acknowledgement stores nothing');

  // A is now invisible to this audience: skipped, yet the cursor still advances past it.
  const fresh=store.readOwnerInboxPage();
  assert.ok(!fresh.events.some(e=>e.requestId==='req_oi_a'));
  assert.equal(fresh.through,page.through);
  assert.deepEqual(fresh.events.map(e=>e.requestId).sort(),page.events.filter(e=>e.requestId!=='req_oi_a').map(e=>e.requestId).sort());
  const acked=store.acknowledgeOwnerInboxPage(receipt(fresh));
  assert.equal(acked.position,fresh.through);
  const [row]=positions();
  assert.equal(positions().length,1);
  assert.equal(row.owner_ref,OWNER_INBOX_OWNER); assert.equal(row.request_id,null);
  assert.equal(row.after_seq,fresh.through);
  assert.match(String(OWNER_INBOX_SCOPE_GENERATION),/^[1-9]\d*$/);
  assert.equal(store.readOwnerInboxPage().events.length,0,'an acknowledged page is not shown again');
  assert.equal(consumed(),before+1,'only the explicit markInboxRead consumed; read and acknowledge wrote no consumption');

  // The position is stored on the bridge: a new process on the same database continues from it.
  store.settlement.drain();store=new Store(file);
  assert.equal(store.readOwnerInboxPage().position,fresh.through);
  store.cancel('req_oi_queued','test'); // it has stood ahead of later claims in the service order
  finish('req_oi_h');
  assert.deepEqual(store.readOwnerInboxPage().events.map(e=>e.requestId),['req_oi_h']);

  // Typed gaps: a malformed event, an event whose job has gone, never silent and never an event.
  store.db.prepare("INSERT INTO continuing_events(request_id,kind,at,source,reason) VALUES('req_oi_h','working','2032-01-01T00:00:00.000Z','live','question:ask:bad id!')").run();
  store.db.prepare("INSERT INTO continuing_events(request_id,kind,at,source,reason) VALUES('req_oi_gone','completed','2032-01-01T00:00:00.000Z','live',NULL)").run();
  const gapPage=store.readOwnerInboxPage();
  assert.deepEqual(gapPage.gaps.map(x=>x.reason).sort(),['job_expired','malformed_event']);
  assert.ok(gapPage.gaps.every(x=>/^event_/.test(x.eventId)));
  assert.ok(!gapPage.events.some(e=>e.requestId==='req_oi_gone'));
  assert.equal(consumed(),before+1);
  // Reading and acknowledging a gap page still consumes nothing.
  store.acknowledgeOwnerInboxPage(receipt(gapPage));
  assert.equal(consumed(),before+1);
  assert.equal(store.readOwnerInboxPage().events.length,0);
  const dispositions=store.db.prepare('SELECT disposition,reason FROM w2_inbox_dispositions').all();
  assert.deepEqual(dispositions.filter(d=>d.disposition==='parked').map(d=>d.reason).sort(),['job_expired','malformed_event'],'gaps are parked with their reason');
  assert.ok(dispositions.some(d=>d.disposition==='accepted')&&dispositions.some(d=>d.disposition==='suppressed'),'read items are accepted, audience-filtered ones suppressed');
  // Populate only the local fixture DB. An inbox read must not claim or dispatch effects.
  store.db.prepare(`INSERT INTO w2_bindings(binding_id,owner_ref,kind,route,generation,enabled,max_unit_cost,created_ms,updated_ms)
    VALUES('fixture-binding','owner','continue','fixture-only',1,0,0,1,1)`).run();
  const park=store.db.prepare(`INSERT INTO w2_effects(effect_key,owner_ref,request_id,revision,event_id,action_kind,binding_id,generation,
    body_digest,root_ref,caller,cost,state,reason,ready_ms,expires_ms,reserved_ms,updated_ms)
    VALUES(?,'owner','req_oi_a',1,?,'continue','fixture-binding',1,'fixture','req_oi_a','native',0,'held','fixture',1,1000,?,1)`);
  for(let i=0;i<64;i++)park.run('fixture-'+i,'event-'+i,i+1);
  const mixed=store.readOwnerInboxPage();
  const standing=(mixed.gaps??[]).filter(gap=>gap.standing);
  assert.equal(standing.length,2);
  assert.equal(standing.length+mixed.parked_effects.length,64);
  assert.equal(mixed.parked_total,66);
  assert.equal(mixed.parked_truncated,true);
  // M-357: a result_expiring notice reaches the owner inbox, not only the per-job feed.
  store.db.prepare("INSERT INTO continuing_events(request_id,kind,at,source,reason) VALUES('req_oi_h','result_expiring','2032-01-01T00:00:00.000Z','live','7d')").run();
  const expiryPage=store.readOwnerInboxPage();
  assert.ok(expiryPage.events.some(e=>e.requestId==='req_oi_h'&&e.kind==='result_expiring'),'expiry notice is projected into the owner inbox');
  store.acknowledgeOwnerInboxPage(receipt(expiryPage));
  // M-355: a held event whose lifecycle row was pruned reads as a job_expired gap under its stored
  // event id, instead of throwing w2_inbox_bad_source on every read and acknowledgement.
  const scopeRow=store.db.prepare('SELECT owner_ref,installation_ref,stream_ref,filter,scope_request FROM w2_inbox_dispositions LIMIT 1').get();
  const prunedSeq=store.db.prepare('SELECT max(seq) AS n FROM continuing_events').get().n+100;
  const prunedEventId='event_'+'a'.repeat(64);
  store.db.prepare(`INSERT INTO w2_inbox_dispositions(owner_ref,installation_ref,stream_ref,filter,scope_request,event_id,seq,request_id,disposition,reason,first_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?, 'held','verification_pending',1,1)`)
    .run(scopeRow.owner_ref,scopeRow.installation_ref,scopeRow.stream_ref,scopeRow.filter,scopeRow.scope_request,prunedEventId,prunedSeq,'req_oi_pruned');
  const prunedPage=store.readOwnerInboxPage();
  assert.ok(prunedPage.gaps.some(g=>g.eventId===prunedEventId&&g.reason==='job_expired'),'pruned held event is a job_expired gap under its stored event id');
  store.acknowledgeOwnerInboxPage(receipt(prunedPage));
  assert.equal(store.db.prepare('SELECT disposition FROM w2_inbox_dispositions WHERE event_id=?').get(prunedEventId).disposition,'parked','acknowledging parks the pruned held event');
  console.log('PASS owner inbox stream');
} finally { rmSync(dir,{recursive:true,force:true}); }
