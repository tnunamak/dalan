#!/usr/bin/env node
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { applyPatch, materialize } from '../src/patch-apply.mjs';

// BEGIN isolated pre-open permission check
{
  const source = fs.readFileSync(new URL('../src/patch-apply.mjs', import.meta.url), 'utf8');
  const start = source.indexOf('    let pr_url;'), end = source.indexOf('    published={branch,pr_url};', start);
  assert.ok(start >= 0 && end > start);
  const AsyncFunction = (async () => {}).constructor;
  const body = new AsyncFunction('recheck', 'ghCmd', 'branch', 'repo', 'ghRepo', 'targetBase', 'title', 'summary',
    source.slice(start, end) + 'return pr_url;');
  let opens = 0;
  await assert.rejects(body(async () => { throw new Error('approval withdrawn in fixture'); },
    () => { opens++; return 'https://github.com/example/repo/pull/1'; },
    'review-branch', 'example/repo', 'example/repo', 'main', 'Fixture', 'Fixture'),
  /branch review-branch exists; draft pull request not confirmed. approval withdrawn/);
  assert.equal(opens, 0);
}
// END isolated pre-open permission check

const scratch = path.join(os.homedir(), '.tmp', 'dalan-integrator');
fs.mkdirSync(scratch, { recursive: true, mode: 0o700 });
const fixture = fs.mkdtempSync(path.join(scratch, 'patch-apply-default-'));
const repo = path.join(fixture, 'repo');
const globalConfig = path.join(fixture, 'global.gitconfig');
fs.mkdirSync(repo);
const git = (...args) => {
  const result = spawnSync('git', ['-C', repo, '-c', 'user.name=patch apply test', '-c', 'user.email=patch-apply@example.invalid', ...args], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
};
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

git('init', '--quiet', '-b', 'main');
fs.writeFileSync(path.join(repo, 'note.txt'), 'before\n');
git('add', 'note.txt');
git('commit', '-m', 'base', '--quiet');
const baseSha = git('rev-parse', 'HEAD');
fs.writeFileSync(path.join(repo, 'note.txt'), 'after \n');
const diff = spawnSync('git', ['-C', repo, 'diff', '--binary'], { encoding: 'utf8' });
assert.equal(diff.status, 0, diff.stderr);
const patch = Buffer.from(diff.stdout + '\n');
fs.writeFileSync(path.join(fixture, 'patch.diff'), patch);
fs.writeFileSync(path.join(repo, 'note.txt'), 'before\n');
const configured = spawnSync('git', ['config', '--file', globalConfig, 'apply.whitespace', 'error'], { encoding: 'utf8' });
assert.equal(configured.status, 0, configured.stderr);
const previousGlobal = process.env.GIT_CONFIG_GLOBAL;
const previousNoSystem = process.env.GIT_CONFIG_NOSYSTEM;
process.env.GIT_CONFIG_GLOBAL = globalConfig;
process.env.GIT_CONFIG_NOSYSTEM = '1';
try {
  const visibleConfig = spawnSync('git', ['-C', repo, 'config', '--get', 'apply.whitespace'], { encoding: 'utf8' });
  assert.equal(visibleConfig.status, 0, visibleConfig.stderr);
  assert.equal(visibleConfig.stdout.trim(), 'error');
  const directApply = spawnSync('git', ['-C', repo, 'apply', '-'], { input: patch, encoding: 'utf8' });
  assert.notEqual(directApply.status, 0, 'Git itself must reject this patch with the configured policy');
  assert.match(directApply.stderr, /whitespace/i);
  assert.throws(() => applyPatch({ dir: repo, patch, sha256: digest(patch), baseSha }), /whitespace/i,
    'existing callers must inherit Git apply.whitespace=error from their configured global file');
  assert.equal(fs.readFileSync(path.join(repo, 'note.txt'), 'utf8'), 'before\n', 'a rejected patch leaves the checkout unchanged');
  console.log('patch-apply-default-test: existing callers retain inherited Git whitespace policy');
} finally {
  if (previousGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
  else process.env.GIT_CONFIG_GLOBAL = previousGlobal;
  if (previousNoSystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
  else process.env.GIT_CONFIG_NOSYSTEM = previousNoSystem;
}

after(() => fs.rmSync(fixture, {recursive:true,force:true}));

const id = 'req_patch_fixture';
const grantFile = path.join(fixture, 'grant.json');
const got = {
  status:'finished',
  assignment:{inputs:[{github_repo:'example/repo',base_sha:baseSha}]},
  report:{workspace_evidence:{patch_artifact:{artifact_id:'art_patch_fixture',size:patch.length,sha256:digest(patch)}}},
};

test('materialization rejects oversized declared patches before download', async () => {
  const original = got.report.workspace_evidence.patch_artifact;
  const artifact = {...original,size:64*1024*1024+1};
  let downloads=0;
  await assert.rejects(materialize({id,dir:repo,grantFile,dryRun:true,
    got:{...got,report:{workspace_evidence:{patch_artifact:artifact}}},
    download:async()=>{downloads++;return patch;},
  }), /patch exceeds the .* byte limit/);
  assert.equal(downloads,0);
});

git('config','remote.origin.url','https://github.com/example/repo.git');
git('config','user.name','patch apply test');
git('config','user.email','patch-apply@example.invalid');
fs.writeFileSync(grantFile,JSON.stringify({mode:'standing',grant:['repo:example/repo']}),{mode:0o600});

function fakePublication(t) {
  const gitPath=path.join(fixture,'fake-git'), ghPath=path.join(fixture,'fake-gh');
  fs.writeFileSync(gitPath,`#!/bin/sh
for arg do
  case "$arg" in
    ls-remote|push) exit 0;;
  esac
done
if [ "$3" = worktree ] && [ "$4" = remove ]; then exit 9; fi
exec git "$@"
`,{mode:0o700});
  fs.writeFileSync(ghPath,`#!/bin/sh
case "$1 $2" in
  'repo view') echo main;;
  'pr create') echo https://github.com/example/repo/pull/12;;
  *) exit 9;;
esac
`,{mode:0o700});
  const old={DALAN_GIT:process.env.DALAN_GIT,DALAN_GH:process.env.DALAN_GH};
  Object.assign(process.env,{DALAN_GIT:gitPath,DALAN_GH:ghPath});
  t.after(()=>{
    for(const [key,value] of Object.entries(old)) {
      if(value===undefined) delete process.env[key];
      else process.env[key]=value;
    }
    git('worktree','prune');
  });
  const retained=[];
  t.after(()=>{
    for(const directory of retained) {
      git('worktree','remove','--force',directory);
      fs.rmSync(path.dirname(directory),{recursive:true,force:true});
    }
  });
  return {retain:directory=>retained.push(directory), run:recheck=>materialize({dir:repo,got,id,grantFile,download:async()=>patch,recheck})};
}

test('materialization reports cleanup failure alongside the original failure', async t => {
  const fixture=fakePublication(t);
  await assert.rejects(fixture.run(async()=>{ throw new Error('approval withdrawn'); }),error=>{
    const worktree=error.cleanup_warning?.path;
    if(worktree) fixture.retain(worktree);
    return /approval withdrawn/.test(error.message)&&/remove temporary worktree failed/.test(error.message)&&fs.existsSync(worktree);
  });
});

test('materialization retains the confirmed draft URL when cleanup fails', async t => {
  const fixture=fakePublication(t);
  const result=await fixture.run(async()=>got);
  const worktree=result.cleanup_warning?.path;
  if(worktree) fixture.retain(worktree);
  assert.equal(result.pr_url,'https://github.com/example/repo/pull/12');
  assert.equal(result.published,true);
  assert(fs.existsSync(worktree));
});

const note=path.join(repo,'note.txt');
const apply=extra=>applyPatch({dir:repo,patch,baseSha,...extra});

test('patch apply refuses another writer until the first snapshot and write settle', t => {
  const lstat=fs.lstatSync.bind(fs);
  let attempted=false;
  t.mock.method(fs,'lstatSync',(file,...args)=>{
    if(file===note&&!attempted) {
      attempted=true;
      assert.throws(()=>apply(),/another patch apply is already running/);
    }
    return lstat(file,...args);
  });
  try {
    assert.deepEqual(apply(),['note.txt']);
    assert.equal(attempted,true);
  } finally { fs.writeFileSync(note,'before\n'); }
});

test('patch apply stops before writing after an unexpected snapshot error', t => {
  const lstat=fs.lstatSync.bind(fs);
  t.mock.method(fs,'lstatSync',(file,...args)=>{
    if(file===note) throw Object.assign(new Error('fixture snapshot I/O error'),{code:'EIO'});
    return lstat(file,...args);
  });
  try {
    assert.throws(()=>apply(), /fixture snapshot I\/O error/);
    assert.equal(fs.readFileSync(note,'utf8'),'before\n');
  } finally { fs.writeFileSync(note,'before\n'); }
});

test('an interrupted patch apply retains a durable undo snapshot', () => {
  const crashGit=path.join(fixture,'crash-git');
  fs.writeFileSync(crashGit,`#!/bin/sh
if [ "$3" = apply ] && [ "$4" = - ]; then
  printf 'partial write\\n' > "$2/note.txt"
  kill -KILL "$PPID"
  exit 1
fi
exec git "$@"
`,{mode:0o700});
  const journal=path.join(repo,'.git','dalan-apply-undo');
  const source=`import fs from 'node:fs';
    import {applyPatch} from './src/patch-apply.mjs';
    applyPatch({dir:${JSON.stringify(repo)},baseSha:${JSON.stringify(baseSha)},patch:fs.readFileSync(${JSON.stringify(path.join(fixture,'patch.diff'))})});`;
  try {
    const interrupted=spawnSync(process.execPath,['--input-type=module','-e',source],{
      env:{...process.env,DALAN_GIT:crashGit},encoding:'utf8',
    });
    assert.equal(interrupted.signal,'SIGKILL',interrupted.stderr);
    assert.equal(fs.readFileSync(note,'utf8'),'partial write\n');
    const snapshot=JSON.parse(fs.readFileSync(path.join(journal,'manifest.json'),'utf8'));
    const backup=snapshot.entries.find(entry=>entry.path==='note.txt');
    assert.equal(fs.readFileSync(path.join(journal,backup.backup),'utf8'),'before\n');
    assert.throws(()=>apply(),/interrupted apply has an undo snapshot/);
  } finally {
    fs.writeFileSync(note,'before\n');
    fs.rmSync(journal,{recursive:true,force:true});
  }
});
