import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { adminSocketPath } from '../src/admin-socket.mjs';
import { initAsFiles } from '../src/as-files.mjs';
import { DatabaseSync } from 'node:sqlite';
import { buildDoctorLayers, formatDoctorLayers } from '../src/doctor-layers.mjs';
import { listCopies, schemaRefusalFix } from '../src/db-backup.mjs';
import { sealFile, snapshotKey } from '../src/upgrade-snapshot.mjs';
import { randomBytes } from 'node:crypto';
import { historyState, homeIdOf, writeWitness } from '../src/restore-witness.mjs';

const cli=fileURLToPath(new URL('../bin/dalan.mjs',import.meta.url));
const sqliteGuard=new URL('./lib/sqlite-open-guard.mjs',import.meta.url).href;
const tripwire='data:text/javascript,'+encodeURIComponent(`
  import fs from 'node:fs';
  import { guardSqliteOpens } from ${JSON.stringify(sqliteGuard)};
  guardSqliteOpens(file=>{
    if(String(file).endsWith('/bridge.db')) {
      fs.writeFileSync(process.env.DOCTOR_DB_OPENED,'attempted');
      throw Error('plain doctor tried to open Store');
    }
  });
`);
const args=['--import',tripwire,cli,'doctor','--json'], plainArgs=['--import',tripwire,cli,'doctor','--all'];
function fixture(t) {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'d-doc-'));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const config=path.join(home,'.config/dalan'), data=path.join(home,'.local/share/dalan');
  for(const dir of [config,data])fs.mkdirSync(dir,{recursive:true,mode:0o700});
  fs.writeFileSync(path.join(config,'workers.json'),JSON.stringify({workers:{fixture:{repos:[]}}}),{mode:0o600});
  const db=path.join(data,'bridge.db'), opened=path.join(home,'opened');
  fs.writeFileSync(db,'not a database; fixture probe',{mode:0o600});
  // A healthy fixture snapshot answers at once; a generous doctor budget keeps a loaded runner from reading it as a hang.
  return {home,config,data,db,opened,env:{HOME:home,DALAN_HOME:home,DOCTOR_DB_OPENED:opened,DALAN_MIN_FREE_BYTES:'1',DALAN_DOCTOR_SNAPSHOT_TIMEOUT_MS:'30000'}};
}
const getLayer=(out,name)=>out.layers.find(row=>row.name===name);
function runAsync(env,argv=args) {
  return new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,argv,{env,stdio:['ignore','pipe','pipe']});
    let stdout='',stderr='';
    // Only a guard against a hung doctor: node startup, the CLI's imports and the snapshot budget all have to fit in it.
    const deadline=setTimeout(()=>child.kill('SIGKILL'),60000);
    child.stdout.setEncoding('utf8').on('data',part=>stdout+=part);
    child.stderr.setEncoding('utf8').on('data',part=>stderr+=part);
    child.once('error',error=>{clearTimeout(deadline);reject(error);});
    child.once('close',(code,signal)=>{clearTimeout(deadline);if(signal)reject(new Error(`doctor was killed by ${signal}: ${stderr}`));else resolve({code,stdout,stderr});});
  });
}

test('DoctorWritesStore: plain doctor offline reports unknown service facts without opening or creating Store',t=>{
  const f=fixture(t);
  const out=spawnSync(process.execPath,args,{env:f.env,encoding:'utf8',timeout:60000});
  assert.equal(out.status,0,out.stderr);
  assert.equal(fs.existsSync(f.opened),false,'neither a working nor failed SQLite open is allowed');
  assert.equal(fs.readFileSync(f.db,'utf8'),'not a database; fixture probe');
  const report=JSON.parse(out.stdout);
  assert.equal(report.snapshot_schema_version,null);
  assert.deepEqual(report.owner_attention,{channel:'unknown',state:'unknown',reason:'service_not_running',items:null},'P2-1/P2-2: nothing observed is unknown, not unresolved or an empty list');
  assert.equal(getLayer(report,'w2_readiness').facts.workers,null,'P2-2: no snapshot means workers are null, not []');
  assert.equal(report.first_blocking,'home_platform_service');
  assert.equal(getLayer(report,'home_platform_service').facts.port_bound,null);
  assert.equal(getLayer(report,'w2_readiness').status,'unknown');
  fs.rmSync(f.db);
  const empty=spawnSync(process.execPath,args,{env:f.env,encoding:'utf8',timeout:5000});
  assert.equal(empty.status,0,empty.stderr);
  assert.equal(fs.existsSync(f.opened),false,'no SQLite open even when there is no Store');
  assert.equal(fs.existsSync(f.db),false,'doctor did not initialize a Store');
});

test('plain doctor reads a bounded operator snapshot; rejects stale versioned state',async t=>{
  const f=fixture(t);
  const operator='doctor-fixture-operator', received=[];
  fs.writeFileSync(path.join(f.config,'operator.key'),operator+'\n',{mode:0o600});
  let age=0;
  const srv=http.createServer((req,res)=>{
    received.push([req.method,req.url,req.headers['x-operator-key']]);
    res.setHeader('Content-Type','application/json');
    res.end(JSON.stringify({schema_version:1,captured_at_ms:Date.now()-age,resource_origin:'https://doctor.invalid',
      owner_attention:{channel:'none',state:'unresolved',reason:'no_owner_thread',items:[{condition:'not-for-doctor'}]},
      workers:[{name:'fixture',last_activity_age_ms:12345,subject:'not-for-doctor'}],port_bound:true,update_restore_marker:false}));
  });
  const socket=adminSocketPath(f.data);
  fs.mkdirSync(path.dirname(socket),{recursive:true,mode:0o700});
  await new Promise((resolve,reject)=>{srv.once('error',reject);srv.listen(socket,resolve);});
  try {
    const live=await runAsync(f.env);
    assert.equal(live.code,0,live.stderr);
    assert.deepEqual(received,[['GET','/doctor/snapshot',operator]],'plain doctor reads only the authenticated snapshot');
    const report=JSON.parse(live.stdout);
    assert.equal(report.snapshot_schema_version,1);
    assert.equal(getLayer(report,'home_platform_service').status,'observed');
    assert.equal(getLayer(report,'origin_identity_role').status,'observed','origin is observed when the snapshot names it');
    assert.equal(getLayer(report,'w2_readiness').status,'observed');
    assert.equal(report.owner_attention.state,'unresolved','an observed snapshot may report unresolved');
    assert.equal(report.owner_attention.items,null);
    assert.equal(getLayer(report,'origin_identity_role').facts.resource_origin,'https://doctor.invalid');
    assert.deepEqual(getLayer(report,'w2_readiness').facts.workers,[{name:'fixture',last_activity_age_ms:12345}]);
    assert.doesNotMatch(live.stdout,/not-for-doctor|doctor-fixture-operator/);
    age=60000;
    const stale=await runAsync(f.env);
    assert.equal(stale.code,0,stale.stderr);
    const fallback=JSON.parse(stale.stdout);
    assert.equal(fallback.snapshot_schema_version,null);
    assert.equal(getLayer(fallback,'w2_readiness').facts.reason,'snapshot_stale_or_unsupported');
    assert.equal(fs.existsSync(f.opened),false);
  } finally { await new Promise(resolve=>srv.close(resolve)); }
});

test('doctor states that the T3 stop fence is check-then-send and automatic T3 continuation stays held',t=>{
  const f=fixture(t);
  const plain=spawnSync(process.execPath,['--import',tripwire,cli,'doctor','--all'],{env:f.env,encoding:'utf8',timeout:60000});
  assert.equal(plain.status,0,plain.stderr);
  const line='T3 stop fence: a check, then a send, not atomic; a stopped then resumed T3 parent can look eligible, so automatic T3 continuation stays held.';
  assert.equal(plain.stdout.split('\n').filter(row=>row===line).length,1);
  const json=JSON.parse(spawnSync(process.execPath,args,{env:f.env,encoding:'utf8',timeout:60000}).stdout);
  assert.equal(json.t3.stop_fence,line);
});

// One snapshot server with a per-call reply or refusal; returns the plain and JSON reports for the same state.
async function withSnapshot(t,reply,run) {
  const f=fixture(t);
  fs.writeFileSync(path.join(f.config,'operator.key'),'doctor-fixture-operator\n',{mode:0o600});
  const srv=http.createServer((req,res)=>{
    res.setHeader('Content-Type','application/json');
    if(typeof reply==='function'){const r=reply(req);if(r.hang)return;res.statusCode=r.status??200;return res.end(JSON.stringify(r.body));}
    res.end(JSON.stringify(reply));
  });
  const socket=adminSocketPath(f.data);
  fs.mkdirSync(path.dirname(socket),{recursive:true,mode:0o700});
  await new Promise((resolve,reject)=>{srv.once('error',reject);srv.listen(socket,resolve);});
  try { return await run(f); } finally { srv.closeAllConnections(); await new Promise(resolve=>srv.close(resolve)); }
}
const goodSnapshot=(extra={})=>({schema_version:1,captured_at_ms:Date.now(),resource_origin:'https://doctor.invalid',
  owner_attention:{channel:'t3',state:'ready',reason:null},workers:[{name:'fixture',last_activity_age_ms:5}],port_bound:true,update_restore_marker:false,...extra});

test('P2-1: a valid snapshot without owner_attention reports unknown/not_reported',async t=>{
  await withSnapshot(t,goodSnapshot({owner_attention:undefined}),async f=>{
    const report=JSON.parse((await runAsync(f.env)).stdout);
    assert.deepEqual(report.owner_attention,{channel:'unknown',state:'unknown',reason:'not_reported',items:null});
    const text=(await runAsync(f.env,plainArgs)).stdout;
    assert.match(text,/Owner alerts: unknown \(not observed: the service snapshot did not report alert state\)/);
  });
});

test('P2-3: observed faults block their layer; first_blocking follows v3 order; plain text prints layers',async t=>{
  const cases=[
    ['unresolved restore marker',goodSnapshot({update_restore_marker:true}),{},'unresolved_restore'],
    ['port not bound',goodSnapshot({port_bound:false}),{},'port_not_bound'],
    ['disk below the floor',goodSnapshot(),{DALAN_MIN_FREE_BYTES:String(2**50)},'disk_low'],
  ];
  for(const [label,snapshot,envExtra,id] of cases) {
    await withSnapshot(t,snapshot,async f=>{
      const env={...f.env,...envExtra};
      const report=JSON.parse((await runAsync(env)).stdout);
      const home=getLayer(report,'home_platform_service');
      assert.equal(home.status,'blocked',label);
      assert.ok(home.findings.some(row=>row.id===id&&row.status==='blocked'),label);
      assert.equal(report.first_blocking,'home_platform_service',label);
      const text=(await runAsync(env,plainArgs)).stdout;
      assert.match(text,/setup layers:/);
      assert.match(text,new RegExp(`home_platform_service: blocked \\(.*${id}`),label);
      assert.match(text,/first blocking layer: home_platform_service/);
    });
  }
  await withSnapshot(t,goodSnapshot(),async f=>{
    const report=JSON.parse((await runAsync(f.env)).stdout);
    const scope=getLayer(report,'scope_capacity_checks');
    assert.equal(scope.facts.host_executor_ready,report.host_executor.ready);
    assert.equal(scope.status,report.host_executor.ready?'observed':'blocked','host executor readiness drives the scope layer');
    assert.equal(report.first_blocking,report.host_executor.ready?null:'scope_capacity_checks','a healthy home leaves the next blocked layer first');
    assert.match((await runAsync(f.env,plainArgs)).stdout,/first blocking layer: (none|scope_capacity_checks)/);
  });
});

test('P2-4: a refusal during an update or restart is named, not snapshot_unavailable',async t=>{
  for(const [body,reason] of [[{error:'service_updating',retryable:true},'update_in_progress'],[{code:'bridge_quiescing',error:'restarting',retryable:true},'sealing']]) {
    await withSnapshot(t,()=>({status:503,body}),async f=>{
      const report=JSON.parse((await runAsync(f.env)).stdout);
      assert.equal(report.owner_attention.reason,reason);
      assert.equal(report.owner_attention.state,'unknown');
      assert.equal(getLayer(report,'w2_readiness').facts.reason,reason);
    });
  }
});

test('a running service that does not answer in time is named snapshot_timed_out, and doctor does not tell the owner to update',async t=>{
  await withSnapshot(t,()=>({hang:true}),async f=>{
    // A short snapshot budget makes the hang case quick; the 60 s guard in runAsync never decides it.
    const env={...f.env,DALAN_DOCTOR_SNAPSHOT_TIMEOUT_MS:'200'};
    const report=JSON.parse((await runAsync(env)).stdout);
    const found=report.layers.flatMap(l=>l.findings??[]).find(x=>x.id==='snapshot_unavailable');
    assert.equal(found?.reason,'snapshot_timed_out');
    assert.doesNotMatch(found.remedy,/service update/,'a busy service is not an older release');
    assert.match(found.remedy,/did not answer in time/);
    assert.equal(report.owner_attention.reason,'snapshot_timed_out');
    assert.equal(getLayer(report,'w2_readiness').facts.reason,'snapshot_timed_out');
    assert.match((await runAsync(env,plainArgs)).stdout,/the service did not answer in time/);
  });
  // An older release that has no snapshot route still gets the update remedy.
  await withSnapshot(t,()=>({status:404,body:{error:'not found'}}),async f=>{
    const report=JSON.parse((await runAsync(f.env)).stdout);
    const found=report.layers.flatMap(l=>l.findings??[]).find(x=>x.id==='snapshot_unavailable');
    assert.equal(found?.reason,'snapshot_unavailable');
    assert.match(found.remedy,/service update/);
  });
});

// The real service: authentication, redaction, the update-window exemption and the audit line.
test('server: /doctor/snapshot needs the operator key, returns only allowlisted fields, is served in an update window, and is logged',async t=>{
  const repo=fileURLToPath(new URL('..',import.meta.url));
  const scratch=path.join(os.homedir(),'.tmp'); fs.mkdirSync(scratch,{recursive:true});
  const home=fs.mkdtempSync(path.join(scratch,'doc-srv-')); fs.chmodSync(home,0o700);
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const config=path.join(home,'.config','dot-bridge'); fs.mkdirSync(config,{recursive:true,mode:0o700});
  fs.writeFileSync(path.join(config,'workers.json'),JSON.stringify({workers:{codex:{repos:[]}}}),{mode:0o600});
  initAsFiles(config,{publicUrl:'https://doctor.example.test'});
  fs.writeFileSync(path.join(config,'operator.key'),'doctor-srv-operator\n',{mode:0o600});
  const socket=path.join(home,'.local','share','dot-bridge','admin.sock');
  const admin=(route,key)=>new Promise((resolve,reject)=>{
    const req=http.request({socketPath:socket,path:route,method:'GET',headers:key?{'x-operator-key':key}:{},timeout:4000},res=>{
      let text='';res.on('data',d=>text+=d);res.on('end',()=>resolve({status:res.statusCode,text}));
    });
    req.on('error',reject);req.end();
  });
  let stderr='';
  const child=spawn(process.execPath,[path.join(repo,'src/server.mjs')],{cwd:repo,env:{PATH:process.env.PATH,HOME:home,NODE_ENV:'production',DALAN_AUTH_MODE:'builtin',DALAN_BIND_HOST:'127.0.0.1',DALAN_PORT:'0',DALAN_CATALOG_PROFILE:'stable'},stdio:['ignore','ignore','pipe']});
  child.stderr.on('data',d=>{stderr=(stderr+d).slice(-2000);});
  t.after(async()=>{ if(child.exitCode===null){child.kill(child.pid&&'SIGTERM');await new Promise(resolve=>{const timer=setTimeout(()=>{child.kill('SIGKILL');resolve();},4000);child.once('exit',()=>{clearTimeout(timer);resolve();});});} });
  let ready=false;
  for(let i=0;i<1200&&!ready;i++) {
    if(child.exitCode!==null) throw new Error(`server exited: ${stderr}`);
    try { ready=(await admin('/service-check','doctor-srv-operator')).status===200; } catch { /* not listening yet */ }
    if(!ready) await new Promise(resolve=>setTimeout(resolve,50));
  }
  assert.ok(ready,`server did not start: ${stderr}`);
  const refused=await admin('/doctor/snapshot');
  assert.notEqual(refused.status,200,'no operator key must be refused');
  const wrong=await admin('/doctor/snapshot','not-the-key');
  assert.notEqual(wrong.status,200,'a wrong operator key must be refused');
  assert.doesNotMatch(refused.text+wrong.text,/schema_version/);
  const ok=await admin('/doctor/snapshot','doctor-srv-operator');
  assert.equal(ok.status,200,ok.text);
  const body=JSON.parse(ok.text);
  assert.deepEqual(Object.keys(body).sort(),['captured_at_ms','clock','expired_grants','host_checks','owner_attention','port_bound','resource_origin','schema_version','serving_release','serving_schema','setup_readiness','update_restore_marker','update_restore_marker_mode_ok','workers']);
  assert.deepEqual(Object.keys(body.clock).sort(),['reason','status']);
  assert.ok(['verified','draining','unverified'].includes(body.clock.status),'M-070: the snapshot carries the bridge clock state');
  assert.deepEqual(body.expired_grants,[],'M-070: no connection, so no expired grant');
  assert.deepEqual(Object.keys(body.owner_attention).sort(),['channel','reason','state']);
  for(const row of body.workers) { assert.deepEqual(Object.keys(row).sort(),['last_activity_age_ms','name','unmediated_effects']); assert.ok(row.unmediated_effects===null||typeof row.unmediated_effects==='boolean'); }
  assert.equal(body.resource_origin,'https://doctor.example.test');
  assert.equal(body.update_restore_marker,false);
  // P2-4: an open update window refuses other admin reads but not the snapshot, which reports the marker.
  fs.writeFileSync(path.join(home,'update-transaction.json'),JSON.stringify({home,phase:'switched'}),{mode:0o600});
  assert.equal((await admin('/status','doctor-srv-operator')).status,503,'control: the window refuses other routes');
  const during=await admin('/doctor/snapshot','doctor-srv-operator');
  assert.equal(during.status,200,during.text);
  assert.equal(JSON.parse(during.text).update_restore_marker,true);
  assert.equal(JSON.parse(during.text).update_restore_marker_mode_ok,true);
  // M-252: a marker the updater did not write as 0600 still holds the update window, so the snapshot reports it.
  fs.chmodSync(path.join(home,'update-transaction.json'),0o644);
  const loose=JSON.parse((await admin('/doctor/snapshot','doctor-srv-operator')).text);
  assert.deepEqual([loose.update_restore_marker,loose.update_restore_marker_mode_ok],[true,false]);
  fs.rmSync(path.join(home,'update-transaction.json'));
  // M-070: a connection whose grant has expired is named by worker; a live one is not.
  const asDb=new DatabaseSync(path.join(config,'as.sqlite'));
  try {
    asDb.exec('PRAGMA busy_timeout=5000');
    asDb.prepare("INSERT INTO oidc(model,id,payload,created_at,expires_at) VALUES('Grant','g-old','{}',1,2)").run();
    asDb.prepare("INSERT INTO connections(connection_id,worker,grant_id,client_id,redirect_uri,resource,scopes,created_at) VALUES('c-old','codex','g-old','cl','https://x.invalid/cb','sealed','dalan.read',1)").run();
  } finally { asDb.close(); }
  assert.deepEqual(JSON.parse((await admin('/doctor/snapshot','doctor-srv-operator')).text).expired_grants,['codex']);
  // P3: the call leaves the same admin_call line other admin routes write.
  const lines=fs.readFileSync(path.join(home,'.local','state','dot-bridge','requests.jsonl'),'utf8').split('\n').filter(Boolean).map(line=>JSON.parse(line));
  assert.ok(lines.some(row=>row.kind==='admin_call'&&row.route==='/doctor/snapshot'&&row.method==='GET'),'snapshot call is logged');
});

// Every finding that is not ok names who can fix it and the exact step.
const allFindings=report=>report.layers.flatMap(layer=>layer.findings.map(row=>({layer:layer.name,...row})));
function assertActionable(report,label) {
  for(const row of allFindings(report).filter(entry=>entry.status!=='ok')) {
    assert.equal(row.actor,'owner',`${label}: ${row.id} needs an actor`);
    assert.ok(typeof row.remedy==='string'&&row.remedy.length>10,`${label}: ${row.id} needs a remedy`);
  }
}

test('findings: stale plan, home drift, silent worker, clock and token expiry carry an actor and a remedy',async t=>{
  const offline=fixture(t);
  const off=JSON.parse(spawnSync(process.execPath,args,{env:offline.env,encoding:'utf8',timeout:60000}).stdout);
  assertActionable(off,'offline');
  for(const [label,extra,id,reason] of [
    ['stale plan',{install_plan_sha256:'not-the-plan-digest'},'stale_plan','installer-plan-binding-mismatch'],
    ['home drift',{install_home_sha256:'not-this-home'},'home_drift','installer-home-binding-mismatch'],
  ]) {
    await withSnapshot(t,goodSnapshot(),async f=>{
      fs.writeFileSync(path.join(f.config,'service-install.json'),JSON.stringify({schema_version:1,home:f.home,unit:'fixture-unit',...extra}),{mode:0o600});
      const report=JSON.parse((await runAsync(f.env)).stdout);
      const row=allFindings(report).find(entry=>entry.id===id);
      assert.ok(row,`${label}: finding present`);
      assert.deepEqual([row.layer,row.status,row.reason,row.actor],['home_platform_service','blocked',reason,'owner']);
      assert.match(row.remedy,/service install/);
      assertActionable(report,label);
      assert.equal(report.first_blocking,'home_platform_service');
    });
  }
  await withSnapshot(t,goodSnapshot({workers:[{name:'fixture',last_activity_age_ms:3600000},{name:'quiet',last_activity_age_ms:1000}]}),async f=>{
    const report=JSON.parse((await runAsync(f.env)).stdout);
    const rows=allFindings(report).filter(entry=>entry.id==='worker_unavailable');
    assert.equal(rows.length,1,'only the silent worker is reported');
    assert.match(rows[0].reason,/fixture/);
    assert.match(rows[0].remedy,/"fixture"/);
    assert.equal(getLayer(report,'w2_readiness').status,'blocked');
    for(const [id,reason] of [['clock','clock_not_observed'],['token_expiry','token_expiry_not_observed']]) {
      const row=allFindings(report).find(entry=>entry.id===id);
      assert.deepEqual([row.status,row.reason],['unknown',reason],`${id} is not invented when the snapshot does not report it`);
    }
    assertActionable(report,'worker');
  });
  await withSnapshot(t,goodSnapshot({update_restore_marker:true,port_bound:false}),async f=>{
    assertActionable(JSON.parse((await runAsync({...f.env,DALAN_MIN_FREE_BYTES:String(2**50)})).stdout),'faults');
  });
});

test('W6b-02: doctor reports sync markers and unsupported mounts; unobserved storage is never ok',async t=>{
  await withSnapshot(t,goodSnapshot(),async f=>{
    const clean=JSON.parse((await runAsync(f.env)).stdout);
    const facts=getLayer(clean,'home_platform_service').facts.home_storage;
    assert.deepEqual(Object.keys(facts).sort(),['fstype','supported','sync_markers']);
    assert.equal(facts.supported,true);
    assert.equal(allFindings(clean).some(row=>row.id.startsWith('home_storage')),false);
    fs.mkdirSync(path.join(f.home,'.stfolder'));
    const marked=JSON.parse((await runAsync(f.env)).stdout);
    const home=getLayer(marked,'home_platform_service');
    assert.equal(home.facts.home_storage.supported,false);
    assert.match(home.facts.home_storage.sync_markers.join(' '),/Syncthing/);
    const rows=home.findings.filter(entry=>/storage|store/.test(entry.id));
    assert.equal(rows.length,1,'M-327: one fact, one finding');
    assert.deepEqual([rows[0].id,rows[0].status,rows[0].reason,rows[0].actor],['store_unsupported','blocked','storage_unsupported','owner']);
    assert.match(rows[0].remedy,/move the home to a local, unsynced disk/);
    assert.match(rows[0].detail,/Syncthing/);
    assert.equal(marked.first_blocking,'home_platform_service');
  });
  // Unknown storage is a finding that keeps the layer from being observed; it is never ok.
  const base={homeSelected:true,running:true,snapshot:goodSnapshot(),diskFree:10**12,diskFloor:1,resourceOrigin:null,hostReady:true,workers:[]};
  const unknown=buildDoctorLayers({...base,homeStorage:{fstype:'unknown',sync_markers:[],supported:'unknown'}}).layers[0];
  assert.equal(unknown.status,'unknown');
  const storageRows=unknown.findings.filter(entry=>/storage|store/.test(entry.id));
  assert.equal(storageRows.length,1,'M-327: unobserved storage is one finding');
  const row=storageRows[0];
  assert.deepEqual([row.id,row.status,row.actor],['store_unsupported','unknown','owner']);
  assert.match(row.remedy,/Linux|by hand/);
  assert.equal(buildDoctorLayers({...base,homeStorage:{fstype:'local',sync_markers:[],supported:true}}).layers[0].status,'observed');
});

test('W6b-33: store_unsupported names unsupported storage and a newer schema; unobserved is unknown, never ok',async t=>{
  const base={homeSelected:true,running:true,snapshot:goodSnapshot(),diskFree:10**12,diskFloor:1,resourceOrigin:null,hostReady:true,workers:[],cli:'dalan',homeArg:'HOME'};
  const rows=facts=>buildDoctorLayers({...base,...facts}).layers[0].findings.filter(row=>row.id==='store_unsupported');
  const local={fstype:'local',sync_markers:[],supported:true};
  // (a) unsupported storage
  const [a]=rows({homeStorage:{fstype:'nfs',sync_markers:[],supported:false},homeStorageReason:'/h is on NFS storage',serviceSchema:5,supportedSchema:5});
  assert.deepEqual([a.status,a.reason,a.actor,a.detail],['blocked','storage_unsupported','owner','/h is on NFS storage']);
  assert.equal(a.remedy,'move the home to a local, unsynced disk with dalan service install --home <new> and restore from a backup');
  // (b) newer schema
  const [b]=rows({homeStorage:local,serviceSchema:9,supportedSchema:5});
  assert.deepEqual([b.status,b.reason,b.actor],['blocked','schema_newer_than_release','owner']);
  assert.match(b.remedy,/dalan service update/);
  assert.match(b.remedy,/never downgrade/);
  // Equal or older schema with supported storage is ok; each missing observation is unknown, never ok.
  assert.deepEqual(rows({homeStorage:local,serviceSchema:5,supportedSchema:5}).map(r=>r.status),['ok']);
  assert.deepEqual(rows({homeStorage:local,serviceSchema:null,supportedSchema:5}).map(r=>[r.status,r.reason]),[['unknown','schema_not_observed']]);
  assert.deepEqual(rows({homeStorage:{fstype:'unknown',sync_markers:[],supported:'unknown'},serviceSchema:5,supportedSchema:5}).map(r=>[r.status,r.reason]),[['unknown','storage_not_observed']]);
  const none=rows({});
  assert.deepEqual(none.map(r=>[r.status,r.reason,r.actor]),[['unknown','store_not_observed','owner']]);
  assert.ok(none[0].remedy);
  // End to end: the CLI reads the serving schema from the authenticated snapshot and never opens the database.
  await withSnapshot(t,()=>({body:goodSnapshot({serving_schema:99999})}),async f=>{
    const out=await runAsync(f.env);
    assert.equal(out.code,0,out.stderr);
    const row=JSON.parse(out.stdout).layers[0].findings.find(entry=>entry.id==='store_unsupported');
    assert.deepEqual([row.status,row.reason],['blocked','schema_newer_than_release']);
    assert.equal(fs.existsSync(f.opened),false,'doctor must never open a SQLite file');
  });
  await withSnapshot(t,()=>({body:goodSnapshot()}),async f=>{
    const row=JSON.parse((await runAsync(f.env)).stdout).layers[0].findings.find(entry=>entry.id==='store_unsupported');
    assert.equal(row.status==='ok',false);
    assert.equal(fs.existsSync(f.opened),false);
  });
});

// v3 line 801: clock, expired token and unresolved restore are reported with an actor and a remedy, and plain text shows the remedy.
test('M-070/M-096/M-252/M-327: clock, expired grants, a wrong-mode restore marker; text doctor prints each fix',()=>{
  const local={fstype:'local',sync_markers:[],supported:true};
  const base={homeSelected:true,running:true,snapshot:goodSnapshot({clock:{status:'verified',reason:null},expired_grants:[]}),diskFree:10**12,diskFloor:1,
    resourceOrigin:'https://doctor.invalid',hostReady:true,workers:[],homeStorage:local,serviceSchema:5,supportedSchema:5,cli:'dalan',homeArg:'HOME'};
  const run=(snapshot={},facts={})=>buildDoctorLayers({...base,...facts,snapshot:{...base.snapshot,...snapshot}});
  const find=(out,id)=>out.layers.flatMap(layer=>layer.findings.map(row=>({layer:layer.name,...row}))).filter(row=>row.id===id);
  // M-070 clock: verified is ok; unverified and draining block the home layer with a remedy; absent or unrecognized is unknown.
  const healthy=run();
  assert.deepEqual(find(healthy,'clock').map(r=>r.status),['ok']);
  assert.deepEqual(find(healthy,'token_expiry').map(r=>r.status),['ok']);
  assert.equal(healthy.first_blocking,null);
  const broken=run({clock:{status:'unverified',reason:'wall_below_high_water'}});
  const [clock]=find(broken,'clock');
  assert.deepEqual([clock.layer,clock.status,clock.reason,clock.actor,clock.detail],['home_platform_service','blocked','clock_unverified','owner','wall_below_high_water']);
  assert.match(clock.remedy,/host clock/);
  assert.match(clock.remedy,/pairing/);
  assert.match(clock.remedy,/correct the host clock.*dalan settlement attest-clock/);
  assert.equal(broken.first_blocking,'home_platform_service');
  // A stop that ends by itself never tells the owner to correct a clock that is right.
  for(const reason of ['boot_changed','wall_ahead_elapsed','elapsed_uncertainty_exceeded','anchor_missing','suspend_explained']) {
    const [row]=find(run({clock:{status:'unverified',reason}}),'clock');
    assert.match(row.remedy,/ends by itself after about a minute.*Wait/,reason);
    assert.doesNotMatch(row.remedy,/correct the host clock/,reason);
  }
  assert.doesNotMatch(find(run({clock:{status:'unverified',reason:'clock_sample_unreadable'}}),'clock')[0].remedy,/attest-clock/,'the command cannot help here');
  assert.deepEqual(find(run({clock:{status:'draining',reason:'overdue_draining'}}),'clock').map(r=>[r.status,r.reason]),[['blocked','clock_draining']]);
  for(const bad of [undefined,null,{status:'fine'},{status:'unverified',reason:'<b>not-for-doctor'}]) {
    const [row]=find(run({clock:bad}),'clock');
    if(bad?.status==='unverified') assert.deepEqual([row.status,row.detail],['blocked',undefined],'an unsafe reason is dropped, the fault is kept');
    else { assert.deepEqual([row.status,row.reason],['unknown','clock_not_observed']); assert.ok(row.remedy.length>10); }
  }
  // M-070 expired tokens: each worker whose grant expired is a blocked identity finding naming the re-pairing step.
  const expired=run({expired_grants:['fixture','Bad Name']});
  const tokens=find(expired,'token_expiry');
  assert.deepEqual(tokens.map(r=>[r.layer,r.status,r.reason]),[['origin_identity_role','blocked','worker_fixture_grant_expired']],'invalid names are dropped');
  assert.match(tokens[0].remedy,/dalan connect --worker fixture/);
  assert.equal(expired.first_blocking,'origin_identity_role');
  assert.deepEqual(find(run({expired_grants:undefined}),'token_expiry').map(r=>[r.status,r.reason]),[['unknown','token_expiry_not_observed']]);
  // M-252: a present marker with the wrong mode is still an unresolved restore, with its own remedy.
  const loose=run({update_restore_marker:true,update_restore_marker_mode_ok:false});
  const [restore]=find(loose,'unresolved_restore');
  assert.deepEqual([restore.status,restore.reason],['blocked','update_restore_marker_wrong_mode']);
  assert.match(restore.remedy,/dalan service recover --home HOME/);
  assert.equal(loose.layers[0].facts.update_restore_marker_mode_ok,false);
  assert.deepEqual(find(run({update_restore_marker:true,update_restore_marker_mode_ok:true}),'unresolved_restore').map(r=>r.reason),['update_restore_marker_present']);
  // M-327: unsupported storage is one finding.
  const nfs=run({},{homeStorage:{fstype:'nfs',sync_markers:[],supported:false},homeStorageReason:'/h is on NFS storage'});
  assert.deepEqual(nfs.layers[0].findings.filter(r=>/storage|store/.test(r.id)).map(r=>[r.id,r.reason,r.detail]),[['store_unsupported','storage_unsupported','/h is on NFS storage']]);
  // M-096: text doctor prints the actor and remedy under every finding that is not ok, blocked or unknown.
  const text=formatDoctorLayers(run({clock:{status:'unverified',reason:'x'},expired_grants:['fixture']},{homeStorage:{fstype:'unknown',sync_markers:[],supported:'unknown'}}));
  for(const remedy of [clock.remedy,tokens[0].remedy]) assert.ok(text.includes(`    fix (owner): ${remedy}`),`missing fix line for ${remedy}`);
  assert.ok(text.some(line=>/^ {4}fix \(owner\): .*(Linux|by hand)/.test(line)),'an unknown finding also prints its fix');
  assert.deepEqual(formatDoctorLayers(healthy).filter(line=>line.includes('fix (')),
    healthy.layers.flatMap(layer=>layer.findings).filter(f=>f.status!=='ok'&&f.remedy).map(f=>`    fix (${f.actor}): ${f.remedy}`),
    'only independently missing or blocked facts get a fix');
});

// M-290: the newer-schema refusal must not recommend an in-place restore the witness check would refuse.
test('schema refusal fix witness-checks the copy before recommending restore',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'d-schema-fix-'));
  const witness=path.join(dir,'witness');
  const prior=process.env.DALAN_WITNESS_DIR; process.env.DALAN_WITNESS_DIR=witness;
  t.after(()=>{ if(prior===undefined) delete process.env.DALAN_WITNESS_DIR; else process.env.DALAN_WITNESS_DIR=prior; fs.rmSync(dir,{recursive:true,force:true}); });
  const make=(file,schema,rows)=>{ const db=new DatabaseSync(file);
    db.exec(`CREATE TABLE assignments (request_id TEXT, payload_hash TEXT, created_at TEXT, cancelled_at TEXT); PRAGMA user_version=${schema};`);
    for(const id of rows) db.prepare('INSERT INTO assignments VALUES (?,?,?,NULL)').run(id,'h','2026-01-01T00:00:00Z');
    db.close(); };
  const live=path.join(dir,'bridge.db'), copy=path.join(dir,'bridge.db.backup-20260101T000000Z.bak');
  make(copy,1,['a']); make(live,2,['a','b']); // work committed after the copy
  writeWitness(witness,homeIdOf(live),{kind:'backup',state:historyState(copy),issuer:null,copy:path.basename(copy)});
  const refused=schemaRefusalFix(live,1);
  assert.doesNotMatch(refused,new RegExp('dalan restore '+copy.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')+'`'),'must not recommend a restore the witness refuses');
  assert.match(refused,/--archive/); assert.match(refused,/install the Dalan version/);
  // Same history in live and copy: the witness passes, so the copy is recommended.
  fs.rmSync(live); make(live,2,['a']);
  assert.match(schemaRefusalFix(live,1),/dalan restore .*bridge\.db\.backup-20260101T000000Z\.bak/);
});

// R-132: a home's issuer key lives in <home>/.config/dalan, not above the home, so a copy witnessed under that issuer is still recommended.
test('schema refusal fix reads the issuer key from the home config folder',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'d-schema-fix-home-'));
  const witness=path.join(dir,'witness');
  const prior=process.env.DALAN_WITNESS_DIR; process.env.DALAN_WITNESS_DIR=witness;
  t.after(()=>{ if(prior===undefined) delete process.env.DALAN_WITNESS_DIR; else process.env.DALAN_WITNESS_DIR=prior; fs.rmSync(dir,{recursive:true,force:true}); });
  const home=path.join(dir,'home'), data=path.join(home,'.local/share/dalan'), config=path.join(home,'.config/dalan');
  fs.mkdirSync(data,{recursive:true}); fs.mkdirSync(config,{recursive:true});
  fs.writeFileSync(path.join(config,'as-jwks.json'),JSON.stringify({signing_kid:'kid-1'}));
  const make=(file,schema)=>{ const db=new DatabaseSync(file);
    db.exec(`CREATE TABLE assignments (request_id TEXT, payload_hash TEXT, created_at TEXT, cancelled_at TEXT); PRAGMA user_version=${schema};`);
    db.prepare('INSERT INTO assignments VALUES (?,?,?,NULL)').run('a','h','2026-01-01T00:00:00Z');
    db.close(); };
  const live=path.join(data,'bridge.db'), copy=path.join(data,'bridge.db.backup-20260101T000000Z.bak');
  make(copy,1); make(live,2);
  writeWitness(witness,homeIdOf(live),{kind:'backup',state:historyState(copy),issuer:'kid-1',copy:path.basename(copy)});
  const fix=schemaRefusalFix(live,1);
  assert.match(fix,/^Fix: stop the service, then run `dalan restore .*bridge\.db\.backup-20260101T000000Z\.bak`/);
  assert.doesNotMatch(fix,/no copy this Dalan can open/);
});

// Sealed copy whose header records no schema must not be silently excluded from restore advice:
// it is listed with the gap named, and the advice opens it to learn the schema inside.
test('schema refusal fix considers a sealed copy with no recorded schema',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'d-schema-sealed-'));
  const witness=path.join(dir,'witness');
  const prior=process.env.DALAN_WITNESS_DIR; process.env.DALAN_WITNESS_DIR=witness;
  t.after(()=>{ if(prior===undefined) delete process.env.DALAN_WITNESS_DIR; else process.env.DALAN_WITNESS_DIR=prior; fs.rmSync(dir,{recursive:true,force:true}); });
  const make=(file,schema)=>{ const db=new DatabaseSync(file);
    db.exec(`CREATE TABLE assignments (request_id TEXT, payload_hash TEXT, created_at TEXT, cancelled_at TEXT); PRAGMA user_version=${schema};`);
    db.prepare('INSERT INTO assignments VALUES (?,?,?,NULL)').run('a','h','2026-01-01T00:00:00Z'); db.close(); };
  const live=path.join(dir,'bridge.db'), plain=path.join(dir,'plain.db'), copy=path.join(dir,'bridge.db.backup-20260101T000000Z.bak');
  make(plain,1); make(live,2);
  const key=randomBytes(32), secrets=`${live}.secrets`;
  fs.mkdirSync(secrets,{mode:0o700}); fs.writeFileSync(path.join(secrets,'storage.key'),key,{mode:0o600});
  sealFile(plain,copy,snapshotKey(key),{kind:'backup'}); // no schema, no history_digest in header
  const listed=listCopies(live,1).find(e=>e.path===copy);
  assert.equal(listed.schema,null); assert.match(listed.problem,/does not record its schema/);
  writeWitness(witness,homeIdOf(live),{kind:'backup',state:historyState(plain),issuer:null,copy:path.basename(copy)});
  assert.match(schemaRefusalFix(live,1),/dalan restore .*bridge\.db\.backup-20260101T000000Z\.bak.*\(schema 1\)/);
});
