import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { requesterErrorFields, adviceFor } from './requester-advice.mjs';
import { adminRequest } from './admin-http-client.mjs';
import { handleFrame } from './mcp-stdio.mjs';

const read = file => fs.readFileSync(new URL(file, import.meta.url), 'utf8');
const literal = /(?:\bcode\s*(?::|===)\s*|INVALID_[A-Z_]+\s*=\s*)'([a-z][a-z0-9_]+)'/g;
const codesIn = text => [...text.matchAll(literal)].map(match => match[1]);
// Codes that the shared error handler of the bridge answers on other routes only, or that have their own reply shape.
const NOT_A_SEND = new Set(['unknown_request', 'owner_unattributable', 'invalid_progress_cursor', 'invalid_cancel_reason', 'subagent_offer_unresolved',
  // A warning on an accepted send, not a refusal.
  'worker_not_listening',
  // Answered to the review of a held send, never to a send.
  'human_confirmation_required']);
// The status and certainty that the bridge really answers with, where it is not a plain 400 decline.
const ANSWERS = {
  confined_workspace_unavailable: [503], successor_refusal_unconfirmed: [503, 'unconfirmed'], bridge_quiescing: [503, 'declined'],
  t3_metadata_timeout: [503, 'declined'], deleted: [410, 'not_sent'], patch_artifact_mismatch: [409, 'declined'],
  successor_settlement_capacity_full: [409, 'declined'], admission_deferred: [409, 'declined'],
};
// An answer that does not say that nothing was stored: the sender is told to look, never that the job was declined.
const NOT_CONFIRMED = new Set(['confined_workspace_unavailable', 'successor_refusal_unconfirmed', 'deleted']);

function submitCodes() {
  const server = read('./server.mjs');
  const from = server.indexOf("if(url.pathname==='/submit'||dryRequested) {");
  const to = server.indexOf('return json(res,200,{...result,...store.continuingAttribution');
  const handler = server.lastIndexOf("json(res,404,{error:'not found'});");
  const end = server.indexOf('let reconciliationFlight', handler);
  assert.ok(from > 0 && to > from && handler > to && end > handler, 'the submit route of server.mjs moved: point this test at it again');
  const errors = server.slice(handler, end);
  const files = ['./work-order.mjs', './submit-controls.mjs', './assignment-attempt-controls.mjs', './contract-versions.mjs'];
  return new Set([...files.flatMap(file => codesIn(read(file))), ...codesIn(server.slice(from, to)),
    // The codes of the shared handler up to the first route that is not a send.
    ...codesIn(errors).filter(code => ['confined_workspace_unavailable', 'bridge_quiescing', 'patch_artifact_mismatch',
      'human_confirmation_required', 'deleted', 'successor_refusal_unconfirmed', 'settlement_capacity_full'].includes(code)),
    'action_required', 'invalid_action', 'action_changed', 'consumer_required', 'invalid_consumer', 'consumer_changed',
    'consumer_unreachable', 'return_mode_unsupported', 'worker_push_changed', 'work_offer_conflict', 'invalid_named_check',
    'scope_representation_limit', 'w1_configuration_unverified']);
}
// What the requester reads for a send that the bridge refused with this code, by either way the code can arrive.
const read400 = fields => requesterErrorFields(Object.assign(new Error('raw bridge text'), { kind: 'http', http_status: 400, request_certainty: 'declined', ...fields }),
  { mutationSent: true, action: 'submit' });

// The reply of a bridge as the real client of the bridge reads it, for one send.
async function replyTo(t, status, body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'refused-send-'));
  const socket = path.join(dir, 'admin.sock');
  const server = http.createServer((req, res) => {
    req.resume();
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  await new Promise(done => server.listen(socket, done));
  t.after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const error = await adminRequest(socket, '/submit', { method: 'POST', payload: {} }).then(() => assert.fail('it was refused'), e => e);
  return requesterErrorFields(error, { mutationSent: true, action: 'submit' });
}

test('every code a send can be refused with has a plain cause and a next step', async t => {
  const codes = [...submitCodes()].filter(code => !NOT_A_SEND.has(code));
  assert.ok(codes.length > 50, `only ${codes.length} codes were found`);
  const empty = [];
  for (const code of codes) {
    const [status, certainty] = ANSWERS[code] ?? [400, 'declined'];
    const reply = await replyTo(t, status, { code, error: 'raw bridge text', ...(certainty ? { request_certainty: certainty } : {}),
      ...(code === 'admission_deferred' ? { verdict: 'defer', reasons: [] } : {}) });
    assert.doesNotMatch(JSON.stringify(reply), /raw bridge text/, code);
    if (NOT_CONFIRMED.has(code)) { assert.equal(reply.request_certainty, 'unconfirmed', code); continue; }
    assert.equal(reply.request_certainty, 'declined', code);
    if (!(reply.requester_advice?.[0]?.fix ?? reply.error) || /without a supported reason|no text for|No supported refusal detail/.test(reply.error)) empty.push(code);
    // The same code among the reasons of a verdict reads as well.
    if (status === 400 && !read400({ verdict: 'reject', reasons: [{ code }] }).requester_advice?.[0]?.fix) empty.push(code);
  }
  assert.deepEqual([...new Set(empty)], []);
});

test('a send refused on this computer, before anything leaves it, has a text for its code too', () => {
  const codes = [...read('./requester-defaults.mjs').matchAll(/notSent\('([a-z_]+)'/g)].map(match => match[1]);
  for (const code of ['working_tree_read_only', 'working_tree_unavailable', 'input_patch_too_large', 'build_input_unpublished'])
    assert.ok(codes.includes(code), code);
  assert.deepEqual(codes.filter(code => !adviceFor(code)?.fix), []);
});

// The fix for these would give the user less or something else than they asked for: less testing, a wider scope, publishing,
// another destination. Only the user may choose that, so the text names them.
const USER_DECIDES = ['output_paths_in_review', 'output_paths_with_patch', 'output_path_sensitive', 'output_path_taken', 'symlink_in_scope',
  'unknown_override', 'invalid_named_check', 'worker_push_not_requester', 'worker_push_not_owner', 'worker_push_route_unsupported',
  'confined_workspace_unavailable', 'invalid_publication', 'build_input_unpublished', 'working_tree_read_only', 'working_tree_unavailable',
  'input_patch_too_large', 'confirmation_required', 'w1_configuration_unverified'];
test('advice that would weaken what the user asked for names the user', () => {
  assert.deepEqual(USER_DECIDES.filter(code => !/your user/.test(adviceFor(code)?.fix ?? '')), []);
});

test('a missing action is named with the field to add', () => {
  const reply = read400({ refusal_code: 'action_required' });
  assert.equal(reply.cause_code, 'action_required');
  assert.match(reply.requester_advice[0].fix, /top-level `action`/);
});

test('a code with no text is named, whole or not at all', async t => {
  const named = await replyTo(t, 400, { code: 'brand_new_code', request_certainty: 'declined' });
  assert.match(named.error, /brand_new_code/);
  // An earlier send with the same ID may have made a job, so the text speaks of this send only.
  assert.match(named.requester_advice[0].fix, /^This send was declined\./);
  assert.doesNotMatch(JSON.stringify(named), /No job/);
  const long = await replyTo(t, 400, { code: 'a'.repeat(80), request_certainty: 'declined' });
  assert.doesNotMatch(JSON.stringify(long), /aaaa/);
  assert.match(long.error, /without a supported reason/);
});

test('an unknown worker name: the fix names the configured workers', () => {
  const reply = read400({ code: 'no_eligible_worker', detail: 'unknown worker "guess"; configured workers: alpha, beta. Leave out the worker, or name one of these.' });
  assert.equal(reply.requester_advice[0].fix, 'Leave out `worker`, or use one of these: alpha, beta. If your user named this worker, ask your user which one to use.');
});

test('an agent is sent to dalan_submit for one ordinary job', async () => {
  const frame = (id, method, params) => handleFrame({ jsonrpc: '2.0', id, method, params });
  const started = await frame(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'x', version: '1' } });
  assert.match(started.result.instructions, /for one job, call dalan_submit/);
  assert.match(started.result.instructions, /dalan_work_offer only for work with several rounds/);
  const { result } = await frame(2, 'tools/list', {});
  const described = name => result.tools.find(tool => tool.name === name).description;
  assert.match(described('dalan_submit'), /^The tool for one ordinary job/);
  assert.match(described('dalan_work_offer'), /for one ordinary job use dalan_submit/);
});
