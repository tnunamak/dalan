// W4 owner and operator routes on the real server (rows W4-27, W4-46): a frozen test clock (scripts/conformance/clock-preload.mjs)
// drives the bridge's settlement clock, and every call goes through the admin socket exactly as `dalan` sends it.
//   GET /get        an authorized read of an exactly-due job ends it through the normal transition, grants nothing,
//                   and a foreign caller learns nothing (same answer as for an ID that does not exist).
//   POST /settlement the operator's acknowledge, attest-clock and reconcile-version actions; owner callers are refused.
//   POST /inputs    the operator revokes or regrants a sealed input (`dalan input`); a bound job then shows only the typed block.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn, execFile } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { defaultPath } from '../src/paths.mjs';
import { adminSocketPath } from '../src/admin-socket.mjs';
import { portFromListeningBanner } from '../src/test-support/port.mjs';
import { withConsumer } from './lib/test-consumer.mjs';
import { until, childOutput, directoryChanges } from '../src/test-support/until.mjs';

const repo = resolve(new URL('..', import.meta.url).pathname);
const HOUR = 3_600_000;

export async function startBridge(label, limits = {}) {
  const home = mkdtempSync(join(tmpdir(), `dalan-w4-http-${label}-`));
  const config = join(home, '.config/dot-bridge'), clockFile = join(home, 'clock'), ackFile = join(home, 'tick-ack');
  mkdirSync(config, { recursive: true });
  // One hour is the shortest settlement horizon limits.json accepts.
  writeFileSync(join(config, 'limits.json'), JSON.stringify({ settlement_horizon_ms: HOUR, ...limits }), { mode: 0o600 });
  writeFileSync(clockFile, '0'); writeFileSync(ackFile, '0');
  const baseMs = Date.now();
  const env = { ...process.env, HOME: home, DALAN_LEGACY_PROFILE: '1', DOT_BRIDGE_PORT: '0', DOT_BRIDGE_ALLOW_INSECURE_PUBLIC: '1',
    DOT_BRIDGE_BIND_HOST: '127.0.0.1', DOT_BRIDGE_T3_DRY_RUN: '1', DOT_BRIDGE_ENABLE_WORKSPACE: '0', NODE_ENV: 'test',
    CONFORMANCE_CLOCK_FILE: clockFile, CONFORMANCE_TICK_ACK_FILE: ackFile, CONFORMANCE_BASE_MS: String(baseMs) };
  for (const k of Object.keys(env)) if (k.startsWith('DALAN_') && k !== 'DALAN_LEGACY_PROFILE') delete env[k];
  const child = spawn(process.execPath, ['--import', './scripts/conformance/clock-preload.mjs', 'src/server.mjs'], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', b => out += b); child.stderr.on('data', b => out += b);
  await until(() => {
    if (child.exitCode !== null) throw new Error('server exited: ' + out);
    return Boolean(portFromListeningBanner(out)) && /admin socket /.test(out);
  }, childOutput(child), { timeoutMs: 15_000, label: 'the server to listen' });
  const socketPath = adminSocketPath(defaultPath(home, '.local/share/dot-bridge'));
  const operatorKey = readFileSync(join(config, 'operator.key'), 'utf8').trim();
  const dbFile = defaultPath(home, '.local/share/dot-bridge/bridge.db');
  function admin(route, payload, headers = {}, method = payload ? 'POST' : 'GET') {
    return new Promise((done, reject) => {
      const body = payload ? JSON.stringify(withConsumer(route, payload)) : '';
      const req = http.request({ socketPath, path: route, method,
        headers: { ...headers, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, res => {
        let text = ''; res.on('data', b => text += b);
        res.on('end', () => { try { done({ status: res.statusCode, body: JSON.parse(text) }); } catch (e) { reject(new Error(`${res.statusCode} ${text}`)); } });
      });
      req.setTimeout(10_000, () => req.destroy(new Error('admin timeout'))); req.on('error', reject); req.end(body);
    });
  }
  let now = 0;
  const port = portFromListeningBanner(out);
  const pathSecret = readFileSync(join(config, 'env'), 'utf8').match(/BRIDGE_PATH_SECRET=(.+)/)[1];
  // A worker tool call over MCP, as the legacy local worker "dot".
  async function tool(name, args) {
    const r = await (await fetch(`http://127.0.0.1:${port}/${pathSecret}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method: 'tools/call', params: { name, arguments: args } }) })).json();
    assert.ok(r.result, JSON.stringify(r));
    return r.result.isError ? { error: r.result.content[0].text } : JSON.parse(r.result.content[0].text);
  }
  const bridge = {
    home, env, admin, operatorKey, tool,
    get now() { return now; },
    advance(ms) { now += ms; writeFileSync(clockFile, String(now)); },
    // Runs the server's captured maintain/drain intervals once and waits for the acknowledgement.
    async tick() {
      const before = Number(readFileSync(ackFile, 'utf8'));
      child.kill('SIGUSR2');
      await until(() => Number(readFileSync(ackFile, 'utf8')) === before + 1, directoryChanges(home), { timeoutMs: 5_000, label: 'the tick acknowledgement' });
    },
    // Read-only view of the bridge database (a second connection; the server keeps writing).
    write(sql, ...args) { const db = new DatabaseSync(dbFile); try { db.exec('PRAGMA busy_timeout=5000'); return db.prepare(sql).run(...args); } finally { db.close(); } },
    read(sql, ...args) { const db = new DatabaseSync(dbFile, { readOnly: true }); try { return db.prepare(sql).all(...args).map(r => ({ ...r })); } finally { db.close(); } },
    async submit(extra = {}, owner = randomBytes(32).toString('hex')) {
      const id = `req_${randomUUID()}`;
      const assignment = { schema_version: 1, request_id: id, brief: 'w4 http route fixture', inputs: [], expected_output: 'one report', execution_scope: 'read-only', ...extra };
      const r = await admin('/submit', { delivery: 'none', owner_token: owner, assignment });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      return { id, owner };
    },
    async rawSubmit(owner = randomBytes(32).toString('hex')) {
      const id = `req_${randomUUID()}`;
      const assignment = { schema_version: 1, request_id: id, brief: 'w4 http route fixture', inputs: [], expected_output: 'one report', execution_scope: 'read-only' };
      const r = await admin('/submit', { delivery: 'none', owner_token: owner, assignment });
      return { id, owner, ...r };
    },
    async stop() {
      if (child.exitCode === null) { child.kill('SIGTERM'); await new Promise(r => child.once('exit', r)); }
      rmSync(home, { recursive: true, force: true });
    },
  };
  return bridge;
}

const envelope = (b, id) => b.read("SELECT state,outcome,due_ms FROM settlement_envelopes WHERE kind='job' AND request_id=?", id)[0];

test('W4-27 GET /get lazily ends an exactly-due job for its owner and tells a foreign caller nothing', async () => {
  const b = await startBridge('get');
  try {
    const due = await b.submit(), other = await b.submit();
    const e = envelope(b, due.id);
    assert.equal(e.state, 'open');
    // Before the deadline an owner read changes nothing.
    const early = await b.admin(`/get?id=${due.id}&peek=1`, null, { 'x-owner-capability': due.owner });
    assert.equal(early.status, 200, JSON.stringify(early.body));
    assert.equal(early.body.settlement_read, undefined);
    assert.equal(envelope(b, due.id).state, 'open');

    // Past the deadline (and the clock's uncertainty) with no drain run: the job is exactly due and still open.
    b.advance(HOUR + 10 * 60_000);
    assert.equal(envelope(b, due.id).state, 'open', 'no drain ran, so only a read can end it');

    // A foreign caller gets the same refusal as for an ID that does not exist, and the read ends nothing.
    const foreign = await b.admin(`/get?id=${due.id}&peek=1`, null, { 'x-owner-capability': randomBytes(32).toString('hex') });
    const absent = await b.admin(`/get?id=req_${randomUUID()}&peek=1`, null, { 'x-owner-capability': randomBytes(32).toString('hex') });
    assert.equal(foreign.status, absent.status);
    assert.deepEqual(Object.keys(foreign.body).sort(), Object.keys(absent.body).sort());
    assert.equal(foreign.body.error, absent.body.error);
    assert.equal(envelope(b, due.id).state, 'open', 'a foreign read is no presence signal and settles nothing');
    // Another owner's capability for a real job is foreign too.
    const crossed = await b.admin(`/get?id=${due.id}&peek=1`, null, { 'x-owner-capability': other.owner });
    assert.equal(crossed.status, absent.status);
    assert.equal(crossed.body.error, absent.body.error);
    assert.equal(envelope(b, due.id).state, 'open');

    // The owner's read ends the job through the normal deadline transition.
    const read = await b.admin(`/get?id=${due.id}&peek=1`, null, { 'x-owner-capability': due.owner });
    assert.equal(read.status, 200, JSON.stringify(read.body));
    assert.equal(read.body.settlement_read?.settlement, 'settled');
    assert.equal(read.body.settlement_read?.outcome, 'capacity_timeout');
    const after = envelope(b, due.id);
    assert.deepEqual([after.state, after.outcome, after.due_ms], ['settled', 'capacity_timeout', e.due_ms], 'the original deadline is kept');
    assert.equal(b.read('SELECT status FROM assignments WHERE request_id=?', due.id)[0].status, 'cancelled');
    // The read granted nothing: no claim exists, and a worker cannot claim the ended job.
    assert.deepEqual(b.read('SELECT claim_id FROM claims WHERE request_id=?', due.id), []);
    // A second read reports the settled state without ending anything again.
    const again = await b.admin(`/get?id=${due.id}&peek=1`, null, { 'x-owner-capability': due.owner });
    assert.equal(again.status, 200);
    assert.equal(again.body.settlement_read, undefined);
    assert.equal(again.body.status, 'cancelled');
  } finally { await b.stop(); }
});

test('W4 POST /settlement takes the operator key and refuses owners and unknown actions', async () => {
  const b = await startBridge('settlement');
  try {
    const job = await b.submit();
    const noKey = await b.admin('/settlement', { action: 'attest-clock' });
    assert.equal(noKey.status, 400);
    assert.match(noKey.body.error, /invalid operator key/);
    const asOwner = await b.admin('/settlement', { action: 'attest-clock' }, { 'x-owner-capability': job.owner });
    assert.match(asOwner.body.error, /invalid operator key/);
    const op = { 'x-operator-key': b.operatorKey };
    const bad = await b.admin('/settlement', { action: 'extend' }, op);
    assert.equal(bad.status, 400);
    assert.match(bad.body.error, /settlement action must be ack, attest-clock, reconcile-version, reconcile or attest-unable/);
    // A verified clock needs no attestation; the call is still answered.
    await b.tick();
    const attest = await b.admin('/settlement', { action: 'attest-clock' }, op);
    assert.equal(attest.status, 200, JSON.stringify(attest.body));
    const reconcile = await b.admin('/settlement', { action: 'reconcile-version' }, op);
    assert.equal(reconcile.status, 200, JSON.stringify(reconcile.body));
    // Acknowledge needs a real incident: an unknown one is refused, a real one is acknowledged once.
    const unknown = await b.admin('/settlement', { action: 'ack', incident_id: `inc_${randomUUID()}` }, op);
    assert.equal(unknown.status, 400);
    // A fault incident written as the drain would write it (the frozen test clock cannot open a clock incident).
    const incident = `inc_${randomUUID()}`;
    b.write("INSERT INTO settlement_incidents(incident_id,kind,detail,opened_at) VALUES(?,'fault','fixture',?)", incident, new Date().toISOString());
    const incidents = b.read('SELECT incident_id FROM settlement_incidents');
    assert.equal(incidents.length, 1);
    const ack = await b.admin('/settlement', { action: 'ack', incident_id: incidents[0].incident_id }, op);
    assert.equal(ack.status, 200, JSON.stringify(ack.body));
    assert.ok(b.read('SELECT acked_at FROM settlement_incidents WHERE incident_id=?', incident)[0].acked_at, 'the incident is acknowledged');
    assert.equal(envelope(b, job.id).state, 'open', 'operator actions never end or extend a job');
  } finally { await b.stop(); }
});

// A sealed upload owned by `owner`'s job, written as the workspace seals one (path, size, digest, retention).
function sealedUpload(b, producerId, bytes = Buffer.from('hello input\n')) {
  const id = `art_w4http${randomBytes(6).toString('hex')}`, at = join(realpathSync(b.home), id);
  writeFileSync(at, bytes);
  b.write(`INSERT INTO artifacts(id,request_id,claim_id,kind,path,size,sha256,sealed,created_at,retention_until)
    VALUES(?,?,'fixture','upload',?,?,?,1,?,?)`, id, producerId, at, bytes.length, createHash('sha256').update(bytes).digest('hex'),
  new Date().toISOString(), new Date(Date.now() + 14 * 86_400_000).toISOString());
  return { id, bytes };
}
const inputEntry = art => ({ alias: 'notes', kind: 'artifact_file', artifact_id: art.id, producer_kind: 'upload', generation: 1,
  projection: 'bytes/v1', sha256: createHash('sha256').update(art.bytes).digest('hex'), size: art.bytes.length, media_type: 'text/plain' });
const cli = (b, ...args) => new Promise(done => execFile(process.execPath, ['bin/dalan.mjs', ...args], { cwd: repo, env: b.env, timeout: 30_000 },
  (error, stdout, stderr) => done({ code: error ? error.code ?? 1 : 0, stdout, stderr })));

test('W4-46 the operator revokes an input after admission; the job shows only the typed block and keeps its deadline', async () => {
  const b = await startBridge('revoke');
  try {
    const owner = randomBytes(32).toString('hex');
    const producer = await b.submit({}, owner);
    const art = sealedUpload(b, producer.id);
    const job = await b.submit({ brief: 'Read [[input:notes]].', input_files: [inputEntry(art)] }, owner);
    const before = envelope(b, job.id);
    const bound = await b.admin(`/get?id=${job.id}&peek=1`, null, { 'x-owner-capability': owner });
    assert.equal(bound.status, 200, JSON.stringify(bound.body));
    assert.deepEqual(bound.body.input_binding?.inputs, [{ alias: 'notes', state: 'bound' }]);

    // Only the operator may revoke: an owner capability or no key is refused and changes nothing.
    const asOwner = await b.admin('/inputs', { action: 'revoke', artifact_id: art.id }, { 'x-owner-capability': owner });
    assert.match(asOwner.body.error, /invalid operator key/);
    assert.equal(b.read('SELECT count(*) n FROM input_artifact_revocations')[0].n, 0);
    const bad = await b.admin('/inputs', { action: 'delete', artifact_id: art.id }, { 'x-operator-key': b.operatorKey });
    assert.match(bad.body.error, /inputs action must be revoke or regrant/);

    // The operator's command, through the real CLI.
    const revoked = await cli(b, 'input', 'revoke', art.id, '--json');
    assert.equal(revoked.code, 0, revoked.stderr);
    assert.deepEqual([JSON.parse(revoked.stdout).revoked, JSON.parse(revoked.stdout).jobs_blocked], [true, 1]);

    const got = await b.admin(`/get?id=${job.id}&peek=1`, null, { 'x-owner-capability': owner });
    assert.equal(got.status, 200);
    assert.deepEqual(got.body.input_binding.inputs, [{ alias: 'notes', state: 'input_scope_revoked' }]);
    assert.ok(!JSON.stringify(got.body.input_binding).includes(art.bytes.toString().trim()), 'the block discloses no bytes');
    assert.equal(got.body.status, 'queued', 'revocation cancels nothing');
    assert.deepEqual(envelope(b, job.id), before, 'the job keeps its original deadline');
    // An unknown artifact is refused.
    const unknown = await b.admin('/inputs', { action: 'revoke', artifact_id: 'art_missing0000' }, { 'x-operator-key': b.operatorKey });
    assert.equal(unknown.status, 400);
    // Regrant is a new generation; the old job stays blocked.
    const regrant = await cli(b, 'input', 'regrant', art.id, '--json');
    assert.equal(regrant.code, 0, regrant.stderr);
    assert.equal(JSON.parse(regrant.stdout).generation, 2);
    const still = await b.admin(`/get?id=${job.id}&peek=1`, null, { 'x-owner-capability': owner });
    assert.deepEqual(still.body.input_binding.inputs, [{ alias: 'notes', state: 'input_scope_revoked' }]);
    const usage = await cli(b, 'input', 'revoke');
    assert.notEqual(usage.code, 0);
    assert.match(usage.stderr, /usage: dalan input revoke ARTIFACT_ID/);
  } finally { await b.stop(); }
});

// A ustar member and archive, as `tar --format=ustar` writes them.
function member(name, data = Buffer.alloc(0), type = '0') {
  const h = Buffer.alloc(512);
  h.write(name, 0, 100, 'latin1');
  h.write('0000644\0', 100); h.write('0000000\0', 108); h.write('0000000\0', 116);
  h.write(data.length.toString(8).padStart(11, '0') + '\0', 124); h.write('00000000000\0', 136);
  h.write(type, 156); h.write('ustar\0', 257); h.write('00', 263);
  h.fill(32, 148, 156);
  let sum = 0; for (const x of h) sum += x;
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
  return Buffer.concat([h, data, Buffer.alloc((512 - data.length % 512) % 512)]);
}
const tarOf = (...members) => Buffer.concat([...members, Buffer.alloc(1024)]);

test('W4-48 a worker reads inside its claimed job\'s archive input only through the pinned bounded reader', async () => {
  const b = await startBridge('archive');
  try {
    const owner = randomBytes(32).toString('hex');
    const producer = await b.submit({}, owner);
    // The producing job ran and finished first, as it would when its upload was sealed.
    const made = await b.tool('claim', { request_id: producer.id, claimant: 'dot' });
    assert.ok(made.claim_id, JSON.stringify(made));
    const finished = await b.tool('finish', { request_id: producer.id, claim_id: made.claim_id, outcome: 'completed', summary: 'made', result: 'made the archive' });
    assert.ok(!finished.error, JSON.stringify(finished));
    const archive = sealedUpload(b, producer.id, tarOf(member('docs/a.txt', Buffer.from('alpha beta gamma\n')), member('b.txt', Buffer.from('bee\n'))));
    const entry = { ...inputEntry(archive), alias: 'bundle', media_type: 'application/x-tar' };
    const job = await b.submit({ brief: 'Read [[input:bundle]].', input_files: [entry] }, owner);
    const listed = await b.tool('list_tools', {});
    const spec = listed.tools.find(t => t.name === 'read_archive_input');
    assert.ok(spec, 'the reader is offered to the worker: ' + JSON.stringify(listed.tools.map(t => t.name)));
    assert.equal(spec.class, 'read');
    assert.deepEqual(Object.keys(spec.input_schema.properties).sort(), ['alias', 'claim_id', 'entry', 'max_bytes', 'offset', 'request_id'], 'no path or command argument');
    const read = args => b.tool('call_tool_read', { tool: 'read_archive_input', arguments: args, schema_hash: spec.schema_hash });

    // Before a claim there is no scope.
    const unclaimed = await read({ request_id: job.id, claim_id: 'clm_nothing0000', alias: 'bundle' });
    assert.ok(unclaimed.error, 'no claim, no read');
    const claim = await b.tool('claim', { request_id: job.id, claimant: 'dot' });
    assert.ok(claim.claim_id, JSON.stringify(claim));
    const base = { request_id: job.id, claim_id: claim.claim_id };

    const list = await read({ ...base, alias: 'bundle' });
    assert.equal(list.reader, 'bounded_archive_read/v1', JSON.stringify(list));
    assert.deepEqual(list.entries, [{ name: 'docs/a.txt', size: 17 }, { name: 'b.txt', size: 4 }]);
    const win = await read({ ...base, alias: 'bundle', entry: 'docs/a.txt', offset: 6, max_bytes: 4 });
    assert.equal(Buffer.from(win.data_base64, 'base64').toString(), 'beta');
    assert.deepEqual([win.offset, win.size, win.eof], [6, 17, false]);

    // Bounded arguments: an oversized window is refused by the schema; a missing alias or another job's claim is unknown scope.
    assert.match((await read({ ...base, alias: 'bundle', entry: 'b.txt', max_bytes: 65537 })).error, /max_bytes|invalid_arguments|maximum/);
    assert.match((await read({ ...base, alias: 'other' })).error, /bounded_archive_read_scope_unknown|not under a live claim|No archive input/);
    assert.match((await read({ ...base, alias: 'bundle', path: '/etc/passwd' })).error, /invalid_arguments|additional|path/);
    const crossed = await read({ request_id: producer.id, claim_id: claim.claim_id, alias: 'bundle' });
    assert.ok(crossed.error, 'a claim on one job is no scope on another');

    // After the operator revokes the input, the read stops with the typed block.
    assert.equal((await b.admin('/inputs', { action: 'revoke', artifact_id: archive.id }, { 'x-operator-key': b.operatorKey })).status, 200);
    assert.match((await read({ ...base, alias: 'bundle' })).error, /input_scope_revoked|no longer granted|revoked/);
  } finally { await b.stop(); }
});

test('W4-42 `dalan submit` binds an upload from the requester\'s own earlier job, as the HTTP path does', async () => {
  const b = await startBridge('cli-inputs');
  try {
    const job = (id, extra = {}) => ({ schema_version: 1, request_id: id, brief: 'w4 cli input fixture', inputs: [], expected_output: 'one report', execution_scope: 'read-only', ...extra });
    const submit = async body => {
      const file = join(b.home, `${body.request_id}.json`);
      writeFileSync(file, JSON.stringify(body));
      return cli(b, 'submit', '--file', file, '--deliver', 'none', '--consumer', 'owner-digest', '--json');
    };
    const first = `req_${randomUUID()}`, second = `req_${randomUUID()}`;
    const made = await submit(job(first));
    assert.equal(made.code, 0, made.stderr + made.stdout);
    const art = sealedUpload(b, first);
    // Each CLI job has its own owner capability; the second job still names the first one's upload.
    const owners = b.read('SELECT owner_hash FROM assignments WHERE request_id IN (?)', first);
    assert.equal(owners.length, 1);
    const sent = await submit(job(second, { brief: 'Read [[input:notes]].', input_files: [inputEntry(art)] }));
    assert.equal(sent.code, 0, sent.stderr + sent.stdout);
    assert.notEqual(b.read('SELECT owner_hash FROM assignments WHERE request_id=?', second)[0].owner_hash, owners[0].owner_hash);
    // The same Store binding as an HTTP submit: a manifest entry and a bound input plan.
    assert.deepEqual(b.read('SELECT alias,kind,artifact_id FROM job_inputs WHERE request_id=?', second), [{ alias: 'notes', kind: 'artifact_file', artifact_id: art.id }]);
    assert.equal(b.read('SELECT disposition FROM job_input_bindings WHERE request_id=?', second)[0].disposition, null);
    // An absent upload is refused before anything is queued.
    const third = `req_${randomUUID()}`;
    const refused = await submit(job(third, { brief: 'Read [[input:notes]].', input_files: [{ ...inputEntry(art), artifact_id: 'art_absent0000' }] }));
    assert.notEqual(refused.code, 0);
    assert.match(refused.stdout + refused.stderr, /input_ref_required/);
    assert.deepEqual(b.read('SELECT 1 FROM assignments WHERE request_id=?', third), []);
  } finally { await b.stop(); }
});

test('Repair-held capacity refusal carries typed fields, and the operator path repairs the held row', async () => {
  const b = await startBridge('repair-held', { settlement_capacity: 3 });
  try {
    const held = await b.submit(), gone = await b.submit();
    b.write("UPDATE assignments SET payload='{' WHERE request_id=?", held.id);
    b.advance(HOUR + 10 * 60_000);
    await b.tick();
    assert.equal(envelope(b, held.id).state, 'isolated');
    assert.equal(envelope(b, gone.id).state, 'settled');
    // The operator repairs the original record; the row stays isolated and charged until reconcile.
    const original = JSON.stringify({ schema_version: 1, request_id: held.id, brief: 'w4 http route fixture', inputs: [], expected_output: 'one report', execution_scope: 'read-only' });
    b.write('UPDATE assignments SET payload=? WHERE request_id=?', original, held.id);
    assert.equal(envelope(b, held.id).state, 'isolated');
    // Fill whatever capacity remains (a server submit may charge more than the job envelope alone).
    let refused = await b.rawSubmit();
    for (let i = 0; i < 8 && refused.status === 200; i++) refused = await b.rawSubmit();
    assert.equal(refused.status, 400, JSON.stringify(refused.body));
    assert.equal(refused.body.code, 'settlement_capacity_full', 'the refusal code is a field a program can test');
    assert.equal(refused.body.subreason, 'repair_held_capacity', 'the repair-held subreason is a field, not only text');
    assert.match(refused.body.error, /held for repair/);
    const op = { 'x-operator-key': b.operatorKey };
    // An owner capability is not operator authority for the repair path.
    const asOwner = await b.admin('/settlement', { action: 'attest-unable', request_id: held.id }, { 'x-owner-capability': held.owner });
    assert.match(asOwner.body.error, /invalid operator key/);
    // Attest-unable records non-resolution and releases nothing.
    const attest = await b.admin('/settlement', { action: 'attest-unable', request_id: held.id }, op);
    assert.equal(attest.status, 200, JSON.stringify(attest.body));
    assert.deepEqual([attest.body.state, attest.body.administrative_non_resolution], ['isolated', true]);
    assert.equal((await b.rawSubmit()).body.subreason, 'repair_held_capacity', 'the charge is kept after attest-unable');
    // Reconcile through the real CLI: the charge is released once.
    const reconciled = await cli(b, 'settlement', 'reconcile', held.id, '--json');
    assert.equal(reconciled.code, 0, reconciled.stderr);
    const receipt = JSON.parse(reconciled.stdout);
    assert.deepEqual([receipt.action, receipt.state, receipt.disposition], ['reconcile', 'settled', 'capacity_timeout']);
    assert.equal(b.read('SELECT count(*) n FROM settlement_repair_receipts WHERE request_id=? AND action=?', held.id, 'reconcile')[0].n, 1);
    const replay = await cli(b, 'settlement', 'reconcile', held.id, '--json');
    assert.equal(JSON.parse(replay.stdout).at, receipt.at, 'a replay returns the same receipt');
    assert.equal(b.read('SELECT count(*) n FROM settlement_repair_receipts WHERE request_id=? AND action=?', held.id, 'reconcile')[0].n, 1);
    assert.equal((await b.rawSubmit()).status, 200, 'the released charge admits the next submit');
  } finally { await b.stop(); }
});
