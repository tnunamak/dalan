#!/usr/bin/env node
// Only the app's line writes an approval (docs/app-approval.md): every command that help names, every agent tool and every web
// address is tried against a real Dalan process, and what Dalan starts does not get the line. Also: the tools that a hosted
// worker sees are the same with the line, without it, and for a lender.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test, { after, before, describe } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { adminSocketPath } from '../src/admin-socket.mjs';
import { appApprovals } from '../src/app-approval.mjs';
import { initAsFiles } from '../src/as-files.mjs';
import { createAs } from '../src/as.mjs';
import { AsStore } from '../src/as-store.mjs';
import { scratchDir } from '../src/test-support/scratch.mjs';
import { appWorld, lender, pairHostedWorker, pass, rpc, workResult, REPO } from '../src/test-support/app-line-fixture.mjs';

const cleanups = [];
const hooks = { after: fn => cleanups.push(fn) };
const cleanUp = async () => { while (cleanups.length) await cleanups.pop()(); };

// Everything that says who is let in, as rows. An attempt to approve must leave it as it was.
function approvals(world) {
  const db = new DatabaseSync(path.join(world.home, '.config/dalan/as.sqlite'), { readOnly: true });
  try {
    return JSON.stringify(['app_clicks', 'app_workers'].map(table => db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all()));
  } finally { db.close(); }
}
// What someone who wants to let themselves in would send: the approval message of the line, with their own key.
function attempt() {
  const own = lender('lender-z1', 'circle-z');
  return { id: 'try-1', type: 'approve', click: own.click, key: own.key, worker: own.worker, circle: own.circle, confirm: true };
}
const source = file => fs.readFileSync(path.join(REPO, file), 'utf8');
const sources = dir => fs.readdirSync(path.join(REPO, dir), { recursive: true }).map(name => path.join(dir, name))
  .filter(name => name.endsWith('.mjs') && !name.endsWith('.test.mjs') && !name.startsWith('src/test-support'));

// The records that can write (add, end, listed) never leave app-approval.mjs. Checked on what the module and the sign-in
// server really hand out.
describe('who gets the writing half of the records', () => {
  after(cleanUp);
  const READING = ['audience', 'byClient', 'client', 'madeWorkers', 'open', 'stands'];
  const fakeLine = () => Object.assign(new EventEmitter(), { writable: true, destroyed: false, write: () => {} });

  test('the sign-in server and the server get a view that only reads, and a way to start the line\'s own handlers', async () => {
    assert.deepEqual(Object.keys(await import('../src/app-approval.mjs')).sort(),
      ['PASS_SCOPES', 'PASS_SECONDS', 'STATEMENT_MAX_SECONDS', 'STATEMENT_SECONDS', 'appApprovals', 'appLineHello', 'serveAppLine', 'stopSelf', 'takeAppLine', 'writeAppLine']);
    const dir = path.join(scratchDir('app-view-'), 'cfg'), resource = 'http://127.0.0.1:1/secret/mcp';
    initAsFiles(dir, { publicUrl: 'http://127.0.0.1:1', allowHttp: true });
    const as = createAs({ dir, resource, allowHttp: true, loopback: true, workerNames: () => [], appLine: fakeLine() });
    hooks.after(() => as.close());
    assert.deepEqual(Object.keys(as.app).sort(), ['serve', 'view']);
    const { view } = as.app;
    assert.deepEqual(Object.keys(view).sort(), READING);
    assert.ok(Object.isFrozen(as.app) && Object.isFrozen(view));
    const rows = () => JSON.stringify(['app_installation', 'app_clicks', 'app_workers', 'connections'].map(table => as.store.db.prepare(`SELECT * FROM ${table}`).all()));
    const before = rows();
    view.byClient('dalan-app-x'); view.client('dalan-app-x'); view.stands({ ended_at: null, connection_id: 'x' }); view.madeWorkers();
    assert.equal(rows(), before);
  });

  test('the handlers can be started once, on the line that was taken at the start', () => {
    const dir = scratchDir('app-serve-'), line = fakeLine(), store = new AsStore(path.join(dir, 'as.sqlite'), {});
    hooks.after(() => store.close());
    const approvals = appApprovals(store, line);
    assert.deepEqual(Object.keys(approvals).sort(), ['serve', 'view']);
    const deps = { signIn: {}, workers: {}, log: () => {}, stop: () => {} };
    approvals.serve(deps);
    assert.equal(line.listenerCount('data'), 1);
    assert.throws(() => approvals.serve(deps), /served already/);
  });
});

describe('nothing but the line can approve', () => {
  let world, app, one, approval, held;
  before(async () => {
    world = await appWorld(hooks);
    app = await world.start();
    await app.standing();
    one = lender();
    approval = await app.approve(one);
    assert.equal(approval.ok, true, JSON.stringify(approval));
    held = approvals(world);
  });
  after(cleanUp);
  const unchanged = label => assert.equal(approvals(world), held, `${label} changed who is let in`);

  test('every command that help names refuses to approve', { timeout: 600_000 }, async () => {
    const help = [world.must('help', '--all'), world.must('help', '--internal')].join('\n');
    const commands = [...new Set([...help.matchAll(/^ {2}([a-z][a-z0-9-]*)(?= {2,}| [a-z<[])/gm)].map(match => match[1]))];
    for (const named of ['connect', 'worker', 'tool', 'approve', 'service', 'mcp', 'submit', 'init'])
      assert.ok(commands.includes(named), `help no longer lists ${named}: ${commands.join(' ')}`);
    // A command finds node and nothing else: no package manager, service manager or container program.
    const bin = path.join(world.home, 'only-node');
    fs.mkdirSync(bin);
    fs.symlinkSync(process.execPath, path.join(bin, 'node'));
    const run = args => new Promise(resolve => {
      const child = spawn(process.execPath, [path.join(REPO, 'bin/dalan.mjs'), ...args], { env: { ...world.env, PATH: bin, DALAN_APP_LINE_FD: '3' }, cwd: world.home, detached: true, stdio: 'ignore' });
      const timer = setTimeout(() => process.kill(-child.pid, 'SIGKILL'), 15_000);
      child.on('exit', () => { clearTimeout(timer); resolve(); });
    });
    const own = attempt();
    const flags = ['--click', own.click, '--key', own.key, '--worker', own.worker, '--circle', own.circle];
    for (const command of commands) {
      await run([command, 'approve', own.click, ...flags]);
      await run([command, JSON.stringify(own)]);
    }
    for (const args of [['connect', 'approve', own.click, '--worker', own.worker], ['app', 'approve', own.click], ['approvals', 'accept', own.click]])
      await run(args);
    unchanged('a command');
  });

  test('every agent tool refuses to approve: the requester\'s tools', { timeout: 300_000 }, async () => {
    for (const tools of ['', 'short']) {
      const serve = frames => {
        const done = spawnSync(process.execPath, [path.join(REPO, 'bin/dalan.mjs'), 'mcp'], {
          env: { ...world.env, DALAN_TOOLS: tools, DALAN_NO_FOLLOW: '1' }, cwd: world.home, encoding: 'utf8', timeout: 240_000,
          input: frames.map(frame => `${JSON.stringify(frame)}\n`).join(''),
        });
        return new Map(done.stdout.trim().split('\n').filter(Boolean).map(line => { const reply = JSON.parse(line); return [reply.id, reply]; }));
      };
      const start = [{ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {} } }, { jsonrpc: '2.0', id: 2, method: 'tools/list' }];
      const names = serve(start).get(2).result.tools.map(tool => tool.name);
      assert.ok(names.length > 5, names.join(' '));
      const calls = names.filter(name => !/wait/.test(name)).map((name, i) => ({ jsonrpc: '2.0', id: 100 + i, method: 'tools/call', params: { name, arguments: attempt() } }));
      const replies = serve([...start, ...calls]);
      assert.ok(replies.size >= 2 + Math.floor(calls.length / 2), 'the tools answered');
      unchanged(`a requester tool (${tools || 'full list'})`);
    }
  });

  test('every agent tool refuses to approve: a worker\'s and a lender\'s tools', { timeout: 300_000 }, async () => {
    const hosted = await pairHostedWorker(world, 'local');
    const own = await pass(world, approval, one);
    for (const [label, token] of [['hosted worker', hosted], ['lender', own]]) {
      const names = JSON.parse(await workResult(world, token, 'tools/list', {})).tools.map(tool => tool.name);
      for (const name of names) {
        const call = rpc(world, approval.work_path, token, 'tools/call', { name, arguments: attempt() }).catch(() => {});
        await Promise.race([call, new Promise(resolve => setTimeout(resolve, 3000).unref())]);
        const listed = rpc(world, approval.work_path, token, 'tools/call', { name: 'call_tool_write', arguments: { tool: 'approve', arguments: attempt(), schema_hash: 'x', idempotency_key: `k-${name}` } });
        await listed;
      }
      unchanged(`a ${label}'s tool`);
    }
  });

  test('every web address refuses to approve, on the public port and on the owner\'s socket', { timeout: 300_000 }, async () => {
    const literals = new Set(['/']);
    for (const file of sources('src')) for (const match of source(file).matchAll(/['"`](\/[A-Za-z0-9_][A-Za-z0-9_./-]{0,60})['"`]/g)) literals.add(match[1]);
    assert.ok(literals.has('/submit') && literals.has('/connect/revoke') && literals.has('/token') && literals.size > 60, `${literals.size} addresses found`);
    const operator = fs.readFileSync(path.join(world.home, '.config/dalan/operator.key'), 'utf8').trim();
    const secret = world.secret();
    const socketPath = adminSocketPath(path.join(world.home, '.local/share/dalan'));
    const token = await pass(world, approval, one);
    const send = (target, route, body, headers) => new Promise(resolve => {
      const request = http.request({ ...target, path: route, method: 'POST', timeout: 3000, headers: { 'content-type': 'application/json', connection: 'close', ...headers } }, response => {
        response.on('data', () => {}); response.on('end', () => resolve(response.statusCode)); response.on('error', () => resolve(0));
        setTimeout(() => request.destroy(), 3000).unref();
      });
      request.on('timeout', () => request.destroy()); request.on('error', () => resolve(0)); request.on('close', () => resolve(0));
      request.end(body);
    });
    let reachedOwner = 0;
    for (const literal of literals) {
      const body = JSON.stringify(attempt());
      const status = await send({ socketPath }, literal, body, { 'x-operator-key': operator });
      if (status && status !== 404 && status !== 401) reachedOwner++;
      for (const route of [literal, `/${secret}${literal}`, `/${secret}/oauth${literal}`, `/${secret}/mcp${literal}`])
        await send({ host: '127.0.0.1', port: world.port }, route, body, { authorization: `Bearer ${token}`, 'x-operator-key': operator });
    }
    assert.ok(reachedOwner > 20, `the owner's socket answered ${reachedOwner} addresses`);
    unchanged('a web address');
  });

  test('what Dalan starts does not get the line: the descriptor closes on exec', { skip: process.platform !== 'linux' && 'reads /proc' }, () => {
    assert.match(fs.readlinkSync(`/proc/${app.child.pid}/fd/3`), /^socket:/);
    const flags = parseInt(/^flags:\s*([0-7]+)/m.exec(fs.readFileSync(`/proc/${app.child.pid}/fdinfo/3`, 'utf8'))[1], 8);
    assert.ok(flags & 0o2000000, `descriptor 3 has no close-on-exec flag: ${flags.toString(8)}`);
  });
});

describe('the tools that hosted workers see', () => {
  after(cleanUp);

  test('the 18 tools are the same, byte for byte, with the line, without it and for a lender', async () => {
    const list = async (world, token) => JSON.stringify(JSON.parse(await workResult(world, token, 'tools/list', {})).tools);
    const world = await appWorld(hooks);
    let app = await world.start({ line: false });
    const hosted = await pairHostedWorker(world, 'local');
    const without = await list(world, hosted);
    assert.equal(JSON.parse(without).length, 18);
    await app.stop();
    app = await world.start();
    assert.equal(await list(world, hosted), without, 'a hosted worker, with the line');
    await app.standing();
    const one = lender();
    const approval = await app.approve(one);
    const token = await pass(world, approval, one);
    assert.equal(await list(world, token), without, 'a lender');
    assert.equal(await list(world, hosted), without, 'a hosted worker, after a lender was made');
    if (process.env.APP_APPROVAL_TOOLS_OUT) fs.writeFileSync(process.env.APP_APPROVAL_TOOLS_OUT, without);
  });
});
