#!/usr/bin/env node
// v3 W6.1, row W6a-04: "The owner may still choose a report-only/manual binding; no ability to wake, execute, publish or
// dispatch is implied by permission to return a report." Audit ruling 12-15: a report-only binding is the existing worker mode
// 'manual' (the owner declares it at pairing) with execution 'none' (the default for a job). No new table or role.
//
// A real bridge process pairs a worker with `--mode manual` through the real OAuth path. The worker claims a job and returns
// its report; the owner reads it. Then, through that same binding, each of wake, execute, publish and dispatch is refused
// or absent. Workspace tools are switched ON in the bridge, so a refused host check is refused because of the binding,
// not because the feature is off.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { Bridge } from './w6a-bridge-fixture.mjs';
import { workGrantProblem } from '../src/publication-authority.mjs';

class WorkspaceOnBridge extends Bridge {
  get env() { return { ...super.env, DALAN_ENABLE_WORKSPACE: '1' }; }
}
const job = id => ({ schema_version: 1, request_id: id, brief: 'Pick a label.', inputs: [], expected_output: 'One label', execution_scope: 'read-only' });
const refused = out => { assert.equal(out.error, true, `expected a refusal, got: ${out.text}`); return out.text; };

let root, bridge, access, claimId;
const ID = 'req_report_only_1';

before(async () => {
  root = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'w6a-report-only-'));
  bridge = new WorkspaceOnBridge(root, { lark: { workspaceAllowed: true }, duet: {} });
  await bridge.start();
  ({ access } = await bridge.pair('lark', { startArgs: ['--mode', 'manual'] }));
  const submitted = bridge.cli(['submit', '--stdin', '--json', '--worker', 'lark'], JSON.stringify(job(ID)));
  assert.equal(submitted.code, 0, submitted.stderr + submitted.stdout);
  const claimed = await bridge.tool(access, 'claim', { request_id: ID, claimant: 'lark' });
  assert.equal(claimed.error, false, claimed.text);
  claimId = JSON.parse(claimed.text).claim_id;
});
after(async () => { await bridge?.stop(); if (root) fs.rmSync(root, { recursive: true, force: true }); });

test('the binding is the existing manual mode with execution none, and it can return a report the owner reads', async () => {
  const mode = bridge.status().by_worker.lark.wake_mode;
  assert.deepEqual([mode.declared_mode, mode.evidenced_mode, mode.unattended], ['manual', 'manual', false]);
  assert.deepEqual(bridge.sql('SELECT execution FROM assignments WHERE request_id=?', ID).map(r => r.execution), ['none']);
  const finished = await bridge.tool(access, 'finish', { request_id: ID, claim_id: claimId, outcome: 'completed', summary: 'label chosen', result: 'LABEL-A' });
  assert.equal(finished.error, false, finished.text);
  assert.equal(JSON.parse(finished.text).result_authority, true);
  const seen = bridge.cli(['get', ID, '--json']).json();
  assert.equal(seen.status, 'finished');
  assert.equal(seen.report.result, 'LABEL-A', 'the owner reads the returned report');
});

test('wake: the report starts nothing, no subscription or push exists, and automatic continuation is refused with its typed reason', async () => {
  assert.equal(bridge.sql('SELECT COUNT(*) AS n FROM subscriptions')[0].n, 0, 'no wake subscription exists for the binding');
  assert.equal(bridge.sql('SELECT COUNT(*) AS n FROM notifications WHERE subscription_id IS NOT NULL')[0].n, 0, 'no push to any endpoint was queued by the return');
  const on = bridge.cli(['wake', 'on', '--harness', 'claude', '--json']);
  assert.notEqual(on.code, 0, on.stdout);
  assert.match(on.stdout + on.stderr, /"error":"continuation_unavailable:/);
  const status = bridge.cli(['wake', 'status', '--json']).json();
  assert.equal(status.enabled, false);
  assert.deepEqual(status.ledger.recent, [], 'no continuation or attention effect was recorded');
  assert.match(bridge.status().by_worker.lark.wake_mode.unattended_note, /not unattended/);
  // The worker cannot raise its own wake either: what it writes to its owner waits in the owner's inbox and starts nothing.
  assert.equal(JSON.parse((await bridge.tool(access, 'notify_owner', { text: 'wake up' })).text).state, 'waiting');
  assert.deepEqual(bridge.cli(['wake', 'status', '--json']).json().ledger.recent, []);
});

test('execute: no host check or workspace write is reachable, and a host-execution job to the binding is refused', async () => {
  // A second job with the claim still open would be needed to try checks; the finished job's claim is closed, so use a fresh one.
  const second = 'req_report_only_2';
  assert.equal(bridge.cli(['submit', '--stdin', '--json', '--worker', 'lark'], JSON.stringify(job(second))).code, 0);
  const claimed = JSON.parse((await bridge.tool(access, 'claim', { request_id: second, claimant: 'lark' })).text).claim_id;
  assert.match(refused(await bridge.tool(access, 'run_check', { request_id: second, claim_id: claimed, check_id: 'default' })), /one pinned GitHub input required|read_only_assignment/);
  assert.match(refused(await bridge.tool(access, 'list_files', { request_id: second, claim_id: claimed })), /one pinned GitHub input required|read_only_assignment/);
  assert.match(refused(await bridge.tool(access, 'apply_patch', { request_id: second, claim_id: claimed, patch: 'x' })), /read_only_assignment/);
  const host = { ...job('req_report_only_host'), execution_scope: 'implementation', inputs: [{ github_repo: 'acme/project', base_sha: 'a'.repeat(40) }], checks: ['default'] };
  const submitted = bridge.cli(['submit', '--stdin', '--json', '--worker', 'lark', '--execution', 'host'], JSON.stringify(host));
  assert.notEqual(submitted.code, 0, submitted.stdout);
  assert.match(submitted.stdout + submitted.stderr, /repository acme\/project is not allowed for worker/);
  assert.equal(JSON.parse(submitted.stderr.trim().split('\n').at(-1)).code, 'refused_before_send', 'a program can tell this no from a lost answer');
  assert.deepEqual(bridge.sql("SELECT request_id FROM assignments WHERE execution<>'none'"), [], 'no job with host execution exists');
});

test('publish: the binding carries no publication grant and the finished report cannot be published', () => {
  const relationship = bridge.sql('SELECT relationship_id,publish_grant,ended_at FROM relationships WHERE counterpart_ref=?', 'lark').map(r => ({ ...r }));
  assert.equal(relationship.length, 1);
  assert.equal(relationship[0].publish_grant, null, 'the worker relationship holds no publication grant');
  assert.equal(workGrantProblem({ relationship_id: relationship[0].relationship_id, ended: false, publish_grant: null }, 'acme/project'), 'no_work_grant');
  const published = bridge.cli(['materialize', ID, '--dry-run', '--json']);
  assert.notEqual(published.code, 0, published.stdout);
  assert.match(published.stdout + published.stderr, /needs one repository and a sealed patch/);
});

test('dispatch: the binding has no way to submit another job or run a registry tool, and the return created no job', async () => {
  const BUILT_IN = ['ask_question', 'checkpoint', 'consume_answer', 'finish_provider_refusal', 'read_archive_input'];
  const listed = await bridge.tool(access, 'list_tools', {});
  assert.equal(listed.error, false, listed.text);
  assert.deepEqual(JSON.parse(listed.text).tools.map(t => t.name).sort(), BUILT_IN, 'the only registry tools are the built-in claim-bound verbs');
  assert.match(refused(await bridge.tool(access, 'submit', { assignment: job('req_report_only_extra') })), /unknown tool/);
  assert.match(refused(await bridge.tool(access, 'call_tool_write', { tool: 'dispatch_job', arguments: {}, schema_hash: 'a'.repeat(64), idempotency_key: 'k-dispatch-1' })), /\S/);
  const tools = (await bridge.rpc(access, 'tools/list', {})).result.tools.map(t => t.name);
  for (const name of tools) assert.doesNotMatch(name, /submit|dispatch|publish|wake|spawn/i, `tool ${name} would dispatch`);
  assert.deepEqual(bridge.sql('SELECT request_id FROM assignments ORDER BY request_id').map(r => r.request_id), [ID, 'req_report_only_2'], 'only the jobs the owner submitted exist');
});
