#!/usr/bin/env node
// End to end: bin/dot-acp-agent.mjs driven over ACP (raw client, T3's hybrid initialize) against a real bridge server in a
// temp HOME. A fake worker claims and finishes assignments through the MCP tools, as scripts/wait-e2e.mjs does.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { gitEnv } from '../src/git-env.mjs';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { statSync, readFileSync, existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { startAdapter } from './acp-client.mjs';
import { runtimeBlock, envelope } from './acp-t3-fixtures.mjs';
import { buildExecution, buildIneligible, buildResultText, runBuildProseCheck, isBuild, adminRequest as bridgeAdminRequest, githubRepoOf, buildAssignment, parsePrompt, attemptId, ownerToken, readOrCreateSecret, unwrapUserRequest, withoutNote, sha256, NO_REPO_NOTE } from '../src/acp-bridge.mjs';
import { portFromListeningBanner } from '../src/test-support/port.mjs';
import { Store } from '../src/store.mjs';
import { withConsumer } from './lib/test-consumer.mjs';
import { assertConsumerReachable } from '../src/consumer.mjs';
const adminRequest = (socket, route, options) => bridgeAdminRequest(socket, route, options?.payload ? { ...options, payload: withConsumer(route, options.payload) } : options);

const repo = resolve(new URL('..', import.meta.url).pathname), home = await mkdtemp(join(tmpdir(), 'dalan-acp-e2e-'));
let port = null;
const threadId = '00000000-0000-4000-8000-000000000001';
const socket = join(home, '.local/share/dot-bridge/admin.sock');
const env = { ...gitEnv(), HOME: home, DALAN_HOME: home, DALAN_CATALOG_PROFILE: 'questions-v1', DOT_BRIDGE_ALLOW_INSECURE_PUBLIC: '1', DOT_BRIDGE_BIND_HOST: '127.0.0.1', DOT_BRIDGE_PORT: '0', PATH: `${join(home, 'bin')}:${process.env.PATH}`, NODE_ENV: 'test', DALAN_T3CODE_BIN: join(home, 'bin', 't3code'), T3CODE_HOME: join(home, '.t3-unused') };
// startAdapter merges process.env; an undefined override removes an inherited key.
const adapterGitEnv = () => ({
  ...Object.fromEntries(Object.keys(process.env).filter(key => key.startsWith('GIT_')).map(key => [key, undefined])),
  ...gitEnv({}),
});
const adapterEnv = { HOME: home, DALAN_HOME: home, DOT_ACP_WORKER: 'dot', DOT_ACP_HEARTBEAT_MS: '1000', DOT_ACP_VALID_MINUTES: '30', DOT_ACP_BUILD_OWNERS: 'acme' };
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(test, label, ms = 10000) { for (let t = 0; t < ms; t += 25) { if (await test()) return; await sleep(25); } throw new Error(`timed out waiting for ${label}`); }
const workDirs = await mkdtemp(join(tmpdir(), 'dalan-acp-e2e-cwd-'));
const fixtureGitEnv = (base = process.env) => {
  const child = gitEnv(base);
  assert.equal(Object.hasOwn(child, 'GIT_DIR'), false, 'fixture git must not inherit GIT_DIR');
  return child;
};
const runFixtureGit = (args, options = {}, base = process.env) => spawnSync('git', args, { ...options, env: fixtureGitEnv(base) });
function assertFixtureGitIsolation() {
  const protectedCheckout = join(workDirs, 'git-env-protected');
  const bareFixture = join(workDirs, 'git-env-bare');
  const clean = gitEnv();
  const init = spawnSync('git', ['init', '-q', protectedCheckout], { env: clean, encoding: 'utf8' });
  assert.equal(init.status, 0, init.stderr);
  const isolated = runFixtureGit(['init', '-q', '--bare', bareFixture], { encoding: 'utf8' },
    { ...clean, GIT_COMMON_DIR: join(protectedCheckout, '.git') });
  assert.equal(isolated.status, 0, isolated.stderr);
  const state = spawnSync('git', ['-C', protectedCheckout, 'rev-parse', '--is-bare-repository'],
    { env: clean, encoding: 'utf8' });
  assert.equal(state.status, 0, state.stderr);
  assert.equal(state.stdout.trim(), 'false', 'bare fixture must not change a separate checkout');

  // Assert the process environment first, so if it regresses no git command is
  // sent with a foreign checkout selected. The string is never opened.
  const injected = { ...clean, GIT_DIR: join(workDirs, 'must-not-be-used.git') };
  assert.equal(Object.hasOwn(fixtureGitEnv(injected), 'GIT_DIR'), false);
  const local = runFixtureGit(['-C', protectedCheckout, 'rev-parse', '--absolute-git-dir'],
    { encoding: 'utf8' }, injected);
  assert.equal(local.status, 0, local.stderr);
  assert.equal(local.stdout.trim(), join(protectedCheckout, '.git'));
}

env.DOT_BRIDGE_GITHUB_URL_ACME_PACKER = join(workDirs, 'origin.git');
let service, serviceClosed; const adapters = [];
const adapter = (extra = {}, cwd) => { const a = startAdapter({ ...adapterGitEnv(), ...adapterEnv, ...extra }, cwd); adapters.push(a); return a; };

try {
  assertFixtureGitIsolation();
  const inherited = process.env.GIT_DIR;
  try {
    // Inert value: verify the launcher environment without selecting another checkout.
    process.env.GIT_DIR = join(workDirs, 'fixture-must-not-be-used.git');
    const merged = { ...process.env, ...adapterGitEnv(), ...adapterEnv };
    const child = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.env.GIT_DIR))'], { env: merged, encoding: 'utf8' });
    assert.equal(child.status, 0, child.stderr);
    assert.equal(child.stdout, 'undefined', 'adapter launch removes caller Git directory');
  } finally {
    if (inherited === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = inherited;
  }
  // ---- pure helpers
  assert.equal(githubRepoOf('https://github.com/acme/widget.git'), 'acme/widget');
  assert.equal(githubRepoOf('git@github.com:acme/widget.git'), 'acme/widget');
  assert.equal(githubRepoOf('/srv/git/widget.git'), null);
  assert.deepEqual(parsePrompt('[dot-decision:dec_abc12345]\nreview this\n'), { brief: 'review this', priority: 'normal', requirements: [], root: 'dec_abc12345', requestRoot: 'dec_abc12345' });
  assert.match(parsePrompt('no token').requestRoot, /^acp-[0-9a-f]{24}$/);
  assert.deepEqual(parsePrompt('Act as the implementation sub-agent for this task.\n\n[dot-decision:dec_abc12345]\n[dot-build] a.py\nfix'), { brief: '[dot-build] a.py\nfix', priority: 'normal', requirements: [], root: 'dec_abc12345', requestRoot: 'dec_abc12345' }, 'T3 role preamble is stripped');
  assert.equal(parsePrompt('Act as the review sub-agent for this task.\n\nreview x').brief, 'review x');
  assert.equal(parsePrompt('Act as the review sub-agent for this task.\n\nreview x').requestRoot, parsePrompt('review x').requestRoot, 'role does not change identity');
  assert.equal(parsePrompt('Please act as the review sub-agent for this task.\n\nx').brief, 'Please act as the review sub-agent for this task.\n\nx', 'only the exact preamble');
  assert.equal(attemptId('dec_abc12345', 1), 'dec_abc12345'); assert.equal(attemptId('dec_abc12345', 3), 'dec_abc12345_r3');
  const inputs = [{ github_repo: 'acme/widget', base_sha: 'a'.repeat(40), head_sha: 'a'.repeat(40) }];
  assert.equal(buildAssignment({ requestId: 'dec_abc12345', brief: 'b', inputs, validUntil: 'x' }).inputs[0].head_sha, 'a'.repeat(40));
  assert.deepEqual(buildAssignment({ requestId: 'dec_abc12345', brief: 'b', inputs: [], validUntil: 'x' }).inputs, []);

  assert.ok(isBuild('[dot-build] a.py b.py\nx')); assert.ok(isBuild('[dot-build]\nx')); assert.ok(!isBuild('fix [dot-build] a.py')); assert.ok(!isBuild('[dot-build]x a.py'));
  assert.equal(buildAssignment({ requestId: 'dec_abc12345', brief: '[dot-build] a.py\nx', inputs, validUntil: 'x', build: true }).execution_scope, 'implementation');
  {
    const a = buildAssignment({ requestId: 'dec_abc12345', brief: '[dot-build]\nx', inputs, validUntil: 'x', build: true, denyPathTerms: ['secret'] });
    assert.deepEqual(a.scope_paths, ['.']); assert.deepEqual(a.deny_path_terms, ['secret']);
    assert.equal('output_paths' in a, false);
  }
  // A build asks for the operator's chosen execution; host is where the bridge runs its checks.
  assert.equal(buildExecution({}), null);
  assert.equal(buildExecution({ DALAN_ACP_BUILD_EXECUTION: 'host' }), 'host');
  assert.equal(buildExecution({ DOT_ACP_BUILD_EXECUTION: 'host' }), 'host');
  assert.throws(() => buildExecution({ DALAN_ACP_BUILD_EXECUTION: 'cloud' }), /must be none, worker or host/);
  const patch = 'diff --git a/a.py b/a.py\n--- a/a.py\n+++ b/a.py\n@@ -1 +1,2 @@\n-old\n+new\n+more\n';
  const evRow = { request_id: 'dec_b1234567', assignment: { inputs }, report: { workspace_evidence: { base_sha: 'a'.repeat(40), checks: [{ check_id: 'default', status: 'completed', exit_code: 0, diff_sha256: 'f'.repeat(64) }], patch_artifact: { artifact_id: 'art_x1234567', size: Buffer.byteLength(patch), sha256: sha256(patch) } } } };
  const skippedRow={...evRow,report:{workspace_evidence:{checks:[],checks_skipped:[{reason:'no_changes',at:'earlier'},{reason:'execution_not_host',at:'later'}]}}};
  assert.match(buildResultText(skippedRow,'DONE',null),/worker checks: none run \(check not run: execution_not_host\)/);
  assert.match(buildResultText({...evRow,report:{workspace_evidence:{...evRow.report.workspace_evidence,checks_skipped:[{reason:'no_changes'}]}}},'DONE',null),/worker checks: default completed exit 0/);
  const ev = buildResultText(evRow, 'DONE', Buffer.from(patch));
  assert.match(ev, /worker checks: default completed exit 0 on diff ffffffffffff/); assert.match(ev, /  a\.py \+2 -1/);
  assert.ok(!ev.includes('```diff') && !ev.includes('+more'), 'sealed patch contents must not enter the transcript');
  assert.match(ev, /dalan artifact art_x1234567 --output/);
  assert.match(buildResultText(evRow, 'DONE', null), /patch: \d+ bytes, sha256 [a-f0-9]{64}, artifact art_x1234567\nFetch:/, 'an unreadable artifact still gives the fetch command');
  const wrong = buildResultText(evRow, 'DONE', Buffer.from(patch.replaceAll('a.py', 'b.py')));
  assert.match(wrong, /dalan artifact art_x1234567 --output/);
  assert.doesNotMatch(wrong, /[ab]\.py|```diff/, 'same-size mismatched bytes do not supply a diffstat');
  assert.match(buildResultText({ ...evRow, report: { workspace_evidence: { patch_artifact: { artifact_id: 'art_e', size: 0 } } } }, 'DONE', null), /patch: none \(empty diff\)/);

  {
    const cfgFile = join(workDirs, 'producer.json');
    await writeFile(cfgFile, JSON.stringify({ repo_selection: { exclude: ['example-org/secret*'] }, deny_path_terms: ['auth', 'token'] }));
    const env1 = { DOT_ACP_BUILD_OWNERS: 'example-owner,example-partner,example-connectors', DOT_ACP_REPO_CONFIG: cfgFile };
    const defaultOwners = { DOT_ACP_BUILD_OWNERS: '', DOT_ACP_REPO_CONFIG: cfgFile };
    assert.match(buildIneligible('example-connectors/example-repo', ['src/a.py'], defaultOwners), /must list authorized repository owners/);
    assert.equal(buildIneligible('example-connectors/example-repo', ['src/a.py'], env1), null);
    assert.equal(buildIneligible('example-owner/sample-project', ['lib/a.sh'], env1), null);
    assert.equal(buildIneligible('example-partner/x', ['a', 'b', 'c', 'd', 'e'], env1), null);
    assert.equal(buildIneligible('example-owner/sample-config', ['a'], env1), null);
    assert.equal(buildIneligible('example-owner/dot-bridge', ['a'], env1), null);
    const connectorsCfg = join(workDirs, 'connectors-producer.json');
    await writeFile(connectorsCfg, JSON.stringify({ repo_selection: { exclude: ['example-connectors/private*'] }, deny_path_terms: ['auth', 'token'] }));
    const connectorsEnv = { ...env1, DOT_ACP_REPO_CONFIG: connectorsCfg };
    assert.match(buildIneligible('example-connectors/private-repo', ['a'], connectorsEnv), /excluded/);
    assert.equal(buildIneligible('example-connectors/example-repo', ['src/auth/client.py'], connectorsEnv), null);
    assert.match(buildIneligible('example-connectors/sample-data', ['a'], { ...env1, DOT_ACP_BUILD_OWNERS: 'example-owner,example-partner' }), /outside the configured owner allowlist/);
    assert.equal(buildIneligible('example-owner/x', ['a', 'b', 'c', 'd', 'e', 'f'], env1), null);
    assert.equal(buildIneligible('example-owner/x', ['src/auth/a.py'], env1), null);
    assert.match(buildIneligible('example-org/secrets', ['a'], { ...env1, DOT_ACP_BUILD_OWNERS: 'example-org' }), /excluded/);
    assert.match(buildIneligible('example-owner/x', ['a'], { ...env1, DOT_ACP_REPO_CONFIG: join(workDirs, 'missing.json') }), /unreadable/);
  }

  {
    const stubDir = join(workDirs, 'prose-check'), stub = join(stubDir, 'prose-check');
    await mkdir(stubDir);
    const capture = join(stubDir, 'input.txt');
    await writeFile(stub, '#!/bin/sh\ncat > ' + JSON.stringify(capture) + '\nprintf \'{"findings":[],"notes":[]}\\n\'\n', { mode: 0o755 });
    const fixturePatch = 'diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1 +1,2 @@\n-old prose\n+new prose\ndiff --git a/src/client.py b/src/client.py\n--- a/src/client.py\n+++ b/src/client.py\n@@ -1 +1,3 @@\n-old = 1\n+# explain the result\n+result = 3\n';
    const connectorRow = { ...evRow, assignment: { inputs: [{ github_repo: 'example-connectors/example-repo', base_sha: 'a'.repeat(40) }] } };
    assert.equal(await runBuildProseCheck('example-connectors/example-repo', fixturePatch, { DALAN_ACP_PROSE_CHECK: stub }), null, 'the prose check does not apply without an owner allowlist');
    assert.deepEqual(await runBuildProseCheck('example-connectors/example-repo', fixturePatch, { DALAN_ACP_PROSE_CHECK_OWNERS: 'example-connectors' }), { status: 'ERROR', detail: 'prose check command not configured' });
    const proseCheckEnv = { ...process.env, DALAN_ACP_PROSE_CHECK_OWNERS: 'example-connectors', DALAN_ACP_PROSE_CHECK: stub, CAPTURE: capture };
    const pass = await runBuildProseCheck('example-connectors/example-repo', fixturePatch, proseCheckEnv, { refusal: () => null });
    assert.match(buildResultText(connectorRow, 'DONE', Buffer.from(fixturePatch), pass), /worker checks: default completed exit 0[\s\S]*prose check: PASS; no findings/);
    const checked = await readFile(capture, 'utf8');
    assert.match(checked, /README\.md: new prose[\s\S]*src\/client\.py: # explain the result/);
    assert.doesNotMatch(checked, /old prose|result = 3/);
    await writeFile(stub, '#!/bin/sh\ncat >/dev/null\nprintf \'{"findings":[{"severity":"high","rule":"generic","message":"vague prose"}],"notes":[]}\\n\'\nexit 1\n', { mode: 0o755 });
    const fail = await runBuildProseCheck('example-connectors/example-repo', fixturePatch, { ...proseCheckEnv, DALAN_ACP_PROSE_CHECK: stub }, { refusal: () => null });
    const failedText = buildResultText(connectorRow, 'DONE', Buffer.from(fixturePatch), fail);
    assert.match(failedText, /prose check: FAIL \(exit 1\); top findings: high generic: vague prose/);
    assert.match(failedText, /patch: \d+ bytes/, 'a prose check failure keeps the patch in the result');
    const unavailable = await runBuildProseCheck('example-connectors/example-repo', fixturePatch, { ...proseCheckEnv, DALAN_ACP_PROSE_CHECK: join(stubDir, 'missing') }, { refusal: () => null });
    assert.match(buildResultText(connectorRow, 'DONE', Buffer.from(fixturePatch), unavailable), /prose check: ERROR \(command not found\)/);
  }

  // ---- bridge up
  await mkdir(join(home, '.config', 'dot-bridge'), { recursive: true }); await mkdir(join(home, 'bin'), { recursive: true });
  await writeFile(join(home, '.config', 'dot-bridge', 'limits.json'), JSON.stringify({ main_thread_ids: [threadId] }), { mode: 0o600 });
  // ACP builds in this fixture return patches without host checks. The legacy
  // host default now refuses implementation jobs while the executor is disabled.
  await writeFile(join(home, '.config', 'dot-bridge', 'workers.json'), JSON.stringify({ default_execution: 'none', workers: {
    dot: { connections: [{ issuer: 'https://fixture.invalid', subject: 'fixture', client_id: 'fixture' }], unmediated_effects: false, repos:['acme/widget','example-connectors/example-repo','acme/packer'] },
    lark: { connections: [{ issuer: 'https://fixture.invalid', subject: 'other-fixture', client_id: 'other-fixture' }], unmediated_effects: false, repos:['acme/packer'] },
  } }), { mode: 0o600 });
  await writeFile(join(home, 'bin', 't3code'), `#!/usr/bin/env node
const args=process.argv.slice(2);
if(args.includes('inspect')) console.log(JSON.stringify({ok:true,data:{runtime:{environmentId:'fake-environment'},thread:{id:'${threadId}',status:'active'}}}));
else if(args.includes('send')) { process.stdin.on('data',()=>{}); process.stdin.on('end',()=>console.log(JSON.stringify({ok:true,data:{}}))); }
else console.log(JSON.stringify({ok:true,data:{}}));
`, { mode: 0o755 });
  async function startFixtureBridge() {
    let output='', stderr='', startupError;
    port=null;
    const child=spawn(process.execPath,['src/server.mjs'],{cwd:repo,env,stdio:['ignore','pipe','pipe']});
    service=child;
    let closed;
    serviceClosed=new Promise(resolve=>child.once('close',(code,signal)=>{
      closed={code,signal};
      resolve(closed);
    }));
    child.once('error',error=>{startupError=error;});
    child.stdout.on('data',b=>{output=(output+String(b)).slice(-4096);port=portFromListeningBanner(output)??port;});
    child.stderr.on('data',b=>{stderr=(stderr+String(b)).slice(-4096);process.stderr.write(b);});
    await waitFor(()=>{
      if(startupError||closed) {
        const reason=startupError?.message??(closed.signal?`signal ${closed.signal}`:`exit ${closed.code}`);
        throw new Error(`ACP fixture bridge did not start (${reason})${stderr ? `:\n${stderr.trim()}` : ''}`);
      }
      return port!==null && port!==undefined;
    },'bridge to publish its listening banner');
  }
  process.once('exit', () => service?.kill('SIGTERM'));
  await startFixtureBridge();
  const bridgeSecret = (await readFile(join(home, '.config', 'dot-bridge', 'env'), 'utf8')).match(/BRIDGE_PATH_SECRET=(.+)/)[1];
  const rpc = async (name, args) => { const r = await fetch(`http://127.0.0.1:${port}/${bridgeSecret}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method: 'tools/call', params: { name, arguments: args } }) }); const b = await r.json(); if(b.error) throw new Error(b.error.message); return JSON.parse(b.result.content[0].text); };
  const db = () => new DatabaseSync(join(home, '.local/share/dot-bridge/bridge.db'), { readOnly: true });
  const rows = like => { const d = db(); try { return d.prepare('SELECT request_id,status,payload FROM assignments WHERE request_id LIKE ? ORDER BY request_id').all(like); } finally { d.close(); } };
  const lifecycle = rid => { const d = db(); try { return d.prepare("SELECT type FROM lifecycle_events WHERE request_id=? AND type='consumed'").all(rid); } finally { d.close(); } };
  const status = rid => rows(rid)[0]?.status;
  const stored = rid => { const d = db(); try { return d.prepare('SELECT a.consumer,j.subagent_id FROM assignments a LEFT JOIN continuing_subagent_jobs j USING(request_id) WHERE a.request_id=?').get(rid); } finally { d.close(); } };
  const receipts = rid => { const d = db(); try { return d.prepare('SELECT consumer,path FROM consumption_receipts WHERE request_id=?').all(rid).map(r => ({ ...r })); } finally { d.close(); } };
  // The consumer an ACP job names is one this waiting caller satisfies once reachability is enforced (v3 Amendment 5).
  const assertWaitingReachable = rid => { const { consumer, subagent_id } = stored(rid);
    assert.equal(assertConsumerReachable(consumer, { callerWaiting: true, subagentId: subagent_id ?? undefined, enforced: true }), consumer); return consumer; };
  const claim = async rid => (await rpc('claim', { request_id: rid, claimant: 'fake-worker' })).claim_id;
  const finish = async (rid, claim_id, result) => rpc('finish', { request_id: rid, claim_id, outcome: 'completed', summary: 'done', result });
  const operator = (...a) => spawnSync(process.execPath, ['bin/dot-worker.mjs', ...a], { cwd: repo, env, encoding: 'utf8' });
  const noGit = join(workDirs, 'plain'); await mkdir(noGit);
  const runEvidence={runs:[
    {command:'node --test fixture.mjs',exit_code:0,output_tail:'one passed'},
    {command:'node --test failing-fixture.mjs',exit_code:3,output_tail:'one failed'},
  ],run_limit:'No network needed'};

  // Advance directly to the cutoff, with no maintenance tick in between.
  {
    let now=Date.now();
    const store=new Store(':memory:',{now:()=>now});
    try {
      const id='dec_finish_at_cutoff';
      const payload={schema_version:1,request_id:id,brief:'Fixture',inputs:[],expected_output:'fixture',execution_scope:'read-only'};
      store.submit(payload,{mode:'none'},null,'owner');
      const {claim_id}=store.claim(id,'fixture');
      const {not_before}=store.armFacadeWithdrawal(id,'fixture-withdrawal');
      now=not_before;
      assert.throws(()=>store.finish(id,claim_id,'completed','Late','Late fixture output'),/assignment_cancelled/);
      assert.equal(store.get(id).report,null);

      const slow='dec_finish_crosses_cutoff';
      store.submit({...payload,request_id:slow},{mode:'none'},null,'owner');
      const holder=store.claim(slow,'fixture');
      const cutoff=store.armFacadeWithdrawal(slow,'slow-fixture-withdrawal').not_before;
      now=cutoff-1;
      let cleaned=false;
      const capture=onRollback=>{
        store.recordWorkerRuns(slow,holder.claim_id,runEvidence);
        onRollback(()=>{cleaned=true;});
        now=cutoff;
        return null;
      };
      assert.throws(()=>store.finish(slow,holder.claim_id,'completed','Late','Late captured output',
        'local-principal',null,'dot',null,capture),/assignment_cancelled/);
      assert.equal(cleaned,true,'the report capture is discarded');
      const cancelled=store.get(slow);
      assert.equal(cancelled.report,null);
      assert.equal(cancelled.late_evidence?.full_sha256,sha256('LateLate captured output'));
      assert.deepEqual(cancelled.worker_runs,[]);
      assert.equal(cancelled.worker_run_limit,null);
    } finally { store.db.close(); }
  }

  // ---- 1. initialize, free session/new, result round trip, heartbeat, stdout hygiene
  let a = adapter();
  const init = await a.init();
  assert.equal(init.protocolVersion, 1); assert.equal(init.agentCapabilities.loadSession, true);
  const sess = await a.newSession(noGit);
  assert.equal(sess.configOptions[0].category, 'model'); assert.deepEqual(sess.configOptions[0].options.map(o => o.value), ['dot']);
  assert.equal(rows('%').length, 0, 'session/new must not touch the bridge');
  const stateFile = join(home, '.local/state/dot-bridge/acp', `${sess.sessionId}.json`);
  assert.ok(!existsSync(stateFile), 'an idle session leaves no state file');
  const secretFile = join(home, '.config/dot-bridge/acp-secret');
  const root1 = 'dec_roundtrip_1';
  let earlyPrompt;
  const p1 = a.prompt(sess.sessionId, `[dot-decision:${root1}]\nresearch the thing\n`).then(result=>{
    earlyPrompt=result;
    return result;
  });
  await waitFor(() => {
    if(status(root1)==='queued') return true;
    const parserFailure=a.errors[0];
    if(earlyPrompt||parserFailure) {
      const cause=earlyPrompt?.error
        ? `${earlyPrompt.error.code}: ${earlyPrompt.error.message}`
        : parserFailure??a.rawText('agent_message_chunk').slice(-600).trim()??'';
      throw new Error(`ACP first prompt ${root1} ended before its queue row: ${cause || earlyPrompt?.result?.stopReason || 'no refusal message'}`);
    }
    return false;
  }, `queued row for ${root1}`);
  assert.equal(statSync(secretFile).mode & 0o777, 0o600, 'secret mode');
  assert.equal(JSON.parse(rows(root1)[0].payload).brief, 'research the thing', 'the token line is not sent to the worker');
  await waitFor(() => existsSync(stateFile), 'round-trip state persisted');
  assert.equal(statSync(stateFile).mode & 0o777, 0o600, 'state file mode'); assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).pending.rid, root1);
  await waitFor(() => a.text('agent_thought_chunk').includes('worker queued'), 'queued heartbeat');
  const c1 = await claim(root1);
  await waitFor(() => a.text('agent_thought_chunk').includes('worker claimed'), 'claimed heartbeat');
  const firstReceipt = await rpc('finish',{request_id:root1,claim_id:c1,outcome:'completed',summary:'done',result:'THE RESULT OF 1',...runEvidence});
  const r1 = await p1;
  assert.equal(r1.result.stopReason, 'end_turn');
  assert.equal(a.text('agent_message_chunk'), [
    'THE RESULT OF 1',
    '',
    `Result receipt: ${firstReceipt.receipt_id}`,
    'worker runs (worker_reported, not checked by the bridge): node --test fixture.mjs exit 0; node --test failing-fixture.mjs exit 3',
    '  output 1 (quoted worker data): "one passed"',
    '  output 2 (quoted worker data): "one failed"',
    'worker run limit (worker_reported): No network needed',
  ].join('\n'));
  assert.match(a.rawText('agent_message_chunk'), /\n\ndecide: dalan decide dec_roundtrip_1 accepted\|applied\|useful_no_change\|useful_negative\|not_useful$/, 'a plain result ends with the decide line');
  assert.equal(JSON.parse(readFileSync(stateFile,'utf8')).completed[0].work_id,root1,'terminal identity is retained');
  assert.deepEqual(lifecycle(root1), [], 'the adapter did not consume its delivered assignment');
  const consumer1 = assertWaitingReachable(root1);
  assert.equal(consumer1, `subagent:${stored(root1).subagent_id}`, 'continuing work is taken in under its continuing handle');
  assert.deepEqual(receipts(root1), [{ consumer: consumer1, path: 'recover' }], 'the read that produced the turn text took the result in once');
  const acpOwner = ownerToken(readOrCreateSecret(secretFile), root1);
  const peek = await adminRequest(socket, `/get?id=${encodeURIComponent(root1)}&peek=1`, { token: acpOwner });
  assert.deepEqual(peek.worker_runs.map(({command,exit_code,output_tail})=>({command,exit_code,output_tail})),runEvidence.runs);
  assert.equal(peek.worker_run_limit,runEvidence.run_limit);
  assert.equal(peek.report.receipt_id,firstReceipt.receipt_id);
  assert.deepEqual(lifecycle(root1), [], 'peek reads do not record consumption');
  const normal = await adminRequest(socket, `/get?id=${encodeURIComponent(root1)}`, { token: acpOwner });
  // The adapter's receipt accepted this read-only result by policy. Peek and normal reads both show that decision as accepted_by_policy.
  assert.equal(peek.decision.decision, 'accepted_by_policy');
  assert.equal(normal.decision.decision, 'accepted_by_policy');
  assert.deepEqual(normal, peek, 'normal and peek reads return the same assignment data');
  assert.equal(lifecycle(root1).length, 1, 'a normal owner read still records consumption');
  assert.deepEqual(a.errors, []);
  console.log('PASS round trip without adapter consumption, peek and normal reads, free session/new, 0600 state and secret, token line stripped, heartbeats, clean stdout');

  for (const unsupported of [true, false]) {
    const rid = unsupported ? 'dec_question_unsupported' : 'dec_question_retry';
    const question_id = 'format';
    const client = adapter();
    await client.init();
    const { sessionId } = await client.newSession(noGit);
    const prompt = client.prompt(sessionId, '[dot-decision:' + rid + ']\nClarify the format');
    await waitFor(() => status(rid) === 'queued', 'request for the worker');
    const grant = { request_id: rid, claim_id: await claim(rid) };
    assert.equal((await rpc('ask_question', { ...grant, question_id, text: 'Which format?' })).question_id, question_id);

    const questions = () => client.requests.filter(request => request.method === 'elicitation/create');
    const reject = (index, code, message) => client.child.stdin.write(JSON.stringify({
      jsonrpc: '2.0', id: questions()[index].id, error: { code, message },
    }) + '\n');
    const messages = () => client.rawText('agent_message_chunk');
    const hints = () => client.updates.filter(update =>
      update.content?.text.includes('To answer it:') && update.content.text.includes(rid));
    const rounds = () => client.updates.filter(update => update.sessionUpdate === 'agent_thought_chunk' &&
      update.content.text.startsWith('worker claimed,')).length;
    const token = ownerToken(readOrCreateSecret(secretFile), rid);
    const storedQuestion = async () => (await adminRequest(socket, '/questions?id=' + rid, { token })).questions[0];

    await waitFor(() => questions().length === 1, 'first elicitation');
    const delivery = (await adminRequest(socket, '/get?id=' + rid + '&peek=1', { token })).delivery;
    assert.deepEqual(delivery.map(event => event.state), ['delivered'], 'the bridge consumed the original question notification');
    const before = rounds();
    reject(0, unsupported ? -32601 : -32603, unsupported ? 'Method not found' : 'Internal error');
    if (unsupported) {
      await waitFor(() => hints().length === 1, 'manual-answer hint');
      assert.match(hints()[0].content.text, /this client cannot ask question/);
      // The parked job takes no more progress from the asking run and leaves the claimed state, so later waits print no
      // round; let at least two follow-up waits (1 s heartbeat) time out.
      await sleep(2500);
      assert.equal(questions().length, 1, 'method not found permits only one attempt');
      assert.equal(hints().length, 1, 'show the manual-answer hint once');
      assert.equal((await storedQuestion()).answered_at, null);
      await adminRequest(socket, '/answer', { method: 'POST', token, payload: { id: rid, question_id, text: 'Markdown' } });
    } else {
      await waitFor(() => rounds() >= before + 2 || questions().length > 1, 'first retry or two later completed waits');
      assert.equal(questions().length, 2, 'retry the same open question on a later wait');
      assert.match(questions()[1].params.message, /Which format/);
      assert.equal(rounds(), before, 'the first retry precedes the first later wait heartbeat');
      reject(1, -32603, 'Internal error');
      // A question the client failed to show twice is asked no more: one retry only. The hint stays shown once.
      // The parked job is not claimed, so later waits print no round; let at least two of them (1 s heartbeat) time out.
      await sleep(2500);
      assert.equal(questions().length, 2, 'a second failed prompt is not retried again');
      assert.equal(hints().length, 1, 'the manual-answer hint is shown once');
      assert.equal((await storedQuestion()).answered_at, null, 'the question stays open for a manual answer');
      await adminRequest(socket, '/answer', { method: 'POST', token, payload: { id: rid, question_id, text: 'Markdown' } });
    }
    assert.equal((await storedQuestion()).answer, 'Markdown');
    // The question parked the job: the asking run is over (the fence proves it stopped), and a new run reads the answer
    // from its claim reply.
    const resumed = await rpc('claim', { request_id: rid, claimant: 'fake-worker' });
    assert.equal(resumed.parked_answer?.answer, 'Markdown');
    await rpc('consume_answer', { request_id: rid, claim_id: resumed.claim_id, question_id });
    await finish(rid, resumed.claim_id, 'FORMAT RESULT');
    assert.equal((await prompt).result?.stopReason, 'end_turn');
    console.log(unsupported
      ? 'PASS method-not-found keeps the question open and shows one manual-answer hint across later waits'
      : 'PASS a failed clarification is retried once on a later wait, then left for a manual answer');
  }

  // T3 wraps the brief in <t3_code_instructions> and <user_request>; the adapter unwraps it before reading the token line
  const wrapped = envelope('[dot-decision:dec_wrapped_1]\nwrapped brief');
  const sw = (await a.newSession(noGit)).sessionId, pw = a.promptBlocks(sw, [{ type: 'text', text: wrapped }, { type: 'text', text: runtimeBlock }]);
  await waitFor(() => status('dec_wrapped_1') === 'queued', 'wrapped prompt queued under its root token');
  assert.equal(JSON.parse(rows('dec_wrapped_1')[0].payload).brief, 'wrapped brief');
  await finish('dec_wrapped_1', await claim('dec_wrapped_1'), 'WRAPPED RESULT'); assert.equal((await pw).result.stopReason, 'end_turn');
  assert.equal(unwrapUserRequest(wrapped), '[dot-decision:dec_wrapped_1]\nwrapped brief'); assert.equal(unwrapUserRequest('plain'), 'plain');
  assert.equal(unwrapUserRequest('steer text\n<runtime_info>x</runtime_info>'), 'steer text\n<runtime_info>x</runtime_info>', 'user-authored tags are preserved');
  console.log('PASS T3 prompt wrapper is unwrapped before the token line is read');

  const literalBody = 'a quoted requester brief';
  const literalBrief = `<!-- dot-context v1 ${sha256(literalBody)} ${literalBody.length} -->\nquoted context\n<!-- dot-context end -->\n\n${literalBody}`;
  const literalPrompt = `[dot-decision:dec_literal_1]\n${literalBrief}`;
  const literalSession = (await a.newSession(noGit)).sessionId, literalTurn = a.prompt(literalSession, literalPrompt);
  await waitFor(() => status('dec_literal_1') === 'queued', 'literal marker submit');
  assert.equal(JSON.parse(rows('dec_literal_1')[0].payload).brief, literalBrief);
  await finish('dec_literal_1', await claim('dec_literal_1'), 'LITERAL RESULT');await literalTurn;
  const literalAttach = await a.prompt((await a.newSession(noGit)).sessionId, literalPrompt);
  assert.equal(literalAttach.result.stopReason, 'end_turn');assert.equal(rows('dec_literal%').length, 1);
  console.log('PASS requester text resembling context framing stays unchanged and re-attaches by its original brief hash');

  // ---- 2. explicitly withdraw queued work: the turn ends cancelled with the assignment already cancelled
  const root2 = 'dec_cancelq_1', s2 = (await a.newSession(noGit)).sessionId;
  const p2 = a.prompt(s2, `[dot-decision:${root2}]\ncancel me while queued`);
  await waitFor(() => status(root2) === 'queued', 'queued 2');
  a.cancel(s2, {dalanControl:{intent:'withdraw_work',scope:`job:${root2}`}});
  // Event order, not elapsed time: read the row in the same tick the answer arrives, so the withdrawal must have
  // settled before the turn answered.
  const answered2 = await p2, statusAtAnswer2 = status(root2);
  assert.equal(answered2.result.stopReason, 'cancelled'); assert.equal(statusAtAnswer2, 'cancelled');
  console.log('PASS explicit withdrawal while queued cancels the assignment and ends the turn cancelled');

  // ---- 3. cancel while claimed revokes authority and reports compute separately
  const root3 = 'dec_cancelc_1', s3 = (await a.newSession(noGit)).sessionId;
  const p3 = a.prompt(s3, `[dot-decision:${root3}]\nlong job`);
  await waitFor(() => status(root3) === 'queued', 'queued 3');
  await claim(root3);
  a.cancel(s3, {dalanControl:{intent:'withdraw_work',scope:`job:${root3}`}});
  assert.equal((await p3).result.stopReason, 'cancelled');
  assert.equal(status(root3), 'cancelled', 'claimed authority is revoked');
  assert.match(a.rawText('agent_message_chunk'), /worker_state: stop_requested; work_id: dec_cancelc_1/);
  console.log('PASS cancel while claimed revokes authority and reports stop_requested');

  // ---- 4. kill the adapter mid-wait; a new process and a new session with the same brief re-attach: one assignment, one result
  const root4 = 'dec_restart_1', brief4 = `[dot-decision:${root4}]\nsurvive a restart`;
  const s4 = (await a.newSession(noGit)).sessionId;
  a.prompt(s4, brief4);
  await waitFor(() => status(root4) === 'queued', 'queued 4');
  a.kill('SIGKILL'); await a.exited;
  const c4 = await claim(root4);
  const b = adapter(); await b.init();
  const sB = (await b.newSession(noGit)).sessionId; // a relaunched T3 child is a new session
  const p4 = b.prompt(sB, brief4);
  await waitFor(() => b.rawText('agent_message_chunk').includes(`re-attached`) || b.rawText('agent_message_chunk').includes(`Work ${root4}`), 'attach 4');
  const original4 = await rpc('finish',{request_id:root4,claim_id:c4,outcome:'failed',summary:'fixture failed',result:'RESULT OF 4',...runEvidence});
  assert.equal((await p4).result.stopReason, 'end_turn');
  assert.match(b.text('agent_message_chunk'), /^\[worker outcome: failed\]/m);
  assert.ok(b.text('agent_message_chunk').includes(`Result receipt: ${original4.receipt_id}`));
  assert.ok(b.text('agent_message_chunk').includes('output 2 (quoted worker data): "one failed"'));
  assert.equal(rows(`${root4}%`).length, 1, 'exactly one assignment');
  // same session after a restart: session/load restores the pending assignment and T3's continuation prompt re-attaches without a note
  const root4b = 'dec_restart_2', s4b = (await b.newSession(noGit)).sessionId;
  b.prompt(s4b, `[dot-decision:${root4b}]\nsecond restart case`);
  await waitFor(() => status(root4b) === 'queued', 'queued 4b');
  const c4b = await claim(root4b);
  await waitFor(() => JSON.parse(require_state(s4b)).pending?.rid === root4b, 'pending persisted');
  b.kill('SIGKILL'); await b.exited;
  const c = adapter(); await c.init();
  assert.ok(!(await c.loadSession(s4b, noGit)).error);
  const p4c = c.prompt(s4b, 'Continue where you left off.');
  await waitFor(() => c.rawText('agent_message_chunk').includes(`Work ${root4b}: re-attached`), 'load re-attach');
  await finish(root4b, c4b, 'RESULT OF 4b');
  assert.equal((await p4c).result.stopReason, 'end_turn'); assert.equal(c.text('agent_message_chunk'), 'RESULT OF 4b');
  assert.equal(rows(`${root4b}%`).length, 1);
  // A loaded session can replay its completed result using the exact continuation prompt.
  c.kill('SIGKILL'); await c.exited;
  // The same continuation with its whitespace reflowed still replays and adds no work.
  const reflowed = adapter(); await reflowed.init();
  assert.ok(!(await reflowed.loadSession(s4b, noGit)).error);
  assert.equal((await reflowed.prompt(s4b, 'Continue  where you\nleft off.')).result.stopReason, 'end_turn');
  assert.equal(reflowed.text('agent_message_chunk'), 'RESULT OF 4b');
  assert.equal(rows(`${root4b}%`).length, 1, 'reflowed continuation never adds work');
  reflowed.kill('SIGKILL'); await reflowed.exited;
  const settled = adapter(); await settled.init();
  assert.ok(!(await settled.loadSession(s4b, noGit)).error);
  assert.equal((await settled.prompt(s4b, 'Continue where you left off.')).result.stopReason, 'end_turn');
  assert.equal(settled.text('agent_message_chunk'), 'RESULT OF 4b');
  assert.equal(rows(`${root4b}%`).length, 1, 'terminal continuation never adds work');

  // The old ID inside a normal follow-up is context, not a request to replay.
  const followBrief = `Review the next step after ${root4b}.`;
  // A native session salts its request roots with its own handle, so find the new work by its brief, not by a computed ID.
  const followRow = () => rows('acp-%').find(row => JSON.parse(row.payload).brief === followBrief);
  const follow = settled.prompt(s4b, followBrief);
  await Promise.race([
    waitFor(() => followRow()?.status === 'queued', 'new follow-up queued'),
    follow.then(() => assert.fail('ordinary follow-up ended before new work was queued')),
  ]);
  const followId = followRow().request_id;
  assert.notEqual(followId, root4b, 'the old ID inside the brief did not replay the old work');
  await finish(followId, await claim(followId), 'NEW FOLLOW-UP RESULT');
  assert.equal((await follow).result.stopReason, 'end_turn');
  assert.match(settled.rawText('agent_message_chunk'), /NEW FOLLOW-UP RESULT/);

  function require_state(id) { return readFileSync(join(home, '.local/state/dot-bridge/acp', `${id}.json`)); }
  console.log('PASS kill mid-wait then restart: same brief re-attaches (new session and session/load), one assignment, one result');

  // ---- 5. same token, different brief: refused, never attached
  const root5 = 'dec_conflict_1';
  const c5 = adapter(); await c5.init();
  const s5 = (await c5.newSession(noGit)).sessionId;
  c5.prompt(s5, `[dot-decision:${root5}]\nbrief A`);
  await waitFor(() => status(root5) === 'queued', 'queued 5');
  const d = adapter(); await d.init();
  const r5 = await d.prompt((await d.newSession(noGit)).sessionId, `[dot-decision:${root5}]\nbrief B`);
  assert.equal(r5.error.code, -32000); assert.match(r5.error.message, /different brief/);
  assert.equal(rows(`${root5}%`).length, 1);
  // same brief, a longer queue age than the stored valid_until, still attaches to the stored row (valid_until is read from the payload)
  const e = adapter({ DOT_ACP_VALID_MINUTES: '5' }); await e.init();
  const pe = e.prompt((await e.newSession(noGit)).sessionId, `[dot-decision:${root5}]\nbrief A`);
  await waitFor(() => e.rawText('agent_message_chunk').includes(`Work ${root5}`), 'attach despite a different valid_until');
  assert.equal(rows(`${root5}%`).length, 1);
  const tok5 = ownerToken(readOrCreateSecret(secretFile), root5);
  await adminRequest(socket, '/cancel', { method: 'POST', payload: { id: root5 }, token: tok5 });
  console.log('PASS a different brief under one token is refused; the same brief attaches even with a different valid_until');

  // ---- 6. cancelled row -> relaunch submits `<root>_r2`; expired row while waiting -> resubmits `_r2`
  const s6 = (await e.newSession(noGit)).sessionId;
  const p6 = e.prompt(s6, `[dot-decision:${root5}]\nbrief A`); // row root5 is cancelled
  await waitFor(() => status(`${root5}_r2`) === 'queued', 'r2 submitted');
  assert.equal(rows(`${root5}%`).length, 2);
  const tok6 = ownerToken(readOrCreateSecret(secretFile), `${root5}_r2`);
  await adminRequest(socket, '/cancel', { method: 'POST', payload: { id: `${root5}_r2` }, token: tok6 });
  assert.equal((await p6).error?.code, -32000); // cancelled by someone else: the child ends as an error
  const f = adapter({ DOT_ACP_VALID_MINUTES: '0.02' }); await f.init(); // 1.2 s of validity
  const root6 = 'dec_expire_1';
  const pf = f.prompt((await f.newSession(noGit)).sessionId, `[dot-decision:${root6}]\nexpire me`);
  await waitFor(() => status(`${root6}_r2`) === 'queued', 'expired then resubmitted as r2', 15000);
  assert.equal(status(root6), 'cancelled');
  const c6 = await claim(`${root6}_r2`); await finish(`${root6}_r2`, c6, 'RESULT OF 6');
  assert.equal((await pf).result.stopReason, 'end_turn'); assert.equal(f.text('agent_message_chunk'), 'RESULT OF 6');
  console.log('PASS cancelled and expired rows are never attached: a new `<root>_r<n>` assignment runs');

  // ---- 7. legacy text blocker keeps the child held until the actual result
  const root7 = 'dec_blocker_1', g = adapter(); await g.init();
  const pg = g.prompt((await g.newSession(noGit)).sessionId, `[dot-decision:${root7}]\nneeds an answer`);
  await waitFor(() => status(root7) === 'queued', 'queued 7');
  const c7 = await claim(root7);
  await rpc('progress', { request_id: root7, claim_id: c7, note: 'QUESTION: which format?', blocker: true });
  await waitFor(()=>g.rawText('agent_message_chunk').includes('child turn held'),'held blocker');
  await finish(root7, c7, 'BLOCKER TEST COMPLETE');
  assert.equal((await pg).result.stopReason,'end_turn');
  assert.match(g.rawText('agent_message_chunk'),/BLOCKER TEST COMPLETE/);
  console.log('PASS legacy QUESTION blocker holds the turn until result');

  // ---- 8. eligibility: pause and queue cap; repository context and text-only fallback
  const h = adapter({ DOT_ACP_INFLIGHT_CAP: '1' }); await h.init();
  const sh = (await h.newSession(noGit)).sessionId;
  const before8 = rows('%').length;
  assert.equal(operator('pause', '--reason', 'e2e').status, 0);
  const paused = await h.prompt(sh, '[dot-decision:dec_paused_1]\nwhile paused');
  assert.equal(paused.error.code, -32000); assert.match(paused.error.message, /worker refused: worker paused: e2e/);
  assert.equal(operator('resume').status, 0);
  assert.equal(rows('%').length, before8, 'a refusal submits nothing');
  const filler = adapter(); await filler.init();
  filler.prompt((await filler.newSession(noGit)).sessionId, '[dot-decision:dec_fill_1]\nfills the queue');
  await waitFor(() => status('dec_fill_1') === 'queued', 'queue filler');
  const full = await h.prompt(sh, '[dot-decision:dec_full_1]\nwhen the queue is full');
  assert.match(full.error.message, /queue is full/);
  // The real admin route must enforce admission even if its caller omitted the adapter's status precheck.
  await assert.rejects(adminRequest(socket, '/submit', { method: 'POST', payload: {
    worker:'dot', delivery: 'none', owner_token: ownerToken(readOrCreateSecret(secretFile), 'dec_atomic_cap'), max_queued: 1,
    assignment: buildAssignment({ requestId: 'dec_atomic_cap', brief: 'atomic HTTP admission', inputs: [], validUntil: new Date(Date.now() + 60000).toISOString() }),
  } }), /queue is full/);
  assert.equal(rows('dec_atomic_cap').length, 0, 'rejected admission inserts no row');
  console.log('PASS refusals on pause and a full queue end the turn with an error and submit nothing; admin admission enforces the cap');
  // drain queued rows so later cases start clean
  for (const r of rows('%').filter(r => r.status === 'queued')) { const t = ownerToken(readOrCreateSecret(secretFile), r.request_id); await adminRequest(socket, '/cancel', { method: 'POST', payload: { id: r.request_id }, token: t }); }

  const git = (cwd, ...args) => { const r = runFixtureGit(['-c', 'user.email=t@t', '-c', 'user.name=t', '-C', cwd, ...args], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout; };
  const bare = join(workDirs, 'origin.git'), work = join(workDirs, 'work');
  runFixtureGit(['init', '-q', '--bare', bare]); runFixtureGit(['init', '-q', '-b', 'main', work]);
  await writeFile(join(work, 'a.txt'), 'one\n'); git(work, 'add', '.'); git(work, 'commit', '-qm', 'one');
  git(work, 'remote', 'add', 'origin', bare); git(work, 'push', '-q', '-u', 'origin', 'main');
  // Start the same real adapter used by the packing assertions below. The
  // caller's value points to a nonexistent path confined to this fixture.
  let ig;
  const launchGitDir = process.env.GIT_DIR;
  try {
    process.env.GIT_DIR = join(workDirs, 'caller-no-repository.git');
    ig = adapter();
  } finally {
    if (launchGitDir === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = launchGitDir;
  }
  await ig.init();
  const sg = (await ig.newSession(work)).sessionId;
  await writeFile(join(work, 'a.txt'), 'dirty\n');
  const pd = ig.prompt(sg, '[dot-decision:dec_dirty_1]\nreview my local edit');
  await waitFor(() => status('dec_dirty_1') === 'queued', 'dirty submit');
  const dirtyRow = JSON.parse(rows('dec_dirty_1')[0].payload);
  assert.deepEqual(dirtyRow.inputs, []); assert.ok(dirtyRow.brief.startsWith(NO_REPO_NOTE), 'dirty worktree goes text-only with the no-repository note');
  // while it is queued, the same brief from another session re-attaches although the stored brief carries the note
  const sg2 = (await ig.newSession(work)).sessionId;
  const reDirty = ig.prompt(sg2, '[dot-decision:dec_dirty_1]\nreview my local edit');
  const dirtyState = join(home, '.local/state/dot-bridge/acp', `${sg2}.json`);
  await waitFor(() => existsSync(dirtyState), 'second session recorded its attached work');
  assert.equal(JSON.parse(await readFile(dirtyState, 'utf8')).pending.rid, 'dec_dirty_1');
  assert.equal(rows('dec_dirty%').length, 1, 're-attach, not a second submit');
  ig.cancel(sg2, {dalanControl:{intent:'withdraw_work',scope:'job:dec_dirty_1'}});
  ig.cancel(sg, {dalanControl:{intent:'withdraw_work',scope:'job:dec_dirty_1'}});
  await reDirty; assert.equal((await pd).result.stopReason, 'cancelled');
  git(work, 'commit', '-qam', 'two'); // committed but not pushed
  const pu = ig.prompt(sg, '[dot-decision:dec_unpushed_1]\nreview my local commit');
  await waitFor(() => status('dec_unpushed_1') === 'queued', 'unpushed submit');
  assert.ok(JSON.parse(rows('dec_unpushed_1')[0].payload).brief.startsWith(NO_REPO_NOTE), 'unpushed HEAD goes text-only with the note');
  ig.cancel(sg, {dalanControl:{intent:'withdraw_work',scope:'job:dec_unpushed_1'}}); await pu;
  git(work, 'push', '-q'); // clean and pushed; a non-GitHub origin has no repo input, so the brief goes text-only
  const pc = ig.prompt(sg, '[dot-decision:dec_clean_1]\nreview the pushed commit');
  await waitFor(() => status('dec_clean_1') === 'queued', 'clean repo submit');
  assert.deepEqual(JSON.parse(rows('dec_clean_1')[0].payload).inputs, []);
  ig.cancel(sg, {dalanControl:{intent:'withdraw_work',scope:'job:dec_clean_1'}}); assert.equal((await pc).result.stopReason, 'cancelled');
  console.log('PASS dirty and unpushed worktrees go text-only with a no-repository note and still re-attach; a clean pushed one submits');

  // GitHub identification in the adapter, with only the bridge clone transport redirected to the local bare fixture.
  await writeFile(join(work, '.env.base'), 'SENSITIVE_BASE_FILE\n');
  git(work, 'add', '.env.base'); git(work, 'commit', '-qm', 'sensitive base file'); git(work, 'push', '-q');
  const pushedBase = git(work, 'rev-parse', 'HEAD').trim();
  git(work, 'remote', 'set-url', 'origin', 'https://github.com/acme/packer.git');
  await writeFile(join(work, 'a.txt'), 'packed local state\n');
  await writeFile(join(work, 'new.txt'), 'packed untracked state\n');
  const packedBrief = '[dot-decision:dec_packed_1]\nreview the packed edits';
  const packedTurn = ig.prompt(sg, packedBrief);
  await waitFor(() => status('dec_packed_1') === 'queued', 'packed submit');
  const packedRow = JSON.parse(rows('dec_packed_1')[0].payload);
  assert.deepEqual(packedRow.inputs, [{ github_repo: 'acme/packer', base_sha: pushedBase, head_sha: pushedBase }], 'the launched adapter resolves its own checkout under inherited GIT_DIR');
  assert.match(packedRow.brief, /```diff\n/); assert.match(packedRow.brief, /\+packed local state/); assert.match(packedRow.brief, /\+packed untracked state/);
  assert.match(packedRow.brief, /Bridge scope note: 1 sensitive file/);
  // the narrowed scope also gets the allow-list; re-attach strips both bridge suffixes
  assert.match(packedRow.brief, /Read allow-list \(scope_paths/);
  assert.equal(withoutNote(packedRow.brief), 'review the packed edits');
  // A new session re-attaches to the admitted row despite changed local context and the bridge-added scope note.
  await writeFile(join(work, 'a.txt'), 'different local state on re-attach\n');
  const packedRestart = adapter(); await packedRestart.init();
  const packedSession = (await packedRestart.newSession(work)).sessionId;
  const rePacked = packedRestart.prompt(packedSession, packedBrief);
  await waitFor(() => existsSync(join(home, '.local/state/dot-bridge/acp', `${packedSession}.json`)), 'packed attach state');
  assert.equal(rows('dec_packed%').length, 1);
  await finish('dec_packed_1', await claim('dec_packed_1'), 'PACKED RESULT');
  assert.equal((await packedTurn).result.stopReason, 'end_turn'); assert.equal((await rePacked).result.stopReason, 'end_turn');
  assert.equal(packedRestart.text('agent_message_chunk'), 'PACKED RESULT');
  const forgedPacked = await packedRestart.prompt((await packedRestart.newSession(work)).sessionId, `[dot-decision:dec_packed_1]\n${packedRow.brief}`);
  assert.match(forgedPacked.error.message, /different brief/, 'packed presentation cannot stand in for requester identity');
  console.log('PASS dirty GitHub checkout packs pushed base plus text diff through real bridge admission; same brief re-attaches after scope narrowing');

  await writeFile(join(work, 'huge.txt'), 'x'.repeat(20000));
  const oversizeSession = (await ig.newSession(work)).sessionId;
  const oversizeTurn = ig.prompt(oversizeSession, '[dot-decision:dec_oversize_1]\nreview a large local edit');
  await waitFor(() => status('dec_oversize_1') === 'queued', 'oversize fallback submit');
  const oversizeRow = JSON.parse(rows('dec_oversize_1')[0].payload);
  assert.deepEqual(oversizeRow.inputs, []); assert.ok(oversizeRow.brief.startsWith(NO_REPO_NOTE));
  assert.match(oversizeRow.brief, /changed: huge.txt/); assert.equal(withoutNote(oversizeRow.brief), 'review a large local edit');
  ig.cancel(oversizeSession); assert.equal((await oversizeTurn).result.stopReason, 'cancelled');
  console.log('PASS oversize GitHub diff takes the text-only fallback with changed filenames through real adapter submission');

  // ---- 8a. [dot-build]: refused on a dirty checkout; on a clean pushed one it submits implementation scope, task_kind build,
  // returns the build evidence and verdict commands, and the CLI can record the verdict with the ACP-derived owner token
  await writeFile(join(home, '.config', 'dot-bridge', 'producer.json'), JSON.stringify({ repo_selection: { exclude: [] }, deny_path_terms: ['auth'] }));
  const bs = (await ig.newSession(work)).sessionId;
  const dirtyBuild = await ig.prompt(bs, '[dot-decision:dec_build_dirty]\n[dot-build] a.txt\nfix a.txt');
  assert.match(dirtyBuild.error?.message ?? '', /needs a clean checkout; commit your changes first/, JSON.stringify(dirtyBuild));
  assert.equal(rows('dec_build_dirty%').length, 0, 'a refused build submits nothing');
  git(work, 'checkout', '-q', '--', '.'); git(work, 'clean', '-fdq');
  await mkdir(join(work, 'sub'), { recursive: true }); await writeFile(join(work, 'sub', 'x.txt'), 'x\n');
  git(work, 'add', 'sub'); git(work, 'commit', '-qm', 'sub dir'); git(work, 'remote', 'set-url', 'origin', bare); git(work, 'push', '-q'); git(work, 'remote', 'set-url', 'origin', 'https://github.com/acme/packer.git');
  const buildBase = git(work, 'rev-parse', 'HEAD').trim();
  const dirBuild = ig.prompt(bs, '[dot-decision:dec_build_dir]\n[dot-build] sub/\nUpdate the feature in sub.');
  await Promise.race([waitFor(() => status('dec_build_dir') === 'queued', 'directory build submit'), dirBuild.then(r => { if (r.error) throw new Error(JSON.stringify(r.error)); })]);
  assert.deepEqual(JSON.parse(rows('dec_build_dir')[0].payload).scope_paths, ['.']);
  await finish('dec_build_dir', await claim('dec_build_dir'), 'DIRECTORY BUILD RESULT');
  assert.equal((await dirBuild).result.stopReason, 'end_turn');
  const buildBrief = '[dot-build] a.txt a_note.txt\nIn a.txt, change one to uno, and write a_note.txt. Check: default.';
  const bt = ig.prompt(bs, `[dot-decision:dec_build_1]\n${buildBrief}`);
  await Promise.race([waitFor(() => status('dec_build_1') === 'queued', 'build submit'), bt.then(r => { if (r.error) throw new Error(JSON.stringify(r.error)); })]);
  const buildRow = JSON.parse(rows('dec_build_1')[0].payload);
  assert.equal(buildRow.execution_scope, 'implementation'); assert.ok(buildRow.brief.startsWith(buildBrief)); assert.deepEqual(buildRow.scope_paths, ['.']); assert.equal(buildRow.output_paths, undefined);
  // M-509: the build carries the branch its editor session is on as its explicit target, frozen by the bridge at admission.
  assert.deepEqual(buildRow.inputs, [{ github_repo: 'acme/packer', base_sha: buildBase, head_sha: buildBase, base_ref: 'main' }]);
  { const d = db(); try { assert.equal(JSON.parse(d.prepare("SELECT fields FROM frozen_publication WHERE request_id='dec_build_1'").get().fields).base_ref, 'main'); } finally { d.close(); } }
  { const d = db(); try { assert.deepEqual({ ...d.prepare("SELECT task_kind,source FROM assignments WHERE request_id='dec_build_1'").get() }, { task_kind: 'build', source: 'agent' }); } finally { d.close(); } }
  await finish('dec_build_1', await claim('dec_build_1'), 'BUILD RESULT');
  assert.equal((await bt).result.stopReason, 'end_turn');
  const buildText = ig.rawText('agent_message_chunk');
  assert.match(buildText, /BUILD RESULT\n\n--- worker build evidence \(request dec_build_1\) ---/);
  assert.match(buildText, new RegExp(`base: acme/packer@${buildBase}`));
  assert.match(buildText, /dalan accept dec_build_1, or dalan reject dec_build_1 --note/);
  assert.match(buildText, /Or apply it for you: dalan apply dec_build_1 \[--dir <checkout>\]/);
  assert.match(buildText, /decide: dalan decide dec_build_1 accepted\|applied\|useful_no_change\|useful_negative\|not_useful/);
  const accepted = operator('accept', 'dec_build_1');
  assert.equal(accepted.status, 0, accepted.stderr);
  { const d = db(); try { assert.equal(d.prepare("SELECT count(*) n FROM lifecycle_events WHERE request_id='dec_build_1' AND type='accepted'").get().n, 1); } finally { d.close(); } }
  console.log('PASS [dot-build] refuses a dirty checkout, submits implementation scope with task_kind build, returns verdict commands; dalan accept works on an ACP row');

  // T3 delegate_task with role "implementation" and no marker: the same repository-backed build, not a read-only job.
  const roleBrief = 'In a.txt, change one to eins. Check: default.';
  const rt = ig.prompt(bs, envelope(`[T3 Code: the agent in T3 thread "mcp:launch:e2e" sent this message, not the user.]\n\nAct as the implementation sub-agent for this task.\n\n[dot-decision:dec_build_role]\n${roleBrief}`));
  await Promise.race([waitFor(() => status('dec_build_role') === 'queued', 'role build submit'), rt.then(r => { if (r.error) throw new Error(JSON.stringify(r.error)); })]);
  const roleRow = JSON.parse(rows('dec_build_role')[0].payload);
  assert.equal(roleRow.execution_scope, 'implementation');
  assert.ok(roleRow.brief.startsWith(`[dot-build]\n${roleBrief}`), roleRow.brief);
  assert.deepEqual(roleRow.inputs, [{ github_repo: 'acme/packer', base_sha: buildBase, head_sha: buildBase, base_ref: 'main' }]);
  await finish('dec_build_role', await claim('dec_build_role'), 'ROLE BUILD RESULT');
  assert.equal((await rt).result.stopReason, 'end_turn');
  assert.match(ig.rawText('agent_message_chunk'), /ROLE BUILD RESULT\n\n--- worker build evidence \(request dec_build_role\) ---/);
  console.log('PASS T3 role implementation submits a repository-backed build and returns build evidence');

  // M-509: from a detached HEAD the session is on no branch, so the build names no target: the bridge refuses it at submit with the
  // one-line fix, and no job is created. Nothing falls back to the repository's default branch.
  git(work, 'checkout', '-q', '--detach');
  const detachedBuild = await ig.prompt(bs, '[dot-decision:dec_build_detached]\n[dot-build] a.txt\nIn a.txt, change one to un.');
  git(work, 'checkout', '-q', 'main');
  assert.match(detachedBuild.error?.message ?? '', /ACP: use a named checkout branch or ask the owner for pr_base/, JSON.stringify(detachedBuild));
  assert.equal(rows('dec_build_detached%').length, 0, 'a build with no target submits nothing');
  console.log('PASS a build from a detached HEAD names no target and is refused at submit with the one-line fix');

  // ---- 8b. cancellation during repository preparation completes before the fallback and submits no job
  const shim = join(workDirs, 'slowgit'); await mkdir(shim, { recursive: true });
  const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  const gitEntered = join(shim, 'entered'), gitReleased = join(shim, 'released');
  await writeFile(join(shim, 'git'), `#!/bin/sh
# The held Git writes its own pid, so the test can tell a Git still held by the barrier from one that the
# adapter's per-call timeout already killed (a Git run on the event loop answers only after that kill).
if [ ! -e "$FIXTURE_GIT_ENTERED" ]; then
  printf %s $$ > "$FIXTURE_GIT_ENTERED.tmp" && mv "$FIXTURE_GIT_ENTERED.tmp" "$FIXTURE_GIT_ENTERED"
  until [ -e "$FIXTURE_GIT_RELEASED" ]; do sleep 0.02; done
fi
exec "$FIXTURE_REAL_GIT" "$@"
`, { mode: 0o755 });
  const cancelBudgetMs = 8000;
  const slow = adapter({ PATH: `${shim}:${process.env.PATH}`, DOT_ACP_CANCEL_BUDGET_MS: String(cancelBudgetMs),
    FIXTURE_REAL_GIT: realGit, FIXTURE_GIT_ENTERED: gitEntered, FIXTURE_GIT_RELEASED: gitReleased });
  await slow.init();
  const sr = (await slow.newSession(work)).sessionId;
  const racing = slow.prompt(sr, '[dot-decision:dec_race_1]\ncancel me while I am being submitted');
  // Event order, not elapsed time: record whether the turn answered while the Git barrier was still held.
  let racedSettled = false; racing.then(() => { racedSettled = true; }, () => { racedSettled = true; });
  let transportAnsweredWhileHeld = false, settledBeforeCancel = true;
  const running = pid => { if (!(pid > 0)) return false; try { process.kill(pid, 0); return true; } catch { return false; } };
  try {
    await waitFor(() => existsSync(gitEntered), 'repository preparation entered the Git barrier');
    const heldGit = Number(readFileSync(gitEntered, 'utf8'));
    settledBeforeCancel = racedSettled;
    slow.cancel(sr);
    // Wait for the same ACP transport to process a request sent after the cancellation.
    assert.ok((await slow.newSession(noGit)).sessionId);
    // Held means the barrier was not released and the held Git process was not killed by its timeout either.
    transportAnsweredWhileHeld = !existsSync(gitReleased) && running(heldGit);
  } finally {
    await writeFile(gitReleased, '');
  }
  assert.equal(settledBeforeCancel, false, 'the turn was still in repository preparation when the cancel was sent');
  assert.equal(transportAnsweredWhileHeld, true, 'the adapter answered a request sent after the cancel while Git was still held');
  const raced = await racing;
  assert.equal(raced.result?.stopReason, 'cancelled', JSON.stringify(raced));
  assert.equal(status('dec_race_1'), undefined, 'a turn cancelled before its submit leaves no job');
  console.log('PASS a cancel during a slow submit answers cancelled and no job is submitted after it');

  // ---- 9. stdin EOF exits 0 without cancelling anything
  const k = adapter(); await k.init();
  const root9 = 'dec_eof_1';
  k.prompt((await k.newSession(noGit)).sessionId, `[dot-decision:${root9}]\nleave me queued`);
  await waitFor(() => status(root9) === 'queued', 'queued 9');
  k.child.stdin.end();
  let eofTimer;
  const eofTimeout = new Promise(resolve => { eofTimer = setTimeout(() => resolve(null), 5000); });
  let exit9;
  try {
    exit9 = await Promise.race([k.exited, eofTimeout]);
  } finally {
    clearTimeout(eofTimer);
  }
  assert.deepEqual(exit9, { code: 0, signal: null }); assert.equal(status(root9), 'queued');
  assert.ok(adapters.every(x => x.errors.length === 0), 'every adapter kept stdout for protocol frames');
  console.log('PASS stdin EOF exits 0 and leaves the queued assignment alone');
  // v3 W1.1 (target-architecture-v3.md line 104): an exact-ID claim cannot bypass the chosen order; earlier fixtures left queued (the EOF job) would be ahead of the revise jobs, so cancel them first.
  for (const r of rows('%').filter(r => r.status === 'queued')) { const t = ownerToken(readOrCreateSecret(secretFile), r.request_id); await adminRequest(socket, '/cancel', { method: 'POST', payload: { id: r.request_id }, token: t }); }
  for(const crashBeforeAdmission of [false,true]) {
    const id=crashBeforeAdmission?'dec_revise_before_admission':'dec_revise_held_work';
    const receivedCorrection=Promise.withResolvers();
    let droppedCorrectionReply=false;
    const proxy=createServer(async(req,res)=>{
      const chunks=[];
      for await(const chunk of req) chunks.push(chunk);
      const payload=chunks.length?JSON.parse(Buffer.concat(chunks)):undefined;
      const correction=req.url==='/submit'&&payload?.revises?.prior_id===id;
      const subagentOwner=req.headers['x-subagent-owner-capability'];
      if(crashBeforeAdmission&&correction) {
        receivedCorrection.resolve({payload,subagentOwner});
        return;
      }
      try {
        const reply=await adminRequest(socket,req.url,{method:req.method,payload,token:req.headers['x-owner-capability'],subagentOwner});
        if(correction&&!droppedCorrectionReply) {
          droppedCorrectionReply=true;
          res.destroy();
          return;
        }
        res.end(JSON.stringify(reply));
      } catch(error) {
        res.statusCode=error.http_status??500;
        res.end(JSON.stringify({error:error.message}));
      }
    });
    const proxySocket=join(workDirs,'correct.sock');
    await new Promise(resolve=>proxy.listen(proxySocket,resolve));
    try {
      let child=adapter({DOT_ACP_SOCKET:proxySocket}); await child.init();
      const session=(await child.newSession(noGit)).sessionId;
      const active=child.prompt(session,`[dot-decision:${id}]\nSummarize ORIGINAL-ORANGE.`);
      await waitFor(()=>status(id)==='queued','original correction target queued');
      const oldClaim=await claim(id);
      assert.ok(oldClaim);
      child.cancel(session);
      assert.equal((await active).result?.stopReason,'cancelled');
      if(crashBeforeAdmission) {
        child.kill('SIGKILL'); await child.exited;
        // Give only the replacement admission a short deadline. The prior work must stay live.
        child=adapter({DOT_ACP_SOCKET:proxySocket,DOT_ACP_VALID_MINUTES:'0.07'});
        await child.init();
        assert.ok(!(await child.loadSession(session,noGit)).error);
      }
      const correctionPrompt=`Correct ${id}\nUse CORRECTED-BLUE in the summary.`;
      let corrected=child.prompt(session,correctionPrompt);
      const successor=()=>{
        const read=db();
        try { return read.prepare('SELECT request_id FROM job_revisions WHERE prior_id=?').all(id).map(row=>row.request_id); }
        finally { read.close(); }
      };
      if(crashBeforeAdmission) {
        const {payload:notAdmitted,subagentOwner}=await receivedCorrection.promise;
        child.kill('SIGKILL'); await child.exited; await corrected;
        assert.equal(status(id),'claimed');
        assert.deepEqual(successor(),[]);
        await waitFor(()=>Date.now()>=notAdmitted.facade_submit_until,'first correction deadline');
        await assert.rejects(adminRequest(socket,'/submit',{method:'POST',payload:notAdmitted,subagentOwner}),/valid_until has expired|facade submission deadline expired/);
        child=adapter(); await child.init();
        assert.ok(!(await child.loadSession(session,noGit)).error);
        corrected=child.prompt(session,correctionPrompt);
      }
      await waitFor(()=>successor().length===1,'one successor linked to the held work');
      const [next]=successor();
      assert.equal(status(id),'cancelled');
      assert.match(rows(next)[0].payload,/ORIGINAL-ORANGE.*CORRECTED-BLUE/);
      const nextClaim=await claim(next);
      assert.ok(nextClaim);
      await finish(next,nextClaim,'CORRECTED-BLUE');
      assert.equal((await corrected).result?.stopReason,'end_turn');
      assert.equal(droppedCorrectionReply,!crashBeforeAdmission,'only the committed-loss case dropped a reply');
      assert.match(child.rawText('agent_message_chunk'),new RegExp(`corrects ${id}`));
      assert.match(child.rawText('agent_message_chunk'),/CORRECTED-BLUE/);
      assert.deepEqual(successor(),[next]);
      console.log(crashBeforeAdmission
        ?'PASS a pre-admission correction crash restores the linked original and admits one explicit retry'
        :'PASS explicit held correction reaches one linked successor after a lost reply and completes the same child');
    } finally {
      proxy.closeAllConnections(); await new Promise(resolve=>proxy.close(resolve));
    }
  }
  {
    const id='dec_revise_scoped_read';
    const child=adapter(); await child.init();
    const session=(await child.newSession(noGit)).sessionId;
    const active=child.prompt(session,`[dot-decision:${id}]\nReview a.txt at acme/packer@${buildBase}.`);
    await Promise.race([
      waitFor(()=>status(id)==='queued','scoped correction target queued'),
      active.then(reply=>{ throw new Error(reply.error?.message??'scoped review ended before correction'); }),
    ]);
    const original=JSON.parse(rows(id)[0].payload);
    assert.deepEqual(original.scope_excluded.map(entry=>entry.path),['.env.base']);
    const priorToken=ownerToken(readOrCreateSecret(secretFile),id);
    const {scope_excluded:excluded,...assignment}=original;
    const proposal='dec_revise_scope_preview', ownerTokenValue=ownerToken(readOrCreateSecret(secretFile),proposal);
    for(const [prior_id,prior_token,worker,reason] of [
      [id,ownerTokenValue,'dot','invalid owner capability'],
      ['dec_revise_missing',priorToken,'dot','revises_prior_not_found'],
      [id,priorToken,'lark','revises_prior_not_active'],
    ]) {
      const probe=adminRequest(socket,'/submit-preview',{method:'POST',payload:{
        worker,owner_token:ownerTokenValue,command_key:`acp-correct:${proposal}`,
        assignment:{...assignment,request_id:proposal,brief:'Summarize only a.txt.'},
        revises:{prior_id,prior_token,withdraw_prior:true,require_active_prior:true},
      }});
      if(reason==='invalid owner capability') {
        await assert.rejects(probe,err=>err.owner_access_unavailable===true
          && !JSON.stringify(err).includes(excluded[0].path));
      } else {
        const preview=await probe;
        assert.notEqual(preview.verdict,'admissible');
        assert.ok(preview.reasons.some(item=>item.message.includes(reason)),JSON.stringify(preview.reasons));
        assert.ok(!JSON.stringify(preview).includes(excluded[0].path),'denied preview never includes prior exclusions');
      }
      assert.equal(status(proposal),undefined);
      assert.equal(status(id),'queued');
    }
    const holder=await claim(id); assert.ok(holder);
    child.cancel(session);
    assert.equal((await active).result?.stopReason,'cancelled');
    const corrected=child.prompt(session,`Correct ${id}\nSummarize only a.txt.`);
    const successor=()=>{
      const read=db();
      try { return read.prepare('SELECT request_id FROM job_revisions WHERE prior_id=?').get(id)?.request_id; }
      finally { read.close(); }
    };
    await Promise.race([
      waitFor(successor,'scoped correction successor'),
      corrected.then(reply=>{ throw new Error(reply.error?.message??'correction ended before successor admission'); }),
    ]);
    const next=successor(), admitted=JSON.parse(rows(next)[0].payload);
    assert.deepEqual(admitted.inputs,original.inputs);
    assert.deepEqual(admitted.scope_paths,original.scope_paths);
    assert.deepEqual(admitted.scope_excluded,original.scope_excluded);
    await finish(next,await claim(next),'SCOPED CORRECTION COMPLETED');
    assert.equal((await corrected).result?.stopReason,'end_turn');
    assert.match(child.rawText('agent_message_chunk'),/SCOPED CORRECTION COMPLETED/);
    console.log('PASS a held repository correction keeps its pinned input and prior path exclusions');
  }
  // Hold admission before its write, commit the stop intent, then retire its requester.
  {
    const id='dec_cancel_during_admission';
    const received=Promise.withResolvers(), release=Promise.withResolvers(), admitted=Promise.withResolvers();
    const proxy=createServer(async(req,res)=>{
      const chunks=[];
      for await(const chunk of req) chunks.push(chunk);
      const payload=chunks.length?JSON.parse(Buffer.concat(chunks)):undefined;
      const submit=req.url==='/submit';
      if(submit) { received.resolve(); await release.promise; }
      try {
        const reply=await adminRequest(socket,req.url,{method:req.method,payload,token:req.headers['x-owner-capability']});
        if(submit) admitted.resolve(reply);
        res.end(JSON.stringify(reply));
      } catch(error) {
        if(submit) admitted.resolve({error:error.message});
        res.statusCode=error.http_status??500; res.end(JSON.stringify({error:error.message}));
      }
    });
    const proxySocket=join(workDirs,'hold.sock');
    await new Promise(resolve=>proxy.listen(proxySocket,resolve));
    try {
      const child=adapter({DOT_ACP_SOCKET:proxySocket}); await child.init();
      const session=(await child.newSession(noGit)).sessionId;
      const pending=child.prompt(session,`[dot-decision:${id}]\nDelayed admission fixture.`);
      await received.promise;
      assert.equal(status(id),undefined);
      child.cancel(session);
      assert.equal((await pending).result?.stopReason,'cancelled');
      assert.match(child.rawText('agent_message_chunk'),/worker_state: withdrawal_scheduled/);
      child.kill('SIGKILL'); await child.exited;
      const file=join(home,'.local/state/dot-bridge/acp',session+'.json.cancel');
      const {not_before}=JSON.parse(await readFile(file,'utf8'));
      service.kill('SIGKILL'); await new Promise(resolve=>service.once('exit',resolve));
      await startFixtureBridge();
      await waitFor(()=>Date.now()>=not_before,'withdrawal cutoff before delayed admission');
      release.resolve();
      assert.equal((await admitted.promise).status,'cancelled');
      assert.equal(status(id),'cancelled');
      await assert.rejects(claim(id),/assignment cancelled/);
    } finally {
      release.resolve(); proxy.closeAllConnections(); await new Promise(resolve=>proxy.close(resolve));
    }
    const admit=(id,owner_token)=>adminRequest(socket,'/submit',{method:'POST',payload:{worker:'dot',owner_token,
      assignment:{schema_version:1,request_id:id,brief:'Delayed fixture',inputs:[],expected_output:'fixture',execution_scope:'read-only'}}});
    const unrelated='dec_cancel_wrong_capability';
    await adminRequest(socket,'/cancel-grace',{method:'POST',token:'b'.repeat(64),
      payload:{id:unrelated,intent:'wrong-capability-intent',action:'arm',before_admission:true}});
    assert.equal((await admit(unrelated,'a'.repeat(64))).status,'queued');
    const holder=await claim(unrelated); assert.ok(holder);
    await finish(unrelated,holder,'UNRELATED FIXTURE COMPLETED');
    const expired='dec_expired_facade_submission';
    await assert.rejects(adminRequest(socket,'/submit',{method:'POST',payload:{worker:'dot',owner_token:'a'.repeat(64),
      facade_submit_until:Date.now()-1,assignment:{schema_version:1,request_id:expired,brief:'Past deadline fixture',
        inputs:[],expected_output:'fixture',execution_scope:'read-only'}}}),/facade submission deadline expired/);
    assert.equal(status(expired),undefined);
  }

  // T3 can retire the adapter as soon as its cancelled prompt settles.
  for (const exitMode of ['eof', 'kill']) {
    const workId = `dec_cancel_terminates_${exitMode}`;
    const child = adapter(); await child.init();
    const session = (await child.newSession(noGit)).sessionId;
    const pending = child.prompt(session, `[dot-decision:${workId}]\nWithdraw my queued task after the adapter exits.`);
    await waitFor(() => child.rawText('agent_message_chunk').includes(workId), 'work admitted before cancelling');
    child.cancel(session);
    assert.equal((await pending).result?.stopReason, 'cancelled');
    assert.match(child.rawText('agent_message_chunk'), /worker_state: withdrawal_scheduled/);
    await assert.rejects(adminRequest(socket,'/cancel-grace',{method:'POST',
      payload:{id:workId,intent:'unowned-fixture-intent',action:'keep'}}),err=>err.owner_access_unavailable===true);
    const denied=await fetch(`http://127.0.0.1:${port}/${bridgeSecret}/mcp`,{
      method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({jsonrpc:'2.0',id:randomUUID(),method:'tools/call',
        params:{name:'claim',arguments:{request_id:workId,claimant:'queued-withdrawal-control'}}}),
    }).then(reply=>reply.json());
    assert.equal(denied.result?.isError,true);
    assert.match(denied.result.content[0].text,/assignment withdrawal pending/);
    const listed = await rpc('list_pending', {});
    assert.ok(!JSON.stringify(listed).includes(workId), 'armed withdrawal prevents a new dispatch');
    if (exitMode === 'eof') child.child.stdin.end();
    else child.kill('SIGKILL');
    await child.exited;
    if (exitMode==='kill') {
      const exited=new Promise(resolve=>service.once('exit',resolve));
      service.kill('SIGTERM'); await exited;
      await startFixtureBridge();
    }
    await waitFor(() => status(workId) === 'cancelled', `bridge withdraws after adapter ${exitMode}`, 6500);
  }
  console.log('PASS the serving bridge withdraws cancelled work after both EOF and abrupt facade exit');
  {
    const workId = 'dec_claimed_facade_exit';
    const child = adapter(); await child.init();
    const session = (await child.newSession(noGit)).sessionId;
    const pending = child.prompt(session,`[dot-decision:${workId}]\nWithdraw my claimed task after the adapter exits.`);
    await waitFor(() => child.rawText('agent_message_chunk').includes(workId), 'work admitted');
    const holder = await claim(workId); assert.ok(holder);
    child.cancel(session);
    assert.equal((await pending).result?.stopReason,'cancelled');
    assert.doesNotMatch(child.rawText('agent_message_chunk'), /compute_stopped: true/);
    child.kill('SIGKILL'); await child.exited;
    await waitFor(()=>status(workId)==='cancelled','claimed work withdrawn');
    const token=ownerToken(readOrCreateSecret(secretFile),workId);
    const withdrawn=await adminRequest(socket,'/get?id='+workId,{token});
    assert.equal(withdrawn.cancellation_requested,true);
    assert.equal(withdrawn.report,null);
    const late = await finish(workId,holder,'LATE CLAIM OUTPUT');
    assert.equal(late.error,'assignment_cancelled');
    assert.equal((await adminRequest(socket,'/get?id='+workId,{token})).report,null);
  }
  {
    const workId='dec_finish_within_grace';
    const child=adapter(); await child.init();
    const session=(await child.newSession(noGit)).sessionId;
    const pending=child.prompt(session,`[dot-decision:${workId}]\nKeep the receipt if the worker finishes during withdrawal.`);
    await waitFor(()=>child.rawText('agent_message_chunk').includes(workId),'work admitted');
    const holder=await claim(workId); assert.ok(holder);
    child.cancel(session);
    assert.equal((await pending).result?.stopReason,'cancelled');
    await finish(workId,holder,'FINISHED AFTER CANCEL');
    const continuation=await child.prompt(session,'Continue where you left off.');
    assert.equal(continuation.result?.stopReason,'cancelled');
    assert.doesNotMatch(child.rawText('agent_message_chunk'),/FINISHED AFTER CANCEL/);
    assert.equal(status(workId),'finished','worker finished without the adapter returning a result');
    const recovered=await child.prompt(session,`Recover ${workId}`);
    assert.equal(recovered.result?.stopReason,'end_turn',recovered.error?.message);
    assert.match(child.rawText('agent_message_chunk'),/FINISHED AFTER CANCEL/,'Recover returns the preserved result');
    console.log('PASS a job that finishes after cancellation stays cancelled for Continue and Recover returns its result');
  }
  {
    const workId='dec_keep_reply_lost';
    const child=adapter(); await child.init();
    const session=(await child.newSession(noGit)).sessionId;
    const pending=child.prompt(session,`[dot-decision:${workId}]\nKeep this job if the reply to the follow-up is lost.`);
    await waitFor(()=>child.rawText('agent_message_chunk').includes(workId),'work admitted');
    child.cancel(session);
    assert.equal((await pending).result?.stopReason,'cancelled');
    const stateFile=join(home,'.local/state/dot-bridge/acp',session+'.json.cancel');
    const intent=JSON.parse(await readFile(stateFile,'utf8'));
    const token=ownerToken(readOrCreateSecret(secretFile),workId);
    const keep=()=>adminRequest(socket,'/cancel-grace',{method:'POST',token,
      payload:{id:workId,intent:intent.bridge,action:'keep'}});
    assert.equal((await keep()).kept,true);
    // The server acknowledged keep. The adapter never received that reply or unlinked its intent.
    child.kill('SIGKILL'); await child.exited;
    await waitFor(()=>Date.now()>=intent.not_before,'retry after the original deadline');
    assert.equal((await keep()).kept,true,'replay returns the previously committed decision');
    const resumedChild=adapter(); await resumedChild.init(); await resumedChild.loadSession(session,noGit);
    const resumed=resumedChild.prompt(session,'Continue where you left off.');
    await waitFor(()=>resumedChild.rawText('agent_message_chunk').includes('re-attached'),'recover the kept job');
    const holder=await claim(workId); assert.ok(holder);
    await finish(workId,holder,'KEPT JOB COMPLETED');
    assert.equal((await resumed).result?.stopReason,'end_turn');
    assert.match(resumedChild.rawText('agent_message_chunk'), /KEPT JOB COMPLETED/);
  }
  {
    const workId='dec_keep_on_time_steer';
    const child=adapter(); await child.init();
    const session=(await child.newSession(noGit)).sessionId;
    const pending=child.prompt(session,`[dot-decision:${workId}]\nKeep this work when I send an immediate follow-up.`);
    await waitFor(()=>child.rawText('agent_message_chunk').includes(workId),'work admitted');
    child.cancel(session); assert.equal((await pending).result?.stopReason,'cancelled');
    const resumed=child.prompt(session,'An immediate follow-up.');
    await waitFor(()=>child.rawText('agent_message_chunk').includes('re-attached'),'follow-up keeps original ID');
    const holder=await claim(workId); assert.ok(holder);
    await finish(workId,holder,'ORIGINAL JOB COMPLETED');
    assert.equal((await resumed).result?.stopReason,'end_turn');
    assert.match(child.rawText('agent_message_chunk'), /ORIGINAL JOB COMPLETED/);
  }

  // An ACP session without native continuation names a consumer a waiting caller satisfies and takes its result in once;
  // an unconfirmed submit keeps the bridge's admission deadline; an expiry that ends a turn releases the session.
  {
    let mode='plain';
    const submits=[];
    const proxy=createServer(async(req,res)=>{
      const chunks=[];
      for await(const chunk of req) chunks.push(chunk);
      const payload=chunks.length?JSON.parse(Buffer.concat(chunks)):undefined;
      if(req.url==='/submit') submits.push(payload);
      if(mode==='drop-submit'&&req.url==='/submit') { res.destroy(); return; }
      try {
        const reply=await adminRequest(socket,req.url,{method:req.method,payload,token:req.headers['x-owner-capability'],subagentOwner:req.headers['x-subagent-owner-capability']});
        if(req.url==='/status'&&reply.owner_features) delete reply.owner_features.continuing_subagents;
        res.end(JSON.stringify(reply));
      } catch(error) {
        res.statusCode=error.http_status??500;
        res.end(JSON.stringify({error:error.message,...(error.code?{code:error.code}:{})}));
      }
    });
    const proxySocket=join(workDirs,'plain-consumer.sock');
    await new Promise(resolve=>proxy.listen(proxySocket,resolve));
    try {
      const plain=adapter({DOT_ACP_SOCKET:proxySocket}); await plain.init();
      const plainSession=(await plain.newSession(noGit)).sessionId;
      const plainId='dec_plain_consumer';
      const plainTurn=plain.prompt(plainSession,`[dot-decision:${plainId}]\nResearch without continuation.`);
      await waitFor(()=>status(plainId)==='queued','non-continuing work queued');
      assert.equal(stored(plainId).subagent_id,null);
      assert.equal(assertWaitingReachable(plainId),'owner-digest');
      await finish(plainId,await claim(plainId),'PLAIN RESULT');
      assert.equal((await plainTurn).result?.stopReason,'end_turn');
      assert.match(plain.rawText('agent_message_chunk'),/PLAIN RESULT/);
      assert.deepEqual(receipts(plainId),[{consumer:'owner-digest',path:'recover'}]);
      assert.deepEqual(lifecycle(plainId),[],'taking the result in is not an owner get');
      console.log('PASS an ACP job without continuation names owner-digest, reachable for a waiting caller, and takes its result in once');

      mode='drop-submit'; submits.length=0;
      const unconfirmedId='dec_unconfirmed_deadline';
      const lost=await plain.prompt(plainSession,`[dot-decision:${unconfirmedId}]\nThe submit reply is lost.`);
      assert.ok(lost.error,'an unconfirmed submit ends the turn with an error');
      assert.ok(submits.length>0);
      const deadline=submits[0].facade_submit_until;
      assert.ok(submits.every(body=>body.facade_submit_until===deadline),'every retry uses one deadline');
      const held=JSON.parse(readFileSync(join(home,'.local/state/dot-bridge/acp',`${plainSession}.json`),'utf8')).pending;
      assert.equal(held.rid,unconfirmedId);
      assert.equal(held.admitUntil,deadline,'the unconfirmed submit is settled at the bridge deadline');
      assert.ok(held.admitUntil<Date.parse(held.validUntil),'the bridge deadline is before the job validity');
      console.log('PASS an unconfirmed ordinary submit keeps the bridge submit deadline, not the job validity');
    } finally {
      proxy.closeAllConnections(); await new Promise(resolve=>proxy.close(resolve));
    }

    const id='dec_correction_expires';
    let child=adapter(); await child.init();
    const session=(await child.newSession(noGit)).sessionId;
    const active=child.prompt(session,`[dot-decision:${id}]\nSummarize ORIGINAL-GREEN.`);
    await waitFor(()=>status(id)==='queued','correction target queued');
    assert.ok(await claim(id));
    child.cancel(session);
    assert.equal((await active).result?.stopReason,'cancelled');
    child.kill('SIGKILL'); await child.exited;
    child=adapter({DOT_ACP_VALID_MINUTES:'0.02'}); await child.init();
    assert.ok(!(await child.loadSession(session,noGit)).error);
    const expired=await child.prompt(session,`Correct ${id}\nUse CORRECTED-RED.`);
    assert.match(expired.error?.message??'',/correction .* expired before it was claimed/);
    const stateFile=join(home,'.local/state/dot-bridge/acp',`${session}.json`);
    assert.equal(JSON.parse(readFileSync(stateFile,'utf8')).pending,null,'the expired correction no longer holds the session');
    const freshId='dec_after_expired_correction';
    const fresh=child.prompt(session,`[dot-decision:${freshId}]\nNew work after the expired correction.`);
    await Promise.race([
      waitFor(()=>status(freshId)==='queued','new work after the expired correction',15000),
      fresh.then(reply=>{ throw new Error(reply.error?.message??'the session refused new work'); }),
    ]);
    child.kill('SIGKILL'); await child.exited;
    console.log('PASS an expired correction ends its turn and releases the session for new work');
  }

  // The facade's owner capability may live outside this CLI home. The installed
  // operator can still read the durable handle without borrowing that secret.
  const facadeId='acp-'+sha256('facade-owner-get').slice(0,24),facadeOwner='v'.repeat(64);
  await adminRequest(socket,'/submit',{method:'POST',payload:{worker:'dot',delivery:'none',owner_token:facadeOwner,
    assignment:{schema_version:1,request_id:facadeId,brief:'Read the retained facade handle.',inputs:[],expected_output:'fixture',execution_scope:'read-only'}}});
  const facadeLookup=operator('get',facadeId,'--json');
  assert.equal(facadeLookup.status,0,facadeLookup.stderr);
  assert.equal(JSON.parse(facadeLookup.stdout).request_id,facadeId);
  const operatorFile=join(home,'.config/dot-bridge/operator.key'),operatorBytes=await readFile(operatorFile);
  try {
    await writeFile(operatorFile,'wrong-operator-key',{mode:0o600});
    assert.notEqual(operator('get',facadeId,'--json').status,0,'invalid operator key cannot read the work');
  } finally {await writeFile(operatorFile,operatorBytes,{mode:0o600});}
  await assert.rejects(adminRequest(socket,'/get?id='+facadeId),err=>err.owner_access_unavailable===true);
  const localReceipt=join(home,'.local/share/dot-bridge/receipts',sha256(facadeId)+'.json');
  await mkdir(join(localReceipt,'..'),{recursive:true});
  await writeFile(localReceipt,JSON.stringify({request_id:facadeId,token:'wrong-owner-capability',body:'{}'}),{mode:0o600});
  assert.notEqual(operator('get',facadeId,'--json').status,0,'a wrong existing receipt does not fall back to operator authority');
  await rm(localReceipt);
  await adminRequest(socket,'/cancel',{method:'POST',token:facadeOwner,payload:{id:facadeId}});
  console.log('PASS facade handle get uses the local operator read capability; invalid keys and existing wrong receipts stay denied');

} finally {
  for (const x of adapters) x.child.kill('SIGKILL');
  if (service) { service.kill('SIGTERM'); await serviceClosed; }
  await rm(home, { recursive: true, force: true }); await rm(workDirs, { recursive: true, force: true });
}
