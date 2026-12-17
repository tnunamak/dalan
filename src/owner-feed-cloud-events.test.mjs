import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import assert from 'node:assert/strict';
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
