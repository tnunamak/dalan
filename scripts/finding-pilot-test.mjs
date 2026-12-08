import assert from 'node:assert/strict';
import test from 'node:test';
import {planFindings, validateFindingReceipt} from './finding-pilot.mjs';

const base = '1'.repeat(40), head = '2'.repeat(40), testHash = 'a'.repeat(64);
const scopeHash = 'b'.repeat(64), artifact = 'c'.repeat(64), repo = 'owner/project';
const selector = 'node --test test/fixture.test.mjs';
const contract = { repo, base_sha: base, candidate_sha: head, finding_id: 'finding-a',
  file:'src/a.js', test_sha256:testHash, scope_sha256:scopeHash, artifact_sha256:artifact,
  selector, expected_assertion:'fixture regression' };
const run = (revision, exitCode, result, outputTail, sha = null) => ({
  repo, revision, finding_id:contract.finding_id, file:contract.file, test_sha256:testHash,
  scope_sha256:scopeHash, artifact_sha256:sha, selector, exit_code: exitCode, result,
  output_tail:outputTail, source:'bridge_verified' });
const red = run(base, 1, 'assertion_failed', "fixture regression\n");
const green = run(head, 0, 'passed', 'fixture passed', artifact);

test('nominated pin, dedup, byte-stable grouping and separate stable recheck sample', () => {
  const records = Array.from({length:50}, (_,i) => ({ finding_id:'finding-'+String(i).padStart(2,'0'),
    repo, base_sha:base, file: i < 25 ? 'src/b.js' : 'src/a.js', kind:'functional' }));
  const duplicates = [...records, records[30], {...records[0], file:'src/other.js'},
    {...records[1], finding_id:'different-repo', repo:'other/project'},
    {...records[2], finding_id:'not-functional', kind:'security'},
    {...records[3], finding_id:'outside', file:'../outside.js'}];
  const plan = rows => planFindings({repo, base_sha:base, findings:rows});
  const first = plan(duplicates);
  assert.deepEqual(first, plan([...duplicates].reverse()));
  assert.equal(first.candidate_count, 49);
  assert.equal(first.staged_count, 10);
  assert.equal(first.batches.length, 1);
  assert.equal(first.batches[0].file, 'src/a.js');
  assert.equal(first.independent_recheck.length, 1);
  assert.ok(first.batches[0].finding_ids.includes(first.independent_recheck[0]));
  assert.deepEqual(first.conflicts,['finding-00']);
});

test('same exact assertion red then green binds revisions and artifact', () => {
  const result = validateFindingReceipt(contract, {baseline:red, candidate:green});
  assert.equal(result.outcome, 'verified_fix');
  assert.equal(result.finding_id, contract.finding_id);
  assert.equal(result.baseline.exit_code, 1);
  assert.equal(result.candidate.artifact_sha256, artifact);
  assert.equal(validateFindingReceipt(contract, {baseline:run(base,0,'passed','one passed')}).outcome, 'not_reproduced');
  assert.equal(validateFindingReceipt(contract, {baseline:{...red,source:'worker_reported'},
    candidate:{...green,source:'worker_reported'}}).outcome, 'worker_attested_fix');
});

test('scope drift, missing checks, wrong assertion, setup failure and mixed provenance stay open', () => {
  for (const evidence of [{baseline:red}, {candidate:green},
    {baseline:{...red,result:'setup_error'},candidate:green},
    {baseline:{...red,output_tail:'different assertion'},candidate:green},
    {baseline:red,candidate:{...green,selector:'unregistered shell text'}},
    {baseline:red,candidate:{...green,revision:base}},
    {baseline:red,candidate:{...green,artifact_sha256:scopeHash}},
    {baseline:red,candidate:{...green,scope_sha256:artifact}},
    {baseline:red,candidate:{...green,test_sha256:scopeHash}},
    {baseline:red,candidate:{...green,source:'worker_reported'}},
    {baseline:red,candidate:{...green,output_tail:'a'.repeat(8193)}}]) {
    assert.equal(validateFindingReceipt(contract,evidence).outcome,'open');
  }
});
