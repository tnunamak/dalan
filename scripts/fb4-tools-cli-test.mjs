#!/usr/bin/env node
// Requester CLI checks that need no bridge, or only a stub on the admin socket: --base validation (R-218 to R-222), repeated
// --worker-push (R-199), relationship grants (R-223), publication evidence arguments and replies (R-203, R-204), --new-operation (R-205).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { adminSocketPath } from '../src/admin-socket.mjs';
import { defaultPath, ownerReceiptFile } from '../src/paths.mjs';
import { recentJobTargetText } from '../src/recent-requester-jobs.mjs';
import { plainBranchName } from '../src/publication-binding.mjs';

const repo = fileURLToPath(new URL('..', import.meta.url));
const home = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'fb4-tools-cli-'));
const root = defaultPath(home, '.local/share/dot-bridge');
const receipts = path.join(root, 'receipts');
fs.mkdirSync(receipts, { recursive: true, mode: 0o700 });
fs.mkdirSync(defaultPath(home, '.config/dot-bridge'), { recursive: true, mode: 0o700 });
fs.writeFileSync(defaultPath(home, '.config/dot-bridge/operator.key'), 'operator-key-fixture\n', { mode: 0o600 });
const env = { ...process.env, HOME: home, CLAUDE_CODE_SESSION_ID: '', CODEX_THREAD_ID: '', DALAN_CONSUMER: 'owner-digest', DALAN_TEST_NO_GITHUB: '1' };
for (const key of ['DALAN_HOME', 'DOT_BRIDGE_HOME', 'DALAN_WORKERS_FILE']) delete env[key];

// A stub bridge on the admin socket: it records every call and answers from `answers`.
const calls = [], answers = new Map();
const server = http.createServer(async (req, res) => {
  let bytes = ''; for await (const chunk of req) bytes += chunk;
  calls.push({ route: req.url, body: bytes ? JSON.parse(bytes) : null });
  const answer = answers.get(req.url.split('?')[0]) ?? { error: 'no stub for ' + req.url };
  res.writeHead(answer.__status ?? (answer.error ? 400 : 200), { 'content-type': 'application/json' }); res.end(JSON.stringify(answer));
});
await new Promise((resolve, reject) => { server.once('error', reject); server.listen(adminSocketPath(root), resolve); });

const dalan = (args, input) => new Promise(resolve => {
  const child = spawn(process.execPath, ['bin/dalan.mjs', ...args], { cwd: repo, env });
  let stdout = '', stderr = '';
  child.stdout.on('data', d => { stdout += d; }); child.stderr.on('data', d => { stderr += d; });
  child.on('close', status => resolve({ status, stdout, stderr, text: stdout + '\n' + stderr }));
  child.stdin.end(input ?? '');
});
const SHA = 'a'.repeat(40);
const job = inputs => JSON.stringify({ schema_version: 1, request_id: 'req_' + Math.random().toString(16).slice(2, 12) + 'fixture', brief: 'Do it.', inputs, expected_output: 'a patch', execution_scope: 'read-only' });
const BASE_REFUSAL = /--base names the target branch|--base needs one branch name|--base was given more than once/;

try {
  // R-219: names that are not plain branch names.
  for (const name of ['HEAD', 'refs/heads/main', 'foo//bar', 'foo/./bar', 'foo.']) {
    assert.equal(plainBranchName(name), false, name);
    const run = await dalan(['submit', '--stdin', '--base', name, '--worker', 'local'], job([{ github_repo: 'o/r', base_sha: SHA }]));
    assert.match(run.text, /--base needs one branch name/, `${name}: ${run.text}`);
  }
  for (const name of ['main', 'release/2', 'feature/x.y']) assert.equal(plainBranchName(name), true, name);

  // R-220: a repeated --base is refused, not first-wins.
  let run = await dalan(['submit', '--stdin', '--base', 'main', '--base', 'dev', '--worker', 'local'], job([{ github_repo: 'o/r', base_sha: SHA }]));
  assert.match(run.text, /--base was given more than once/, run.text);

  // R-218: the {kind:'repo'} alias is a repository input for --base; a pin plus an alias is two repositories.
  run = await dalan(['submit', '--stdin', '--base', 'dev', '--worker', 'local'], job([{ kind: 'repo', repo: 'o/r', ref: SHA }]));
  assert.doesNotMatch(run.text, BASE_REFUSAL, 'an alias input is one repository input: ' + run.text);
  run = await dalan(['submit', '--stdin', '--base', 'dev', '--worker', 'local'], job([{ github_repo: 'o/a', base_sha: SHA }, { kind: 'repo', repo: 'o/b', ref: SHA }]));
  assert.match(run.text, /this job has several repository input/, run.text);

  // R-221: a --brief job cannot name a repository input; the fix line says what to do instead.
  run = await dalan(['submit', '--brief', 'Question.', '--base', 'main', '--worker', 'local']);
  assert.match(run.text, /use --file or --stdin/, run.text);
  assert.doesNotMatch(run.text, /give the job exactly one inputs entry with github_repo, then run the same command again/);

  // R-222: a dry run leaves the job's shape to the bridge, so --base does not refuse it locally.
  run = await dalan(['submit', '--stdin', '--dry-run', '--base', 'main', '--worker', 'local'], job([]));
  assert.doesNotMatch(run.text, /--base names the target branch/, run.text);

  // R-223: grants are checked locally, before anything is sent.
  calls.length = 0;
  for (const bad of [['--grant', '--revoke'], ['--grant', 'nonsense'], ['--grant', 'org:x', '--grant', 'org:x'], ['--grant', 'repo:noslash']]) {
    run = await dalan(['relationships', 'worker-push', 'rel_fixture', ...bad]);
    assert.notEqual(run.status, 0, bad.join(' '));
    assert.match(run.text, /is not a grant|more than once/, run.text);
  }
  assert.deepEqual(calls, [], 'a refused grant is never sent');
  answers.set('/relationships/worker-push', { ok: true });
  run = await dalan(['relationships', 'worker-push', 'rel_fixture', '--grant', 'org:acme', '--grant', 'repo:acme/widgets.js', '--json']);
  assert.equal(run.status, 0, run.text);
  assert.deepEqual(calls.at(-1).body.grant, ['org:acme', 'repo:acme/widgets.js']);

  // R-203 and R-204: publication evidence takes exactly its arguments, and a reply without the operation is reported, not a crash.
  const requestId = 'req_publication_fixture';
  fs.writeFileSync(ownerReceiptFile(receipts, requestId), JSON.stringify({ request_id: requestId, token: 'token-fixture', body: '{}', delivery: 'none' }) + '\n', { mode: 0o600 });
  const op = requestId + '~1';
  calls.length = 0;
  for (const extra of [['draft', '--evidence', 'X', '--evidence', 'Y'], ['draft', '--evidence', 'X', '--reason', 'Z'], ['draft', '--evidence', 'X', 'draft']]) {
    run = await dalan(['publication', 'nonapplication', op, ...extra]);
    assert.notEqual(run.status, 0, extra.join(' '));
    assert.match(run.text, /usage: dalan publication/, run.text);
  }
  assert.deepEqual(calls, [], 'a malformed command records no evidence');
  answers.set('/publication/observe', { ok: true });
  run = await dalan(['publication', 'nonapplication', op, 'branch', '--evidence', 'audit log shows no push']);
  assert.notEqual(run.status, 0);
  assert.match(run.text, /evidence was recorded, but the bridge returned no operation[\s\S]*do not record it again/, run.text);
  assert.doesNotMatch(run.text, /TypeError/);

  // R-205: a dry run cannot start a new operation.
  run = await dalan(['materialize', 'req_materialize_fixture', '--new-operation', '--dry-run']);
  assert.notEqual(run.status, 0);
  assert.match(run.text, /--new-operation cannot be combined with --dry-run/, run.text);

  // R-199: the receipt records --worker-push, so a replay cannot drop it, and adding it to a saved request is a conflict.
  const pushJob = id => JSON.stringify({ schema_version: 1, request_id: id, brief: 'Change it.', inputs: [], expected_output: 'a patch', execution_scope: 'read-only' });
  const savedReceipt = id => JSON.parse(fs.readFileSync(ownerReceiptFile(receipts, id), 'utf8'));
  answers.set('/submit', { error: 'unavailable', __status: 503 });
  await dalan(['submit', '--stdin', '--worker', 'local', '--worker-push', '--consumer', 'owner-digest'], pushJob('req_push_saved_01'));
  assert.equal(savedReceipt('req_push_saved_01').worker_push, true, 'the receipt records the push request');
  await dalan(['submit', '--stdin', '--worker', 'local', '--consumer', 'owner-digest'], pushJob('req_push_plain_01'));
  assert.equal(savedReceipt('req_push_plain_01').worker_push, undefined);
  run = await dalan(['submit', '--stdin', '--worker', 'local', '--worker-push', '--consumer', 'owner-digest'], pushJob('req_push_plain_01'));
  assert.match(run.text, /request_id conflict with local receipt/, run.text);
  run = await dalan(['submit', '--stdin', '--worker', 'local', '--consumer', 'owner-digest'], pushJob('req_push_saved_01'));
  assert.doesNotMatch(run.text, /request_id conflict with local receipt/, 'a replay without the flag inherits it: ' + run.text);

  // R-200: the early --wait lines show the target branch the submit reply carries (the wait result replaces the submit reply).
  answers.set('/submit', { status: 'queued', target_branch: 'topic-fixture' });
  answers.set('/wait', { status: 'cancelled' });
  answers.set('/admission', { exists: false });
  run = await dalan(['submit', '--stdin', '--worker', 'dot', '--consumer', 'owner-digest', '--wait', '--timeout', '5'],
    JSON.stringify({ schema_version: 1, request_id: 'req_wait_target_01', brief: 'Change it.', inputs: [], expected_output: 'a patch', execution_scope: 'read-only' }));
  assert.match(run.stderr, /Request ID: req_wait_target_01\nSend your worker: [^\n]*\nTarget branch: topic-fixture/, run.text);

  // R-201: only an explicit null is "none".
  assert.equal(recentJobTargetText({ target_branch: null }), 'none');
  assert.equal(recentJobTargetText({ target_branch: 'main' }), 'main');
  assert.equal(recentJobTargetText({}), 'unknown');
  assert.equal(recentJobTargetText({ target_branch: '' }), 'unknown');
  console.log('fb4-tools-cli-test: PASS');
} finally {
  await new Promise(resolve => server.close(resolve));
  fs.rmSync(home, { recursive: true, force: true });
}
