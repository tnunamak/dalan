#!/usr/bin/env node
// "asked for jobs … and took none" in dalan status, through the real server: who gets that line and who does not.
import assert from 'node:assert/strict';
import {randomUUID,sign} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {DotBridgeAdapter} from './conformance/adapter-dot-bridge.mjs';

const a=new DotBridgeAdapter({serverEnv:{DOT_BRIDGE_CATALOG_PROFILE:'batch-claim-v1'}});
try {
  await a.init();await a.reset();await a.killServer();
  const issuer=`http://127.0.0.1:${a.jwksPort}/realms/fake`,config=path.join(a.home,'.config/dot-bridge');
  const names={idle:'W1',busy:'W2',open:'W3',refused:'W4',quiet:'W5'};
  fs.writeFileSync(path.join(config,'workers.json'),JSON.stringify({workers:Object.fromEntries(Object.entries(names).map(([name,subject])=>
    [name,{connections:[{issuer,subject,client_id:'pull-test'}],repos:[]}]))}),{mode:0o600});
  const limits=path.join(config,'limits.json');
  fs.writeFileSync(limits,JSON.stringify({...JSON.parse(fs.readFileSync(limits,'utf8')),claim_lease_ms:6*3600_000}),{mode:0o600});
  const oauth=path.join(config,'oauth.env');
  fs.writeFileSync(oauth,fs.readFileSync(oauth,'utf8').replace(/^OAUTH_ALLOWED_SUBJECTS=.*$/m,`OAUTH_ALLOWED_SUBJECTS=${Object.values(names).join(',')}`));
  a.token=subject=>{const head=Buffer.from(JSON.stringify({alg:'RS256',kid:'conf',typ:'JWT'})).toString('base64url'),
    body=Buffer.from(JSON.stringify({iss:issuer,aud:'https://dot-bridge.example.test',exp:Math.floor(Date.now()/1000)+30*86400,sub:subject,azp:'pull-test',scope:'dalan.read dalan.work'})).toString('base64url');
    return `${head}.${body}.${sign('RSA-SHA256',Buffer.from(`${head}.${body}`),a.privateKey).toString('base64url')}`;};
  await a.startServer();
  const minute=60_000;let now=0;
  const later=ms=>{now+=ms;fs.writeFileSync(a.clockFile,String(now));};
  const send=async worker=>{const request_id=`req_${randomUUID()}`;
    const sent=await a.admin('POST','/submit',{assignment:{schema_version:1,request_id,brief:'say one word',inputs:[],expected_output:'answer',execution_scope:'read-only'},
      worker,execution:'worker',delivery:'none',consumer:'owner-digest',action:'Read the fixture result.',owner_token:'a'.repeat(64)});
    assert(sent.value,JSON.stringify(sent));return request_id;};
  const look=async(name,args={})=>{const reply=await a.mcp(names[name],'list_pending',args);assert(reply.value,JSON.stringify(reply));return reply.value;};
  const named=async()=>(await a.admin('GET','/status')).value.worker_unclaimed_ready_looks.map(row=>row.worker).sort();
  const jobs={};for(const name of ['idle','busy','open','refused'])jobs[name]=[await send(name),await send(name)];
  const claims={};
  for(const name of ['busy','open']){const got=await a.mcp(names[name],'claim',{request_id:jobs[name][0],claimant:name,acquisition_id:`take-${name}`,lease_ms:6*3600_000});claims[name]=got.value?.claim_id;assert(claims[name],JSON.stringify(got));}
  const working=async name=>{const said=await a.mcp(names[name],'progress',{request_id:jobs[name][0],claim_id:claims[name],note:'still at it'});assert(said.value,JSON.stringify(said));};

  for(let i=0;i<8;i++){
    for(const name of ['busy','open'])await working(name);
    await look('idle');
    await look('busy');                 // works on its job and says nothing about free places
    await look('open',{free_slots:2});  // works on its job and says that it could do more
    await look('refused');
    // Dalan refuses this one, so the agent did not leave the jobs lying.
    assert((await a.mcp(names.refused,'claim',{request_id:`req_${randomUUID()}`,claimant:'refused',acquisition_id:`no-${i}`})).error);
    later(5*minute);
  }
  assert.deepEqual(await named(),['idle','open']);

  // The jobs go, a look finds nothing, and days later a new job is there: no agent is blamed for it at once.
  for(const id of jobs.idle){const gone=await a.admin('POST','/cancel',{id,owner_token:'a'.repeat(64)});assert(gone.value,JSON.stringify(gone));}
  await look('idle');await send('idle');
  assert.deepEqual(await named(),['open']);
  later(3*24*60*minute);await send('open');
  assert.deepEqual(await named(),[],'an old row of looks says nothing about today');
  console.log('PASS only an agent that has room and leaves ready jobs lying is named');
} finally { await a.close?.(); }
