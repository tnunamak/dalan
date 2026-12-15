// Every typed requester refusal says whether the same work could have been accepted, and a refusal that
// says "no" or "unknown" never offers a retry (v3 Rv3-B, CS-37).
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createRequesterWorkRoute } from '../src/mcp-stdio.mjs';
import { adviceFor, requesterErrorFields, requesterTransportFields } from '../src/requester-advice.mjs';
import { captureRequesterLocalContext } from '../src/requester-local-context.mjs';
import { ACCEPTABLE_CLASSES, REFUSAL_ACCEPTABILITY, acceptabilityOf, carriesRetryHint, retryWord, withAcceptability } from '../src/refusal-acceptability.mjs';

const read = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8');
const matches = (text, re) => [...text.matchAll(re)].map(m => m[1]);
// Every code the requester surface can emit, found where each module spells them.
const emitted = new Set([
  ...matches(read('src/requester-advice.mjs'), /^  ([a-z_]+):\['(?:admission|activation|runner|delivery|response)'/gm),
  ...matches(read('src/work-order.mjs'), /code:\s*'([a-z_]+)'/g),
  ...matches(read('src/work-order.mjs'), /code:\s*`([a-z_]+)`/g),
  ...matches(read('src/mcp-stdio.mjs'), /(?:unavailable|refused)\('([a-z_]+)'/g),
  ...matches(read('src/mcp-stdio.mjs'), /code:\s*'([a-z_]+)'/g),
  ...matches(read('src/requester-local-context.mjs'), /fail\('([a-z_]+)'\)/g),
]);
// Dynamic spellings the grep cannot see.
for (const code of ['brief_too_large', 'expected_output_too_large', 'instructions_too_large', 'invalid_repo', 'invalid_base', 'base_unresolved']) emitted.add(code);

test('the grep finds the codes the requester surface emits', () => {
  for (const code of ['context_too_large', 'sensitive_path_hard', 'missing_scope', 'owner_result_unconfirmed', 'invalid_work_assignment', 'context_path_withheld'])
    assert.ok(emitted.has(code), code);
});

test('every refusal code has a closed acceptability class', () => {
  const missing = [...emitted].filter(code => !Object.hasOwn(REFUSAL_ACCEPTABILITY, code));
  assert.deepEqual(missing, [], 'classify these codes in src/refusal-acceptability.mjs');
  for (const cls of Object.values(REFUSAL_ACCEPTABILITY)) assert.ok(ACCEPTABLE_CLASSES.includes(cls));
  assert.deepEqual([...ACCEPTABLE_CLASSES].sort(), ['no', 'unknown', 'yes_after_fix']);
  assert.equal(acceptabilityOf('a_code_nobody_classified'), 'unknown');
});

test('no refusal that is not yes_after_fix carries a retry hint', () => {
  for (const code of emitted) {
    const cls = REFUSAL_ACCEPTABILITY[code];
    const advice = adviceFor(code);
    if (advice) assert.equal(advice.acceptable, cls, code);
    if (cls === 'yes_after_fix') continue;
    if (advice) assert.doesNotMatch(advice.fix, retryWord, `${code} fix`);
    const body = withAcceptability({ code, fix: ['wait'], retry_after_seconds: 30, retryable: true });
    assert.equal(body.acceptable, cls);
    assert.equal(body.retry_after_seconds, undefined, code);
    assert.equal(body.retryable, undefined, code);
    assert.equal(carriesRetryHint(body), false, code);
  }
  assert.equal(withAcceptability({ code: 'queue_full', retry_after_seconds: 30 }).retry_after_seconds, 30);
});

test('requester error bodies carry the class of their cause, and an unconfirmed send is unknown', () => {
  const http = (status, fields) => Object.assign(new Error('x'), { kind: 'http', http_status: status, ...fields });
  const refused = requesterErrorFields(http(400, { verdict: 'clarify', request_certainty: 'declined', reasons: [{ code: 'missing_scope' }] }), { mutationSent: true });
  assert.equal(refused.acceptable, 'yes_after_fix');
  assert.equal(refused.requester_advice[0].acceptable, 'yes_after_fix');
  const hard = requesterErrorFields(http(400, { verdict: 'reject', request_certainty: 'declined', reasons: [{ code: 'sensitive_path_hard' }] }), { mutationSent: true });
  assert.equal(hard.acceptable, 'no');
  assert.equal(carriesRetryHint(hard), false);
  const lost = requesterErrorFields(Object.assign(new Error('lost'), { kind: 'transport' }), { mutationSent: true });
  assert.equal(lost.code, 'owner_result_unconfirmed');
  assert.equal(lost.acceptable, 'unknown');
  const transport = requesterTransportFields({ action: 'submit', mutation: true });
  assert.equal(transport.acceptable, 'unknown');
  assert.doesNotMatch(transport.fix.join(' '), retryWord);
});

// End to end through the MCP offer tool.
const assignment = { schema_version: 1, request_id: 'fixture-refusal-class', brief: 'Review the selected note.', inputs: [], execution_scope: 'read-only', expected_output: 'one finding' };
const offerWith = (root, policy, selection) => createRequesterWorkRoute({
  call: route => { assert.equal(route, '/requester-capabilities'); return { selected_context_max_bytes: 262144 }; },
  credential: () => { throw Error('owner should not resolve'); },
  capture: (file, maxBytes) => captureRequesterLocalContext({ root, selection: file, maxBytes, localRequester: true, policy }),
})('dalan_work_offer', { assignment, local_context_file: selection, require_local_context: true });

test('offer tool: a too-large context is yes_after_fix; a forbidden secret file is no and carries no retry hint', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dalan-refusal-class-'));
  try {
    writeFileSync(join(root, 'too-large.md'), 'x'.repeat(262145));
    writeFileSync(join(root, 'planning.md'), 'benign fixture');
    const policy = { excludedPaths: [], credentialPathTerms: [] };
    const large = (await offerWith(root, policy, 'too-large.md')).structuredContent;
    assert.equal(large.code, 'context_too_large');
    assert.equal(large.acceptable, 'yes_after_fix');
    assert.equal(large.request_certainty, 'not_sent');
    const secret = (await offerWith(root, { ...policy, excludedPaths: ['planning.md'] }, 'planning.md')).structuredContent;
    assert.equal(secret.code, 'context_path_withheld');
    assert.equal(secret.acceptable, 'no');
    assert.equal(secret.request_certainty, 'not_sent');
    assert.equal(carriesRetryHint(secret), false);
    assert.doesNotMatch(JSON.stringify(secret), /"retry_after_seconds"|"retryable":true/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('an offer pinned to a revision the worker cannot materialize is a typed yes_after_fix refusal, not a job-recovery hint', async () => {
  const handle = 'sg_' + 'A'.repeat(26);
  const work = createRequesterWorkRoute({ credential: () => 'not-a-real-value', call: async path => {
    if (path.startsWith('/subagent')) return { subagent_id: handle, work: [] };
    // What the bridge now answers: nothing stored, closed reason.
    throw Object.assign(new Error('x'), { kind: 'http', http_status: 400, request_certainty: 'declined', verdict: 'clarify',
      reasons: [{ code: 'pinned_source_unavailable', field: 'inputs' }] });
  } });
  const s = (await work('dalan_work_offer', { assignment: { ...assignment, inputs: [{ github_repo: 'example/repo', base_sha: '0'.repeat(39) + '5' }] }, subagent_id: handle })).structuredContent;
  assert.equal(s.cause_code, 'pinned_source_unavailable');
  assert.equal(s.acceptable, 'yes_after_fix');
  assert.equal(s.request_certainty, 'declined');
  assert.doesNotMatch(JSON.stringify(s), /dalan get ID|No supported refusal detail/);
  assert.match(s.requester_advice[0].fix, /Pin a base_sha/);
});
