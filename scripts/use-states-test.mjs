#!/usr/bin/env node
// Owner use: six separate facts about a finished result (stale, unread, fetched, verified, landed, used), and the
// owner receipt that alone makes it "used". Real Store with a fake clock; each state is set on its own and the others
// are checked to stay as they were.
import { fileAsStale } from '../src/test-support/filed-as-stale.mjs';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { formatUseStates, useStateCounts, useStates } from '../src/owner-use.mjs';
import { buildInbox } from '../src/inbox.mjs';
import { unreceiptedResults } from '../src/consumption.mjs';

const MIN=60000, HOUR=60*MIN, DAY=24*HOUR, dir=mkdtempSync(join(tmpdir(),'dalan-use-states-'));
let now=Date.parse('2026-12-01T00:00:00.000Z');
const limits={intervalMs:10*MIN,maxCount:3,silenceMs:20*MIN,leaseMs:HOUR,laneCapacity:2};
const s=new Store(join(dir,'use.db'),{now:()=>now,random:()=>0.5,capacity:2,limits});
const payload=id=>({schema_version:1,request_id:id,brief:`use ${id}`,inputs:[],expected_output:'one result',execution_scope:'read-only'});
const pass=message=>console.log(`PASS ${message}`);
const SHA='1234567890abcdef1234567890abcdef12345678', OTHER='fedcba0987654321fedcba0987654321fedcba09', PR='https://github.com/example-owner/fixture/pull/7';
let n=0;
const finished=()=>{
  const id=`req_use_${++n}`;
  s.submit(payload(id),{mode:'none'},null,'owner');
  const claim=s.claim(id,'dot','subject_a',6);
  s.finish(id,claim.claim_id,'completed','done','result','subject_a');
  return id;
};
const states=id=>{ const u=s.get(id).use_states; return Object.fromEntries(Object.entries(u).map(([k,v])=>[k,v.value])); };
const only=(id,...names)=>assert.deepEqual(states(id),{stale:false,unread:false,fetched:false,verified:false,landed:false,used:false,...Object.fromEntries(names.map(k=>[k,true]))});
const setDelegated=(id,patch)=>{
  const receipt=s.db.prepare('SELECT receipt_id FROM reports WHERE request_id=?').get(id).receipt_id;
  const row=s.db.prepare('SELECT fields FROM delegated_results WHERE report_id=?').get(receipt);
  const fields={...(row?JSON.parse(row.fields):{result_outcome:'completed',verification:{state:'not_run',reason:'owner_plan_not_recorded',plan:null,checks:[],acceptance:[]},landing:{state:'not_requested'},not_applied:[],legacy_projection:{outcome:'completed'}}),...patch};
  s.db.prepare('INSERT OR REPLACE INTO delegated_results(report_id,request_id,fields) VALUES(?,?,?)').run(receipt,id,JSON.stringify(fields));
  return receipt;
};

try {
  // finished and nobody has looked: only unread
  const a=finished();
  only(a,'unread');
  assert.deepEqual(s.get(a).use_states.unread.evidence.consumed_event,null);
  assert.equal(formatUseStates(s.get(a).use_states),'Use: stale no, unread yes, fetched no, verified no, landed no, used no');
  pass('a finished result nobody read shows only unread');

  // get: fetched, no longer unread; nothing else moves
  s.recordFetched(a); s.recordConsumed(a,'get');
  only(a,'fetched');
  const ev=s.get(a).use_states.fetched.evidence;
  assert.equal(ev.consumed_event.via,'get'); assert.ok(ev.consumed_event.at);
  pass('after get the result is fetched and not unread');

  // fetched without a consumed event: a workspace fetched_at alone counts
  const w=finished();
  s.db.prepare("INSERT INTO workspaces(request_id,claim_id,base_sha,path,created_at,fetched_at) VALUES(?,?,?,?,?,?)").run(w,'c','0'.repeat(40),'/x',new Date(now).toISOString(),new Date(now).toISOString());
  assert.deepEqual([states(w).fetched,states(w).unread],[true,true],'fetched and unread are independent facts');
  pass('a workspace fetched_at makes it fetched without implying read');

  // verified: only the passed verification obligation, with plan and check run ids
  const v=finished();
  setDelegated(v,{verification:{state:'passed',reason:null,plan:{id:'plan_1',version:3},checks:[{check_id:'unit',state:'passed',check_run_id:'run_a'},{check_id:'lint',state:'passed',check_run_id:'run_b'}],acceptance:[]}});
  s.recordConsumed(v,'get');
  only(v,'fetched','verified');
  assert.deepEqual(s.get(v).use_states.verified.evidence,{plan:{id:'plan_1',version:3},check_run_ids:['run_a','run_b']});
  const failed=finished();
  setDelegated(failed,{verification:{state:'failed',reason:'required_check_failed',plan:{id:'plan_1',version:3},checks:[],acceptance:[]}});
  assert.equal(states(failed).verified,false);
  pass('a passed verification sets verified only, citing plan and check runs');

  // landed: an applied decision, and separately a done landing obligation; neither is used
  const l=finished();
  s.recordConsumed(l,'get');
  s.decide(l,'applied',{note:'applied by hand',via:'test'});
  only(l,'fetched','landed');
  assert.equal(s.get(l).use_states.landed.evidence.applied_decision.actor,'owner');
  assert.equal(s.get(l).use_states.landed.evidence.landing_obligation,null);
  const ob=finished();
  const receipt=setDelegated(ob,{landing:{state:'applied'}});
  s.db.prepare("INSERT INTO delegated_result_obligations(report_id,request_id,kind,state,operation_id,receipt,created_at,updated_at) VALUES(?,?,'landing','done',?,?,?,?)").run(receipt,ob,receipt+':landing','{"state":"applied"}','2026-12-01T00:00:00.000Z','2026-12-01T00:00:00.000Z');
  assert.equal(s.get(ob).use_states.landed.value,true);
  assert.equal(s.get(ob).use_states.landed.evidence.landing_obligation.state,'done');
  assert.equal(s.get(ob).use_states.used.value,false);
  pass('an applied decision or a done landing obligation sets landed, never used');

  // used: only the owner receipt; revision and receipt are validated and recorded
  const u=finished();
  s.recordConsumed(u,'get');
  for(const bad of [{revision:'abc',receipt:PR},{revision:SHA},{revision:SHA,receipt:'  '},{receipt:PR},{revision:SHA,receipt:'x\ny'}])
    assert.throws(()=>s.integrated(u,null,bad),/integrate needs --(revision|receipt)/);
  only(u,'fetched');
  const first=s.integrated(u,'merged',{revision:SHA.toUpperCase(),receipt:PR});
  assert.deepEqual([first.duplicate,first.revision,first.receipt],[false,SHA,PR]);
  only(u,'fetched','used');
  assert.deepEqual(s.get(u).use_states.used.evidence,{revision:SHA,receipt:PR,revision_known:true,actor:'fix-loop',at:first.integrated_at});
  assert.equal(formatUseStates(s.get(u).use_states),'Use: stale no, unread no, fetched yes, verified no, landed no, used yes');
  // idempotent on the same revision, refused on another
  const again=s.integrated(u,null,{revision:SHA,receipt:'other/repo@main'});
  assert.deepEqual([again.duplicate,again.integrated_at,again.receipt],[true,first.integrated_at,PR]);
  assert.throws(()=>s.integrated(u,null,{revision:OTHER,receipt:PR}),/integrated_revision_conflict/);
  assert.equal(s.db.prepare("SELECT count(*) n FROM lifecycle_events WHERE request_id=? AND type='integrated'").get(u).n,1);
  assert.equal(s.db.prepare('SELECT count(*) n FROM owner_use_receipts WHERE request_id=?').get(u).n,1);
  assert.throws(()=>s.integrated('req_use_unknown',null,{revision:SHA,receipt:PR}),/assignment not found/);
  pass('integrate with a revision and receipt sets used; same revision is idempotent, another is refused');

  // the fix loop gives no revision: used, revision unknown, never "used" with a made-up revision
  const f=finished();
  const legacy=s.integrated(f,'merged https://example.test/pr/1');
  assert.deepEqual([legacy.revision,legacy.receipt],[null,null]);
  assert.equal(s.get(f).use_states.used.value,true);
  assert.equal(s.get(f).use_states.used.evidence.revision_known,false);
  assert.match(formatUseStates(s.get(f).use_states),/used yes \(revision unknown\)$/);
  // an old integrated event with no receipt row reads the same way
  const old=finished();
  s.lifecycle(old,'integrated','fix-loop','legacy');
  assert.equal(s.get(old).use_states.used.evidence.revision_known,false);
  pass('a caller with no revision shows used, revision unknown');

  // the status block counts every state separately (a job counts once in each state it holds)
  const c=s.status().use_states;
  assert.deepEqual({window_days:c.window_days,finished:c.finished,stale:c.stale,unread:c.unread,fetched:c.fetched,verified:c.verified,landed:c.landed,used:c.used,used_revision_unknown:c.used_revision_unknown},
    {window_days:30,finished:n,stale:0,unread:5,fetched:5,verified:1,landed:2,used:3,used_revision_unknown:2});
  pass('status counts finished jobs in each state separately');

  // stale is its own fact: an older version marked old jobs with no decision; the other states stay as they were
  const st=finished();
  const before=Object.fromEntries([a,w,v,failed,ob,f,old,u,st].map(id=>[id,states(id)]));
  now+=2*DAY; const swept=fileAsStale(s,1); now-=2*DAY;
  assert.ok(swept.includes(st)&&!swept.includes(l),'a job with an owner decision is not swept');
  assert.deepEqual(states(st),{stale:true,unread:true,fetched:false,verified:false,landed:false,used:false});
  assert.equal(s.get(st).use_states.stale.evidence.via,'sweep');
  for(const id of swept) assert.deepEqual({...states(id),stale:false},{...before[id],stale:false},'sweeping changed another state');
  // status keeps its counts for a minute (status-read-cache-test); past that window it shows the sweep
  now+=MIN;
  assert.equal(s.status().use_states.stale,swept.length);
  pass('a stale-swept job shows stale independently of the other states');

  // a job deleted unread was never read: the inbox drops it, but no use state or count calls it fetched, read or unread
  const dl=finished();
  const base=useStateCounts(s.db,now), waiting=()=>Object.values(unreceiptedResults(s.db,now)).reduce((n,k)=>n+k.count,0), waitingBefore=waiting();
  s.deleteJob(dl,'owner');
  const after=useStateCounts(s.db,now);
  assert.deepEqual({finished:after.finished,fetched:after.fetched,unread:after.unread,stale:after.stale,deleted:after.deleted},
    {finished:base.finished-1,fetched:base.fetched,unread:base.unread-1,stale:base.stale,deleted:1},'a deleted unread job counts only as deleted');
  const shown=useStates(s.db,{id:dl,status:'finished',report:null,events:s.db.prepare('SELECT type,at,reason FROM lifecycle_events WHERE request_id=? ORDER BY id').all(dl)});
  assert.equal(shown.fetched.value,false); assert.equal(shown.unread.value,false);
  assert.deepEqual(buildInbox([{request_id:dl,status:'finished',inbox:s.ownerInbox(dl)}],'all').items,[],'the inbox still does not list it');
  assert.equal(waiting(),waitingBefore-1,'the status unread line no longer counts it');
  pass('a job deleted unread is not counted as fetched, read or unread, and the inbox still drops it');

  // a job read, accepted or applied before it was deleted keeps its real fetched and landed facts; the fake delete event is the only one dropped
  const rd=finished(), ap=finished();
  s.consumeOnce(rd,'wait'); s.consumeOnce(ap,'wait');
  s.decide(ap,'applied',{note:'applied by hand',via:'test'});
  const beforeDel={rd:states(rd),ap:states(ap)}, countsBefore=useStateCounts(s.db,now), waitingBeforeDel=waiting();
  s.deleteJob(rd,'owner'); s.deleteJob(ap,'owner');
  const countsAfter=useStateCounts(s.db,now);
  const shownNow=id=>Object.fromEntries(Object.entries(useStates(s.db,{id,status:'finished',report:null,events:s.db.prepare('SELECT type,at,reason FROM lifecycle_events WHERE request_id=? ORDER BY id').all(id)})).map(([k,v])=>[k,v.value]));
  assert.equal(shownNow(rd).fetched,true,'read then deleted still counts as fetched');
  assert.equal(shownNow(ap).landed,true,'applied then deleted still counts as landed');
  assert.equal(shownNow(ap).stale,false,'a real decision is not overwritten by the delete stale mark');
  assert.equal(beforeDel.ap.landed,true);
  assert.deepEqual({finished:countsAfter.finished,fetched:countsAfter.fetched,landed:countsAfter.landed,deleted:countsAfter.deleted},
    {finished:countsBefore.finished,fetched:countsBefore.fetched,landed:countsBefore.landed,deleted:countsBefore.deleted},'real counts survive the delete');
  assert.equal(waiting(),waitingBeforeDel-1,'the read job leaves the count when it is deleted; the applied one left it when it was decided');
  pass('a job read or applied and then deleted keeps its real fetched and landed counts');

  // the receipt table refuses UPDATE and DELETE
  assert.throws(()=>s.db.prepare('UPDATE owner_use_receipts SET revision=? WHERE request_id=?').run(OTHER,u),/append-only/);
  assert.throws(()=>s.db.prepare('DELETE FROM owner_use_receipts WHERE request_id=?').run(u),/append-only/);
  assert.equal(s.db.prepare('SELECT revision FROM owner_use_receipts WHERE request_id=?').get(u).revision,SHA);
  pass('the database refuses UPDATE and DELETE on owner use receipts');

  // a job still queued has nothing to read (submitted last, so it never stands ahead of the jobs claimed above)
  s.submit(payload('req_use_running'),{mode:'none'},null,'owner');
  only('req_use_running');
  pass('a job not yet finished shows no use state');
} finally { s.db.close(); rmSync(dir,{recursive:true,force:true}); }
