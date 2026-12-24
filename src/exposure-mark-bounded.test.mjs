// A worker that lists or calls its extra tools marks its jobs "this run could act outside Dalan" (Store.markWorkerExposure).
// The mark goes to the jobs for which something still reads it, never to the whole history of finished jobs.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Store} from './store.mjs';
import {LEGACY_PROFILE} from './workers.mjs';
import {ownerIssuerFingerprint} from './w1-retirement.mjs';
import {grantTransportSession} from './transport-sessions.mjs';

const MIN=60_000, HOUR=60*MIN, subject='local-principal', session='fixture-session', connection='fixture-install';
// The worker is set to "cannot act outside Dalan", so only an extra tool, or the mark it leaves, can hold a job here.
const workers={...LEGACY_PROFILE,workers:new Map([['dot',{...LEGACY_PROFILE.workers.get('dot'),unmediatedEffects:false}]])};
const limits={intervalMs:10*MIN,maxCount:3,silenceMs:20*MIN,leaseMs:HOUR,laneCapacity:50,rewakeMs:90_000,rewakeWindowMs:2*HOUR,
  breakSilenceMs:20*MIN,breakProbeMs:30*MIN,maxClaimsPerHour:1000,maxToolCallsPerHour:1000,maxResponseBytesPerHour:2_500_000};

function open(t,needing=null) {
  const start=Date.parse('2026-12-15T00:00:00Z'), clock={ms:0};
  const s=new Store(':memory:',{now:()=>start+clock.ms,elapsedNow:()=>clock.ms,capacity:50,limits,workers,settlement:{intervalMs:0},
    ownerIssuer:ownerIssuerFingerprint('fixture-operator-key')});
  t.after(()=>s.db.close());
  s.startedMs=start-HOUR;
  // The exchange's own proof of one exact, young run is tested in w1-exchange-scope.test.mjs; here every run has it.
  s.exactExchangeRun=()=>({ok:true,runCap:null});
  if(needing) s.claimsNeedingExposureMark=needing;
  const submit=id=>s.submit({schema_version:1,request_id:id,brief:id,inputs:[],expected_output:'r',execution_scope:'read-only'},{mode:'none'},'','owner');
  const claim=id=>s.claim(id,'dot',subject,50,null,'dot',`acq-${id}-${clock.ms}`);
  const held=id=>s.db.prepare('SELECT * FROM claims WHERE request_id=?').get(id);
  const finish=id=>s.finish(id,held(id).claim_id,'completed','done','result',subject,null,'dot');
  // As the server does it: in the same step as the finish, before any other call can come in.
  const exchange=id=>s.w1Exchanges.open({requestId:id,claimId:held(id).claim_id,epoch:held(id).epoch,worker:'dot',subject,connectionId:connection,
    sessionId:session,profile:s.w1Exchanges.domainOf(id)});
  const exchanged=(id,next)=>{ const c=held(id);
    return grantTransportSession.run(session,()=>s.checkFinishExchange({key:`${id}\0${c.claim_id}\0${c.epoch}`},{id:next,worker:'dot',subject,connectionId:connection})); };
  const ask=id=>s.askQuestion(id,held(id).claim_id,`q-${clock.ms}`,'Which one?',subject,'dot');
  s.db.prepare("INSERT INTO registered_tools(name,description,input_schema,class,handler,schema_hash,enabled,created_at) VALUES('fixture_publish','t','{}','write',?,?,1,?)")
    .run(JSON.stringify({kind:'command'}),'0'.repeat(64),s.stamp());
  const lend=()=>s.db.prepare("INSERT OR IGNORE INTO tool_grants(tool,worker,granted_at) VALUES('fixture_publish','dot',?)").run(s.stamp());
  const revoke=()=>s.db.prepare('DELETE FROM tool_grants').run();
  return {s,clock,submit,claim,held,finish,exchange,exchanged,ask,lend,revoke};
}
const everyActiveClaim=function(worker) { return this.db.prepare("SELECT * FROM claims WHERE worker=? AND state='active'").all(worker); };
// The set that is needed, with one part left out.
const without=part=>function(worker) {
  return everyActiveClaim.call(this,worker).filter(c=>this.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(c.request_id).status==='claimed'
    ||part!=='holds'&&this.stopUnprovedHold(c.request_id,c.claim_id)
    ||part!=='exchanges'&&this.db.prepare('SELECT 1 FROM w1_exchanges WHERE request_id=? AND disposition IS NULL').get(c.request_id));
};

test('a call for the extra tools reads only the jobs that still need the mark, however many jobs have finished before',t=>{
  const {s,submit,claim,held,lend}=open(t);
  submit('now'); claim('now'); lend();
  const job=s.db.prepare("INSERT INTO assignments(request_id,payload_hash,payload,created_at,status,thread_id,environment_id,target_worker) VALUES(?,?,'{}',?,'finished','','','dot')");
  const past=s.db.prepare("INSERT INTO claims(request_id,claimant,claim_id,claimed_at,state,worker) VALUES(?,'fixture',?,?,'active','dot')");
  s.transaction(()=>{ for(let i=0;i<3000;i++) { const id='finished-'+i; job.run(id,id,'2020-01-01T00:00:00.000Z'); past.run(id,id,'2020-01-01T00:00:00.000Z'); } });
  const read=[], tools=s.outsideEffectTools.bind(s);
  s.outsideEffectTools=c=>{ read.push(c.request_id); return tools(c); };
  assert.equal(s.markWorkerExposure('dot','list_tools'),1);
  assert.deepEqual([...new Set(read)],['now']);
  assert.ok(held('now').effect_exposed_at);
  const plan=[], prepare=s.db.prepare.bind(s.db);
  s.db.prepare=sql=>{ plan.push(...prepare('EXPLAIN QUERY PLAN '+sql).all().map(row=>row.detail)); return prepare(sql); };
  try { s.claimsNeedingExposureMark('dot'); } finally { s.db.prepare=prepare; }
  // SCAN o is the list of open jobs itself; every table is reached through an index that holds only its open rows, or by key.
  assert.deepEqual(plan.filter(line=>/^SCAN /.test(line)&&!/^SCAN (o|stop_unproved_holds USING INDEX stop_unproved_holds_open)$/.test(line)),[]);
  assert.ok(plan.some(line=>/^SEARCH c USING INDEX \S+ \(request_id=\?\)/.test(line)),plan.join('\n'));
});

test('a job cancelled while its run is held takes the mark, so its place is not freed when the tool is taken back',t=>{
  const {s,clock,submit,claim,held,lend,revoke}=open(t);
  submit('j'); claim('j'); lend();
  s.cancel('j','owner stop');            // held: the tool can act outside Dalan, and the run has not been shown it yet
  s.markWorkerExposure('dot','list_tools');
  assert.ok(held('j').effect_exposed_at);
  revoke(); clock.ms+=2*HOUR; s.sweepStaleLeases();
  assert.ok(s.stopUnprovedHold('j',held('j').claim_id),'still held: the run was shown the tool');
});

test('a finished job whose place is about to go to the next job takes the mark, so the place is not given away',t=>{
  for(const shown of [false,true]) {
    const {s,submit,claim,finish,exchange,exchanged,lend,revoke}=open(t);
    submit('j'); submit('next'); claim('j'); finish('j'); exchange('j');
    lend(); if(shown) s.markWorkerExposure('dot','call_tool_write'); revoke();
    const got=exchanged('j','next');
    assert.equal(got.ok,!shown,JSON.stringify(got));
    if(shown) assert.equal(got.reason,'released_seat_unverified');
  }
});

// Two bridges take the same random operations; one marks every active claim (as before), the other only the claims that need it.
// After each operation everything that follows from a mark must be the same on both.
function random(seed) { return ()=>{ seed=seed+0x6d2b79f5|0; let x=Math.imul(seed^seed>>>15,1|seed); x=x+Math.imul(x^x>>>7,61|x)^x; return ((x^x>>>14)>>>0)/4294967296; }; }
const randomId=/\b([a-z0-9]+)_[0-9a-f]{8}-[0-9a-f-]{27}/g;   // each bridge makes its own
function seen(f,ids) {
  const {s}=f, all=sql=>s.db.prepare(sql).all().map(row=>({...row}));
  const attempt=fn=>{ try { return fn(); } catch(error) { return error.code??error.message.replace(randomId,'$1'); } };
  const holds=s.db.prepare('SELECT * FROM stop_unproved_holds WHERE resolved_at IS NULL ORDER BY request_id').all();
  const accounts=s.chargeAccounting('dot');
  return {
    jobs:all('SELECT request_id,status,cancelled_reason FROM assignments ORDER BY request_id'),
    claims:all('SELECT request_id,state,epoch,abandon_reason FROM claims ORDER BY request_id'),
    holds:all('SELECT request_id,epoch,reason,fence_refused,held_at,resolved_at,resolution,residual FROM stop_unproved_holds ORDER BY request_id,epoch'),
    exchanges:all('SELECT request_id FROM w1_exchanges WHERE disposition IS NULL ORDER BY request_id').map(row=>[row.request_id,ids.map(id=>f.exchanged(row.request_id,id).reason)]),
    freesAlone:holds.map(h=>[h.request_id,s.heldLaneFreesAlone(h)]),
    retire:holds.map(h=>[h.request_id,attempt(()=>s.transaction(()=>{ s.retirementDecisionInTransaction(h,'operator: fixture'); throw new Error('retired'); }))]),
    marks:holds.map(h=>[h.request_id,s.exposureMark(h)]),
    accounts:Object.fromEntries(Object.entries(accounts).map(([name,list])=>[name,[...list].sort()])),
    places:s.workerOccupiedClaims('dot'),
    status:s.leaseRecoveryStatus(),
  };
}
function run(t,seed,needing,states=new Set()) {
  const next=random(seed), pick=list=>list[Math.floor(next()*list.length)];
  const before=open(t,everyActiveClaim), after=open(t,needing), ids=Array.from({length:8},(_,i)=>'j'+i);
  const both=fn=>{ const said=[before,after].map(f=>{ try { fn(f); return 'done'; } catch(error) { return error.message.replace(randomId,'$1'); } }); return said; };
  for(const id of ids) both(f=>f.submit(id));
  for(let step=0;step<45;step++) {
    const id=pick(ids), ms=pick([MIN,10*MIN,HOUR+MIN]), withExchange=next()<.5;
    const op=pick(['claim','claim','claim','finish','cancel','abandon','ask','release','lend','lend','list','list','list','revoke','sweep','wait','wait','deadline']);
    const said=both(f=>({claim:()=>f.claim(id),finish:()=>{ f.finish(id); if(withExchange) f.exchange(id); },cancel:()=>f.s.cancel(id,'stop'),
      abandon:()=>f.s.abandon(id,{actor:'operator',reason:'operator_abandon'}),ask:()=>f.ask(id),
      release:()=>f.s.releaseWorkerClaim(id,f.held(id).claim_id,f.held(id).epoch,'done here'),
      lend:f.lend,list:()=>f.s.markWorkerExposure('dot','list_tools'),revoke:f.revoke,
      sweep:()=>{ f.s.w1Exchanges.sweep(); f.s.sweepStaleLeases(); },wait:()=>{ f.clock.ms+=ms; },
      deadline:()=>{ f.clock.ms+=73*HOUR; f.s.settlement.drain(); }})[op]());
    const [a,b]=[before,after].map((f,i)=>({said:said[i],...seen(f,ids)}));
    if(JSON.stringify(a)!==JSON.stringify(b)) return {step,op,id,a,b};
    for(const row of after.s.db.prepare(`SELECT a.status,c.state,EXISTS(SELECT 1 FROM stop_unproved_holds h WHERE h.request_id=a.request_id AND h.resolved_at IS NULL) held,
      EXISTS(SELECT 1 FROM w1_exchanges x WHERE x.request_id=a.request_id AND x.disposition IS NULL) exchange FROM assignments a JOIN claims c USING(request_id)`).all())
      states.add([row.status,row.state,row.held?'held':'',row.exchange?'exchange':''].filter(Boolean).join(' '));
  }
  return null;
}

test('on random histories nothing that follows from a mark changes; leaving out the holds or the exchanges would',t=>{
  const states=new Set();
  for(const seed of [1,2,3,4,7,44]) {
    const differs=run(t,seed,null,states);
    if(differs) assert.deepEqual(differs.b,differs.a,`seed ${seed}, step ${differs.step}: ${differs.op} ${differs.id}`);
    assert.equal(differs,null,`seed ${seed}`);
  }
  for(const state of ['claimed active','claimed active held','cancelled active','cancelled active held','finished active','finished active held','finished active exchange','queued abandoned'])
    assert.ok(states.has(state),`the histories never reached: ${state} (reached: ${[...states].sort().join('; ')})`);
  // Seeds at which the comparison notices a set that is too small. If the operations above change, search for new ones.
  assert.ok(run(t,7,without('holds')),'the comparison notices that the open holds are left out');
  assert.ok(run(t,44,without('exchanges')),'the comparison notices that the open exchanges are left out');
});
