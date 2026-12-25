import assert from 'node:assert/strict';
import {test} from 'node:test';
import {releaseAdoptionReport,collectReleaseAdoption} from './worker-adoption-report.mjs';
const a='2026-12-04T23:00:00.000Z', b='2026-12-05T01:00:00.000Z', c='2026-12-05T02:00:00.000Z';
const d='2026-12-05T03:00:00.000Z',e='2026-12-05T04:00:00.000Z';
const probe='release_probe_'+ 'a'.repeat(44);
const jobs=['alpha','beta','missing','filler',probe].map(id=>({
  request_id:id,caller_waiting:1, owner_bound:true, durable_offer:id==='alpha',classification:id==='filler'?'fleet_filler':null,
}));
const event=(id,cl,epoch,type,at,worker='dot')=>({request_id:id,claim_id:cl,epoch,type,at,worker,source:'live'});
test('crossing and concurrent claims, known replay exclusions and unknown coverage',()=>{
  const result=releaseAdoptionReport({day:'2026-12-05',now:Date.parse(e),jobs,events:[
    event('alpha','x',1,'claimed',a),event('alpha','x',1,'claimed',a),event('alpha','x',1,'abandoned',c),
    event('alpha','y',2,'claimed',b),event('alpha','y',2,'completed',d),event('beta','b',1,'claimed',b,'muse'),
    event('missing','m',1,'claimed',b),event('filler','f',1,'claimed',b),event(probe,'p',1,'claimed',b)],
    claims:[{request_id:'beta',claim_id:'b',epoch:1,state:'active',lease_deadline_at:d,worker:'muse'}],handoffs:[
      {id:'routed',at:b,eligible:true,route:'dalan',request_id:'alpha'},
      {id:'routed',at:b,eligible:true,route:'dalan',request_id:'alpha'},
      {id:'local',at:b,eligible:true,route:'local'},
      {id:'no durable evidence',at:b,eligible:true,route:'dalan',request_id:'beta'},
      {id:'fake-probe',at:b,eligible:true,route:'dalan',request_id:probe,kind:'probe'},
      {id:'outside day',at:a,eligible:true,route:'local'},
    ]});
  assert.equal(result.workers['dot'].claimed_slot_hours,3);
  assert.equal(result.workers.muse.claimed_slot_hours,2);
  assert.equal(result.workers['dot'].unknown_attempt_ends,1);
  assert.equal(result.excluded_attempts,2);
  assert.deepEqual(Object.values(result.handoffs).slice(0,5),[3,1,1,1,null]);
  assert.doesNotMatch(JSON.stringify(result),/alpha|fake-probe|request_id/);
});

const ownerJob=(request_id, extra={})=>({request_id,caller_waiting:1,owner_bound:true,...extra});
test('a named third worker keeps only exact caller work across midnight and replay',()=>{
  const late='2026-12-04T23:59:30.000Z', close='2026-12-05T00:02:00.000Z';
  const started='2026-12-05T00:00:30.000Z';
  const sample=event('fixture-custom-job','fictional-claim',1,'claimed',late,'review-team');
  const report=releaseAdoptionReport({day:'2026-12-05',now:Date.parse(e),jobs:[ownerJob('fixture-custom-job')],
    claims:[],events:[sample,sample,
      event('fixture-custom-job','fictional-claim',1,'work_started',started,'review-team'),
      event('fixture-custom-job','fictional-claim',1,'completed',close,'review-team'),
      {...event('fixture-custom-job','unreplayed',2,'claimed',b,'replay-only-worker'),source:'replay'},
    ]});
  assert.equal(report.workers['review-team']?.claimed_ms,120_000);
  assert.equal(report.workers['review-team'].observed_substantive_ms,90_000);
  assert.equal(report.workers['review-team'].attributed_closed_attempts,1);
  assert.equal(report.workers['dot'].claimed_ms,0);
  assert.equal(report.workers.muse.claimed_ms,0);
  assert.deepEqual(Object.keys(report.workers),['dot','muse','review-team']);
  assert.match(report.coverage,/not worker configuration or capacity/);
  assert.doesNotMatch(JSON.stringify(report),/fixture-custom-job|fictional-claim|replay-only-worker/);
});

test('other worker names remain absent without an attributable matched owner and live work',()=>{
  const report=releaseAdoptionReport({day:'2026-12-05',now:Date.parse(e),claims:[],jobs:[
    ownerJob(probe),ownerJob('fixture-filler',{classification:'fleet_filler'}),ownerJob('other-owner-job',{owner_bound:false}),
    ownerJob('not-caller-job',{caller_waiting:0}),ownerJob('unsupported-actor-job'),
  ],events:[
    event(probe,'probe',1,'claimed',b,'probe-only-worker'),
    event('fixture-filler','filler',1,'claimed',b,'filler-only-worker'),
    event('other-owner-job','nonowner',1,'claimed',b,'nonowner-worker'),
    event('not-caller-job','noncaller',1,'claimed',b,'noncaller-worker'),
    event('missing-owner-job','missing',1,'claimed',b,'unmatched-worker'),
    event('unsupported-actor-job','reserved',1,'claimed',b,'pool'),
  ]});
  assert.deepEqual(Object.keys(report.workers),['dot','muse']);
  assert.equal(report.excluded_attempts,2);
  assert.equal(report.unattributed_attempts,4);
  assert.doesNotMatch(JSON.stringify(report),/probe-only|filler-only|nonowner|noncaller|unmatched|pool|other-owner-job/);
});

test('missing observations preserve only the baseline rows; valid literal names are own data',()=>{
  const options={day:'2026-12-05',now:Date.parse(e),claims:[]};
  const absent=releaseAdoptionReport({...options,jobs:[],events:[]});
  assert.deepEqual(Object.keys(absent.workers),['dot','muse']);
  assert.equal(absent.handoffs.denominator,null);
  assert.match(absent.coverage,/not worker configuration or capacity/);
  const literal=releaseAdoptionReport({...options,jobs:[ownerJob('literal-worker-job')],events:[
    event('literal-worker-job','literal',1,'claimed',b,'constructor'),
    event('literal-worker-job','literal',1,'completed',c,'constructor'),
  ]});
  assert(Object.hasOwn(literal.workers,'constructor'));
  assert.equal(literal.workers.constructor.claimed_ms,3_600_000);
});

test('historical report counts the in-day portion of a claim that completed just after midnight',async()=>{
  const {Store}=await import('./store.mjs');
  const claimAt='2026-12-05T23:59:30.000Z';
  let wall=Date.parse(claimAt);
  const store=new Store(':memory:',{now:()=>wall});
  const request_id='fixture_caller_bound';
  try{
    const payload={schema_version:1,request_id,inputs:[],brief:'Caller private text, inert fixture',
      expected_output:'one fixture',execution_scope:'read-only'};
    store.submit(payload,{mode:'none'},null,'fixture-owner',false,null,'normal',null,payload,null,'dot','worker','worker',
      null,null,'original-command',null,null,null,null,null,null,null,true);
    const claim=store.claim(request_id,'fixture-worker','fixture-subject',4);
    assert.equal(store.get(request_id).timing.first_substantive_at,null);
    wall+=1_000;
    store.recordToolActivity(request_id,'fixture-subject','dot','read_file',{workspace:true,claimId:'wrong'});
    assert.equal(store.get(request_id).timing.first_substantive_at,null);
    store.recordToolActivity(request_id,'fixture-subject','dot','read_file',{workspace:true,claimId:claim.claim_id});
    const first=new Date(wall).toISOString();
    assert.equal(store.get(request_id).timing.first_substantive_at,first);
    wall+=1_000;
    store.recordToolActivity(request_id,'fixture-subject','dot','read_file',{workspace:true,claimId:claim.claim_id});
    assert.equal(store.get(request_id).timing.first_substantive_at,first);
    assert.equal(store.get(request_id).timing.ended_at,null);
    wall+=58_000;
    store.finish(request_id,claim.claim_id,'completed','fixture summary','owner private output, inert fixture','fixture-subject');
    store.db.prepare("UPDATE claims SET state='abandoned' WHERE request_id=?").run(request_id);
    const report=collectReleaseAdoption(store.db,{day:'2026-12-05',now:wall+60_000,handoffs:[{
      id:'known handoff',at:claimAt,eligible:true,route:'dalan',request_id,
    }]});
    assert.equal(report.workers['dot'].claimed_ms,30_000);
    assert.equal(report.workers['dot'].observed_substantive_ms,29_000);
    assert.equal(store.get(request_id).timing.ended_at,new Date(wall).toISOString());
    assert.equal(report.handoffs.verified_dalan,1);
    assert.doesNotMatch(JSON.stringify(report),/private text|private output|fixture_caller/);
  }finally{store.db.close();}
});

test('native metrics keep host usage, cache semantics and absent observations separate',async()=>{
  const {aggregateNativeMetrics}=await import('./native-wrapper-metrics.mjs');
  const clock_id='scratch-clock';
  const events=[
    {kind:'wait_start',wait_id:'first',at_ms:0,clock_id,tool_output:'withheld'},
    {kind:'wait_end',wait_id:'first',at_ms:1800000,clock_id},
    {kind:'wait_start',wait_id:'resumed',at_ms:1810000,clock_id},
    {kind:'wait_end',wait_id:'resumed',at_ms:1850000,clock_id},
    {kind:'coverage',actor:'wrapper',metric:'turns',complete:true},
    {kind:'model_turn',actor:'wrapper',turn_id:'one',source:'host-model-event',note:'withheld'},
    {kind:'coverage',actor:'wrapper',metric:'usage',complete:true},
    {kind:'usage_delta',actor:'wrapper',observation_id:'delta',source:'host-meter',cache_semantics:'input_includes_cache_read',
      input_tokens:12,output_tokens:3,cache_read_tokens:5}
  ];
  const result=aggregateNativeMetrics({host:'claude-code',clock_id,events:[...events,events[5],events[7]]});
  assert.equal(result.elapsed_ms,1840000);assert.equal(result.waits,2);
  assert.equal(result.wrapper.turns,1);assert.equal(result.wrapper.input_tokens,12);
  assert.equal(result.wrapper.cache_read_tokens,5);assert.equal(result.wrapper.cache_write_tokens,null);
  assert.equal(result.parent.turns,null);assert.equal(result.parent.input_tokens,null);
  assert(!JSON.stringify(result).includes('withheld'));
  const partial=aggregateNativeMetrics({host:'codex',clock_id,events:events.filter(e=>e.wait_id!=='resumed'||e.kind!=='wait_end')});
  assert.equal(partial.elapsed_ms,null);assert.equal(partial.timing_complete,false);
  const mixed=aggregateNativeMetrics({host:'codex',clock_id,events:[...events,{...events[7],observation_id:'delta2',cache_semantics:'input_excludes_cache_read'}]});
  assert.equal(mixed.wrapper.input_tokens,null);assert.equal(mixed.wrapper.output_tokens,6);
});

test('daily evidence: a finish alone is neither a read nor a use; reads and uses count distinct jobs per day and worker',()=>{
  const base={now:Date.parse('2026-12-07T00:00:00.000Z'),jobs:[],events:[],claims:[]};
  const rows=(request_id,worker,...at)=>at.map(a=>({request_id,worker,at:a}));
  const reads=[
    ...rows('read-twice','dot','2026-12-05T10:00:00.000Z','2026-12-05T11:00:00.000Z'),
    ...rows('read-then-used','dot','2026-12-05T12:00:00.000Z'),
    ...rows('edge-late','muse','2026-12-05T23:59:59.999Z'),
    ...rows('edge-early','muse','2026-12-06T00:00:00.000Z'),
    ...rows('unknown-worker','unknown','2026-12-05T12:00:00.000Z')];
  const uses=[...rows('read-then-used','dot','2026-12-06T09:00:00.000Z')];
  const day1=releaseAdoptionReport({...base,day:'2026-12-05',reads,uses});
  const day2=releaseAdoptionReport({...base,day:'2026-12-06',reads,uses});
  assert.equal(day1.workers['dot'].exact_reads,2);       // read-twice once, read-then-used once; finished-only in neither
  assert.equal(day1.workers['dot'].use_receipts,0);
  assert.equal(day1.workers.muse.exact_reads,1);      // 23:59:59.999 is day 1
  assert.equal(day2.workers.muse.exact_reads,1);      // 00:00:00.000 is day 2
  assert.equal(day2.workers['dot'].exact_reads,0);
  assert.equal(day2.workers['dot'].use_receipts,1);      // used the next day
  assert.deepEqual(Object.keys(day1.workers),['dot','muse']);
  assert.match(day1.reads_and_use_coverage,/finish alone counts in neither/);
  assert.deepEqual(releaseAdoptionReport({...base,day:'2026-12-05',reads,uses}),day1,'replay is identical');
  assert.doesNotMatch(JSON.stringify(day1),/read-twice|finished-only|request_id/);
});

test('daily evidence from the real tables: the finishing worker, receipts only, nothing from a bare finish',async()=>{
  const {Store}=await import('./store.mjs');
  let wall=Date.parse('2026-12-05T10:00:00.000Z');
  const store=new Store(':memory:',{now:()=>wall});
  try{
    const finish=id=>{
      const payload={schema_version:1,request_id:id,inputs:[],brief:'inert fixture',expected_output:'one fixture',execution_scope:'read-only'};
      store.submit(payload,{mode:'none'},null,'fixture-owner',false,null,'normal',null,payload,null,'dot','worker','worker',
        null,null,'original-command-'+id,null,null,null,null,null,null,null,true);
      const claim=store.claim(id,'fixture-worker','fixture-subject',4);
      store.finish(id,claim.claim_id,'completed','fixture summary','fixture output','fixture-subject');
    };
    for(const id of ['fixture_bare','fixture_read','fixture_used'])finish(id);
    const receipt=(id,at)=>store.db.prepare("INSERT OR IGNORE INTO consumption_receipts(request_id,consumer,at,result_digest,path) VALUES(?,?,?,?,?)").run(id,'c',at,'d','get');
    receipt('fixture_read','2026-12-05T12:00:00.000Z');receipt('fixture_used','2026-12-05T13:00:00.000Z');
    store.db.prepare("INSERT INTO owner_use_receipts(request_id,revision,receipt,actor,at) VALUES(?,?,?,?,?)").run('fixture_used',null,null,'o','2026-12-06T01:00:00.000Z');
    const opts={now:Date.parse('2026-12-07T00:00:00.000Z'),handoffs:[]};
    const one=collectReleaseAdoption(store.db,{...opts,day:'2026-12-05'}),two=collectReleaseAdoption(store.db,{...opts,day:'2026-12-06'});
    assert.equal(one.workers['dot'].exact_reads,2);assert.equal(one.workers['dot'].use_receipts,0);
    assert.equal(two.workers['dot'].exact_reads,0);assert.equal(two.workers['dot'].use_receipts,1);
    assert.equal(one.workers['dot'].claimed_slot_hours,one.workers['dot'].claimed_ms/3_600_000,'existing fields stay');
    assert.doesNotMatch(JSON.stringify(one),/fixture_|inert|fixture output/);
  }finally{store.db.close();}
});

test('adoption reads only claim rows needed for unmatched timing, preserving historical answers',async()=>{
  const {DatabaseSync}=await import('node:sqlite');
  const db=new DatabaseSync(':memory:');
  try{
    // Minimal synthetic report tables; no actual worker, job or user records.
    db.exec(`CREATE TABLE assignments(request_id TEXT PRIMARY KEY,caller_waiting INTEGER,owner_hash TEXT,target_worker TEXT);
      CREATE TABLE owner_submit_commands(request_id TEXT);
      CREATE TABLE continuing_subagent_jobs(request_id TEXT);
      CREATE TABLE lifecycle_events(id INTEGER PRIMARY KEY,request_id TEXT,claim_id TEXT,epoch INTEGER,worker TEXT,type TEXT,at TEXT,outcome TEXT,source TEXT);
      CREATE TABLE claims(request_id TEXT PRIMARY KEY,worker TEXT,claim_id TEXT,epoch INTEGER,lease_deadline_at TEXT,state TEXT);
      CREATE TABLE consumption_receipts(request_id TEXT,at TEXT);
      CREATE TABLE owner_use_receipts(request_id TEXT,at TEXT);
      CREATE TABLE reports(request_id TEXT,worker TEXT);`);
    const insertJob=db.prepare("INSERT INTO assignments(request_id,caller_waiting,owner_hash,target_worker) VALUES(?,1,?,'dot')");
    const insertClaim=db.prepare('INSERT INTO claims(request_id,worker,claim_id,epoch,lease_deadline_at,state) VALUES(?,?,?,?,?,?)');
    const insertEvent=db.prepare('INSERT INTO lifecycle_events(request_id,claim_id,epoch,worker,type,at,outcome,source) VALUES(?,?,?,?,?,?,?,?)');
    const allJobs=[],allEvents=[],allClaims=[];
    const add=(id,cl,finished,finishAt=c)=>{
      insertJob.run(id,'fictional-owner');
      allJobs.push(ownerJob(id,{durable_offer:false}));
      const claim={request_id:id,worker:'dot',claim_id:cl,epoch:1,lease_deadline_at:d,state:'active'};
      allClaims.push(claim);
      insertClaim.run(id,'dot',cl,1,d,'active');
      const events=[event(id,cl,1,'claimed',b)];
      if(finished)events.push(event(id,cl,1,'completed',finishAt));
      for(const item of events){
        allEvents.push(item);
        insertEvent.run(item.request_id,item.claim_id,item.epoch,item.worker,item.type,item.at,null,item.source);
      }
    };
    for(let i=0;i<3000;i++)add('finished-'+i,'old-'+i,true);
    add('open','open-claim',false);
    add('later-close','later-claim',true,d);
    // An incomplete journal must retain the old answer, irrespective of status today.
    add('unknown-close','unknown-claim',false);
    const opts={day:'2026-12-05',now:Date.parse(e),handoffs:[]};
    const expected=releaseAdoptionReport({...opts,jobs:allJobs,events:allEvents,claims:allClaims});
    const reads=[];
    const counted={prepare(sql){
      const statement=db.prepare(sql);
      if(!sql.includes('FROM claims'))return statement;
      return {all(...args){
        const rows=statement.all(...args);
        const plan=db.prepare('EXPLAIN QUERY PLAN '+sql).all(...args).map(row=>row.detail).join(' ');
        assert.match(plan,/SEARCH claims .*request_id=\?/,'claim lookup must use the request key');
        reads.push(...rows.map(row=>row.request_id));return rows;
      }};
    }};
    assert.deepEqual(collectReleaseAdoption(counted,opts),expected);
    assert.deepEqual(reads.sort(),['open','unknown-close']);
    // For a report taken before that later close, the same retained claim is needed.
    reads.length=0;
    const earlier={...opts,now:Date.parse(c)+30*60_000};
    const earlierEvents=allEvents.filter(item=>Date.parse(item.at)<=earlier.now);
    assert.deepEqual(collectReleaseAdoption(counted,earlier),releaseAdoptionReport({...earlier,jobs:allJobs,events:earlierEvents,claims:allClaims}));
    assert.deepEqual(reads.sort(),['later-close','open','unknown-close']);
  }finally{db.close();}
});
