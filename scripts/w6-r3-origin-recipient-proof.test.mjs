import assert from 'node:assert/strict';
import test from 'node:test';
import { createOriginFixture, createOriginJournal, ownerInstallPreview, qualifyRecipientFixture } from '../src/w6-origin-proof.mjs';

const approval={ tenant:'fixture-a',origin:'https://a.invalid',issuer:'public-fixture-issuer',generation:1,
  verifier:'fixture-observer',verifierGeneration:1,planDigest:'fixture-reviewed-plan' };
const challenge={ ...approval, id:'fixture-approved-challenge',issuedAt:1000,expiresAt:2000 };
const proof={ ...approval,id:challenge.id, tlsObserved:true, exactOriginObserved:true, independentlyObserved:true };
const time=(now,offset=0,uncertainty=0)=>({ now,offset,uncertainty,trusted:true });
const fixture=(overrides={},journal=createOriginJournal(),limits={ local:4,global:6 })=>
  createOriginFixture({ ...approval,...overrides }, { enabled:true,journal,limits });
const refused={ status:'refused' };

test('OwnerInstallDoesNotImportProviderOrProbe',()=>{
  const tripwire=()=>assert.fail('owner preview invoked provider or network');
  assert.deepEqual(ownerInstallPreview({approved:true,...approval, privateRoute:'fixture-private',loadProvider:tripwire,fetch:tripwire}),
    {status:'fixture-owner-preview',providerRequired:false,origin:approval.origin});
  assert.deepEqual(ownerInstallPreview({...approval,approved:false}),refused);
});

test('ChallengeServesOnceWithinLimits',()=>{
  const state=fixture();
  assert.equal(state.issue(challenge,time(1000)).status,'fixture-pending');
  const projection=state.serve(challenge.id,approval.verifier,time(1001));
  assert.deepEqual(projection,{ status:'fixture-transcript',origin:approval.origin,issuer:approval.issuer,
    generation:1,id:challenge.id,expiresAt:2000 });
  assert.deepEqual(state.serve(challenge.id,approval.verifier,time(1001)),refused,'ServeChallengeTwice');
  assert.deepEqual(state.serve(challenge.id,'foreign',time(1002)),refused);
  assert.deepEqual(state.serve('missing',approval.verifier,time(1002)),refused);
  const receipt=state.observe(proof,time(1002));
  assert.equal(receipt.status,'fixture-origin-observed');
  assert.deepEqual(state.observe(proof,time(2000)),receipt);
  assert.deepEqual(state.observe({...proof,exactOriginObserved:false},time(2000)),refused);
  const local=fixture({},createOriginJournal(),{local:1,global:5});
  assert.equal(local.issue(challenge,time(1000)).status,'fixture-pending');
  assert.deepEqual(local.issue({...challenge,id:'local-second'},time(1000)),refused);
  const journal=createOriginJournal();
  assert.equal(fixture({},journal,{local:3,global:1}).issue(challenge,time(1000)).status,'fixture-pending');
  const b={ ...approval,tenant:'fixture-b',origin:'https://b.invalid' };
  assert.deepEqual(createOriginFixture(b,{enabled:true,journal,limits:{local:3,global:1}})
    .issue({...challenge,...b,id:'global-second'},time(1000)),refused);
});

test('VerifierRotationNeedsNewProof',()=>{
  const j=createOriginJournal();
  assert.equal(fixture({},j).issue(challenge,time(1000)).status,'fixture-pending');
  for (const changed of [{verifierGeneration:2},{revoked:true},{suspected:true}])
    assert.deepEqual(fixture(changed,j).serve(challenge.id,approval.verifier,time(1001)),refused);
  assert.equal(fixture({},j).serve(challenge.id,approval.verifier,time(1001)).status,'fixture-transcript');
  for (const changed of [{verifierGeneration:2},{revoked:true},{suspected:true}])
    assert.deepEqual(fixture(changed,j).observe(proof,time(1002)),refused,'CommitRotatedVerifierProof');
  assert.equal(fixture({},j).observe(proof,time(1002)).status,'fixture-origin-observed');
  assert.deepEqual(fixture({verifierGeneration:2},j).observe(proof,time(1003)),refused,'ProofReplayAcrossGeneration');
  assert.deepEqual(fixture({revoked:true},j).historical(challenge.id),{status:'fixture-historical-only'});
});

test('OriginClockBoundAndStrictExpiry',()=>{
  for (const [clock,expected] of [[time(1999,29999,1),'fixture-transcript'],[time(1999,30000,1),'refused'],[time(2000),'refused']]) {
    const state=fixture();
    assert.equal(state.issue(challenge,time(1000)).status,'fixture-pending');
    assert.equal(state.serve(challenge.id,approval.verifier,clock).status,expected);
  }
  const j=createOriginJournal(), state=fixture({},j);
  assert.equal(state.issue(challenge,time(1000)).status,'fixture-pending');
  assert.deepEqual(state.serve(challenge.id,approval.verifier,time(2000)),refused);
  assert.deepEqual(fixture({},j).serve(challenge.id,approval.verifier,time(1999)),refused);
});

test('OriginObservationDoesNotQualifyPrivateClient',()=>{
  const state=fixture();
  assert.equal(state.issue({...challenge,privateRoute:'fixture-private'},time(1000)).status,'fixture-pending');
  const transcript=state.serve(challenge.id,approval.verifier,time(1001));
  assert.equal(JSON.stringify(transcript).includes('fixture-private'),false,'VerifierLearnsSecret');
  assert.deepEqual(state.observe({...proof,independentlyObserved:false},time(1002)),refused,'ForgedOriginProof');
  const result=state.observe(proof,time(1002));
  assert.equal(result.status,'fixture-origin-observed');
  for(const authority of ['protectedClient','dispatch','grant','send'])assert.equal(Object.hasOwn(result,authority),false);
});

test('RecipientBindingPreservesOneW2Effect',()=>{
  const binding={ effectKey:'fixture-effect',recipient:'fixture-recipient',generation:1,approved:true,
    validatedAddress:'fixture-address',host:'fixture.invalid',automatic:true };
  const obs={ effectKey:binding.effectKey,recipient:binding.recipient,generation:1,
    connectedAddress:'fixture-address',tlsHost:'fixture.invalid',host:'fixture.invalid',independentlyObserved:true };
  assert.deepEqual(qualifyRecipientFixture(binding,obs),refused,'missing no-redirect and no-proxy witness');
  Object.assign(obs,{redirected:false,proxied:false});
  const first=qualifyRecipientFixture(binding,obs);
  assert.deepEqual(first,{ status:'fixture-receipt-eligible',effectKey:'fixture-effect',recipient:'fixture-recipient',
    generation:1,validatedAddress:'fixture-address',host:'fixture.invalid' });
  assert.deepEqual(qualifyRecipientFixture(binding,{...obs,connectedAddress:'alternate'}),refused,'UnboundRecipientConnect');
  for(const change of [{tlsHost:'other'},{host:'other'},{redirected:true},{proxied:true},{proxied:undefined},{effectKey:'another'},{generation:2}])
    assert.deepEqual(qualifyRecipientFixture(binding,{...obs,...change}),refused);
  assert.deepEqual(qualifyRecipientFixture({...binding,approved:false},obs),refused);
  assert.deepEqual(qualifyRecipientFixture({...binding,automatic:false},obs),{status:'inbox-only'});
  const old={...first,status:'fixture-effect-uncertain'};
  assert.deepEqual(qualifyRecipientFixture(binding,obs,old),old);
  assert.deepEqual(qualifyRecipientFixture({...binding,generation:2},{...obs,generation:2},old),refused);
  assert.deepEqual(qualifyRecipientFixture({...binding,validatedAddress:'alternate'},
    {...obs,connectedAddress:'alternate'},old),refused);
  assert.deepEqual(qualifyRecipientFixture({...binding,recipient:'alternate'}, {...obs,recipient:'alternate'},old),refused);
});
