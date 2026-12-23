// The command dalan_more gives for correcting a job, typed as given against a private bridge: for a job that changes
// files, the new job carries the repository and is a change again, so it brings a patch, and it starts where the first did.
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { handleFrame } from '../src/mcp-stdio.mjs';
import { shortListHandler } from '../src/mcp-short-list.mjs';
import { reservedPort } from '../src/test-support/port.mjs';
import { updateWorkerRepoPolicy } from '../src/workers.mjs';
import { markTestHuman } from '../src/human-confirmation.mjs';

const root = path.resolve(import.meta.dirname, '..');

test('the correction command, followed word for word, keeps the repository and asks for a change', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-correct-'));
  let server;
  t.after(async () => {
    if (server && server.exitCode === null) { server.kill('SIGTERM'); await new Promise(resolve => server.once('exit', resolve)); }
    fs.rmSync(home, { recursive: true, force: true });
  });
  const fixture = path.join(home, 'fixture');
  fs.mkdirSync(fixture);
  const git = (...args) => execFileSync('git', args, { cwd: fixture, encoding: 'utf8' }).trim();
  git('init', '-q');
  fs.writeFileSync(path.join(fixture, 'README.md'), 'Pinned fixture.\n');
  git('add', 'README.md');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Fixture');
  // The first job starts from a branch that is not the default one.
  git('checkout', '-qb', 'feature');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'Feature', '--allow-empty');
  git('checkout', '-q', '-');
  // Which commit the default branch is at, the one question a real `gh` would answer.
  const tools = path.join(home, 'tools');
  fs.mkdirSync(tools);
  fs.writeFileSync(path.join(tools, 'gh'), `#!/bin/sh\necho ${git('rev-parse', 'HEAD')}\n`, { mode: 0o755 });
  const env = { PATH: `${tools}${path.delimiter}${process.env.PATH}`, HOME: home, DALAN_HOME: home, DALAN_NO_FOLLOW: '1', DALAN_CONSUMER: 'owner-digest', DALAN_LOOPBACK: '1',
    DALAN_AUTH_MODE: 'builtin', DALAN_PORT: '0', DALAN_GITHUB_URL_EXAMPLE_FIXTURE: fixture };
  const dalan = args => { markTestHuman(home); return new Promise(resolve => execFile(process.execPath, [path.join(root, 'bin/dalan.mjs'), ...args], { env, cwd: home, timeout: 30_000 },
    (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr }))); };
  const must = async args => { const run = await dalan(args); assert.equal(run.code, 0, `${args.join(' ')}: ${run.stderr || run.stdout}`); return run.stdout; };

  await reservedPort({ start: async port => {
    env.DALAN_PORT = String(port);
    fs.rmSync(path.join(home, '.config'), { recursive: true, force: true });
    fs.rmSync(path.join(home, '.local'), { recursive: true, force: true });
    await must(['init', '--worker', 'alpha', '--public-url', `http://127.0.0.1:${port}`]);
    updateWorkerRepoPolicy(path.join(home, '.config/dalan/workers.json'), 'alpha', 'allow', 'example/fixture');
    server = spawn(process.execPath, [path.join(root, 'src/server.mjs')], { env, cwd: home, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    return new Promise((resolve, reject) => {
      const read = chunk => { output += chunk; if (/MCP listening/.test(output)) resolve(server); };
      server.stdout.on('data', read);
      server.stderr.on('data', read);
      server.once('exit', () => reject(Object.assign(new Error(output), /EADDRINUSE/.test(output) ? { code: 'EADDRINUSE' } : {})));
    });
  } });

  const first = JSON.parse(await must(['submit', '--brief', 'Change the readme.', '--repo', 'example/fixture', '--base', 'feature', '--change', '--json'])).request_id;
  const handle = shortListHandler(handleFrame);
  const reply = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'dalan_more', arguments: { tool: 'dalan_correct' } } });
  const next = reply.result.structuredContent.next;
  const command = /^Run: dalan (submit --revises REQUEST_ID --brief TEXT) \(for a job that changed files, add (--repo OWNER\/REPO --change),/.exec(next);
  assert.ok(command, next);
  const start = /also add (--base BRANCH-OR-COMMIT),/.exec(next);
  assert.ok(start, next);
  const words = `${command[1]} ${command[2]} ${start[1]}`.split(' ')
    .map(word => ({ REQUEST_ID: first, TEXT: 'Change only the first line.', 'OWNER/REPO': 'example/fixture', 'BRANCH-OR-COMMIT': 'feature' })[word] ?? word);
  const second = JSON.parse(await must([...words, '--json'])).request_id;

  const database = new DatabaseSync(path.join(home, '.local/share/dalan/bridge.db'), { readOnly: true });
  const stored = id => JSON.parse(database.prepare('SELECT payload FROM assignments WHERE request_id=?').get(id).payload);
  const [original, corrected] = [stored(first), stored(second)];
  database.close();
  assert.equal(corrected.execution_scope, 'implementation');
  assert.equal(corrected.inputs[0].github_repo, 'example/fixture');
  assert.equal(corrected.inputs[0].base_sha, original.inputs[0].base_sha);
  assert.equal(corrected.inputs[0].base_ref, 'feature');
  assert.match((await must(['get', first, '--peek'])), /"base_ref": "feature"/);
});
