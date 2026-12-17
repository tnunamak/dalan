// W4 whole-route predicate and typed inputs (W4-52): admission refuses, as one typed refusal, a job whose scope no route supports or whose
// owner acceptance checks need the host while the job runs elsewhere. Such a job is never admitted as generic work, and a
// patch with no named checks keeps every route. Policy work needs no extra hook: routing v1 admits only read-only work, and
// acceptance checks on read-only work are refused by the owner verification gate.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Store } from '../src/store.mjs';
import { readFrozenRequirements } from '../src/delegated-frozen-requirements.mjs';
import { createHash } from 'node:crypto';
import { admitInputKinds, admitWholeRoute } from '../src/w4-route.mjs';
import { requesterLocalContextMarker } from '../src/requester-local-context.mjs';

const owner = 'route-owner', worker = 'dot', repo = 'fixture/route';
const root = mkdtempSync(path.join(os.tmpdir(), 'dalan-w4-route-'));
test.after(() => rmSync(root, { recursive: true, force: true }));
const config = () => ({ [repo]: {
  checks: { unit: { argv: ['node', 'unit.mjs'] } },
  verification_plan: { id: 'route', version: 1, checks: ['unit'], acceptance_checks: ['unit'] },
} });
let n = 0;
const open = () => new Store(path.join(root, `r${++n}.db`), { readOwnerVerificationConfig: config });
const job = (request_id, extra = {}) => ({ schema_version: 1, request_id, brief: 'Route fixture.', inputs: [],
  expected_output: 'One result.', execution_scope: 'read-only', ...extra });
const pinned = (request_id, extra = {}) => job(request_id, { execution_scope: 'implementation',
  inputs: [{ github_repo: repo, base_sha: 'c'.repeat(40) }], ...extra });
const submit = (store, payload, execution) =>
  store.submit(payload, { mode: 'none' }, null, owner, false, null, 'normal', null, payload, null, worker, execution);
const refused = reason => error => error.code === 'route_unsupported' && error.reason === reason;
const traces = (store, id) => ({
  assignment: store.hasAssignment(id),
  envelopes: store.db.prepare('SELECT count(*) n FROM settlement_envelopes WHERE request_id=?').get(id).n,
  frozen: readFrozenRequirements(store.db, id),
});

test('UnsupportedScopeFallsBackToGenericExecution: a scope no route supports is refused and leaves no job', () => {
  const store = open();
  try {
    // The live bridge admitted four jobs with execution_scope "read_only" and ran them as generic work.
    for (const scope of ['read_only', 'analysis', undefined]) {
      const id = `scope_${scope}`;
      assert.throws(() => submit(store, job(id, { execution_scope: scope }), 'none'), refused('scope_unsupported'));
      assert.deepEqual(traces(store, id), { assignment: false, envelopes: 0, frozen: null });
    }
    submit(store, job('scope_ok'), 'none');
    assert.equal(store.get('scope_ok').status, 'queued');
  } finally { store.db.close(); }
});

test('WholeRouteSplice: acceptance checks on a job that cannot run them are refused; the host route and a bare patch are admitted', () => {
  const store = open();
  try {
    for (const execution of ['none', 'worker']) {
      const id = `splice_${execution}`;
      assert.throws(() => submit(store, pinned(id, { required_acceptance_checks: ['unit'] }), execution), refused('checks_need_host'));
      assert.deepEqual(traces(store, id), { assignment: false, envelopes: 0, frozen: null });
    }
    submit(store, pinned('whole_host', { required_acceptance_checks: ['unit'] }), 'host');
    assert.deepEqual(readFrozenRequirements(store.db, 'whole_host').acceptance, ['unit']);
    // A patch can be reported without checks: the same job with no named checks keeps its non-host route.
    submit(store, pinned('patch_only'), 'none');
    assert.equal(store.get('patch_only').status, 'queued');
    assert.equal(readFrozenRequirements(store.db, 'patch_only'), null);
  } finally { store.db.close(); }
});

test('WholeRouteUnknownExecution: acceptance checks with no known execution are refused, not skipped', () => {
  const payload = pinned('unknown_execution', { required_acceptance_checks: ['unit'] });
  const requirements = { acceptance: ['unit'] };
  for (const execution of [undefined, null]) {
    assert.throws(() => admitWholeRoute(payload, { execution, requirements }), refused('checks_need_host'), String(execution));
  }
  assert.throws(() => admitWholeRoute(payload, { requirements }), refused('checks_need_host'));
  // No named checks: an unknown execution alone does not block the route predicate.
  assert.doesNotThrow(() => admitWholeRoute(pinned('unknown_no_checks'), {}));
  assert.doesNotThrow(() => admitWholeRoute(payload, { execution: 'host', requirements }));
});

// W4-52 typed inputs (v3 Continuing subagents amendment, "Portable context"; W4.3 "Manifest and confinement").
const inputRefused = reason => error => error.code === 'immutable_input_unsupported' && error.reason === reason;
const sha = 'c'.repeat(40);

test('TypedInputsAdmitted: every input kind built today passes the input rule', () => {
  // Each v3 "Portable context" kind as this bridge carries it. Only `inputs` is judged here; the other kinds have their own
  // typed checks (w4-inputs.mjs for input_files, the local-context decoder for selected text, the follow-up path for a prior result).
  const kinds = {
    'repo-less brief': job('k_none'),
    'no inputs field': (({ inputs, ...rest }) => rest)(job('k_absent')),
    'repository pin': pinned('k_pin'),
    'repository pin with head, pull request and patch': job('k_pin_full', { inputs: [{ github_repo: repo, base_sha: sha, head_sha: 'd'.repeat(40), pr_number: 7, input_patch: 'diff --git a/x b/x\n' }] }),
    'repo_file (input_files)': pinned('k_repo_file', { brief: 'Read [[input:spec]].', input_files: [{ alias: 'spec', kind: 'repo_file', repo, commit: sha, path: 'docs/spec.md' }] }),
    'artifact_file, a prior result or artifact (input_files)': job('k_artifact', { brief: 'Read [[input:prior]].',
      input_files: [{ alias: 'prior', kind: 'artifact_file', artifact_id: 'art_x', producer: 'upload', generation: 1, projection: 'bytes/v1', sha256: 'e'.repeat(64), size: 3, media_type: 'text/plain' }] }),
    'local attachment snapshot (input_files)': pinned('k_attachment', { brief: 'Apply [[input:edits]].', input_files: [{ alias: 'edits', kind: 'artifact_file', from: 'local_attachment' }] }),
    'selected text or document (brief local context)': job('k_text', { brief: `Summarize the note.${requesterLocalContextMarker}{"name":"note.md"}` }),
  };
  for (const [kind, payload] of Object.entries(kinds)) assert.doesNotThrow(() => admitInputKinds(payload), kind);
});

test('TypedInputsAdmitted: the store queues a repo-less brief and a repository pin', () => {
  const store = open();
  try {
    submit(store, job('none_ok'), 'none');
    submit(store, pinned('pin_ok'), 'none');
    assert.deepEqual(['none_ok', 'pin_ok'].map(id => store.get(id).status), ['queued', 'queued']);
  } finally { store.db.close(); }
});

test('UntypedInputRefused: an input the bridge cannot carry is refused with its fix and leaves no job', () => {
  const store = open();
  try {
    // The live bridge admitted {kind:'repo', repo, ref} twice and ran both jobs with no repository.
    const cases = [
      ['alias_branch', [{ kind: 'repo', repo, ref: 'main' }], 'input_untyped', /with the commit that "main" names now: send the commit SHA/],
      ['alias_commit', [{ kind: 'repo', repo, ref: sha }], 'input_untyped', new RegExp(`send \\{"github_repo": "${repo}", "base_sha": "${sha}"\\}`)],
      ['opaque', [{ revision: 'abc' }], 'input_untyped', /send a repository as \{"github_repo"/],
      ['text_entry', ['notes'], 'input_untyped', /put text in the brief/],
      ['not_list', 'notes', 'input_untyped', /send "inputs" as a list/],
      ['pin_branch', [{ github_repo: repo, base_sha: 'main' }], 'mutable_ref', /send the commit SHA: set base_sha to the full 40-character commit SHA that "main" names now/],
      ['pin_head_tag', [{ github_repo: repo, base_sha: sha, head_sha: 'v1.2' }], 'mutable_ref', /set head_sha/],
      ['pin_no_commit', [{ github_repo: repo }], 'mutable_ref', /set base_sha to the full 40-character commit SHA\. dalan submit and the MCP offer tools pin the default branch/],
      // A pin is a string: a null or 0 head is refused, not read as "no head".
      ['pin_head_null', [{ github_repo: repo, base_sha: sha, head_sha: null }], 'input_untyped', /send head_sha as the full 40-character commit SHA in a string, or leave head_sha out/],
      ['pin_head_zero', [{ github_repo: repo, base_sha: sha, head_sha: 0 }], 'input_untyped', /send head_sha as the full 40-character commit SHA in a string/],
      ['pin_base_number', [{ github_repo: repo, base_sha: 123 }], 'input_untyped', /send base_sha as the full 40-character commit SHA in a string\./],
      ['pin_upper', [{ github_repo: repo, base_sha: sha.toUpperCase() }], 'input_untyped', new RegExp(`set base_sha to "${sha}"`)],
      // The bridge carries the commit ids the workspace checks out (40-hex SHA-1); a 64-hex id names nothing GitHub serves.
      ['pin_sha256', [{ github_repo: repo, base_sha: 'a'.repeat(64) }], 'mutable_ref', /set base_sha to the full 40-character commit SHA\. dalan submit/],
      ['pin_empty_repo', [{ github_repo: '', base_sha: sha }], 'input_untyped', /github_repo.*owner\/name/],
      ['pin_repo_no_slash', [{ github_repo: 'name', base_sha: sha }], 'input_untyped', /github_repo.*owner\/name/],
      ['pin_repo_extra_segment', [{ github_repo: 'a/b/c', base_sha: sha }], 'input_untyped', /github_repo.*owner\/name/],
      ['pin_repo_dotdot', [{ github_repo: '../x', base_sha: sha }], 'input_untyped', /github_repo.*owner\/name/],
      ['pin_repo_space', [{ github_repo: 'a b/c', base_sha: sha }], 'input_untyped', /github_repo.*owner\/name/],
    ];
    for (const [id, inputs, reason, fix] of cases) {
      let error;
      assert.throws(() => { try { submit(store, job(id, { inputs }), 'none'); } catch (e) { error = e; throw e; } }, inputRefused(reason), id);
      assert.match(error.fix, fix, id);
      assert.match(error.message, fix, id);
      assert.deepEqual(traces(store, id), { assignment: false, envelopes: 0, frozen: null }, id);
      assert.equal(store.db.prepare('SELECT count(*) n FROM assignments WHERE request_id=?').get(id).n, 0, id);
    }
    // A secret-shaped value is never echoed back.
    const token = 'ghp_' + 'a'.repeat(36);
    assert.throws(() => submit(store, job('secret_ref', { inputs: [{ github_repo: repo, base_sha: token }] }), e => inputRefused('mutable_ref')(e) && !e.message.includes(token)));
  } finally { store.db.close(); }
});

test('UntypedInputRefused: an exact retry of a job admitted before the rule returns the original job', () => {
  const store = open();
  try {
    const legacy = job('legacy_alias', { inputs: [{ kind: 'repo', repo, ref: sha }] });
    submit(store, job('legacy_alias'), 'none');
    // Make the stored row what an earlier release admitted: the untyped payload and its identity hash.
    const canonical = v => Array.isArray(v) ? v.map(canonical) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, canonical(v[k])])) : v;
    store.db.prepare('UPDATE assignments SET payload=?, payload_hash=? WHERE request_id=?')
      .run(JSON.stringify(legacy), createHash('sha256').update(JSON.stringify(canonical(legacy))).digest('hex'), 'legacy_alias');
    const retry = submit(store, legacy, 'none');
    assert.equal(retry.request_id, 'legacy_alias');
    assert.deepEqual(store.get('legacy_alias').assignment.inputs, legacy.inputs);
    // A new job with the same shape is refused.
    assert.throws(() => submit(store, job('legacy_alias_new', { inputs: legacy.inputs }), 'none'), inputRefused('input_untyped'));
  } finally { store.db.close(); }
});
