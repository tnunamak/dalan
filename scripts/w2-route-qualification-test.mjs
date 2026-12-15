import { strict as assert } from 'node:assert';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import {
  certifyRoute, describeRouteQualification, routeQualification, ROUTE_CERT_MAX_MS,
} from '../src/w2-route-qualification.mjs';

const route='harness:claude', clarify='harness:claude:clarify';
const installation={installationId:'fictional-installation', incarnation:1};
const fingerprint={release:'fictional-release/harness-1',protocol:'fixture-v1',permission:'isolated-mode-fixture'};
const stamp=Date.UTC(2026,0,1);
const nowAt=(ms=stamp)=>({status:'verified',L:ms,U:ms});
const timeSource='settlement.clock';

function fixture(t) {
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec(`
    CREATE TABLE w2_bindings(binding_id TEXT PRIMARY KEY, route TEXT, kind TEXT);
    CREATE TABLE w2_effects(effect_key TEXT PRIMARY KEY, binding_id TEXT, installation_id TEXT, incarnation INTEGER, action_kind TEXT);
    CREATE TABLE w2_host_receipts(receipt_id TEXT PRIMARY KEY, effect_key TEXT, installation_id TEXT,
      incarnation INTEGER, stage TEXT, source TEXT, payload_b64 TEXT, verified_ms INTEGER);
    INSERT INTO w2_bindings VALUES ('master-binding','harness:claude','continue'),('clarify-binding','harness:claude:clarify','continue');
    INSERT INTO w2_effects VALUES ('master-effect','master-binding','fictional-installation',1,'continue'),
      ('clarify-effect','clarify-binding','fictional-installation',1,'continue');
  `);
  // These are offline rows in an isolated in-memory test, not installed observations.
  const seed=({id='receipt-master',effect='master-effect',observed=fingerprint,stage='turn_started',at=stamp}={})=>{
    const payload=Buffer.from(JSON.stringify(observed?{route_fingerprint:observed}:{})).toString('base64url');
    db.prepare('INSERT INTO w2_host_receipts VALUES (?,?,?,?,?,?,?,?)')
      .run(id,effect,installation.installationId,installation.incarnation,stage,'receipt',payload,at);
    return id;
  };
  const config={route,installation,fingerprint,now:nowAt()};
  const certify=(options={})=>certifyRoute(db,{...config, timeSource,evidenceReceiptId:'receipt-master',...options});
  const read=(options={})=>routeQualification(db,{...config,...options});
  const describe=(options={})=>describeRouteQualification(db,{...config,...options});
  return {seed,certify,read,describe};
}

test('configured and offline evidence cannot qualify an unobserved route', t=>{
  const {seed,certify,read}=fixture(t);
  assert.deepEqual(read(),{ok:false,reason:'route_unqualified',detail:'no_certificate'});
  assert.equal(certify().ok,false);
  seed({observed:null});
  assert.equal(certify().ok,false,'a verified turn without a witnessed fingerprint is not exact route certification');
});

test('a different route or stage cannot certify even with the same pairing', t=>{
  const {seed,certify,read}=fixture(t);
  seed({effect:'clarify-effect'});
  seed({id:'uncertain-receipt',stage:'uncertain'});
  assert.equal(certify().ok,false);
  assert.equal(certify({route:clarify,evidenceReceiptId:'uncertain-receipt'}).ok,false);
  assert.equal(read().detail,'no_certificate');
});

test('verified equality, time source and a bounded horizon govern a certificate',t=>{
  const {seed,certify,read}=fixture(t);
  seed();
  assert.equal(certify({expiresAtMs:stamp+ROUTE_CERT_MAX_MS*2}).ok,true);
  const accepted=read();
  assert.equal(accepted.ok,true);
  assert.equal(accepted.certificate.time_source,timeSource);
  assert.equal(accepted.certificate.expires_at_ms,stamp+ROUTE_CERT_MAX_MS);
  assert.equal(read({now:{status:'verified',L:stamp+ROUTE_CERT_MAX_MS-1,U:stamp+ROUTE_CERT_MAX_MS}}).detail,'expired');
  assert.equal(read({now:{status:'unverified',L:stamp,U:stamp}}).detail,'time_unknown');
});

for (const field of ['release','protocol','permission']) {
  test(`exact ${field} and an observed value are required`,t=>{
    const {seed,certify,read,describe}=fixture(t);
    seed();
    assert.equal(certify().ok,true);
    const changed={...fingerprint,[field]:'successor'};
    assert.equal(read({fingerprint:changed}).detail,`${field}_drift`);
    assert.equal(read({fingerprint:{...fingerprint,[field]:'unknown'}}).detail,`${field}_drift`);
    assert.equal(describe({fingerprint:changed}).successor.label,'successor, uncertified');
  });
}

test('a certificate cannot be used by a different installation or incarnation',t=>{
  const {seed,certify,read}=fixture(t);
  seed();
  assert.equal(certify().ok,true);
  assert.equal(read({installation:{...installation,incarnation:2}}).detail,'other_pairing');
  assert.equal(read({installation:{...installation,installationId:'other-fixture'}}).detail,'other_pairing');
});

test('a superseded observation cannot re-arm the earlier route fingerprint',t=>{
  const {seed,certify,read}=fixture(t);
  seed();
  const first=certify();
  assert.equal(first.ok,true);
  const successor={...fingerprint,permission:'successor-mode'};
  const at=stamp+1000;
  seed({id:'new-receipt',observed:successor,at});
  const next=certify({evidenceReceiptId:'new-receipt',fingerprint:successor,now:nowAt(at)});
  assert.equal(next.ok,true);
  assert.notEqual(next.certificate.certificate_id,first.certificate.certificate_id);
  assert.equal(certify({now:nowAt(at+1)}).ok,false);
  assert.equal(read({fingerprint:successor,now:nowAt(at+1)}).ok,true);
});
