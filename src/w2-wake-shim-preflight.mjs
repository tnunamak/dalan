// `dalan service update` preflight for the wake runner shim (docs/operations.md,
// "Wake runner shim"). The shim installed root-owned at /opt/dalan-wake/w2-wake-runner.mjs
// rarely changes; release logic changes freely behind its hash allowlist. When a release
// does change the shim, the update cannot install it without sudo, so preflight prints
// the exact one-line sudo step and pages the owner once per distinct release shim.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {ALLOWLIST_PATH,INSTALLED_SHIM,SHIM_INTERFACE} from './w2-wake-runner-shim.mjs';

const sha256=bytes=>createHash('sha256').update(bytes).digest('hex');
const readOrNull=file=>{ try { return fs.readFileSync(file); } catch { return null; } };
const shellQuote=value=>`'${String(value).replaceAll("'","'\\''")}'`;

/** Allowlist content for a release logic file, staged user-side for the sudo install. */
export function allowlistFor(logicFile) {
  return {interface:SHIM_INTERFACE,logic:path.resolve(logicFile),sha256:[sha256(fs.readFileSync(logicFile))]};
}

/** Compare the installed shim with the release's shim.
 *  Returns {status:'match'|'differs'|'not_installed', ...}. On 'differs' (or a missing
 *  shim beside an existing install directory) it stages the allowlist, builds the exact
 *  one-line sudo step, prints it via `print`, and pages the owner once per release-shim
 *  hash via `page` (marker file under `home`); repeat updates neither re-print as a page
 *  nor re-page, but still return the step. No installed shim and no install directory
 *  means wake isolation was never set up here: nothing to do. */
export function wakeShimPreflight({home,releaseShim,releaseLogic,installedShim=INSTALLED_SHIM,
  allowlistPath=ALLOWLIST_PATH,print=line=>console.error(line),page=null}={}) {
  const release=readOrNull(releaseShim);
  if(!release) return {status:'no_release_shim'};
  const installed=readOrNull(installedShim);
  if(installed&&sha256(installed)===sha256(release)) return {status:'match',shim_sha256:sha256(release)};
  if(!installed&&!fs.existsSync(path.dirname(installedShim))) return {status:'not_installed'};
  const stagedAllowlist=path.join(home,'wake-runner-allowlist.json');
  fs.mkdirSync(home,{recursive:true,mode:0o700});
  fs.writeFileSync(stagedAllowlist,JSON.stringify(allowlistFor(releaseLogic),null,2)+'\n',{mode:0o644});
  const sudoCommand=`sudo install -o root -g root -m 0644 ${shellQuote(path.resolve(releaseShim))} ${shellQuote(installedShim)} && sudo install -o root -g root -m 0644 ${shellQuote(stagedAllowlist)} ${shellQuote(allowlistPath)}`;
  const marker=path.join(home,`wake-shim-paged-${sha256(release).slice(0,16)}`);
  const first=!fs.existsSync(marker);
  print(`dalan: the wake runner shim changed in this release; wake records cannot be written until it is installed. Run exactly:\n${sudoCommand}`);
  let paged=false;
  if(first) {
    fs.writeFileSync(marker,sha256(release)+'\n',{mode:0o600});
    if(page) { page({title:'Wake runner shim needs one sudo install',sudo_command:sudoCommand,shim_sha256:sha256(release)}); paged=true; }
  }
  return {status:installed?'differs':'missing',shim_sha256:sha256(release),sudo_command:sudoCommand,
    staged_allowlist:stagedAllowlist,paged};
}
