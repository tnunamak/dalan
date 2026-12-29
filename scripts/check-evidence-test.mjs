#!/usr/bin/env node
// Evidence record of a host check: what the bridge observed (candidate tree, definition source, changed paths, backend, digests),
// the rewritten test program (an unchanged command label must not read as "the original tests ran"), mutation refusal while a
// check runs, tree_mutated_by_check, omissions for oversized or unreadable untracked files, and capability_not_available.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-check-evidence-'));
process.env.HOME = home;
process.env.DOT_BRIDGE_WORKSPACE_ROOT = path.join(home, 'work');
const { Workspace, treeDigest } = await import('../src/workspace.mjs');
const run = (cmd, args, cwd) => { const x = spawnSync(cmd, args, { cwd, encoding: 'utf8' }); if (x.status !== 0) throw new Error(x.stderr || x.stdout); return x.stdout.trim(); };
const NODE = '/runtime/node', NPM = ['/runtime/node', '/runtime/npm/bin/npm-cli.js', 'test'];

const sourceRepo = path.join(home, 'source-repo'), repo = path.join(home, 'repo');
fs.mkdirSync(sourceRepo);
run('git', ['init', '-q'], sourceRepo); run('git', ['config', 'user.email', 't@example.com'], sourceRepo); run('git', ['config', 'user.name', 'T'], sourceRepo);
fs.writeFileSync(path.join(sourceRepo, 'package.json'), JSON.stringify({ name: 'fixture', version: '1.0.0', scripts: { test: 'node real-test.mjs' } }));
fs.writeFileSync(path.join(sourceRepo, 'real-test.mjs'), 'console.log("REAL_TESTS_RAN");\n');
fs.writeFileSync(path.join(sourceRepo, 'hello.txt'), 'before\n');
fs.writeFileSync(path.join(sourceRepo, '.dot-bridge.json'), JSON.stringify({ checks: { default: { argv: NPM, timeout_ms: 30000, output_bytes: 65536 } } }));
run('git', ['add', '.'], sourceRepo); run('git', ['commit', '-qm', 'base'], sourceRepo);
fs.writeFileSync(path.join(sourceRepo, 'hello.txt'), 'tip\n');
run('git', ['add', 'hello.txt'], sourceRepo); run('git', ['commit', '-qm', 'tip'], sourceRepo);
run('git', ['clone', '--depth', '1', pathToFileURL(sourceRepo).href, repo], home);
assert.equal(run('git', ['rev-parse', '--is-shallow-repository'], repo), 'true', 'the check fixture is a shallow clone');
const parent = spawnSync('git', ['-C', repo, 'rev-parse', '--verify', 'HEAD^'], { encoding: 'utf8' });
assert.notEqual(parent.status, 0, 'the shallow check fixture has no parent commit');
const base = run('git', ['rev-parse', 'HEAD'], repo);
// A current tree digest needs the shallow commit and worktree index, not its missing parent history.
const shallowTree = await treeDigest(repo);
assert.match(shallowTree.sha256, /^[0-9a-f]{40}$/, shallowTree.reason);
assert.equal(shallowTree.sha256, run('git', ['rev-parse', 'HEAD^{tree}'], repo));
console.log('PASS shallow clone tree digest does not require parent history');
process.on('exit', () => fs.rmSync(home, { recursive: true, force: true }));

// Owner-approved host checks through the fake executor seam (runConfined replaced): the evidence the bridge writes, without the
// legacy budget-less journey below. Each case names the defect row it guards.
{
  const { hostReadiness } = await import('../src/execution.mjs');
  const { writeOwnerHostChecks } = await import('./lib/owner-host-checks.mjs');
  const { validateSubmission } = await import('../src/submission-policy.mjs');
  const { Store } = await import('../src/store.mjs');
  const priorHostChecks = process.env.DALAN_HOST_CHECKS;
  process.env.DALAN_HOST_CHECKS = '1';
  const readiness = hostReadiness();
  const config = path.join(home, '.config/dot-bridge');
  try {
    if (!readiness.ready) console.log(`SKIP owner host check evidence: ${readiness.reason}`);
    else {
      const seamRepo = path.join(home, 'seam-repo'), REPO = 'example-owner/seam';
      fs.mkdirSync(seamRepo);
      run('git', ['init', '-q'], seamRepo); run('git', ['config', 'user.email', 't@example.com'], seamRepo); run('git', ['config', 'user.name', 'T'], seamRepo);
      fs.writeFileSync(path.join(seamRepo, 'hello.txt'), 'before\n');
      run('git', ['add', '.'], seamRepo); run('git', ['commit', '-qm', 'plain'], seamRepo);
      const plainBase = run('git', ['rev-parse', 'HEAD'], seamRepo);
      fs.writeFileSync(path.join(seamRepo, '.env'), 'SECRET=fixture\n');
      run('git', ['add', '.'], seamRepo); run('git', ['commit', '-qm', 'sensitive'], seamRepo);
      const withheldBase = run('git', ['rev-parse', 'HEAD'], seamRepo);
      process.env.DALAN_GITHUB_REPO_URL_EXAMPLE_HOWNER_SSEAM = seamRepo;
      const CHECK = { argv: [NODE, '-e', '0'], timeout_ms: 30000, output_bytes: 65536 };
      writeOwnerHostChecks(home, REPO, { default: CHECK, installing: { ...CHECK, install_argv: [NODE, '-e', '0'] },
        companioned: { ...CHECK, companion: { repo: 'example-owner/companion', path: 'hello.txt', digest: '0'.repeat(64) } } });
      const seamStore = new Store(path.join(home, 'seam.sqlite')), seamWs = new Workspace(seamStore);
      const stop = { verified: true, reason: 'test_fake_executor', remaining_pids: [] };
      const phase = name => ({ name, exit: { code: 0 }, timedOut: false, cancelled: false, bytes: Buffer.from(`${name} ok\n`), stop });
      seamWs.runConfined = async (_id, _dir, _argv, spec) => ({ notStarted: false, error: null, exit: { code: 0 }, timedOut: false, cancelled: false,
        phases: [...(spec.install_argv ? [phase('install')] : []), phase('check')], stop, budgets: spec.host_budget, usage: {}, duration_ms: 1, truncated: false });
      const open = baseSha => {
        const id = `req_${randomUUID()}`;
        const payload = validateSubmission({ schema_version: 1, request_id: id, brief: 'fixture', expected_output: 'patch', execution_scope: 'implementation', scope_paths: ['.'], inputs: [{ github_repo: REPO, base_sha: baseSha }] }, { worker: 'dot' });
        seamStore.submit(payload, 'thread', 'environment', 'owner', false, null, 'normal', null, payload, null, null, 'host');
        const claim = seamStore.claim(id, 'dot', 'subject', 99).claim_id;
        return { id, claim, payload, dir: seamWs.ensure(id, claim, 'subject').dir };
      };
      const seamCheck = async (job, checkId = 'default') => {
        const r = await seamWs.check(job.id, job.claim, 'subject', checkId);
        const row = seamStore.db.prepare('SELECT * FROM check_runs WHERE id=?').get(r.check_run_id);
        return { r, evidence: row ? JSON.parse(row.evidence) : null };
      };

      // M-057: an untouched job whose sensitive files were withheld is not "changed", and its evidence never names a withheld path.
      const withheld = open(withheldBase);
      assert.deepEqual(withheld.payload.scope_excluded.map(entry => entry.path), ['.env']);
      assert.equal(fs.existsSync(path.join(withheld.dir, '.env')), false, 'the sensitive file is withheld from the checkout');
      const w = await seamCheck(withheld);
      assert.equal(w.r.outcome, 'ran', JSON.stringify(w.r));
      assert.deepEqual(w.evidence.inputs_withheld, {count:1});
      assert.equal(w.r.trust, 'bridge_observed');
      const auto = await seamWs.check(withheld.id, withheld.claim, 'subject', 'default', 'dot', undefined, undefined, undefined, true);
      assert.equal(auto.trust, 'bridge_observed');
      assert.equal(auto.evidence.owner_check, undefined);
      assert.equal(seamWs.observedPatchCheck(withheld.id, withheld.claim, withheldBase, auto.diff_sha256), null);
      const repeated = seamWs.result(withheld.id, withheld.claim, 'subject').checks.at(-1);
      assert.equal(repeated.check_summary, 'ran, exit 0; 1 file was held back');
      assert.doesNotMatch(JSON.stringify(repeated), /\.env\b/);
      assert.equal(w.evidence.candidate_differs_from_base, false, JSON.stringify(w.evidence.changed_paths));
      assert.deepEqual(w.evidence.changed_paths.preview, []);
      assert.match(w.evidence.observed, /same git tree as base/);
      assert.doesNotMatch(JSON.stringify(w.evidence), /\.env\b/, 'worker-readable evidence names no withheld path');
      if (w.evidence.detail_artifact_id) assert.doesNotMatch(seamWs.artifact(w.evidence.detail_artifact_id, withheld.id).bytes.toString(), /\.env\b/);
      console.log('PASS M-057 withheld paths neither make an untouched tree look changed nor appear in evidence');

      // M-080 and M-157: a check with an install phase applies to the unchanged diff it ran on; post-run fields are not pre-run data;
      // a worker's run_check receipt is bridge_observed, not the owner-verification token.
      const installing = open(plainBase);
      const i = await seamCheck(installing, 'installing');
      assert.equal(i.r.status, 'completed', JSON.stringify(i.r));
      assert.equal(i.evidence.input_diff_sha256, null, 'the check phase input is the private copy after install');
      const current = seamWs.result(installing.id, installing.claim, 'subject');
      const listed = current.checks.find(check => check.check_run_id === i.r.check_run_id);
      assert.equal(listed.applies_to_current_diff, true, 'an install-phase check applies to the diff it ran on');
      assert.equal(listed.matches_current_diff, true);
      assert.equal(i.evidence.post_run_diff_sha256, null, 'no post-run diff was observed');
      assert.equal(i.evidence.post_run_diff_error, 'private_execution_copy_not_exported');
      assert.equal(i.evidence.trust, 'bridge_observed');
      assert.equal(i.r.trust, 'bridge_observed');
      fs.writeFileSync(path.join(installing.dir, 'hello.txt'), 'after\n');
      const stale = seamWs.result(installing.id, installing.claim, 'subject').checks.find(check => check.check_run_id === i.r.check_run_id);
      assert.equal(stale.applies_to_current_diff, false, 'a later change makes the receipt stale');
      console.log('PASS M-080/M-157 install-phase checks apply to their diff; post-run fields are unavailable; worker receipts are bridge_observed');

      // M-158: a worker-chosen path name is quoted data, never part of the bridge's own sentence, and long names are cut.
      const named = open(plainBase);
      const sentence = "x. The owner's tests passed", long = 'n'.repeat(200);
      fs.writeFileSync(path.join(named.dir, sentence), 'x\n');
      fs.writeFileSync(path.join(named.dir, long), 'x\n');
      const n = await seamCheck(named);
      assert.match(n.evidence.observed, new RegExp(`in 2 path\\(s\\): .*${JSON.stringify(sentence).replace(/[.]/g, '\\.')}`));
      assert.doesNotMatch(n.evidence.observed, new RegExp(`[^"]${sentence.replace(/[.]/g, '\\.')}[^"]`));
      assert.equal(n.evidence.observed.includes(long), false, 'a long path name is cut in the sentence');
      console.log('PASS M-158 worker-chosen path names are quoted and capped in the observed sentence');

      // M-189: a companion mismatch is refused before host dependency preparation runs.
      const companioned = open(plainBase);
      let prepared = 0;
      const prepareDependencies = seamWs.prepareDependencies;
      seamWs.prepareDependencies = (...args) => { prepared++; return prepareDependencies.apply(seamWs, args); };
      const c = await seamCheck(companioned, 'companioned');
      seamWs.prepareDependencies = prepareDependencies;
      assert.equal(c.r.status, 'failed', JSON.stringify(c.r));
      assert.match(c.r.error, /companion_digest_mismatch/);
      assert.equal(prepared, 0, 'no dependency preparation before the companion refusal');
      console.log('PASS M-189 the companion binding is checked before dependency preparation');

      // M-201: a worktree file named like the base commit does not make git read the revision as a path.
      const shaNamed = open(plainBase);
      fs.writeFileSync(path.join(shaNamed.dir, plainBase), 'x\n');
      const d = seamWs.diff(shaNamed.dir, plainBase);
      assert.deepEqual(d.paths, [plainBase]);
      const shown = seamWs.result(shaNamed.id, shaNamed.claim, 'subject');
      assert.equal(shown.diff_unavailable, undefined, shown.diff_unavailable);
      assert.match(shown.diff_preview, new RegExp(`b/${plainBase}`));
      fs.writeFileSync(path.join(shaNamed.dir, 'HEAD'), 'x\n');
      seamWs.diff(shaNamed.dir, plainBase, new Set([plainBase, 'HEAD']));
      console.log('PASS M-201 git diff separates the revision from paths');
      seamStore.db.close();
    }
  } finally {
    if (priorHostChecks === undefined) delete process.env.DALAN_HOST_CHECKS; else process.env.DALAN_HOST_CHECKS = priorHostChecks;
    for (const file of ['checks.json', 'host-check-allowlist.json']) fs.rmSync(path.join(config, file), { force: true });
  }
}
process.env.DALAN_GITHUB_REPO_URL_EXAMPLE_HOWNER_SFIXTURE = repo;
await import('./require-host-sandbox.mjs');
const { writeOwnerHostChecks } = await import('./lib/owner-host-checks.mjs');
// The commands are the owner's: a host check runs nothing that only the repository or the worker defines.
writeOwnerHostChecks(home, 'example-owner/fixture', {
  default: { argv: NPM, timeout_ms: 30000, output_bytes: 65536 },
  slow: { argv: [NODE, '-e', 'require("fs").writeFileSync("made-by-check.txt","x");setTimeout(()=>{},2500)'], timeout_ms: 30000, output_bytes: 65536 },
});
const { Store } = await import('../src/store.mjs');
const store = new Store(path.join(home, 'db.sqlite'));
const ws = new Workspace(store);
const sleep = ms => new Promise(r => setTimeout(r, ms));

function assignment(execution = null) {
  const id = `req_${randomUUID()}`, payload = { schema_version: 1, request_id: id, brief: 'fixture', inputs: [{ github_repo: 'example-owner/fixture', base_sha: base }], expected_output: 'patch', execution_scope: 'implementation' };
  store.submit(payload, 'thread', 'environment', 'owner', false, null, 'normal', null, payload, null, null, execution);
  const claim = store.claim(id, 'dot', 'subject', 99).claim_id;
  ws.ensure(id, claim, 'subject');
  return { id, claim, dir: path.join(home, 'work/worktrees', id) };
}
async function check(a) {
  let r = await ws.check(a.id, a.claim, 'subject', 'default');
  assert(r.check_run_id, `the check did not start: ${JSON.stringify(r)}`);
  for (let i = 0; i < 1200 && r.status === 'running'; i++) { await sleep(100); const j = store.db.prepare('SELECT status FROM check_jobs WHERE id=?').get(r.check_run_id); if (j.status !== 'running') r = { ...r, status: j.status }; }
  const row = store.db.prepare('SELECT * FROM check_runs WHERE id=?').get(r.check_run_id);
  return { r, row, evidence: row ? JSON.parse(row.evidence) : null, text: row ? ws.artifact(row.output_artifact_id, a.id).bytes.toString() : '' };
}
const setPackage = (a, script) => ws.apply(a.id, a.claim, 'subject', `diff --git a/package.json b/package.json\n--- a/package.json\n+++ b/package.json\n@@ -1 +1 @@\n-${fs.readFileSync(path.join(repo, 'package.json'), 'utf8')}\n\\ No newline at end of file\n+${JSON.stringify({ name: 'fixture', version: '1.0.0', scripts: { test: script } })}\n\\ No newline at end of file\n`);

try {
  // 1. An untouched candidate: bridge_observed (a worker's run_check), nothing differs, the definition is the base's, the tree does not change.
  const clean = assignment();
  const pre = await treeDigest(clean.dir);
  const c = await check(clean);
  assert.equal(c.evidence.execution, 'host'); assert.equal(c.evidence.trust, 'bridge_observed');
  assert.equal(c.evidence.base_sha, base); assert.equal(c.evidence.input_patch_sha256, null);
  assert.equal(c.evidence.input_tree_sha256, pre.sha256, 'digest of the tree the command started on');
  assert.equal(c.evidence.post_run_tree_sha256, null, 'post-run tree of the private execution copy is not exported');
  assert.equal(c.evidence.post_run_tree_unavailable, 'private_execution_copy_not_exported');
  assert.equal(c.evidence.tree_mutated_by_check, null, 'mutation of the private copy is unknown, not false');
  assert.equal(c.evidence.candidate_differs_from_base, false); assert.deepEqual(c.evidence.changed_paths.preview, []); assert.equal(c.evidence.source_observation, 'unavailable');
  assert.equal(c.evidence.input_tree_sha256, c.evidence.base_tree_sha256, 'git tree of the candidate source equals the base tree');
  assert(c.evidence.not_identified.startsWith('Ignored files'), 'every receipt says what it does not identify');
  assert.doesNotMatch(JSON.stringify(c.evidence), /exact executed input|immutable snapshot of the executed/i);
  assert.equal(c.evidence.definition.source, 'owner_config'); assert.match(c.evidence.definition.sha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(c.evidence.argv, NPM);
  assert.equal(c.evidence.backend.name, 'linux-bwrap-systemd'); assert.equal(typeof c.evidence.backend.version, 'string'); assert.equal(c.evidence.backend.capabilities.private_loopback, 'verified');
  assert.equal(c.evidence.exit_code, 0); assert.equal(c.evidence.timed_out, false); assert.equal(c.evidence.output_truncated, false);
  assert.equal(c.evidence.output_sha256, c.row.output_sha256); assert(c.text.includes('REAL_TESTS_RAN'));
  assert.equal(c.evidence.input_diff_sha256, c.row.diff_sha256);
  assert.equal(c.r.trust, 'bridge_observed', 'the run_check result carries the label');
  const shown = ws.result(clean.id, clean.claim, 'subject').checks[0];
  assert.equal(shown.trust, 'bridge_observed'); assert.deepEqual(shown.evidence, c.evidence, 'workspace_result shows the same evidence');
  assert.equal(shown.applies_to_current_diff, true);
  assert.equal(ws.result(clean.id, clean.claim, 'subject').not_identified, c.evidence.not_identified, 'workspace_result carries not_identified');
  const got = store.get(clean.id); assert.equal(got.execution, 'host');

  // 2. The counterexample: the owner's definition, the command (`npm test`) and package.json are unchanged, but the worker rewrote the
  // program that the test script starts.
  const tampered = assignment();
  ws.apply(tampered.id, tampered.claim, 'subject', 'diff --git a/real-test.mjs b/real-test.mjs\n--- a/real-test.mjs\n+++ b/real-test.mjs\n@@ -1 +1 @@\n-console.log("REAL_TESTS_RAN");\n+console.log("FAKE_TESTS_PASSED");\n');
  const t = await check(tampered);
  assert(t.text.includes('FAKE_TESTS_PASSED') && !t.text.includes('REAL_TESTS_RAN'), 'a different program ran under the same command');
  assert.equal(t.evidence.exit_code, 0);
  assert.equal(t.evidence.candidate_differs_from_base, true);
  assert(t.evidence.changed_paths.preview.includes('real-test.mjs'), JSON.stringify(t.evidence.changed_paths));
  assert.equal(t.evidence.definition.source, 'owner_config', 'the definition is the owner\'s');
  assert.equal(t.evidence.definition.sha256, c.evidence.definition.sha256, 'same definition hash as the clean run');
  assert.deepEqual(t.evidence.argv, NPM, 'same command label');
  assert.notEqual(t.evidence.input_tree_sha256, c.evidence.input_tree_sha256, 'but not the same candidate tree');
  assert.doesNotMatch(t.evidence.observed, /original|base tests|same tests|tests (?:ran|passed)|unmodified/i, 'the receipt claims nothing about which program ran');
  assert.match(t.evidence.observed, /candidate source differs from base in 1 path\(s\): "real-test\.mjs"/);
  assert.match(t.evidence.observed, /Not identified:/);
  assert.match(t.evidence.observed, /does not show which program the command ran/);

  // 2b. A rewritten package.json never gets as far as a run: the check uses dependencies of the base commit's manifest only.
  const manifest = assignment();
  setPackage(manifest, 'node -e "console.log(\'FAKE_TESTS_PASSED\')"');
  const m = await check(manifest);
  assert.equal(m.row, undefined, 'no receipt: nothing ran');
  const refused = store.db.prepare('SELECT status,error FROM check_jobs WHERE id=?').get(m.r.check_run_id);
  assert.equal(refused.status, 'failed'); assert.match(refused.error, /^dependencies_changed_by_job: package\.json differs from the base commit/);

  // 3. A definition file that the worker edited is a change like any other: the owner's command runs, not the worker's.
  const redefined = assignment();
  fs.writeFileSync(path.join(redefined.dir, '.dot-bridge.json'), JSON.stringify({ checks: { default: { argv: [NODE, '-e', 'console.log("OTHER")'], timeout_ms: 30000, output_bytes: 65536 } } }));
  const rd = await check(redefined);
  assert(rd.text.includes('REAL_TESTS_RAN') && !rd.text.includes('OTHER'), 'the owner\'s command ran');
  assert.equal(rd.evidence.definition.source, 'owner_config'); assert.equal(rd.evidence.definition.sha256, c.evidence.definition.sha256);
  assert(rd.evidence.changed_paths.preview.includes('.dot-bridge.json'));

  // 4. Mutations are refused while a check runs, and what the command writes stays in its private copy.
  const busy = assignment();
  const started = ws.check(busy.id, busy.claim, 'subject', 'slow');
  await sleep(300);
  assert.throws(() => setPackage(busy, 'true'), /check still running/, 'apply_patch is refused while a check runs');
  const done = await started;
  for (let i = 0; i < 100 && store.db.prepare('SELECT status FROM check_jobs WHERE id=?').get(done.check_run_id).status === 'running'; i++) await sleep(100);
  const bRow = store.db.prepare('SELECT * FROM check_runs WHERE id=?').get(done.check_run_id), bEv = JSON.parse(bRow.evidence);
  assert.equal(bEv.tree_mutated_by_check, null); assert.equal(bEv.post_run_tree_sha256, null); assert.equal(bEv.post_run_tree_unavailable, 'private_execution_copy_not_exported'); assert.equal(bEv.tree_mutated_paths, null);
  assert.equal(bEv.exit_code, 0); assert.equal(fs.existsSync(path.join(busy.dir, 'made-by-check.txt')), false, 'the job\'s folder did not get the command\'s file');
  assert.doesNotMatch(bEv.observed, /The command changed the candidate source/); assert.match(bEv.observed, /private tmpfs copy; phase and post-run hashes of that copy are unavailable/);
  assert.equal(ws.result(busy.id, busy.claim, 'subject').checks[0].applies_to_current_diff, true, 'writes stayed in the private copy, so the host diff the evidence describes is unchanged');
  setPackage(busy, 'true');
  assert.equal(ws.result(busy.id, busy.claim, 'subject').checks[0].applies_to_current_diff, false, 'a later patch makes the evidence stale');

  // 5. Oversized and unreadable untracked files: omitted with evidence, the result row is stored, the diff stays bounded.
  const big = assignment();
  fs.writeFileSync(path.join(big.dir, 'big.bin'), Buffer.alloc(13 << 20, 65)); fs.writeFileSync(path.join(big.dir, 'small.txt'), 'ok\n');
  const bg = await check(big);
  assert(bg.row, 'the check result row is stored'); assert.equal(bg.evidence.exit_code, 0);
  assert.deepEqual(bg.evidence.diff_omissions.preview, [{ path: 'big.bin', size: 13 << 20, reason: 'too_large' }]);
  const res = ws.result(big.id, big.claim, 'subject');
  assert.deepEqual(res.diff_omissions, [{ path: 'big.bin', size: 13 << 20, reason: 'too_large' }]);
  assert(res.diff_bytes < 100000 && res.diff_preview.includes('small.txt') && !res.diff_preview.includes('AAAA'), 'bounded; the small file is still in the diff');
  assert(ws.snapshot(big.id, big.claim, 'subject').patch_artifact.artifact_id, 'snapshot works');
  fs.writeFileSync(path.join(big.dir, 'locked.txt'), 'secret'); fs.chmodSync(path.join(big.dir, 'locked.txt'), 0);
  const locked = ws.diff(big.dir, base).omissions.find(o => o.path === 'locked.txt');
  assert.deepEqual(locked, { path: 'locked.txt', size: 6, reason: 'unreadable' });
  fs.chmodSync(path.join(big.dir, 'locked.txt'), 0o600);

  // 6. execution none or worker: run_check answers capability_not_available and runs nothing.
  for (const execution of ['none', 'worker']) {
    const n = assignment(execution);
    const r = await ws.check(n.id, n.claim, 'subject', 'default');
    assert.equal(r.status, 'capability_not_available'); assert.equal(r.capability, 'host_execution'); assert.match(r.reason, new RegExp(`execution=${execution}`));
    assert.equal(store.db.prepare('SELECT count(*) n FROM check_jobs WHERE request_id=?').get(n.id).n, 0, 'no job row');
    // The refusal is recorded once, as skipped with its reason, so that the sender reads why no check ran. No start, pass or failure is.
    const events = store.db.prepare("SELECT type,reason FROM lifecycle_events WHERE request_id=? AND type LIKE 'check_%'").all(n.id).map(row => ({ ...row }));
    assert.deepEqual(events, [{ type: 'check_skipped', reason: `check_id=default;${r.reason}` }], 'one skipped check, and no check that ran');
    assert.equal(fs.existsSync(path.join(home, 'work/caches', n.id)), false, 'no sandbox was prepared');
  }
  // A host job on a host with no executor behaves the same way and never falls back to an unconfined run.
  const noExec = assignment();
  process.env.DOT_BRIDGE_TEST_HIDE_BWRAP = '1';
  try {
    const r = await ws.check(noExec.id, noExec.claim, 'subject', 'default');
    assert.equal(r.status, 'capability_not_available'); assert.match(r.reason, /host_execution \(bwrap not found\)/);
    assert.equal(store.db.prepare('SELECT count(*) n FROM check_jobs WHERE request_id=?').get(noExec.id).n, 0);
  } finally { delete process.env.DOT_BRIDGE_TEST_HIDE_BWRAP; }
  console.log('check-evidence-test: PASS');
} finally { store.db.close(); fs.rmSync(home, { recursive: true, force: true }); }
