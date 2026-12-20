// A woken turn's read of its request ends the fetch watch at the real bridge's /get route, the recover read (peek=1 and
// receive=recover, what dalan_work_recover sends) included. Real Store and real bridge process.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {Store} from '../src/store.mjs';

const repo=path.resolve(new URL('..',import.meta.url).pathname);
const tmp=fs.mkdtempSync(path.join(process.env.TMPDIR??os.tmpdir(),'dalan-w2-fetch-'));
process.on('exit',()=>fs.rmSync(tmp,{recursive:true,force:true}));
const job=id=>({schema_version:1,request_id:id,brief:'fetch fixture',inputs:[],expected_output:'one result',execution_scope:'read-only'});

async function bridgeUp(prepare) {
  const home=path.join(tmp,'home'); fs.mkdirSync(path.join(home,'.local/share/dalan'),{recursive:true,mode:0o700});
  const env={...process.env,HOME:home,NO_COLOR:'1',DALAN_LEGACY_PROFILE:'1',DOT_BRIDGE_PORT:'0',DOT_BRIDGE_ALLOW_INSECURE_PUBLIC:'1',
    DOT_BRIDGE_BIND_HOST:'127.0.0.1',DOT_BRIDGE_T3_DRY_RUN:'1',DALAN_HOST_CHECKS:'0'};
  for(const k of ['DALAN_HOME','DALAN_WORKERS_FILE','CLAUDE_CODE_SESSION_ID','CODEX_THREAD_ID','DALAN_CONSUMER']) delete env[k];
  const dbFile=path.join(home,'.local/share/dalan/bridge.db');
  const prepared=new Store(dbFile); prepare(prepared); prepared.db.close();
  const service=spawn(process.execPath,['src/server.mjs'],{cwd:repo,env,stdio:['ignore','pipe','pipe']});
  let output='', errors='';
  await new Promise((resolve,reject)=>{
    service.stdout.on('data',b=>{ output+=b; if(output.includes('admin socket')) resolve(); });
    service.stderr.on('data',b=>{ errors+=b; });
    service.on('exit',()=>reject(new Error(`server exited early: ${errors}`)));
  });
  const socket=path.join(home,'.local/share/dalan/admin.sock');
  const call=(route,capability='owner-x')=>new Promise((resolve,reject)=>{
    const req=http.request({socketPath:socket,path:route,method:'GET',headers:{'x-owner-capability':capability}},res=>{
      let text=''; res.on('data',b=>{ text+=b; }); res.on('end',()=>resolve({status:res.statusCode,body:text}));
    });
    req.on('error',reject); req.end();
  });
  const stop=()=>new Promise(resolve=>{ service.once('exit',resolve); service.kill('SIGTERM'); setTimeout(()=>service.kill('SIGKILL'),3000).unref(); });
  const watches=()=>{ const s=new Store(dbFile); try { return Object.fromEntries(s.db.prepare('SELECT request_id,fetched_ms FROM w2_resume_fetch_watch').all().map(r=>[r.request_id,r.fetched_ms])); } finally { s.db.close(); } };
  return {call,stop,watches};
}

test('the recover read of a request ends its fetch watch; a refused read or a read of another request does not', async () => {
  const ids={woken:'req_w2fetch_woken_01',other:'req_w2fetch_other_01'};
  const bridge=await bridgeUp(store=>{
    const t=new Date().toISOString(), now=Date.now();
    for(const [name,id] of Object.entries(ids)) {
      store.submit(job(id),'none',null,'owner-x',false,null,'normal',null,undefined,null,'dot',null,'none',null,null,null,null,null,null,null,null,null,null,undefined,undefined,false,undefined,null,'session:claude:s1');
      store.db.prepare("UPDATE assignments SET status='finished' WHERE request_id=?").run(id);
      store.db.prepare('INSERT INTO claims(request_id,claimant,claim_id,claimed_at) VALUES(?,?,?,?)').run(id,'dot',`claim_${name}`,t);
      store.db.prepare("INSERT INTO reports(request_id,claim_id,outcome,summary,result,receipt_id,created_at) VALUES(?,?,'completed','s','r',?,?)").run(id,`claim_${name}`,`report_${name}`,t);
      store.db.prepare('INSERT INTO w2_resume_fetch_watch VALUES(?,?,?,?,?,NULL,NULL)').run(`eff_${name}`,id,'inst_1',now,now+600000);
    }
  });
  try {
    const reader=encodeURIComponent('session:claude:s1');
    const refused=await bridge.call(`/get?id=${ids.woken}&peek=1&receive=recover&reader=${reader}`,'owner-wrong');
    assert.ok(refused.status>=400,`a caller without the owner capability is refused (${refused.status})`);
    assert.equal(bridge.watches()[ids.woken],null,'a refused read does not end the watch');
    assert.equal((await bridge.call(`/get?id=${ids.woken}&peek=1&receive=recover&reader=${reader}`)).status,200);
    const after=bridge.watches();
    assert.equal(typeof after[ids.woken],'number','the recover read counts');
    assert.equal(after[ids.other],null,'another request stays open');
  } finally { await bridge.stop(); }
});
