// One GET /status reads the owner attention status once, and the unseen counts behind it at most once per status window.
// A real bridge process; a preload counts the SQL statements it prepares, so the test sees what /status really runs.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { UNSEEN_SQL } from '../src/owner-unseen.mjs';

const repo=path.resolve(new URL('..',import.meta.url).pathname);
const tmp=fs.mkdtempSync(path.join(process.env.TMPDIR??os.tmpdir(),'dalan-status-once-'));
process.on('exit',()=>fs.rmSync(tmp,{recursive:true,force:true}));
const home=path.join(tmp,'home'), counts=path.join(tmp,'prepared.log'), preload=path.join(tmp,'count-prepare.mjs');
fs.mkdirSync(home,{recursive:true});
// Appends one line per prepared statement that is one of the two this test watches.
fs.writeFileSync(preload,`import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
const watched={attention:${JSON.stringify("WHERE e.action_kind='attention' ORDER BY e.updated_ms DESC,e.effect_key LIMIT 20")},unseen:${JSON.stringify(UNSEEN_SQL.blocked_results)}};
const prepare=DatabaseSync.prototype.prepare;
DatabaseSync.prototype.prepare=function(sql,...rest){
  for(const [name,text] of Object.entries(watched)) if(typeof sql==='string'&&sql.includes(text)) fs.appendFileSync(process.env.STATUS_ONCE_LOG,name+'\\n');
  return prepare.call(this,sql,...rest);
};
`);
const env={...process.env,HOME:home,NO_COLOR:'1',DALAN_LEGACY_PROFILE:'1',DOT_BRIDGE_PORT:'0',DOT_BRIDGE_ALLOW_INSECURE_PUBLIC:'1',DOT_BRIDGE_BIND_HOST:'127.0.0.1',
  DOT_BRIDGE_T3_DRY_RUN:'1',DALAN_HOST_CHECKS:'0',STATUS_ONCE_LOG:counts,NODE_OPTIONS:`--import ${preload}`};
for(const k of ['DALAN_HOME','DALAN_WORKERS_FILE','npm_command','CLAUDE_CODE_SESSION_ID','CODEX_THREAD_ID','DALAN_CONSUMER']) delete env[k];
const tally=()=>{ const out={attention:0,unseen:0}; try { for(const line of fs.readFileSync(counts,'utf8').split('\n')) if(line) out[line]++; } catch {} return out; };

test('one /status reads attention once, and the unseen counts once per window',async()=>{
  const service=spawn(process.execPath,['src/server.mjs'],{cwd:repo,env,stdio:['ignore','pipe','pipe']});
  let output='',errors='';
  try {
    // The server prints where it put its admin socket; a long TMPDIR moves it, so the test reads it instead of guessing.
    const socket=await new Promise((resolve,reject)=>{
      service.stdout.on('data',b=>{ output+=b; const at=/admin socket (\S+)/.exec(output); if(at) resolve(at[1]); });
      service.stderr.on('data',b=>{ errors+=b; });
      service.on('exit',()=>reject(new Error(`server exited early: ${errors}`)));
    });
    const status=()=>new Promise((resolve,reject)=>{
      const req=http.request({socketPath:socket,path:'/status',method:'GET'},res=>{ let t=''; res.on('data',b=>{t+=b;}); res.on('end',()=>resolve({code:res.statusCode,body:JSON.parse(t)})); });
      req.on('error',reject); req.end();
    });
    const start=tally();
    const first=await status();
    assert.equal(first.code,200);
    const one=tally();
    assert.equal(one.attention-start.attention,1,'one /status read the owner attention status more than once');
    assert.equal(one.unseen-start.unseen,1,'the first /status computes the unseen counts once');
    assert.equal(first.body.owner_alert_channel,first.body.owner_attention.channel,'the channel comes from the same read');
    assert.match(first.body.owner_attention.unseen.computed_at,/^\d{4}-\d\d-\d\dT/,'status says when the unseen counts were computed');
    const second=await status();
    const two=tally();
    assert.equal(two.attention-one.attention,1);
    assert.equal(two.unseen-one.unseen,0,'a second /status inside the window computed the unseen counts again');
    assert.equal(second.body.owner_attention.unseen.computed_at,first.body.owner_attention.unseen.computed_at);
  } finally {
    await new Promise(resolve=>{ service.once('exit',resolve); service.kill('SIGTERM'); setTimeout(()=>service.kill('SIGKILL'),3000).unref(); });
  }
});
