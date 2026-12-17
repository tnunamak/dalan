import assert from 'node:assert/strict';
import test from 'node:test';
import { createComposerFixture } from '../src/w6-requester-composer.mjs';
import { createIntentFixture, createIntentJournal, comparePollOnlyFixture, confirmationFixture, CONFIRMATION_TTL_MS } from '../src/w6-direct-intent.mjs';

const human={ id:'fixture-human',uid:'same-uid',role:'human-composer',peer:'verified-peer',session:'session-a' };
const model={ id:'fixture-model',uid:'same-uid',role:'model',peer:'model-peer',session:'session-a' };
const reviewer={ id:'fixture-reviewer',uid:'review-uid',role:'reviewer' };
const p={ tenant:'fixture-tenant',worker:'fixture-worker',recipient:'fixture-receiver',session:human.session,
  words:'Explain this fixture',scope:'text-only',maxSpend:0,expiresAt:2000 };
const act=(id,operation)=>({ id,operation,origin:'human-fixture',at:1000 });
const at=(now,offset=0,uncertainty=0)=>({ now,offset,uncertainty,trusted:true });
const composer=(opts={})=>createComposerFixture({ human,enrolledPeer:human.peer,
  peerAuthenticated:true,privateCustody:true,invocationSeparated:true,...opts },{enabled:true});
const engine=(pair,journal=createIntentJournal())=>createIntentFixture(pair.verify,{enabled:true,journal});
const refused={status:'refused'};

test('SameUidCannotIssueOrExport',()=>{
  const c=composer();
  assert.deepEqual(c.exportKey(model),refused);
  assert.deepEqual(c.exportKey(human),refused);
  assert.deepEqual(c.issue(model,p,act('model','op')),refused,'SameUidMayInvokeProtectedIssuer');
  assert.deepEqual(c.issue(human,p,{...act('fake','op'),origin:'model'}),refused,'ModelMintsDirectAct');
  assert.deepEqual(c.issue({...human,session:'changed'},p,act('human','op')),refused);
  assert.equal(c.issue(human,p,act('human','op')).status,'fixture-permit');
  for(const partial of [{privateCustody:false},{invocationSeparated:false},{peerAuthenticated:false}]) {
    assert.deepEqual(composer(partial).issue(human,p,act('human','op')),{status:'confirmation-required'});
  }
});

test('DirectActBindsOneHumanTurnAndOneOperation',()=>{
  const c=composer(),j=createIntentJournal(),e=engine(c,j), token=c.issue(human,p,act('act-a','op-a'));
  for (const change of [{session:'other'},{worker:'other'},{recipient:'other'},{scope:'changed'},{maxSpend:1},{words:'other'}])
    assert.deepEqual(e.admit(token,{...p,...change},at(1001)),refused);
  assert.deepEqual(e.admit({...token},p,at(1001)),refused);
  assert.deepEqual(e.admit(token,p,at(1001),'before-commit'),{status:'interrupted'});
  assert.equal(e.get('op-a').status,'not-found');
  assert.deepEqual(e.admit(token,p,at(1001),'after-commit'),{status:'interrupted'});
  const persisted=engine(c,j);
  const first=persisted.get('op-a');
  assert.equal(first.status,'fixture-intent-recorded');
  assert.deepEqual(persisted.admit(token,p,at(1002)),first,'ConsumePermitTwice');
  assert.deepEqual(persisted.admit(c.issue(human,p,act('act-a','op-b')),p,at(1002)),refused);
  assert.equal(persisted.admit(c.issue(human,p,act('act-b','op-b')),p,at(1002)).status,'fixture-intent-recorded');
  assert.equal(persisted.count(),2);
  assert.equal(Object.hasOwn(first,'debited'),false);
});

test('DirectActClockBoundAndStrictExpiry',()=>{
  const c=composer(), t=c.issue(human,p,act('a','o'));
  assert.equal(engine(c).admit(t,p,at(1999,29999,1)).status,'fixture-intent-recorded');
  for(const clock of [at(1999,30000,1),at(2000),at(2001),{...at(1999),trusted:false}])
    assert.deepEqual(engine(c).admit(t,p,clock),refused,'AcceptDirectActAfterExpiry');
  const j=createIntentJournal();
  assert.deepEqual(engine(c,j).admit(t,p,at(2000)),refused);
  assert.deepEqual(engine(c,j).admit(t,p,at(1999)),refused);
  const live=engine(c);
  const committed=live.admit(t,p,at(1999));
  assert.deepEqual(live.admit(t,p,at(2000)),committed);
});

test('ConfirmationRequiresIndependentHumanAndExactPlan',()=>{
  const c=composer(), inspected={...c.inspect(p),inspectedAt:1000};
  const setup={ reviewer, requesterId:human.id };
  const approve={ actor:reviewer,decision:'approve',digest:inspected.digest };
  assert.deepEqual(confirmationFixture(p,inspected,approve,setup,at(1001)),{status:'fixture-confirmed-manual'});
  for(const q of [undefined,{...approve,actor:human},{...approve,actor:model},{...approve,digest:'wrong'}])
    assert.deepEqual(confirmationFixture(p,inspected,q,setup,at(1001)),refused);
  assert.deepEqual(confirmationFixture(p,inspected,{...approve,decision:'decline'},setup,at(1001)),{status:'declined'});
  assert.deepEqual(confirmationFixture(p,inspected,approve,setup,at(2000)),{status:'expired'});
  assert.deepEqual(confirmationFixture({...p,worker:'other'},inspected,approve,setup,at(1001)),refused);
});

test('PollOnlyFirstJobUsesOriginalResult',()=>{
  const c=composer(),e=engine(c);
  const operation=e.admit(c.issue(human,p,act('act','op')),p,at(1001));
  const capture={ mode:'poll-only',op:'op',worker:p.worker,epoch:'fixture-epoch',digest:'fixture-result',
    pullObserved:true,workerReceipt:true,authoritativeFinish:true,originalReturn:true,separateUse:true };
  assert.deepEqual(comparePollOnlyFixture(operation,capture),{status:'fixture-chain-observed',op:'op',digest:'fixture-result'});
  for(const missing of [{pullObserved:false},{workerReceipt:false},{authoritativeFinish:false},{originalReturn:false},
    {separateUse:false,quotedText:'plausible'},{worker:'unrelated'},{op:'new-op'},{epoch:null}])
    assert.deepEqual(comparePollOnlyFixture(operation,{...capture,...missing}),{status:'not-observed'},'ForgeUseFromQuotedText');
  for (const reason of ['sleeping','quota-held','oversized','clarification'])
    assert.deepEqual(comparePollOnlyFixture(operation,{...capture,held:reason}),{status:'fixture-held',reason});
  assert.deepEqual(comparePollOnlyFixture(operation,{...capture,followUpOp:'op'}),{status:'not-observed'});
  assert.deepEqual(comparePollOnlyFixture(operation,{...capture,followUpOp:'op-2',followUpAuthorized:true}),
    {status:'fixture-chain-observed',op:'op',digest:'fixture-result'});
});

test('ConfirmationBoundedByInspectionTtl',()=>{
  assert.equal(CONFIRMATION_TTL_MS,15*60_000);
  const c=composer(), long={...p,expiresAt:1000+86_400_000};
  const inspected={...c.inspect(long),inspectedAt:1000};
  const setup={ reviewer, requesterId:human.id };
  const approve={ actor:reviewer,decision:'approve',digest:inspected.digest };
  assert.deepEqual(confirmationFixture(long,inspected,approve,setup,at(1000+CONFIRMATION_TTL_MS-1)),
    {status:'fixture-confirmed-manual'});
  // Mutant: dropping the CONFIRMATION_TTL_MS bound confirms both of these.
  for(const now of [1000+CONFIRMATION_TTL_MS,1000+20*60_000])
    assert.deepEqual(confirmationFixture(long,inspected,approve,setup,at(now)),{status:'expired'});
  assert.deepEqual(confirmationFixture(long,{...inspected,inspectedAt:undefined},approve,setup,at(1001)),refused);
  assert.deepEqual(confirmationFixture(long,inspected,approve,setup,at(999)),refused);
});
