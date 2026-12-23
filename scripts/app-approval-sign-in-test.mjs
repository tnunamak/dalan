#!/usr/bin/env node
// A lender signs in with its own key (docs/app-approval.md): passes, the check of each request, clocks, and a Dalan without the
// line. Against real Dalan processes. The audience tests also guard the one method of oidc-provider that src/as.mjs overrides.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import test, { after, before, describe } from 'node:test';
import { claimQueued } from '../src/demo-worker.mjs';
import { appWorld, assertionFields, claimsOf, job, lender, lenderKey, pass, passRequest, rpc, session, statement, submitJob, tokenRequest } from '../src/test-support/app-line-fixture.mjs';

const golden = JSON.parse(fs.readFileSync(new URL('../test-fixtures/app-approval/sign-in-metadata-without-line.json', import.meta.url), 'utf8'));
const cleanups = [];
const hooks = { after: fn => cleanups.push(fn) };
const cleanUp = async () => { while (cleanups.length) await cleanups.pop()(); };

async function approved(world, app, one = lender()) {
  const answer = await app.approve(one);
  assert.equal(answer.ok, true, JSON.stringify(answer));
  return { one, approval: answer };
}
async function inWorld(options) {
  const world = await appWorld(hooks, options);
  const app = await world.start();
  await app.standing();
  return { world, app };
}
const refusedPass = answer => { assert.ok(answer.status === 400 || answer.status === 401, JSON.stringify(answer)); assert.equal(answer.body.access_token, undefined); };
const lists = async (world, approval, token) => (await rpc(world, approval.work_path, token, 'tools/list')).status;

describe('a lender signs in with its key', () => {
  let world, app, a, b;
  const secrets = [];
  before(async () => {
    ({ world, app } = await inWorld());
    a = await approved(world, app);
    b = await approved(world, app, lender('lender-b1', 'circle-2'));
  });
  after(cleanUp);
  const ask = (who, options) => passRequest(world, who.approval, who.one, options);

  test('a pass lasts ten minutes and works that worker\'s jobs', async () => {
    const answer = await ask(a);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.deepEqual(Object.keys(answer.body).sort(), ['access_token', 'expires_in', 'token_type']);
    assert.equal(answer.body.expires_in, 600);
    assert.equal(answer.body.token_type, 'Bearer');
    secrets.push(answer.body.access_token);
    const id = submitJob(world, 'lender-a1');
    const call = await session(world, a.approval, answer.body.access_token);
    const { claim_id } = await claimQueued(call, id, 'lender');
    await call('progress', { request_id: id, claim_id, note: 'thinking' });
    await call('finish', { request_id: id, claim_id, outcome: 'completed', summary: 'Green.', result: 'Green.' });
    assert.equal(job(world, id).status, 'finished');
  });

  test('a pass for one worker cannot work another worker\'s job', async () => {
    const id = submitJob(world, 'lender-a1');
    const call = await session(world, b.approval, await pass(world, b.approval, b.one));
    assert.deepEqual((await call('list_pending', {})).assignments.map(row => row.request_id), []);
    await assert.rejects(call('claim', { request_id: id, claimant: 'lender' }));
    assert.equal(job(world, id).status, 'queued');
  });

  test('the statement must name exactly the value of this installation', async () => {
    const issuer = `${world.origin}/${world.secret()}/oauth`;
    const other = `urn:dalan:installation:${randomUUID()}`;
    for (const aud of [issuer, `${issuer}/token`, other, [a.approval.audience], [a.approval.audience, issuer], [issuer], `${a.approval.audience} `])
      refusedPass(await ask(a, { claims: { aud } }));
    assert.equal((await ask(a)).status, 200);
  });

  test('a statement used twice is refused, also when both arrive together', async () => {
    const assertion = statement(a.one.privateKey, claimsOf(a.approval));
    secrets.push(assertion);
    const send = () => tokenRequest(world, a.approval.token_path, assertionFields(assertion));
    const answers = await Promise.all([send(), send(), send()]);
    assert.deepEqual(answers.map(answer => answer.status).filter(status => status === 200), [200], JSON.stringify(answers.map(x => x.body)));
    refusedPass(await send());
  });

  test('another key is refused', async () => {
    refusedPass(await ask(a, { signer: lenderKey().privateKey }));
  });

  test('the right key with another worker\'s name is refused', async () => {
    refusedPass(await passRequest(world, b.approval, a.one));
    refusedPass(await ask(a, { claims: { sub: b.approval.client_id } }));
    refusedPass(await ask(a, { claims: { iss: b.approval.client_id } }));
    refusedPass(await ask(a, { fields: { client_id: b.approval.client_id } }));
  });

  test('a statement that is not signed, has no end or no one-use mark is refused', async () => {
    const [header, claims] = statement(a.one.privateKey, claimsOf(a.approval), { alg: 'none' }).split('.');
    refusedPass(await tokenRequest(world, a.approval.token_path, assertionFields(`${header}.${claims}.`)));
    refusedPass(await ask(a, { claims: { exp: undefined } }));
    refusedPass(await ask(a, { claims: { jti: undefined } }));
  });

  test('a lender whose clock is four minutes off either way gets a pass; further off gets one sentence about the clock', async () => {
    for (const offset of [-240, 240]) assert.equal((await ask(a, { claims: { offset } })).status, 200, `offset ${offset}`);
    for (const offset of [-400, 700]) {
      const answer = await ask(a, { claims: { offset } });
      assert.equal(answer.status, 401, JSON.stringify(answer.body));
      assert.equal(answer.body.dalan_error, 'clock_off');
      assert.ok(Math.abs(answer.body.statement_ends_in_seconds - (300 + offset)) <= 30, JSON.stringify(answer.body));
      assert.match(answer.body.error_description, /^The clocks of the two computers differ too much: [^.]+\.$/);
    }
  });

  test('a statement whose end is not a number is refused like any bad one, not an error of Dalan', async () => {
    for (const exp of [{ toString: 1, valueOf: 1 }, '9999999999', '1', [1], true, null]) {
      const answer = await ask(a, { claims: { exp } });
      assert.equal(answer.status, 401, `${JSON.stringify(exp)}: ${JSON.stringify(answer.body)}`);
      assert.deepEqual([answer.body.error, answer.body.dalan_error], ['invalid_client', undefined], JSON.stringify(exp));
    }
    await pass(world, a.approval, a.one);
  });

  test('a pass request for other rights or another address is refused', async () => {
    for (const scope of ['dalan.submit', 'dalan.read dalan.work dalan.submit', 'openid', 'offline_access', 'dalan.read'])
      refusedPass(await ask(a, { fields: { scope } }));
    for (const resource of [`${world.origin}/other/mcp`, 'https://example.invalid/mcp', `${world.origin}/${world.secret()}/mcp`])
      refusedPass(await ask(a, { fields: { resource } }));
    for (const grant_type of ['refresh_token', 'authorization_code'])
      refusedPass(await ask(a, { fields: { grant_type, refresh_token: 'x', code: 'x', code_verifier: 'x'.repeat(43) } }));
  });

  test('a pass is not accepted on another path and gives no stream of events', async () => {
    const token = await pass(world, a.approval, a.one);
    for (const method of ['subscriptions/listen', 'events/subscribe']) {
      const reply = await rpc(world, a.approval.work_path, token, method, { name: 'dalan.job', delivery: { mode: 'push' } });
      assert.doesNotMatch(reply.text, /"result"/, method);
    }
    assert.notEqual((await rpc(world, `/${world.secret()}/a2a`, token, 'SendMessage')).status, 200);
  });

  test('a sign-up with the line open makes no lender', async () => {
    // The sign-up address answers only while the owner has a pairing window open.
    world.must('connect', 'start', '--worker', 'local', '--json');
    const register = async metadata => {
      const response = await fetch(`${world.origin}/${world.secret()}/oauth/reg`, {
        method: 'POST', headers: { 'content-type': 'application/json', connection: 'close' },
        body: JSON.stringify({ redirect_uris: ['http://127.0.0.1/callback'], application_type: 'native', ...metadata }),
      });
      return { status: response.status, body: await response.json() };
    };
    const theirs = lenderKey();
    const keyed = await register({ token_endpoint_auth_method: 'private_key_jwt', grant_types: ['authorization_code'], response_types: ['code'], jwks: { keys: [{ kty: 'OKP', crv: 'Ed25519', x: theirs.key }] } });
    assert.equal(keyed.status, 400, JSON.stringify(keyed.body));
    const open = await register({ token_endpoint_auth_method: 'none', grant_types: ['client_credentials'], response_types: [], scope: 'dalan.read dalan.work' });
    if (open.status === 201) refusedPass(await tokenRequest(world, a.approval.token_path, { grant_type: 'client_credentials', client_id: open.body.client_id }));
    else assert.equal(open.status, 400, JSON.stringify(open.body));
    const plain = await register({ token_endpoint_auth_method: 'none' });
    assert.equal(plain.status, 201, 'an ordinary sign-up is as before');
    refusedPass(await tokenRequest(world, a.approval.token_path, { grant_type: 'client_credentials', client_id: plain.body.client_id }));
  });

  test('no key, pass or statement is written to the request log or printed', () => {
    const written = world.log() + app.output;
    assert.ok(written.includes('app_approval'), 'the approvals themselves are logged');
    assert.ok(secrets.length >= 2);
    for (const secret of [...secrets, a.one.key, b.one.key, a.one.click, a.one.privateKey.export({ format: 'jwk' }).d])
      assert.ok(!written.includes(secret), 'a secret value is in the log or the output');
    assert.doesNotMatch(written, /eyJ[A-Za-z0-9_-]{10,}\.eyJ/);
  });
});

describe('a restart of Dalan', () => {
  after(cleanUp);

  test('a job goes on after a new pass and after a restart of Dalan', async () => {
    let { world, app } = await inWorld();
    const { one, approval } = await approved(world, app);
    const id = submitJob(world, 'lender-a1');
    let token = await pass(world, approval, one);
    let call = await session(world, approval, () => token);
    const { claim_id } = await claimQueued(call, id, 'lender');
    await call('progress', { request_id: id, claim_id, note: 'first pass' });
    token = await pass(world, approval, one);
    await call('progress', { request_id: id, claim_id, note: 'new pass' });
    await app.stop();
    app = await world.start();
    // Before the app's list: no new pass, and the old one is not accepted either.
    const early = await passRequest(world, approval, one);
    assert.equal(early.status, 503, JSON.stringify(early.body));
    assert.equal(early.body.dalan_error, 'list_not_sent');
    assert.equal(await lists(world, approval, token), 401);
    assert.equal((await app.standing([one.click])).ok, true);
    token = await pass(world, approval, one);
    call = await session(world, approval, () => token);
    await call('progress', { request_id: id, claim_id, note: 'after a restart' });
    await call('finish', { request_id: id, claim_id, outcome: 'completed', summary: 'Green.', result: 'Green.' });
    assert.equal(job(world, id).status, 'finished');
  });
});

describe('a Dalan that was started without the line', () => {
  after(cleanUp);
  // The path secret and the port differ on each installation; nothing else may.
  const read = (world, path) => new Promise((resolve, reject) => {
    const hide = text => text.replaceAll(world.secret(), '{secret}').replaceAll(`127.0.0.1:${world.port}`, '127.0.0.1:{port}');
    http.get({ host: '127.0.0.1', port: world.port, path, headers: { connection: 'close' } }, response => {
      let body = ''; response.on('data', data => { body += data; });
      response.on('end', () => resolve({ status: response.statusCode, type: response.headers['content-type'], body: hide(body) }));
    }).on('error', reject);
  });
  const paths = secret => ({
    authorization_server: `/.well-known/oauth-authorization-server/${secret}/oauth`, openid: `/.well-known/openid-configuration/${secret}/oauth`,
    issuer_openid: `/${secret}/oauth/.well-known/openid-configuration`, protected_resource: `/.well-known/oauth-protected-resource/${secret}/mcp`,
  });

  test('its sign-in description is byte for byte that of the release before', async () => {
    const world = await appWorld(hooks, { worker: 'first' });
    await world.start({ line: false });
    for (const [name, path] of Object.entries(paths(world.secret()))) assert.deepEqual(await read(world, path), golden[name], name);
  });

  test('a lender that was approved before gets nothing, and no pass it holds works', async () => {
    const { world, app } = await inWorld();
    const { one, approval } = await approved(world, app);
    const token = await pass(world, approval, one);
    await app.stop();
    await world.start({ line: false });
    refusedPass(await passRequest(world, approval, one));
    assert.equal(await lists(world, approval, token), 401);
    const status = JSON.parse(world.must('status', '--json'));
    assert.equal(status.default_worker, 'local', 'a lender\'s worker is still not where an unnamed job goes');
  });
});
