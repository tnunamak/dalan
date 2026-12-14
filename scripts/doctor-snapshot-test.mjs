import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { adminSocketPath } from '../src/admin-socket.mjs';

const cli=fileURLToPath(new URL('../bin/dalan.mjs',import.meta.url));
const tripwire='data:text/javascript,'+encodeURIComponent(`
  import sqlite from 'node:sqlite';
  import fs from 'node:fs';
  import { syncBuiltinESMExports } from 'node:module';
  const Original=sqlite.DatabaseSync;
  sqlite.DatabaseSync=class extends Original {
    constructor(file,...options) {
      if(String(file).endsWith('/bridge.db')) {
        fs.writeFileSync(process.env.DOCTOR_DB_OPENED,'attempted');
        throw Error('plain doctor tried to open Store');
      }
      super(file,...options);
    }
  };
  syncBuiltinESMExports();
`);
const args=['--import',tripwire,cli,'doctor','--json'];
function fixture(t) {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'d-doc-'));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const config=path.join(home,'.config/dalan'), data=path.join(home,'.local/share/dalan');
  for(const dir of [config,data])fs.mkdirSync(dir,{recursive:true,mode:0o700});
  fs.writeFileSync(path.join(config,'workers.json'),JSON.stringify({workers:{fixture:{repos:[]}}}),{mode:0o600});
  const db=path.join(data,'bridge.db'), opened=path.join(home,'opened');
  fs.writeFileSync(db,'not a database; fixture probe',{mode:0o600});
  return {home,config,data,db,opened,env:{HOME:home,DALAN_HOME:home,DOCTOR_DB_OPENED:opened}};
}
const getLayer=(out,name)=>out.layers.find(row=>row.name===name);
function runAsync(env) {
  return new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,args,{env,stdio:['ignore','pipe','pipe']});
    let stdout='',stderr='';
    const deadline=setTimeout(()=>child.kill('SIGKILL'),5000);
    child.stdout.setEncoding('utf8').on('data',part=>stdout+=part);
    child.stderr.setEncoding('utf8').on('data',part=>stderr+=part);
    child.once('error',error=>{clearTimeout(deadline);reject(error);});
    child.once('close',code=>{clearTimeout(deadline);resolve({code,stdout,stderr});});
  });
}

test('plain doctor offline reports unknown service facts without opening Store',t=>{
  const f=fixture(t);
  const out=spawnSync(process.execPath,args,{env:f.env,encoding:'utf8',timeout:5000});
  assert.equal(out.status,0,out.stderr);
  assert.equal(fs.existsSync(f.opened),false,'neither a working nor failed SQLite open is allowed');
  assert.equal(fs.readFileSync(f.db,'utf8'),'not a database; fixture probe');
  const report=JSON.parse(out.stdout);
  assert.equal(report.snapshot_schema_version,null);
  assert.equal(report.owner_attention.channel,'unknown');
  assert.equal(report.first_blocking,'home_platform_service');
  assert.equal(getLayer(report,'home_platform_service').findings[0].port_bound,null);
  assert.equal(getLayer(report,'w2_readiness').status,'unknown');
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
    assert.deepEqual(received,[['GET','/doctor/snapshot',operator]]);
    const report=JSON.parse(live.stdout);
    assert.equal(report.snapshot_schema_version,1);
    assert.equal(report.first_blocking,null);
    assert.equal(getLayer(report,'origin_identity_role').findings[0].resource_origin,'https://doctor.invalid');
    assert.deepEqual(getLayer(report,'w2_readiness').findings[0].workers,[{name:'fixture',last_activity_age_ms:12345}]);
    assert.doesNotMatch(live.stdout,/not-for-doctor|doctor-fixture-operator/);
    age=60000;
    const stale=await runAsync(f.env);
    assert.equal(stale.code,0,stale.stderr);
    const fallback=JSON.parse(stale.stdout);
    assert.equal(fallback.snapshot_schema_version,null);
    assert.equal(getLayer(fallback,'w2_readiness').findings[0].reason,'snapshot_stale_or_unsupported');
    assert.equal(fs.existsSync(f.opened),false);
  } finally { await new Promise(resolve=>srv.close(resolve)); }
});

test('doctor states that the T3 stop fence is check-then-send and automatic T3 continuation stays held',t=>{
  const f=fixture(t);
  const plain=spawnSync(process.execPath,['--import',tripwire,cli,'doctor'],{env:f.env,encoding:'utf8',timeout:5000});
  assert.equal(plain.status,0,plain.stderr);
  const line='T3 stop fence: a check, then a send, not atomic; a stopped then resumed T3 parent can look eligible, so automatic T3 continuation stays held.';
  assert.equal(plain.stdout.split('\n').filter(row=>row===line).length,1);
  const json=JSON.parse(spawnSync(process.execPath,args,{env:f.env,encoding:'utf8',timeout:5000}).stdout);
  assert.equal(json.t3.stop_fence,line);
});
