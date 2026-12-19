// Offline check of the outbound A2A route before a restart. It runs the bridge's own startup parsers (worker profile
// loader, loadA2aOwnerConfig, createA2aOwnerWorker) against the files the service will read, then checks the pieces a
// parser cannot: the approved destination names the same endpoint, and the pinned connection is active. It makes no
// network request, writes nothing, and never prints the token.
// usage: node scripts/a2a-live-config-check.mjs --home HOME --config /abs/a2a-worker.json --env-file /abs/a2a.env [--dropin /abs/80-a2a-worker.conf]
// With --dropin it also runs the inbound requester startup rule on the DALAN_A2A_REQUESTER_* lines of that drop-in.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {defaultPath} from '../src/paths.mjs';
import {loadWorkers,destinationDisclosure} from '../src/workers.mjs';
import {assertA2aRequesterConfig,createA2aRequester,assertInstalledA2aRequester} from '../src/a2a-requester.mjs';
import {ACCOUNT,builtinIssuer} from '../src/as.mjs';
import {loadA2aOwnerConfig,createA2aOwnerWorker} from '../src/a2a-owner-worker.mjs';

const args=process.argv.slice(2),opt=name=>{const i=args.indexOf(name);return i<0?null:args[i+1];};
const home=opt('--home'),file=opt('--config'),envFile=opt('--env-file');
if(!home||!file||!envFile||(args.length!==6&&args.length!==8)){console.error('usage: a2a-live-config-check.mjs --home HOME --config ABSOLUTE_FILE --env-file ABSOLUTE_FILE [--dropin FILE]');process.exit(2);}
const fail=message=>{console.error('FAIL '+message);process.exit(1);};
try{
  const info=fs.statSync(envFile);
  if(!info.isFile()||(info.mode&0o777)!==0o600)fail('token env file must be a regular mode-0600 file');
  const token=fs.readFileSync(envFile,'utf8').match(/^DALAN_A2A_WORKER_TOKEN=(.+)$/m)?.[1]?.trim();
  const configDir=defaultPath(home,'.config/dot-bridge');
  const workers=loadWorkers(path.join(configDir,'workers.json'),{builtin:true});
  const config=loadA2aOwnerConfig({file,token,workers});
  const connection=new DatabaseSync(path.join(configDir,'as.sqlite'),{readOnly:true});
  let row;
  try{row=connection.prepare('SELECT connection_id,scopes FROM connections WHERE worker=? AND revoked_at IS NULL').get(config.worker);}finally{connection.close();}
  assert.ok(row,`no active connection for worker ${config.worker}; run dalan connect for it first`);
  assert.equal(row.connection_id,config.connection_id,'the config names a connection that is not the active one');
  assert.ok(row.scopes.split(/\s+/).includes('dalan.work'),'the connection lacks dalan.work');
  const disclosure=destinationDisclosure({...workers,builtinConnectionIds:()=>[config.connection_id]},config.worker,'worker',{});
  assert.ok(disclosure,'the worker has no destination declaration');
  assert.equal(disclosure.declaration.provider,new URL(config.endpoint).href,'destination provider must be the exact endpoint');
  const noIO=()=>{throw Error('the check makes no request');};
  const route=createA2aOwnerWorker({config,connectionLive:()=>false,authenticatedFetch:noIO});
  assert.equal(typeof route,'function');
  const dropin=opt('--dropin');
  let requester='';
  if(dropin){
    // The requester lines are read from the drop-in the service will load, then run through the startup rule.
    const text=fs.readFileSync(dropin,'utf8'),get=k=>text.match(new RegExp('^Environment=DALAN_A2A_REQUESTER_'+k+'=(.+)$','m'))?.[1]?.trim();
    const [rw,rc,rt]=[get('WORKER'),get('CONNECTION'),get('TARGET')];
    const asConfig=JSON.parse(fs.readFileSync(path.join(configDir,'as.json'),'utf8'));
    const installedOrigin=new URL(asConfig.public_url).origin;
    const prefix=/^BRIDGE_PATH_SECRET=([a-f0-9]{64})$/m.exec(fs.readFileSync(path.join(configDir,'env'),'utf8'))?.[1];
    if(!prefix)fail('The installed bridge resource path is unavailable');
    const issuer=builtinIssuer(asConfig.public_url,new URL('/'+prefix+'/mcp',asConfig.public_url));
    const now=Date.now();
    const requesterApproval=assertA2aRequesterConfig({builtin:true,worker:rw,connection:rc,target:rt,workers,
      origin:get('ORIGIN'),installedOrigin,issuer,subject:get('SUBJECT'),clientId:get('CLIENT_ID'),expiresAt:get('APPROVED_UNTIL'),now});
    const db=new DatabaseSync(path.join(configDir,'as.sqlite'),{readOnly:true});
    let live;
    try{live=db.prepare('SELECT connection_id,client_id,scopes FROM connections WHERE worker=? AND revoked_at IS NULL').get(rw);}finally{db.close();}
    assert.ok(live,`no active connection for requester worker ${rw}; pair it first`);
    assert.equal(live.connection_id,rc,'the drop-in pins a connection that is not the active one');
    // Builtin AS emits the fixed ACCOUNT subject, not a connections-table
    // column. Compare the same full principal the route will actually receive.
    assertInstalledA2aRequester(requesterApproval,{issuer,account:ACCOUNT,worker:rw,connection:live,now});
    const endpoint=new URL('/a2a',asConfig.public_url).href;
    createA2aRequester({db:new DatabaseSync(':memory:'),endpoint,worker:rt,authorize:()=>false,credential:()=>'x',admin:async()=>{throw Error('no request');}});
    requester=` requester=${rw} target=${rt} connection=${rc} a2a_url=${endpoint}`;
  }
  console.log(`PASS bridge parsers accept the A2A route: worker=${config.worker} endpoint=${config.endpoint} connection=${config.connection_id} destination_revision_base=${disclosure.revision} ${requester} (no request made, token not shown)`);
}catch(error){fail(error.code?`${error.code}: ${error.message}`:error.message);}
