#!/usr/bin/env node
// A machine that has never had Dalan follows README.md, as a new user would. Run before every release:
//   node scripts/stranger-walk.mjs --package 0.9.106
//   node scripts/stranger-walk.mjs --package ./tnunamak-dalan-X.Y.Z.tgz --steps install,local
// It installs into an empty temporary HOME and runs the README's own commands. It prints one line per step and exits 1
// when any step fails. The `public` step opens a real public route through a relay on the internet.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, stripVTControlCharacters } from 'node:util';
import { beginPairing, workJob } from '../src/demo-worker.mjs';

const PACKAGE = '@tnunamak/dalan';
export const STEPS = ['install', 'local', 'agent', 'public'];
const REPORT = 'bridge first report';

// Every command line inside the README's `sh` blocks.
export function readmeCommands(markdown) {
  return [...markdown.matchAll(/^```sh\r?\n([\s\S]*?)^```/gm)]
    .flatMap(block => block[1].split('\n').map(line => line.trim()))
    .filter(line => line && !line.startsWith('#'));
}

export function readmeCommand(commands, command) {
  if (!commands.includes(command)) throw new Error(`README.md no longer has the command: ${command}`);
  return command;
}

// The path of a connector URL is its password. Any long hex run is hidden too: a secret can be printed without its URL.
export function hideSecrets(text) {
  return String(text)
    .replace(/(https?:\/\/[^\s/"']+\/)(?!<secret>)[^\s/"'<>]+(?=\/mcp\b)/g, '$1<secret>')
    .replace(/[0-9a-f]{64}/g, '<secret>');
}

export const lastLines = (text, count = 20) => hideSecrets(text).replace(/\s+$/, '').split('\n').slice(-count);

const hasTailscale = () => [...(process.env.PATH ?? '').split(path.delimiter).map(dir => path.join(dir, 'tailscale')),
  '/Applications/Tailscale.app/Contents/MacOS/Tailscale'].some(file => fs.existsSync(file));

const readable = raw => stripVTControlCharacters(raw).replace(/\r+\n/g, '\n').replace(/\r/g, '\n');

// Gives the command a real pseudo-terminal, so it behaves as it does for a person. What the walk writes here is typed
// into that terminal, Ctrl-C included. The relay ends the whole process group when the walk ends it.
const PTY_RELAY = `
import os, pty, select, signal, sys
pid, fd = pty.fork()
if pid == 0:
    os.execvp(sys.argv[1], sys.argv[1:])
def end(*_):
    try: os.killpg(pid, signal.SIGKILL)
    except OSError: pass
signal.signal(signal.SIGTERM, end)
watch = [fd, 0]
while True:
    ready = select.select(watch, [], [])[0]
    if fd in ready:
        try: data = os.read(fd, 65536)
        except OSError: break
        if not data: break
        os.write(1, data)
    if 0 in ready:
        data = os.read(0, 4096)
        if data: os.write(fd, data)
        else: watch.remove(0); end()
code = os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1])
sys.exit(code if code >= 0 else 128 - code)
`;

const running = new Set();

// One command with its whole terminal output. `until` waits for a condition on that output, with a limit.
function start(argv, { env, cwd, terminal = false }) {
  const [file, args] = terminal ? ['python3', ['-I', '-c', PTY_RELAY, ...argv]] : [argv[0], argv.slice(1)];
  const child = spawn(file, args, { env, cwd, stdio: ['pipe', 'pipe', 'pipe'] });
  let raw = '', code = null, changed = () => {};
  const session = {
    get text() { return readable(raw); },
    get code() { return code; },
    type: keys => child.stdin.write(keys),
  };
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', chunk => { raw += chunk; changed(); });
  child.stdin.on('error', () => {});
  if (!terminal) child.stdin.end();
  running.add(child);
  session.exit = new Promise(resolve => {
    const done = value => { code = value; running.delete(child); changed(); resolve(value); };
    child.once('error', error => { raw += `${error.message}\n`; done(127); });
    child.once('close', (status, signal) => done(status ?? signal));
  });
  // Resolves with the match. Fails when the command ends without it, or after `ms`.
  session.until = (pattern, ms) => new Promise((resolve, reject) => {
    const settle = (action, value) => { clearTimeout(timer); changed = () => {}; action(value); };
    const timer = setTimeout(() => settle(reject, new Error(`no ${pattern} after ${ms / 1000} s`)), ms);
    changed = () => {
      const match = pattern.exec(session.text);
      if (match) settle(resolve, match);
      else if (code !== null) settle(reject, new Error(`the command ended (${code}) before ${pattern}`));
    };
    changed();
  });
  session.ended = async ms => {
    let timer;
    const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`still running after ${ms / 1000} s`)), ms); });
    try { return await Promise.race([session.exit, late]); }
    finally { clearTimeout(timer); }
  };
  // Ctrl-C first, so the command can remove what it opened; then the process group is ended.
  session.close = async () => {
    if (code !== null) return;
    if (terminal) child.stdin.write('\x03');
    try { await session.ended(30_000); }
    catch { child.kill('SIGTERM'); await session.exit; }
  };
  return session;
}

// Processes that still name this run's HOME. Only this run made that directory, so only this run started them.
const leftIn = home => spawnSync('ps', ['-A', '-ww', '-o', 'pid=,args='], { encoding: 'utf8' }).stdout.split('\n')
  .filter(line => line.includes(`${home}${path.sep}`)).map(line => Number.parseInt(line, 10)).filter(pid => pid > 0 && pid !== process.pid);

const expect = (condition, message) => { if (!condition) throw new Error(message); };
const noStackTrace = text => expect(!/^\s+at .*(:\d+:\d+|node:)/m.test(text), 'a stack trace was printed');

function walker({ spec, home, commands }) {
  const env = {
    ...Object.fromEntries(['PATH', 'TMPDIR', 'LANG', 'LC_ALL'].filter(name => process.env[name]).map(name => [name, process.env[name]])),
    HOME: home, TERM: 'xterm', WALK_PACKAGE: spec,
  };
  // The terminal output a failure is explained with.
  const walk = { output: '' };
  const sessions = [];
  const shell = (script, options) => {
    const session = start(['sh', '-c', script], { env, cwd: home, ...options });
    sessions.push(session);
    return session;
  };
  // The README's PATH line, then the command in the same shell. `exec` sends Ctrl-C to Dalan, not to the shell.
  const pathLine = () => readmeCommand(commands, 'export PATH="$HOME/.local/bin:$PATH"');
  const dalan = (command, options) => shell(`${pathLine()}\nexec ${command}`, options);
  const finish = async (session, ms) => {
    const code = await session.ended(ms);
    noStackTrace(session.text);
    return code;
  };

  const steps = {
    async install() {
      const line = readmeCommand(commands, `npm install -g --prefix "$HOME/.local" ${PACKAGE}`);
      const install = shell(line.replace(PACKAGE, '"$WALK_PACKAGE"'));
      expect(await finish(install, 300_000) === 0, 'npm install failed');
      const version = dalan(readmeCommand(commands, 'dalan --version'));
      expect(await finish(version, 30_000) === 0, 'dalan --version failed');
      const installed = JSON.parse(fs.readFileSync(path.join(home, '.local/lib/node_modules', PACKAGE, 'package.json'), 'utf8')).version;
      expect(version.text.trim().split(/\s+/).includes(installed), `dalan --version did not print the installed version ${installed}`);
      if (/^\d/.test(spec.slice(PACKAGE.length + 1))) expect(spec === `${PACKAGE}@${installed}`, `asked for ${spec} and got ${installed}`);
      const status = dalan('dalan status');
      const code = await finish(status, 60_000);
      expect(typeof code === 'number' && code < 126, `dalan status before setup ended with ${code}`);
    },

    async local() {
      const run = dalan(readmeCommand(commands, 'dalan try --local </dev/null'), { terminal: true });
      const code = await finish(run, 180_000);
      expect(run.text.includes('Self-check passed'), 'no "Self-check passed"');
      expect(run.text.includes('Stopped.'), 'no "Stopped."');
      expect(code === 0, `exit status ${code}`);
    },

    // The person at the terminal, and a scripted MCP client where their agent would be.
    async agent() {
      const run = dalan(readmeCommand(commands, 'dalan try --local'), { terminal: true });
      const [, urlFile] = await run.until(/MCP URL file: (.+)$/m, 120_000);
      const [, jobId] = await run.until(/Job (req_[-\w]+) is queued/, 30_000);
      await run.until(/Waiting for your worker/, 30_000);
      const url = fs.readFileSync(urlFile.trim(), 'utf8').trim();
      const signal = AbortSignal.timeout(120_000);
      const pairing = await beginPairing(url, { redirect: 'http://localhost:43112/callback', clientName: 'stranger walk', signal });
      // The code on the sign-in page must be the code the terminal asks about.
      await run.until(new RegExp(`code\\s+${pairing.code}\\b[\\s\\S]*\\[y/N\\] `), 60_000);
      run.type('y\r');
      await workJob(url, await pairing.complete(), jobId, { claimant: 'stranger-walk', report: REPORT, signal });
      await run.until(new RegExp(`Your worker finished ${jobId}\\. Report:\\s+${REPORT}[\\s\\S]*Accept this result\\? \\[y/N\\] `), 60_000);
      run.type('y\r');
      await run.until(/Recorded as accepted\.[\s\S]*The bridge stays up/, 60_000);
      run.type('\x03');
      const code = await finish(run, 60_000);
      expect(run.text.includes('Stopped.'), 'no "Stopped."');
      expect(code === 0, `exit status ${code}`);
    },

    async public() {
      // An empty HOME hides every route account except Tailscale's, which belongs to the whole machine. Approving its
      // route would publish an address on this person's own tailnet.
      expect(!hasTailscale(), 'this machine has Tailscale, so it is not a new machine; run this step on one without it');
      const run = dalan(readmeCommand(commands, 'dalan try --public'), { terminal: true });
      await run.until(/Use this route\? \[y\/N\]/, 120_000);
      run.type('y\r');
      const [, waiting] = await run.until(/(Waiting for sign-in)|^dalan: /m, 180_000);
      if (!waiting) {
        const ended = await run.ended(30_000).then(() => true, () => false);
        throw new Error(`the public trial did not reach "Waiting for sign-in"${ended ? '' : ', and 30 s after the error the command had not exited'}`);
      }
      run.type('\x03');
      const code = await finish(run, 90_000);
      expect(run.text.includes('Public route removed'), 'no "Public route removed"');
      expect(code === 0, `exit status ${code}`);
    },
  };

  walk.run = async name => {
    sessions.length = 0;
    walk.output = '';
    let failure;
    try { await steps[name](); }
    catch (error) { failure = error; }
    // What the step showed, before the walk's own Ctrl-C adds to it.
    walk.output = sessions.at(-1)?.text ?? '';
    for (const session of sessions) await session.close();
    const left = leftIn(home);
    for (const pid of left) try { process.kill(pid, 'SIGKILL'); } catch { /* it ended by itself */ }
    if (left.length) failure = new Error(`${failure ? `${failure.message}; ` : ''}${left.length} process(es) were left running`);
    if (failure) throw failure;
  };
  return walk;
}

export async function main(argv = process.argv.slice(2), say = line => process.stdout.write(`${line}\n`)) {
  const { values } = parseArgs({ args: argv, options: { package: { type: 'string' }, steps: { type: 'string', default: STEPS.join(',') } } });
  const asked = values.steps.split(',').map(step => step.trim()).filter(Boolean);
  if (!values.package || !asked.length || asked.some(step => !STEPS.includes(step))) {
    process.stderr.write(`usage: node scripts/stranger-walk.mjs --package <version or tarball> [--steps ${STEPS.join(',')}]\n`);
    return 2;
  }
  const spec = /^\d+\.\d+\.\d+/.test(values.package) && !fs.existsSync(values.package)
    ? `${PACKAGE}@${values.package}` : path.resolve(values.package);
  const commands = readmeCommands(fs.readFileSync(new URL('../README.md', import.meta.url), 'utf8'));
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'walk-')));
  const walk = walker({ spec, home, commands });
  const interrupted = () => { for (const child of running) child.kill('SIGTERM'); fs.rmSync(home, { recursive: true, force: true }); process.exit(130); };
  process.once('SIGINT', interrupted).once('SIGTERM', interrupted);
  let failed = 0;
  try {
    // Every other step needs the install, so it always runs first.
    for (const name of STEPS.filter(step => step === 'install' || asked.includes(step))) {
      const started = performance.now();
      const seconds = () => `${((performance.now() - started) / 1000).toFixed(1)} s`;
      try {
        await walk.run(name);
        say(`PASS ${name} ${seconds()}`);
      } catch (error) {
        failed++;
        say(`FAIL ${name} ${seconds()}: ${hideSecrets(error.message)}`);
        for (const line of lastLines(walk.output)) say(`  | ${line}`);
        if (name === 'install') break;
      }
    }
  } finally {
    process.off('SIGINT', interrupted).off('SIGTERM', interrupted);
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  }
  return failed ? 1 : 0;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main();
