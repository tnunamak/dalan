import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Store } from '../../src/store.mjs';
import { gradeFile,gradeRun } from './grade-run.mjs';

const base=Date.parse('2026-01-01T00:00:00Z');
const ts=s=>new Date(base+s*1000).toISOString();
const opts={start:ts(0),claudePrefix:'session:claude:',codexPrefix:'session:codex:'};

test('exact Store copy grades pickup, matching checks, observed PR, and refuses to invent merge or human evidence',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'acceptance-grader-fixture-'));
  const dbFile=path.join(dir,'fixture.db');
  const {db}=new Store(':memory:',{now:()=>base});
  t.after(()=>{db.close();fs.rmSync(dir,{recursive:true,force:true})});
  const pay=JSON.stringify({inputs:[{github_repo:'example/inert',head_sha:'a'.repeat(40),pr_number:1}]});
  const job=db.prepare(`INSERT INTO assignments(request_id,payload,payload_hash,thread_id,environment_id,status,created_at,consumer,review)
    VALUES(?,?,'fixture','','',?,?,?,?)`);
  const ev=db.prepare(`INSERT INTO lifecycle_events(request_id,claim_id,type,at,actor,source,reason,worker)
    VALUES(?,?,?,?,'worker:fixture','live',?,'dot')`);
  const fin=db.prepare(`INSERT INTO reports(request_id,claim_id,outcome,summary,result,receipt_id,created_at)
    VALUES(?,?,'completed','fixture','fixture',?,?)`);
  job.run('claude_job','{}','finished',ts(1),'session:claude:fixture',0);
  job.run('codex_slow','{}','queued',ts(2),'session:codex:fixture',0);
  job.run('review_job',pay,'finished',ts(28),'session:reviewer:fixture',1);
  ev.run('claude_job','claim_good','claimed',ts(18),'new');
  ev.run('codex_slow','claim_slow','claimed',ts(183),'new');
  ev.run('review_job','claim_review','claimed',ts(29),'new');
  ev.run('review_job','claim_review','completed',ts(33),null);
  fin.run('claude_job','claim_good','receipt_good',ts(20));
  fin.run('review_job','claim_review','receipt_review',ts(33));
  db.prepare('INSERT INTO job_follows(request_id,prior_id,at) VALUES(?,?,?)').run('review_job','claude_job',ts(28));
  const digest='b'.repeat(64);
  db.prepare('INSERT INTO delegated_results(report_id,request_id,fields) VALUES(?,?,?)').run('receipt_good','claude_job',JSON.stringify({candidate:{tree_digest:digest}}));
  const check={verification:{state:'passed',plan:{id:'plan',version:1},checks:[{check_id:'unit',check_run_id:'run_1'}]},
    receipts:[{request_id:'claude_job',report_id:'receipt_good',candidate_tree_digest:digest,plan_id:'plan',plan_version:1,
      check_id:'unit',run_id:'run_1',state:'passed',exit_code:0,test_count:{tests:1,pass:1,fail:0}}]};
  db.prepare(`INSERT INTO delegated_result_obligations(report_id,request_id,kind,state,operation_id,receipt,created_at,updated_at)
    VALUES('receipt_good','claude_job','verification','done','receipt_good:verification',?,?,?)`).run(JSON.stringify(check),ts(20),ts(22));
  const url='https://github.com/example/inert/pull/1';
  db.prepare(`INSERT INTO publication_operations(op_id,request_id,generation,repo,intent_sha256,intent_fields,branch_ref,commit_oid,
    stage,terminal,terminal_ms,issue_deadline_ms,reconcile_deadline_ms,created_ms,pr_url)
    VALUES('claude_job~1','claude_job',1,'example/inert',?,'[]','refs/heads/dalan/fixture',?,'observed_draft','published',?,?,?,?,?)`)
    .run(digest,'a'.repeat(40),base+25_000,base+60_000,base+90_000,base+22_000,url);
  db.prepare(`INSERT INTO publication_observations(op_id,revision,at_ms,kind,stage,data) VALUES('claude_job~1',1,?,'draft','draft',?)`)
    .run(base+25_000,JSON.stringify({exact:true,attributable:true,pr_url:url}));
  db.prepare(`INSERT INTO fenced_call_refusals(request_id,claim_id,epoch,worker,tool,error,first_at,last_at)
    VALUES('codex_slow','claim_slow',1,'dot','finish','lease_expired',?,?)`).run(ts(190),ts(190));
  db.prepare('VACUUM INTO ?').run(dbFile);
  const original=fs.readFileSync(dbFile);
  const result=gradeFile(dbFile,opts);
  assert.deepEqual(fs.readFileSync(dbFile),original);
  assert.deepEqual(result,gradeRun(db,opts));
  const [good]=result.legs.claude.jobs;
  for(const key of ['submitted','pickup','tests','pull_request','worker_review']) assert.equal(good.criteria[key].status,'PASS',key);
  for(const key of ['wake_and_continue','merged','no_outside_intervention']) assert.equal(good.criteria[key].status,'PARTIAL',key);
  const [slow]=result.legs.codex.jobs;
  assert.equal(slow.criteria.pickup.status,'FAIL');
  assert.equal(slow.criteria.pickup.evidence.elapsed_ms,181_000);
  assert.equal(slow.refusals[0].code,'lease_expired');
  assert.equal(result.status,'FAIL');
  assert.match(result.evidence_limits.join(' '),/invalid_acceptance_checks/);
  assert.throws(()=>gradeRun(db,{...opts,codexPrefix:'session:'}),/nonoverlapping/);
  fs.writeFileSync(dbFile+'-wal','fixture-sidecar');
  assert.throws(()=>gradeFile(dbFile,opts),/without SQLite sidecars/);
});
