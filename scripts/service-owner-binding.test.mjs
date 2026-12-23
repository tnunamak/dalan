import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import * as binding from '../src/service-home-binding.mjs';
import { AsStore } from '../src/as-store.mjs';
import { createAs } from '../src/as.mjs';
import { initAsFiles, PAIRING_CODE_ALPHABET, PAIRING_CODE_LENGTH, PAIRING_WINDOW_MAX_MINUTES } from '../src/as-files.mjs';
import { adminSocketPath } from '../src/admin-socket.mjs';
import { Vendor, CALLBACK } from './live-trial/fake-vendor.mjs';
import { Bridge, repo as REPO_ROOT } from './w6a-bridge-fixture.mjs';
import { spawn } from 'node:child_process';
import { fixtureListening } from '../src/test-support/port.mjs';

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

// ---- pairing on a MANAGED service: the real authorization server with managedOwner set, a real listener, an injected clock -----
async function managedAs(t) {
  const {root}=fixture(t), dir=path.join(root,'as'), clock={now:Date.now()};
  let as;
  const server=http.createServer(async(req,res)=>{
    if(!as.hostOk(req)){res.writeHead(421);res.end();return;}
    if(!(await as.handle(req,res))){res.writeHead(404);res.end();}
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const pub=`http://127.0.0.1:${server.address().port}`, resource=`${pub}/secret/mcp`, issuer=`${pub}/secret/oauth`;
  initAsFiles(dir,{publicUrl:pub,allowHttp:true});
  const open=()=>createAs({dir,resource,managedOwner:'fixture-owner',allowHttp:true,now:()=>clock.now,
    workerNames:()=>['dot','lark'],workerRepos:()=>['org/alpha'],log:()=>{}});
  as=open();
  t.after(async()=>{as.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));});
  const vendor=()=>{
    const v=new Vendor({resource});
    v.metadata={issuer,registration_endpoint:issuer+'/reg',authorization_endpoint:issuer+'/auth',token_endpoint:issuer+'/token'};
    return v;
  };
  // A registered client that waits at the interaction page with a pairing code.
  const pending=async()=>{
    const v=vendor(); assert.equal((await v.register()).status,201);
    const flow=await v.begin(); assert.ok(flow.code,`no code: ${flow.res.status}`);
    const view=as.ops.pending().pending.find(p=>p.code===flow.code);
    return {v,flow,code:flow.code,digest:view.plan_digest};
  };
  const count=(sql)=>as.store.db.prepare(sql).get().n;
  const granted=()=>({connections:count('SELECT count(*) n FROM connections'),
    grants:count("SELECT count(*) n FROM oidc WHERE model IN ('Grant','AccessToken','RefreshToken','AuthorizationCode')")});
  return {root,clock,pub,issuer,resource,vendor,pending,count,granted,get as(){return as;},restart(){as.close();as=open();}};
}
const NOTHING={connections:0,grants:0};
const refusedApproval=(rig,p,extra={},expected)=>assert.rejects(rig.as.ops.approve({code:p.code,worker:'dot',plan_digest:p.digest,...extra}),expected);

test('managed pairing: without an open window nothing registers, waits with a code, or gets a token',async t=>{
  const rig=await managedAs(t);
  assert.equal(rig.as.store.managedOwner,'fixture-owner');
  const v=rig.vendor();
  assert.equal((await v.register()).status,403);
  for(const spelling of ['/REG','/reg/']) assert.equal((await fetch(rig.issuer+spelling,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({redirect_uris:[CALLBACK]})})).status,403,spelling);
  // Even a client the owner added by hand gets no code while no window is open.
  v.client_id=rig.as.ops.addClient({redirectUri:CALLBACK}).client_id;
  const flow=await v.begin();
  assert.equal(flow.res.status,403); assert.equal(flow.code,undefined);
  assert.equal((await v.exchange('A'.repeat(43),'B'.repeat(43))).status,400);
  assert.deepEqual(rig.as.ops.pending().pending,[]);
  assert.equal(rig.count('SELECT count(*) n FROM pairings'),0);
  assert.equal(rig.count("SELECT count(*) n FROM oidc WHERE model='Interaction'"),0);
  assert.equal(rig.count("SELECT count(*) n FROM oidc WHERE model='Client'"),1);
  assert.deepEqual(rig.granted(),NOTHING);
  // A client registered in a window that the owner closed cannot start again, and its waiting code cannot be approved.
  rig.as.ops.start({worker:'dot',minutes:5});
  const earlier=await rig.pending();
  rig.as.ops.stop();
  assert.equal((await earlier.v.begin()).res.status,403);
  await refusedApproval(rig,earlier,{},/no open pairing window/);
  assert.deepEqual(rig.granted(),NOTHING);
});

test('managed pairing: the window ends at its deadline, also exactly at it and across a restart, and is never longer than the maximum',async t=>{
  const rig=await managedAs(t);
  for(const minutes of [PAIRING_WINDOW_MAX_MINUTES+1,60,1e9,Infinity,0,-1,1.5,'10']) {
    assert.throws(()=>rig.as.ops.start({worker:'dot',minutes}),undefined,String(minutes));
    assert.equal(rig.as.store.window(),null,String(minutes));
  }
  assert.throws(()=>rig.as.store.openWindow('dot',PAIRING_WINDOW_MAX_MINUTES+1),/pairing_window_too_long/);
  const opened=rig.clock.now;
  rig.as.ops.start({worker:'dot',minutes:PAIRING_WINDOW_MAX_MINUTES});
  const deadline=rig.as.store.window().expires_at;
  assert.equal(deadline-opened,PAIRING_WINDOW_MAX_MINUTES*60000);
  rig.clock.now=opened+60000;
  assert.throws(()=>rig.as.ops.start({worker:'dot',minutes:PAIRING_WINDOW_MAX_MINUTES}),/pairing_window_open/);
  rig.restart();
  assert.equal(rig.as.store.window().expires_at,deadline,'a restart moved the deadline');
  const waiting=await rig.pending();
  assert.ok(rig.as.store.pairingByCode(waiting.code).expires_at<=deadline,'a code outlives its window');
  rig.clock.now=deadline-1;
  assert.equal((await rig.vendor().register()).status,201,'the window closed before its deadline');
  rig.clock.now=deadline;
  const closed=async label=>{
    assert.equal(rig.as.store.window(),null,label);
    assert.equal((await rig.vendor().register()).status,403,label);
    assert.equal((await waiting.v.begin()).res.status,403,label);
    assert.equal((await waiting.v.finish(waiting.flow)).status,404,label);
    await refusedApproval(rig,waiting,{},/expired/);
    assert.deepEqual(rig.granted(),NOTHING,label);
  };
  await closed('at the deadline');
  rig.restart();
  await closed('after a restart at the deadline');
});

test('managed pairing: wrong, old, reused and changed approvals all fail, and the public side takes no guess',async t=>{
  const rig=await managedAs(t);
  assert.ok(PAIRING_CODE_LENGTH*Math.log2(PAIRING_CODE_ALPHABET.length)>=128);
  rig.as.ops.start({worker:'dot',minutes:10});
  const first=await rig.pending();
  // Guessing needs the owner socket; the public listener has no route that takes a code.
  const raw=first.code.replaceAll('-','');
  for(const url of [`${rig.issuer}/interaction/${raw}`,`${rig.pub}/connect/approve`,`${rig.issuer}/connect/approve`]) {
    assert.equal((await fetch(url)).status,404,url);
    assert.equal((await fetch(url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({code:first.code,worker:'dot',plan_digest:first.digest})})).status>=400,true,url);
  }
  for(let i=0;i<500;i++) {
    const guess=Array.from({length:PAIRING_CODE_LENGTH},(_,j)=>PAIRING_CODE_ALPHABET[(i*7+j*11+i%13*j)%32]).join('');
    await assert.rejects(rig.as.ops.approve({code:guess,worker:'dot',plan_digest:first.digest}),/unknown pairing code/);
  }
  await assert.rejects(rig.as.ops.approve({code:first.code,worker:'lark',plan_digest:first.digest}),/belongs to worker (?!lark)[a-z]+/);
  await refusedApproval(rig,first,{plan_digest:'0'.repeat(64)},{code:'pairing_plan_changed'});
  assert.equal(rig.as.store.pairingByCode(first.code).state,'pending');
  assert.deepEqual(rig.granted(),NOTHING);
  // An earlier window: the code stays dead in the next one.
  rig.as.ops.stop(); rig.as.ops.start({worker:'dot',minutes:10});
  await refusedApproval(rig,first,{},/unknown pairing code|pairing_plan_changed/);
  const stale=rig.as.store.pairingByCode(first.code);
  assert.equal(stale,undefined,'a new window keeps unapproved attempts of the old one');
  // A window replaced without that purge: the store still refuses the older generation.
  const kept=await rig.pending();
  rig.as.store.closeWindow(); rig.as.store.openWindow('dot',10);
  await refusedApproval(rig,kept,{},{code:'pairing_plan_changed'});
  // The generation is checked on its own too, not only through the digest.
  assert.throws(()=>rig.as.store.reserve(kept.code.replaceAll('-',''),{expected:'same',digestOf:()=>'same'}),{code:'pairing_plan_changed'});
  assert.deepEqual(rig.granted(),NOTHING);
  // One approval, once. A repeat returns the same connection and nothing new; other facts are refused.
  rig.as.ops.stop(); rig.as.ops.start({worker:'dot',minutes:10});
  const good=await rig.pending();
  const approved=await rig.as.ops.approve({code:good.code,worker:'dot',plan_digest:good.digest});
  const after=rig.granted();
  const again=await rig.as.ops.approve({code:good.code,worker:'dot',plan_digest:good.digest});
  assert.equal(again.connection_id,approved.connection_id); assert.equal(again.already_approved,true);
  await refusedApproval(rig,good,{plan_digest:'0'.repeat(64),replace:true},{code:'pairing_plan_changed'});
  await assert.rejects(rig.as.ops.approve({code:good.code,worker:'lark',plan_digest:good.digest}),{code:'pairing_plan_changed'});
  assert.deepEqual(rig.granted(),after);
  // The authorization code is used once too: a replay ends the whole connection.
  const callback=await good.v.finish(good.flow);
  const tokens=await good.v.exchange(callback.code,good.flow.pkce.verifier);
  assert.equal(tokens.status,200);
  await rig.as.verifyBearer('Bearer '+tokens.body.access_token);
  assert.equal((await good.v.exchange(callback.code,good.flow.pkce.verifier)).status,400);
  await assert.rejects(rig.as.verifyBearer('Bearer '+tokens.body.access_token));
  // An earlier worker generation: a revocation makes the waiting code stale although its window is still open.
  rig.as.ops.stop(); rig.as.ops.start({worker:'dot',minutes:10});
  const linked=await rig.pending();
  await rig.as.ops.approve({code:linked.code,worker:'dot',plan_digest:linked.digest,replace:true});
  const waiting=await rig.pending();
  rig.as.ops.revoke({worker:'dot'});
  await refusedApproval(rig,waiting,{replace:true},{code:'pairing_plan_changed'});
  assert.equal(rig.as.store.activeConnection('dot'),undefined);
});

test('managed pairing: one window takes five registrations and five waiting attempts',async t=>{
  const rig=await managedAs(t);
  rig.as.ops.start({worker:'dot',minutes:10});
  const statuses=[];
  for(let i=0;i<30;i++) statuses.push((await rig.vendor().register()).status);
  assert.deepEqual([statuses.filter(s=>s===201).length,statuses.filter(s=>s===429).length],[5,25]);
  const v=rig.vendor(); v.client_id=rig.as.ops.addClient({redirectUri:CALLBACK}).client_id;
  const codes=[];
  for(let i=0;i<8;i++) { const flow=await v.begin(); codes.push(flow.code??flow.res.status); }
  assert.equal(codes.filter(code=>typeof code==='string').length,5);
  assert.equal(codes.at(-1),503);
  assert.equal(rig.as.ops.pending().pending.length,5);
});

// A real service process over a managed home: the install receipt and operator key decide that it is managed.
// The preload is the repository's own test capability; it lets the fixture bridge listen on plain HTTP under a bare `node --test` too.
class FixtureBridge extends Bridge {
  get env() {
    const env=super.env, preload=path.join(REPO_ROOT,'src/test-support/fixture-consumer-preload.mjs');
    return {...env,NODE_OPTIONS:[env.NODE_OPTIONS,`--import "${preload}"`].filter(Boolean).join(' ')};
  }
}
test('managed service process: a start and a restart open no window, only the owner key on the local socket opens or approves, and a waiting client reads nothing',async t=>{
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'dalan-managed-pair-')));
  const bridge=new FixtureBridge(root,{lark:{}});
  t.after(async()=>{await bridge.stop();fs.rmSync(root,{recursive:true,force:true});});
  fs.mkdirSync(bridge.config,{recursive:true,mode:0o700});
  const operator='c'.repeat(64);
  fs.writeFileSync(path.join(bridge.config,'operator.key'),operator+'\n',{mode:0o600});
  fs.writeFileSync(path.join(bridge.config,'service-install.json'),JSON.stringify(pinned({home:bridge.home,config:bridge.config},operator,
    {schema_version:1,home:bridge.home,unit:'fixture'})),{mode:0o600});
  await bridge.start();
  assert.ok(fs.existsSync(path.join(bridge.data,'service-owner-binding')),'the process did not bind as a managed service');
  const socket=adminSocketPath(bridge.data);
  // The owner's local socket, with exactly the headers given.
  const admin=(route,method,payload,key=operator)=>new Promise((resolve,reject)=>{
    const req=http.request({socketPath:socket,path:route,method,headers:{'content-type':'application/json',...(key===null?{}:{'x-operator-key':key})}},res=>{
      let text=''; res.on('data',chunk=>{text+=chunk;});
      res.on('end',()=>res.statusCode===200?resolve(JSON.parse(text)):reject(new Error(`${res.statusCode} ${text}`)));
    });
    req.on('error',reject); req.end(payload?JSON.stringify(payload):undefined);
  });
  const windowNow=async()=>(await admin('/connect/pending','GET')).window;
  // Reading the pending list also needs the key.
  const keyless=()=>assert.rejects(admin('/connect/pending','GET',undefined,null),/invalid operator key/);
  const restart=async()=>{
    await bridge.stop();
    bridge.child=spawn(process.execPath,['src/server.mjs'],{cwd:REPO_ROOT,env:bridge.env,stdio:['ignore','pipe','pipe']});
    bridge.child.stderr.on('data',()=>{});
    await fixtureListening(bridge.child,{port:bridge.port,timeout:20000});
  };
  const vendor=new Vendor(bridge);
  assert.equal(await windowNow(),null);
  assert.equal((await vendor.register()).status,403);
  await restart();
  assert.equal(await windowNow(),null,'a restart opened a window');
  assert.equal((await vendor.register()).status,403);
  // The public listener has none of these routes, whatever key is sent.
  const secretPrefix=new URL(bridge.resource).pathname.replace(/\/mcp$/,'');
  for(const prefix of ['',secretPrefix,secretPrefix+'/oauth']) for(const route of ['/connect/start','/connect/approve','/connect/pending','/connect/allow-callback','/connect/add-client']) {
    const res=await fetch(bridge.pub+prefix+route,{method:route==='/connect/pending'?'GET':'POST',headers:{'x-operator-key':operator,'content-type':'application/json'},
      ...(route==='/connect/pending'?{}:{body:JSON.stringify({worker:'lark'})})});
    assert.equal(res.status,404,prefix+route);
  }
  assert.equal(await windowNow(),null);
  // The local socket alone is not enough: the owner key is required.
  await keyless();
  for(const key of [null,'d'.repeat(64)]) {
    await assert.rejects(admin('/connect/start','POST',{worker:'lark'},key),/invalid operator key/);
    await assert.rejects(admin('/connect/approve','POST',{worker:'lark',code:'A'.repeat(26),plan_digest:'0'.repeat(64)},key),/invalid operator key/);
  }
  assert.equal(await windowNow(),null);
  // A job is queued for the worker before anyone is connected to it.
  const job={schema_version:1,request_id:'req_managed_pairing_wait',brief:'private brief for the paired worker only',inputs:[],expected_output:'report',execution_scope:'read-only'};
  const submitted=bridge.cli(['submit','--stdin','--json','--worker','lark','--consumer','owner-digest'],JSON.stringify(job));
  assert.equal(submitted.code,0,submitted.stderr+submitted.stdout);
  await admin('/connect/start','POST',{worker:'lark',minutes:10});
  const deadline=(await windowNow()).expires_at;
  assert.equal((await vendor.register()).status,201);
  const flow=await vendor.begin();
  assert.ok(flow.code);
  // Waiting for approval: no callback, no token, no tool, no queue.
  const still=await vendor.finish(flow);
  assert.deepEqual([still.stage,still.status],['interaction',200]);
  for(const guess of [flow.code.replaceAll('-',''),flow.uid,flow.pkce.verifier]) {
    assert.equal((await vendor.exchange(guess,flow.pkce.verifier)).status,400);
    for(const [method,params] of [['tools/list',{}],['tools/call',{name:'list_pending',arguments:{}}],['tools/call',{name:'claim',arguments:{request_id:job.request_id}}]]) {
      const res=await fetch(bridge.resource,{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+guess},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})});
      assert.equal(res.status,401,method);
      assert.doesNotMatch(await res.text(),/private brief|req_managed_pairing_wait/);
    }
  }
  assert.equal(bridge.sql('SELECT status FROM assignments WHERE request_id=?',job.request_id)[0].status,'queued');
  // A restart keeps the open window and its deadline; it does not extend or reopen it.
  await restart();
  assert.equal((await windowNow()).expires_at,deadline);
  // After the owner approves the matching code, the same client reads the queue: the refusals above were about approval.
  const shown=(await admin('/connect/pending','GET')).pending.find(p=>p.code===flow.code);
  await admin('/connect/approve','POST',{worker:'lark',code:flow.code,plan_digest:shown.plan_digest});
  const callback=await vendor.finish(flow);
  const tokens=await vendor.exchange(callback.code,flow.pkce.verifier);
  assert.equal(tokens.status,200,JSON.stringify(tokens.body));
  assert.match((await bridge.tool(tokens.body.access_token,'list_pending')).text,/req_managed_pairing_wait/);
  await admin('/connect/stop','POST',{});
  await restart();
  assert.equal(await windowNow(),null,'a restart reopened a closed window');
});

test('only named owner commands can open a pairing window; no service install, update or start code does',()=>{
  // src/test-support serves tests and is not in the package (package.json "files"), so nothing there is an owner command.
  const files=fs.readdirSync(path.join(REPO_ROOT,'src'),{recursive:true}).filter(f=>f.endsWith('.mjs')&&!f.endsWith('.test.mjs')&&!f.startsWith('test-support'+path.sep));
  const opens=/\/connect\/start|'connect',\s*'start'|ops\.start\(|openWindow\(/;
  assert.deepEqual(files.filter(f=>opens.test(fs.readFileSync(path.join(REPO_ROOT,'src',f),'utf8'))).sort(),
    // as/as-store/server implement it; connect-cli is `connect start`; auth-check is `doctor --auth`; try* are trials.
    ['as-store.mjs','as.mjs','auth-check.mjs','connect-cli.mjs','server.mjs','try-hosted.mjs','try.mjs']);
});
