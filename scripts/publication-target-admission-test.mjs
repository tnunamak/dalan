// M-509 (v3:577): a job whose publication is a required deliverable (branch or draft) must carry a target branch someone selected.
// Through a real bridge, each requester route is checked: `dalan submit` (CLI), dalan_submit (MCP) and the editor adapter's build
// assignment (ACP). With no target the job is refused at submit with a one-line fix and no job is created; with a target it is
// admitted, and the submit receipt, `dalan jobs --json` and `dalan recent-jobs` show it. A job that is not to be published is
// still admitted without one. Nothing reads a repository's default branch to fill the gap.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { Store } from '../src/store.mjs';
import { readPublicationTarget, judgeTarget, patternMatches } from '../src/publication-target.mjs';

const repo = fileURLToPath(new URL('..', import.meta.url));
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-publication-target-'));
const fixture = path.join(home, 'repo');
const FIX = 'CLI: dalan submit --base BRANCH; MCP: set base_ref on the repository input; ACP: use a named checkout branch or ask the owner for pr_base; steward: set pr_base in steward.json';
const env = { ...process.env, HOME: home, DOT_BRIDGE_PORT: '0', CLAUDE_CODE_SESSION_ID: '',
  CODEX_THREAD_ID: '', DOT_BRIDGE_ALLOW_INSECURE_PUBLIC: '1', DOT_BRIDGE_BIND_HOST: '127.0.0.1',
  DOT_BRIDGE_T3_DRY_RUN: '1', DOT_BRIDGE_GITHUB_URL_TEST_FIXTURE: fixture, DALAN_CONSUMER: 'owner-digest', DALAN_TEST_NO_GITHUB: '1' };
for (const key of ['DALAN_HOME', 'DOT_BRIDGE_HOME', 'DALAN_WORKERS_FILE']) delete env[key];

function git(cwd, ...args) {
  const result = spawnSync('git', args, { cwd, env, encoding: 'utf8', timeout: 10000 });
  assert.equal(result.status, 0, result.stderr || String(result.error));
  return result.stdout.trim();
}
const dalan = (args, input) => spawnSync(process.execPath, ['bin/dalan.mjs', ...args], { cwd: repo, env, input, encoding: 'utf8', timeout: 20000 });
const submit = (job, ...args) => dalan(['submit', '--stdin', '--json', '--execution', 'worker', ...args], JSON.stringify(job));
const output = run => `${run.stdout}\n${run.stderr}`;

let service;
const saved = { ...process.env };
try {
  const data = path.join(home, '.local/share/dot-bridge');
  const config = path.join(home, '.config/dot-bridge');
  fs.mkdirSync(data, { recursive: true });
  fs.mkdirSync(config, { recursive: true });
  fs.writeFileSync(path.join(config, 'workers.json'), JSON.stringify({ default_execution: 'worker',
    workers: { dot: { connections: [{ issuer: 'https://fixture.invalid', subject: 'fixture', client_id: 'fixture' }], repos: ['test/fixture'] } } }), { mode: 0o600 });
  fs.mkdirSync(fixture);
  git(fixture, 'init', '-q', '-b', 'main'); git(fixture, 'config', 'user.name', 'Fixture'); git(fixture, 'config', 'user.email', 'fixture@example.test');
  fs.writeFileSync(path.join(fixture, 'safe.txt'), 'inert\n');
  git(fixture, 'add', '.'); git(fixture, 'commit', '-qm', 'fixture');
  const base = git(fixture, 'rev-parse', 'HEAD');
  const job = (extra = {}, input = {}) => ({ schema_version: 1, request_id: `req_${randomUUID()}`, brief: 'Change safe.txt to say changed',
    inputs: [{ github_repo: 'test/fixture', base_sha: base, ...input }], scope_paths: ['safe.txt'], expected_output: 'a patch',
    execution_scope: 'implementation', ...extra });

  service = spawn(process.execPath, ['src/server.mjs'], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let ready = false, error = '';
  service.stdout.on('data', b => { if (String(b).includes('MCP listening')) ready = true; });
  service.stderr.on('data', b => { error += b; });
  for (let j = 0; j < 400 && !ready && service.exitCode === null; j++) await delay(25);
  assert.ok(ready, error);

  const store = new Store(path.join(data, 'bridge.db'));
  const stored = id => store.hasAssignment(id);
  const jobsRow = id => {
    const run = dalan(['jobs', '--json', '--since', 'all']);
    assert.equal(run.status, 0, output(run));
    return JSON.parse(run.stdout).jobs.find(row => row.request_id === id);
  };
  const recentRow = id => {
    const run = dalan(['recent-jobs', '--json']);
    assert.equal(run.status, 0, output(run));
    return JSON.parse(run.stdout).jobs.find(row => row.request_id === id);
  };
  try {
    // CLI: a draft with no target is refused at submit, with the fix, and leaves no job. The preview says the same.
    for (const publication of ['draft', 'branch']) {
      const missing = job();
      const preview = submit(missing, '--publication', publication, '--dry-run');
      assert.notEqual(preview.status, 0, output(preview));
      const verdict = JSON.parse(preview.stdout);
      assert.equal(verdict.verdict, 'reject', output(preview));
      assert.deepEqual(verdict.reasons.map(reason => [reason.code, reason.fix]), [['publication_binding_unavailable', FIX]]);
      const refused = submit(missing, '--publication', publication);
      assert.notEqual(refused.status, 0, output(refused));
      assert.match(output(refused), /publication_binding_unavailable/);
      assert.ok(output(refused).includes(FIX), output(refused));
      assert.equal(stored(missing.request_id), false, `${publication}: no job was created`);
    }

    // CLI with --base: admitted; the receipt, dalan jobs and recent-jobs show the selected target.
    const named = job();
    const admitted = submit(named, '--publication', 'draft', '--base', 'release/2');
    assert.equal(admitted.status, 0, output(admitted));
    assert.equal(JSON.parse(admitted.stdout).target_branch, 'release/2', 'the submit receipt shows the target');
    assert.equal(store.publicationTarget(named.request_id), 'release/2', 'frozen with the job at admission');
    assert.equal(jobsRow(named.request_id).target_branch, 'release/2');
    assert.equal(recentRow(named.request_id).target_branch, 'release/2');
    const badBase = submit(job(), '--publication', 'draft', '--base', '../x');
    assert.notEqual(badBase.status, 0);
    assert.match(output(badBase), /--base needs one branch name/);

    // A job that is not to be published needs no target: admitted, and shown as having none.
    for (const flags of [[], ['--publication', 'patch_only']]) {
      const plain = job();
      const run = submit(plain, ...flags);
      assert.equal(run.status, 0, output(run));
      assert.equal(JSON.parse(run.stdout).target_branch, null);
      assert.equal(jobsRow(plain.request_id).target_branch, null);
      assert.equal(recentRow(plain.request_id).target_branch, null);
    }

    // MCP dalan_submit goes through the same admission: refused with the fix, then admitted with base_ref, shown by dalan_jobs.
    for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
    Object.assign(process.env, env);
    const { callTool } = await import('../src/mcp-stdio.mjs');
    const mcpJob = id => ({ assignment: { request_id: id, brief: 'Change safe.txt to say changed', execution_scope: 'implementation',
      scope_paths: ['safe.txt'], expected_output: 'a patch', publication: 'draft' }, repo: 'test/fixture', base, execution: 'worker' });
    const mcpMissing = `req_${randomUUID()}`;
    const mcpRefused = await callTool('dalan_submit', mcpJob(mcpMissing));
    assert.equal(mcpRefused.isError, true, JSON.stringify(mcpRefused.structuredContent));
    assert.ok(JSON.stringify(mcpRefused.structuredContent).includes('publication_binding_unavailable'), JSON.stringify(mcpRefused.structuredContent));
    assert.ok(JSON.stringify(mcpRefused.structuredContent).includes(FIX));
    assert.equal(stored(mcpMissing), false, 'MCP: no job was created');
    const mcpNamed = `req_${randomUUID()}`;
    const mcpAdmitted = await callTool('dalan_submit', { ...mcpJob(mcpNamed), base_ref: 'main' });
    assert.notEqual(mcpAdmitted.isError, true, JSON.stringify(mcpAdmitted.structuredContent));
    assert.equal(mcpAdmitted.structuredContent.target_branch, 'main', 'the MCP reply shows the target');
    const listed = (await callTool('dalan_jobs', {})).structuredContent.jobs.find(row => row.request_id === mcpNamed);
    assert.equal(listed.target_branch, 'main');

    // ACP: the editor adapter's build from a session on branch topic carries it; from a detached HEAD it carries none and is refused.
    const { prepareAssignmentWithContext } = await import('../src/acp-bridge.mjs');
    const checkout = path.join(home, 'checkout');
    git(home, 'clone', '-q', fixture, checkout);
    git(checkout, 'checkout', '-q', '-b', 'topic');
    git(checkout, 'push', '-q', 'origin', 'topic');
    git(checkout, 'fetch', '-q', 'origin');
    const producer = path.join(home, 'producer.json');
    fs.writeFileSync(producer, JSON.stringify({ repo_selection: { exclude: [] }, deny_path_terms: [] }));
    const acp = async id => (await prepareAssignmentWithContext({ cwd: checkout, requestId: id, brief: '[dot-build]\nChange safe.txt to say changed',
      validUntil: new Date(Date.now() + 3600000).toISOString() }, { repoOf: url => (url === fixture ? 'test/fixture' : null) },
    { DALAN_ACP_BUILD_OWNERS: 'test', DALAN_ACP_REPO_CONFIG: producer })).assignment;
    const onTopic = await acp(`acp_${randomUUID()}`);
    assert.equal(onTopic.publication, 'branch');
    assert.equal(onTopic.inputs[0].base_ref, 'topic');
    const acpAdmitted = submit(onTopic);
    assert.equal(acpAdmitted.status, 0, output(acpAdmitted));
    assert.equal(JSON.parse(acpAdmitted.stdout).target_branch, 'topic');
    assert.equal(store.publicationTarget(onTopic.request_id), 'topic', 'recorded at admission; never looked up again');
    git(checkout, 'checkout', '-q', '--detach');
    const detached = await acp(`acp_${randomUUID()}`);
    assert.equal(Object.hasOwn(detached.inputs[0], 'base_ref'), false);
    const acpPreview = submit(detached, '--dry-run');
    assert.deepEqual(JSON.parse(acpPreview.stdout).reasons.map(reason => [reason.code, reason.fix]), [['publication_binding_unavailable', FIX]]);
    const acpRefused = submit(detached);
    assert.notEqual(acpRefused.status, 0);
    assert.ok(output(acpRefused).includes(FIX));
    assert.equal(stored(detached.request_id), false, 'ACP: no job was created');
  } finally { store.db.close(); }
  console.log('publication-target-admission-test: PASS');
} finally {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
  if (service?.exitCode === null && service.signalCode === null) {
    const closed = once(service, 'exit');
    service.kill('SIGTERM');
    await closed;
  }
  fs.rmSync(home, { recursive: true, force: true });
}

// Offline R-122 reader fixture: decisions use readable permissions, not an admin token.
{
  const selector={repo:'example/123',branch:'dalan/v1/example'}, principal='publisher';
  function read({rules=0,branch='false',rulesDenied=false,branchDenied=false}={}) {
    return readPublicationTarget(([command, route, ...args])=>{
      assert.equal(command,'api');
      if(route==='repos/example/123') return 'private 123 456';
      if(route.includes('/rules/branches/')) { if(rulesDenied) throw new Error('gh: HTTP 403'); return String(rules); }
      if(route.endsWith('/protection')) throw new Error('gh: HTTP 403');
      if(route.includes('/branches/')) { if(branchDenied) throw new Error('gh: HTTP 403'); if(branch==='absent') throw new Error('gh: HTTP 404'); return branch; }
      if(route==='graphql'){ assert.deepEqual(args.slice(2,6),['-f','o=example','-f','n=123']); return ''; }
      if(route==='user') return principal;
      throw new Error('unexpected fixture route: '+route);
    },selector);
  }
  assert.equal(judgeTarget(read(),{principal}),null,'classic admin endpoint unavailable with readable unprotected ref');
  assert.equal(judgeTarget(read({branch:'absent'}),{principal}),null,'create-once ref need not exist');
  assert.equal(judgeTarget(read({branch:'absent'}),{principal,requireExistingBranch:true}).code,'namespace_unavailable','a draft reserve against a branch recorded absent is refused');
  assert.equal(judgeTarget(read(),{principal,requireExistingBranch:true}),null,'a draft reserve against a readable existing non-protected branch passes');
  assert.equal(judgeTarget(read({branch:'true'}),{principal,requireExistingBranch:true}).code,'protected_namespace','a draft reserve against a protected branch is refused');
  const absent=read({branch:'absent'});
  assert.equal(absent.classic_protection,null,'absent branch must not attest classic protection as unprotected');
  assert.equal(absent.protection_sources.classic,'unavailable','absent branch records classic protection as unavailable');
  assert.equal(judgeTarget({...absent,protection_sources:{rulesets:'read',branch:'unavailable',classic:'unavailable'}},{principal}).code,'namespace_unavailable','unreadable classic protection is not attested unprotected');
  assert.equal(read().classic_protection,false,'readable unprotected branch still attests false');
  assert.equal(judgeTarget(read({rules:1}),{principal}).code,'protected_namespace');
  assert.equal(judgeTarget(read({branch:'true'}),{principal}).code,'protected_namespace');
  assert.equal(judgeTarget(read({rulesDenied:true}),{principal}).code,'namespace_unavailable');
  assert.equal(judgeTarget(read({branchDenied:true}),{principal}).code,'namespace_unavailable');
}

// fnmatch character classes in classic protection patterns: sets, ranges and `!` negation cover the namespace.
{
  assert.equal(patternMatches('dalan/[a-z]*', 'dalan/abc'), true, 'range class covers dalan/abc');
  assert.equal(patternMatches('dalan/[a-z]*', 'dalan/1bc'), false, 'range class excludes a leading digit');
  assert.equal(patternMatches('dalan/[!x]*', 'dalan/abc'), true, 'negated class covers dalan/abc');
  assert.equal(patternMatches('dalan/[!x]*', 'dalan/xbc'), false, 'negated class excludes x');
  assert.equal(patternMatches('[abc][0-9]', 'b5'), true, 'set class plus digit range');
  assert.equal(patternMatches('[abc][0-9]', 'd5'), false, 'set class excludes other letters');
  assert.equal(patternMatches('[]a]', ']'), true, 'a leading ] is a literal member');
  assert.equal(patternMatches('[a-]', '-'), true, 'a trailing - is a literal member');
  assert.equal(patternMatches('[!x]', '/'), false, 'a negated class does not cross a slash, like ?');
  assert.equal(patternMatches('dalan/*', 'dalan/a/b'), false, '* still stops at a slash');
  assert.equal(patternMatches('dalan/**', 'dalan/a/b'), true, '** still crosses slashes');
  assert.equal(patternMatches('[z-a]', 'z'), true, 'a reversed range reads as literal characters, not a throw');
  assert.equal(patternMatches('[a', '[a'), true, 'an unterminated [ is a literal');
}
