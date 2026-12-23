import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as binding from '../src/service-home-binding.mjs';
import { AsStore } from '../src/as-store.mjs';

const pinned = (a, key, receipt={schema_version:1,home:a.home,unit:'fixture'}) =>
  ({...receipt,install_owner_sha256:binding.verifyManagedServiceOwner(a.home,a.config,key,receipt)});
const keyA='a'.repeat(64),keyB='b'.repeat(64);
function fixture(t) {
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'dalan-owner-binding-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const home=(name)=>{
    const home=path.join(root,name),config=path.join(home,'.config/dalan'),data=path.join(home,'.local/share/dalan');
    for(const p of [config,data])fs.mkdirSync(p,{recursive:true,mode:0o700});
    return {home,config,data};
  };
  return {root,home};
}
test('explicit stopped-home repair restores only a corroborated legacy rollback at the recorded path',async t=>{
  const {root,home}=fixture(t),a=home('restored'),b=home('copied');
  const repo=path.join(root,'old-release');
  fs.mkdirSync(repo,{mode:0o700});
  fs.writeFileSync(path.join(repo,'package.json'),JSON.stringify({version:'0.9.90'}));
  const file=path.join(a.config,'service-install.json');
  const evidence=path.join(a.home,'update-result.json');
  const legacy={schema_version:1,home:a.home,unit:'fixture',install_home_sha256:binding.serviceHomeDirectoryDigest(a.home,a.config)};
  fs.writeFileSync(file,JSON.stringify(legacy),{mode:0o600});
  fs.writeFileSync(path.join(a.config,'operator.key'),keyA+'\n',{mode:0o600});
  const original=path.join(root,'original-config');
  fs.renameSync(a.config,original);
  fs.cpSync(original,a.config,{recursive:true});
  fs.symlinkSync(repo,path.join(a.home,'current'));
  const before=fs.readFileSync(file,'utf8');
  const {serviceMain}=await import('../src/service.mjs');
  const repair=(h,confirm=true)=>serviceMain(['install','--home',h,'--repair-restored-home',
    ...(confirm?['--confirm-same-home']:[])],{out:()=>{}});
  await assert.rejects(repair(a.home),/verified rollback record/);
  assert.equal(fs.readFileSync(file,'utf8'),before);
  const rollback={outcome:'rolled_back',rollback_receipt:{serving:{version:'0.9.90'},
    artifact:{repo},executable:{current_link:repo,package_version:'0.9.90'},store:{database_restored:true}}};
  fs.writeFileSync(evidence,JSON.stringify(rollback),{mode:0o600});
  assert.throws(()=>binding.inspectManagedServiceStartup(a.home,a.config,a.data,{managedLaunch:true}),
    e=>e.code==='service_owner_pin_required' && e.message.includes('--repair-restored-home --confirm-same-home'));
  for(const name of ['operator.key','service-install.json'])
    fs.copyFileSync(path.join(a.config,name),path.join(b.config,name));
  fs.copyFileSync(evidence,path.join(b.home,'update-result.json'));
  fs.symlinkSync(repo,path.join(b.home,'current'));
  await assert.rejects(repair(b.home),/recorded service home/);
  assert.equal(fs.readFileSync(path.join(b.config,'service-install.json'),'utf8'),before);
  await assert.rejects(repair(a.home,false),/--confirm-same-home/);
  assert.equal(fs.readFileSync(file,'utf8'),before);
  await repair(a.home);
  const updated=JSON.parse(fs.readFileSync(file,'utf8'));
  assert.deepEqual(updated,{...legacy,install_home_sha256:binding.serviceHomeDirectoryDigest(a.home,a.config)});
  assert.equal(binding.inspectManagedServiceStartup(a.home,a.config,a.data,{managedLaunch:true}).owner_pin_pending,true);
  assert.equal(binding.readStoredServiceOwner(a.data),null);
  assert.equal(JSON.parse(fs.readFileSync(evidence,'utf8')).outcome,'rolled_back');
});

test('managed home stays pinned to its original operator, not the operating system user',t=>{
  const {home}=fixture(t),a=home('a'),b=home('b');
  const receipt=pinned(a,keyA);
  const owner=binding.bindManagedServiceOwner(a.home,a.config,a.data,keyA,receipt);
  assert.equal(binding.bindManagedServiceOwner(a.home,a.config,a.data,keyA,receipt),owner);
  assert.throws(()=>binding.bindManagedServiceOwner(a.home,a.config,a.data,keyB,receipt),{code:'service_owner_binding_mismatch'});
  assert.throws(()=>binding.bindManagedServiceOwner(b.home,b.config,a.data,keyA,{...receipt,home:b.home}),{code:'service_owner_binding_mismatch'});
  assert.throws(()=>binding.bindManagedServiceOwner(b.home,b.config,b.data,keyA,{...receipt,install_owner_sha256:owner}),{code:'service_owner_binding_mismatch'});
});

test('an installed service pairs through the window its owner opens; half a delivery adapter never pairs', t=>{
 for(const [name,adapter,allowed] of [['none',{},true],['recipient-only',{privateInviteRecipient:()=>'operator'},false],['receipt-only',{verifyPrivateDelivery:value=>value},false]]) {
  const {root}=fixture(t); let now=1000;
  const store=new AsStore(path.join(root,'as.sqlite'),{now:()=>now,managedOwner:'fixture-owner',...adapter});
  t.after(()=>store.db.close());
  const window=store.openWindow('dot',1);
  const pairing=store.pairingFor('fixture-uid',{client_id:'fixture-client',client_name:'Fixture',redirect_uri:'https://fixture.invalid/callback',
    resource:'https://service.invalid/resource',scopes:'openid dalan.work',interaction_expires_at:40000},window);
  const plan={expected:'known-plan',digestOf:()=> 'known-plan'};
  if(allowed) {
    store.closeWindow();
    assert.throws(()=>store.reserve(pairing.code,plan),undefined,'no open window, no pairing');
    continue;
  }
  assert.throws(()=>store.reserve(pairing.code,plan),{code:'private_invitation_unverified'},name);
  assert.equal(store.pairingByCode(pairing.code).state,'pending');
  assert.equal(store.activeConnection('dot'),undefined);
 }
});

test('a managed install receipt must not disappear into unmanaged mode, and never contains the operator key',t=>{
  const {home}=fixture(t), a=home('receipt');
  const receipt=pinned(a,keyA);
  const owner=binding.bindManagedServiceOwner(a.home,a.config,a.data,keyA,receipt);
  assert.notEqual(owner,keyA);
  assert.doesNotMatch(fs.readFileSync(path.join(a.data,'service-owner-binding'),'utf8'),new RegExp(keyA));
  assert.throws(()=>binding.readManagedInstallReceipt(a.config,a.data),{code:'service_owner_binding_mismatch'});
});

test('the offline private-delivery adapter must name the exact invite and is rechecked on single-use approval', t=>{
  const {root}=fixture(t); let now=1000,bad='issuer',receiptId='receipt_fixture_01';
  const wanted={issuer:'fixture-owner',recipient:'fixture-selected-operator',role:'worker_operator'};
  const store=new AsStore(path.join(root,'as.sqlite'),{now:()=>now,managedOwner:wanted.issuer,
    privateInviteRecipient:worker=>worker==='dot'?wanted.recipient:null,
    // Model a trusted transport adapter here. This result is never available to a serving route.
    verifyPrivateDelivery:expected=>({...expected,id:receiptId,deliveredAt:1000,
      ...(bad?{[bad]:'does-not-match'}:{})}),
  });
  t.after(()=>store.db.close());
  const window=store.openWindow('dot',1);
  store.addStaticClient('fixture-client',{redirect_uris:['https://fixture.invalid/callback']});
  const attempt=uid=>store.pairingFor(uid,{client_id:'fixture-client',client_name:'Fixture',redirect_uri:'https://fixture.invalid/callback',
    resource:'https://service.invalid/resource',scopes:'openid dalan.work',interaction_expires_at:40000},window);
  const pairing=attempt('fixture-first'),plan={expected:'known-plan',digestOf:()=> 'known-plan'};
  for(bad of ['invite','issuer','recipient','role','worker','workerGeneration','pairing','client','expiresAt','deliveredAt']) {
    assert.throws(()=>store.reserve(pairing.code,plan),{code:'private_invitation_unverified'},bad);
    assert.equal(store.pairingByCode(pairing.code).state,'pending');
  }
  bad=null;
  assert.equal(store.reserve(pairing.code,plan),true);
  const commit=p=>store.commitApproval({code:p.code,worker:'dot',grantId:'fixture-grant',snapshot:p,replace:false,plan});
  bad='recipient';
  assert.throws(()=>commit(pairing),{code:'private_invitation_unverified'},'a different delivery may not win between reservation and commit');
  assert.equal(store.pairingByCode(pairing.code).state,'failed');
  assert.equal(store.activeConnection('dot'),undefined);
  bad=null;
  const reserved=attempt('fixture-first-retry');
  assert.equal(store.reserve(reserved.code,plan),true);
  receiptId='receipt_fixture_02';
  assert.throws(()=>commit(reserved),{code:'private_invitation_unverified'},'even a second valid receipt cannot replace the reserved one');
  assert.equal(store.pairingByCode(reserved.code).state,'failed');
  const winner=attempt('fixture-winner');
  receiptId='receipt_fixture_01';
  assert.equal(store.reserve(winner.code,plan),true);
  const loser=attempt('fixture-loser');
  assert.equal(store.reserve(loser.code,plan),true);
  const approved=commit(winner);
  assert.equal(store.activeConnection('dot').connection_id,approved.connection_id);
  assert.throws(()=>commit(loser),{code:'private_invitation_unverified'});
  assert.equal(store.pairingByCode(loser.code).state,'failed');
  assert.equal(store.finishPairing(winner.uid),true);
  assert.equal(store.finishPairing(winner.uid),false);
  const second=attempt('fixture-second');
  assert.throws(()=>store.reserve(second.code,plan),{code:'private_invitation_unverified'},'the same window and receipt cannot authorize another connection');
  now=40000;
  assert.equal(store.reserve(second.code,plan),false,'expiry equality is not valid');
  assert.equal(store.activeConnection('dot').connection_id,approved.connection_id,'a new pairing refusal leaves an established connection untouched');
});


test('a provable legacy startup records one pin without installing, and observes it unchanged on restart',t=>{
  const {home}=fixture(t),a=home('startup-adopt'),file=path.join(a.config,'service-install.json');
  const key=path.join(a.config,'operator.key');
  const old={schema_version:1,home:a.home,unit:'fixture'};
  const original=JSON.stringify(old);
  fs.writeFileSync(key,keyA,{mode:0o600});fs.writeFileSync(file,original,{mode:0o600});
  const start=()=>binding.inspectManagedServiceStartup(a.home,a.config,a.data,{managedLaunch:true});
  const inspected=start();
  assert.equal(inspected.owner_pin_pending,true);
  assert.equal(fs.readFileSync(file,'utf8'),original,'a read-only inspection never pins');
  assert.equal(binding.readStoredServiceOwner(a.data),null);
  const recorded=binding.pinManagedServiceOwnerOnStart(a.home,a.config,a.data,inspected.receipt);
  const owner=binding.bindManagedServiceOwner(a.home,a.config,a.data,keyA,recorded);
  assert.equal(recorded.install_owner_sha256,owner);
  assert.equal(recorded.install_home_sha256,binding.serviceHomeDirectoryDigest(a.home,a.config));
  assert.equal(binding.readStoredServiceOwner(a.data),owner);
  const bytes=fs.readFileSync(file,'utf8');
  const restarted=start();
  assert.equal(restarted.owner_pin_pending,undefined);
  assert.equal(binding.bindManagedServiceOwner(a.home,a.config,a.data,keyA,restarted.receipt),owner);
  assert.equal(fs.readFileSync(file,'utf8'),bytes);
});

test('a start re-records a pin that an older updater dropped from the receipt, but never one for a different owner',t=>{
  const {home}=fixture(t),a=home('startup-dropped'),file=path.join(a.config,'service-install.json');
  fs.writeFileSync(path.join(a.config,'operator.key'),keyA,{mode:0o600});
  const old={schema_version:1,home:a.home,unit:'fixture'};
  fs.writeFileSync(file,JSON.stringify(old),{mode:0o600});
  const start=()=>binding.inspectManagedServiceStartup(a.home,a.config,a.data,{managedLaunch:true});
  const first=binding.pinManagedServiceOwnerOnStart(a.home,a.config,a.data,start().receipt);
  const owner=binding.bindManagedServiceOwner(a.home,a.config,a.data,keyA,first);
  // The 0.9.90 updater writes its pre-switch receipt back after the health check.
  fs.writeFileSync(file,JSON.stringify(old),{mode:0o600});
  const again=start();
  assert.equal(again.owner_pin_pending,true);
  const repinned=binding.pinManagedServiceOwnerOnStart(a.home,a.config,a.data,again.receipt);
  assert.equal(repinned.install_owner_sha256,owner);
  assert.equal(binding.bindManagedServiceOwner(a.home,a.config,a.data,keyA,repinned),owner);
  const text=JSON.stringify(old);
  fs.writeFileSync(file,text,{mode:0o600});
  fs.writeFileSync(path.join(a.data,'service-owner-binding'),'0'.repeat(64)+'\n',{mode:0o600});
  assert.throws(start,{code:'service_owner_pin_required'});
  assert.equal(fs.readFileSync(file,'utf8'),text);
});

test('serving repairs only the exact interrupted owner and key publish pair',t=>{
  const {home}=fixture(t),a=home('interrupted-publish');
  const file=path.join(a.config,'service-install.json'), key=path.join(a.config,'operator.key');
  const ownerFile=path.join(a.data,'service-owner-binding');
  fs.writeFileSync(key,keyA+'\n',{mode:0o600});
  const old={schema_version:1,home:a.home,unit:'fixture'};
  fs.writeFileSync(file,JSON.stringify(old),{mode:0o600});
  const inspect=()=>binding.inspectManagedServiceStartup(a.home,a.config,a.data,{managedLaunch:true});
  const pinned=binding.pinManagedServiceOwnerOnStart(a.home,a.config,a.data,inspect().receipt);
  const owner=binding.bindManagedServiceOwner(a.home,a.config,a.data,keyA,pinned);
  fs.writeFileSync(file,JSON.stringify(old));
  const keyTemp=key+'.123.abcdef012345.tmp',ownerTemp=ownerFile+'.456.fedcba543210.tmp';
  fs.linkSync(key,keyTemp);fs.linkSync(ownerFile,ownerTemp);
  const before=fs.readFileSync(file,'utf8');
  assert.equal(inspect().owner_pin_pending,true);
  assert.equal(fs.readFileSync(file,'utf8'),before);
  assert.equal(fs.statSync(key).nlink,2);
  assert.equal(fs.statSync(ownerFile).nlink,2);
  const repair=()=>binding.repairInterruptedManagedOwnerPublish(a.home,a.config,a.data,inspect().receipt);
  repair();
  assert.equal(fs.existsSync(keyTemp),false);
  assert.equal(fs.existsSync(ownerTemp),false);
  assert.equal(binding.readServiceOperatorKey(a.config),keyA);
  assert.equal(binding.readStoredServiceOwner(a.data),owner);
  assert.equal(binding.pinManagedServiceOwnerOnStart(a.home,a.config,a.data,inspect().receipt).install_owner_sha256,owner);
  fs.writeFileSync(file,JSON.stringify(old));
  for (const foreign of [ownerFile+'.different',path.join(a.config,path.basename(ownerTemp))]) {
    fs.linkSync(ownerFile,foreign);
    assert.throws(repair,{code:'service_owner_pin_required'});
    assert.equal(fs.existsSync(foreign),true);
    assert.equal(fs.statSync(ownerFile).nlink,2);
    fs.unlinkSync(foreign);
  }
});

test('legacy startup cannot establish new ownership if the old home proof is absent or differs',t=>{
  const {home}=fixture(t),a=home('startup-refuse'),other=home('startup-other');
  const file=path.join(a.config,'service-install.json'),key=path.join(a.config,'operator.key');
  const legacy={schema_version:1,home:a.home,unit:'fixture'};
  function verifyRefusal(receipt) {
    const text=JSON.stringify(receipt);
    fs.writeFileSync(file,text,{mode:0o600});
    assert.throws(()=>binding.inspectManagedServiceStartup(a.home,a.config,a.data,{managedLaunch:true}),{code:'service_owner_pin_required'});
    assert.equal(fs.readFileSync(file,'utf8'),text);
    assert.equal(binding.readStoredServiceOwner(a.data),null);
  }
  verifyRefusal(legacy);
  assert.equal(fs.existsSync(key),false);
  fs.writeFileSync(key,keyA,{mode:0o600});
  verifyRefusal({...legacy,home:other.home});
  verifyRefusal({...legacy,install_home_sha256:binding.serviceHomeDirectoryDigest(other.home,other.config)});
});

test('managed startup requires the receipt pin before creating a binding and will not repin a swapped identity',t=>{
  const {home}=fixture(t), a=home('legacy');
  const legacy={schema_version:1,home:a.home,unit:'fixture'};
  const file=path.join(a.config,'service-install.json');
  fs.writeFileSync(file,JSON.stringify(legacy),{mode:0o600});
  assert.throws(()=>binding.inspectManagedServiceStartup(a.home,a.config,a.data,{managedLaunch:true}),{code:'service_owner_pin_required'});
  assert.throws(()=>binding.bindManagedServiceOwner(a.home,a.config,a.data,keyA,legacy),{code:'service_owner_pin_required'});
  assert.equal(binding.readStoredServiceOwner(a.data),null);
  const receipt=pinned(a,keyA,legacy);
  const owner=binding.bindManagedServiceOwner(a.home,a.config,a.data,keyA,receipt);
  fs.unlinkSync(path.join(a.data,'service-owner-binding'));
  assert.throws(()=>binding.bindManagedServiceOwner(a.home,a.config,a.data,keyB,receipt),{code:'service_owner_binding_mismatch'});
  assert.equal(binding.readStoredServiceOwner(a.data),null);
  assert.equal(binding.bindManagedServiceOwner(a.home,a.config,a.data,keyA,receipt),owner);
  fs.unlinkSync(path.join(a.data,'service-owner-binding'));
  fs.unlinkSync(file);
  assert.throws(()=>binding.inspectManagedServiceStartup(a.home,a.config,a.data,{managedLaunch:true}),{code:'service_owner_binding_mismatch'});
});

test('managed data creation and directory aliases bind the same canonical path',t=>{
  const {home}=fixture(t), a=home('configured');
  const receipt={...pinned(a,keyA),install_data_path:a.data};
  fs.rmdirSync(a.data);
  fs.writeFileSync(path.join(a.config,'service-install.json'),JSON.stringify(receipt),{mode:0o600});
  assert.equal(binding.inspectManagedServiceStartup(a.home,a.config,a.data,{managedLaunch:true}).data,a.data);
  assert.equal(fs.existsSync(a.data),false);
  const owner=binding.bindManagedServiceOwner(a.home,a.config,a.data,keyA,receipt);
  const alias=path.join(a.home,'.local/share/dot-bridge');
  fs.symlinkSync(a.data,alias);
  assert.equal(binding.inspectManagedServiceStartup(a.home,a.config,alias,{managedLaunch:true}).data,a.data);
  assert.equal(binding.bindManagedServiceOwner(a.home,a.config,alias,keyA,receipt),owner);
  fs.unlinkSync(alias);
  fs.symlinkSync(path.join(a.home,'unavailable'),alias);
  assert.throws(()=>binding.bindManagedServiceOwner(a.home,a.config,alias,keyA,receipt),{code:'service_owner_binding_mismatch'});
});

test('owner mode repair uses the opened inode and rejects linked credentials',t=>{
  const {home}=fixture(t), a=home('modes');
  const key=path.join(a.config,'operator.key'), file=path.join(a.config,'service-install.json');
  fs.writeFileSync(key,keyA,{mode:0o644});
  const receipt=pinned(a,keyA);
  fs.writeFileSync(file,JSON.stringify(receipt),{mode:0o644});
  assert.equal(binding.readServiceOperatorKey(a.config),keyA);
  assert.deepEqual(binding.readManagedInstallReceipt(a.config),receipt);
  for(const entry of [key,file])assert.equal(fs.statSync(entry).mode&0o777,0o600);
  fs.linkSync(key,path.join(a.config,'second-link'));
  assert.throws(()=>binding.readServiceOperatorKey(a.config),{code:'service_owner_binding_mismatch'});
});

test('the explicit installer publishes a legacy owner pin before starting the service',async t=>{
  const {root}=fixture(t);
  const {installService}=await import('../src/service.mjs');
  const {defaultPath}=await import('../src/paths.mjs');
  const home=path.join(root,'explicit-service'), xdg=path.join(root,'xdg');
  fs.mkdirSync(xdg,{mode:0o700});
  const env={HOME:root,DALAN_HOME:home,XDG_CONFIG_HOME:xdg,PATH:'/usr/bin:/bin'};
  const options={home,origin:'https://fixture.example.test',port:8787,target:'192.0.2.10:8787',lanPort:8787,workers:['dot'],sameUidAccepted:true,sameUidOptIn:'flag'};
  let resuming=false,restarted=false;
  const seams={env,platform:'linux',node:process.execPath,proxy:'/usr/bin/true',waitForSocket:async()=>true,
    spawn(command,args){
      assert.ok(['systemctl','loginctl'].includes(command));
      if(resuming&&(args.includes('enable')||args.includes('restart'))) {
        const current=binding.readManagedInstallReceipt(defaultPath(home,'.config/dot-bridge'));
        assert.equal(typeof current.install_owner_sha256,'string');
        assert.equal(current.install_data_path,defaultPath(home,'.local/share/dot-bridge'));
        if(args.includes('restart'))restarted=true;
      }
      return {status:0,stdout:'',stderr:''};
    }
  };
  await installService(options,seams);
  const config=defaultPath(home,'.config/dot-bridge'), file=path.join(config,'service-install.json');
  const original=binding.readManagedInstallReceipt(config);
  const generated=fs.readFileSync(path.join(original.unit_dir,original.unit+'.service'),'utf8');
  assert.match(generated,/^TimeoutStartSec=20min$/m);
  const legacy={...original};
  delete legacy.install_owner_sha256; delete legacy.install_data_path;
  // A unit written by 0.9.91 or earlier has no start timeout; rerunning install upgrades it in place instead of refusing.
  const unitFile=path.join(original.unit_dir,original.unit+'.service');
  const older=generated.replace('TimeoutStartSec=20min\n','');
  fs.writeFileSync(unitFile,older);
  legacy.managed_entries=legacy.managed_entries.map(entry=>entry.path===unitFile?{...entry,sha256:createHash('sha256').update(older).digest('hex')}:entry);
  fs.writeFileSync(file,JSON.stringify(legacy));
  resuming=true;
  await installService(options,seams);
  assert.equal(restarted,true);
  assert.equal(binding.readManagedInstallReceipt(config).install_owner_sha256,original.install_owner_sha256);
  assert.equal(fs.readFileSync(unitFile,'utf8'),generated);
});
