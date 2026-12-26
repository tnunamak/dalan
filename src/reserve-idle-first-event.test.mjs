// How long a worker's reserved places stood idle: the reads for its first record stay small, and the figure stays the same.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Store} from './store.mjs';

const now=Date.parse('2026-01-03T12:00:00.000Z'), HOUR=60*60*1000, MINUTE=60*1000;
const iso=ms=>new Date(ms).toISOString();

function fixture(t) {
  const store=new Store(':memory:',{now:()=>now});
  t.after(()=>store.db.close());
  // Only the figure is tested here, not the capacity policy.
  store.callerReserve=()=>1;
  store.callerCapacity=()=>2;
  let n=0;
  const event=(worker,type,at,job=`job-${++n}`,claim=null)=>store.db.prepare(
    "INSERT INTO lifecycle_events(request_id,claim_id,type,at,actor,source,worker) VALUES(?,?,?,?,'fixture','live',?)").run(job,claim,type,iso(at),worker);
  const job=(worker,at,waiting=0)=>{
    const id=`job-${++n}`;
    store.db.prepare(`INSERT INTO assignments(request_id,payload,payload_hash,thread_id,environment_id,created_at,target_worker,caller_waiting)
      VALUES(?,'{}','hash','thread','environment',?,?,?)`).run(id,iso(at),worker,waiting);
    return id;
  };
  const claim=(worker,at,id=job(worker,at))=>{
    store.db.prepare("INSERT INTO claims(request_id,claimant,claim_id,claimed_at,worker) VALUES(?,'fixture',?,?,?)").run(id,`claim-${id}`,iso(at),worker);
    event(worker,'claimed',at,id,`claim-${id}`);
    return id;
  };
  return {store,event,job,claim};
}

// The three reads as they were: the earliest of each table, then the latest of the window and that.
function plainStart(store,worker,windowStart) {
  const firsts=['SELECT min(at) first FROM lifecycle_events WHERE worker=?','SELECT min(created_at) first FROM assignments WHERE target_worker=?',
    'SELECT min(claimed_at) first FROM claims WHERE worker=?'].map(sql=>store.db.prepare(sql).get(worker).first).filter(at=>at!==null).map(at=>Date.parse(at));
  return firsts.length?Math.max(windowStart,Math.min(...firsts)):null;
}
function figure(store,worker,start) {
  store.reserveIdleMinutesCache.clear();
  if(start) store.reserveHistoryStart=(...given)=>start(store,...given);
  try { return store.reserveIdleMinutes24h(worker); } finally { delete store.reserveHistoryStart; }
}
function reads(store,worker) {
  const plans=[], prepare=store.db.prepare;
  store.db.prepare=sql=>{
    const statement=prepare.call(store.db,sql);
    if(!/^\s*SELECT\b/i.test(sql)) return statement;
    const seen=args=>plans.push({sql,plan:prepare.call(store.db,'EXPLAIN QUERY PLAN '+sql).all(...args).map(row=>row.detail).join(' | ')});
    return {get:(...args)=>{seen(args);return statement.get(...args);},all:(...args)=>{seen(args);return statement.all(...args);}};
  };
  try { figure(store,worker); } finally { delete store.db.prepare; }
  return plans;
}

test('a worker with a claim from before the window needs neither its jobs nor its events for the start',t=>{
  const {store,claim}=fixture(t);
  claim('mine',now-48*HOUR);
  const firsts=reads(store,'mine').filter(({sql})=>/min\(created_at\)|min\(at\)/.test(sql));
  assert.deepEqual(firsts,[]);
});

test('a worker without a claim or job from before the window costs one pass over the events, as before',t=>{
  const {store,event,claim}=fixture(t);
  event('other','working',now-48*HOUR);
  event('events only','working',now-48*HOUR);
  claim('first day',now-2*HOUR);
  for(const worker of ['never used','events only','first day']) {
    const events=reads(store,worker).filter(({sql})=>/first FROM lifecycle_events/.test(sql)).map(({sql})=>sql);
    assert.deepEqual(events,['SELECT min(at) first FROM lifecycle_events WHERE worker=?'],worker);
  }
  assert.equal(figure(store,'never used'),0);
});

test('the figure is the one of the plain reads, over many mixed histories',t=>{
  // A fixed sequence, so that a failure repeats.
  let seed=306;
  const pick=list=>{seed=(seed*1103515245+12345)%2147483648;return list[Math.floor(seed/65536)%list.length];};
  const ages=[0,MINUTE,30*MINUTE,2*HOUR,23*HOUR,24*HOUR-MINUTE,24*HOUR-1,24*HOUR,24*HOUR+1,25*HOUR,3*24*HOUR,8*24*HOUR];
  const workers=['a','b','c','d'], everyone=[...workers,'never used'], seen={none:0,inside:0,full:0};
  for(let round=0;round<80;round++) {
    const {store,event,job,claim}=fixture(t);
    for(const worker of workers) for(let i=pick([0,1,1,2,4]);i>0;i--) {
      const at=now-pick(ages), kind=pick(['event','job','waiting','claim','ended claim']);
      if(kind==='event') event(worker,pick(['working','queued','delivery_sent']),at);
      else if(kind==='job') job(worker,at);
      else if(kind==='waiting') event(worker,'queued',at,job(worker,at,1));
      else {
        const id=claim(worker,at);
        if(kind==='ended claim') event(worker,pick(['completed','abandoned']),Math.min(now,at+pick([MINUTE,HOUR,5*HOUR])),id,`claim-${id}`);
      }
    }
    for(const worker of everyone) {
      const start=plainStart(store,worker,now-24*HOUR);
      assert.equal(store.reserveHistoryStart(worker,now-24*HOUR),start,`round ${round}, worker ${worker}: start`);
      assert.equal(figure(store,worker),figure(store,worker,plainStart),`round ${round}, worker ${worker}: minutes`);
      seen[start===null?'none':start===now-24*HOUR?'full':'inside']++;
    }
  }
  assert.ok(Object.values(seen).every(n=>n>=20),`every kind of history occurs: ${JSON.stringify(seen)}`);
});

test('the first record bounds the figure',t=>{
  for(const [age,expected] of [[48,1440],[2,120],[null,0]]) {
    const {store,event}=fixture(t);
    event('other','working',now-48*HOUR);
    if(age!==null) event('mine','working',now-age*HOUR);
    assert.equal(figure(store,'mine'),expected,`first event ${age} hours ago`);
  }
});
