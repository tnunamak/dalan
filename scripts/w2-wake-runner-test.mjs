import assert from 'node:assert/strict';
import {createPublicKey,verify} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn,spawnSync} from 'node:child_process';
import {test} from 'node:test';
import {skipCheck} from '../src/test-support/skipped-check.mjs';
import {fileURLToPath} from 'node:url';

const KEY1='eff_00000000000000a1',KEY2='eff_00000000000000a2',KEY9='eff_00000000000000a9',KEYR='eff_00000000000000ab';
const SESS='123e4567-e89b-42d3-a456-426614174000',STOP='f'.repeat(64);
const RUNNER=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../src/w2-wake-runner.mjs');
const TMP=path.join(os.homedir(),'.tmp'); fs.mkdirSync(TMP,{recursive:true});
// The owner sudo names when it runs the runner. Tests never inherit the caller's own SUDO_* variables.
const ME={SUDO_USER:os.userInfo().username,SUDO_UID:String(process.getuid())};
// A second real account (not the test's own), so a run under it cannot pass by matching a name the runner fixed in advance.
const OTHER={SUDO_USER:'nobody',SUDO_UID:spawnSync('id',['-u','nobody'],{encoding:'utf8'}).stdout.trim()};
const BASE_ENV=Object.fromEntries(Object.entries(process.env).filter(([k])=>!k.startsWith('SUDO_')));

/** Spawn the runner and drive its stdin/stdout as the bridge. `script(io)` gets {recv(),send(obj),close()}. */
function drive(args,script,{env={}}={}) {
  return new Promise(async resolve=>{
    const child=spawn(process.execPath,[RUNNER,...args],{env:{...BASE_ENV,...env},stdio:['pipe','pipe','pipe']});
    let buf='',err=''; const lines=[],waiters=[],seen=[]; let closed=false;
    const pump=()=>{ while(waiters.length&&(lines.length||closed)) waiters.shift()(lines.length?lines.shift():null); };
    child.stdout.on('data',c=>{ buf+=c; let i; while((i=buf.indexOf('\n'))>=0) { const l=buf.slice(0,i); buf=buf.slice(i+1); if(l) { const o=JSON.parse(l); seen.push(o); lines.push(o); } } pump(); });
    child.stderr.on('data',c=>{ err+=c; });
    child.stdin.on('error',()=>{});
    const io={recv:()=>new Promise(r=>{ waiters.push(r); pump(); }),send:o=>child.stdin.write(JSON.stringify(o)+'\n'),close:()=>child.stdin.end()};
    child.on('close',code=>{ closed=true; pump(); resolve({code,seen,err,last:seen.at(-1)}); });
    if(script) script(io).catch(e=>{ child.kill(); throw e; }); else io.close();
  });
}
const plain=async(args,env)=>{ const r=await drive(args,null,{env}); return r; };

async function fixture(t,{accept={ok:true}}={}) {
  const root=fs.mkdtempSync(path.join(TMP,'w2-runner-')); t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const stateDir=path.join(root,'state'), invocations=path.join(root,'invocations.log');
  const f={stateDir,root,invocations,pairedKeyPem:null,sessions:[]};
  f.fakeCli=path.join(root,'dalan.mjs');
  fs.writeFileSync(f.fakeCli,`import fs from 'node:fs';fs.appendFileSync(${JSON.stringify(invocations)},process.argv.slice(2).join(' ')+'\\n');
if(process.env.FAKE_DELIVER==='0'){process.exit(1);}console.log(JSON.stringify({state:'delivered',session_id:process.argv[4],effect_id:process.argv[5]}));`);
  // A stand-in `sudo` first on PATH: it logs its arguments and answers like the resume helper.
  f.sudoLog=path.join(root,'sudo.log'); const bin=path.join(root,'bin'); fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin,'sudo'),`#!/bin/sh\necho "$*" >> ${JSON.stringify(f.sudoLog)}\nprintf '{"state":"delivered","session_id":"%s","effect_id":"%s"}\n' "$5" "$6" \n`,{mode:0o755});
  f.sudoCalls=()=>fs.existsSync(f.sudoLog)?fs.readFileSync(f.sudoLog,'utf8').trim().split('\n'):[];
  f.path=`${bin}:${process.env.PATH}`;
  f.sd=['--state-dir',stateDir];
  f.pair=(env=ME)=>drive(['pair','--harness','claude','--isolation','isolated-account',...f.sd],async io=>{
    const req=await io.recv(); if(!req) return; f.pairReq=req; f.pairedKeyPem=req.receipt_public_key_pem;
    io.send({op:'paired',installation_id:'inst1',incarnation:3,kid:'kid1'}); },{env});
  // bridge script for start: handshake, then accept answer, then receipt_result
  f.start=(key=KEY1,{deliver=true,digest='D1',acceptReply=accept,stopAt=null,hold=null,ownerExec='direct',env={}}={})=>{
    const session={msgs:[]}; f.sessions.push(session);
    return drive(['start','--effect-key',key,'--generation','1','--body-digest',digest,'--session',SESS,'--stop-generation',STOP,
      '--prompt','go','--owner-exec',ownerExec,...f.sd],async io=>{
      session.hello=await io.recv(); if(!session.hello||stopAt==='hello') return io.close();
      session.nonce='n-'+key; io.send({op:'challenge',nonce:session.nonce});
      session.auth=await io.recv();
      if(stopAt==='refuse') { io.send({op:'refused',reason:'incarnation_superseded'}); return; }
      io.send({op:'credential',credential:'cred-1',expires_at:Date.now()+900000});
      const next=await io.recv(); session.next=next;
      if(next?.op==='bye') return;
      if(stopAt==='accept') return io.close();
      io.send(acceptReply.ok?{op:'accept_result',ok:true,stage:'host_accepted',acceptance_seq:7}
        :{op:'accept_result',ok:false,stage:'preaccept_rejected',reason:'permit_revoked'});
      session.receipt=await io.recv(); io.send({op:'receipt_result',ok:true});
    },{env:{DALAN_RESUME_RUN_CLI:f.fakeCli,FAKE_DELIVER:deliver?'1':'0',PATH:f.path,...env}});
  };
  f.invoked=()=>fs.existsSync(invocations)?fs.readFileSync(invocations,'utf8').trim().split('\n').length:0;
  return f;
}
const decode=signed=>JSON.parse(Buffer.from(signed.payload_b64,'base64url').toString());
const verifies=(pem,signed)=>verify(null,Buffer.from(signed.payload_b64,'base64url'),createPublicKey(pem),Buffer.from(signed.signature,'base64url'));

test('runner statically imports only node: builtins',()=>{
  const text=fs.readFileSync(RUNNER,'utf8');
  const specs=[...text.matchAll(/\bimport\s[^;]*?from\s*['"]([^'"]+)['"]/g)].map(m=>m[1]);
  assert.ok(specs.length>0);
  for(const s of specs) assert.match(s,/^node:/,`non-builtin import ${s}`);
  assert.equal(/\bimport\s*\(/.test(text),false); assert.equal(/\brequire\(/.test(text),false);
});

test('runner dynamically loads no other userland file',t=>{
  const probe=`const m=require('node:module');
if(typeof m.registerHooks!=='function'){console.log('NOHOOKS');process.exit(0);}
const urls=[];m.registerHooks({load(url,ctx,next){urls.push(url);return next(url,ctx);}});
process.argv[2]='status';process.argv.length=3;
process.on('exit',()=>{process.stderr.write('URLS '+JSON.stringify(urls)+'\\n');});
import(${JSON.stringify('file://'+RUNNER)});`;
  const r=spawnSync(process.execPath,['-e',probe,'status','--state-dir',path.join(TMP,'w2-runner-none')],{encoding:'utf8',timeout:10_000});
  assert.ifError(r.error);
  assert.equal(r.status,0,r.stderr);
  if(r.stdout.trim()==='NOHOOKS') {
    const reason='module.registerHooks is unavailable on this Node runtime';
    skipCheck('W2 runner dynamic load trace',reason);
    t.skip(reason);
    return;
  }
  const line=r.stderr.match(/^URLS (.*)$/m);
  assert.ok(line,'the child must produce a runtime module-load receipt');
  const urls=JSON.parse(line[1]).filter(u=>!u.startsWith('node:'));
  assert.deepEqual(urls,['file://'+RUNNER]);
});

test('pair speaks stdio, writes 0700/0600 state with no credential or token, prints no secrets',async t=>{
  const f=await fixture(t); const r=await f.pair();
  assert.equal(r.code,0); assert.deepEqual(r.seen.map(o=>o.op),['pair_request','done']);
  assert.deepEqual(Object.keys(r.last).sort(),['incarnation','installation_id','kid','op']);
  assert.equal(f.pairReq.os_uid,process.getuid()); assert.equal(f.pairReq.harness,'claude'); assert.equal(f.pairReq.isolation,'isolated-account');
  assert.equal(r.seen.map(o=>JSON.stringify(o)).join().includes('PRIVATE'),false);
  assert.equal(fs.statSync(f.stateDir).mode&0o777,0o700);
  assert.equal(fs.statSync(path.join(f.stateDir,'installation.json')).mode&0o777,0o600);
  const st=JSON.parse(fs.readFileSync(path.join(f.stateDir,'installation.json'),'utf8'));
  assert.deepEqual(Object.keys(st).sort(),['harness','incarnation','installation_id','isolation','kid','owner_account','owner_uid','private_key_pem']);
  assert.equal(st.owner_account,ME.SUDO_USER); assert.equal(st.owner_uid,process.getuid());
  const s=await plain(['status',...f.sd]); assert.equal(s.last.paired,true); assert.equal('credential_expires_at' in s.last,false);
});

test('start handshake: auth signature verifies, accept ok, delivered, signed receipt, local record',async t=>{
  const f=await fixture(t); await f.pair();
  const r=await f.start(); const se=f.sessions[0];
  assert.equal(r.code,0); assert.equal(r.last.stage,'receiver_stored'); assert.equal(f.invoked(),1);
  assert.deepEqual(se.hello,{op:'hello',installation_id:'inst1',incarnation:3,kid:'kid1',effect_key:KEY1});
  const authText=`dalan-w2-auth\n${se.nonce}\ninst1\n3\nkid1`;
  assert.equal(verify(null,Buffer.from(authText),createPublicKey(f.pairedKeyPem),Buffer.from(se.auth.signature,'base64url')),true);
  assert.deepEqual(se.next,{op:'accept',credential:'cred-1',effect_key:KEY1,generation:1,body_digest:'D1',session_id:SESS,stop_generation:STOP});
  assert.equal(se.receipt.op,'receipt'); assert.equal(verifies(f.pairedKeyPem,se.receipt),true);
  const payload=decode(se.receipt); assert.equal(payload.stage,'receiver_stored'); assert.equal(payload.receipt_id,r.last.receipt_id);
  assert.equal(payload.v,1); assert.deepEqual(Object.keys(payload),Object.keys(payload).slice().sort());
  assert.equal(fs.readdirSync(path.join(f.stateDir,'effects')).length,1);
  assert.ok(r.seen.every(o=>typeof o.op==='string'));
});

test('a second start with the same key says bye and neither accepts nor invokes again',async t=>{
  const f=await fixture(t); await f.pair(); await f.start();
  const r=await f.start(); const se=f.sessions[1];
  assert.equal(r.code,0); assert.equal(r.last.stage,'receiver_stored');
  assert.equal(se.next.op,'bye'); assert.equal(r.seen.some(o=>o.op==='accept'),false); assert.equal(f.invoked(),1);
});

test('a refused accept exits 3, never invokes, and sends a signed preaccept_rejected receipt',async t=>{
  const f=await fixture(t,{accept:{ok:false}}); await f.pair();
  const r=await f.start(); const se=f.sessions[0];
  assert.equal(r.code,3); assert.equal(r.last.stage,'preaccept_rejected'); assert.equal(f.invoked(),0);
  assert.equal(verifies(f.pairedKeyPem,se.receipt),true);
  assert.equal(decode(se.receipt).stage,'preaccept_rejected'); assert.equal(decode(se.receipt).reason,'permit_revoked');
});

test('a refused credential exits 3 before any accept',async t=>{
  const f=await fixture(t); await f.pair();
  const r=await f.start(KEYR,{stopAt:'refuse'});
  assert.equal(r.code,3); assert.equal(r.seen.some(o=>o.op==='accept'),false); assert.equal(f.invoked(),0);
});

test('stdin closing before the accept answer exits 2 as not_observed, writes no record, never invokes',async t=>{
  const f=await fixture(t); await f.pair();
  const r=await f.start(KEY9,{stopAt:'accept'});
  assert.equal(r.code,2); assert.equal(r.last.stage,'not_observed'); assert.equal(f.invoked(),0);
  assert.equal(fs.existsSync(path.join(f.stateDir,'effects')),false);
});

test('a failed owner run is uncertain, exit 2, never retried',async t=>{
  const f=await fixture(t); await f.pair();
  const r=await f.start(KEY2,{deliver:false});
  assert.equal(r.code,2); assert.equal(r.last.stage,'uncertain'); assert.equal(f.invoked(),1);
  assert.equal(decode(f.sessions[0].receipt).stage,'uncertain');
  const again=await f.start(KEY2); assert.equal(again.code,2); assert.equal(f.invoked(),1);
  assert.equal(again.seen.some(o=>o.op==='accept'),false);
});

function listing(dir) {
  const out={}; for(const e of fs.readdirSync(dir,{withFileTypes:true})) {
    const p=path.join(dir,e.name); out[p]=e.isDirectory()?listing(p):fs.statSync(p).mtimeMs; } return out;
}

test('query is read-only and answers not_observed or the signed stage',async t=>{
  const f=await fixture(t); await f.pair(); await f.start();
  const before=JSON.stringify(listing(f.stateDir));
  const q=(key,digest,id)=>plain(['query','--effect-key',key,'--generation','1','--body-digest',digest,'--query-id',id,'--session',SESS,...f.sd]);
  const unknown=await q('NOPE','D1','q1'); assert.equal(decode(unknown.last).stage,'not_observed');
  const mismatch=await q(KEY1,'OTHER','q2'); assert.equal(decode(mismatch.last).stage,'not_observed');
  const known=await q(KEY1,'D1','q3'); const p=decode(known.last);
  assert.equal(p.stage,'receiver_stored'); assert.equal(p.query_id,'q3'); assert.ok(p.receipt_id);
  assert.equal(verifies(f.pairedKeyPem,known.last),true);
  assert.equal(JSON.stringify(listing(f.stateDir)),before);
});

test('a 0644 state file is refused before any handshake',async t=>{
  const f=await fixture(t); await f.pair();
  fs.chmodSync(path.join(f.stateDir,'installation.json'),0o644);
  const r=await f.start();
  assert.equal(r.code,70); assert.equal(r.last.error,'installation_state_mode_unsafe'); assert.equal(r.seen.some(o=>o.op==='hello'),false);
});

test('start refuses malformed effect key, session or stop generation before any handshake',async t=>{
  const f=await fixture(t); await f.pair();
  const base={'effect-key':KEY1,generation:'1','body-digest':'D1',session:SESS,'stop-generation':STOP,prompt:'go','owner-exec':'direct'};
  for(const bad of [{'stop-generation':'4'},{'effect-key':'K1'},{session:'not-a-uuid'}]) {
    const a=Object.entries({...base,...bad}).flatMap(([k,v])=>[`--${k}`,v]);
    const r=await plain(['start',...a,...f.sd]);
    assert.equal(r.code,64); assert.equal(r.seen.some(o=>o.op==='hello'),false);
  }
});

// v3:490 the owner turn runs in the owner's own account: the one sudo named when the owner paired, never a fixed name.
test('the runner names no fixed owner account',()=>{
  const text=fs.readFileSync(RUNNER,'utf8');
  assert.equal(/OWNER_ACCOUNT\s*=/.test(text),false); assert.equal(/'-n',\s*'-u',\s*'/.test(text),false,'sudo -u takes a literal account');
});

test('isolated pairing without a sudo-named owner, or with one sudo did not name, is refused with a typed reason',async t=>{
  for(const [env,reason] of [[{},'owner_account_unknown'],[{SUDO_USER:ME.SUDO_USER},'owner_account_unknown'],
    [{SUDO_USER:ME.SUDO_USER,SUDO_UID:String(process.getuid()+1)},'owner_account_inconsistent'],
    [{SUDO_USER:'root',SUDO_UID:'0'},'owner_account_root']]) {
    const f=await fixture(t); const r=await f.pair(env);
    assert.equal(r.code,3,JSON.stringify(env)); assert.equal(r.last.error,reason,JSON.stringify(env));
    assert.equal(r.seen.some(o=>o.op==='pair_request'),false); assert.equal(fs.existsSync(path.join(f.stateDir,'installation.json')),false);
  }
});

test('a sudo start runs the owner turn as the account recorded at pair time',async t=>{
  const f=await fixture(t); await f.pair(OTHER);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.stateDir,'installation.json'),'utf8')).owner_account,'nobody');
  const r=await f.start(KEY1,{ownerExec:'sudo',env:OTHER});
  assert.equal(r.code,0); assert.equal(r.last.stage,'receiver_stored');
  assert.deepEqual(f.sudoCalls(),[`-n -u nobody /usr/local/libexec/dalan-wake/resume-claude ${SESS} ${KEY1} go`]);
});

test('a sudo start from an account other than the recorded owner is refused before any handshake',async t=>{
  const f=await fixture(t); await f.pair();
  for(const env of [OTHER,{SUDO_USER:'root',SUDO_UID:'0'},{}]) {
    const r=await f.start(KEY1,{ownerExec:'sudo',env});
    assert.equal(r.code,3); assert.match(r.last.error,/^owner_account_/); assert.equal(r.seen.some(o=>o.op==='hello'),false);
  }
  assert.deepEqual(f.sudoCalls(),[]);
});

test('a pairing saved before owners were recorded takes the owner from sudo at its next start and keeps it',async t=>{
  const f=await fixture(t); await f.pair();
  const file=path.join(f.stateDir,'installation.json'), st=JSON.parse(fs.readFileSync(file,'utf8'));
  delete st.owner_account; delete st.owner_uid; fs.writeFileSync(file,JSON.stringify(st)+'\n',{mode:0o600});
  const r=await f.start(KEY1,{ownerExec:'sudo',env:ME});
  assert.equal(r.code,0); assert.equal(r.last.stage,'receiver_stored');
  assert.deepEqual(f.sudoCalls(),[`-n -u ${ME.SUDO_USER} /usr/local/libexec/dalan-wake/resume-claude ${SESS} ${KEY1} go`]);
  const after=JSON.parse(fs.readFileSync(file,'utf8'));
  assert.equal(after.owner_account,ME.SUDO_USER); assert.equal(after.owner_uid,process.getuid());
  assert.equal(after.private_key_pem,st.private_key_pem); assert.equal(fs.statSync(file).mode&0o777,0o600);
  const other=await f.start(KEY2,{ownerExec:'sudo',env:OTHER});
  assert.equal(other.code,3); assert.equal(other.seen.some(o=>o.op==='hello'),false);
});
