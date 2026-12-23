#!/usr/bin/env node
// A machine that has never had Dalan follows README.md, as a new user would. Run before every release:
//   node scripts/stranger-walk.mjs --package 0.9.106
//   node scripts/stranger-walk.mjs --package ./tnunamak-dalan-X.Y.Z.tgz --steps install,local
//   node scripts/stranger-walk.mjs --package 0.9.106 --throwaway-account   (a machine or account you will discard)
// It installs into an empty temporary HOME and runs the README's own commands. It prints one line per step and exits 1
// when any step fails. The `public` step opens a real public route through a relay on the internet.
// The `change` step goes on from there to a patch, on a small public repository that it only reads.
// The `service` step installs a real service, which the system's service manager only reads from the account's own home,
// so it needs --throwaway-account and an account that has no Dalan data.
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, stripVTControlCharacters } from 'node:util';
import { beginPairing, claimQueued, openSession, workJob } from '../src/demo-worker.mjs';

const PACKAGE = '@tnunamak/dalan';
export const STEPS = ['install', 'local', 'agent', 'service', 'change', 'public'];
const REPORT = 'bridge first report';
// GitHub's own practice repository: public, three files, and it has a README.md. The walk clones and reads it.
const REPOSITORY = 'octocat/Spoon-Knife';
const MARK = '(edited by the release walk)';

// Every command line inside the README's `sh` blocks.
export function readmeCommands(markdown) {
  return [...markdown.matchAll(/^```sh\r?\n([\s\S]*?)^```/gm)]
    .flatMap(block => block[1].split('\n').map(line => line.trim()))
    .filter(line => line && !line.startsWith('#'));
}

// A README command that takes a long argument is named by how it starts.
export function readmeCommandStarting(commands, start) {
  const found = commands.find(command => command.startsWith(start));
  if (!found) throw new Error(`README.md no longer has a command that starts with: ${start}`);
  return found;
}

export function readmeCommand(commands, command) {
  if (!commands.includes(command)) throw new Error(`README.md no longer has the command: ${command}`);
  return command;
}

// The README's example job file that holds `marker`.
export function readmeJson(markdown, marker) {
  const found = [...markdown.matchAll(/^```json\r?\n([\s\S]*?)^```/gm)].map(block => block[1]).find(block => block.includes(marker));
  if (!found) throw new Error(`README.md no longer has a JSON example with: ${marker}`);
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
export function hideSecrets(text) {
  return String(text)
    .replace(/(https?:\/\/[^\s/"']+\/)(?!<secret>)[^\s/"'<>]+(?=\/mcp\b)/g, '$1<secret>')
    .replace(/[0-9a-f]{64}/g, '<secret>');
}

export const lastLines = (text, count = 20) => hideSecrets(text).replace(/\s+$/, '').split('\n').slice(-count);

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

// Processes that still name a path only this run made, so only this run started them.
const leftIn = marks => spawnSync('ps', ['-A', '-ww', '-o', 'pid=,args='], { encoding: 'utf8' }).stdout.split('\n')
  .filter(line => marks.some(mark => line.includes(mark))).map(line => Number.parseInt(line, 10)).filter(pid => pid > 0 && pid !== process.pid);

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

    // The lasting setup: a service, one connected worker, the README's first job and its result.
    async service() {
      expect(account, 'the service step installs a real service: run it with --throwaway-account on a machine you will discard');
      const readme = command => readmeCommand(commands, command);
      // The install asks a question. Answer it when the page says to; otherwise pass the flag that answers it.
      const asks = markdown.includes('answer `y` to go on');
      const installing = readme('dalan service install --worker assistant --local');
      const install = dalan(asks ? installing : `${installing} --accept-same-uid`, { terminal: true });
      walk.installed = true;
      if (asks) {
        await install.until(/Accept this and install\? \[y\/N\]/, 60_000);
        install.type('y\r');
      }
      expect(await finish(install, 180_000) === 0, 'the service install failed');
      const open = dalan(readme('dalan connect start --worker assistant'), { terminal: true });
      expect(await finish(open, 60_000) === 0, 'dalan connect start failed: no worker can be connected to this install');

      const signal = AbortSignal.timeout(180_000);
      const read = dalan(readme('cat ~/.local/share/dalan-service/resource-url'));
      expect(await finish(read, 30_000) === 0, 'the connector URL file is not where the README says');
      const url = read.text.trim();
      const pairing = await beginPairing(url, { clientName: 'stranger walk', signal });
      const pending = dalan(readme('dalan connect pending'));
      expect(await finish(pending, 60_000) === 0, 'dalan connect pending failed');
      // For a worker on this computer the README says to use the command after APPROVE, exactly as printed.
      const command = /^APPROVE\s+(dalan connect approve (\S+) --worker assistant --confirm-redirect '[^'\n]+')/m.exec(pending.text);
      expect(command?.[2] === pairing.code, `dalan connect pending shows no APPROVE command for the code ${pairing.code}`);
      const approve = dalan(command[1], { terminal: true });
      // The person at the terminal reads the digest and types its first characters.
      const [, digest] = await approve.until(/type the first 6 characters of the digest shown above \(([0-9a-f]{6})\): /, 60_000);
      approve.type(`${digest}\r`);
      expect(await finish(approve, 60_000) === 0, 'dalan connect approve failed');
      const token = await pairing.complete();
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
      return `a worker signed in and finished the first job; dalan get shows it ${job.status}, outcome ${job.report.outcome}`;
    },

    // From that worker's first report on to a changed file, as the README tells it.
    async change() {
      expect(walk.worker, 'needs the worker that the service step connects, and that step did not get that far');
      const { url, token, first } = walk.worker;
      const readme = command => readmeCommand(commands, command);
      const named = command => readme(command).replace('OWNER/REPO', REPOSITORY);
      const done = async (session, what, ms = 90_000) => {
        expect(await finish(session, ms) === 0, what);
        return session.text;
      };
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
        const how = 'git fetch && git rev-parse origin/HEAD';
        const told = markdown.includes(how);
        const sha = (await done(shell(told ? how : 'git rev-parse origin/HEAD', { cwd: clone }), 'could not read the commit')).trim();
        expect(/^[0-9a-f]{40}$/.test(sha), `not a commit: ${sha}`);
        const job = readmeJson(markdown, '"execution_scope": "implementation"');
        job.request_id = `walk_change_${randomBytes(6).toString('hex')}`;
        job.inputs = [{ github_repo: REPOSITORY, base_sha: sha }];
        fs.writeFileSync(path.join(work, 'change-job.json'), JSON.stringify(job, null, 2));

        const submit = dalan(readme('dalan submit --worker assistant --execution none --consumer owner-digest --file change-job.json --wait'), { terminal: true, cwd: work });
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
        return `dalan apply changed README.md in a clone of ${REPOSITORY}${told ? '' : ' (the page gives no command for the commit)'}${waited}`;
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

  // The service outlives its step, so the walk removes it with the product's own command.
  const removeService = async () => {
    const uninstall = dalan('dalan service uninstall --revoke workers --revoke requesters', { terminal: true });
    expect(await finish(uninstall, 120_000) === 0, `the walk could not remove its service: ${lastLines(uninstall.text, 3).join(' ')}`);
  };

  // `keep` leaves the service up for a later step that goes on from this one.
  walk.run = async (name, { keep = false } = {}) => {
    sessions.length = 0;
    walk.output = '';
    let failure, proof;
    try { proof = await steps[name](); }
    catch (error) { failure = error; }
    // What the step showed, before the walk's own Ctrl-C adds to it.
    walk.output = sessions.at(-1)?.text ?? '';
    for (const session of sessions) await session.close();
    if (keep && !failure) return proof;
    if (walk.installed) {
      walk.installed = false;
      // A refused install leaves nothing to remove, so only a step that passed requires the removal to work.
      try { await removeService(); }
      catch (error) { failure ??= error; }
      for (const session of sessions) await session.close();
    }
    const left = leftIn(marks);
    for (const pid of left) try { process.kill(pid, 'SIGKILL'); } catch { /* it ended by itself */ }
    if (left.length) failure = new Error(`${failure ? `${failure.message}; ` : ''}${left.length} process(es) were left running`);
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
  const markdown = fs.readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const commands = readmeCommands(markdown);
  const home = fs.realpathSync(account ? os.userInfo().homedir : fs.mkdtempSync(path.join(os.tmpdir(), 'walk-')));
  const traces = account ? dalanTraces(home) : [];
  if (traces.length) {
    process.stderr.write(`--throwaway-account needs an account that has never had Dalan; this one has: ${traces.join(', ')}\n`);
    return 2;
  }
  const walk = walker({ spec, home, commands, markdown, account });
  // An account's home is never removed; the temporary one always is.
  const discard = () => { if (!account) fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 }); };
  const interrupted = () => { for (const child of running) child.kill('SIGTERM'); discard(); process.exit(130); };
  process.once('SIGINT', interrupted).once('SIGTERM', interrupted);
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
        const proof = await walk.run(name, { keep: name === 'service' && planned.includes('change') });
        say(`PASS ${name} ${seconds()}${proof ? `: ${proof}` : ''}`);
      } catch (error) {
        failed++;
        say(`FAIL ${name} ${seconds()}: ${hideSecrets(error.message)}`);
        for (const line of lastLines(walk.output)) say(`  | ${line}`);
        if (name === 'install') break;
      }
    }
  } finally {
    process.off('SIGINT', interrupted).off('SIGTERM', interrupted);
    discard();
  }
  say(`${failed ? 'FAILED' : 'PASSED'} the walk in ${((performance.now() - began) / 1000).toFixed(0)} s`);
  return failed ? 1 : 0;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main();
