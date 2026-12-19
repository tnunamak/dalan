import assert from 'node:assert/strict';
import {test} from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {resumeRun} from '../src/wake-cli.mjs';

test('a scoped stock Claude resume refuses before trying an unidentified provider account', async t=>{
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'dalan-account-fixture-')));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  fs.writeFileSync(path.join(dir,'harness-account-policy.json'), JSON.stringify({
    version:1,harness:'claude',revision:'fixture-policy',expiresAtMs:Date.now()+60_000,
    allowedAccounts:['fixture-other'],excludedAccounts:['Default','ODL'],
  }),{mode:0o600});
  // There is no session record, CLI, provider or installation in this fixture.
  // The scoped stock route must fail before it tries to select or spawn one.
  await assert.rejects(resumeRun(['claude','fixture-session','fixture-effect','Inert'],{dataDir:dir}),
    {code:'harness_account_unqualified'});
});

import {createHash} from 'node:crypto';
import {harnessAccountPolicyDigest,launchScopedHarness,openHarnessLaunchJournal,pickHarnessAccount} from '../src/harness-account-launch.mjs';
const now=1000, policy={version:1,harness:'claude',revision:'fixture-policy',expiresAtMs:4000,
  allowedAccounts:['Default','ODL','fixture-slower','fixture-capped'],excludedAccounts:[]};
const binding=accountId=>({accountId,credentialGeneration:'fixture-credential-gen'});
const candidate=(accountId,rank,extra={})=>({...binding(accountId),rank,installationId:'fixture-install',
  observationId:'fixture-observation-'+accountId,observedAtMs:now,expiresAtMs:3000,
  capabilities:['requested-capability'],executionModes:['requested-execution'],quotaRemaining:1,...extra});
const plan=(override={})=>({kind:'new',harness:'claude',installationId:'fixture-install',
  policyDigest:harnessAccountPolicyDigest(policy,now),expiresAtMs:3500,effectId:'fixture-effect',
  intentDigest:createHash('sha256').update('inert original intent').digest('hex'),
  preferred:binding('Default'),alternatives:[binding('ODL'),binding('fixture-slower')],
  capability:'requested-capability',execution:'requested-execution',...override});

test('account exclusions precede ranking; only a separately approved eligible alternative wins',()=>{
  const candidates=[candidate('Default',0),candidate('ODL',1),candidate('fixture-slower',10)];
  const pick=(p,c=candidates)=>pickHarnessAccount({policy,plan:p,candidates:c,now});
  const got=pick(plan());
  assert.equal(got.account_id,'fixture-slower');
  assert.equal(got.observation_id,'fixture-observation-fixture-slower');
  assert.equal(got.expires_at_ms,3000);
  assert.equal(pick(plan({alternatives:[]})).code,'harness_account_excluded');
  assert.equal(pick(plan({kind:'resume'})).code,'harness_account_excluded','an existing session must not switch account');
  assert.equal(pick(plan(), candidates.map(c=>({...c,credentialGeneration:'wrong-epoch'}))).code,'harness_account_excluded');
  assert.equal(pick(plan({preferred:binding('fixture-capped'),alternatives:[]}),[candidate('fixture-capped',0,{quotaRemaining:0})]).code,
    'harness_account_quota_unavailable');
  for(const [extra,code] of [[{capabilities:[]},'harness_account_capability_unavailable'],
    [{executionModes:[]},'harness_account_execution_unavailable'],[{observedAtMs:now+1},'harness_account_unqualified'],
    [{expiresAtMs:now},'harness_account_unqualified']]){
    assert.equal(pick(plan({preferred:binding('fixture-slower'),alternatives:[]}),
      [candidate('fixture-slower',0,extra)]).code,code);
  }
  assert.equal(pick(plan({expiresAtMs:now})).code,'harness_account_decision_stale');
});

test('committed or uncertain originals survive stale policies, restart and competing attempts without fallback',async t=>{
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'dalan-account-journal-')));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  let actualPolicy=policy, attempts=0;
  const spec={readPolicy:()=>actualPolicy,plan:plan(),
    observe:()=>[candidate('Default',0),candidate('ODL',1),candidate('fixture-slower',2)],
    launch:async receipt=>{
      attempts++;
      assert.equal(receipt.account_id,'fixture-slower');
      throw Error('synthetic reply loss');
    },clock:()=>now};
  const first=await launchScopedHarness({...spec,journal:openHarnessLaunchJournal(dir)});
  assert.equal(first.code,'harness_launch_unconfirmed');
  assert.equal(first.original_launch.account_id,'fixture-slower');
  assert.equal(first.original_launch.intent_digest,spec.plan.intentDigest);
  actualPolicy={...policy,revision:'new-policy',excludedAccounts:['fixture-slower']};
  const retry=await launchScopedHarness({...spec,journal:openHarnessLaunchJournal(dir),
    readPolicy:()=>assert.fail('an original remains discoverable without consulting new policy'),
    observe:()=>assert.fail('no alternative after an original')});
  assert.deepEqual(retry,{ok:false,code:'harness_launch_original_held',original_launch:first.original_launch});
  assert.equal(attempts,1);
  await assert.rejects(resumeRun(['claude','fixture-session',spec.plan.effectId,'Inert'],{dataDir:dir}),
    {code:'harness_launch_original_held'},'even an unscoped stock restart does not resurrect the original effect');
});

test('policy change after receipt intent holds launch and a genuine exact acknowledgement is bound',async t=>{
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'dalan-account-cas-')));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const journal=openHarnessLaunchJournal(dir);
  let changed=false;
  const gate={readPolicy:()=>changed?{...policy,revision:'different'}:policy,
    plan:plan({effectId:'fixture-drift-at-commit'}),clock:()=>now,observe:()=>[candidate('fixture-slower',10)],
    journal:{get:id=>journal.get(id),record:choice=>{const out=journal.record(choice);changed=true;return out;}},
    launch:()=>assert.fail('drifted choice cannot launch')};
  const held=await launchScopedHarness(gate);
  assert.equal(held.code,'harness_account_decision_stale');
  assert.ok(held.original_launch.launch_id);
  changed=false;
  const proposal=plan({effectId:'fixture-exact-start'});
  const started=await launchScopedHarness({...gate,plan:proposal,journal,
    launch:async r=>({state:'started',launch_id:r.launch_id,account_id:r.account_id,credential_generation:r.credential_generation})});
  assert.equal(started.state,'started');
  assert.equal(journal.get(proposal.effectId).launch_id,started.launch_receipt.launch_id);
});

test('two callers cannot start the same receipt while the first is pending',async t=>{
  const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'dalan-account-compete-')));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  let resolveFirst, calls=0;
  const spec={readPolicy:()=>policy,plan:plan(),observe:()=>[candidate('fixture-slower',10)],clock:()=>now,
    launch:receipt=>{calls++;return new Promise(resolve=>{resolveFirst=()=>resolve({
      state:'started',launch_id:receipt.launch_id,account_id:receipt.account_id,credential_generation:receipt.credential_generation,
    });});}};
  const pending=launchScopedHarness({...spec,journal:openHarnessLaunchJournal(dir)});
  const second=await launchScopedHarness({...spec,journal:openHarnessLaunchJournal(dir)});
  assert.equal(second.code,'harness_launch_original_held');
  assert.equal(calls,1);
  resolveFirst();
  assert.equal((await pending).launch_receipt.launch_id,second.original_launch.launch_id);
});
