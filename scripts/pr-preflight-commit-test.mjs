import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {Store} from '../src/store.mjs';
import {preflightPR} from '../src/pr-preflight.mjs';
const home=fs.mkdtempSync(path.join(os.tmpdir(),'dalan-pr-commit-'));
let now=Date.now();
const store=new Store(path.join(home,'bridge.db'),{now:()=>now});
const assignment=request_id=>({schema_version:1,request_id,brief:'Inspect README.md',expected_output:'findings',execution_scope:'read-only',inputs:[{github_repo:'fixture/repo',base_sha:'b'.repeat(40),head_sha:'a'.repeat(40),pr_number:1}],prepared_at:new Date(now).toISOString(),valid_until:new Date(now+30000).toISOString()});
try {
  const a=assignment('req_pr_commit_fixture');
  const evidence=await preflightPR(a,{now:()=>now,read:async()=>({state:'open',draft:false,head:{sha:'a'.repeat(40),repo:{full_name:'fixture/repo'}},base:{sha:'b'.repeat(40),repo:{full_name:'fixture/repo'}}})});
  for(const bad of [null,{...evidence,head_sha:'c'.repeat(40)},{...evidence,checked_at:new Date(now-16000).toISOString()}]) {
    assert.throws(()=>store.submit(a,{mode:'none'},null,'owner',false,bad),/preflight/);
    assert.equal(store.hasAssignment(a.request_id),false,'refused submit leaked its transactional insert');
  }
  store.submit(a,{mode:'none'},null,'owner',false,evidence);
  now+=16000;
  assert.throws(()=>store.claim(a.request_id,'worker','subject',1,evidence),/preflight/);
  assert.equal(store.get(a.request_id).claim,undefined,'stale proof created a claim');
  assert.deepEqual(store.get(a.request_id).pr_preflights.map(row=>row.phase),['submit']);
  now+=14001;
  assert.throws(()=>store.claim(a.request_id,'worker','subject',1,{...evidence,checked_at:new Date(now).toISOString()}),/expired/);
  assert.equal(store.get(a.request_id).status,'queued');
  assert.equal(store.get(a.request_id).claim,undefined,'expiry at commit created a claim');
  assert.deepEqual(store.get(a.request_id).pr_preflights.map(row=>row.phase),['submit']);

  const stale=assignment('req_pr_stale_uncertain_fixture');
  const stalePreflight=await preflightPR(stale,{now:()=>now,read:async()=>({state:'open',draft:false,head:{sha:'a'.repeat(40),repo:{full_name:'fixture/repo'}},base:{sha:'b'.repeat(40),repo:{full_name:'fixture/repo'}}})});
  store.submit(stale,{mode:'none'},null,'owner',false,stalePreflight);
  store.db.prepare("INSERT INTO notifications(id,kind,request_id,body,state,created_at) VALUES('fixture-pr-uncertain','result',?,'{}','uncertain',?)")
    .run(stale.request_id,new Date(now).toISOString());
  assert.equal(store.recordPrClaimMismatch(stale.request_id,{pinned:'a'.repeat(40),observed:'c'.repeat(40)}),false);
  const block=()=>store.db.prepare('SELECT pinned,observed,checked_at FROM pr_claim_blocks WHERE request_id=?').get(stale.request_id);
  const terminalEvents=()=>store.db.prepare("SELECT reason FROM lifecycle_events WHERE request_id=? AND type='cancelled'").all(stale.request_id).map(({reason})=>({reason}));
  const originalBlock=block();
  assert.equal(originalBlock?.pinned,'a'.repeat(40));
  assert.deepEqual(store.sweepPrClaimMismatches(),[]);
  assert.deepEqual(block(),originalBlock);
  assert.equal(store.get(stale.request_id).status,'queued');
  assert.deepEqual(terminalEvents(),[]);
  // Reconcile only this disposable fixture's delivery state.
  store.db.prepare("UPDATE notifications SET state='delivered' WHERE id='fixture-pr-uncertain'").run();
  assert.deepEqual(store.sweepPrClaimMismatches(),[stale.request_id]);
  assert.equal(store.get(stale.request_id).cancelled_reason,'pr_head_mismatch');
  assert.deepEqual(store.sweepPrClaimMismatches(),[]);
  const once=events=>assert.deepEqual(events,[{reason:'pr_head_mismatch'}]);
  const terminal=terminalEvents();
  once(terminal);
  assert.throws(()=>once([...terminal,...terminal]),{code:'ERR_ASSERTION'});
  console.log('PASS PR commit guards: invalid/stale/missing proof rolls back submit, stale and expired first claim leave no claim or observation');
}finally {store.db.close();fs.rmSync(home,{recursive:true,force:true});}
