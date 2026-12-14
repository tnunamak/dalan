// A real bridge, a real Git checkout and the real CLI: a worker's result on sent local edits is built by the bridge,
// verified on the bridge, accepted once, applied only onto a checkout that still holds the sent edits, and never
// published by standing permission, nor is a follow-up that carries it.
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { fetchForPublicHost } from '../src/test-support/public-host-fetch.mjs';
import { portFromListeningBanner } from '../src/test-support/port.mjs';
import { adminSocketPath } from '../src/admin-socket.mjs';
import { captureLocalAttachment } from '../src/local-attachment-capture.mjs';

const subject = 'worker-subject';
const b64url = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const repoName = 'example-owner/fixture';
const github = `https://github.com/${repoName}.git`;
const published = 'one\ntwo\nthree\n', attached = 'one\nattached line\nthree\n';
const workerPatch = 'diff --git a/src/a.txt b/src/a.txt\n--- a/src/a.txt\n+++ b/src/a.txt\n@@ -1,3 +1,3 @@\n one\n-attached line\n+worker line\n three\n';
const plainPatch = 'diff --git a/src/a.txt b/src/a.txt\n--- a/src/a.txt\n+++ b/src/a.txt\n@@ -1,3 +1,3 @@\n one\n-two\n+plain two\n three\n';

test('a result on sent local edits is verified, accepted once, applied only onto the sent edits and never auto-published', { timeout: 240_000 }, async () => {
  const scratch = join(homedir(), '.tmp');
  fs.mkdirSync(scratch, { recursive: true });
  const home = fs.mkdtempSync(join(scratch, 'local-attachment-result-'));
  const config = join(home, '.config/dot-bridge');
  const data = join(home, '.local/share/dot-bridge');
  const repo = join(home, 'repo'), bare = join(home, 'remote.git'), pub = join(home, 'pub');
  fs.mkdirSync(config, { recursive: true });
  fs.mkdirSync(join(repo, 'src'), { recursive: true });
  const gitIn = (dir, ...args) => {
    const result = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const git = (...args) => gitIn(repo, ...args);
  git('init', '-q', '-b', 'main'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@example.test');
  fs.writeFileSync(join(repo, 'src/a.txt'), published);
  git('add', '.'); git('commit', '-qm', 'published');
  const base = git('rev-parse', 'HEAD');
  gitIn(home, 'clone', '-q', '--bare', repo, bare);
  gitIn(home, 'clone', '-q', bare, pub);
  gitIn(pub, 'config', 'user.name', 'Fixture'); gitIn(pub, 'config', 'user.email', 'fixture@example.test');
  gitIn(pub, 'remote', 'set-url', 'origin', github);
  // The caller's unpublished edit: line two becomes a line only the sent attachment carries.
  fs.writeFileSync(join(repo, 'src/a.txt'), attached);
  fs.writeFileSync(join(config, 'submission-policy.json'), JSON.stringify({ version: 1, exceptions: [], sensitive_paths: ['src/private.txt'] }), { mode: 0o600 });
  // Standing permission to publish drafts for this repository.
  fs.writeFileSync(join(config, 'materialize.json'), JSON.stringify({ mode: 'standing', grant: [`repo:${repoName}`] }), { mode: 0o600 });

  // The forge: git rewrites the GitHub URL to a local bare remote, and every push or draft create is logged.
  const forgeLog = join(home, 'forge.log'), pullFile = join(home, 'pull');
  const executable = (file, body) => fs.writeFileSync(file, '#!' + process.execPath + '\n' + body, { mode: 0o700 });
  const gitStub = join(home, 'git-stub'), ghStub = join(home, 'gh-stub');
  executable(gitStub, `const fs=require('node:fs'),{spawnSync}=require('node:child_process');const args=process.argv.slice(2);
    if(args.includes('push'))fs.appendFileSync(${JSON.stringify(forgeLog)},'push\\n');
    const r=spawnSync('git',args.map(a=>a===${JSON.stringify(github)}?${JSON.stringify(bare)}:a),{stdio:'inherit'});process.exit(r.status??1);`);
  executable(ghStub, `const fs=require('node:fs'),{execFileSync}=require('node:child_process');const a=process.argv.slice(2);
    if(a[0]==='auth') process.exit(0);
    if(a[0]==='repo') console.log('main');
    else if(a[1]==='create') { fs.appendFileSync(${JSON.stringify(forgeLog)},'pr create\\n'); fs.writeFileSync(${JSON.stringify(pullFile)},a[a.indexOf('--head')+1]); console.log('https://github.com/${repoName}/pull/1'); }
    else if(a[1]==='list') { if(fs.existsSync(${JSON.stringify(pullFile)})) console.log('https://github.com/${repoName}/pull/1'); }
    else if(a[0]==='api') {
      const head=fs.readFileSync(${JSON.stringify(pullFile)},'utf8');
      const sha=execFileSync('git',['--git-dir',${JSON.stringify(bare)},'rev-parse','refs/heads/'+head],{encoding:'utf8'}).trim();
      console.log(['${repoName}',sha,head,'${repoName}','main','open','true'].join(' '));
    } else process.exit(1);`);
  const forgeWrites = () => fs.existsSync(forgeLog) ? fs.readFileSync(forgeLog, 'utf8').split('\n').filter(Boolean) : [];

  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const key = { ...publicKey.export({ format: 'jwk' }), kid: 'attach-result-test', use: 'sig' };
  const jwks = http.createServer((_req, res) => res.end(JSON.stringify({ keys: [key] })));
  jwks.listen(0, '127.0.0.1');
  await once(jwks, 'listening');
  const issuer = `http://127.0.0.1:${jwks.address().port}/realm`;
  const audience = 'https://dot-bridge.test';
  fs.writeFileSync(join(config, 'workers.json'), JSON.stringify({ workers: { dot: { workspaceAllowed: true, repos: [repoName],
    connections: [{ issuer, subject, client_id: 'fixture-client' }] } } }), { mode: 0o600 });
  fs.writeFileSync(join(config, 'oauth.env'), `OAUTH_ISSUER=${issuer}\nOAUTH_AUDIENCE=${audience}\nOAUTH_JWKS_URI=http://127.0.0.1:${jwks.address().port}/jwks\nOAUTH_ALLOWED_SUBJECTS=${subject}\n`, { mode: 0o600 });
  const env = {
    PATH: process.env.PATH, HOME: home, DALAN_HOME: home,
    DALAN_LEGACY_PROFILE: '1', DALAN_CATALOG_PROFILE: 'batch-claim-v1', DALAN_PORT: '0', DALAN_BIND_HOST: '127.0.0.1', DALAN_AUTH_MODE: 'oauth', DALAN_TEST_OAUTH: '1',
    DALAN_ENABLE_WORKSPACE: '1', DALAN_HOST_CHECKS: '1', DALAN_ENABLE_T3_TOOLS: '0',
    // `dalan attachment send` asks for host execution, which an implementation job admits only with host checks on
    // and a whole-repository scope.
    DALAN_HOST_CHECK_UNIT_SUFFIX: process.env.DALAN_HOST_CHECK_UNIT_SUFFIX ?? `attach-result-${process.pid}`,
    DALAN_WORKSPACE_ROOT: join(home, 'workspace'), DALAN_GITHUB_REPO_URL_EXAMPLE_HOWNER_SFIXTURE: repo,
  };
  let service, port;
  await new Promise((resolve, reject) => {
    let logs = '';
    service = spawn(process.execPath, [new URL('../src/server.mjs', import.meta.url).pathname], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    const append = chunk => { logs += chunk; const bound = portFromListeningBanner(logs); if (bound && logs.includes('admin socket ')) { port = bound; resolve(); } };
    service.stdout.on('data', append); service.stderr.on('data', append);
    service.once('exit', code => reject(new Error(`bridge exited during startup (${code}): ${logs}`)));
    service.once('error', reject);
  });
  const operator = fs.readFileSync(join(config, 'operator.key'), 'utf8').trim();
  const admin = (route, body, method = 'POST', headers = { 'x-operator-key': operator }) => new Promise((resolve, reject) => {
    const req = http.request({ socketPath: adminSocketPath(data), path: route, method, headers: { 'content-type': 'application/json', ...headers } }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => { try { resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }); } catch (error) { reject(error); } });
    });
    req.on('error', reject);
    req.end(body === undefined ? '' : JSON.stringify(body));
  });
  const pathSecret = fs.readFileSync(join(config, 'env'), 'utf8').match(/BRIDGE_PATH_SECRET=(.+)/)[1];
  const fetch = fetchForPublicHost(new URL(audience).hostname);
  const call = async (name, args = {}) => {
    const payload = b64url({ iss: issuer, aud: audience, exp: Math.floor(Date.now() / 1000) + 300, sub: subject, azp: 'fixture-client', scope: 'dot-bridge.read dot-bridge.work' });
    const unsigned = `${b64url({ alg: 'RS256', kid: key.kid })}.${payload}`;
    const jwt = `${unsigned}.${sign('RSA-SHA256', Buffer.from(unsigned), privateKey).toString('base64url')}`;
    const res = await fetch(`http://127.0.0.1:${port}/${pathSecret}/mcp`, {
      method: 'POST', headers: { authorization: `Bearer ${jwt}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    const envelope = (await res.json()).result;
    assert(envelope && !envelope.isError, `${name}: ${envelope?.content?.[0]?.text}`);
    return JSON.parse(envelope.content[0].text);
  };
  // The real CLI, run as the caller: JSON out, or the typed code of its refusal.
  const dalan = (args, { cwd = repo } = {}) => {
    const r = spawnSync(process.execPath, [new URL('../bin/dalan.mjs', import.meta.url).pathname, ...args, '--json'],
      { cwd, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: home, DALAN_HOME: home, DALAN_GIT: gitStub, DALAN_GH: ghStub } });
    if (r.status === 0) return { ok: true, value: JSON.parse(r.stdout) };
    const error = JSON.parse(r.stderr.trim().split('\n').at(-1));
    return { ok: false, code: error.code ?? error.error, error };
  };
  const ok = r => { assert.equal(r.ok, true, JSON.stringify(r.error)); return r.value; };
  const refusedWith = (r, code) => { assert.equal(r.ok, false, JSON.stringify(r.value)); assert.equal(r.code, code, JSON.stringify(r.error)); };
  const db = new DatabaseSync(join(data, 'bridge.db'), { readOnly: true, timeout: 5000 });
  const binding = work => JSON.parse(db.prepare('SELECT binding FROM local_attachment_bindings WHERE work=?').get(work).binding);
  const evidence = work => ok(dalan(['get', work])).report.workspace_evidence;
  const job = (id, extra = {}) => ({ schema_version: 1, request_id: id, brief: 'Change the second line of src/a.txt.', expected_output: 'a patch',
    execution_scope: 'implementation', scope_paths: ['.'], inputs: [{ github_repo: repoName, base_sha: base }], ...extra });
  const writeJob = (id, extra) => { const file = join(home, `${id}.json`); fs.writeFileSync(file, JSON.stringify(job(id, extra))); return file; };
  const previewArgs = ['--repo', repoName, '--base', base, '--path', 'src/a.txt'];
  const counters = () => Object.fromEntries(Object.entries(ok(dalan(['metrics'])).local_attachments).map(([name, m]) => [name, m.value]));
  // The worker's whole run on one job: claim, read the file, change the line, finish.
  const work = async (id, patch, { finish = true, beforeFinish } = {}) => {
    const claim = await call('claim', { request_id: id, claimant: 'dot-worker' });
    const read = await call('read_file', { request_id: id, claim_id: claim.claim_id, path: 'src/a.txt' });
    await call('apply_patch', { request_id: id, claim_id: claim.claim_id, patch });
    if (beforeFinish) await beforeFinish();
    const args = { request_id: id, claim_id: claim.claim_id, outcome: 'completed', summary: 'changed src/a.txt', result: 'patch attached' };
    return { claim, read, args, finished: finish ? await call('finish', args) : null };
  };
  const send = id => {
    const shown = ok(dalan(['attachment', 'preview', ...previewArgs, '--worker', 'dot']));
    return ok(dalan(['attachment', 'send', '--work', id, '--file', writeJob(id), '--worker', 'dot', ...previewArgs,
      '--confirm-manifest', shown.manifest_sha256, '--confirm-recipient', shown.recipient_principal]));
  };
  try {
    // The owner grants publication on the worker's relationship, so an ordinary result can open a draft by standing permission.
    const relationship = ok(dalan(['relationships', 'list'])).relationships.find(r => r.counterpart_ref === 'dot');
    ok(dalan(['relationships', 'publish', relationship.relationship_id, '--grant', `repo:${repoName}`]));

    // (7, before) nothing sent yet: every counter is zero.
    assert.deepEqual(counters(), { selected: 0, omitted: 0, unsupported: 0, refused: 0, served: 0, verified: 0, accepted: 0, used: 0 });

    // (1) send -> claim -> the worker edits the line the attachment introduced -> finish.
    const one = 'req_attach_result_one';
    const sent = send(one);
    assert.equal(sent.sent, true);
    const run = await work(one, workerPatch);
    assert.equal(run.read.text, attached, 'the worker reads the sent edit, not the published line');
    const finishedEvidence = evidence(one);
    const envelope = finishedEvidence.local_attachment;
    assert.equal(envelope.input_tree, binding(one).input_tree, 'the result is built on exactly the sent input');
    assert.equal(envelope.binding_sha256, sent.binding_sha256);
    assert.equal(envelope.authoritative, true);
    assert.notEqual(envelope.output_tree, envelope.input_tree);
    const delta = fs.readFileSync(db.prepare('SELECT path FROM artifacts WHERE id=?').get(envelope.delta_artifact_id).path, 'utf8');
    assert.match(delta, /^-attached line$/m); assert.match(delta, /^\+worker line$/m);
    assert.doesNotMatch(delta, /^-two$/m, 'the delta is measured from the sent input, so it never carries the attachment itself');

    // (2) a lost finish reply: the same finish again gets the same receipt and the same envelope.
    const again = await call('finish', run.args);
    assert.equal(again.receipt_id ?? again.report?.receipt_id, run.finished.receipt_id ?? run.finished.report?.receipt_id);
    assert.deepEqual(evidence(one).local_attachment, envelope);

    // (1, cont.) verify on the bridge, accept, and a same-key accept retry returns the same receipt.
    refusedWith(dalan(['accept', one]), 'attachment_result_unverified');
    const verified = ok(dalan(['attachment', 'verify', '--work', one]));
    assert.equal(verified.input_tree, envelope.input_tree); assert.equal(verified.output_tree, envelope.output_tree);
    const accepted = ok(dalan(['accept', one]));
    assert.ok(accepted.local_attachment, JSON.stringify(accepted));
    assert.deepEqual(ok(dalan(['accept', one])).local_attachment, accepted.local_attachment, 'an accept retry returns the same receipt');

    // (5) standing permission and a bound result: nothing reaches the forge, with or without --standing-only.
    refusedOrForbidden(dalan(['materialize', one, '--standing-only', '--dir', pub], { cwd: pub }));
    refusedOrForbidden(dalan(['materialize', one, '--approve', '--dir', pub], { cwd: pub }));
    assert.deepEqual(forgeWrites(), []);
    // A follow-up that carries the result is forbidden the same way.
    const follow = 'req_attach_result_follow';
    ok(dalan(['submit', '--file', writeJob(follow, { brief: 'Follow up on the earlier change to src/a.txt.' }), '--follows', one, '--execution', 'none', '--consumer', 'owner-digest']));
    await work(follow, plainPatch);
    refusedOrForbidden(dalan(['materialize', follow, '--standing-only', '--dir', pub], { cwd: pub }));
    assert.deepEqual(forgeWrites(), []);
    // A published-only job opens exactly one draft.
    const plain = 'req_attach_result_plain';
    ok(dalan(['submit', '--file', writeJob(plain), '--execution', 'none', '--consumer', 'owner-digest']));
    await work(plain, plainPatch);
    const draft = ok(dalan(['materialize', plain, '--standing-only', '--dir', pub], { cwd: pub }));
    assert.match(draft.pr_url ?? '', /\/pull\/1$/, JSON.stringify(draft));
    assert.deepEqual(forgeWrites().filter(line => line === 'pr create'), ['pr create']);

    // (6) the caller changed the same line: a typed conflict, nothing written or recorded, and the bridge still verifies.
    fs.writeFileSync(join(repo, 'src/a.txt'), 'one\ncaller line\nthree\n');
    const decisionBefore = ok(dalan(['get', one])).decision;
    refusedWith(dalan(['apply', one, '--dir', repo]), 'attachment_caller_conflict');
    assert.equal(fs.readFileSync(join(repo, 'src/a.txt'), 'utf8'), 'one\ncaller line\nthree\n', 'the conflicting checkout is unchanged');
    assert.deepEqual(evidence(one), finishedEvidence, 'the job evidence is unchanged');
    assert.deepEqual(ok(dalan(['get', one])).decision, decisionBefore, 'no apply was recorded');
    assert.equal(ok(dalan(['attachment', 'verify', '--work', one])).verification_id, verified.verification_id);
    // With the sent edit back, the result applies.
    fs.writeFileSync(join(repo, 'src/a.txt'), attached);
    const applied = ok(dalan(['apply', one, '--dir', repo]));
    assert.deepEqual(applied.files, ['src/a.txt']);
    assert.equal(fs.readFileSync(join(repo, 'src/a.txt'), 'utf8'), 'one\nworker line\nthree\n');
    fs.writeFileSync(join(repo, 'src/a.txt'), attached);

    // (3) revoked after the worker read the bytes and before finish: the finish is historical and accept is refused.
    const revoked = 'req_attach_result_revoked';
    send(revoked);
    await work(revoked, workerPatch, { beforeFinish: async () => ok(dalan(['attachment', 'revoke', '--work', revoked])) });
    assert.equal(evidence(revoked).local_attachment.authoritative, false);
    refusedWith(dalan(['attachment', 'verify', '--work', revoked]), 'attachment_revoked');
    refusedWith(dalan(['accept', revoked]), 'attachment_result_unverified');

    // (4) past expiry: a new accept is refused, and an accept settled before expiry survives.
    const capture = captureLocalAttachment({ checkout: repo, repo: repoName, publishedBase: base, paths: ['src/a.txt'], policy: { excludedPaths: ['src/private.txt'], credentialPathTerms: [] } });
    const recipient = (await admin('/local-attachments/recipient?worker=dot', undefined, 'GET')).body.recipient;
    const rawSend = (id, expires, to = recipient) => admin('/local-attachments/submit', { assignment: job(id), worker: 'dot', owner_token: `owner-${id}`,
      delivery: 'none', execution: 'host', manifest: capture.manifest, manifest_sha256: capture.manifest_sha256, patch_base64: Buffer.from(capture.patch).toString('base64'),
      approval: { recipient: to, manifest_sha256: capture.manifest_sha256, patch_sha256: capture.manifest.patch_sha256, expires_at: expires } });
    const owner = id => ({ 'x-owner-capability': `owner-${id}` });
    const settled = 'req_attach_result_settled', late = 'req_attach_result_late';
    const expires = Date.now() + 60_000;
    for (const id of [settled, late]) {
      const r = await rawSend(id, expires);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      await work(id, workerPatch);
      const v = await admin('/local-attachments/verify', { work: id }, 'POST', owner(id));
      assert.equal(v.status, 200, JSON.stringify(v.body));
    }
    const settledAccept = await admin('/accept', { id: settled }, 'POST', owner(settled));
    assert.equal(settledAccept.status, 200, JSON.stringify(settledAccept.body));
    await delay(Math.max(0, expires - Date.now() + 1_000));
    const lateAccept = await admin('/accept', { id: late }, 'POST', owner(late));
    assert.equal(lateAccept.status, 409, JSON.stringify(lateAccept.body));
    assert.equal(lateAccept.body.code, 'attachment_expired');
    const retried = await admin('/accept', { id: settled }, 'POST', owner(settled));
    assert.equal(retried.status, 200, JSON.stringify(retried.body));
    assert.deepEqual(retried.body.local_attachment, settledAccept.body.local_attachment, 'the settled accept survives expiry');
    // One send the bridge refuses: a recipient the bridge did not name.
    const stranger = await rawSend('req_attach_result_stranger', Date.now() + 60_000, { ...recipient, principal: 'f'.repeat(64) });
    assert.notEqual(stranger.status, 200);

    // (7) the counters: four sends of one file each, all served; three verified; two accepted, and so used (one also
    // applied). Two refusals: the send to a stranger, and the revoked run's workspace, which the bridge would not open
    // for its check before finish. A finished job alone never counts as used.
    assert.deepEqual(db.prepare('SELECT work,code FROM local_attachment_refusals ORDER BY id').all().map(r => ({ ...r })), [
      { work: revoked, code: 'attachment_revoked' }, { work: 'req_attach_result_stranger', code: 'attachment_audience_mismatch' }]);
    assert.deepEqual(counters(), { selected: 4, omitted: 0, unsupported: 0, refused: 2, served: 4, verified: 3, accepted: 2, used: 2 },
      JSON.stringify(db.prepare('SELECT work,code FROM local_attachment_refusals').all()));
  } finally {
    db.close();
    if (service.exitCode === null && service.signalCode === null) { const stopped = once(service, 'exit'); service.kill('SIGTERM'); await stopped; }
    jwks.close();
    fs.rmSync(home, { recursive: true, force: true });
  }

  // Standing or approved publication of a result on sent local edits: refused by name, never a forge write.
  function refusedOrForbidden(r) {
    const decision = r.ok ? r.value.decision : null;
    assert.equal(decision?.reason ?? r.code ?? r.error?.error, 'attachment_standing_publication_forbidden', JSON.stringify(r));
    if (decision) assert.equal(decision.push, false);
  }
});
