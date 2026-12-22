#!/usr/bin/env node
// Without a word from the owner, a worker sees the tool list of the published 0.9.98, byte for byte: names, order,
// descriptions, fields. A hosted client can stop calling the bridge when any of it changes (src/worker-tool-list.mjs).
// The reference lists come from the packages on npm: `node scripts/worker-tool-list-test.mjs --capture PACKAGE_DIR > FILE`.
// Never capture a list again to make this test pass; give the new list its own name instead.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {workerGuidance} from '../src/store.mjs';
import {portFromListeningBanner} from '../src/test-support/port.mjs';

const root=path.resolve(new URL('..',import.meta.url).pathname);
const settings=['stable','questions-v1','batch-claim-v1','protocol-v0','legacy-v46'].flatMap(profile=>['0','1'].map(t3=>({name:`${profile} t3=${t3}`,profile,t3})));

// Start one bridge, read its tool list as the client receives it, stop it.
async function served(repo,{profile,t3},extra={},ask=null) {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'dalan-tool-list-'));
  fs.mkdirSync(path.join(home,'.config/dot-bridge'),{recursive:true,mode:0o700});
  const child=spawn(process.execPath,['src/server.mjs'],{cwd:repo,stdio:['ignore','pipe','pipe'],env:{...process.env,HOME:home,
    DALAN_CATALOG_PROFILE:profile,DALAN_ENABLE_T3_TOOLS:t3,DALAN_ENABLE_WORKSPACE:'1',DALAN_WORKER_TOOL_LIST:'',DALAN_LEGACY_PROFILE:'1',DOT_BRIDGE_PORT:'0',
    DOT_BRIDGE_AUTH_MODE:'',DOT_BRIDGE_ALLOW_INSECURE_PUBLIC:'1',DOT_BRIDGE_BIND_HOST:'127.0.0.1',...extra}});
  const closed=new Promise(resolve=>child.once('close',resolve));
  let out='',errors='';child.stderr.on('data',chunk=>{errors=(errors+chunk).slice(-3000);});
  try {
    const port=await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(new Error(`the bridge did not start: ${errors}`)),30_000);
      child.stdout.on('data',chunk=>{out+=chunk;const found=portFromListeningBanner(out);if(found){clearTimeout(timer);resolve(found);}});
      child.once('close',()=>{clearTimeout(timer);reject(new Error(`the bridge stopped: ${errors}`));});
    });
    const secret=fs.readFileSync(path.join(home,'.config/dot-bridge/env'),'utf8').match(/BRIDGE_PATH_SECRET=(.+)/)[1];
    const call=async(method,params={})=>{
      const response=await fetch(`http://127.0.0.1:${port}/${secret}/mcp`,{method:'POST',headers:{'content-type':'application/json'},
        body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})});
      return {text:await response.text()};
    };
    if(ask)return await ask(call);
    const {text}=await call('tools/list'),list=JSON.stringify(JSON.parse(text).result.tools);
    assert(text.includes(list),'the compared text is what the client received');
    return list;
  } finally {
    if(child.exitCode===null&&child.signalCode===null)child.kill('SIGTERM');
    const force=setTimeout(()=>child.kill('SIGKILL'),4000);await closed;clearTimeout(force);
    fs.rmSync(home,{recursive:true,force:true});
  }
}
const all=async(repo,extra)=>Object.fromEntries(await Promise.all(settings.map(async s=>[s.name,JSON.parse(await served(repo,s,extra))])));

if(process.argv[2]==='--capture')console.log(JSON.stringify(await all(path.resolve(process.argv[3])),null,1));
else {
  const reference=name=>JSON.parse(fs.readFileSync(path.join(root,`scripts/fixtures/worker-tools-${name}.json`),'utf8'));
  const old=reference('0.9.98'),newer=reference('0.9.99');
  assert.deepEqual(Object.keys(old),settings.map(s=>s.name));
  await Promise.all(settings.map(async s=>{
    assert.equal(await served(root,s),JSON.stringify(old[s.name]),`${s.name}: the default tool list changed; every hosted worker would have to be refreshed by hand`);
    assert.equal(await served(root,s,{DALAN_WORKER_TOOL_LIST:'0.9.99'}),JSON.stringify(newer[s.name]),`${s.name}: the 0.9.99 tool list changed`);
    if(s.profile!=='legacy-v46')assert.notEqual(JSON.stringify(old[s.name]),JSON.stringify(newer[s.name]));
  }));
  console.log(`PASS ${settings.length} settings serve the 0.9.98 tool list byte for byte, and the 0.9.99 list only when the owner asks for it`);

  // The instructions sent with every job are the same under both lists, so they may name a newer field only on a condition.
  for(const sentence of workerGuidance.split(/(?<=[.;])\s/).filter(text=>/note_acks|end_context|failure_type/.test(text)))
    assert.match(sentence,/only when those tools list/,'a worker with the 0.9.98 list is told to send a field that its list does not have');

  // A client that knows the newer fields may send them under the old list: the refusal below is about the unknown job, not the field.
  const live=settings.find(s=>s.name==='batch-claim-v1 t3=1');
  await served(root,live,{},async call=>{
    const send=async(field,value)=>(await call('tools/call',{name:'finish',arguments:{request_id:'req_not_there_1',claim_id:'claim_none',outcome:'failed',summary:'s',result:'r',[field]:value}})).text;
    const known=await send('failure_type','worker_blocked'),unknown=await send('made_up_field','x');
    assert.match(unknown,/made_up_field/);assert.doesNotMatch(known,/failure_type/);
  });
  console.log('PASS the newer fields are accepted under the 0.9.98 list');
  await assert.rejects(served(root,live,{DALAN_WORKER_TOOL_LIST:'0.9.97'}),/DALAN_WORKER_TOOL_LIST must be 0\.9\.98 or 0\.9\.99/);
  console.log('PASS an unknown list name stops the start with a plain message');
}
