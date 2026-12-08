import assert from 'node:assert/strict';
import { test } from 'node:test';
import { requesterTransportReceipt } from './requester-transport-receipt.mjs';

test('blank or HTML bootstrap 502 is distinct from a claim whose reply was lost', () => {
  const common = {
    method_phase: 'initialization', http_status: 502,
    claim_certainty: 'not_attempted', next_action: 'retry_initialization',
  };
  assert.deepEqual(requesterTransportReceipt({ method: 'initialize', status: 502, bodyEmpty: true }),
    { ...common, content_class: 'empty' });
  assert.deepEqual(requesterTransportReceipt({ method: 'server/discover', status: 502, contentType: 'Text/HTML; charset=utf-8' }),
    { ...common, content_class: 'html' });
  const uncertainClaim = {
    method_phase: 'claim', http_status: null, content_class: 'no_response',
    claim_certainty: 'unconfirmed', next_action: 'reconcile_same_acquisition',
  };
  assert.deepEqual(requesterTransportReceipt({ method: 'tools/call', tool: 'claim' }), uncertainClaim);
  assert.deepEqual(requesterTransportReceipt({ method: 'tools/call', tool: 'claim', status: 502, bodyEmpty: true }),
    { ...uncertainClaim, http_status: 502, content_class: 'empty' });
});

test('receipt does not forward response media text or request details', () => {
  const r = requesterTransportReceipt({ method: 'other label', tool: 'unused label', status: 502,
    contentType: 'custom/opaque-label', body: 'ignored fixture body', url: 'ignored fixture location' });
  assert.deepEqual(r, {
    method_phase: 'other_rpc', http_status: 502, content_class: 'other',
    claim_certainty: 'not_applicable', next_action: 'inspect_transport',
  });
});
