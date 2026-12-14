import assert from 'node:assert/strict';
import test from 'node:test';
import { createFixturePublicationLedger, advanceFixturePublication } from '../src/publication-ledger.mjs';
import { fixtureEgressOrder, projectFixturePublication } from '../src/publication-egress.mjs';

const intent={id:'fixture-intent',owner:'owner',audience:'reader',audience_generation:2,epoch:1,credential:'credential-1',
  work:'work',route_version:3,binding:'exact-binding',destination:'fork-one',base:'base-one',cutoff_ms:100};
const facts={owner:intent.owner,epoch:intent.epoch,credential:intent.credential,destination:intent.destination,
  base:intent.base,route_version:intent.route_version,work:intent.work,binding:intent.binding,
  grants_current:true,namespace_custody:'exclusive',credential_live:true,qualification_current:true};
const fresh=()=>createFixturePublicationLedger(intent,0);
const event=(ledger,type,overrides={})=>advanceFixturePublication(ledger,{type,now_ms:10,...overrides});
const reserve=(l=fresh())=>event(l,'reserve',{claim:'dispatch-1',facts}).ledger;
const ready=()=>event(reserve(),'ack',{claim:'dispatch-1',positive:true}).ledger;
const send=(l=ready(),overrides={})=>fixtureEgressOrder(l,{now_ms:30,claim:'dispatch-1',facts,...overrides});
const reader={id:'reader',generation:2};

test('LostDispatchCommitAckDoesNotSend', () => {
  assert.equal(send(fresh()).effect,null);
  const reserved=reserve();
  assert.equal(send(structuredClone(reserved)).effect,null);
  assert.equal(send(event(reserved,'ack',{claim:'dispatch-1',positive:false}).ledger).effect,null);
  const first=send();
  assert.equal(first.effect.simulation_only,true);
  assert.equal(first.effect.destination,'fork-one');
  assert.equal(first.ledger.attempts,1);
  assert.equal(send(structuredClone(first.ledger)).effect,null);
  const settled=event(first.ledger,'observe',{now_ms:31,claim:'dispatch-1',effect_id:first.effect.id,
    outcome:'absent',receipt:'lookup-absence',owner:'owner'});
  assert.equal(settled.ledger.phase,'effect_uncertain');
  assert.equal(send(settled.ledger,{now_ms:32}).effect,null);
});
test('PausedOldEgressCannotSendAfterCredentialFence', () => {
  const pending=send();
  const origin=new Set(['credential-1']);
  const fakeProvider=order=>origin.has(order.credential)?'fixture-accepted':'fixture-denied';
  const held=event(pending.ledger,'fence',{now_ms:31,confirmed_revoked:false});
  assert.equal(held.disposition,'credential_fence_unverified');
  assert.equal(send(held.ledger,{now_ms:32}).effect,null);
  origin.delete('credential-1');
  const retired=event(held.ledger,'fence',{now_ms:33,confirmed_revoked:true});
  assert.equal(fakeProvider(pending.effect),'fixture-denied');
  assert.equal(send(retired.ledger,{now_ms:34}).effect,null);
  assert.equal(retired.ledger.terminal?.state??retired.ledger.phase,'effect_uncertain');
  assert.equal(send(ready(),{facts:{...facts,namespace_custody:'duplicate'}}).effect,null);
  assert.equal(send(ready(),{facts:{...facts,base:'fork-two'}}).effect,null);
});
test('AuthorityWinsAtTheDispatchCut', () => {
  for(const change of [{grants_current:false},{destination:'another'},{base:'another'},{epoch:2},
    {authority:'absent',binding:'new-candidate'},{route_version:4},{qualification_current:false}]) {
    const refusal=send(ready(),{facts:{...facts,...change}});
    assert.equal(refusal.effect,null);
    assert.equal(send(refusal.ledger,{now_ms:31}).effect,null);
  }
  const launched=send();
  const after=event(launched.ledger,'fence',{now_ms:33,confirmed_revoked:true});
  assert.equal(after.ledger.attempts,1);
  assert.equal(send(after.ledger,{now_ms:34}).effect,null);
});
test('AbsoluteDeadlineBeatsBackoff', () => {
  const l=ready(),backoff=event(l,'defer',{now_ms:25,until_ms:150});
  assert.equal(backoff.ledger.terminal.state,'indeterminate');
  assert.equal(send(backoff.ledger,{now_ms:150}).effect,null);
  assert.equal(send(l,{now_ms:100}).effect,null);
  assert.equal(send(l,{now_ms:9}).disposition,'clock_unverified');
  assert.equal(send(l,{now_ms:20,clock_known:false}).disposition,'clock_unverified');
  assert.deepEqual(projectFixturePublication(backoff.ledger,reader).terminal,backoff.ledger.terminal);
});
test('LateEvidenceReturnsWithoutSecondTerminal', () => {
  const x=send();
  const terminal=event(x.ledger,'deadline',{now_ms:100}).ledger;
  const fields={now_ms:102,claim:'dispatch-1',effect_id:x.effect.id,outcome:'accepted',receipt:'attributed-fixture-receipt',owner:'owner'};
  const observed=event(terminal,'observe',fields).ledger;
  assert.deepEqual(observed.terminal,terminal.terminal);
  assert.equal(observed.observations.length,1);
  assert.equal(event(observed,'observe',{...fields,now_ms:103}).ledger.observations.length,1);
  const read=projectFixturePublication(observed,reader);
  assert.equal(read.revision,2);
  assert.equal(read.delivery,'not-observed');
  assert.equal(read.use,'not-observed');
  assert.equal(projectFixturePublication(observed,{...reader,generation:3}),null);
  assert.equal(projectFixturePublication(observed,{...reader,id:'other'}),null);
  assert.equal(event(terminal,'observe',{...fields,owner:'foreign'}).ledger.observations.length,0);
  assert.equal(send(observed,{now_ms:104}).effect,null);
});
