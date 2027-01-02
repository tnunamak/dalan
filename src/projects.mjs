import { githubFetchFailure } from './github-fetch-failure.mjs';
import { safeDiagnostic } from './diagnostic.mjs';
import { defaultPath,workspaceRoot } from './paths.mjs';
import { normalizeFirstPartyBuild } from './delegated-build-output-cache.mjs';
import { readEnv } from './env.mjs';
import { fetchMirror, firstDownload, hasPins } from './mirror-fetch.mjs';
import { downloadText, FIRST_DOWNLOAD_FOLDER, lineWasCut, ownWords, readStatus, safeDownload, stillRuns } from './first-download.mjs';
import { ghLoginHome } from './gh-env.mjs';
import { gitEnv } from './git-env.mjs';
import { writeAtomic } from './as-files.mjs';
import { redactSinkText } from './redaction.mjs';
import { HOST_BUDGET_CEILINGS, parseHostBudget } from './host-budget.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { isMainThread } from 'node:worker_threads';
import { assignmentInput, validRepo } from './assignment-input.mjs';
import { normalizeCompanion } from './check-companions.mjs';
import { setupInputsOk } from './prepared-env.mjs';

export { assignmentInput };

const mirrorRoot = worker => worker ? path.join(workspaceRoot(), 'mirrors', 'workers', safeWorker(worker)) : path.join(workspaceRoot(), 'mirrors');
function safeWorker(worker) { if(typeof worker!=='string'||!/^[a-z][a-z0-9_-]{0,31}$/.test(worker)) throw new Error('invalid verified worker');return worker; }
export const ownerChecksFile = () => readEnv('DALAN_CHECKS_FILE') || defaultPath(os.homedir(),'.config/dot-bridge/checks.json');
// Discovery reads only this allowlist. The integrator shares it so changes to
// discovery inputs or ecosystem lockfiles always require owner approval.
export const CHECK_INPUT_FILES = Object.freeze(['.dalan.json','.dot-bridge.json','package.json','package-lock.json','npm-shrinkwrap.json','pnpm-lock.yaml','yarn.lock','pyproject.toml','pytest.ini','uv.lock','Cargo.toml','Cargo.lock','go.mod','go.sum','Makefile']);
const checkMetadataFiles = new Set(CHECK_INPUT_FILES);
const CHECK_METADATA_MAX_BYTES = 1024 * 1024;

function runGit(args, opts = {}) {
  const result = spawnSync('git', args, { encoding: 'utf8', timeout: 30000, maxBuffer: 12 * 1024 * 1024, ...opts, env: gitEnv(opts.env) });
  if (result.error || result.status !== 0) throw new Error(`git failed: ${redactSinkText(result.stderr || result.error?.message || '').slice(0, 500)}`);
  return result.stdout.trim();
}

// Check definitions and detected project metadata come only from regular files directly inside the checkout. O_NOFOLLOW closes
// the lstat/open race for symlinks; reads are capped so discovery cannot allocate based on untrusted file size.
function openCheckMetadata(dir, name) {
  if (!checkMetadataFiles.has(name)) throw new Error('invalid check metadata path');
  let checkout;
  try { checkout = fs.realpathSync(dir); } catch { throw new Error('check metadata directory unavailable'); }
  const file = path.join(checkout, name);
  if (path.dirname(file) !== checkout) throw new Error('invalid check metadata path');
  let entry;
  try { entry = fs.lstatSync(file); } catch (error) { if (error.code === 'ENOENT') return null; throw new Error('cannot inspect check metadata'); }
  if (entry.isSymbolicLink()) throw new Error('check metadata symlinks are not allowed');
  if (!entry.isFile()) throw new Error('check metadata must be a regular file');
  let fd;
  try {
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
    fd = fs.openSync(file, flags);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error('check metadata must be a regular file');
    return { fd, size: stat.size };
  } catch (error) {
    if (fd !== undefined) fs.closeSync(fd);
    if (error.code === 'ELOOP') throw new Error('check metadata symlinks are not allowed');
    if (error.message === 'check metadata must be a regular file') throw error;
    throw new Error('cannot open check metadata');
  }
}

function hasCheckMetadata(dir, name) {
  const opened = openCheckMetadata(dir, name);
  if (!opened) return false;
  fs.closeSync(opened.fd);
  return true;
}

function readCheckMetadata(dir, name, maxBytes = CHECK_METADATA_MAX_BYTES) {
  const opened = openCheckMetadata(dir, name);
  if (!opened) return null;
  try {
    if (opened.size > maxBytes) throw new Error('check metadata exceeds the size limit');
    const bytes = Buffer.allocUnsafe(maxBytes + 1);
    const count = fs.readSync(opened.fd, bytes, 0, bytes.length, 0);
    if (count > maxBytes) throw new Error('check metadata exceeds the size limit');
    return bytes.subarray(0, count).toString('utf8');
  } catch (error) {
    if (error.message === 'check metadata exceeds the size limit') throw error;
    throw new Error('cannot read check metadata');
  } finally { fs.closeSync(opened.fd); }
}

function parseCheckMetadata(text) {
  try { return JSON.parse(text); } catch { throw new Error('invalid check metadata JSON'); }
}

export function githubAuthRecovery(error) {
  if (githubFetchFailure(error?.message) !== 'auth') return null;
  return Object.assign(new Error('GitHub authentication failed or the repository is not visible to the bridge service. Run `gh auth status` and `gh auth login` as the bridge service user with access to the repository. If the service already uses GH_TOKEN, check that credential instead.'), { code: 'DOT_BRIDGE_INFRASTRUCTURE', github_failure:'auth' });
}



export function loadCapacity(file = defaultPath(os.homedir(),'.config/dot-bridge/limits.json'), ownerUid = process.getuid?.()) {
  // Same owner-file checks as ownerChecks (M-208): lstat, O_NOFOLLOW open, then
  // re-verify the opened file; parse failures are a typed LimitsPolicyError.
  const typed = (message, cause) => Object.assign(new Error(message, cause ? { cause } : undefined), { name: 'LimitsPolicyError', code: 'LIMITS_POLICY_INVALID' });
  let entry;
  try { entry = fs.lstatSync(file); } catch (error) { if (error.code === 'ENOENT') return 1; throw typed('cannot read limits policy', error); }
  if (!entry.isFile() || entry.isSymbolicLink() || entry.uid !== ownerUid) throw typed('limits policy must be an owner-owned mode-0600 regular file');
  if ((entry.mode & 0o777) !== 0o600) throw typed('limits policy must be mode 0600');
  let fd, policy;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== ownerUid || stat.dev !== entry.dev || stat.ino !== entry.ino) throw typed('limits policy must be an owner-owned mode-0600 regular file');
    if ((stat.mode & 0o777) !== 0o600) throw typed('limits policy must be mode 0600');
    if (stat.size > 1024 * 1024) throw typed('limits policy exceeds the size limit');
    const bytes = Buffer.alloc(stat.size + 1);
    const count = fs.readSync(fd, bytes, 0, bytes.length, 0);
    if (count > 1024 * 1024) throw typed('limits policy exceeds the size limit');
    try { policy = JSON.parse(bytes.subarray(0, count).toString('utf8')); } catch (error) { throw typed('invalid limits policy JSON', error); }
    if (!policy || Array.isArray(policy) || typeof policy !== 'object') throw typed('invalid limits policy JSON');
  } catch (error) {
    if (error.code === 'LIMITS_POLICY_INVALID') throw error;
    if (error.code === 'ELOOP') throw typed('limits policy must be an owner-owned mode-0600 regular file', error);
    throw typed('cannot read limits policy', error);
  } finally { if (fd !== undefined) fs.closeSync(fd); }
  const value = policy.max_claimed_outer_assignments ?? 1;
  if (!Number.isInteger(value) || value < 1 || value > 10) throw new Error('invalid max_claimed_outer_assignments');
  return value;
}

// Every punctuation character has its own escape in uppercase GitHub names.
const cloneKeyEscape = { '/': '_S', '-': '_H', '.': '_D', '_': '_U' };

export function githubCloneOverrideKey(repo) {
  return `DALAN_GITHUB_REPO_URL_${repo.toUpperCase().replace(/[/._-]/g, char => cloneKeyEscape[char])}`;
}

function cloneUrl(repo) {
  const key = githubCloneOverrideKey(repo);
  let value = readEnv(key);
  if (!value) {
    const legacy = readEnv(`DALAN_GITHUB_URL_${repo.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`);
    if (legacy && !/^[a-z0-9]+\/[a-z0-9]+$/i.test(repo)) {
      throw Object.assign(new Error(`Ambiguous legacy GitHub clone override for ${repo}. Set ${key} to bind the URL to this repository.`), { code: 'DOT_BRIDGE_INFRASTRUCTURE' });
    }
    value = legacy || `${process.env.GITHUB_CLONE_BASE_URL || 'https://github.com'}/${repo}.git`;
  }
  if (/^https:\/\/[^/@\s]+@/.test(value)) throw new Error('GitHub clone URL must not embed credentials');
  return value;
}

// Git asks this script for the password. The bridge runs with its own HOME, where gh knows no login, so for github.com
// that one gh call gets the home of the real user (a login in the Mac Keychain is found by HOME, not by GH_CONFIG_DIR).
// Any other host is asked for as before: a clone override must never receive the user's GitHub login.
const ASKPASS = `#!/bin/sh
case "$1" in
  *Username*) printf "x-access-token\\n" ;;
  "Password for 'https://x-access-token@github.com'"*)
    if [ -n "$DALAN_GH_HOME" ]; then HOME="$DALAN_GH_HOME"; GH_HOST=github.com; export HOME GH_HOST; fi
    exec gh auth token ;;
  *Password*) exec gh auth token ;;
esac
`;
export function hostGitEnv(base = process.env, userHome) {
  const askpass = path.join(workspaceRoot(), 'github-askpass');
  fs.mkdirSync(workspaceRoot(), { recursive: true, mode: 0o700 });
  writeAtomic(askpass, ASKPASS, { mode: 0o700 });
  // Always set, so that an inherited value is never used. It is a path, never a login.
  return { ...base, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: askpass, DALAN_GH_HOME: ghLoginHome(base, userHome) ?? '' };
}

export function mirrorPath(repo,{worker}={}) {
  if (!validRepo(repo)) throw new Error('invalid github_repo');
  const [owner, name] = repo.split('/');
  return path.join(mirrorRoot(worker), owner, `${name}.git`);
}


const COMPLETENESS_MAX_BUFFER = 32 * 1024 * 1024;

// Proves the pinned commit and every tree and blob under it are present in the mirror. A commit object alone is not
// enough: a mirror can hold the commit and lack an object below it, and the job then fails later in the scope scan.
// `remainingMs`, when given, is the time left of the caller's one overall deadline: each Git probe gets at most that
// much (and never more than its own 30 s), and none starts once it is spent (reported as verification unavailable).
export function verifyFetchedCommit(mirror, sha, label, remainingMs = null) {
  // A promisor remote must not fetch lazily inside admission; a missing object stays missing.
  const base = { encoding: 'utf8', maxBuffer: COMPLETENESS_MAX_BUFFER, env: { ...gitEnv(), GIT_NO_REPLACE_OBJECTS: '1' } };
  const probe = () => {
    const timeout = Math.floor(Math.min(30000, remainingMs === null ? Infinity : remainingMs()));
    if (!(timeout >= 1)) throw Object.assign(new Error('GitHub revision verification unavailable: the overall time limit was reached'), { code: 'DOT_BRIDGE_INFRASTRUCTURE' });
    return { ...base, timeout };
  };
  const result = spawnSync('git', ['-C', mirror, 'rev-parse', '--quiet', '--verify', `${sha}^{commit}`], { ...probe(), maxBuffer: 1024 });
  if (!result.error && (result.status === 1 || result.status === 0 && result.stdout.trim() !== sha)) throw Object.assign(new Error(`${label} SHA does not identify a fetched GitHub commit`), { code: 'DOT_BRIDGE_INVALID_INPUT' });
  if (result.error || result.status !== 0) throw Object.assign(new Error('GitHub revision verification unavailable'), { code: 'DOT_BRIDGE_INFRASTRUCTURE' });
  const unavailable = error => Object.assign(new Error(error?.code === 'ENOBUFS' || error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
    ? `GitHub mirror completeness verification unavailable: the ${label} tree listing exceeds ${COMPLETENESS_MAX_BUFFER / 1024 / 1024} MiB`
    : error?.code === 'ETIMEDOUT' ? `GitHub mirror completeness verification unavailable: the ${label} check timed out`
      : 'GitHub mirror completeness verification unavailable'), { code: 'DOT_BRIDGE_INFRASTRUCTURE' });
  // The requester cannot repair the bridge's mirror, so this is an infrastructure fault, not an input error.
  const missing = (type, oid, file) => Object.assign(new Error(`${label} SHA ${sha}: the bridge's mirror is incomplete: missing ${type} ${oid} for ${file} under the pinned commit.`), { code: 'DOT_BRIDGE_INFRASTRUCTURE', mirrorIncomplete: true });
  // -z preserves paths with whitespace; -t includes tree OIDs for diagnostics. Gitlinks belong to another repository;
  // symlinks are ordinary blob objects, never filesystem targets to follow.
  const listing = spawnSync('git', ['-C', mirror, 'ls-tree', '-r', '-t', '-z', sha], probe());
  // Half a million files make a list that is too long to hold here. Git then answers alone, without a list; only the name of what is
  // missing cannot be told in that case.
  if (listing.error?.code === 'ENOBUFS') {
    const whole = spawnSync('git', ['-C', mirror, 'rev-list', '--objects', '--no-walk', '--quiet', sha], probe());
    if (!whole.error && whole.status === 0) return;
    const [, type, oid] = /missing (blob|tree) object '([a-f0-9]{40})'|bad (tree) object ([a-f0-9]{40})/.exec(whole.stderr || '')?.filter(Boolean) ?? [];
    throw oid ? missing(type, oid, 'a file or folder') : unavailable(whole.error);
  }
  if (listing.error) throw unavailable(listing.error);
  const entries = (listing.stdout || '').split('\0').filter(Boolean).map(entry => {
    const match = /^(\d{6}) (blob|tree|commit) ([a-f0-9]{40})\t([\s\S]*)$/.exec(entry);
    if (!match) throw unavailable();
    return { type: match[2], oid: match[3], file: match[4] };
  }).filter(entry => entry.type !== 'commit');
  if (listing.status !== 0) {
    // Git versions word this differently: "Could not read <oid>", "unable to read tree (<oid>)", "not a tree object".
    const oid = /(?:unable to read tree|not a tree object|could not read)\s*\(?([a-f0-9]{40})\)?/i.exec(listing.stderr || '')?.[1];
    if (!oid) throw unavailable();
    const entry = entries.find(entry => entry.oid === oid);
    throw missing('tree', oid, entry?.file || 'the root tree');
  }
  // Identical files share one object; check each object once.
  const unique = [...new Map(entries.map(entry => [entry.oid, entry])).values()];
  if (!unique.length) return;
  // One batch process, fed through stdin rather than one process per object.
  const batch = spawnSync('git', ['-C', mirror, 'cat-file', '--batch-check'], { ...probe(), input: unique.map(entry => entry.oid).join('\n') + '\n' });
  if (batch.error || batch.status !== 0) throw unavailable(batch.error);
  const lines = batch.stdout.trimEnd().split('\n');
  if (lines.length !== unique.length) throw unavailable();
  for (let i = 0; i < unique.length; i++) {
    const entry = unique[i];
    if (lines[i] === `${entry.oid} missing`) throw missing(entry.type, entry.oid, entry.file);
    if (!lines[i].startsWith(`${entry.oid} ${entry.type} `) || !/^\d+$/.test(lines[i].split(' ')[2] || '')) throw unavailable();
  }
}

// A worker mirror contains only host-prepared objects. Managed Git writes publish new files;
// a changed pack or loose-object directory invalidates cached completeness, including eviction.
const verifiedMirrors=new Map();
function objectStoreVersion(mirror) {
  const objects=path.join(mirror,'objects'),pack=path.join(objects,'pack');
  const stamp=file=>{
    const {ino,ctimeNs,size}=fs.statSync(file,{bigint:true});
    return `${ino}:${ctimeNs}:${size}`;
  };
  const loose=fs.readdirSync(objects).filter(name=>/^[0-9a-f]{2}$/.test(name)).sort();
  const packs=fs.readdirSync(pack).sort();
  return [stamp(mirror),stamp(objects),stamp(pack),...loose.map(name=>stamp(path.join(objects,name))),
    ...packs.map(name=>stamp(path.join(pack,name)))].join(',');
}

// The exact worker/repo/base/head proof is separate from repository authorization.
// No prompt, fetch or other repair is allowed in offers and claims.
export function pinnedMirrorReady(assignment,worker) {
  if(!assignment?.inputs?.some(input=>input?.github_repo!==undefined)) return true;
  let mirror;
  try {
    const input=assignmentInput(assignment);
    mirror=mirrorPath(input.github_repo,{worker});
    const key=JSON.stringify([input.base_sha,input.head_sha??null]);
    // A fetch for another job may add objects while this check runs. Then the check says nothing either way: run it again.
    for(let turn=0;turn<5;turn++) {
      const version=objectStoreVersion(mirror);
      // An alternate object store can change independently of this mirror.
      const hasAlternates=fs.existsSync(path.join(mirror,'objects','info','alternates'));
      let entry=verifiedMirrors.get(mirror);
      if(!entry||entry.version!==version||hasAlternates) {
        entry={version,pins:new Map()};
        verifiedMirrors.set(mirror,entry);
      }
      if(entry.pins.has(key)) return entry.pins.get(key);
      let ready=false;
      try {
        verifyFetchedCommit(mirror,input.base_sha,'base');
        if(input.head_sha&&input.head_sha!==input.base_sha) verifyFetchedCommit(mirror,input.head_sha,'head');
        ready=true;
      } catch { /* an unavailable mirror must stay out of the offer set */ }
      if(objectStoreVersion(mirror)!==version) continue;
      entry.pins.set(key,ready);
      return ready;
    }
    return false;
  } catch {
    if(mirror) verifiedMirrors.delete(mirror);
    return false;
  }
}

// A mirror that holds nothing yet. One that lost a part has content, and the ordinary fetch repairs it.
function isEmptyMirror(mirror) {
  try {
    if (!fs.readdirSync(path.join(mirror, 'objects')).some(name => /^[a-f0-9]{2}$/.test(name)) && !fs.readdirSync(path.join(mirror, 'objects', 'pack')).some(name => name.endsWith('.pack'))) return true;
    // Objects without any name: a download that stopped just before it gave them one, or a copy that lost its names.
    return fs.existsSync(path.join(mirror, FIRST_DOWNLOAD_FOLDER));
  } catch (error) { return error.code === 'ENOENT'; }
}
// How long a caller waits for a first download. A send answers inside the time that every sender gives it (20 seconds at least),
// says how far the download is, and is sent again; the download itself goes on meanwhile. A caller in the main thread cannot come back.
const FIRST_WAIT_MS = 12000, FIRST_WAIT_MAIN_MS = 120000;
// New commits of a repository that is here usually come in one ordinary fetch, in seconds. One that takes longer, or is cut, starts at
// zero each time; so the steps take over, which keep what has arrived.
const ORDINARY_MS = 40000;

export function prepareGithubRepo(input,{worker}={}) {
  requireGithubAvailable();
  const mirror = mirrorPath(input.github_repo,{worker});
  fs.mkdirSync(path.dirname(mirror), { recursive: true, mode: 0o700 });
  const env = hostGitEnv();
  const url = cloneUrl(input.github_repo);
  // Fetch attempts isolate temporary packs and publish complete objects before refs.
  // Leave time for pin/tree validation inside the 180-second admission scan.
  // The fetch and its corruption retry share this budget and settle all writers.
  // The completeness repair below fetches a second time; both fetches share one 120-second budget.
  const pins=[['base',input.base_sha],...(input.head_sha?[['head',input.head_sha]]:[])];
  const deadline=performance.now()+120000;
  // One process at a time fetches into a mirror, and another one is refused at once. A send's admission scan runs in its
  // own thread and waits its turn there, within the same budget; the server's own thread never waits.
  // A mirror without content gets its first download in steps that stay, without this limit; nothing is refused because of its size.
  const waitMs=isMainThread?FIRST_WAIT_MAIN_MS:FIRST_WAIT_MS, firstUntil=performance.now()+waitMs;
  const wanted=pins.map(([,sha])=>sha);
  let inSteps=false;
  const fetchInTurn = options => {
    for(let pause=100;;pause=Math.min(1000,pause*2)) {
      try {
        if(options?.refetch!==true) {
          const here=hasPins(mirror,wanted);
          // A download for other commits can hold the lock for hours. A job whose commits are here does not wait for it.
          if(here&&stillRuns(readStatus(mirror))) return null;
          if(!here&&(inSteps||isEmptyMirror(mirror))) {
            const status=firstDownload(mirror, url, env, wanted, Math.max(0,firstUntil-performance.now()));
            if(status) return status;
            if(hasPins(mirror,wanted)) return null;
          }
        }
        const left=Math.floor(deadline-performance.now()), usual=options?.refetch!==true&&!isMainThread;
        fetchMirror(mirror, url, env, usual?Math.min(left,ORDINARY_MS):left, wanted, options);
        return null;
      }
      catch(error) {
        const busy=error.message.includes('mirror fetch already in progress');
        // One change to the steps for each call: what stops them is then the answer.
        if(!busy&&!inSteps&&options?.refetch!==true&&!ownWords(error.message)&&!hasPins(mirror,wanted)&&(lineWasCut(error.message)||error.message.includes('mirror fetch timed out'))) { inSteps=true; continue; }
        if(isMainThread||!busy||deadline-performance.now()<=pause+1000) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,pause);
      }
    }
  };
  const fetch = options => {
    const budget=Math.floor(deadline-performance.now());
    if(budget<=0) throw Object.assign(new Error('GitHub mirror fetch timed out before the incomplete mirror could be refetched'),{code:'DOT_BRIDGE_INFRASTRUCTURE'});
    let status;
    try { status=fetchInTurn(options); }
    catch (error) {
      const lines=String(error.message).split(/\r?\n/);
      const missing=pins.find(([,sha])=>lines.some(line=>line.endsWith(`not our ref ${sha}`)||line.endsWith(`couldn't find remote ref ${sha}`)));
      if(missing) throw Object.assign(new Error(`${missing[0]} SHA cannot be fetched from the GitHub repository`),{code:'DOT_BRIDGE_INVALID_INPUT',pinnedSourceUnavailable:true});
      const recovery = githubAuthRecovery(error);
      if (recovery) throw recovery;
      const own = ownWords(error.message);
      if (own) throw Object.assign(new Error(own), { code: 'DOT_BRIDGE_INFRASTRUCTURE' });
      // Provider output can include private URLs, paths, or credentials. Keep
      // the recovery messages we own and use a fixed fallback for other errors.
      const reason = [
        'mirror fetch already in progress',
        'mirror fetch ownership receipt missing or corrupt',
        'mirror fetch timed out',
        'git rev-list printed nothing for 600 seconds',
        'git log printed nothing for 600 seconds',
        'git unpack-objects printed nothing for 600 seconds',
        'fetch writers still settling',
        'Mirror fetch requires Python 3.8+ on Linux or macOS',
      ].find(message => lines.some(line => line.includes(message)));
      // A repository on this computer (the trial's example) has no provider whose output must stay private, so its reason is shown.
      if (!reason && path.isAbsolute(url)) throw Object.assign(new Error(`The copy of the repository on this computer failed: ${safeDiagnostic(error.message.replace(/\s+/g, ' '), 400)}`), { code: 'DOT_BRIDGE_INFRASTRUCTURE' });
      const githubFailure=githubFetchFailure(error.message);
      const detail={rate_limit:'GitHub’s rate limit has been reached.',network:'The connection to GitHub failed.',unknown:'GitHub mirror fetch failed. Dalan cannot tell why from the download alone.'}[githubFailure];
      throw Object.assign(new Error(reason || detail), { code: 'DOT_BRIDGE_INFRASTRUCTURE', ...(reason ? {} : {github_failure:githubFailure}) });
    }
    if(status) throw Object.assign(new Error(downloadText(status)),{code:'DOT_BRIDGE_INFRASTRUCTURE',repositoryDownload:safeDownload(status)});
  };
  const verify = () => { for (const [label, sha] of pins) verifyFetchedCommit(mirror, sha, label); };
  fetch();
  try { verify(); }
  catch (error) {
    if (!error.mirrorIncomplete) throw error;
    // A fetch of pins the mirror already claims to have transfers nothing, so an object lost from the mirror
    // stays lost. Refetch once, ignoring what the mirror claims, then verify again.
    fetch({ refetch: true });
    try { verify(); }
    catch (again) {
      if (again.mirrorIncomplete) again.message += ' A refetch did not repair it. Operator: repair or recreate this repository\'s bridge mirror, then resubmit.';
      throw again;
    }
  }
  return mirror;
}

// A job handed to another worker: that worker's mirror gets the admitted commits from the earlier worker's, without the network.
export function copyPinnedSource(assignment,from,to) {
  if(!assignment?.inputs?.some(input=>input?.github_repo!==undefined)||pinnedMirrorReady(assignment,to)) return;
  const input=assignmentInput(assignment), mirror=mirrorPath(input.github_repo,{worker:to});
  const pins=[input.base_sha,...(input.head_sha?[input.head_sha]:[])];
  fs.mkdirSync(path.dirname(mirror),{recursive:true,mode:0o700});
  fetchMirror(mirror,mirrorPath(input.github_repo,{worker:from}),hostGitEnv(),60000,pins);
  for(const sha of pins) verifyFetchedCommit(mirror,sha,'pinned');
}

export function projectFor(assignment) {
  const input = assignmentInput(assignment);
  return { input, mirror: prepareGithubRepo(input), policy: { artifact_retention_days: 14 } };
}

const argvOk = v => Array.isArray(v) && v.length && v.every(x => typeof x === 'string' && x && !x.includes('\0'));
const relPath = p => typeof p === 'string' && p && !p.includes('\0') && !p.includes('\\') && !p.startsWith('/') && !p.split('/').some(x => x === '..');
const runtimeSpec = /^[a-z][a-z0-9_.-]*>=\d+(?:\.\d+)*$/;
// Prerequisites are all-or-nothing per field: null means unknown, an empty binaries list means "needs nothing beyond the runtime".
function normalizePrerequisites(p, id) {
  if (p === undefined || p === null) return null;
  if (typeof p !== 'object' || Array.isArray(p)) throw new Error(`invalid prerequisites ${id}`);
  const { binaries = null, lockfile = null, runtime = null } = p;
  if (binaries !== null && (!Array.isArray(binaries) || binaries.some(b => typeof b !== 'string' || !/^[A-Za-z0-9._+-]+$/.test(b)))) throw new Error(`invalid prerequisite binaries ${id}`);
  if (lockfile !== null && lockfile !== true && !(relPath(lockfile))) throw new Error(`invalid prerequisite lockfile ${id}`);
  if (runtime !== null && !(typeof runtime === 'string' && runtimeSpec.test(runtime))) throw new Error(`invalid prerequisite runtime ${id}`);
  return binaries === null && lockfile === null && runtime === null ? null : { binaries: binaries === null ? null : [...binaries], lockfile, runtime };
}

// A declared test path counts as named when argv holds it as a whole element or as a whole word inside one (a `bash -c` script).
export function argvNamesPath(argv, p) {
  const bare = p.replace(/^\.\//, '').replace(/\/$/, '');
  const re = new RegExp(`(?:^|[\\s'"=]|\\./)${bare.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/?(?=$|[\\s'";&|)/])`);
  return argv.some(x => re.test(x));
}
// Test-file-like tokens an argv names (for `bash -c` scripts: words inside the script text).
export const testFileName = /(?:\.(?:test|spec)\.[cm]?[jt]sx?|_test\.(?:py|go|sh)|(?:^|\/)test_[^/]+\.py)$/;
export function argvTestFiles(argv) {
  const found = [];
  for (const el of argv) for (const tok of String(el).split(/[\s'"=;&|()<>]+/)) {
    const t = tok.replace(/^\.\//, '');
    if (t && !t.startsWith('-') && !t.startsWith('/') && !t.includes('$') && testFileName.test(t)) found.push(t);
  }
  return [...new Set(found)];
}

export function namedCheckPath(command) {
  if (typeof command !== 'string' || command.length > 512) return null;
  const match = /^node ([A-Za-z0-9_.@/-]+\.(?:mjs|js|cjs))$/.exec(command);
  if (!match || match[0] !== command) return null;
  const target = match[1];
  return !argvOk(['node', target]) || !relPath(target) || target.startsWith('-') ||
    target.split('/').some(segment => !segment || segment === '.') ? null : target;
}

export const isNamedCheck = id => typeof id === 'string' && /^named\/[1-8]$/.test(id) && id.length === 7;
export function assignmentNamedCheck(assignment, id, defaultSpec) {
  if (!isNamedCheck(id) || !defaultSpec || assignment?.execution_scope !== 'implementation' ||
      !Array.isArray(assignment.checks) || assignment.checks.length > 8) return null;
  const target = namedCheckPath(assignment.checks[Number(id.at(-1)) - 1]);
  if (!target) return null;
  const { install_argv, timeout_ms, output_bytes, prerequisites, host_budget, companion, setup, dependencies, first_party_build } = defaultSpec;
  // The inherited setup and first-party build pass the rule owner checks do (normalizeOwnerCheck): a setup beside the obsolete install command, or
  // one that is not valid, would give a named spec the owner-verification path refuses or one that runs both commands, so there is no named check.
  let checkedSetup = null, checkedBuild = null, checkedCompanion = null;
  try {
    if (setup !== undefined && install_argv != null) return null;
    if (setup !== undefined) checkedSetup = normalizeSetup(setup, id);
    if (first_party_build !== undefined) checkedBuild = normalizeFirstPartyBuild(first_party_build);
    if (companion !== undefined) checkedCompanion = normalizeCompanion(companion);
  } catch { return null; }
  const named = normalizeCheck({
    argv: ['node', target], timeout_ms, output_bytes,
    ...(install_argv ? { install_argv } : {}),
    ...(prerequisites ? { prerequisites } : {}),
    ...(host_budget ? { host_budget } : {}),
    ...(dependencies ? { dependencies } : {}),
    test_paths: [target],
  }, id);
  // The owner approved the companion, setup and first-party build for this repository's check; a test the
  // requester names runs under the same approval and in the same prepared environment, verified the same way.
  return { ...named, ...(checkedCompanion ? { companion: checkedCompanion } : {}), ...(checkedSetup ? { setup: checkedSetup } : {}),
    ...(checkedBuild ? { first_party_build: checkedBuild } : {}) };
}

const TEST_SLOT='{test_files}', MAX_SELECTED_TESTS=16;
const segments=p=>p.split('/').every(x=>x&&x!=='.'&&x!=='..'&&x.toLowerCase()!=='.git');
export const isCheckTestPath=p=>typeof p==='string'&&p.length<=384&&/^[A-Za-z0-9_][A-Za-z0-9_.@/-]*\.(?:[cm]?[jt]s)$/.test(p)&&segments(p);
const testGlob=p=>typeof p==='string'&&p.length<=384&&/^[A-Za-z0-9_*][A-Za-z0-9_.@/*?-]*$/.test(p)&&segments(p);

function normalizeTestTemplate(check,id) {
  if(check.test_path_globs===undefined&&!check.argv.some(a=>a.includes(TEST_SLOT))) return {};
  const globs=check.test_path_globs;
  // Only direct Node test execution. The owner controls options; the slot is a final argv element.
  if(id==='default'||check.test_paths!==undefined||!['node','/runtime/node'].includes(check.argv[0])||
      !check.argv.includes('--test')||check.argv.at(-1)!==TEST_SLOT||check.argv.slice(0,-1).some(a=>a.includes(TEST_SLOT))||
      !Array.isArray(globs)||!globs.length||globs.length>MAX_SELECTED_TESTS||!globs.every(testGlob))
    throw new Error(`invalid test-file template ${id}`);
  return {test_path_globs:[...new Set(globs)]};
}
const selectionError=(code,advice)=>Object.assign(new Error(advice?code+': '+advice:code),{code});

export function selectCheckTestFiles(spec,named,changed,present) {
  if(!spec.test_path_globs) {
    if(named!==undefined) throw selectionError('check_test_files_not_supported');
    return spec;
  }
  const explicit=named!==undefined;
  const invalid=()=>selectionError('check_test_files_invalid','choose 1 to 16 distinct repository-relative test file paths');
  if(explicit&&!Array.isArray(named)) throw invalid();
  // Exact repository paths only. A check name or a basename mentioned in argv is not a selection.
  const permitted=p=>isCheckTestPath(p)&&spec.test_path_globs.some(g=>path.matchesGlob(p,g));
  const candidates=explicit?[...named]:changed.filter(p=>permitted(p)&&present(p));
  if(!candidates.length) throw selectionError('check_test_files_empty',explicit
    ? 'the explicit list is empty; choose at least one existing permitted test file'
    : 'no changed test file matches this check; choose permitted files with test_files if your client supports it');
  if(candidates.length>MAX_SELECTED_TESTS||new Set(candidates).size!==candidates.length||!candidates.every(isCheckTestPath)) throw invalid();
  if(explicit&&!candidates.every(permitted))
    throw selectionError('check_test_files_nonmatching','a requested file is outside the permitted patterns for this check; use its permitted repository-relative paths');
  // The caller deliberately combines unavailable, withheld and missing. Never bypass the predicate or name a refused path.
  if(explicit&&!candidates.every(present))
    throw selectionError('check_test_files_unavailable','a requested file is missing or unavailable in this scoped checkout; choose an existing permitted test file');
  return {...spec,argv:[...spec.argv.slice(0,-1),'--',...candidates.map(p=>'./'+p)],test_paths:[...candidates],test_paths_reason:null};
}

export function normalizeCheck(check, id = 'default', derived = {}) {
  if (!check || typeof check !== 'object' || Array.isArray(check) || !argvOk(check.argv)) throw new Error(`invalid check ${id}`);
  if (check.install_argv != null && !argvOk(check.install_argv)) throw new Error(`invalid install ${id}`);
  if (check.dependencies !== undefined && check.dependencies !== 'prepared-npm') throw new Error(`invalid dependencies ${id}`);
  const timeout_ms = check.timeout_ms ?? 120000;
  const output_bytes = check.output_bytes ?? 262144;
  if (!Number.isInteger(timeout_ms) || timeout_ms < 100 || timeout_ms > HOST_BUDGET_CEILINGS.wall_ms) throw new Error(`invalid timeout ${id}`);
  if (!Number.isInteger(output_bytes) || output_bytes < 1024 || output_bytes > 1048576) throw new Error(`invalid output cap ${id}`);
  if (check.readiness_argv !== undefined && !argvOk(check.readiness_argv)) throw new Error(`invalid readiness ${id}`);
  // The owner names the exit code that means the check selected no tests; the bridge never guesses it from output.
  if (check.no_tests_exit_code !== undefined && (!Number.isInteger(check.no_tests_exit_code) || check.no_tests_exit_code < 1 || check.no_tests_exit_code > 124)) throw new Error(`invalid no_tests_exit_code ${id}`);
  if (check.test_paths !== undefined && (!Array.isArray(check.test_paths) || !check.test_paths.length || !check.test_paths.every(relPath))) throw new Error(`invalid test_paths ${id}`);
  // A declared test file is a promise about what argv runs: it must be named in argv, so the id, the list and the command cannot drift apart.
  // Directories stay informational because a command like `npm run test:sandbox` reaches them through a script.
  for (const p of check.test_paths ?? []) if (testFileName.test(p) && !argvNamesPath(check.argv, p)) throw new Error(`test_paths ${id}: ${p} is not named in argv`);
  const prerequisites = normalizePrerequisites(check.prerequisites ?? derived.prerequisites, id);
  const test_paths = (check.test_paths ?? derived.test_paths)?.map(p => p === './...' ? p : p.replace(/^\.\//, '').replace(/\/$/, '')) ?? null;
  return {
    id, argv: [...check.argv], install_argv: check.install_argv ? [...check.install_argv] : null, timeout_ms, output_bytes,
    dependencies: check.dependencies ?? null,
    ...(check.host_budget === undefined ? {} : { host_budget: parseHostBudget(check.host_budget) }),
    prerequisites, prerequisites_reason: prerequisites ? null : derived.prerequisites_reason || 'not declared',
    readiness_argv: check.readiness_argv ? [...check.readiness_argv] : null,
    ...(check.no_tests_exit_code === undefined ? {} : { no_tests_exit_code: check.no_tests_exit_code }),
    ...normalizeTestTemplate(check,id),
    test_paths, test_paths_reason: test_paths ? null : derived.test_paths_reason || 'not declared',
  };
}

// Paths a package.json test script names (files or directories); null when it names none.
function scriptTestPaths(script) {
  const found = [];
  for (const token of String(script).split(/\s+/)) {
    if (!/^[\w@.\/-]+$/.test(token) || token.startsWith('-') || token.startsWith('..') || token.startsWith('/') || /^[a-z]+:\/\//.test(token)) continue;
    if (token.includes('/') || /\.(?:[cm]?[jt]sx?|py|sh)$/.test(token)) found.push(token.replace(/^\.\//, '').replace(/\/$/, ''));
  }
  return found.length ? [...new Set(found)].slice(0, 200) : null;
}

function pytestPaths(dir) {
  const ini = /^\s*testpaths\s*[=:]\s*(.+)$/m.exec(readCheckMetadata(dir, 'pytest.ini') ?? '');
  if (ini) return ini[1].trim().split(/\s+/).filter(relPath);
  const toml = /^\s*testpaths\s*=\s*\[([^\]]*)\]/m.exec(readCheckMetadata(dir, 'pyproject.toml') ?? '');
  if (toml) return [...toml[1].matchAll(/["']([^"']+)["']/g)].map(m => m[1]).filter(relPath);
  return [];
}

function packageManager(dir) {
  if (hasCheckMetadata(dir, 'pnpm-lock.yaml')) return 'pnpm';
  if (hasCheckMetadata(dir, 'yarn.lock')) return 'yarn';
  return 'npm';
}

function hasPackageDependencies(pkg) {
  return ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'].some(key => pkg[key] && Object.keys(pkg[key]).length);
}

// The owner's checks.json parsed from an owner-owned mode-0600 regular file; {} when absent.
export function ownerChecks() {
  const file = ownerChecksFile();
  let entry;
  try { entry = fs.lstatSync(file); } catch (error) { if (error.code === 'ENOENT') return {}; throw new Error('cannot read check override configuration'); }
  if (!entry.isFile() || entry.isSymbolicLink() || entry.uid !== process.getuid() || (entry.mode & 0o777) !== 0o600) throw new Error('check override file must be an owner-owned mode-0600 regular file');
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o600 || stat.dev !== entry.dev || stat.ino !== entry.ino || stat.size > CHECK_METADATA_MAX_BYTES) throw new Error('cannot read check override configuration');
    return parseCheckMetadata(fs.readFileSync(fd, 'utf8'));
  } catch (error) { throw new Error(error.message === 'invalid check metadata JSON' ? error.message : 'cannot read check override configuration'); }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

// The owner's read scope for one repository's checks (v3 W5.1: the owner's plan authorizes a check's read scope). "repository"
// lets a build whose scope_paths name only part of the repository run checks that read the whole pinned checkout, minus the
// sensitive files the bridge withholds. Missing, unreadable or invalid authority is null, so that build's checks stay refused.
export function ownerCheckReadScope(repo) {
  if (typeof repo !== 'string') return null;
  try { return ownerChecks()?.[repo]?.check_read_scope === 'repository' ? 'repository' : null; } catch { return null; }
}

// Return only a fresh owner-configured definition. Repository metadata can
// describe checks, but it cannot supply this authority or an owner budget.
export function ownerCheck(repo, checkId) {
  const data = ownerChecks();
  const checks = data?.[repo]?.checks;
  if (!checks || !Object.hasOwn(checks, checkId)) return null;
  return normalizeOwnerCheck(checks[checkId], checkId);
}

// Network setup is owner-only authority: a repository's own check file never carries it, so normalizeCheck ignores the key.
const SETUP_KEYS=['argv','inputs'];
function normalizeSetup(setup,id) {
  if(!setup||typeof setup!=='object'||Array.isArray(setup)) throw new Error(`invalid setup ${id}`);
  if(Object.keys(setup).some(k=>!SETUP_KEYS.includes(k))) throw new Error(`invalid setup keys ${id}`);
  if(!argvOk(setup.argv)) throw new Error(`invalid setup argv ${id}`);
  if(!setupInputsOk(setup.inputs)) throw new Error(`invalid setup inputs ${id}`);
  return {argv:[...setup.argv],inputs:[...setup.inputs]};
}

export function normalizeOwnerCheck(check, id) {
  try {
    const companion=normalizeCompanion(check.companion);
    // A setup prepares the environment; the obsolete install command beside it would run as well, and owner verification refuses it.
    if(check.setup!==undefined&&check.install_argv!=null) throw new Error(`invalid install ${id}`);
    // The owner's `checks enable` sets this: jobs that change code run the check without asking. Only owner configuration carries it.
    if(check.runs_by_default!==undefined&&typeof check.runs_by_default!=='boolean') throw new Error(`invalid runs_by_default ${id}`);
    const normalized={...normalizeCheck(check,id),...(check.runs_by_default===true?{runs_by_default:true}:{}),...(check.setup===undefined?{}:{setup:normalizeSetup(check.setup,id)}),...(companion?{companion}:{})};
    return check.first_party_build===undefined ? normalized :
      {...normalized,first_party_build:normalizeFirstPartyBuild(check.first_party_build)};
  }
  catch (error) {
    // Only use known validator messages. A command, configured value, or path must never enter a worker-visible error.
    const message = String(error?.message ?? '');
    const budget = /^invalid (host_budget\.(?:cpu_ms|wall_ms|memory_bytes|processes|disk_write_bytes|output_bytes)): (expected (?:\d+\.\.\d+|a multiple of 4096))$/.exec(message);
    const setting = [
      ['invalid runs_by_default ', 'runs_by_default'], ['invalid check ', 'argv'], ['invalid install ', 'install_argv'], ['invalid dependencies ', 'dependencies'],
      ['invalid timeout ', 'timeout_ms'], ['invalid output cap ', 'output_bytes'], ['invalid readiness ', 'readiness_argv'],
      ['invalid test_paths ', 'test_paths'], ['invalid no_tests_exit_code ', 'no_tests_exit_code'], ['test_paths ', 'test_paths'], ['invalid prerequisite', 'prerequisites'],
      ['invalid setup argv ', 'setup.argv'], ['invalid setup keys ', 'setup keys'], ['invalid setup inputs ', 'setup.inputs'],
      ['invalid setup ', 'setup'], ['companion', 'companion'], ['invalid test-file template ', 'test_path_globs'], ['host_budget requires ', 'host_budget'],
    ].find(([prefix]) => message.startsWith(prefix))?.[1];
    // M-250: the setup inputs follow one strict rule (prepared-env setupInputsOk), so the error says the form it takes.
    // Split by cause so a bad argv or unknown key is not sent to fix valid inputs, and name every input rejection.
    const detail = budget ? `${budget[1]}: ${budget[2]}` :
      setting === 'setup.argv' ? 'review setup.argv (it must be a valid command argv)' :
      setting === 'setup keys' ? 'review setup (only the argv and inputs keys are allowed)' :
      setting === 'setup.inputs' ? 'review setup.inputs (inputs must be 1 to 16 distinct repository-relative paths written plainly, such as package-lock.json: no leading -, no backslash, no trailing /, no absolute path, no ./ prefix, no //, no . or .. segment)' :
      setting === 'setup' ? 'review setup (it must be an object with only argv and inputs keys)' :
      setting ? `review ${setting}` : 'review its command and limits';
    const name = /^[A-Za-z0-9_.\/-]{1,128}$/.test(id) ? `"${id}"` : 'with an unsupported id';
    throw Object.assign(new Error(`owner_check_invalid: check ${name} is invalid; ${detail} in owner configuration`), {code:'owner_check_invalid'});
  }
}

const repoCheckFile=dir=>hasCheckMetadata(dir,'.dalan.json')?'.dalan.json':'.dot-bridge.json';

function overrideCheck(repo, dir, checkId) {
  const owner = ownerCheck(repo, checkId);
  if (owner) return { spec: owner, from: 'owner_config' };
  const text = readCheckMetadata(dir, repoCheckFile(dir));
  if (text === null) return null;
  const checks = parseCheckMetadata(text)?.checks;
  if (!checks?.[checkId]) return null;
  try { return { spec: normalizeCheck(checks[checkId], checkId), from: 'workspace_file' }; }
  catch { throw new Error('invalid check metadata'); }
}

export function detectCheck(repo, dir, checkId = 'default') { return detectCheckWithOrigin(repo, dir, checkId)?.spec ?? null; }

// A repository definition can tighten an owner budget, but its command never
// supplies host execution authority when an owner definition is required.
export function workspaceCheck(repo, dir, checkId) {
  const text = readCheckMetadata(dir, repoCheckFile(dir));
  if (text === null) return null;
  const check = parseCheckMetadata(text)?.checks?.[checkId];
  if (!check) return null;
  try { return normalizeCheck(check, checkId); } catch { throw new Error('invalid check metadata'); }
}

// Where the resolved definition came from: the owner's checks.json, the checkout's own .dot-bridge.json, or detection from repo files.
export function detectCheckWithOrigin(repo, dir, checkId = 'default') {
  const override = overrideCheck(repo, dir, checkId);
  if (override) return override;
  const spec = detectFromFiles(dir, checkId);
  return spec ? { spec, from: 'detected' } : null;
}

export function detectFromFiles(dir, checkId) {
  if (checkId !== 'default') return null;
  const packageText = readCheckMetadata(dir, 'package.json');
  if (packageText !== null) {
    const pkg = parseCheckMetadata(packageText);
    if (pkg.scripts?.test) {
      const manager = packageManager(dir);
      const hasLockfile = ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock'].some(file => hasCheckMetadata(dir, file));
      const install_argv = hasPackageDependencies(pkg) || hasLockfile
        ? manager === 'pnpm' ? ['pnpm', 'install', '--frozen-lockfile', '--ignore-scripts']
          : manager === 'yarn' ? ['yarn', 'install', '--frozen-lockfile', '--ignore-scripts']
            : hasCheckMetadata(dir, 'package-lock.json') ? ['/runtime/node', '/runtime/npm/bin/npm-cli.js', 'ci', '--ignore-scripts']
              : ['/runtime/node', '/runtime/npm/bin/npm-cli.js', 'install', '--ignore-scripts', '--package-lock=false']
        : null;
      const engines = /^\s*>=\s*(\d+(?:\.\d+)*)\s*$/.exec(pkg.engines?.node ?? '');
      const lockfile = manager === 'pnpm' ? 'pnpm-lock.yaml' : manager === 'yarn' ? 'yarn.lock' : install_argv?.includes('ci') ? 'package-lock.json' : null;
      const paths = scriptTestPaths(pkg.scripts.test);
      return normalizeCheck({ argv: manager === 'npm' ? ['/runtime/node', '/runtime/npm/bin/npm-cli.js', 'test'] : [manager, 'test'], install_argv }, 'default', {
        prerequisites: { binaries: manager === 'npm' ? [] : [manager], lockfile, runtime: engines ? `node>=${engines[1]}` : null },
        test_paths: paths, test_paths_reason: 'package.json test script names no files or directories' });
    }
  }
  const pyproject = readCheckMetadata(dir, 'pyproject.toml');
  const pytest = readCheckMetadata(dir, 'pytest.ini');
  if (pyproject !== null || pytest !== null) {
    const paths = pytestPaths(dir);
    return normalizeCheck({ install_argv: ['uv', 'sync'], argv: ['uv', 'run', 'pytest'] }, 'default', { prerequisites: { binaries: ['uv'], lockfile: null, runtime: null }, test_paths: paths.length ? paths : null, test_paths_reason: 'no pytest testpaths configured' });
  }
  if (hasCheckMetadata(dir, 'Cargo.toml')) return normalizeCheck({ install_argv: ['cargo', 'fetch'], argv: ['cargo', 'test'] }, 'default', { prerequisites: { binaries: ['cargo'], lockfile: null, runtime: null }, test_paths: ['tests'] });
  if (hasCheckMetadata(dir, 'go.mod')) return normalizeCheck({ install_argv: ['go', 'mod', 'download'], argv: ['go', 'test', './...'] }, 'default', { prerequisites: { binaries: ['go'], lockfile: null, runtime: null }, test_paths: ['./...'] });
  const makefile = readCheckMetadata(dir, 'Makefile');
  if (makefile !== null && /^test:/m.test(makefile)) return normalizeCheck({ argv: ['make', 'test'] }, 'default', { prerequisites: { binaries: ['make'], lockfile: null, runtime: null }, test_paths_reason: 'Makefile test target does not name test paths' });
  return null;
}

function checkCatalog(repo, dir, invalidOwnerChecks = new Map()) {
  // A bad file still fails closed. Once it has been read, a bad owner entry poisons only its own id.
  const owner = ownerChecks()?.[repo]?.checks;
  const specs = new Map(), denied = new Set();
  const text = readCheckMetadata(dir, repoCheckFile(dir));
  if (text !== null) {
    try {
      for (const [id, check] of Object.entries(parseCheckMetadata(text)?.checks || {}))
        specs.set(id, normalizeCheck(check, id));
    } catch { throw new Error('invalid check metadata'); }
  }
  for (const [id, check] of Object.entries(owner || {})) {
    try { specs.set(id, normalizeOwnerCheck(check, id)); }
    catch (error) {
      if (error?.code !== 'owner_check_invalid') throw error;
      denied.add(id);
      specs.delete(id); // An invalid owner definition still shadows any repository definition with the same id.
      const globs=check?.test_path_globs;
      const test_path_globs=Array.isArray(globs)&&globs.length<=MAX_SELECTED_TESTS?globs.filter(testGlob):[];
      const testTemplate=globs!==undefined||Array.isArray(check?.argv)&&check.argv.some(arg=>typeof arg==='string'&&arg.includes(TEST_SLOT));
      // A surviving glob is only a partial view of the owner's intended test scope.
      const completeScope=Array.isArray(globs)&&globs.length>0&&test_path_globs.length===globs.length;
      invalidOwnerChecks.set(id,{reason:error.message,test_path_globs,unknown_test_scope:testTemplate&&!completeScope});
    }
  }
  if (!specs.has('default') && !denied.has('default')) {
    const detected = detectFromFiles(dir, 'default');
    if (detected) specs.set('default', detected);
  }
  return specs;
}

export function availableChecks(repo, dir, invalidOwnerChecks) {
  return [...checkCatalog(repo, dir, invalidOwnerChecks).keys()].sort();
}

// The files of a full commit ID never change, and every read of a job asks for them, so the last few are kept in memory. Nothing is kept for
// a read that failed, a name that can move, or files of more than 1 MiB together.
const pinnedMetadata = new Map(), PINNED_METADATA_MAX = 64;
function pinnedMetadataFiles(mirror, sha) {
  const key = `${mirror}\0${sha}`, kept = pinnedMetadata.get(key);
  if (kept) { pinnedMetadata.delete(key); pinnedMetadata.set(key, kept); return kept; }
  const entries = spawnSync('git', ['-C', mirror, 'ls-tree', '-z', '--full-tree', sha, '--', ...checkMetadataFiles], { encoding: 'utf8', timeout: 10000, maxBuffer: 1024 * 1024, env: gitEnv() });
  if (entries.error || entries.status !== 0) throw new Error('cannot inspect pinned check metadata');
  const pinnedFiles = new Set(), files = new Map();
  for (const entry of entries.stdout.split('\0')) {
    if (!entry) continue;
    const separator = entry.indexOf('\t');
    if (separator < 0) throw new Error('cannot inspect pinned check metadata');
    const [mode] = entry.slice(0, separator).split(' ');
    const file = entry.slice(separator + 1);
    if (!checkMetadataFiles.has(file)) continue;
    if (mode !== '100644' && mode !== '100755') throw new Error('check metadata must be a regular file');
    pinnedFiles.add(file);
  }
  for (const file of checkMetadataFiles) {
    if (!pinnedFiles.has(file)) continue;
    const found = spawnSync('git', ['-C', mirror, 'show', `${sha}:${file}`], { encoding: 'utf8', timeout: 10000, maxBuffer: 1024 * 1024, env: gitEnv() });
    if (found.status === 0) files.set(file, found.stdout);
    else throw new Error(`cannot read check metadata: ${file}`);
  }
  if (/^[0-9a-f]{40}$/.test(sha) && [...files.values()].reduce((sum, text) => sum + Buffer.byteLength(text), 0) <= CHECK_METADATA_MAX_BYTES) {
    pinnedMetadata.set(key, files);
    if (pinnedMetadata.size > PINNED_METADATA_MAX) pinnedMetadata.delete(pinnedMetadata.keys().next().value);
  }
  return files;
}

// Check metadata at a pinned commit, read with `git show` into a temp dir (no worktree). Calls fn(dir).
export function withCheckMetadata(mirror, sha, fn) {
  const caches = path.join(workspaceRoot(), 'caches');
  fs.mkdirSync(caches, { recursive: true, mode: 0o700 });
  const dir = fs.mkdtempSync(path.join(caches, 'check-metadata-'));
  let deferredCleanup = false;
  const cleanup = () => fs.rmSync(dir, { recursive: true, force: true });
  try {
    for (const [file, text] of pinnedMetadataFiles(mirror, sha)) fs.writeFileSync(path.join(dir, file), text);
    const result = fn(dir);
    if (result && typeof result.then === 'function') {
      const settled = Promise.resolve(result).finally(cleanup);
      deferredCleanup = true;
      return settled;
    }
    return result;
  } finally { if (!deferredCleanup) cleanup(); }
}

// One line saying what run_check will execute for a check, so a worker can judge it before calling.
export function checkSummary(spec) {
  const text = argv => argv.map(a => a === '/runtime/node' ? 'node' : a).join(' ');
  const command = `${spec.install_argv ? `${text(spec.install_argv)} && ` : ''}${text(spec.argv)}`;
  const globs = spec.test_path_globs?.join(', ');
  const selection = globs ? `; optional test_files: 1 to 16 existing files matching ${globs.length > 200 ? `${globs.slice(0, 197)}...` : globs}` : '';
  return `${command.length > 200 ? `${command.slice(0, 197)}...` : command} (limit ${Math.round(spec.timeout_ms / 1000)} s)${selection}`;
}

// Every check spec (id -> normalized spec) at a pinned commit.
export function checkSpecsAt(repo, mirror, sha, invalidOwnerChecks) {
  return withCheckMetadata(mirror, sha, dir => Object.fromEntries([...checkCatalog(repo, dir, invalidOwnerChecks)].sort(([a],[b]) => a < b ? -1 : a > b ? 1 : 0)));
}

export function requireGithubAvailable() {
  try { execFileSync('git', ['--version'], { stdio: 'ignore', timeout: 5000 }); }
  catch { throw new Error('git unavailable for GitHub workspace operation'); }
}
