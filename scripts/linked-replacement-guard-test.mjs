#!/usr/bin/env node
// v3 P3 (row A-27): a requester may make ONE linked replacement (a `revises` correction) of a job that already ended with no
// patch. Refused with a typed error and no stored work: a replacement of a job whose result carries a patch, and a second
// replacement of the same job. A correction of a job that has not ended is v3 T6 and stays allowed; an exact retry of the
// replacement returns its original receipt.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { Store } from '../src/store.mjs';
import { LINKED_REPLACEMENTS_PER_TERMINAL_JOB } from '../src/linked-replacement.mjs';
import { retainLifecycle } from '../src/lifecycle.mjs';
import { artifactSecretRule, registerSecret } from '../src/redaction.mjs';
import { heldPlaceNext } from '../src/secret-place.mjs';

const assignment=id=>({schema_version:1,request_id:id,brief:'replacement fixture',inputs:[],expected_output:'one result',execution_scope:'read-only'});
const meta=(revision,key)=>({objective_key:key,revision,task_kind:'fix',source:'agent'});
// Store.submit arguments: 8 meta, 22 revises, 23 follows.
const submit=(s,id,owner,{m=null,revises=null,follows=null}={})=>s.submit(assignment(id),{mode:'none'},null,owner,false,null,'normal',m,assignment(id),null,undefined,null,'none',null,null,null,null,null,null,null,null,revises,follows);
const link=(prior,token)=>({prior_id:prior,prior_token:token});
const pass=message=>console.log(`PASS ${message}`);

assert.equal(LINKED_REPLACEMENTS_PER_TERMINAL_JOB,1);
const root=fs.mkdtempSync(path.join(process.env.DOT_BRIDGE_TEST_TMP??os.tmpdir(),'lr-'));
let now=Date.parse('2026-12-18T22:00:00Z');
const s=new Store(path.join(root,'bridge.db'),{now:()=>now});
const rows=()=>JSON.stringify([s.db.prepare('SELECT count(*) n FROM assignments').get().n,s.db.prepare('SELECT * FROM job_revisions ORDER BY rowid').all().map(r=>({...r})),s.db.prepare('SELECT count(*) n FROM lifecycle_events').get().n]);
const claim=id=>s.claim(id,'W1','local-principal',100);
const end=(id,outcome='completed')=>s.finish(id,claim(id).claim_id,outcome,outcome==='blocked'?'reason: other, fixture blocked ending':'ended','no patch');
const refused=(fn,pattern,why)=>{ const before=rows(); assert.throws(fn,pattern,why); assert.equal(rows(),before,`${why}: stored nothing`); };
try {
  // ---- Allowed: the first replacement of an ended job with no patch.
  submit(s,'lr_a_prior_0001','oa',{m:meta('r1','ctx:a')}); end('lr_a_prior_0001','blocked');
  const first=submit(s,'lr_a_repl_0001','na',{m:meta('r2','ctx:a'),revises:link('lr_a_prior_0001','oa')});
  assert.equal(first.status,'queued');
  assert.equal(s.get('lr_a_prior_0001').revised_by.request_id,'lr_a_repl_0001');
  pass('allowed: one linked replacement of an ended job with no patch');

  // ---- Exact retry of the same replacement is idempotent, also after it exists.
  const before=rows();
  const retry=submit(s,'lr_a_repl_0001','na',{m:meta('r2','ctx:a'),revises:link('lr_a_prior_0001','oa')});
  assert.equal(retry.duplicate,true); assert.equal(retry.request_id,'lr_a_repl_0001'); assert.equal(rows(),before);
  pass('an exact retry of the replacement returns the original and stores nothing');

  // ---- Refused: a second replacement of the same ended job.
  refused(()=>submit(s,'lr_a_repl_0002','nb',{m:meta('r3','ctx:a'),revises:link('lr_a_prior_0001','oa')}),/replacement_already_linked: lr_a_prior_0001 already has the replacement lr_a_repl_0001/,'second replacement');
  pass('refused: a second replacement of the same job (replacement_already_linked)');

  // ---- A withdrawn replacement never carried the work, so the slot is free again.
  s.cancel('lr_a_repl_0001','withdrawn');
  assert.equal(submit(s,'lr_a_repl_0003','nc',{m:meta('r4','ctx:a'),revises:link('lr_a_prior_0001','oa')}).status,'queued');
  pass('a cancelled replacement does not use the one replacement');
  // Clear the queue: the fair service order grants only the job that is next, and later scenarios claim their own priors.
  s.cancel('lr_a_repl_0003','withdrawn');

  // ---- M-214: a T6 correction sent before the job ended does not use the one replacement.
  submit(s,'lr_g_prior_0001','og',{m:meta('r1','ctx:g')});
  assert.equal(submit(s,'lr_g_corr_0001','ng',{m:meta('r2','ctx:g'),revises:link('lr_g_prior_0001','og')}).status,'queued');
  end('lr_g_prior_0001','blocked');
  const priorReport=s.get('lr_g_prior_0001').report;
  assert.equal(s.db.prepare('SELECT at FROM job_revisions WHERE request_id=?').get('lr_g_corr_0001').at,priorReport.created_at,'preterminal correction and report share the same millisecond');
  refused(()=>submit(s,'lr_g_wrong_0001','foreign',{m:meta('r3','ctx:g'),revises:link('lr_g_prior_0001','wrong-scope')}),/prior|owner|token/i,'a foreign capability cannot replace the prior');
  assert.equal(submit(s,'lr_g_repl_0001','ng',{m:meta('r3','ctx:g'),revises:link('lr_g_prior_0001','og')}).status,'queued','first post-terminal correction is the replacement');
  refused(()=>submit(s,'lr_g_repl_0002','ng',{m:meta('r4','ctx:g'),revises:link('lr_g_prior_0001','og')}),/replacement_already_linked: lr_g_prior_0001 already has the replacement lr_g_repl_0001/,'second post-terminal replacement');
  assert.equal(s.get('lr_g_prior_0001').report.receipt_id,priorReport.receipt_id);
  assert.equal(s.get('lr_g_prior_0001').use_states.used.value,false,'replacement is not proof of result use');
  pass('M-214: one post-terminal replacement, even when the earlier correction shared the same millisecond');
  s.cancel('lr_g_corr_0001','withdrawn'); s.cancel('lr_g_repl_0001','withdrawn');

  // ---- M-215: a completed (read-only, no patch) job is not terminal-no-patch, so the cap does not apply.
  submit(s,'lr_h_prior_0001','oh',{m:meta('r1','ctx:h')}); end('lr_h_prior_0001');
  assert.equal(submit(s,'lr_h_corr_0001','nh',{m:meta('r2','ctx:h'),revises:link('lr_h_prior_0001','oh')}).status,'queued');
  assert.equal(submit(s,'lr_h_corr_0002','nh',{m:meta('r3','ctx:h'),revises:link('lr_h_prior_0001','oh')}).status,'queued','completed prior: second correction not capped');
  pass('M-215: completed no-patch prior is not capped (store terminalNoPatch)');
  s.cancel('lr_h_corr_0001','withdrawn'); s.cancel('lr_h_corr_0002','withdrawn');

  // ---- Refused: the ended job's result carries a sealed patch. The patch stays decidable.
  submit(s,'lr_b_prior_0001','ob',{m:meta('r1','ctx:b')}); end('lr_b_prior_0001');
  s.db.prepare("INSERT INTO artifacts(id,request_id,claim_id,kind,path,size,sha256,sealed,created_at) VALUES('art_lr_b','lr_b_prior_0001','c1',?,?,1,?,1,?)").run('patch',path.join(root,'lr_b.patch'),'a'.repeat(64),new Date().toISOString());
  refused(()=>submit(s,'lr_b_repl_0001','nb',{m:meta('r2','ctx:b'),revises:link('lr_b_prior_0001','ob')}),/replacement_prior_has_patch: lr_b_prior_0001 ended with a patch/,'prior with a patch');
  assert.equal(s.get('lr_b_prior_0001').revised_by,null);
  assert.equal(s.decide('lr_b_prior_0001','accepted').decision,'accepted','the refused replacement left the patch unstale');
  pass('refused: replacing a job whose result carries a patch (replacement_prior_has_patch); the patch is still decidable');

  // ---- Allowed: Dalan itself holds the patch back, so nobody can apply it, and its advice is to ask for a correction.
  const patchFile=(name,added)=>{ const file=path.join(root,name), bytes=Buffer.from(`diff --git a/a.md b/a.md\n--- a/a.md\n+++ b/a.md\n@@ -1 +1 @@\n-one\n+${added}\n`); fs.writeFileSync(file,bytes); return [file,bytes.length,createHash('sha256').update(bytes).digest('hex')]; };
  const login=`use ${'Bea'}rer ${'k7Q2'.repeat(9)}`;
  const withPatch=(n,...files)=>{ submit(s,`lr_held_${n}_prior`,'ok',{m:meta('r1',`ctx:held${n}`)}); end(`lr_held_${n}_prior`);
    files.forEach((file,i)=>s.db.prepare("INSERT INTO artifacts(id,request_id,claim_id,kind,path,size,sha256,sealed,created_at) VALUES(?,?,'c1','patch',?,?,?,1,?)").run(`art_held_${n}_${i}`,`lr_held_${n}_prior`,...file,new Date(now).toISOString())); };
  const correct=n=>submit(s,`lr_held_${n}_corrected`,'nk',{m:meta('r2',`ctx:held${n}`),revises:link(`lr_held_${n}_prior`,'ok')});
  assert.ok(artifactSecretRule(fs.readFileSync(patchFile('fixture.patch',login)[0])),'the fixture is a patch that Dalan holds back');
  withPatch('a',patchFile('held.patch',login));
  assert.match(heldPlaceNext({rule:'bearer_credential',line:1,change:'added'},'dalan correct lr_held_a_prior'),/^Ask the worker for a correction with dalan correct lr_held_a_prior:/);
  assert.equal(correct('a').status,'queued','the printed advice works');
  assert.equal(s.get('lr_held_a_prior').revised_by.request_id,'lr_held_a_corrected');
  refused(()=>submit(s,'lr_held_a_again','nk',{m:meta('r3','ctx:helda'),revises:link('lr_held_a_prior','ok')}),/replacement_already_linked: lr_held_a_prior already has the replacement lr_held_a_corrected/,'a held-back patch gives one replacement, not many');
  s.cancel('lr_held_a_corrected','withdrawn');
  withPatch('b',patchFile('good.patch','two'));
  refused(()=>correct('b'),/replacement_prior_has_patch/,'a usable patch stays protected');
  withPatch('c',patchFile('held2.patch',login),patchFile('good2.patch','two'));
  refused(()=>correct('c'),/replacement_prior_has_patch/,'one usable patch beside a held one stays protected');
  // Held back a moment ago, usable now: the verdict is taken again when the correction comes. A bridge that starts again without the
  // registered word finds nothing in the same bytes, so there the patch is protected.
  const word=`fixture${'q8Wz'.repeat(6)}`, meantime=patchFile('meantime.patch',word); withPatch('f',meantime);
  assert.equal(artifactSecretRule(fs.readFileSync(meantime[0])),null); registerSecret(word); assert.ok(artifactSecretRule(fs.readFileSync(meantime[0])),'held back in this process');
  const restarted=spawnSync(process.execPath,['--input-type=module','-e',`import {DatabaseSync} from 'node:sqlite'; import {assertLinkedReplacementAllowed as check} from ${JSON.stringify(new URL('../src/linked-replacement.mjs',import.meta.url).href)};
    try { check(new DatabaseSync(${JSON.stringify(path.join(root,'bridge.db'))},{readOnly:true}),'lr_held_f_prior','finished','lr_held_f_corrected'); console.log('allowed'); } catch(error) { console.log(error.message); }`],{encoding:'utf8'});
  assert.match(restarted.stdout,/^replacement_prior_has_patch: lr_held_f_prior/,restarted.stderr);
  const kept=()=>JSON.stringify([s.db.prepare("SELECT * FROM artifacts WHERE request_id='lr_held_f_prior'").all(),s.db.prepare("SELECT * FROM reports WHERE request_id='lr_held_f_prior'").all(),fs.readFileSync(meantime[0],'utf8')]), records=kept();
  assert.equal(correct('f').status,'queued'); assert.equal(kept(),records,'the corrected job keeps its patch and its report'); s.cancel('lr_held_f_corrected','withdrawn');
  // Only the patch that the report names can be applied: an older one from a passed check does not count.
  const names=(n,i)=>s.db.prepare("UPDATE reports SET workspace_evidence=json_object('patch_artifact',json_object('artifact_id',?)) WHERE request_id=?").run(`art_held_${n}_${i}`,`lr_held_${n}_prior`);
  names('c',1); refused(()=>correct('c'),/replacement_prior_has_patch/,'the named patch is usable');
  names('c',0); assert.equal(correct('c').status,'queued','the named patch is held back, an older clean one is not offered');
  s.cancel('lr_held_c_corrected','withdrawn');
  const linked=patchFile('target.patch',login), link2=path.join(root,'link.patch'); fs.symlinkSync(linked[0],link2); withPatch('e',[link2,linked[1],linked[2]]);
  refused(()=>correct('e'),/replacement_prior_has_patch/,'a link instead of the sealed file proves nothing');
  const changed=patchFile('changed.patch',login); fs.appendFileSync(changed[0],'more'); withPatch('d',changed);
  refused(()=>correct('d'),/replacement_prior_has_patch/,'bytes that are not the sealed ones prove nothing');
  pass('allowed: a correction of a patch that Dalan holds back; a usable, missing or changed patch stays protected');

  // ---- Not restricted: v3 T6 corrects a job that has not ended, queued or claimed, even with a sealed patch on the claim.
  submit(s,'lr_d_prior_0001','od',{m:meta('r1','ctx:d')}); claim('lr_d_prior_0001'); // claimed before c queues, so it is next in the fair order
  submit(s,'lr_c_prior_0001','oc',{m:meta('r1','ctx:c')});
  assert.equal(submit(s,'lr_c_repl_0001','nc',{m:meta('r2','ctx:c'),revises:link('lr_c_prior_0001','oc')}).status,'queued');
  assert.equal(submit(s,'lr_c_repl_0002','nd',{m:meta('r3','ctx:c'),revises:link('lr_c_prior_0001','oc')}).status,'queued','T6: several corrections of a queued job');
  assert.equal(submit(s,'lr_d_repl_0001','nd',{m:meta('r2','ctx:d'),revises:link('lr_d_prior_0001','od')}).status,'queued');
  pass('a correction of a job that has not ended (T6) is not restricted');

  // ---- The ordinary follow-up keeps its own rule: a predecessor that has not ended is refused; one that ended is allowed with a patch.
  refused(()=>submit(s,'lr_e_follow_0001','of',{follows:link('lr_c_prior_0001','oc')}),/follows predecessor must be finished/,'follows a job that has not ended');
  assert.equal(submit(s,'lr_e_follow_0002','of',{follows:link('lr_b_prior_0001','ob')}).status,'queued');
  pass('follows: refuses a predecessor that has not ended; follow-up of a job with a patch is unchanged');

  // ---- A cancelled job may be continued, unless its worker refused it: that stays the owner's decision.
  for(const [n,reason] of ['owner asked for it','expired','allowance_used_up: W1 said its allowance is used up'].entries()) {
    submit(s,`lr_go_on_prior_${n}`,'og'); s.cancel(`lr_go_on_prior_${n}`,reason);
    assert.equal(submit(s,`lr_go_on_next_${n}`,'oh',{follows:link(`lr_go_on_prior_${n}`,'og')}).status,'queued');
  }
  for(const [n,reason] of ['safety_refusal: W1 refused it','refusal: W1 refused it'].entries()) {
    submit(s,`lr_refused_prior_${n}`,'oi'); s.cancel(`lr_refused_prior_${n}`,reason);
    refused(()=>submit(s,`lr_refused_next_${n}`,'oj',{follows:link(`lr_refused_prior_${n}`,'oi')}),/follows predecessor was refused by its worker/,'follows a refused job');
  }
  pass('follows: a cancelled job may be continued, a job that its worker refused may not');

  // ---- An ended (cancelled) job with no patch also gets one replacement.
  submit(s,'lr_f_prior_0001','oe',{m:meta('r1','ctx:f')}); s.cancel('lr_f_prior_0001','withdrawn');
  assert.equal(submit(s,'lr_f_repl_0001','nf',{m:meta('r2','ctx:f'),revises:link('lr_f_prior_0001','oe')}).status,'queued');
  refused(()=>submit(s,'lr_f_repl_0002','ng',{m:meta('r3','ctx:f'),revises:link('lr_f_prior_0001','oe')}),/replacement_already_linked/,'second replacement of a cancelled job');
  pass('a cancelled job gets one replacement');

  // Same-time legacy records are conservative when their exact event ordering has been rolled up.
  for(const id of ['lr_c_repl_0001','lr_c_repl_0002','lr_d_repl_0001','lr_e_follow_0002','lr_f_repl_0001'])
    s.cancel(id,'withdrawn');
  // The fair service order grants only the oldest queued job: clear the still-queued prior of the T6 scenario so the roll-up prior is next.
  s.cancel('lr_c_prior_0001','withdrawn');
  submit(s,'lr_roll_prior','or',{m:meta('r1','ctx:roll')});
  submit(s,'lr_roll_correction','nr',{m:meta('r2','ctx:roll'),revises:link('lr_roll_prior','or')});
  end('lr_roll_prior','blocked');
  now+=2*86400000;
  assert.ok(retainLifecycle(s,1).rolled_up>0);
  refused(()=>submit(s,'lr_roll_replacement','rr',{m:meta('r3','ctx:roll'),revises:link('lr_roll_prior','or')}),/replacement_already_linked/,'missing exact order evidence remains conservative');
  pass('without retained ordering evidence the guard still refuses another attempt');
} finally { try { s.db.close(); } catch {} fs.rmSync(root,{recursive:true,force:true}); }
