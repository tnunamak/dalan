import assert from 'node:assert/strict';
import {test} from 'node:test';
import {lifecycleMetrics} from './lifecycle.mjs';
import {Store} from './store.mjs';
import {legacyDestinationNotices} from './destinations/index.mjs';
const [legacyNotice]=legacyDestinationNotices();

const assignment = id => ({schema_version:1,request_id:id,brief:'Metrics fixture',inputs:[],
  expected_output:'Metrics fixture',execution_scope:'read-only'});
const owner = 'fixture-owner';
const now = Date.parse('2026-12-06T17:00:00Z');
const since = new Date(now - 60000).toISOString();

test('operator route share separates work, availability paths and logical result deliveries', () => {
  let clock = now-10000;
  const store = new Store(':memory:',{now:()=>clock});
  const {db}=store;
  try {
    const submit=(id,route,delivery={mode:'none'})=>store.submit(assignment(id),delivery,'env-fixture',owner,
      ...Array(21).fill(undefined),route);
    const finish=id=>{
      const claim=store.claim(id,'fixture-worker','fixture-subject',20);
      const args=[id,claim.claim_id,'completed','INERT_SUMMARY','INERT_BODY','fixture-subject',null,'dot'];
      const first=store.finish(...args);
      assert.equal(store.finish(...args).receipt_id,first.receipt_id);
    };
    submit('fixture-legacy-notice',legacyNotice.requesterRoute,{mode:legacyNotice.name,threadId:'fixture-thread'});
    submit('fixture-mcp','mcp');
    submit('fixture-cli','cli');
    submit('fixture-legacy',undefined);
    assert.equal(submit('fixture-cli','mcp').duplicate,true);
    finish('fixture-legacy-notice');
    finish('fixture-mcp');
    finish('fixture-legacy');
    db.prepare('DELETE FROM notifications WHERE request_id=?').run('fixture-legacy');
    // The same terminal notification was attempted three times. A historical
    // duplicate outbox row is still for the same immutable report receipt.
    db.exec(`UPDATE notifications SET attempts=3 WHERE request_id='fixture-legacy-notice';
      INSERT INTO notifications(id,kind,request_id,created_at)
      SELECT 'second-legacy-notice',kind,request_id,created_at FROM notifications WHERE request_id='fixture-legacy-notice'`);
    // Availability can be recorded against a newer submission but name an older queue head.
    db.prepare(`INSERT INTO notifications(id,kind,request_id,body,state,wake_kind,created_at)
      VALUES(?,'event','fixture-cli',?,'delivered','submit',?)`).run('availability-fixture',
      JSON.stringify({name:'assignment.available',data:{request_id:'fixture-mcp'}}),new Date(clock).toISOString());
    const routeOption={mode:'none'};
    store.pullQueue.submit(assignment('fixture-poll'),assignment('fixture-poll'),{
      delivery:routeOption,environmentId:'',execution:'none',priority:'normal',review:false,meta:null,requesterRoute:'cli',
    },{allowed_workers:['dot'],deadline_at:new Date(now+60000).toISOString()},{},owner);
    const claim=store.pullQueue.acquire('fixture-poll',{
      worker:'dot',subject:'fixture-subject',connectionId:null,claimant:'fixture-worker',
      acquisitionId:'poll-fixture',capacity:20,preflight:null,admit:()=>{},
    });
    assert.equal(claim.child_request_id,'fixture-poll');
    assert.equal(db.prepare('SELECT requester_route FROM assignments WHERE request_id=?').get('fixture-poll').requester_route,'cli');
    clock=now;
    const got=lifecycleMetrics(store,{since}).route_share;
    assert.equal(got.work.total,5);
    assert.equal(got.result_deliveries.total,2);
    assert.equal(got.result_deliveries.reports_without_delivery_evidence,1);
    assert.deepEqual(got.work.by_requester_route,{[legacyNotice.requesterRoute]:1,mcp:1,cli:2,unknown:1});
    assert.deepEqual(got.work.by_wake_path,{subscription_event:1,poll_no_wake:1,unknown:3});
    assert.deepEqual(got.result_deliveries.by_requester_route,{[legacyNotice.requesterRoute]:1,mcp:1,cli:0,unknown:0});
    assert.deepEqual(got.result_deliveries.by_delivery_path,{[legacyNotice.deliveryPath]:1,wait_or_inbox:1,durable_waiter:0});
    assert.equal(got.work.by_route_and_wake.mcp.subscription_event,1);
    assert.equal(got.work.by_route_and_wake.cli.unknown,1);
    assert.doesNotMatch(JSON.stringify(got),/fixture-|INERT_/);
  } finally {db.close();}
});
