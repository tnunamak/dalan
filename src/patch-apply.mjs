// Apply a worker build patch to a checkout, or observe a matching tree. Used by `dalan apply` and by the ACP
// adapter's read-only check. Nothing here talks to the bridge.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { acquirePrivateLock } from './service-update-lock.mjs';

const git = (dir, args, input, env, encoding = "utf8") => spawnSync((env ?? process.env).DALAN_GIT || 'git', ['-C', dir, ...args], { input, encoding, maxBuffer: 64 * 1024 * 1024, env });

const MAX_MATERIALIZE_PATCH_BYTES = 64 * 1024 * 1024;
const materializeName = '[A-Za-z0-9][A-Za-z0-9_.-]*';
const materializeRepo = new RegExp('^' + materializeName + '/' + materializeName + '$');
const materializeEntry = new RegExp('^(?:org:' + materializeName + '|repo:' + materializeName + '/' + materializeName + ')$');
const grantError = (local_code, message) => Object.assign(new Error(local_code + ': ' + message), {local_code});

export function readMaterializeGrant(file) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw grantError('materialize_grant_unsafe', 'cannot safely open the owner grant file');
  }
  try {
    const state = fs.fstatSync(fd);
    if (!state.isFile() || typeof process.getuid !== 'function' || state.uid !== process.getuid() || (state.mode & 0o7777) !== 0o600) {
      throw grantError('materialize_grant_unsafe', 'the owner grant must be a regular owner-owned mode 0600 file');
    }
    let parsed;
    try {
      if (state.size > 16 * 1024) throw new Error('too large');
      parsed = JSON.parse(fs.readFileSync(fd, 'utf8'));
    } catch {
      throw grantError('materialize_grant_invalid', 'expected a small JSON grant document');
    }
    if (!parsed || typeof parsed !== 'object' || Object.keys(parsed).length !== 2 ||
        !['standing', 'per_pr'].includes(parsed.mode) || !Array.isArray(parsed.grant) ||
        !parsed.grant.every(entry => typeof entry === 'string' && materializeEntry.test(entry))) {
      throw grantError('materialize_grant_invalid', 'expected mode standing or per_pr and exact org: or repo: entries');
    }
    return parsed;
  } finally { fs.closeSync(fd); }
}

export function materializeDecision(grant, repo, requestId) {
  if (typeof repo !== 'string' || !materializeRepo.test(repo) || !/^[-\w]{8,128}$/.test(requestId)) {
    throw grantError('materialize_result_invalid', 'expected one exact repository and a valid request ID');
  }
  const [org] = repo.toLowerCase().split('/');
  const eligible = !!grant?.grant.some(entry => ['org:' + org, 'repo:' + repo.toLowerCase()].includes(entry.toLowerCase()));
  const push = eligible && grant.mode === 'standing';
  const needs_approval = eligible && grant.mode === 'per_pr';
  return { push, draft_pr: push, needs_approval, branch: 'dalan/' + requestId,
    reason: push ? 'standing_grant' : needs_approval ? 'per_pr_approval_required' : 'no_standing_grant' };
}


function reportCleanupFailure(outcome, location, error) {
  outcome.cleanup_warning={path:location,message:error.message};
  if(outcome instanceof Error) outcome.message += `; cleanup failed at ${location}: ${error.message}`;
}

// Shared owner-side publication path. Approval and formatting belong to the caller.
export async function materialize({id, got, dir, grantFile, download, recheck,
  dryRun=false, approve=false, standingOnly=false, fetchBase=false}) {
  const grant=readMaterializeGrant(grantFile);
  if(got.status!=='finished'||got.revised_by) throw new Error('materialize needs a current, finished result');
  const ev=got.report?.workspace_evidence, art=ev?.patch_artifact, inputs=got.assignment?.inputs;
  if(!Array.isArray(inputs)||inputs.length!==1||!art?.artifact_id||!Number.isSafeInteger(art.size)||art.size<1||!/^[a-f0-9]{64}$/.test(art.sha256??'')) {
    throw new Error('materialize needs one repository and a sealed patch');
  }
  const repo=inputs[0].github_repo, base_sha=ev.base_sha??inputs[0].base_sha;
  if(!/^[a-f0-9]{40}$/.test(base_sha??'')) throw new Error('materialize needs a pinned base commit');
  const decision=materializeDecision(grant,repo,id);
  const result={request_id:id,repo,base_sha,files:[],decision,published:false,branch:decision.branch,reason:decision.reason};
  if(standingOnly && !decision.push) return result;
  if(art.size>MAX_MATERIALIZE_PATCH_BYTES) throw new Error(`materialize patch exceeds the ${MAX_MATERIALIZE_PATCH_BYTES} byte limit`);
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'dalan-materialize-'));
  let failure;
  try {
    const downloaded=await download(art);
    const body=Buffer.isBuffer(downloaded)?downloaded:Buffer.from(downloaded);
    if(body.length!==art.size||createHash('sha256').update(body).digest('hex')!==art.sha256) throw new Error('materialize patch does not match the report');
    result.files=listPatchFiles(temp,body);
    if(!dryRun && (decision.push || decision.needs_approval && approve)) {
      const title=String(got.assignment?.title ?? 'Dalan patch '+id).split(/\r?\n/,1)[0].trim().slice(0,240) || 'Dalan patch '+id;
      const summary=String(got.report?.summary ?? 'Patch for Dalan assignment '+id+'.').slice(0,30000);
      Object.assign(result,await materializePatch({dir,temp,body,sha256:art.sha256,baseSha:base_sha,
        repo,branch:decision.branch,title,summary,fetchBase,recheck:async()=>{
          const current=await recheck();
          if(current.status!=='finished'||current.revised_by||current.report?.workspace_evidence?.patch_artifact?.sha256!==art.sha256) {
            throw new Error('materialize result changed before publication; nothing pushed');
          }
          const currentDecision=materializeDecision(readMaterializeGrant(grantFile),repo,id);
          if(!currentDecision.push && !(currentDecision.needs_approval && approve)) {
            throw new Error('materialize grant changed before publication; nothing pushed');
          }
        }}));
    }
    result.published=!!result.pr_url;
    return result;
  } catch(error) {
    failure=error;
    throw error;
  } finally {
    const outcome=failure??result;
    if(!outcome.cleanup_warning) {
      try { fs.rmSync(temp,{recursive:true,force:true}); }
      catch(error) { reportCleanupFailure(outcome,temp,error); }
    }
  }
}

// Only a matching GitHub push URL is eligible. Match the exact path, not a substring
// or an arbitrary remote helper. Do not use an implicit push refspec or default remote.
function githubPushRepo(url) {
  const ssh = /^git@github\.com:([a-z0-9_.-]+\/[a-z0-9_.-]+)$/i.exec(url);
  const absolute = /^(?:https:\/\/github\.com|ssh:\/\/git@github\.com)\/([a-z0-9_.-]+\/[a-z0-9_.-]+)$/i.exec(url);
  return (ssh?.[1] ?? absolute?.[1])?.replace(/\.git$/i, '').toLowerCase();
}

export async function materializePatch({dir, temp, body, sha256, baseSha, repo, branch, title, summary, recheck, fetchBase=false}) {
  if(typeof dir!=='string' || !path.isAbsolute(dir)) throw new Error('materialize requires a checkout directory');
  const ref = 'refs/heads/' + branch;
  if (!materializeRepo.test(repo) || !/^dalan\/[-\w]{8,128}$/.test(branch) || !/^[a-f0-9]{40}$/.test(baseSha)) {
    throw new Error('materialize needs a pinned GitHub repo and a scoped branch');
  }
  const run = (program, cwd, args, label) => {
    const r = spawnSync(program, args, {cwd, encoding:'utf8', maxBuffer:1024*1024});
    if(r.error || r.status!==0) throw new Error('materialize: '+label+' failed'+(r.status==null?'':' (exit '+r.status+')'));
    return r.stdout.trim();
  };
  const gitCmd = (cwd, args, label) => run(process.env.DALAN_GIT || 'git',cwd,['-c','core.hooksPath=/dev/null', ...args],label);
  const ghRepo = 'github.com/' + repo;
  const ghCmd = (args, label) => run(process.env.DALAN_GH || 'gh',dir,args,label);
  // Require a real checkout, including when it is a linked worktree.
  gitCmd(dir,['rev-parse','--show-toplevel'],'verify checkout');
  const urls = new Map();
  for(const remote of gitCmd(dir,['remote'],'list remotes').split(/\r?\n/).filter(Boolean)) {
    const values = gitCmd(dir,['remote','get-url','--push','--all','--',remote],'read push URL').split(/\r?\n/);
    if (values.length === 1 && githubPushRepo(values[0]) === repo.toLowerCase()) urls.set(remote,values[0]);
  }
  if (urls.size !== 1) throw new Error('materialize requires one matching GitHub push URL');
  const [[, remote]] = urls;
  if(fetchBase && git(dir,['cat-file','-e',baseSha+'^{commit}']).status!==0) {
    // Fetch only from the already matched push URL, even if the remote's fetch URL differs.
    gitCmd(dir,['fetch','--no-tags',remote,baseSha],'fetch pinned base commit');
  }
  const targetBase = ghCmd(['repo','view',ghRepo,'--json','defaultBranchRef','--jq','.defaultBranchRef.name'],'read repository default branch');
  if(!targetBase || targetBase===branch) throw new Error('materialize cannot target the default branch for a push');
  gitCmd(dir,['check-ref-format','refs/heads/'+targetBase],'verify repository default branch');
  const worktree = path.join(temp,'checkout');
  gitCmd(dir,['worktree','add','--detach',worktree,baseSha],'create detached worktree');
  let failure,published;
  try {
    applyPatch({dir:worktree, patch:body, sha256, baseSha});
    gitCmd(worktree,['add','-A','--','.'],'stage patch');
    gitCmd(worktree,['commit','--no-gpg-sign','-m','Materialize '+branch],'commit patch with local identity');
    const tip = gitCmd(worktree,['ls-remote','--heads',remote,ref],'inspect scoped remote branch');
    if(tip) {
      const cols=tip.split(/\s+/);
      if(cols.length!==2 || !/^[a-f0-9]{40}$/.test(cols[0]) || cols[1]!==ref) throw new Error('materialize received an invalid remote ref');
      gitCmd(worktree,['fetch','--no-tags','--no-write-fetch-head',remote,cols[0]],'read the existing scoped branch');
      const existing=gitCmd(worktree,['show','-s','--format=%P %T',cols[0]],'read existing branch tree');
      const candidate=gitCmd(worktree,['show','-s','--format=%P %T','HEAD'],'read candidate tree');
      if(existing!==candidate) throw new Error('materialize will not replace the existing branch with different content');
    }
    await recheck();
    // Expect absence at the server, even if another publisher races this push.
    if(!tip) gitCmd(worktree,['push','--no-follow-tags','--force-with-lease='+ref+':',remote,'HEAD:'+ref],'create scoped remote branch');
    let pr_url;
    try {
      // The push can finish after the owner changes or withdraws approval.
      await recheck();
      try {
        pr_url=ghCmd(['pr','create','--repo',ghRepo,'--draft','--base',targetBase,'--head',branch,
          '--title',title,'--body',summary],'open draft pull request');
      } catch(error) {
        // A create call can fail after the draft was opened, and a replay can find the draft
        // the first publication opened. Look for it before reporting failure.
        try {
          pr_url=ghCmd(['pr','list','--repo',ghRepo,'--state','open','--base',targetBase,'--head',branch,
            '--json','url,isDraft','--jq','.[] | select(.isDraft) | .url'],'find existing draft pull request');
        } catch { throw error; }
        if(!pr_url) throw error;
      }
      const prefix='https://github.com/'+repo.toLowerCase()+'/pull/';
      if(!pr_url.toLowerCase().startsWith(prefix) || !/^[1-9]\d*$/.test(pr_url.slice(prefix.length))) {
        throw new Error('materialize did not receive the draft pull request URL');
      }
    } catch(error) {
      throw new Error('materialize branch '+branch+' exists; draft pull request not confirmed. '+error.message);
    }
    published={branch,pr_url};
    return published;
  } catch(error) {
    failure=error;
    throw error;
  } finally {
    try {gitCmd(dir,['worktree','remove','--force',worktree],'remove temporary worktree');}
    catch(error) { reportCleanupFailure(failure??published,worktree,error); }
  }
}

// git apply from a subdirectory can silently skip root-relative paths.
export function worktreeRoot(dir, env) {
  const root = git(dir, ['rev-parse', '--show-toplevel'], undefined, env, 'buffer');
  return root.status === 0 ? decodePatchPathOutput(root.stdout).replace(/\r?\n$/, '') : null;
}

function statIfPresent(file) {
  try { return fs.lstatSync(file); }
  catch(error) { if(error.code==='ENOENT') return null; throw error; }
}

function syncDirectory(dir) {
  const fd=fs.openSync(dir,'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

// Keep original bytes as ordinary private files, plus a manifest for paths, modes and links.
function writeUndoSnapshot(journal, root, snapshot) {
  const pending=journal+'.pending';
  fs.rmSync(pending,{recursive:true,force:true});
  fs.mkdirSync(pending,{mode:0o700});
  try {
    const entries=snapshot.entries.map(({target,data,...entry},index)=>{
      const record={path:path.relative(root,target),...entry};
      if(data) {
        record.backup=`original-${index}`;
        fs.writeFileSync(path.join(pending,record.backup),data,{mode:0o600,flush:true});
      }
      return record;
    });
    fs.writeFileSync(path.join(pending,'manifest.json'),JSON.stringify({
      entries,newDirs:snapshot.newDirs.map(dir=>path.relative(root,dir)),
    },null,2)+'\n',{mode:0o600,flush:true});
    syncDirectory(pending);
    fs.renameSync(pending,journal);
    syncDirectory(path.dirname(journal));
  } finally { fs.rmSync(pending,{recursive:true,force:true}); }
}

// What the patch can touch, read before it runs: each named file's bytes, mode or link target, or its absence, and the
// directories that do not exist yet (a new file may create them).
function snapshot(root, files) {
  const entries = [], newDirs = new Set();
  for (const file of new Set(files)) {
    const target = path.join(root, file);
    const stat = statIfPresent(target);
    if (!stat) {
      entries.push({ target, absent: true });
      for (let parent = path.dirname(target); parent.startsWith(root + path.sep) && !statIfPresent(parent); parent = path.dirname(parent)) newDirs.add(parent);
    } else if (stat.isSymbolicLink()) entries.push({ target, link: fs.readlinkSync(target) });
    else if (stat.isFile()) entries.push({ target, data: fs.readFileSync(target), mode: stat.mode & 0o7777 });
    else entries.push({ target, opaque: true });
  }
  return { entries, newDirs: [...newDirs].sort((a, b) => b.length - a.length) };
}

// Puts every snapshotted file back. A file that already equals its snapshot is not rewritten, so a read-only directory
// that stopped the patch does not stop the restore. Returns the names it could not restore.
function restore(snap) {
  const failed = [];
  for (const entry of snap.entries) {
    try {
      const now = statIfPresent(entry.target);
      if (entry.absent) { if (now?.isDirectory()) fs.rmdirSync(entry.target); else if (now) fs.unlinkSync(entry.target); }
      else if (entry.link !== undefined) {
        if (now?.isSymbolicLink() && fs.readlinkSync(entry.target) === entry.link) continue;
        if (now) fs.rmSync(entry.target, { force: true });
        fs.symlinkSync(entry.link, entry.target);
      } else if (entry.data) {
        if (now?.isFile() && (now.mode & 0o7777) === entry.mode && fs.readFileSync(entry.target).equals(entry.data)) continue;
        if (now) fs.rmSync(entry.target, { force: true });
        fs.mkdirSync(path.dirname(entry.target), { recursive: true });
        fs.writeFileSync(entry.target, entry.data, { mode: entry.mode }); fs.chmodSync(entry.target, entry.mode);
      }
    } catch { failed.push(path.basename(entry.target)); }
  }
  for (const dir of snap.newDirs) { try { fs.rmdirSync(dir); } catch {} }
  return failed;
}

// The patch must apply onto the job's base or a descendant of it, so HEAD has to contain base. Returns null when it does,
// else the reason in one sentence.
export function baseProblem(dir, baseSha, env) {
  if (!/^[0-9a-f]{40,64}$/.test(baseSha ?? '')) return 'the job records no base commit';
  const head = git(dir, ['rev-parse', '--verify', 'HEAD'], undefined, env);
  if (head.status !== 0) return `${dir} is not a git checkout with a HEAD`;
  const known = git(dir, ['cat-file', '-e', `${baseSha}^{commit}`], undefined, env);
  if (known.status !== 0) return `base ${baseSha.slice(0, 12)} is not in this checkout; use a checkout that already contains it`;
  const anc = git(dir, ['merge-base', '--is-ancestor', baseSha, 'HEAD'], undefined, env);
  if (anc.status === 1) return `base ${baseSha.slice(0, 12)} is not an ancestor of HEAD ${head.stdout.trim().slice(0, 12)}; the patch was built on a different line of history`;
  return anc.status === 0 ? null : `could not compare base and HEAD: ${anc.stderr.trim()}`;
}

// Refuse ambiguous byte sequences while inspection is still read-only.
export function decodePatchPathOutput(bytes) {
  const decoded = bytes.toString('utf8');
  if (!Buffer.from(decoded, 'utf8').equals(bytes)) throw new Error('not applied: patch path inspection is not valid UTF-8');
  return decoded;
}

// The files a patch names, renames as old and new, read from the patch alone (no check against the tree).
function patchPaths(dir, body, env, direction) {
  const numstat = git(dir, ['apply', '--numstat', '-z', ...direction, '-'], body, env, 'buffer');
  if (numstat.error || numstat.status !== 0) throw new Error(`git apply --numstat failed: ${(numstat.stderr?.toString('utf8') || numstat.error?.message || '').trim().slice(0, 300)}`);
  const records = decodePatchPathOutput(numstat.stdout).split('\0');
  const files = [];
  for (let index = 0; index < records.length; index++) {
    const record = records[index];
    if (!record) continue;
    const firstTab = record.indexOf('\t'), secondTab = record.indexOf('\t', firstTab + 1);
    if (firstTab < 0 || secondTab < 0) throw new Error('git apply --numstat returned an invalid path record');
    const file = record.slice(secondTab + 1);
    if (file) files.push(file);
    else {
      const oldPath = records[index + 1], newPath = records[index + 2];
      if (!oldPath || !newPath) throw new Error('git apply --numstat returned an incomplete rename record');
      files.push(oldPath, newPath);
      index += 2;
    }
  }
  return files;
}

export function listPatchFiles(dir, body, env) {
  // Some git apply versions report only the destination in forward numstat.
  // Ask the same parser in reverse too, so rollback captures both endpoints
  // without interpreting a human-readable rename summary or its quoting.
  return [...new Set([...patchPaths(dir, body, env, []), ...patchPaths(dir, body, env, ['--reverse'])])];
}

// Checks the digest, the base and `git apply --check`, then applies. Preflight failures touch nothing; a failed apply
// process restores the files it touched (a restore that itself fails is named in the error). Returns the list of touched file names. With checkOnly, it stops after
// the checks and the file list and writes nothing, so a caller can take an authorization between the check and the write.
export function applyPatch({ dir, patch, sha256, baseSha, env, checkOnly = false }) {
  const body = Buffer.from(patch);
  if (sha256 && createHash('sha256').update(body).digest('hex') !== sha256) throw new Error('patch sha256 does not match the recorded evidence; not applied');
  if (checkOnly) return checkPatch(dir, body, baseSha, env);
  const root = worktreeRoot(dir, env);
  if (!root) throw new Error(`not applied: ${baseProblem(dir, baseSha, env) ?? 'could not resolve the repository worktree top level'}`);
  const admin = git(root, ['rev-parse', '--absolute-git-dir'], undefined, env, 'buffer');
  if (admin.status !== 0) throw new Error('not applied: could not resolve the worktree Git directory');
  const gitDir = decodePatchPathOutput(admin.stdout).replace(/\r?\n$/, '');
  const unlock = acquirePrivateLock(path.join(gitDir,'dalan-apply-lock.sqlite'),'another patch apply is already running');
  const journal = path.join(gitDir,'dalan-apply-undo');
  try {
    if (statIfPresent(journal)) throw new Error(`not applied: an interrupted apply has an undo snapshot at ${journal}; review it before removing it or applying again`);
    const files = checkPatch(root, body, baseSha, env, root);
    const before = snapshot(root, files);
    writeUndoSnapshot(journal, root, before);
    // Git checks all hunks before it starts, then writes file by file.
    const run = git(root, ['apply', '-'], body, env);
    if (run.status !== 0) {
      const failed = restore(before), reason = (run.stderr || run.error?.message || '').trim().slice(0, 300);
      if(failed.length) throw new Error(`git apply failed after a clean check, and ${failed.join(', ')} could not be restored; undo snapshot retained at ${journal}: ${reason}`);
      clearUndoSnapshot(journal);
      throw new Error(`git apply failed after a clean check; every touched file was restored to its earlier content: ${reason}`);
    }
    clearUndoSnapshot(journal);
    return files;
  } finally { unlock(); }
}

function checkPatch(dir, body, baseSha, env, root = worktreeRoot(dir, env)) {
  const problem = baseProblem(dir, baseSha, env);
  if (problem) throw new Error(`not applied: ${problem}`);
  if (!root) throw new Error('not applied: could not resolve the repository worktree top level');
  const check = git(root, ['apply', '--check', '-'], body, env);
  if (check.status !== 0) throw new Error(`not applied: git apply --check failed: ${(check.stderr || '').trim().slice(0, 300)}`);
  return listPatchFiles(root, body, env);
}

function clearUndoSnapshot(journal) {
  const pending=journal+'.pending';
  fs.renameSync(journal,pending);
  syncDirectory(path.dirname(journal));
  fs.rmSync(pending,{recursive:true});
}

// Read-only reverse-applicability check. A match does not establish who applied
// the change, its origin or its value. Empty patches never count as a match.
export function patchMatchesWorktree(dir, patch) {
  const body = Buffer.from(patch);
  if (!body.length) return false;
  dir = worktreeRoot(dir);
  if (!dir) return false;
  return git(dir, ['apply', '--check', '--reverse', '-'], body).status === 0;
}

// Observe reverse applicability once per remembered patch. This cannot identify who
// applied a change or whether it was useful, and never records an owner decision.
export async function detectPresentPatches(builds, cwd, { fetchPatch, onError = () => {} }) {
  const done = [];
  for (const b of builds.filter(x => !x.observed)) {
    try {
      const patch = cwd ? await fetchPatch(b) : null;
      if (!patch || !patchMatchesWorktree(cwd, patch)) continue;
      b.observed = true;
      done.push(b.rid);
    } catch (e) { onError(b, e); }
  }
  return done;
}
