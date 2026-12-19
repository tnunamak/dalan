// W2 wake installation runner logic (docs/design/target-architecture-v3.md:358,373,374). Release-owned: the stable
// root-owned shim (src/w2-wake-runner-shim.mjs, installed as /opt/dalan-wake/w2-wake-runner.mjs) starts this file as the
// isolated `dalan-wake` account only after its sha256 matches the root-written allowlist, so releases may change this
// file without a sudo reinstall. It stays one self-contained file importing ONLY node: builtins and nothing the owner
// can write beyond this verified copy. Do not add relative or package imports, or any dynamic module loading.
// The bridge is reached only as JSON lines on stdin/stdout (its owner routes sit on a 0600 unix socket this account cannot open).
import {createHash,createPrivateKey,generateKeyPairSync,randomBytes,sign as signBytes} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {spawn,spawnSync} from 'node:child_process';

const EXIT={ok:0,uncertain:2,refused:3,usage:64,internal:70};
const IO_TIMEOUT_MS=30*1000, OWNER_TIMEOUT_MS=60*1000;
const SUDO_HELPER='/usr/local/libexec/dalan-wake/resume-claude';
const STATE_FILE='installation.json';
const HELD_STAGES=new Set(['host_accepted','turn_started','receiver_stored','uncertain']);

const sha=value=>createHash('sha256').update(value).digest('hex');
const b64u=bytes=>Buffer.from(bytes).toString('base64url');
class Fail extends Error { constructor(code,exit,extra={}) { super(code); this.code=code; this.exit=exit; this.extra=extra; } }

// --- 0700/0600 state ---------------------------------------------------------------------------------------------------
function ensureDir(dir) { fs.mkdirSync(dir,{recursive:true,mode:0o700}); fs.chmodSync(dir,0o700); }
function writeAtomic(dir,name,value) {
  const file=path.join(dir,name), tmp=`${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  const fd=fs.openSync(tmp,'wx',0o600);
  try { fs.writeFileSync(fd,JSON.stringify(value)+'\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp,file);
  const dfd=fs.openSync(dir,'r'); try { fs.fsyncSync(dfd); } finally { fs.closeSync(dfd); }
}
function unsafe(stat) { return (stat.mode&0o077)!==0||(typeof process.getuid==='function'&&stat.uid!==process.getuid()); }
function readState(dir) {
  const file=path.join(dir,STATE_FILE);
  let dirStat, fileStat;
  try { dirStat=fs.statSync(dir); fileStat=fs.statSync(file); }
  catch(error) { if(error.code==='ENOENT') return null; throw error; }
  if((dirStat.mode&0o077)!==0||unsafe(fileStat)) throw new Fail('installation_state_mode_unsafe',EXIT.internal);
  return JSON.parse(fs.readFileSync(file,'utf8'));
}
const effectsDir=dir=>path.join(dir,'effects');
const effectName=key=>`${sha(key)}.json`;
function readEffect(dir,key) {
  const file=path.join(effectsDir(dir),effectName(key));
  try {
    if(unsafe(fs.statSync(file))) throw new Fail('installation_state_mode_unsafe',EXIT.internal);
    return JSON.parse(fs.readFileSync(file,'utf8'));
  } catch(error) { if(error.code==='ENOENT') return null; throw error; }
}
function writeEffect(dir,key,record) { ensureDir(effectsDir(dir)); writeAtomic(effectsDir(dir),effectName(key),record); }

// --- signing -----------------------------------------------------------------------------------------------------------
function canonical(value) {
  if(Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if(value&&typeof value==='object') return `{${Object.keys(value).filter(k=>value[k]!==undefined).sort()
    .map(k=>`${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  return JSON.stringify(value);
}
function signPayload(state,payload) {
  const bytes=Buffer.from(canonical(payload),'utf8');
  const signature=signBytes(null,bytes,createPrivateKey(state.private_key_pem));
  return {payload_b64:b64u(bytes),signature:b64u(signature),kid:state.kid};
}

// --- bridge channel: JSON lines on stdin/stdout -----------------------------------------------------------------------------
const send=obj=>process.stdout.write(JSON.stringify(obj)+'\n');
function lineReader(stream) {
  let buf='', closed=false; const lines=[], waiters=[];
  const pump=()=>{ while(waiters.length&&(lines.length||closed)) waiters.shift()(lines.length?lines.shift():null); };
  stream.setEncoding('utf8');
  stream.on('data',c=>{ buf+=c; let i; while((i=buf.indexOf('\n'))>=0) { const l=buf.slice(0,i).trim(); buf=buf.slice(i+1); if(l) lines.push(l); } pump(); });
  const end=()=>{ closed=true; pump(); };
  stream.on('end',end); stream.on('close',end); stream.on('error',end);
  /** Next parsed JSON object, or null on close, timeout or garbage. */
  return ms=>new Promise(resolve=>{
    const timer=setTimeout(()=>{ const i=waiters.indexOf(wake); if(i>=0) waiters.splice(i,1); resolve(null); },ms);
    const wake=line=>{ clearTimeout(timer); try { resolve(line===null?null:JSON.parse(line)); } catch { resolve(null); } };
    waiters.push(wake); pump();
  });
}
const readLine=lineReader(process.stdin);
const recv=()=>readLine(IO_TIMEOUT_MS);

// --- owner account (v3:490: the owner turn runs in the owner's own account) ---------------------------------------------
/** The account that ran this runner through sudo. sudo itself sets SUDO_USER/SUDO_UID from the authenticated invoker (the
 *  caller cannot choose them), and the sudoers rule lets only the owner run the runner, so this is the one owner source a
 *  caller cannot forge. The name must resolve to that uid in the system user database. */
function sudoOwner() {
  const name=process.env.SUDO_USER, uidText=process.env.SUDO_UID;
  if(!/^[A-Za-z0-9_][A-Za-z0-9_.@-]{0,255}$/.test(name??'')||!/^[0-9]{1,10}$/.test(uidText??'')) throw new Fail('owner_account_unknown',EXIT.refused);
  const uid=Number(uidText);
  if(uid===0) throw new Fail('owner_account_root',EXIT.refused);
  const id=spawnSync('id',['-u','--',name],{encoding:'utf8',shell:false,stdio:['ignore','pipe','ignore'],timeout:IO_TIMEOUT_MS});
  if(id.status!==0||id.stdout.trim()!==uidText) throw new Fail('owner_account_inconsistent',EXIT.refused);
  return {owner_account:name,owner_uid:uid};
}
/** The account a sudo start runs the owner turn as: the one recorded at pair time, and only for that same invoker. A pairing
 *  saved before owners were recorded takes it from sudo now and keeps it, so live installations survive the upgrade. */
function ownerAccount(state,stateDir) {
  const current=sudoOwner();
  if(state.owner_account===undefined) { writeAtomic(stateDir,STATE_FILE,{...state,...current}); return current.owner_account; }
  if(state.owner_account!==current.owner_account||state.owner_uid!==current.owner_uid) throw new Fail('owner_account_mismatch',EXIT.refused);
  return state.owner_account;
}

// --- owner turn --------------------------------------------------------------------------------------------------------
function runOwner(mode,{account,session,key,prompt}) {
  return new Promise(resolve=>{
    let command, args;
    if(mode==='sudo') { command='sudo'; args=['-n','-u',account,SUDO_HELPER,session,key,prompt]; }
    else {
      const cli=process.env.DALAN_RESUME_RUN_CLI;
      if(!cli) { resolve({delivered:false,why:'resume_cli_unset'}); return; }
      command=process.execPath; args=[cli,'resume-run','claude',session,key,prompt];
    }
    let out='', settled=false;
    const done=value=>{ if(!settled) { settled=true; resolve(value); } };
    let child;
    try { child=spawn(command,args,{stdio:['ignore','pipe','ignore'],shell:false}); }
    catch { done({delivered:false,why:'spawn_failed'}); return; }
    const timer=setTimeout(()=>{ try { child.kill('SIGKILL'); } catch {} done({delivered:false,why:'timeout'}); },OWNER_TIMEOUT_MS);
    child.stdout.on('data',c=>{ out+=c; });
    child.on('error',()=>{ clearTimeout(timer); done({delivered:false,why:'spawn_failed'}); });
    child.on('close',code=>{
      clearTimeout(timer);
      let parsed=null;
      for(const line of out.trim().split('\n').reverse()) { try { parsed=JSON.parse(line); break; } catch {} }
      done({delivered:code===0&&parsed?.state==='delivered'&&parsed.session_id===session&&parsed.effect_id===key,
        why:code===0?'input_not_observed':`exit_${code}`});
    });
  });
}

// --- commands ----------------------------------------------------------------------------------------------------------
async function pair(args,{stateDir}) {
  const harness=args.harness, isolation=args.isolation;
  if(!harness||!['isolated-account','same-uid'].includes(isolation)) throw new Fail('usage',EXIT.usage);
  // An isolated installation runs owner turns through sudo as the owner, so it pairs only when sudo names that owner. A
  // same-UID installation runs as the owner itself, without sudo, and records none.
  const owner=isolation==='isolated-account'?sudoOwner():{};
  const {publicKey,privateKey}=generateKeyPairSync('ed25519');
  send({op:'pair_request',receipt_public_key_pem:publicKey.export({type:'spki',format:'pem'}).toString(),os_uid:process.getuid(),harness,isolation});
  const reply=await recv();
  if(!reply) throw new Fail('not_observed',EXIT.uncertain,{stage:'not_observed'});
  if(reply.op!=='paired'||!reply.installation_id) throw new Fail('pair_refused',EXIT.refused,{reason:reply.reason??'unexpected_reply'});
  ensureDir(stateDir);
  writeAtomic(stateDir,STATE_FILE,{installation_id:reply.installation_id,incarnation:reply.incarnation,kid:reply.kid,
    private_key_pem:privateKey.export({type:'pkcs8',format:'pem'}).toString(),harness,isolation,...owner});
  return {out:{op:'done',installation_id:reply.installation_id,incarnation:reply.incarnation,kid:reply.kid},exit:EXIT.ok};
}

const notObserved=()=>({out:{op:'done',stage:'not_observed'},exit:EXIT.uncertain});

async function start(args,{stateDir}) {
  for(const k of ['effect-key','generation','body-digest','session','stop-generation','prompt','owner-exec']) if(args[k]===undefined) throw new Fail('usage',EXIT.usage);
  if(!['sudo','direct'].includes(args['owner-exec'])) throw new Fail('usage',EXIT.usage);
  const key=args['effect-key'], generation=Number(args.generation), digest=args['body-digest'], session=args.session;
  const stopGeneration=args['stop-generation'];
  if(!Number.isSafeInteger(generation)||!/^[0-9a-f]{64}$/.test(stopGeneration)||!/^eff_[0-9a-f]{16,64}$/.test(key)||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(session)) throw new Fail('usage',EXIT.usage);
  const state=readState(stateDir);
  if(!state) throw new Fail('not_paired',EXIT.internal);
  const account=args['owner-exec']==='sudo'?ownerAccount(state,stateDir):undefined;
  const common={installation_id:state.installation_id,incarnation:state.incarnation};
  send({op:'hello',...common,kid:state.kid,effect_key:key});
  const challenge=await recv();
  if(challenge?.op!=='challenge'||typeof challenge.nonce!=='string') return notObserved();
  const authText=`dalan-w2-auth\n${challenge.nonce}\n${state.installation_id}\n${state.incarnation}\n${state.kid}`;
  send({op:'auth',signature:b64u(signBytes(null,Buffer.from(authText,'utf8'),createPrivateKey(state.private_key_pem)))});
  const cred=await recv();
  if(cred?.op==='refused') return {out:{op:'done',stage:'refused',reason:String(cred.reason??'refused')},exit:EXIT.refused};
  if(cred?.op!=='credential'||typeof cred.credential!=='string') return notObserved();
  const held=readEffect(stateDir,key);
  if(held&&HELD_STAGES.has(held.stage)) {
    send({op:'bye'});
    return {out:{op:'done',stage:held.stage,...(held.receipt_id?{receipt_id:held.receipt_id}:{})},exit:held.stage==='receiver_stored'?EXIT.ok:EXIT.uncertain};
  }
  send({op:'accept',credential:cred.credential,effect_key:key,generation,body_digest:digest,session_id:session,stop_generation:stopGeneration});
  const accept=await recv();
  if(accept?.op!=='accept_result'||typeof accept.ok!=='boolean') return notObserved();
  const receipt=(stage,reason)=>({v:1,...common,kid:state.kid,effect_key:key,generation,body_digest:digest,stage,session_id:session,
    observed_at_ms:Date.now(),receipt_id:b64u(randomBytes(16)),...(accept.ok?{acceptance_seq:accept.acceptance_seq}:{}),
    ...(reason?{reason}:{})});
  const base={effect_key:key,generation,body_digest:digest,session_id:session,...(accept.ok?{acceptance_seq:accept.acceptance_seq}:{})};
  const finish=async(stage,reason,exit)=>{
    const payload=receipt(stage,reason), signed=signPayload(state,payload);
    writeEffect(stateDir,key,{...base,stage,...(reason?{reason}:{}),receipt_id:payload.receipt_id,...signed});
    send({op:'receipt',...signed});
    await recv(); // receipt_result: if it never comes, the bridge reads the local record back with `query`
    return {out:{op:'done',stage,receipt_id:payload.receipt_id,...(stage==='preaccept_rejected'?{reason}:{})},exit};
  };
  if(!accept.ok) return finish('preaccept_rejected',String(accept.reason??'rejected'),EXIT.refused);
  writeEffect(stateDir,key,{...base,stage:'host_accepted',acceptance_seq:accept.acceptance_seq});
  const ran=await runOwner(args['owner-exec'],{account,session,key,prompt:args.prompt});
  return finish(ran.delivered?'receiver_stored':'uncertain',ran.delivered?undefined:ran.why,ran.delivered?EXIT.ok:EXIT.uncertain);
}

function query(args,{stateDir}) {
  for(const k of ['effect-key','generation','body-digest','query-id']) if(args[k]===undefined) throw new Fail('usage',EXIT.usage);
  const state=readState(stateDir);
  if(!state) throw new Fail('not_paired',EXIT.internal);
  const key=args['effect-key'], generation=Number(args.generation), digest=args['body-digest'];
  const rec=readEffect(stateDir,key);
  const session=args.session;
  const known=rec&&rec.generation===generation&&rec.body_digest===digest&&rec.session_id===session;
  // Earlier runners called an input append turn_started. Preserve the old dedup fence, not the unsupported conclusion.
  const stage=known?(rec.stage==='turn_started'?'receiver_stored':rec.stage):'not_observed';
  const payload={v:1,query_id:args['query-id'],installation_id:state.installation_id,incarnation:state.incarnation,kid:state.kid,
    effect_key:key,generation,body_digest:digest,session_id:session,stage,
    ...(known&&rec.acceptance_seq!==undefined?{acceptance_seq:rec.acceptance_seq}:{}),
    ...(known&&rec.receipt_id?{receipt_id:rec.receipt_id}:{})};
  return {out:signPayload(state,payload),exit:EXIT.ok};
}

function status(_args,{stateDir}) {
  const s=readState(stateDir);
  if(!s) return {out:{paired:false},exit:EXIT.ok};
  return {out:{paired:true,installation_id:s.installation_id,incarnation:s.incarnation,kid:s.kid,isolation:s.isolation},exit:EXIT.ok};
}

function parseArgs(argv) {
  const [command,...rest]=argv, args={};
  for(let i=0;i<rest.length;i++) {
    if(!rest[i].startsWith('--')||i+1>=rest.length) throw new Fail('usage',EXIT.usage);
    args[rest[i].slice(2)]=rest[++i];
  }
  return {command,args};
}

async function main() {
  try {
    const {command,args}=parseArgs(process.argv.slice(2));
    const ctx={stateDir:args['state-dir']??'/var/lib/dalan-wake'};
    const table={pair,start,query,status};
    if(!Object.hasOwn(table,command??'')) throw new Fail('usage',EXIT.usage);
    const {out,exit}=await table[command](args,ctx);
    send(out); process.exitCode=exit;
  } catch(error) {
    const fail=error instanceof Fail?error:new Fail('internal_error',EXIT.internal,{detail:String(error?.code??error?.message??error)});
    send({op:'error',error:fail.code,...fail.extra}); process.exitCode=fail.exit;
  }
  process.stdin.destroy();
}
main();
