#!/usr/bin/env node
// v3 line 352: artifact bytes are durable (file and directory synced, length and digest checked) before the terminal
// Store commit; the retention sweep never takes bytes a W2 terminal result still promises or a fresh staging file.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';

const home=fs.mkdtempSync(path.join(os.tmpdir(),'dalan-artifact-durable-'));
process.env.HOME=home; // src/workspace.mjs reads HOME at import
process.env.DOT_BRIDGE_MIN_FREE_BYTES='0';
const {Store}=await import('../src/store.mjs');
const {Workspace}=await import('../src/workspace.mjs');
const {ARTIFACT_STAGING_HORIZON_MS,ARTIFACT_STAGING_PREFIX}=await import('../src/artifact-durable-write.mjs');
const MIN=60000,HOUR=60*MIN,now=Date.parse('2026-12-14T00:00:00.000Z');
const limits={intervalMs:10*MIN,maxCount:3,silenceMs:20*MIN,leaseMs:HOUR};
const store=new Store(path.join(home,'bridge.db'),{now:()=>now,capacity:10,limits});
const ws=new Workspace(store,false);
let n=0;
const job=()=>{
  const id=`req_dur_${++n}`;
  store.submit({schema_version:1,request_id:id,brief:'durable',inputs:[],expected_output:'one',execution_scope:'read-only'},{mode:'none'},'','owner');
  return {id,claim:store.claim(id,'worker-a','sub-a',10)};
};
const spyIo=({failFsyncOn}={})=>{
  const log=[],fdPath=new Map();
  const io={...fs,
    openSync:(p,...a)=>{const fd=fs.openSync(p,...a);fdPath.set(fd,String(p));return fd;},
    fsyncSync:fd=>{const p=fdPath.get(fd);log.push(['fsync',p]);if(failFsyncOn&&failFsyncOn(p))throw new Error('injected fsync failure');return fs.fsyncSync(fd);},
    linkSync:(a,b)=>{log.push(['link',b]);return fs.linkSync(a,b);}};
  return {io,log};
};
process.on('exit',()=>fs.rmSync(home,{recursive:true,force:true}));

for(const kind of ['patch','check-output']) test(`fsync of file and parent directory precedes the seal row for ${kind}`,()=>{
  const {id,claim}=job(),{io,log}=spyIo();
  ws.artifactIo=io;
  let saved;
  try {saved=ws.saveArtifact(id,claim.claim_id,kind,Buffer.from(`${kind} bytes`));} finally {ws.artifactIo=undefined;}
  const row=store.db.prepare('SELECT path,size,sha256,sealed FROM artifacts WHERE id=?').get(saved.artifact_id);
  const names=log.map(([op,p])=>op==='fsync'&&fs.existsSync(p)&&fs.statSync(p).isDirectory()?'fsync-dir':op==='fsync'?'fsync-file':op);
  assert.deepEqual(names.slice(0,3),['fsync-file','link','fsync-dir'],JSON.stringify(log));
  assert.equal(fs.readFileSync(row.path).length,row.size);
  assert.equal(fs.readdirSync(path.dirname(row.path)).filter(x=>x.startsWith(ARTIFACT_STAGING_PREFIX)).length,0,'no staging name left behind');
});

test('a failed file fsync leaves the job unfinished and no artifact bytes or row',()=>{
  const {id,claim}=job(),{io}=spyIo({failFsyncOn:p=>!fs.statSync(p).isDirectory()});
  ws.artifactIo=io;
  try {assert.throws(()=>ws.saveArtifact(id,claim.claim_id,'patch',Buffer.from('lost')),/injected fsync failure/);} finally {ws.artifactIo=undefined;}
  assert.equal(store.db.prepare('SELECT count(*) n FROM artifacts WHERE request_id=?').get(id).n,0);
  assert.equal(store.get(id).status,'claimed');
  assert.equal(fs.readdirSync(findArtifactsDir()).filter(x=>x.startsWith(ARTIFACT_STAGING_PREFIX)).length,0);
});

test('W2a-19: bytes that read back different from disk are not durable: no final file, no staging file, no row',()=>{
  const {id,claim}=job(),{io:base}=spyIo();
  const io={...base,readFileSync:(p,...a)=>{const bytes=base.readFileSync(p,...a);return String(p).includes(ARTIFACT_STAGING_PREFIX)?Buffer.concat([bytes.subarray(0,bytes.length-1),Buffer.from('X')]):bytes;}};
  // Make sure the artifacts directory exists so the leftovers can be listed.
  const probe=ws.saveArtifact(id,claim.claim_id,'check-output',Buffer.from('probe'));
  const dir=path.dirname(store.db.prepare('SELECT path FROM artifacts WHERE id=?').get(probe.artifact_id).path);
  const before=fs.readdirSync(dir).sort();
  ws.artifactIo=io;
  try {assert.throws(()=>ws.saveArtifact(id,claim.claim_id,'patch',Buffer.from('exact bytes')),error=>error.code==='artifact_not_durable');}
  finally {ws.artifactIo=undefined;}
  assert.deepEqual(fs.readdirSync(dir).sort(),before,'no final file and no staging file left');
  assert.equal(store.db.prepare("SELECT count(*) n FROM artifacts WHERE request_id=? AND kind='patch'").get(id).n,0);
});

test('a failed directory fsync aborts the owner-report capture inside the finish transaction',async()=>{
  const {captureOwnerReportArtifact}=await import('../src/owner-report-artifact.mjs');
  const {id,claim}=job(),{io}=spyIo({failFsyncOn:p=>fs.statSync(p).isDirectory()});
  ws.artifactIo=io;
  const rollback=[];
  try {assert.throws(()=>store.transaction(()=>captureOwnerReportArtifact(store,ws,{requestId:id,claimId:claim.claim_id,outcome:'completed',summary:'s',result:'r',onRollback:c=>rollback.push(c)})),/injected fsync failure/);}
  finally {ws.artifactIo=undefined;}
  assert.equal(store.db.prepare('SELECT count(*) n FROM artifacts WHERE request_id=?').get(id).n,0);
  assert.equal(store.get(id).status,'claimed');
  assert.equal(fs.readdirSync(findArtifactsDir()).filter(x=>x.startsWith(ARTIFACT_STAGING_PREFIX)).length,0);
});

function findArtifactsDir() { return path.dirname(store.db.prepare('SELECT path FROM artifacts LIMIT 1').get().path); }

test('the sweep keeps bytes a W2 terminal row promises and a fresh staging file, and removes an unreferenced expired one',async()=>{
  const {id,claim}=job();
  const kept=ws.saveArtifact(id,claim.claim_id,'check-output',Buffer.from('promised bytes'));
  const gone=ws.saveArtifact(id,claim.claim_id,'check-output',Buffer.from('unreferenced bytes'));
  const dir=path.dirname(store.db.prepare('SELECT path FROM artifacts WHERE id=?').get(kept.artifact_id).path);
  store.finish(id,claim.claim_id,'completed','done','ok','sub-a',{artifacts:[]},'dot');
  // Admission and finish already sealed a default record; this fixture replaces it with an explicit promise on the artifact.
  store.db.exec('DROP TRIGGER IF EXISTS w2_return_terminal_no_direct_delete;DROP TRIGGER IF EXISTS w2_return_terminal_no_update;DROP TRIGGER IF EXISTS w2_return_binding_no_direct_delete');
  store.db.prepare('DELETE FROM w2_return_terminal WHERE request_id=?').run(id);store.db.prepare('DELETE FROM w2_return_binding WHERE request_id=?').run(id);
  store.db.prepare("INSERT INTO w2_return_binding(request_id,seconds,minimum_seconds) VALUES(?,?,?)").run(id,3600,3600);
  store.db.prepare("INSERT INTO w2_return_terminal VALUES(?,?,?,?,?,?,?,?)").run(id,'rcpt','completed',1,kept.artifact_id,kept.size,kept.sha256,now+HOUR);
  store.db.prepare("UPDATE artifacts SET retention_until='2020-01-01T00:00:00.000Z' WHERE request_id=?").run(id);
  const fresh=path.join(dir,`${ARTIFACT_STAGING_PREFIX}art_freshstaging1-0123abcd`);
  const stale=path.join(dir,`${ARTIFACT_STAGING_PREFIX}art_stalestaging1-0123abcd`);
  fs.writeFileSync(fresh,'x');fs.writeFileSync(stale,'x');
  const freshTime=new Date(Date.now());fs.utimesSync(fresh,freshTime,freshTime); // mtime must agree with the sweep's Date.now(), not the filesystem clock alone
  const old=new Date(Date.now()-ARTIFACT_STAGING_HORIZON_MS-60000);fs.utimesSync(stale,old,old);
  const summary=await ws.sweepExpired(()=>{});
  assert.equal(summary.errors,0);
  assert.ok(fs.existsSync(path.join(dir,kept.artifact_id)),'promised artifact bytes survive');
  assert.ok(store.db.prepare('SELECT 1 FROM artifacts WHERE id=?').get(kept.artifact_id),'promised artifact row survives');
  assert.ok(fs.existsSync(fresh),'fresh staging survives');
  assert.ok(!fs.existsSync(stale),'staging past the horizon is removed');
  assert.ok(!fs.existsSync(path.join(dir,gone.artifact_id)),'unreferenced expired bytes are removed');
  assert.equal(store.db.prepare('SELECT 1 FROM artifacts WHERE id=?').get(gone.artifact_id),undefined);
  // once the W2 promise lapses the same artifact is collectable
  store.db.prepare('UPDATE w2_return_terminal SET expires_ms=? WHERE request_id=?').run(now-1,id);
  await ws.sweepExpired(()=>{});
  assert.ok(!fs.existsSync(path.join(dir,kept.artifact_id)),'lapsed promise releases the bytes');
});

test('artifact retirement uses Store time and respects W2 and W4 holds until physical removal', async()=>{
  // Use real SQLite statements and model only the filesystem. This fixture never removes a host file.
  const {DatabaseSync}=await import('node:sqlite');
  const source=fs.readFileSync(new URL('../src/workspace.mjs',import.meta.url),'utf8');
  const retention=source.slice(source.indexOf('  retention(requestId)'),source.indexOf('  // Single-flight:'));
  const sweep=source.slice(source.indexOf('  async sweepExpired(log)'),source.indexOf('  // A CLI prune pass'));
  const build=new Function('fs','path','artifacts','Date','workspaceArtifactSnapshot','workspaceArtifactIdentity',
    'syncArtifactDirectories','yieldLoop','minFreeBytes','ARTIFACT_RETENTION_MS',
    'return class SweepFixture {\n'+retention+sweep+'\n};');
  const db=new DatabaseSync(':memory:'), logical=Date.parse('2026-01-01T00:00:00Z'), hour=3_600_000;
  let ms=logical;
  const wall=logical+5*hour, dir='/fixture/artifacts';
  const Clock=class extends Date {constructor(...args){super(...(args.length?args:[wall]));}static now(){return wall;}};
  const files=new Set(), removed=[];
  const filesystem={promises:{readdir:async()=>[]},unlinkSync:file=>{assert(files.delete(file));removed.push(path.basename(file));}};
  const stat=(_id,file)=>files.has(file)?{identity:'fixture-generation',size:1n,modifiedNs:0n}:null;
  const Fixture=build(filesystem,path,dir,Clock,stat,(id,file)=>stat(id,file)?.identity??null,()=>{},async()=>{},()=>0,24*hour);
  db.exec(`
    CREATE TABLE artifacts(id TEXT PRIMARY KEY,path TEXT,request_id TEXT,kind TEXT,sealed INTEGER,size INTEGER,claim_id TEXT,retention_until TEXT);
    CREATE TABLE workspace_upload_stage_owners(artifact_id TEXT,principal TEXT);
    CREATE TABLE claims(request_id TEXT,claim_id TEXT,subject TEXT,state TEXT);
    CREATE TABLE assignments(request_id TEXT,status TEXT,cancelled_at TEXT,payload TEXT);
    CREATE TABLE reports(request_id TEXT,created_at TEXT);
    CREATE TABLE workspaces(request_id TEXT,path TEXT,fetched_at TEXT);
    CREATE TABLE w2_return_terminal(artifact_id TEXT,expires_ms INTEGER);
    CREATE TABLE job_input_bindings(input_id TEXT,hold_until_ms INTEGER);
    CREATE TABLE workspace_artifact_retirements(artifact_id TEXT PRIMARY KEY,path TEXT,file_identity TEXT);
    CREATE TABLE workspace_upload_retirement_charges(artifact_id TEXT,path TEXT,file_identity TEXT,request_id TEXT,principal TEXT,byte_charge INTEGER);
    CREATE TABLE workspace_orphan_retirement_charges(artifact_id TEXT,path TEXT,file_identity TEXT,byte_charge INTEGER);
  `);
  const indexed=(id,until)=>{
    const file=path.join(dir,id);files.add(file);
    db.prepare("INSERT INTO artifacts VALUES(?,?,'job','check-output',1,1,'claim',?)").run(id,file,new Date(until).toISOString());
  };
  const retired=id=>{
    const file=path.join(dir,id);files.add(file);
    db.prepare("INSERT INTO workspace_artifact_retirements VALUES(?,?,'fixture-generation')").run(id,file);
  };
  const no=async()=>0, fixture=Object.assign(new Fixture(),{store:{db,nowMs:()=>ms,transaction(fn){
    db.exec('BEGIN IMMEDIATE');try{const value=fn();db.exec('COMMIT');return value;}
    catch(error){db.exec('ROLLBACK');throw error;}
  }},freeBytes:async()=>1,sweepMaterializedOrphans:no,sweepOrphanCaches:no,sweepSharedCaches:no,sweepMirrors:no,sweepPreparedTombstones:()=>0});
  const fresh='art_future_fixture', held2='art_indexed_w2_fixture', held4='art_indexed_w4_fixture',
    replay2='art_replay_w2_fixture',replay4='art_replay_w4_fixture',plain='art_expired_fixture';
  try {
    indexed(fresh,logical+hour);indexed(held2,logical-1);indexed(held4,logical-1);indexed(plain,logical-1);
    retired(replay2);retired(replay4);
    for(const id of [held2,replay2]) db.prepare('INSERT INTO w2_return_terminal VALUES(?,?)').run(id,logical+hour);
    for(const id of [held4,replay4]) db.prepare('INSERT INTO job_input_bindings VALUES(?,?)').run(id,logical+hour);
    const expect=async(list)=>{
      const errors=[];await fixture.sweepExpired(err=>errors.push(err));assert.deepEqual(errors,[]);
      assert.deepEqual([...removed].sort(),[...list].sort());
    };
    await expect([plain]);
    assert.equal(fixture.retention('job'),new Date(logical+24*hour).toISOString());
    ms+=hour;
    await expect([plain,fresh,held2,held4,replay2,replay4]);
  } finally {db.close();}
});
