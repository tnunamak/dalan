#!/usr/bin/env node
// v3 W6.1, "Guided order" (row W6a-06): "verify an approved artifact/release and supported Node >=24 ...; create the home and local
// authority; select private local mode or prove the owner-chosen origin; pair chosen worker, then requester ...; then verify the
// exact installed capabilities." v3-all expresses this as: dalan service install (or init) -> dalan connect start -> approve ->
// first job. This file checks the order the owner is shown (help, the setup guide) and that a later step refuses, creating
// nothing, while an earlier one is missing: no Node 24, no bridge home or worker, no open pairing window, no such worker.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { Bridge, repo } from './w6a-bridge-fixture.mjs';
import { MIN_NODE_MAJOR, unsupportedRuntime } from '../src/runtime-check.mjs';

const scratch = () => fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'w6a-order-'));
const dalan = (home, args) => {
  const env = { PATH: process.env.PATH, HOME: home };
  const r = spawnSync(process.execPath, [path.join(repo, 'bin/dalan.mjs'), ...args], { cwd: repo, env, encoding: 'utf8' });
  return { code: r.status, out: r.stdout + r.stderr };
};
const treeOf = dir => fs.readdirSync(dir, { recursive: true }).sort();

test('help and the setup guide show the same order: home, then pairing, then the first job', () => {
  const home = scratch();
  try {
    const help = dalan(home, ['help']).out;
    const at = word => help.search(new RegExp(`^  ${word}\\s`, 'm'));
    const order = ['try', 'setup', 'init', 'connect', 'submit'].map(at);
    assert.ok(order.every(i => i >= 0), `every step is listed: ${order}`);
    assert.deepEqual([...order].sort((a, b) => a - b), order, 'help lists try, setup, init, connect, then submit');
    assert.ok(help.indexOf('Getting started:') < order[0] && order[3] < help.indexOf('Everyday:') && help.indexOf('Everyday:') < order[4], 'pairing is in Getting started, submit in Everyday');
    assert.match(help, /Start here:\s+dalan try/);

    const guide = fs.readFileSync(path.join(repo, 'docs/service-setup.md'), 'utf8');
    const step = text => { const i = guide.indexOf(text); assert.ok(i >= 0, `${text} is in the setup guide`); return i; };
    const guided = [step('dalan service install --worker assistant'), step('dalan connect start --worker assistant'), step('dalan connect pending'), step('manual-setup.md#submit-finish-and-read-the-result')];
    assert.deepEqual([...guided].sort((a, b) => a - b), guided, 'the setup guide runs install, connect start, pending, then the first job');
    assert.match(fs.readFileSync(path.join(repo, 'docs/manual-setup.md'), 'utf8'), /Submit, finish and read the result/i);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('the first step refuses an unsupported Node, and the minimum is the one package.json declares', () => {
  const engines = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8')).engines.node;
  assert.equal(engines, `>=${MIN_NODE_MAJOR}`, 'one source of the Node minimum');
  assert.equal(MIN_NODE_MAJOR, 24);
  assert.match(unsupportedRuntime({ nodeVersion: '22.11.0' }), /needs Node\.js 24 or newer; this is Node\.js 22\.11\.0/);
  assert.match(unsupportedRuntime({ nodeVersion: '24.0.0', platform: 'win32' }), /Linux and macOS only/);
  assert.equal(unsupportedRuntime({ nodeVersion: '24.0.0', platform: 'linux' }), null);
  assert.equal(unsupportedRuntime({ nodeVersion: '24.0.0', platform: 'darwin' }), null);
  assert.match(unsupportedRuntime({ nodeVersion: '24.0.0', platform: 'freebsd' }), /Linux and macOS only/);
  assert.match(unsupportedRuntime({ nodeVersion: '24.0.0', platform: 'aix' }), /Linux and macOS only/);
  // The launcher asks before it loads anything that needs Node 24.
  const launcher = fs.readFileSync(path.join(repo, 'bin/dalan.mjs'), 'utf8');
  assert.ok(launcher.indexOf('unsupportedRuntime()') > 0 && launcher.indexOf('unsupportedRuntime()') < launcher.indexOf('resolveHelp('), 'the Node check runs first');
});

test('with no bridge home yet, each later step refuses and creates nothing', () => {
  const home = scratch();
  try {
    const before = treeOf(home);
    const refusals = [
      ['submit', ['submit', '--brief', 'hello', '--worker', 'assistant']],
      ['status', ['status']],
      ['connect start', ['connect', 'start', '--worker', 'assistant']],
      ['connect approve', ['connect', 'approve', 'ABCD-EFGH', '--worker', 'assistant']],
    ];
    for (const [name, args] of refusals) { const r = dalan(home, args); assert.notEqual(r.code, 0, `${name} must refuse: ${r.out}`); }
    // submit and status say which earlier step is missing.
    assert.match(dalan(home, ['submit', '--brief', 'hello', '--worker', 'assistant']).out, /dalan service install --worker NAME, or dalan init --worker NAME --public-url URL/);
    assert.match(dalan(home, ['status']).out, /No worker is configured in this bridge home/);
    assert.deepEqual(treeOf(home), before, 'no refused step created a file');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('on a real bridge, pairing needs an open window and a configured worker, and a refused step opens nothing', async t => {
  const root = scratch();
  const bridge = new Bridge(root, { lark: {} });
  t.after(async () => { await bridge.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  await bridge.start();
  const pendingCount = () => bridge.cli(['connect', 'pending', '--json']).json().pending.length;
  const connections = () => bridge.cli(['connect', 'list', '--json']).stdout;

  // Approving before any window was opened refuses.
  const early = bridge.cli(['connect', 'approve', 'ABCD-EFGH', '--worker', 'lark', '--json']);
  assert.notEqual(early.code, 0, early.stdout);
  assert.equal(pendingCount(), 0);
  // A window for a worker that is not configured refuses and opens nothing.
  const unknown = bridge.cli(['connect', 'start', '--worker', 'nobody', '--json']);
  assert.notEqual(unknown.code, 0, unknown.stdout);
  assert.match(unknown.stderr + unknown.stdout, /lark/, 'it names the configured workers');
  const stillClosed = bridge.cli(['connect', 'approve', 'ABCD-EFGH', '--worker', 'lark', '--json']);
  assert.notEqual(stillClosed.code, 0);
  assert.equal(JSON.stringify(JSON.parse(connections())).includes('nobody'), false);
  // The real order works: window, pairing, then the first job is accepted for the paired worker.
  await bridge.pair('lark');
  const job = bridge.cli(['submit', '--brief', 'Name one colour.', '--worker', 'lark', '--consumer', 'owner-digest', '--json']);
  assert.equal(job.code, 0, job.stderr + job.stdout);
  assert.equal(job.json().status, 'queued');
});
