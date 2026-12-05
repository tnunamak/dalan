#!/usr/bin/env node
// A finish removes the assignment's checkout at the moment the finish commits, not only in the hourly sweep:
// the report, patch and check evidence are already artifacts, and no reader touches the tree afterwards
// (Workspace.result refuses a finished assignment; owner /get, /wait and /artifact read the store and the
// artifacts). The rules under test: cleanup runs only after a committed finish (a refused or rolled-back
// finish keeps the tree), a repeated finish cleans nothing twice and recreates nothing, an active check
// keeps the tree for the sweep, a cleanup failure never fails or delays the finish reply (it logs and
// leaves the row), and finish_handoff still hands the same worker its next job with its own workspace.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as deadline } from 'node:timers/promises';
import { generateKeyPairSync, sign, randomUUID } from 'node:crypto';
import { fetchForPublicHost } from '../src/test-support/public-host-fetch.mjs';
import { portFromListeningBanner } from '../src/test-support/port.mjs';

const repo = path.resolve(new URL('..', import.meta.url).pathname);
const scratch = path.join(os.homedir(), '.tmp');
fs.mkdirSync(scratch, { recursive: true });
const sleep = ms => new Promise(r => setTimeout(r, ms));

// A local repository the bridge can mirror and check out.
const home = fs.mkdtempSync(path.join(scratch, 'dfc-'));
const repoDir = path.join(home, 'repo'), config = path.join(home, '.config/dot-bridge'), workRoot = path.join(home, 'work');
const run = (cmd, args, cwd) => { const r = spawnSync(cmd, args, { cwd, encoding: 'utf8' }); if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')}: ${r.stderr}`); return r.stdout.trim(); };
fs.mkdirSync(repoDir);
run('git', ['init', '-q'], repoDir);
run('git', ['config', 'user.email', 'test@example.com'], repoDir);
run('git', ['config', 'user.name', 'Test'], repoDir);
fs.writeFileSync(path.join(repoDir, 'hello.txt'), 'before\n');
run('git', ['add', '.'], repoDir);
run('git', ['commit', '-qm', 'base'], repoDir);
const baseSha = run('git', ['rev-parse', 'HEAD'], repoDir);

// The bridge: OAuth fixture (workspace needs oauth), workspace enabled, finish_handoff for the handoff scenario.
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test', use: 'sig' };
const jwks = http.createServer((req, res) => res.end(JSON.stringify({ keys: [jwk] })));
await new Promise(r => jwks.listen(0, '127.0.0.1', r));
const issuer = `http://127.0.0.1:${jwks.address().port}/realm`, aud = 'https://dot-bridge.example.test';
fs.mkdirSync(config, { recursive: true });
fs.writeFileSync(path.join(config, 'oauth.env'), `OAUTH_ISSUER=${issuer}\nOAUTH_AUDIENCE=${aud}\nOAUTH_JWKS_URI=${issuer.replace('/realm', '/jwks')}\nOAUTH_ALLOWED_SUBJECTS=dot\n`, { mode: 0o600 });
fs.writeFileSync(path.join(config, 'workers.json'), JSON.stringify({ workers: { dot: {
  connections: [{ issuer, subject: 'dot', client_id: 'fixture' }], repos: ['example-owner/fixture'], workspaceAllowed: true, finish_handoff: { wait_ms: 0 } } }, default_execution: 'none' }), { mode: 0o600 });
const env = { ...process.env, HOME: home, DALAN_PORT: '0', DALAN_AUTH_MODE: 'oauth', DALAN_TEST_OAUTH: '1',
  DALAN_ENABLE_WORKSPACE: '1', DALAN_T3_DRY_RUN: '1', DALAN_WORKSPACE_ROOT: workRoot, DALAN_GITHUB_REPO_URL_EXAMPLE_HOWNER_SFIXTURE: repoDir };
const server = spawn(process.execPath, ['src/server.mjs'], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
let childClosed = false;
const closed = new Promise(resolve => server.once('close', () => { childClosed = true; resolve(true); }));
function waitForChildClose(ms) {
  if (childClosed) return Promise.resolve(true);
  const timeout = new AbortController();
  return Promise.race([closed, deadline(ms, false, { signal: timeout.signal })])
    .finally(() => timeout.abort());
}
let port = null, serverStderr = '';
server.stdout.on('data', b => { port = portFromListeningBanner(String(b)) ?? port; });
server.stderr.on('data', b => { serverStderr += b; process.stderr.write(b); });
const dataDir = path.join(home, '.local/share/dot-bridge');
const { DatabaseSync } = await import('node:sqlite');
let db = null;
let testFailure;
let testFailed = false;
try {
  const deadline = Date.now() + 20000;
  while (!port && server.exitCode === null && Date.now() < deadline) await sleep(50);
  assert(port, `bridge did not start: ${serverStderr}`);
  for (let i = 0; i < 200 && !fs.existsSync(path.join(dataDir, 'bridge.db')); i++) await sleep(50);
  db = new DatabaseSync(path.join(dataDir, 'bridge.db'));
  db.exec('PRAGMA busy_timeout=5000');

  const secret = fs.readFileSync(path.join(config, 'env'), 'utf8').match(/^BRIDGE_PATH_SECRET=(.+)$/m)[1];
  const fetchPub = fetchForPublicHost(new URL(aud).host);
  const token = () => {
    const h = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'test' })).toString('base64url');
    const p = Buffer.from(JSON.stringify({ iss: issuer, aud, exp: Math.floor(Date.now() / 1000) + 300, sub: 'dot', client_id: 'fixture', scope: 'dot-bridge.read dot-bridge.work' })).toString('base64url');
    const body = h + '.' + p;
    return body + '.' + sign('RSA-SHA256', Buffer.from(body), privateKey).toString('base64url');
  };
  const call = async (name, args) => {
    const r = await fetchPub(`http://127.0.0.1:${port}/${secret}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token() },
      body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method: 'tools/call', params: { name, arguments: args } }) });
    const text = await r.text();
    let j = null;
    try { j = JSON.parse(text); } catch { throw new Error(`${name} returned HTTP ${r.status}: ${text.slice(0, 300) || '(empty body)'}`); }
    return { isError: !!j.result.isError, text: j.result.content[0].text, structured: j.result.structuredContent, data: j.result.isError ? null : JSON.parse(j.result.content[0].text) };
  };
  const ok = async (name, args) => { const r = await call(name, args); assert(!r.isError, `${name} failed: ${r.text}`); return r.data; };
  const socket = path.join(dataDir, 'admin.sock');
  const admin = (route, body) => new Promise((resolve, reject) => {
    const q = http.request({ socketPath: socket, path: route, method: 'POST', headers: { 'content-type': 'application/json' } },
      r => { let b = ''; r.on('data', x => b += x); r.on('end', () => resolve({ status: r.statusCode, body: b ? JSON.parse(b) : null })); });
    q.on('error', reject); q.end(JSON.stringify(body));
  });
  const impl = id => ({ schema_version: 1, request_id: id, brief: `finish cleanup ${id}`, inputs: [{ github_repo: 'example-owner/fixture', base_sha: baseSha }], scope_paths: ['hello.txt'], expected_output: 'patch', execution_scope: 'implementation' });
  const submit = async assignment => { const r = await admin('/submit', { delivery: 'none', owner_token: 'fixture-owner', assignment }); assert(r.status === 200, `submit failed: ${JSON.stringify(r.body)}`); };
  const newJob = async () => { const id = `req_${randomUUID()}`; await submit(impl(id)); const claim = await ok('claim', { request_id: id, claimant: 'dot' }); await ok('list_files', { request_id: id, claim_id: claim.claim_id }); return { id, claimId: claim.claim_id }; };
  const tree = id => path.join(workRoot, 'worktrees', id);
  const row = id => !!db.prepare('SELECT 1 FROM workspaces WHERE request_id=?').get(id);
  const rowGone = async id => { for (let i = 0; i < 200; i++) { if (!row(id)) return true; await sleep(50); } return false; };
  const finishArgs = job => ({ request_id: job.id, claim_id: job.claimId, outcome: 'completed', summary: 'done', result: 'done' });
  const finish = job => ok('finish', finishArgs(job));

  // 1. The finish itself removes the tree: worktree, row, dependency cache and ignored-written record.
  {
    const job = await newJob();
    assert(fs.existsSync(tree(job.id)), 'claim must create the worktree');
    assert(row(job.id), 'claim must record the workspace row');
    fs.writeFileSync(path.join(workRoot, 'worktrees', `${job.id}.ignored-written.json`), JSON.stringify({ paths: ['secret.env'] }));
    fs.mkdirSync(path.join(workRoot, 'caches', job.id, 'npm'), { recursive: true });
    const receipt = await finish(job);
    assert(receipt.receipt_id && receipt.request_id === job.id, `finish receipt wrong: ${JSON.stringify(receipt)}`);
    assert(await rowGone(job.id), `the finished workspaces row must be removed once the finish commits: ${job.id}`);
    assert(!fs.existsSync(tree(job.id)), 'the finished worktree must be removed');
    assert(!fs.existsSync(path.join(workRoot, 'caches', job.id)), 'the finished assignment cache must be removed');
    assert(!fs.existsSync(path.join(workRoot, 'worktrees', `${job.id}.ignored-written.json`)), 'the ignored-written record must be removed');
    // The patch was captured inside the finish transaction, so the owner's evidence outlives the tree.
    const evidence = JSON.parse(db.prepare('SELECT workspace_evidence FROM reports WHERE request_id=?').get(job.id).workspace_evidence);
    assert(evidence.patch_artifact?.artifact_id && fs.existsSync(path.join(workRoot, 'artifacts', evidence.patch_artifact.artifact_id)), 'the patch artifact must survive the tree');
    // A repeated finish replays the same receipt and recreates nothing.
    const retry = await finish(job);
    assert(retry.duplicate === true && retry.receipt_id === receipt.receipt_id, `a repeated finish must replay the receipt: ${JSON.stringify(retry)}`);
    assert(!row(job.id) && !fs.existsSync(tree(job.id)), 'a repeated finish must not recreate the workspace');
    console.log('PASS a committed finish removes its worktree, row, cache and ignored-written record; the patch artifact stays; a repeated finish is a no-op');
  }

  // Two blocked results for the same repository are not interchangeable:
  // only worktree changes may become a nonempty canonical patch.
  {
    const {createHash}=await import('node:crypto');
    const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
    const ownerRead=(route,owner)=>new Promise((resolve,reject)=>{
      const q=http.request({socketPath:socket,path:route,method:'GET',headers:{'x-owner-capability':owner}},r=>{
        const parts=[];
        r.on('data',chunk=>parts.push(chunk));
        r.on('end',()=>resolve({status:r.statusCode,headers:r.headers,bytes:Buffer.concat(parts)}));
        r.on('error',reject);
      });
      q.on('error',reject);
      q.end();
    });
    const peek=async(job,owner)=>{
      const reply=await ownerRead('/get?id='+encodeURIComponent(job.id)+'&peek=1',owner);
      assert(reply.status===200,'authorized passive owner read failed');
      const snapshot=JSON.parse(reply.bytes);
      assert(snapshot.status==='finished'&&snapshot.report?.outcome==='blocked','expected a blocked terminal report');
      return snapshot;
    };
    const fetchArtifact=async(id,owner)=>{
      const reply=await ownerRead('/artifact?id='+encodeURIComponent(id),owner);
      assert(reply.status===200,'authorized artifact read failed');
      assert(reply.headers['x-artifact-sha256']===digest(reply.bytes),'artifact header must match downloaded bytes');
      return reply.bytes;
    };

    const changed=await newJob();
    fs.writeFileSync(path.join(tree(changed.id),'hello.txt'),'after fixture change\n');
    const before=await ok('workspace_result',{request_id:changed.id,claim_id:changed.claimId});
    assert(before.diff_bytes>0,'positive fixture must contain a native diff');
    await ok('finish',{...finishArgs(changed),outcome:'blocked',result:'Native change; no host check ran'});
    assert(await rowGone(changed.id)&&!fs.existsSync(tree(changed.id)),'changed workspace must be gone');
    const native=(await peek(changed,'fixture-owner')).report.workspace_evidence;
    assert(native.patch_artifact?.artifact_id,'the native patch reference must outlive the checkout');
    const patch=await fetchArtifact(native.patch_artifact.artifact_id,'fixture-owner');
    assert(patch.length===before.diff_bytes&&digest(patch)===before.diff_sha256,'download must match the original native diff');
    assert(native.diff_bytes===patch.length&&native.diff_sha256===digest(patch),'terminal evidence must preserve exact native bytes and digest');
    assert((native.checks??[]).length===0,'capturing native bytes must not create host verification');

    const attachmentOwner='fixture-attachment-owner';
    const id=`req_${randomUUID()}`;
    const submitted=await admin('/submit',{delivery:'none',owner_token:attachmentOwner,assignment:impl(id)});
    assert(submitted.status===200,'attachment fixture submit failed');
    const {claim_id:claimId}=await ok('claim',{request_id:id,claimant:'dot'});
    await ok('list_files',{request_id:id,claim_id:claimId});
    const data=Buffer.from('Synthetic report attachment, not a patch.\n');
    const attachmentId=`art_${randomUUID()}`;
    await ok('artifact_chunk',{request_id:id,claim_id:claimId,artifact_id:attachmentId,offset:0,
      data_base64:data.toString('base64'),final:true,sha256:digest(data)});
    await ok('finish',{...finishArgs({id,claimId}),outcome:'blocked',result:'Attachment only; no host check ran',artifact_ids:[attachmentId]});
    assert(await rowGone(id)&&!fs.existsSync(tree(id)),'attachment-only workspace must be gone');
    const attachmentReport=await peek({id},attachmentOwner);
    const attachment=attachmentReport.report.workspace_evidence;
    assert(attachment.diff_bytes===0,'generic attachment must not become a nonempty canonical diff');
    assert((attachment.checks??[]).length===0,'generic bytes must not create host verification');
    if(attachment.patch_artifact?.artifact_id) {
      const empty=await fetchArtifact(attachment.patch_artifact.artifact_id,attachmentOwner);
      assert(empty.length===0&&digest(empty)===attachment.diff_sha256,'an empty native snapshot must stay empty');
    }
    const committedUploads=(attachmentReport.artifacts??[]).filter(row=>row.sha256===digest(data)&&row.size===data.length);
    assert(committedUploads.length===1,'owner inventory must bind exactly one committed generic upload');
    const storedAttachmentId=committedUploads[0].id;
    assert(typeof storedAttachmentId==='string'&&storedAttachmentId!==attachmentId,'owner read must use the stored artifact ID, not the worker upload alias');
    assert(storedAttachmentId!==attachment.patch_artifact?.artifact_id,'generic bytes must not be published as the canonical patch');
    assert((await fetchArtifact(storedAttachmentId,attachmentOwner)).equals(data),'owner must recover unchanged generic attachment bytes');
  }

  // 2. A refused finish leaves the tree working in (rule: cleanup runs only after the finish commits).
  {
    const job = await newJob();
    const live=()=>db.prepare(`SELECT a.status, c.claim_id, c.epoch, r.receipt_id
      FROM assignments a LEFT JOIN claims c USING(request_id) LEFT JOIN reports r USING(request_id)
      WHERE a.request_id=?`).get(job.id);
    const original=live();
    assert.equal(original.status,'claimed');
    assert.equal(original.claim_id,job.claimId);
    assert.equal(original.receipt_id,null);
    for(const result of ['', 'undefined\n\nOnly supplied pinned evidence reviewed; no commands, tests, edits, or releases.']) {
      const refused = await call('finish', { ...finishArgs(job), result });
      assert.equal(refused.isError,false,refused.text);
      assert.deepEqual(refused.structured,refused.data);
      assert.equal(refused.data.ok,false);
      assert.equal(refused.data.status,'refused');
      assert.equal(refused.data.terminal,false);
      assert.equal(refused.data.error_code,'finish_result_required');
      assert.equal(refused.data.retry_same_claim,true);
      assert.match(refused.data.action,/call finish again with the same claim_id/);
      assert.equal(Object.hasOwn(refused.data,'receipt_id'),false);
      assert.deepEqual(live(),original,'refusal must retain the same live grant and create no receipt');
      assert(fs.existsSync(tree(job.id)) && row(job.id), 'refusal must leave the tree and workspace row');
    }
    const wrongClaim = await call('finish', { ...finishArgs(job), claim_id: `claim_${randomUUID()}` });
    assert(wrongClaim.isError, 'a wrong claim must be refused');
    assert.deepEqual(live(),original,'wrong claim must not change status, grant, or receipt');
    assert(fs.existsSync(tree(job.id)) && row(job.id), 'wrong claim must leave the tree and workspace row');
    const receipt = await finish(job);
    assert(receipt.receipt_id, 'the valid finish must still work');
    assert.equal(live().receipt_id,receipt.receipt_id);
    assert(await rowGone(job.id) && !fs.existsSync(tree(job.id)), 'the valid finish removes the tree');
    const replay=await finish(job);
    assert.equal(replay.receipt_id,receipt.receipt_id);
    assert.equal(replay.duplicate,true);
    assert(!row(job.id) && !fs.existsSync(tree(job.id)), 'exact replay must not recreate the workspace');
    console.log('PASS empty/placeholder and wrong-claim refusals preserve the live grant and workspace; valid finish cleans up and replays');
  }

  // 3. A cleanup failure never fails the finish reply: it logs artifact_cleanup_error and leaves the row to the sweep.
  {
    const job = await newJob();
    fs.chmodSync(tree(job.id), 0o500); // git worktree remove cannot delete the files; reads still work, so the finish succeeds
    const receipt = await finish(job);
    assert(receipt.receipt_id, `a cleanup failure must not fail the finish reply: ${JSON.stringify(receipt)}`);
    await sleep(500);
    assert(row(job.id) && fs.existsSync(tree(job.id)), 'a failed cleanup must leave the row and the tree');
    const logText = fs.readFileSync(path.join(home, '.local/state/dot-bridge/requests.jsonl'), 'utf8');
    assert(logText.includes('"kind":"artifact_cleanup_error"') && logText.includes(job.id), 'the cleanup failure must be logged as artifact_cleanup_error');
    fs.chmodSync(tree(job.id), 0o700);
    console.log('PASS a failed cleanup logs artifact_cleanup_error and leaves the row; the finish reply is unaffected');
  }

  // 4. finish_handoff still hands the next job, and cleaning the finished row leaves the next claim's workspace alone.
  {
    const first = await newJob();
    const secondId = `req_${randomUUID()}`;
    await submit(impl(secondId));
    const done = await finish(first);
    assert(done.next_job?.request_id === secondId && done.next_job.claim_id, `the finish must hand the next job: ${JSON.stringify(done)}`);
    await ok('list_files', { request_id: secondId, claim_id: done.next_job.claim_id });
    assert(fs.existsSync(tree(secondId)) && row(secondId), 'the handed-off job must have its own workspace');
    assert(await rowGone(first.id) && !fs.existsSync(tree(first.id)), 'the finished tree must be removed while the next workspace lives');
    const second = { id: secondId, claimId: done.next_job.claim_id };
    const receipt = await finish(second);
    assert(receipt.receipt_id, `the handed-off job must finish: ${JSON.stringify(receipt)}`);
    assert(await rowGone(secondId) && !fs.existsSync(tree(secondId)), 'the second finish removes its own tree');
    console.log('PASS finish_handoff hands the next job; the next claim keeps its workspace; each finish cleans only its own tree');
  }

  // 5. Read-only and no-workspace assignments finish exactly as today: nothing to clean, no error.
  {
    const id = `req_${randomUUID()}`;
    await submit({ schema_version: 1, request_id: id, brief: 'read only', inputs: [], expected_output: 'one line', execution_scope: 'read-only' });
    const claim = await ok('claim', { request_id: id, claimant: 'dot' });
    const receipt = await ok('finish', { request_id: id, claim_id: claim.claim_id, outcome: 'completed', summary: 's', result: 'r' });
    assert(receipt.receipt_id && receipt.duplicate === false, `a read-only finish without a workspace must be unchanged: ${JSON.stringify(receipt)}`);
    assert(!row(id), 'a no-repo assignment has no workspace row');
    console.log('PASS a read-only assignment without a workspace finishes unchanged');
  }

  // In-process rules on the shared removal method: an active check defers to the sweep, and the sweep retries a row
  // a failed cleanup left behind. Uses the same Store/Workspace fixtures as the workspace disk tests.
  {
    const home2 = fs.mkdtempSync(path.join(scratch, 'dfc-unit-')), root2 = path.join(home2, 'work');
    process.env.HOME = home2;
    process.env.DALAN_WORKSPACE_ROOT = root2;
    process.env.DALAN_GITHUB_REPO_URL_EXAMPLE_HOWNER_SFIXTURE = repoDir;
    const { Store } = await import('../src/store.mjs');
    const { Workspace } = await import('../src/workspace.mjs');
    const { parseWorkers } = await import('../src/workers.mjs');
    const workers = parseWorkers({ workers: { dot: { capabilities: [] } }, default_execution: 'none' }, { builtin: true });
    const store = new Store(path.join(home2, 'bridge.db'), { workers });
    const ws = new Workspace(store, true, { freeBytes: async () => 100 * 2 ** 30 });
    const db2 = store.db;
    let sequence = 0;
    // A finished row past retention (7 h old), so the sweep treats it as removable.
    const makeFinished = () => {
      const id = `req_${randomUUID()}`;
      const payload = { schema_version: 1, request_id: id, brief: `cleanup rules ${++sequence}`, inputs: [{ github_repo: 'example-owner/fixture', base_sha: baseSha }], expected_output: 'patch', execution_scope: 'implementation' };
      store.submit(payload, 'thread', 'env', 'owner', false, null, 'normal', null, payload, null, 'dot');
      const claimId = store.claim(id, 'dot', 'subject', 99, null, 'dot').claim_id;
      ws.ensure(id, claimId, 'subject', false, 'dot');
      db2.prepare("UPDATE assignments SET status='finished' WHERE request_id=?").run(id);
      db2.prepare("INSERT INTO reports(request_id,claim_id,outcome,summary,result,receipt_id,created_at) VALUES(?,?,'completed','s','r',?,?)")
        .run(id, claimId, `rcpt_${randomUUID()}`, new Date(Date.now() - 7 * 3600000).toISOString());
      return id;
    };
    const tree2 = id => path.join(root2, 'worktrees', id);
    const row2 = id => !!db2.prepare('SELECT 1 FROM workspaces WHERE request_id=?').get(id);

    // Crash-write debris: leave the fresh file, a durable indexed neighbor and unrelated files.
    const alive = 'req_artifact_fixture';
    store.submit({schema_version:1,request_id:alive,brief:'artifact retention fixture',inputs:[],expected_output:'fixture',execution_scope:'read-only'}, {mode:'none'}, null, 'owner');
    const grant = store.claim(alive, 'dot', 'subject');
    const indexed = ws.saveArtifact(alive, grant.claim_id, 'check-output', Buffer.from('fixture'), 'art_indexed_fixture');
    const artifactRoot = path.join(root2, 'artifacts');
    const file = name => path.join(artifactRoot, name);
    for (const name of ['art_old_fixture', 'art_fresh_fixture', 'unrelated']) fs.writeFileSync(file(name), 'synthetic');
    const old = new Date(Date.now() - 48 * 3600000);
    for (const name of ['art_old_fixture', 'unrelated', indexed.artifact_id]) fs.utimesSync(file(name), old, old);
    const artifactSweep = await ws.sweepExpired(() => {});
    assert(artifactSweep.artifacts_removed === 1, `one old artifact removed, got ${artifactSweep.artifacts_removed}`);
    assert(!fs.existsSync(file('art_old_fixture')), 'the old orphan artifact is gone');
    for (const name of ['art_fresh_fixture', 'unrelated', indexed.artifact_id]) assert(fs.existsSync(file(name)), name);
    store.finish(alive, grant.claim_id, 'completed', 'fixture', 'fixture', 'subject');

    // A row that is not terminal keeps its tree: a finish recorded while another grant is live must not remove it.
    const live = makeFinished();
    db2.prepare("UPDATE assignments SET status='claimed' WHERE request_id=?").run(live);
    assert((await ws.removeTerminalWorkspace(live)) === null && (await ws.removeTerminalWorkspace(live, { cacheOnly: true })) === null, 'a non-terminal row must not be cleaned');
    assert(row2(live) && fs.existsSync(tree2(live)), 'a non-terminal row keeps its workspace row and tree');
    db2.prepare("UPDATE assignments SET status='finished' WHERE request_id=?").run(live);
    assert((await ws.removeTerminalWorkspace(live)) === 'removed' && !row2(live), 'the same row is removed once it is terminal');

    // An active check keeps the tree: neither the finish path nor the sweep touches it; the sweep takes it later.
    const checked = makeFinished();
    ws.activeChecks.add(checked);
    assert((await ws.removeTerminalWorkspace(checked)) === null, 'an active check must stop the finish-path removal');
    assert(row2(checked) && fs.existsSync(tree2(checked)), 'the tree and row must stay while a check runs');
    await ws.sweepExpired(() => {});
    assert(row2(checked) && fs.existsSync(tree2(checked)), 'the sweep must also spare an active check');
    ws.activeChecks.delete(checked);
    await ws.sweepExpired(() => {});
    assert(!row2(checked) && !fs.existsSync(tree2(checked)), 'the sweep must remove the tree once the check ends');

    // A terminal row can outlive its tree; the sidecar is still owed.
    const treeGone = makeFinished();
    const treeGoneSidecar = ws.ignoredWrittenFile(treeGone);
    fs.writeFileSync(treeGoneSidecar, '{}');
    fs.rmSync(tree2(treeGone), { recursive: true });
    assert((await ws.removeTerminalWorkspace(treeGone)) === 'removed', 'a missing terminal tree must not strand cleanup');
    assert(!row2(treeGone) && !fs.existsSync(treeGoneSidecar), 'missing-tree cleanup must remove the sidecar and row');

    // A sidecar failure after worktree removal leaves retryable bookkeeping.
    const sidecarFailed = makeFinished();
    const sidecar = ws.ignoredWrittenFile(sidecarFailed);
    fs.mkdirSync(sidecar);
    fs.writeFileSync(path.join(sidecar, 'fixture'), 'test');
    let sidecarError;
    try { await ws.removeTerminalWorkspace(sidecarFailed); } catch (error) { sidecarError = error; }
    assert(sidecarError?.path === sidecar && row2(sidecarFailed), 'the sidecar must be the failure and keep the row');
    assert(!fs.existsSync(tree2(sidecarFailed)), 'the tree must already be gone when sidecar removal fails');
    fs.unlinkSync(path.join(sidecar, 'fixture'));
    fs.rmdirSync(sidecar);
    assert((await ws.removeTerminalWorkspace(sidecarFailed)) === 'removed' && !row2(sidecarFailed), 'retry must remove the stranded row');
    console.log('PASS a missing worktree does not strand terminal sidecar or row cleanup');

    // The periodic sweep must also retry a sidecar left behind after tree removal. The sweep only acts on a row the owner
    // fetched (or an expired one), so mark it fetched before the first pass: that pass then really tries the removal and fails.
    const sweepRetry = makeFinished();
    const sweepSidecar = ws.ignoredWrittenFile(sweepRetry);
    fs.mkdirSync(sweepSidecar);
    fs.writeFileSync(path.join(sweepSidecar, 'fixture'), 'test');
    db2.prepare('UPDATE workspaces SET fetched_at=? WHERE request_id=?').run(new Date().toISOString(), sweepRetry);
    const sweepFailures = [];
    await ws.sweepExpired(entry => sweepFailures.push(entry));
    assert(row2(sweepRetry) && !fs.existsSync(tree2(sweepRetry)), 'the first sweep keeps the row when sidecar cleanup fails');
    assert(fs.existsSync(sweepSidecar), 'the first sweep must leave the blocked sidecar');
    assert(sweepFailures.some(entry => JSON.stringify(entry).includes(sweepRetry)), `the first sweep must report the failed removal: ${JSON.stringify(sweepFailures)}`);
    fs.unlinkSync(path.join(sweepSidecar, 'fixture'));
    fs.rmdirSync(sweepSidecar);
    fs.writeFileSync(sweepSidecar, '{}');
    const retryFailures = [];
    await ws.sweepExpired(entry => retryFailures.push(entry));
    assert(!row2(sweepRetry) && !fs.existsSync(sweepSidecar), `the retry sweep must clear the row and sidecar: ${JSON.stringify(retryFailures)}`);
    console.log('PASS periodic sweep retries terminal cleanup after a sidecar failure');

    // A failed removal leaves the row; once the obstacle is gone, the sweep retries and removes it.
    const failed = makeFinished();
    fs.renameSync(tree2(failed), `${tree2(failed)}-moved`);
    db2.prepare('UPDATE workspaces SET path=? WHERE request_id=?').run(`${tree2(failed)}-moved`, failed);
    const errors = [];
    let integrityError = null;
    try { await ws.sweepExpired(e => errors.push(e)); } catch (error) { integrityError = error; }
    assert(integrityError && /workspace cleanup path mismatch/.test(integrityError.message), `a tampered row must abort the sweep as an integrity error, got ${integrityError?.message ?? 'no error'}`);
    assert(row2(failed), 'the failed removal must leave the row');
    fs.renameSync(`${tree2(failed)}-moved`, tree2(failed));
    db2.prepare('UPDATE workspaces SET path=? WHERE request_id=?').run(tree2(failed), failed);
    await ws.sweepExpired(e => errors.push(e));
    assert(!row2(failed) && !fs.existsSync(tree2(failed)), 'the sweep must retry and remove the repaired row');
    assert(errors.every(e => e.kind !== 'artifact_cleanup_error'), 'an integrity abort must not be logged as a per-row cleanup failure');
    console.log('PASS an active check defers removal to the sweep; a failed removal leaves the row and the sweep retries it');
  }
} catch (error) {
  testFailed = true;
  testFailure = error;
  throw error;
} finally {
  if (!childClosed && server.exitCode === null && server.signalCode === null) server.kill('SIGTERM');
  let stopped = await waitForChildClose(5000);
  if (!stopped) {
    if (server.exitCode === null && server.signalCode === null) server.kill('SIGKILL');
    stopped = await waitForChildClose(5000);
  }
  await new Promise(r => { jwks.close(r); jwks.closeAllConnections?.(); });
  if (db) try { db.close(); } catch {}
  if (!stopped) {
    const cleanup = new Error(`fixture child close was not confirmed; scratch retained at ${home}`);
    if (testFailed) throw new AggregateError([testFailure, cleanup], cleanup.message);
    throw cleanup;
  }
  for (const dir of [workRoot, home]) { try { spawnSync('chmod', ['-R', 'u+w', dir]); } catch {} }
  fs.rmSync(home, { recursive: true, force: true });
}
console.log('PASS finish-workspace-cleanup');
