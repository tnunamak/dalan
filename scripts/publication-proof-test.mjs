#!/usr/bin/env node
// From a hand-over to an open draft pull request, and every way in which it must stay a patch (v3 Amendment 15).
// Real parts: the bridge server, the `dalan mcp` program that agent plugins start, the worker's tools over HTTP, the owner's check in its
// sandbox, the publication ledger and the publish command. Fake: GitHub (a bare repository and a gh stub).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { beginPairing, openSession, DEMO_REDIRECT } from '../src/demo-worker.mjs';
import { markTestHuman } from '../src/human-confirmation.mjs';
import { reservedPort } from '../src/test-support/port.mjs';
import { seedPinnedFixtureMirror } from '../src/test-support/pinned-fixture-mirror.mjs';
import { stopChild } from '../src/test-support/process.mjs';
import { childOutput, directoryChanges, until } from '../src/test-support/until.mjs';
import { Store } from '../src/store.mjs';
import { issuePublicationProof } from '../src/publication-proof.mjs';
import { ghTargetStub, installFixturePublisher } from './lib/publisher-fixture.mjs';

if (process.platform !== 'linux' || !['/usr/bin/bwrap', '/usr/bin/bash', '/usr/bin/systemd-run', '/usr/bin/python3', '/sys/fs/cgroup/cgroup.controllers'].every(p => fs.existsSync(p))) { console.log('SKIP publication proof: this computer cannot run host checks'); process.exit(0); }
const source = path.resolve(import.meta.dirname, '..'), REPO = 'example-owner/example-repo', REMOTE = `https://github.com/${REPO}.git`;
fs.mkdirSync(path.join(os.homedir(), '.tmp'), { recursive: true, mode: 0o700 });
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'pp-'))), home = path.join(root, 'h'), config = path.join(home, '.config/dalan'), data = path.join(home, '.local/share/dalan');
fs.mkdirSync(config, { recursive: true, mode: 0o700 });
for (const key of Object.keys(process.env)) if (/^GIT_/.test(key)) delete process.env[key];
const git = (dir, ...args) => { const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
const json = (name, value) => fs.writeFileSync(path.join(config, name), JSON.stringify(value), { mode: 0o600 });
const executable = (file, body) => fs.writeFileSync(file, `#!${process.execPath}\n${body}`, { mode: 0o700 });

// The repository, its checkout with a GitHub URL, and the bare copy that plays GitHub.
const bare = path.join(root, 'github.git'), work = path.join(root, 'work');
git(root, 'init', '-q', '--bare', bare); git(root, 'init', '-q', '-b', 'main', work);
git(work, 'config', 'user.name', 'Fixture'); git(work, 'config', 'user.email', 'fixture@example.invalid');
fs.writeFileSync(path.join(work, 'a.txt'), 'before\n'); git(work, 'add', '.'); git(work, 'commit', '-qm', 'base');
git(work, 'push', '-q', bare, 'main'); git(work, 'remote', 'add', 'origin', REMOTE);
const base = git(work, 'rev-parse', 'HEAD');
seedPinnedFixtureMirror(work, path.join(home, 'work'), 'dot', REPO);

const pull = path.join(root, 'pull'), creates = path.join(root, 'creates'), moment = path.join(root, 'moment.json'), target = path.join(root, 'target.json');
// A test can change one file of the owner at one moment: when the publisher first reads GitHub, or right after its push.
executable(path.join(root, 'git-stub'), `const fs=require('node:fs'),{spawnSync}=require('node:child_process');const args=process.argv.slice(2),hit=args.includes(${JSON.stringify(REMOTE)});
  const at=when=>{let m;try{m=JSON.parse(fs.readFileSync(${JSON.stringify(moment)},'utf8'))}catch{return} if(m.when===when) { fs.rmSync(${JSON.stringify(moment)}); fs.writeFileSync(m.file,m.text); } };
  if(hit&&!args.includes('push')) at('read');
  const r=spawnSync('git',args.map(a=>a===${JSON.stringify(REMOTE)}?${JSON.stringify(bare)}:a),{stdio:'inherit',env:{...process.env,...(hit?{GIT_ALLOW_PROTOCOL:'file'}:{})}});
  if(hit&&args.includes('push')) at('pushed');
  process.exit(r.status??1);`);
executable(path.join(root, 'gh-stub'), `const fs=require('node:fs'),{execFileSync}=require('node:child_process');const a=process.argv.slice(2);process.env.DALAN_FIXTURE_TARGET=${JSON.stringify(target)};${ghTargetStub()}
  if(a[0]==='auth') console.log('Logged in to github.com account fixture');
  else if(a[0]==='repo') console.log('main');
  else if(a[1]==='create') { fs.appendFileSync(${JSON.stringify(creates)},JSON.stringify(a)+'\\n'); fs.writeFileSync(${JSON.stringify(pull)},a[a.indexOf('--head')+1]); console.log('https://github.com/${REPO}/pull/1'); }
  else if(a[1]==='list') { if(fs.existsSync(${JSON.stringify(pull)})&&fs.readFileSync(${JSON.stringify(pull)},'utf8')===a[a.indexOf('--head')+1]) console.log('https://github.com/${REPO}/pull/1'); }
  else if(a[0]==='api') { const head=fs.readFileSync(${JSON.stringify(pull)},'utf8'); const sha=execFileSync('git',['--git-dir',${JSON.stringify(bare)},'rev-parse','refs/heads/'+head],{encoding:'utf8'}).trim();
    console.log(['${REPO}',sha,head,'${REPO}','main','open','true'].join(' ')); }
  else process.exit(1);`);

// The owner's settings: one approved check that is also the verification plan, and a permission for draft pull requests.
json('workers.json', { default_execution: 'none', workers: { dot: { workspaceAllowed: true, auto_implementation: true, unmediated_effects: false, repos: [REPO] } } });
const budget = { cpu_ms: 10000, wall_ms: 15000, memory_bytes: 256 * 1024 ** 2, processes: 32, disk_write_bytes: 8 * 1024 ** 2, output_bytes: 8192 };
json('checks.json', { [REPO]: { check_read_scope: 'repository', checks: { unit: { argv: ['bash', '-c', '! grep -q broken a.txt'], prerequisites: { binaries: ['bash'] }, host_budget: budget, timeout_ms: 15000, output_bytes: 8192 } }, verification_plan: { id: 'plan', version: 1, checks: ['unit'] } } });
json('host-check-allowlist.json', { version: 1, checks: [{ repo: REPO, check_id: 'unit' }] });
const PERMISSION = { policy_revision: 'fixture-1', mode: 'standing', grant: [`repo:${REPO}`], draft: true, audience: 'public' };
const permission = value => json('materialize.json', value);
permission(PERMISSION); installFixturePublisher(path.join(config, 'materialize.json'), [REPO]);

const env = { ...process.env, HOME: home, DALAN_HOME: home, DALAN_LOOPBACK: '1', DALAN_AUTH_MODE: 'builtin', DALAN_ENABLE_WORKSPACE: '1', DALAN_T3_DRY_RUN: '1', DALAN_HOST_CHECKS: '1',
  DALAN_WORKSPACE_ROOT: path.join(home, 'work'), DALAN_MIN_FREE_BYTES: '0', DALAN_GITHUB_REPO_URL_EXAMPLE_HOWNER_SEXAMPLE_HREPO: work, DALAN_GIT: path.join(root, 'git-stub'), DALAN_GH: path.join(root, 'gh-stub') };
for (const name of ['CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID']) delete env[name];
let service, worker;
const dalan = (...args) => { markTestHuman(home); const r = spawnSync(process.execPath, ['bin/dalan.mjs', ...args, '--json'], { cwd: source, env, encoding: 'utf8', timeout: 60_000 }); return { code: r.status, out: r.stdout, err: r.stderr }; };
// One requester tool, in the program that every agent plugin starts.
async function agentTool(name, args) {
  const child = spawn(process.execPath, ['bin/dalan.mjs', 'mcp'], { cwd: source, env, stdio: ['pipe', 'pipe', 'ignore'] });
  let out = '';
  const answer = new Promise((resolve, reject) => {
    child.stdout.on('data', b => { out += b; for (const line of out.split('\n').slice(0, -1)) { const m = JSON.parse(line); if (m.id === 2) resolve(m.result); } });
    child.once('exit', () => reject(new Error('dalan mcp ended')));
  });
  const send = message => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } } });
  send({ method: 'notifications/initialized' });
  send({ id: 2, method: 'tools/call', params: { name, arguments: args } });
  try { const result = await answer; return { ...result.structuredContent, isError: result.isError === true }; } finally { child.kill('SIGTERM'); }
}
const task = (extra = {}) => ({ schema_version: 1, request_id: `req_${randomUUID()}`, title: 'Change a.txt', brief: 'In a.txt, write after instead of before.', inputs: [{ github_repo: REPO, base_sha: base, base_ref: 'main' }], expected_output: 'A patch', execution_scope: 'implementation', scope_paths: ['a.txt'], publication: 'draft', ...extra });
const db = () => { const d = new DatabaseSync(path.join(data, 'bridge.db')); d.exec('PRAGMA busy_timeout=5000'); return d; };
const write = (sql, ...args) => { const d = db(); try { assert.equal(d.prepare(sql).run(...args).changes, 1, sql); } finally { d.close(); } };
const branches = () => git(root, '--git-dir=' + bare, 'for-each-ref', '--format=%(refname)', 'refs/heads').split('\n').filter(ref => ref !== 'refs/heads/main');
const drafts = () => fs.existsSync(creates) ? fs.readFileSync(creates, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
const reset = () => { for (const ref of branches()) git(root, '--git-dir=' + bare, 'update-ref', '-d', ref); for (const f of [pull, creates, moment, target]) fs.rmSync(f, { force: true }); permission(PERMISSION); };

// The worker's part: take the job, send a patch, finish. Then wait until the owner's check has settled.
async function deliver(id, text) {
  const claim = await worker('claim', { request_id: id, claimant: 'dot' });
  assert.ok(claim.claim_id, JSON.stringify(claim));
  await worker('apply_patch', { request_id: id, claim_id: claim.claim_id, patch: `diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-before\n+${text}\n` });
  await worker('finish', { request_id: id, claim_id: claim.claim_id, outcome: 'completed', summary: 'Changed a.txt', result: 'WORKER PROSE that must not be published' });
}
async function checked(id) {
  let now; await until(() => { now = JSON.parse(dalan('get', id).out).report?.delegated_result?.verification?.state; return ['passed', 'failed'].includes(now); }, directoryChanges(data), { timeoutMs: 45_000, label: `the owner's check of ${id}` });
  return now;
}
const build = async (id, text = 'after') => { await deliver(id, text); return checked(id); };
const offer = async (extra, args = {}) => agentTool('dalan_work_offer', { return_to: 'none', worker: 'dot', assignment: task(extra), ...args });
const publish = id => agentTool('dalan_publish', { request_id: id, dir: work, dry_run: false });

try {
  service = (await reservedPort({ start: async port => {
    env.DALAN_PORT = String(port);
    for (const name of fs.readdirSync(config).filter(name => name.startsWith('as'))) fs.rmSync(path.join(config, name), { recursive: true, force: true });
    const init = dalan('as-init', '--public-url', `http://127.0.0.1:${port}`); assert.equal(init.code, 0, init.err);
    const child = spawn(process.execPath, ['src/server.mjs'], { cwd: source, env: { ...env, DALAN_GIT: '' }, stdio: ['ignore', 'pipe', 'pipe'] });
    let log = ''; for (const stream of [child.stdout, child.stderr]) stream.on('data', b => { log += b; });
    await until(() => /MCP listening on/.test(log) || child.exitCode !== null, childOutput(child), { timeoutMs: 30_000, label: 'the bridge listens' });
    if (child.exitCode !== null) throw Object.assign(new Error(log), /EADDRINUSE/.test(log) ? { code: 'EADDRINUSE' } : {});
    return child;
  } })).value;
  const secret = fs.readFileSync(path.join(config, 'env'), 'utf8').match(/^BRIDGE_PATH_SECRET=(.+)$/m)[1], url = `http://127.0.0.1:${env.DALAN_PORT}/${secret}/mcp`;
  const owner = (...args) => { const r = dalan(...args); assert.equal(r.code, 0, `${args.join(' ')}: ${r.err || r.out}`); return r.out; };
  owner('connect', 'allow-callback', 'http://127.0.0.1/callback'); owner('connect', 'start', '--worker', 'dot');
  const pairing = await beginPairing(url);
  owner('connect', 'approve', pairing.code, '--worker', 'dot', '--confirm-redirect', DEMO_REDIRECT, '--replace');
  worker = await openSession(url, await pairing.complete());
  const relationships = JSON.parse(dalan('relationships', 'list').out), relationship = (relationships.relationships ?? relationships)[0].relationship_id;
  assert.equal(dalan('relationships', 'publish', relationship, '--grant', `repo:${REPO}`).code, 0);

  // Each fact on its own: with one false, the finished and tested job stays a patch. The same job is published at the end, so nothing
  // else was in the way.
  const job = await offer();
  assert.ok(job.request_id && !job.isError, JSON.stringify(job));
  assert.equal(job.execution, 'host', 'handed over through the plugin tool, it is tested by default');
  assert.equal(await build(job.request_id), 'passed');
  const stays = async (what, id, code) => {
    const answer = await publish(id), said = JSON.stringify(answer);
    assert.ok(!answer.pr_url, `${what}: ${said}`); assert.match(said, code, what);
    assert.deepEqual(branches(), [], `${what}: no branch`); assert.deepEqual(drafts(), [], `${what}: no pull request`);
  };
  for (const [what, value, code] of [
    ['another repository permitted', { ...PERMISSION, grant: ['repo:example-owner/other'] }, /no_standing_grant/],
    ['draft switched off', { ...PERMISSION, draft: false }, /"draft_not_allowed"/],
    ['permission without an audience', { ...PERMISSION, audience: undefined }, /permission_audience_unstated/],
    ['each pull request approved by hand', { ...PERMISSION, mode: 'per_pr' }, /"per_pr_unproved"/],
  ]) { reset(); permission(value); await stays(what, job.request_id, code); }
  reset(); fs.writeFileSync(target, JSON.stringify({ visibility: 'private' })); await stays('the repository is not public', job.request_id, /"publication_audience_unenforced"/);

  const withdrawn = when => fs.writeFileSync(moment, JSON.stringify({ when, file: path.join(config, 'materialize.json'), text: JSON.stringify({ ...PERMISSION, grant: ['repo:example-owner/other'] }) }));
  reset(); withdrawn('read'); await stays('permission withdrawn while it publishes', job.request_id, /no_standing_grant.*nothing pushed/);

  reset(); // Published when every fact holds.
  const done = await publish(job.request_id);
  assert.match(done.pr_url ?? '', /\/pull\/1$/, JSON.stringify(done));
  assert.equal(branches().length, 1); assert.equal(drafts().length, 1);
  const text = JSON.stringify(drafts()[0]);
  assert.ok(drafts()[0].includes('--draft')); assert.doesNotMatch(text, /WORKER PROSE/); assert.ok(!text.includes(home), 'no path of this computer');
  const again = await publish(job.request_id);
  assert.equal(again.pr_url, done.pr_url); assert.equal(drafts().length, 1, 'published again, it is the same pull request');
  console.log('PASS from the hand-over to one draft pull request');

  // What the job holds. The four jobs are worked on one after another and checked together.
  reset();
  const jobs = [
    ['the owner\'s check failed', 'broken', 'failed', /"check_failed"/],
    ['a private path in the change', `see ${os.homedir()}/notes`, 'passed', /"private_content"/],
    ['a key in the change', `ghp_${'a1B2'.repeat(9)}`, 'passed', /artifact_secret_content/],
    ['withdrawn between the branch and the draft', 'after', 'passed', null],
  ];
  for (const one of jobs) { const made = await offer({ title: `Tidy ${os.homedir()}/notes` }); assert.ok(made.request_id && !made.isError, JSON.stringify(made)); one.id = made.request_id; await deliver(one.id, one[1]); }
  for (const { id, 0: what, 2: state, 3: code } of jobs) { assert.equal(await checked(id), state, what); if (code) await stays(what, id, code); }
  {
    // Withdrawn between the branch and the draft: the draft is not opened. Given again, the same branch gets its one draft.
    const made = { request_id: jobs.at(-1).id }; withdrawn('pushed');
    const stopped = await publish(made.request_id);
    assert.ok(!stopped.pr_url); assert.match(JSON.stringify(stopped), /no_standing_grant.*no draft pull request was opened/); assert.equal(branches().length, 1); assert.deepEqual(drafts(), []);
    permission(PERMISSION); const finished = await publish(made.request_id);
    assert.match(finished.pr_url ?? '', /\/pull\/1$/); assert.equal(branches().length, 1); assert.equal(drafts().length, 1);
    assert.ok(JSON.stringify(drafts()[0]).includes(`Dalan patch ${made.request_id}`), 'a title with a private path is replaced'); assert.ok(!JSON.stringify(drafts()[0]).includes(os.homedir()));
  }
  // Content that is not from the one GitHub input: an inline diff, and the result of an earlier job.
  const diff = 'diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-before\n+unpublished\n';
  // The agent's job is accepted as a patch, and the answer says why. The bridge holds patch_only, so it can never be published later.
  const cancel = id => assert.equal(dalan('cancel', id).code, 0);
  const patchInstead = (what, answer, why) => {
    assert.ok(!answer.isError && answer.request_id, `${what}: ${JSON.stringify(answer)}`);
    assert.deepEqual([answer.publication?.asked, answer.publication?.given], ['draft', 'patch_only'], what); assert.match(answer.publication.reason, why, what);
    assert.equal(JSON.parse(dalan('get', answer.request_id, '--peek').out).assignment.publication, 'patch_only', what);
    return answer.request_id;
  };
  reset(); cancel(patchInstead('an inline diff', await offer({ inputs: [{ github_repo: REPO, base_sha: base, base_ref: 'main', input_patch: diff }] }), /without an inline diff/));
  const follow = extra => agentTool('dalan_work_follow', { return_to: 'none', subagent_id: job.subagent_id, prior_request_id: job.request_id, assignment: task(extra) });
  cancel(patchInstead('a follow-up of an earlier job', await follow(), /continues an earlier job/));
  // The same follow-up without a draft is accepted, and stays the patch that was asked for.
  const patch = await follow({ publication: undefined }); assert.equal(await build(patch.request_id), 'passed'); await stays('no draft asked for', patch.request_id, /publication_intent_not_declared/);
  // Not permitted when handed over: a normal job that comes back tested, with the reason. The same offer again is the same job, and a
  // permission given afterwards does not turn it into a draft. The other hand-over tool does the same; the command line refuses.
  reset(); permission({ ...PERMISSION, grant: ['repo:example-owner/other'] });
  const plain = task(), made = await agentTool('dalan_work_offer', { return_to: 'none', worker: 'dot', assignment: plain });
  const unpermitted = patchInstead('no permission', made, /does not cover example-owner\/example-repo/); assert.equal(made.execution, 'host');
  const repeated = await agentTool('dalan_work_offer', { return_to: 'none', worker: 'dot', assignment: plain });
  assert.equal(patchInstead('the same offer again', repeated, /not possible for it here/), unpermitted); assert.equal(repeated.duplicate, true);
  const second = task(), submitted = () => agentTool('dalan_submit', { return_to: 'none', worker: 'dot', consumer: 'owner-digest', assignment: second });
  patchInstead('dalan_submit', await submitted(), /does not cover example-owner\/example-repo/); cancel(patchInstead('dalan_submit again', await submitted(), /not possible for it here/));
  // Another job under the same ID stays a conflict.
  assert.ok((await agentTool('dalan_work_offer', { return_to: 'none', worker: 'dot', assignment: { ...plain, brief: 'Something else.' } })).isError);
  assert.equal(await build(unpermitted), 'passed'); permission(PERMISSION); await stays('asked for when it was not permitted', unpermitted, /publication_not_requested/);

  // The issuer alone, on the Store's own row of the published job: one record changed at a time turns the yes into a no.
  await stopChild(service); service = null;
  const store = new Store(path.join(data, 'bridge.db'), { publicationBar: () => null });
  try {
    const got = store.get(job.request_id), ask = (change = g => g, bar = () => null, effect = 'draft', extra = null) => {
      const row = structuredClone(got); change(row); return issuePublicationProof({ db: store.db, got: row, effect, bar, write: extra }); };
    assert.equal(store.publicationProof(job.request_id, 'draft').proof?.repo, REPO); assert.ok(ask().proof); 
    const first = ask(undefined, undefined, 'branch').proof; assert.equal(first.effect, 'branch', 'a draft gets its branch first, and that proof says so'); assert.equal(first.bound_to_write, false);
    for (const [code, change] of [
      ['result_not_current', g => { g.status = 'claimed'; }], ['result_not_current', g => { g.revised_by = 'other'; }], ['result_not_current', g => { g.cancellation_requested = true; }],
      ['result_not_current', g => { g.authority_revoked = true; }], ['result_not_current', g => { g.report.outcome = 'failed'; }], ['result_not_current', g => { g.report.late = true; }],
      ['result_not_current', g => { g.report.result_authority = false; }], ['result_not_current', g => { g.report.result_authority = null; }], ['result_not_current', g => { g.report.late = 1; }], ['result_not_current', g => { g.cancellation_requested = 1; }],
      ['check_receipt_absent', g => { g.assignment.inputs[0].base_sha = null; g.report.delegated_result.candidate.base_sha = null; }], ['publication_not_requested', g => { g.report.delegated_result.requirements.publication = 'patch_only'; }],
      ['publication_not_requested', g => { g.publication_source = null; }], ['publication_not_requested', g => { g.publication_source.operation = 'branch'; }],
      ['publication_binding_unavailable', g => { g.publication_source.base_ref = null; }],
      ['content_origin_not_public', g => { g.assignment.inputs.push(g.assignment.inputs[0]); }], ['content_origin_not_public', g => { g.assignment.inputs[0].input_patch = diff; }],
      ['check_receipt_absent', g => { g.report.delegated_result.verification.checks[0].state = 'failed'; }], ['check_receipt_absent', g => { g.report.delegated_result.receipts.e5_check_runs[0].exit_code = 1; }], ['check_receipt_absent', g => { g.report.delegated_result.candidate.patch_sha256 = '0'.repeat(64); }], ['check_receipt_absent', g => { delete g.report.delegated_result.verification; }],
      ['relationship_ended', g => { g.publication_authority.ended = true; }], ['no_work_grant', g => { g.publication_authority = null; }], [/relationship_scope|no_work_grant/, g => { g.publication_authority.publish_grant = ['repo:example-owner/other']; }],
    ]) assert.match(ask(change).code ?? 'a proof', code instanceof RegExp ? code : new RegExp(`^${code}$`), change.toString());
    for (const code of ['no_standing_grant', 'draft_not_allowed', 'permission_audience_unstated', 'route_unqualified', 'draft_route_unfenced']) assert.equal(ask(undefined, () => ({ code })).code, code);
    const branchOnly = g => { g.publication_source.operation = 'branch'; g.report.delegated_result.requirements.publication = 'branch'; };
    assert.equal(ask(branchOnly).code, 'publication_not_requested', 'a job that asked for a branch gets no draft');
    for (const table of ['job_revisions(request_id,prior_id,input_revision,at)', 'job_follows(request_id,prior_id,at)', 'submit_supersedes(request_id,target_id,created_at)']) {
      const values = table.includes('input_revision') ? [job.request_id, patch.request_id, 1, 'x'] : [job.request_id, patch.request_id, 'x'];
      store.db.exec('BEGIN'); store.db.prepare(`INSERT INTO ${table} VALUES(${values.map(() => '?')})`).run(...values);
      try { assert.equal(ask().code, 'content_origin_not_public', table); } finally { store.db.exec('ROLLBACK'); }
    }
    // What is sent must be the checked tree on the checked base, to the job's own repository and branch.
    const write = change => { const w = { repo: REPO, fields: ['', '', ...REPO.split('/'), '', '', 'refs/heads/main', base], binding: { outgoing: { tree: got.report.delegated_result.candidate.git_tree, parent: base } } }; change?.(w); return ask(undefined, undefined, 'draft', w); };
    assert.equal(write().proof.bound_to_write, true);
    for (const [code, change] of [['destination_not_input', w => { w.repo = 'example-owner/other'; }], ['destination_not_input', w => { w.fields[3] = 'other'; }], ['destination_not_input', w => { w.fields[6] = 'refs/heads/release'; }],
      ['destination_not_input', w => { w.fields[7] = '0'.repeat(40); }], ['check_receipt_absent', w => { w.binding.outgoing.tree = '0'.repeat(40); }], ['check_receipt_absent', w => { w.binding.outgoing.parent = '0'.repeat(40); }], ['check_receipt_absent', w => { w.binding = null; }]])
      assert.equal(write(change).code, code, change.toString());
    assert.equal(new Store(path.join(data, 'bridge.db')).publicationProof(job.request_id, 'draft').code, 'w4_class_missing', 'a Store without the owner rule proves nothing');
  } finally { store.close?.(); }
  console.log('PASS each recorded fact is needed for the proof');
} finally {
  if (service) await stopChild(service); fs.rmSync(root, { recursive: true, force: true });
}
console.log('publication-proof-test: PASS');
