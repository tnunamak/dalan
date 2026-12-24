#!/usr/bin/env node
// Every send and every preview answers with a forecast: how a worker did and how long jobs waited in the last seven days. It
// read every job the worker ever finished to find that week, so each send stopped the bridge longer the longer it was in use
// (0.9 s with 80,000 finished jobs). This asks SQLite for the plan of every statement a forecast runs: a table that keeps old
// jobs is reached by the id of a job, claim or run, or by a range of dates. Plans do not depend on data or host load.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StatementSync } from 'node:sqlite';
import { Store } from '../src/store.mjs';
import { ensureRecentOwnerInboxIndexes } from '../src/w2-owner-inbox.mjs';

const DAY=86400000, dir=mkdtempSync(join(tmpdir(),'dalan-forecast-history-'));
let now=Date.parse('2026-12-01T00:00:00.000Z');
const s=new Store(join(dir,'bridge.db'),{now:()=>now,random:()=>0.5,capacity:9});
ensureRecentOwnerInboxIndexes(s.db); // the server builds these at its start
const job=id=>({schema_version:1,request_id:id,brief:id,inputs:[],expected_output:'one result',execution_scope:'read-only'});
const send=id=>s.submit(job(id),{mode:'none'},null,'owner');
const work=(id,run)=>s.claim(id,'dot','subject_a',9,...(run?[run]:[])).claim_id;
const finish=(id,claim)=>s.finish(id,claim,'completed','done','result','subject_a');
const set=(sql,...args)=>assert.equal(s.db.prepare(sql).run(...args).changes,1);

try {
  // One job for each date that can put a job in the week, all sent before it, and one twin of each that stays outside.
  now-=30*DAY;
  for(const place of ['in','out']) for(const how of ['report','cancelled','event','created']) send(`req_${how}_${place}`);
  const old=new Date(now).toISOString();
  for(const how of ['report','event','created']) finish(`req_${how}_out`,work(`req_${how}_out`));
  s.cancel('req_cancelled_out','owner');
  now+=29*DAY;
  finish('req_report_in',work('req_report_in'));
  s.cancel('req_cancelled_in','owner');
  // A finished job whose report is gone is dated by its last event, and one without that event by the day it was sent.
  s.db.exec('PRAGMA foreign_keys=OFF');
  finish('req_event_in',work('req_event_in')); finish('req_created_in',work('req_created_in'));
  for(const how of ['event','created']) for(const place of ['in','out']) set('DELETE FROM reports WHERE request_id=?',`req_${how}_${place}`);
  s.db.exec('DROP TRIGGER lifecycle_events_no_delete');
  for(const place of ['in','out']) s.db.prepare("DELETE FROM lifecycle_events WHERE request_id=? AND type='completed'").run(`req_created_${place}`);
  set('UPDATE assignments SET created_at=? WHERE request_id=?',new Date(now).toISOString(),'req_created_in');
  now+=DAY;
  assert.equal(s.db.prepare('SELECT count(*) n FROM assignments WHERE created_at=?').get(old).n,7);

  const executed=new Set(), originals=['all','get','iterate'].map(name=>[name,StatementSync.prototype[name]]);
  for(const [name,original] of originals) StatementSync.prototype[name]=function(...args){ executed.add(this.sourceSQL); return original.apply(this,args); };
  let forecast;
  try { forecast=s.admissionAnswer('dot','read-only','normal'); s.defaultValidUntil('dot','read-only'); }
  finally { for(const [name,original] of originals) StatementSync.prototype[name]=original; }
  assert.equal(forecast.track_record.n,4,'the week holds the four jobs with a date in it and not their twins');
  assert.equal(forecast.latency.claimed.n,1,'one job was sent and claimed in the week');
  console.log('PASS the forecast counts a job by each of its dates');

  const kept=/\b(assignments|claims|reports|lifecycle_events|progress|decisions)\b/, whole=[];
  let steps=0;
  for(const sql of executed) for(const {detail} of s.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all()) {
    const step=/^(SCAN|SEARCH) (\w+)(?: USING .*?(?:INDEX (\w+)|PRIMARY KEY).*?(\(.*\))?(?: LEFT-JOIN)?)?$/.exec(detail);
    if(!step) continue;
    const names=[step[2],...[...sql.matchAll(new RegExp(`\\b(\\w+)(?:\\s+AS)?\\s+${step[2]}\\b`,'gi'))].map(m=>m[1])];
    // A scan of what a WITH part already selected is not a scan of a table.
    if(!step[3]&&names.some(name=>new RegExp(`\\b${name} AS (MATERIALIZED )?\\(`).test(sql))) continue;
    const table=step[3]&&s.db.prepare('SELECT tbl_name FROM sqlite_master WHERE name=?').get(step[3])?.tbl_name;
    if(!(table?kept.test(table):names.some(name=>kept.test(name)))) continue;
    steps++;
    const by=step[4]??'';
    // Open jobs are few: status='queued' or 'claimed' is a short range too.
    const open=/status=\?/.test(by)&&/status\s*=\s*'(queued|claimed)'/.test(sql)&&!/'finished'/.test(sql);
    // min() and "the next status after this one" each read one entry of the index.
    const oneEntry=/SELECT min\((n\.)?status\) FROM assignments/.test(sql)&&/COVERING INDEX/.test(detail)&&/^(\(status>\?\))?$/.test(by);
    if(!/\b(request_id|claim_id|acquisition_id|receipt_id|rowid)=\?|\b(created_at|cancelled_at|at)>\?/.test(by)&&!open&&!oneEntry) whole.push(`${detail}\n    ${sql.replace(/\s+/g,' ').slice(0,160)}`);
  }
  assert.ok(steps>20,`only ${steps} steps on tables that keep old jobs were judged`);
  assert.deepEqual(whole,[],`a forecast reads all old jobs:\n  ${whole.join('\n  ')}`);
  console.log(`PASS none of ${steps} plan steps of a forecast reads all old jobs`);
} finally { s.db.close(); rmSync(dir,{recursive:true,force:true}); }
