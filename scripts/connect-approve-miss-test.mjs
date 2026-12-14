// `dalan connect approve CODE` with no matching attempt names the likely causes and the fix.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { runInNewContext } from 'node:vm';
import * as connect from '../src/connect-cli.mjs';
const { connectCommand } = connect;

test('committed connection gets a fresh callback budget without re-approval', async () => {
  const source = readFileSync(new URL('../src/connect-cli.mjs', import.meta.url), 'utf8');
  const code = source.slice(source.indexOf('async function completeLocalConnection('), source.indexOf('\nexport async function connectCommand('))
    .replace(/^export /gm, '');
  const first = { aborted: false }, second = { aborted: false };
  let timers = 0, approvals = 0, callbacks = 0;
  const origin = 'https://bridge.example.invalid';
  const redirect = 'http://127.0.0.1:19000/callback';
  const interaction = new URL(origin + '/fixture/interaction/fixture001');
  const callback = new URL(redirect);
  const pending = { authorization_endpoint_fingerprint: 'fixture', window: { worker: 'local' },
    pending: [{ interaction_fingerprint: 'fixture', worker: 'local', native: true, redirect_uri: redirect, code: 'fixture' }] };
  const complete = runInNewContext(code + '\ncompleteLocalConnection', {
    URL, fingerprint: () => 'fixture', authorityEndpoint: () => 'fixture', isLocalRedirect: () => true,
    q: JSON.stringify,
    AbortSignal: { timeout: () => (++timers === 1 ? first : second) },
    interactionBrowser: (_issuer, initial) => async (url, phase = initial) => {
      if (phase.aborted) throw new Error('fixture deadline expired');
      return url.pathname === '/fixture/auth' ? { step: interaction } : url === interaction && approvals === 0 ? { status: 200 } : { step: callback };
    },
    nextUrl: reply => reply.step, sameLocalCallback: value => value === callback,
    sendLocalCallback: async (_url, phase) => { assert.equal(phase, second); callbacks += 1; },
  });
  const result = await complete(origin + '/fixture/auth?redirect_uri=' + encodeURIComponent(redirect), 'local', false,
    async route => {
      if (route === '/connect/pending') return pending;
      assert.equal(route, '/connect/approve'); approvals += 1; first.aborted = true;
      return { connection_id: 'fixture-committed' };
    }, () => ({}));
  assert.equal(result.connection_id, 'fixture-committed');
  assert.equal(timers, 2);
  assert.equal(approvals, 1);
  assert.equal(callbacks, 1);
});

test('a code that matches no pending pairing names expiry, a mistyped code and the fix', async () => {
  const request = async route => route === '/connect/pending' ? { window: { worker: 'local', expires_at: 'later' }, pending: [] } : assert.fail(`unexpected request ${route}`);
  const options = new Map([['--worker', 'local']]);
  await assert.rejects(connectCommand(['approve', 'ABCD-EFGH', '--worker', 'local'], { request, operator: () => 'key', option: name => options.get(name) ?? null, json: false }), error => {
    assert.match(error.message, /^No pending pairing matches this code\./);
    assert.match(error.message, /attempts last 10 minutes/);
    assert.match(error.message, /expired/);
    assert.match(error.message, /mistyped/);
    assert.match(error.message, /start the sign-in again in the client/i);
    assert.match(error.message, /dalan connect pending/);
    return true;
  });
});

test('notification failure reports the committed connection without retrying or exposing transport detail', async () => {
  const approval = { connection_id: 'conn_fixture' };
  let calls = 0;
  await assert.rejects(async () => connect.notifyCommittedApproval(approval, async () => {
    calls++;
    throw new Error('private fixture transport detail');
  }), error => {
    assert.equal(error.name, 'PostApprovalCallbackError');
    assert.equal(error.code, 'post_approval_callback_failed');
    assert.equal(error.connection_id, approval.connection_id);
    assert.match(error.message, /Approval is already committed.*conn_fixture/);
    assert.match(error.message, /dalan connect list.*do not approve again/);
    assert.doesNotMatch(error.message, /private fixture transport detail/);
    return true;
  });
  assert.equal(calls, 1);
});


test('pairing preview classifies only the requested live worker and never writes or contacts a client', async t => {
  const now = Date.now();
  const window = { worker: 'local', expires_at: new Date(now + 90_000).toISOString() };
  const pairing = {
    code: 'ABCD-EFGH', worker: 'local', expires_in_seconds: 30, native: true,
    redirect_uri: 'http://127.0.0.1:19000/fixture-callback', resource: 'fixture-private-resource',
    client_id: 'fixture-private-client', interaction_fingerprint: 'fixture-private-fingerprint',
  };
  const active = { worker: 'local', connection_id: 'fixture-private-connection', revoked_at: null };
  const revoked = { ...active, connection_id: 'fixture-private-retired', revoked_at: new Date(now - 30_000).toISOString() };
  const pending = { window, pending: [pairing] };
  const list = { window, connections: [] };
  const routes = ['/connect/pending', '/connect/list'];
  const onlyPending = routes.slice(0, 1);
  const preview = async (pendingReply, listReply, { json = true, extra = [] } = {}) => {
    const calls = [];
    const request = async (route, method, body) => {
      calls.push({ route, method, body });
      if (method !== 'GET' || body !== null) assert.fail('pairing preview attempted a write');
      if (route === '/connect/pending') return pendingReply;
      if (route !== '/connect/list') assert.fail('pairing preview used an unrelated route');
      if (listReply instanceof Error) throw listReply;
      return listReply;
    };
    const args = ['approve', 'ABCD-EFGH', '--worker', 'local', '--preview', ...extra];
    const option = flag => args.includes(flag) ? args[args.indexOf(flag) + 1] : null;
    const out = await connectCommand([...args], { request, operator: () => 'fixture-private-operator', option, json });
    assert.doesNotMatch(JSON.stringify(out), /ABCD-EFGH|fixture-private|fixture-callback|127\.0\.0\.1|queued-fixture-body/);
    assert.ok(calls.every(call => call.method === 'GET' && call.body === null));
    return { out, calls: calls.map(c => c.route) };
  };

  let clientRequests = 0;
  const forbidden = () => {
    clientRequests++;
    throw new Error('pairing preview attempted a client request');
  };
  t.mock.method(http, 'request', forbidden);
  t.mock.method(https, 'request', forbidden);
  t.mock.method(globalThis, 'fetch', forbidden);
  syncBuiltinESMExports();
  try {
    const cases = [
      ['first_link', pending, { ...list, connections: [{ ...active, worker: 'other' }] }, routes],
      ['replacement', pending, { ...list, connections: [{ ...active, brief: 'queued-fixture-body' }, revoked] }, routes],
      ['relink', pending, { ...list, connections: [revoked] }, routes],
      ['superseded', { window, pending: [{ ...pairing, superseded: true, superseded_by: 'fixture-private-code' }] }, list, onlyPending],
      ['no_match_or_expired', { window, pending: [{ ...pairing, expires_in_seconds: 0 }] }, list, onlyPending],
      ['no_match_or_expired', { window, pending: [{ ...pairing, worker: 'other' }] }, list, onlyPending],
      ['no_match_or_expired', { window: { ...window, worker: 'other' }, pending: [pairing] }, list, onlyPending],
      ['no_match_or_expired', { window, pending: [] }, list, onlyPending],
      ['unknown', { window, pending: [pairing, pairing] }, list, onlyPending],
      ['unknown', pending, { ...list, window: { ...window, expires_at: new Date(now + 91_000).toISOString() } }, routes],
      ['unknown', pending, { ...list, connections: [{ ...active, revoked_at: undefined }] }, routes],
      ['unknown', pending, { ...list, connections: [active, { ...active, connection_id: 'fixture-private-duplicate' }] }, routes],
      ['unknown', pending, new Error('fixture-private-socket'), routes],
    ];
    for (const [status, pendingReply, listReply, expectedRoutes] of cases) {
      const { out, calls } = await preview(pendingReply, listReply);
      assert.deepEqual(Object.keys(out.result).sort(), ['message', 'read_only', 'status']);
      assert.equal(out.result.status, status);
      assert.equal(out.result.read_only, true);
      assert.match(out.result.message, /Nothing was approved\. This preview does not verify client identity\./);
      assert.deepEqual(calls, expectedRoutes, status);
    }

    const { out, calls } = await preview(pending, { ...list, connections: [active] },
      { json: false, extra: ['--replace', '--confirm-redirect', pairing.redirect_uri] });
    assert.deepEqual(calls, routes);
    assert.equal(out.plain, true);
    assert.match(out.result, /Replacement:.*already queued briefs.*Nothing was approved/);
    assert.equal(clientRequests, 0);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test('preview-only flag cannot start or complete a pairing', async () => {
  for (const subcommand of ['start', 'complete', 'stop', 'revoke', 'list']) {
    await assert.rejects(connectCommand([subcommand, '--preview'], {
      request: async () => assert.fail('a non-approve command performed an operation in preview mode'),
      operator: () => assert.fail('a non-approve preview requested owner credentials'),
      option: () => null, json: false,
    }), /--preview is only valid for connect approve/);
  }
});
