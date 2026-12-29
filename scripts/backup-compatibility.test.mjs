import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {Store,SUPPORTED_SCHEMA_VERSION} from '../src/store.mjs';
import {createToolRegistry} from '../src/tool-registry.mjs';
import {backupDatabase,restoreDatabase} from '../src/db-backup.mjs';
import {createSavedTools} from '../src/saved-tools.mjs';
import {recoveryConfigGeneration} from '../src/service-recovery-custody.mjs';
import * as ack from '../src/ack-ledger.mjs';
import {updateService} from '../src/service-update.mjs';

const tmp=t=>{const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'backup-compat-')));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return dir;};
const write=(file,value)=>fs.writeFileSync(file,JSON.stringify(value),{mode:0o600});
const hash=value=>createHash('sha256').update(value).digest('hex');

test('a backup binds saved tool bytes and stays usable after the last tool is removed',t=>{
  const dir=tmp(t), file=path.join(dir,'bridge.db'), configRoot=path.join(dir,'.config/dalan'), witnessRoot=path.join(dir,'witness');
  fs.mkdirSync(configRoot,{recursive:true,mode:0o700});
  new Store(file).db.close();
  const tools=createSavedTools({configDir:configRoot}), proof=version=>recoveryConfigGeneration(configRoot,'fixture',{version});
  const backup=name=>backupDatabase(file,{configRoot,witnessRoot,out:path.join(dir,name)});
  const preview=copy=>restoreDatabase(file,copy.path,{configRoot,witnessRoot,supported:SUPPORTED_SCHEMA_VERSION}).witness;
  const empty=proof(), original=backup('before.bak');
  tools.save({name:'example',class:'write',description:'one'});
  const saved=backup('saved.bak'), tool=path.join(tools.dir,'example.json'), bytes=fs.readFileSync(tool);
  assert.equal(saved.warnings,undefined);
  assert.equal(preview(saved).ok,true);
  assert.equal(proof(3),null,'the historical rule does not cover nested tools');
  fs.writeFileSync(tool,bytes.toString().replace('one','two'));
  assert.equal(preview(saved).code,'restore_config_unverified');
  fs.writeFileSync(tool,bytes);
  assert.equal(preview(saved).ok,true,'the original bytes are enough');
  tools.unsave('example');
  assert.equal(proof(),empty);
  assert.equal(preview(original).ok,true);
  assert.equal(preview(saved).code,'restore_config_unverified');
  assert.equal(preview(backup('after.bak')).ok,true);
  for(const unknown of [path.join(tools.dir,'nested'),path.join(tools.dir,'../unknown')]) {
    fs.mkdirSync(unknown,{mode:0o700});
    assert.equal(proof(),null);
    fs.rmdirSync(unknown);
  }
  fs.symlinkSync(original.path,tool);
  assert.equal(proof(),null);
  fs.unlinkSync(tool);
  write(path.join(tools.dir,'hosts.yml'),{});
  assert.equal(proof(),null);
});

test('restoring one snapshot keeps exact external identities and holds unknown notices without sending',t=>{
  const dir=tmp(t), file=path.join(dir,'bridge.db'), witnessRoot=path.join(dir,'witness'), ackPath=path.join(dir,'delivery-acks.db');
  const store=new Store(file,{settlement:{intervalMs:0}});
  const req='fixture_backup_request', accepted='fixture_accepted', unknown='fixture_unknown', binding='fixture-exact-destination';
  const now='2026-12-18T00:00:00.000Z';
  const artifact=path.join(dir,'sealed-fixture.bin'), artifactBytes=Buffer.from('fixture sealed artifact');
  fs.writeFileSync(artifact,artifactBytes,{mode:0o600});
  const ownerReceipt=path.join(dir,'request-owner.json');write(ownerReceipt,{receipt_id:'fixture_owner_receipt'});
  store.submit({schema_version:1,request_id:req,brief:'fixture',inputs:[],expected_output:'proof',execution_scope:'read-only'},
    {mode:'none'},null,'fixture-owner');
  const registry=createToolRegistry({store,handlers:{fixture:{run:async()=>null}}});
  registry.register({name:'fixture_tool',description:'fixture grant',class:'read',inputSchema:{type:'object',properties:{}},handler:{kind:'fixture'}});
  registry.grant('fixture_tool','dot');
  store.db.prepare("INSERT INTO reports(request_id,claim_id,outcome,summary,result,receipt_id,created_at) VALUES (?,?,'completed','fixture','fixture',?,?)")
    .run(req,'fixture_claim','fixture_result_receipt',now);
  store.db.prepare("INSERT INTO artifacts(id,request_id,claim_id,kind,path,size,sha256,sealed,created_at) VALUES (?,?,?,?,?,?,?,1,?)")
    .run('fixture_artifact',req,'fixture_claim','report',artifact,artifactBytes.length,hash(artifactBytes),now);
  const notice=store.db.prepare("INSERT INTO notifications(id,kind,request_id,body,state,created_at) VALUES (?,'event',?,?,'uncertain',?)");
  notice.run(accepted,req,'before receipt loss',now);
  notice.run(unknown,req,'no acceptance proof',now);
  const beforeGrants=store.db.prepare('SELECT * FROM tool_grants').all();
  store.db.close();
  const config=path.join(dir,'config');fs.mkdirSync(config,{mode:0o700});
  const issuer=path.join(config,'as-jwks.json');write(issuer,{signing_kid:'fixture-existing-generation'});
  const keyFile=path.join(file+'.secrets','storage.key');
  const external=[issuer,keyFile,ownerReceipt,artifact];
  const saved=backupDatabase(file,{out:path.join(dir,'copy.bak'),witnessRoot}).path;
  const ledger=new ack.AckLedger(ackPath);
  ledger.record(ledger.key(accepted,'accepted body',binding),now);
  ledger.close();
  const bytes=Object.fromEntries([...external,ackPath].map(file=>[file,hash(fs.readFileSync(file))]));
  const result=restoreDatabase(file,saved,{supported:SUPPORTED_SCHEMA_VERSION,apply:true,witnessRoot});
  assert.equal(result.applied,true);
  for(const [file,wanted] of Object.entries(bytes))assert.equal(hash(fs.readFileSync(file)),wanted);
  const read=new DatabaseSync(file,{readOnly:true});
  try {
    assert.equal(read.prepare('SELECT receipt_id FROM reports WHERE request_id=?').get(req).receipt_id,'fixture_result_receipt');
    assert.equal(read.prepare('SELECT sha256 FROM artifacts WHERE request_id=?').get(req).sha256,hash(artifactBytes));
    assert.deepEqual(read.prepare('SELECT * FROM tool_grants').all(),beforeGrants);
    const after=new ack.AckLedger(ackPath);
    try {
      for(const row of read.prepare('SELECT * FROM notifications WHERE request_id=? ORDER BY id').all(req)){
        assert.equal(row.state,'uncertain');
        const current=after.key(row.id,row.body,binding);
        assert.equal(ack.observeDeliveryAcceptance(after,current,{reconciling:true}),row.id===accepted?'accepted':'hold');
        assert.equal(ack.observeDeliveryAcceptance(after,current,{reconciling:false}),row.id===accepted?'accepted':'send');
      }
      assert.equal(ack.observeDeliveryAcceptance(after,after.key(accepted,'body','distinct-binding'),{reconciling:true}),'hold');
    } finally { after.close(); }
  } finally { read.close(); }
});

test('a two-version update refuses config, issuer or Store incompatibility before the cutover journal',async t=>{
  for(const reason of ['config','issuer','store',null]) {
    const home=tmp(t), config=path.join(home,'.config/dot-bridge'), old=path.join(home,'old');
    const candidate=path.join(home,'versions','1.0.1','node_modules/@tnunamak/dalan');
    for(const dir of [config,old,candidate])fs.mkdirSync(dir,{recursive:true});
    for(const [dir,version] of [[old,'1.0.0'],[candidate,'1.0.1']])write(path.join(dir,'package.json'),{name:'@tnunamak/dalan',version});
    fs.symlinkSync(old,path.join(home,'current'));
    const receiptFile=path.join(config,'service-install.json'),unitDir=path.join(home,'systemd');
    fs.mkdirSync(unitDir);
    fs.writeFileSync(path.join(unitDir,'dalan-fixture.service'),`[Service]\nWorkingDirectory=${old}\nExecStart=/fixture/node ${old}/src/server.mjs\n`,{mode:0o600});
    write(receiptFile,{schema_version:1,home,repo:old,version:'1.0.0',unit:'dalan-fixture',unit_dir:unitDir,platform:'linux',node:process.execPath});
    write(path.join(config,'workers.json'),{workers:{w:{}}});
    // r091-v3-w6-restore-recovery: a managed update that would change the Store schema is refused before anything starts, so this
    // update keeps the schema of the live Store (a real one on disk) and the candidate must report exactly that schema.
    const dataDir=path.join(home,'.local/share/dot-bridge');
    fs.mkdirSync(dataDir,{recursive:true,mode:0o700});
    new Store(path.join(dataDir,'bridge.db'),{allowDefaultHomeMigration:true}).db.close();
    const bytes=fs.readFileSync(receiptFile);
    const issuerFile=path.join(config,'as-jwks.json');
    write(issuerFile,{signing_kid:'fixture-issuer'});
    const issuerBytes=fs.readFileSync(issuerFile);
    const catalogs={w:[]};
    const common={update_protocol:1,catalogs,enable_workspace:false,enable_t3:false};
    let oldReads=0,started=false;
    const actions=[];
    const noSend=async(_receipt,action)=>{actions.push(action);if(reason)throw new Error('compatibility check reached cutover');if(action==='restart')started=true;};
    const seams={
      latestRelease:async()=>({name:'@tnunamak/dalan',version:'1.0.1',dist:{integrity:'sha512-fixture'}}),
      installRelease:async()=>candidate,observeHomeStorage:()=>({class:'local'}),
      probeService:async()=>({...common,version:started?'1.0.1':'1.0.0',schema_version:SUPPORTED_SCHEMA_VERSION,
        issuer_generation:++oldReads>1&&reason==='issuer'?'changed-issuer':'fixture-issuer'}),
      probeCandidate:async()=>({...common,version:'1.0.1',schema_version:reason==='store'?SUPPORTED_SCHEMA_VERSION+1:SUPPORTED_SCHEMA_VERSION,issuer_generation:'scratch-issuer',enable_workspace:reason==='config'}),
      rehearseMigration:async()=>({schema_from:SUPPORTED_SCHEMA_VERSION,schema_to:SUPPORTED_SCHEMA_VERSION,ok:true}),
      controlService:noSend,sealServiceRestart:noSend
    };
    if(!reason) {
      const done=await updateService({home},seams);
      assert.equal(done.outcome,'updated');
      assert.equal(fs.realpathSync(path.join(home,'current')),candidate);
      assert.deepEqual(actions,['stop','daemon-reload','restart']);
      assert.deepEqual(fs.readFileSync(issuerFile),issuerBytes);
      continue;
    }
    await assert.rejects(updateService({home},seams),e=>e.code==='update_incompatible'&&e.reason===reason);
    assert.deepEqual(actions,[]);
    assert.deepEqual(fs.readFileSync(issuerFile),issuerBytes);
    assert.equal(fs.existsSync(path.join(home,'update-transaction.json')),false);
    assert.equal(fs.existsSync(path.join(config,'service-catalog.json')),false);
    assert.equal(fs.realpathSync(path.join(home,'current')),old);
    assert.deepEqual(fs.readFileSync(receiptFile),bytes);
    const result=JSON.parse(fs.readFileSync(path.join(home,'update-result.json')));
    assert.equal(result.outcome,'update_incompatible');
    assert.equal(result.compatibility_reason,reason);
  }
});
