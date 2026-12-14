import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';

// run_check dedupe: repeats during a running check must not queue new checks;
// a workspace change queues exactly one follow-up; after the first ends a new
// call takes the fresh-start path (activeCheckReply returns null).
test('run_check dedupes running check, queues one on workspace change, fresh after end',async()=>{
  const home=await mkdtemp(join(tmpdir(),'run-check-dedupe-'));
  const old=process.env.DALAN_WORKSPACE_ROOT;
  process.env.DALAN_WORKSPACE_ROOT=join(home,'workspace');
  let store;
  try {
    const {Store}=await import('./store.mjs');
    const {Workspace}=await import('./workspace.mjs');
    store=new Store(join(home,'bridge.db'));
    const ws=new Workspace(store,false);
    const id='run_check_dedupe_fixture';
    store.submit({schema_version:1,request_id:id,brief:'dedupe fixture',expected_output:'patch',
      execution_scope:'implementation',scope_paths:['.'],
      inputs:[{github_repo:'example-owner/fixture',base_sha:'a'.repeat(40)}]},{mode:'none'},null,'dot');
    const claim=store.claim(id,'fixture','subject',99).claim_id;
    const runningId='check_running_fixture';
    store.db.prepare('INSERT INTO check_jobs(id,request_id,claim_id,check_id,diff_sha256,status,started_at) VALUES(?,?,?,?,?,?,?)')
      .run(runningId,id,claim,'default','diff-before','running',new Date().toISOString());
    ws.activeChecks.add(id);
    ws.activeCheckSelections.set(id,JSON.stringify(null));
    let release; const runningWork=new Promise(resolve=>{release=resolve;});
    ws.checkEffects.set(id,runningWork);
    const started=[];
    const queueCheck=async queuedId=>{
      started.push(queuedId);
      store.db.prepare("UPDATE check_jobs SET status='completed',finished_at=? WHERE id=? AND status='queued'")
        .run(new Date().toISOString(),queuedId);
      return {check_run_id:queuedId,status:'running'};
    };
    const reply=(diff,testFiles)=>ws.activeCheckReply(id,claim,'subject','dot','default',testFiles,diff,queueCheck);
    const rows=()=>store.db.prepare('SELECT id,status FROM check_jobs WHERE request_id=? ORDER BY started_at,id').all(id);

    // Repeated calls on the same workspace state: same id, no new check.
    for(let i=0;i<3;i++) {
      const r=reply('diff-before',undefined);
      assert.equal(r.check_run_id,runningId);
      assert.equal(r.status,'running');
      assert.equal(r.deduplicated,true);
      assert.equal(r.workspace_changed,false);
      assert.match(r.guidance,/poll workspace_result/);
    }
    assert.equal(rows().length,1);

    // Workspace changed: exactly one queued check, repeats return its id.
    const queued=reply('diff-after',undefined);
    assert.equal(queued.status,'queued');
    assert.equal(queued.workspace_changed,true);
    assert.equal(queued.running_check_run_id,runningId);
    assert.notEqual(queued.check_run_id,runningId);
    for(const diff of ['diff-after','diff-after-again']) {
      const r=reply(diff,undefined);
      assert.equal(r.check_run_id,queued.check_run_id);
      assert.equal(r.status,'queued');
      assert.equal(r.deduplicated,true);
    }
    // A different test selection also dedupes onto the single pending check.
    assert.equal(reply('diff-after',['src/x.test.mjs']).check_run_id,queued.check_run_id);
    assert.equal(rows().filter(r=>r.status==='queued').length,1);
    assert.equal(rows().length,2);

    // First check ends: the queued check starts exactly once, same id.
    store.db.prepare("UPDATE check_jobs SET status='completed',finished_at=? WHERE id=?").run(new Date().toISOString(),runningId);
    ws.activeChecks.delete(id); ws.checkEffects.delete(id); ws.activeCheckSelections.delete(id);
    release();
    await new Promise(resolve=>setImmediate(resolve));
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(started,[queued.check_run_id]);
    assert.equal(ws.pendingChecks.size,0);

    // After everything ends, a new call is a fresh start (no dedupe reply).
    assert.equal(reply('diff-after',undefined),null);
  } finally {
    store?.db.close();
    if(old===undefined) delete process.env.DALAN_WORKSPACE_ROOT; else process.env.DALAN_WORKSPACE_ROOT=old;
    await rm(home,{recursive:true,force:true});
  }
});
