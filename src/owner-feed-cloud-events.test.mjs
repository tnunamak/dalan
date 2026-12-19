import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import assert from 'node:assert/strict';
import {withConsumer} from './test-support/fixture-consumer.mjs';
import {ownerCloudEventsMediaType,writeOwnerCloudEventsPage} from './owner-feed-cloud-events.mjs';
const jobId='fixture_job_a', owner='synthetic-owner', at='2026-12-05T10:20:30.000Z';
function fixture(){
  const database=new DatabaseSync(':memory:');
  database.exec(`CREATE TABLE bridge_state(key TEXT PRIMARY KEY,value TEXT);
    CREATE TABLE continuing_events(request_id TEXT,seq INTEGER,kind TEXT);
    INSERT INTO continuing_events VALUES ('fixture_job_a',21,'claimed'),('fixture_job_a',25,'accepted');`);
  // Mirror continuingPage: raw claimed projects to accepted, raw accepted to result_accepted, and kind filters the projected kind.
  const events=[{seq:21,kind:'accepted'},{seq:25,kind:'result_accepted'}]
    .map(event=>({...event,job_id:jobId,at,attempt_id:'INERT-PRIVATE'}));
  const store={db:database,continuingEvents(id,key,{kind}){
    if(id!==jobId||key!==owner)throw Error('unauthorized');
    return {events:kind?events.filter(event=>event.kind===kind):events,next_cursor:25,has_more:true};
  }};
  const enclosing=(candidate,options={})=>{
    const a={headers:{},setHeader(k,v){this.headers[k]=v},writeHead(code,h){this.status=code;Object.assign(this.headers,h);return this},end(v){this.body=v}};
    writeOwnerCloudEventsPage({store,res:a,requestId:jobId,owner:candidate,options});
    return a;
  };
  return {database,enclosing};
}
test('existing owner auth runs before source allocation; only approved projection and original cursor leave the boundary',()=>{
  const {database,enclosing}=fixture();
  try {
    assert.throws(()=>enclosing('other'),/unauthorized/);
    assert.equal(database.prepare('SELECT count(*) AS n FROM bridge_state').get().n,0);
    const first=enclosing(owner), second=enclosing(owner);
    assert.equal(first.body,second.body);
    assert.equal(first.headers['content-type'],ownerCloudEventsMediaType);
    assert.equal(first.headers['dalan-next-cursor'],'25'); assert.equal(first.headers['dalan-has-more'],'true');
    assert.doesNotMatch(first.body,/INERT-PRIVATE|claim_id|attempt_id|epoch/);
    const parsed=JSON.parse(first.body);
    assert.deepEqual(parsed.map(x=>x.type),['dev.dalan.owner.job.accepted','dev.dalan.owner.job.result_accepted']);
    assert.deepEqual(JSON.parse(enclosing(owner,{kind:'result_accepted'}).body),[parsed[1]]);
    assert.deepEqual(JSON.parse(enclosing(owner,{kind:'accepted'}).body),[parsed[0]]);
  }finally{database.close()}
});

test('negotiated owner catch-up advances through filtered history, then exposes the held completion boundary',async()=>{
  const {Store}=await import('./store.mjs');
  const {continuingEvent}=await import('./continuing-events.mjs');
  const store=new Store(':memory:');
  const requestId='r091_fixture_held_catchup', unrelated='r091_other_fixture_catchup';
  const next=(owner,options)=>{
    const res={headers:{},setHeader(k,v){this.headers[k]=v},writeHead(code,h){this.status=code;Object.assign(this.headers,h);return this},end(v){this.body=JSON.parse(v)}};
    writeOwnerCloudEventsPage({store,res,requestId,owner,options});
    return res;
  };
  const payload=request_id=>({schema_version:1,request_id,brief:'Fixture',inputs:[],execution_scope:'read-only',expected_output:'Summary'});
  try {
    store.submit(...withConsumer(Store,[payload(requestId),{mode:'none'},null,owner],'owner-digest'));
    store.submit(...withConsumer(Store,[payload(unrelated),{mode:'none'},null,'foreign-fixture-owner'],'owner-digest'));
    const claim=store.claim(requestId,'fixture','fixture-worker',4);
    continuingEvent(store.db, requestId, 'progress', at, claim);
    const finished=store.finish(requestId,claim.claim_id,'completed','Fixture report','Fixture result','fixture-worker');
    const id=finished.receipt_id;
    store.db.prepare(`INSERT OR IGNORE INTO delegated_results(report_id,request_id,fields)
      VALUES (?,?,'{}')`).run(id,requestId);
    // This fixture controls only whether the finished report's exact verification obligation is open.
    store.db.prepare(`INSERT OR REPLACE INTO delegated_result_obligations(report_id,request_id,kind,state,operation_id,created_at,updated_at)
      VALUES (?,?,'verification','open','r091-fixture-verification',?,?)`).run(id,requestId,at,at);
    assert.throws(()=>next('foreign-fixture-owner',{after:0,kind:'completed',limit:1}),/invalid owner capability/);
    let cursor=0, page;
    for (let i=0; i<4; i++) {
      page=next(owner,{after:cursor,kind:'completed',limit:1});
      assert.deepEqual(page.body,[]);
      const advanced=Number(page.headers['dalan-next-cursor']);
      if(page.headers['dalan-has-more']==='false') { cursor=advanced; break; }
      assert.ok(advanced>cursor);
      cursor=advanced;
    }
    assert.ok(cursor>0);
    assert.equal(page.headers['dalan-catch-up-held'],'verification_pending');
    assert.equal(Number(next(owner,{after:cursor,kind:'completed',limit:1}).headers['dalan-next-cursor']),cursor);
    store.db.prepare("UPDATE delegated_result_obligations SET state='done' WHERE request_id=?").run(requestId);
    const settled=next(owner,{after:cursor,kind:'completed',limit:1});
    assert.equal(settled.headers['dalan-catch-up-held'],undefined);
    assert.deepEqual(settled.body.map(event=>event.type),['dev.dalan.owner.job.completed']);
    assert.ok(Number(settled.headers['dalan-next-cursor'])>cursor);
    cursor=Number(settled.headers['dalan-next-cursor']);
    // This fact is valid in JSON history but is not in this version's CloudEvents allowlist.
    continuingEvent(store.db,requestId,'provider_timeout',at,claim,'fixture-timeout');
    continuingEvent(store.db,requestId,'progress',at,claim);
    const omitted=next(owner,{after:cursor,limit:1});
    assert.deepEqual(omitted.body,[]);
    assert.equal(omitted.headers['dalan-has-more'],'true');
    assert.ok(Number(omitted.headers['dalan-next-cursor'])>cursor);
    const resumed=next(owner,{after:Number(omitted.headers['dalan-next-cursor']),limit:1});
    assert.deepEqual(resumed.body.map(event=>event.type),['dev.dalan.owner.job.progress']);
  } finally { store.db.close(); }
});
