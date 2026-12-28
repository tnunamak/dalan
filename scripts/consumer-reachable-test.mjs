// A job is admitted only when its named consumer can actually take the result in. Real Store and a real bridge:
// each consumer kind is admitted on the one path that reaches it and refused, storing nothing, on every other.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store.mjs';
import { assertConsumerReachable, CONSUMER_UNREACHABLE, READER_REACHABILITY, REACHABILITY_ENFORCED } from '../src/consumer.mjs';
import { defaultPath } from '../src/paths.mjs';
import { recordSession } from '../src/wake.mjs';
import { adminSocketPath } from '../src/admin-socket.mjs';
import { cliError, createRequesterWorkRoute } from '../src/mcp-stdio.mjs';
import { routeQualifications } from '../src/destinations/index.mjs';

const repo = path.resolve(new URL('..', import.meta.url).pathname);
const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'dalan-reachable-'));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));
const fresh = name => { const dir = path.join(tmp, name); fs.mkdirSync(dir, { recursive: true }); return dir; };
const scrub = home => {
  const e = { ...process.env, HOME: home, NO_COLOR: '1' };
  for (const k of ['DALAN_HOME', 'DALAN_WORKERS_FILE', 'CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID', 'DALAN_CONSUMER']) delete e[k];
  return e;
};
const job = (id = `req_${randomUUID()}`) => ({ schema_version: 2, request_id: id, brief: 'reachable fixture', inputs: [], expected_output: 'one result', execution_scope: 'read-only' });
const CLAUDE_ID = '11111111-2222-4333-8444-555555555555';
const OTHER_CLAUDE_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const HANDLE = 'sg_' + 'a'.repeat(22);
const OTHER_HANDLE = 'sg_' + 'b'.repeat(22);
const GO_ON = 'To go on: wait for the result (--wait), or name --consumer owner-digest and read it with dalan get.';

async function bridgeUp(name, { enforced = true } = {}) {
  const home = fresh(name);
  const routes = path.join(home, 'route-records');
  const env = { ...scrub(home), ...(enforced ? { DALAN_TEST_REACHABILITY_ENFORCED: '1' } : {}), DALAN_TEST_ROUTE_RECORDS_DIR: routes, DALAN_LEGACY_PROFILE: '1', DOT_BRIDGE_PORT: '0', DOT_BRIDGE_ALLOW_INSECURE_PUBLIC: '1', DOT_BRIDGE_BIND_HOST: '127.0.0.1', DOT_BRIDGE_T3_DRY_RUN: '1', DALAN_HOST_CHECKS: '0' };
  const socket = adminSocketPath(defaultPath(home, '.local/share/dot-bridge'));
  const service = spawn(process.execPath, ['src/server.mjs'], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '', errors = '';
  await new Promise((resolve, reject) => {
    service.stdout.on('data', b => { output += b; if (output.includes('admin socket')) resolve(); });
    service.stderr.on('data', b => { errors += b; });
    service.on('exit', () => reject(new Error(`server exited early: ${errors}`)));
  });
  const call = (route, method = 'GET', payload) => new Promise((resolve, reject) => {
    const req = http.request({ socketPath: socket, path: route, method, headers: { 'content-type': 'application/json' } }, res => {
      let text = ''; res.on('data', b => { text += b; }); res.on('end', () => resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null }));
    });
    req.on('error', reject); req.end(payload === undefined ? undefined : JSON.stringify(payload));
  });
  const stop = () => new Promise(resolve => { service.once('exit', resolve); service.kill('SIGTERM'); setTimeout(() => service.kill('SIGKILL'), 3000).unref(); });
  const count = () => { const s = new Store(path.join(path.dirname(defaultPath(home, '.local/share/dot-bridge', 'x')), 'bridge.db')); try { return s.db.prepare('SELECT count(*) n FROM assignments').get().n; } finally { s.db.close(); } };
  const setSteward = enabled => {
    const file = defaultPath(home, '.config/dot-bridge', 'service-install.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ home, unit: 'dalan-test', steward: enabled }), { mode: 0o600 });
  };
  // The live T3 route state is the route records the bridge reads at each check; a test records a qualified T3 route here.
  const setT3Qualified = qualified => {
    fs.mkdirSync(routes, { recursive: true });
    const file = path.join(routes, 't3-child-worker-a.json');
    if (!qualified) return fs.rmSync(file, { force: true });
    fs.writeFileSync(file, JSON.stringify({ schema_version: 1, route: { route_id: 't3-child-worker-a', product_surface: 'T3 fixture' }, qualification: { state: 'passed_for_declared_scope' } }));
  };
  return { home, env, call, stop, count, setSteward, setT3Qualified };
}
const submitBody = (assignment, extra = {}) => ({ assignment, owner_token: 'owner-x', delivery: 'none', execution: 'none', action: 'read the result', ...extra });

test('the reachability table names one rule per consumer kind', () => {
  assert.deepEqual(Object.keys(READER_REACHABILITY).sort(), ['owner-digest', 'session', 'steward', 'subagent', 't3', 'unnamed-legacy']);
  assert.equal(CONSUMER_UNREACHABLE, 'consumer_unreachable');
  // The T3 route's qualification is the value /status shows; the admitted case is the qualified one.
  assert.equal(assertConsumerReachable('t3:thread-1234567890', { t3RouteQualified: true }), 't3:thread-1234567890');
  assert.throws(() => assertConsumerReachable('t3:thread-1234567890', { t3RouteQualified: false, callerWaiting: true }),
    e => e.code === 'consumer_unreachable' && /route-wave qualification receipts/.test(e.fix[0]));
  // M-062b: the refusal message itself ends with the one-line way to go on, not only its fix array.
  assert.throws(() => assertConsumerReachable('steward', { enforced: true }),
    e => e.code === 'consumer_unreachable' && e.message.endsWith(`\n${GO_ON}`), 'message ends with the go-on line');
  assert.equal(assertConsumerReachable('unnamed-legacy', {}), 'unnamed-legacy', 'legacy admission is unchanged');
  assert.equal(assertConsumerReachable(null, {}), null, 'a retry that omits the consumer is not re-checked');
});

test('the bridge admits each reachable consumer and refuses each unreachable one, storing nothing', async () => {
  const bridge = await bridgeUp('http-reachable');
  try {
    const admitted = async (label, extra) => {
      const before = bridge.count();
      const out = await bridge.call('/submit', 'POST', submitBody(job(), extra));
      assert.equal(out.status, 200, `${label}: ${JSON.stringify(out.body)}`);
      assert.equal(bridge.count(), before + 1, label);
    };
    const refused = async (label, extra, route = '/submit') => {
      const before = bridge.count();
      const out = await bridge.call(route, 'POST', submitBody(job(), extra));
      assert.equal(out.status, 400, `${label}: ${JSON.stringify(out.body)}`);
      assert.equal(out.body.code, 'consumer_unreachable', label);
      assert.equal(out.body.request_certainty, 'declined', label);
      assert.match(out.body.fix.join(' '), /--wait/, `${label}: fix names waiting`);
      assert.match(out.body.fix.join(' '), /--consumer owner-digest/, `${label}: fix names owner-digest`);
      assert.ok(out.body.error.endsWith(`\n${GO_ON}`), `${label}: refusal message ends with the go-on line: ${out.body.error}`);
      assert.equal(bridge.count(), before, `${label}: a refusal stores nothing`);
      return out;
    };

    await admitted('owner-digest always', { consumer: 'owner-digest' });

    // Steward: off refuses (and a dry run gives the same verdict), on admits.
    const stewardOff = await refused('steward off', { consumer: 'steward' });
    assert.match(stewardOff.body.fix.join(' '), /steward schedule on/);
    await refused('steward off, dry run', { consumer: 'steward' }, '/submit-preview');
    bridge.setSteward(true);
    const stewardJob = job();
    const stewardOk = await bridge.call('/submit', 'POST', submitBody(stewardJob, { consumer: 'steward' }));
    assert.equal(stewardOk.status, 200, JSON.stringify(stewardOk.body));
    // A retry of the admitted job is not re-checked after the steward is turned off.
    bridge.setSteward(false);
    const retry = await bridge.call('/submit', 'POST', submitBody(stewardJob, { consumer: 'steward' }));
    assert.equal(retry.status, 200, `retry after steward off: ${JSON.stringify(retry.body)}`);
    assert.equal(retry.body.duplicate, true);
    const retryOmitted = await bridge.call('/submit', 'POST', submitBody(stewardJob, {}));
    assert.equal(retryOmitted.status, 200, JSON.stringify(retryOmitted.body));
    assert.equal(retryOmitted.body.duplicate, true);

    // T3: admitted only while the live route records show a qualified T3 route; the static registry label does not count.
    // The consumer is the T3 thread; delivery stays none so the test needs no live T3 host (the check reads the consumer).
    const t3Job = { consumer: 't3:thread-1234567890' };
    assert.equal(routeQualifications().find(r => r.name === 't3').qualification, 'compatibility', 'the registry label stays compatibility');
    const t3 = await refused('no T3 route record', t3Job);
    assert.match(t3.body.fix.join(' '), /route-wave qualification receipts/);
    bridge.setT3Qualified(false);
    await refused('no T3 record file', t3Job);
    bridge.setT3Qualified(true);
    await admitted('t3 route qualified in the live records', t3Job);
    bridge.setT3Qualified(false);
    await refused('t3 route no longer qualified', t3Job);

    // Session: the resume route to that same session, or a waiting caller.
    // A resume route stands only for a session the bridge can inspect, started at the Claude terminal (W2cont-R2/R8).
    const cfg = path.join(bridge.home, 'claude-terminal'), proj = path.join(cfg, 'projects', 'p'); fs.mkdirSync(proj, { recursive: true });
    const transcriptPath = path.join(proj, `${CLAUDE_ID}.jsonl`);
    fs.writeFileSync(transcriptPath, JSON.stringify({ type: 'user', entrypoint: 'cli', timestamp: '2026-01-01T00:00:00.000Z' }) + '\n');
    recordSession(defaultPath(bridge.home, '.local/share/dot-bridge'), { pid: 2_000_000_301, sessionId: CLAUDE_ID, transcriptPath, configDir: cfg });
    await admitted('session with resume route', { consumer: `session:claude:${CLAUDE_ID}`, delivery: `resume:claude:${CLAUDE_ID}` });
    await admitted('codex session with caller waiting', { consumer: 'session:codex:thr-xyz-9', caller_waiting: true });
    await refused('claude session, delivery none, no wait', { consumer: `session:claude:${CLAUDE_ID}` });
    await refused('codex session, no wait', { consumer: 'session:codex:thr-xyz-9' });
    await refused('claude session, resume route to another session', { consumer: `session:claude:${CLAUDE_ID}`, delivery: `resume:claude:${OTHER_CLAUDE_ID}` });

    // Subagent: only its own continuing offer.
    await admitted('subagent on its own offer', { consumer: `subagent:${HANDLE}`, subagent_id: HANDLE });
    await refused('subagent with no offer id', { consumer: `subagent:${OTHER_HANDLE}` });
    await refused('subagent with another offer id', { consumer: `subagent:${OTHER_HANDLE}`, subagent_id: HANDLE, overlap: true });
  } finally { await bridge.stop(); }
});

test('R-114 production admission requires a qualified T3 route', async () => {
  assert.deepEqual({ ...REACHABILITY_ENFORCED }, { steward: true, session: true, subagent: true, t3: true });
  assert.throws(() => assertConsumerReachable(`subagent:${OTHER_HANDLE}`, {}), e => e.code === 'consumer_unreachable', 'the default refuses a subagent with no matching offer');
  assert.throws(() => assertConsumerReachable('t3:thread-1234567890', {}), e => e.code === 'consumer_unreachable');
  assert.equal(assertConsumerReachable(`subagent:${OTHER_HANDLE}`, { enforced: false }), `subagent:${OTHER_HANDLE}`, 'enforced false turns every kind off');
  const bridge = await bridgeUp('http-default', { enforced: false });
  try {
    for (const extra of [{ consumer: 'steward' }, { consumer: `session:claude:${CLAUDE_ID}` }, { consumer: `subagent:${HANDLE}` }, { consumer: 't3:thread-1234567890' }]) {
      const out = await bridge.call('/submit', 'POST', submitBody(job(), extra));
      assert.equal(out.status, 400, `${extra.consumer}: ${JSON.stringify(out.body)}`);
      assert.equal(out.body.code, 'consumer_unreachable', extra.consumer);
    }
    // M-147: a placeholder name is refused at admission, before reachability, and stores nothing.
    const placeholder = await bridge.call('/submit', 'POST', submitBody(job(), { consumer: 'session:claude:current', caller_waiting: true }));
    assert.equal(placeholder.status, 400, JSON.stringify(placeholder.body));
    assert.equal(placeholder.body.code, 'invalid_consumer', JSON.stringify(placeholder.body));
    assert.equal(bridge.count(), 0, 'a refusal stores nothing');
    bridge.setT3Qualified(true);
    for (const extra of [{ consumer: 't3:thread-1234567890' }, { consumer: `subagent:${HANDLE}`, subagent_id: HANDLE }, { consumer: `session:claude:${CLAUDE_ID}`, caller_waiting: true }]) {
      const out = await bridge.call('/submit', 'POST', submitBody(job(), extra));
      assert.equal(out.status, 200, `${extra.consumer}: ${JSON.stringify(out.body)}`);
    }
    assert.equal(bridge.count(), 3);
  } finally { await bridge.stop(); }
});

test('M-062 a session its own Claude host follows (native_followed) is reachable, whether the client sealed it or the bridge decided it', async () => {
  const bridge = await bridgeUp('http-native-followed', { enforced: false });
  try {
    const sent = await bridge.call('/submit', 'POST', submitBody(job(), { consumer: `session:claude:${CLAUDE_ID}`, return_mode: 'native_followed', return_route: 'claude-transcript', return_binding_reason: 'native_follower_exclusive' }));
    assert.equal(sent.status, 200, JSON.stringify(sent.body));
    // A resume route to a recorded session that was not started at the terminal (an SDK host follows it): the bridge seals native_followed.
    const cfg = path.join(bridge.home, 'claude-sdk'), proj = path.join(cfg, 'projects', 'p'); fs.mkdirSync(proj, { recursive: true });
    const transcriptPath = path.join(proj, `${CLAUDE_ID}.jsonl`);
    fs.writeFileSync(transcriptPath, JSON.stringify({ type: 'user', entrypoint: 'sdk-cli', timestamp: '2026-01-01T00:00:00.000Z' }) + '\n');
    recordSession(defaultPath(bridge.home, '.local/share/dot-bridge'), { pid: 2_000_000_302, sessionId: CLAUDE_ID, transcriptPath, configDir: cfg });
    const decided = await bridge.call('/submit', 'POST', submitBody(job(), { consumer: `session:claude:${CLAUDE_ID}`, delivery: `resume:claude:${CLAUDE_ID}` }));
    assert.equal(decided.status, 200, JSON.stringify(decided.body));
    assert.equal(decided.body.return_record?.mode, 'native_followed', JSON.stringify(decided.body));
    assert.equal(bridge.count(), 2);
  } finally { await bridge.stop(); }
});

// R-116: the policy-routing submit never reads a client's return_mode as a verified native decision: any mode but inbox_only is
// refused before the reachability check runs, so a session consumer with no route and no waiting cannot be admitted through it.
test('a policy-routed submit naming a session consumer with a client-sealed native_followed mode is refused, storing nothing', async () => {
  const bridge = await bridgeUp('http-policy-native', { enforced: true });
  try {
    const before = bridge.count();
    for (const route of ['/submit', '/submit-preview']) {
      const out = await bridge.call(route, 'POST', submitBody(job(), { routing: { allowed_workers: ['dot'] }, consumer: `session:claude:${CLAUDE_ID}`, return_mode: 'native_followed', return_route: 'claude-transcript' }));
      assert.equal(out.status, 400, `${route}: ${JSON.stringify(out.body)}`);
      assert.match(out.body.error ?? '', /return_mode_unsupported/, route);
    }
    assert.equal(bridge.count(), before, 'nothing was stored');
  } finally { await bridge.stop(); }
});

test('a held --after job checked when held is checked again when it is released, against the current return route', async () => {
  const bridge = await bridgeUp('http-held');
  try {
    bridge.setSteward(true);
    const first = job();
    assert.equal((await bridge.call('/submit', 'POST', submitBody(first, { consumer: 'owner-digest' }))).status, 200);
    const held = job();
    const heldOut = await bridge.call('/submit', 'POST', submitBody(held, { consumer: 'steward', after: { prior_id: first.request_id, prior_token: 'owner-x' } }));
    assert.equal(heldOut.status, 200, JSON.stringify(heldOut.body));
    assert.equal(heldOut.body.status, 'held');
    bridge.setSteward(false);
    // A new held job is refused now (steward off), proving the check is live for new admissions.
    const refusedHeld = await bridge.call('/submit', 'POST', submitBody(job(), { consumer: 'steward', after: { prior_id: first.request_id, prior_token: 'owner-x' } }));
    assert.equal(refusedHeld.body.code, 'consumer_unreachable');
    // Row r091-b7-reachability-disposition: the release replay (follows for the held ID) is a new admission, so it is checked
    // against the current return route; it is refused while the steward is off and released once the steward is back.
    const replay = await bridge.call('/submit', 'POST', submitBody(held, { consumer: 'steward', follows: { prior_id: first.request_id, prior_token: 'owner-x' } }));
    assert.equal(replay.body?.code, 'consumer_unreachable', JSON.stringify(replay.body));
    bridge.setSteward(true);
    const released = await bridge.call('/submit', 'POST', submitBody(held, { consumer: 'steward', follows: { prior_id: first.request_id, prior_token: 'owner-x' } }));
    assert.notEqual(released.body?.code, 'consumer_unreachable', JSON.stringify(released.body));
    bridge.setSteward(false);
    // The same replay for an ID that was never held is checked.
    const stranger = await bridge.call('/submit', 'POST', submitBody(job(), { consumer: 'steward', follows: { prior_id: first.request_id, prior_token: 'owner-x' } }));
    assert.equal(stranger.body.code, 'consumer_unreachable', JSON.stringify(stranger.body));
  } finally { await bridge.stop(); }
});

test('a job that waits for another one is taken from a followed Claude session like any other', async () => {
  const bridge = await bridgeUp('http-held-followed');
  try {
    const first = job();
    assert.equal((await bridge.call('/submit', 'POST', submitBody(first, { consumer: 'owner-digest' }))).status, 200);
    const reader = { consumer: `session:claude:${CLAUDE_ID}` }, followed = { return_mode: 'native_followed', return_route: 'claude-transcript' };
    const prior = { prior_id: first.request_id, prior_token: 'owner-x' };
    const alone = await bridge.call('/submit', 'POST', submitBody(job(), { ...reader, after: prior }));
    assert.equal(alone.body.code, 'consumer_unreachable', 'a session that nothing follows is still refused');
    const held = job();
    const out = await bridge.call('/submit', 'POST', submitBody(held, { ...reader, ...followed, after: prior }));
    assert.equal(out.body.status, 'held', JSON.stringify(out.body));
  } finally { await bridge.stop(); }
});

// The real CLI against a real bridge, inside a Claude session.
function cli(bridge, args, extra = {}) {
  return new Promise(resolve => {
    const env = { ...bridge.env, CLAUDE_CODE_SESSION_ID: CLAUDE_ID, ...extra };
    const child = spawn(process.execPath, ['bin/dalan.mjs', ...args], { cwd: repo, env });
    let stdout = '', stderr = '';
    child.stdout.on('data', b => { stdout += b; }); child.stderr.on('data', b => { stderr += b; });
    const timer = setTimeout(() => child.kill('SIGKILL'), 20000);
    child.on('close', code => { clearTimeout(timer); resolve({ code, stdout, stderr }); }); child.stdin.end('');
  });
}
const cliSubmit = (...more) => ['submit', '--json', '--brief', 'Say hi.', '--execution', 'none', '--consumer-ignored-placeholder', ...more].filter(a => a !== '--consumer-ignored-placeholder');

test('the CLI in a Claude session: --wait is admitted, --deliver none without waiting is refused, a T3 thread follows the live record', async () => {
  const bridge = await bridgeUp('cli-reachable');
  try {
    // --wait: admitted (the wait then times out on the unclaimed job; what matters is the submit was accepted and stored).
    const before = bridge.count();
    const waited = await cli(bridge, [...cliSubmit('--wait', '--timeout', '2')]);
    assert.doesNotMatch(waited.stderr + waited.stdout, /consumer_unreachable/, waited.stderr + waited.stdout);
    assert.equal(bridge.count(), before + 1, 'the waiting submit was stored');

    const none = await cli(bridge, [...cliSubmit('--deliver', 'none')]);
    assert.notEqual(none.code, 0);
    assert.match(none.stderr + none.stdout, /consumer_unreachable/);
    assert.equal(JSON.parse(none.stdout || none.stderr.slice(none.stderr.indexOf('{'))).code, 'consumer_unreachable', 'the JSON error carries the code at top level');
    assert.match(JSON.parse(none.stderr).fix.join(' '), /--consumer owner-digest/, 'the refusal names owner-digest (what dalan_submit return_to none sends)');
    assert.ok(JSON.parse(none.stderr).error.endsWith(`\n${GO_ON}`), '--json refusal message ends with the go-on line');
    // The MCP dalan_submit error is this CLI JSON error passed through cliError; it must show the same line.
    const mcp = cliError({ code: none.code, stdout: none.stdout, stderr: none.stderr }, 'submit', 'req_m062b');
    assert.equal(mcp.isError, true);
    assert.ok(mcp.value.error.endsWith(`\n${GO_ON}`), 'MCP dalan_submit refusal ends with the go-on line');
    assert.equal(bridge.count(), before + 1, 'the refusal stored nothing');

    // Terminal (non-JSON) output shows the go-on line in the message itself.
    const terminal = await cli(bridge, ['submit', '--brief', 'Say hi.', '--execution', 'none', '--deliver', 'none']);
    assert.notEqual(terminal.code, 0);
    assert.ok((terminal.stderr + terminal.stdout).includes(`\n${GO_ON}\n`), terminal.stderr + terminal.stdout);
    assert.equal(bridge.count(), before + 1, 'the terminal refusal stored nothing');

    // M-062b: owner-digest stays always admitted where the same unverifiable-session submit is refused above.
    const digest = await cli(bridge, [...cliSubmit('--deliver', 'none', '--consumer', 'owner-digest')]);
    assert.doesNotMatch(digest.stderr + digest.stdout, /consumer_unreachable/, digest.stderr + digest.stdout);
    assert.equal(bridge.count(), before + 2, 'the owner-digest submit was stored');

    const t3 = ['--consumer', 't3:thread-1234567890'];
    const t3Refused = await cli(bridge, cliSubmit(...t3));
    assert.match(t3Refused.stderr + t3Refused.stdout, /consumer_unreachable/);
    assert.equal(bridge.count(), before + 2);
    bridge.setT3Qualified(true);
    const t3Admitted = await cli(bridge, cliSubmit(...t3));
    assert.doesNotMatch(t3Admitted.stderr + t3Admitted.stdout, /consumer_unreachable/, t3Admitted.stderr + t3Admitted.stdout);
    assert.equal(bridge.count(), before + 3);
  } finally { await bridge.stop(); }
});

test('dalan_work_offer with return_to none in an agent session names the subagent as consumer; with a bound route the session stays', async () => {
  const saved = process.env.CLAUDE_CODE_SESSION_ID, savedConsumer = process.env.DALAN_CONSUMER;
  process.env.CLAUDE_CODE_SESSION_ID = CLAUDE_ID;
  delete process.env.DALAN_CONSUMER; // a consumer named in the environment comes before the session, so the runner's must not leak in
  try {
    const sent = [];
    const run = createRequesterWorkRoute({
      credential: () => 'fixture owner',
      returnRoute: value => value ?? 'none',
      capture: () => { throw new Error('no capture expected'); },
      call: async (route, { payload } = {}) => {
        if (route !== '/submit') return { subagent_id: new URL(route, 'http://fixture.invalid').searchParams.get('id'), work: [] };
        sent.push(payload);
        return { request_id: payload.assignment.request_id, subagent_id: payload.subagent_id, status: 'queued' };
      },
    });
    const assignment = id => ({ request_id: id, schema_version: 2, brief: 'Review fixture.', inputs: [], execution_scope: 'read-only', expected_output: 'report' });
    const first = await run('dalan_work_offer', { assignment: assignment('reach_offer_none_1215'), return_to: 'none', action: 'read it' });
    assert.equal(sent.length, 1, JSON.stringify(first.structuredContent ?? first).slice(0, 600));
    assert.equal(sent[0].delivery, 'none');
    assert.equal(sent[0].consumer, `subagent:${sent[0].subagent_id}`);
    await run('dalan_work_offer', { assignment: assignment('reach_offer_bound_1215'), return_to: `resume:claude:${CLAUDE_ID}`, action: 'read it' });
    assert.equal(sent[1].consumer, `session:claude:${CLAUDE_ID}`);
    await run('dalan_work_offer', { assignment: assignment('reach_offer_named_1215'), return_to: 'none', consumer: 'owner-digest', action: 'read it' });
    assert.equal(sent[2].consumer, 'owner-digest', 'an explicit consumer wins');
  } finally {
    if (saved === undefined) delete process.env.CLAUDE_CODE_SESSION_ID; else process.env.CLAUDE_CODE_SESSION_ID = saved;
    if (savedConsumer !== undefined) process.env.DALAN_CONSUMER = savedConsumer;
  }
});
