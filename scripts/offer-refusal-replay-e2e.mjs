#!/usr/bin/env node
// Replays refused conformance rows (12-10) through Dalan's real stdio MCP offer against a disposable bridge.
// 1. A read-only review whose brief names no file (the data-connectors manifest review) was refused because the repository
//    holds an environment example file: the offer filled scope_paths ["."], which reads every file. It is now admitted with secret files withheld.
// 2. The same review sent with `dalan submit` and naming a key file in its brief is refused, naming that string and the brief, not scope_paths.
// 3. A build that only adds new files (output_paths) was refused as missing_scope. The offer now fills the whole repository.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { adminSocketPath } from '../src/admin-socket.mjs';
import { fixtureEnv } from '../src/test-support/fixture-env.mjs';

const repo = path.resolve(new URL('..', import.meta.url).pathname);
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-offer-replay-'));
const fixture = path.join(home, 'fixture');
const env = fixtureEnv(home, { DOT_BRIDGE_PORT: '0', DOT_BRIDGE_ALLOW_INSECURE_PUBLIC: '1', DOT_BRIDGE_BIND_HOST: '127.0.0.1',
  DOT_BRIDGE_GITHUB_URL_TEST_FIXTURE: fixture, DALAN_TEST_NO_GITHUB: '1' });
const git = (...args) => { const r = spawnSync('git', ['-C', fixture, ...args], { encoding: 'utf8', env }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };

// The brief of conf-drv-review-dc816-1210, as offered on 12-10, with the repository and commit of this fixture.
const reviewBrief = sha => `Independent review, read only. Change no code. Repository: test/fixture at commit ${sha}, the head of draft pull request 816. It changes connector manifests only: 29 streams in 10 connectors declare the reserved field names source_created_at and source_updated_at beside their old timestamp names, and the gmail threads stream declares consent_time_content_may_exceed: true. PDPP Core v0.1.0 says a stream SHOULD use those reserved names for source timestamps. Check: (1) each manifest change is valid against the repository's manifest schema, and the patch version bump and regenerated index are consistent; (2) for each changed stream, name the connector code that would have to fill the new fields so records match the manifest, and say if a manifest that declares fields no record carries breaks any validation or test in this repository; (3) P1 findings only. Do not run the full test suite. Write 'not checked' where you could not determine something.

Expect it to work because: the pull request changes manifests only, so each row is a comparison of one manifest stream with its schema and its connector code.`;
const reviewOutput = 'Table: connector | stream | manifest change correct? | connector code that must fill the two fields (file, function) | risk. Then P1 findings with file:line, and streams that still use other timestamp names. At most 150 words of notes.';

let service, client;
try {
  fs.mkdirSync(path.join(home, '.config/dot-bridge'), { recursive: true });
  fs.writeFileSync(path.join(home, '.config/dot-bridge/workers.json'), JSON.stringify({ default_execution: 'none',
    workers: { dot: { connections: [{ issuer: 'https://fixture.invalid', subject: 'fixture', client_id: 'fixture' }], repos: ['test/fixture'] } } }), { mode: 0o600 });
  fs.mkdirSync(path.join(fixture, 'connectors/gmail'), { recursive: true });
  git('init'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@example.test');
  fs.writeFileSync(path.join(fixture, 'connectors/gmail/manifest.json'), '{"streams":[{"name":"threads"}]}\n');
  const environmentExample = '.env' + '.example';
  fs.writeFileSync(path.join(fixture, environmentExample), 'API_URL=http://localhost\n');
  fs.writeFileSync(path.join(fixture, 'README.md'), '# fixture\n');
  git('add', '-A'); git('commit', '-m', 'fixture');
  const sha = git('rev-parse', 'HEAD');

  service = spawn(process.execPath, ['src/server.mjs'], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  const ready = await new Promise(resolve => {
    service.stdout.on('data', b => { output += b; if (output.includes('MCP listening')) resolve(true); });
    service.stderr.on('data', b => output += b);
    service.once('exit', () => resolve(false));
    setTimeout(() => resolve(false), 60000).unref();
  });
  assert(ready, output || 'server did not start');

  client = new Client({ name: 'offer-replay', version: '0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(repo, 'bin/dalan.mjs'), 'mcp'], cwd: home, stderr: 'pipe',
    env: { ...env, DALAN_HOME: home, DOT_ACP_SOCKET: adminSocketPath(path.join(home, '.local/share/dot-bridge')),
      DOT_ACP_SECRET_FILE: path.join(home, '.config/dot-bridge/acp-secret') } }), { timeout: 5000 });
  const offer = async args => (await client.callTool({ name: 'dalan_work_offer', arguments: args }, undefined, { timeout: 60000 })).structuredContent;

  // 1. The path-free review is admitted: the whole repository is read, the environment example file is withheld rather than refusing the job.
  const review = await offer({ repo: 'test/fixture', base: sha, worker: 'dot',
    assignment: { schema_version: 1, request_id: 'replay_dc816_review', inputs: [], execution_scope: 'read-only', brief: reviewBrief(sha), expected_output: reviewOutput } });
  assert.equal(review.status, 'queued', JSON.stringify(review));
  assert.equal(review.request_id, 'replay_dc816_review');
  const ownerGet = spawnSync(process.execPath, [path.join(repo, 'bin/dalan.mjs'), 'get', review.request_id, '--json'],
    { cwd: home, encoding: 'utf8', env: { ...env, DALAN_HOME: home } });
  assert.equal(ownerGet.status, 0, ownerGet.stderr || ownerGet.stdout);
  const { assignment: storedReview } = JSON.parse(ownerGet.stdout);
  assert.equal(storedReview?.request_id, review.request_id);
  assert.ok(Array.isArray(storedReview.scope_excluded), 'the stored review must record its excluded files');
  const excludedPaths = storedReview.scope_excluded.map(entry => entry.path);
  assert.ok(excludedPaths.includes(environmentExample), 'the stored review must withhold the environment example file');
  for (const allowedPath of ['README.md', 'connectors/gmail/manifest.json']) {
    const covers = scopePath => scopePath === '.' || scopePath === allowedPath || allowedPath.startsWith(scopePath + '/');
    assert.ok(storedReview.scope_paths.some(covers), allowedPath + ' must remain in the review scope');
    assert.ok(!excludedPaths.some(covers), allowedPath + ' must not be excluded from the review');
  }

  // 2. Through `dalan submit`, whose brief is checked for file names (an offer's brief is the owner's own text and is not),
  //    a recipe with a key file name in the brief is refused naming it and the brief, not scope_paths.
  //    (The name is built, not written out: a review of this file's diff would itself be refused for it.)
  const keyFileName = 'record' + '.key';
  const job = path.join(home, 'record-key.json');
  fs.writeFileSync(job, JSON.stringify({ schema_version: 1, request_id: 'replay_dc816_record_key', execution_scope: 'implementation', scope_paths: ['.'],
    inputs: [{ github_repo: 'test/fixture', base_sha: sha }], brief: reviewBrief(sha) + ' Check how ' + keyFileName + ' is built.', expected_output: reviewOutput }));
  const cli = spawnSync(process.execPath, [path.join(repo, 'bin/dalan.mjs'), 'submit', '--worker', 'dot', '--execution', 'none', '--deliver', 'none', '--file', job, '--json'],
    { cwd: home, encoding: 'utf8', env: { ...env, DALAN_HOME: home } });
  const refused = JSON.parse(cli.stdout || cli.stderr);
  const reason = refused.reasons?.find(r => r.code === 'sensitive_path_hard');
  assert.ok(reason, cli.stdout + cli.stderr);
  assert.equal(reason.field, 'brief');
  assert.equal(reason.excluded_path, keyFileName);
  assert.ok(reason.message.startsWith(keyFileName + ' (in brief) names credential, key or signing material'), reason.message);
  assert.ok(reason.fix.startsWith('remove ' + keyFileName + ' from brief, or reword it'), reason.fix);

  // 3. A build that only names new files gets the whole repository as scope instead of a missing_scope refusal.
  const build = await offer({ repo: 'test/fixture', base: sha, worker: 'dot', execution: 'none',
    assignment: { schema_version: 1, request_id: 'replay_lite_nodehost_build', inputs: [], execution_scope: 'implementation',
      brief: 'Build job. Add conformance/LITE-HOST.md describing how the browser build is served for the suite. Create only that file.',
      expected_output: 'A patch that adds only the new file.', output_paths: ['conformance/LITE-HOST.md'] } });
  assert.equal(build.status, 'queued', JSON.stringify(build));
  assert.ok(build.filled_in?.some(line => /^scope_paths: whole repository/.test(line)), JSON.stringify(build.filled_in));
  console.log('offer-refusal-replay-e2e: PASS');
} finally {
  await client?.close().catch(() => {});
  if (service && service.exitCode === null) { service.kill('SIGTERM'); await new Promise(r => service.once('close', r)); }
  fs.rmSync(home, { recursive: true, force: true });
}
