import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {EXPIRED_ARTIFACT_CONDITION,expiredArtifactParams} from './artifact-expiry.mjs';

test('a finished patch stays until it is read, then 90 days, or 30 days after the last decision; everything else keeps its own date',()=>{
  const db=new DatabaseSync(':memory:'), day=86_400_000, now=Date.parse('2026-06-01T00:00:00Z'), ago=days=>new Date(now-days*day).toISOString();
  db.exec(`CREATE TABLE artifacts(id TEXT,request_id TEXT,kind TEXT,sealed INTEGER,created_at TEXT,retention_until TEXT); CREATE TABLE decisions(request_id TEXT,at TEXT,decision TEXT,via TEXT);
    CREATE TABLE assignments(request_id TEXT,status TEXT,consumer TEXT,target_worker TEXT); CREATE TABLE claims(request_id TEXT,state TEXT); CREATE TABLE w2_return_terminal(artifact_id TEXT,expires_ms INTEGER); CREATE TABLE job_input_bindings(input_id TEXT,hold_until_ms INTEGER);
    CREATE TABLE consumption_receipts(request_id TEXT); CREATE TABLE lifecycle_events(request_id TEXT,type TEXT,reason TEXT);`);
  const expired=({kind='patch',sealed=1,age,read=false,marked=false,reader='agent:mine',decided=[],filed=null})=>{
    db.exec('DELETE FROM artifacts; DELETE FROM decisions; DELETE FROM assignments; DELETE FROM consumption_receipts; DELETE FROM lifecycle_events;');
    db.prepare("INSERT INTO artifacts VALUES('x','job',?,?,?,?)").run(kind,sealed,ago(age),ago(age-14)); db.prepare("INSERT INTO assignments(request_id,status,consumer,target_worker) VALUES('job','finished',?,'dot')").run(reader);
    if(read) db.exec("INSERT INTO consumption_receipts VALUES('job')"); if(marked) db.exec("INSERT INTO lifecycle_events VALUES('job','consumed','inbox-mark-read')");
    for(const days of decided) db.prepare("INSERT INTO decisions VALUES('job',?,'accepted','get')").run(ago(days));
    if(filed!==null) db.prepare("INSERT INTO decisions VALUES('job',?,'stale','sweep')").run(ago(filed));
    return !!db.prepare(`SELECT 1 FROM artifacts x WHERE ${EXPIRED_ARTIFACT_CONDITION}`).get(...expiredArtifactParams(now));
  };
  assert.deepEqual([13,15,89,91].map(age=>expired({age,read:true})),[false,false,false,true]); assert.equal(expired({age:91,marked:true}),true);
  assert.equal(expired({age:40,decided:[31]}),true); assert.equal(expired({age:120,decided:[29]}),false); assert.equal(expired({age:120,decided:[40,29]}),false);
  assert.equal(expired({age:10,decided:[9]}),false,'never before its own date'); assert.equal(expired({sealed:0,age:15}),true); assert.equal(expired({kind:'upload',age:15}),true);
  assert.deepEqual([91,1000].map(age=>expired({age})),[false,false],'nobody has read it, so no age removes it');
  assert.equal(expired({age:91,filed:84}),false,'also when an older version filed it as stale');
  assert.equal(expired({age:91,filed:84,read:true}),true); assert.equal(expired({age:91,filed:84,reader:'unnamed-legacy'}),true,'nobody waits for a job from before jobs named a reader');
  db.close();
});
