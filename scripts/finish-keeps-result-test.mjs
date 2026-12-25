#!/usr/bin/env node
// A worker that finishes with a good result must not lose it to a fixable summary or note problem.
// Workers often do not retry after a validation error, so these cases are accepted and marked instead of refused.
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { fixtureEnv } from '../src/test-support/fixture-env.mjs';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

const repo = resolve(new URL('..', import.meta.url).pathname);
const home = await mkdtemp(join(tmpdir(), 'dalan-finish-keeps-'));
let port;
const children = new Set();
const env = { ...fixtureEnv(home), HOME: home, DOT_BRIDGE_ALLOW_PRIVATE_WEBHOOKS: '1', DOT_BRIDGE_T3_DRY_RUN: '1',
  DOT_BRIDGE_ALLOW_INSECURE_PUBLIC: '1', DOT_BRIDGE_BIND_HOST: '127.0.0.1', DOT_BRIDGE_PORT: '0' };

function run(argv, input) {
  return new Promise(done => {
    const child = spawn(argv[0], argv.slice(1), { cwd: repo, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', c => { stdout += c; });
    child.stderr.setEncoding('utf8').on('data', c => { stderr += c; });
    child.on('close', code => done({ code, stdout, stderr }));
    child.stdin.end(input ?? '');
  });
}
async function startService(extraEnv = {}) {
  port = undefined;
  const child = spawn(process.execPath, ['src/server.mjs'], { cwd: repo, env: { ...env, ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'] });
  children.add(child);
  let output = '';
  child.stdout.setEncoding('utf8').on('data', c => { output += c; const m = output.match(/MCP listening on 127\.0\.0\.1:(\d+)/); if (m) port = Number(m[1]); });
  child.stderr.setEncoding('utf8').on('data', c => process.stderr.write(c));
  for (let i = 0; i < 280 && !port; i++) await new Promise(r => setTimeout(r, 25));
  assert(port, 'service did not start');
  return child;
}
async function stopService(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise(r => child.once('exit', r));
  const kill = setTimeout(() => child.kill('SIGKILL'), 2000);
  child.kill('SIGTERM');
  try { await exited; } finally { clearTimeout(kill); }
}
let secret;
async function call(name, args) {
  const response = await fetch(`http://127.0.0.1:${port}/${secret}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method: 'tools/call', params: { name, arguments: args } }) });
  const body = await response.json();
  const text = body.result.content[0].text;
  return { isError: !!body.result.isError, text, structured: body.result.structuredContent, data: body.result.isError ? null : JSON.parse(text) };
}
async function newClaim(label) {
  const requestId = `req_${randomUUID()}`;
  const payload = { schema_version: 1, request_id: requestId, brief: `finish keeps result: ${label}`, inputs: [], expected_output: 'one line', execution_scope: 'read-only' };
  const submit = await run([process.execPath, 'bin/dalan.mjs', 'submit', '--deliver', 'none', '--stdin', '--json'], JSON.stringify(payload));
  assert(submit.code === 0, `submit failed ${submit.stderr}`);
  const claim = await call('claim', { request_id: requestId, claimant: 'fake-worker' });
  assert(!claim.isError, `claim failed ${claim.text}`);
  return { requestId, claimId: claim.data.claim_id };
}
const stored = async requestId => JSON.parse((await run([process.execPath, 'bin/dalan.mjs', 'get', requestId, '--json'])).stdout);
const reportOf = async requestId => (await stored(requestId)).report;

async function main() {
  await mkdir(join(home, '.config', 'dot-bridge'), { recursive: true });
  // Two jobs are held at once below, so the worker's lane capacity must allow it.
  await writeFile(join(home, '.config', 'dot-bridge', 'limits.json'), JSON.stringify({ max_claimed_outer_assignments: 4, worker_lane_capacity: 4 }), { mode: 0o600 });
  let service = await startService();
  secret = (await readFile(join(home, '.config', 'dot-bridge', 'env'), 'utf8')).match(/BRIDGE_PATH_SECRET=(.+)/)[1];

  // Terminal worker classifications survive the actual tool boundary and the owner get.
  const sendTyped = (j, more) => call('finish',{
    request_id:j.requestId,claim_id:j.claimId,outcome:'failed',result:'A fixture failure.',...more,
  });
  const trackProbe = async label => {
    const payload = { schema_version: 1, request_id: `req_${randomUUID()}`, brief: `track probe: ${label}`, inputs: [], expected_output: 'one line', execution_scope: 'read-only' };
    const submit = await run([process.execPath, 'bin/dalan.mjs', 'submit', '--deliver', 'none', '--stdin', '--json'], JSON.stringify(payload));
    assert(submit.code === 0, `track probe submit failed ${submit.stderr}`);
    const admission = JSON.parse(submit.stdout).admission;
    assert(admission?.track_record, `track probe has no track_record: ${submit.stdout}`);
    return admission.track_record;
  };
  const trackBefore = await trackProbe('before typed finishes');
  const completedTyped = await newClaim('completed with failure type');
  const completedRefused = await call('finish', { request_id: completedTyped.requestId, claim_id: completedTyped.claimId,
    outcome: 'completed', result: 'done', failure_type: 'usage_cap' });
  assert.equal(completedRefused.isError, true, completedRefused.text);
  assert.equal(completedRefused.structured?.code, 'invalid_failure_type');
  assert.equal((await stored(completedTyped.requestId)).report, null);
  const completedClean = await call('finish', { request_id: completedTyped.requestId, claim_id: completedTyped.claimId, outcome: 'completed', result: 'done' });
  assert(!completedClean.isError, `completed finish after label rejection failed ${completedClean.text}`);
  const typed = await newClaim('canonical failure type');
  for (const bridgeOnly of ['expired','owner_cancelled','lease_expired','skipped_by_bridge','check_failed','unknown']) {
    const refused = await sendTyped(typed,{failure_type:bridgeOnly});
    assert.equal(refused.isError,true,bridgeOnly);
    assert.equal(refused.structured?.code,'invalid_failure_type',bridgeOnly);
    assert.equal((await stored(typed.requestId)).report,null);
  }
  assert.equal((await sendTyped(typed,{failureType:'usage_cap'})).isError,true);
  const accepted = await sendTyped(typed,{failure_type:'usage_cap'});
  assert.equal(accepted.isError,false,accepted.text);
  assert.equal((await sendTyped(typed,{failure_type:'usage_cap'})).data?.receipt_id,accepted.data.receipt_id);
  assert.match((await sendTyped(typed,{failure_type:'usage_break'})).text,/already_accepted/);
  const cap = await stored(typed.requestId);
  assert.equal(cap.report.failure_type,'usage_cap');
  assert.equal(cap.failure_type_source,'worker_reported_structured');
  assert.ok(cap.requester_advice?.some(a=>a.code==='usage_cap'&&/allowance is renewed/.test(a.fix)));

  const reporter = await newClaim('structured provider refusal advice');
  const actual = await sendTyped(reporter,{failure_type:'provider_refusal'});
  assert.equal(actual.isError,false,actual.text);
  assert.ok((await stored(reporter.requestId)).requester_advice?.some(a=>a.code==='provider_refusal'));
  const refusedByProvider = await newClaim('provider outcome outranks the label');
  const refusalResult=await sendTyped(refusedByProvider,{outcome:'blocked',failure_type:'usage_break',
    result:'The claim tool result did not pass the safety check.'});
  assert.equal(refusalResult.isError,false,refusalResult.text);
  const provider = await stored(refusedByProvider.requestId);
  assert.equal(provider.failure_type,'provider_refusal');
  assert.equal(provider.report.failure_type,'provider_refusal');
  assert.equal(provider.failure_type_source,'worker_reported_outcome');
  assert.ok(!provider.requester_advice?.some(a=>a.code==='usage_break'));

  for(const [result,expected] of [['quota exceeded, retry in 60s','usage_break'],['retry cap reached','unknown']]){
    const j=await newClaim('older worker fallback');
    const accepted=await sendTyped(j,{result});
    assert.equal(accepted.isError,false,accepted.text);
    const old=await stored(j.requestId);
    assert.equal(old.failure_type,expected);
    assert.equal(old.failure_type_source,'worker_text_inference');
    assert.equal(old.report.failure_type,undefined);
  }
  const trackAfter = await trackProbe('after typed finishes');
  const reasonDelta = type => (trackAfter.unable_to_run_reasons[type] ?? 0) - (trackBefore.unable_to_run_reasons[type] ?? 0);
  assert.equal(trackAfter.outcomes.owner_cancelled - trackBefore.outcomes.owner_cancelled, 0,
    'a rejected owner_cancelled label must never count as owner_cancelled');
  assert.equal(trackAfter.outcomes.refused_by_provider - trackBefore.outcomes.refused_by_provider, 1,
    'only the provider-refusal outcome counts as refused_by_provider, not the provider_refusal label');
  assert.equal(reasonDelta('usage_cap'), 1);
  assert.equal(reasonDelta('provider_refusal'), 1, 'the provider_refusal label counts only as an unable_to_run reason');
  assert.equal(reasonDelta('usage_break'), 1);
  assert.equal(reasonDelta('unknown'), 1);
  assert.equal(trackAfter.outcomes.unable_to_run - trackBefore.outcomes.unable_to_run, 4);
  console.log('PASS canonical failure_type validates, persists, reaches requester advice, and counts in the track record');

  // A protocol job's typed finish and replay go through the server too (protocol-v0 profile).
  await stopService(service);
  service = await startService({ DALAN_CATALOG_PROFILE: 'protocol-v0' });
  const protocolId = `req_${randomUUID()}`;
  const protocolPayload = { schema_version: 1, request_id: protocolId, brief: 'protocol typed finish', inputs: [], scope_paths: [],
    execution_scope: 'read-only', expected_output: 'evidence',
    protocol: { profile: 'job-v0', source: 'source', scope: 'scope', policy: 'policy', destination: 'owner', retain_until_ms: Date.now() + 86400000 } };
  const protocolSubmit = await run([process.execPath, 'bin/dalan.mjs', 'submit', '--deliver', 'none', '--stdin', '--json'], JSON.stringify(protocolPayload));
  assert(protocolSubmit.code === 0, `protocol submit failed ${protocolSubmit.stderr} ${protocolSubmit.stdout}`);
  const protocolRevision = async () => (await stored(protocolId)).protocol_revision;
  const protocolClaim = await call('claim', { request_id: protocolId, claimant: 'fake-worker',
    command_key: 'claim-typed', expected_revision: await protocolRevision() });
  assert(!protocolClaim.isError, `protocol claim failed ${protocolClaim.text}`);
  const protocolFinish = label => call('finish', { request_id: protocolId, claim_id: protocolClaim.data.claim_id,
    outcome: 'failed', summary: 'Fixture worker failure',
    result: JSON.stringify({ source: 'source', policy: 'policy', deliverable: 'offline result' }),
    failure_type: label, command_key: 'finish-typed', expected_revision: 2, epoch: protocolClaim.data.epoch });
  const protocolReceipt = await protocolFinish('usage_cap');
  assert(!protocolReceipt.isError, `protocol typed finish failed ${protocolReceipt.text}`);
  const protocolReplay = await protocolFinish('usage_cap');
  assert(!protocolReplay.isError, `protocol typed replay failed ${protocolReplay.text}`);
  assert.equal(protocolReplay.data.receipt_id, protocolReceipt.data.receipt_id);
  assert.match((await protocolFinish('usage_break')).text, /already_accepted/);
  const protocolStored = await stored(protocolId);
  assert.equal(protocolStored.report.failure_type, 'usage_cap');
  assert.equal(protocolStored.failure_type_source, 'worker_reported_structured');
  await stopService(service);
  service = await startService();
  console.log('PASS protocol job typed finish and replay via server');

  // 1. No summary at all: the report is stored with a summary taken from the first non-empty line of the result.
  let job = await newClaim('missing summary');
  const result = '\n   \n  Verdict: the cache key is wrong  \nDetails follow.\n';
  let finish = await call('finish', { request_id: job.requestId, claim_id: job.claimId, outcome: 'completed', result });
  assert(!finish.isError, `finish without summary was refused: ${finish.text}`);
  assert(finish.data.summary_derived === true && finish.data.result_authority === true, `receipt must say the summary was derived: ${finish.text}`);
  let report = await reportOf(job.requestId);
  assert(report?.result === result && report.summary === 'Verdict: the cache key is wrong', `stored report wrong: ${JSON.stringify(report)}`);
  const retry = await call('finish', { request_id: job.requestId, claim_id: job.claimId, outcome: 'completed', result });
  assert(!retry.isError && retry.data.duplicate === true && retry.data.receipt_id === finish.data.receipt_id, `retry without summary must replay the receipt: ${retry.text}`);
  const display = await call('finish', { request_id: job.requestId, claim_id: job.claimId, outcome: 'completed', summary: 'other', result });
  assert(!display.isError && display.data.duplicate === true && display.data.receipt_id === finish.data.receipt_id, `a summary-only change must replay the receipt: ${display.text}`);
  assert((await reportOf(job.requestId))?.summary === 'Verdict: the cache key is wrong', 'a replay must keep the first summary');
  const changed = await call('finish', { request_id: job.requestId, claim_id: job.claimId, outcome: 'completed', result: result + 'changed' });
  assert(changed.isError && /"error":"already_accepted".*do not call finish again/is.test(changed.text), `contradictory finish text: ${changed.text}`);
  const late = await call('progress', { request_id: job.requestId, claim_id: job.claimId, note: 'late' });
  assert(late.isError && /finished or cancelled.*list_pending/is.test(late.text), `terminal progress text: ${late.text}`);
  console.log('PASS finish without summary keeps the result');

  const usageJob=await newClaim('worker usage is validated before first finish and read only once');
  const otherUsageJob=await newClaim('unrelated usage claim');
  const usageBody={request_id:usageJob.requestId,claim_id:usageJob.claimId,outcome:'completed',result:'A fictional result'};
  const invalidUsage=await call('finish',{...usageBody,usage:{model:'two\nlines'}});
  assert(invalidUsage.isError || invalidUsage.data?.status==='refused', 'invalid usage must refuse first finish');
  assert.equal((await stored(usageJob.requestId)).report,null);
  assert.equal((await stored(usageJob.requestId)).worker_usage,undefined);
  const foreignUsage=await call('finish',{...usageBody,claim_id:otherUsageJob.claimId,usage:{cost_usd:5}});
  assert(foreignUsage.isError || foreignUsage.data?.status==='refused', 'another claim cannot store telemetry');
  assert.equal((await stored(otherUsageJob.requestId)).worker_usage,undefined);
  const usageReceipt=await call('finish',{...usageBody,usage:{model:'fixture',cost_usd:1.25}});
  assert.equal(usageReceipt.isError,false,usageReceipt.text);
  const ownerView=await stored(usageJob.requestId);
  assert.equal(ownerView.worker_usage?.cost_usd,1.25);
  for(const usage of [{model:'two\nlines'},{cost_usd:9}]){
    const replay=await call('finish',{...usageBody,usage});
    assert.equal(replay.isError,false,replay.text);
    assert.equal(replay.data.receipt_id,usageReceipt.data.receipt_id);
    assert.equal(replay.data.duplicate,true);
  }
  assert.equal((await stored(usageJob.requestId)).worker_usage?.cost_usd,1.25);
  assert.equal((await stored(job.requestId)).worker_usage,undefined,'older finish sends no usage');
  const cleanup=await call('finish',{request_id:otherUsageJob.requestId,claim_id:otherUsageJob.claimId,outcome:'completed',result:'Another fictional result'});
  assert.equal(cleanup.isError,false,cleanup.text);
  console.log('PASS MCP finish usage, rejection, foreign claim and replay');

  // 2. Empty and blank summary behave the same.
  for (const blank of ['', '   ']) {
    job = await newClaim(`blank summary ${blank.length}`);
    finish = await call('finish', { request_id: job.requestId, claim_id: job.claimId, outcome: 'blocked', summary: blank, result: 'reason: scope_denied, blocked on the missing key' });
    assert(!finish.isError && finish.data.summary_derived === true, `blank summary refused: ${finish.text}`);
    report = await reportOf(job.requestId);
    assert(report.outcome === 'blocked' && report.summary === 'reason: scope_denied, blocked on the missing key', `blank summary report: ${JSON.stringify(report)}`);
  }
  console.log('PASS empty and blank summary');

  for (const outcome of ['blocked', 'failed']) {
    job = await newClaim(`explicit empty ${outcome} result`);
    const summary = 'reason: other, explicit empty result';
    finish = await call('finish', { request_id: job.requestId, claim_id: job.claimId, outcome, summary, result: '' });
    assert(!finish.isError && finish.data?.status !== 'refused', `${outcome} explicitly empty result was refused: ${finish.text}`);
    report = await reportOf(job.requestId);
    assert(report, `${outcome} finish stored no report: ${finish.text}`);
    assert.equal(report.result, '', outcome);
    assert.equal(report.summary, summary, outcome);
    assert.equal(report.outcome, outcome);
  }

  job = await newClaim('explicit empty blocked result and blank summary');
  const noReason = await call('finish', {
    request_id: job.requestId, claim_id: job.claimId, outcome: 'blocked', summary: '   ', result: '',
  });
  assert(noReason.isError || noReason.data?.status === 'refused', 'a blank summary must not authorize an empty blocked result');
  assert.match(noReason.data?.error_code ?? noReason.text, /finish_result_required|summary/i);
  assert.equal((await stored(job.requestId)).report, null);
  assert.equal((await stored(job.requestId)).status, 'claimed');
  const closedAfterRefusal = await call('finish', {
    request_id: job.requestId, claim_id: job.claimId, outcome: 'blocked', result: 'reason: other, explicit refusal case retried',
  });
  assert(!closedAfterRefusal.isError, `the same claim must still finish after the refusal: ${closedAfterRefusal.text}`);
  console.log('PASS explicit empty results require a nonblank, non-completed report');

  // R-09 boundaries: only an exactly empty result on a blocked/failed finish with a real
  // summary is accepted. Completed-empty, a missing result, and whitespace-only are refused.
  const r09Refusals = [
    ['completed empty result with summary', { outcome: 'completed', summary: 'all done', result: '' }],
    ['blocked missing result', { outcome: 'blocked', summary: 'reason: other, missing result case' }],
    ['blocked whitespace-only result with summary', { outcome: 'blocked', summary: 'reason: other, whitespace result case', result: '   ' }],
    ['failed missing result', { outcome: 'failed', summary: 'reason: other, missing result case' }],
    ['failed whitespace-only result with summary', { outcome: 'failed', summary: 'reason: other, whitespace result case', result: '   ' }],
  ];
  for (const [label, args] of r09Refusals) {
    job = await newClaim(`r09 ${label}`);
    const refused = await call('finish', { request_id: job.requestId, claim_id: job.claimId, ...args });
    assert.equal(refused.isError, false, `${label}: ${refused.text}`);
    assert.equal(refused.data?.error_code, 'finish_result_required', `${label}: ${refused.text}`);
    assert.equal(refused.data?.ok, false, `${label}: ${refused.text}`);
    assert.equal(refused.data?.status, 'refused', `${label}: ${refused.text}`);
    assert.equal(refused.data?.terminal, false, `${label}: ${refused.text}`);
    assert.equal(refused.data?.retry_same_claim, true, `${label}: ${refused.text}`);
    assert.equal(Object.hasOwn(refused.data, 'receipt_id'), false, `${label}: ${refused.text}`);
    assert.deepEqual(refused.structured, refused.data, `${label}: ${refused.text}`);
    const current = await stored(job.requestId);
    assert.equal(current.report, null, label);
    assert.equal(current.status, 'claimed', label);
    assert.equal(current.claim?.claim_id, job.claimId, label);
    const recovered = await call('finish', {
      request_id: job.requestId, claim_id: job.claimId, outcome: args.outcome,
      summary: args.summary, result: 'concrete result after the refusal',
    });
    assert(!recovered.isError, `${label}: same claim must still finish after refusal: ${recovered.text}`);
    assert.notEqual(recovered.data?.status, 'refused', `${label}: recovery finish was refused: ${recovered.text}`);
    assert.equal(typeof recovered.data?.receipt_id, 'string', `${label}: recovery finish has no receipt: ${recovered.text}`);
    const afterRecovery = await stored(job.requestId);
    assert(afterRecovery.report, `${label}: recovery finish stored no report: ${recovered.text}`);
    assert.equal(afterRecovery.report.result, 'concrete result after the refusal', label);
    assert.equal(afterRecovery.report.outcome, args.outcome, label);
    assert.notEqual(afterRecovery.status, 'claimed', `${label}: job still claimed after recovery finish`);
  }
  console.log('PASS R-09 refusals: completed-empty, blocked/failed-missing, blocked/failed-whitespace');

  // R-09 exact replay: the same accepted blocked/empty finish sent twice on the same claim
  // replays the first receipt and leaves the one stored report unchanged.
  job = await newClaim('r09 blocked empty exact replay');
  const replayArgs = {
    request_id: job.requestId, claim_id: job.claimId, outcome: 'blocked',
    summary: 'reason: other, exact replay of an empty result', result: '',
  };
  const first = await call('finish', replayArgs);
  assert(!first.isError && first.data?.status !== 'refused', `blocked empty finish refused: ${first.text}`);
  assert.notEqual(first.data.duplicate, true, `first replay finish must not be a duplicate: ${first.text}`);
  assert.equal(typeof first.data.receipt_id, 'string');
  const firstReport = await reportOf(job.requestId);
  assert.equal(firstReport.result, '');
  assert.equal(firstReport.summary, replayArgs.summary);
  assert.equal(firstReport.outcome, 'blocked');
  const replay = await call('finish', replayArgs);
  assert(!replay.isError, `exact replay refused: ${replay.text}`);
  assert.equal(replay.data.duplicate, true);
  assert.equal(replay.data.receipt_id, first.data.receipt_id);
  const replayReport = await reportOf(job.requestId);
  assert.equal(replayReport.created_at, firstReport.created_at, 'replay must keep the one stored report');
  assert.deepEqual({ result: replayReport.result, summary: replayReport.summary, outcome: replayReport.outcome },
    { result: '', summary: replayArgs.summary, outcome: 'blocked' });
  assert.equal(firstReport.receipt_id, first.data.receipt_id, 'stored report must carry the first receipt_id');
  assert.equal(firstReport.claim_id, job.claimId, 'stored report must carry the finishing claim_id');
  assert.equal(replayReport.receipt_id, firstReport.receipt_id, 'replay must keep the stored receipt_id');
  assert.equal(replayReport.claim_id, firstReport.claim_id, 'replay must keep the stored claim_id');
  console.log('PASS R-09 exact replay of blocked empty finish');

  // 3. A long derived summary is capped at the 4096-byte limit on a character boundary.
  job = await newClaim('long first line');
  const longLine = 'é'.repeat(3000);
  finish = await call('finish', { request_id: job.requestId, claim_id: job.claimId, outcome: 'completed', result: `${longLine}\nrest` });
  assert(!finish.isError, `long first line refused: ${finish.text}`);
  report = await reportOf(job.requestId);
  assert(Buffer.byteLength(report.summary) <= 4096 && report.summary.length > 1000 && /^é+$/.test(report.summary), 'derived summary must be capped on a character boundary');
  console.log('PASS derived summary is capped');

  // 4. A given summary over the limit is truncated and marked, not refused.
  job = await newClaim('long summary');
  finish = await call('finish', { request_id: job.requestId, claim_id: job.claimId, outcome: 'completed', summary: 'x'.repeat(5000), result: 'done' });
  assert(!finish.isError && finish.data.summary_truncated === true && finish.data.summary_derived !== true, `long summary: ${finish.text}`);
  report = await reportOf(job.requestId);
  assert(Buffer.byteLength(report.summary) === 4096 && report.result === 'done', 'truncated summary must be exactly the limit');
  console.log('PASS long summary is truncated');

  // 5. A normal summary is stored as given, with no marker.
  job = await newClaim('normal');
  finish = await call('finish', { request_id: job.requestId, claim_id: job.claimId, outcome: 'completed', summary: 'all good', result: 'details' });
  assert(!finish.isError && !('summary_derived' in finish.data) && !('summary_truncated' in finish.data), `normal finish gained a marker: ${finish.text}`);
  console.log('PASS normal finish unchanged');

  // 6. A progress note over the limit is truncated, not refused.
  job = await newClaim('long note');
  const progress = await call('progress', { request_id: job.requestId, claim_id: job.claimId, note: 'n'.repeat(5000) });
  assert(!progress.isError && progress.data.recorded === true && progress.data.note_truncated === true, `long note: ${progress.text}`);
  const closed = await call('finish', { request_id: job.requestId, claim_id: job.claimId, outcome: 'completed', summary: 'done', result: 'done' });
  assert(!closed.isError, `close note job: ${closed.text}`);
  console.log('PASS long progress note is truncated');

  // 7. Refusals that must stay say what to do next.
  const refusals = [
    ['empty result', { outcome: 'completed', summary: 's', result: '' }, /result.*call finish again/is],
    ['blank result without summary', { outcome: 'completed', result: '  \n ' }, /result.*call finish again/is],
    ['oversize result', { outcome: 'completed', summary: 's', result: 'r'.repeat(262145) }, /262144.*call finish again/is],
    ['bad outcome', { outcome: 'done', summary: 's', result: 'r' }, /outcome.*completed.*blocked.*failed.*call finish again/is],
    ['missing result', { outcome: 'completed', summary: 's' }, /result.*call finish again/is],
    ['null result', { outcome: 'completed', summary: 's', result: null }, /invalid_finish_result.*call finish again/is],
    ['placeholder report', { outcome: 'completed', summary: 'undefined', result: 'undefined\n\nOnly supplied pinned evidence reviewed; no commands, tests, edits, or releases.' }, /finish_result_required.*call finish again/is],
    ['blank result despite summary', { outcome: 'completed', summary: 's', result: '  ' }, /finish_result_required.*call finish again/is],

  ];
  job = await newClaim('refusals');
  for (const [label, args, pattern] of refusals) {
    const refused = await call('finish', { request_id: job.requestId, claim_id: job.claimId, ...args });
    if (label === 'oversize result' || label === 'bad outcome') {
      assert(refused.isError && pattern.test(refused.text));
    } else {
      const code=label === 'null result'?'invalid_finish_result':'finish_result_required';
      assert.equal(refused.isError,false,label);
      assert.equal(refused.data?.error_code,code,label);
      assert.equal(refused.data?.ok,false,label);
      assert.equal(refused.data?.status,'refused',label);
      assert.equal(refused.data?.terminal,false,label);
      assert.equal(refused.data?.retry_same_claim,true,label);
      assert.match(refused.data?.action,/call finish again with the same claim_id/);
      assert.equal(Object.hasOwn(refused.data,'receipt_id'),false,label);
      assert.deepEqual(refused.structured,refused.data,label);
    }
    const current=await stored(job.requestId);
    assert.equal(current.report,null,label);
    assert.equal(current.status,'claimed',label);
    assert.equal(current.claim?.claim_id,job.claimId,label);
  }
  const emptyNote = await call('progress', { request_id: job.requestId, claim_id: job.claimId, note: '' });
  assert(emptyNote.isError && /note.*call progress again/is.test(emptyNote.text), `empty note: ${emptyNote.text}`);
  // The claim is still good: the same worker can finish after the refusals above.
  finish = await call('finish', { request_id: job.requestId, claim_id: job.claimId, outcome: 'completed', result: 'second try' });
  assert(!finish.isError, `finish after refusals: ${finish.text}`);
  assert.equal((await reportOf(job.requestId)).result, 'second try');
  assert.equal(typeof finish.data.receipt_id,'string');
  const exactRetry=await call('finish',{request_id:job.requestId,claim_id:job.claimId,outcome:'completed',result:'second try'});
  assert.equal(exactRetry.data.receipt_id,finish.data.receipt_id);
  assert.equal(exactRetry.data.duplicate,true);
  console.log('PASS kept refusals name the next call');

  // 8. Authority is unchanged: a wrong claim is refused and nothing is stored.
  job = await newClaim('wrong claim');
  const wrong = await call('finish', { request_id: job.requestId, claim_id: `claim_${randomUUID()}`, outcome: 'completed', result: 'no authority' });
  assert(wrong.isError && /claim/i.test(wrong.text) && /list_pending|claim/.test(wrong.text), `wrong claim: ${wrong.text}`);
  assert(!(await reportOf(job.requestId)), 'a wrong claim must not store a report');
  console.log('PASS wrong claim still refused');

  await stopService(service);
  console.log('PASS finish-keeps-result');
}
process.on('unhandledRejection', error => { console.error(`FAIL ${error?.message ?? error}`); process.exit(1); });
try { await main(); }
catch (error) { console.error(`FAIL ${error.message}`); process.exitCode = 1; }
finally { await Promise.all([...children].map(stopService)); await rm(home, { recursive: true, force: true }); }
