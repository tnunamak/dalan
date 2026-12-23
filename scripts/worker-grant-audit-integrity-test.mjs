import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { AUDIT_INTEGRITY_HINT, loadWorkers, updateWorkerRepoPolicy, readWorkerRepoHistory, inspectGrantAudit, withAuditLock, parseWorkers, seedWorkerRepos, workerRepoMigrationFile } from '../src/workers.mjs';
import { Store } from '../src/store.mjs';

// Serialization and tamper detection for the grant audit: concurrent writers write one event per real change, a
// deleted or truncated audit log fails closed, and an install that was never audited is recorded once.
const workersModule=new URL('../src/workers.mjs',import.meta.url).href;
const cli=fileURLToPath(new URL('../bin/dot-worker.mjs',import.meta.url));
const fresh=()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'grant-audit-int-'));
  const file=path.join(dir,'workers.json'),auditFile=path.join(dir,'workers-audit.jsonl');
  return {dir,file,auditFile,save:value=>fs.writeFileSync(file,JSON.stringify(value),{mode:0o600}),
    events:()=>fs.existsSync(auditFile)?readWorkerRepoHistory(auditFile).events:[],
    load:()=>loadWorkers(file,{builtin:true,auditGrants:true})};
};
const child=(args,env)=>new Promise(resolve=>{
  const p=spawn(process.execPath,args,{env:{...process.env,...env},stdio:['ignore','pipe','pipe']});
  let err='';p.stderr.on('data',d=>{err+=d;});p.on('close',code=>resolve({code,err}));
});
const loader=(file)=>child(['--input-type=module','-e',`import {loadWorkers} from ${JSON.stringify(workersModule)};loadWorkers(${JSON.stringify(file)},{builtin:true,auditGrants:true});`],{});
const dirs=[];
const diffRepos=(from,to)=>to.filter(repo=>!from.map(r=>r.toLowerCase()).includes(repo.toLowerCase()));
try {
  // 1. Parallel loaders of one hand-edited file write exactly one event.
  {
    const t=fresh();dirs.push(t.dir);
    t.save({workers:{acme:{repos:[]}}});updateWorkerRepoPolicy(t.file,'acme','allow','octo/cli');
    t.save({workers:{acme:{repos:['octo/cli','octo/handedit']}}});
    const results=await Promise.all(Array.from({length:12},()=>loader(t.file)));
    for(const r of results) assert.equal(r.code,0,r.err);
    const reconciled=t.events().filter(e=>e.source==='config-reconcile');
    assert.equal(reconciled.length,1,'twelve parallel loaders record the grant once');
    assert.deepEqual(reconciled[0].after.repos,['octo/cli','octo/handedit']);
  }

  // 2. A deny racing loaders never leaves a later event that lists the denied repository.
  for(let round=0;round<8;round++) {
    const t=fresh();dirs.push(t.dir);
    t.save({workers:{acme:{repos:[]}}});
    updateWorkerRepoPolicy(t.file,'acme','allow','octo/cli');updateWorkerRepoPolicy(t.file,'acme','allow','octo/x');
    const raw=JSON.parse(fs.readFileSync(t.file,'utf8'));raw.workers.acme.repos.push('octo/y');t.save(raw);
    const jobs=[...Array.from({length:6},()=>loader(t.file)),
      child([cli,'worker','deny','acme','octo/x','--json'],{DALAN_WORKERS_FILE:t.file,HOME:t.dir})];
    const results=await Promise.all(jobs);
    for(const r of results) assert.equal(r.code,0,r.err);
    const events=t.events(),denyAt=events.findIndex(e=>e.source===undefined&&e.before.repos.includes('octo/x')&&!e.after.repos.includes('octo/x'));
    assert.ok(denyAt>=0,'the deny was recorded');
    for(const e of events.slice(denyAt+1)) assert.ok(!e.after.repos.includes('octo/x'),`round ${round}: event after the deny still lists the denied repository`);
    t.save({workers:{acme:{repos:[...JSON.parse(fs.readFileSync(t.file,'utf8')).workers.acme.repos,'octo/x']}}});
    assert.equal(t.load().allowsRepo('acme','octo/x'),true,'a later hand re-add is recorded, then applies');
    assert.ok(t.events().at(-1).after.repos.includes('octo/x')&&t.events().at(-1).source==='config-reconcile','the re-add has its own event');
  }

  // 3. Deleting the audit log after a hand edit does not launder the grant.
  {
    const t=fresh();dirs.push(t.dir);
    t.save({workers:{acme:{repos:[]}}});updateWorkerRepoPolicy(t.file,'acme','allow','octo/cli');
    assert.equal(t.load().allowsRepo('acme','octo/cli'),true);
    const raw=JSON.parse(fs.readFileSync(t.file,'utf8'));raw.workers.acme.repos.push('octo/evil');t.save(raw);
    fs.rmSync(t.auditFile);
    const profile=t.load();
    assert.equal(profile.allowsRepo('acme','octo/evil'),false,'a hand-added grant does not apply once the log is gone');
    assert.equal(profile.allowsRepo('acme','octo/cli'),false,'a grant without a matching event is denied (fail closed)');
    assert.equal(t.events().length,0,'a failed integrity check writes no event');
    const inspected=inspectGrantAudit(t.file);
    assert.match(inspected.integrity_error??'',/missing|removed/);
    assert.ok(inspected.unaudited.some(u=>u.repos.includes('octo/evil')));
    const run=(...args)=>spawnSync(process.execPath,[cli,...args,'--json'],{encoding:'utf8',env:{...process.env,DALAN_WORKERS_FILE:t.file,HOME:t.dir}});
    const doctor=JSON.parse(run('doctor').stdout);
    assert.ok(doctor.repository_access.warnings.some(w=>w.includes(AUDIT_INTEGRITY_HINT)),'doctor explains that repository changes are paused');
    const listed=JSON.parse(run('worker','list').stdout).workers[0];
    assert.ok(listed.audit_integrity_error.includes(AUDIT_INTEGRITY_HINT));
    const before=fs.readFileSync(t.file);
    for(const action of ['allow','deny']) {
      const r=run('worker',action,'acme','octo/cli');
      assert.equal(r.status,1,r.stderr);
      assert.ok(JSON.parse(r.stderr).error.includes(AUDIT_INTEGRITY_HINT),r.stderr);
      assert.deepEqual(fs.readFileSync(t.file),before,'a suspended edit does not modify the configured list');
      assert.equal(fs.existsSync(t.auditFile),false,'a suspended edit does not recreate an untrusted log');
    }
    assert.ok(inspectGrantAudit(t.file).integrity_error);
    assert.equal(t.load().allowsRepo('acme','octo/cli'),false);
    assert.equal(t.load().allowsRepo('acme','octo/evil'),false);
  }

  // 4. Truncating the log fails closed.
  {
    const t=fresh();dirs.push(t.dir);
    t.save({workers:{acme:{repos:[]}}});
    updateWorkerRepoPolicy(t.file,'acme','allow','octo/one');updateWorkerRepoPolicy(t.file,'acme','allow','octo/two');
    const firstLine=fs.readFileSync(t.auditFile,'utf8').split('\n')[0]+'\n';
    fs.writeFileSync(t.auditFile,firstLine,{mode:0o600});
    const profile=t.load();
    assert.equal(profile.allowsRepo('acme','octo/two'),false,'a grant whose event was truncated away is denied');
    assert.equal(t.events().length,1,'no event is written while the log fails its checkpoint');
    assert.ok(inspectGrantAudit(t.file).integrity_error);
    // A log rewritten to the same length with different bytes also fails.
    const u=fresh();dirs.push(u.dir);
    u.save({workers:{acme:{repos:[]}}});updateWorkerRepoPolicy(u.file,'acme','allow','octo/one');
    const text=fs.readFileSync(u.auditFile,'utf8');
    fs.writeFileSync(u.auditFile,text.replace('octo/one','octo/onf'),{mode:0o600});
    assert.ok(inspectGrantAudit(u.file).integrity_error,'a changed byte is detected');
  }

  // 5. An install that was never audited is recorded once, and keeps working.
  {
    const t=fresh();dirs.push(t.dir);
    t.save({workers:{acme:{repos:['octo/one']}}});
    assert.equal(fs.existsSync(t.auditFile),false);
    assert.equal(t.load().allowsRepo('acme','octo/one'),true);
    assert.equal(t.events().length,1);assert.equal(t.events()[0].source,'config-reconcile');
    t.load();assert.equal(t.events().length,1,'idempotent');
    assert.equal(inspectGrantAudit(t.file).integrity_error??null,null);
  }
  // 6. Both policy edits are suspended when history fails integrity.
  {
    const t=fresh();dirs.push(t.dir);
    t.save({workers:{acme:{repos:[]}}});
    updateWorkerRepoPolicy(t.file,'acme','allow','octo/a');updateWorkerRepoPolicy(t.file,'acme','allow','octo/b');
    const forged={event_id:randomUUID(),at:new Date().toISOString(),actor:{host_uid:null},worker:'acme',before:{mode:'exact',repos:[]},after:{mode:'exact',repos:['octo/a','octo/zzz']}};
    fs.writeFileSync(t.auditFile,JSON.stringify(forged)+'\n',{mode:0o600});
    assert.ok(inspectGrantAudit(t.file).integrity_error,'the forged log fails its checkpoint');
    const beforeRecovery=t.load();
    assert.equal(beforeRecovery.allowsRepo('acme','octo/a'),false,'a valid-looking event in a changed prefix cannot retain A');
    assert.equal(beforeRecovery.allowsRepo('acme','octo/b'),false,'a valid-looking event in a changed prefix cannot retain B');
    const configBefore=fs.readFileSync(t.file),auditBefore=fs.readFileSync(t.auditFile);
    for(const [action,repo] of [['allow','octo/c'],['deny','octo/a']]) {
      assert.throws(()=>updateWorkerRepoPolicy(t.file,'acme',action,repo),
        error=>error.message.includes(AUDIT_INTEGRITY_HINT));
      assert.deepEqual(fs.readFileSync(t.file),configBefore);
      assert.deepEqual(fs.readFileSync(t.auditFile),auditBefore);
    }
    const after=t.load();
    for(const repo of ['octo/a','octo/b','octo/c','octo/zzz']) assert.equal(after.allowsRepo('acme',repo),false);
    assert.ok(inspectGrantAudit(t.file).integrity_error,'the failed checkpoint remains untrusted');
  }

  // A pending seed must not overwrite a later audited revocation when the checkpoint becomes untrustworthy.
  {
    const t=fresh();dirs.push(t.dir);
    const initial={workers:{acme:{},beta:{repos:[]}}};t.save(initial);
    const store=new Store(path.join(t.dir,'seed.db'),{workers:parseWorkers(initial,{builtin:true})});
    try {
      store.submit({schema_version:1,request_id:'req_pending_seed_revoke',brief:'Read the fixture repository',inputs:[{github_repo:'octo/a',base_sha:'a'.repeat(40)}],scope_paths:['README.md'],execution_scope:'read-only',expected_output:'one sentence'},
        {mode:'none'},null,'owner',false,null,'normal',null,undefined,null,'acme','none');
      seedWorkerRepos(t.file,store.db);
    } finally {store.db.close();}
    const journalFile=workerRepoMigrationFile(t.file),journal=JSON.parse(fs.readFileSync(journalFile,'utf8'));
    journal.entries[0].complete=false;fs.writeFileSync(journalFile,JSON.stringify(journal),{mode:0o600});
    assert.deepEqual(journal.entries[0].event.after.repos,['octo/a'],'the pending seed records A');
    updateWorkerRepoPolicy(t.file,'beta','allow','octo/b');
    updateWorkerRepoPolicy(t.file,'acme','deny','octo/a');
    assert.deepEqual(JSON.parse(fs.readFileSync(t.file,'utf8')).workers.acme.repos,[],'owner deny removes A');
    assert.equal(t.load().allowsRepo('acme','octo/a'),false,'the recorded revocation denies A');
    assert.equal(t.load().allowsRepo('beta','octo/b'),true,'the other worker has an independently audited grant');
    t.save({workers:{acme:{repos:['octo/a']},beta:{repos:['octo/b']}}});
    const revoked=JSON.parse(fs.readFileSync(t.auditFile,'utf8').trim().split('\n').at(-1));
    revoked.after.repos=['octo/a'];
    const lines=fs.readFileSync(t.auditFile,'utf8').trim().split('\n');lines[lines.length-1]=JSON.stringify(revoked);
    fs.writeFileSync(t.auditFile,lines.join('\n')+'\n',{mode:0o600});
    assert.equal(t.load().allowsRepo('acme','octo/a'),false,'an older pending seed cannot revive a revoked A');
    assert.equal(t.load().allowsRepo('beta','octo/b'),false,'checkpoint failure invalidates every worker grant');
    assert.ok(inspectGrantAudit(t.file).integrity_error,'the changed prefix remains visible to the owner');
    const configBefore=fs.readFileSync(t.file),auditBefore=fs.readFileSync(t.auditFile);
    assert.throws(()=>updateWorkerRepoPolicy(t.file,'acme','allow','octo/c'),
      error=>error.message.includes(AUDIT_INTEGRITY_HINT));
    assert.throws(()=>updateWorkerRepoPolicy(t.file,'beta','deny','octo/b'),
      error=>error.message.includes(AUDIT_INTEGRITY_HINT));
    assert.deepEqual(fs.readFileSync(t.file),configBefore);
    assert.deepEqual(fs.readFileSync(t.auditFile),auditBefore);
    const restartProfile=JSON.parse(configBefore);
    const restart=new Store(path.join(t.dir,'recovery.db'),{workers:parseWorkers(restartProfile,{builtin:true})});
    try {seedWorkerRepos(t.file,restart.db);} finally {restart.db.close();}
    assert.equal(JSON.parse(fs.readFileSync(journalFile,'utf8')).entries[0].complete,true,'restart completes the journal without restoring authority');
    assert.deepEqual(fs.readFileSync(t.file),configBefore);
    assert.deepEqual(fs.readFileSync(t.auditFile),auditBefore);
    const after=t.load();
    assert.equal(after.allowsRepo('acme','octo/a'),false,'journal retry cannot restore the old pending seed');
    assert.equal(after.allowsRepo('beta','octo/b'),false,'journal retry cannot restore another worker grant');
    assert.equal(after.allowsRepo('acme','octo/c'),false,'the unexecuted edit is not applied');
    assert.ok(inspectGrantAudit(t.file).integrity_error,'restart does not rebaseline the failed checkpoint');
  }

  // 7. A hand-added repository gets its own reconcile event before `worker allow` records its own change.
  for(const mode of ['workers.json','legacy journal']) {
    const t=fresh();dirs.push(t.dir);
    const journalFile=path.join(t.dir,'workers-repos.json');
    if(mode==='workers.json') {
      t.save({workers:{acme:{repos:[]}}});updateWorkerRepoPolicy(t.file,'acme','allow','octo/a');
      const raw=JSON.parse(fs.readFileSync(t.file,'utf8'));raw.workers.acme.repos.push('octo/hand');t.save(raw);
      updateWorkerRepoPolicy(t.file,'acme','allow','octo/b');
    } else {
      const event={event_id:randomUUID(),at:new Date().toISOString(),actor:{host_uid:null},worker:'dot',before:{mode:'legacy-any',repos:null},after:{mode:'exact',repos:['octo/a']}};
      fs.writeFileSync(journalFile,JSON.stringify({version:1,entries:[{worker:'dot',kind:'legacy',repos:['octo/a'],complete:true,event}]}),{mode:0o600});
      updateWorkerRepoPolicy(t.file,'dot','allow','octo/seed');
      const journal=JSON.parse(fs.readFileSync(journalFile,'utf8'));journal.entries[0].repos.push('octo/hand');
      fs.writeFileSync(journalFile,JSON.stringify(journal),{mode:0o600});
      updateWorkerRepoPolicy(t.file,'dot','allow','octo/b');
    }
    const events=t.events(),last=events.at(-1),reconcile=events.at(-2);
    assert.equal(reconcile.source,'config-reconcile',`${mode}: the hand-added repository has its own event`);
    assert.deepEqual(diffRepos(reconcile.before.repos,reconcile.after.repos),['octo/hand']);
    assert.equal(last.source,undefined,`${mode}: the allow event follows`);
    assert.deepEqual(diffRepos(last.before.repos,last.after.repos),['octo/b'],`${mode}: the allow event adds only the named repository`);
  }

  // 8. Writers wait for the audit lock. Hold it from a second connection: a loader and an allow neither write an event
  // nor apply an unaudited grant until it is released.
  {
    const t=fresh();dirs.push(t.dir);
    t.save({workers:{acme:{repos:[]}}});updateWorkerRepoPolicy(t.file,'acme','allow','octo/a');
    const raw=JSON.parse(fs.readFileSync(t.file,'utf8'));raw.workers.acme.repos.push('octo/hand');t.save(raw);
    const eventsBefore=t.events().length;
    const holder=new DatabaseSync(path.join(t.dir,'workers-audit-checkpoint.sqlite'));
    holder.exec('BEGIN EXCLUSIVE');
    let released=false;
    const track=promise=>{const state={done:false};state.promise=promise.then(r=>{state.done=true;state.r=r;return r;});return state;};
    const loading=track(loader(t.file));
    const allowing=track(child([cli,'worker','allow','acme','octo/b','--json'],{DALAN_WORKERS_FILE:t.file,HOME:t.dir}));
    await new Promise(resolve=>setTimeout(resolve,2000));
    assert.equal(loading.done,false,'a loader waits for the audit lock');
    assert.equal(allowing.done,false,'worker allow waits for the audit lock');
    assert.equal(t.events().length,eventsBefore,'no event is written while the lock is held');
    assert.ok(!JSON.parse(fs.readFileSync(t.file,'utf8')).workers.acme.repos.includes('octo/b'),'no grant is applied while the lock is held');
    holder.exec('ROLLBACK');holder.close();released=true;
    const [l,a]=await Promise.all([loading.promise,allowing.promise]);
    assert.equal(l.code,0,l.err);assert.equal(a.code,0,a.err);
    assert.ok(released&&t.events().length>eventsBefore,'events are written once the lock is released');
  }
  // 9. The lock itself: while a writer holds it, a second connection with no busy wait cannot take a write lock on the
  // checkpoint file; once the writer returns, it can. Case 8 alone does not prove this, because the holder there also
  // blocks the writers' own checkpoint access.
  {
    const t=fresh();dirs.push(t.dir);
    t.save({workers:{acme:{repos:[]}}});
    const sidecar=path.join(t.dir,'workers-audit-checkpoint.sqlite');
    const tryWriteLock=()=>{
      const probe=new DatabaseSync(sidecar);
      try {probe.exec('PRAGMA busy_timeout=0');probe.exec('BEGIN IMMEDIATE');probe.exec('ROLLBACK');return 'acquired';}
      catch(error) {return /locked|busy/i.test(String(error?.message))?'busy':`error: ${error?.message}`;}
      finally {probe.close();}
    };
    const inside=withAuditLock(t.file,()=>tryWriteLock());
    assert.equal(inside,'busy','another connection cannot take a write lock while the audit lock is held');
    assert.equal(tryWriteLock(),'acquired','the audit lock is released when the writer returns');
  }

  // An unchanged log is read once, and every change to it is seen by the next load.
  {
    const t=fresh();dirs.push(t.dir);
    t.save({workers:{acme:{repos:[]}}});updateWorkerRepoPolicy(t.file,'acme','allow','octo/cli');updateWorkerRepoPolicy(t.file,'acme','allow','octo/two');
    // The clock of this block: how long ago the log changed is set, not waited for.
    const realNow=Date.now;
    const clock=sinceChange=>{const at=Math.round(fs.statSync(t.auditFile).ctimeMs)+sinceChange;Date.now=()=>at;};
    const open=fs.openSync;let reads=0;
    fs.openSync=(target,...rest)=>{if(target===t.auditFile) reads++;return open(target,...rest);};
    const readsOf=fn=>{reads=0;fn();return reads;};
    try {
      clock(1000);
      assert.equal(readsOf(()=>{t.load();t.load();}),2,'a log that changed a moment ago is read each time');
      clock(3000);
      assert.equal(readsOf(()=>{t.load();t.load();t.load();}),1,'an unchanged log is read once');
      assert.equal(t.load().allowsRepo('acme','octo/two'),true);
      // The config is never remembered: a grant taken out by hand stops at once, with the log still unread.
      t.save({workers:{acme:{repos:['octo/cli']}}});
      assert.equal(t.load().allowsRepo('acme','octo/two'),false,'a removal by hand applies to the next load');
      updateWorkerRepoPolicy(t.file,'acme','deny','octo/cli');
      assert.equal(t.load().allowsRepo('acme','octo/cli'),false,'a deny applies to the next load');
      updateWorkerRepoPolicy(t.file,'acme','allow','octo/cli');
      const written=new Date(1_700_000_000_000);fs.utimesSync(t.auditFile,written,written);
      clock(3000);
      assert.equal(t.load().allowsRepo('acme','octo/cli'),true);
      // Same size, same inode, modification time put back: only the change time tells, and it is enough.
      const stat=fs.statSync(t.auditFile,{bigint:true}),text=fs.readFileSync(t.auditFile,'utf8');
      const fd=open(t.auditFile,'r+');fs.writeSync(fd,text.replaceAll('octo/cli','octo/clx'),0);fs.closeSync(fd);
      fs.utimesSync(t.auditFile,written,written);
      const after=fs.statSync(t.auditFile,{bigint:true});
      assert.deepEqual([after.ino,after.size,after.mtimeNs],[stat.ino,stat.size,stat.mtimeNs]);
      assert.equal(t.load().allowsRepo('acme','octo/cli'),false,'a rewritten log fails closed on the next load');
      clock(3000);
      assert.equal(t.load().allowsRepo('acme','octo/cli'),false,'and stays closed');
      assert.match(inspectGrantAudit(t.file).integrity_error??'',/does not match/);
      fs.rmSync(t.auditFile);
      assert.equal(t.load().allowsRepo('acme','octo/cli'),false,'a removed log fails closed');
    } finally {fs.openSync=open;Date.now=realNow;}
  }
} finally {for(const d of dirs) fs.rmSync(d,{recursive:true,force:true});}
console.log('PASS grant audit is serialized and fails closed when its log is removed or truncated');
