#!/usr/bin/env node
// Patch join (v3 H-42, H-15): per job, request -> sealed artifact -> eligible host selector -> actual run -> verified
// candidate -> push -> use, each link present, missing or not_applicable, with the first missing link and a summary.
// Store-level fixture; no service. The last test asks SQLite for the plan of every statement the join runs.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Store } from '../src/store.mjs';
import { QUERIES, LINKS, AUXILIARY_LINKS } from '../src/patch-join.mjs';

const T = n => new Date(Date.parse('2026-12-15T17:00:00Z') + n * 60000).toISOString();
function fixture() {
  const s = new Store(':memory:', { now: () => Date.parse('2026-12-15T18:00:00Z'), capacity: 8 });
  const d = s.db;
  const job = (id, { scope = 'implementation', execution = 'host', worker = 'host-a', review = 0, at = 0 } = {}) => {
    d.prepare(`INSERT INTO assignments(request_id,payload,payload_hash,thread_id,environment_id,status,created_at,review,target_worker,execution)
      VALUES(?,?,'h','t','e','finished',?,?,?,?)`).run(id, JSON.stringify({ execution_scope: scope }), T(at), review, worker, execution);
    d.prepare("INSERT INTO lifecycle_events(request_id,type,at,actor,source) VALUES(?,'queued',?,'owner','live')").run(id, T(at));
  };
  const artifact = (id, at) => d.prepare("INSERT INTO artifacts(id,request_id,claim_id,kind,path,size,sealed,created_at) VALUES(?,?,?,'patch',?,1,1,?)").run(`art-${id}`, id, `c-${id}`, `/p/${id}`, T(at));
  const claim = (id, at) => d.prepare('INSERT INTO claims(request_id,claimant,claim_id,claimed_at) VALUES(?,?,?,?)').run(id, 'w', `c-${id}`, T(at));
  // verified is reserved for a receipt-backed host verification (M-270): a passed report state alone is verification_state_passed.
  const report = (id, at, verification = 'passed', { host = true } = {}) => {
    if (verification === 'passed' && host) {
      d.prepare("INSERT INTO integration_candidates(candidate_id,request_id,kind,patch,patch_digest,patch_base_sha,target_sha,created_at) VALUES(?,?,'patch',x'00',?,?,?,?)")
        .run(`cand-${id}`, id, 'd'.repeat(64), 'a'.repeat(40), 'b'.repeat(40), T(at));
      d.prepare("INSERT INTO integration_verifications(verification_id,candidate_id,patch_digest,patch_base_sha,target_sha,target_ref,status,checks_json,recorded_at) VALUES(?,?,?,?,?,?,'verified','[]',?)")
        .run(`ver-${id}`, `cand-${id}`, 'd'.repeat(64), 'a'.repeat(40), 'b'.repeat(40), 'refs/heads/main', T(at));
    }
    d.prepare("INSERT INTO reports(request_id,claim_id,outcome,summary,result,receipt_id,created_at,late,worker) VALUES(?,?,'completed','s','r',?,?,0,'w')").run(id, `c-${id}`, `rcpt-${id}`, T(at));
    d.prepare('INSERT INTO delegated_results(report_id,request_id,fields) VALUES(?,?,?)').run(`rcpt-${id}`, id,
      JSON.stringify({ verification: { state: verification, checks: [{ check_run_id: `chk-${id}` }] }, landing: { state: 'not_requested' } }));
  };
  const push = (id, at) => d.prepare(`INSERT INTO publication_operations(op_id,request_id,generation,repo,intent_sha256,intent_fields,branch_ref,commit_oid,stage,terminal,terminal_ms,issue_deadline_ms,reconcile_deadline_ms,created_ms)
    VALUES(?,?,1,'o/r',?,'{}',?, 'abc','observed_draft','published',?,1,1,?)`).run(`op-${id}`, id, 'a'.repeat(64), `refs/heads/${id}`, Date.parse(T(at)), Date.parse(T(at)));
  // A row that ended at its reconcile deadline with the branch seen and the requested draft never opened (publication-operations sweep).
  const pushNoDraft = (id, at, detail) => d.prepare('UPDATE publication_operations SET stage=?,terminal_detail=? WHERE op_id=?').run('observed_branch', JSON.stringify(detail), `op-${id}`);
  const integrated = (id, at) => d.prepare("INSERT INTO lifecycle_events(request_id,type,at,actor,source) VALUES(?,'integrated',?,'owner','live')").run(id, T(at));
  return { s, d, job, artifact, claim, report, push, pushNoDraft, integrated };
}

test('a job with every link is a complete chain and is counted as verified then used', t => {
  const f = fixture(); t.after(() => f.d.close());
  f.job('full'); f.artifact('full', 1); f.claim('full', 1); f.report('full', 2); f.push('full', 3); f.integrated('full', 4);
  const out = f.s.patchJoin({ requestIds: ['full'] });
  const j = out.jobs[0];
  assert.equal(j.complete, true); assert.equal(j.first_missing, null);
  for (const l of ['request', 'artifact', 'selector', 'run', 'verified', 'push', 'use']) assert.equal(j.links[l].state, 'present', l);
  assert.equal(j.links.run.evidence.id, 'c-full'); assert.equal(j.links.run.evidence.at, T(1));
  assert.equal(j.links.verified.evidence.kind, 'host_verification'); assert.deepEqual(j.links.verification_state_passed.check_run_ids, ['chk-full']);
  assert.equal(j.links.use.evidence.kind, 'integrated_event');
  assert.deepEqual(out.summary, { jobs: 1, complete_chains: 1, draft_unmet: 0, verified: 1, verified_then_used: 1, verification_state_passed: 1, first_missing: {} });
});

test('a report that passed its own checks without a host receipt is labelled verification_state_passed beside the chain, never as verified', t => {
  const f = fixture(); t.after(() => f.d.close());
  f.job('weak'); f.artifact('weak', 1); f.claim('weak', 1); f.report('weak', 2, 'passed', { host: false }); f.push('weak', 3); f.integrated('weak', 4);
  const out = f.s.patchJoin({ requestIds: ['weak'] }), j = out.jobs[0];
  assert.equal(j.links.verified.state, 'missing'); assert.equal(j.first_missing, 'verified');
  assert.equal(j.links.verification_state_passed.state, 'present'); assert.deepEqual(j.links.verification_state_passed.check_run_ids, ['chk-weak']);
  assert.equal(LINKS.includes('verification_state_passed'), false, 'not a step of the chain');
  assert.deepEqual(AUXILIARY_LINKS, ['verification_state_passed'], 'a consumer of LINKS prints these after the chain');
  assert.equal(out.summary.verified, 0); assert.equal(out.summary.verification_state_passed, 1);
});

test('a verified patch nobody used reports use as the first missing link', t => {
  const f = fixture(); t.after(() => f.d.close());
  f.job('unused'); f.artifact('unused', 1); f.claim('unused', 1); f.report('unused', 2); f.push('unused', 3);
  const j = f.s.patchJoin({ requestIds: ['unused'] }).jobs[0];
  assert.equal(j.complete, false); assert.equal(j.first_missing, 'use'); assert.equal(j.use_state, 'unread');
});

test('summary counts chains, verified, verified then used, and the first missing link per job', t => {
  const f = fixture(); t.after(() => f.d.close());
  f.job('a'); f.artifact('a', 1); f.claim('a', 1); f.report('a', 2); f.push('a', 3); f.integrated('a', 4);   // complete, used after verified
  f.job('b'); f.artifact('b', 1); f.claim('b', 1); f.report('b', 2); f.push('b', 3);                          // verified, not used
  f.job('c'); f.artifact('c', 1); f.claim('c', 1); f.report('c', 2, 'failed');                                  // verification not passed
  f.job('d'); f.integrated('d', 4);                                                                            // used with no artifact
  f.job('ro', { scope: 'read-only' }); f.claim('ro', 1); f.integrated('ro', 2);                               // read-only: no patch links
  const out = f.s.patchJoin({ since: T(0), limit: 10 });
  assert.deepEqual(out.summary, { jobs: 5, complete_chains: 2, draft_unmet: 0, verified: 2, verified_then_used: 1, verification_state_passed: 2, first_missing: { use: 1, verified: 1, artifact: 1 } });
  const byId = Object.fromEntries(out.jobs.map(x => [x.request_id, x]));
  assert.equal(byId.ro.links.verified.state, 'not_applicable'); assert.equal(byId.ro.complete, true);
  assert.equal(byId.c.first_missing, 'verified'); assert.equal(byId.d.first_missing, 'artifact');
});

test('a branch published without the draft the job asked for says the draft is unmet (R-129)', t => {
  const f = fixture(); t.after(() => f.d.close());
  f.job('nodraft'); f.artifact('nodraft', 1); f.claim('nodraft', 1); f.report('nodraft', 2); f.push('nodraft', 3);
  f.pushNoDraft('nodraft', 3, { stage: 'observed_branch', bound: 'reconcile_deadline', draft: 'not_created' });
  f.job('drafted'); f.artifact('drafted', 1); f.claim('drafted', 1); f.report('drafted', 2); f.push('drafted', 3);
  f.job('proved'); f.artifact('proved', 1); f.claim('proved', 1); f.report('proved', 2); f.push('proved', 3);
  f.pushNoDraft('proved', 3, { stage: 'branch', draft: 'proved_nonapplication' });
  f.integrated('nodraft', 4); f.integrated('drafted', 4); f.integrated('proved', 4);
  const out = f.s.patchJoin({ requestIds: ['nodraft', 'drafted', 'proved'] });
  const [nodraft, drafted, proved] = out.jobs;
  assert.equal(nodraft.links.push.state, 'present'); assert.equal(nodraft.links.push.draft, 'unmet');
  assert.equal(proved.links.push.draft, 'unmet');
  assert.equal(drafted.links.push.draft, undefined, 'a publication with its draft is not marked');
  // An unmet draft excludes the chain from complete, even with every other link present.
  assert.equal(nodraft.complete, false); assert.equal(nodraft.first_missing, 'draft');
  assert.equal(proved.complete, false); assert.equal(proved.first_missing, 'draft');
  assert.equal(drafted.complete, true); assert.equal(drafted.first_missing, null);
  assert.equal(out.summary.draft_unmet, 2); assert.equal(out.summary.complete_chains, 1);
  assert.deepEqual(out.summary.first_missing, { draft: 2 });
});

test('an unknown request id is a missing request, not an error', t => {
  const f = fixture(); t.after(() => f.d.close());
  const j = f.s.patchJoin({ requestIds: ['nope'] }).jobs[0];
  assert.equal(j.first_missing, 'request');
});

test('every statement the join runs searches an index; none scans a table', t => {
  const f = fixture(); t.after(() => f.d.close());
  const seen = [];
  for (const [name, sql] of Object.entries(QUERIES)) {
    const params = name === 'drive' ? ['x', 5] : name === 'boundArtifact' ? ['x','x','x',1,'x','x'] : name === 'hostVerified' ? ['x','x','x','x'] : ['x'];
    const plan = f.d.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params).map(r => r.detail);
    seen.push(name);
    assert.ok(plan.some(p => /^SEARCH /.test(p)), `${name} has no SEARCH: ${plan.join(' | ')}`);
    assert.ok(!plan.some(p => /^SCAN /.test(p)), `${name} scans: ${plan.join(' | ')}`);
  }
  assert.ok(seen.length >= 12, seen.join());
});

test('designated sealed patch wins over the earlier Workspace artifact and stale verification',t=>{
  const f=fixture();t.after(()=>f.d.close());
  const id='artifact-binding'; f.job(id); f.claim(id,1); f.report(id,3);
  f.artifact(id,1);
  f.job('before-report'); f.artifact('before-report',1);
  assert.equal(f.s.patchJoin({requestIds:['before-report']}).jobs[0].links.artifact.state,'missing');
  const later={artifact_id:'art_later_fixture',sha256:'c'.repeat(64),size:12,kind:'patch'};
  f.d.prepare("INSERT INTO artifacts(id,request_id,claim_id,origin_claim_id,origin_epoch,kind,path,size,sha256,sealed,created_at) VALUES(?,?,?,?,1,'patch','/fixture/never-read',?,?,1,?)")
    .run(later.artifact_id,id,'c-'+id,'c-'+id,later.size,later.sha256,T(3));
  f.d.prepare("UPDATE reports SET workspace_evidence=? WHERE request_id=?").run(JSON.stringify({patch_artifact:later,diff_sha256:later.sha256}),id);
  const insert=f.d.prepare("INSERT OR REPLACE INTO delegated_result_receipts(report_id,request_id,body) VALUES(?,?,?)");
  insert.run('rcpt-'+id,id,JSON.stringify({candidate:later}));
  const linked=()=>f.s.patchJoin({requestIds:[id]}).jobs[0].links;
  assert.equal(linked().artifact.evidence.id,later.artifact_id,'the initial workspace artifact is not the deliverable');
  assert.equal(linked().artifact.sha256,later.sha256);
  assert.equal(linked().verified.state,'missing','verification of an older digest is not carried forward');
  insert.run('rcpt-'+id,id,JSON.stringify({candidate:{...later,sha256:'f'.repeat(64)}}));
  assert.deepEqual(linked().artifact,{state:'missing',code:'patch_artifact_mismatch'},'receipt mismatch never falls back to the first artifact');
  insert.run('rcpt-'+id,id,JSON.stringify({candidate:later}));
  f.d.prepare("UPDATE artifacts SET sha256=? WHERE id=?").run('f'.repeat(64),later.artifact_id);
  assert.deepEqual(linked().artifact,{state:'missing',code:'patch_artifact_binding_unverified'});
});
