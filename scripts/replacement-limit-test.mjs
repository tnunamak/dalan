#!/usr/bin/env node
// H-13: a job that ended with no patch gets one linked replacement per lineage, and only once its effects are settled.
// Real Store on a temp SQLite file. Live corrections (queued/claimed prior, withdraw_prior) keep their old behaviour.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store.mjs';

const assignment=id=>({schema_version:1,request_id:id,brief:'replacement fixture',inputs:[],expected_output:'one result',execution_scope:'read-only'});
const revises=(priorId,extra={})=>({prior_id:priorId,prior_token:'o',...extra});
const pass=message=>console.log(`PASS ${message}`);
const root=fs.mkdtempSync(path.join(process.env.DOT_BRIDGE_TEST_TMP??os.tmpdir(),'rl-'));
const s=new Store(path.join(root,'bridge.db'));
const submit=(id,{m=null,rev=null,key=null}={})=>s.submit(assignment(id),{mode:'none'},null,'o',false,null,'normal',m,assignment(id),null,undefined,null,'none',null,null,key,null,null,null,null,null,rev);
const meta=revision=>({objective_key:'ctx:h13',revision,task_kind:'fix',source:'agent'});
const end=(id,outcome)=>{ const g=s.claim(id,'W1','local-principal',100); s.finish(id,g.claim_id,outcome,`${outcome} summary`,`${outcome} result`); };
const refused=(fn,code)=>assert.throws(fn,e=>e.message.startsWith(code),code);
try {
  // A: terminal no-patch (a failed job). B replaces it; a second replacement C is refused.
  submit('rl_parent_a_0001'); end('rl_parent_a_0001','failed');
  const b=submit('rl_repl_b_00001',{m:meta('r2'),rev:revises('rl_parent_a_0001')});
  assert.ok(b.request_id); pass('terminal no-patch parent: first replacement admitted');
  refused(()=>submit('rl_repl_c_00001',{m:meta('r3'),rev:revises('rl_parent_a_0001')}),'replacement_already_linked');
  assert.match((()=>{ try { submit('rl_repl_c_00001',{m:meta('r3'),rev:revises('rl_parent_a_0001')}); } catch(e) { return e.message; } })(),/already has the replacement rl_repl_b_00001/);
  assert.equal(s.db.prepare('SELECT count(*) n FROM assignments WHERE request_id=?').get('rl_repl_c_00001').n,0,'the refused job is not stored');
  pass('second replacement of the same parent refused (replacement_already_linked)');

  // B finishes with no patch: correcting B is refused, the lineage has its one replacement.
  end('rl_repl_b_00001','failed');
  refused(()=>submit('rl_repl_d_00001',{m:meta('r4'),rev:revises('rl_repl_b_00001')}),'replacement_limit');
  pass('replacement of a replacement refused (lineage cap)');

  // Replay of B's exact submit returns its original receipt, not a refusal.
  const again=submit('rl_repl_b_00001',{m:meta('r2'),rev:revises('rl_parent_a_0001')});
  assert.equal(again.request_id,'rl_repl_b_00001'); assert.equal(again.duplicate,true);
  pass('replay of an admitted replacement returns its receipt');

  // F: unsettled effects (an uncertain result delivery) block the replacement until reconciled.
  submit('rl_parent_f_0001'); end('rl_parent_f_0001','failed');
  s.db.prepare("INSERT INTO notifications(id,kind,request_id,body,state,created_at) VALUES('rl_uncertain_01','result','rl_parent_f_0001','{}','uncertain',?)").run(s.stamp());
  refused(()=>submit('rl_f_fix1_00001',{m:meta('f2'),rev:revises('rl_parent_f_0001')}),'replacement_prior_effects_unknown');
  s.db.prepare("UPDATE notifications SET state='delivered' WHERE id='rl_uncertain_01'").run();
  submit('rl_f_fix1_00001',{m:meta('f2'),rev:revises('rl_parent_f_0001')});
  pass('uncertain delivery refused, then admitted after reconcile');

  // G: a check sandbox not proven stopped blocks it too.
  // v3 W1.1 (target-architecture-v3.md line 104): an exact-ID claim cannot bypass the chosen order; cancel the queued fixture job so the next claim is the head.
  s.cancel('rl_f_fix1_00001');
  submit('rl_parent_g_0001'); const gg=s.claim('rl_parent_g_0001','W1','local-principal',100);
  s.db.prepare("INSERT INTO check_jobs(id,request_id,claim_id,check_id,diff_sha256,status,started_at,stop_verified) VALUES('rl_check_g1','rl_parent_g_0001',?,'fixture',?,'running',?,NULL)").run(gg.claim_id,'a'.repeat(64),s.stamp());
  s.finish('rl_parent_g_0001',gg.claim_id,'failed','failed','failed');
  refused(()=>submit('rl_g_fix1_00001',{m:meta('g2'),rev:revises('rl_parent_g_0001')}),'replacement_prior_effects_unknown');
  s.db.prepare("UPDATE check_jobs SET status='completed',stop_verified=1 WHERE id='rl_check_g1'").run();
  submit('rl_g_fix1_00001',{m:meta('g2'),rev:revises('rl_parent_g_0001')});
  pass('check sandbox not proven stopped refused, then admitted once proven');

  // H: a queued parent revised with withdraw_prior keeps its behaviour (live correction, not capped), and its withdrawn
  // prior does not count as a terminal no-patch parent for the lineage cap.
  submit('rl_parent_h_0001');
  submit('rl_h_fix1_00001',{m:meta('h2'),rev:revises('rl_parent_h_0001',{withdraw_prior:true}),key:'rl-h-key-0001'});
  assert.equal(s.get('rl_parent_h_0001').status,'cancelled');
  // v3 W1.1 (target-architecture-v3.md line 104): an exact-ID claim cannot bypass the chosen order; cancel the queued g replacement so h is the head.
  s.cancel('rl_g_fix1_00001');
  end('rl_h_fix1_00001','failed');
  submit('rl_h_fix2_00001',{m:meta('h3'),rev:revises('rl_h_fix1_00001')});
  pass('queued parent with withdraw_prior unchanged; a withdrawn prior does not use up the lineage cap');
} finally { s.db.close(); fs.rmSync(root,{recursive:true,force:true}); }
