#!/usr/bin/env node
// --exclude-sensitive: a directory scope drops the sensitive files it holds (and says why) instead of failing the whole submit.
// A file the submitter named is never dropped quietly, and without the option the old refusal stands.
import assert from 'node:assert/strict';
import { portFromListeningBanner } from '../src/test-support/port.mjs';
import { adminSocketPath } from '../src/admin-socket.mjs';
import fs from 'node:fs';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import path, { join, resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';
import { homedir, tmpdir } from 'node:os';
import { randomUUID, createHash } from 'node:crypto';
import { isSensitiveRepoPath, matchesCredentialPathTerm, narrowScope, validateSubmission, scanGit, withoutBridgeSuffix } from '../src/submission-policy.mjs';
import { excludedPathsAccountedAtBase, excludedPathsAbsent, pinnedScopedSource, withholdExcludedPaths } from '../src/workspace.mjs';
import { descriptorPath, openAnchoredDirectory, openAnchoredChild, openAnchoredEntry } from '../src/confined-descriptor.mjs';
import { hostCheckRefusal } from '../src/host-execution-policy.mjs';

const files = ['codex-rs/app-server/src/lib.rs', 'codex-rs/app-server/src/auth_recovery_policy.yaml', 'codex-rs/app-server/schema/ChatgptAuthTokensRefreshParams.json', 'codex-rs/app-server/schema/Other.json', 'codex-rs/core/src/main.rs', 'codex-rs/core/.env', 'README.md', 'docs/guide.md'];
const scan = () => ({ files, diffFiles: [], diff: '', symlinks: [] });
const task = (scope, extra = {}) => ({ schema_version: 1, request_id: 'req_scope_0001', brief: 'Read the app server and summarize its lifecycle.', expected_output: 'A summary', execution_scope: 'read-only', inputs: [{ github_repo: 'o/codex', base_sha: 'a'.repeat(40) }], scope_paths: scope, ...extra });

await test('a pinned PR review pages ordinary source without revealing known secret files',t=>{
  const root=fs.mkdtempSync(join(tmpdir(),'dalan-pr-scope-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const git=(...args)=>{
    const r=spawnSync('git',['-C',root,...args],{encoding:'utf8'});
    assert.equal(r.status,0,r.stderr);
    return r.stdout;
  };
  const files=Array.from({length:205},(_,i)=>`app/[recordKey]/source-${i}.ts`);
  files.push('app/[recordKey]/secrets/route.test.ts','app/[recordKey]/credentials/format.ts');
  const readme='app/[recordKey]/route.ts', dictionary='server/data/common-passwords.txt';
  const env='app/[recordKey]/.env.local', credential='app/[recordKey]/auth-token.json';
  const link='app/[recordKey]/unsafe-link.ts';
  const put=(file,text)=>{
    fs.mkdirSync(join(root,file,'..'),{recursive:true});
    fs.writeFileSync(join(root,file),text);
  };
  git('init','-q');
  for (const path of [...files,readme,dictionary,env,credential]) put(path,'inert fixture\n');
  fs.symlinkSync('.env.local',join(root,link));
  git('add','-f','--all');
  git('-c','user.name=Fixture','-c','user.email=fixture@example.test','commit','-qm','synthetic base');
  const base=git('rev-parse','HEAD').trim();
  put(readme,'ordinary route changes\n');
  put(dictionary,'ordinary password dictionary changes\n');
  git('add','--all');
  git('-c','user.name=Fixture','-c','user.email=fixture@example.test','commit','-qm','synthetic review');
  const readHead=git('rev-parse','HEAD').trim();
  const regularFiles=git('ls-tree','-r','--name-only','-z',readHead).split('\0').filter(Boolean);
  const diffFiles=git('diff','--name-only','-z',base,readHead).split('\0').filter(Boolean);
  const diff=git('diff',base,readHead);
  const assignment=task(['.'],{brief:'Review the changes.',inputs:[{github_repo:'test/fixture',base_sha:base,head_sha:readHead}]});
  for(const worker of ['dot','muse']) {
    const options={worker,review:true,excludeSensitive:true,allowPagedReadScope:true,
      scanInput:()=>({files:regularFiles,regularFiles:regularFiles.filter(file=>file!==link),diffFiles,diff,symlinks:[link]})};
    const effective=validateSubmission(assignment,options);
    assert.equal(effective.paged_read_scope,true);
    assert.deepEqual(effective.scope_paths,[...files,readme,dictionary].sort());
    assert(!JSON.stringify(effective).includes(env));
    assert(!JSON.stringify(effective).includes(credential));
    assert(!JSON.stringify(effective).includes(link));
    assert.deepEqual(validateSubmission({...assignment,scope_paths:undefined},options).scope_paths,effective.scope_paths);
    assert.throws(()=>validateSubmission(assignment,{...options,
      scanInput:()=>({files:regularFiles,regularFiles,diffFiles:[...diffFiles,env],diff}),
    }),/hard sensitive path exclusion/);
    assert.throws(()=>validateSubmission({...assignment,scope_paths:[link,...diffFiles]},options),/symlink in repository scope/);
    const correction={...assignment,scope_paths:effective.scope_paths};
    assert.deepEqual(validateSubmission(correction,{...options,pagedReadPrior:effective}).scope_paths,effective.scope_paths);
    assert.throws(()=>validateSubmission({...correction,inputs:[{...assignment.inputs[0],head_sha:base}]},
      {...options,pagedReadPrior:effective}),/keep the pinned revision/);
  }
});

await test('a whole-repository read of a large repository is admitted with secret files withheld',()=>{
  const sources=Array.from({length:7000},(_,i)=>`packages/service-${i%40}/src/modules/feature-${i}/handler.test.ts`);
  const credentialNamed=Array.from({length:39},(_,i)=>`src/auth/credentials-${i}/token-store.ts`);
  const secrets=['.env','deploy/id_rsa',...Array.from({length:300},(_,i)=>`packages/service-${i%40}/src/modules/feature-${i}/.env.local`)];
  const all=[...sources,...credentialNamed,...secrets,'README.md'];
  const assignment=task(['.'],{brief:'Audit the test suite and run the tests.',inputs:[{github_repo:'o/big',base_sha:'a'.repeat(40)}]});
  for(const [excludeSensitive,submitted] of [[true,assignment],[false,{...assignment,scope_paths:undefined}]]) {
    const effective=validateSubmission(submitted,{worker:'dot',excludeSensitive,allowPagedReadScope:true,
      scanInput:()=>({files:all,regularFiles:all,diffFiles:[],diff:'',symlinks:[]})});
    assert.equal(effective.paged_read_scope,true);
    for(const file of [...sources,...credentialNamed,'README.md']) assert(effective.scope_paths.includes(file),file);
    for(const secret of secrets) assert(!effective.scope_paths.includes(secret),secret);
    assert(Buffer.byteLength(JSON.stringify(effective.scope_paths))>256*1024);
  }
});

await test('paged reads and listings reapply canonical owner policy to an existing grant',t=>{
  const root=fs.mkdtempSync(join(tmpdir(),'dalan-paged-policy-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const allowed='Project/Public.ts', withdrawn='Project/Restricte\u0301d/Note.ts';
  for(const file of [allowed,withdrawn]) {
    fs.mkdirSync(join(root,file,'..'),{recursive:true});
    fs.writeFileSync(join(root,file),'inert fixture\n');
  }
  const source=fs.readFileSync(new URL('../src/workspace.mjs',import.meta.url),'utf8');
  const functions=source.slice(source.indexOf('export const canonicalPath='),source.indexOf('function patchPaths('))
    .replaceAll(/^export /gm,'');
  const {scopeOf,requireScope,guardedFiles}=runInNewContext(functions+'\n({scopeOf,requireScope,guardedFiles})',{
    fs,path,isSensitiveRepoPath,matchesCredentialPathTerm,descriptorPath,openAnchoredDirectory,openAnchoredChild,openAnchoredEntry,
    sensitivePolicyPaths:()=>({paths:['project/Restrictéd'],error:null}),
  });
  const scope=scopeOf({paged_read_scope:true,scope_paths:[allowed,withdrawn]});
  assert.deepEqual(Array.from(guardedFiles(root,'',200,scope).files),[allowed]);
  assert.throws(()=>requireScope(withdrawn,scope),/outside scope_paths/);
  assert.doesNotThrow(()=>requireScope(allowed,scope));
});

await test('paged read limits one serialized UTF-8 list, not its aliases',()=>{
  const cap=1024*1024; // the exact policy boundary, independent of the implementation's constant
  const raw=Array.from({length:1600},(_,i)=>`bulk/path-${i}/${'界'.repeat(70)}/${'界'.repeat(70)}/${'界'.repeat(68)}.ts`);
  const missing=cap-Buffer.byteLength(JSON.stringify(raw),'utf8');
  assert.ok(missing>0);
  const files=raw.map((file,i)=>file+'a'.repeat(Math.floor(missing/raw.length)+(i<missing%raw.length?1:0)));
  const above=[...files]; above[0]+='a';
  assert.equal(Buffer.byteLength(JSON.stringify(files),'utf8'),cap);
  assert.equal(Buffer.byteLength(JSON.stringify(above),'utf8'),cap+1);
  assert.ok(JSON.stringify(above).length<cap,'a code-unit count would incorrectly accept this list');
  const withheld='bulk/.env';
  const assignment=task(['bulk'],{brief:'Review the fixture.',read_list:['bulk'],read_paths:['bulk']});
  const options=regularFiles=>({worker:'dot',review:true,excludeSensitive:true,allowPagedReadScope:true,
    scanInput:()=>({files:[...regularFiles,withheld],regularFiles:[...regularFiles,withheld],diffFiles:[],diff:'',symlinks:[]})});
  const effective=validateSubmission(assignment,options(files));
  assert.equal(effective.paged_read_scope,true);
  for(const key of ['scope_paths','read_list','read_paths']) assert.deepEqual(effective[key],files);
  const envelope=JSON.stringify({assignment:effective});
  assert.ok(Buffer.byteLength(envelope,'utf8')>cap);
  assert.ok(!envelope.includes(withheld));
  assert.throws(()=>validateSubmission(assignment,options(above)),/too many files to exclude/);
  const named=scope=>task(scope,{brief:'Review the fixture.'});
  assert.throws(()=>validateSubmission(named([withheld]),options(files)),/hard sensitive path exclusion/);
  const selected=validateSubmission(named([files[0]]),options(files));
  assert.deepEqual(selected.scope_paths,[files[0]]);
  assert.equal(selected.paged_read_scope,undefined);
});

await test('pinned source manifest and transfer include only approved immutable bytes',t=>{
  const root=fs.mkdtempSync(join(tmpdir(),'dalan-pinned-source-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const git=(...args)=>{
    const r=spawnSync('git',['-C',root,...args],{encoding:'utf8'});
    assert.equal(r.status,0,r.stderr);
    return r.stdout.trim();
  };
  git('init','-q');
  fs.mkdirSync(join(root,'safe'));
  const codePaths=['safe/token-lifecycle.ts','safe/client-credentials.ts','safe/signature.txt','safe/owner-password-verifier-store.ts','safe/reset-owner-password.ts'];
  for(const file of codePaths) fs.writeFileSync(join(root,file),'approved at pin\n');
  fs.writeFileSync(join(root,'safe','.env'),'LOCAL_FIXTURE=1\n');
  const stores=['safe/gcp-credentials.json','safe/prod-oauth-token.yaml','safe/passwords.txt.bak'];
  for(const file of stores) fs.writeFileSync(join(root,file),'opaque fixture marker\n');
  fs.writeFileSync(join(root,'safe','opaque.txt'),['-----BEGIN '+'PRIVATE KEY-----','synthetic fixture bytes','-----END '+'PRIVATE KEY-----'].join('\n'));
  fs.writeFileSync(join(root,'safe','omitted.txt'),'synthetic withheld marker\n');
  fs.writeFileSync(join(root,'outside.txt'),'different scope marker\n');
  fs.writeFileSync(join(root,'safe','unscannable.bin'),Buffer.from([0,255]));
  fs.symlinkSync('token-lifecycle.ts',join(root,'safe','alias.txt'));
  git('add','--all');
  git('-c','user.name=Fixture','-c','user.email=fixture@example.test','commit','-qm','synthetic pin');
  const pin=git('rev-parse','HEAD');
  fs.writeFileSync(join(root,'safe','token-lifecycle.ts'),'dirty replacement\n');
  const assignment=task(['safe'],{
    inputs:[{github_repo:'test/fixture',base_sha:pin}],
    scope_excluded:[{path:'safe/omitted.txt',reason:'fixture exclusion'}],
  });
  const build=validateSubmission(task(codePaths,{
    inputs:assignment.inputs,execution_scope:'implementation',
  }),{scanInput:()=>({files:codePaths,diffFiles:[],diff:''})});
  assert.deepEqual(build.scope_paths,codePaths);
  for(const file of stores) assert.throws(()=>validateSubmission(task([file],{inputs:assignment.inputs,execution_scope:'implementation'}),
    {scanInput:()=>({files:[file],diffFiles:[],diff:''})}),/hard sensitive path exclusion/,file);
  const {manifest,blobs}=pinnedScopedSource(root,assignment);
  const approved=Buffer.from('approved at pin\n');
  assert.deepEqual(manifest,{
    schema_version:1,pin,scope_complete:false,
    files:codePaths.toSorted().map(path=>({path,length:approved.length,sha256:createHash('sha256').update(approved).digest('hex')})),
  });
  assert.deepEqual([...blobs],codePaths.toSorted().map(path=>[path,approved]));
});

await test('Git can mark more omitted paths than a single argument vector can hold',t=>{
  // Insert tracked empty blobs directly, so the fixture needs only one index.
  const dir=fs.mkdtempSync(join(homedir(),'.tmp','dalan-withhold-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const omitted=Array.from({length:11000},(_,i)=>`-withhold-${'long name '.repeat(19)}${i}`);
  const git=(args,options={})=>{
    const result=spawnSync('git',args,{encoding:'utf8',maxBuffer:8*1024*1024,...options});
    if(result.error)throw result.error;
    assert.equal(result.status,0,result.stderr);
    return result.stdout;
  };
  git(['-C',dir,'init','-q']);
  const sha=git(['-C',dir,'hash-object','-w','--stdin'],{input:''}).trim();
  git(['-C',dir,'update-index','-z','--index-info'],{input:omitted.map(file=>`100644 ${sha}\t${file}\0`).join('')});
  const workspace=fs.readFileSync(new URL('../src/workspace.mjs',import.meta.url),'utf8');
  const source=workspace.slice(workspace.indexOf('function withholdExcludedPaths('),workspace.indexOf('export function excludedPathsAbsent('));
  const withhold=runInNewContext(source+'\nwithholdExcludedPaths',{fs,path,git,relative:file=>file});
  withhold(dir,{execution_scope:'implementation',scope_paths:['.'],scope_excluded:omitted.map(file=>({path:file}))});
  const marked=git(['-C',dir,'ls-files','-v','-z']).split('\0').filter(Boolean);
  assert.equal(marked.length,omitted.length);
  assert.ok(marked.every(record=>record.startsWith('S ')));
});

// A misspelled classification must not let this source tree run or expose the data fixture.
{
  const checkRoot = fs.mkdtempSync(join(tmpdir(), 'dalan-scope-proof-'));
  const code = 'connect/static-secret/page.tsx';
  const fixture = 'connect/static-secret/.env';
  const hardCode = 'diagnostics/.ssh/notes.ts';
  const hardAncestor = 'diagnostics/backup.pem/note.ts';
  const extra = 'connect/static-secret/key.pem';
  const fixtureFiles = [code, fixture, hardCode, hardAncestor];
  const gitFixture = (...args) => {
    const result = spawnSync('git', ['-C', checkRoot, ...args], {encoding:'utf8'});
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const put = file => {
    fs.mkdirSync(join(checkRoot, file, '..'), {recursive:true});
    fs.writeFileSync(join(checkRoot, file), 'inert fixture\n');
  };
  try {
    for (const file of fixtureFiles) put(file);
    gitFixture('init');
    gitFixture('add', '-f', '--', ...fixtureFiles);
    gitFixture('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'synthetic scope fixture');
    const assignment = validateSubmission(task(['.'], {
      execution_scope:'implementation',
      brief:'Update the implementation.',
      inputs:[{github_repo:'test/fixture',base_sha:gitFixture('rev-parse','HEAD')}],
    }), {scanInput:()=>({files:fixtureFiles,diffFiles:[],diff:'',symlinks:[]})});
    assert.deepEqual(assignment.scope_paths, ['.']);
    assert.deepEqual(assignment.scope_excluded.map(entry=>entry.path).sort(), [fixture,hardCode,hardAncestor].sort());
    assert.equal(excludedPathsAccountedAtBase(checkRoot, assignment), true, 'pinned tree admits code without admitting data');
    // Other refusals depend on this host's check switch; the proof must only remove the read-isolation refusal.
    assert.doesNotMatch(String(hostCheckRefusal(assignment,null,null,null,excludedPathsAccountedAtBase(checkRoot,assignment))), /scope_paths_read_isolation_unavailable/);
    assert.match(String(hostCheckRefusal(assignment,null,null,null,false)), /scope_paths_read_isolation_unavailable/);
    const incomplete = {...assignment,scope_excluded:assignment.scope_excluded.filter(entry=>entry.path!==fixture)};
    assert.equal(excludedPathsAccountedAtBase(checkRoot, incomplete), false, 'undeclared withheld file invalidates the pinned proof');
    assert.equal(excludedPathsAbsent(checkRoot, assignment), false, 'listed files must actually be absent');
    fs.rmSync(join(checkRoot,fixture));
    fs.rmSync(join(checkRoot,'diagnostics'),{recursive:true});
    assert.equal(fs.existsSync(join(checkRoot,code)),true);
    assert.equal(excludedPathsAbsent(checkRoot, assignment), true, 'ordinary directory may hold the surviving source');
    put(extra);
    assert.equal(excludedPathsAbsent(checkRoot, assignment), false, 'unlisted withheld data invalidates the live proof');
  } finally { fs.rmSync(checkRoot,{recursive:true,force:true}); }
}

// A symlinked ancestor cannot prove that an excluded path is absent.
{
  const root=fs.mkdtempSync(join(tmpdir(),'dalan-scope-unreadable-'));
  const outside=fs.mkdtempSync(join(tmpdir(),'dalan-scope-outside-'));
  try {
    fs.symlinkSync(outside,join(root,'blocked'));
    assert.equal(excludedPathsAbsent(root,{scope_excluded:[{path:'blocked/key.pem'}]}),false);
  } finally {
    fs.rmSync(root,{recursive:true,force:true});
    fs.rmSync(outside,{recursive:true,force:true});
  }
}

// A stale exclusion can name an empty directory; remove it without recursively deleting anything.
{
  const dir = fs.mkdtempSync(join(tmpdir(), 'dalan-withhold-directory-'));
  try {
    assert.equal(spawnSync('git', ['init', '-q', dir]).status, 0);
    fs.mkdirSync(join(dir, 'withheld'));
    const assignment = task(['.'], { execution_scope: 'implementation', scope_excluded: [{ path: 'withheld', reason: 'fixture' }] });
    withholdExcludedPaths(dir, assignment);
    assert.equal(fs.existsSync(join(dir, 'withheld')), false);
    fs.mkdirSync(join(dir, 'withheld'));
    fs.writeFileSync(join(dir, 'withheld', 'nested.txt'), 'fixture');
    assert.throws(() => withholdExcludedPaths(dir, assignment), /excluded directory is not empty/);
    assert.equal(fs.readFileSync(join(dir, 'withheld', 'nested.txt'), 'utf8'), 'fixture');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

// Overflow is a plain client error, through the same git helper used by scanInput.
for (const operation of ['diff', 'ls-tree']) {
  for (const code of ['ENOBUFS', 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER']) {
    const overflow = () => scanGit('fixture', [operation], (cmd, argv, options) => {
      assert.equal(cmd, 'git'); assert.deepEqual(argv, ['-C', 'fixture', operation]);
      assert.equal(options.maxBuffer, 32 * 1024 * 1024);
      return { error: Object.assign(new Error('overflow'), { code }), status: null };
    });
    assert.throws(() => validateSubmission(task(['docs']), { scanInput: overflow }), error => {
      assert.equal(error.constructor, Error);
      assert.equal(error.code, undefined, 'oversize is not an infrastructure failure');
      assert.equal(error.message, 'PR diff too large to scan: more than 32 MiB; split the review or name fewer files');
      return true;
    });
  }
}
assert.throws(() => scanGit('fixture', ['diff'], () => ({ error: Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }), status: null })), { code: 'DOT_BRIDGE_INFRASTRUCTURE' });
assert.throws(() => scanGit('fixture', ['diff'], () => ({ status: 1 })), { code: 'DOT_BRIDGE_INFRASTRUCTURE' });
assert.equal(scanGit('fixture', ['diff'], () => ({ status: 0, stdout: 'ok' })), 'ok');

// Ordinary filenames are visible in both read-only and implementation scopes.
{
  const names=['docs/README.md','docs/signature.txt','docs/auth-flow.json','docs/.env'];
  const scanInput=()=>({files:names,diffFiles:[],diff:'',symlinks:[]});
  const selected=validateSubmission(task(['docs']),{scanInput,excludeSensitive:true});
  assert.deepEqual(selected.scope_paths,names.slice(0,3).sort());
  const impl=validateSubmission(task(['docs'],{execution_scope:'implementation'}),{scanInput});
  assert.deepEqual(impl.scope_paths,['docs']);
  assert.deepEqual(impl.scope_excluded.map(({path})=>path),['docs/.env']);
}

// A job that only reads needs no option: the secret files leave the directory, and the sender reads which and why.
{ const warnings = [], read = validateSubmission(task(['codex-rs']), { scanInput: scan, warnings });
  assert.deepEqual(read, validateSubmission(task(['codex-rs']), { scanInput: scan, excludeSensitive: true }));
  assert.ok(read.scope_excluded.length > 0);
  for (const { path, reason } of read.scope_excluded.slice(0, 5)) assert.ok(warnings.some(text => text.startsWith('the worker does not get ') && text.includes(`${path} (${reason})`)), warnings.join('|')); }
// A linked correction keeps its prior omissions even when current policy would allow the name.
{
  const original='docs/Résumé.md', alias='docs/re\u0301sume\u0301.md', safe='docs/README.md';
  const scanDocs=()=>({files:[original,alias,safe],diffFiles:[],diff:'',symlinks:[]});
  assert.doesNotThrow(()=>validateSubmission(task([alias]),{scanInput:scanDocs}));
  const inheritedExclusions=[{path:original,reason:'previous owner policy'}];
  const options={scanInput:scanDocs,excludeSensitive:true,inheritedExclusions};
  assert.throws(()=>validateSubmission(task([alias]),options),/the prior assignment excluded this path/);
  const corrected=validateSubmission(task(['docs']),options);
  assert.deepEqual(corrected.scope_paths,[safe]);
  assert.ok(corrected.scope_excluded.some(entry=>entry.path===original&&entry.reason==='previous owner policy'));
  assert.ok(corrected.scope_excluded.some(entry=>entry.path===alias));
}
// Words that describe ordinary code and data do not create exclusions.
{ const code = ['src/auth_session.rs', 'src/logout-cancels-credential-setup.test.ts', 'docs/agent-authored/design.md', 'img/auth.png', 'src/auth.json', 'scripts/secrets.sh'];
  const r = validateSubmission(task(['src', 'docs', 'img', 'scripts']), { scanInput: () => ({ files: code, diffFiles: [], diff: '', symlinks: [] }), excludeSensitive: true });
  assert.equal(r.scope_excluded,undefined); }
// Recognized private directories stay excluded. Source directory names do not grant their individual files.
{
  const hard = ['secrets/.env', 'src/credentials/secrets.json', 'src/.ssh/config.ts', 'src/.credentials/client.py'];
  const safe = ['src/auth_session.rs', 'src/logout-cancels-credential-setup.test.ts', 'secrets/config.ts', 'src/credentials/client.py', 'src/SECRET/config.ts', 'Credential/client.py'];
  const tree = [...hard, ...safe], scanInput = () => ({ files: tree, diffFiles: [], diff: '', symlinks: [] });
  for (const f of hard) assert.throws(() => validateSubmission(task([f]), { scanInput }), /hard sensitive path exclusion/, f);
  for (const f of safe) assert.doesNotThrow(() => validateSubmission(task([f]), { scanInput }), f);
  assert.deepEqual(validateSubmission(task(['src/credentials'],{brief:'Read src/credentials.'}),
    {scanInput,excludeSensitive:true}).scope_paths,['src/credentials/client.py']);
}
// A directory name alone does not withhold ordinary source below it: only a file that is itself
// secret material (or an owner-listed path) is withheld, wherever it sits.
{
  const signing = 'apps/site/src/lib/signing';
  const ordinary = [`${signing}/sign.ts`, `${signing}/verify.ts`];
  const key = `${signing}/private-key.pem`, env = `${signing}/.env`;
  const secretsOrdinary = 'apps/site/src/lib/secrets/handler.ts';
  const tree = [...ordinary, key, env, secretsOrdinary];
  const scanInput = () => ({ files: tree, diffFiles: [], diff: '', symlinks: [] });
  // Whole-repository implementation scope: the signing source stays, the key and env files drop.
  const impl = validateSubmission(task(['.'], { execution_scope: 'implementation', brief: 'Update the signing code.' }), { scanInput });
  assert.deepEqual(impl.scope_paths, ['.']);
  assert.deepEqual(impl.scope_excluded.map(({path}) => path).sort(), [env, key].sort());
  // A signing directory holding only ordinary source is fully readable, unnamed and named.
  const cleanScan = () => ({ files: ordinary, diffFiles: [], diff: '', symlinks: [] });
  const read = validateSubmission(task([signing], { brief: `Read ${signing}.` }), { scanInput: cleanScan, excludeSensitive: true });
  assert.deepEqual(read.scope_paths, [signing]);
  assert.equal(read.scope_excluded, undefined);
  // With secret material inside, read-only narrowing keeps the source and drops only that material.
  const narrowed = validateSubmission(task([signing], { brief: `Read ${signing}.` }), { scanInput, excludeSensitive: true });
  assert.deepEqual(narrowed.scope_paths, [...ordinary].sort());
  assert.deepEqual(narrowed.scope_excluded.map(({path}) => path).sort(), [env, key].sort());
  // An explicitly named protected path still refuses, as does a file itself named signing.
  for (const f of [key, env]) assert.throws(() => validateSubmission(task([f]), { scanInput }), /hard sensitive path exclusion/, f);
  assert.throws(() => validateSubmission(task([signing]), { scanInput: () => ({ files: [signing], diffFiles: [], diff: '', symlinks: [] }) }),
    /hard sensitive path exclusion/, signing);
  // A directory literally named secrets follows the existing rule: its ordinary files stay readable.
  const secrets = validateSubmission(task(['apps/site/src/lib/secrets'], { brief: 'Read apps/site/src/lib/secrets.' }), { scanInput, excludeSensitive: true });
  assert.deepEqual(secrets.scope_paths, ['apps/site/src/lib/secrets']);
  assert.equal(secrets.scope_excluded, undefined);
}
// Known store paths stay denied. Source files with the same topics stay readable.
{
  const stores=['config/jwt_secret','config/client_secret','auth/passwords.txt','auth/htpasswd','img/recovery-key.png','auth/github-recovery-codes.txt','img/recovery-keys.png','auth/recovery-keys.txt'];
  const ordinary=['src/config/credentials.ts','src/secrets.py','src/keys/private-key.ts','src/owner-credential.ts','src/service-account.ts','src/recovery-key.ts','docs/secrets.md'];
  const one=file=>()=>validateSubmission(task([file]),{scanInput:()=>({files:[...stores,...ordinary],diffFiles:[],diff:'',symlinks:[]})});
  for(const file of stores) assert.throws(one(file),/hard sensitive/,file);
  for(const file of ordinary) assert.doesNotThrow(one(file),file);
  const many = Array.from({ length: 201 }, (_, i) => `src/f${i}.ts`);
  assert.throws(() => validateSubmission(task(['docs'], { brief: `Review ${many.join(', ')}.` }), { scanInput: () => ({ files: ['docs/a.md', ...many], diffFiles: [], diff: '', symlinks: [] }) }), /scope growth limit/);
  const withDiff = diff => () => validateSubmission(task(['src'], { inputs: [{ github_repo: 'o/r', base_sha: 'a'.repeat(40), head_sha: 'b'.repeat(40) }] }), { scanInput: () => ({ files: ['src/ok.ts'], diffFiles: ['src/ok.ts'], diff, symlinks: [] }) });
  assert.throws(withDiff('+const url = "postgres://admin:' + 'hunter2pw' + '@database.acme-corp.io:5432/app";'), /hard sensitive patch content/);
  // RFC 2606 and RFC 6761 reserved hosts are fixtures: a password URL on one is not a secret.
  for(const host of ['example.test','api.example','x.invalid','db.localhost','example.com'])
    assert.doesNotThrow(withDiff('-    `https://user:' + 'pw@' + host + '/profile`,'),host);
  assert.throws(withDiff('+const url = "https://user:' + 'pw' + '@evil.test.com/x";'), /hard sensitive patch content/);
  // The reserved name must end the host: a later @, _ or label still names a real host and is refused.
  for(const host of ['foo.test@evil.com','foo.test_evil.com','localhost@evil.com','x.test:443@evil.com','x.test;@evil.com','x.test,@evil.com','localhost:443@evil.com','x.test\t@evil.com','localhost\n@evil.com','localhost.evil.com','db.evil.com','example.com.evil.com','127.0.0.1.evil.com','host.docker.internal.evil.com','localhost-evil.com','db-prod.acme.com'])
    assert.throws(withDiff('+const url = "https://u:' + 'pw@' + host + '/x";'), /hard sensitive patch content/, host);
  assert.doesNotThrow(withDiff('+const url = "https://u:' + 'pw@foo.test./x";'));
  assert.throws(withDiff('+const slack = "' + 'xoxb-' + '840271593618-qzkwvhtrbm";'), /hard sensitive patch content/);
  assert.doesNotThrow(withDiff('+const url = "postgres://postgres:postgres@localhost:5432/test";'));
  // Single-label local service names (compose style) stay exempt; a dotted suffix does not.
  for(const host of ['postgres-db:5432','redis_1','localhost.:8080','db'])
    assert.doesNotThrow(withDiff('+const url = "postgres://u:' + 'pw@' + host + '/x";'), host); }
// with it, the sensitive files leave the scope and the rest stays
const warnings = [], out = validateSubmission(task(['codex-rs']), { scanInput: scan, excludeSensitive: true, warnings });
assert.deepEqual(out.scope_paths, ['codex-rs/app-server', 'codex-rs/core/src']);
assert.deepEqual(out.scope_excluded.map(d => d.path).sort(), ['codex-rs/core/.env']);
assert.ok(out.scope_excluded.every(d => d.reason && !d.reason.includes('undefined')), JSON.stringify(out.scope_excluded));
assert.match(out.scope_excluded.find(d => d.path.endsWith('.env')).reason, /hard sensitive/);
assert.match(out.brief, /Bridge scope note: 1 sensitive file\(s\) are outside scope_paths; do not read them/);
assert.ok(warnings.some(w => /^the worker does not get 1 file of the scope: codex-rs\/core\/\.env \(/.test(w)), warnings.join('|'));
// read_paths and read_list follow the narrowed scope, or they would still name the dropped files' directory
const withReads = validateSubmission(task(['codex-rs'], { read_paths: ['codex-rs'], read_list: ['codex-rs'] }), { scanInput: scan, excludeSensitive: true });
assert.deepEqual(withReads.read_paths, withReads.scope_paths); assert.deepEqual(withReads.read_list, withReads.scope_paths);
// a directory with no sensitive file below it stays whole
assert.deepEqual(validateSubmission(task(['codex-rs', 'docs']), { scanInput: scan, excludeSensitive: true }).scope_paths.includes('docs'), true);
assert.deepEqual(narrowScope(['codex-rs/core'], files, ['codex-rs/core/.env']), ['codex-rs/core/src']);
// nothing sensitive: the payload is untouched
const clean = task(['docs']), cleanOut = validateSubmission(clean, { scanInput: scan, excludeSensitive: true });
assert.deepEqual({ ...cleanOut, brief: clean.brief }, clean);
// a free-form brief gets the full scope_paths list in its text (the worker's reviewer judges reads by the prose), once
assert.equal(cleanOut.brief, `${clean.brief}\n\nRead allow-list (scope_paths; every path below, and everything under a listed directory, may be read):\ndocs`);
assert.equal(validateSubmission(cleanOut, { scanInput: scan, excludeSensitive: true }).brief, cleanOut.brief, 'allow-list appended twice');
assert.match(out.brief, /Read allow-list \(scope_paths[^\n]*\n(?:[^\n]+\n)*[^\n]+$/, 'narrowed scope also listed');
assert.ok(out.brief.indexOf('Bridge scope note') < out.brief.indexOf('Read allow-list (scope_paths'), 'note, then list');
// a long list is cut to fit the brief limit and says the rest stays readable
{ const many = Array.from({ length: 300 }, (_, i) => `docs/f${i}-${'x'.repeat(120)}.md`), big = task(['docs'], { brief: 'y'.repeat(6000) });
  const r = validateSubmission({ ...big, scope_paths: many }, { scanInput: () => ({ files: many, diffFiles: [], diff: '', symlinks: [] }) });
  assert.ok(Buffer.byteLength(r.brief) <= 65536 && /\n\.\.\.and \d+ more paths in scope_paths, all readable$/.test(r.brief), 'truncated allow-list'); }
// an unnamed excluded file in the brief warns
{ const w = []; validateSubmission(task(['docs'], { brief: 'Review it. [excluded file] is excluded by policy.' }), { scanInput: scan, warnings: w });
  assert.ok(w.some(x => /excluded file without naming it/.test(x)), w.join('|')); }
// a path in scope_paths is not dropped but refused; a name in the brief is a warning, and the file stays out
assert.throws(() => validateSubmission(task(['codex-rs/core/.env']), { scanInput: scan, excludeSensitive: true }), /hard sensitive path exclusion/);
const onlyNamed = (assignment, options, name) => { const warnings = [], job = validateSubmission(assignment, { scanInput: scan, ...options, warnings });
  assert.ok(warnings.some(w => w.includes(`the brief names ${name}`) && w.includes('changes nothing')), warnings.join('|'));
  assert.ok(!job.scope_paths.some(p => p.endsWith('.env')), job.scope_paths.join());
  if (job.scope_paths.some(p => p.startsWith('codex-rs'))) assert.ok(job.scope_excluded.some(entry => entry.path === 'codex-rs/core/.env')); return job; };
onlyNamed(task(['codex-rs'], { brief: 'Read codex-rs/core/.env first.' }), { excludeSensitive: true }, 'codex-rs/core/.env');
// a deleted file in a PR diff stays covered by the narrowed scope; a sensitive file in the diff is refused, not dropped
{
  const withDiff = { files, diffFiles: ['codex-rs/core/old.rs'], diff: '', symlinks: [] };
  const review = task(['codex-rs'], { inputs: [{ github_repo: 'o/codex', base_sha: 'a'.repeat(40), head_sha: 'b'.repeat(40) }] });
  const narrowed = validateSubmission(review, { scanInput: () => withDiff, excludeSensitive: true }).scope_paths;
  assert.ok(narrowed.some(p => 'codex-rs/core/old.rs'.startsWith(p)), `a deleted diff file is covered by ${narrowed}`);
  assert.throws(() => validateSubmission(review, { scanInput: () => ({ ...withDiff, diffFiles: ['codex-rs/core/.env.old'] }), excludeSensitive: true }), /hard sensitive path exclusion: codex-rs\/core\/\.env\.old/);
}
// a named path in the brief's read list is refused, not dropped
assert.throws(() => validateSubmission(task(['codex-rs'], { brief: 'Read the code.\nRead allow-list: codex-rs/core/.env' }), { scanInput: scan, excludeSensitive: true }), /hard sensitive path exclusion/);
// Implementation keeps the directory grant for new files while withholding sensitive entries.
{ const impl = validateSubmission(task(['codex-rs'], { execution_scope: 'implementation' }), { scanInput: scan });
  assert.deepEqual(impl.scope_paths, ['codex-rs']);
  assert.ok(impl.scope_excluded.some(entry => entry.path === 'codex-rs/core/.env'));
  assert.equal(impl.scope_excluded.length,1);
  assert.throws(() => validateSubmission(task(['codex-rs/core/.env'], { execution_scope: 'implementation' }), { scanInput: scan }), /hard sensitive path exclusion/);
  assert.throws(() => validateSubmission(task(['codex-rs/core/.env'], { execution_scope: 'implementation' }), { scanInput: scan }), /hard sensitive path exclusion/);
  const withLink=validateSubmission(task(['codex-rs'], { execution_scope: 'implementation' }), { scanInput: () => ({ files: ['codex-rs/a.js', 'codex-rs/link'], diffFiles: [], diff: '', symlinks: ['codex-rs/link'] }) });
  assert.deepEqual(withLink.scope_paths,['codex-rs']);
  assert.deepEqual(withLink.scope_excluded,[{path:'codex-rs/link',reason:'symlink (the workspace never follows symlinks)'}]);
  assert.throws(() => validateSubmission(task(['codex-rs/link'], { execution_scope: 'implementation' }), { scanInput: () => ({ files: ['codex-rs/a.js', 'codex-rs/link'], diffFiles: [], diff: '', symlinks: ['codex-rs/link'] }) }), /symlink in repository scope/); }
// A stored brief read back and resubmitted or corrected is admitted again: admission strips its own appended
// suffix (scope note, then allow-list, then output_paths) before scanning, then appends a fresh one. Both note
// wordings and the ", and N more" form round-trip; requester prose naming a sensitive path warns.
{ const storedImpl = validateSubmission(task(['codex-rs'], { execution_scope: 'implementation' }), { scanInput: scan });
  assert.match(storedImpl.brief, /Bridge scope note: 1 sensitive file\(s\) are withheld from the workspace; do not read them: codex-rs\/core\/\.env\./);
  const { scope_excluded: _implExcluded, ...implResubmit } = storedImpl;
  const implAgain = validateSubmission(implResubmit, { scanInput: scan });
  assert.equal(implAgain.brief, storedImpl.brief, 'withheld-note brief resubmits unchanged');
  assert.deepEqual(implAgain.scope_excluded, storedImpl.scope_excluded);
  const { scope_excluded: _outExcluded, ...outResubmit } = out;
  const outAgain = validateSubmission(outResubmit, { scanInput: scan, excludeSensitive: true });
  assert.ok(!outAgain.brief.includes('Bridge scope note'), 'outside-scope_paths note does not refuse its own resubmit');
  assert.equal(outAgain.brief.split('Read allow-list (scope_paths').length, 2, 'allow-list appended once on resubmit');
  const manyFiles = [...Array.from({ length: 25 }, (_, i) => `big/d${i}/.env`), 'big/ok.js'];
  const manyScan = () => ({ files: manyFiles, diffFiles: [], diff: '', symlinks: [] });
  const storedMany = validateSubmission(task(['big'], { execution_scope: 'implementation', brief: 'Update big.' }), { scanInput: manyScan });
  assert.match(storedMany.brief, /, and 5 more\./);
  const { scope_excluded: _manyExcluded, ...manyResubmit } = storedMany;
  assert.equal(validateSubmission(manyResubmit, { scanInput: manyScan }).brief, storedMany.brief, '", and N more" note resubmits unchanged');
  onlyNamed(task(['codex-rs'], { brief: 'Read .env first.' }), { excludeSensitive: true }, '.env');
  onlyNamed(task(['codex-rs'], { execution_scope: 'implementation', brief: `Read codex-rs/core/.env first.${storedImpl.brief.slice(storedImpl.brief.indexOf('\n\nBridge scope note:'))}` }), {}, 'codex-rs/core/.env'); }
// A template is an ordinary file: a job may name it, read it and change it.
{ const templates = ['app/.env.example', 'app/main.js', 'app/prod.env', 'app/terraform.tfvars'], tree = () => ({ files: templates, diffFiles: [], diff: '', symlinks: [] });
  const add = validateSubmission(task(['app'], { execution_scope: 'implementation', brief: 'Add PORT to app/.env.example and mention it in app/main.js.' }), { scanInput: tree });
  assert.deepEqual(add.scope_excluded.map(entry => entry.path), ['app/prod.env', 'app/terraform.tfvars'], 'the template stays, the filled-in files are withheld');
  assert.deepEqual(validateSubmission(task(['app/.env.example'], { brief: 'Read it.' }), { scanInput: tree }).scope_paths, ['app/.env.example']);
  // A mention refuses no job: the file stays withheld. Naming one as a path still refuses.
  for (const brief of ['The app reads process.env at the start.', 'Say in app/main.js that settings come from terraform.tfvars.', 'Document app/prod.env in app/main.js.', 'Use env.production in the build.']) {
    const job = validateSubmission(task(['app'], { execution_scope: 'implementation', brief }), { scanInput: tree });
    assert.ok(job.scope_excluded.some(entry => entry.path === 'app/prod.env'), brief);
  }
  for (const file of ['app/prod.env', 'app/terraform.tfvars']) assert.throws(() => validateSubmission(task([file], { execution_scope: 'implementation' }), { scanInput: tree }), /hard sensitive path exclusion/, file);
  assert.throws(() => validateSubmission(task(['app'], { execution_scope: 'implementation', output_paths: ['app/stage.env'] }), { scanInput: tree }), /sensitive/); }
// A suffix look-alike that is not builder-shaped is requester text: it is kept and scanned, never
// silently stripped. A look-alike that exactly matches the builder output still strips (accepted).
{
  const allowHeading = 'Read allow-list (scope_paths; every path below, and everything under a listed directory, may be read):';
  const outputHeading = 'Output paths (output_paths; may create):';
  const fakeNote = wording => `\n\nBridge scope note: 1 sensitive file(s) are ${wording}; do not read them: codex-rs/core/.env.`;
  // A fake note with a wrong count is kept and scanned: the name in it is a warning.
  assert.ok(onlyNamed(task(['docs'], { brief: 'Do docs.\n\nBridge scope note: 2 sensitive file(s) are outside scope_paths; do not read them: codex-rs/core/.env.' }), { excludeSensitive: true }, 'codex-rs/core/.env').brief.includes('Bridge scope note: 2'), 'fake note with wrong count');
  // An ordinary brief ending in the allow-list heading plus prose keeps those lines.
  const prose = validateSubmission(task(['docs'], { brief: `Summarize.\n\n${allowHeading}\ncheck the thing\n- item` }), { scanInput: scan, excludeSensitive: true });
  assert.ok(prose.brief.includes('check the thing\n- item'), 'prose under a fake allow-list heading is kept');
  const proseOutput = validateSubmission(task(['docs'], { brief: `Summarize.\n\n${outputHeading}\nwrite the summary here` }), { scanInput: scan, excludeSensitive: true });
  assert.ok(proseOutput.brief.includes('write the summary here'), 'prose under a fake output heading is kept');
  // Round trip: note plus allow-list plus output_paths together, and scope '.' with a note only.
  const together = validateSubmission(task(['codex-rs'], { execution_scope: 'implementation', brief: 'Update codex-rs.', output_paths: ['notes/out.md'] }), { scanInput: scan });
  assert.ok(together.brief.indexOf('Bridge scope note') < together.brief.indexOf(allowHeading) && together.brief.indexOf(allowHeading) < together.brief.indexOf(outputHeading), 'note, allow-list, output order');
  const { scope_excluded: _togetherExcluded, ...togetherResubmit } = together;
  assert.equal(validateSubmission(togetherResubmit, { scanInput: scan }).brief, together.brief, 'note+allow+output resubmits unchanged');
  const dotScope = validateSubmission(task(['.'], { execution_scope: 'implementation', brief: 'Update the app.' }), { scanInput: scan });
  assert.ok(dotScope.brief.includes('Bridge scope note') && !dotScope.brief.includes(allowHeading), "scope '.' gets a note only");
  const { scope_excluded: _dotExcluded, ...dotResubmit } = dotScope;
  assert.equal(validateSubmission(dotResubmit, { scanInput: scan }).brief, dotScope.brief, "scope '.' note-only resubmits unchanged");
  // After a trailing newline or CRLF, or doubled, the suffix is requester text: it is scanned, and the name in it is a warning.
  const suffix = together.brief.slice(together.brief.indexOf('\n\nBridge scope note:'));
  for (const [label, brief] of [['trailing newline', `${together.brief}\n`], ['CRLF', `${together.brief}\r\n`], ['doubled suffix', `${together.brief}${suffix}`]]) {
    assert.ok(onlyNamed({ ...togetherResubmit, brief }, {}, 'codex-rs/core/.env'), label);
  }
  // A brief that is only a suffix is never admitted empty.
  const onlyAllow = validateSubmission(task(['docs'], { brief: `\n\n${allowHeading}\ndocs` }), { scanInput: scan, excludeSensitive: true });
  assert.ok(onlyAllow.brief.trim().length > 0 && onlyAllow.brief.includes('docs'), 'suffix-only brief is not admitted empty');
  assert.ok(onlyNamed(task(['docs'], { brief: fakeNote('outside scope_paths') }), { excludeSensitive: true }, 'codex-rs/core/.env').brief.includes('Bridge scope note'), 'note-only brief is scanned, not admitted empty');
}
// Strict suffix shape: blocks strip only in builder order (note, allow-list, output_paths) as one
// contiguous tail, with only paths the builders can emit, within the size the builders can emit.
// Anything else stays in the brief and is scanned.
{
  const allowHeading = 'Read allow-list (scope_paths; every path below, and everything under a listed directory, may be read):';
  const outputHeading = 'Output paths (output_paths; may create):';
  const note = '\n\nBridge scope note: 1 sensitive file(s) are outside scope_paths; do not read them: codex-rs/core/.env.';
  // Out-of-order blocks strip nothing: a note after the allow-list, and output before the allow-list.
  const noteAfterAllow = `Do docs.\n\n${allowHeading}\ndocs${note}`;
  assert.equal(withoutBridgeSuffix(noteAfterAllow), noteAfterAllow, 'note after allow-list is not stripped');
  onlyNamed(task(['docs'], { brief: noteAfterAllow }), { excludeSensitive: true }, 'codex-rs/core/.env');
  const outputBeforeAllow = `Do docs.\n\n${outputHeading}\nnotes/out.md\n\n${allowHeading}\ndocs`;
  assert.equal(withoutBridgeSuffix(outputBeforeAllow), outputBeforeAllow, 'output before allow-list is not stripped');
  // In-order note, allow-list and output still strip together.
  assert.equal(withoutBridgeSuffix(`Do docs.${note}\n\n${allowHeading}\ndocs\n\n${outputHeading}\nnotes/out.md`), 'Do docs.', 'in-order suffix strips');
  // A suffix-only brief at the rebuild site keeps its text when a sensitive file is dropped:
  // the stored brief is not reduced to bridge text only.
  const onlySuffix = `\n\n${allowHeading}\ncodex-rs`;
  const rebuilt = validateSubmission(task(['codex-rs'], { execution_scope: 'implementation', brief: onlySuffix }), { scanInput: scan });
  assert.ok(rebuilt.brief.startsWith(`${onlySuffix}\n\nBridge scope note:`), `suffix-only brief kept at rebuild: ${JSON.stringify(rebuilt.brief)}`);
  assert.deepEqual(rebuilt.scope_excluded.map(d => d.path), ['codex-rs/core/.env']);
  // Allow-list and output lines the builders never emit: sensitive names, .git, home prefixes, duplicates.
  for (const bad of ['.env', 'docs/.env', 'credentials.json', '.git/config', '$HOME/.env', '~/.env']) {
    const fakeAllow = `Do docs.\n\n${allowHeading}\n${bad}`;
    assert.equal(withoutBridgeSuffix(fakeAllow), fakeAllow, `allow-list line ${bad} is not stripped`);
    const fakeOutput = `Do docs.\n\n${outputHeading}\n${bad}`;
    assert.equal(withoutBridgeSuffix(fakeOutput), fakeOutput, `output line ${bad} is not stripped`);
  }
  assert.throws(() => validateSubmission(task(['docs'], { brief: `Do docs.\n\n${allowHeading}\n.env` }), { scanInput: scan, excludeSensitive: true }), /hard sensitive path exclusion/, 'sensitive allow-list line is scanned');
  const dupAllow = `Do docs.\n\n${allowHeading}\ndocs\ndocs`;
  assert.equal(withoutBridgeSuffix(dupAllow), dupAllow, 'duplicate allow-list lines are not stripped');
  const dupOutput = `Do docs.\n\n${outputHeading}\nnotes/out.md\nnotes/out.md`;
  assert.equal(withoutBridgeSuffix(dupOutput), dupOutput, 'duplicate output lines are not stripped');
  // A trailer count no scope list within the instruction limit can produce is not stripped.
  const badTrailer = `Do docs.\n\n${allowHeading}\ndocs\n...and 99999 more paths in scope_paths, all readable`;
  assert.equal(withoutBridgeSuffix(badTrailer), badTrailer, 'mismatched trailer count is not stripped');
  // An allow-list longer than the brief limit the builder fits it into is not stripped,
  // so the brief cap still applies to the whole text.
  const longAllow = `Do docs.\n\n${allowHeading}\n${Array.from({ length: 1000 }, (_, i) => `docs/f${i}-${'x'.repeat(80)}.md`).join('\n')}`;
  assert.equal(withoutBridgeSuffix(longAllow), longAllow, 'over-long allow-list is not stripped');
  assert.throws(() => validateSubmission(task(['docs'], { brief: longAllow }), { scanInput: scan, excludeSensitive: true }), /brief: \d+ UTF-8 bytes exceeds 65536/, 'over-long allow-list still hits the brief cap');
}
// R-14g/R-14h: a resubmit strips the bridge's own suffix exactly, also when a listed path holds a space,
// colon or comma, or scope_paths lists a path twice. Requester lines under a heading are still kept.
{
  const allowHeading = 'Read allow-list (scope_paths; every path below, and everything under a listed directory, may be read):';
  const outputHeading = 'Output paths (output_paths; may create):';
  const treeScan = files => () => ({ files, diffFiles: [], diff: '', symlinks: [] });
  const roundTrip = (payload, scanInput, label) => {
    const stored = validateSubmission(payload, { scanInput });
    const { scope_excluded: _excluded, ...again } = stored;
    assert.equal(validateSubmission(again, { scanInput }).brief, stored.brief, label);
    return stored;
  };
  // scope ['docs/a:b.md']: the allow-list names a path with a colon.
  const colon = roundTrip(task(['docs/a:b.md'], { brief: 'Read the colon file.' }), treeScan(['docs/a:b.md', 'docs/c.md']), "scope ['docs/a:b.md'] resubmits unchanged");
  assert.ok(colon.brief.endsWith(`\n\n${allowHeading}\ndocs/a:b.md`), colon.brief);
  assert.equal(withoutBridgeSuffix(colon.brief, { scope: ['docs/a:b.md'] }), 'Read the colon file.', 'colon allow-list strips against its scope_paths');
  // output_paths ['notes/my file.md']: the output block names a path with a space.
  const spaced = roundTrip(task(['codex-rs'], { execution_scope: 'implementation', brief: 'Update codex-rs.', output_paths: ['notes/my file.md'] }), scan, "output ['notes/my file.md'] resubmits unchanged");
  assert.ok(spaced.brief.endsWith(`\n\n${outputHeading}\nnotes/my file.md`), spaced.brief);
  assert.equal(withoutBridgeSuffix(spaced.brief, { scope: ['codex-rs'], outputs: ['notes/my file.md'] }), 'Update codex-rs.', 'spaced output block strips against its output_paths');
  // Dropped sensitive files under 'big/my dir/', 'big/a, b/' and 'big/c:d/': the note names all three.
  const dropped = roundTrip(task(['big'], { execution_scope: 'implementation', brief: 'Update big.' }), treeScan(['big/my dir/.env', 'big/a, b/.env', 'big/c:d/.env', 'big/ok.js']), "a dropped file under 'big/my dir/' resubmits unchanged");
  assert.match(dropped.brief, /Bridge scope note: 3 sensitive file\(s\) are withheld from the workspace; do not read them: .*big\/my dir\/\.env/);
  assert.equal(withoutBridgeSuffix(dropped.brief, { scope: ['big'] }), 'Update big.', 'note naming spaced, comma and colon paths strips');
  // R-14h: scope_paths listing a path twice, with a dropped file, resubmits unchanged and lists once.
  const twice = roundTrip(task(['codex-rs', 'codex-rs'], { execution_scope: 'implementation', brief: 'Update codex-rs.' }), scan, 'scope_paths listing a path twice resubmits unchanged');
  assert.equal(twice.brief.split(allowHeading).length, 2, 'allow-list appended once');
  assert.equal(withoutBridgeSuffix(twice.brief, { scope: ['codex-rs', 'codex-rs'] }), 'Update codex-rs.', 'duplicate allow-list strips against its scope_paths');
  // Lines that are not exactly the resubmitted lists stay, and with no lists to match nothing strips.
  const loneColon = `Do docs.\n\n${allowHeading}\ndocs/a:b.md`;
  assert.equal(withoutBridgeSuffix(loneColon), loneColon, 'no scope_paths to match: kept');
  assert.equal(withoutBridgeSuffix(loneColon, { scope: ['docs/c.md'] }), loneColon, 'another scope_paths: kept');
  const prose = validateSubmission(task(['docs/a:b.md'], { brief: `Read it.\n\n${allowHeading}\ncheck the thing first` }), { scanInput: treeScan(['docs/a:b.md']) });
  assert.ok(prose.brief.includes('check the thing first'), 'requester prose under the heading is kept');
  const fakeNote = 'Do big.\n\nBridge scope note: 2 sensitive file(s) are outside scope_paths; do not read them: my notes.';
  assert.equal(withoutBridgeSuffix(fakeNote, { scope: ['big'] }), fakeNote, 'a note whose names do not add up to its count is kept');
}
// the narrowed scope obeys the instruction size limit like a hand-written one
{
  const dirs = Array.from({ length: 190 }, (_, i) => `big/${'d'.repeat(90)}${String(i).padStart(3, '0')}/x.js`), bigFiles = [...dirs, 'big/.env'];
  const bigTask = task(['big'], { expected_output: 'e'.repeat(16000) });
  assert.throws(() => validateSubmission(bigTask, { scanInput: () => ({ files: bigFiles, diffFiles: [], diff: '', symlinks: [] }), excludeSensitive: true }), /task instructions: \d+ UTF-8 bytes exceeds/);
}
// a sibling with a name scope_paths cannot hold fails with the real reason
assert.throws(() => validateSubmission(task(['web']), { scanInput: () => ({ files: ['web/what?.md', 'web/.env', 'web/a.js'], diffFiles: [], diff: '', symlinks: [] }), excludeSensitive: true }), /cannot narrow the scope: web\/what\?\.md has a name that scope_paths cannot hold/);
// everything sensitive, or too many entries to name: refuse rather than send an empty or sprawling scope
assert.throws(() => narrowScope(['x'], ['x/.env'], ['x/.env']), /every file in the scope is sensitive/);
const many = Array.from({ length: 300 }, (_, i) => `big/d${i}/.env`).concat(Array.from({ length: 300 }, (_, i) => `big/d${i}/ok.js`));
assert.throws(() => narrowScope(['big'], many, many.filter(f => f.endsWith('.env'))), /would need \d+ scope entries.*submit a narrower scope/s);
// at submit, a scope too sprawling to narrow is refused, not kept broad: an exact-path exclusion can miss a case alias on macOS
assert.throws(() => validateSubmission(task(['big']), { scanInput: () => ({ files: many, diffFiles: [], diff: '', symlinks: [] }), excludeSensitive: true }), /too many files to exclude from "big".*submit a narrower scope/s);
// Broad scopes retain '.', exclude only declared entries, and do not relax
// the explicit path or directory restrictions.
{
  const symlink = 'web/Re\u0301sume\u0301-link';
  const input = () => ({files: ['web/app.js',symlink],diffFiles: [],diff: '',symlinks: [symlink]});
  const options = {scanInput: input};
  const expected = 'web/r\u00e9sum\u00e9-link';
  const canonical = value => value.split('/').map(part=>part.normalize('NFC').toLowerCase()).join('/');
  const result = validateSubmission(task(['.'], {execution_scope: 'implementation',brief: 'Update the app.'}), options);
  assert.deepEqual(result.scope_paths,['.']);
  assert.deepEqual(result.scope_excluded.map(item=>canonical(item.path)),[expected]);
  assert.throws(()=>validateSubmission(task([symlink],{brief:'Read the result.'}), {...options,excludeSensitive:true}),
    /symlink in repository scope/,'directly named fixture still refuses');
}
const manyRootFiles = Array.from({ length: 250 }, (_, i) => [`d${i}/.env`, `d${i}/ok.js`]).flat();
assert.throws(() => validateSubmission(task(['.']), { scanInput: () => ({ files: manyRootFiles, diffFiles: [], diff: '', symlinks: [] }), excludeSensitive: true }), /too many files to exclude from "\.".*submit a narrower scope/s);
// a symlink in a directory scope is dropped (the workspace never follows it) under excludeSensitive; refused without it
{ const linkScan = () => ({ files: ['web/a.js', 'web/Link'], diffFiles: [], diff: '', symlinks: ['web/Link'] });
  const r = validateSubmission(task(['web']), { scanInput: linkScan, excludeSensitive: true });
  assert.deepEqual(r.scope_paths, ['web/a.js']); assert.equal(r.scope_excluded[0].path, 'web/Link'); assert.match(r.scope_excluded[0].reason, /symlink/);
  assert.deepEqual(validateSubmission(task(['web']), { scanInput: linkScan }), r);
  assert.throws(() => validateSubmission(task(['web/Link']), { scanInput: linkScan }), /symlink in repository scope: web\/Link/); }
console.log('PASS scope narrowing: sensitive files drop from a directory scope with reasons; named paths and empty scopes still refuse; a sprawling scope is refused');

// ---- e2e through the server and CLI, on a fixture repository: the flag, the recorded reason, a retry of the same request
const repo = resolve(new URL('..', import.meta.url).pathname), home = fs.mkdtempSync(join(tmpdir(), 'dalan-bridge-scope-'));
const root = join(home, '.local/share/dalan'), fixture = join(home, 'fixture');
const env = { ...process.env, HOME: home, DOT_BRIDGE_PORT: '0', DOT_BRIDGE_ALLOW_INSECURE_PUBLIC: '1', DOT_BRIDGE_BIND_HOST: '127.0.0.1', DOT_BRIDGE_T3_DRY_RUN: '1', DOT_BRIDGE_ENABLE_WORKSPACE: '1', DOT_BRIDGE_GITHUB_URL_TEST_FIXTURE: fixture, PATH: `${join(home, 'bin')}:${process.env.PATH}` };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const git = args => { const r = spawnSync('git', args, { encoding: 'utf8', env }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
const cli = (args, input = '') => new Promise(done => { const c = spawn(process.execPath, ['bin/dalan.mjs', ...args, ...(args[0] === 'submit' ? ['--execution', 'none'] : [])], { cwd: repo, env, stdio: ['pipe', 'pipe', 'pipe'] }); let out = '', err = ''; c.stdout.on('data', b => out += b); c.stderr.on('data', b => err += b); c.on('close', code => done({ code, out, err })); c.stdin.end(input); });
// Wait for every child to close; escalate if it ignores SIGTERM.
const trackChild = child => {
  const state = { child, closed: false };
  state.done = new Promise(resolve => child.once('close', () => { state.closed = true; resolve(); }));
  return state;
};
const waitBounded = async (promise, ms) => {
  let timer;
  try { return await Promise.race([promise.then(() => true), new Promise(resolve => { timer = setTimeout(() => resolve(false), ms); })]); }
  finally { clearTimeout(timer); }
};
const stopChild = async state => {
  if (state.closed) return;
  if (state.child.exitCode === null && state.child.signalCode === null) state.child.kill('SIGTERM');
  if (await waitBounded(state.done, 500)) return;
  state.child.kill('SIGKILL');
  if (!await waitBounded(state.done, 2000)) throw new Error('fixture child did not close after SIGKILL');
};
// Reproduce a failed startup that stays alive, including one that ignores SIGTERM.
{
  const attempts = [];
  try {
    for (let i = 0; i < 2; i++) {
      const child = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); console.error('EADDRINUSE'); setInterval(() => {}, 1000)"]);
      const state = trackChild(child); attempts.push(state);
      await new Promise((resolve, reject) => { child.stderr.once('data', resolve); child.once('error', reject); });
      await stopChild(state);
    }
  } finally {
    for (const state of attempts) await stopChild(state);
  }
  assert.equal(attempts.length, 2);
  assert.ok(attempts.every(state => state.closed), 'every failed startup must close before retry');
}
let service = null;
const attempted = [];
try {
  fs.mkdirSync(join(home,'.config/dalan'),{recursive:true});
  fs.writeFileSync(join(home,'.config/dalan/workers.json'),JSON.stringify({default_execution:'host',workers:{dot:{connections:[{issuer:'https://fixture.invalid',subject:'fixture',client_id:'fixture'}],repos:['test/fixture']}}}),{mode:0o600});
  fs.mkdirSync(join(home, 'bin'), { recursive: true }); fs.writeFileSync(join(home, 'bin/gh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  for (const [name, text] of [['web/app.js', 'a'], ['web/credentials.json', 'b'], ['web/ok/x.js', 'c'], ['docs/guide.md', 'd']]) { fs.mkdirSync(join(fixture, name, '..'), { recursive: true }); fs.writeFileSync(join(fixture, name), text); }
  const pagedFiles=Array.from({length:205},(_,i)=>`paged/source-${String(i).padStart(3,'0')}.js`);
  const pagedWithheld='paged/.env';
  fs.mkdirSync(join(fixture,'paged'));
  for(const file of [...pagedFiles,pagedWithheld]) fs.writeFileSync(join(fixture,file),'inert fixture\n');
  git(['init', fixture]); git(['-C', fixture, 'config', 'user.name', 'F']); git(['-C', fixture, 'config', 'user.email', 'f@example.test']); git(['-C', fixture, 'add', '.']); git(['-C', fixture, 'commit', '-m', 'fixture']);
  const base = git(['-C', fixture, 'rev-parse', 'HEAD']);
  let ready = false, stderr = '';
  for (let attempt = 0; attempt < 5 && !ready; attempt++) {
    env.DOT_BRIDGE_PORT = '0';
    service = spawn(process.execPath, ['src/server.mjs'], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const state = trackChild(service); attempted.push(state);
    let stdout = ''; stderr = ''; service.stdout.on('data', b => { stdout += String(b); const actual = portFromListeningBanner(stdout); if (actual) { env.DOT_BRIDGE_PORT = String(actual); ready = true; } }); service.stderr.on('data', b => stderr += b);
    for (const deadline=performance.now()+60_000; performance.now()<deadline && !ready && service.exitCode===null && service.signalCode===null;) await sleep(25);
    if (!ready && (service.exitCode !== null || service.signalCode !== null)) await state.done;
    if (!ready && !stderr.includes('EADDRINUSE')) break;
    if (!ready) await stopChild(state);
  }
  assert(ready, stderr);
  const id = `req_${randomUUID()}`, body = JSON.stringify({ schema_version: 1, request_id: id, brief: 'Read the web app and summarize it.', expected_output: 'A summary', execution_scope: 'read-only', inputs: [{ github_repo: 'test/fixture', base_sha: base }], scope_paths: ['web'] });
  // A secret file that the scope names itself refuses. The same file inside the directory is left out (below).
  const plain = await cli(['submit', '--stdin', '--json'], JSON.stringify({ ...JSON.parse(body), scope_paths: ['web/app.js', 'web/credentials.json'] }));
  assert.equal(plain.code, 2); assert.equal(JSON.parse(plain.err).verdict,'reject'); assert.match(plain.out + plain.err, /hard sensitive path exclusion: web\/credentials\.json/, 'a named secret file is a typed rejection');
  // a refused submit leaves no local receipt, and the bridge logs the refusal with its reason
  const receiptFor = rid => join(root, 'receipts', createHash('sha256').update(rid).digest('hex') + '.json');
  assert.ok(!fs.existsSync(receiptFor(id)), 'a refused submit kept its local receipt');
  const logLines = () => fs.readFileSync(join(home, '.local/state/dalan/requests.jsonl'), 'utf8').split('\n').filter(l => l.includes('"submit_rejected"')).map(l => JSON.parse(l));
  assert.ok(logLines().some(l => l.request_id === id && l.reason_codes?.includes('sensitive_path_hard')&&!JSON.stringify(l).includes('web/credentials.json') && l.status === 400), 'refusal not logged: ' + JSON.stringify(logLines()));
  // a corrected retry under the same request ID is accepted even when an old receipt survives (written by an older CLI)
  { const rid = `req_${randomUUID()}`, bad = { ...JSON.parse(body), request_id: rid, brief: 'Read the web app and docs/missing-dir/x.md.' };
    fs.mkdirSync(join(root, 'receipts'), { recursive: true });
    fs.writeFileSync(receiptFor(rid), JSON.stringify({ request_id: rid, token: 'f'.repeat(64), body: JSON.stringify(bad), delivery: 'none' }), { mode: 0o600 });
    const fixed = await cli(['submit', '--stdin', '--json'], JSON.stringify({ ...bad, brief: 'Read the web app.', scope_paths: ['web/app.js'] }));
    assert.equal(fixed.code, 0, 'stale receipt blocked a corrected retry: ' + fixed.out + fixed.err);
    // once the bridge stored the request, a different body is still a conflict
    const changed = await cli(['submit', '--stdin', '--json'], JSON.stringify({ ...bad, brief: 'Something else.', scope_paths: ['web/app.js'] }));
    assert.equal(changed.code, 1); assert.match(changed.out + changed.err, /request_id conflict with local receipt/); }
  { const r = await cli(['rejections', '--json']); assert.equal(r.code, 0, r.err); const j = JSON.parse(r.out);
    assert.ok(j.refused >= 1 && j.accepted >= 1 && j.classes.some(c => c.reason === 'sensitive_path_hard'), 'rejections summary: ' + r.out); }
  // Without the flag, a read-only job for the directory goes through with the secret file left out and named.
  { const quiet = await cli(['submit', '--stdin', '--json'], JSON.stringify({ ...JSON.parse(body), request_id: `req_${randomUUID()}` }));
    assert.equal(quiet.code, 0, quiet.out + quiet.err); const got = JSON.parse(quiet.out);
    assert.deepEqual(got.scope_excluded.map(d => d.path), ['web/credentials.json']); assert.ok(!got.scope_paths.includes('web/credentials.json'));
    assert.ok(got.submission_warnings.some(w => w.includes('does not get 1 file') && w.includes('web/credentials.json')), quiet.out); }
  const first = await cli(['submit', '--stdin', '--json', '--exclude-sensitive'], body);
  assert.equal(first.code, 0, first.err); const result = JSON.parse(first.out);
  assert.deepEqual(result.scope_paths, ['web/app.js', 'web/ok']);
  assert.deepEqual(result.scope_excluded.map(d => d.path), ['web/credentials.json']);
  assert.match(result.scope_excluded[0].reason, /hard sensitive path/);
  assert.ok(result.submission_warnings.some(w => /^the worker does not get 1 file of the scope: web\/credentials\.json \(/.test(w)));
  // the reason is recorded with the assignment the worker receives
  const stored = JSON.parse(await new Promise((done, fail) => { const q = http.request({ socketPath: adminSocketPath(root), path: `/get?id=${id}`, headers: { 'x-owner-capability': JSON.parse(fs.readFileSync(receiptFor(id), 'utf8')).token } }, res => { let t = ''; res.on('data', b => t += b); res.on('end', () => done(t)); }); q.on('error', fail); q.end(); }));
  assert.deepEqual(stored.assignment.scope_paths, ['web/app.js', 'web/ok']);
  assert.deepEqual(stored.assignment.scope_excluded.map(d => d.path), ['web/credentials.json']);
  assert.match(stored.assignment.brief, /Bridge scope note: 1 sensitive file/);
  // a retry of the same request is a duplicate, not a conflict
  const retry = await cli(['submit', '--stdin', '--json', '--exclude-sensitive'], body);
  assert.equal(retry.code, 0, retry.err); assert.equal(JSON.parse(retry.out).duplicate, true);
  assert.deepEqual(JSON.parse(retry.out).scope_excluded.map(d => d.path), ['web/credentials.json'], 'a retry repeats what was dropped');
  const forged = await cli(['submit', '--stdin', '--json', '--exclude-sensitive'], JSON.stringify({ ...JSON.parse(body), request_id: `req_${randomUUID()}`, scope_paths: ['web/app.js'], scope_excluded: [{ path: 'web/x', reason: 'made up' }] }));
  assert.equal(forged.code, 2); assert.match(forged.out + forged.err, /declares scope_excluded/);
  const retryPlain = await cli(['submit', '--stdin', '--json'], body);
  assert.equal(retryPlain.code, 0, retryPlain.err); assert.equal(JSON.parse(retryPlain.out).duplicate, true, 'the flag is not part of the request identity');
  // an explicit sensitive scope entry still fails even with the flag
  const named = await cli(['submit', '--stdin', '--json', '--exclude-sensitive'], JSON.stringify({ ...JSON.parse(body), request_id: `req_${randomUUID()}`, scope_paths: ['web/credentials.json'] }));
  assert.equal(named.code, 2); assert.match(named.out + named.err, /hard sensitive path exclusion/);
  // Paged reads need built-in OAuth mode, which this fixture does not start; src/paged-read-scope.test.mjs and the
  // large-repository cases above cover the paged list, its size limit and its exclusions.
  // Ordinary prose filenames warn; only an unknown declared scope path can be pruned.
  { const impl = (extra = {}) => ({ schema_version: 1, request_id: `req_${randomUUID()}`, brief: 'Edit docs/guide.md; also read web/app.js and web/ok/x.js.', expected_output: 'A patch', execution_scope: 'implementation', inputs: [{ github_repo: 'test/fixture', base_sha: base }], scope_paths: ['docs/guide.md'], ...extra });
    const a = impl(), accepted = await cli(['submit', '--stdin', '--json'], JSON.stringify(a));
    assert.equal(accepted.code, 0, accepted.out + accepted.err);
    const j=JSON.parse(accepted.out);
    for(const file of ['web/app.js','web/ok/x.js']) assert.ok(j.submission_warnings.some(w=>w.includes(file)&&w.includes('gives no access')&&w.includes('scope_paths')));
    // an unknown scope path is refused too: the fix names every one to remove
    const u = impl({ scope_paths: ['docs/guide.md', 'nope/a.md', 'nope/b.md'], brief: 'Edit docs/guide.md.' }), unknown = await cli(['submit', '--stdin', '--json'], JSON.stringify(u));
    assert.equal(unknown.code, 3, unknown.out + unknown.err); const uj = JSON.parse(unknown.err || unknown.out);
    assert.match(uj.error, /^unknown scope path: nope\/a\.md, nope\/b\.md$/); assert.ok(uj.fix.some(l => /^remove these from scope_paths: nope\/a\.md, nope\/b\.md/.test(l)), JSON.stringify(uj.fix));
    assert.ok(!fs.existsSync(receiptFor(u.request_id)));
    assert.ok(logLines().some(l => l.request_id === u.request_id && l.suggested_scope_count === 1 && !JSON.stringify(l).includes('nope/')), 'the refusal log keeps a count and no path names');
    const pruned = await cli(['submit', '--stdin', '--json', '--allow-scope-prune'], JSON.stringify(u));
    assert.equal(pruned.code, 0, pruned.out + pruned.err); assert.match(pruned.err, /--allow-scope-prune: changed scope_paths \(removed nope\/a\.md, nope\/b\.md\) and retried once/);
    // A folder written with a trailing slash, or a path with a leading ./, is no new path: pruning still works.
    const slash = impl({ scope_paths: ['./docs/', 'nope/a.md'], brief: 'Edit docs/guide.md.' }), kept = await cli(['submit', '--stdin', '--json', '--allow-scope-prune'], JSON.stringify(slash));
    assert.equal(kept.code, 0, kept.out + kept.err); assert.match(kept.err, /changed scope_paths \(removed nope\/a\.md\) and retried once/);
    // The scope of a read-only or review job also grows by the files that the brief names. The suggested scope leaves these out, so pruning still works.
    for (const flags of [[], ['--review']]) {
      const g = impl({ execution_scope: 'read-only', expected_output: 'Findings', scope_paths: ['docs/guide.md', 'nope/a.md'], brief: 'Review docs/guide.md; also see web/app.js.' });
      const shown = await cli(['submit', '--stdin', '--json', ...flags], JSON.stringify(g));
      assert.equal(shown.code, 3, shown.out + shown.err); assert.ok(JSON.parse(shown.err || shown.out).fix.includes('corrected scope_paths: ["docs/guide.md"]'), shown.out + shown.err);
      const grown = await cli(['submit', '--stdin', '--json', '--allow-scope-prune', ...flags], JSON.stringify(g));
      assert.equal(grown.code, 0, grown.out + grown.err); assert.match(grown.err, /changed scope_paths \(removed nope\/a\.md\) and retried once/);
      assert.ok(JSON.parse(grown.out).submission_warnings.some(w => /^scope_paths grew by 1 path\(s\).*: web\/app\.js$/.test(w)), grown.out);
    }
    const fixed = await cli(['submit', '--stdin', '--json', '--allow-scope-prune'], JSON.stringify(a));
    assert.equal(fixed.code, 0, fixed.out + fixed.err); assert.doesNotMatch(fixed.err, /changed scope_paths|retried once/);
    const storedFix = JSON.parse(await new Promise((done, fail) => { const q = http.request({ socketPath: adminSocketPath(root), path: `/get?id=${a.request_id}`, headers: { 'x-owner-capability': JSON.parse(fs.readFileSync(receiptFor(a.request_id), 'utf8')).token } }, res => { let t = ''; res.on('data', b => t += b); res.on('end', () => done(t)); }); q.on('error', fail); q.end(); }));
    assert.deepEqual(storedFix.assignment.scope_paths, ['docs/guide.md']);
    const b = impl({ brief: 'Edit docs/guide.md; also read web/app.js and docs/../web/app.js.' }), noSuggest = await cli(['submit', '--stdin', '--json', '--allow-scope-prune'], JSON.stringify(b));
    assert.equal(noSuggest.code, 0, noSuggest.out + noSuggest.err); assert.doesNotMatch(noSuggest.out + noSuggest.err, /suggested_scope_paths|changed scope_paths/);
    assert.ok(JSON.parse(noSuggest.out).submission_warnings.some(w => w.includes('docs/../web/app.js') && w.includes('gives no access')), noSuggest.out); }
  // An older bridge may still suggest a wider scope. The command never applies it, also with --allow-scope-prune.
  { const old = join(home, 'old'), data = join(old, '.local/share/dalan'), socket = adminSocketPath(data), sent = [];
    fs.mkdirSync(data, { recursive: true, mode: 0o700 }); fs.mkdirSync(join(old, '.config/dalan'), { recursive: true, mode: 0o700 });
    fs.copyFileSync(join(home, '.config/dalan/workers.json'), join(old, '.config/dalan/workers.json'));
    const bridge = http.createServer((q, res) => { let t = ''; q.on('data', b => t += b); q.on('end', () => { if (q.url === '/submit') sent.push(JSON.parse(t));
      res.writeHead(q.url === '/submit' ? 400 : 404, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: 'unknown scope path: nope/a.md', suggested_scope_paths: ['docs/guide.md', 'web/app.js'] })); }); });
    await new Promise(done => bridge.listen(socket, done));
    try {
      const child = spawn(process.execPath, ['bin/dalan.mjs', 'submit', '--stdin', '--json', '--allow-scope-prune', '--execution', 'none'], { cwd: repo, env: { ...env, HOME: old, DALAN_HOME: old }, stdio: ['pipe', 'pipe', 'pipe'] });
      let text = ''; child.stdout.on('data', b => text += b); child.stderr.on('data', b => text += b);
      const code = new Promise(done => child.once('close', done));
      child.stdin.end(JSON.stringify({ schema_version: 1, request_id: `req_${randomUUID()}`, brief: 'Edit docs/guide.md.', expected_output: 'A patch', execution_scope: 'implementation', inputs: [{ github_repo: 'test/fixture', base_sha: base }], scope_paths: ['docs/guide.md', 'nope/a.md'] }));
      assert.notEqual(await code, 0, text); assert.equal(sent.length, 1, 'no second submit with a wider scope: ' + text); assert.doesNotMatch(text, /changed scope_paths/);
    } finally { await new Promise(done => bridge.close(done)); } }
  console.log('PASS e2e: --exclude-sensitive narrows a directory scope, records the reason with the assignment, and a retry matches');
} finally {
  for (const state of attempted) await stopChild(state);
  assert.ok(attempted.every(state => state.closed), 'all attempted services must close');
  fs.rmSync(home, { recursive: true, force: true });
}
// an inlined unified diff (raw, as git format-patch writes it) is code under review: its content lines and hunk-header context
// are not instructions, but its header paths keep their scope checks and a path-shaped hard sensitive name still refuses
{ const docs = () => ({ files: ['docs/a.ts', 'docs/b.ts'], diffFiles: [], diff: '', symlinks: [] });
  const raw = body => task(['docs'], { brief: `Review this patch.\n\n docs/a.ts | 2 +-\n\ndiff --git a/docs/a.ts b/docs/a.ts\n--- a/docs/a.ts\n+++ b/docs/a.ts\n${body}\n-- \n2.47.0\n\nThen report.` });
  const code = '@@ -1 +1 @@ import x from "../../storage/adapters/interface.js";\n-const P = /changed or is malformed/;\n+const P = /changed/; fetch("/me"); // #!/usr/bin/env node ../../up.js SECRET signing @org/pkg/signing node:fs/promises';
  assert.doesNotThrow(() => validateSubmission(raw(code), { scanInput: docs }));
  // a name in code is a reference, not a read: a repository path passes, a host secret path is a warning
  assert.doesNotThrow(() => validateSubmission(raw('@@ -1 +1 @@\n+load("./scripts/sign-connector-release.mjs"); cfg(".env.local", payload.key)'), { scanInput: docs }));
  { const w = []; assert.deepEqual(validateSubmission(raw('@@ -1 +1 @@\n+fs.readFileSync("/home/u/.aws/credentials")'), { scanInput: docs, warnings: w }).scope_paths, ['docs']);
    assert.ok(w.some(x => x.includes('the brief names /home/u/.aws/credentials')), w.join('|')); }
  // in prose, a route is not a file; a host path is a warning
  assert.doesNotThrow(() => validateSubmission(task(['docs'], { brief: 'Review it, then fetch /me and /v1/models.' }), { scanInput: docs }));
  { const w = []; assert.deepEqual(validateSubmission(task(['docs'], { brief: 'Review it, then read /etc/hosts and ~/notes.txt.' }), { scanInput: docs, warnings: w }).scope_paths, ['docs']);
    for (const name of ['/etc/hosts', '~/notes.txt']) assert.ok(w.some(x => x.includes(`the brief names ${name}, a path on a computer`)), w.join('|')); }
  // a tree file the brief names outside scope: read-only work grows the scope (with a warning); implementation warns without growing
  { const tree = () => ({ files: ['docs/a.ts', 'src/x.ts', 'src/y.ts', 'src/sub/z.ts'], diffFiles: [], diff: '', symlinks: [] }), w = [];
    const grown = validateSubmission(task(['docs'], { brief: 'diff --git a/src/x.ts b/src/x.ts\n--- a/src/x.ts\n+++ b/src/x.ts\n@@ -1 +1 @@\n+x\nAlso see src/y.ts; the src/sub directory is context.' }), { scanInput: tree, warnings: w });
    assert.deepEqual(grown.scope_paths, ['docs', 'src/x.ts', 'src/y.ts']); assert.ok(w.some(x => /grew by 2/.test(x)) && w.some(x => /directory src\/sub/.test(x)), w.join('|'));
    {const warnings=[];const result=validateSubmission(task(['docs'],{execution_scope:'implementation',brief:'Edit docs; also read src/x.ts and src/y.ts.'}),{scanInput:tree,warnings});assert.deepEqual(result.scope_paths,['docs']);const outside=warnings.filter(w=>w.includes('gives no access'));assert.equal(outside.length,1,'several files give one warning');assert.match(outside[0],/src\/x\.ts.*src\/y\.ts/);}
    // a directory that holds scope entries is context, not a new read
    assert.doesNotThrow(() => validateSubmission(task(['src/x.ts'], { brief: 'Review the src module, see src/x.ts.' }), { scanInput: tree })); } }
// Smuggling prose through diff-shaped lines: only exactly-counted hunk lines are code
{ const files = () => ({ files: ['src/a.js', 'src/auth/store.js', 'pkg/x.js'], diffFiles: [], diff: '', symlinks: [] });
  const D = 'diff --git a/src/a.js b/src/a.js\n--- a/src/a.js\n+++ b/src/a.js\n';
  const brief = b => task(['src/a.js'], { execution_scope: 'implementation', brief: `Review.\n${b}` }); // implementation: its scope never grows
  for (const [b, name] of [
    [`${D}@@ -1,50 +1,50 @@\n- read pkg/x.js and /etc/passwd`, '/etc/passwd'],
    [`${D}@@ -1 +1 @@ read ~/.ssh/id_rsa\n-a\n+b`, '~/.ssh/id_rsa'],
    [`${D}@@ -1 +1 @@\n-a\n+x = "file:///home/u/.ssh/id_rsa"`, '/home/u/.ssh/id_rsa'],
  ]) { const w = []; assert.deepEqual(validateSubmission(brief(b), { scanInput: files, warnings: w }).scope_paths, ['src/a.js'], b); assert.ok(w.some(x => x.includes(`names ${name}`)), `${b} -> ${w.join('|')}`); }
  for(const b of [`${D}- also read src/auth/store.js`, `${D}@@ -1 +1 @@\n-a\n+b\n- now read pkg/x.js`, '- read pkg/x.js']) {
    const warnings=[];const result=validateSubmission(brief(b),{scanInput:files,warnings});
    assert.deepEqual(result.scope_paths,['src/a.js']);assert.match(warnings.join(),/(pkg\/x|src\/auth\/store)\.js.*gives no access/);
  }
  // a well-formed hunk's code passes, including an npm specifier and a soft-looking property chain
  assert.doesNotThrow(() => validateSubmission(brief(`${D}@@ -1,2 +1,2 @@ fn()\n-import x from "@org/pkg/signing";\n+const a = input.auth; fetch("/me");\n ctx\n-- \n2.47.0`), { scanInput: files })); }
console.log('PASS inlined diffs: content and hunk context are code; header paths keep scope warnings and actual scope enforcement; a path-shaped hard sensitive name refuses; symlinks drop under excludeSensitive');
// A secret in the pinned change names its file, line and rule. A read-only job leaves
// that file out and reviews the rest; an implementation job still refuses.
{
  const pw='hunter2' + 'pass';
  const diff=['diff --git a/src/a.ts b/src/a.ts','--- a/src/a.ts','+++ b/src/a.ts','@@ -10,3 +10,3 @@',' keep',
    '-const u = "https://bob:' + pw + '@api.acme.io/v1";','+const u = process.env.U;',' tail',
    'diff --git a/src/b c.ts b/src/b c.ts','--- a/src/b c.ts','+++ b/src/b c.ts','@@ -1,1 +1,2 @@',' a','+export const ok = 1;',''].join('\n');
  const files=['src/a.ts','src/b c.ts','src/d.ts'];
  const job=(extra={})=>task(['src'],{inputs:[{github_repo:'o/r',base_sha:'a'.repeat(40),head_sha:'b'.repeat(40)}],...extra});
  const scanDiff=()=>({files,diffFiles:['src/a.ts','src/b c.ts'],diff,symlinks:[]});
  assert.throws(()=>validateSubmission(job({execution_scope:'implementation'}),{scanInput:scanDiff}),
    error=>error.message==='hard sensitive patch content exclusion: src/a.ts (removed line 11, rule password_url)'&&!error.message.includes(pw));
  const warnings=[],reviewed=validateSubmission(job(),{scanInput:scanDiff,warnings});
  assert.ok(warnings.some(text=>text.includes('src/a.ts (secret content in this change (removed line 11, rule password_url))'))&&!warnings.join().includes(pw),warnings.join('|'));
  assert.deepEqual(reviewed.scope_excluded.map(d=>d.path),['src/a.ts']);
  assert.match(reviewed.scope_excluded[0].reason,/^secret content in this change \(removed line 11, rule password_url\)$/);
  assert.ok(!reviewed.scope_paths.includes('src/a.ts')&&reviewed.scope_paths.includes('src/d.ts'),JSON.stringify(reviewed.scope_paths));
  assert.throws(()=>validateSubmission(job({execution_scope:'implementation'}),{scanInput:scanDiff,excludeSensitive:true}),/hard sensitive patch content exclusion: src\/a\.ts/);
  // A secret in the brief names the field, line and rule, never the value.
  assert.throws(()=>validateSubmission(task(['src'],{brief:'Review src.\nUse https://bob:' + pw + '@api.acme.io/v1 to log in.'}),{scanInput:()=>({files,diffFiles:[],diff:'',symlinks:[]})}),
    error=>error.message==='hard sensitive content exclusion: brief (line 2, rule password_url)');
  const {withoutExcludedSections}=await import('../src/workspace.mjs');
  const omissions=[];
  const shown=withoutExcludedSections(diff,reviewed.scope_excluded,omissions,['src/a.ts','src/b c.ts']);
  assert.ok(!shown.withheld&&!shown.text.includes(pw)&&!shown.text.includes('src/a.ts')&&shown.text.includes('+export const ok = 1;'),shown.text);
  assert.deepEqual(omissions,[{path:'src/a.ts',size:null,reason:'excluded'}]);
  assert.deepEqual(withoutExcludedSections(diff,[],[]),{text:diff,withheld:false});
  // Only an exact header or ---/+++ line drops a section: a look-alike path is shown, a quoted one is found.
  const section=(a,b)=>[`diff --git ${a} ${b}`,`--- ${a}`,`+++ ${b}`,'@@ -1 +1 @@','-x','+y',''].join('\n');
  const lookalike=section('a/a b/c.txt','b/a b/c.txt')+section('a/x y','b/x y');
  assert.deepEqual(withoutExcludedSections(lookalike,[{path:'c.txt'},{path:'x'}],[],['a b/c.txt','x y']),{text:lookalike,withheld:false});
  const quoted=section('"a/caf\\303\\251.txt"','"b/caf\\303\\251.txt"')+section('a/keep.txt','b/keep.txt');
  const cut=withoutExcludedSections(quoted,[{path:'café.txt'}],[],['café.txt','keep.txt']);
  assert.ok(!cut.withheld&&!cut.text.includes('caf')&&cut.text.includes('keep.txt'),cut.text);
  // A file below an excluded directory is dropped too, and one that cannot be found withholds the diff.
  const nested=section('a/secrets/key.txt','b/secrets/key.txt')+section('a/keep.txt','b/keep.txt');
  const underDir=withoutExcludedSections(nested,[{path:'secrets'}],[],['secrets/key.txt','keep.txt']);
  assert.ok(!underDir.withheld&&!underDir.text.includes('secrets/')&&underDir.text.includes('keep.txt'),underDir.text);
  assert.equal(withoutExcludedSections(section('a/keep.txt','b/keep.txt'),[{path:'secrets'}],[],['secrets/key.txt','keep.txt']).withheld,true);
  // A case or NFC alias of an excluded name is dropped, as read_file refuses it.
  const alias=section('a/docs/PRIVATE-NOTE.TXT','b/docs/PRIVATE-NOTE.TXT')+section('a/keep.txt','b/keep.txt');
  const aliased=withoutExcludedSections(alias,[{path:'docs/private-note.txt'}],[],['docs/PRIVATE-NOTE.TXT','keep.txt']);
  assert.ok(!aliased.withheld&&!aliased.text.includes('PRIVATE')&&aliased.text.includes('keep.txt'),aliased.text);
  const decomposed='cafe\u0301.txt';
  assert.equal(withoutExcludedSections(section('a/'+decomposed,'b/'+decomposed),[{path:'caf\u00e9.txt'}],[],[decomposed]).text,'');
  // An excluded file that changed but cannot be found withholds the whole shown diff.
  assert.equal(withoutExcludedSections(section('a/keep.txt','b/keep.txt'),[{path:'gone.txt'}],[],['gone.txt','keep.txt']).withheld,true);
  console.log('PASS secret in a change: named by file, line and rule; --exclude-sensitive drops the file from a read-only job');
}
console.log('PASS scope exclude test');
