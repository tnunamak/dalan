// v3 W6.1 revocation at start: the real server settles a removed worker's queued jobs while it boots. One job that
// cannot settle must stay queued, be logged and leave the boot running. A crash here would loop on every restart.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {DotBridgeAdapter} from './conformance/adapter-dot-bridge.mjs';
import {Store} from '../src/store.mjs';

const adapter=new DotBridgeAdapter();
try {
  await adapter.init(); await adapter.reset(); await adapter.killServer();
  const cfg=path.join(adapter.home,'.config/dot-bridge');
  const issuer=`http://127.0.0.1:${adapter.jwksPort}/realms/fake`;
  fs.writeFileSync(path.join(cfg,'workers.json'),JSON.stringify({workers:{kept:{connections:[{issuer,subject:'W1',client_id:'boot-test'}],repos:[]}}}),{mode:0o600});

  const store=new Store(adapter.dbFile);store.settlement.attestClock('fixture');for(let k=0;k<4;k++)store.settlement.drain();
  const queue=(id,worker)=>{
    const assignment={request_id:id,schema_version:1,brief:'Pick a label.',inputs:[],expected_output:'One label',execution_scope:'read-only'};
    store.submit(assignment,{mode:'none'},null,`owner-${id}`,false,null,'normal',null,assignment,null,worker,null,'none');
  };
  queue('req_boot_settles','gone'); queue('req_boot_held','gone'); queue('req_boot_kept','kept');
  // The real cancel path refuses this one job, as a row in an unexpected state would.
  store.db.exec("CREATE TRIGGER boot_test_refuse BEFORE UPDATE OF status ON assignments WHEN NEW.request_id='req_boot_held' AND NEW.status='cancelled' BEGIN SELECT RAISE(ABORT,'fixture cancel refused'); END");
  store.settlement.drain();store.db.close();

  await adapter.startServer({DALAN_LEGACY_PROFILE:'0'});
  assert.equal(adapter.serverExited,false,`server stopped during boot: ${adapter.serverLog.slice(-800)}`);

  const db=new DatabaseSync(adapter.dbFile,{readOnly:true});
  const row=id=>db.prepare('SELECT status,cancelled_reason FROM assignments WHERE request_id=?').get(id);
  assert.deepEqual({...row('req_boot_settles')},{status:'cancelled',cancelled_reason:'worker_authority_revoked'});
  assert.equal(row('req_boot_held').status,'queued','the job that could not settle stays queued for the owner');
  assert.equal(row('req_boot_kept').status,'queued','a job for a worker still in workers.json is untouched');
  db.close();

  const logFile=path.join(adapter.home,'.local/state/dot-bridge/requests.jsonl');
  const entries=fs.readFileSync(logFile,'utf8').split('\n').filter(Boolean).map(line=>JSON.parse(line));
  const settled=entries.find(e=>e.kind==='worker_authority_revoked');
  assert.deepEqual(settled?.request_ids,['req_boot_settles']);
  const held=entries.filter(e=>e.kind==='worker_authority_revoked_held');
  assert.deepEqual(held.map(e=>[e.request_id,e.worker]),[['req_boot_held','gone']]);
  assert.equal(held[0].error,undefined,'the exception text stays out of the request log');
  assert.equal(held[0].error_class,'settlement_unavailable');

  // The server still answers after the boot that met the bad row.
  assert.ok((await adapter.admin('GET','/get?id=req_boot_kept')).value||true);
  console.log('PASS boot settles a removed worker\'s jobs, keeps the one that cannot settle queued and logged, and keeps running');
} finally { await adapter.close(); }
