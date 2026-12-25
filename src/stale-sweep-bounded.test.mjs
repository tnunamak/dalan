import assert from 'node:assert/strict';
import fs from 'node:fs';
import {test} from 'node:test';
import {noticeUnclaimed} from './same-job-attempts.mjs';
import {Store} from './store.mjs';

test('ordinary stale sweep bounds examined active rows and reaches an eligible tail',t=>{
  const s=new Store(':memory:'); t.after(()=>s.db.close());
  s.clockAllowsRelease=()=>true;
  const job=s.db.prepare("INSERT INTO assignments(request_id,payload_hash,payload,created_at,status,thread_id,environment_id,target_worker) VALUES(?,?,'{}',?,'claimed','','','dot')");
  const claim=s.db.prepare("INSERT INTO claims(request_id,claimant,claim_id,claimed_at,state,worker) VALUES(?,'fixture',?,?,?,?)");
  s.transaction(()=>{
    const at='2020-01-01T00:00:00.000Z';
    for(let i=0;i<8000;i++){
      const id='history-'+String(i).padStart(5,'0');
      job.run(id,id,at); claim.run(id,id,at,'abandoned','dot');
    }
    for(let i=0;i<130;i++){
      const id='active-'+String(i).padStart(3,'0');
      job.run(id,id,at); claim.run(id,id,at,'active',i===129?'other':'dot');
    }
  });
  let examined=[];
  s.heldAfterStart=c=>{examined.push(c.request_id); return c.request_id!=='active-129';};
  s.fenceReleases=()=>true;
  s.leaseExpired=()=>true;
  s.abandon=id=>{s.db.prepare("UPDATE claims SET state='abandoned' WHERE request_id=?").run(id);return {};};
  const all=[];
  for(let pass=0;pass<3;pass++){
    examined=[];
    const before=s.db.prepare('SELECT total_changes() AS changes').get().changes;
    all.push(...s.sweepStaleLeases());
    assert.ok(examined.length<=64,'examined '+examined.length+' active candidates');
    if(pass<2)assert.equal(s.db.prepare('SELECT total_changes() AS changes').get().changes,before,'discovery alone writes no restore fact');
    assert.equal(examined.filter(id=>id.startsWith('history')).length,0);
  }
  assert.deepEqual(all,['active-129']);
  examined=[];
  assert.deepEqual(s.sweepStaleLeases(),[]);
  assert.equal(examined[0],'active-000','a wrapped pass revisits the held prefix');
});

// Seen live: 77,000 finished jobs, and a worker that had gone silent kept its place for up to 12 minutes.
test('a run that ended is taken back at the next sweep, however many jobs have finished before',t=>{
  const s=new Store(':memory:'); t.after(()=>s.db.close());
  s.clockAllowsRelease=()=>true;
  const job=s.db.prepare("INSERT INTO assignments(request_id,payload_hash,payload,created_at,status,thread_id,environment_id,target_worker) VALUES(?,?,'{}',?,?,'','','dot')");
  const claim=s.db.prepare("INSERT INTO claims(request_id,claimant,claim_id,claimed_at,state,worker) VALUES(?,'fixture',?,?,'active','dot')");
  s.transaction(()=>{
    for(let i=0;i<1000;i++){ const id='finished-'+i; job.run(id,id,'2020-01-01T00:00:00.000Z','finished'); claim.run(id,id,'2020-01-01T00:00:00.000Z'); }
    job.run('silent','silent','2020-01-02T00:00:00.000Z','claimed'); claim.run('silent','silent','2020-01-02T00:00:00.000Z');
  });
  s.heldAfterStart=()=>false; s.fenceReleases=()=>true; s.leaseExpired=()=>true;
  s.abandon=id=>{s.db.prepare("UPDATE claims SET state='abandoned' WHERE request_id=?").run(id);return {};};
  assert.deepEqual([...s.sweepStaleLeases()],['silent']);
});

// A finished job keeps its claim row in state 'active', so "active claims of this worker" grows with history. A question
// about the jobs held now must start from the open jobs (assignments.status), or every worker poll reads every past job.
const literals=/`(?:[^`\\]|\\.)*`|"(?:[^"\\\n]|\\.)*"/g;
const heldJobs=sql=>/\bJOIN\b/.test(sql)&&/\bclaims c\b/.test(sql)&&/\bassignments a\b/.test(sql)&&/^\s*(?:SELECT|WITH)\b/.test(sql)
  &&sql.includes("a.status='claimed'")&&sql.includes("c.state='active'")&&!/\brequest_id=\?/.test(sql)&&!/\bLEFT JOIN claims c\b/.test(sql);

test('every question about the jobs held now starts from the open jobs, not from the claim history',t=>{
  const s=new Store(':memory:'); t.after(()=>s.db.close());
  const src=new URL('./',import.meta.url), bad=[]; let seen=0;
  for(const file of fs.readdirSync(src).filter(name=>name.endsWith('.mjs')&&!name.endsWith('.test.mjs')))
    for(const [literal] of fs.readFileSync(new URL(file,src),'utf8').matchAll(literals)) {
      const sql=literal.slice(1,-1).replace(/\$\{[^}]*\}/g,'0');
      if(!heldJobs(sql)) continue;
      seen++;
      const plan=s.db.prepare('EXPLAIN QUERY PLAN '+sql).all().map(row=>row.detail).filter(line=>/^(SCAN|SEARCH) /.test(line));
      const claims=plan.findIndex(line=>/^\w+ c\b/.test(line)), open=plan.findIndex(line=>/^SEARCH a\b.*\(status=\?/.test(line));
      if(open<0||claims<open) bad.push(`${file}: ${sql.replace(/\s+/g,' ').slice(0,160)}\n  ${plan.join('\n  ')}`);
    }
  // Exact, so that a statement this search no longer sees fails here. Added or removed one on purpose: change the number.
  assert.equal(seen,28,'statements about the jobs held now');
  assert.deepEqual(bad,[]);
});

// Seen live: 94 waiting jobs and 101,000 past "queued" events. Each look at the waiting jobs took 8 seconds and nothing else got an answer.
test('the look at the jobs that nobody took stays quick with many of them and a long history',t=>{
  const s=new Store(':memory:'); t.after(()=>s.db.close());
  Object.assign(s.limits,{carryJobs:true,claimSilenceMs:60_000}); s.startedMs=0;
  const old='2020-01-01T00:00:00.000Z';
  const job=s.db.prepare("INSERT INTO assignments(request_id,payload_hash,payload,created_at,status,thread_id,environment_id,target_worker) VALUES(?,?,'{}',?,?,'','','dot')");
  const claim=s.db.prepare("INSERT INTO claims(request_id,claimant,claim_id,claimed_at,abandoned_at,state,worker) VALUES(?,'fixture',?,?,?,'abandoned','dot')");
  s.transaction(()=>{
    for(let i=0;i<120;i++){ const id='waiting-'+i; job.run(id,id,old,'queued'); claim.run(id,id,old,old); }
    for(let i=0;i<1000;i++) job.run('finished-'+i,'finished-'+i,old,'finished');
    s.db.prepare(`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<99999)
      INSERT INTO lifecycle_events(request_id,type,at,actor,source) SELECT 'finished-'||(i%1000),'queued',?,'owner','live' FROM n`).run(old);
  });
  const began=performance.now();
  noticeUnclaimed(s);
  assert.ok(s.unclaimedPassAt>0,'the look took place');
  const took=performance.now()-began;
  assert.ok(took<2000,`one look took ${Math.round(took)} ms`);
});

// Without a hint SQLite answers "the first or last time of this job's event" from the index of all events of that type, and walks
// them until it meets one of this job: for a job without such an event, that is all of them.
test('a question for the first or last time of one job\'s event names the index of the job',()=>{
  const src=new URL('./',import.meta.url), bad=[]; let seen=0;
  for(const file of fs.readdirSync(src).filter(name=>name.endsWith('.mjs')&&!name.endsWith('.test.mjs')))
    for(const [text] of fs.readFileSync(new URL(file,src),'utf8').matchAll(/SELECT [^`;]{0,120}?FROM lifecycle_events\b[^`;]*?(?=\)|["`;]|\.get\()/g)) {
      if(!/\brequest_id=/.test(text)||!/^SELECT (?:max|min)\((?:\w+\.)?at\)|ORDER BY (?:\w+\.)?at\b/.test(text)) continue;
      seen++;
      if(!text.includes('INDEXED BY lifecycle_events_request')&&!/\+\w+\.type=/.test(text)) bad.push(`${file}: ${text.replace(/\s+/g,' ')}`);
    }
  assert.ok(seen>=6,`${seen} seen`);
  assert.deepEqual(bad,[]);
});
