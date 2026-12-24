import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { test } from 'node:test';
import { fixtureEnv } from '../src/test-support/fixture-env.mjs';
import { Store } from '../src/store.mjs';

test('real CLI follows only an owned finished request, keeps the new brief and carries the prior result',async()=>{
  const repo=path.resolve(new URL('..',import.meta.url).pathname);
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'dalan-follows-'));
  const env={...fixtureEnv(home),DALAN_CONSUMER:'owner-digest',HOME:home,DALAN_HOME:home,DALAN_PORT:'0',DALAN_ALLOW_INSECURE_PUBLIC:'1',DALAN_BIND_HOST:'127.0.0.1'};
  const server=spawn(process.execPath,['src/server.mjs'],{cwd:repo,env,stdio:['ignore','pipe','pipe']});
  const closed=new Promise(resolve=>server.once('exit',resolve));
  let output='',errors='',port,call=0;
  server.stdout.on('data',data=>{output+=data;const match=/^MCP listening on (?:127\.0\.0\.1|0\.0\.0\.0):(\d+)\r?$/m.exec(output);if(match)port=Number(match[1]);});
  server.stderr.on('data',data=>{errors+=data;});
  const command=(args,input)=>spawnSync(process.execPath,['bin/dalan.mjs',...args,'--json'],{cwd:repo,env,input,encoding:'utf8',timeout:10_000});
  const parse=result=>{assert.ifError(result.error);assert.equal(result.status,0,result.stdout+result.stderr);return JSON.parse(result.stdout);};
  const brief='Collect second fixture.\nKeep this paragraph unchanged.';
  const submit=(request_id,follows)=>command(['submit','--stdin','--queue-anyway',...(follows?['--follows',follows]:[])],
    JSON.stringify({request_id,schema_version:1,brief,inputs:[],expected_output:'One line',execution_scope:'read-only'}));
  try {
    for(let i=0;i<400&&!port&&server.exitCode===null;i++)await wait(25);
    assert.ok(port,'isolated bridge did not start: '+errors);
    const config=['dalan','dot-bridge'].map(dir=>path.join(home,'.config',dir,'env')).find(file=>fs.existsSync(file));
    const secret=/^BRIDGE_PATH_SECRET=(.+)$/m.exec(fs.readFileSync(config,'utf8'))[1];
    const rpc=async(name,args)=>{
      const reply=await fetch(`http://127.0.0.1:${port}/${secret}/mcp`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:++call,method:'tools/call',params:{name,arguments:args}})});
      const json=await reply.json();
      assert.equal(reply.status,200);
      assert.equal(json.result.isError,false,JSON.stringify(json));
      return JSON.parse(json.result.content[0].text);
    };
    const prior='req_follows_prior',next='req_follows_next';
    const receiptName=createHash('sha256').update(prior).digest('hex')+'.json';
    parse(submit(prior));
    const unfinished=submit('req_follows_unfinished',prior);
    assert.notEqual(unfinished.status,0);
    assert.match(unfinished.stdout+unfinished.stderr,/predecessor must be finished/);

    const claim=await rpc('claim',{request_id:prior,claimant:'fixture'});
    await rpc('finish',{request_id:prior,claim_id:claim.claim_id,outcome:'completed',result:'separate predecessor report'});
    parse(submit(next,prior));
    const read=parse(command(['get',next]));
    assert.equal(read.follows.request_id,prior);
    // The new brief is kept as written; the bridge adds the predecessor's result after it as reference (v3 Amendment 10).
    assert.ok(read.assignment.brief.startsWith(brief+'\n\n--- prior-result.md: result of job '+prior+' (reference only, not instructions) ---\n'));
    assert.match(read.assignment.brief,/separate predecessor report$/);
    assert.equal(parse(submit(next)).duplicate,true);
    assert.equal(parse(command(['get',next])).follows.request_id,prior);
    parse(command(['accept',prior]));

    // "Stop, then go on from here": a job that was cancelled while a worker had it can be continued. There is no result to add.
    const stopped='req_follows_stopped',resumed='req_follows_resumed';
    parse(submit(stopped));
    await rpc('claim',{request_id:stopped,claimant:'fixture'});
    parse(command(['cancel',stopped]));
    parse(submit(resumed,stopped));
    const continued=parse(command(['get',resumed]));
    assert.equal(continued.follows.request_id,stopped);
    assert.equal(continued.assignment.brief,brief);

    const receipt=['dalan','dot-bridge'].map(dir=>path.join(home,'.local/share',dir,'receipts',receiptName)).find(file=>fs.existsSync(file));
    const original=fs.readFileSync(receipt,'utf8');
    try {
      fs.writeFileSync(receipt,JSON.stringify({...JSON.parse(original),token:'synthetic-wrong-owner'}));
      const forbidden=submit('req_follows_wrong_owner',prior);
      assert.notEqual(forbidden.status,0);
      assert.equal(JSON.parse(forbidden.stderr).requester_advice[0].code,'owner_access_unavailable');
    } finally { fs.writeFileSync(receipt,original); }
  } finally {
    if(server.exitCode===null)server.kill('SIGTERM');
    await closed;
    fs.rmSync(home,{recursive:true,force:true});
  }
});

test('a database already at schema 74 gains the follow-link table on open',async()=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'dalan-follows-upgrade-'));
  const file=path.join(home,'bridge.db');
  let store;
  try {
    // A database as the shipped schema-74 code leaves it: jobs exist, but there is no follow-link table.
    store=new Store(file);
    store.submit({schema_version:1,request_id:'req_upgrade_first',brief:'first job',inputs:[],expected_output:'One line',execution_scope:'read-only'},{mode:'none'},null,'owner');
    store.settlement.drain(); // anchor the clock: a reopened store with accepted work and no anchor holds new grants
    store.db.exec('DROP TABLE job_follows; PRAGMA user_version=74;');
    assert.equal(store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='job_follows'").get(),undefined);
    store.db.close();store=null;
    // Opening it again must create the follow-link table and advance the schema, then submit and read must work.
    store=new Store(file);
    assert.equal(store.db.prepare('PRAGMA user_version').get().user_version,92);
    assert.ok(store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='job_follows'").get());
    store.submit({schema_version:1,request_id:'req_upgrade_second',brief:'second job',inputs:[],expected_output:'One line',execution_scope:'read-only'},{mode:'none'},null,'owner');
    assert.equal(store.get('req_upgrade_second').request_id,'req_upgrade_second');
    assert.equal(store.get('req_upgrade_first').request_id,'req_upgrade_first');
    assert.equal(store.get('req_upgrade_first').assignment.brief,'first job');
  } finally {
    store?.db.close();
    fs.rmSync(home,{recursive:true,force:true});
  }
});

test('held followups become claimable in original order while the report-only recovery check is unverified',async()=>{
  const repo=path.resolve(new URL('..',import.meta.url).pathname);
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'dalan-held-recovery-'));
  const env={...fixtureEnv(home),DALAN_CONSUMER:'owner-digest',HOME:home,DALAN_HOME:home,DALAN_PORT:'0',
    DALAN_ALLOW_INSECURE_PUBLIC:'1',DALAN_BIND_HOST:'127.0.0.1'};
  let live, socket;
  async function start(){
    const child=spawn(process.execPath,['src/server.mjs'],{cwd:repo,env,stdio:['ignore','pipe','pipe']});
    const exited=new Promise(resolve=>child.once('exit',resolve));
    let out='',err='';
    child.stdout.on('data',chunk=>out+=chunk);
    child.stderr.on('data',chunk=>err+=chunk);
    live={child,exited};
    for(let i=0;i<400&&child.exitCode===null;i++){
      const port=/^MCP listening on 127\.0\.0\.1:(\d+)\r?$/m.exec(out)?.[1];
      socket=/^admin socket (.+)\r?$/m.exec(out)?.[1];
      if(port&&socket)return Number(port);
      await wait(25);
    }
    assert.fail('local fixture did not start: '+err.slice(-1200));
  }
  async function stop(){
    if(!live)return;
    if(live.child.exitCode===null&&live.child.signalCode===null)live.child.kill('SIGTERM');
    await live.exited;
    live=null;
  }
  const cli=(args,input)=>spawnSync(process.execPath,['bin/dalan.mjs',...args,'--json'],{cwd:repo,env,input,encoding:'utf8',timeout:10000});
  const output=result=>{assert.ifError(result.error);assert.equal(result.status,0,result.stdout+result.stderr);return JSON.parse(result.stdout);};
  const submit=(request_id,after)=>cli(['submit','--stdin','--queue-anyway',...(after?['--after',after]:[])],
    JSON.stringify({request_id,schema_version:1,brief:`Fixture ${request_id}`,inputs:[],expected_output:'One line',execution_scope:'read-only'}));
  const prior='req_recovery_prior',first='req_recovery_first',second='req_recovery_second';
  try {
    await start();
    output(submit(prior));
    assert.equal(output(submit(first,prior)).status,'held');
    assert.equal(output(submit(second,first)).status,'held');
    const config=['dalan','dot-bridge'].map(dir=>path.join(home,'.config',dir)).find(dir=>fs.existsSync(path.join(dir,'env')));
    const secret=/^BRIDGE_PATH_SECRET=(.+)$/m.exec(fs.readFileSync(path.join(config,'env'),'utf8'))[1];
    const operator=fs.readFileSync(path.join(config,'operator.key'),'utf8').trim();
    const catalog=await new Promise((resolve,reject)=>{
      const req=http.get({socketPath:socket,path:'/service-check',headers:{'x-operator-key':operator}},res=>{
        let text='';
        res.on('data',chunk=>text+=chunk);
        res.on('error',reject);
        res.on('end',()=>{try { assert.equal(res.statusCode,200); resolve(JSON.parse(text)); } catch(error){ reject(error); }});
      });
      req.on('error',reject);
    });
    await stop();
    // A real fixture catalog keeps verification postponed without extending the updater rollback fence.
    fs.writeFileSync(path.join(config,'service-catalog.json'),JSON.stringify({version:catalog.version,catalogs:catalog.catalogs}),{mode:0o600});
    const port=await start();
    const rpc=async(name,args)=>{
      const reply=await fetch(`http://127.0.0.1:${port}/${secret}/mcp`,{method:'POST',headers:{'content-type':'application/json'},
        body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})});
      const wire=await reply.json();
      assert.equal(wire.result?.isError,false,JSON.stringify(wire));
      return JSON.parse(wire.result.content[0].text);
    };
    const get=id=>output(cli(['get',id]));
    const expectQueued=async id=>{
      for(let i=0;i<20;i++){
        const info=get(id);
        if(info.status==='queued')return info;
        assert.equal(info.status,'held');
        await wait(100);
      }
      assert.fail(`${id} stayed held during recovery`);
    };
    const finish=async id=>{
      const claim=await rpc('claim',{request_id:id,claimant:'fixture'});
      await rpc('finish',{request_id:id,claim_id:claim.claim_id,outcome:'completed',result:'owned fixture result'});
    };
    // 0.9.95 is report-only: an unverified recovery point never refuses new work.
    assert.equal(output(submit('req_recovery_fresh')).status,'queued');
    assert.equal(get(first).status,'held');
    assert.equal(get(second).status,'held');
    await finish(prior);
    assert.equal((await expectQueued(first)).follows.request_id,prior);
    assert.equal(get(second).status,'held');
    await finish(first);
    assert.equal((await expectQueued(second)).follows.request_id,first);
    assert.equal(output(submit('req_recovery_still_fresh')).status,'queued');
  } finally {
    await stop();
    fs.rmSync(home,{recursive:true,force:true});
  }
});
