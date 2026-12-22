import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {EXPIRED_ARTIFACT_CONDITION,expiredArtifactParams} from './artifact-expiry.mjs';

test('a finished patch stays 90 days, or 30 days after the last decision; everything else keeps its own date',()=>{
  const db=new DatabaseSync(':memory:'), day=86_400_000, now=Date.parse('2026-06-01T00:00:00Z'), ago=days=>new Date(now-days*day).toISOString();
  db.exec(`CREATE TABLE artifacts(id TEXT,request_id TEXT,kind TEXT,sealed INTEGER,created_at TEXT,retention_until TEXT); CREATE TABLE decisions(request_id TEXT,at TEXT);
    CREATE TABLE assignments(request_id TEXT,status TEXT); CREATE TABLE claims(request_id TEXT,state TEXT); CREATE TABLE w2_return_terminal(artifact_id TEXT,expires_ms INTEGER); CREATE TABLE job_input_bindings(input_id TEXT,hold_until_ms INTEGER);`);
  const expired=(kind,sealed,age,...decided)=>{
    db.exec('DELETE FROM artifacts; DELETE FROM decisions;'); db.prepare("INSERT INTO artifacts VALUES('x','job',?,?,?,?)").run(kind,sealed,ago(age),ago(age-14));
    for(const days of decided) db.prepare("INSERT INTO decisions VALUES('job',?)").run(ago(days));
    return !!db.prepare(`SELECT 1 FROM artifacts x WHERE ${EXPIRED_ARTIFACT_CONDITION}`).get(...expiredArtifactParams(now));
  };
  assert.deepEqual([13,15,89,91].map(age=>expired('patch',1,age)),[false,false,false,true]);
  assert.equal(expired('patch',1,40,31),true); assert.equal(expired('patch',1,120,29),false); assert.equal(expired('patch',1,120,40,29),false);
  assert.equal(expired('patch',1,10,9),false,'never before its own date'); assert.equal(expired('patch',0,15),true); assert.equal(expired('upload',1,15),true);
  db.close();
});
