#!/usr/bin/env node
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { cliCommand, dispatchT3Result, resultDeliveryIds, runtime, t3Home } from '../src/t3-transport.mjs';

const args = process.argv.slice(2);
const execute = args.includes('--execute');
const value = name => {
  const index = args.indexOf(name);
  return index < 0 ? undefined : args[index + 1];
};
const projectId = value('--project-id');
const environmentId = value('--environment-id');
const databasePath = value('--database');
const repoRoot = value('--repo-root');
const t3Command = value('--t3-command');
const scratchThreadId = value('--thread-id');
const resume = args.includes('--resume');
const required = { '--project-id': projectId, '--environment-id': environmentId, '--database': databasePath, '--repo-root': repoRoot, '--thread-id': scratchThreadId };
if (Object.entries(required).some(([, item]) => !item) || (execute && !t3Command)) {
  console.error('Usage: node scripts/t3-result-live-proof.mjs --project-id ID --environment-id ID --database PATH --repo-root PATH [--t3-command ABSOLUTE_PATH] --thread-id ID [--execute] [--resume]');
  process.exit(2);
}
if (databasePath !== path.resolve(databasePath) || repoRoot !== path.resolve(repoRoot) || (execute && (!path.isAbsolute(t3Command) || !realpathSync(t3Command)))) {
  console.error('Database, repo root, and execute-mode t3 command must be explicit absolute paths.');
  process.exit(2);
}

const dbPath = realpathSync(databasePath);
const expectedRepo = realpathSync(repoRoot);
const project = (() => {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA query_only = ON');
    const row = db.prepare('SELECT project_id, workspace_root, deleted_at FROM projection_projects WHERE project_id = ?').get(projectId);
    assert(row, 'specified project does not exist in supplied receiver database');
    assert.equal(row.deleted_at, null, 'specified project is deleted');
    assert.equal(realpathSync(row.workspace_root), expectedRepo, 'project workspace root does not exactly match supplied repo root');
    return row;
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

let phase = 'preflight';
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
  if (!execute) {
    console.log(JSON.stringify({ mode:'dry-run',projectId,environmentId,database:dbPath,repoRoot:expectedRepo,
      scratchThreadId,t3Home:t3Home(),wouldDispatchTwiceWithDeferStart:true,authIssued:false,acceptanceProved:false },null,2));
    process.exit(0);
  }

  const previousCommand=process.env.DALAN_T3_COMMAND;
  process.env.DALAN_T3_COMMAND=t3Command;
  try {
    phase='runtime-check';
    const target=await runtime(t3Home());
    assert.equal(target.environmentId,environmentId,'runtime environment ID differs from explicit target');
    await cliCommand(target.serverVersion);

    const message = 'Inert retry proof. Keep this run held; do not release or start provider work.';
    let prior = null;
    const attempts = [];
    const sessionIds = [];
    for (let attempt = 1; attempt <= 2; attempt++) {
      phase = `before-send-${attempt}`;
      const before = readState(scratchThreadId, ids);
      assert.equal(before.providerStartCount, 0, 'provider-turn.start outbox effect exists before send');
      assert.equal(before.activeRunCount, 0, 'running/starting run exists before send');
      if(attempt===1) verifyInitial(before);
      else assert.deepEqual(before,prior,'receiver state changed between first response and retry');

      phase = `dispatch-${attempt}`;
      const result = await dispatchT3Result(scratchThreadId, environmentId, jobId, effectId, message, { dispatchMode: { type: 'defer_start' }, onSession: id => sessionIds.push(id) });
      phase = `after-send-${attempt}`;
      const after = readState(scratchThreadId, ids);
      assert.equal(after.providerStartCount, 0, 'provider-turn.start outbox effect exists after send');
      assert.equal(after.activeRunCount, 0, 'running/starting run exists after send');
      assert.equal(after.receiptCount, 1, 'expected one durable command receipt');
      assert.equal(after.receipt[0].command_type, 'message.dispatch');
      assert.equal(after.receipt[0].thread_id, scratchThreadId);
      assert.equal(after.messageCount, 1, 'expected one persisted message for stable message ID');
      assert.equal(after.totalMessageCount, 1, 'scratch thread contains only the probe message');
      assert.equal(after.runCount, 1, 'expected one held run for scratch thread');
      if (attempt === 2) {
        assert.deepEqual(result, attempts[0].result, 'retry returned a different command receipt');
        assert.deepEqual(after, prior, 'retry changed receipt/message/run/effect counts');
      }
      else prior = after;
      attempts.push({ result, state: after });
    }

    assert.equal(new Set(sessionIds).size, 2, 'proof requires two distinct authentication sessions');
    console.log(JSON.stringify({ status: 'passed', resumedAcceptedEffect:resume, sessionIds, scratchThreadId, projectId: project.project_id, environmentId, ids, attempts: attempts.length, dispatchResults: attempts.map(item => item.result), receipt: attempts[1].state.receipt[0], counts: { messages: attempts[1].state.messageCount, runs: attempts[1].state.runCount, effects: attempts[1].state.effectCount }, providerTurnStartEffects: 0, activeRuns: 0, threadDisposition: 'left held for owner review; no archive command sent' }, null, 2));
  } finally {
    if (previousCommand === undefined) delete process.env.DALAN_T3_COMMAND;
    else process.env.DALAN_T3_COMMAND = previousCommand;
  }
} catch {
  console.error(JSON.stringify({ status: 'failed', phase, scratchThreadId, instruction: scratchThreadId ? 'Leave this scratch thread held; inspect the read-only receiver state before any cleanup or release.' : 'No scratch thread ID was returned; inspect the local receiver before retrying.' }));
  process.exitCode = 1;
}
