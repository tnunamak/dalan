import assert from 'node:assert/strict';
import test from 'node:test';
import {createW1AllocationFixture} from '../src/w1-allocation.mjs';
import {createW1ExchangeFixture} from '../src/w1-exchange.mjs';
import {createW1TimeHoldFixture} from '../src/w1-time-hold.mjs';

const realm='fixture-realm';
const f = {tenant:'t1',profile:'p',seat:'s1',actor:'actor-t1',configGeneration:1,authorized:true,qualified:true,held:false,contended:false};
const todo=(id,priority)=>({id,priority,tenant:f.tenant,profile:f.profile,actor:f.actor,eligible:true});
const sample = (elapsed,options={}) => ({issuer:'fixture-clock',boot:'fixture-boot',elapsed,lower:elapsed,upper:elapsed,...options});
const expect=(r,s)=>assert.equal(r.status,s);
function fixtures() {
  const store=createW1AllocationFixture({enabled:true,settings:{pool:'pool',cap:1,retirement:'off',
    tenants:[{id:'t1',cap:1}],seats:[{id:'s1',tenant:'t1',profile:'p'}]}});
  const allocate=store.open();
  const time=createW1TimeHoldFixture({enabled:true});
  time.sample(sample(0));
  const exchange=createW1ExchangeFixture({enabled:true,allocate,time});
  allocate.enqueue(todo('already-held','H'));
  const old=allocate.acquire({route:'poll',fact:f});
  assert.equal(old.status,'granted');
  allocate.enqueue(todo('new-priority','H'));
  allocate.enqueue(todo('new-ordinary','L'));
  const finish={receiptId:'fixture-finish',issuer:'fixture-w5',acceptedAt:0,id:old.id,epoch:old.epoch,
    seat:f.seat,tenant:f.tenant,profile:f.profile,actor:f.actor,realm};
  const opts={receiptId:finish.receiptId,fact:f,fixtureWaiter:true,fixtureExecutor:true,freshIntent:true};
  const release=proof=>allocate.release({id:old.id,epoch:old.epoch,fact:f,disposition:proof});
  return {allocate,time,exchange,old,finish,opts,release,store};
}

test('ExchangeKeepsOneExactSeatAndOpportunity', () => {
  assert.equal(createW1ExchangeFixture().status,'disabled');
  const x=fixtures();
  expect(x.exchange.offer(x.finish),'unreleased');
  expect(x.release('fixture-stop-proved'),'released');
  expect(x.exchange.offer({...x.finish,epoch:2}),'unreleased');
  expect(x.exchange.offer(x.finish),'offered');
  expect(x.exchange.offer(x.finish),'offered');
  // M-325: a normal finish is ready at acceptedAt, with no 30 s delay.
  assert.equal(x.exchange.observe()[0].readyAt,x.finish.acceptedAt);
  for(const unsafe of [{fixtureExecutor:false},{fixtureWaiter:false},{freshIntent:false},{fact:{...f,seat:'s2'}}]) {
    const refused=x.exchange.attempt({...x.opts,...unsafe});
    expect(refused,'continuity-unverified');
    assert.equal(refused.zero,'continuity_unverified','M-413: refusal carries a typed zero');
  }
  const before=x.allocate.observe().domains[0].commits;
  assert.equal(before,1);
  // Time advancement and offer replay do not acquire a seat.
  assert.equal(x.allocate.observe().charges.length,0);
  const work=x.exchange.attempt(x.opts);
  expect(work,'exchanged');
  assert.equal(work.take.id,'new-priority');
  assert.equal(work.take.seat,f.seat);
  assert.deepEqual(x.exchange.attempt(x.opts),work);
  // M-413: a replay of the stored take is identified by receipt + identity, so a caller that lost the reply learns
  // what was taken. R-050 (v3:214): once the continuity flags changed it is a typed-zero readback, not a live grant.
  const replayed=x.exchange.attempt({...x.opts,fixtureExecutor:false,fixtureWaiter:false,freshIntent:false,
    fact:{...f,authorized:false,qualified:false,configGeneration:99}});
  expect(replayed,'replayed');
  assert.equal(replayed.zero,'replayed');
  assert.equal(replayed.live,false);
  assert.equal(replayed.reason,'continuity-changed');
  assert.deepEqual(replayed.take,work.take);
  const wrongIdentity=x.exchange.attempt({...x.opts,fact:{...f,seat:'s2'}});
  expect(wrongIdentity,'continuity-unverified');
  assert.equal(wrongIdentity.zero,'continuity_unverified');
  assert.equal(x.allocate.observe().domains[0].commits,before+1);
  x.store.close();
  const y=fixtures();
  expect(y.release('fixture-stop-proved'),'released');
  expect(y.exchange.offer(y.finish),'offered');
  y.time.sample(sample(120_000));
  expect(y.exchange.attempt(y.opts),'expired');
  assert.equal(y.allocate.observe().domains[0].commits,1);
  y.store.close();
});

test('ExchangeCannotReallocateHeldWork', () => {
  const x=fixtures();
  x.time.sample(sample(31_000));
  expect(x.release('fixture-stop-unknown'),'uncertain');
  expect(x.exchange.offer(x.finish),'unreleased');
  const noOffer=x.exchange.attempt(x.opts);
  expect(noOffer,'no-offer');
  assert.equal(noOffer.zero,'no_offer','M-413: refusal carries a typed zero');
  const old=x.exchange.resume({fact:f,id:x.old.id,epoch:x.old.epoch});
  expect(old,'resumed'); assert.equal(old.id,x.old.id);
  assert.equal(x.allocate.observe().domains[0].commits,1);
  expect(x.release('fixture-stop-proved'),'released');
  expect(x.exchange.offer(x.finish),'offered');
  expect(x.exchange.attempt({...x.opts,freshIntent:false}),'continuity-unverified');
  expect(x.exchange.attempt(x.opts),'exchanged');
  assert.equal(x.allocate.observe().domains[0].commits,2);
  x.store.close();
});

// M-168: an exchange bound to the released seat's profile does not count a grant in another domain.
test('ExchangeProfileBindsGrantDomain', async () => {
  const {DatabaseSync}=await import('node:sqlite');
  const {W1Exchanges,migrateW1Exchanges,finishKey}=await import('../src/w1-exchange-ledger.mjs');
  const {w1Domain}=await import('../src/w1-chooser.mjs');
  const db=new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE assignments(request_id TEXT PRIMARY KEY,target_worker TEXT,execution TEXT,required_capabilities TEXT);
    CREATE TABLE protocol_jobs(request_id TEXT PRIMARY KEY);
    CREATE TABLE policy_work_orders(child_request_id TEXT PRIMARY KEY);
    INSERT INTO assignments VALUES('host-job','dot','host',NULL),('container-job','dot','container',NULL),
      ('protocol-job','dot','host',NULL),('pull-job','dot','host',NULL);
    INSERT INTO protocol_jobs VALUES('protocol-job');
    INSERT INTO policy_work_orders VALUES('pull-job');`);
  migrateW1Exchanges(db);
  const ledger=new W1Exchanges(db,()=>1_000_000);
  const hostProfile=w1Domain({target_worker:'dot',execution:'host',required_capabilities:null}).key;
  const row=ledger.open({requestId:'finished-host',claimId:'c1',epoch:1,worker:'dot',subject:'s',profile:hostProfile});
  assert.equal(row.profile,hostProfile);
  // R-043: a grant in another domain is an ordinary poll; the exchange stays open for a grant in its own domain.
  assert.equal(ledger.dispose(finishKey('finished-host','c1',1),'granted','container-job'),false);
  assert.equal(ledger.dispose(row.finish_key,'granted','protocol-job'),false,'same worker and execution do not prove stop-authority domain');
  assert.equal(ledger.dispose(row.finish_key,'granted','pull-job'),false,'a pull child is in a different domain');
  assert.equal(ledger.dispose(row.finish_key,'granted','missing-job'),false,'a missing persisted job does not prove its domain');
  const after=ledger.get(row.finish_key);
  assert.equal(after.disposition,null);
  assert.equal(after.taken_request_id,null);
  assert.equal(ledger.mayGrant(after),true);
  const row2=ledger.open({requestId:'finished-host-2',claimId:'c2',epoch:1,worker:'dot',subject:'s',profile:hostProfile});
  assert.equal(ledger.dispose(row2.finish_key,'granted','host-job'),true);
  assert.equal(ledger.get(row2.finish_key).disposition,'granted');
  assert.equal(ledger.get(row2.finish_key).taken_request_id,'host-job');
  db.close();
});
