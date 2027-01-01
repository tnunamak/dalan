#!/usr/bin/env node
// W1 edge inventory (v3 W1.2: "The mark precedes every capability edge"; "Current W4 scope and exact epoch are checked at
// every mediated edge"). Amendment 1 makes the claims row written by Store.claim() the exposure mark, so every route that
// discloses or enables something effect-capable must require the request's CURRENT claim (claim_id is replaced on every
// new epoch) and refuse any other claim.
//
// Part 1 classifies every worker-facing MCP tool and every HTTP route literal in src/server.mjs. A new tool, switch case or
// route that is not classified here fails this test: classify it before it ships.
// Part 2 calls the Store/Workspace entry point of every claim edge with the previous epoch's claim and checks the refusal,
// and checks that each server case body calls that entry point (so the route cannot bypass the assert).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root=path.resolve(new URL('..',import.meta.url).pathname);
const server=fs.readFileSync(path.join(root,'src/server.mjs'),'utf8');
const pass=message=>console.log(`PASS ${message}`);

// ---- classification -------------------------------------------------------------------------------------------------
// claim_edge: discloses or enables effect-capable work for one job; requires the current claim and refuses any other.
//   `entry` is the Store/Workspace call in the server case body that performs the claim assert.
// grant: the grant transaction itself (it writes the mark).
// readback: no execution capability (queued titles and triage, immutable assignment facts, notes and answers, messages).
//   Claim-scoped parts of `get` (pinned input) assert the claim inside pinnedSourceReply. A stale epoch may still read these
//   texts; they carry no token, credential or signed URL, so they are classified, not refused (W1 v3-silent).
// worker_grant: per-worker tool-registry or owner-notice grants, not mediated by a job claim in v1.
//   W1 v3-silent: registry tools carry no job context in v1, so there is no epoch to check; their grants and audit are the
//   registry's. t3_* thread tools additionally bind to live claims (tool-registry t3Threads uses liveHeldClaim).
const TOOLS={
  claim:{kind:'grant'},
  renew_claim:{kind:'claim_edge',entry:'store.renewClaim('},
  progress:{kind:'claim_edge',entry:'store.progress('},
  checkpoint:{kind:'claim_edge',entry:'store.progress('},
  release:{kind:'claim_edge',entry:'store.releaseWorkerClaim('},
  ask_question:{kind:'claim_edge',entry:'store.askQuestion('},
  consume_answer:{kind:'claim_edge',entry:'store.consumeAnswer('},
  finish:{kind:'claim_edge',entry:'store.assertFinishClaim('},
  list_files:{kind:'claim_edge',entry:'workspace.list('},
  read_file:{kind:'claim_edge',entry:'workspace.read('},
  apply_patch:{kind:'claim_edge',entry:'workspace.apply('},
  run_check:{kind:'claim_edge',entry:'workspace.check('},
  workspace_result:{kind:'claim_edge',entry:'workspace.result('},
  artifact_chunk:{kind:'claim_edge',entry:'workspace.chunk('},
  list_pending:{kind:'readback'},
  get:{kind:'readback'},
  ack_message:{kind:'readback'},
  // W1-20: these two edges disclose or use effect-capable authority with no claim write of their own, so the Store commits the
  // effect-capable disclosure mark (Store.markWorkerExposure) before the reply or the dispatch.
  list_tools:{kind:'claim_edge',entry:'store.markWorkerExposure('},
  call_tool_read:{kind:'claim_edge',entry:'store.markWorkerExposure('},
  call_tool_write:{kind:'claim_edge',entry:'store.markWorkerExposure('},
  notify_owner:{kind:'worker_grant'},
  t3_thread_list:{kind:'worker_grant'},
  t3_thread_read:{kind:'worker_grant'},
  t3_thread_create:{kind:'worker_grant'},
  t3_thread_send:{kind:'worker_grant'},
  t3_thread_wait:{kind:'worker_grant'},
  t3_thread_set:{kind:'worker_grant'},
};
// Tool-registry handler kinds (reached through call_tool_read/call_tool_write). claim_edge kinds name the source text that
// asserts the current claim in their handler. `command` (attached lent runs) takes no claim_id: it runs only under the
// worker's live current claim on its job and re-checks claim_id and epoch while the run lasts (lent-tools stillCurrent).
const REGISTRY_HANDLERS={
  scoped_input_artifact:{kind:'claim_edge',file:'src/server.mjs',entry:'store.assertClaim(requestId,claimId,subject,worker)'},
  bounded_archive_read:{kind:'claim_edge',file:'src/server.mjs',entry:'const claim=store.assertClaim(requestId,claimId,subject,worker);\n    store.assertMutationConnection(requestId,claim,connection);\n    return [requestId,claim.claim_id,claim.epoch,subject,connection];'},
  worker_refusal:{kind:'claim_edge',file:'src/server.mjs',entry:'store.assertFinishClaim(args.request_id,args.claim_id,subject,worker)'},
  worker_question:{kind:'claim_edge',file:'src/server.mjs',entry:'store.assertClaim(args.request_id,args.claim_id,subject,worker)'},
  snapshot_read:{kind:'claim_edge',file:'src/lent-snapshot.mjs',entry:'store.assertClaim(request, args.claim_id, subject, worker)'},
  command:{kind:'claim_edge',file:'src/lent-tools.mjs',entry:'if (!holds || !heldByCaller(holds))'},
  // Disclosure or stop only, no new effect: follow and files read the worker's own run output, cancel only stops a run.
  lent_follow:{kind:'worker_grant'},lent_files:{kind:'worker_grant'},lent_cancel:{kind:'worker_grant'},
  // W1 v3-silent: an owner notice post is a standing per-worker capability, not a job edge.
  t3_post:{kind:'worker_grant'},
};
// HTTP routes a worker-side caller reaches outside /mcp, and every other route literal (owner, operator, requester,
// public). /a2a-worker/step: operator-driven bridge-as-worker; its adapter asserts the claim (a2a-worker-adapter.mjs).
// /protocol/service/: capability-header protocol services for native protocol jobs.
const WORKER_HTTP={'/a2a-worker/step':'operator_driven_claim_edge','/protocol/service/':'protocol_capability'};
const NON_WORKER_HTTP=new Set(['/owner-offer-inspect','/owner-inbox/unread','/owner-inbox/not-read','/owner-inbox/turn','/detached-question-route','/workers/modes','/workers/push','/settlement','/inputs','/retire/reviews','/retire/policy','/retire/decide','/retire/relink','/owner-inbox','/owner-inbox/ack','/clarification-optin','/owner-inbox/recent','/worker/removed','/protocol/ack','/reject','/reconcile','/local-attachments/verify','/local-attachments/apply-material','/local-attachments/applied','/a2a','/a2a/agent-card','/abandon','/allocator-holds','/accept','/admission','/answer','/artifact','/audit',
  '/backfill-objectives','/break','/breaks','/break-usage-backfill','/cancel','/cancel-grace','/cancel-if-queued','/claims','/delete',
  '/connect/','/connect/add-client','/connect/allow-callback','/connect/approve','/connect/cleanup-self-check','/connect/clients',
  '/connect/approved','/connect/list','/connect/open','/connect/agents','/connect/pending','/connect/remove-client','/connect/reset','/connect/revoke','/connect/signal-token',
  '/connect/start','/connect/stop','/continuing/decline','/continuing/events','/continuing/inbox','/continuing/inbox/ack','/continuing/questions','/decide','/doctor/snapshot','/get','/grants',
  '/learned','/lifecycle','/metrics','/note','/notify-pending','/notify-reconcile','/owner-mark-read','/owner-recent-jobs',
  '/owner-states','/pause','/pool','/progress-history','/publication/check','/publication/complete','/publication/forge-evidence','/publication/forge-status','/publication/observe','/publication/peek','/publication/proof','/publication/reserve','/publication/resolve','/publication/settle','/publication/show','/protocol/inbox','/protocol/wait','/questions','/quiesce','/relationships','/relationships/end',
  '/relationships/publish','/requester-capabilities','/result-ack','/resume','/runs','/runs/','/service-check','/status',
  '/subagent','/submit','/submit-preview','/tell','/agent-messages','/agent-messages/','/owner-agents','/owner-agents/','/tools','/tools/','/tools/save','/tools/saved','/tools/unsave','/untell','/use','/w2/wake/','/confirmation',
  '/verify-stops','/wait','/.well-known/oauth-protected-resource']);

// ---- part 1: every advertised tool, switch case and route literal is classified -------------------------------------
const block=(text,open,close)=>{const at=text.indexOf(open);assert(at>=0,`${open} not found`);return text.slice(at,text.indexOf(close,at));};
{
  // The fixed catalog: entries of the tools array plus renew_claim (pushed for protocol-v0). Registry specs
  // (finish_provider_refusal, fetch_scoped_input) are classified by handler kind below.
  const catalog=block(server,'const questionDefinitions = [','].filter(tool=>');
  const advertised=new Set([...catalog.matchAll(/\{\s*name:'([a-z0-9_]+)'/g),...server.matchAll(/tools\.push\(\{name:'([a-z0-9_]+)'/g)].map(m=>m[1]));
  const start=server.indexOf('  switch(name) {\n    case \'list_tools\'');
  assert(start>0,'tool switch not found in src/server.mjs');
  const end=server.indexOf('\nfunction subId(',start);
  const body=server.slice(start,end);
  const cases=new Set([...body.matchAll(/case '([a-z0-9_]+)'/g)].map(m=>m[1]));
  const routed=new Set([...server.matchAll(/name==='(t3_[a-z_]+|notify_owner)'/g)].map(m=>m[1]));
  for(const name of new Set([...advertised,...cases,...routed]))
    assert(TOOLS[name],`worker tool ${name} is not classified in scripts/w1-edge-inventory-test.mjs: say whether it is a claim edge`);
  for(const name of Object.keys(TOOLS)) assert(advertised.has(name)||cases.has(name),`classified tool ${name} no longer exists; remove it`);
  // Each claim edge's case body reaches its asserting entry point.
  const caseBody=name=>{
    const at=body.indexOf(`case '${name}'`);assert(at>=0,`no case for ${name}`);
    const next=body.slice(at+1).search(/\n    case '/);
    return body.slice(at,next<0?undefined:at+1+next);
  };
  for(const [name,{kind,entry}] of Object.entries(TOOLS)) if(kind==='claim_edge')
    assert(caseBody(name).includes(entry),`case ${name} no longer calls ${entry}, the call that asserts the current claim`);
  // Registry handler kinds registered by the server (its own literal plus the lent tools' handlers).
  const serverHandlers=block(server,'handlers:{\n  ...lentTools.handlers,','  audit:entry=>');
  const lentSource=fs.readFileSync(path.join(root,'src/lent-tools.mjs'),'utf8');
  const lentHandlers=block(lentSource,'  const handlers = {','\n  };');
  const kinds=new Set([...[...serverHandlers.matchAll(/^  ([a-z0-9_]+):/gm)].map(m=>m[1]),...[...lentHandlers.matchAll(/^    ([a-z0-9_]+):/gm)].map(m=>m[1])]);
  for(const kind of kinds) assert(REGISTRY_HANDLERS[kind],`tool-registry handler ${kind} is not classified in scripts/w1-edge-inventory-test.mjs`);
  for(const [kind,{kind:k,file,entry}] of Object.entries(REGISTRY_HANDLERS)) {
    assert(kinds.has(kind),`classified registry handler ${kind} no longer exists; remove it`);
    if(k==='claim_edge') assert(fs.readFileSync(path.join(root,file),'utf8').includes(entry),`registry handler ${kind} no longer asserts the current claim (${entry} in ${file})`);
  }
  const routes=new Set([...server.matchAll(/pathname==='([^']*)'|pathname\.startsWith\('([^']*)'\)|req\.url==='([^']*)'/g)].map(m=>m[1]??m[2]??m[3]));
  // Routes matched as a list: ['/a','/b'].includes(url.pathname).
  for(const m of server.matchAll(/\[((?:'\/[^']*',?)+)\]\.includes\(url\.pathname\)/g)) for(const r of m[1].matchAll(/'([^']*)'/g)) routes.add(r[1]);
  for(const route of routes) assert(WORKER_HTTP[route]||NON_WORKER_HTTP.has(route),`HTTP route ${route} is not classified in scripts/w1-edge-inventory-test.mjs`);
  pass(`${advertised.size} advertised tools, ${cases.size} switch cases, ${kinds.size} registry handlers and ${routes.size} HTTP routes are classified`);
}

// ---- part 2: a previous-epoch claim is refused at every claim edge's entry point ------------------------------------
import { scratchDir } from '../src/test-support/scratch.mjs';
const home=scratchDir('dalan-w1-edge-inventory-');
process.env.HOME=home;
process.env.DOT_BRIDGE_RESUME_IDLE_MS='0';
const {Store}=await import('../src/store.mjs');
const {Workspace}=await import('../src/workspace.mjs');
try {
  const MIN=60000;
  let now=Date.parse('2026-12-14T00:00:00.000Z');
  const store=new Store(path.join(home,'bridge.db'),{now:()=>now,random:()=>0.5,capacity:6,limits:{intervalMs:10*MIN,maxCount:3,silenceMs:20*MIN,leaseMs:60*MIN}});
  const workspace=new Workspace(store,false);
  const id='req_w1_edge';
  store.submit({schema_version:1,request_id:id,brief:'edge inventory',inputs:[],expected_output:'one result',execution_scope:'implementation'},{mode:'none'},null,'owner');
  const first=store.claim(id,'dot','subject_a',6);
  assert.equal(first.epoch,1);
  store.abandon(id,{actor:'operator',reason:'edge inventory re-grant'});
  now+=61*MIN; // a revoked grant authorizes no successor before its own deadline (assertRegrantReady)
  const second=store.claim(id,'dot','subject_a',6);
  assert.equal(second.epoch,2);assert.notEqual(second.claim_id,first.claim_id);
  const stale=first.claim_id,subject='subject_a',worker='dot';
  const refusedStale=/claim_superseded|invalid claim/;
  const calls={
    progress:()=>store.progress(id,stale,'late note',subject,false,worker),
    checkpoint:()=>store.progress(id,stale,'CHECKPOINT v1: {"key":"late","summary":"late","artifact_ids":[]}',subject,false,worker),
    release:()=>store.releaseWorkerClaim(id,stale,1,'late release',{subject,worker}),
    ask_question:()=>store.askQuestion(id,stale,'q1','late question?',subject,worker),
    consume_answer:()=>store.consumeAnswer(id,stale,'q1',subject,worker),
    finish:()=>store.assertFinishClaim(id,stale,subject,worker),
    finish_store:()=>store.finish(id,stale,'completed','late','late result',subject,null,worker),
    list_files:()=>workspace.list(id,stale,subject,'',200,worker),
    read_file:()=>workspace.read(id,stale,subject,'README.md',1,200,worker),
    apply_patch:()=>workspace.apply(id,stale,subject,'--- a/x\n+++ b/x\n',worker),
    run_check:()=>workspace.check(id,stale,subject,'default',worker),
    workspace_result:()=>workspace.result(id,stale,subject,worker),
    artifact_chunk:()=>workspace.chunk(id,stale,subject,'art_1',0,Buffer.from('x').toString('base64'),false,undefined,worker),
  };
  for(const [name,call] of Object.entries(calls)) {
    let error=null;
    try { await call(); } catch(e) { error=e; }
    assert(error,`${name} accepted the previous epoch's claim`);
    assert.match(String(error.message),refusedStale,`${name} refused the previous epoch for another reason: ${error.message}`);
  }
  // A rival worker identity with the current claim_id is refused too (the claim binds subject and worker).
  assert.throws(()=>store.progress(id,second.claim_id,'rival',subject,false,'rival'),/invalid claim|assignment not found/);
  // The current epoch acts.
  assert.equal(store.progress(id,second.claim_id,'current epoch works',subject,false,worker).recorded,true);
  assert.equal(store.db.prepare("SELECT COUNT(*) n FROM progress WHERE request_id=? AND (note LIKE 'late%' OR note LIKE 'CHECKPOINT%')").get(id).n,0,'a refused call wrote progress');
  pass(`a previous-epoch claim is refused at all ${Object.keys(calls).length} claim-edge entry points; the current epoch acts`);
  store.db.close();
} finally {
  fs.rmSync(home,{recursive:true,force:true});
}
