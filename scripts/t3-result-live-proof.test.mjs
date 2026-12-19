import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,readFileSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

test('T3 dry-run uses only a scoped scratch database and no legacy CLI', t=>{
  const root=realpathSync(mkdtempSync(join(tmpdir(),'t3-proof-preview-')));
  const path=join(root,'receiver.sqlite'), db=new DatabaseSync(path);
  t.after(()=>{ db.close();rmSync(root,{recursive:true,force:true}); });
  db.exec(`
    CREATE TABLE projection_projects(project_id,workspace_root,deleted_at);
    CREATE TABLE orchestration_command_receipts(command_id,aggregate_id,command_type,result_sequence,status);
    CREATE TABLE orchestration_v2_projection_threads(thread_id,project_id,archived_at,deleted_at);
    CREATE TABLE orchestration_v2_projection_runs(thread_id,status);
    CREATE TABLE orchestration_v2_projection_messages(thread_id,message_id);
    CREATE TABLE orchestration_v2_effect_outbox(thread_id,effect_type);
    INSERT INTO orchestration_v2_projection_threads VALUES ('fixture-scratch','fixture-project',NULL,NULL);
  `);
  db.prepare('INSERT INTO projection_projects VALUES (?,?,NULL)').run('fixture-project',root);
  const script=fileURLToPath(new URL('./t3-result-live-proof.mjs',import.meta.url));
  const preview=()=>spawnSync(process.execPath,[script,'--project-id','fixture-project','--environment-id','fixture-env',
    '--database',path,'--repo-root',root,'--thread-id','fixture-scratch','--t3-command',join(root,'missing-t3')],
    {encoding:'utf8',env:{...process.env,T3CODE_HOME:join(root,'missing-profile')}});
  const original=readFileSync(path), ok=preview();
  assert.equal(ok.status,0,ok.stderr);
  const result=JSON.parse(ok.stdout);
  assert.equal(result.mode,'dry-run');
  assert.equal(result.status,'supplied_snapshot_matches_unverified');
  assert.equal(result.runtimeBindingVerified,false);
  assert.equal(result.dispatched,false);
  assert.equal(result.t3Home,join(root,'missing-profile'));
  assert.equal(result.t3HomeVerified,false);
  assert.equal(result.wouldDispatchTwiceWithDeferStart,false);
  assert.equal(result.executeAvailable,false);
  assert.equal(result.scratchThreadId,'fixture-scratch');
  assert.equal(result.authIssued,false);
  assert.equal(result.acceptanceProved,false);
  assert.deepEqual(readFileSync(path),original);
  db.exec("INSERT INTO orchestration_v2_projection_messages VALUES ('fixture-scratch','prior-fixture-message')");
  assert.equal(preview().status,1,'refuse an existing unrelated message');
  db.exec("DELETE FROM orchestration_v2_projection_messages; UPDATE orchestration_v2_projection_threads SET project_id='other-fixture'");
  assert.equal(preview().status,1,'refuse a scratch thread from another project');
});

test('T3 live proof refuses before inspecting any supplied runtime target', () => {
  const script=fileURLToPath(new URL('./t3-result-live-proof.mjs',import.meta.url));
  // No target or executable is supplied: this fixture cannot start or contact a runtime.
  const refused=spawnSync(process.execPath,[script,'--execute','--resume'],{encoding:'utf8'});
  assert.equal(refused.status,2,refused.stderr);
  assert.deepEqual(JSON.parse(refused.stderr.trim().split('\n').find(line=>line.startsWith('{')) ?? '{}'),{
    status:'refused',code:'trusted_runtime_binding_unavailable',phase:'preflight',
    interim:true,executeAvailable:false,
    nextStep:'Re-add --execute only with an independently bound trusted receiver; until then this proof cannot pass.',
    dispatched:false,authIssued:false,acceptanceProved:false,
  });
  assert.equal(refused.stdout,'');
});
