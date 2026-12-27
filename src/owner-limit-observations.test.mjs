import assert from 'node:assert/strict';
import test from 'node:test';
import { createOwnerLimitObservations, limitForSubmitRefusal } from './owner-limit-observations.mjs';
import { formatStatusScreen, formatStatusSummary } from './status-summary.mjs';

test('actual refusals group by sender, worker, limit and kind; repeat counts once', () => {
  let now = 10;
  const observations = createOwnerLimitObservations({ now: () => now });
  const item = { sender: 'sample-private-sender', worker: 'fixture', setting: 'worker_longest_stated_minutes',
    kind: 'stated_minutes_too_long', requestId: 'example-job-1' };
  observations.record(item);
  now++;
  observations.record({ ...item, brief: 'sample confidential job brief' });
  now++;
  observations.record({ ...item, requestId: 'example-job-2' });
  const data = observations.status(() => 10);
  assert.equal(data.length, 1);
  assert.deepEqual(data[0], {worker:'fixture', setting:item.setting, kind:item.kind, first_at:new Date(10).toISOString(),
    last_at:new Date(12).toISOString(), count:2, last_request_id:'example-job-2', current_value:10});
  observations.record({...item,sender:'another-sender'});
  assert.equal(observations.status(() => 10).length, 2);
  assert.doesNotMatch(JSON.stringify(observations.status(() => 10)), /private-sender|confidential|another-sender/);
  const status = { owner_limit_observations: observations.status(() => 10) };
  for (const render of [formatStatusScreen, formatStatusSummary]) {
    const line = render(status, {home:'/tmp/example', now:60_012}).split('\n').find(x=>x.startsWith('Your limits'));
    assert.equal(line, 'Your limits for fixture, last 24 hours or since the service started: '+
      'worker_longest_stated_minutes (now 10) refused 3 jobs stated as longer, last 60 s ago', 'two senders, one entry');
  }
  const busy = { owner_limit_observations: [{...data[0], setting:'worker_max_claims', kind:'capacity_full'}] };
  assert.doesNotMatch(formatStatusScreen(busy, {home:'/tmp/example', now}), /Your limits/, 'a busy worker is no fault');
  assert.match(formatStatusSummary(busy, {home:'/tmp/example', now}), /worker_max_claims \(now 10\) held back 2 jobs because all places were taken/);
  now = 86400000 + 13;
  assert.deepEqual(observations.status(()=>10), []);
});

test('bounded diagnostic storage and failures do not change caller result', () => {
  let now = 100;
  const observations = createOwnerLimitObservations({now:()=>now});
  for (let i=0;i<3000;i++) observations.record({sender:'sender',worker:'fixture',setting:'worker_max_claims',
    kind:'capacity_full',requestId:'job-'+i});
  const data=observations.status(()=>1);
  assert.equal(data.length,1);
  assert.ok(data[0].count <= 2000);
  assert.equal(data[0].count_is_lower_bound,true);
  for(let i=0;i<100;i++) observations.record({sender:'sender-'+i,worker:'fixture',setting:'worker_max_claims',
    kind:'capacity_full',requestId:'job-example'});
  assert.ok(observations.status(()=>1).length<=50);
  assert.doesNotThrow(()=>observations.record({get sender(){throw Error('hidden text')}}));
  assert.doesNotThrow(()=>observations.status(()=>{throw Error('failure')}));
});

test('only exact owner-limit decisions qualify, not previews or non-limit refusals', () => {
  assert.equal(limitForSubmitRefusal({code:'stated_minutes_too_long'}), 'worker_longest_stated_minutes');
  assert.equal(limitForSubmitRefusal({code:'requester_rate_limit'}), 'requester_allowance.max_per_window');
  assert.equal(limitForSubmitRefusal({code:'settlement_capacity_full',scope:'relationship'}), 'settlement_relationship_capacity');
  assert.equal(limitForSubmitRefusal({code:'settlement_capacity_full',subreason:'batch_slot_already_open'}), null);
  assert.equal(limitForSubmitRefusal({code:'owner_access_unavailable'}), null);
});

test('committed takeback records the owner lease setting without altering the outcome', async () => {
  const { Store }=await import('./store.mjs');
  let now=Date.parse('2026-12-26T20:00:00Z');
  const observations=createOwnerLimitObservations({now:()=>now});
  const store=new Store(':memory:',{now:()=>now,elapsedNow:()=>now,limits:{leaseMs:60_000},
    observeOwnerLimit:event=>observations.record(event)});
  try {
    const id='owner-limit-fixture';
    store.submit({schema_version:1,request_id:id,brief:'sample private text',inputs:[],expected_output:'one',execution_scope:'read-only'},{mode:'none'},null,'fixture-owner',...Array(24).fill(undefined),'owner-digest');
    store.claim(id,'worker','subject',10,null,'dot','one-run',60_000);
    now+=60_001;
    assert.deepEqual(store.sweepStaleLeases(),[id]);
    const rows=observations.status(()=>60_000);
    assert.equal(rows.length,1);
    assert.equal(rows[0].kind,'takeback');
    assert.equal(rows[0].setting,'claim_lease_ms');
    assert.equal(rows[0].last_request_id,id);
    assert.equal(store.get(id).status,'queued');
  } finally {store.db.close();}
});
