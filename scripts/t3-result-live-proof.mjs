#!/usr/bin/env node
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { resultDeliveryIds, t3Home } from '../src/t3-transport.mjs';

const args = process.argv.slice(2);
// Fail-closed interim: a supplied SQLite projection cannot establish owner authority,
// accepted delivery, or which receiver incarnation the installed runtime will address,
// so --execute is refused unconditionally and this proof cannot pass yet. Tracked
// follow-up: re-add an execute path only once it accepts an independently bound
// trusted receiver; do not restore dispatch against an unbound supplied target.
if (args.includes('--execute')) {
  console.error(JSON.stringify({ status:'refused', code:'trusted_runtime_binding_unavailable',
    phase:'preflight', interim:true, executeAvailable:false,
    nextStep:'Re-add --execute only with an independently bound trusted receiver; until then this proof cannot pass.',
    dispatched:false, authIssued:false, acceptanceProved:false }));
  process.exit(2);
}
const value = name => {
  const index = args.indexOf(name);
  return index < 0 ? undefined : args[index + 1];
};
const projectId = value('--project-id');
const environmentId = value('--environment-id');
const databasePath = value('--database');
const repoRoot = value('--repo-root');
const scratchThreadId = value('--thread-id');
const resume = args.includes('--resume');
const required = { '--project-id': projectId, '--environment-id': environmentId, '--database': databasePath, '--repo-root': repoRoot, '--thread-id': scratchThreadId };
if (Object.entries(required).some(([, item]) => !item)) {
  console.error('Usage: node scripts/t3-result-live-proof.mjs --project-id ID --environment-id ID --database PATH --repo-root PATH --thread-id ID [--resume]');
  process.exit(2);
}
if (databasePath !== path.resolve(databasePath) || repoRoot !== path.resolve(repoRoot)) {
  console.error('Database and repo root must be explicit absolute paths.');
  process.exit(2);
}

const dbPath = realpathSync(databasePath);
const expectedRepo = realpathSync(repoRoot);
(() => {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA query_only = ON');
    const row = db.prepare('SELECT project_id, workspace_root, deleted_at FROM projection_projects WHERE project_id = ?').get(projectId);
    assert(row, 'specified project does not exist in supplied receiver database');
    assert.equal(row.deleted_at, null, 'specified project is deleted');
    assert.equal(realpathSync(row.workspace_root), expectedRepo, 'project workspace root does not exactly match supplied repo root');
  } finally { db.close(); }
})();

function readState(threadId, ids) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA query_only = ON');
    const schema = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(row => row.name));
    for (const table of ['orchestration_command_receipts', 'orchestration_v2_projection_threads', 'orchestration_v2_projection_runs', 'orchestration_v2_projection_messages', 'orchestration_v2_effect_outbox']) {
      assert(schema.has(table), `receiver database lacks expected table ${table}`);
    }
    const thread = db.prepare('SELECT project_id, archived_at, deleted_at FROM orchestration_v2_projection_threads WHERE thread_id = ?').get(threadId) ?? null;
    const receipt = db.prepare('SELECT command_id, aggregate_id AS thread_id, command_type, result_sequence, status FROM orchestration_command_receipts WHERE command_id = ?').all(ids.commandId);
    const messageCount = db.prepare('SELECT count(*) AS count FROM orchestration_v2_projection_messages WHERE thread_id = ? AND message_id = ?').get(threadId, ids.messageId).count;
    const totalMessageCount = db.prepare('SELECT count(*) AS count FROM orchestration_v2_projection_messages WHERE thread_id = ?').get(threadId).count;
    const runCount = db.prepare('SELECT count(*) AS count FROM orchestration_v2_projection_runs WHERE thread_id = ?').get(threadId).count;
    const activeRunCount = db.prepare("SELECT count(*) AS count FROM orchestration_v2_projection_runs WHERE thread_id = ? AND lower(status) IN ('starting', 'running')").get(threadId).count;
    const effectCount = db.prepare('SELECT count(*) AS count FROM orchestration_v2_effect_outbox WHERE thread_id = ?').get(threadId).count;
    const providerStartCount = db.prepare("SELECT count(*) AS count FROM orchestration_v2_effect_outbox WHERE thread_id = ? AND effect_type = 'provider-turn.start'").get(threadId).count;
    return { thread, receipt, receiptCount: receipt.length, messageCount,totalMessageCount, runCount, activeRunCount, effectCount, providerStartCount };
  } finally { db.close(); }
}

const jobId = `dot-bridge-owner-proof:${scratchThreadId}`, effectId = 'receiver-dedupe-proof-result';
const ids = resultDeliveryIds(jobId,effectId);
function verifyInitial(before) {
  assert(before.thread,'specified scratch thread is missing');
  assert.equal(before.thread.project_id,projectId,'scratch thread is bound to a different project');
  assert.equal(before.thread.archived_at,null);
  assert.equal(before.thread.deleted_at,null);
  for(const name of ['receiptCount','messageCount','totalMessageCount','runCount'])
    assert.equal(before[name],resume?1:0,name);
  assert.equal(before.activeRunCount,0);
  assert.equal(before.providerStartCount,0);
  if(resume) {
    assert.equal(before.receipt[0].thread_id,scratchThreadId);
    assert.equal(before.receipt[0].command_type,'message.dispatch');
  } else assert.equal(before.effectCount,0);
}
try {
  verifyInitial(readState(scratchThreadId,ids));
  console.log(JSON.stringify({ mode:'dry-run', status:'supplied_snapshot_matches_unverified',
    projectId,environmentId,database:dbPath,repoRoot:expectedRepo,scratchThreadId,
    resumeRequested:resume, t3Home:t3Home(), t3HomeVerified:false,
    wouldDispatchTwiceWithDeferStart:false, executeAvailable:false,
    runtimeBindingVerified:false, dispatched:false,
    authIssued:false,acceptanceProved:false },null,2));
} catch {
  console.error(JSON.stringify({ status:'failed', phase:'snapshot-check', scratchThreadId,
    code:'supplied_snapshot_check_failed', dispatched:false, authIssued:false, acceptanceProved:false }));
  process.exitCode = 1;
}
