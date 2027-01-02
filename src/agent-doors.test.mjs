import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { adminSocketPath, ensureAdminSocketDir } from './admin-socket.mjs';
import { openClosed } from './agent-doors.mjs';
import { consumerCandidates, resolveExplicitConsumer, sentBy } from './consumer.mjs';
import { processStart } from './wake.mjs';

const cli = resolve('bin/dalan.mjs');
const hook = resolve('integrations/harnesses/claude/listen.sh');
const uuid = '00000000-0000-7000-8000-000000000001';
const opencode = 'ses_0123456789abcdef';
const bell = { id: 'bell_1', line_cli: 'Dalan: dalan get amsg_1 $(false) "one"', line_tools: 'Dalan: dalan_result amsg_1' };
// The hook may be writing the file at this moment; an unfinished one is not there yet.
const readerPid = pipe => { try { return JSON.parse(fs.readFileSync(pipe + '.reader', 'utf8')).pid; } catch { return null; } };
const waitFor = async check => {
  for (let i = 0; i < 500; i++) {
    const value = check();
    if (value) return value;
    await delay(10);
  }
  assert.fail('Timed out waiting for ' + check);
};

async function fixture(t) {
  const home = fs.mkdtempSync(join(tmpdir(), 'doors-'));
  const dataDir = join(home, '.local/share/dalan'), config = join(home, '.config/dalan');
  const folder = join(home, 'working folder'), bin = join(home, 'commands');
  for (const dir of [dataDir, config, folder, bin]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const env = { HOME: home, DALAN_HOME: home, DALAN_NO_FOLLOW: '1', PATH: bin, DBUS_SESSION_BUS_ADDRESS: 'unix:path=' + home + '/bus',
    CODEX_HOME: join(home, 'other config'), SECRET_FOR_TEST: 'never forward', DALAN_TOOLS: 'full' };
  fs.writeFileSync(join(config, 'operator.key'), 'fixture', { mode: 0o600 });
  fs.symlinkSync(process.execPath, join(bin, 'node'));
  fs.symlinkSync(cli, join(bin, 'dalan'));
  if (process.platform === 'darwin') fs.symlinkSync('/bin/ps', join(bin, 'ps'));
  // A named ancestor with inherited stdio, and the same client's command invoked independently.
  for (const client of ['codex', 'claude', 'opencode']) fs.writeFileSync(join(bin, client), `#!${process.execPath}
    const fs = require('node:fs'), args = process.argv.slice(2), home = process.env.HOME;
    if (args[0] === 'host') {
      const p = require('node:child_process').spawn(process.execPath, [${JSON.stringify(cli)}, ...args.slice(1)], {stdio:'inherit'});
      p.on('exit', code => process.exitCode = code);
    } else if (args.includes('--help')) {
      console.log(fs.existsSync(home + '/old') ? 'generic help' : 'queue --thread --message --bg --resume run --session');
    } else if (args.includes('--version')) console.log('2.5.0');
    else fs.appendFileSync(home + '/calls', JSON.stringify({args, cwd:process.cwd(), env:process.env}) + '\\n');
  `, { mode: 0o700 });
  const socket = adminSocketPath(dataDir);
  ensureAdminSocketDir(socket);
  const f = { home, env, bin, folder, dataDir, requests: [], doors: [], wake: true, notice: null, old: false };
  const server = createServer(async (req, res) => {
    assert.equal(req.headers['x-operator-key'], 'fixture');
    let body = '';
    for await (const bytes of req) body += bytes;
    const payload = body && JSON.parse(body);
    f.requests.push({ route: req.url, payload });
    const send = value => res.end(JSON.stringify(value));
    if (req.url === '/owner-inbox/not-read?all=1') return send(f.personal ?? { count: 0 });
    if (req.url.startsWith('/owner-inbox/turn?')) {
      if (f.hold && req.url.includes('messages=1')) { f.finishTurn = () => send({ line: null }); return; }
      return send({ line: f.notice });
    }
    if (req.url === '/w2/wake/present') return send({ ok: true });
    if (req.url === '/owner-agents/seen') return send({ ok: true });
    if (f.old) { res.statusCode = 404; return send({ error: 'unknown route' }); }
    if (req.url === '/owner-agents') {
      const places = f.doors.filter(d => !d.res.destroyed && !d.res.writableEnded).map(({ payload: p }) => ({
        key: JSON.stringify([p.client, p.config, p.folder]), open: true, can_ring: p.can_ring,
      }));
      return send({ places, wake: f.wake });
    }
    assert.equal(req.url, '/owner-agents/door');
    assert.equal(req.method, 'POST');
    f.doors.push({ res, payload, send });
  });
  f.start = async () => { server.listen(socket); await once(server, 'listening'); };
  f.stop = async () => {
    if (!server.listening) return;
    const closed = once(server, 'close');
    server.closeAllConnections();
    server.close();
    await closed;
  };
  const children = new Set();
  f.spawn = (file, args, extra = {}) => {
    const child = spawn(file, args, { env: { ...env, ...extra }, cwd: folder, stdio: 'pipe' });
    children.add(child);
    const result = { out: '', err: '', child };
    child.stdout.on('data', bytes => result.out += bytes);
    child.stderr.on('data', bytes => result.err += bytes);
    result.done = once(child, 'close').then(([code, signal]) => { children.delete(child); return { code, signal, out: result.out, err: result.err }; });
    return result;
  };
  f.cli = (...args) => f.spawn(process.execPath, [cli, ...args]).done;
  f.hook = (input = {}) => {
    const run = f.spawn('/bin/sh', [hook]);
    run.child.stdin.end(JSON.stringify({ session_id: uuid, ...input }));
    return run;
  };
  f.host = (client, extra = {}, args = ['mcp', ...(client === 'claude' ? [] : ['--client', client === 'codex' ? 'codex-cli' : 'opencode'])]) =>
    f.spawn(process.execPath, [join(bin, client), 'host', ...args], {
      ...(client === 'claude' ? { CLAUDE_CODE_SESSION_ID: uuid, CLAUDE_PLUGIN_ROOT: home }
        : client === 'opencode' ? { OPENCODE_SESSION_ID: opencode } : {}), ...extra,
    });
  f.calls = () => fs.existsSync(join(home, 'calls')) ? fs.readFileSync(join(home, 'calls'), 'utf8').trim().split('\n').map(s => JSON.parse(s)) : [];
  t.after(async () => {
    for (const child of children) {
      child.stdin.end();
      if (child.spawnfile === '/bin/sh') child.kill('SIGKILL');
    }
    await f.stop();
    await Promise.all([...children].map(child => once(child, 'close')));
    fs.rmSync(home, { recursive: true, force: true });
  });
  await f.start();
  return f;
}

async function callback(host, meta = { sessionId: uuid, threadId: uuid }) {
  const index = host.out.split('\n').length - 1;
  host.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: index + 1, method: 'tools/call', params: {
    name: 'dalan_wait', arguments: { request_id: 'req_pending', call_me_back: true }, _meta: meta,
  } }) + '\n');
  await waitFor(() => host.out.split('\n').length > index + 1 || host.err);
  assert.equal(host.err, '');
  return JSON.parse(host.out.split('\n')[index]).result;
}

test('Codex registers only the main session, reconnects, queues supplied lines and stops on EOF', async t => {
  const f = await fixture(t), host = f.host('codex');
  assert.equal((await callback(host, { sessionId: uuid, threadId: 'helper' })).isError, true);
  assert.equal(f.doors.length, 0);
  const result = await callback(host);
  assert.match(result.content[0].text, /session has a door/);
  f.notice = 'Dalan: one waiting';
  for (let i = 0; i < 2; i++) {
    assert.equal((await callback(host)).content.at(-1).text, f.notice);
    const route = f.requests.at(-1).route;
    assert.ok(route.startsWith('/owner-inbox/turn?'));
    assert.equal(new URLSearchParams(route.split('?')[1]).get('consumer'), 'session:codex:' + uuid);
  }
  f.notice = null;
  const first = f.doors[0].payload;
  assert.equal(first.process.pid, host.child.pid);
  assert.equal(first.process.start, processStart(host.child.pid));
  assert.equal(first.address, 'session:codex:' + uuid);
  assert.equal(first.version, 1);
  assert.equal(first.config, f.env.CODEX_HOME);
  assert.equal(first.folder, f.folder);
  assert.equal(first.environment.SECRET_FOR_TEST, undefined);
  const other = f.host('codex');
  assert.equal((await callback(other)).isError, true);
  other.child.stdin.end();
  await other.done;
  assert.equal(f.doors.length, 1);
  await f.stop();
  await f.start();
  const second = await waitFor(() => f.doors[1]);
  assert.deepEqual(second.payload, first);
  second.send({ bell });
  await waitFor(() => f.doors[2]);
  assert.deepEqual(f.calls()[0].args, ['queue', '--thread', uuid, '--message', bell.line_cli]);
  f.doors[2].send({ bell: { ...bell, id: 'bell_2' } });
  await waitFor(() => f.doors[3]);
  assert.equal(f.calls().length, 2);
  assert.equal(f.requests.some(r => r.route === '/owner-states'), false);
  f.wake = false;
  assert.match((await callback(host)).content[0].text, /door, but waking is off/);
  host.child.stdin.end();
  assert.equal((await host.done).code, 0);
  await waitFor(() => f.doors[3].res.destroyed);
});

test('no callback promise with an old bridge, disabled worker or T3 session', async t => {
  const f = await fixture(t);
  f.old = true;
  const host = f.host('codex');
  assert.match((await callback(host)).content[0].text, /without call_me_back/);
  host.child.stdin.end();
  await host.done;
  f.old = false;
  for (const env of [{ T3CODE_THREAD_ID: 'thread-id' }, { DALAN_WORKER_RUN: 'worker' }, { CODEX_HOME: 'relative' }]) {
    const run = f.host('codex', env);
    assert.equal((await callback(run)).isError, true);
    run.child.stdin.end();
    await run.done;
  }
  assert.equal(f.doors.length, 0);
  assert.deepEqual(f.calls(), []);
});

test('OpenCode is a reader and gets a bell while working or at rest without a second session', async t => {
  const f = await fixture(t), host = f.host('opencode');
  const env = { OPENCODE_SESSION_ID: opencode }, address = 'session:opencode:' + opencode;
  assert.equal(sentBy(env).session, address);
  assert.deepEqual(consumerCandidates({ env }), [address]);
  assert.equal(resolveExplicitConsumer('session:opencode:current', env), address);
  assert.equal(sentBy({ OPENCODE_SESSION_ID: 'invalid' }).session, null);
  for (let i = 0; i < 2; i++) {
    const door = await waitFor(() => f.doors[i]);
    assert.equal(door.payload.address, address);
    assert.equal(door.payload.can_ring, true);
    if (i) {
      f.hold = true;
      host.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
      await waitFor(() => f.finishTurn);
    }
    door.send({ bell: { ...bell, id: 'bell_' + i } });
    await waitFor(() => f.calls().length > i);
    assert.deepEqual(f.calls()[i].args, ['run', '--session', opencode, bell.line_cli]);
    if (i) { assert.equal(host.out, ''); f.finishTurn(); await waitFor(() => host.out); }
  }
  host.child.stdin.end();
  await host.done;
});

for (const client of ['claude', 'codex', 'opencode']) test(client + ' closed: require the original process to be gone and the client to support the command', async t => {
  const f = await fixture(t);
  const id = client === 'opencode' ? opencode : uuid;
  const place = { client, folder: f.folder, config: client === 'claude' ? join(f.home, '.claude') : client === 'codex' ? f.env.CODEX_HOME : join(f.home, '.config/opencode') };
  const args = { address: 'session:' + client + ':' + id, place, environment: f.env, line: bell.line_cli };
  assert.deepEqual(await openClosed(args), { accepted: false, reason: 'process_unknown' });
  const host = f.spawn(process.execPath, ['-e', 'process.stdin.resume()']);
  args.process = { pid: host.child.pid, start: processStart(host.child.pid) };
  assert.equal((await openClosed(args)).reason, 'client_running');
  host.child.stdin.end();
  await host.done;
  assert.equal((await openClosed({ ...args, still: () => false })).reason, 'switched_off'); // the person said no during the look
  assert.equal(f.calls().length, 0);
  assert.deepEqual(await openClosed(args), { accepted: true });
  const sent = await waitFor(() => f.calls()[0]);
  assert.deepEqual(sent.args, client === 'claude' ? ['--bg', '--resume', id, bell.line_cli]
    : client === 'codex' ? ['queue', '--thread', id, '--message', bell.line_cli] : ['run', '--session', id, bell.line_cli]);
  assert.equal(sent.cwd, f.folder);
  assert.equal(sent.env.HOME, f.home);
  assert.equal(sent.env.SECRET_FOR_TEST, undefined);
  assert.equal(sent.env.DBUS_SESSION_BUS_ADDRESS, f.env.DBUS_SESSION_BUS_ADDRESS);
  assert.equal((await openClosed({ ...args, address: 'session:' + client + ':--invalid' })).accepted, false);
  fs.writeFileSync(join(f.home, 'old'), '');
  assert.equal((await openClosed(args)).reason, 'client_too_old');
  fs.unlinkSync(join(f.bin, client));
  assert.equal((await openClosed(args)).reason, 'client_missing');
  assert.equal(f.calls().length, 1);
});

test('listen prints the unread list, marks nothing read, and exits 3 on timeout', async t => {
  const f = await fixture(t);
  assert.match((await f.cli('listen', '--help')).out, /one hour/);
  assert.equal((await f.cli('listen', '--timeout', '-1')).code, 1);
  assert.equal((await f.cli('listen', '--timeout', '1', '--unknown')).code, 1);
  f.notice = bell.line_cli;
  const result = await f.cli('listen', '--json');
  assert.equal(result.code, 0, result.err);
  assert.deepEqual(JSON.parse(result.out), { notice: bell.line_cli });
  assert.equal((await f.cli('listen')).out.trim(), bell.line_cli);
  f.notice = null;
  f.personal = { count: 1, items: [{ request_id: 'req_owner', question_id: 'question' }] };
  assert.match((await f.cli('listen')).out, /req_owner.*question/);
  f.personal = null;
  const empty = await f.cli('listen', '--timeout=1', '--json');
  assert.equal(empty.code, 3);
  assert.deepEqual(JSON.parse(empty.out), { notice: null });
  const listening = f.host('opencode', {}, ['listen', '--timeout', '5']);
  (await waitFor(() => f.doors[0])).send({ bell });
  const incoming = await listening.done;
  assert.equal(incoming.code, 0);
  assert.equal(incoming.out.trim(), bell.line_cli);
  assert.equal(f.requests.some(r => r.route.includes('handed')), false);
});

test('Claude hook stays private and unique, can die before or after a bell, and rearms on Stop', async t => {
  const f = await fixture(t);
  const pipe = join(f.dataDir, 'agent-doors', uuid + '.fifo');
  f.wake = false;
  assert.equal((await f.hook().done).code, 0);
  assert.equal(fs.existsSync(pipe), false);
  f.wake = true;
  assert.equal((await f.hook({ agent_id: 'helper' }).done).code, 0);
  assert.equal(fs.existsSync(pipe), false);
  const waiting = f.hook();
  await waitFor(() => fs.existsSync(pipe + '.reader'));
  assert.equal(fs.statSync(pipe).mode & 0o777, 0o600);
  assert.equal(fs.statSync(join(f.dataDir, 'agent-doors')).mode & 0o777, 0o700);
  assert.equal((await f.hook().done).code, 0);
  waiting.child.kill('SIGKILL');
  await waiting.done;
  assert.throws(() => fs.openSync(pipe, fs.constants.O_NONBLOCK | fs.constants.O_WRONLY), { code: 'ENXIO' });
  const active = f.hook();
  await waitFor(() => readerPid(pipe) === active.child.pid);
  const host = f.host('claude');
  const door = await waitFor(() => f.doors[0]);
  assert.equal(door.payload.can_ring, true);
  active.child.kill('SIGSTOP');
  f.notice = bell.line_cli;
  door.send({ bell });
  await waitFor(() => f.doors[1]);
  active.child.kill('SIGKILL');
  await active.done;
  const prompt = f.spawn(process.execPath, [resolve('integrations/harnesses/claude/user-prompt-present.mjs')]);
  prompt.child.stdin.end(JSON.stringify({ session_id: uuid }));
  const next = await prompt.done;
  assert.equal(JSON.parse(next.out).hookSpecificOutput.additionalContext, bell.line_cli);
  assert.equal(f.requests.find(r => r.route === '/owner-agents/seen').payload.typed, true);
  assert.equal(f.doors[1].payload.can_ring, false, 'the killed reader cannot take a second bell');
  const again = f.hook();
  await waitFor(() => readerPid(pipe) === again.child.pid);
  const renewed = await waitFor(() => f.doors.find(d => !d.res.destroyed && !d.res.writableEnded && d.payload.can_ring));
  renewed.send({ bell: { ...bell, id: 'bell_2' } });
  await waitFor(() => again.child.exitCode !== null);
  const wake = await again.done;
  assert.equal(wake.code, 2);
  assert.equal(wake.err.trim(), bell.line_cli);
  assert.equal(f.requests.some(r => r.route.includes('handed')), false);
  const quiet = f.hook();
  await waitFor(() => f.doors.some(d => !d.res.destroyed && !d.res.writableEnded && d.payload.can_ring));
  f.wake = false;
  assert.equal((await f.hook().done).code, 0);
  assert.equal((await quiet.done).code, 0);
  host.child.stdin.end();
  await host.done;
});

test('a killed hook leaves no claim before opening, after reading or just before exit', async t => {
  const f = await fixture(t), host = f.host('claude');
  await waitFor(() => f.doors[0]);
  const script = fs.readFileSync(hook, 'utf8');
  const paused = join(f.home, 'paused');
  for (const before of ['pipe=$(', 'exec 3<', '  printf ', '  exit 2']) {
    // Stop the actual hook at a precise boundary without adding test switches to the installed script.
    const cut = join(f.home, 'cut.sh');
    assert.ok(script.includes(before));
    fs.writeFileSync(cut, script.replace(before, () => ': > "$HOME/paused"\nkill -STOP "$$"\n' + before));
    const run = f.spawn('/bin/sh', [cut]);
    run.child.stdin.end(JSON.stringify({ session_id: uuid }));
    if (before.startsWith('  ')) {
      const door = await waitFor(() => f.doors.find(d => !d.res.destroyed && !d.res.writableEnded && d.payload.can_ring));
      f.notice = bell.line_cli;
      door.send({ bell: { ...bell, id: 'bell_' + f.doors.length } });
    }
    await waitFor(() => fs.existsSync(paused) || run.child.exitCode !== null);
    assert.equal(run.child.exitCode, null, before + ': ' + run.err);
    run.child.kill('SIGKILL');
    await run.done;
    fs.unlinkSync(paused);
    if (f.notice) assert.equal((await f.cli('listen')).out.trim(), bell.line_cli);
  }
  assert.equal(f.requests.some(r => r.route.includes('handed')), false);
  host.child.stdin.end();
  await host.done;
});

test('an open client that cannot queue a turn never advertises a working door', async t => {
  const f = await fixture(t);
  fs.writeFileSync(join(f.home, 'old'), '');
  const codex = f.host('codex');
  assert.match((await callback(codex)).content[0].text, /without call_me_back/);
  assert.equal((await waitFor(() => f.doors[0])).payload.can_ring, false);
  codex.child.stdin.end();
  await codex.done;
  if (process.platform === 'darwin') fs.symlinkSync('/bin/ps', join(f.folder, 'ps'));
  const other = f.host('opencode', { PATH: f.folder });
  const door = await waitFor(() => f.doors[1]);
  assert.equal(door.payload.can_ring, false);
  door.send({ bell });
  await waitFor(() => f.doors[2]);
  assert.deepEqual(f.calls(), []);
  other.child.stdin.end();
  await other.done;
});
