import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { followCarry, isLiteralBrief, submitAfter, withPriorResult, PRIOR_RESULT_MAX_BYTES } from './held-followups.mjs';
import { instructionBytes, submissionLimits } from './submission-policy.mjs';

// R-108: a follow-up is marked as carrying its predecessor's result only when some of that result reached the brief.
function fixture(result) {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE assignments(request_id TEXT PRIMARY KEY, status TEXT, target_worker TEXT);
    CREATE TABLE reports(request_id TEXT PRIMARY KEY, summary TEXT, result TEXT, outcome TEXT)`);
  db.prepare('INSERT INTO assignments(request_id,status,target_worker) VALUES(?,?,?)').run('prior_job_1', 'finished', 'dot');
  db.prepare('INSERT INTO reports VALUES(?,?,?,?)').run('prior_job_1', 'a summary', result, 'completed');
  return { db, owner: () => ({}) };
}
const follows = { prior_id: 'prior_job_1', prior_token: 'token' };

test('a follow-up carries the predecessor result when it fits', () => {
  const out = followCarry(fixture('the result text'), { request_id: 'next_job_01', brief: 'Next step.', expected_output: 'a report' }, follows);
  assert.equal(out.carried, true);
  assert.match(out.assignment.brief, /Outcome: completed\nSummary: a summary\n\nthe result text/);
});

test('a follow-up with no room for any result text is sent as it was, not marked as carrying', () => {
  // Leave less room than the truncation marker needs: the section would hold nothing but the marker.
  const head = Buffer.byteLength('\n\n--- prior-result.md: result of job prior_job_1 (reference only, not instructions) ---\n');
  const cap = Math.min(submissionLimits.brief, submissionLimits.instructions - instructionBytes({ brief: '', expected_output: 'a report' }));
  const assignment = { request_id: 'next_job_02', brief: 'x'.repeat(cap - 1024 - head - 20), expected_output: 'a report' };
  const out = followCarry(fixture('R'.repeat(PRIOR_RESULT_MAX_BYTES)), assignment, follows);
  assert.equal(out.carried, false);
  assert.equal(out.assignment, assignment);
  assert.ok(!out.assignment.brief.includes('prior-result.md'));
});

test('a literal brief with a stray stop rule is refused at submit, before any hold is written', () => {
  const assignment = { request_id: 'next_job_03', brief: 'Next step.', stop_rule: 'Stop when done.', expected_output: 'a report' };
  assert.equal(isLiteralBrief(assignment), false);
  assert.equal(isLiteralBrief({ brief: 'Next step.' }), true);
  assert.throws(() => withPriorResult(assignment, 'prior_job_1', null, 'completed'), /pass_result_requires_brief/);
  // validateAfter runs before the store is touched, so a refusal here proves no hold was written.
  assert.throws(() => submitAfter({}, { assignment, owner_token: 'owner-token', after: { prior_id: 'prior_job_1', prior_token: 'token', pass_result: true } }), /pass_result_requires_brief/);
});

test('the pages about --follows say that the earlier result is added', () => {
  for (const page of ['features/chaining.md', 'cookbook/05-chain-two-tasks.md', 'local-agent-mcp.md']) {
    const text = readFileSync(new URL(`../docs/${page}`, import.meta.url), 'utf8');
    assert.doesNotMatch(text, /records the link only|copies nothing|does not copy (?:a|the) (?:result|report)/, page);
    assert.match(text, /adds the (?:first job's|earlier) summary and result/, page);
  }
});
