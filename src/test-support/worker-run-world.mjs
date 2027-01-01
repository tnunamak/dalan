import { execFile, execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { after } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { markTestHuman } from '../human-confirmation.mjs';
import { defaultPath } from '../paths.mjs';
import { githubCloneOverrideKey } from '../projects.mjs';
import { fixtureListening, listenFixtureLoopback } from './port.mjs';
import { stopChild } from './process.mjs';
import { scratchDir } from './scratch.mjs';
import { childOutput, every, until } from './until.mjs';

const node = process.execPath;
// The whole round trip of `dalan worker run`, against a private bridge. The runner is the real program, started as a person
// starts it, with its own HOME. Its repository is on a git host that asks for a password, which only the person's git
// configuration has. In front of the bridge sits a proxy that can lose one answer on the way back.
export const bin = fileURLToPath(new URL('../../bin/dalan.mjs', import.meta.url));
export const PATCHED = 'one more line';
const AGENT = `
import fs from 'node:fs';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
const text = process.argv.at(-1), mode = /mode:([a-z]+)/.exec(text)?.[1], seen = process.env.SEEN;
const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 1 << 26 });
const edit = () => fs.appendFileSync('README.md', '${PATCHED}\\n');
const summary = () => console.log('# tests 2\\n# pass 2\\n# fail 0\\n# skipped 0');
if (!mode) console.log('The trial job is done. bridge first report'); // the words that the trial's job asks for
if (mode === 'edit') { edit(); console.log('I added a line.'); }
// Agents find their folder in different ways. Each of these edits where it believes the work is.
if (mode === 'place') {
  const how = /finds:(\\S+)/.exec(text)[1];
  const top = () => git('rev-parse', '--show-toplevel').trim();
  process.chdir(how === 'cwd' ? '.' : how === 'git' ? top() : process.env[how] ?? '.');
  edit(); console.log('I worked in ' + process.cwd());
}
if (mode === 'script') process.exit(spawnSync('sh', ['-c', /^BEGIN\\n([\\s\\S]*?)\\nEND$/m.exec(text)[1]], { stdio: 'inherit' }).status ?? 1);
if (mode === 'answer') console.log('The answer is 4.');
if (mode === 'echo') console.log(text);
if (mode === 'hold') { fs.writeFileSync(seen + '/pid', String(process.pid)); setInterval(() => { if (fs.existsSync(seen + '/go')) { console.log('Done holding.'); process.exit(0); } }, 50); }
if (mode === 'keep') { edit(); fs.writeFileSync(seen + '/pid', String(process.pid)); setInterval(() => { if (fs.existsSync(seen + '/go')) { console.log('I added a line.'); process.exit(0); } }, 50); }
if (mode === 'nothing') console.log('I looked and did nothing.');
if (mode === 'limit') console.log("You've hit your session limit · resets 3:45pm");
// OpenCode 2 at its limit: its model's name, then the message, and it ends with an error. 'limitlate' is that in the middle of the work.
if (mode === 'limiterror' || mode === 'limitlate') setTimeout(() => { console.error('> build · some-model\\n\\nError: Free usage limit reached. Connect a provider or switch models.'); process.exit(1); }, mode === 'limitlate' ? 3500 : 0);
if (mode === 'quota') console.log('The free quota of this account is used up.');
if (mode === 'fail') { console.error('You have used up your free quota.'); process.exit(3); }
if (mode === 'killed') fs.writeSync(2, 'File not found\\n'), process.kill(process.pid, 'SIGKILL');
// Two programs, each below half of the 400 MB that a test pretends, together above it.
if (mode === 'heavy') {
  const hold = 'const b = Buffer.alloc(130 * 1024 ** 2, 1); setInterval(() => b[0]++, 1000);';
  spawn(process.execPath, ['-e', hold], { stdio: 'ignore' }); console.log('heavy work'); eval(hold);
}
if (mode === 'stubborn') { process.on('SIGTERM', () => {}); console.log('still here'); setInterval(() => {}, 1000); }
if (mode === 'crash') setTimeout(() => { console.error('It broke half way.'); process.exit(3); }, 3500);
// OpenCode 1 at its limit: a line in its log, no word, no end. 'loglimit' is that; in 'logon' its log then shows an answer. In 'loglate' the
// limit comes in the middle of the work. In 'logcopy'
// a tool prints such a line from another run.
if (mode?.startsWith('log')) {
  const line = (run, rest) => console.error('timestamp=2026-01-01T00:00:00.000Z level=INFO run=' + run + ' ' + rest);
  const limit = 'message="stream error" providerID=opencode modelID=m session.id=s small=false agent=build mode=primary error.error="AI_APICallError: Free usage limit reached. Private words of the log."';
  if (process.env.OPENCODE_PRINT_LOGS !== '1') { console.log('the log was not asked for'); process.exit(4); }
  line('aaaa1111', 'message=loop session.id=s step=0');
  if (mode === 'logcopy') { line('bbbb2222', limit); setTimeout(() => console.log('The copied line is no limit.'), 2500); }
  else if (mode === 'loglate') { line('aaaa1111', 'message=loop session.id=s step=1'); setTimeout(() => line('aaaa1111', limit), 3300); setInterval(() => {}, 1000); }
  else {
    line('aaaa1111', limit);
    if (mode === 'logon') setTimeout(() => { line('aaaa1111', 'message=loop session.id=s step=1'); }, 200), setTimeout(() => console.log('Another model answered.'), 2500);
    else {
      // The output ends inside a log line.
      process.stderr.write('timestamp=2026-01-01T00:00:00.000Z level=INFO run=aaaa1111 message="Private words of the log');
      setInterval(() => {}, 1000);
    }
  }
}
// Quotes a limit message from its job as all that it has said so far, while it runs one tool after another.
if (mode === 'quoting') {
  console.log('Free usage limit reached. Connect a provider or switch models.');
  setInterval(() => spawn('sleep', ['1'], { stdio: 'ignore' }), 100);
  setTimeout(() => { console.log('That is what the file says.'); process.exit(0); }, 3000);
}
if (mode === 'silent') setInterval(() => { if (fs.existsSync(seen + '/go')) { console.log('I was thinking.'); process.exit(0); } }, 50);
if (mode === 'silentwork') { setTimeout(() => fs.writeFileSync('new.txt', 'work\\n'), 300); setTimeout(() => console.log('I wrote a file.'), 2500); }
// Claude Code: a transcript in its own settings folder, named after the folder that it works in; its words come at the end.
if (mode === 'transcript') {
  const dir = process.env.HOME + '/.claude/projects/' + process.cwd().replace(/[^A-Za-z0-9]/g, '-');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(dir + '/s.jsonl', '{"type":"assistant"}\\n');
  setTimeout(() => console.log('I read the files.'), 2500);
}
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

export const collected = stream => { let text = ''; stream.on('data', chunk => { text += chunk; }); return () => text; };

// `first` and `second` are added to the two workers' settings before the bridge starts; `files` to the repository;
// `server` to the bridge's Node options; `submodules` (name: commit) to the repository, with no place to get them from. A `legacy` bridge has no workers.json: its one worker is "dot".
export async function build(first = {}, files = {}, { second = {}, server: serverArgs = [], legacy = false, submodules = {} } = {}) {
  const home = scratchDir('wr-home-'), user = scratchDir('wr-user-'), host = scratchDir('wr-host-'), seen = scratchDir('wr-seen-');
  markTestHuman(home); markTestHuman(user);
  const source = path.join(host, 'source');
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@localhost', ...args], { encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main', source);
  fs.writeFileSync(path.join(source, 'README.md'), '# Hello\n');
  fs.writeFileSync(path.join(source, '.env'), 'WITHHELD_VALUE=do-not-copy-me\n');
  for (const [name, bytes] of Object.entries(files)) fs.writeFileSync(path.join(source, name), bytes);
  git('-C', source, 'add', '-A', '-f');
  for (const [name, commit] of Object.entries(submodules)) git('-C', source, 'update-index', '--add', '--cacheinfo', `160000,${commit},${name}`);
  git('-C', source, 'commit', '-qm', 'one');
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

  // `lose` drops one answer of a tool, `silent` every answer of it, `unsent` never lets a call of it reach Dalan, and
  // `refuse` makes Dalan seem to say no.
  // `answers` gives what a tool is answered instead: an HTTP status, or a result.
  const lose = new Set(), lost = [], silent = new Set(), unsent = new Set(), refuse = new Set(), answers = new Map();
  let bridgePort;
  const front = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      let tool, id;
      try { const message = JSON.parse(body); if (message.method === 'tools/call') { tool = message.params.name; id = message.id; } } catch {}
      if (unsent.has(tool)) { res.destroy(); return; }
      const instead = answers.get(tool);
      if (instead?.status) { res.writeHead(instead.status); res.end('the test says no'); return; }
      if (instead) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(instead.result) }] } }));
        return;
      }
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

  // Installed as npm installs it: the texts name the command `dalan`.
  const installed = scratchDir('wr-bin-');
  fs.symlinkSync(bin, path.join(installed, 'dalan'));
  const shared = { PATH: `${installed}${path.delimiter}${process.env.PATH}`, ...Object.fromEntries(['TMPDIR', 'NODE_OPTIONS'].filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]])), DALAN_HOME: home, DALAN_CONSUMER: 'owner-digest' };
  const env = { ...shared, HOME: home, DALAN_AUTH_MODE: 'builtin', DALAN_TEST_OAUTH: '1', DALAN_ENABLE_WORKSPACE: '1', DALAN_WORKSPACE_ROOT: path.join(home, 'ws'), DALAN_MIN_FREE_BYTES: '1000000', DALAN_PORT: '0', [githubCloneOverrideKey('ex/repo')]: source };
  const cli = async (...args) => (await promisify(execFile)(node, [bin, ...args], { env, encoding: 'utf8' })).stdout;
  const url = `http://127.0.0.1:${frontPort}`;
  if (legacy) await cli('init', '--legacy', '--public-url', url);
  else {
    await cli('init', '--worker', 'w1', '--enable-workspace', '--public-url', url);
    await cli('worker', 'add', 'w2');
    const config = path.join(defaultPath(home, '.config/dot-bridge'), 'workers.json'), workers = JSON.parse(fs.readFileSync(config, 'utf8'));
    Object.assign(workers.workers.w1, first);
    Object.assign(workers.workers.w2, second);
    fs.writeFileSync(config, JSON.stringify(workers));
  }
  const server = spawn(node, [...serverArgs, fileURLToPath(new URL('../server.mjs', import.meta.url))], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  cleanups.push(() => stopChild(server, { graceMs: 5000 }));
  bridgePort = await fixtureListening(server, { timeout: 60_000 });
  if (!legacy) await cli('worker', 'allow', 'w1', 'ex/repo');
  // Settings that another setup left in the person's own home. They are not this bridge's and must not matter.
  fs.mkdirSync(path.join(user, '.config', 'dot-bridge'), { recursive: true });
  fs.writeFileSync(path.join(user, '.config', 'dot-bridge', 'submission-policy.json'), '{}');
  const agent = path.join(user, 'agent.mjs');
  fs.writeFileSync(agent, AGENT);

  const runnerFiles = path.join(defaultPath(home, '.local/share/dot-bridge'), 'worker-run', 'w1');
  return {
    home, user, seen, sha, lose, lost, silent, unsent, refuse, answers, cli, gitConfig, runnerFiles, command: [node, agent],
    url, cliEnv: env,
    env: { ...shared, HOME: user, SEEN: seen, DALAN_TEST_WORKER_RUN_MS: '100', USER_GIT_CONFIG: path.join(user, '.gitconfig'),
      NODE_OPTIONS: `${shared.NODE_OPTIONS ?? ''} --import=data:text/javascript,process.env.GIT_CONFIG_GLOBAL=process.env.USER_GIT_CONFIG` },
    secret: () => /^BRIDGE_PATH_SECRET=(.+)$/m.exec(fs.readFileSync(path.join(defaultPath(home, '.config/dot-bridge'), 'env'), 'utf8'))[1],
    // `worker: null` sends without naming one, so Dalan may give the job to another one later.
    async send(t, mode, extra = { inputs: [{ github_repo: 'ex/repo', base_sha: sha }], scope_paths: ['.'], execution_scope: 'implementation' }, worker = 'w1') {
      const id = `req_${/^\w+/.exec(mode)[0]}_${randomUUID().slice(0, 8)}`, file = path.join(home, `${id}.json`);
      fs.writeFileSync(file, JSON.stringify({ schema_version: 1, request_id: id, brief: `mode:${mode}`, expected_output: 'A result.', ...extra }));
      await cli('submit', ...(worker ? ['--worker', worker] : []), '--execution', 'none', '--deliver', 'none', '--exclude-sensitive', '--file', file, '--json');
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
export const world = () => built ??= build();
export const cleanups = [];
after(async () => { for (const clean of cleanups.reverse()) await clean(); });

// Starts the runner and collects what it prints. Whatever the test does, it is stopped with its command.
export function runner(t, w, { worker = 'w1', options = [], env = {}, cwd, launcher = bin } = {}) {
  const child = spawn(node, [launcher, 'worker', 'run', worker, ...options, '--', ...w.command], { cwd, env: { ...w.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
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
export const pidOfCommand = async w => {
  const file = path.join(w.seen, 'pid');
  await until(() => fs.existsSync(file) && fs.readFileSync(file, 'utf8') !== '', every(20), { timeoutMs: 60_000, label: 'the command to start' });
  const pid = Number(fs.readFileSync(file, 'utf8'));
  fs.rmSync(file);
  return pid;
};
export const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
export const jobFolders = w => fs.readdirSync(path.join(w.runnerFiles, 'jobs'));
