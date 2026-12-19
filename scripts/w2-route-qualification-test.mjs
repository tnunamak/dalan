// W2b-48 (second half). v3 "Route records and live proof": a capability is qualified only when the route record holds passing live
// receipts for every scenario, on the exact serving release; Amendment 10: each caller pairing qualifies its own route; v3 ~413/P3:
// certify at most 30 days, invalidate at once on release, protocol or permission drift. The caller is the route-record decision.
import { strict as assert } from 'node:assert';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import {
  certifyRoute, describeRouteQualification, qualifyRoute, routeQualification, decideRoute, ROUTE_CERT_MAX_MS, ROUTE_CERT_MEANING, W24_PARTS, recordW24Receipt, qualifySessionRoute,
} from '../src/w2-route-qualification.mjs';

const route='harness:claude@worker-a', paired='chatgpt-dots';
const installation={installationId:'fictional-installation', incarnation:1};
const SERVING='a'.repeat(64);
const fingerprint={release:`${SERVING}/harness-1`,protocol:'fixture-v1',permission:'isolated-mode-fixture'};
const stamp=Date.UTC(2026,0,1);
const nowAt=(ms=stamp)=>({status:'verified',L:ms,U:ms});
const timeSource='settlement.clock';
const refs=[{receipt_id:'r1',scenario:'submit',work_id:'req_a',attempt_id:'run_a',evidence_ref:'ref-a'},
  {receipt_id:'r2',scenario:'clarification',work_id:'req_b',attempt_id:'run_b',evidence_ref:'ref-b'}];
const passing={qualified:true,reasons:[],receipt_refs:refs};

function fixture(t) {
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const config={route,installation,paired_route:paired,serving_release_id:SERVING,fingerprint,now:nowAt()};
  const certify=(options={})=>certifyRoute(db,{...config,timeSource,decision:passing,...options});
  const read=(options={})=>routeQualification(db,{...config,...options});
  const qualify=(options={})=>qualifyRoute(db,{...config,timeSource,decide:()=>passing,...options});
  const describe=(options={})=>describeRouteQualification(db,{...config,...options});
  return {db,certify,read,qualify,describe};
}

test('no certificate without a passing decision: failing, empty refs, unavailable module and a host receipt alone',t=>{
  const {db,certify,read,qualify}=fixture(t);
  assert.deepEqual(read(),{ok:false,reason:'route_unqualified',detail:'no_certificate'});
  assert.equal(certify({decision:{qualified:false,reasons:['no live receipt'],receipt_refs:refs}}).ok,false);
  assert.equal(certify({decision:{qualified:true,reasons:[],receipt_refs:[]}}).ok,false);
  assert.equal(certify({decision:undefined}).ok,false);
  assert.equal(qualify({decide:()=>{throw new Error('boom');}}).ok,false);
  assert.equal(qualify({decide:undefined}).ok,false,'no route-decision module reads unqualified');
  assert.deepEqual(decideRoute({route_id:route},null).reasons,['route_decision_unavailable']);
  // a turn_started host receipt alone (the old evidence path) no longer certifies
  assert.equal(certifyRoute(db,{route,installation,paired_route:paired,serving_release_id:SERVING,fingerprint,evidenceReceiptId:'any',now:nowAt(),timeSource}).ok,false);
  assert.equal(read().detail,'no_certificate');
  assert.equal(db.prepare('SELECT count(*) n FROM w2_route_certificates').get().n,0);
});

test('a passing decision issues a certificate that stores its receipt refs and says what it proves',t=>{
  const {certify,read,qualify,describe}=fixture(t);
  const first=qualify();
  assert.equal(first.ok,true);
  assert.match(first.certificate.evidence_receipt_id,/^decision:[0-9a-f]{64}$/);
  assert.equal(certify().ok,true,'a replay with the same refs keeps one certificate');
  assert.equal(read().certificate.certificate_id,first.certificate.certificate_id);
  assert.equal(describe().meaning,ROUTE_CERT_MEANING);
  assert.match(ROUTE_CERT_MEANING,/no wake was observed/);
});

test('the serving release must equal the fingerprint release part',t=>{
  const {certify}=fixture(t);
  assert.equal(certify({serving_release_id:'b'.repeat(64)}).detail,'release_drift');
  assert.equal(certify({serving_release_id:'unknown'}).detail,'release_drift');
});

test('a certificate on release N reads unqualified on N+1',t=>{
  const {qualify,read}=fixture(t);
  assert.equal(qualify().ok,true);
  const next={...fingerprint,release:`${'c'.repeat(64)}/harness-1`};
  assert.equal(read({fingerprint:next}).detail,'release_drift');
  assert.equal(qualify({fingerprint:next,serving_release_id:'c'.repeat(64),decide:()=>({qualified:false,reasons:['no receipts on N+1'],receipt_refs:[]})}).detail,'release_drift');
});

test('a certificate past 30 days reads expired and the clamp holds',t=>{
  const {certify,read}=fixture(t);
  assert.equal(certify({expiresAtMs:stamp+ROUTE_CERT_MAX_MS*2}).ok,true);
  assert.equal(read().certificate.expires_at_ms,stamp+ROUTE_CERT_MAX_MS);
  assert.equal(read({now:{status:'verified',L:stamp+ROUTE_CERT_MAX_MS-1,U:stamp+ROUTE_CERT_MAX_MS}}).detail,'expired');
  assert.equal(read({now:{status:'unverified',L:stamp,U:stamp}}).detail,'time_unknown');
});

for (const field of ['protocol','permission']) {
  test(`a ${field} change invalidates a certificate`,t=>{
    const {qualify,read,describe}=fixture(t);
    assert.equal(qualify().ok,true);
    const changed={...fingerprint,[field]:'successor'};
    assert.equal(read({fingerprint:changed}).detail,`${field}_drift`);
    assert.equal(read({fingerprint:{...fingerprint,[field]:'unknown'}}).detail,`${field}_drift`);
    assert.equal(qualify({fingerprint:changed,decide:()=>({qualified:false,reasons:[],receipt_refs:[]})}).detail,`${field}_drift`);
    assert.equal(describe({fingerprint:changed}).successor.label,'successor, uncertified');
  });
}

test('a passing decision for pairing A never qualifies pairing B',t=>{
  const {qualify,read}=fixture(t);
  assert.equal(qualify().ok,true);
  assert.equal(read({paired_route:'muse-hosted'}).detail,'other_pairing');
  assert.equal(qualify({paired_route:'muse-hosted',decide:()=>({qualified:false,reasons:[],receipt_refs:[]})}).detail,'other_pairing');
  assert.equal(read({installation:{...installation,incarnation:2}}).detail,'other_pairing');
  assert.equal(read({installation:{...installation,installationId:'other-fixture'}}).detail,'other_pairing');
});

test('qualifyRoute asks the decision once with the route, pairing and serving release, and not when a certificate is valid',t=>{
  const {qualify}=fixture(t);
  const calls=[];
  const decide=input=>{calls.push(input);return passing;};
  assert.equal(qualify({decide}).ok,true);
  assert.deepEqual(calls,[{route_id:route,paired_route:paired,serving_release_id:SERVING}]);
  assert.equal(qualify({decide}).ok,true);
  assert.equal(calls.length,1,'a valid certificate short-circuits');
});

test('the same receipts cannot re-issue a certificate after a permission drift or after 30 days; new receipts can',t=>{
  const {qualify,db}=fixture(t);
  assert.equal(qualify().ok,true);
  const changed={...fingerprint,permission:'successor'};
  assert.equal(qualify({fingerprint:changed}).detail,'permission_drift','the old receipts were seen under the old permission');
  const late={status:'verified',L:stamp+ROUTE_CERT_MAX_MS+1,U:stamp+ROUTE_CERT_MAX_MS+1};
  assert.equal(qualify({now:late}).detail,'expired');
  const fresh={qualified:true,reasons:[],receipt_refs:[{...refs[0],receipt_id:'r9',evidence_ref:'ref-new'}]};
  assert.equal(qualify({fingerprint:changed,decide:()=>fresh}).ok,true,'new evidence under the new permission re-certifies');
  assert.equal(db.prepare('SELECT count(*) n FROM w2_route_certificates').get().n,2);
});

test('unscoped W2.4 rows cannot qualify a session route',t=>{
  const {db}=fixture(t);
  for(const part of W24_PARTS)recordW24Receipt(db,{part,evidenceRef:'fixture-legacy-'+part,now:stamp});
  const session={route:'harness:fixture',installation,fingerprint,now:nowAt()};
  assert.equal(qualifySessionRoute(db,session).detail,'w24_receipt_unscoped');
});

test('session proof is exact, expires at the earliest part, and cannot be stretched by replay',t=>{
  const {db}=fixture(t);
  const scope={route:'harness:fixture',installation,fingerprint};
  const put=(part,index=0,over={})=>recordW24Receipt(db,{part,evidenceRef:`scoped-${part}-${index}`,scope,now:stamp+index,...over});
  for(const part of W24_PARTS)put(part);
  const input={...scope,now:nowAt()}, good=qualifySessionRoute(db,input);
  assert.equal(good.ok,true);
  assert.equal(good.certificate.expires_at_ms,stamp+ROUTE_CERT_MAX_MS);
  assert.equal(qualifySessionRoute(db,{...input,route:'harness:elsewhere'}).detail,'w24_receipt_missing');
  const successor={...input,installation:{...installation,incarnation:2}};
  assert.equal(qualifySessionRoute(db,successor).detail,'other_pairing');
  assert.equal(describeRouteQualification(db,{...successor,paired_route:'host-receipt'}).successor.label,'successor, uncertified');
  assert.equal(qualifySessionRoute(db,{...input,fingerprint:{...fingerprint,release:'new-edition'}}).detail,'release_drift');
  assert.throws(()=>put('installation',0,{scope:{...scope,route:'harness:elsewhere'}}),{code:'w24_receipt_other_binding'});
  const late=stamp+ROUTE_CERT_MAX_MS;
  assert.equal(qualifySessionRoute(db,{...input,now:nowAt(late)}).detail,'w24_receipt_expired');
  for(const part of W24_PARTS)put(part,0,{now:late});
  assert.equal(qualifySessionRoute(db,{...input,now:nowAt(late)}).detail,'w24_receipt_expired');
  assert.equal(db.prepare('SELECT count(*) n FROM w2_route_certificates').get().n,1);
  for(const part of W24_PARTS)put(part,1,{now:late});
  assert.equal(qualifySessionRoute(db,{...input,now:nowAt(late)}).ok,true);
});

test('a passing worker route receipt cannot be reused by a different installed route',t=>{
  const {certify}=fixture(t);
  assert.equal(certify().ok,true);
  assert.equal(certify({route:'harness:other'}).detail,'other_pairing');
  assert.equal(certify({now:nowAt(stamp+ROUTE_CERT_MAX_MS)}).detail,'expired');
});
