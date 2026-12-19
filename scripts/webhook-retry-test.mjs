#!/usr/bin/env node
// A transient TLS or DNS failure must be retried, not suppressed for good; only an unqualifiable transport
// (name mismatch, https IP literal) is terminal. The https IP-literal subscription from before the hostname
// rule is retired once and the owner is told once. Certificates here come from real openssl output, so the
// error codes asserted are the ones Node's TLS stack raises.
import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import https from 'node:https';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../src/store.mjs';
import { ownerAttention, bindOwnerAttention } from '../src/owner-attention.mjs';
import { migrateW2Effects, createW2Effects } from '../src/w2-effects.mjs';
import { sendWebhook, webhookFailureState, webhookResponseDisposition, httpsIpLiteral, HTTPS_IP_LITERAL_REASON } from '../src/webhooks.mjs';

process.env.DALAN_ALLOW_PRIVATE_WEBHOOKS = '1';
const secret = 'whsec_' + Buffer.alloc(32, 7).toString('base64');
const tmp = process.env.DOT_BRIDGE_TEST_TMP ?? join(homedir(), '.tmp');
mkdirSync(tmp, { recursive: true });
const dir = mkdtempSync(join(tmp, 'webhook-retry-'));
const name = 'approved.example.test';
const servers = [];
const makeCert = (label, extra) => {
  const key = join(dir, label + '.key'), crt = join(dir, label + '.crt');
  execFileSync('openssl', ['req', '-config', '/dev/null', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes',
    '-subj', '/CN=' + name, '-addext', 'subjectAltName=DNS:' + name, '-keyout', key, '-out', crt, ...extra], { stdio: 'pipe' });
  return { key: readFileSync(key), cert: readFileSync(crt) };
};
const serve = async material => {
  const server = https.createServer(material, (req, res) => { req.resume(); res.writeHead(200); res.end('{}'); });
  servers.push(server);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return server.address().port;
};
const failure = promise => promise.then(() => assert.fail('expected a failure'), error => error);
const realLookup = dns.lookup;
try {
  dns.lookup = async () => [{ address: '127.0.0.1', family: 4 }];
  const expired = makeCert('expired', ['-not_before', '20200101000000Z', '-not_after', '20200102000000Z']);
  const valid = makeCert('valid', ['-days', '2']);
  const expiredPort = await serve(expired), validPort = await serve(valid);

  // Codes come from the real stack, not memory.
  const expiredError = await failure(sendWebhook(`https://${name}:${expiredPort}/h`, secret, 'e1', 's1', '{}', { testOnlyCa: expired.cert }));
  assert.equal(expiredError.code, 'CERT_HAS_EXPIRED');
  const mismatchError = await failure(sendWebhook(`https://different.example.test:${validPort}/h`, secret, 'e2', 's1', '{}', { testOnlyCa: valid.cert }));
  assert.equal(mismatchError.code, 'WEBHOOK_TRANSPORT_UNSUPPORTED');
  const untrusted = await failure(sendWebhook(`https://${name}:${validPort}/h`, secret, 'e3', 's1', '{}'));
  assert.notEqual(untrusted.code, 'WEBHOOK_TRANSPORT_UNSUPPORTED', 'an untrusted chain is retryable');
  console.log('PASS error codes:', expiredError.code, mismatchError.code, untrusted.code);

  dns.lookup = async () => { throw Object.assign(new Error('getaddrinfo EAI_AGAIN'), { code: 'EAI_AGAIN' }); };
  const dnsError = await failure(sendWebhook(`https://${name}/h`, secret, 'e4', 's1', '{}'));
  dns.lookup = async () => [{ address: '10.0.0.5', family: 4 }];
  delete process.env.DALAN_ALLOW_PRIVATE_WEBHOOKS;
  const nonPublic = await failure(sendWebhook(`https://${name}/h`, secret, 'e5', 's1', '{}'));
  process.env.DALAN_ALLOW_PRIVATE_WEBHOOKS = '1';
  const literal = await failure(sendWebhook('https://203.0.113.9/h', secret, 'e6', 's1', '{}'));
  assert.equal(webhookFailureState(dnsError), 'failed');
  assert.equal(webhookFailureState(nonPublic), 'failed');
  assert.equal(literal.code, 'WEBHOOK_TRANSPORT_UNSUPPORTED');
  console.log('PASS DNS failure and non-public answer are retryable; https IP literal is unsupported');

  // Drain contract against a real store: finish the attempt with the state the drain assigns.
  const store = new Store(':memory:');
  const payload = id => ({ schema_version: 1, request_id: id, brief: 'webhook retry fixture', inputs: [], expected_output: 'result', execution_scope: 'read-only' });
  const expires = '2099-01-01T00:00:00.000Z';
  const subscribe = (id, url) => { store.subscribe(id, url, secret, expires, 'owner', 'dot', null); return store.db.prepare('SELECT * FROM subscriptions WHERE id=?').get(id); };
  const attempt = (requestId, sub, error) => {
    store.submit(payload(requestId), { mode: 'none' }, null, 'owner');
    const eventId = store.queueEvent(requestId, sub, false, null, 'owner_note');
    assert.ok(eventId, 'event queued');
    const started = store.startAttempt(eventId, null);
    assert.ok(started, 'attempt started');
    store.finishAttempt(eventId, started.attempt_id, webhookFailureState(error), error.message);
    return store.db.prepare('SELECT state,next_at,last_error FROM notifications WHERE id=?').get(eventId);
  };
  const sub = subscribe('sub_hostname', `https://${name}/h`);
  // Status-only fixture: no callback sends, endpoint probes, or HTTP body.
  for (const [status, expected] of [
    [202,'delivered'], [301,'suppressed'], [308,'suppressed'], [405,'suppressed'],
    [302,'failed'], [303,'failed'], [307,'failed'], [404,'failed'],
    [410,'suppressed'], [413,'suppressed'], [429,'failed'], [503,'failed'],
  ]) {
    const id = `route-status-${status}`;
    store.submit(payload(id), { mode: 'none' }, null, 'owner');
    const notice = store.queueEvent(id, sub, false, null, 'owner_note');
    const started = store.startAttempt(notice, null);
    assert.ok(started, 'the original event has an attempt');
    const {state,reason} = webhookResponseDisposition(status);
    assert.equal(state, expected, `HTTP ${status} disposition`);
    if ([301,308,405].includes(status)) assert.match(reason, /callback.*inbox only/);
    store.finishAttempt(notice, started.attempt_id, state, reason);
    store.db.prepare('UPDATE notifications SET next_at=0 WHERE id=?').run(notice);
    assert.equal(store.due().some(row => row.id === notice), expected === 'failed', `HTTP ${status} retry eligibility`);
    const persisted = store.db.prepare('SELECT id,state,last_error FROM notifications WHERE id=?').get(notice);
    assert.deepEqual({ ...persisted }, {id:notice,state:expected,last_error:reason});
    // Suppressing this notice does not disable the subscription or consume the next fixture's queue slot.
    assert.ok(store.subscriptionActive(sub));
    store.db.prepare('UPDATE notifications SET next_at=? WHERE id=?').run(Date.now()+60_000,notice);
  }
  const retry = attempt('req_expired', sub, expiredError);
  assert.equal(retry.state, 'failed');
  assert.ok(retry.next_at > Date.now() - 1, 'a backoff is scheduled');
  const eventId = store.db.prepare("SELECT id FROM notifications WHERE request_id='req_expired'").get().id;
  store.db.prepare('UPDATE notifications SET next_at=0 WHERE id=?').run(eventId);
  assert.ok(store.due().some(row => row.id === eventId), 'the expired-cert delivery is picked up again');
  const dead = attempt('req_mismatch', sub, mismatchError);
  assert.equal(dead.state, 'suppressed');
  store.db.prepare("UPDATE notifications SET next_at=0 WHERE request_id='req_mismatch'").run();
  assert.ok(!store.due().some(row => row.request_id === 'req_mismatch'), 'a name mismatch is never retried');
  console.log('PASS expired cert ends failed and is due again; name mismatch ends suppressed');

  // Existing https IP-literal subscription: retire once with the reason, tell the owner once.
  const legacy = subscribe('sub_literal', 'https://203.0.113.9/h');
  assert.equal(httpsIpLiteral(legacy.url), true);
  assert.equal(httpsIpLiteral(`https://${name}/h`), false);
  assert.equal(httpsIpLiteral('http://203.0.113.9/h'), false);
  assert.equal(httpsIpLiteral('https://[2001:db8::1]/h'), true);
  store.submit(payload('req_literal_a'), { mode: 'none' }, null, 'owner');
  store.submit(payload('req_literal_b'), { mode: 'none' }, null, 'owner');
  const first = store.queueEvent('req_literal_a', legacy, false, null, 'owner_note');
  const second = store.queueEvent('req_literal_b', legacy, false, null, 'owner_note');
  const started = store.startAttempt(first, null);
  store.retireSubscription(legacy.id, HTTPS_IP_LITERAL_REASON);
  store.finishAttempt(first, started.attempt_id, 'suppressed', HTTPS_IP_LITERAL_REASON);
  for (const id of [first, second]) {
    const row = store.db.prepare('SELECT state,last_error FROM notifications WHERE id=?').get(id);
    assert.deepEqual({ ...row }, { state: 'suppressed', last_error: HTTPS_IP_LITERAL_REASON });
  }
  assert.equal(store.db.prepare('SELECT state FROM subscriptions WHERE id=?').get(legacy.id).state, 'revoked');
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE bridge_state(key TEXT PRIMARY KEY,value TEXT NOT NULL)');
  // Owner attention sends only through the W2 action ledger and an enabled attention binding.
  migrateW2Effects(db);
  const effects = createW2Effects({ db, clock: Date.now, rootOf: id => id, readyOf: () => null, gates: { check: () => null } });
  const transact = fn => { db.exec('BEGIN IMMEDIATE'); try { const r = fn(); db.exec('COMMIT'); return r; } catch (e) { if (db.isTransaction) db.exec('ROLLBACK'); throw e; } };
  bindOwnerAttention(db, effects, 'fixture-thread');
  let sends = 0;
  const notices = ownerAttention({ db, threadId: 'fixture-thread', log: () => {}, sanitize: (title, message) => ({ title, message }),
    stamp: () => new Date().toISOString(), effects, transact, send: async () => { sends++; return { state: 'accepted' }; } });
  for (let i = 0; i < 3; i++) await notices.alert('Dalan attention', 'webhook subscription needs a hostname', `webhook-ip-literal:${legacy.id}`);
  assert.equal(sends, 1, 'the owner is told once for this subscription');
  console.log('PASS https IP-literal subscription is retired with its reason and the owner is told once');
} finally {
  dns.lookup = realLookup;
  for (const s of servers) { s.closeAllConnections?.(); s.close(); }
  rmSync(dir, { recursive: true, force: true });
}
