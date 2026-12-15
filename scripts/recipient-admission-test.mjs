#!/usr/bin/env node
// W6 outbound recipients: a result or credential leaves the bridge only to a destination the owner registered,
// and a worker's wake subscription never carries job content.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { parseDelivery } from '../src/delivery.mjs';
import { destinationName } from '../src/destinations/index.mjs';
import { workerWakeBodyRefusal } from '../src/webhook-events.mjs';

const wake = (data = { request_id: 'req_0123456789', title: 'Review the change' }, extra = {}) =>
  JSON.stringify({ eventId: 'evt_0123456789abcdef', name: 'assignment.available', timestamp: '2026-12-14T00:00:00.000Z', data, cursor: null, ...extra });

test('v3 "no worker subscription reuse": the wake notices the bridge sends today pass', () => {
  assert.equal(workerWakeBodyRefusal(JSON.stringify({ type: 'verification', challenge: 'abcDEF_-0123' })), null);
  assert.equal(workerWakeBodyRefusal(wake()), null);
  assert.equal(workerWakeBodyRefusal(wake({ message_id: 'msg_0123456789', title: 'Hello' })), null);
  assert.equal(workerWakeBodyRefusal(wake({ request_id: 'req_0123456789' })), null);
  assert.equal(workerWakeBodyRefusal(wake({ request_id: 'req_0123456789', title: 'x', free_lanes: 0 })), null);
  assert.equal(workerWakeBodyRefusal(wake({ request_id: 'req_0123456789', title: 'x', free_lanes: 8 })), null);
});

test('v3 "no worker subscription reuse": no result, report, artifact or credential fits a subscription body', () => {
  const refused = [
    wake({ request_id: 'req_0123456789', title: 'x', result: 'full result text' }),
    wake({ request_id: 'req_0123456789', report: 'report text' }),
    wake({ request_id: 'req_0123456789', artifacts: [{ id: 'a1', sha256: 'f'.repeat(64) }] }),
    wake({ request_id: 'req_0123456789', token: 'whsec_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' }),
    wake(undefined, { result: 'x' }),
    wake(undefined, { secret: 'whsec_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' }),
    wake({ request_id: ['req_0123456789', 'req_9876543210'], title: 'x' }),
    wake({ request_id: 'req_0123456789', message_id: 'msg_0123456789' }),
    wake({ title: 'no id' }),
    wake({ request_id: 'not an id with spaces', title: 'x' }),
    wake({ request_id: 'req_0123456789', title: 'x'.repeat(257) }),
    wake({ request_id: 'req_0123456789', title: { text: 'x' } }),
    wake({ request_id: 'req_0123456789', free_lanes: -1 }),
    wake({ request_id: 'req_0123456789', free_lanes: 1.5 }),
    wake({ request_id: 'req_0123456789', free_lanes: '8' }),
    wake({ request_id: 'req_0123456789', free_lanes: 'whsec_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' }),
    JSON.stringify({ type: 'verification', challenge: 'ok', result: 'x' }),
    JSON.stringify({ type: 'verification', challenge: 'has spaces and a long secret value' }),
    JSON.stringify({ type: 'result', request_id: 'req_0123456789', summary: 'done' }),
    JSON.stringify({ eventId: 'evt_0123456789abcdef', name: 'result.ready', timestamp: 't', data: { request_id: 'req_0123456789' }, cursor: null }),
    'not json', 'null', '[]', '"string"',
  ];
  for (const body of refused) assert.match(workerWakeBodyRefusal(body) ?? '', /^recipient_not_registered: .*wake notices/, body);
});

test('v3 "no second effect path": only the guarded wake and verification sites call sendWebhook', () => {
  const callers = fs.readdirSync(new URL('../src/', import.meta.url)).filter(f => f.endsWith('.mjs') && !f.endsWith('.test.mjs') && f !== 'webhooks.mjs')
    .filter(f => /\bsendWebhook\(/.test(fs.readFileSync(new URL(`../src/${f}`, import.meta.url), 'utf8')));
  assert.deepEqual(callers, ['server.mjs']);
  const source = fs.readFileSync(new URL('../src/server.mjs', import.meta.url), 'utf8');
  assert.equal(source.match(/\bsendWebhook\(/g).length, 2);
  assert.equal(source.match(/\bworkerWakeBodyRefusal\(/g).length, 3);
  // The guard runs before each send, on the same body variable.
  assert.match(source, /workerWakeBodyRefusal\(verification\)[\s\S]*?sendWebhook\(url,signingSecret,[^\n]*verification\)/);
  assert.match(source, /workerWakeBodyRefusal\(item\.body\)[\s\S]*?sendWebhook\(sub\.url,store\.subscriptionSecret\(sub\),item\.id,sub\.id,item\.body\)/);
});

test('v3 "registers exact owner-selected recipient": a destination outside the registered local kinds is refused', () => {
  for (const value of ['smtp:other', 'webhook:https://example.com/hook', 'https://example.com/hook', 'ntfy:topic', { mode: 'webhook', url: 'https://example.com' }, { mode: 'slack' }, null, 7]) {
    assert.throws(() => parseDelivery(value), /^Error: recipient_not_registered: invalid delivery; expected none or t3:<thread-id> or resume:<harness>:<session-id>\./, JSON.stringify(value));
  }
});

test('registered kinds still admit, and a bad address on a registered kind keeps its own refusal', () => {
  assert.deepEqual(parseDelivery('none'), { mode: 'none', threadId: null });
  assert.deepEqual(parseDelivery('t3:fixture-thread'), { mode: 't3', threadId: 'fixture-thread' });
  assert.equal(parseDelivery('resume:fixture:session-100').mode, 'resume');
  for (const value of ['t3:x', 'resume', 'resume:fixture:short']) {
    assert.throws(() => parseDelivery(value), error => /invalid delivery/.test(error.message) && !/recipient_not_registered/.test(error.message), value);
  }
  // Persisted-route classification is unchanged: it still reports INVALID_DELIVERY_MODE for the quarantine path.
  assert.throws(() => destinationName('smtp:other'), { code: 'INVALID_DELIVERY_MODE' });
});
