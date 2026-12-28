// One owner's bridge from the hand-over to a draft pull request, for tests. Real parts: the bridge server, the `dalan mcp` program that agent
// plugins start, the worker's tools over HTTP, the owner's check in its sandbox and the publication ledger. Fake: GitHub (a bare repository
// and a gh stub).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { untrustedFolders } from '../../src/delegated-materialized-candidate.mjs';
import { beginPairing, openSession, DEMO_REDIRECT } from '../../src/demo-worker.mjs';
import { markTestHuman } from '../../src/human-confirmation.mjs';
import { reservedPort } from '../../src/test-support/port.mjs';
import { seedPinnedFixtureMirror } from '../../src/test-support/pinned-fixture-mirror.mjs';
import { stopChild } from '../../src/test-support/process.mjs';
import { childOutput, directoryChanges, until } from '../../src/test-support/until.mjs';
import { ghTargetStub, installFixturePublisher } from './publisher-fixture.mjs';

// Why this computer cannot run the owner's check in its sandbox, or null.
export const draftBridgeMissing = process.platform !== 'linux' || !['/usr/bin/bwrap', '/usr/bin/bash', '/usr/bin/systemd-run', '/usr/bin/python3', '/sys/fs/cgroup/cgroup.controllers'].every(p => fs.existsSync(p));
export const REPO = 'example-owner/example-repo';

export async function draftBridge({ env: extraEnv = {}, limits = null } = {}) {
  const source = path.resolve(import.meta.dirname, '../..'), REMOTE = `https://github.com/${REPO}.git`;
  fs.mkdirSync(path.join(os.homedir(), '.tmp'), { recursive: true, mode: 0o700 });
  const open = untrustedFolders(path.join(os.homedir(), '.tmp'));
  if (open.length) throw new Error(`this test cannot run here: the owner's check refuses a folder that its group or others can write (${open.join(', ')}). Run the test with umask 022 and a new scratch folder`);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'pp-'))), home = path.join(root, 'h'), config = path.join(home, '.config/dalan'), data = path.join(home, '.local/share/dalan');
  fs.mkdirSync(config, { recursive: true, mode: 0o700 });
  for (const key of Object.keys(process.env)) if (/^GIT_/.test(key)) delete process.env[key];
  const git = (dir, ...args) => { const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  const json = (name, value) => fs.writeFileSync(path.join(config, name), JSON.stringify(value), { mode: 0o600 });
  const executable = (file, body) => fs.writeFileSync(file, `#!${process.execPath}\n${body}`, { mode: 0o700 });

  // others.json: the open pull requests of other people, as [{number, headRefOid}]; their heads lie in the bare repository as refs/pull/N/head.
  // The repository, its checkout with a GitHub URL, and the bare copy that plays GitHub.
  const bare = path.join(root, 'github.git'), work = path.join(root, 'work');
  git(root, 'init', '-q', '--bare', bare); git(root, 'init', '-q', '-b', 'main', work);
  git(work, 'config', 'user.name', 'Fixture'); git(work, 'config', 'user.email', 'fixture@example.invalid');
  fs.writeFileSync(path.join(work, 'a.txt'), 'before\n'); git(work, 'add', '.'); git(work, 'commit', '-qm', 'base');
  git(work, 'push', '-q', bare, 'main'); git(work, 'remote', 'add', 'origin', REMOTE);
  const base = git(work, 'rev-parse', 'HEAD');
  seedPinnedFixtureMirror(work, path.join(home, 'work'), 'dot', REPO);

  const pull = path.join(root, 'pull'), creates = path.join(root, 'creates'), moment = path.join(root, 'moment.json'), merged = path.join(root, 'merged'), lost = path.join(root, 'lost'), others = path.join(root, 'others.json'), target = path.join(root, 'target.json');
  // A test can change one file of the owner, run one command, or stop the publisher as a power cut would, at one moment: when it first reads GitHub, or right
  // after its push. Git can also fail once when it is asked for a file of the base commit.
  executable(path.join(root, 'git-stub'), `const fs=require('node:fs'),{spawnSync}=require('node:child_process');const args=process.argv.slice(2),hit=args.includes(${JSON.stringify(REMOTE)});
    const at=when=>{let m;try{m=JSON.parse(fs.readFileSync(${JSON.stringify(moment)},'utf8'))}catch{return} if(m.when===when) { fs.rmSync(${JSON.stringify(moment)}); if(m.file) fs.writeFileSync(m.file,m.text); if(m.run) { const r=spawnSync(process.execPath,m.run,{cwd:m.cwd,env:m.env,encoding:'utf8'}); if(r.status!==0) throw new Error(r.stderr); } if(m.stop) process.kill(process.ppid,'SIGKILL'); if(m.fail) process.exit(128); } };
    if(args.includes('ls-tree')&&args.includes('--literal-pathspecs')&&args.includes('--name-only')) at('base file');
    if(hit&&!args.includes('push')) at('read');
    const r=spawnSync('git',args.map(a=>a===${JSON.stringify(REMOTE)}?${JSON.stringify(bare)}:a),{stdio:'inherit',env:{...process.env,...(hit?{GIT_ALLOW_PROTOCOL:'file'}:{})}});
    if(hit&&args.includes('push')) at('pushed');
    process.exit(r.status??1);`);
  executable(path.join(root, 'gh-stub'), `const fs=require('node:fs'),{execFileSync}=require('node:child_process');const a=process.argv.slice(2);process.env.DALAN_FIXTURE_TARGET=${JSON.stringify(target)};${ghTargetStub()}
    const shown=()=>{ if(!fs.existsSync(${JSON.stringify(pull)})) return []; const head=fs.readFileSync(${JSON.stringify(pull)},'utf8'), sha=execFileSync('git',['--git-dir',${JSON.stringify(bare)},'rev-parse','refs/heads/'+head],{encoding:'utf8'}).trim();
      const state=fs.existsSync(${JSON.stringify(merged)})?'MERGED':'OPEN'; return [{number:1,headRefName:head,headRefOid:sha,baseRefName:'main',state,mergedAt:state==='MERGED'?'2026-12-25T00:00:00Z':null,url:'https://github.com/${REPO}/pull/1',headRepositoryOwner:{login:'example-owner'},isCrossRepository:false}]; };
    if(a[0]==='auth') console.log('Logged in to github.com account fixture');
    else if(a[0]==='repo') console.log('main');
    else if(a[1]==='create') { fs.appendFileSync(${JSON.stringify(creates)},JSON.stringify(a)+'\\n'); fs.writeFileSync(${JSON.stringify(pull)},a[a.indexOf('--head')+1]); if(fs.existsSync(${JSON.stringify(lost)})) { fs.rmSync(${JSON.stringify(lost)}); process.exit(1); } console.log('https://github.com/${REPO}/pull/1'); }
    else if(a[1]==='list'&&a.includes('number,headRefOid')) { let o=[]; try { o=JSON.parse(fs.readFileSync(${JSON.stringify(others)},'utf8')); } catch(e) { if(e.code!=='ENOENT') process.exit(1); } console.log(JSON.stringify(o)); }
    else if(a[1]==='list'&&a.includes('number')) console.log(JSON.stringify(shown().filter(p=>p.headRefName===a[a.indexOf('--head')+1]&&p.state==='OPEN')));
    else if(a[1]==='view') { const p=shown()[0]; if(!p) { console.error('no pull requests found'); process.exit(1); } console.log(JSON.stringify(p)); }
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
  if (limits) json('limits.json', limits);
  permission(PERMISSION); installFixturePublisher(path.join(config, 'materialize.json'), [REPO]);

  const env = { ...process.env, HOME: home, DALAN_HOME: home, DALAN_LOOPBACK: '1', DALAN_AUTH_MODE: 'builtin', DALAN_ENABLE_WORKSPACE: '1', DALAN_T3_DRY_RUN: '1', DALAN_HOST_CHECKS: '1',
    DALAN_WORKSPACE_ROOT: path.join(home, 'work'), DALAN_MIN_FREE_BYTES: '0', DALAN_GITHUB_REPO_URL_EXAMPLE_HOWNER_SEXAMPLE_HREPO: work, DALAN_GIT: path.join(root, 'git-stub'), DALAN_GH: path.join(root, 'gh-stub'), ...extraEnv };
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
  const reset = () => { for (const ref of branches()) git(root, '--git-dir=' + bare, 'update-ref', '-d', ref); for (const f of [pull, creates, moment, target, merged, lost]) fs.rmSync(f, { force: true }); permission(PERMISSION); };

  // The worker's part: take the job, send a patch, finish. Then wait until the owner's check has settled.
  async function deliver(id, text, { patch, summary = 'Changed a.txt', result = 'WORKER PROSE that must not be published', note, runs } = {}) {
    const claim = await worker('claim', { request_id: id, claimant: 'dot' });
    assert.ok(claim.claim_id, JSON.stringify(claim));
    await worker('apply_patch', { request_id: id, claim_id: claim.claim_id, patch: patch ?? `diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-before\n+${text}\n` });
    if (note) await worker('progress', { request_id: id, claim_id: claim.claim_id, note });
    await worker('finish', { request_id: id, claim_id: claim.claim_id, outcome: 'completed', summary, result, ...(runs ? { runs } : {}) });
  }
  async function checked(id) {
    let now; await until(() => { now = JSON.parse(dalan('get', id).out).report?.delegated_result?.verification?.state; return ['passed', 'failed'].includes(now); }, directoryChanges(data), { timeoutMs: 45_000, label: `the owner's check of ${id}` });
    return now;
  }
  const build = async (id, text = 'after') => { await deliver(id, text); return checked(id); };
  const offer = async (extra, args = {}) => agentTool('dalan_work_offer', { return_to: 'none', worker: 'dot', assignment: task(extra), ...args });
  // The owner decides on a job at one moment of a publication.
  const decideWhen = (when, id, decision, extra = {}) => fs.writeFileSync(moment, JSON.stringify({ when, run: ['bin/dalan.mjs', 'decide', id, decision, '--json'], cwd: source, env, ...extra }));
  const publish = id => agentTool('dalan_publish', { request_id: id, dir: work, dry_run: false });

  const stop = async () => { if (service) await stopChild(service); service = null; };
  const close = async () => { await stop(); fs.rmSync(root, { recursive: true, force: true }); };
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
  } catch (error) { await close(); throw error; }
  return { root, home, config, data, env, bare, work, base, git, json, executable, pull, creates, moment, merged, lost, others, target, PERMISSION, permission, dalan, agentTool, task, db, write, branches, drafts, reset, deliver, checked, build, offer, publish, decideWhen, worker, stop, close };
}
