// Build a worker's sealed patch into a commit on top of an existing pull request branch and keep it in the clone. The steward never
// writes to a remote branch: no push, no force, no merge. The commit is built in a private index, so the clone's own files and index
// are not touched, and it is held under a local ref until the owner decides what to do with it.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gitEnv } from './git-env.mjs';
import { ghEnv } from './gh-env.mjs';
import { githubPushRepo, listPatchFiles, publicationBudget, scanPublicationText, verifyPreparedBlobs, verifyPreparedEntries } from './patch-apply.mjs';
import { writableScope } from './workspace.mjs';
import { publisherCommitIdentity } from './publisher-credential.mjs';
import { plainBranchName } from './publication-binding.mjs';

const sha40 = /^[a-f0-9]{40}$/;
const branchName = /^dalan\/(?:[-\w]{8,128}|v1\/[a-f0-9]{40})$/;

function run(clone, args, { input, env, label, timeout = 60000, encoding = 'utf8' }) {
  const result = spawnSync(process.env.DALAN_GIT || 'git', ['-C', clone, '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args],
    { input, env, encoding, maxBuffer: 64 * 1024 * 1024, timeout, killSignal: 'SIGKILL' });
  result.label = label;
  return result;
}
function must(clone, args, options) {
  const result = run(clone, args, options);
  if (result.error || result.status !== 0) throw new Error(`steward: ${options.label} failed${result.status == null ? '' : ` (exit ${result.status})`}${result.stderr ? `: ${String(result.stderr).trim().split('\n').pop().slice(0, 200)}` : ''}`);
  return typeof result.stdout === 'string' ? result.stdout.trim() : result.stdout;
}

// The one remote of the clone whose push URL is this GitHub repository, as materialize requires.
export function remoteForRepo(clone, repo) {
  const env = gitEnv();
  must(clone, ['rev-parse', '--show-toplevel'], { env, label: 'verify the clone' });
  const names = must(clone, ['remote'], { env, label: 'list remotes' }).split(/\r?\n/).filter(Boolean);
  const matching = names.filter(name => {
    const urls = must(clone, ['remote', 'get-url', '--push', '--all', '--', name], { env, label: 'read push URL' }).split(/\r?\n/);
    return urls.length === 1 && githubPushRepo(urls[0]) === repo.toLowerCase();
  });
  if (matching.length !== 1) throw new Error(`steward: ${clone} needs exactly one remote whose push URL is github.com/${repo}`);
  return matching[0];
}

// A refusal that is the owner's configuration, not the job's: it names what is wrong and the repair, and carries a closed local_code the
// steward treats as terminal (it does not spend its automatic retry budget on a setting only the owner can change).
const CONFIG_REFUSALS = {
  publisher_credential_missing: repo => ['no dedicated publisher login is installed, so no fix commit was built for ' + repo,
    'install the publisher login in the publisher-gh folder beside materialize.json and record it in publisher.json'],
  publisher_credential_scope: repo => ['the dedicated publisher login does not cover ' + repo + ', so no fix commit was built',
    'add the repository to the publisher token and to the repositories in publisher.json'],
  publisher_identity_unusable: repo => ['the publisher login for ' + repo + ' names no usable commit identity (principal or commit_email in publisher.json), so no fix commit was built',
    'correct principal or commit_email in publisher.json'],
};
export function publisherRefusal(code, repo) {
  const [message, fix] = CONFIG_REFUSALS[code](repo);
  return Object.assign(new Error('steward: ' + code + ': ' + message + '. Fix: ' + fix), { local_code: code });
}

// The bridge steward identity: the dedicated publisher login's author and committer, as on every publication commit. The clone
// owner's own git identity is never read, so a kept fix is never attributed to the owner. No usable publisher identity, no commit.
function commitIdentity(publisher, commitDate, repo) {
  if (!publisher) throw publisherRefusal('publisher_credential_missing', repo);
  const identity = publisherCommitIdentity(publisher, commitDate ?? undefined);
  if (!identity) throw publisherRefusal('publisher_identity_unusable', repo);
  return { ...gitEnv(), GIT_TERMINAL_PROMPT: '0', ...identity };
}

function remoteTip(clone, remote, ref, env) {
  const out = must(clone, ['ls-remote', '--heads', remote, ref], { env, label: 'read the remote branch' });
  if (!out) return null;
  const cols = out.split(/\s+/);
  if (cols.length !== 2 || !sha40.test(cols[0]) || cols[1] !== ref) throw new Error('steward: the remote answered with an unexpected branch');
  return cols[0];
}

const scopeRefusal = (code, detail) => Object.assign(new Error(detail), { local_code: code });

export function assertStewardFixPaths(original, files, tracked) {
  if (!original || !['implementation','read-only'].includes(original.execution_scope) ||
      ['scope_paths','output_paths','scope_excluded','deny_path_terms'].some(key => original[key] != null && !Array.isArray(original[key])))
    throw scopeRefusal('steward_fix_scope_unverified', 'the original job’s writable scope could not be verified');
  let writable;
  try { writable = writableScope(original); }
  catch { throw scopeRefusal('steward_fix_scope_unverified', 'the original job’s writable scope could not be verified'); }
  if (writable && files.some(name => !writable(name, tracked)))
    throw scopeRefusal('steward_fix_outside_scope', 'the fix touches a path outside the original job’s writable scope; nothing was applied');
}

// Returns {sha, ready:true} when the commit was built (and is held under refs/dalan/fix-ready/ in the clone), {sha, already:true}
// when it was built before, or {stale:true} when the branch no longer points at the commit the patch was made against. The only
// remote calls are reads: ls-remote and fetch.
export function buildFixCommit({ clone, remote, branch, expectedSha, patchBytes, originalAssignment, message, commitDate = null, timeoutMs = 120000, publisher = null, repo = 'this repository' }) {
  if (typeof clone !== 'string' || !path.isAbsolute(clone)) throw new Error('steward: a fix needs an absolute clone path');
  if (!branchName.test(branch) || !sha40.test(expectedSha)) throw new Error('steward: a fix needs a dalan branch and the exact commit it was made against');
  // The publisher and its commit identity are judged before any local preparation, so a configuration refusal costs nothing else.
  const commitEnv = commitIdentity(publisher, commitDate, repo);
  // R-109: the coverage check lives here, not only in the CLI caller, so no caller can build a fix commit with a login that does not cover the repository.
  if (typeof publisher.covers !== 'function' || !publisher.covers(repo)) throw publisherRefusal('publisher_credential_scope', repo);
  const body = Buffer.isBuffer(patchBytes) ? patchBytes : Buffer.from(patchBytes);
  const ref = `refs/heads/${branch}`;
  const budget = publicationBudget(timeoutMs);
  const localEnv = gitEnv(); delete localEnv.GIT_ASKPASS; localEnv.GIT_NO_REPLACE_OBJECTS = '1';
  const netEnv = { ...ghEnv(), GIT_TERMINAL_PROMPT: '0' };
  must(clone, ['rev-parse', '--show-toplevel'], { env: localEnv, label: 'verify the clone' });
  const has = sha => run(clone, ['cat-file', '-e', `${sha}^{commit}`], { env: localEnv, label: 'look for the commit' }).status === 0;
  if (!has(expectedSha)) {
    run(clone, ['fetch', '--no-tags', '--no-write-fetch-head', remote, ref], { env: netEnv, label: 'fetch the branch' });
    if (!has(expectedSha)) run(clone, ['fetch', '--no-tags', '--no-write-fetch-head', remote, expectedSha], { env: netEnv, label: 'fetch a commit' });
    if (!has(expectedSha)) throw new Error(`steward: commit ${expectedSha.slice(0, 12)} is not in the clone or on the remote`);
  }
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-steward-'));
  try {
    const files = listPatchFiles(temp, body, undefined, budget.git);
    const tracked = new Set();
    // A later branch may contain paths that were not tracked by the original
    // job. For name-term exceptions, only the original exact tree is proof.
    if (Array.isArray(originalAssignment?.deny_path_terms) && originalAssignment.deny_path_terms.length > 0) {
      const base = (Array.isArray(originalAssignment.inputs) ? originalAssignment.inputs.find(input => typeof input?.github_repo === 'string' && input.github_repo.toLowerCase() === repo.toLowerCase() && sha40.test(input.base_sha ?? '')) : undefined)?.base_sha;
      if (!sha40.test(base ?? ''))
        throw scopeRefusal('steward_fix_scope_unverified', 'the original job does not name a valid exact tree');
      if (!has(base)) {
        run(clone, ['fetch', '--no-tags', '--no-write-fetch-head', remote, base], { env: netEnv, label: 'fetch the original commit' });
        if (!has(base)) throw scopeRefusal('steward_fix_scope_retry', 'the original job’s exact tree is unavailable');
      }
      for (const file of files) {
        const r = run(clone, ['--literal-pathspecs', 'ls-tree', '-z', base, '--', file],
          { env: localEnv, label: 'read only the original path entry', encoding: 'buffer' });
        if (r.error || r.status !== 0) throw scopeRefusal('steward_fix_scope_retry', 'the original job’s exact tree could not be read');
        if (r.stdout.length) tracked.add(file);
      }
    }
    assertStewardFixPaths(originalAssignment, files, tracked);
    const indexEnv = { ...localEnv, GIT_INDEX_FILE: path.join(temp, 'index') };
    must(clone, ['read-tree', expectedSha], { env: indexEnv, label: 'read the base tree' });
    for (const phase of [['--check'], []]) {
      const applied = run(clone, ['-c', 'apply.ignoreWhitespace=no', 'apply', '--cached', '--whitespace=nowarn', ...phase, '-'], { input: body, env: indexEnv, label: 'apply the sealed patch' });
      if (applied.status !== 0) throw Object.assign(new Error('steward: the sealed patch does not apply to the commit it was made against'), { local_code: 'patch_does_not_apply' });
    }
    const baseTree = must(clone, ['rev-parse', `${expectedSha}^{tree}`], { env: localEnv, label: 'read the base tree' });
    const tree = must(clone, ['write-tree'], { env: indexEnv, label: 'write the patched tree' });
    if (tree === baseTree) throw Object.assign(new Error('steward: the sealed patch changes nothing'), { local_code: 'patch_empty' });
    const changed = run(clone, ['diff-tree', '-r', '--raw', '--no-abbrev', '-z', '--no-renames', '--ignore-submodules=none', '--no-ext-diff', '--no-textconv', '--no-relative', baseTree, tree],
      { env: localEnv, label: 'list the changed files', encoding: 'buffer' });
    const prepared = verifyPreparedEntries(changed, files);
    assertStewardFixPaths(originalAssignment, prepared.paths, tracked);
    for (const name of prepared.paths) scanPublicationText(Buffer.from(name), budget);
    scanPublicationText(Buffer.from(message), budget);
    verifyPreparedBlobs(clone, prepared.objects, budget, localEnv);
    const sha = must(clone, ['commit-tree', '--no-gpg-sign', tree, '-p', expectedSha, '-m', message], { env: commitEnv, label: 'commit the patched tree' });
    if (!sha40.test(sha)) throw new Error('steward: git did not return a commit');
    // A read, not a write: has the branch moved since the patch was made?
    if (remoteTip(clone, remote, ref, netEnv) !== expectedSha) return { stale: true };
    const held = `refs/dalan/fix-ready/${sha}`;
    const already = run(clone, ['rev-parse', '--verify', '--quiet', held], { env: localEnv, label: 'look for a kept fix' }).status === 0;
    must(clone, ['update-ref', held, sha], { env: localEnv, label: 'keep the fix commit locally' });
    return already ? { sha, already: true } : { sha, ready: true };
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
}

// Steward preview never borrows a clone's Git transport or owner credentials. Git may
// read literal local metadata and objects, but all remote negotiation runs in private scratch.
const routeCode='steward_preview_route_unqualified', credentialCode='steward_preview_credentials_unavailable';
const remoteCode='steward_preview_remote_unavailable';
const routeError=(code,detail)=>Object.assign(new Error('steward: '+code+': '+detail),{local_code:code});
const unusableRoute=()=>routeError(routeCode,'preview requires exactly one literal HTTPS fetch URL for the enrolled GitHub repository');
const unavailableCredentials=()=>routeError(credentialCode,'preview has no separately approved GitHub fetch credential; it will not use clone, SSH or host credential helpers');
const httpsOnly=['-c','protocol.allow=never','-c','protocol.https.allow=always','-c','http.followRedirects=false','-c','credential.helper='];
const previewEnv = root => ({...gitEnv({PATH:process.env.PATH??'/usr/bin:/bin',HOME:root,XDG_CONFIG_HOME:root}),
  GIT_NO_REPLACE_OBJECTS:'1',GIT_TERMINAL_PROMPT:'0'});

function configuredPreviewUrl({clone,repo,remote},read,env) {
  const repoName=/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
  if(typeof clone!=='string'||!path.isAbsolute(clone)||typeof repo!=='string'||!repoName.test(repo)||
    repo.split('/').some(part=>part==='.'||part==='..'))throw unusableRoute();
  const local=(args)=>read(clone,['config','--local','--no-includes',...args],{env,label:'read literal Git configuration'});
  const keys=remote==null ? local(['--name-only','--get-regexp','^remote[.].*[.]url$']).stdout?.trim().split(/\r?\n/)??[]
    : ['remote.'+remote+'.url'];
  const matches=[];
  let needsCredential=false;
  for(const key of new Set(keys)) {
    if(!/^remote[.][A-Za-z0-9_.-]+[.]url$/.test(key))continue;
    const result=local(['--null','--get-all',key]);
    if(result.status!==0||typeof result.stdout!=='string'||!result.stdout.endsWith('\0'))continue;
    const urls=result.stdout.slice(0,-1).split('\0');
    if(urls.length!==1)continue;
    const url=urls[0];
    if(githubPushRepo(url)===repo.toLowerCase()&&/^https:\/\/github[.]com\//.test(url))matches.push(url);
    else if(githubPushRepo(url)===repo.toLowerCase())needsCredential=true;
    else if(/^https:\/\//.test(url)) {
      try {
        const parsed=new URL(url);
        if(parsed.hostname==='github.com'&&(parsed.username||parsed.password)&&
          githubPushRepo('https://github.com'+parsed.pathname)===repo.toLowerCase())needsCredential=true;
      } catch { /* malformed URL */ }
    }
  }
  if(!matches.length&&needsCredential)throw unavailableCredentials();
  if(matches.length!==1)throw unusableRoute();
  return matches[0];
}

function readPreviewRemote(read,temp,args,env) {
  const result=read(temp,['--git-dir='+temp,...httpsOnly,...args],{env,label:'read enrolled GitHub repository'});
  if(!result.error&&result.status===0)return String(result.stdout??'');
  const stderr=String(result.stderr??'');
  if(args[0]==='fetch'&&/could(?:n't| not) find remote ref/i.test(stderr))return null;
  if(/could not read (?:Username|Password)|authentication failed|terminal prompts disabled|HTTP.{0,24}40[13]/i.test(stderr))
    throw unavailableCredentials();
  throw routeError(remoteCode,'the enrolled repository could not be read using isolated HTTPS; no credentials were borrowed');
}

// The commit a branch points at now. Looking up a tip never opens the clone's
// remote, writes Git state there, or assumes a missing route means a missing branch.
export function fetchBranchTip({clone,repo,remote,branch}, {run:read=run}={}) {
  if(!plainBranchName(branch))return null;
  const temp=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'dalan-steward-tip-'));
  try {
    const env=previewEnv(temp), url=configuredPreviewUrl({clone,repo,remote},read,env);
    if(read(temp,['init','--bare','--quiet','--template=','--object-format=sha1'],
      {env:{...env,GIT_CEILING_DIRECTORIES:path.dirname(temp)},label:'prepare private Git evidence'}).status!==0)
      throw routeError(remoteCode,'the private preview workspace could not be prepared');
    const ref='refs/heads/'+branch;
    const output=readPreviewRemote(read,temp,['ls-remote','--heads','--',url,ref],env).trim();
    if(!output)return null;
    const [tip,seen,...extra]=output.split(/\s+/);
    if(!sha40.test(tip)||seen!==ref||extra.length)throw routeError(remoteCode,'the enrolled repository did not return the exact base ref');
    return tip;
  } finally {fs.rmSync(temp,{recursive:true,force:true});}
}

export function baseTipOrNull({clone,repo,remote,base},deps) {
  return fetchBranchTip({clone,repo,remote,branch:base},deps);
}

// Whether merging this exact head into the base would leave its tree unchanged (including squashed changes).
// Git's fetch and merge-tree write objects even when they don't move a ref; the proof uses private scratch.
export function changesOnBase({clone,repo,remote,base,baseTip,number=null,branch=null,headSha}, {run:read=run}={}) {
  if(!plainBranchName(base)||!sha40.test(String(headSha))||!sha40.test(String(baseTip))||
    (branch?!branchName.test(branch):!Number.isSafeInteger(number)||number<1))return null;
  let temp;
  try {
    temp=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'dalan-steward-preview-'));
    const env=previewEnv(temp), url=configuredPreviewUrl({clone,repo,remote},read,env);
    const local=(cwd,args,label)=>read(cwd,args,{env,label});
    const absolute=local(clone,['rev-parse','--path-format=absolute','--git-common-dir'],'locate existing Git objects');
    const common=String(absolute.stdout??'').trim();
    if(absolute.status!==0||!path.isAbsolute(common)||/[\r\n\0]/.test(common))return null;
    if(read(temp,['init','--bare','--quiet','--template=','--object-format=sha1'],
      {env:{...env,GIT_CEILING_DIRECTORIES:path.dirname(temp)},label:'prepare private Git evidence'}).status!==0)return null;
    fs.writeFileSync(path.join(temp,'objects/info/alternates'),path.join(common,'objects')+'\n',{mode:0o600,flag:'wx'});
    const complete=sha=>{
      if(local(temp,['cat-file','-e',sha+'^{commit}'],'look for the pinned commit').status!==0)return false;
      const objects=local(temp,['rev-list','--objects','--no-object-names','--missing=print',sha,'--'],'verify the pinned object closure');
      return !objects.error&&objects.status===0&&!/^\?/m.test(String(objects.stdout??''));
    };
    const ensure=(sha,ref)=>{
      if(complete(sha))return true;
      const fetched=readPreviewRemote(read,temp,['fetch','--no-tags','--no-write-fetch-head','--no-recurse-submodules','--',url,ref],env);
      return fetched!==null&&complete(sha);
    };
    // Ref fetch yields ancestors where advertised, then the original SHA and its closure decide.
    if(!ensure(baseTip,'refs/heads/'+base)||!ensure(headSha,branch?'refs/heads/'+branch:'refs/pull/'+number+'/head'))return null;
    const merged=local(temp,['merge-tree','--write-tree','--no-messages',baseTip,headSha],'try the merge');
    const tree=String(merged.stdout).split('\n')[0].trim();
    if(merged.error||!sha40.test(tree))return null;
    if(merged.status===1)return false;
    if(merged.status!==0)return null;
    const baseTree=local(temp,['rev-parse',baseTip+'^{tree}'],'read the base tree');
    return baseTree.status===0?tree===String(baseTree.stdout??'').trim():null;
  } catch(error) {
    if([routeCode,credentialCode,remoteCode].includes(error.local_code))throw error;
    return null;
  } finally {if(temp)fs.rmSync(temp,{recursive:true,force:true});}
}
