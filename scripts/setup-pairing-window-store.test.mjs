import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {AsStore} from '../src/as-store.mjs';
import {setupPairingReadback} from '../src/service-setup-pairing.mjs';

test('setup start and approval survive lost replies by exact nonsecret reference', async t=>{
  const home=mkdtempSync(join(tmpdir(),'dalan-setup-pairing-'));
  const file=join(home,'auth-fixture.sqlite');
  const clock={now:1_800_000_000_000};
  let store=new AsStore(file,{now:()=>clock.now});
  t.after(()=>{store.db.close();rmSync(home,{recursive:true,force:true});});
  const reopen=()=>{store.db.close();store=new AsStore(file,{now:()=>clock.now});};
  const target={bridge:'fixture-bridge',worker:'fixture-worker',setup_id:'fixture-setup'};
  const request=async (method,path,body)=>{
    if(method==='POST') {
      assert.equal(path,'/connect/start');
      assert.deepEqual(Object.keys(body).sort(),['setup_id','worker']);
      return store.openWindow(body.worker,10,body.setup_id);
    }
    const query=new URL(path,'http://fixture.invalid').searchParams; // parse only; never opens a socket
    return store.setupWindowReceipt(query.get('setup_id'),query.get('worker'));
  };
  const api=setupPairingReadback(request,target);
  assert.equal((await api.readPairingStart(target)).status,'absent');
  const started=await api.beginPairing(target);
  reopen();
  assert.deepEqual(await api.beginPairing(target),started);
  assert.deepEqual(await api.readPairingStart(target),started);
  assert.throws(()=>store.openWindow(target.worker,9,target.setup_id),/intent changed/);
  assert.throws(()=>store.openWindow('other-worker',10,target.setup_id),/worker does not match/);
  assert.throws(()=>store.openWindow(target.worker,10,'other-setup'),/already open/);
  const win=store.window(), client='fixture-client-id', grant='fixture-grant-id';
  const callback='https://fixture.invalid/callback', setup={setup_id:target.setup_id,pairing_ref:started.pairing_ref};
  store.admission.run(win.generation,()=>store.upsert('Client',client,{client_id:client}));
  store.upsert('Grant',grant,{clientId:client},3600);
  const pairing=store.pairingFor('fixture-auth-interaction',{client_id:client,client_name:'fixture',
    redirect_uri:callback,resource:'https://fixture.invalid/resource',scopes:'openid',
    interaction_expires_at:clock.now+300_000},win);
  const readTarget={...target,pairing_ref:setup.pairing_ref};
  assert.equal((await api.readPairing(readTarget)).status,'sign_in_observed');
  const plan={expected:'fixture-plan',digestOf:()=> 'fixture-plan'};
  assert.equal(store.reserve(pairing.code,plan),true);
  assert.throws(()=>store.commitApproval({code:pairing.code,worker:target.worker,grantId:grant,snapshot:pairing,replace:false,plan,
    setup:{...setup,pairing_ref:'other-ref'}}),/does not match/);
  assert.equal(store.activeConnection(target.worker),undefined);
  store.db.exec(`CREATE TRIGGER fixture_receipt_cut BEFORE UPDATE OF connection_id ON setup_pairing_windows
    BEGIN SELECT RAISE(ABORT,'fixture receipt cut'); END;`);
  assert.throws(()=>store.commitApproval({code:pairing.code,worker:target.worker,grantId:grant,snapshot:pairing,replace:false,plan,setup}),/fixture receipt cut/);
  assert.equal(store.activeConnection(target.worker),undefined);
  assert.equal((await api.readPairing(readTarget)).status,'sign_in_observed');
  store.db.exec('DROP TRIGGER fixture_receipt_cut');
  const approved=store.commitApproval({code:pairing.code,worker:target.worker,grantId:grant,snapshot:pairing,replace:false,plan,setup});
  reopen();
  const observed=await api.readPairing(readTarget);
  assert.equal(observed.status,'confirmed');
  assert.equal(observed.owner_approved,true);
  assert.equal(observed.connection_id,approved.connection_id);
  assert.deepEqual(store.assertSetupPairing(setup,store.pairingByCode(pairing.code)).connection_id,approved.connection_id);
  assert.doesNotMatch(JSON.stringify(store.db.prepare('SELECT * FROM setup_pairing_windows').get()),new RegExp(pairing.code));
  store.revokeGrant(grant,'fixture_revoked');
  assert.equal((await api.readPairing(readTarget)).status,'revoked');
  store.closeWindow();
  assert.equal(store.openWindow(target.worker,10,target.setup_id).status,'revoked');
});

test('CLI pairing adapter reopens the exact fixture window and does not approve on its own', async t=>{
  const {firstJobSetupMain}=await import('../src/service-setup-cli.mjs');
  const home=mkdtempSync(join(tmpdir(),'dalan-setup-cli-pairing-')), file=join(home,'local-fixture.sqlite');
  const clock=()=>1_800_000_000_000;
  const fixture={bridge:'fixture-bridge',worker:'fixture-worker'};
  let store=new AsStore(file,{now:clock});
  t.after(()=>{store.db.close();rmSync(home,{recursive:true,force:true});});
  let writes=0;
  const openAdapters=async()=>({...fixture,home,
    api:{
      readRoute:()=>({...fixture,status:'approved'}),
      readInstall:({setup_id})=>({...fixture,setup_id,status:'ready',route_approved:true,install_receipt:'fixture-install'}),
    },
    pairingRequest:async(method,path,body)=>{
      if(method==='POST'){
        assert.equal(path,'/connect/start');writes++;
        return store.openWindow(body.worker,10,body.setup_id);
      }
      const q=new URL(path,'http://fixture.invalid').searchParams; // never fetched
      return {...store.setupWindowReceipt(q.get('setup_id'),q.get('worker')),code:'fixture-extra-field-never-displayed'};
    },
  });
  const argv=['--worker',fixture.worker,'--first-job','--home',home,'--json'];
  const lines=[], out=text=>lines.push(text);
  assert.equal((await firstJobSetupMain(argv,{out})).blocker,'setup_adapter_unavailable');
  const first=await firstJobSetupMain(argv,{openAdapters,out,options:{id:()=> 'fixture-setup'}});
  assert.equal(first.blocker,'pairing_not_confirmed');
  assert.equal(writes,1);
  store.db.close();store=new AsStore(file,{now:clock});
  const resumed=await firstJobSetupMain(argv,{openAdapters,out});
  assert.deepEqual(resumed,first);
  assert.equal(writes,1);
  assert.doesNotMatch(lines.join('\n'),/fixture-extra-field|http:/);
});
