#!/usr/bin/env node
// A-31 (v3 P6, T14): "If non-delivery cannot be established, keep the event uncertain and recoverable through the inbox", and
// "keep the event uncertain and inbox-recoverable with zero resends". scripts/delivery-recovery-test.mjs proves the Store keeps an
// aged uncertain notice terminal and never resends it; scripts/unknown-receipt-surface-test.mjs proves the item projection.
// This runs what a person runs: a real server, the `dalan inbox` and `dalan get` CLI, and a finished job whose result notice is
// uncertain_terminal. The inbox must list it, say the delivery is unknown (not failed), keep the result recoverable, and
// neither the listing nor the recovery may resend or consume anything.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import { harness } from './fault-cancel-finish-e2e.mjs';

const repo=resolve(new URL('..',import.meta.url).pathname), seeded='delivery unknown, not proven undelivered';
const pass=message=>console.log(`PASS ${message}`);
const h=await harness('inbox-uncertain',{legacyHome:true});
let passed=false;
const env={...process.env,HOME:h.home,DALAN_HOME:h.home,DALAN_LEGACY_PROFILE:'1',DOT_BRIDGE_ALLOW_INSECURE_PUBLIC:'1'};
for(const k of ['CLAUDE_CODE_SESSION_ID','CODEX_THREAD_ID','DALAN_CONSUMER']) delete env[k];
const cli=(args,input='')=>new Promise(done=>{const c=spawn(process.execPath,['bin/dalan.mjs',...args],{cwd:repo,env,stdio:['pipe','pipe','pipe']});let out='',err='';c.stdout.on('data',b=>out+=b);c.stderr.on('data',b=>err+=b);c.on('close',code=>done({code,out,err}));c.stdin.end(input);});
const job=id=>({schema_version:1,request_id:id,brief:'uncertain delivery e2e',inputs:[],expected_output:'one result',execution_scope:'read-only'});
const inbox=async(...flags)=>{const r=await cli(['inbox','--all',...flags]); assert.equal(r.code,0,r.err); return r;};
const notifications=()=>h.inspect(s=>s.db.prepare('SELECT id,request_id,state,attempts,uncertain_reason FROM notifications ORDER BY id').all().map(r=>({...r})));
const consumed=()=>h.inspect(s=>s.db.prepare("SELECT count(*) n FROM lifecycle_events WHERE type='consumed'").get().n);
try {
  await h.start();
  const ids={terminal:'req_unc_terminal_1',delivered:'req_unc_delivered_1'};
  for(const id of Object.values(ids)) {
    const s=await cli(['submit','--stdin','--json','--deliver','t3:00000000-0000-4000-8000-000000000001','--consumer','owner-digest'],JSON.stringify(job(id)));
    assert.equal(s.code,0,s.err+s.out);
  }
  // Worker side: each job finishes. One result notice ends as the store's own end state for an unconfirmed delivery that aged out;
  // the other is confirmed delivered.
  const notice=h.inspect(s=>Object.fromEntries(Object.entries(ids).map(([name,id])=>{
    const c=s.claim(id,'W1','local-principal',100); s.finish(id,c.claim_id,'completed','done','exact result');
    const n=s.db.prepare("SELECT id FROM notifications WHERE request_id=? AND kind='t3' AND body IS NULL").get(id).id, at=s.stamp();
    if(name==='terminal') s.db.prepare("UPDATE notifications SET state='uncertain_terminal',uncertain_reason=?,attempts=1,attempt_started_at=?,terminal_at=?,terminal_reason=? WHERE id=?").run(seeded,at,at,seeded,n);
    else s.db.prepare("UPDATE notifications SET state='delivered',attempts=1,attempt_started_at=? WHERE id=?").run(at,n);
    return [name,n];
  })));
  await h.stop(); await h.start();                                       // the listing is read after a restart, as a fresh session would
  const before=notifications(), consumedBefore=consumed();
  const stored=before.find(n=>n.id===notice.terminal);
  assert.equal(stored.state,'uncertain_terminal');
  const reason=stored.uncertain_reason;                                    // whatever reason the store holds for it now
  assert.ok(reason,'the notice keeps a reason');

  // `dalan inbox --json` lists the uncertain_terminal job as unread work, delivery unknown, with the way to recover it.
  const json=JSON.parse((await inbox('--json')).out);
  const byId=Object.fromEntries(json.items.map(i=>[i.request_id,i]));
  assert.equal(byId[ids.terminal]?.group,'finished_unread','the uncertain_terminal job is listed in the inbox');
  assert.equal(byId[ids.terminal].notice_delivered,null,'unknown is not false');
  assert.deepEqual(byId[ids.terminal].notice_delivery,{delivery:'unknown',uncertain_reason:reason,recover:'inbox'});
  assert.deepEqual(byId[ids.terminal].next,[`dalan get ${ids.terminal}`],'the inbox names the way to recover the result');
  assert.equal(byId[ids.delivered]?.notice_delivered,true); assert.equal(byId[ids.delivered].notice_delivery,undefined,'a delivered notice is not marked unknown');
  // The plain listing says so in words and never calls it a failure.
  const line=(await inbox()).out.split('\n').find(l=>l.includes(ids.terminal));
  assert.match(line,new RegExp(`notice delivery unknown: ${reason}; the result is recoverable here`));
  assert.doesNotMatch(line,/failed|not delivered/i,'the listing never reports the unknown as a failure');
  // Zero resends and no owner read from listing: the rows are unchanged, nothing was sent to the thread, nothing is consumed.
  assert.deepEqual(notifications(),before,'listing the inbox caused no delivery attempt');
  assert.deepEqual(await h.sends(),[],'nothing was sent to the thread');
  assert.equal(consumed(),consumedBefore);
  pass('dalan inbox lists an uncertain_terminal result notice as unknown and recoverable, with no resend and no read');

  // The result is recoverable through `dalan get`, which the inbox named, and recovery does not resend.
  const got=await cli(['get',ids.terminal,'--json']); assert.equal(got.code,0,got.err);
  assert.equal(JSON.parse(got.out).report.summary,'done');
  assert.equal(notifications().find(n=>n.id===notice.terminal).state,'uncertain_terminal','recovery by get does not resend');
  assert.deepEqual(await h.sends(),[],'still zero sends after recovery');
  pass('`dalan get` recovers the result named by the inbox without a resend');
  passed=true;
} finally { if(passed)h.beginPassedTeardown(); await h.close(); }
