// Names the administrator command that the wake runner needs (docs/operations.md, "Wake runner shim"), when the owner sets up
// waking: `dalan wake pair` and `dalan wake on`. An update does not ask. Every new version ends the qualification of waking, so
// the feature stands still after an update until the owner sets it up again, and that is when the command is of use.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {ALLOWLIST_PATH,INSTALLED_SHIM,SHIM_INTERFACE,parseAllowlist} from './w2-wake-runner-shim.mjs';

const sha256=bytes=>createHash('sha256').update(bytes).digest('hex');
const beside=name=>fileURLToPath(new URL(name,import.meta.url)); // this release's own file
const readOrNull=file=>{ try { return fs.readFileSync(file); } catch { return null; } };
const shellQuote=value=>`'${String(value).replaceAll("'","'\\''")}'`;

// Named through the service's `current` link, so the list stays right for each later version with the same bytes. Where the file
// lies carries no trust: the shim hashes the bytes that it reads and runs exactly those.
const throughCurrent=file=>path.resolve(file).replace(/\/versions\/[^/]+\/node_modules\/@tnunamak\/dalan\//,'/current/');

/** Allowlist content for a release logic file, staged user-side for the sudo install. */
export function allowlistFor(logicFile) {
  return {interface:SHIM_INTERFACE,logic:throughCurrent(logicFile),sha256:[sha256(fs.readFileSync(logicFile))]};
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
export function wakeShimPreflight({home,releaseShim=beside('./w2-wake-runner-shim.mjs'),releaseLogic=beside('./w2-wake-runner.mjs'),installedShim=INSTALLED_SHIM,
  allowlistPath=ALLOWLIST_PATH,print=line=>console.error(line)}={}) {
  const release=readOrNull(releaseShim);
  if(!release) return {status:'no_release_shim'};
  const installed=readOrNull(installedShim);
  if(!installed&&!fs.existsSync(path.dirname(installedShim))) return {status:'not_installed'};
  const shimHash=sha256(release);
  const shimMatches=Boolean(installed&&sha256(installed)===shimHash);
  const wanted=allowlistFor(releaseLogic);
  if(shimMatches&&installedAllowlistMatches(allowlistPath,wanted)) return {status:'match',shim_sha256:shimHash};
  const status=shimMatches?'allowlist_update_required':installed?'differs':'missing';
  const identity=sha256(JSON.stringify([status,shimHash,wanted]));
  const stagedAllowlist=path.join(home,`wake-runner-allowlist-${identity.slice(0,16)}.json`);
  fs.mkdirSync(home,{recursive:true,mode:0o700});
  fs.writeFileSync(stagedAllowlist,JSON.stringify(wanted,null,2)+'\n',{mode:0o644});
  const allowlistInstall=`sudo install -o root -g root -m 0644 ${shellQuote(stagedAllowlist)} ${shellQuote(allowlistPath)}`;
  const sudoCommand=shimMatches?allowlistInstall:
    `sudo install -o root -g root -m 0644 ${shellQuote(path.resolve(releaseShim))} ${shellQuote(installedShim)} && ${allowlistInstall}`;
  const reason=shimMatches?'the installed wake runner allowlist does not match this release':
    'the installed wake runner shim does not match this release';
  print(`dalan: ${reason}; wake records cannot be written until the owner installs the release configuration. Run exactly:\n${sudoCommand}`);
  return {status,shim_sha256:shimHash,sudo_command:sudoCommand,staged_allowlist:stagedAllowlist};
}
