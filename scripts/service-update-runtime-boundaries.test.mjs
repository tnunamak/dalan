import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { fetchTarball, installRelease, probeCandidate } from '../src/service-update-runtime.mjs';
import { defaultPath } from '../src/paths.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'dalan-boundaries-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('release download enforces the byte cap without Content-Length', async () => {
  const chunk = Buffer.alloc(4 * 1024 * 1024);
  let reads = 0, cancelled = false;
  const body = new ReadableStream({
    pull(controller) {
      reads++;
      controller.enqueue(chunk);
    },
    cancel() { cancelled = true; },
  });
  const response = { ok: true, status: 200, headers: new Headers(), body, arrayBuffer: async () => Buffer.alloc(0) };
  await assert.rejects(fetchTarball('https://registry.example.test/fixture', '', { fetchImpl: async () => response }), /too large/);
  assert.ok(reads <= 52);
  assert.equal(cancelled, true);
});

test('oversized local release fixture is rejected before reading bytes', async t => {
  const file = path.join(fixture(t), 'release.tgz');
  fs.writeFileSync(file, '');
  fs.truncateSync(file, 201 * 1024 * 1024);
  const read = t.mock.method(fs, 'readFileSync', () => assert.fail('oversized fixture must not be read wholesale'));
  await assert.rejects(fetchTarball(pathToFileURL(file).href, ''), /too large/);
  assert.equal(read.mock.callCount(), 0);
});

test('old integrity receipt alone cannot certify a reusable release', async t => {
  const root = fixture(t);
  const version = '1.2.3', name = '@tnunamak/dalan';
  const integrity = 'sha512-AA==';
  const versionDir = path.join(root, 'versions', version);
  const destination = path.join(versionDir, 'node_modules', name);
  fs.mkdirSync(destination, { recursive: true });
  fs.writeFileSync(path.join(destination, 'package.json'), JSON.stringify({ name, version }));
  fs.writeFileSync(path.join(versionDir, '.dalan-release.json'), JSON.stringify({ name, version, integrity }));
  const input = { name, version, dist: { integrity, tarball: 'https://registry.npmjs.org/fixture' } };
  await assert.rejects(installRelease(root, input), /durable install receipt/);
});

function probeFixture(t) {
  const home = fixture(t), repo = path.join(home, 'candidate');
  const config = path.join(home, '.config', 'dot-bridge');
  fs.mkdirSync(repo);
  fs.mkdirSync(config, { recursive: true });
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ version: '1.2.3' }));
  fs.writeFileSync(path.join(config, 'as.json'), JSON.stringify({ public_url: 'https://dalan.example.test', fixture_metadata: 'inert' }));
  return { home, repo };
}

test('candidate gets the public origin and generated AS configuration', async t => {
  const { home, repo } = probeFixture(t);
  let config;
  await probeCandidate(home, {}, repo, { spawn(_command, _args, { env }) {
    config = JSON.parse(fs.readFileSync(defaultPath(env.HOME, '.config/dot-bridge', 'as.json')));
    throw new Error('test ends before spawn');
  } }).catch(() => {});
  assert.equal(config.public_url, 'https://dalan.example.test');
  assert.equal(Object.hasOwn(config, 'fixture_metadata'), false);
});

test('candidate spawn diagnostics omit unstructured details', async t => {
  const { home, repo } = probeFixture(t);
  await assert.rejects(probeCandidate(home, {}, repo, {
    spawn() { throw new Error('test fixture spawn details'); },
  }), { message: 'candidate service could not start' });
});

test('unconfirmed candidate stop ends after escalation and retains scratch', async t => {
  const { home, repo } = probeFixture(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const child = new EventEmitter();
  Object.assign(child, { pid: 1, exitCode: null, signalCode: null });
  const signals = [];
  child.kill = signal => signals.push(signal);
  let scratch;
  const result = probeCandidate(home, {}, repo, { guardTimeoutMs: 0, spawn(_command, _args, { env }) {
    scratch = env.HOME;
    t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));
    return child;
  } });
  const outcome = result.catch(error => error);
  assert.deepEqual(signals, ['SIGTERM']);
  t.mock.timers.tick(3000);
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
  t.mock.timers.tick(3000);
  for (let i = 0; i < 15; i++) await Promise.resolve();
  const settled = await Promise.race([outcome, Promise.resolve(null)]);
  assert.match(settled?.message ?? '', /candidate service stop could not be confirmed/);
  assert.equal(fs.existsSync(scratch), true);
  assert.equal(child.listenerCount('close'), 0);
});

test('a completed install records durability and can be reused', async t => {
  const root = fixture(t);
  const version = '1.2.3', name = '@tnunamak/dalan';
  const archive = path.join(root, 'release.tgz');
  const bytes = Buffer.from('inert release bytes');
  fs.writeFileSync(archive, bytes);
  const integrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64');
  const input = { name, version, dist: { integrity, tarball: pathToFileURL(archive).href } };
  const registry = 'http://127.0.0.1:1';
  const run = async (_command, args, { cwd }) => {
    if (args.includes('--package-lock-only')) {
      fs.writeFileSync(path.join(cwd, 'package-lock.json'), JSON.stringify({ packages: { [`node_modules/${name}`]: { integrity } } }));
      return;
    }
    const pkg = path.join(cwd, 'node_modules', name);
    fs.mkdirSync(pkg, { recursive: true });
    fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name, version }));
  };
  const destination = await installRelease(root, input, { registry, run });
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'versions', version, '.dalan-release.json'))).durable, true);
  assert.equal(await installRelease(root, input, { registry, run: () => assert.fail('durable install should be reused') }), destination);
});
