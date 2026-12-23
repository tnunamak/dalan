// `dalan worker run`: the command it starts is proved ended (or said not to be) before the next job.
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { resolveHelp } from './cli-help.mjs';
import { markTestHuman } from './human-confirmation.mjs';
import { defaultPath } from './paths.mjs';
import { githubCloneOverrideKey } from './projects.mjs';
import { fixtureListening, listenFixtureLoopback, reservedPort } from './test-support/port.mjs';
import { stopChild } from './test-support/process.mjs';
import { scratchDir } from './test-support/scratch.mjs';
import { childOutput, every, until } from './test-support/until.mjs';
import { bootId, endCommand, startCommand, whatIsLeft } from './worker-command.mjs';
import { commandEnv, jobText, parseRunArgs, patchPieces, runWorker } from './worker-run.mjs';

const node = process.execPath;
// A process that ignores the polite signals, and says when it is ready to do so.
const STUBBORN = "process.on('SIGTERM',()=>{});process.on('SIGHUP',()=>{});console.log('ready '+process.pid);setInterval(()=>{},1000)";
// A command that starts a stubborn process, and then stays or ends. `detached` takes the process out of the group.
const startsOne = ({ stays, detached = false }) => `const c=require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(STUBBORN)}],{stdio:['ignore','inherit','inherit'],detached:${detached}});c.unref();${stays ? 'setInterval(()=>{},1000)' : ''}`;

const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const gone = pid => until(() => !alive(pid), every(20), { timeoutMs: 10_000, label: `process ${pid} to end` });
const lineFrom = async (child, pattern) => {
  let text = '', found;
  child.stdout.on('data', chunk => { text += chunk; });
  await until(() => (found = pattern.exec(text)) !== null, childOutput(child), { timeoutMs: 20_000, label: String(pattern) });
  return found;
};
// Starts `script` as a command and resolves once its stubborn process is ready. Whatever the test does, nothing is left.
async function started(t, script) {
  const run = startCommand([node, '-e', script], { cwd: process.cwd(), env: process.env, marker: randomUUID() });
  t.after(async () => { await endCommand(run.record, { own: true, graceMs: 100 }); });
  const [, pid] = await lineFrom(run.child, /ready (\d+)/);
  return { ...run, stubborn: Number(pid) };
}
const quickly = { graceMs: 300, killMs: 10_000, everyMs: 20 };

test('a process that ignores the signal is killed, and only then is the command said to be over', async t => {
  const run = await started(t, startsOne({ stays: true }));
  assert.equal(whatIsLeft(run.record, { own: true }).state, 'running');
  assert.deepEqual(await endCommand(run.record, { own: true, ...quickly }), { ended: true });
  assert.equal(alive(run.stubborn), false);
});

test('a process that outlives the first one is still found and stopped, also by a later run', async t => {
  const run = await started(t, startsOne({ stays: false }));
  await gone(run.record.pid);
  const left = whatIsLeft(run.record, { own: process.platform !== 'linux' });
  assert.deepEqual(left.pids, [run.stubborn]);
  assert.deepEqual(await endCommand(run.record, { own: process.platform !== 'linux', ...quickly }), { ended: true });
  assert.equal(alive(run.stubborn), false);
});

test('a process that leaves the group is found by its mark', { skip: process.platform !== 'linux' && 'the mark is read on Linux only' }, async t => {
  const run = await started(t, startsOne({ stays: true, detached: true }));
  assert.ok(whatIsLeft(run.record, { own: true }).pids.includes(run.stubborn));
  assert.deepEqual(await endCommand(run.record, { own: true, ...quickly }), { ended: true });
  assert.equal(alive(run.stubborn), false);
});

test('a command whose starter was killed is stopped from the saved record alone', async t => {
  const starter = spawn(node, ['--input-type=module', '-e', `
    import { startCommand } from ${JSON.stringify(new URL('./worker-command.mjs', import.meta.url).href)};
    const run = startCommand([process.execPath, '-e', ${JSON.stringify(STUBBORN)}], { cwd: process.cwd(), env: process.env, marker: '${randomUUID()}' });
    run.child.stdout.once('data', () => console.log('record ' + JSON.stringify(run.record)));
  `], { stdio: ['ignore', 'pipe', 'inherit'] });
  const record = JSON.parse((await lineFrom(starter, /record (.*)\n/))[1]);
  t.after(async () => { await endCommand(record, { graceMs: 100 }); });
  starter.kill('SIGKILL');
  await gone(starter.pid);
  assert.equal(alive(record.pid), true, 'the command goes on without its starter');
  assert.deepEqual(await endCommand(record, quickly), { ended: true });
  assert.equal(alive(record.pid), false);
});

test('the record is written before the command starts, and the command is found from each form of it', async t => {
  const noted = [];
  const run = startCommand([node, '-e', STUBBORN], { cwd: process.cwd(), env: process.env, marker: randomUUID(), note: record => noted.push({ ...record }) });
  t.after(async () => { await endCommand(run.record, { own: true, graceMs: 100 }); });
  await lineFrom(run.child, /ready (\d+)/);
  assert.deepEqual(noted.map(record => [record.pid, Boolean(record.start)]), [[null, false], [run.child.pid, false], [run.child.pid, true]]);
  // Killed between the start and the first note after it: only the mark is known. Without /proc that proves nothing.
  assert.equal(whatIsLeft(noted[0]).state, process.platform === 'linux' ? 'running' : 'unknown');
  assert.equal(whatIsLeft(noted[0], { platform: 'darwin' }).state, 'unknown');
  assert.deepEqual(await endCommand(noted[process.platform === 'linux' ? 0 : 2], quickly), { ended: true });
  assert.equal(alive(run.child.pid), false);
});

test('what cannot be matched to the saved record is left alone and reported', async t => {
  const run = await started(t, startsOne({ stays: false }));
  await gone(run.record.pid);
  // Where the mark cannot be read (macOS), a later run cannot prove that this process is the command's.
  const left = await endCommand(run.record, { platform: 'darwin', ...quickly });
  assert.equal(left.ended, false);
  assert.deepEqual(left.pids, [run.stubborn]);
  assert.equal(alive(run.stubborn), true, 'nothing was signalled');
});

test('a number that another process has now, or a restart of the computer, signals nothing', async t => {
  const run = await started(t, startsOne({ stays: true }));
  const other = { ...run.record, marker: randomUUID() };
  assert.deepEqual(await endCommand({ ...other, start: `${run.record.start}0` }, quickly), { ended: true });
  if (bootId()) assert.deepEqual(await endCommand({ ...other, boot: randomUUID() }, quickly), { ended: true });
  assert.equal(alive(run.record.pid), true);
  assert.equal(alive(run.stubborn), true);
});

// From here on: the whole round trip, against a private bridge. The runner is the real program, started as a person
// starts it, with its own HOME. Its repository is on a git host that asks for a password, which only the person's git
// configuration has. In front of the bridge sits a proxy that can lose one answer on the way back.
const bin = fileURLToPath(new URL('../bin/dalan.mjs', import.meta.url));
const PATCHED = 'one more line';
const AGENT = `
import fs from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
const text = process.argv.at(-1), mode = /mode:([a-z]+)/.exec(text)?.[1], seen = process.env.SEEN;
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 1 << 26 });
const edit = () => fs.appendFileSync('README.md', '${PATCHED}\\n');
const summary = () => console.log('# tests 2\\n# pass 2\\n# fail 0\\n# skipped 0');
if (!mode) console.log('The trial job is done.');
if (mode === 'edit') { edit(); console.log('I added a line.'); }
if (mode === 'answer') console.log('The answer is 4.');
if (mode === 'echo') console.log(text);
if (mode === 'hold') { fs.writeFileSync(seen + '/pid', String(process.pid)); setInterval(() => { if (fs.existsSync(seen + '/go')) { console.log('Done holding.'); process.exit(0); } }, 50); }
if (mode === 'nothing') console.log('I looked and did nothing.');
if (mode === 'fail') { console.error('You have used up your free quota.'); process.exit(3); }
if (mode === 'crash') setTimeout(() => { console.error('It broke half way.'); process.exit(3); }, 3500);
if (mode === 'wait') { console.log('working on it'); fs.writeFileSync(seen + '/pid', String(process.pid)); setInterval(() => {}, 1000); }
if (mode === 'look') {
  const files = fs.readdirSync('..', { recursive: true }).map(name => '../' + name).filter(name => fs.statSync(name).isFile()).map(name => fs.readFileSync(name, 'latin1'));
  const frames = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'agent', version: '1' } } },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'dalan_submit', arguments: {} } },
  ];
  const plugin = spawnSync(process.execPath, [${JSON.stringify(bin)}, 'mcp'], { input: frames.map(frame => JSON.stringify(frame) + '\\n').join(''), encoding: 'utf8', timeout: 30000 });
  fs.writeFileSync(seen + '/look.json', JSON.stringify({ env: process.env, plugin: plugin.stdout, listed: fs.readdirSync('.'),
    objects: git('cat-file', '--batch-all-objects', '--batch'), files }));
  edit(); summary();
  console.log('token=' + 'ghp_' + 'a1B2'.repeat(9));
}
`;

const collected = stream => { let text = ''; stream.on('data', chunk => { text += chunk; }); return () => text; };

// `first` is added to the first worker's settings before the bridge starts.
async function build(first = {}) {
  const home = scratchDir('wr-home-'), user = scratchDir('wr-user-'), host = scratchDir('wr-host-'), seen = scratchDir('wr-seen-');
  markTestHuman(home); markTestHuman(user);
  const source = path.join(host, 'source');
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@localhost', ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main', source);
  fs.writeFileSync(path.join(source, 'README.md'), '# Hello\n');
  fs.writeFileSync(path.join(source, '.env'), 'WITHHELD_VALUE=do-not-copy-me\n');
  git('-C', source, 'add', '-A', '-f'); git('-C', source, 'commit', '-qm', 'one');
  const sha = git('-C', source, 'rev-parse', 'HEAD');
  git('clone', '-q', '--bare', source, path.join(host, 'ex', 'repo'));
  git('-C', path.join(host, 'ex', 'repo'), 'config', 'uploadpack.allowAnySHA1InWant', 'true');

  const gitHost = http.createServer((req, res) => {
    if (req.headers.authorization !== `Basic ${Buffer.from('me:word').toString('base64')}`) { res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="git"' }); res.end(); return; }
    const url = new URL(req.url, 'http://x');
    const cgi = spawn('git', ['http-backend'], { stdio: ['pipe', 'pipe', 'inherit'], env: { PATH: process.env.PATH, GIT_PROJECT_ROOT: host, GIT_HTTP_EXPORT_ALL: '1', PATH_INFO: url.pathname, QUERY_STRING: url.search.slice(1), REQUEST_METHOD: req.method, REMOTE_USER: 'me', CONTENT_TYPE: req.headers['content-type'] ?? '', HTTP_CONTENT_ENCODING: req.headers['content-encoding'] ?? '', GIT_PROTOCOL: req.headers['git-protocol'] ?? '' } });
    req.pipe(cgi.stdin);
    const chunks = [];
    cgi.stdout.on('data', chunk => chunks.push(chunk));
    cgi.on('close', () => {
      const all = Buffer.concat(chunks), at = all.indexOf('\r\n\r\n'), headers = {};
      let status = 200;
      for (const line of all.subarray(0, at).toString().split('\r\n')) {
        const [key, value] = line.split(': ');
        if (key === 'Status') status = Number.parseInt(value, 10); else headers[key] = value;
      }
      res.writeHead(status, headers); res.end(all.subarray(at + 4));
    });
  });
  cleanups.push(() => { gitHost.closeAllConnections(); gitHost.close(); });
  const gitPort = await listenFixtureLoopback(gitHost);
  const gitConfig = helper => fs.writeFileSync(path.join(user, '.gitconfig'), [
    `[url "http://127.0.0.1:${gitPort}/"]`, '\tinsteadOf = https://github.com/', '\tinsteadOf = git@github.com:',
    ...(helper ? ['[credential]', '\thelper = "!f() { echo username=me; echo password=word; }; f"'] : []), ''].join('\n'));
  gitConfig(true);

  // `lose` drops one answer of a tool, `silent` every answer of it, and `refuse` makes Dalan seem to say no.
  const lose = new Set(), lost = [], silent = new Set(), refuse = new Set();
  let bridgePort;
  const front = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      let tool, id;
      try { const message = JSON.parse(body); if (message.method === 'tools/call') { tool = message.params.name; id = message.id; } } catch {}
      if (refuse.has(tool)) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: 'the test says no' }] } }));
        return;
      }
      const up = http.request({ host: '127.0.0.1', port: bridgePort, path: req.url, method: req.method, headers: req.headers }, answer => {
        // The bridge has done the work; only its answer is lost.
        if (lose.delete(tool) || silent.has(tool)) { lost.push(tool); answer.resume(); answer.on('end', () => res.destroy()); return; }
        res.writeHead(answer.statusCode, answer.headers); answer.pipe(res);
      });
      up.on('error', () => res.destroy());
      up.end(body);
    });
  });
  cleanups.push(() => { front.closeAllConnections(); front.close(); });
  const frontPort = await listenFixtureLoopback(front);

  const shared = { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, NODE_OPTIONS: process.env.NODE_OPTIONS, DALAN_HOME: home, DALAN_CONSUMER: 'owner-digest' };
  const env = { ...shared, HOME: home, DALAN_AUTH_MODE: 'builtin', DALAN_TEST_OAUTH: '1', DALAN_ENABLE_WORKSPACE: '1', DALAN_WORKSPACE_ROOT: path.join(home, 'ws'), DALAN_MIN_FREE_BYTES: '1000000', DALAN_PORT: '0', [githubCloneOverrideKey('ex/repo')]: source };
  const cli = async (...args) => (await promisify(execFile)(node, [bin, ...args], { env, encoding: 'utf8' })).stdout;
  await cli('init', '--worker', 'w1', '--enable-workspace', '--public-url', `http://127.0.0.1:${frontPort}`);
  await cli('worker', 'add', 'w2');
  const config = path.join(defaultPath(home, '.config/dot-bridge'), 'workers.json'), workers = JSON.parse(fs.readFileSync(config, 'utf8'));
  Object.assign(workers.workers.w1, first);
  fs.writeFileSync(config, JSON.stringify(workers));
  const server = spawn(node, [fileURLToPath(new URL('./server.mjs', import.meta.url))], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  cleanups.push(() => stopChild(server, { graceMs: 5000 }));
  bridgePort = await fixtureListening(server, { timeout: 60_000 });
  await cli('worker', 'allow', 'w1', 'ex/repo');
  // Settings that another setup left in the person's own home. They are not this bridge's and must not matter.
  fs.mkdirSync(path.join(user, '.config', 'dot-bridge'), { recursive: true });
  fs.writeFileSync(path.join(user, '.config', 'dot-bridge', 'submission-policy.json'), '{}');
  const agent = path.join(user, 'agent.mjs');
  fs.writeFileSync(agent, AGENT);

  const runnerFiles = path.join(defaultPath(home, '.local/share/dot-bridge'), 'worker-run', 'w1');
  return {
    home, user, seen, sha, lose, lost, silent, refuse, cli, gitConfig, runnerFiles, command: [node, agent],
    env: { ...shared, HOME: user, SEEN: seen, DALAN_TEST_WORKER_RUN_MS: '100', USER_GIT_CONFIG: path.join(user, '.gitconfig'),
      NODE_OPTIONS: `${shared.NODE_OPTIONS} --import=data:text/javascript,process.env.GIT_CONFIG_GLOBAL=process.env.USER_GIT_CONFIG` },
    secret: () => /^BRIDGE_PATH_SECRET=(.+)$/m.exec(fs.readFileSync(path.join(defaultPath(home, '.config/dot-bridge'), 'env'), 'utf8'))[1],
    async send(t, mode, extra = { inputs: [{ github_repo: 'ex/repo', base_sha: sha }], scope_paths: ['.'], execution_scope: 'implementation' }) {
      const id = `req_${mode}_${randomUUID().slice(0, 8)}`, file = path.join(home, `${id}.json`);
      fs.writeFileSync(file, JSON.stringify({ schema_version: 1, request_id: id, brief: `mode:${mode}`, expected_output: 'A result.', ...extra }));
      await cli('submit', '--worker', 'w1', '--execution', 'none', '--deliver', 'none', '--exclude-sensitive', '--file', file, '--json');
      // A job that a test leaves in the queue must not reach the next test.
      t.after(() => cli('cancel', id).catch(() => {}));
      return id;
    },
    job: async id => JSON.parse(await cli('get', id, '--json', '--peek')),
    async patch(id) {
      const file = path.join(seen, `${id}.patch`);
      await cli('artifact', (await this.job(id)).report.workspace_evidence.patch_artifact.artifact_id, '--output', file);
      return fs.readFileSync(file, 'utf8');
    },
  };
}
let built;
const world = () => built ??= build();
const cleanups = [];
after(async () => { for (const clean of cleanups.reverse()) await clean(); });

// Starts the runner and collects what it prints. Whatever the test does, it is stopped with its command.
function runner(t, w, { worker = 'w1', options = [], env = {} } = {}) {
  const child = spawn(node, [bin, 'worker', 'run', worker, ...options, '--', ...w.command], { env: { ...w.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  const out = collected(child.stdout), err = collected(child.stderr);
  const exited = new Promise(resolve => child.once('close', (code, signal) => resolve(signal ?? code)));
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGINT');
    const timer = setTimeout(() => child.kill('SIGKILL'), 15_000);
    await exited; clearTimeout(timer);
  });
  const says = pattern => until(() => pattern.test(out() + err()), childOutput(child), { timeoutMs: 60_000, label: String(pattern) })
    .catch(error => { throw new Error(`${error.message}\n${out()}${err()}`); });
  return { child, out, err, exited, says };
}
const pidOfCommand = async w => {
  const file = path.join(w.seen, 'pid');
  await until(() => fs.existsSync(file) && fs.readFileSync(file, 'utf8') !== '', every(20), { timeoutMs: 60_000, label: 'the command to start' });
  const pid = Number(fs.readFileSync(file, 'utf8'));
  fs.rmSync(file);
  return pid;
};
const jobFolders = w => fs.readdirSync(path.join(w.runnerFiles, 'jobs'));

test('a job is taken, done in a new folder with the exact commit, and handed back; one runner for each name', async t => {
  const w = await world(), id = await w.send(t, 'edit'), run = runner(t, w);
  await run.says(/done: 1 file changed, not tested/);
  assert.match(run.out(), /You are letting this program work as "w1"/);
  assert.match(run.out(), /with your own rights, without a sandbox\.\n.*can come from outside/);
  assert.match(run.out(), /^I added a line\.$/m, 'the command speaks on the terminal');
  assert.equal(JSON.parse(await w.cli('connect', 'pending', '--json')).window, null, 'the window it opened is closed again');
  const job = await w.job(id);
  assert.equal(job.status, 'finished');
  assert.match(JSON.stringify(job), /I added a line\./);
  assert.match(await w.patch(id), new RegExp(`\\+${PATCHED}`));
  const second = runner(t, w);
  assert.equal(await second.exited, 1);
  assert.match(second.err(), /already running/);
  run.child.kill('SIGINT');
  assert.equal(await run.exited, 0);
  assert.deepEqual(jobFolders(w), []);
});

test('the command gets no secret of Dalan and no withheld file, cannot send jobs, and its words are only its words', async t => {
  const w = await world(), id = await w.send(t, 'look'), run = runner(t, w, { env: { COPIED_ADDRESS: `http://x/${(await world()).secret()}/mcp` } });
  await run.says(/done: 1 file changed, the worker says: tests passed/);
  const look = JSON.parse(fs.readFileSync(path.join(w.seen, 'look.json'), 'utf8'));
  const signIn = JSON.parse(fs.readFileSync(path.join(w.runnerFiles, 'sign-in.json'), 'utf8'));
  const operator = fs.readFileSync(path.join(defaultPath(w.home, '.config/dot-bridge'), 'operator.key'), 'utf8').trim();
  const everything = JSON.stringify([look.env, look.files, look.objects]);
  for (const secret of [w.secret(), signIn.access_token, signIn.refresh_token, operator]) assert.ok(!everything.includes(secret));
  assert.deepEqual(Object.keys(look.env).filter(key => /^DALAN_(?!TEST_)|BRIDGE/.test(key)), ['DALAN_WORKER_RUN']);
  assert.equal(look.env.HOME, w.user, 'your command keeps your own HOME');
  assert.ok(!look.listed.includes('.env'));
  assert.ok(!look.objects.includes('do-not-copy-me'));
  assert.match(look.plugin, /worker_run_cannot_send/);
  assert.match(look.plugin, /You are the worker; do this work yourself\./);
  assert.ok(!JSON.stringify(await w.job(id)).includes('a1B2a1B2a1B2'), 'the report passed redaction');
});

test('a lost answer to taking a job, to sending its changes and to finishing gives one job, done once', async t => {
  const w = await world(), id = await w.send(t, 'edit');
  for (const tool of ['claim', 'apply_patch', 'finish']) w.lose.add(tool);
  const run = runner(t, w);
  await run.says(/done: 1 file changed/);
  assert.deepEqual(w.lost, ['claim', 'apply_patch', 'finish']);
  assert.equal(run.out().match(/ {2}started$/gm).length, 1);
  const job = await w.job(id);
  assert.equal(job.status, 'finished');
  assert.equal(job.timing.attempts.length, 1);
  assert.equal((await w.patch(id)).split(`+${PATCHED}`).length, 2, 'the change is there once');
});

test('a sign-in older than an hour is renewed, by the clock or when Dalan refuses it', async t => {
  const w = await world(), file = path.join(w.runnerFiles, 'sign-in.json');
  for (const expires_at of [0, Date.now() + 3_000_000]) {
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), access_token: 'no-longer-good', expires_at }));
    await w.send(t, 'answer', { inputs: [], execution_scope: 'read-only' });
    const run = runner(t, w);
    await run.says(/done: answer sent, not tested/);
    assert.doesNotMatch(run.out(), /Signing in/);
    run.child.kill('SIGINT');
    assert.equal(await run.exited, 0);
  }
});

test('Ctrl-C stops the command and hands the job back; after the runner is killed, the next start does both', async t => {
  const w = await world(), id = await w.send(t, 'wait');
  const first = runner(t, w), command = await pidOfCommand(w);
  await first.says(/^working on it$/m); // what the command says is on the terminal while it runs
  assert.equal(alive(command), true);
  first.child.kill('SIGINT');
  assert.equal(await first.exited, 0);
  assert.match(first.out(), /stopped; the job is back in the queue/);
  assert.equal(alive(command), false);
  assert.equal((await w.job(id)).status, 'queued');

  const second = runner(t, w), orphan = await pidOfCommand(w);
  t.after(() => { try { process.kill(orphan, 'SIGKILL'); } catch {} });
  second.child.kill('SIGKILL');
  await second.exited;
  assert.equal(alive(orphan), true, 'the command goes on without the runner');
  const third = runner(t, w);
  await third.says(/An earlier run was cut off\. Its job is back in the queue\./);
  await gone(orphan).catch(error => { throw new Error(`${error.message}\n${third.out()}${third.err()}\n${execFileSync('ps', ['-o', 'pid,ppid,pgid,stat,args', '-p', String(orphan)], { encoding: 'utf8' })}`); });
  const again = await pidOfCommand(w);
  assert.notEqual(again, orphan);
  third.child.kill('SIGINT');
  assert.equal(await third.exited, 0);
  assert.equal(alive(again), false);
  assert.deepEqual(jobFolders(w), []);
});

test('a time limit, a late error and a command that changes nothing leave the job to its sender', async t => {
  const w = await world();
  // A second worker that is allowed for the repository and takes jobs: none of these may reach it.
  await w.cli('worker', 'allow', 'w2', 'ex/repo');
  t.after(() => w.cli('worker', 'deny', 'w2', 'ex/repo'));
  const second = runner(t, w, { worker: 'w2' });
  await second.says(/Waiting for jobs for "w2"/);
  const slow = await w.send(t, 'wait'), run = runner(t, w, { options: ['--max', '5s', '--quiet'] });
  await run.says(/blocked: the command of worker "w1" was stopped at the time limit of 5s\. Sending the job again, to w1 or to another allowed worker, is your choice\./);
  const broken = await w.send(t, 'crash');
  await run.says(/blocked: the command of worker "w1" stopped with an error \(status 3\) after \d+ seconds\./);
  const empty = await w.send(t, 'nothing');
  await run.says(/blocked: the command of worker "w1" ended without changing any file\./);
  assert.doesNotMatch(run.out() + run.err(), /I looked|It broke/, '--quiet keeps the command off the terminal');
  for (const [id, last] of [[slow, 'working on it'], [broken, 'It broke'], [empty, 'I looked and did nothing.']]) {
    // Dalan answers some first reports with "not stored yet"; the job is finished, not left with the worker.
    const job = await w.job(id);
    assert.equal(job.status, 'finished');
    assert.equal(job.report.outcome, 'blocked');
    assert.match(job.report.summary, /^reason: needs_decision, the command of worker "w1" /);
    assert.ok(job.report.summary.includes(`Its last lines:\n${last}`), job.report.summary);
    assert.equal(job.timing.attempts.length, 1);
  }
  assert.doesNotMatch(second.out(), / started$/m);
});

test('a command that ends at once with an error gives the job back, and no job is taken again by itself', async t => {
  const w = await world(), id = await w.send(t, 'fail'), other = await w.send(t, 'edit'), run = runner(t, w);
  assert.equal(await run.exited, 1);
  assert.match(run.out(), /ended at once with an error\. The job is back in the queue.*until you start the runner again\. The command said:\n {2}You have used up your free quota\./);
  assert.match(run.err(), /You have used up your free quota\./);
  assert.equal(run.out().match(/ {2}started$/gm).length, 1);
  for (const job of [await w.job(id), await w.job(other)]) assert.equal(job.status, 'queued');
  assert.equal((await w.job(id)).timing.attempts.length, 1);
});

test('three jobs in a row that fail at once, without an error, stop the runner, which shows the last words', async t => {
  const w = await world(), ids = [];
  for (let i = 0; i < 4; i++) ids.push(await w.send(t, 'nothing'));
  const run = runner(t, w);
  assert.equal(await run.exited, 1);
  assert.equal(run.out().match(/blocked: the command of worker "w1" ended without changing any file/g).length, 3);
  assert.match(run.out(), /Stopped: three jobs in a row failed.*\n {2}I looked and did nothing\./);
  assert.equal((await w.job(ids[3])).status, 'queued');
});

test('a repository that your git sign-in cannot fetch makes the job blocked, and nothing is asked on the terminal', async t => {
  const w = await world();
  w.gitConfig(false);
  t.after(() => w.gitConfig(true));
  const id = await w.send(t, 'edit'), run = runner(t, w);
  await run.says(/blocked: your git sign-in could not fetch ex\/repo/);
  assert.equal((await w.job(id)).report.outcome, 'blocked');
});

const kept = (text, pattern) => pattern.exec(text)?.[1];
const changedFile = folder => fs.readFileSync(path.join(folder, 'work', 'README.md'), 'utf8');

test('when Dalan stops answering and the runner is stopped, the work is kept, also at the next start', async t => {
  const w = await world(), id = await w.send(t, 'edit');
  // The answers about the changes never arrive, as when the service is down while the command finishes.
  w.silent.add('workspace_result');
  t.after(() => w.silent.clear());
  const run = runner(t, w);
  await run.says(/Dalan does not answer\. Trying again\./);
  run.child.kill('SIGINT');
  assert.equal(await run.exited, 0, run.out() + run.err());
  const folder = kept(run.out(), /The work is kept in (.+)$/m);
  assert.match(changedFile(folder), new RegExp(PATCHED));

  w.silent.clear();
  const next = runner(t, w);
  await next.says(/done: 1 file changed/);
  next.child.kill('SIGINT');
  await next.exited;
  assert.equal(kept(next.out(), /The work of that job is kept in (.+)$/m), folder);
  assert.match(changedFile(folder), new RegExp(PATCHED), 'the next start and the next job left it alone');
  assert.deepEqual(jobFolders(w), [path.basename(folder)]);
  assert.equal((await w.job(id)).status, 'finished');
  fs.rmSync(folder, { recursive: true });
});

test('a result that Dalan will not take keeps the work and stops the runner', async t => {
  const w = await world(), id = await w.send(t, 'edit');
  w.refuse.add('finish');
  t.after(() => w.refuse.clear());
  const run = runner(t, w);
  assert.equal(await run.exited, 1, run.out() + run.err());
  assert.match(run.out(), /Dalan would not take the result: .*the test says no/);
  assert.match(run.out(), /no job is taken until you start the runner again\./);
  const folder = kept(run.out(), /The work is kept in (.+)$/m);
  assert.match(changedFile(folder), new RegExp(PATCHED));
  assert.equal(run.out().match(/ {2}started$/gm).length, 1);
  assert.equal((await w.job(id)).status, 'queued');
  fs.rmSync(folder, { recursive: true });
});

test('a job too long for one argument is handed back as one this worker cannot do, then finished as such', async t => {
  const w = await world(), id = await w.send(t, 'edit');
  const stop = new AbortController();
  let text = '';
  const running = runWorker(parseRunArgs(['w1', '--', ...w.command]), { env: w.env, argumentBytes: 100, stop: stop.signal, out: { write: chunk => { text += chunk; if (text.match(/I can't: the job's text is \d+ bytes/g)?.length === 2) stop.abort(); } } });
  assert.equal(await running, 0);
  const job = await w.job(id);
  assert.equal(job.lifecycle_events.find(event => event.type === 'detach').end_context.end_kind, 'tool_unavailable');
  assert.equal(job.report.outcome, 'blocked');
  assert.match(job.report.summary, /^reason: needs_decision, I can't: /);
});

test('a folder that cannot be prepared leaves the job to its sender', async t => {
  const w = await world(), run = runner(t, w), jobs = path.join(w.runnerFiles, 'jobs');
  await run.says(/Waiting for jobs/);
  // A file where the folder for jobs belongs: no job folder can be made.
  fs.rmSync(jobs, { recursive: true, force: true });
  fs.writeFileSync(jobs, '');
  t.after(() => { fs.rmSync(jobs, { force: true }); fs.mkdirSync(jobs, { mode: 0o700 }); });
  const id = await w.send(t, 'edit');
  await run.says(/blocked: the folder could not be prepared: /);
  run.child.kill('SIGINT');
  await run.exited;
  assert.match((await w.job(id)).report.summary, /^reason: needs_decision, the folder could not be prepared: /);
});

test('a note sent during a run does not reach the command, and the sender is told', async t => {
  // With `finish_handoff` Dalan hands the next job over with the answer to a finish, without its text and notes.
  const w = await build({ finish_handoff: true }), readOnly = { inputs: [], execution_scope: 'read-only' };
  const slow = await w.send(t, 'hold', readOnly), next = await w.send(t, 'echo', readOnly);
  fs.rmSync(path.join(w.seen, 'pid'), { force: true }); // an earlier test may have left one
  const run = runner(t, w);
  // Before the second job starts: its command is given this one.
  await w.cli('note', next, 'Use the blue one.');
  await pidOfCommand(w);
  await w.cli('note', slow, 'Mind the title too.');
  // Said in the job while the command still runs.
  // Each look runs a command, so the loop needs no pause.
  let progress = false;
  for (let i = 0; i < 100 && !progress; i++) progress = /The command is running \(\d+ s\)\. A note arrived/.test(JSON.stringify(await w.job(slow)));
  assert.ok(progress, 'the progress note');
  fs.writeFileSync(path.join(w.seen, 'go'), '');
  await run.says(/done: answer sent[^]*done: answer sent/);
  const unread = /A note arrived while the command was running; this worker reads no notes during a run\./;
  const late = await w.job(slow), early = await w.job(next);
  assert.match(late.report.result, unread);
  assert.match(early.report.result, /Notes from the sender:\n- Use the blue one\./);
  assert.doesNotMatch(early.report.result, unread);
});

test('after the sender cancels, the command is stopped and the next job starts within 30 s', async t => {
  const w = await world(), id = await w.send(t, 'wait'), run = runner(t, w), command = await pidOfCommand(w);
  const next = await w.send(t, 'edit');
  const cancelled = Date.now();
  await w.cli('cancel', id);
  await run.says(/cancelled by the sender; the command is stopped/);
  assert.equal(alive(command), false);
  await run.says(/done: 1 file changed/);
  assert.ok(Date.now() - cancelled < 30_000);
  assert.equal((await w.job(next)).status, 'finished');
});

test('a warning that dalan submit gives is printed as words', async t => {
  const w = await world(), id = `req_warn_${randomUUID().slice(0, 8)}`, file = path.join(w.home, `${id}.json`);
  // The test repository has a `.env`, so the submit warns that a file is withheld.
  fs.writeFileSync(file, JSON.stringify({ schema_version: 1, request_id: id, brief: 'mode:answer', expected_output: 'A result.', execution_scope: 'implementation', scope_paths: ['.'], inputs: [{ github_repo: 'ex/repo', base_sha: w.sha }] }));
  t.after(() => w.cli('cancel', id).catch(() => {}));
  const done = await promisify(execFile)(node, [bin, 'submit', '--worker', 'w1', '--execution', 'none', '--deliver', 'none', '--exclude-sensitive', '--file', file, '--json'],
    { env: { ...w.env, HOME: w.home }, encoding: 'utf8' });
  assert.match(done.stderr, /^dalan: WARNING: 1 path\(s\) will be withheld/m);
  assert.doesNotMatch(done.stderr, /\[object Object\]/);
});

test('inside a job the dalan command reads, and refuses what would send work or change a setting', async () => {
  const w = await world();
  const inside = (...words) => spawnSync(node, [bin, ...words], { env: { ...w.env, HOME: w.home, DALAN_WORKER_RUN: 'a-mark' }, encoding: 'utf8' });
  const sends = [['submit', '--worker', 'w1', '--brief', 'x'], ['correct', 'req_12345678', '--brief', 'x'], ['offer'], ['follow'], ['correct-active'],
    ['cancel', 'req_12345678'], ['cancel-if-queued', 'req_12345678'], ['materialize', 'req_12345678'], ['tell', 'x'], ['approve', 'req_12345678'],
    ['worker', 'allow', 'w2', 'ex/repo'], ['worker', 'deny', 'w1', 'ex/repo'], ['worker', 'run', 'w2', '--', 'true'], ['checks', 'enable', 'ex/repo'],
    ['connect', 'start', '--worker', 'w2'], ['connect', 'approve', 'ABCD-1234', '--worker', 'w1'], ['setup'], ['service', 'install']];
  for (const words of sends) {
    const done = inside(...words);
    assert.equal(done.status, 1, words.join(' '));
    assert.match(done.stderr, /^dalan: You are the worker; do this work yourself\.$/m, words.join(' '));
  }
  assert.equal(JSON.parse(inside('cancel', 'req_12345678', '--json').stderr).code, 'worker_run_cannot_send');
  for (const words of [['jobs', '--json'], ['worker', 'list'], ['connect', 'list'], ['submit', '--help']]) {
    const done = inside(...words);
    assert.equal(done.status, 0, `${words.join(' ')}: ${done.stderr}`);
  }
  assert.match(await w.cli('worker', 'list'), /ex\/repo/, 'nothing changed');
});

test('the command line is read as written, and the command gets your environment without Dalan in it', () => {
  assert.deepEqual(parseRunArgs(['a', '--max', '90s', '--', 'x', '--help', '--']), { name: 'a', command: ['x', '--help', '--'], quiet: false, max: '90s', maxMs: 90_000 });
  for (const bad of [[], ['a'], ['a', '--'], ['--', 'x'], ['a', '--max', '1d', '--', 'x'], ['a', '--fast', '--', 'x']]) assert.throws(() => parseRunArgs(bad), /usage: dalan worker run/);
  assert.equal(resolveHelp(['worker', 'run', 'a', '--', 'x', '--help']), null);
  assert.match(resolveHelp(['worker', 'run', '--help']).text, /run NAME/);
  assert.deepEqual(commandEnv({ A: '1', DALAN_HOME: 'h', BRIDGE_PATH_SECRET: 's', URL: 'http://x/s3cret/mcp' }, ['s3cret']), { A: '1' });
  assert.ok(jobText({ brief: '--rm', execution_scope: 'read-only' }).startsWith('A job from Dalan.'));
  assert.deepEqual(patchPieces('diff --git a/x b/x\n1\ndiff --git a/y b/y\n2\n', 30).length, 2);
  assert.throws(() => patchPieces('diff --git a/x b/x\n123456789\n', 10), /too large/);
});

// The sign-in window that `dalan try` holds open, and one that somebody else opened.
async function signedOut(t, w) {
  const file = path.join(w.runnerFiles, 'sign-in.json'), kept = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  fs.rmSync(file, { force: true });
  t.after(async () => { await w.cli('connect', 'stop'); if (kept) fs.writeFileSync(file, kept, { mode: 0o600 }); });
  return file;
}

test('a sign-in window for this worker that is open already is used, and approved by the person', async t => {
  const w = await world(), file = await signedOut(t, w);
  await w.cli('connect', 'stop');
  await w.cli('connect', 'start', '--worker', 'w1');
  const run = runner(t, w);
  await run.says(/Approve this program in another terminal:\n {2}\S.*connect approve .*\nWaiting until \d\d:\d\d\./);
  assert.match(run.out(), /without a sandbox\.\n.*can come from outside/);
  assert.equal(fs.existsSync(file), false, 'it does not approve itself');
  const words = /dalan (connect approve [^\n]*)/.exec(run.out())[1].split(' ').map(word => word.replace(/^'|'$/g, ''));
  await w.cli(...words);
  await run.says(/Waiting for jobs for "w1"/);
  run.child.kill('SIGINT');
  assert.equal(await run.exited, 0);
});

test('a sign-in window for another worker is not used and not touched', async t => {
  const w = await world(), file = await signedOut(t, w);
  await w.cli('connect', 'stop');
  await w.cli('connect', 'start', '--worker', 'w2');
  const run = runner(t, w);
  assert.equal(await run.exited, 1);
  assert.match(run.err(), /^dalan: A sign-in window for "w2" is open until \d\d:\d\d\. .*"dalan connect stop".*\n$/);
  assert.equal(fs.existsSync(file), false);
  const view = JSON.parse(await w.cli('connect', 'pending', '--json'));
  assert.equal(view.window.worker, 'w2');
  assert.deepEqual(view.pending, []);
});

// The real trial, started as a person starts it, and the runner beside it.
async function trial(t, env = {}) {
  const w = await world(), home = scratchDir('wr-try-');
  const child = spawn(node, [bin, 'try', '--local', '--home', home, '--port', String(await reservedPort())], { env: { PATH: process.env.PATH, HOME: w.user, TMPDIR: process.env.TMPDIR, NODE_OPTIONS: process.env.NODE_OPTIONS }, stdio: ['pipe', 'pipe', 'pipe'] });
  const out = collected(child.stdout), err = collected(child.stderr);
  const says = pattern => until(() => pattern.test(out()), childOutput(child), { timeoutMs: 90_000, label: String(pattern) })
    .catch(error => { throw new Error(`${error.message}\n${out()}${err()}`); });
  t.after(async () => { await stopChild(child, { signal: 'SIGINT', graceMs: 15_000 }); });
  await says(/Waiting for your worker\./);
  const run = spawn(node, [bin, 'worker', 'run', 'local', '--', ...w.command], { env: { ...w.env, DALAN_HOME: home, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  const runOut = collected(run.stdout), runErr = collected(run.stderr);
  const exited = new Promise(resolve => run.once('close', (code, signal) => resolve(signal ?? code)));
  t.after(async () => { await stopChild(run, { signal: 'SIGINT', graceMs: 15_000 }); });
  const runSays = pattern => until(() => pattern.test(runOut() + runErr()), childOutput(run), { timeoutMs: 90_000, label: String(pattern) })
    .catch(error => { throw new Error(`${error.message}\n${runOut()}${runErr()}\n--- trial ---\n${out()}`); });
  const signIn = path.join(defaultPath(home, '.local/share/dot-bridge'), 'worker-run', 'local', 'sign-in.json');
  return { child, out, says, run, runOut, runErr, runSays, exited, signIn };
}

test('beside `dalan try --local`, one answer signs the runner in and the trial\'s first job finishes', async t => {
  const both = await trial(t);
  await both.runSays(/Answer y in the terminal where "dalan try" runs\./);
  await both.says(/Approve this connection for worker "local"\?/);
  both.child.stdin.write('y\n');
  await both.runSays(/done: answer sent, not tested/);
  await both.says(/Your worker finished req_.*Report:\nThe trial job is done\./);
  // The trial prints the whole line for the second terminal, with its own home.
  assert.match(both.out(), /^ *DALAN_HOME='?[^ ]*wr-try-[^ ]*'? .* worker run local -- opencode run (?:--standalone )?--auto$/m);
  assert.doesNotMatch(both.runOut(), /type the first|connect approve/, 'one thing to do, not two');
  assert.equal(both.out().match(/Approve this connection/g).length, 1);
});

test('beside `dalan try --local`, an answer of n leaves the runner with no access, and it says so', async t => {
  const both = await trial(t, { DALAN_TEST_WORKER_RUN_SIGN_IN_MS: '20000' });
  await both.says(/Approve this connection for worker "local"\?/);
  both.child.stdin.write('n\n');
  await both.runSays(/No answer yet\..*\n {2}DALAN_HOME=.* connect approve /);
  assert.equal(await both.exited, 1);
  assert.match(both.runErr(), /^dalan: Nobody approved the sign-in in time, so this program has no access to your jobs\..*\n$/);
  assert.equal(fs.existsSync(both.signIn), false);
});
