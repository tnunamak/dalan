// `dalan try`: the one-command first job. These tests run the real CLI, a real bridge process and the real OAuth flow.
// The "own worker" is a second stand-in client that uses the same demo-worker module. Nothing here touches the real HOME.
import { trustWorker } from './lib/trust-worker.mjs';
import { randomBytes, randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { beginPairing, openSession, workJob } from '../src/demo-worker.mjs';
import { checkPublicIdentity, verifyPublicReady } from '../src/try-exposure.mjs';
import { connectAgent, finishedNotice, installedAgent, lastLines, nextSteps, reviewFinishedJob, sendingAgent, describeAttempt, describeTryError, parsePending, parseTryArgs, runTry, tryInternals } from '../src/try.mjs';
import { defaultPath } from '../src/paths.mjs';
import { WORKER_INSTRUCTIONS } from '../src/worker-instructions.mjs';
import { every, until } from '../src/test-support/until.mjs';
import { dalanBin, fakeAgents, liveTry, realHome, runCwd, scrub, sleepMs, tmp, tryUrl } from '../src/test-support/try-world.mjs';

const repo = path.resolve(import.meta.dirname, '..');
test('startup and watcher share bounded public identity metadata validation', async () => {
  const origin = 'https://fixture.invalid', secret = 'fixture';
  const resource = `${origin}/${secret}/mcp`;
  const pr = `${origin}/.well-known/oauth-protected-resource/${secret}/mcp`;
  const as = `${origin}/.well-known/oauth-authorization-server`;
  const makeFetch = (oversized, ownerCalls) => async url => {
    if (url === pr) return Response.json({ resource, authorization_servers: [origin], ...(oversized ? { padding: 'x'.repeat(65_536) } : {}) });
    if (url === as) return Response.json({ issuer: origin, authorization_endpoint: `${origin}/auth`,
      token_endpoint: `${origin}/token`, registration_endpoint: `${origin}/register` });
    if (url === resource) return new Response(null, { status: 401, headers: { 'www-authenticate': 'Bearer' } });
    assert.ok(url.startsWith(origin));
    ownerCalls.push(url.slice(origin.length));
    return new Response(null, { status: 404 });
  };
  const ownerCalls = [];
  // A stepped clock: each wait between checks advances it, so the startup deadline passes after a few checks and no real time is spent.
  const preflight = fetchImpl => { let at = 0; return verifyPublicReady({ origin, secret, fetchImpl, timeoutMs: 5000, clock: { now: () => at, sleep: async ms => { at += ms; } } }); };
  const check = fetchImpl => checkPublicIdentity({ origin, secret, fetchImpl });
  const oversized = makeFetch(true, ownerCalls);
  const refused = await check(oversized);
  assert.equal(refused.detail, 'protected-resource metadata returned an oversized identity document');
  assert.deepEqual(await preflight(oversized), { ready: false, last: refused.detail });
  assert.deepEqual(ownerCalls, []);
  const normal = makeFetch(false, ownerCalls);
  const healthy = await check(normal);
  assert.equal(healthy.kind, 'ready');
  assert.deepEqual(ownerCalls, []);
  assert.deepEqual(await preflight(normal), { ready: true, identity: healthy.identity });
  assert.deepEqual(ownerCalls, ['/admin', '/connect/pending', '/connect/list']);
});

test('failed leftover cleanup does not start another trial', async () => {
  const parent=fs.mkdtempSync(path.join(os.homedir(),'.trial-cleanup-test-'));
  const home=path.join(parent,'trial');
  // A previous trial's own files: the marker, plus a real log and configuration file.
  fs.mkdirSync(home,{recursive:true});
  fs.writeFileSync(path.join(home,'.dalan-trial'),'created by `dalan try`\n');
  const log=path.join(home,'server.log');
  const logText='previous trial log\n';
  fs.writeFileSync(log,logText);
  const configDir=defaultPath(home,'.config/dot-bridge');
  fs.mkdirSync(configDir,{recursive:true});
  const config=path.join(configDir,'workers.json');
  const configText='{"workers":{}}\n';
  fs.writeFileSync(config,configText);
  const input=new PassThrough(),out=new PassThrough();
  input.end();out.resume();
  const remove=fs.rmSync, exitCode=process.exitCode;
  let starts=0, demoRemovals=0;
  fs.rmSync=(target,options)=>{
    if(target===path.join(home,'demo')) { demoRemovals++; throw new Error('synthetic leftover cleanup failure'); }
    return remove(target,options);
  };
  try {
    let refusal;
    try {
      await runTry({argv:['--home',home],input,out,pickPort:async()=>9876,
        spawnServer(){starts++;throw new Error('unexpected fixture start');}});
      assert.fail('try should have refused');
    } catch (error) { refusal=error; }
    assert.match(refusal.message,/Previous trial cleanup failed/);
    assert.equal(starts,0);
    // The retry command sits alone on its own line, and pasted as printed it names this home exactly.
    const [retry, ...others] = commandLines(refusal.message);
    assert.ok(retry, 'the retry line is present');
    assert.equal(others.length, 0, `one command, on its own line: ${refusal.message}`);
    assert.deepEqual(argvOf(retry), ['node', path.resolve(dalanBin), 'try', '--home', home], 'the retry command, as the shell reads it');
    // The refusal leaves the previous trial's files intact and creates no new demo state.
    assert.equal(fs.readFileSync(log,'utf8'),logText,'the previous log is left intact');
    assert.equal(fs.readFileSync(config,'utf8'),configText,'the previous configuration is left intact');
    assert.deepEqual(fs.readdirSync(home).sort(),['.config','.dalan-trial','server.log','trial-owner.sqlite']);
    assert.ok(!fs.existsSync(path.join(home,'demo')));
    assert.ok(!fs.existsSync(path.join(home,'resource-url')));
    assert.deepEqual(fs.readdirSync(home).filter(name=>/^req_[0-9a-f-]+\.json$/.test(name)),[]);
    assert.equal(demoRemovals,1,'closing cleanup does not retry the failed startup cleanup');
  } finally { fs.rmSync=remove;process.exitCode=exitCode;remove(parent,{recursive:true,force:true}); }
});
for (const stalledStage of ['identity', 'owner routes']) {
  test(`public startup deadline bounds stalled ${stalledStage} probes`, async () => {
    const origin = 'https://fixture.invalid', secret = 'fixture';
    const resource = `${origin}/${secret}/mcp`;
    const guard = new AbortController();
    const timer = setTimeout(() => guard.abort(new Error('fixture guard: readiness overran its deadline')), 300);
    let stalledSignal;
    const fetchImpl = async (url, { signal }) => {
      const pathname = new URL(url).pathname;
      if (stalledStage === 'identity' || pathname === '/admin') {
        stalledSignal = signal;
        // The fallback guard makes a regression fail without waiting for the probe's original timeout.
        return new Promise((_, reject) => guard.signal.addEventListener('abort', () => reject(guard.signal.reason), { once: true }));
      }
      if (pathname.startsWith('/.well-known/oauth-protected-resource/')) return Response.json({ resource, authorization_servers: [origin] });
      if (pathname === '/.well-known/oauth-authorization-server') {
        return Response.json({ issuer: origin, authorization_endpoint: `${origin}/auth`,
          token_endpoint: `${origin}/token`, registration_endpoint: `${origin}/register` });
      }
      assert.equal(url, resource);
      return new Response(null, { status: 401, headers: { 'www-authenticate': 'Bearer' } });
    };
    try {
      const result = await verifyPublicReady({ origin, secret, fetchImpl, timeoutMs: 50, signal: guard.signal });
      assert.equal(result.ready, false);
      assert.equal(stalledSignal?.aborted, true, 'startup timeout cancels the active request');
    } finally { clearTimeout(timer); }
  });
}

test('public startup sleep uses only the remaining budget and starts no probe after expiry', async () => {
  let now = 0, probes = 0;
  const sleeps = [];
  const clock = { now: () => now, sleep: async ms => { sleeps.push(ms); now += ms; } };
  const result = await verifyPublicReady({
    origin: 'https://fixture.invalid', secret: 'fixture', clock, timeoutMs: 1000,
    fetchImpl: async () => { probes++; return new Response(null, { status: 503 }); },
  });
  assert.equal(result.ready, false);
  assert.match(result.last, /HTTP 503/);
  assert.deepEqual(sleeps, [1000]);
  assert.equal(probes, 1);
});

test('interactive public mode rejects local callbacks before hosted setup', async () => {
  let chooseCalls = 0, hostedCalls = 0;
  const input = new PassThrough();
  const out = new PassThrough();
  input.end('public\n');
  await assert.rejects(runTry({
    argv: ['--callback', 'http://localhost/callback'], input, out,
    hosted: {
      interactive: true,
      chooseMode: async () => { chooseCalls++; return { mode: 'public' }; },
      runHosted: async () => { hostedCalls++; throw new Error('fixture hosted runner must not run'); },
    },
  }), { message: "--callback is for a local client; a public trial uses the MCP client's own callback" });
  assert.equal(chooseCalls, 1);
  assert.equal(hostedCalls, 0);
});
test('finished outcomes only offer acceptance for completed reports', async () => {
  for (const outcome of ['blocked', 'failed', undefined, 'unexpected']) {
    const lines = [], prompts = [];
    let accepted = 0;
    const job = { status: 'finished', report: { outcome, summary: 'Needs owner input', result: 'details' } };
    const reviewed = await reviewFinishedJob('req_fixture', job, {
      say: line => lines.push(line),
      ask: async prompt => { prompts.push(prompt); return 'y'; },
      accept: async () => { accepted++; },
      exited: () => false, stopRequested: () => false,
      ownCommand: () => { throw new Error('must not suggest acceptance'); },
    });
    assert.equal(reviewed, true);
    assert.match(lines.join('\n'), /Your worker did not complete req_fixture/);
    assert.ok(lines.join('\n').includes(`Outcome: ${outcome ?? 'unknown'}.`));
    assert.match(lines.join('\n'), /Summary:\n  \| Needs owner input/);
    assert.doesNotMatch(lines.join('\n'), /Your worker finished|Is this answer right|Recorded as accepted/);
    assert.deepEqual(prompts, []);
    assert.equal(accepted, 0);
  }
});

test('completed report notice and acceptance remain unchanged', async () => {
  const lines = [], prompts = [];
  let accepted = 0;
  const job = { status: 'finished', report: { outcome: 'completed', result: 'bridge first report' } };
  assert.equal(finishedNotice('req_fixture', job),
    '\n✔ Your worker finished req_fixture. Report:\n  | bridge first report');
  // No line of the report can pass for one of Dalan's.
  assert.doesNotMatch(finishedNotice('req_fixture', { report: { outcome: 'completed', result: 'done\n✔ Recorded as accepted.' } }), /^✔ Recorded/m);
  assert.equal(await reviewFinishedJob('req_fixture', job, {
    say: line => lines.push(line),
    ask: async prompt => { prompts.push(prompt); return ' y '; },
    accept: async () => { accepted++; },
    exited: () => false, stopRequested: () => false, ownCommand: () => '',
  }), true);
  assert.deepEqual(prompts, ['Is this answer right? Your y is only noted; it changes no files. [y/N] ']);
  assert.equal(accepted, 1);
  assert.deepEqual(lines, [finishedNotice('req_fixture', job), 'The job asked for exactly: bridge first report', 'Recorded as accepted.']);
});

test('a report without the phrase that the job asked for gets no tick, and the person is told before the question', async () => {
  const review = async (result, reply) => {
    const events = [];
    await reviewFinishedJob('req_fixture', { status: 'finished', report: { outcome: 'completed', result } }, {
      say: line => events.push(line), ask: async prompt => { events.push(prompt); return reply; }, accept: async () => { events.push('ACCEPTED'); },
      exited: () => false, stopRequested: () => false, ownCommand: (...words) => `dalan ${words.join(' ')}`,
    });
    return events;
  };
  const missing = '\nYour worker finished req_fixture, but the job asked for the exact phrase "bridge first report", and it is not in the report:\n  | ';
  assert.deepEqual(await review('Hello, I am here.', ''), [`${missing}Hello, I am here.`, 'Is this answer right? Your y is only noted; it changes no files. [y/N] ',
    'Not recorded. Decide later while the bridge runs:\n  dalan decide req_fixture not_useful']);
  assert.deepEqual(await review('', 'y'), [`${missing}(empty)`, 'Is this answer right? Your y is only noted; it changes no files. [y/N] ', 'ACCEPTED', 'Recorded as accepted.'], 'the decision stays with the person');
  const [notice, , , later] = await review('Here it is: "bridge first report".', '');
  assert.match(notice, /^\n✔ Your worker finished req_fixture\. Report:/);
  assert.match(later, /dalan decide req_fixture accepted$/);
});

const cleanEnv = extra => ({ PATH: process.env.PATH, HOME: realHome, NODE_OPTIONS: '--disable-warning=ExperimentalWarning', ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}), ...extra });
function startTry(args, { cwd = runCwd, env = {} } = {}) {
  const child = spawn(process.execPath, [dalanBin, 'try', ...args], { env: cleanEnv(env), cwd, stdio: ['pipe', 'pipe', 'pipe'] });
  const run = { child, stdout: '', stderr: '', exit: new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal }))) };
  child.stdout.on('data', chunk => { run.stdout += chunk; });
  child.stderr.on('data', chunk => { run.stderr += chunk; });
  run.until = async (pattern, ms = 30_000) => {
    const deadline = Date.now() + ms;
    while (!pattern.test(run.stdout)) {
      if (Date.now() > deadline || child.exitCode !== null) throw new Error(`never saw ${pattern}\nstdout:\n${scrub(run.stdout)}\nstderr:\n${scrub(run.stderr)}`);
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    return run.stdout.match(pattern);
  };
  run.stop = async () => { child.kill('SIGINT'); return run.exit; };
  // Resolves with the exit, or fails if the command is still running after `ms`: used to prove it stops by itself.
  run.exitsWithin = async (ms, why) => {
    let timer;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`still running after ${ms} ms: ${why}\nstdout:\n${scrub(run.stdout)}`));
      }, ms);
    });
    try {
      return await Promise.race([run.exit, deadline]);
    } finally {
      clearTimeout(timer);
    }
  };
  return run;
}

// Let the trial's allocator retry bind races; return the port it actually started.
async function startAutoTry(home, options) {
  const run = startTry(['--home', home], options);
  try {
    const match = await run.until(/Dalan is running at http:\/\/127\.0\.0\.1:(\d+), for this computer only\./, 90_000);
    run.home = home;
    return { run, port: Number(match[1]) };
  } catch (error) {
    await run.stop();
    throw error;
  }
}

const portClosed = port => new Promise(resolve => {
  const socket = net.connect(port, '127.0.0.1');
  socket.once('connect', () => { socket.destroy(); resolve(false); });
  socket.once('error', () => resolve(true));
});

// A stopped TCP port may already belong to another suite. This socket belongs
// only to the trial home, so its closure identifies the bridge being tested.
const bridgeClosed = home => new Promise((resolve, reject) => {
  const socket = net.connect({path:defaultPath(home, '.local/share/dot-bridge', 'admin.sock')});
  socket.once('connect', () => { socket.destroy(); resolve(false); });
  socket.once('error', error => {
    if (['ENOENT','ECONNREFUSED'].includes(error.code)) resolve(true);
    else reject(error);
  });
});

// One held connection that closes does not prove that the listener is gone: both end with the bridge's process, and while that
// process ends, a new connection can still be accepted. Ask again until the listener refuses; a bridge that never ends fails here.
const untilBridgeClosed = home => {
  let closed = false, asking = false, failed = null;
  return until(() => {
    if (failed) throw failed;
    if (!closed && !asking) {
      asking = true;
      bridgeClosed(home).then(value => { closed = value; }, error => { failed = error; }).finally(() => { asking = false; });
    }
    return closed;
  }, every(50), { timeoutMs: 60_000, label: 'the bridge to end: nothing may serve this home after `try` was killed' });
};

const listenOn = port => new Promise((resolve, reject) => {
  const server = net.createServer();
  server.once('error', reject);
  server.listen(port, '127.0.0.1', () => resolve(server));
});

// The words of a printed shell command exactly as a shell reads them: quotes removed, a trailing period kept as part of a word.
const argvOf = line => {
  const read = spawnSync('sh', ['-c', `printf '%s\\0' ${line}`], { encoding: 'utf8' });
  assert.equal(read.status, 0, `not a valid shell command: ${line}\n${read.stderr}`);
  return read.stdout.split('\0').slice(0, -1);
};
// Printed commands sit alone on a line, indented by two spaces, with nothing after them.
const commandLines = text => text.split('\n').flatMap(line => /^  ((?:DALAN_HOME=|node |cat |dalan |claude |export )\S.*)$/.exec(line)?.[1] ?? []);
const withoutNodeSqliteWarning = text => text.replace(/^\(node:\d+\) ExperimentalWarning: SQLite is an experimental feature and might change at any time\n\(Use `node --trace-warnings \.\.\.` to show where the warning was created\)\n/, '');
// A command is only ever printed as a whole indented line. In prose it would be pasted with its punctuation or its backticks,
// and a bare `dalan` needs the PATH. This looks for the shapes that break that.
const assertNoLooseCommands = text => {
  for (const line of text.split('\n')) {
    if (/^  (DALAN_HOME=|node |cat |export )\S/.test(line) || /^dalan: usage:|^usage:/.test(line)) continue;
    assert.doesNotMatch(line, /`[^`]*\b(dalan|node|export|cat) [^`]*`|(^|[\s(:])(dalan (try|worker|decide|connect|status|init|submit)\b|export DALAN_HOME)/, `a command inside prose: ${line}`);
  }
};
// The pid of the bridge server that `try` started on `port`, found from /proc (Linux only).
function bridgePid(port) {
  for (const name of fs.readdirSync('/proc').filter(entry => /^\d+$/.test(entry))) {
    try {
      if (!fs.readFileSync(`/proc/${name}/cmdline`, 'utf8').split('\0')[1]?.endsWith('src/server.mjs')) continue;
      if (fs.readFileSync(`/proc/${name}/environ`, 'utf8').split('\0').includes(`DALAN_PORT=${port}`)) return Number(name);
    } catch { /* the process ended, or is not ours */ }
  }
  return null;
}

const attempt = extra => ({ code: 'ABCD-1234', client_id: 'cid', client_name: 'app', redirect_uri: 'http://127.0.0.1/cb', scopes: ['a', 'b'], ...extra });

test('the trial names the agent that is on the PATH, opencode first as the README does, and never starts it', () => {
  const found = programs => { const dir = fakeAgents(`agents-${randomUUID()}`, programs), agent = installedAgent({ PATH: dir }); assert.equal(fs.existsSync(path.join(dir, 'started')), false); return agent?.run ?? null; };
  assert.equal(found(['claude', 'opencode']), 'opencode run --standalone --auto');
  assert.equal(found(['claude']), 'claude -p --allowedTools Bash --permission-mode acceptEdits');
  // The one who sends the jobs is another question: there the README has Claude Code first.
  const sends = programs => sendingAgent({ PATH: fakeAgents(`agents-${randomUUID()}`, programs) })?.program ?? null;
  assert.deepEqual([sends(['claude', 'opencode']), sends(['claude']), sends(['opencode']), sends(['codex']), sends(['codex', 'opencode']), sends([])], ['claude', 'claude', 'opencode', 'codex', 'codex', null]);
  assert.equal(found(['codex']), null, 'no printed line lets Codex do the jobs of a trial');
  assert.equal(found(['opencode']), 'opencode run --standalone --auto');
  assert.equal(installedAgent({ PATH: fakeAgents('agents-older', ['opencode']) }).older.run, 'opencode run --auto', 'opencode 1 does not know --standalone');
  assert.equal(found([]), null);
  // A folder and a file that cannot run are no programs, and npx's own folders are not on the person's PATH.
  const dir = path.join(tmp, 'not-agents'), own = path.join(tmp, 'project', 'node_modules', '.bin');
  fs.mkdirSync(path.join(dir, 'claude'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'opencode'), '', { mode: 0o644 });
  fs.mkdirSync(own, { recursive: true });
  fs.writeFileSync(path.join(own, 'claude'), '', { mode: 0o755 });
  assert.equal(installedAgent({ PATH: [dir, own].join(path.delimiter) }), null);
  assert.equal(installedAgent({}), null);
});

test('the agent that a person works in is connected with the command for that agent and that way of running Dalan', () => {
  const ownCommand = (...words) => `DALAN_HOME='/h' dalan ${words.join(' ')}`;
  const line = (program, cli) => connectAgent({ agent: program && { program }, home: "/it's", cli, ownCommand }).split('\n')[1];
  assert.deepEqual(argvOf(line('claude', 'npx @tnunamak/dalan')), ['claude', 'mcp', 'add', 'dalan', '--env', "DALAN_HOME=/it's", '--', 'npx', '-y', '@tnunamak/dalan', 'mcp']);
  assert.deepEqual(argvOf(line(null, 'dalan')).slice(-3), ['--', 'dalan', 'mcp']);
  assert.equal(line('opencode', 'dalan'), "  DALAN_HOME='/h' dalan setup --client opencode --write");
  assert.equal(line('codex', 'dalan'), "  DALAN_HOME='/h' dalan setup --client codex-cli");
  // At the end each one is told how to take out its own entry, and only Claude Code keeps an entry for one folder.
  assert.deepEqual(['claude', 'codex', 'opencode'].map(program => /claude mcp remove|codex mcp remove|opencode\.json/.exec(tryInternals.removeFrom({ program }))[0]), ['claude mcp remove', 'codex mcp remove', 'opencode.json']);
  const steps = program => nextSteps({ agent: { program }, home: '/h', cli: 'dalan', ownCommand, example: runCwd });
  assert.match(steps('claude'), /exists already[\s\S]*one folder only[\s\S]*run the line of step 2 there too/);
  for (const program of ['codex', 'opencode']) assert.doesNotMatch(steps(program), /claude|Claude Code/);
});

test('a start that fails names the error, also when the crash ends in details', () => {
  const end = ["  code: 'EPERM',", "  syscall: 'listen',", '  port: -1', '}', 'Node.js v24.24.0'];
  assert.equal(lastLines(['Error: listen EPERM: operation not permitted', '    at Server.listen', ...end].join('\n')), ['Error: listen EPERM: operation not permitted', ...end].join('\n'));
  assert.equal(lastLines('one\nError: two'), 'one\nError: two', 'said once');
});

test('option parsing is strict', () => {
  assert.deepEqual(parseTryArgs([]), { home: null, port: null, callbacks: [] });
  assert.deepEqual(parseTryArgs(['--local', '--verbose']), { home: null, port: null, callbacks: [], mode: 'local', verbose: true });
  assert.deepEqual(parseTryArgs(['--home', '/x', '--port', '9000', '--callback', 'a', '--callback', 'b']), { home: '/x', port: 9000, callbacks: ['a', 'b'] });
  for (const bad of [['--port'], ['--port', 'x'], ['--port', '70000'], ['--home', '--port'], ['stray'], ['--unknown', '1']]) assert.throws(() => parseTryArgs(bad), /usage|port/, JSON.stringify(bad));
});

// A new trial command is printed whole: a new home that does not exist yet, and a port that is free now.
async function assertNewHomeCommand(argv, cli, { port } = {}) {
  assert.deepEqual(argv.slice(0, 3), ['node', cli, 'try'], JSON.stringify(argv));
  assert.equal(argv[3], '--home');
  assert.ok(path.isAbsolute(argv[4]) && !fs.existsSync(argv[4]), `a new home that does not exist yet: ${argv[4]}`);
  assert.ok(Buffer.byteLength(path.join(argv[4], '.local/share/dot-bridge/admin.sock')) <= (process.platform === 'darwin' ? 103 : 107), 'home fits the Unix socket path limit');
  assert.equal(argv[5], '--port');
  assert.match(argv[6], /^\d+$/);
  assert.equal(argv.length, 7);
  if (port) assert.equal(argv[6], String(port));
  assert.ok(await portClosed(Number(argv[6])), 'the port in the command is free');
}

test('try errors distinguish pre-start guidance from post-start log recovery, and every command can be pasted', async () => {
  const cli = path.resolve(dalanBin);
  const invalid = spawnSync(process.execPath, [dalanBin, 'try', '--port', 'bad'], { env: cleanEnv({}), cwd: runCwd, encoding: 'utf8' });
  assert.equal(invalid.status, 1);
  const errorText=withoutNodeSqliteWarning(invalid.stderr);
  assert.match(errorText, /^dalan: --port requires a number from 1 to 65535\nThe server has not started; no server log was created for this attempt\.\n/);
  assert.match(errorText, /Fix the problem above, then run the command again\. Or start a trial in a new home:\n  node /);
  assert.doesNotMatch(errorText, /NEW_DIR|NEW_PORT|Full log:|Try another port: dalan try --port/);
  const [preStart, ...none] = commandLines(errorText);
  assert.equal(none.length, 0, 'one command, on its own line');
  await assertNewHomeCommand(argvOf(preStart), cli);

  const home = path.join(tmp, "post start's home");
  const run = startTry(['--home', home, '--callback', 'invalid-callback']);
  const exit = await run.exitsWithin(30_000, 'invalid callback after bridge startup');
  assert.equal(exit.code, 1, run.stderr);
  const log = path.join(home, 'server.log');
  assert.ok(run.stderr.includes(`Server log: ${log}\n`), 'the log path ends its line');
  assert.deepEqual(commandLines(run.stderr).map(argvOf), [['cat', log], ['node', cli, 'try', '--home', home]],
    'the log command and the retry command, as the shell reads them');
  assert.ok(run.stderr.split('\n').every(line => !/^  (cat|node) .*[.;,]$/.test(line)), 'no command ends in punctuation');
  assert.match(run.stderr, /approve callback|callback/i, 'the original subprocess cause remains visible');
  assert.doesNotMatch(run.stderr, /Try another port: dalan try --port|NEW_DIR|NEW_PORT/);
});

test('a bridge that does not start prints its log, a retry and a concrete new-home command', { timeout: 60_000 }, async () => {
  const home = path.join(tmp, "no start's home");
  const blocker=await listenOn(0);
  const port=blocker.address().port;
  const cli = path.resolve(dalanBin);
  const errorContext = { started: false, shellCli: `'${cli}'` };
  try {
    // The port check passes (the seam says so) but the bind fails: the bridge exits before it listens.
    await runTry({ argv: ['--home', home, '--port', String(port)], env: { PATH: process.env.PATH }, out: { write() {} }, input: new PassThrough(), pickPort: async () => port, errorContext });
    assert.fail('try should have failed');
  } catch (error) {
    assert.equal(error.tryKind, 'startup');
    const text = await describeTryError(error, errorContext);
    const log = path.join(home, 'server.log');
    assert.ok(text.includes(`Full log: ${log}\n`));
    const commands = commandLines(text).map(argvOf);
    assert.equal(commands.length, 3, text);
    assert.deepEqual(commands.slice(0, 2), [['cat', log], ['node', cli, 'try', '--home', home]]);
    await assertNewHomeCommand(commands[2], cli);
    assert.doesNotMatch(text, /NEW_DIR|NEW_PORT/);
  } finally { blocker.close(); }
});

test('local trial recovery commands keep local mode', async () => {
  const home = path.join(tmp, 'local-trial-file');
  fs.writeFileSync(home, 'not a directory');
  const errorContext = { started: false, shellCli: `'${path.resolve(dalanBin)}'` };
  try {
    let failure;
    try { await runTry({ argv: ['--local', '--home', home], input: new PassThrough(), out: { write() {} }, errorContext }); } catch (error) { failure = error; }
    assert.ok(failure, 'the trial cannot use a file as its home');
    const text = await describeTryError(failure, errorContext);
    const commands = commandLines(text).map(argvOf);
    assert.ok(commands.length > 0, text);
    assert.equal(commands[0][3], '--local', text);
  } finally { fs.rmSync(home, { force: true }); }
});

test('pending output is read as data, and a changed shape stops the command instead of skipping an attempt', () => {
  const ok = parsePending({ window: { worker: 'local', expires_at: 'x' }, pending: [attempt({ superseded: true }), attempt({ code: 'WXYZ-9876' })] });
  assert.deepEqual(ok.pending.map(p => [p.code, p.superseded, p.resource]), [['ABCD-1234', undefined, ''], ['WXYZ-9876', undefined, '']], 'every waiting code is kept, and none is marked as replaced');
  assert.equal(parsePending({ window: null, pending: [] }).window, null);
  for (const bad of [null, 'text', {}, { window: null }, { window: {}, pending: [] }, { window: null, pending: [attempt({ code: undefined })] },
    { window: null, pending: [attempt({ redirect_uri: 5 })] }, { window: null, pending: [attempt({ scopes: 'a b' })] }, { window: null, pending: ['code ABCD-1234'] }]) {
    assert.throws(() => parsePending(bad), /unexpected output from `dalan connect pending --json`/, JSON.stringify(bad));
  }
});

test('the resource line is always shown; a missing resource is said plainly and a foreign one blocks approval', () => {
  const pathSecret = randomBytes(32).toString('hex');
  const foreignSecret = randomBytes(32).toString('hex');
  const MCP = `http://127.0.0.1:8799/${pathSecret}/mcp`;
  const missing = describeAttempt(parsePending({ window: null, pending: [attempt()] }).pending[0], MCP);
  assert.match(missing.text, /^resource    \(not reported: /m);
  assert.deepEqual([missing.blocked, missing.resourceReported], [false, false]);
  const same = describeAttempt(attempt({ resource: MCP }), MCP);
  assert.ok(same.text.split('\n').includes(`resource    "${MCP}"`));
  assert.deepEqual([same.blocked, same.resourceReported], [false, true]);
  const foreign = describeAttempt(attempt({ resource: `http://127.0.0.1:8799/${foreignSecret}/mcp` }), MCP);
  assert.match(foreign.text, /NOT this bridge's MCP URL/);
  assert.equal(foreign.blocked, true);
  assert.doesNotMatch(describeAttempt(attempt({ client_name: 'evil\u001b[31m\nname' }), MCP).text, /\u001b|name\n/, 'vendor strings stay terminal-safe');
});

// A bridge stub that answers discovery and refuses registration with the given status and description.
async function refusingRegistration(status, description) {
  const pathSecret = randomBytes(32).toString('hex');
  const server = http.createServer((req, res) => {
    req.resume();
    const base = `http://127.0.0.1:${server.address().port}`;
    res.setHeader('content-type', 'application/json');
    if (req.url.startsWith('/.well-known/oauth-protected-resource')) return res.end(JSON.stringify({ authorization_servers: [base] }));
    if (req.url.startsWith('/.well-known/oauth-authorization-server')) return res.end(JSON.stringify({ registration_endpoint: `${base}/reg`, authorization_endpoint: `${base}/auth` }));
    res.statusCode = status;
    res.end(JSON.stringify({ error: 'temporarily_unavailable', error_description: description }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { server, url: `http://127.0.0.1:${server.address().port}/${pathSecret}/mcp` };
}

test('a registration limit (HTTP 429) shows the server text and the lowest-risk next step, not callback advice', async () => {
  const { server, url } = await refusingRegistration(429, 'Registration limit reached. Reuse the client this worker already registered. If you cannot, ask the owner to run dalan connect reset, then retry.');
  try {
    await assert.rejects(beginPairing(url), error => {
      assert.match(error.message, /HTTP 429/);
      assert.ok(error.message.includes('Registration limit reached.'), error.message);
      assert.match(error.message, /Reuse the client this worker already registered/);
      assert.doesNotMatch(error.message, /allow-callback|allow the callback/);
      return true;
    });
  } finally { server.close(); }
  const other = await refusingRegistration(400, 'redirect_uri is not allowed');
  try {
    await assert.rejects(beginPairing(other.url), /HTTP 400.*redirect_uri is not allowed.*allow-callback/s);
  } finally { other.server.close(); }
});

test('the demo worker opens a real MCP session before it calls a tool', async () => {
  const pathSecret = randomBytes(32).toString('hex');
  const token = randomBytes(32).toString('hex');
  const sessionId = randomUUID();
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      const message = JSON.parse(body);
      seen.push({ method: message.method, version: req.headers['mcp-protocol-version'], session: req.headers['mcp-session-id'], auth: req.headers.authorization });
      if (message.method === 'initialize') {
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': sessionId });
        return res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 's', version: '1' } } }));
      }
      if (!message.id) { res.writeHead(202); return res.end(); }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: '{"ok":true}' }] } }));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const call = await openSession(`http://127.0.0.1:${server.address().port}/${pathSecret}/mcp`, token);
    assert.deepEqual(await call('list_pending', {}), { ok: true });
    assert.deepEqual(seen.map(s => s.method), ['initialize', 'notifications/initialized', 'tools/call']);
    assert.deepEqual(seen.slice(1).map(s => [s.version, s.session]), [['2025-06-18', sessionId], ['2025-06-18', sessionId]], 'later calls carry the negotiated version and session');
    assert.ok(seen.every(s => s.auth === `Bearer ${token}`));
  } finally {
    server.close();
  }
  const noVersion = http.createServer((req, res) => { req.resume(); req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} })); }); });
  await new Promise(resolve => noVersion.listen(0, '127.0.0.1', resolve));
  try {
    await assert.rejects(openSession(`http://127.0.0.1:${noVersion.address().port}/${pathSecret}/mcp`, token), /initialize returned no protocol version/);
  } finally {
    noVersion.close();
  }
});

test('try refuses the real home before creating anything, and leaves a foreign directory untouched', () => {
  const link = path.join(tmp, 'link-to-home');
  fs.symlinkSync(realHome, link);
  const run = (args, { env = {}, cwd = runCwd } = {}) => spawnSync(process.execPath, [dalanBin, 'try', ...args], { env: cleanEnv(env), cwd, encoding: 'utf8', timeout: 20_000 });
  for (const [args, options] of [[['--home', realHome], {}], [['--home', link], {}], [['--home', '.'], { cwd: realHome }], [[], { env: { DALAN_HOME: realHome } }]]) {
    const result = run(args, options);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /real home/);
  }
  assert.deepEqual(fs.readdirSync(realHome), [], 'nothing was written to the real home');

  // A directory that already holds other files could be a real Dalan home: refuse it and do not touch its mode.
  const foreign = path.join(tmp, 'foreign');
  fs.mkdirSync(foreign, { mode: 0o755 });
  fs.chmodSync(foreign, 0o755);
  fs.writeFileSync(path.join(foreign, 'keep.txt'), 'x');
  const refused = run(['--home', foreign]);
  assert.equal(refused.status, 1, refused.stdout);
  assert.match(refused.stderr, /did not create/);
  assert.deepEqual(fs.readdirSync(foreign), ['keep.txt']);
  assert.equal(fs.statSync(foreign).mode & 0o777, 0o755, 'a refused directory keeps its mode');

  // A long home is no problem: the admin socket gets a short path (scripts/admin-socket-path-test.mjs).
});

test('try requires the trial home itself to be a directory', async () => {
  const target = fs.mkdtempSync(path.join(tmp, 'trial-target-'));
  const alias = path.join(tmp, 'trial-home-alias');
  fs.symlinkSync(target, alias, 'dir');
  await assert.rejects(runTry({
    argv: ['--home', alias], env: cleanEnv(), out: { write() {} }, input: new PassThrough(),
    pickPort: async () => { throw new Error('trial setup reached port selection'); },
  }), /trial home is a symbolic link/);
  assert.deepEqual(fs.readdirSync(target), []);
});

test('DALAN_HOME selects the bridge home for other commands, relative paths included, and help lists try', () => {
  const bridgeHome = path.join(tmp, 'named-home');
  const paths = spawnSync(process.execPath, [dalanBin, 'paths', '--json'], { env: cleanEnv({ DALAN_HOME: bridgeHome }), cwd: runCwd, encoding: 'utf8' });
  assert.equal(paths.status, 0, paths.stderr);
  assert.ok(JSON.parse(paths.stdout).config_dir.startsWith(`${bridgeHome}${path.sep}`), paths.stdout);
  const relative = spawnSync(process.execPath, [dalanBin, 'paths', '--json'], { env: cleanEnv({ DALAN_HOME: 'rel-home' }), cwd: tmp, encoding: 'utf8' });
  assert.equal(relative.status, 0, relative.stderr);
  assert.ok(JSON.parse(relative.stdout).config_dir.startsWith(`${path.join(tmp, 'rel-home')}${path.sep}`), `a relative DALAN_HOME is resolved against the current directory: ${relative.stdout}`);
  const help = spawnSync(process.execPath, [dalanBin, '--help'], { env: cleanEnv({}), cwd: runCwd, encoding: 'utf8' });
  assert.match(help.stdout, /^Getting started:\n  try /m);
  const trial = path.join(realHome, '.local/share/dalan-trial');
  fs.mkdirSync(trial, { recursive: true }); fs.writeFileSync(path.join(trial, '.dalan-trial'), 'fixture');
  try {
    const unsafe = spawnSync(process.execPath, [dalanBin, 'worker', 'list', '--json'], { env: cleanEnv({}), cwd: runCwd, encoding: 'utf8' });
    assert.equal(unsafe.status, 1); assert.match(JSON.parse(unsafe.stderr).error, /DALAN_HOME is not set, so "dalan worker" does not know which bridge home to use\. To use the trial bridge, run this, then run the command again:\n  export DALAN_HOME='/);
    const explicit = spawnSync(process.execPath, [dalanBin, 'worker', 'list', '--json'], { env: cleanEnv({ DALAN_HOME: bridgeHome }), cwd: runCwd, encoding: 'utf8' });
    assert.equal(explicit.status, 0, explicit.stderr); assert.doesNotMatch(explicit.stderr, /DALAN_HOME is not set/);
  } finally { fs.rmSync(path.join(realHome, '.local'), { recursive: true, force: true }); }
});

test('a port that is in use stops try with a clear message', async () => {
  const blocker=await listenOn(0);
  const port=blocker.address().port;
  try {
    const run = startTry(['--home', path.join(tmp, 'busy'), '--port', String(port)]);
    const exit = await run.exitsWithin(30_000, 'a named port that is in use');
    assert.equal(exit.code, 1);
    assert.match(run.stderr, new RegExp(`port ${port} is in use`));
    // A home not yet tied to a port can run on a free one: the next command is that, for the same home.
    const [next, ...others] = commandLines(run.stderr);
    assert.equal(others.length, 0, run.stderr);
    const argv = argvOf(next);
    assert.deepEqual(argv.slice(2, 5), ['try', '--home', path.join(tmp, 'busy')], next);
    assert.equal(argv[5], '--port');
    assert.notEqual(argv[6], String(port));
    assert.ok(await portClosed(Number(argv[6])), 'the port in the command is free');
  } finally {
    blocker.close();
  }
});

test('local trial rejects conflicting singleton flags and empty values', () => {
  assert.throws(() => parseTryArgs(['--home', '/one', '--home', '/two']), /conflicting --home/);
  assert.throws(() => parseTryArgs(['--home', '']), /--home needs a value/);
});

test('an empty route cannot select public mode', () => {
  assert.throws(() => parseTryArgs(['--route', '']), /--route needs a value/);
});

function inertLocalTrial(name, options = {}) {
  const home = path.join(tmp, name);
  fs.mkdirSync(home, { mode: 0o700 });
  fs.writeFileSync(path.join(home, '.dalan-trial'), '');
  const config = defaultPath(home, '.config/dot-bridge');
  fs.mkdirSync(config, { recursive: true });
  fs.writeFileSync(path.join(config, 'workers.json'), '{}');
  return { home, args: {
    argv: ['--home', home], env: cleanEnv(), input: new PassThrough(), out: { write() {} },
    pickPort: async () => 9876, ...options,
  } };
}

function inertChild() {
  return Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
}

test('local trial retains its files when the child stop cannot be confirmed', { timeout: 20_000 }, async t => {
  const lines = [];
  let started = false, cleanupAttempted = false;
  const { home, args } = inertLocalTrial('stop-error', {
    out: { write: text => lines.push(text) },
    spawnServer() {
      started = true;
      const child = inertChild();
      child.kill = () => { throw new Error('fixture stop failure'); };
      queueMicrotask(() => child.stdout.write('MCP listening\n'));
      return child;
    },
  });
  const remove = fs.rmSync;
  t.mock.method(fs, 'rmSync', (file, ...args) => {
    if (started && file === path.join(home, 'demo')) cleanupAttempted = true;
    return remove(file, ...args);
  });
  await assert.rejects(runTry(args), /ENOENT.*env/);
  assert.match(lines.join(''), /Could not confirm the trial bridge stopped/);
  assert.equal(started, true, 'the trial reached the child stop path');
  assert.equal(cleanupAttempted, false, 'do not remove the demo while the child may still be running');
  assert.doesNotMatch(lines.join(''), /Dalan's own test files are removed/);
});

test('local trial refuses startup if stale demo cleanup failed', async t => {
  const { home, args } = inertLocalTrial('cleanup-error', {
    pickPort: async () => assert.fail('port selection starts a new trial'),
  });
  const remove = fs.rmSync;
  t.mock.method(fs, 'rmSync', (file, ...args) => {
    if (file === path.join(home, 'demo')) throw new Error('fixture cleanup failure');
    return remove(file, ...args);
  });
  await assert.rejects(runTry(args), /Previous trial cleanup failed/);
});

test('local trial holds its home while awaiting port selection', { timeout: 20_000 }, async () => {
  const entered = Promise.withResolvers(), end = Promise.withResolvers();
  const { home, args } = inertLocalTrial('concurrent-trials', {
    pickPort: async () => { entered.resolve(); return end.promise; },
  });
  const first = assert.rejects(runTry(args), /end of first fixture/);
  try {
    await entered.promise;
    await assert.rejects(runTry({ ...args, input: new PassThrough(), pickPort: async () => assert.fail('second trial reached port selection') }), /already running/);
    assert.ok(fs.existsSync(path.join(home, 'demo', 'hello.git')));
  } finally {
    end.reject(new Error('end of first fixture'));
    await first;
  }
});

test('local trial determines startup from the streams without rereading its log', { timeout: 20_000 }, async t => {
  const { home, args } = inertLocalTrial('streamed-startup', {
    spawnServer() {
      const child = inertChild();
      queueMicrotask(() => {
        child.stdout.write('MCP list');
        child.stdout.write('ening\n');
      });
      child.kill = () => child.emit('close');
      return child;
    },
  });
  const read = fs.readFileSync;
  const log = path.join(home, 'server.log');
  let logReads = 0;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (file === log) logReads++;
    return read(file, ...args);
  });
  await assert.rejects(runTry(args), /ENOENT.*env/);
  assert.equal(logReads, 0);
});

test('a diagnostic mentioning EADDRINUSE does not retry startup', { timeout: 60_000 }, async () => {
  const picks = [];
  const ports = [23456,23457,23458]; // spawnServer below does not bind
  const home = path.join(tmp, 'diagnostic-not-a-bind-error');
  await assert.rejects(runTry({
    argv: ['--home', home], env: cleanEnv(), out: { write() {} }, input: new PassThrough(),
    pickPort: async () => { const port = ports[picks.length]; picks.push(port); return port; },
    spawnServer: (_bin, _args, options) => spawn(process.execPath, ['-e', "console.error('previous diagnostic mentioned EADDRINUSE'); process.exitCode = 1;"], options),
  }), error => error.tryKind === 'startup' && error.message.includes('previous diagnostic mentioned EADDRINUSE'));
  assert.deepEqual(picks, ports.slice(0, 1), 'only a canonical bind error may trigger another port search');
});

test('a trial retry forgets the saved port when it discards partial setup', async () => {
  const home = path.join(tmp, 'partial-config-bind-error');
  const configDir = path.join(home, '.config/dalan');
  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(path.join(home, '.dalan-trial'), '');
  const port = 23456; // spawnServer below is a diagnostic-only process
  fs.writeFileSync(path.join(configDir, 'as.json'), JSON.stringify({ version: 1, callbacks: [], public_url: `http://127.0.0.1:${port}` }), { mode: 0o600 });
  const retryReached = new Error('retry reached');
  const picks = [];
  await assert.rejects(runTry({
    argv: ['--home', home], env: cleanEnv(), out: { write() {} }, input: new PassThrough(),
    pickPort: async ({ stored, skip }) => {
      picks.push({ stored, skip: [...skip] });
      if (picks.length === 2) throw retryReached;
      return port;
    },
    spawnServer: (_bin, _args, options) => spawn(process.execPath, ['-e', "console.error('Error: listen EADDRINUSE'); process.exitCode = 1;"], options),
  }), error => error === retryReached);
  assert.deepEqual(picks, [{ stored: port, skip: [] }, { stored: null, skip: [port] }]);
});

test('a port lost to another process between the check and the bind is retried on the next one', { timeout: 120_000 }, async () => {
  const blocker=await listenOn(0);
  const lost=blocker.address().port;
  let free;
  const picks = [];
  const controller = new AbortController();
  let out = '';
  const finished = runTry({
    argv: ['--home', path.join(tmp, 'race')], env: { PATH: process.env.PATH, ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}) },
    out: { write: text => { out += text; } }, input: new PassThrough(), signal: controller.signal,
    // Plant a real occupied port as the first candidate, then let the
    // product pick and handle any incidental conflict through its real bind.
    pickPort: async args => {
      picks.push([...args.skip]);
      return args.skip.has(lost)?tryInternals.choosePort(args):lost;
    },
  });
  try {
    for(let waited=0;free===undefined;waited+=100) {
      const ready=/Dalan is running at http:\/\/127\.0\.0\.1:(\d+)/.exec(out);
      if(ready){free=Number(ready[1]);break;}
      if(waited>90_000)throw new Error(`no retry after ${lost}:\n${scrub(out)}`);
      await new Promise(resolve=>setTimeout(resolve,100));
    }
    assert.notEqual(free,lost);
    assert.deepEqual(picks.slice(0,2),[[],[lost]],'the second search skipped the port that failed');
    assert.ok(picks.slice(1).every(skip=>skip.includes(lost)),'later searches never revisit the planted conflict');
  } finally {
    controller.abort();
    await finished;
    blocker.close();
  }
  assert.ok(await portClosed(free));
});

test('Ctrl-C during the demo stops try promptly', { timeout: 120_000 }, async () => {
  const { run } = await startAutoTry(path.join(tmp, 'early-stop'));
  await run.until(/Dalan is running at/);
  assert.equal(await bridgeClosed(run.home), false, 'this trial bridge is listening before Ctrl-C');
  run.child.kill('SIGINT');
  const exit = await run.exitsWithin(15_000, 'Ctrl-C while the demo was running');
  assert.equal(exit.code, 0, run.stderr);
  assert.doesNotMatch(run.stdout, /Self-check/, 'the demo was cut short');
  assert.match(run.stdout, /Stopped\./);
  assert.ok(await bridgeClosed(run.home), 'this trial bridge stopped with the command');
});

test('a second signal during the stop does not cut the cleanup short', { timeout: 90_000 }, async () => {
  // npx forwards the terminal's Ctrl-C to the command it runs, so try can get SIGINT twice in quick succession.
  const { run } = await startAutoTry(path.join(tmp, 'double-signal'));
  await run.until(/Waiting for the agent in your second terminal/, 60_000);
  run.child.kill('SIGHUP'); // a closed terminal window stops the trial the same way
  await new Promise(resolve => setTimeout(resolve, 50));
  run.child.kill('SIGINT');
  const exit = await run.exitsWithin(45_000, 'two signals during the stop');
  assert.equal(exit.signal, null, `killed by ${exit.signal}\nstdout:\n${scrub(run.stdout)}`);
  assert.equal(exit.code, 0, run.stderr);
  assert.match(run.stdout, /Stopped\. Trial home kept at .*Dalan's own test files are removed\./);
  assert.ok(await bridgeClosed(run.home), 'this trial bridge stopped with the command');
});

// Five stage watchdogs can use 210 seconds; leave time for setup and cleanup
// so a stage-specific error, not the parent timeout, names the failure.
test('one persisted trial home cleans up on EOF, rejects route changes and reuses its private port', { timeout: 240_000 }, async t => {
  const home = path.join(tmp, 'eof');
  let port,other;
  const asJson = path.join(home, '.config/dalan/as.json');
  let routeIdentity;

  await t.test('EOF finishes the demo, revokes its grant, removes owned files and frees the port', async () => {
    const first = startTry(['--home',home]);
    first.child.stdin.end();
    const exit = await first.exitsWithin(60_000, 'input ended before the demo finished');
    assert.equal(exit.code, 0, first.stderr);
    assert.match(first.stdout, /Self-check passed in [\d.]+ s: a built-in test agent did a job; it could read the one repository it was allowed, and no other\./);
    assert.match(first.stdout, /Input ended, so nobody can approve a worker\. Stopping the bridge\. To connect your worker, run:\n/);
    assert.deepEqual(commandLines(first.stdout).map(argvOf).filter(argv => argv[0] === 'node'), [['node', path.resolve(dalanBin), 'try', '--home', home]], 'the command that connects your own client');
    // The repository step: refused before any grant, then granted exactly one repository and finished by the real claim path.
    const profile = JSON.parse(fs.readFileSync(path.join(home, '.config/dalan/workers.json'), 'utf8'));
    assert.deepEqual(profile.workers.local.repos, [], 'the demo grant is revoked when the command exits');
    const audit = fs.readFileSync(path.join(home, '.config/dalan/workers-audit.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(audit.map(e => e.after.repos), [['dalan-demo/hello'], []], 'the grant and its revocation are both audited');
    assert.ok(!fs.existsSync(path.join(home, 'demo')), 'the demo repository is removed');
    assert.deepEqual(fs.readdirSync(home).filter(name => /^req_.*\.json$/.test(name)), [], 'request files are removed');
    // Worker guidance for clients that load instruction files (opencode's "instructions"): kept with the URL file, private.
    const guide = path.join(home, 'worker-instructions.md');
    assert.equal(fs.statSync(guide).mode & 0o777, 0o600);
    const guideText = fs.readFileSync(guide, 'utf8');
    assert.equal(guideText, WORKER_INSTRUCTIONS, 'the one shared guidance text');
    assert.match(guideText, /There is no `execute` tool/);
    assert.match(guideText, /Never write a tool call as text/);
    routeIdentity = fs.readFileSync(asJson, 'utf8');
    port=Number(new URL(JSON.parse(routeIdentity).public_url).port);
    assert.ok(await portClosed(port));
    // The rejected alternative is not a future bind. Its only requirement
    // is to differ from the persisted issuer.
    other=await tryInternals.choosePort({skip:new Set([port])});
  });

  await t.test('a changed or busy port is refused on the saved route without mutation or another listener', async () => {
    assert.ok(routeIdentity, 'the first run persisted its route identity');
    const changed = startTry(['--home', home, '--port', String(other)]);
    changed.child.stdin.end();
    const changedExit = await changed.exitsWithin(30_000, 'a different port on a reused home');
    assert.equal(changedExit.code, 1, changed.stdout);
    assert.match(changed.stderr, new RegExp(`tied to port ${port}`));
    assert.doesNotMatch(changed.stdout, /tied to port/, 'the refusal is written to stderr');
    assert.doesNotMatch(changed.stderr, /NEW_DIR|NEW_PORT/);
    await assertNewHomeCommand(argvOf(commandLines(changed.stderr).at(-1)), path.resolve(dalanBin), { port: other });
    assert.doesNotMatch(changed.stdout, /Bridge up/, 'no bridge was started on the new port');
    assert.equal(fs.readFileSync(asJson, 'utf8'), routeIdentity, 'the saved public URL did not change');
    assert.ok(await portClosed(other), 'the refused port has no listener');

    // The tied port is occupied by another process: the message must retain the conflict and saved route.
    const blocker = await listenOn(port);
    try {
      const busy = startTry(['--home', home]);
      busy.child.stdin.end();
      const busyExit = await busy.exitsWithin(30_000, 'the tied port is in use');
      assert.equal(busyExit.code, 1, busy.stderr);
      assert.match(busy.stderr, new RegExp(`port ${port} is in use`));
      assert.match(busy.stderr, new RegExp(`tied to port ${port}`));
      assert.doesNotMatch(busy.stdout, /port .* is in use|tied to port/, 'the refusal is written to stderr');
      assert.doesNotMatch(busy.stderr, /choose another with --port|NEW_DIR|NEW_PORT/);
      await assertNewHomeCommand(argvOf(commandLines(busy.stderr).at(-1)), path.resolve(dalanBin));
      assert.equal(fs.readFileSync(asJson, 'utf8'), routeIdentity, 'the saved public URL did not change');
      assert.ok(await portClosed(other), 'the refusal did not bind another port');

      // When the port holder is this home's own bridge (its admin socket answers), preserve its files.
      const dataRoot = spawnSync(process.execPath, [dalanBin, 'paths', '--data-root'], { env: cleanEnv({ DALAN_HOME: home }), cwd: runCwd, encoding: 'utf8' }).stdout.trim();
      const adminPath = path.join(dataRoot, 'admin.sock');
      fs.rmSync(adminPath, { force: true });
      const admin = net.createServer(socket => socket.destroy());
      await new Promise((resolve, reject) => { admin.once('error', reject); admin.listen(adminPath, resolve); });
      fs.mkdirSync(path.join(home, 'demo'), { recursive: true });
      fs.writeFileSync(path.join(home, 'demo', 'in-use'), '');
      try {
        const own = startTry(['--home', home]);
        own.child.stdin.end();
        const ownExit = await own.exitsWithin(30_000, 'this home already runs');
        assert.equal(ownExit.code, 1, own.stderr);
        assert.equal(own.stdout, `Dalan trial. Home: ${home}\n`, 'only the trial heading is written to stdout');
        assert.equal(own.stderr, `dalan: the trial bridge for this home is already running on http://127.0.0.1:${port}. Use it from another terminal (export DALAN_HOME='${home}'), or stop it with Ctrl-C in its terminal first.\n`);
        assert.ok(fs.existsSync(path.join(home, 'demo', 'in-use')), 'the running trial files are untouched');
        assert.equal(fs.readFileSync(asJson, 'utf8'), routeIdentity, 'the saved public URL did not change');
      } finally {
        await new Promise(resolve => admin.close(resolve));
        fs.rmSync(adminPath, { force: true });
      }
    } finally {
      await new Promise((resolve, reject) => blocker.close(error => error ? reject(error) : resolve()));
      assert.ok(await portClosed(port), 'the occupied-port fixture is closed before rebind');
    }
  });

  await t.test('same-home EOF restart reuses the route port and restores private modes', async () => {
    // Loosen the home and log, then rely on the stored route rather than a new --port.
    fs.chmodSync(home, 0o755);
    fs.chmodSync(path.join(home, 'server.log'), 0o644);
    const again = startTry(['--home', home]);
    again.child.stdin.end();
    const exit = await again.exitsWithin(60_000, 'same-home restart');
    assert.equal(exit.code, 0, again.stderr);
    assert.match(again.stdout, new RegExp(`Dalan is running at http://127\\.0\\.0\\.1:${port}`));
    assert.match(again.stdout, /Input ended, so nobody can approve a worker\. Stopping the bridge\./);
    assert.equal(fs.readFileSync(asJson, 'utf8'), routeIdentity, 'the same route identity was reused');
    assert.equal(fs.statSync(home).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(home, 'server.log')).mode & 0o777, 0o600);
    for (const file of fs.readdirSync(home).filter(name => name.endsWith('.json'))) assert.equal(fs.statSync(path.join(home, file)).mode & 0o777, 0o600, file);
    assert.ok(await portClosed(port));
  });
});

test('one command finishes a demo job, then pairs, runs and accepts a second client', { timeout: 120_000 }, async () => {
  const home = path.join(tmp, 'trial');
  const agents = fakeAgents('trial-agents', ['claude', 'opencode']);
  const { run, port } = await startAutoTry(home, { env: { PATH: `${agents}${path.delimiter}${process.env.PATH}` } });
  try {
    await run.until(/Self-check passed in [\d.]+ s/);
    assert.ok(run.stdout.startsWith(`Dalan trial. Home: ${home}\n`), 'the heading names the trial home');
    assert.doesNotMatch(run.stdout, /For other shells/);
    const url = await tryUrl(run);
    const jobId = (await run.until(/Job (req_[-\w]+) is queued for your worker/))[1];
    await run.until(/Waiting for the agent in your second terminal/);
    // One thing to do comes first. What only a connection by hand needs is not in the way.
    assert.match(run.stdout, /Job req_[-\w]+ is queued for your worker\. Now let a real agent do it\. The agent can then run any command and change files in the folder of its job, and use the network and servers on this computer, without asking you, so that it can run the project's tests\. Open a second terminal and run:\n {2}DALAN_HOME=\S+ .* worker run local -- opencode run --standalone --auto\n/);
    assert.doesNotMatch(run.stdout, /secret hidden|Callbacks:|send it:/);
    // The demo worker is disconnected before the user's worker arrives, so no approval needs --replace.
    const listed = spawnSync(process.execPath, [dalanBin, 'connect', 'list'], { env: { PATH: process.env.PATH, HOME: home, DALAN_LOOPBACK: '1', DALAN_AUTH_MODE: 'builtin', DALAN_PORT: String(port) }, cwd: runCwd, encoding: 'utf8' });
    assert.equal(listed.status, 0, listed.stderr);
    assert.deepEqual(JSON.parse(listed.stdout).connections.filter(c => c.revoked_at === null), [], 'no connection is active while the user\'s worker is awaited');

    // The owner says no: the client stays unpaired and the output says how to approve later. While try waits for that
    // answer, two more sign-ins start. Each is asked by its own code, oldest first, with a warning.
    const refused = await beginPairing(url, { redirect: 'http://localhost:43112/callback', clientName: 'stand-in client', timeoutMs: 1500 });
    await run.until(new RegExp(`code\\s+${refused.code}`));
    assert.match(run.stdout, /redirect\s+"http:\/\/localhost:43112\/callback"/);
    await run.until(/Approve this connection for worker "local"\?( The resource is not reported, so check that the redirect host is your client's\.)? \[y\/N\] /);
    // The resource line is shown whatever the bridge reports: either the bridge's own URL or a plain "not reported".
    assert.match(run.stdout, /^resource +(\(not reported: |"http:\/\/127\.0\.0\.1:\d+\/<secret>\/mcp")/m);
    assert.doesNotMatch(run.stdout, /NOT this bridge's MCP URL/);
    // The screen starts with what approval means. A grant added at the question is shown and asked again, so that yes approves nothing.
    const env = { PATH: process.env.PATH, HOME: home, DALAN_LOOPBACK: '1', DALAN_AUTH_MODE: 'builtin', DALAN_PORT: String(port) };
    const dalan = (...args) => { const out = spawnSync(process.execPath, [dalanBin, ...args], { env, cwd: runCwd, encoding: 'utf8' }); assert.equal(out.status, 0, out.stderr); return out.stdout; };
    assert.match(run.stdout, /A program on a computer wants to be your worker "local"\.[\s\S]*no tool to send, approve or publish a job\.\nIt can reach Dalan only while this trial runs\.\nUndo: stop the trial \(Ctrl-C\)\.\nCode [-A-Z0-9]+\. Approve only if you see this code on the page you opened or in the terminal where you started "dalan worker run", or your teammate read it to you\.\n\ncode /);
    trustWorker(home, 'local');
    const asked = run.stdout.length;
    run.child.stdin.write('y\n');
    await run.until(/What this worker may do changed while you were reading[\s\S]*may also push its own branch[\s\S]*\[y\/N\] /);
    assert.doesNotMatch(run.stdout.slice(asked), /no tool to send/);
    assert.deepEqual(JSON.parse(dalan('connect', 'list')).connections.filter(c => c.revoked_at === null), [], 'the first answer approved nothing');
    const stale = await beginPairing(url, { redirect: 'http://localhost:43115/callback', clientName: 'middle', timeoutMs: 500 });
    const newest = await beginPairing(url, { redirect: 'http://localhost:43116/callback', clientName: 'newest', timeoutMs: 500 });
    run.child.stdin.write('n\n');
    // While another code waits, only the refusal is said: the way to approve the refused one after all would be in the way.
    await run.until(/Not approved\.\n/);
    await assert.rejects(refused.complete(), /not approved in time/);
    await run.until(new RegExp(`code\\s+${stale.code}`));
    await run.until(/More than one sign-in has asked for this worker\. Approve only the code that your own browser page or "dalan worker run" terminal, or your teammate's, shows/);
    run.stdout = run.stdout.slice(run.stdout.lastIndexOf(stale.code));
    await run.until(/Approve this connection for worker "local"\?/);
    run.child.stdin.write('n\n');
    await run.until(new RegExp(`code\\s+${newest.code}`));
    run.stdout = run.stdout.slice(run.stdout.lastIndexOf(newest.code));
    await run.until(/Approve this connection for worker "local"\?/);
    run.child.stdin.write('n\n');
    assert.equal(run.stdout.includes('Approve later with:'), false);
    const later = await run.until(/Not approved\. Approve later with:\n  (DALAN_HOME=.*)\n/);
    assert.deepEqual(argvOf(later[1]), [`DALAN_HOME=${home}`, 'node', path.resolve(dalanBin), 'connect', 'approve', newest.code, '--worker', 'local', '--confirm-redirect', 'http://localhost:43116/callback'], 'the later-approval command (a native callback needs its exact redirect), as a shell reads it');
    await assert.rejects(newest.complete(), /not approved in time/);

    // The owner says yes: the client pairs, takes the job and the owner accepts the report.
    const pairing = await beginPairing(url, { redirect: 'http://localhost:43113/callback', clientName: 'stand-in client' });
    await run.until(new RegExp(`code\\s+${pairing.code}`));
    run.stdout = run.stdout.slice(run.stdout.lastIndexOf(pairing.code));
    await run.until(/Approve this connection for worker "local"\?/);
    run.child.stdin.write('y\n');
    const token = await pairing.complete();
    // An agent connected by hand does not fetch the job by itself, so its prompt comes when it can be used. It leads with the
    // request ID and the one allowed action, then a short stop condition.
    const prompt = (await run.until(/Approved\. Waiting for the worker to finish the job\.\nIf you connected your agent by hand, send it:\n  "(.+)"\n/))[1];
    assert.ok(prompt.startsWith(`Request ${jobId} is your only job: claim it with Dalan`), prompt);
    assert.match(prompt, /Stop if it is missing or cancelled\. Claim no other job\.$/);
    assert.ok(prompt.length < 230, `the prompt stays short (${prompt.length} characters)`);
    await workJob(url, token, jobId, { claimant: 'stand-in', report: 'bridge first report' });
    await run.until(/Your worker finished req_[-\w]+\. Report:\n  \| bridge first report/);
    await run.until(/Is this answer right\?[^\n]*\[y\/N\]/);
    run.child.stdin.write('y\n');
    await run.until(/Recorded as accepted\.\nThe bridge stays up[\s\S]*Leave this terminal and the worker's terminal open\./);
    // Nobody has to find out alone how the agent they work in, and a repository of theirs, come in.
    assert.deepEqual(argvOf(commandLines(run.stdout).find(line => line.startsWith('claude '))), ['claude', 'mcp', 'add', 'dalan', '--env', `DALAN_HOME=${home}`, '--', 'node', path.resolve(dalanBin), 'mcp']);
    assert.match(run.stdout, /ask it: "npm test fails\. Have another agent fix it with Dalan\."/);
    const [, shop] = /^ {2}cd '(.+)'$/m.exec(run.stdout);
    assert.deepEqual([shop, fs.readdirSync(shop).sort()], [path.join(home, 'example'), ['README.md', 'package.json', 'src', 'test']], 'the project is there before the person is sent to it');
    assert.equal(fs.existsSync(path.join(agents, 'started')), false, 'the trial only looks for the agent');
    assert.match(run.stdout, /^ {2}DALAN_HOME=\S+ .*worker allow local OWNER\/REPO$/m);

    // Input ending is enough to stop it: no signal is sent here.
    run.child.stdin.end();
    const exit = await run.exitsWithin(20_000, 'input ended after the job was accepted');
    assert.equal(exit.code, 0, run.stderr);
  } finally {
    run.child.kill('SIGKILL');
  }
  // "Undo: stop the trial" is true: the worker's sign-in ended with it.
  assert.match(run.stdout, /Stopped\. Trial home kept at .* Dalan's own test files are removed\. Your worker's sign-in has ended\./);
  // Claude Code would go on using the entry of a trial that is gone, also after an install.
  assert.equal(run.stdout.match(/In each folder where you added it, run:\n {2}claude mcp remove dalan --scope local\n/g)?.length, 1);
  const db = new DatabaseSync(spawnSync('find', [home, '-name', 'as.sqlite'], { encoding: 'utf8' }).stdout.trim(), { readOnly: true });
  try { assert.equal(db.prepare('SELECT count(*) AS n FROM connections WHERE revoked_at IS NULL').get().n, 0, 'no sign-in outlives the trial'); } finally { db.close(); }
  assert.ok(await bridgeClosed(run.home), 'this trial bridge stopped with the command');
  assert.ok(!run.stdout.includes('\u001b'), 'plain text output');
});

test('a local clone can be granted: an exact clone override given to try reaches the bridge, with no network', { timeout: 90_000 }, async () => {
  const clone = path.join(tmp, 'my-clone');
  const gitEnv = { PATH: process.env.PATH, HOME: tmp, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid' };
  fs.mkdirSync(clone, { recursive: true });
  fs.writeFileSync(path.join(clone, 'README.md'), '# My clone\n');
  for (const args of [['init', '-q', '-b', 'main'], ['add', 'README.md'], ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'one']]) assert.equal(spawnSync('git', ['-C', clone, ...args], { env: gitEnv }).status, 0);
  const sha = spawnSync('git', ['-C', clone, 'rev-parse', 'HEAD'], { env: gitEnv, encoding: 'utf8' }).stdout.trim();
  const home = path.join(tmp, 'local-clone-home');
  const { run, port } = await startAutoTry(home, { env: { DALAN_GITHUB_REPO_URL_LOCAL_SMY_HCLONE: clone, GITHUB_CLONE_BASE_URL: 'http://127.0.0.1:9' } });
  try {
    await run.until(/Waiting for the agent in your second terminal/);
    const bridge = { PATH: process.env.PATH, HOME: home, DALAN_LOOPBACK: '1', DALAN_AUTH_MODE: 'builtin', DALAN_PORT: String(port) };
    const dalan = args => spawnSync(process.execPath, [dalanBin, ...args], { env: bridge, cwd: runCwd, encoding: 'utf8', timeout: 60_000 });
    assert.equal(dalan(['worker', 'allow', 'local', 'local/my-clone']).status, 0);
    const file = path.join(tmp, 'local-clone-job.json');
    fs.writeFileSync(file, JSON.stringify({ schema_version: 1, request_id: `req_${randomUUID()}`, brief: 'Read README.md at the pinned commit and report its title.', inputs: [{ github_repo: 'local/my-clone', base_sha: sha }], expected_output: 'README title.', scope_paths: ['README.md'], execution_scope: 'read-only' }));
    const submitted = dalan(['submit', '--worker', 'local', '--execution', 'none', '--deliver', 'none', '--consumer', 'owner-digest', '--file', file, '--json']);
    assert.equal(submitted.status, 0, scrub(submitted.stderr + submitted.stdout));
  } finally { await run.stop(); }
});

test('without python3 one check is skipped with the fix, not as an error, and the first job still finishes', { timeout: 90_000 }, async () => {
  const bin = path.join(tmp, 'git-only-bin');
  fs.mkdirSync(bin, { recursive: true });
  const git = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  fs.symlinkSync(git, path.join(bin, 'git'));
  const run = startTry(['--home', path.join(tmp, 'no-python')], { env: { PATH: bin } });
  run.child.stdin.end();
  const exit = await run.exitsWithin(60_000, 'try without python3');
  assert.equal(exit.code, 0, run.stderr);
  assert.match(run.stdout, /Self-check passed in [\d.]+ s: a built-in test agent did a job\./);
  assert.match(run.stdout, /Self-check passed.*\nSkipped the example repository: could not run python3 --version\. Questions without a repository still work\. For repository jobs, install Python 3\.8 or newer if needed and make sure python3 is on your PATH, then try again\.\n/);
  // Every trial names its log once, on the line that says it is up. Nothing after that sends the person there.
  assert.doesNotMatch(run.stdout.replace(/^✔ Dalan is running at \S+ for this computer only\. Log: \S+\n/m, ''), /dalan: |server\.log|error/i);
  assertNoLooseCommands(run.stdout);
  assert.deepEqual(commandLines(run.stdout).map(argvOf).find(argv => argv[0] === 'node'), ['node', path.resolve(dalanBin), 'try', '--home', path.join(tmp, 'no-python')]);
  assert.doesNotMatch(run.stdout, /Granted dalan-demo/);
});

test('an unsupported Node version or platform stops the dalan command with one line, before any modern import', () => {
  // Preloads that pretend to be an old Node or Windows. The check must run before node:sqlite or the CLI loads.
  const fake = (name, source) => { const file = path.join(tmp, name); fs.writeFileSync(file, source); return file; };
  // Node 18 and 20 have no node:sqlite at all: a static import that reaches it fails before any line of the program runs.
  const oldNode = fake('old-node.mjs', "import { registerHooks } from 'node:module';\n"
    + "registerHooks({ resolve(name, context, next) { if (name === 'node:sqlite') throw new Error('No such built-in module: node:sqlite'); return next(name, context); } });\n"
    + "Object.defineProperty(process.versions, 'node', { value: '22.4.0' });\n");
  const windows = fake('windows.mjs', "Object.defineProperty(process, 'platform', { value: 'win32' });\n");
  const run = (preload, args) => spawnSync(process.execPath, ['--import', preload, dalanBin, ...args], { env: cleanEnv({}), cwd: runCwd, encoding: 'utf8', timeout: 20_000 });
  for (const args of [['try', '--bogus'], ['status'], ['--help']]) {
    const old = run(oldNode, args);
    assert.equal(old.status, 1, old.stdout + old.stderr);
    assert.match(old.stderr, /^dalan: dalan needs Node\.js 24 or newer; this is Node\.js 22\.4\.0\. Install a newer one from https:\/\/nodejs\.org\/en\/download/);
    assert.equal(old.stderr.trim().split('\n').length, 1, 'one line, no stack trace');
    assert.equal(old.stdout, '');
    const win = run(windows, args);
    assert.equal(win.status, 1, win.stdout + win.stderr);
    assert.match(win.stderr, /^dalan: dalan runs on Linux and macOS only/);
    assert.equal(win.stderr.trim().split('\n').length, 1);
  }
  const version = run(oldNode, ['--version']);
  assert.deepEqual([version.status, version.stderr], [0, ''], 'the version is still printed, for a problem report');
  assert.match(version.stdout, /^\d+\.\d+\.\d+\n$/);
});

test('the local-filesystem refusal names the alternate trial command', { skip: process.platform !== 'linux' && 'the refusal reads statfs magic numbers on Linux only' }, async () => {
  const { acquireAsOwner } = await import('../src/as-files.mjs');
  const dir = path.join(tmp, 'as-fs');
  fs.mkdirSync(dir, { mode: 0o700 });
  const original = fs.statfsSync;
  fs.statfsSync = () => ({ type: 0x65735546 }); // FUSE
  try {
    assert.throws(() => acquireAsOwner(dir), /local filesystem[\s\S]*dalan try --home \/short\/local\/path[\s\S]*not your real home/);
  } finally { fs.statfsSync = original; }
});

// The bridge process dies while `try` is waiting for the owner. Each prompt below used to wait for input or Ctrl-C only,
// so `try` printed nothing more and never stopped.
const waitPoints = [
  ['approval', async () => {}],
  ['acceptance', async run => { run.input.write('y\n'); }],
  ['the bridge stays up', async run => { run.input.write('y\n'); }],
];
async function settleWithin(promise, ms) {
  let timer;
  const deadline = new Promise(resolve => { timer = setTimeout(resolve, ms, 'hung'); });
  try { return await Promise.race([promise, deadline]); }
  finally { clearTimeout(timer); }
}
for (const [name, advance] of waitPoints) {
  test(`the bridge dying while try waits at ${name} ends in recovery, not a hang`, { timeout: 120_000, skip: process.platform !== 'linux' && 'finds the bridge process through /proc' }, async () => {
    const cli = path.resolve(dalanBin);
    const run = await liveTry(`death-${name.replaceAll(' ', '-')}`);
    const unhandled = [];
    const onUnhandled = reason => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const url = await tryUrl(run);
      const jobId = (await run.until(/Job (req_[-\w]+) is queued for your worker/))[1];
      await run.until(/Waiting for the agent in your second terminal/);
      const pairing = await beginPairing(url, { redirect: 'http://localhost:43131/callback', clientName: 'stand-in client' });
      await run.until(/Approve this connection for worker "local"\?/);
      if (name !== 'approval') {
        await advance(run);
        await workJob(url, await pairing.complete(), jobId, { claimant: 'stand-in', report: 'bridge first report' });
        if (name === 'the bridge stays up') { await run.until(/Is this answer right\?[^\n]*\[y\/N\]/); run.input.write('y\n'); }
      }
      await run.until(name === 'approval' ? /Approve this connection/ : name === 'acceptance' ? /Is this answer right\?[^\n]*\[y\/N\]/ : /The bridge stays up/);
      const pid = bridgePid(run.port);
      assert.ok(pid, 'found the bridge process');
      process.kill(pid, 'SIGKILL');

      const settled = await settleWithin(run.finished, 20_000);
      assert.notEqual(settled, 'hung', `try kept waiting after the bridge died\n${scrub(run.out)}`);
      assert.equal(settled.error?.tryKind, 'unexpected', `${settled.error?.stack}\n${scrub(run.out)}`);
      const text = await describeTryError(settled.error, run.errorContext);
      assert.match(text, /^the bridge stopped unexpectedly/);
      assert.deepEqual(commandLines(text).slice(0, 2).map(argvOf), [['cat', path.join(run.home, 'server.log')], ['node', cli, 'try', '--home', run.home]]);
      await sleepMs(300);
      assert.deepEqual(unhandled, [], 'no unhandled rejection');
      assert.equal(run.input.isPaused(), true, 'try stopped reading the input');
      assert.equal(run.input.listenerCount('end'), 0, 'the line reader is closed');
    } finally {
      process.off('unhandledRejection', onUnhandled);
      await run.close();
    }
  });
}

// Diagnostics when no worker claims the job. The clock is a seam: every wait advances two virtual minutes at once, so the
// timing is exact and the test does not wait for real minutes.
test('a worker that never connects gets bounded diagnostics with the exact commands', { timeout: 120_000 }, async () => {
  let virtual = 0;
  const clock = { now: () => virtual, sleep: async () => { virtual += 120_000; await sleepMs(100); } };
  const run = await liveTry('silent-worker', { clock });
  try {
    const jobId = (await run.until(/Job (req_[-\w]+) is queued for your worker/))[1];
    await run.until(/Still waiting for your worker/);
    while (virtual < 1_800_000) await sleepMs(100); // half an hour of virtual time
    run.input.end();
    await run.finished;
    assert.match(run.fullOut, /Self-check passed in 0\.0 s:/, 'elapsed time uses the trial clock');
    assert.equal(run.out.match(/Still waiting for your worker/g).length, 3, 'a bounded number of reminders');
    const shellHome = `DALAN_HOME=${run.home}`;
    const cli = ['node', path.resolve(dalanBin)];
    const block = [[shellHome, ...cli, 'connect', 'pending'], [shellHome, ...cli, 'connect', 'start', '--worker', 'local'], [shellHome, ...cli, 'status']];
    const shown = commandLines(run.out).map(argvOf).filter(argv => argv[0] === shellHome && argv[3] !== 'worker'); // other commands are checked elsewhere
    assert.deepEqual(shown, [...block, ...block, ...block]);
    assert.match(run.out, new RegExp(`Still waiting for your worker to claim ${jobId}`));
  } finally { await run.close(); }
});

test('a client that retries after the owner approved is asked again until the worker claims the job', { timeout: 120_000 }, async () => {
  const run = await liveTry('retry-after-approval');
  try {
    const url = await tryUrl(run);
    const jobId = (await run.until(/Job (req_[-\w]+) is queued for your worker/))[1];
    await run.until(/Waiting for the agent in your second terminal/);

    // The owner approves, but the client's sign-in never finishes (its callback fails): it never claims anything.
    const failed = await beginPairing(url, { redirect: 'http://localhost:43141/callback', clientName: 'first try', timeoutMs: 500 });
    await run.until(new RegExp(`code\\s+${failed.code}`));
    await run.until(/Approve this connection for worker "local"\?/);
    run.input.write('y\n');
    await run.until(/Approved\. Waiting for the worker to finish the job\./);

    // The client tries again. That is a new attempt and needs a new approval, which has to be put to the owner.
    run.out = '';
    const retry = await beginPairing(url, { redirect: 'http://localhost:43142/callback', clientName: 'second try' });
    await run.until(new RegExp(`code\\s+${retry.code}`));
    await run.until(/Approve this connection for worker "local"\?/);
    run.input.write('y\n');
    await run.until(/Replaced connection [0-9a-f-]+, your worker's earlier sign-in\./);
    await workJob(url, await retry.complete(), jobId, { claimant: 'stand-in', report: 'bridge first report' });
    await run.until(/Your worker finished req_[-\w]+\. Report:\n  \| bridge first report/);
    run.input.end();
    assert.deepEqual(await run.finished, {});
  } finally { await run.close(); }
});

test('from the command line, a bridge that dies after the report is accepted ends with the exit code and the recovery commands', { timeout: 120_000, skip: process.platform !== 'linux' && 'finds the bridge process through /proc' }, async () => {
  const home = path.join(tmp, 'death-cli');
  const { run, port } = await startAutoTry(home);
  try {
    const url = await tryUrl(run);
    const jobId = (await run.until(/Job (req_[-\w]+) is queued for your worker/))[1];
    const pairing = await beginPairing(url, { redirect: 'http://localhost:43151/callback', clientName: 'stand-in client' });
    await run.until(/Approve this connection for worker "local"\?/);
    run.child.stdin.write('y\n');
    await workJob(url, await pairing.complete(), jobId, { claimant: 'stand-in', report: 'bridge first report' });
    await run.until(/Is this answer right\?[^\n]*\[y\/N\]/);
    run.child.stdin.write('y\n');
    await run.until(/The bridge stays up/);
    process.kill(bridgePid(port), 'SIGKILL');
    const exit = await run.exitsWithin(20_000, 'the bridge died while try waited for Ctrl-C');
    assert.equal(exit.code, 1, run.stderr);
    assert.match(withoutNodeSqliteWarning(run.stderr), /^dalan: the bridge stopped unexpectedly/);
    const cli = path.resolve(dalanBin);
    const commands = commandLines(run.stderr).map(argvOf);
    assert.deepEqual(commands.slice(0, 2), [['cat', path.join(home, 'server.log')], ['node', cli, 'try', '--home', home]]);
    await assertNewHomeCommand(commands[2], cli);
  } finally { run.child.kill('SIGKILL'); }
});

test('try emits only a private resource URL file path, never the path credential', { timeout: 300_000 }, async () => {
  const run = await liveTry('private-url', { argv: ['--verbose'] });
  try {
    await run.until(/Waiting for the agent in your second terminal/, 250_000);
    const secret = /^BRIDGE_PATH_SECRET=(.+)$/m.exec(fs.readFileSync(defaultPath(run.home, '.config/dot-bridge', 'env'), 'utf8'))?.[1];
    assert.match(secret, /^[0-9a-f]{64}$/);
    assert.ok(!run.fullOut.includes(secret), 'stdout carries the path credential');
    const file = /^  MCP URL file: (.+)$/m.exec(run.fullOut)?.[1];
    assert.ok(file, 'the instructions name the URL file');
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.readFileSync(file, 'utf8').trim(), `http://127.0.0.1:${run.port}/${secret}/mcp`);
    assert.match(run.fullOut, new RegExp(`^  MCP URL \\(secret hidden\\): http://127\\.0\\.0\\.1:${run.port}/<secret>/mcp$`, 'm'));
    run.input.end();
    assert.deepEqual(await run.finished, {}, 'the run succeeded');
    assert.ok(!run.fullOut.includes(secret), 'stdout carries the path credential after exit');
  } finally { await run.close(); }
});

// The path secret of a trial home, read from its bridge env file.
const homeSecret = home => /^BRIDGE_PATH_SECRET=(.+)$/m.exec(fs.readFileSync(defaultPath(home, '.config/dot-bridge', 'env'), 'utf8'))?.[1];
const assertSecretAbsent = (secret, home, run, label) => {
  assert.match(secret, /^[0-9a-f]{64}$/);
  for (const [name, text] of [['stdout', run.stdout], ['stderr', run.stderr], ['server.log', fs.readFileSync(path.join(home, 'server.log'), 'utf8')]]) {
    assert.ok(!text.includes(secret), `${label}: ${name} carries the path credential`);
  }
};

test('the CLI never prints or logs the path credential, on success or on failure', { timeout: 300_000 }, async () => {
  const okHome = path.join(tmp, 'cli-secret-ok');
  const { run: ok } = await startAutoTry(okHome);
  try {
    await ok.until(/Waiting for the agent in your second terminal/, 250_000);
    // kill -9 of `try` alone: its Dalan goes too, so nothing keeps serving the worker.
    // A connection held on its owner socket closes as that Dalan ends, but that alone does
    // not prove its listener is gone, so the listener is asked again until it refuses.
    const held = net.connect({ path: defaultPath(okHome, '.local/share/dot-bridge', 'admin.sock') });
    await new Promise((resolve, reject) => { held.once('connect', resolve); held.once('error', reject); });
    const gone = new Promise(resolve => held.once('close', resolve));
    held.on('error', () => {}).resume();
    ok.child.kill('SIGKILL');
    await gone;
    await untilBridgeClosed(okHome);
    assertSecretAbsent(homeSecret(okHome), okHome, ok, 'success');
  } finally { ok.child.kill('SIGKILL'); }

  const failHome = path.join(tmp, 'cli-secret-fail');
  const fail = startTry(['--home', failHome, '--callback', 'invalid-callback']);
  try {
    const exit = await fail.exitsWithin(60_000, 'invalid callback after bridge startup');
    assert.equal(exit.code, 1, fail.stderr);
    assert.match(fail.stderr, /callback/i, 'the failure was the formatted error');
    assertSecretAbsent(homeSecret(failHome), failHome, fail, 'failure');
  } finally { fail.child.kill('SIGKILL'); }
});

test('every command the walk prints sits alone on a line, runs the checkout CLI by absolute path and reads as one argv', { timeout: 120_000 }, async () => {
  const run = await liveTry('pasteable', { argv: ['--verbose'] });
  try {
    const url = await tryUrl(run);
    const jobId = (await run.until(/Job (req_[-\w]+) is queued for your worker/))[1];
    await run.until(/Waiting for the agent in your second terminal/);
    const declined = await beginPairing(url, { redirect: 'http://localhost:43161/callback', clientName: 'declined', timeoutMs: 500 });
    await run.until(/Approve this connection for worker "local"\? /);
    run.input.write('n\n');
    await run.until(/Not approved\. Approve later with:\n/);
    const pairing = await beginPairing(url, { redirect: 'http://localhost:43162/callback', clientName: 'stand-in client' });
    await run.until(new RegExp(`code\\s+${pairing.code}`));
    run.out = run.out.slice(run.out.lastIndexOf(pairing.code));
    await run.until(/Approve this connection for worker "local"\? /);
    run.input.write('y\n');
    await workJob(url, await pairing.complete(), jobId, { claimant: 'stand-in', report: 'bridge first report' });
    await run.until(/Is this answer right\?[^\n]*\[y\/N\] /);
    run.input.write('n\n');
    await run.until(/Not recorded\. Decide later while the bridge runs:\n/);
    run.input.end();
    assert.deepEqual(await run.finished, {});
    const home = `DALAN_HOME=${run.home}`, cli = ['node', path.resolve(dalanBin)];
    const stdout = run.fullOut;
    const commands = commandLines(stdout).map(argvOf);
    assert.deepEqual(commands, [
      [home, ...cli, 'worker', 'run', 'local', '--', 'claude', '-p', '--allowedTools', 'Bash', '--permission-mode', 'acceptEdits'],
      [...cli, 'try', '--home', run.home, '--callback', 'PATTERN'],
      [home, ...cli, 'connect', 'approve', declined.code, '--worker', 'local', '--confirm-redirect', 'http://localhost:43161/callback'],
      [home, ...cli, 'decide', jobId, 'accepted'],
      ['claude', 'mcp', 'add', 'dalan', '--env', home, '--', ...cli, 'mcp'],
      ['claude', 'mcp', 'remove', 'dalan', '--scope', 'local'], // only when this folder has an earlier trial's entry
      [home, ...cli, 'worker', 'allow', 'local', 'OWNER/REPO'],
      ['claude', 'mcp', 'remove', 'dalan', '--scope', 'local'], // as the trial ends
    ]);
    assertNoLooseCommands(stdout);
  } finally { await run.close(); }
});

// The owner is shown code A, someone starts B, and the owner answers y to A. A is approved, because that is the code the
// owner compared. B is asked for itself, with a warning, and gets nothing without its own answer.
