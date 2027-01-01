// `dalan connect approve CODE` with no matching attempt names the likely causes and the fix.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { syncBuiltinESMExports } from 'node:module';
import { runInNewContext } from 'node:vm';
import * as connect from '../src/connect-cli.mjs';
import { parseWorkers, destinationDisclosure, destinationDifferences, workerDestinationDeclarations } from '../src/workers.mjs';
import { formatStatusSummary } from '../src/status-summary.mjs';
const { connectCommand } = connect;

test('committed connection gets a fresh callback budget without re-approval', async () => {
  const source = readFileSync(new URL('../src/connect-cli.mjs', import.meta.url), 'utf8');
  const code = source.slice(source.indexOf('async function confirmAsShown('), source.indexOf('\nexport async function connectCommand('))
    .replace(/^export /gm, '');
  const first = { aborted: false }, second = { aborted: false };
  let timers = 0, approvals = 0, callbacks = 0;
  const origin = 'https://bridge.example.invalid';
  const redirect = 'http://127.0.0.1:19000/callback';
  const interaction = new URL(origin + '/fixture/interaction/fixture001');
  const callback = new URL(redirect);
  const pending = { authorization_endpoint_fingerprint: 'fixture', window: { worker: 'local' },
    pending: [{ interaction_fingerprint: 'fixture', worker: 'local', native: true, redirect_uri: redirect, code: 'fixture', scopes: ['dot-bridge.read'], plan_digest: 'b'.repeat(64) }] };
  const complete = runInNewContext(code + '\ncompleteLocalConnection', {
    URL, fingerprint: () => 'fixture', authorityEndpoint: () => 'fixture', isLocalRedirect: () => true,
    q: JSON.stringify, formatPending: () => '', humanSeam: { interactive: () => true, show() {}, typed: async (_prompt, expected) => expected },
    requireHuman: (await import('../src/human-confirmation.mjs')).requireHuman,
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
  const request = async route => route === '/connect/pending' ? { window: { worker: 'local', expires_at: 'later' }, pending: [] } : route.startsWith('/connect/approved') ? { approved: null } : assert.fail(`unexpected request ${route}`);
  const options = new Map([['--worker', 'local']]);
  await assert.rejects(connectCommand(['approve', 'ABCD-EFGH-JKLM-NPQR-STUV-WXYZ-23', '--worker', 'local'], { request, operator: () => 'key', option: name => options.get(name) ?? null, json: false }), error => {
    assert.match(error.message, /^No pending pairing matches this code\./);
    assert.match(error.message, /attempts last 10 minutes/);
    assert.match(error.message, /expired/);
    assert.match(error.message, /mistyped/);
    assert.match(error.message, /start the sign-in again in the client/i);
    assert.match(error.message, /dalan connect pending/);
    assert.doesNotMatch(error.message, /connect start/);
    return true;
  });
});

test('after the window closes, approval tells the owner to reopen it before signing in again', async () => {
  const request = async route => route === '/connect/pending' ? { window: null, pending: [] }
    : route === '/connect/approved' ? { approved: null } : assert.fail(`unexpected request ${route}`);
  await assert.rejects(connectCommand(['approve', 'ABCD-EFGH-JKLM-NPQR-STUV-WXYZ-23', '--worker', 'local'], {
    request, operator: () => 'key', option: name => name === '--worker' ? 'local' : null, json: false,
  }), /dalan connect --worker local .*connect start, when the agent uses the private link.*sign in again/i);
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
    code: 'ABCD-EFGH-JKLM-NPQR-STUV-WXYZ-23', worker: 'local', expires_in_seconds: 30, native: true,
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
    const args = ['approve', 'ABCD-EFGH-JKLM-NPQR-STUV-WXYZ-23', '--worker', 'local', '--preview', ...extra];
    const option = flag => args.includes(flag) ? args[args.indexOf(flag) + 1] : null;
    const out = await connectCommand([...args], { request, operator: () => 'fixture-private-operator', option, json });
    assert.doesNotMatch(JSON.stringify(out), /ABCD-EFGH-JKLM-NPQR-STUV-WXYZ-23|fixture-private|fixture-callback|127\.0\.0\.1|queued-fixture-body/);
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

    // Two sign-ins at once: the person is told how to tell them apart, and never to take the newest.
    const second = { ...pairing, code: 'ZYXW-VTSR-QPNM-LKJH-GFED-CBA9-87' };
    const several = (await preview({ window, pending: [pairing, second] }, { ...list, connections: [revoked] })).out.result;
    assert.equal(several.status, 'relink');
    assert.match(several.message, /More than one sign-in is waiting\. Approve only the code that your own browser page or "dalan worker run" terminal, or your teammate's, shows, even if it is not the newest\./);
    assert.doesNotMatch(several.message, /approve the newest|ZYXW/);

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

test('owner pairing and status show declared destinations without treating them as verified', async () => {
  const config={
    default_execution:'worker',
    workers:{alpha:{destination:{
      operator:'Fixture operator',provider:'Fixture provider',data_categories:['result','assignment','result'],
      retention:'Fixture retention',training:'Fixture training',terms:'Fixture terms',
    }},beta:{}},
  };
  const options={builtin:true,builtinConnectionIds:()=>['fixture-connection']};
  const profile=(region=null)=>parseWorkers({
    ...config,workers:{...config.workers,alpha:{destination:{...config.workers.alpha.destination,region}}},
  },options);
  const noRegion=destinationDisclosure(profile(),'alpha','worker');
  // Read before the region feature on the pinned baseline, for the same fixture bytes/connection.
  assert.equal(noRegion.revision,'sha256:765ca2df4463969765cbed57b11cca2b280fb2e4be79081aef7ba6c93e8eda28');
  assert.equal(noRegion.revision,destinationDisclosure(parseWorkers(config,options),'alpha','worker').revision);
  assert.equal(noRegion.assurance.region,'unknown');
  const current=profile('Fixture region');
  const declared=destinationDisclosure(current,'alpha','worker');
  assert.equal(declared.assurance.region,'declared');
  assert.notEqual(declared.revision,noRegion.revision);
  const edited=destinationDisclosure(profile('Other fixture region'),'alpha','worker');
  assert.notEqual(declared.revision,edited.revision);
  assert.deepEqual(destinationDifferences(declared,edited),[{field:'region',approved:'Fixture region',current:'Other fixture region'}]);
  for(const invalid of ['', '  ', 42, 'x'.repeat(2049)]) assert.throws(()=>profile(invalid),/destination\.region/);

  const worker_destinations=workerDestinationDeclarations(current);
  assert.deepEqual(worker_destinations.alpha,{
    operator:'Fixture operator',provider:'Fixture provider',data_categories:['assignment','result'],
    retention:'Fixture retention',training:'Fixture training',terms:'Fixture terms',region:'Fixture region',
  });
  assert.deepEqual(worker_destinations.beta,Object.fromEntries(Object.keys(worker_destinations.alpha).map(key=>[key,'undeclared'])));
  const pairing={window:{worker:'alpha'},worker_destinations};
  const argv=['start','--worker','alpha'];
  let requested=0;
  const out=await connectCommand([...argv],{
    request:async (route,method,body) => {
      requested++;
      assert.deepEqual([route,method,body],['/connect/start','POST',{worker:'alpha'}]);
      return pairing;
    },
    option:flag=>flag==='--worker'?'alpha':null,operator:()=> 'fixture-operator',json:false,
  });
  assert.equal(requested,1);
  assert.deepEqual(out.result,pairing);
  assert.notEqual(out.plain,true,'the existing pairing command retains its JSON display');

  const context={home:'/fixture',now:0,envHome:'/fixture'};
  const status=formatStatusSummary({worker_destinations},context);
  const alpha=status.split('\n').find(line=>line.startsWith('Worker alpha destination'));
  const beta=status.split('\n').find(line=>line.startsWith('Worker beta destination'));
  assert.match(alpha,/declarations \(not verified\).*provider: "Fixture provider".*region: "Fixture region"/);
  const forged=formatStatusSummary({worker_destinations:{alpha:{...worker_destinations.alpha,operator:'Op · region: eu-fake'}}},context);
  assert.match(forged,/operator: "Op · region: eu-fake"/,'a declared value cannot pose as another field');
  assert.equal(beta.match(/undeclared/g).length,7);
  assert.match(formatStatusSummary({worker_destinations_state:'unavailable'},context),/Worker destination declarations: unavailable/);
  const multiline={...worker_destinations,alpha:{...worker_destinations.alpha,operator:'Name\nNext line'}};
  const rendered=formatStatusSummary({worker_destinations:multiline},context);
  assert.match(rendered,/operator: "Name\\nNext line"/);
  assert.doesNotMatch(rendered,/\nNext line/);
});
