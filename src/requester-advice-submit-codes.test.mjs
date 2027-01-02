import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { requesterErrorFields, adviceFor } from './requester-advice.mjs';
import { retryWord } from './refusal-acceptability.mjs';
import { adminRequest, admissionRefusalEvidence } from './admin-http-client.mjs';
import { applyNext, handleFrame } from './mcp-stdio.mjs';

function adviceCodeEndingIn(ending) {
  const code = /\b([a-z0-9]+_metadata_timeout)\b/.exec(fs.readFileSync(new URL('./admin-http-client.mjs', import.meta.url), 'utf8'))?.[1];
  assert.ok(code?.endsWith(ending), ending);
  return code;
}
const read = file => fs.readFileSync(new URL(file, import.meta.url), 'utf8');
const literal = /(?:\bcode\s*(?::|===)\s*|INVALID_[A-Z_]+\s*=\s*)'([a-z][a-z0-9_]+)'/g;
const codesIn = text => [...text.matchAll(literal)].map(match => match[1]);
// Codes that the shared error handler of the bridge answers on other routes only, or that have their own reply shape.
const NOT_A_SEND = new Set(['unknown_request', 'owner_unattributable', 'invalid_progress_cursor', 'invalid_cancel_reason', 'subagent_offer_unresolved',
  // A warning on an accepted send, not a refusal.
  'worker_not_listening',
  // Answered to the review of a held send, never to a send.
  'human_confirmation_required']);
// The status and certainty that the bridge really answers with, where it is not a plain 400 decline.
const ANSWERS = {
  confined_workspace_unavailable: [503], successor_refusal_unconfirmed: [503, 'unconfirmed'], bridge_quiescing: [503, 'declined'],
  deleted: [410, 'not_sent'], patch_artifact_mismatch: [409, 'declined'],
  successor_settlement_capacity_full: [409, 'declined'], admission_deferred: [409, 'declined'],
};
// The one code whose name carries a host: a destination that could not be checked before anything was queued.
const DESTINATION_TIMEOUT = adviceCodeEndingIn('_metadata_timeout');
ANSWERS[DESTINATION_TIMEOUT] = [503, 'declined'];
// An answer that does not say that nothing was stored: the sender is told to look, never that the job was declined.
const NOT_CONFIRMED = new Set(['confined_workspace_unavailable', 'successor_refusal_unconfirmed', 'deleted']);

function submitCodes() {
  const server = read('./server.mjs');
  const from = server.indexOf("if(url.pathname==='/submit'||dryRequested) {");
  const to = server.indexOf('return json(res,200,{...result,...store.continuingAttribution');
  const handler = server.lastIndexOf("json(res,404,{error:'not found'});");
  const end = server.indexOf('let reconciliationFlight', handler);
  assert.ok(from > 0 && to > from && handler > to && end > handler, 'the submit route of server.mjs moved: point this test at it again');
  const errors = server.slice(handler, end);
  const files = ['./work-order.mjs', './submit-controls.mjs', './assignment-attempt-controls.mjs', './contract-versions.mjs'];
  return new Set([...files.flatMap(file => codesIn(read(file))), ...codesIn(server.slice(from, to)),
    // The codes of the shared handler up to the first route that is not a send.
    ...codesIn(errors).filter(code => ['confined_workspace_unavailable', 'bridge_quiescing', 'patch_artifact_mismatch',
      'human_confirmation_required', 'deleted', 'successor_refusal_unconfirmed', 'settlement_capacity_full'].includes(code)),
    'action_required', 'invalid_action', 'action_changed', 'consumer_required', 'invalid_consumer', 'consumer_changed',
    'consumer_unreachable', 'return_mode_unsupported', 'work_offer_conflict', 'invalid_named_check',
    'scope_representation_limit', 'w1_configuration_unverified']);
}
// What the requester reads for a send that the bridge refused with this code, by either way the code can arrive.
const read400 = fields => requesterErrorFields(Object.assign(new Error('raw bridge text'), { kind: 'http', http_status: 400, request_certainty: 'declined', ...fields }),
  { mutationSent: true, action: 'submit' });

// The reply of a bridge as the real client of the bridge reads it, for one send.
async function replyTo(t, status, body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'refused-send-'));
  const socket = path.join(dir, 'admin.sock');
  const server = http.createServer((req, res) => {
    req.resume();
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  await new Promise(done => server.listen(socket, done));
  t.after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const error = await adminRequest(socket, '/submit', { method: 'POST', payload: {} }).then(() => assert.fail('it was refused'), e => e);
  return requesterErrorFields(error, { mutationSent: true, action: 'submit' });
}

test('every code a send can be refused with has a plain cause and a next step', async t => {
  const codes = [...submitCodes()].filter(code => !NOT_A_SEND.has(code));
  assert.ok(codes.length > 50, `only ${codes.length} codes were found`);
  const empty = [];
  for (const code of codes) {
    const [status, certainty] = ANSWERS[code] ?? [400, 'declined'];
    const reply = await replyTo(t, status, { code, error: 'raw bridge text', ...(certainty ? { request_certainty: certainty } : {}),
      ...(code === 'admission_deferred' ? { verdict: 'defer', reasons: [] } : {}) });
    assert.doesNotMatch(JSON.stringify(reply), /raw bridge text/, code);
    if (NOT_CONFIRMED.has(code)) { assert.equal(reply.request_certainty, 'unconfirmed', code); continue; }
    assert.equal(reply.request_certainty, 'declined', code);
    // `refused` is the code for a cause that has none, so its own text says that no reason can be shown, and what to do then.
    if (code === 'refused') assert.deepEqual([reply.cause_code, reply.error, reply.requester_advice[0].fix], [code, adviceFor(code).cause, adviceFor(code).fix]);
    else if (!(reply.requester_advice?.[0]?.fix ?? reply.error) || /gave no reason|no text for/.test(reply.error)) empty.push(code);
    // The same code among the reasons of a verdict reads as well.
    if (status === 400 && !read400({ verdict: 'reject', reasons: [{ code }] }).requester_advice?.[0]?.fix) empty.push(code);
  }
  assert.deepEqual([...new Set(empty)], []);
});

test('a send refused on this computer, before anything leaves it, has a text for its code too', () => {
  const codes = [...read('./requester-defaults.mjs').matchAll(/notSent\('([a-z_]+)'/g)].map(match => match[1]);
  for (const code of ['working_tree_read_only', 'working_tree_unavailable', 'input_patch_too_large', 'build_input_unpublished'])
    assert.ok(codes.includes(code), code);
  assert.deepEqual(codes.filter(code => !adviceFor(code)?.fix), []);
});

// The fix for these would give the user less or something else than they asked for: less testing, a wider scope, publishing,
// another destination. Only the user may choose that, so the text names them.
const USER_DECIDES = ['output_paths_in_review', 'output_paths_with_patch', 'output_path_sensitive', 'output_path_taken', 'symlink_in_scope',
  'unknown_override', 'invalid_named_check',
  'confined_workspace_unavailable', 'invalid_publication', 'build_input_unpublished', 'working_tree_read_only', 'working_tree_unavailable',
  'input_patch_too_large', 'confirmation_required', 'w1_configuration_unverified',
  'return_mode_unsupported', 'return_mode_invalid', 'return_mode_requires_native_tasks', 'return_mode_conflict'];
test('advice that would weaken what the user asked for names the user', () => {
  assert.deepEqual(USER_DECIDES.filter(code => !/your user/.test(adviceFor(code)?.fix ?? '')), []);
});

test('a missing action is named with the field to add', () => {
  const reply = read400({ refusal_code: 'action_required' });
  assert.equal(reply.cause_code, 'action_required');
  assert.match(reply.requester_advice[0].fix, /top-level `action`/);
});

test('a code with no text is named, whole or not at all', async t => {
  const named = await replyTo(t, 400, { code: 'brand_new_code', request_certainty: 'declined' });
  assert.match(named.error, /brand_new_code/);
  // An earlier send with the same ID may have made a job, so the text speaks of this send only.
  assert.match(named.requester_advice[0].fix, /^This send was declined\./);
  assert.doesNotMatch(JSON.stringify(named), /No job/);
  const long = await replyTo(t, 400, { code: 'a'.repeat(80), request_certainty: 'declined' });
  assert.doesNotMatch(JSON.stringify(long), /aaaa/);
  assert.match(long.error, /gave no reason/);
});

test('an unknown worker name: the fix names the configured workers', () => {
  const reply = read400({ code: 'no_eligible_worker', detail: 'unknown worker "guess"; configured workers: alpha, beta. Leave out the worker, or name one of these.' });
  assert.equal(reply.requester_advice[0].fix, 'Leave out `worker`, or use one of these: alpha, beta. If your user named this worker, ask your user which one to use.');
});

test('an agent is sent to dalan_submit for one ordinary job', async () => {
  const frame = (id, method, params) => handleFrame({ jsonrpc: '2.0', id, method, params });
  const started = await frame(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'x', version: '1' } });
  assert.match(started.result.instructions, /for one job, call dalan_submit/i);
  assert.match(started.result.instructions, /dalan_work_offer only for work with several rounds/);
  assert.match(started.result.instructions, /^.{0,240}independent parts bigger than their brief.{0,100}small or tangled work in one hand\..*knows only the pushed commit.*each part also costs that brief.*dalan_wait \(request_ids\)/);
  assert.match(started.result.instructions, /Send only work that was asked for/);
  assert.doesNotMatch(started.result.instructions, /every part|all at once/);
  const { result } = await frame(2, 'tools/list', {});
  const described = name => result.tools.find(tool => tool.name === name).description;
  assert.match(described('dalan_submit'), /^The tool for one ordinary job/);
  assert.match(described('dalan_work_offer'), /for one ordinary job use dalan_submit/);
});

const submit = fields => requesterErrorFields(Object.assign(new Error('raw'), { kind: 'http', request_certainty: 'declined', ...fields }), { mutationSent: true, action: 'submit' });

test('a held send blames the repository only when the answer says so, and offers the one job first', () => {
  const unexplained = submit({ http_status: 409, code: 'confirmation_required' }).requester_advice[0];
  assert.equal(unexplained.cause, 'The owner must confirm this exact job, so no job was made.');
  assert.doesNotMatch(unexplained.fix, /worker allow/);
  const held = submit({ http_status: 409, code: 'confirmation_required', held_repository: { worker: 'alpha', repo: 'you/shop' } }).requester_advice[0];
  assert.match(held.cause, /you\/shop is not allowed for worker "alpha"/);
  assert.ok(held.fix.indexOf('dalan approve') < held.fix.indexOf('dalan worker allow alpha you/shop'), held.fix);
});

test('no allowed worker for a change: the command that allows one', () => {
  const reply = submit({ http_status: 400, code: 'no_eligible_worker', detail: 'this change names no worker, and no worker is allowed for you/elsewhere; configured workers: alpha, beta' });
  assert.equal(reply.error, 'No worker is allowed for you/elsewhere yet, so this change has none to go to.');
  assert.match(reply.requester_advice[0].fix, /^Ask your user to run `dalan worker allow WORKER you\/elsewhere` \(configured: alpha, beta\)/);
});

test('the tool text allows working-tree only when the user asked for it, and the usage page says what is never sent', async () => {
  const { result } = await handleFrame({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} });
  const base = result.tools.find(tool => tool.name === 'dalan_submit').inputSchema.properties.base.description;
  assert.match(base, /use it only when your user asked for that work to be sent/);
  const usage = read('../docs/usage.md');
  assert.match(usage, /Untracked files are never sent/);
  assert.match(usage, /A script without a session that reads such a job marks it as taken in by the owner\./);
});

// Every text of the catalog, whoever reads it: it ends in something to do, and uses none of the inner words that it had before.
const INNER_WORDS = /\b(bridge|lease|lane|claimed|eligible|operator|adapter|work identity|owner context|new right|principal|intake|offer)\b/i;
const SOMETHING_TO_DO = /\b(add|ask|call|check|compare|correct|include|leave|let|limit|look|name|narrow|pin|put|read|remove|reword|run|select|send|set|shorten|start|submit|supply|take|tell|use|wait|write|upload|prepare)\b/i;
test('every refusal text has a next action and no inner word', () => {
  const codes = [...read('./requester-advice.mjs').matchAll(/^  ([a-z0-9_]+):\['(?:admission|activation|runner|delivery|response)'/gm)].map(match => match[1]);
  assert.ok(codes.length > 140, `only ${codes.length} texts were found`);
  const wrong = codes.map(code => [code, adviceFor(code)]).filter(([, text]) => !text.cause || !SOMETHING_TO_DO.test(text.fix) ||
    INNER_WORDS.test(`${text.cause} ${text.fix}`.replace(/`[^`]*`|\S*\/\S*/g, '')));
  assert.deepEqual(wrong.map(([code, text]) => `${code}: ${text.cause} ${text.fix}`), []);
});

// Commands that change what a worker may do, how Dalan is set up, or the person's own files. An agent never runs these by itself.
const USERS_COMMAND = /dalan (?:worker|approve|connect|service (?!status)|settlement|resume|pause|checks|tool save|apply|decide|accept|reject)\b/;
test('every refusal text that names a command about rights or settings says "your user"', () => {
  const codes = [...read('./requester-advice.mjs').matchAll(/^  ([a-z0-9_]+):\['(?:admission|activation|runner|delivery|response)'/gm)].map(match => match[1]);
  const named = codes.map(code => [code, adviceFor(code).fix]).filter(([, fix]) => USERS_COMMAND.test(fix));
  assert.ok(named.length >= 10, `only ${named.length} texts were found`);
  assert.deepEqual(named.filter(([, fix]) => !/\byour user\b/i.test(fix)), []);
});

test('the text beside apply_command asks the user first, and says first when the job or a check of it failed', () => {
  const completed = [{ report: { outcome: 'completed' } }, { outcome: 'completed' }, { delegated_result: { legacy_projection: { outcome: 'completed' }, verification: { state: 'passed' } } }, {},
    { checks: [{ phase: 'check', diff_relation: 'earlier', exit_code: 1 }, { phase: 'check', diff_relation: 'delivered', exit_code: 0 }] },
    // A run with files held back proves neither a pass nor a failure.
    { checks: [{ phase: 'check', diff_relation: 'delivered', exit_code: 1, inputs_withheld: { count: 2 } }] }];
  const incomplete = [...['failed', 'blocked', 'refused_by_provider'].map(outcome => ({ report: { outcome } })), { delegated_result: { legacy_projection: { outcome: 'failed' } } }];
  const failedChecks = [{ report: { outcome: 'completed', delegated_result: { verification: { state: 'failed' } } } }, { delegated_result: { legacy_projection: { outcome: 'completed' }, verification: { state: 'failed' } } },
    { report: { outcome: 'completed' }, checks: [{ phase: 'check', diff_relation: 'delivered', exit_code: 1 }] }];
  for (const [jobs, start] of [[completed, /^apply_command writes this change into a checkout and records it as applied for your user\./],
    [incomplete, /^This job did not complete: tell your user that first\. apply_command writes /], [failedChecks, /^A check of this change failed: tell your user that first\. apply_command writes /]]) for (const job of jobs) {
    const text = applyNext(job);
    assert.match(text, start, JSON.stringify(job));
    assert.match(text, /Show your user what changed and ask first; if they have already asked you to apply it, that counts\. With --dry-run it lists the files and writes nothing\./);
    assert.doesNotMatch(text, /\bRun apply_command\b/);
  }
  const part = { outcome: 'completed', summary: 'Partial: the parser only.' };
  assert.match(applyNext({ report: part }), /^This job came back in part, as the worker's report says: tell your user that first\. /);
  assert.match(applyNext({ report: { ...part, delegated_result: { verification: { state: 'failed' } } } }),
    /^This job came back in part, as the worker's report says, and a check of this change failed: tell your user that first\. /);
});

test('a send refused for a cause without its own code still says the cause, under the same code', () => {
  const reply = read400({ verdict: 'reject', reasons: [{ code: 'refused', field: 'assignment', message: 'clock_unverified: raw bridge text' }] });
  assert.equal(reply.cause_code, 'refused');
  assert.equal(reply.request_certainty, 'declined');
  assert.match(reply.error, /cannot be sure of the time yet/);
  assert.match(reply.requester_advice[0].fix, /^Wait 90 seconds, then make the same request, with the same request_id/);
  assert.doesNotMatch(reply.requester_advice[0].fix, retryWord);
  assert.doesNotMatch(JSON.stringify(reply), /raw bridge text/);
});


test('a proven pre-store GitHub failure carries closed facts through HTTP, not upstream prose', async t => {
  for(const [github_failure,pattern] of [['rate_limit',/rate limit.*gh auth login/i],['auth',/gh auth status.*gh auth login/i],['network',/connection/i],['unknown',/cannot tell/i]]) await t.test(github_failure,()=>{
    const evidence=admissionRefusalEvidence('/submit',503,{stored:false,request_certainty:'declined',github_failure});
    const said=requesterErrorFields({kind:'http',http_status:503,request_certainty:'declined',...evidence},{mutationSent:true,action:'submit'});
    assert.equal(said.code,'send_not_stored');
    assert.equal(said.request_certainty,'declined');
    assert.match(`${said.error} ${said.requester_advice[0].fix}`,pattern);
  });
  assert.equal(admissionRefusalEvidence('/submit',503,{stored:false,request_certainty:'declined',github_failure:'fixture-private-text'}).github_failure,undefined);
  assert.deepEqual(admissionRefusalEvidence('/submit',503,{stored:false,request_certainty:'unconfirmed',github_failure:'rate_limit'}),{});
});
