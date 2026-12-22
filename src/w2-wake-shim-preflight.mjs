// `dalan service update` preflight for the wake runner shim (docs/operations.md,
// "Wake runner shim"). The shim installed root-owned at /opt/dalan-wake/w2-wake-runner.mjs
// rarely changes, but release logic needs a matching root-owned allowlist entry.
// Preflight stages what changed and tells the owner what to install.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {ALLOWLIST_PATH,INSTALLED_SHIM,SHIM_INTERFACE,parseAllowlist} from './w2-wake-runner-shim.mjs';
import {writeAtomic} from './as-files.mjs';

const sha256=bytes=>createHash('sha256').update(bytes).digest('hex');
const readOrNull=file=>{ try { return fs.readFileSync(file); } catch { return null; } };
const shellQuote=value=>`'${String(value).replaceAll("'","'\\''")}'`;

/** Allowlist content for a release logic file, staged user-side for the sudo install. */
export function allowlistFor(logicFile) {
  return {interface:SHIM_INTERFACE,logic:path.resolve(logicFile),sha256:[sha256(fs.readFileSync(logicFile))]};
}

// The shim already executes a verified private copy, so the release logic
// must be standalone. Keep the versioned bytes outside the pruned releases.
function stageReleaseLogic(home, releaseLogic) {
  const bytes=fs.readFileSync(releaseLogic), digest=sha256(bytes);
  const dir=path.resolve(home,'wake-runner-logic');
  fs.mkdirSync(dir,{recursive:true,mode:0o700});
  const directory=fs.lstatSync(dir);
  if(!directory.isDirectory()||directory.isSymbolicLink()||(directory.mode&0o077)!==0)
    throw new Error('The wake runner logic needs a private service-home directory.');
  const logic=path.join(dir,`${digest}.mjs`);
  const stat=fs.lstatSync(logic,{throwIfNoEntry:false});
  if(stat && (!stat.isFile() || stat.isSymbolicLink()))
    throw new Error('The wake runner logic path is not a regular file.');
  if(!stat || sha256(fs.readFileSync(logic))!==digest) writeAtomic(logic,bytes);
  return {interface:SHIM_INTERFACE,logic,sha256:[digest]};
}

function installedAllowlistMatches(file, wanted) {
  try {
    const stat=fs.lstatSync(file);
    if(!stat.isFile()||stat.isSymbolicLink()||stat.uid!==0||(stat.mode&0o022)!==0) return false;
    const seen=parseAllowlist(fs.readFileSync(file,'utf8'));
    return seen.logic===wanted.logic&&seen.sha256.includes(wanted.sha256[0]);
  } catch { return false; }
}

/** Stage a stale shim and/or allowlist, but never install either privileged file. */
export function wakeShimPreflight({home,releaseShim,releaseLogic,installedShim=INSTALLED_SHIM,
  allowlistPath=ALLOWLIST_PATH,print=line=>console.error(line),page=null}={}) {
  const release=readOrNull(releaseShim);
  if(!release) return {status:'no_release_shim'};
  const installed=readOrNull(installedShim);
  if(!installed&&!fs.existsSync(path.dirname(installedShim))) return {status:'not_installed'};
  const shimHash=sha256(release);
  const shimMatches=Boolean(installed&&sha256(installed)===shimHash);
  const wanted=stageReleaseLogic(home,releaseLogic);
  if(shimMatches&&installedAllowlistMatches(allowlistPath,wanted)) return {status:'match',shim_sha256:shimHash};
  const status=shimMatches?'allowlist_update_required':installed?'differs':'missing';
  const identity=sha256(JSON.stringify([status,shimHash,wanted]));
  const stagedAllowlist=path.join(home,`wake-runner-allowlist-${identity.slice(0,16)}.json`);
  fs.mkdirSync(home,{recursive:true,mode:0o700});
  fs.writeFileSync(stagedAllowlist,JSON.stringify(wanted,null,2)+'\n',{mode:0o644});
  const allowlistInstall=`sudo install -o root -g root -m 0644 ${shellQuote(stagedAllowlist)} ${shellQuote(allowlistPath)}`;
  const sudoCommand=shimMatches?allowlistInstall:
    `sudo install -o root -g root -m 0644 ${shellQuote(path.resolve(releaseShim))} ${shellQuote(installedShim)} && ${allowlistInstall}`;
  const marker=path.join(home,`wake-shim-paged-${identity.slice(0,16)}`);
  const reason=shimMatches?'the installed wake runner allowlist does not match this release':
    'the installed wake runner shim does not match this release';
  print(`dalan: ${reason}; wake records cannot be written until the owner installs the release configuration. Run exactly:\n${sudoCommand}`);
  let paged=false, pageFailed=false;
  if(page&&!fs.existsSync(marker)) {
    try {
      page({title:'Wake runner needs an owner install',sudo_command:sudoCommand,shim_sha256:shimHash});
      fs.writeFileSync(marker,identity+'\n',{mode:0o600});
      paged=true;
    } catch { pageFailed=true; }
  }
  return {status,shim_sha256:shimHash,sudo_command:sudoCommand,staged_allowlist:stagedAllowlist,paged,
    ...(pageFailed?{page_failed:true}:{})};
}
