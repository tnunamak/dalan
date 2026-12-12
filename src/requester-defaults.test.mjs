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

test('a read-only request leaves scope to the bridge, and a build that only adds files gets the whole repository', async () => {
  // An explicit "." reads every file and is refused when the repository holds a secret file; left out, the bridge withholds them.
  const read = await completeRequest({ repo: 'o/r', assignment: { request_id: 'whole_repo_review_01', inputs: [], execution_scope: 'read-only' } }, { resolve });
  assert.equal(read.args.assignment.scope_paths, undefined);
  assert.ok(read.filled.includes('scope_paths: whole repository (secret files stay withheld)'));
  const head = await completeRequest({ repo: 'o/r', base: '#12', assignment: { request_id: 'pr_head_review_01', inputs: [], execution_scope: 'read-only', scope_paths: [] } }, { resolve });
  assert.equal(head.args.base, SHA);
  assert.equal(head.args.assignment.scope_paths, undefined);
  const adds = await completeRequest({ repo: 'o/r', assignment: { request_id: 'new_files_01', inputs: [], execution_scope: 'implementation', output_paths: ['docs/new.md'] } }, { resolve });
  assert.deepEqual(adds.args.assignment.scope_paths, ['.']);
  assert.deepEqual(adds.args.assignment.output_paths, ['docs/new.md']);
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

test('a plain implementation offer is marked so the owner\'s landing tools open a pull request for it', async () => {
  const sent = [];
  const route = createRequesterWorkRoute({ credential: () => 'owner-token',
    call: async (path, { payload: body } = {}) => { sent.push({ path, body }); if (path === '/submit') return { subagent_id: body.subagent_id, request_id: body.assignment.request_id, status: 'queued' }; const handle = new URLSearchParams(path.split('?')[1]).get('id'); return { subagent_id: handle, work: [] }; },
    complete: args => completeRequest(args, { resolve }) });
  await route('dalan_work_offer', { repo: 'o/r', assignment: { schema_version: 1, request_id: 'plain_change_01', brief: 'Fix the typo.', inputs: [], expected_output: 'A patch.', execution_scope: 'implementation' } });
  const submit = sent.find(s => s.path === '/submit');
  assert.deepEqual(submit?.body?.meta, { objective_key: 'plain-request' });
  sent.length = 0;
  await route('dalan_work_offer', { repo: 'o/r', base: SHA, execution: 'worker', assignment: { schema_version: 1, request_id: 'explicit_change_01', brief: 'Fix it.', inputs: [], scope_paths: ['src'], expected_output: 'A patch.', execution_scope: 'implementation' } });
  assert.equal(sent.find(s => s.path === '/submit')?.body?.meta, undefined);
});

test('a job with no single pinned repository is refused with a named reason the asker can act on', async () => {
  const { reasonsFromError } = await import('./work-order.mjs');
  const [reason] = reasonsFromError(new Error('one pinned GitHub input required'));
  assert.equal(reason.code, 'missing_inputs');
  const fields = requesterErrorFields({ kind: 'http', http_status: 400, request_certainty: 'declined', verdict: reason.verdict, reasons: [reason] }, { mutationSent: true, action: 'submit' });
  assert.equal(fields.cause_code, 'missing_inputs');
  assert.notEqual(fields.error, 'No supported refusal detail was returned.');
});

test('only the plain read-only shape loses scope_paths; other read-only jobs and unknown kinds keep the whole repository, and a malformed scope is left to the bridge', async () => {
  const fill = async assignment => (await completeRequest({ repo: 'o/r', base: SHA, assignment: { inputs: [], ...assignment } }, { resolve })).args.assignment;
  assert.equal((await fill({ execution_scope: 'read-only' })).scope_paths, undefined);
  assert.deepEqual((await fill({ execution_scope: 'read-only', read_paths: ['docs'] })).scope_paths, ['.']);
  assert.deepEqual((await fill({ execution_scope: 'read-only', output_paths: ['notes.md'] })).scope_paths, ['.']);
  assert.deepEqual((await fill({ execution_scope: 'read-only', protocol: 'x' })).scope_paths, ['.']);
  assert.deepEqual((await fill({})).scope_paths, ['.']);
  assert.equal((await fill({ execution_scope: 'read-only', scope_paths: 'src' })).scope_paths, 'src');
});
