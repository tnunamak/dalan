// W4 whole-route predicate (W4-52): admission refuses, as one typed refusal, a job whose scope no route supports or whose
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
