#!/usr/bin/env node
// W5 name terms: the operator's deny_path_terms never withhold a file tracked at the pinned base commit. Only the hard-sensitive
// set and the owner's sensitive_paths do. The terms still refuse a path the worker selects that is not tracked (a new file).
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';

const home=fs.mkdtempSync(path.join(process.env.TMPDIR||os.tmpdir(),'dalan-nameterms-'));process.env.HOME=home;process.env.DALAN_HOME=home;process.env.DOT_BRIDGE_WORKSPACE_ROOT=path.join(home,'work');
const {validateSubmission}=await import('../src/submission-policy.mjs');
const {Store}=await import('../src/store.mjs'),{Workspace,writableScope,patchEditedFiles}=await import('../src/workspace.mjs'),{buildIneligible}=await import('../src/acp-bridge.mjs');
const run=(cmd,args,cwd)=>{const x=spawnSync(cmd,args,{cwd,encoding:'utf8'});if(x.status!==0)throw new Error(x.stderr||x.stdout);return x.stdout.trim();};
const terms=['session','key','token'];
try {
  fs.mkdirSync(path.join(home,'.config/dot-bridge'),{recursive:true});
  fs.writeFileSync(path.join(home,'.config/dot-bridge/submission-policy.json'),JSON.stringify({version:1,sensitive_paths:['internal/ledger.txt']}),{mode:0o600});
  const repo=path.join(home,'repo');fs.mkdirSync(repo,{recursive:true});
  run('git',['init','-q'],repo);run('git',['config','user.email','test@example.com'],repo);run('git',['config','user.name','Test'],repo);
  const files={'src/session-store.js':'export const a=1;\n','lib/keymap.js':'export const b=2;\n','src/plain.js':'export const c=3;\n','id_rsa':'-----BEGIN-----\n','internal/ledger.txt':'owner policy\n'};
  for(const [name,text] of Object.entries(files)){fs.mkdirSync(path.dirname(path.join(repo,name)),{recursive:true});fs.writeFileSync(path.join(repo,name),text);}
  run('git',['add','.'],repo);run('git',['commit','-qm','base'],repo);const base=run('git',['rev-parse','HEAD'],repo);
  process.env.DALAN_GITHUB_REPO_URL_EXAMPLE_HOWNER_SFIXTURE=repo;
  const scanInput=()=>({files:Object.keys(files),diffFiles:[],diff:'',symlinks:[],regularFiles:Object.keys(files)});
  const task=(extra={})=>({schema_version:1,request_id:'req_nameterms_1',brief:'Update the store.',expected_output:'A patch',execution_scope:'implementation',scope_paths:['.'],
    deny_path_terms:terms,inputs:[{github_repo:'example-owner/fixture',base_sha:base}],...extra});

  // Admission: only the hard-sensitive and owner-policy files are dropped; the term-named tracked files stay.
  const admitted=validateSubmission(task(),{scanInput});
  assert.deepEqual((admitted.scope_excluded||[]).map(e=>e.path).sort(),['id_rsa','internal/ledger.txt'],'only hard-sensitive and owner-policy files are withheld');
  // A new file the worker selects, that is not tracked, still hits the terms.
  assert.throws(()=>validateSubmission(task({output_paths:['notes/token.txt']}),{scanInput}),/sensitive path exclusion|credential path term/);
  assert.throws(()=>validateSubmission(task({output_paths:['notes/session-log.txt']}),{scanInput}),/credential path term/);
  // A tracked file named explicitly is not refused by its name.
  validateSubmission(task({scope_paths:['src/session-store.js','lib/keymap.js']}),{scanInput});

  // The workspace: reads, listings, the worker's copy and patches.
  const store=new Store(path.join(home,'db.sqlite')),ws=new Workspace(store),id=`req_${randomUUID()}`;
  store.submit({...admitted,request_id:id},'thread','environment','owner');
  const claim=store.claim(id,'dot','subject',10).claim_id;
  assert.equal(ws.read(id,claim,'subject','src/session-store.js').text,'export const a=1;\n');
  assert.equal(ws.read(id,claim,'subject','lib/keymap.js').text,'export const b=2;\n');
  assert.deepEqual(ws.list(id,claim,'subject','').files.sort(),['lib/keymap.js','src/plain.js','src/session-store.js']);
  for(const withheld of ['id_rsa','internal/ledger.txt']) assert.throws(()=>ws.read(id,claim,'subject',withheld),/outside scope_paths/,withheld);
  const {dir}=ws.ensure(id,claim,'subject',true);
  for(const name of ['src/session-store.js','lib/keymap.js','src/plain.js']) assert(fs.existsSync(path.join(dir,name)),`worker copy lacks ${name}`);
  for(const name of ['id_rsa','internal/ledger.txt']) assert(!fs.existsSync(path.join(dir,name)),`worker copy holds ${name}`);
  const edit='diff --git a/src/session-store.js b/src/session-store.js\n--- a/src/session-store.js\n+++ b/src/session-store.js\n@@ -1 +1 @@\n-export const a=1;\n+export const a=2;\n';
  ws.apply(id,claim,'subject',edit);
  assert.equal(fs.readFileSync(path.join(dir,'src/session-store.js'),'utf8'),'export const a=2;\n');
  for(const fresh of ['notes/token.txt','notes/session-log.txt']) {
    const created=`diff --git a/${fresh} b/${fresh}\nnew file mode 100644\n--- /dev/null\n+++ b/${fresh}\n@@ -0,0 +1 @@\n+x\n`;
    assert.throws(()=>ws.apply(id,claim,'subject',created),/outside scope_paths|rejected/,fresh);
    assert(!fs.existsSync(path.join(dir,fresh)),fresh);
  }

  // A patch that creates a term-named file in one section and "edits" it in another is still a creation.
  const twoSection='diff --git a/notes/token.txt b/notes/token.txt\nnew file mode 100644\n--- /dev/null\n+++ b/notes/token.txt\n@@ -0,0 +1 @@\n+x\n'+
    'diff --git a/notes/token.txt b/notes/token.txt\n--- a/notes/token.txt\n+++ b/notes/token.txt\n@@ -1 +1 @@\n-x\n+y\n';
  assert.throws(()=>ws.apply(id,claim,'subject',twoSection),/outside scope_paths|rejected/,'create-then-edit');
  assert(!fs.existsSync(path.join(dir,'notes/token.txt')),'create-then-edit made the file');
  // Pathspec magic never makes a new path look tracked: ':/lib/keymap.js' is a new file in a directory named ':'.
  const magic='diff --git a/:/lib/keymap.js b/:/lib/keymap.js\nnew file mode 100644\n--- /dev/null\n+++ b/:/lib/keymap.js\n@@ -0,0 +1 @@\n+x\n';
  assert.throws(()=>ws.apply(id,claim,'subject',magic),/outside scope_paths|rejected|invalid|path/,'pathspec magic');
  assert(!fs.existsSync(path.join(dir,':/lib/keymap.js')),'pathspec magic made the file');

  // The requester-side apply has no tree: a file the patch edits in place exists at base; a file it creates does not.
  const writable=writableScope(admitted);
  assert(writable('src/session-store.js',patchEditedFiles(edit)),'an in-place edit of a tracked term-named file is writable');
  assert(!writable('src/session-store.js'),'with no proof it exists at base, a term-named path stays withheld');
  const madeSession='diff --git a/notes/session-log.txt b/notes/session-log.txt\nnew file mode 100644\n--- /dev/null\n+++ b/notes/session-log.txt\n@@ -0,0 +1 @@\n+x\n';
  assert(!writable('notes/session-log.txt',patchEditedFiles(madeSession)),'a new term-named file stays refused');
  assert(!writable('notes/token.txt',patchEditedFiles(twoSection)),'create-then-edit is a creation, not an in-place edit');
  const copied='diff --git a/notes/token.txt b/notes/token.txt\nsimilarity index 100%\ncopy from src/plain.js\ncopy to notes/token.txt\n';
  assert(!writable('notes/token.txt',patchEditedFiles(copied)),'a copy section is a creation, not an in-place edit');
  assert(!writable('notes/token.txt',patchEditedFiles(copied.replace(/copy/g,'rename'))),'a rename section is a creation, not an in-place edit');
  assert.deepEqual([...patchEditedFiles(edit)],['src/session-store.js'],'a plain hunk edit still counts');
  const renamedThenEdited='diff --git a/src/plain.js b/notes/token.txt\nsimilarity index 100%\nrename from src/plain.js\nrename to notes/token.txt\n'+
    'diff --git a/notes/token.txt b/notes/token.txt\n--- a/notes/token.txt\n+++ b/notes/token.txt\n@@ -1 +1 @@\n-export const c=3;\n+export const c=4;\n';
  assert(!writable('notes/token.txt',patchEditedFiles(renamedThenEdited)),'rename-then-edit is a creation');
  assert(!writable('notes/token.txt',patchEditedFiles(renamedThenEdited.replace(/rename/g,'copy'))),'copy-then-edit is a creation');
  assert.equal(patchEditedFiles('diff --git "a/notes/tok\\145n.txt" "b/notes/tok\\145n.txt"\nnew file mode 100644\n'+renamedThenEdited.split('\n').slice(4).join('\n')).size,0,'a quoted header proves nothing');
  assert.deepEqual([...patchEditedFiles(edit+madeSession)],['src/session-store.js'],'an edit beside a plain new file still counts');
  const hiddenCreate='diff --git a/src/plain.js b/src/plain.js\n--- a/src/plain.js\n+++ b/src/plain.js\n@@ -1 +1 @@\n-export const c=3;\n+export const c=4;\n--- /dev/null\n+++ b/notes/token.txt\n@@ -0,0 +1 @@\n+x\n'+
    'diff --git a/notes/token.txt b/notes/token.txt\n--- a/notes/token.txt\n+++ b/notes/token.txt\n@@ -1 +1 @@\n-x\n+y\n';
  assert.deepEqual([...patchEditedFiles(hiddenCreate)],['src/plain.js'],'a creation hidden after a finished hunk is still a creation (git decides)');

  // An unreadable tree withholds a term-named file rather than exposing it.
  fs.renameSync(path.join(dir,'.git'),path.join(dir,'.git-away'));
  try { assert.throws(()=>ws.read(id,claim,'subject','lib/keymap.js')); } finally { fs.renameSync(path.join(dir,'.git-away'),path.join(dir,'.git')); }

  // The build route: a tracked file's name never refuses a build.
  const cfg=path.join(home,'producer.json');fs.writeFileSync(cfg,JSON.stringify({repo_selection:{exclude:[]},deny_path_terms:terms}));
  const env={DALAN_ACP_BUILD_OWNERS:'example-owner',DALAN_ACP_REPO_CONFIG:cfg};
  assert.equal(buildIneligible('example-owner/fixture',['src/session-store.js','lib/keymap.js'],env),null);
} finally { fs.rmSync(home,{recursive:true,force:true}); }
console.log('PASS name terms never withhold a file tracked at base; hard-sensitive, owner policy and new token files stay refused');
