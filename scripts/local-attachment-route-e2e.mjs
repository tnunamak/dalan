// A real bridge, a real Git checkout and the real CLI: chosen local edits reach the named worker through its bridge
// workspace only, only while its claim is live, and never by any other route.
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { fetchForPublicHost } from '../src/test-support/public-host-fetch.mjs';
import { portFromListeningBanner } from '../src/test-support/port.mjs';
import { adminSocketPath } from '../src/admin-socket.mjs';
import { captureLocalAttachment } from '../src/local-attachment-capture.mjs';
import { canonicalJson } from '../packages/job-core/protocol/canonical.mjs';
import { Store } from '../src/store.mjs';
import { createLocalAttachmentRoute } from '../src/local-attachment-route.mjs';
import { parseWorkers } from '../src/workers.mjs';
import { ARTIFACT_RETENTION_MS } from '../src/workspace.mjs';

const subject = 'worker-subject', otherSubject = 'other-subject';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const b64url = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const repoName = 'example-owner/fixture';
const fixtureSecret = ['gh', 'p_', 'abcdefghijklmnopqrstuvwxyz', '1234567890'].join('');
const selected = ['src/a.txt', 'src/b.txt', 'src/new.txt'];
const local = { 'src/a.txt': 'local commit a\n', 'src/b.txt': 'staged b\n', 'src/new.txt': 'untracked new\n' };

test('local edits reach only the named worker through its live bridge workspace claim', { timeout: 120_000 }, async () => {
  const scratch = join(homedir(), '.tmp');
  fs.mkdirSync(scratch, { recursive: true });
  const home = fs.mkdtempSync(join(scratch, 'local-attachment-route-'));
  const config = join(home, '.config/dot-bridge');
  const data = join(home, '.local/share/dot-bridge');
  const repo = join(home, 'repo');
  fs.mkdirSync(config, { recursive: true });
  for (const dir of ['src', 'owner', 'other']) fs.mkdirSync(join(repo, dir), { recursive: true });
  const git = (...args) => {
    const result = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git('init', '-q'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@example.test');
  for (const [file, text] of Object.entries({ 'src/a.txt': 'published a\n', 'src/b.txt': 'published b\n', 'src/gone.txt': 'to delete\n',
    'other/cred.txt': `token=${fixtureSecret}\nkeep\n`, 'owner/private.txt': 'owner only\n' })) fs.writeFileSync(join(repo, file), text);
  git('add', '.'); git('commit', '-qm', 'published');
  const base = git('rev-parse', 'HEAD');
  // A local commit, a staged edit and an untracked file: the three kinds of unpublished change.
  fs.writeFileSync(join(repo, 'src/a.txt'), local['src/a.txt']); git('commit', '-qam', 'local only');
  fs.writeFileSync(join(repo, 'src/b.txt'), local['src/b.txt']); git('add', 'src/b.txt');
  fs.writeFileSync(join(repo, 'src/new.txt'), local['src/new.txt']);
  const localHead = git('rev-parse', 'HEAD');
  fs.writeFileSync(join(config, 'submission-policy.json'), JSON.stringify({ version: 1, exceptions: [], sensitive_paths: ['owner/private.txt'] }), { mode: 0o600 });

  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const key = { ...publicKey.export({ format: 'jwk' }), kid: 'attach-test', use: 'sig' };
  const jwks = http.createServer((_req, res) => res.end(JSON.stringify({ keys: [key] })));
  jwks.listen(0, '127.0.0.1');
  await once(jwks, 'listening');
  const issuer = `http://127.0.0.1:${jwks.address().port}/realm`;
  const audience = 'https://dot-bridge.test';
  const worker = (sub) => ({ workspaceAllowed: true, repos: [repoName], connections: [{ issuer, subject: sub, client_id: 'fixture-client' }] });
  fs.writeFileSync(join(config, 'workers.json'), JSON.stringify({ workers: { dot: worker(subject), other: worker(otherSubject) } }), { mode: 0o600 });
  fs.writeFileSync(join(config, 'oauth.env'), `OAUTH_ISSUER=${issuer}\nOAUTH_AUDIENCE=${audience}\nOAUTH_JWKS_URI=http://127.0.0.1:${jwks.address().port}/jwks\nOAUTH_ALLOWED_SUBJECTS=${subject},${otherSubject}\n`, { mode: 0o600 });
  const env = {
    PATH: process.env.PATH, HOME: home, DALAN_HOME: home,
    DALAN_LEGACY_PROFILE: '1', DALAN_CATALOG_PROFILE: 'batch-claim-v1', DALAN_PORT: '0', DALAN_BIND_HOST: '127.0.0.1', DALAN_AUTH_MODE: 'oauth', DALAN_TEST_OAUTH: '1',
    DALAN_ENABLE_WORKSPACE: '1', DALAN_HOST_CHECKS: 'off', DALAN_ENABLE_T3_TOOLS: '0',
    DALAN_WORKSPACE_ROOT: join(home, 'workspace'), DALAN_GITHUB_REPO_URL_EXAMPLE_HOWNER_SFIXTURE: repo,
  };
  let service, port, db;
  try {
    await new Promise((resolve, reject) => {
      let logs = '';
      service = spawn(process.execPath, [new URL('../src/server.mjs', import.meta.url).pathname], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      const append = chunk => { logs += chunk; const bound = portFromListeningBanner(logs); if (bound && logs.includes('admin socket ')) { port = bound; resolve(); } };
      service.stdout.on('data', append); service.stderr.on('data', append);
      service.once('exit', code => reject(new Error(`bridge exited during startup (${code}): ${logs}`)));
      service.once('error', reject);
    });
    const operator = fs.readFileSync(join(config, 'operator.key'), 'utf8').trim();
    const admin = (route, body, method = 'POST') => new Promise((resolve, reject) => {
      const req = http.request({ socketPath: adminSocketPath(data), path: route, method,
        headers: { 'content-type': 'application/json', 'x-operator-key': operator } }, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => { try { resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }); } catch (error) { reject(error); } });
      });
      req.on('error', reject);
      req.end(body === undefined ? '' : JSON.stringify(body));
    });
    const pathSecret = fs.readFileSync(join(config, 'env'), 'utf8').match(/BRIDGE_PATH_SECRET=(.+)/)[1];
    const fetch = fetchForPublicHost(new URL(audience).hostname);
    const call = async (name, args = {}, sub = subject) => {
      const payload = b64url({ iss: issuer, aud: audience, exp: Math.floor(Date.now() / 1000) + 300, sub, azp: 'fixture-client', scope: 'dot-bridge.read dot-bridge.work' });
      const unsigned = `${b64url({ alg: 'RS256', kid: key.kid })}.${payload}`;
      const jwt = `${unsigned}.${sign('RSA-SHA256', Buffer.from(unsigned), privateKey).toString('base64url')}`;
      const res = await fetch(`http://127.0.0.1:${port}/${pathSecret}/mcp`, {
        method: 'POST', headers: { authorization: `Bearer ${jwt}`, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      });
      const wire = await res.json();
      const envelope = wire.result;
      return envelope && !envelope.isError ? { ok: true, record: JSON.parse(envelope.content[0].text) } : { ok: false, error: envelope?.content[0].text ?? JSON.stringify(wire) };
    };
    const ok = result => { assert.equal(result.ok, true, result.error); return result.record; };
    const refused = (result, pattern) => { assert.equal(result.ok, false, JSON.stringify(result)); assert.match(result.error, pattern); for (const text of Object.values(local)) assert(!result.error.includes(text)); };
    const cli = (...argv) => spawnSync(process.execPath, [new URL('../bin/dalan.mjs', import.meta.url).pathname, 'attachment', ...argv, '--json'],
      { cwd: repo, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: home, DALAN_HOME: home } });
    const cliCode = result => { assert.equal(result.status, 1, result.stdout); return JSON.parse(result.stderr).code; };
    db = new DatabaseSync(join(data, 'bridge.db'), { timeout: 5000 });
    const count = (table, where = '1', ...args) => db.prepare(`SELECT count(*) n FROM ${table} WHERE ${where}`).get(...args).n;
    const rowsFor = work => ({ bindings: count('local_attachment_bindings', 'work=?', work), manifests: count('local_attachment_manifests', 'work=?', work),
      artifacts: count('artifacts', "request_id=? AND kind='local_attachment'", work), jobs: count('assignments', 'request_id=?', work) });
    const job = (id, extra = {}) => ({ schema_version: 1, request_id: id, brief: 'Read the attached local edits.', expected_output: 'Findings',
      execution_scope: 'read-only', scope_paths: ['src'], inputs: [{ github_repo: repoName, base_sha: base }], ...extra });
    const writeJob = (id, extra) => { const file = join(home, `${id}.json`); fs.writeFileSync(file, JSON.stringify(job(id, extra))); return file; };
    const previewArgs = ['--repo', repoName, '--base', base, ...selected.flatMap(p => ['--path', p])];
    const readAll = async (id, claim_id, sub = subject) => {
      const out = {};
      for (const file of selected) { const r = await call('read_file', { request_id: id, claim_id, path: file }, sub); if (!r.ok) return r; out[file] = r.record.text; }
      return { ok: true, record: out };
    };
    // (1) preview, then send: one job, one binding, one sealed artifact; the worker reads exactly the attached bytes.
    const preview = cli('preview', ...previewArgs, '--worker', 'dot');
    assert.equal(preview.status, 0, preview.stderr);
    const shown = JSON.parse(preview.stdout);
    assert.equal(shown.send_available, true);
    assert.deepEqual(shown.selected.map(e => e.path), selected);
    assert.match(shown.recipient_principal, /^sha256:[a-f0-9]{64}$/, 'a worker with connections is named by its connections digest');
    assert(!preview.stdout.includes(repo) && !Object.values(local).some(text => preview.stdout.includes(text)));
    const work = 'req_local_attach_one';
    const send = cli('send', '--work', work, '--file', writeJob(work), '--worker', 'dot', ...previewArgs,
      '--confirm-manifest', shown.manifest_sha256, '--confirm-recipient', shown.recipient_principal);
    assert.equal(send.status, 0, send.stderr);
    const sent = JSON.parse(send.stdout);
    assert.equal(sent.sent, true); assert.match(sent.binding_sha256, /^[a-f0-9]{64}$/);
    assert(!send.stdout.includes(repo) && !Object.values(local).some(text => send.stdout.includes(text)), 'send output names no bytes and no local path');
    assert.deepEqual(rowsFor(work), { bindings: 1, manifests: 1, artifacts: 1, jobs: 1 });
    assert.equal(count('artifacts', "request_id=? AND kind='local_attachment' AND sealed=1", work), 1);
    const manifest = JSON.parse(db.prepare('SELECT manifest_json FROM local_attachment_manifests WHERE work=?').get(work).manifest_json);
    assert.equal(sha(canonicalJson(manifest)), shown.manifest_sha256);
    assert.equal(git('rev-parse', 'HEAD'), localHead, 'sending never commits or pushes the local checkout');
    const status = await admin(`/local-attachments/status?work=${work}`, undefined, 'GET');
    assert.equal(status.status, 200, JSON.stringify(status.body));
    assert.doesNotMatch(JSON.stringify(status.body), /local commit a|staged b|untracked new/);
    refused(await call('claim', { request_id: work, claimant: 'other-worker' }, otherSubject), /assignment not found/);
    const claim = ok(await call('claim', { request_id: work, claimant: 'dot-worker' }));
    const attached = ok(await readAll(work, claim.claim_id));
    assert.deepEqual(attached, local);
    for (const entry of manifest.entries.filter(e => selected.includes(e.path))) assert.equal(sha(attached[entry.path]), entry.after_sha256, entry.path);
    const workspace = db.prepare('SELECT input_commit FROM workspaces WHERE request_id=?').get(work);
    assert.match(workspace.input_commit ?? '', /^[a-f0-9]{40,64}$/, 'the attached edits are an input commit on the published base');
    assert.notEqual(workspace.input_commit, localHead);

    // (5) another worker cannot take it, and the inline pinned-bundle route never serves a bound job.
    const otherClaim = await call('claim', { request_id: work, claimant: 'other-worker' }, otherSubject);
    refused(otherClaim, /assignment not found/);
    refused(await readAll(work, claim.claim_id, otherSubject), /assignment not found/);
    const grant = await admin('/tools/grant', { name: 'fetch_scoped_input', worker: 'dot',
      scope: { request_id: work, claim_id: claim.claim_id, expires_at: new Date(Date.now() + 20_000).toISOString() } });
    assert.equal(grant.status, 200, JSON.stringify(grant.body));
    const inline = ok(await call('get', { request_id: work, claim_id: claim.claim_id }));
    assert.equal(inline.pinned_input_bundle, undefined);
    assert.equal(inline.pinned_input_error, 'attachment_recipient_unavailable');

    // (6) the claim ends and the same worker claims again: the same binding, and the old claim reads nothing.
    ok(await call('release', { request_id: work, claim_id: claim.claim_id, epoch: claim.epoch, note: 'ending this run' }));
    const again = ok(await call('claim', { request_id: work, claimant: 'dot-worker' }));
    assert.notEqual(again.claim_id, claim.claim_id);
    assert.deepEqual(ok(await readAll(work, again.claim_id)), local);
    refused(await call('read_file', { request_id: work, claim_id: claim.claim_id, path: 'src/a.txt' }), /claim_superseded/);
    assert.equal((await admin(`/local-attachments/status?work=${work}`, undefined, 'GET')).body.binding_sha256, sent.binding_sha256, 'a new claim keeps the same binding digest');
    assert.equal(count('local_attachment_bindings', 'work=?', work), 1);

    // (7) after revoke, the next read and the next claim are refused as revoked.
    const revoke = cli('revoke', '--work', work);
    assert.equal(revoke.status, 0, revoke.stderr);
    refused(await call('read_file', { request_id: work, claim_id: again.claim_id, path: 'src/a.txt' }), /attachment_revoked/);
    ok(await call('release', { request_id: work, claim_id: again.claim_id, epoch: again.epoch, note: 'revoked' }));
    refused(await call('claim', { request_id: work, claimant: 'dot-worker' }), /attachment_revoked/);
    const ownerView = cli('status', '--work', work);
    assert.equal(ownerView.status, 0, ownerView.stderr);
    assert.match(ownerView.stdout, /revoked/);
    // A binding past its expiry is refused as expired. The bridge's own claim gate is run with its clock moved past
    // the expiry instead of waiting in real time.
    const shortWork = 'req_local_attach_short';
    const capture = captureLocalAttachment({ checkout: repo, repo: repoName, publishedBase: base, paths: selected, policy: { excludedPaths: ['owner/private.txt'], credentialPathTerms: [] } });
    const recipient = (await admin(`/local-attachments/recipient?worker=${'dot'}`, undefined, 'GET')).body.recipient;
    const rawSend = (id, { manifest = capture.manifest, manifest_sha256 = capture.manifest_sha256, patch = capture.patch, expires = Date.now() + 60_000, to = recipient } = {}) =>
      admin('/local-attachments/submit', { assignment: job(id), worker: 'dot', owner_token: 'fixture-owner-token', delivery: 'none', execution: 'host',
        manifest, manifest_sha256, patch_base64: Buffer.from(patch).toString('base64'),
        approval: { recipient: to, manifest_sha256, patch_sha256: manifest.patch_sha256, expires_at: expires } });
    const shortExpiry = Date.now() + 60_000;
    const short = await rawSend(shortWork, { expires: shortExpiry });
    assert.equal(short.status, 200, JSON.stringify(short.body));
    assert.equal(JSON.parse(cli('status', '--work', shortWork).stdout).state, 'live');
    const later = new Store(join(data, 'bridge.db'));
    try {
      const profile = parseWorkers(JSON.parse(fs.readFileSync(join(config, 'workers.json'), 'utf8')));
      const at = clock => createLocalAttachmentRoute({ store: later, workers: () => profile, workerWorkspaceAllowed: () => true, now: () => clock, retentionMs: ARTIFACT_RETENTION_MS });
      later.localAttachmentRoute = at(shortExpiry - 1);
      assert.equal(later.localAttachmentRefusal(shortWork, 'dot', subject), null, 'live just before its expiry');
      later.localAttachmentRoute = at(shortExpiry);
      assert.equal(later.localAttachmentRefusal(shortWork, 'dot', subject), 'attachment_expired');
      assert.equal(later.localAttachmentRoute.status(shortWork).state, 'expired');
    } finally { later.db.close(); }

    // (2) an ordinary job without a send: no attachment rows and the published bytes, as before.
    const plainWork = 'req_local_attach_plain';
    const plain = await admin('/submit', { assignment: job(plainWork, { scope_paths: ['src/a.txt', 'src/b.txt'] }), worker: 'dot', owner_token: 'fixture-owner-token', delivery: 'none', execution: 'host' });
    assert.equal(plain.status, 200, JSON.stringify(plain.body));
    assert.equal(plain.body.local_attachment, undefined);
    assert.deepEqual(rowsFor(plainWork), { bindings: 0, manifests: 0, artifacts: 0, jobs: 1 });
    const plainClaim = ok(await call('claim', { request_id: plainWork, claimant: 'dot-worker' }));
    assert.equal(ok(await call('read_file', { request_id: plainWork, claim_id: plainClaim.claim_id, path: 'src/a.txt' })).text, 'published a\n');
    assert.equal(db.prepare('SELECT input_commit FROM workspaces WHERE request_id=?').get(plainWork).input_commit, null);
    assert.equal(count('local_attachment_refusals', 'work=?', plainWork), 0);

    // (3) a file changed between preview and send: refused, and nothing is stored.
    const changedWork = 'req_local_attach_changed';
    const before = JSON.parse(cli('preview', ...previewArgs).stdout).manifest_sha256;
    fs.writeFileSync(join(repo, 'src/new.txt'), 'edited after preview\n');
    assert.equal(cliCode(cli('send', '--work', changedWork, '--file', writeJob(changedWork), '--worker', 'dot', ...previewArgs,
      '--confirm-manifest', before, '--confirm-recipient', shown.recipient_principal)), 'attachment_snapshot_changed');
    fs.writeFileSync(join(repo, 'src/new.txt'), local['src/new.txt']);
    assert.deepEqual(rowsFor(changedWork), { bindings: 0, manifests: 0, artifacts: 0, jobs: 0 });

    // (4) a removed credential line or a denied path is refused before any row is written.
    const forged = (file, patchText) => {
      const patch = Buffer.from(patchText);
      const manifest = { ...capture.manifest, patch_sha256: sha(patch), entries: [{ path: file, disposition: 'modified', before_sha256: 'a'.repeat(64), after_sha256: 'b'.repeat(64), before_mode: '100644', after_mode: '100644' }], omissions: [] };
      return { manifest, manifest_sha256: sha(canonicalJson(manifest)), patch };
    };
    const removedSecret = forged('other/cred.txt', `diff --git a/other/cred.txt b/other/cred.txt\n--- a/other/cred.txt\n+++ b/other/cred.txt\n@@ -1,2 +1 @@\n-token=${fixtureSecret}\n keep\n`);
    const secretWork = 'req_local_attach_secret';
    const secretReply = await rawSend(secretWork, removedSecret);
    assert.notEqual(secretReply.status, 200);
    assert.match(JSON.stringify(secretReply.body), /attachment_patch_secret_content/);
    assert(!JSON.stringify(secretReply.body).includes(fixtureSecret));
    assert.deepEqual(rowsFor(secretWork), { bindings: 0, manifests: 0, artifacts: 0, jobs: 0 });
    const deniedWork = 'req_local_attach_denied';
    const denied = await rawSend(deniedWork, forged('owner/private.txt', 'diff --git a/owner/private.txt b/owner/private.txt\n--- a/owner/private.txt\n+++ b/owner/private.txt\n@@ -1 +1 @@\n-owner only\n+owner edit\n'));
    assert.notEqual(denied.status, 200);
    assert.match(JSON.stringify(denied.body), /attachment_patch_denied_path/);
    assert.deepEqual(rowsFor(deniedWork), { bindings: 0, manifests: 0, artifacts: 0, jobs: 0 });
    assert(count('local_attachment_refusals', 'work IN (?,?)', secretWork, deniedWork) >= 2, 'each refusal is counted');
    // A deleted file and a withheld file under the same path give different manifests.
    fs.rmSync(join(repo, 'src/gone.txt'));
    const deletion = captureLocalAttachment({ checkout: repo, repo: repoName, publishedBase: base, paths: ['src/gone.txt'], policy: { excludedPaths: [], credentialPathTerms: [] } });
    const omission = captureLocalAttachment({ checkout: repo, repo: repoName, publishedBase: base, paths: ['src/gone.txt'], policy: { excludedPaths: ['src/gone.txt'], credentialPathTerms: [] } });
    git('checkout', '--', 'src/gone.txt');
    assert.deepEqual(deletion.manifest.entries.map(e => e.disposition), ['deleted']);
    assert.deepEqual(omission.manifest.omissions.map(e => e.reason), ['withheld_path']);
    assert.notEqual(deletion.manifest_sha256, omission.manifest_sha256);

    // (8) a recipient the caller did not confirm: refused, and nothing is sent.
    const strangerWork = 'req_local_attach_stranger';
    assert.equal(cliCode(cli('send', '--work', strangerWork, '--file', writeJob(strangerWork), '--worker', 'dot', ...previewArgs,
      '--confirm-manifest', shown.manifest_sha256, '--confirm-recipient', 'f'.repeat(64))), 'attachment_recipient_mismatch');
    assert.deepEqual(rowsFor(strangerWork), { bindings: 0, manifests: 0, artifacts: 0, jobs: 0 });
    const wrongAudience = await rawSend('req_local_attach_audience', { to: { ...recipient, principal: 'f'.repeat(64) } });
    assert.notEqual(wrongAudience.status, 200);
    assert.match(JSON.stringify(wrongAudience.body), /attachment_audience_mismatch/);
    assert.deepEqual(rowsFor('req_local_attach_audience'), { bindings: 0, manifests: 0, artifacts: 0, jobs: 0 });
  } finally {
    db?.close();
    if (service && service.exitCode === null && service.signalCode === null) { const stopped = once(service, 'exit'); service.kill('SIGTERM'); await stopped; }
    jwks.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
