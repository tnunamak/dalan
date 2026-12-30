import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { validateSubmission } from './submission-policy.mjs';
import { keptFromCorrected } from './correction-repository.mjs';
import { compileWorkOrder, reasonsFromError } from './work-order.mjs';
import { adviceFromVerdict } from './requester-advice.mjs';

const oneListLimit = 1024 * 1024;
const withheldFixture = 'safe/not-in-this-fixture-grant.txt';
const approved = Array.from({length: 4096}, (_, i) => {
  const stem = `safe/fixture-${String(i).padStart(4,'0')}-`;
  const target = i === 4095 ? 252 : 253;
  const fill = target - stem.length - '.txt'.length;
  return stem + 'é'.repeat(Math.floor(fill/2)) + 'a'.repeat(fill%2) + '.txt';
});
const oneByteOver = [...approved.slice(0,-1), approved.at(-1) + 'x'];
const task = paths => ({
  schema_version: 1,
  request_id: 'req_paged_read_fixture',
  brief: 'Review the selected files.',
  expected_output: 'A summary.',
  execution_scope: 'read-only',
  inputs: [{ github_repo: 'example/fixture', base_sha: 'a'.repeat(40) }],
  scope_paths: paths, read_paths: paths, read_list: paths,
});
const options = files => ({
  worker: 'dot', excludeSensitive: true, allowPagedReadScope: true,
  inheritedExclusions: [{ path: withheldFixture, reason: 'fixture exclusion' }],
  // Only synthetic directory entries, never a repository or a file read.
  scanInput: () => ({
    files: [...files, withheldFixture], regularFiles: [...files, withheldFixture],
    diffFiles: [], diff: '', symlinks: [],
  }),
});

test('paged read list uses its exact UTF-8 JSON byte boundary and round-trips safely', t => {
  const home = mkdtempSync(join(tmpdir(),'dalan-paged-read-fixture-'));
  const previousHome = process.env.HOME;
  const previousServiceHome = process.env.DALAN_HOME;
  process.env.HOME = home;
  process.env.DALAN_HOME = home;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousServiceHome === undefined) delete process.env.DALAN_HOME;
    else process.env.DALAN_HOME = previousServiceHome;
    rmSync(home,{ recursive: true, force: true });
  });

  const bytes = files => Buffer.byteLength(JSON.stringify(files),'utf8');
  assert.equal(bytes(approved), oneListLimit);
  assert.equal(bytes(oneByteOver), oneListLimit + 1);
  assert.ok(JSON.stringify(oneByteOver).length < oneListLimit, 'UTF-16 units must not pass the over-limit case');

  const response = validateSubmission(task(['safe']),options(approved));
  assert.equal(response.paged_read_scope,true);
  const encoded = JSON.stringify(response);
  const roundTrip = JSON.parse(encoded);
  assert.deepEqual(roundTrip,response);
  for (const field of ['scope_paths','read_paths','read_list']) {
    assert.deepEqual(roundTrip[field],approved);
    assert.equal(bytes(roundTrip[field]),oneListLimit);
  }
  assert.ok(Buffer.byteLength(encoded,'utf8') > oneListLimit,'the array limit is not a response limit');
  assert.ok(!Object.hasOwn(roundTrip,'scope_excluded'));
  assert.ok(!encoded.includes(withheldFixture));
  assert.throws(() => validateSubmission(task(['safe']),options(oneByteOver)),{code:'scope_representation_limit'});

  const named = [approved[0], approved.at(-1)];
  const narrow = validateSubmission(task(named),options(approved));
  assert.equal(narrow.paged_read_scope,undefined);
  assert.deepEqual(narrow.scope_paths,named);
  assert.throws(() => validateSubmission(task([withheldFixture]),options(approved)),/the prior assignment excluded this path/);
  const correction = validateSubmission(task(named),{...options(approved),pagedReadPrior:roundTrip});
  assert.equal(correction.paged_read_scope,true);
  for (const field of ['scope_paths','read_paths','read_list']) assert.deepEqual(correction[field],named);
});

test('a correction of a job in a large project never gets what that job did not get', t => {
  const home = mkdtempSync(join(tmpdir(),'dalan-paged-corrected-'));
  const before = { HOME: process.env.HOME, DALAN_HOME: process.env.DALAN_HOME };
  Object.assign(process.env,{ HOME: home, DALAN_HOME: home });
  t.after(() => { for (const [key,value] of Object.entries(before)) if (value === undefined) delete process.env[key]; else process.env[key] = value; rmSync(home,{ recursive: true, force: true }); });
  const first = { github_repo: 'example/fixture', base_sha: 'a'.repeat(40) }, next = { ...first, base_sha: 'b'.repeat(40) };
  const tree = [...Array.from({ length: 260 },(_,i) => [`packages/m${i}/a.mjs`,`packages/m${i}/.env`]).flat(),'private/p.md','docs/config.md'];
  const scanInput = input => { const files = input.base_sha === first.base_sha ? tree : [...tree,'packages/new.mjs']; return { files, regularFiles: files, diffFiles: [], diff: '', symlinks: [], read: () => 'plain text' }; };
  const got = tree.filter(file => file.endsWith('a.mjs') || file === 'docs/config.md');
  const pagedCorrected = { input: first, files: got, asked: ['.'] };
  const job = scope => ({ schema_version: 1, request_id: 'req_paged_corrected', brief: 'Look again.', expected_output: 'A summary.', execution_scope: scope, inputs: [next], scope_paths: ['.'] });
  const read = validateSubmission(job('read-only'),{ worker: 'dot', allowPagedReadScope: true, scanInput, pagedCorrected });
  assert.equal(read.paged_read_scope,true);
  assert.deepEqual([...read.scope_paths].sort(),[...got,'packages/new.mjs'].sort(),'the same files and the new one, not private/p.md');
  // The folder in any spelling that a job may use, and a spelling that is not understood: never a file more.
  for (const spelled of ['packages','packages/','./packages','./packages/','packages//','elsewhere']) {
    const files = got.filter(file => file.startsWith('packages/') && !file.startsWith('packages/m1/'));
    const again = validateSubmission({ ...job('implementation'), scope_paths: ['packages'] },{ worker: 'dot', scanInput, pagedCorrected: { input: first, files, asked: [spelled] } });
    assert.ok(again.scope_excluded.some(entry => entry.path === 'packages/m1/a.mjs'),spelled);
  }
  const change = validateSubmission(job('implementation'),{ worker: 'dot', scanInput, pagedCorrected });
  assert.deepEqual(change.scope_paths,['.']);
  assert.ok(change.scope_excluded.some(entry => entry.path === 'private/p.md') && !change.scope_excluded.some(entry => entry.path === 'docs/config.md'));
  // A file left out for a secret in its change comes back when the secret is gone, and only then.
  const inheritedExclusions = [{ path: 'docs/config.md', reason: 'secret content in this change (line 1)' },{ path: 'private/p.md', reason: 'listed' }];
  const small = text => validateSubmission(job('implementation'),{ worker: 'dot', inheritedExclusions, scanInput: () => ({ files: ['docs/config.md','private/p.md','a.mjs'], regularFiles: [], diffFiles: [], diff: '', symlinks: [], ...(text === null ? {} : { read: () => text }) }) }).scope_excluded.map(entry => entry.path).sort();
  assert.deepEqual(small('key: from the environment\n'),['private/p.md']);
  for (const text of [null,'key: ' + 'sk_' + 'live_' + '4eC39HqLyjWDarjtT1zdp7dcAbCdEf\n']) assert.deepEqual(small(text),['docs/config.md','private/p.md']);
});

test('a later paged correction can recheck a file omitted solely for secret content',async t=>{
  const home=mkdtempSync(join(tmpdir(),'dalan-paged-secret-reason-'));
  const before={HOME:process.env.HOME,DALAN_HOME:process.env.DALAN_HOME};
  Object.assign(process.env,{HOME:home,DALAN_HOME:home});
  t.after(()=>{for(const [key,value] of Object.entries(before)) if(value===undefined)delete process.env[key];else process.env[key]=value;rmSync(home,{recursive:true,force:true});});
  const restored='docs/config.md', keptOut='private/review.md';
  const publicFiles=Array.from({length:260},(_,i)=>`packages/m${i}/a.mjs`);
  const files=[...publicFiles,...publicFiles.map(file=>file.replace('a.mjs','.env')),restored,keptOut];
  const pinned=sha=>({github_repo:'example/fixture',base_sha:sha.repeat(40)});
  const first={...pinned('a'),head_sha:'b'.repeat(40)};
  const marker='-----'+'BEGIN PRIVATE '+'KEY'+'-----';
  const scans={
    [first.base_sha]:{diff:`diff --git a/${restored} b/${restored}\n--- a/${restored}\n+++ b/${restored}\n@@ -1 +1 @@\n-inert\n+${marker}\n`,diffFiles:[restored,publicFiles[0]]},
    [pinned('c').base_sha]:{read:()=>marker},
    [pinned('d').base_sha]:{read:()=> 'public notes'},
  };
  const scanInput=input=>({files,regularFiles:files,diff:'',diffFiles:[],symlinks:[],...scans[input.base_sha]});
  const earlier={...task(['.']),inputs:[first],scope_paths:publicFiles,paged_read_scope:true};
  const firstDiff={requested:{scope_paths:['.']},omitted:{requested:0}};
  const assignment={...task(['.']),inputs:[pinned('c')]};
  const {paged}=keptFromCorrected(earlier,firstDiff,assignment);
  const order=await compileWorkOrder({assignment},{render:p=>p,admitExecution(){},admitReadiness(){},
    validate:(p,{onPolicy})=>validateSubmission(p,{onPolicy,scanInput,pagedCorrected:paged,allowPagedReadScope:true}),state:()=>({}),kind:()=> 'read'});
  assert.equal(order.verdict,'admissible',JSON.stringify(order.reasons));
  assert.equal(order.payload.paged_read_scope,true);
  assert.deepEqual(order.payload.scope_paths.slice().sort(),publicFiles.slice().sort());
  const diff=JSON.parse(JSON.stringify(order.admission.scope_diff));
  const next={...assignment,inputs:[pinned('d')]};
  const admit=(evidence,scan=scanInput)=>validateSubmission(next,{allowPagedReadScope:true,scanInput:scan,
    pagedCorrected:keptFromCorrected(order.payload,evidence,next).paged});
  const result=admit(diff);
  assert.ok(result.scope_paths.includes(restored),'a verified clean file returns to scope');
  assert.ok(!result.scope_paths.includes(keptOut),'a file withheld for an unproven reason stays out');
  assert.ok(!admit({...diff,paged_secret_path_digests:undefined}).scope_paths.includes(restored),'an old record with no proof stays closed');
  assert.ok(!admit(diff,pin=>({...scanInput(pin),read:()=>{throw new Error('unreadable');}})).scope_paths.includes(restored));
});

test('a repository that is too large without its protected files asks for scope_paths, not for one path to go', () => {
  // Every folder holds a protected file, so leaving them out takes more scope entries than a job may carry.
  const files = Array.from({length: 250}, (_, i) => [`part-${i}/.envrc`, `part-${i}/main.txt`]).flat();
  let refusal;
  try {
    validateSubmission(task(['.']),
      {worker: 'dot', excludeSensitive: true, scanInput: () => ({files, regularFiles: files, diffFiles: [], diff: '', symlinks: []})});
  } catch (error) { refusal = error; }
  assert.equal(refusal?.code, 'scope_representation_limit');
  const reasons = reasonsFromError(refusal);
  assert.deepEqual(reasons.map(r => r.code), ['scope_representation_limit']);
  assert.match(reasons[0].fix, /in scope_paths/);
  const [advice] = adviceFromVerdict({verdict: 'clarify', reasons});
  assert.match(advice.fix, /Name the files or directories the job needs in scope_paths/);
  assert.doesNotMatch(JSON.stringify([reasons, advice]), /[Rr]emove/);
});
