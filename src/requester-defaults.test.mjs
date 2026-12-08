import assert from 'node:assert/strict';
import test from 'node:test';
import { completeRequest } from './requester-defaults.mjs';
import { requesterErrorFields } from './requester-advice.mjs';
import { createRequesterWorkRoute } from './mcp-stdio.mjs';

const SHA = 'b'.repeat(40);
const resolve = async (repo, ref) => { assert.equal(repo, 'o/r'); return ref === 'missing' ? Promise.reject(Object.assign(new Error('nope'), { code: 'base_unresolved' })) : SHA; };

test('a plain repository request gets a full commit, the whole repository and host tests', async () => {
  const { args, filled } = await completeRequest({ repo: 'o/r', assignment: { request_id: 'plain_request_01', inputs: [], execution_scope: 'implementation' } }, { resolve });
  assert.equal(args.base, SHA);
  assert.deepEqual(args.assignment.scope_paths, ['.']);
  assert.equal(args.execution, 'host');
  assert.equal(filled.length, 3);
});

test('explicit choices are kept, and a read-only job is not given host execution', async () => {
  const explicit = { repo: 'o/r', base: SHA, execution: 'worker', assignment: { inputs: [], scope_paths: ['src'], execution_scope: 'implementation' } };
  assert.deepEqual((await completeRequest(explicit, { resolve })).filled, []);
  const read = await completeRequest({ assignment: { inputs: [{ github_repo: 'o/r', base_sha: 'main' }], execution_scope: 'read-only' } }, { resolve });
  assert.equal(read.args.assignment.inputs[0].base_sha, SHA);
  assert.equal(read.args.execution, undefined);
  const attached = await completeRequest({ local_context_file: 'a.md', repo: 'o/r', base: SHA, assignment: { inputs: [], execution_scope: 'implementation' } }, { resolve });
  assert.equal(attached.args.assignment.scope_paths, undefined);
});

test('a refusal the bridge answered is reported as declined, not uncertain', () => {
  const error = { kind: 'http', http_status: 400, request_certainty: 'declined', verdict: 'reject', reasons: [{ code: 'refused' }] };
  const fields = requesterErrorFields(error, { mutationSent: true, action: 'submit' });
  assert.equal(fields.request_certainty, 'declined');
  assert.equal(fields.code, 'owner_request_refused');
});

test('recovering a job the bridge never stored says so and that resubmitting is safe', async () => {
  const route = createRequesterWorkRoute({
    credential: () => 'owner-token',
    call: async path => {
      assert.match(path, /^\/get\?id=never_stored_01&peek=1&subagent_id=sg_/);
      throw Object.assign(new Error('no job'), { kind: 'http', http_status: 404, code: 'unknown_request' });
    },
  });
  const reply = await route('dalan_work_recover', { subagent_id: 'sg_' + 'a'.repeat(43), request_id: 'never_stored_01' });
  assert.equal(reply.isError, undefined);
  assert.equal(reply.structuredContent.status, 'not_found');
  assert.equal(reply.structuredContent.request_certainty, 'absent');
  assert.equal(reply.structuredContent.requester_advice[0].code, 'unknown_request');
});

test('an unresolvable base refuses before anything is sent', async () => {
  let sent = 0;
  const route = createRequesterWorkRoute({ credential: () => 't', call: async () => { sent++; return {}; },
    complete: args => completeRequest(args, { resolve }) });
  const reply = await route('dalan_work_offer', { repo: 'o/r', base: 'missing', assignment: { schema_version: 1, request_id: 'unresolved_01', brief: 'x', inputs: [], expected_output: 'y', execution_scope: 'read-only' } });
  assert.equal(reply.isError, true);
  assert.equal(reply.structuredContent.code, 'base_unresolved');
  assert.equal(reply.structuredContent.request_certainty, 'not_sent');
  assert.equal(sent, 0);
});

test('a pull request number is a valid base reference', async () => {
  const seen = [];
  const { args } = await completeRequest({ repo: 'o/r', base: '#42', assignment: { inputs: [], execution_scope: 'implementation' } }, { resolve: async (repo, ref) => { seen.push(ref); return SHA; } });
  assert.deepEqual(seen, ['#42']);
  assert.equal(args.base, SHA);
});
