// The ACP adapter accepts every worker name that Dalan accepts, and its default model label
// names the configured worker, not a vendor.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import { join } from 'node:path';
import { startAdapter } from './acp-client.mjs';

const root = fs.mkdtempSync(join(os.tmpdir(), 'acp-settings-'));
const base = { HOME: root, XDG_STATE_HOME: join(root, 'state'), DOT_ACP_SOCKET: join(root, 'no-bridge.sock'), DOT_ACP_LABEL: '' };
let failed = 0;
async function check(name, env, expected, buildWarning) {
  const a = startAdapter({ ...base, ...env }, root);
  try {
    // An adapter that refuses its settings exits at start; fail fast instead of waiting on a dead pipe.
    const died = a.exited.then(r => { throw new Error(`adapter exited at start (${r.code ?? r.signal}): ${a.stderr().trim().split('\n').pop()}`); });
    await Promise.race([a.init(), died]);
    const s = await Promise.race([a.newSession(root), died]);
    assert.ok(s, `session/new failed: ${a.stderr().slice(-300)}`);
    const label = s.configOptions[0].options[0].name;
    assert.equal(label, expected);
    assert.deepEqual(a.errors, []);
    if (buildWarning !== undefined) {
      for (let i = 0; i < 50 && !a.stderr().includes('[dot-acp] ready'); i++) await new Promise(resolve => setTimeout(resolve, 20));
      assert.match(a.stderr(), /\[dot-acp\] ready/, 'startup stderr was not received');
      assert.equal(a.stderr().split('\n').filter(line => line.includes('builds: DALAN_ACP_BUILD_EXECUTION is ')).length, buildWarning ? 1 : 0);
    }
    console.log(`ok ${name}`);
  } catch (e) { failed++; console.log(`FAIL ${name}: ${e.message.split('\n')[0]}`); }
  finally { a.kill('SIGTERM'); await a.exited; }
}
await check('a worker name with an underscore starts the adapter and names the worker', { DOT_ACP_WORKER: 'review_bot' }, 'Dalan worker: review_bot');
await check('a worker name with a hyphen names the worker', { DOT_ACP_WORKER: 'chat-gpt' }, 'Dalan worker: chat-gpt');
await check('without DOT_ACP_WORKER the default label names no vendor', { DOT_ACP_WORKER: '' }, 'Dalan worker');
await check('DOT_ACP_LABEL still overrides the label', { DOT_ACP_WORKER: 'review_bot', DOT_ACP_LABEL: 'Review bot' }, 'Review bot');
const execution = { DOT_ACP_WORKER: '', DALAN_ACP_BUILD_EXECUTION: '', DOT_ACP_BUILD_EXECUTION: '' };
await check('unset build execution emits a startup warning', execution, 'Dalan worker', true);
await check('host build execution suppresses the non-host warning', { ...execution, DALAN_ACP_BUILD_EXECUTION: 'host' }, 'Dalan worker', false);
await check('legacy build execution suppresses the non-host warning', { ...execution, DOT_ACP_BUILD_EXECUTION: 'host' }, 'Dalan worker', false);
await check('a value other than host still warns', { ...execution, DALAN_ACP_BUILD_EXECUTION: 'hots' }, 'Dalan worker', true);
try {
  const repo = join(root, 'repo'), bare = join(root, 'origin.git'), socket = join(root, 'fake-checks.sock');
  const git = (...args) => execFileSync('git', args, { stdio: 'ignore' });
  const inRepo = (...args) => git('-C', repo, ...args);
  git('init', '-q', '--bare', bare);
  git('init', '-q', '-b', 'main', repo);
  fs.writeFileSync(join(repo, 'fixture.js'), 'export const n = 1;\n');
  inRepo('add', 'fixture.js');
  inRepo('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture');
  inRepo('remote', 'add', 'origin', bare);
  inRepo('push', '-qu', 'origin', 'main');
  inRepo('remote', 'set-url', 'origin', 'https://github.com/example-org/example-repo.git');
  const config = join(root, 'producer.json');
  fs.writeFileSync(config, JSON.stringify({ repo_selection: { exclude: [] }, deny_path_terms: [] }));
  let previewed = false;
  const reason = 'The bridge has no registered host check for this repository';
  const fixture = http.createServer((req, res) => {
    const url = req.url ?? '';
    req.resume();
    res.setHeader('content-type', 'application/json');
    if (url.startsWith('/get?')) { res.statusCode = 404; res.end(JSON.stringify({ error: 'assignment not found' })); return; }
    if (url === '/status') { res.end('{}'); return; }
    if (url === '/submit-preview') {
      previewed = true;
      res.end(JSON.stringify({ verdict: 'defer', reasons: [{ message: reason, fix: 'register the intended check' }] }));
      return;
    }
    res.statusCode = 500;
    res.end(JSON.stringify({ error: 'unexpected fixture request' }));
  });
  await new Promise((resolve, reject) => fixture.once('error', reject).listen(socket, resolve));
  const a = startAdapter({ ...base, ...execution, DOT_ACP_WORKER: 'dot', DALAN_ACP_BUILD_EXECUTION: 'host', DOT_ACP_SOCKET: socket,
    DALAN_ACP_BUILD_OWNERS: 'example-org', DALAN_ACP_REPO_CONFIG: config }, repo);
  try {
    await a.init();
    const session = await a.newSession(repo);
    const result = await a.prompt(session.sessionId, '[dot-decision:fixture_no_check]\n[dot-build] fixture.js\nUpdate the fixture.');
    assert.equal(previewed, true);
    assert.match(JSON.stringify(result.error), new RegExp(reason));
    assert.match(a.stderr(), /host mode is configured; bridge check availability is determined per build/);
    console.log('ok configured host mode reports the first build refusal');
  } finally {
    a.kill('SIGTERM'); await a.exited;
    await new Promise(resolve => fixture.close(resolve));
  }
} catch (error) {
  failed++;
  console.log('FAIL configured host mode reports the first build refusal: ' + error.message);
}
fs.rmSync(root, { recursive: true, force: true });
if (failed) { console.log(`${failed} failed`); process.exit(1); }
console.log('all passed');
