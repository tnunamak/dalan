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
import { assertConsumerReachable, CONSUMER_UNREACHABLE, READER_REACHABILITY } from '../src/consumer.mjs';
import { defaultPath } from '../src/paths.mjs';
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

async function bridgeUp(name) {
  const home = fresh(name);
  const env = { ...scrub(home), DALAN_LEGACY_PROFILE: '1', DOT_BRIDGE_PORT: '0', DOT_BRIDGE_ALLOW_INSECURE_PUBLIC: '1', DOT_BRIDGE_BIND_HOST: '127.0.0.1', DOT_BRIDGE_T3_DRY_RUN: '1', DALAN_HOST_CHECKS: '0' };
  const socket = path.join(home, '.local/share/dalan/admin.sock');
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
  const count = () => { const s = new Store(path.join(home, '.local/share/dalan/bridge.db')); try { return s.db.prepare('SELECT count(*) n FROM assignments').get().n; } finally { s.db.close(); } };
  const setSteward = enabled => {
    const file = defaultPath(home, '.config/dot-bridge', 'service-install.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ home, unit: 'dalan-test', steward: enabled }), { mode: 0o600 });
  };
  return { home, call, stop, count, setSteward };
}
const submitBody = (assignment, extra = {}) => ({ assignment, owner_token: 'owner-x', delivery: 'none', execution: 'none', action: 'read the result', ...extra });

test('the reachability table names one rule per consumer kind', () => {
  assert.deepEqual(Object.keys(READER_REACHABILITY).sort(), ['owner-digest', 'session', 'steward', 'subagent', 't3', 'unnamed-legacy']);
  assert.equal(CONSUMER_UNREACHABLE, 'consumer_unreachable');
  // The T3 route's qualification is the value /status shows; the admitted case is the qualified one.
  assert.equal(assertConsumerReachable('t3:thread-1234567890', { t3RouteQualified: true }), 't3:thread-1234567890');
  assert.throws(() => assertConsumerReachable('t3:thread-1234567890', { t3RouteQualified: false }),
    e => e.code === 'consumer_unreachable' && /--wait/.test(e.fix.join(' ')) && /owner-digest/.test(e.fix.join(' ')) && /qualified T3 route/.test(e.fix.join(' ')));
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

    // T3: admitted only while the route is qualified; this bridge's route qualification is what /status shows.
    const t3Qualified = routeQualifications().some(r => r.name === 't3' && r.qualification === 'qualified');
    if (t3Qualified) await admitted('t3 route qualified', { consumer: 't3:thread-1234567890', delivery: 't3:thread-1234567890' });
    else {
      const t3 = await refused('t3 route not qualified', { consumer: 't3:thread-1234567890', delivery: 't3:thread-1234567890' });
      assert.match(t3.body.fix.join(' '), /qualified T3 route/);
    }

    // Session: the resume route to that same session, or a waiting caller.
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
