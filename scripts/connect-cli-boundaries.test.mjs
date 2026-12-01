import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { connectCommand } from '../src/connect-cli.mjs';

const run = (args, request, json = true) => connectCommand(args, {
  request,
  json,
  operator: () => 'fixture-key',
  option: name => args.includes(name) ? args[args.indexOf(name) + 1] : null,
});

test('unused and duplicate flags and out-of-range pairing minutes fail before an owner request', async () => {
  for (const args of [
    ['start', '--worker', 'local', '--rotate'],
    ['stop', '--replace'],
    ['reset', '--json', '--json'],
    ['start', '--worker', 'local', '--worker', 'other'],
    ['start', '--worker', 'local', '--minutes', '61'],
  ]) {
    await assert.rejects(run(args, () => assert.fail('owner route called')), /does not accept|duplicate|1 to 60/);
  }
});

test('an unsaved rotation identifies the committed change and how to retrieve the current URL', async t => {
  const home = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'dalan-connect-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  t.mock.method(os, 'homedir', () => home);
  fs.mkdirSync(path.join(home, '.config', 'dalan'), { recursive: true, mode: 0o700 });
  const file = path.join(home, '.config', 'dalan', 'signal-url.local');
  fs.mkdirSync(file);
  const request = async (_route, _method, { rotate }) => ({ worker: 'local', rotated: rotate, url: 'https://fixture.test/inert' });
  await assert.rejects(run(['signal-token', '--worker', 'local', '--rotate'], request), error => {
    assert.match(error.message, /rotated.*could not save/i);
    assert.match(error.message, /dalan connect signal-token --worker local/);
    assert.doesNotMatch(error.message, /fixture\.test/);
    return true;
  });
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['signal-url.local']);
  fs.rmdirSync(file);
  const { result } = await run(['signal-token', '--worker', 'local'], request);
  assert.equal(result.rotated, false);
  assert.equal(fs.readFileSync(file, 'utf8'), 'https://fixture.test/inert\n');
});

function interactionFixture(t, { redirect = 'http://127.0.0.1:1/cb', cookies = [], lostApproval = false, failedCallback = false } = {}) {
  const issuer = 'https://bridge.example.test/oauth';
  const state = 'test-state', uid = 'test-interaction';
  const auth = new URL(issuer + '/auth');
  auth.searchParams.set('redirect_uri', redirect);
  auth.searchParams.set('state', state);
  const interaction = issuer + '/interaction/' + uid;
  const fingerprint = text => createHash('sha256').update(text).digest('base64url');
  const pairing = { code: 'ABCD-EFGH', worker: 'local', native: true, redirect_uri: redirect, interaction_fingerprint: fingerprint(uid) };
  const approval = { connection_id: 'fixture-approved-id', replaced: 'fixture-old-id' };
  let gets = 0;
  const approvalCalls = [];
  const request = async (route, _method, body) => {
    if (route === '/connect/pending') return {
      authorization_endpoint_fingerprint: fingerprint(issuer + '/auth'),
      window: { worker: 'local' },
      pending: [pairing],
    };
    if (route === '/connect/approve') {
      approvalCalls.push(body);
      if (lostApproval) throw new Error('test lost approval response');
      return approval;
    }
    assert.equal(route, '/connect/approval-status');
    assert.deepEqual(body, { code: pairing.code, worker: pairing.worker, interaction_fingerprint: pairing.interaction_fingerprint });
    return { connection_id: approval.connection_id, state: 'approved' };
  };
  t.mock.method(globalThis, 'fetch', async url => {
    const step = ++gets % 3;
    if (step === 1) {
      const headers = new Headers({ location: interaction });
      for (const cookie of cookies) headers.append('set-cookie', cookie);
      return new Response(null, { status: 302, headers });
    }
    assert.equal(String(url), interaction);
    if (step === 2) return new Response(null, { status: 200 });
    if (failedCallback) return new Response(null, { status: 410 });
    return new Response(null, { status: 302, headers: { location: redirect + '?code=inert-code&state=' + state } });
  });
  return { complete: (json = true) => run(['complete', auth.href, '--worker', 'local', '--replace'], request, json), approvalCalls, gets: () => gets };
}

test('an oversized interaction cookie header is refused before a second request', async t => {
  const fixture = interactionFixture(t, { cookies: ['a=' + 'a'.repeat(5000), 'b=' + 'b'.repeat(5000)] });
  await assert.rejects(fixture.complete(), /authorization cookies exceed/);
  assert.equal(fixture.gets(), 1);
});

test('lost approval response is reconciled by exact pairing without another approval', async t => {
  const fixture = interactionFixture(t, { lostApproval: true });
  await assert.rejects(fixture.complete(), /fixture-approved-id.*check.*before retrying/i);
  assert.equal(fixture.approvalCalls.length, 1);
});

test('refused local callback reports the approved and replaced connection IDs', async t => {
  const fixture = interactionFixture(t);
  await assert.rejects(fixture.complete(), /fixture-approved-id.*fixture-old-id.*check.*before retrying/i);
  assert.equal(fixture.approvalCalls.length, 1);
});

test('missing callback after approval reports the approved connection ID', async t => {
  const fixture = interactionFixture(t, { failedCallback: true });
  await assert.rejects(fixture.complete(), /fixture-approved-id.*check.*before retrying/i);
});

test('loopback redirect response acknowledges callback delivery with client completion unconfirmed', async t => {
  const callback = http.createServer((_req, res) => res.writeHead(302, { location: '/next' }).end());
  t.after(() => new Promise(resolve => callback.close(resolve)));
  await new Promise(resolve => callback.listen(0, '127.0.0.1', resolve));
  const fixture = interactionFixture(t, { redirect: `http://127.0.0.1:${callback.address().port}/cb` });
  assert.deepEqual((await fixture.complete()).result, {
    connection_id: 'fixture-approved-id',
    replaced: 'fixture-old-id',
    status: 'callback_delivered',
  });
  assert.match((await fixture.complete(false)).result, /callback delivered.*confirm.*in the client/i);
});
