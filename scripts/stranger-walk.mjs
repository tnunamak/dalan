#!/usr/bin/env node
// A machine that has never had Dalan follows docs/getting-started.md, as a new user would. Run before every release:
//   node scripts/stranger-walk.mjs --package 0.9.106
//   node scripts/stranger-walk.mjs --package ./tnunamak-dalan-X.Y.Z.tgz --steps install,local
//   node scripts/stranger-walk.mjs --package 0.9.106 --throwaway-account   (a machine or account you will discard)
// It installs into an empty temporary HOME and runs the guide's own commands. It prints one line per step and exits 1
// when any step fails. The `public` step opens a real public route through a relay on the internet.
// The `change` step goes on from there to a patch, on a small public repository that it only reads.
// The `service` step installs a real service, which the system's service manager only reads from the account's own home,
// so it needs --throwaway-account and an account that has no Dalan data.
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, stripVTControlCharacters } from 'node:util';
import { beginPairing, claimQueued, openSession, workJob } from '../src/demo-worker.mjs';

const PACKAGE = '@tnunamak/dalan';
const GUIDE = 'docs/getting-started.md';
export const STEPS = ['install', 'local', 'agent', 'service', 'change', 'public'];
const REPORT = 'bridge first report';
// GitHub's own practice repository: public, three files, and it has a README.md. The walk clones and reads it.
const REPOSITORY = 'octocat/Spoon-Knife';
const MARK = '(edited by the release walk)';

// Every command line inside the guide's `sh` blocks.
export function readmeCommands(markdown) {
  return [...markdown.matchAll(/^```sh\r?\n([\s\S]*?)^```/gm)]
    .flatMap(block => block[1].split('\n').map(line => line.trim()))
    .filter(line => line && !line.startsWith('#'));
}

// A command that takes a long argument is named by how it starts.
export function readmeCommandStarting(commands, start) {
  const found = commands.find(command => command.startsWith(start));
  if (!found) throw new Error(`${GUIDE} no longer has a command that starts with: ${start}`);
  return found;
}

export function readmeCommand(commands, command) {
  if (!commands.includes(command)) throw new Error(`${GUIDE} no longer has the command: ${command}`);
  return command;
}

// The guide's example job file that holds `marker`.
export function readmeJson(markdown, marker) {
  const found = [...markdown.matchAll(/^```json\r?\n([\s\S]*?)^```/gm)].map(block => block[1]).find(block => block.includes(marker));
  if (!found) throw new Error(`${GUIDE} no longer has a JSON example with: ${marker}`);
  return JSON.parse(found);
}

// What a worker sends for "edit the first line": a patch with up to two lines of context.
export function firstLinePatch(file, text) {
  const [first, ...rest] = text.replace(/\n$/, '').split('\n');
  const context = rest.slice(0, 2);
  const size = context.length + 1;
  return [`diff --git a/${file} b/${file}`, `--- a/${file}`, `+++ b/${file}`, `@@ -1,${size} +1,${size} @@`, `-${first}`, `+${first} ${MARK}`, ...context.map(line => ` ${line}`), ''].join('\n');
}

// The path of a connector URL is its password. Any long hex run is hidden too: a secret can be printed without its URL.
export function hideSecrets(text, known = []) {
  let shown = String(text);
  // The values the walk has seen itself, a pairing code also without its dash.
  const values = [...known].flatMap(value => [value, value.replaceAll('-', '')]).filter(value => value.length >= 4);
  for (const value of values.sort((a, b) => b.length - a.length)) shown = shown.replaceAll(value, '<secret>');
  return shown
    .replace(/(https?:\/\/[^\s/"']+\/)(?!<secret>)[^\s/"'<>]+(?=\/mcp\b)/g, '$1<secret>')
    .replace(/[0-9a-f]{64}/g, '<secret>');
}

export const lastLines = (text, count = 20) => hideSecrets(text).replace(/\s+$/, '').split('\n').slice(-count);

// What a trial's route check saw, from its private log: those notes and nothing else of the log. CI logs are public, so
// no path of a URL, no long hex run and no home folder gets through, though a note should never hold one.
export function routeCheckNotes(home, count = 60) {
  const share = path.join(home, '.local/share');
  const read = file => { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } };
  let trials = [];
  try { trials = fs.readdirSync(share).filter(name => name.startsWith('dalan-hosted')); } catch { /* no trial got that far */ }
  return trials.flatMap(name => read(path.join(share, name, 'server.log')).split('\n').filter(line => line.startsWith('route check +')))
    .slice(-count)
    .map(line => hideSecrets(line.replaceAll(home, '~'))
      .replace(/(https?:\/\/[^\s/"']+)\/[^\s"'<>]*(<secret>[^\s"'<>]*)*/g, '$1/<path>')
      .replace(/[0-9a-f]{24,}/gi, '<secret>'));
}

// What Dalan says when it closes a link and tries again. A step that then passes still has a first try to explain.
const SECOND_TRY = 'is trying once more with a new link';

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

// One command with its whole terminal output. `until` waits for a condition on that output, with a limit.
export function start(argv, { env, cwd, terminal = false }) {
  const [file, args] = terminal ? ['python3', ['-I', '-c', PTY_RELAY, ...argv]] : [argv[0], argv.slice(1)];
  // Its own process group: a Ctrl-C at the person's terminal reaches the walk only, and the walk then ends each command.
  const child = spawn(file, args, { env, cwd, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
  let raw = '', code = null, changed = () => {};
  const session = {
    pid: child.pid,
    get text() { return readable(raw); },
    get code() { return code; },
    type: keys => child.stdin.write(keys),
  };
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', chunk => { raw += chunk; changed(); });
  child.stdin.on('error', () => {});
  if (!terminal) child.stdin.end();
  session.exit = new Promise(resolve => {
    const done = value => { code = value; changed(); resolve(value); };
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
  // Ctrl-C first, so the command can remove what it opened; then SIGTERM, then SIGKILL. Says false when it did not end.
  // A terminal's relay ends the command's group on SIGTERM; any other command leads its own group.
  session.close = async (limit = 30_000) => {
    const ended = ms => session.ended(ms).then(() => true, () => false);
    const signal = name => { try { if (terminal) child.kill(name); else process.kill(-child.pid, name); } catch { /* it ended by itself */ } };
    if (code !== null) return true;
    if (terminal) { child.stdin.write('\x03'); if (await ended(limit)) return true; }
    signal('SIGTERM');
    if (await ended(terminal ? 5_000 : limit)) return true;
    signal('SIGKILL');
    if (await ended(5_000)) return true;
    for (const stream of [child.stdin, child.stdout, child.stderr]) stream.destroy();
    child.unref();
    return false;
  };
  return session;
}

// Processes that still name a path of this run. A command line is no proof of who started a process: these are reported,
// never stopped.
const leftIn = marks => {
  const listed = spawnSync('ps', ['-A', '-ww', '-o', 'pid=,args='], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: 10_000, killSignal: 'SIGKILL' });
  if (listed.error || listed.status !== 0) throw new Error(`ps did not answer: ${listed.error?.message ?? `exit ${listed.status}`}`);
  return listed.stdout.split('\n').filter(line => marks.some(mark => line.includes(mark))).map(line => Number.parseInt(line, 10)).filter(pid => pid > 0 && pid !== process.pid);
};

// The units an install of one service folder makes, by the name Dalan gives them.
export const unitOf = folder => `dalan-${createHash('sha256').update(folder).digest('hex').slice(0, 10)}`;
// The version in `@tnunamak/dalan@1.2.3`, or null when the package is a file: a folder's name may begin with a digit too.
export const askedVersion = spec => spec.startsWith(`${PACKAGE}@`) ? spec.slice(PACKAGE.length + 1) : null;
export const ownsUnit = (file, unit) => new RegExp(`^(org\\.dalan\\.)?${unit}(-target|-update|-steward)?\\.(service|timer|socket|plist)$`).test(file);

// What an earlier Dalan left in an account. The walk neither counts such an account as new nor touches it.
export function dalanTraces(home) {
  const data = ['.local/lib/node_modules/@tnunamak/dalan', '.local/share/dalan-service', '.local/share/dalan-one', '.local/share/dalan-trial', '.local/share/dot-bridge', '.config/dot-bridge', '.config/dalan'];
  const units = ['.config/systemd/user', 'Library/LaunchAgents'].flatMap(dir => {
    try { return fs.readdirSync(path.join(home, dir)).filter(name => /dalan|dot-bridge/i.test(name)).map(name => `${dir}/${name}`); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  });
  return [...data.filter(name => fs.existsSync(path.join(home, name))), ...units];
}

const expect = (condition, message) => { if (!condition) throw new Error(message); };
const noStackTrace = text => expect(!/^\s+at .*(:\d+:\d+|node:)/m.test(text), 'a stack trace was printed');

function walker({ spec, home, commands, markdown, account }) {
  // A real account also needs what names its service manager's session.
  const kept = ['PATH', 'TMPDIR', 'LANG', 'LC_ALL', ...(account ? ['USER', 'LOGNAME', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS'] : [])];
  // In a real account other processes name its home, so only what this walk installed is named there.
  const marks = account ? [`${home}/.local/lib/node_modules/${PACKAGE}/`, `${home}/.local/share/dalan`] : [`${home}${path.sep}`];
  const env = {
    ...Object.fromEntries(kept.filter(name => process.env[name]).map(name => [name, process.env[name]])),
    HOME: home, TERM: 'xterm', WALK_PACKAGE: spec,
  };
  // The terminal output a failure is explained with.
  const walk = { output: '', stopping: false, problems: [], secrets: new Set() };
  const sessions = [];
  const run = (argv, options) => {
    const session = start(argv, { env, cwd: home, ...options });
    sessions.push(session);
    return session;
  };
  const shell = (script, options) => {
    expect(!walk.stopping, 'the walk is stopping');
    return run(['sh', '-c', script], options);
  };
  // The guide's PATH line, then the command in the same shell. `exec` sends Ctrl-C to Dalan, not to the shell.
  const pathLine = () => readmeCommand(commands, 'export PATH="$HOME/.local/bin:$PATH"');
  const dalan = (command, options) => shell(`${pathLine()}\nexec ${command}`, options);
  const finish = async (session, ms) => {
    const code = await session.ended(ms);
    noStackTrace(session.text);
    return code;
  };

  // The agent that the person works in puts the failing file in a job, another agent answers with the repaired file, and the tests
  // decide. Both agents are played here: `work` is the other one. Everything between them is Dalan's.
  const fixShop = async (shop, trial, work) => {
    const file = path.join(shop, 'src/cart.js'), broken = fs.readFileSync(file, 'utf8');
    // A failing test prints its own stack trace, so `finish`, which allows none, is for Dalan's commands only.
    const tests = async () => { const run = shell('npm test', { cwd: shop }); const code = await run.ended(60_000); return `${code === 0} ${/pass (\d+)/.exec(run.text)?.[1]}`; };
    expect(await tests() === 'false 1', 'the example project does not start with two failing tests of three');
    const id = `req_${randomUUID()}`, jobFile = path.join(home, 'walk-shop.json');
    fs.writeFileSync(jobFile, JSON.stringify({ schema_version: 1, request_id: id, brief: `npm test fails. Send back src/cart.js, repaired.\n\n${broken}`, inputs: [], expected_output: 'The whole file.', execution_scope: 'read-only' }));
    const inTrial = command => dalan(`env DALAN_HOME='${trial}' dalan ${command}`);
    expect(await finish(inTrial(`submit --worker local --execution none --consumer owner-digest --file '${jobFile}' --json`), 60_000) === 0, 'the job for the example project was not taken');
    const repaired = broken.replace('return total - total * coupon.value / 100', 'return Math.round(total - total * coupon.value / 100)').replace('return total - coupon.value', 'return Math.max(0, total - coupon.value)');
    await work(id, repaired);
    const got = inTrial(`get ${id} --json`);
    expect(await finish(got, 60_000) === 0, 'the answer could not be read');
    fs.writeFileSync(file, JSON.parse(got.text.slice(got.text.indexOf('{'))).report.result);
    expect(await tests() === 'true 3', 'the three tests do not pass with the answer');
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
      walk.version = installed;
      if (askedVersion(spec)) expect(spec === `${PACKAGE}@${installed}`, `asked for ${spec} and got ${installed}`);
      const status = dalan('dalan status');
      const code = await finish(status, 60_000);
      expect(code === 1 && status.text.includes('cannot reach the bridge') && status.text.includes('No worker is configured in this bridge home'),
        `dalan status before setup ended with ${code}, or did not say that no bridge runs and no worker is configured`);
    },

    async local() {
      const run = dalan(readmeCommand(commands, 'dalan try --local </dev/null'), { terminal: true });
      const code = await finish(run, 180_000);
      expect(run.text.includes('Self-check passed'), 'no "Self-check passed"');
      expect(run.text.includes('Stopped.'), 'no "Stopped."');
      expect(code === 0, `exit status ${code}`);
    },

    // The person at the terminal, and a scripted MCP client where their agent would be. It ends with a tested change.
    async agent() {
      const run = dalan(readmeCommand(commands, 'dalan try --local'), { terminal: true });
      const [, urlFile] = await run.until(/MCP URL file: (.+)$/m, 120_000);
      const [, jobId] = await run.until(/Job (req_[-\w]+) is queued/, 30_000);
      await run.until(/Waiting for the agent/, 30_000);
      // From here on this screen is a sign-in: it is never printed.
      run.private = true;
      const url = fs.readFileSync(urlFile.trim(), 'utf8').trim();
      const signal = AbortSignal.timeout(120_000);
      const pairing = await beginPairing(url, { redirect: 'http://localhost:43112/callback', clientName: 'stranger walk', signal });
      walk.secrets.add(pairing.code);
      // The code on the sign-in page must be the code the terminal asks about.
      await run.until(new RegExp(`code\\s+${pairing.code}\\b[\\s\\S]*\\[y/N\\] `), 60_000);
      run.type('y\r');
      const token = await pairing.complete();
      await workJob(url, token, jobId, { claimant: 'stranger-walk', report: REPORT, signal });
      await run.until(new RegExp(`Your worker finished ${jobId}\\. Report:\\s+\\| ${REPORT}[\\s\\S]*Is this answer right\\?[^\\n]*\\[y/N\\] `), 60_000);
      run.type('y\r');
      await run.until(/Recorded as accepted\.[\s\S]*The bridge stays up[\s\S]*Leave this terminal/, 60_000);
      // The first real job that the terminal names: the example's failing tests. Dalan before 0.9.125 has no example.
      const shop = /^ {2}cd '(.+\/example)'$/m.exec(run.text)?.[1];
      expect(shop || walk.version.localeCompare('0.9.125', 'en', { numeric: true }) < 0, 'the terminal names no example project');
      if (shop) await fixShop(shop, path.dirname(urlFile.trim()), async (id, report) => workJob(url, token, id, { claimant: 'stranger-walk', report, signal }));
      run.type('\x03');
      const code = await finish(run, 60_000);
      expect(run.text.includes('Stopped.'), 'no "Stopped."');
      expect(code === 0, `exit status ${code}`);
      return shop ? 'the example project: two failing tests, a job, its answer put in, three passing tests' : undefined;
    },

    // The lasting setup: a service, one connected worker, the guide's first job and its result.
    async service() {
      expect(account, 'the service step installs a real service: run it with --throwaway-account on a machine you will discard');
      const readme = command => readmeCommand(commands, command);
      // The install asks a question. Answer it when the page says to; otherwise pass the flag that answers it.
      const asks = markdown.includes('answer `y` to go on');
      const installing = readme('dalan service install --worker assistant --local');
      const install = dalan(asks ? installing : `${installing} --accept-same-uid`, { terminal: true });
      // What this run installs, written down before anything else can go wrong: the only thing its cleanup stops.
      const folder = path.join(home, '.local/share/dalan-service');
      walk.installed = { folder, unit: unitOf(folder) };
      if (asks) {
        await install.until(/Accept this and install\? \[y\/N\]/, 60_000);
        install.type('y\r');
      }
      expect(await finish(install, 180_000) === 0, 'the service install failed');
      const open = dalan(readme('dalan connect start --worker assistant'), { terminal: true });
      open.private = true;
      expect(await finish(open, 60_000) === 0, 'dalan connect start failed: no worker can be connected to this install');

      const signal = AbortSignal.timeout(180_000);
      const read = dalan(readme('cat ~/.local/share/dalan-service/resource-url'));
      expect(await finish(read, 30_000) === 0, 'the connector URL file is not where the guide says');
      const url = read.text.trim();
      walk.secrets.add(url);
      const pairing = await beginPairing(url, { clientName: 'stranger walk', signal });
      walk.secrets.add(pairing.code);
      const pending = dalan(readme('dalan connect pending'));
      pending.private = true;
      expect(await finish(pending, 60_000) === 0, 'dalan connect pending failed');
      // For a worker on this computer the guide says to use the command after APPROVE, exactly as printed.
      const command = /^APPROVE\s+(dalan connect approve (\S+) --worker assistant --confirm-redirect '[^'\n]+')/m.exec(pending.text);
      expect(command?.[2] === pairing.code, 'dalan connect pending shows no APPROVE command for the code of this sign-in');
      const approve = dalan(command[1], { terminal: true });
      approve.private = true;
      // The person at the terminal reads the digest and types its first characters.
      const [, digest] = await approve.until(/type the first 6 characters of the digest shown above \(([0-9a-f]{6})\): /, 60_000);
      walk.secrets.add(digest);
      approve.type(`${digest}\r`);
      await approve.until(/May Dalan start your agent when it rests[\s\S]*\[y\/N\] /, 60_000);
      approve.type('n\r');
      expect(await finish(approve, 60_000) === 0, 'dalan connect approve failed');
      const token = await pairing.complete();
      walk.secrets.add(token);
      walk.worker = { url, token };

      const submit = dalan(readmeCommandStarting(commands, 'dalan submit --worker assistant --execution none --consumer owner-digest --wait --brief '), { terminal: true });
      const [requestId] = await submit.until(/req_[0-9a-f]+(?:-[0-9a-f]+)*(?=\W)/, 60_000);
      await workJob(url, token, requestId, { claimant: 'stranger-walk', report: REPORT, signal });
      expect(await finish(submit, 120_000) === 0, 'dalan submit --wait did not end with the finished job');
      expect(submit.text.includes(REPORT), 'dalan submit --wait did not print the report');
      walk.worker.first = requestId;
      // A page shows `get` as text or as the full record. Run what it shows, then read the record for the proof.
      const shown = readmeCommandStarting(commands, 'dalan get REQUEST_ID').replace('REQUEST_ID', requestId);
      if (!shown.endsWith(' --json')) {
        const read = dalan(shown);
        expect(await finish(read, 60_000) === 0 && read.text.includes(REPORT), `${shown} did not show the report`);
      }
      const get = dalan(shown.endsWith(' --json') ? shown : `${shown} --json`);
      expect(await finish(get, 60_000) === 0, 'dalan get failed');
      const job = JSON.parse(get.text.slice(get.text.indexOf('{'), get.text.lastIndexOf('}') + 1));
      expect(job.status === 'finished' && job.report?.outcome === 'completed' && job.report.result === REPORT,
        `dalan get shows the job ${job.status}, outcome ${job.report?.outcome ?? 'none'}, not completed with the worker's report`);
      const added = asks ? '' : ' (the walk added --accept-same-uid, which the page does not say)';
      return `a worker signed in and finished the first job; dalan get shows it ${job.status}, outcome ${job.report.outcome}${added}`;
    },

    // From that worker's first report on to a changed file, as the guide tells it.
    async change() {
      expect(walk.worker, 'needs the worker that the service step connects, and that step did not get that far');
      const { url, token, first } = walk.worker;
      const readme = command => readmeCommand(commands, command);
      const named = command => readme(command).replace('OWNER/REPO', REPOSITORY);
      const done = async (session, what, ms = 90_000) => {
        expect(await finish(session, ms) === 0, what);
        return session.text;
      };
      // The page gives the command for the commit from 0.9.109 on. An older page does not, and the walk says what it ran.
      const how = 'git fetch && git rev-parse origin/main';
      const told = markdown.includes(how);
      expect(told || walk.version.localeCompare('0.9.109', 'en', { numeric: true }) < 0, `${GUIDE} no longer has the command that prints the commit: ${how}`);
      const work = fs.mkdtempSync(path.join(home, 'walk-change-'));
      const clone = path.join(work, 'clone');
      try {
        // The person's own clone, which they had before they met Dalan.
        await done(shell(`git clone -q https://github.com/${REPOSITORY}.git clone`, { cwd: work }), `could not clone ${REPOSITORY}`);
        await done(dalan(readme('dalan service workspace on'), { terminal: true }), 'dalan service workspace on failed');
        // It restarts the service, and on a Mac can return before the service takes commands again. A person who types the
        // next steps does not notice; a script does. Wait until the first job can be read, and say that it was needed.
        const restarted = performance.now();
        let early = false;
        while (await finish(dalan(`dalan get ${first} --json`), 30_000) !== 0) {
          early = true;
          expect(performance.now() - restarted < 60_000, 'the service did not take commands again after dalan service workspace on');
        }
        const waited = early ? ` (\`service workspace on\` returned before the service answered; the walk waited ${((performance.now() - restarted) / 1000).toFixed(1)} s)` : '';
        await done(dalan(named('dalan worker allow assistant OWNER/REPO')), 'dalan worker allow failed');
        const listed = await done(dalan(readme('dalan worker list assistant --json')), 'dalan worker list failed');
        expect(listed.toLowerCase().includes(REPOSITORY.toLowerCase()), `dalan worker list does not show ${REPOSITORY}`);
        const sha = (await done(shell(told ? how : 'git rev-parse origin/main', { cwd: clone }), 'could not read the commit')).trim();
        expect(/^[0-9a-f]{40}$/.test(sha), `not a commit: ${sha}`);
        const job = readmeJson(markdown, '"execution_scope": "implementation"');
        job.request_id = `walk_change_${randomBytes(6).toString('hex')}`;
        job.inputs = [{ github_repo: REPOSITORY, base_sha: sha }];
        fs.writeFileSync(path.join(work, 'change-job.json'), JSON.stringify(job, null, 2));

        const submit = dalan(readme('dalan submit --worker assistant --consumer owner-digest --file change-job.json --wait'), { terminal: true, cwd: work });
        await submit.until(/Send your worker:/, 90_000);
        const call = await openSession(url, token, { signal: AbortSignal.timeout(120_000) });
        const held = { request_id: job.request_id, claim_id: (await claimQueued(call, job.request_id, 'stranger-walk')).claim_id };
        const file = await call('read_file', { ...held, path: 'README.md' });
        await call('apply_patch', { ...held, patch: firstLinePatch('README.md', file.text) });
        await call('finish', { ...held, outcome: 'completed', summary: REPORT, result: REPORT });
        await done(submit, 'dalan submit --wait did not end with the finished job', 120_000);

        await done(dalan(readme('dalan apply REQUEST_ID --dir PATH').replace('REQUEST_ID', job.request_id).replace('PATH', 'clone'), { cwd: work }), 'dalan apply failed');
        const changed = (await done(shell('git diff --name-only', { cwd: clone }), 'git diff failed')).trim();
        expect(changed === 'README.md' && fs.readFileSync(path.join(clone, 'README.md'), 'utf8').includes(MARK), `the file was not changed (git diff names: ${changed || 'nothing'})`);
        await done(dalan(named('dalan worker deny assistant OWNER/REPO')), 'dalan worker deny failed');
        return `dalan apply changed README.md in a clone of ${REPOSITORY}${told ? '' : ' (the walk read the commit with its own command; the page gives none)'}${waited}`;
      } finally { fs.rmSync(work, { recursive: true, force: true }); }
    },

    async public() {
      const run = dalan(readmeCommand(commands, 'dalan try --public'), { terminal: true });
      await run.until(/Use this route\? \[y\/N\]/, 120_000);
      // An empty HOME hides the route accounts kept there, not a network client that runs for the whole machine. Its
      // route ends TLS on this computer and would publish an address on this person's own account, so it is declined.
      if (/ends TLS at: endpoint\b/.test(run.text)) {
        run.type('n\r');
        throw new Error('the route offered runs on this machine\'s own network account, so this is not a new machine');
      }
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

  // Runs one of the cleanup's own commands to its end, with a limit. Returns why it failed, or nothing.
  const attempt = async (argv, options) => {
    const session = run(argv, options);
    try {
      const code = await session.ended(options?.limit ?? 30_000);
      return code === 0 ? '' : lastLines(session.text, 3).join(' ') || `exit ${code}`;
    } catch (error) { return error.message; }
    finally { await session.close(5_000); }
  };

  // One part of the cleanup. A fault is written down, and the next part still runs.
  const part = async (what, action) => {
    try { await action(); }
    catch (error) { walk.problems.push(`${what}: ${error.message}`); }
  };

  // The service outlives its step. The product's own command removes it. What that leaves of this run's own units is
  // stopped by name. Any other Dalan unit is reported and left alone.
  const removeService = async ({ unit }, required) => {
    let why;
    try { why = await attempt(['sh', '-c', `${pathLine()}\nexec dalan service uninstall --revoke workers --revoke requesters`], { terminal: true, limit: 60_000 }); }
    catch (error) { why = error.message; }
    let units = [];
    await part('looking for units', () => { units = dalanTraces(home).filter(name => /\.(service|timer|socket|path|plist)$/.test(name)); });
    if (why && (required || units.length)) walk.problems.push(`dalan service uninstall failed: ${why}`);
    for (const file of units) {
      const name = path.basename(file);
      if (!ownsUnit(name, unit)) { walk.problems.push(`left ${name} alone: this run did not install it`); continue; }
      await part(`stopping ${name}`, async () => {
        const stop = process.platform === 'darwin' ? ['launchctl', 'bootout', `user/${process.getuid()}/${name.replace(/\.plist$/, '')}`] : ['systemctl', '--user', 'disable', '--now', name];
        const failed = await attempt(stop);
        walk.problems.push(failed ? `could not stop ${name}: ${failed}` : `stopped ${name} by its name`);
      });
    }
  };

  // The one cleanup: every command ends, then (unless a later step goes on from it) the service is removed. Calls run
  // one after another, and a second one finds nothing left to do.
  let cleaning = Promise.resolve();
  walk.cleanup = ({ keepService = false, passed = false } = {}) => cleaning = cleaning.then(async () => {
    for (const session of sessions.splice(0)) await part(`closing PID ${session.pid}`, async () => expect(await session.close(), 'it did not stop'));
    if (keepService) return;
    const installed = walk.installed;
    walk.installed = undefined;
    // A refused install leaves nothing to remove, so only a step that passed requires the removal to work.
    if (installed) await part('removing the service', () => removeService(installed, passed));
    await part('looking for processes', () => {
      const left = leftIn(marks).filter(pid => !walk.reported.has(pid));
      for (const pid of left) walk.reported.add(pid);
      expect(!left.length, `left running, not stopped because the walk cannot be sure it started them: PID ${left.join(', ')}`);
    });
  });
  walk.reported = new Set();

  // `keep` leaves the service up for a later step that goes on from this one.
  walk.run = async (name, { keep = false } = {}) => {
    walk.output = '';
    let failure, proof;
    const before = walk.problems.length;
    try { proof = await steps[name](); }
    catch (error) { failure = error; }
    finally {
      // What the step showed, before the walk's own Ctrl-C adds to it.
      const last = sessions.at(-1);
      walk.output = last?.private ? '(the sign-in screen is not shown)' : last?.text ?? '';
      await walk.cleanup({ keepService: keep && !failure, passed: !failure });
    }
    const problems = walk.problems.splice(before);
    if (problems.length) failure = new Error([failure?.message, ...problems].filter(Boolean).join('; '));
    if (failure) throw failure;
    return proof;
  };
  return walk;
}

export async function main(argv = process.argv.slice(2), say = line => process.stdout.write(`${line}\n`)) {
  const { values } = parseArgs({ args: argv, options: { package: { type: 'string' }, steps: { type: 'string', default: STEPS.join(',') }, 'throwaway-account': { type: 'boolean', default: false } } });
  const account = values['throwaway-account'];
  const asked = values.steps.split(',').map(step => step.trim()).filter(Boolean);
  if (!values.package || !asked.length || asked.some(step => !STEPS.includes(step))) {
    process.stderr.write(`usage: node scripts/stranger-walk.mjs --package <version or tarball> [--steps ${STEPS.join(',')}] [--throwaway-account]\n`);
    return 2;
  }
  const spec = /^\d+\.\d+\.\d+/.test(values.package) && !fs.existsSync(values.package)
    ? `${PACKAGE}@${values.package}` : path.resolve(values.package);
  const markdown = fs.readFileSync(new URL(`../${GUIDE}`, import.meta.url), 'utf8');
  const commands = readmeCommands(markdown);
  const home = fs.realpathSync(account ? os.userInfo().homedir : fs.mkdtempSync(path.join(os.tmpdir(), 'walk-')));
  const traces = account ? dalanTraces(home) : [];
  if (traces.length) {
    process.stderr.write(`--throwaway-account needs an account that has never had Dalan; this one has: ${traces.join(', ')}\n`);
    return 2;
  }
  const walk = walker({ spec, home, commands, markdown, account });
  // Every line of the walk leaves through here.
  const print = line => say(hideSecrets(line, walk.secrets));
  // An account's home is never removed; the temporary one always is.
  const discard = () => { if (!account) fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 }); };
  // A signal ends the step that runs; the finally below then cleans up. A second signal does not cut the cleanup short.
  let signalled, interrupted;
  const stopped = new Promise((_, reject) => {
    interrupted = signal => {
      if (signalled) return;
      signalled = signal;
      walk.stopping = true;
      print(`${signal}: stopping what this walk started`);
      reject(new Error(`interrupted by ${signal}`));
    };
  });
  stopped.catch(() => {});
  process.on('SIGINT', interrupted).on('SIGTERM', interrupted);
  let failed = 0;
  const began = performance.now();
  try {
    // Every other step needs the install, so it always runs first.
    // A code change goes on from the service step, so that one runs with it.
    const planned = STEPS.filter(step => step === 'install' || asked.includes(step) || step === 'service' && asked.includes('change'));
    for (const name of planned) {
      const started = performance.now();
      const seconds = () => `${((performance.now() - started) / 1000).toFixed(1)} s`;
      try {
        const proof = await Promise.race([walk.run(name, { keep: name === 'service' && planned.includes('change') }), stopped]);
        print(`PASS ${name} ${seconds()}${proof ? `: ${proof}` : ''}`);
        if (name === 'public' && walk.output.includes(SECOND_TRY)) for (const line of routeCheckNotes(home)) print(`  log | ${line}`);
      } catch (error) {
        failed++;
        print(`FAIL ${name} ${seconds()}: ${error.message}`);
        for (const line of lastLines(walk.output)) print(`  | ${line}`);
        if (name === 'public') for (const line of routeCheckNotes(home)) print(`  log | ${line}`);
        if (name === 'install' || signalled) break;
      }
    }
  } finally {
    await walk.cleanup();
    try { discard(); }
    catch (error) { walk.problems.push(`could not remove the temporary home: ${error.message}`); }
    if (walk.problems.length) failed++;
    for (const problem of walk.problems) print(`FAIL cleanup: ${problem}`);
    process.off('SIGINT', interrupted).off('SIGTERM', interrupted);
  }
  // The step that was cut short may still wait for something, so end here.
  if (signalled) process.exit(130);
  print(`${failed ? 'FAILED' : 'PASSED'} the walk in ${((performance.now() - began) / 1000).toFixed(0)} s`);
  return failed ? 1 : 0;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main();
