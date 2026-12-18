// Stable root-owned wake runner shim (docs/operations.md, "Wake runner shim").
// Installed root-owned as /opt/dalan-wake/w2-wake-runner.mjs and run as the isolated
// `dalan-wake` account. This file changes only when its own interface changes: the
// allowlist format below, the installed paths, or the runner argv/stdin/stdout contract.
// Release-owned logic (src/w2-wake-runner.mjs in the release) may change every release
// without a sudo reinstall, because the shim starts it only after its sha256 matches
// the root-written, user-readable allowlist. Imports ONLY node: builtins.
import {createHash,randomBytes} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';

export const SHIM_INTERFACE=1;
export const INSTALLED_SHIM='/opt/dalan-wake/w2-wake-runner.mjs';
export const ALLOWLIST_PATH='/opt/dalan-wake/allowlist.json';
const EXIT={refused:3,usage:64,internal:70};
const sha256=bytes=>createHash('sha256').update(bytes).digest('hex');
const refuse=reason=>{ process.stdout.write(JSON.stringify({op:'error',error:'wake_runner_shim_refused',reason})+'\n'); process.exitCode=EXIT.refused; };

/** Read and validate the allowlist: {interface:1, logic:"/abs/path.mjs", sha256:["<hex>",...]}.
 *  It must be root-written (owner uid 0 unless a test names another expected owner) and not
 *  group/world writable, so the owner account whose code it gates cannot rewrite it. */
export function readAllowlist(file=process.env.DALAN_WAKE_SHIM_ALLOWLIST??ALLOWLIST_PATH,
  expectedOwnerUid=Number(process.env.DALAN_WAKE_SHIM_ALLOWLIST_OWNER_UID??0)) {
  const stat=fs.lstatSync(file);
  if(!stat.isFile()||stat.isSymbolicLink()) throw new Error('allowlist_not_regular_file');
  if(stat.uid!==expectedOwnerUid) throw new Error('allowlist_not_root_written');
  if((stat.mode&0o022)!==0) throw new Error('allowlist_writable_by_others');
  const value=JSON.parse(fs.readFileSync(file,'utf8'));
  if(value?.interface!==SHIM_INTERFACE||typeof value.logic!=='string'||!path.isAbsolute(value.logic)||
    !Array.isArray(value.sha256)||value.sha256.length===0||
    !value.sha256.every(h=>/^[0-9a-f]{64}$/.test(h))) throw new Error('allowlist_invalid');
  return value;
}

/** The verified logic bytes, or a refusal reason. Never returns unverified code. */
export function verifiedLogic(allowlist) {
  const bytes=fs.readFileSync(allowlist.logic);
  if(!allowlist.sha256.includes(sha256(bytes))) return {ok:false,reason:'logic_hash_not_allowlisted'};
  return {ok:true,bytes};
}

function stateDirFrom(argv) {
  const i=argv.indexOf('--state-dir');
  return i>=0&&argv[i+1]?argv[i+1]:'/var/lib/dalan-wake';
}

async function main() {
  let allowlist, verified;
  try { allowlist=readAllowlist(); verified=verifiedLogic(allowlist); }
  catch(error) { refuse(String(error?.message??error)); process.stdin.destroy(); return; }
  if(!verified.ok) { refuse(verified.reason); process.stdin.destroy(); return; }
  // Run exactly the bytes that were hashed: copy them into the runner's private state
  // directory (0700/0600) instead of re-opening the release path, so a swap of the
  // release file between hash and exec cannot change what runs.
  const dir=path.join(stateDirFrom(process.argv.slice(2)),'shim-logic');
  fs.mkdirSync(dir,{recursive:true,mode:0o700}); fs.chmodSync(dir,0o700);
  const file=path.join(dir,`logic-${process.pid}-${randomBytes(4).toString('hex')}.mjs`);
  fs.writeFileSync(file,verified.bytes,{mode:0o600});
  const child=spawn(process.execPath,[file,...process.argv.slice(2)],{stdio:'inherit',shell:false,env:process.env});
  const cleanup=()=>{ try { fs.unlinkSync(file); } catch {} };
  child.on('error',()=>{ cleanup(); refuse('logic_spawn_failed'); });
  child.on('close',(code,signal)=>{ cleanup(); process.exitCode=signal?EXIT.internal:(code??EXIT.internal); });
}

if(import.meta.url===`file://${process.argv[1]}`) main();
