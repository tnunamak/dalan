// `dalan try`: the README's same-machine walk as one command. It creates a private trial home, starts the loopback
// server, pairs a built-in demo worker through the real OAuth flow and finishes one job. Then it queues a second
// job for the user's own worker, asks before approving that worker, and waits for its report.
// Every bridge action is the ordinary `dalan` command or `src/server.mjs`, run as a child process with the trial home as HOME.
import { terminalSafe, terminalSafeLine, workerLines } from './terminal-safe.mjs';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { defaultPath } from './paths.mjs';
import { isDiskFull } from './disk-full.mjs';
import { cliCommand, NPX_DALAN, ownPathFolders } from './cli-name.mjs';
import { runWithHumanHandoff } from './human-confirmation.mjs';
import { approveIfShown, pendingSummary, shownName } from './client-approval.mjs';
import { docsUrl } from './docs-url.mjs';
import { workerPrompt } from './worker-prompt.mjs';
import { createLineMasker, safeDiagnostic } from './diagnostic.mjs';
import { registerSecret } from './redaction.mjs';
import { PAIRING_MINUTES, untrusted } from './as-files.mjs';
import { beginPairing, DEMO_REDIRECT, workJob, workRepositoryJob } from './demo-worker.mjs';
import { writeWorkerInstructions } from './worker-instructions.mjs';
import { adminSocketPath, adminSocketPathError } from './admin-socket.mjs';
import { waitForChildExit } from './child-exit.mjs';
import { exampleLine, placeExample } from './trial-example.mjs';
import { AGENTS, agentMay } from './worker-signs.mjs';
import { githubCloneOverrideKey } from './projects.mjs';
import { clockStopRemedy, W4_CLOCK_REQUALIFY_MS } from './w4-clock.mjs';
import { pauseEnds } from './status-summary.mjs';


const repo = path.resolve(import.meta.dirname, '..');
const WORKER = 'local';
const BRIEF = 'Report the exact phrase: bridge first report. Do not read files, run commands or call external services.';
const REPORT = 'bridge first report';
const MARKER = '.dalan-trial';
const DEFAULT_CALLBACKS = ['http://127.0.0.1/callback', 'http://localhost/callback'];
const USAGE = 'usage: dalan try [--local | --public [--route NAME]] [--home DIR] [--port N] [--callback PATTERN]... [--verbose]';
const RUNNER_NAME = 'Dalan worker runner'; // what `dalan worker run` signs in as (worker-run.mjs)
const DEMO_REPO = 'dalan-demo/hello';
const DENIED_REPO = 'dalan-demo/other';
const DEMO_TITLE = 'Hello from the Dalan demo repository';
const DIAGNOSE_AFTER_MS = 60_000; // no worker has claimed the job after this long: say what to check
const DIAGNOSE_EVERY_MS = 300_000;
const DIAGNOSE_LIMIT = 3;
const POLL_MS = 1500;
const COMMAND_MS = 30_000; // the longest that one command of the trial may take
const TELL_AFTER_MS = 60_000; // commands have failed for this long: say so once
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const shellQuote = value => `'${String(value).replaceAll("'", "'\\''")}'`;

// Every command the user must run sits alone on a line, indented, with nothing after it, so it can be pasted as written.
const commandLine = command => `  ${command}`;
const commandBlock = (label, ...commands) => `${label}\n${commands.map(commandLine).join('\n')}`;

// A home that does not exist yet and a port that is free now, for the "start over somewhere else" command. A reused trial home
// is tied to its port, so a new port needs a new home.
async function alternateTrial(preferPort) {
  const free = async skip => {
    if (preferPort && await portFree(preferPort)) return preferPort;
    for (let port = 8799; port < 8820; port++) if (port !== skip && await portFree(port)) return port;
    return null;
  };
  for (const base of [fs.realpathSync(os.homedir()), fs.realpathSync(os.tmpdir())]) {
    for (let n = 2; n < 100; n++) {
      const home = path.join(base, `.dalan-trial-${n}`);
      if (fs.existsSync(home) || adminSocketPathError(adminSocketPath(defaultPath(home, '.local/share/dot-bridge')))) continue;
      return { home, port: await free(null) };
    }
  }
  return null;
}

// Opens the window for a worker's sign-in. After a restart of the computer, or a long time without this trial, the bridge
// gives no access until it has watched the clock for a steady minute and settled what became due in the meantime
// (`overdue_draining`). Both end by themselves, so the trial says so and waits.
async function openSignIn({ dalan, worker, say, clock }) {
  const giveUp = clock.now() + 2 * W4_CLOCK_REQUALIFY_MS;
  for (let told = false; ; await clock.sleep(2000)) {
    try { return await dalan(['connect', 'start', '--worker', worker]); }
    catch (error) {
      const reason = /\bclock_unverified: [^(]*\(([a-z_]+)\)/.exec(error.message)?.[1];
      if (!reason || (reason !== 'overdue_draining' && clockStopRemedy(reason) !== 'wait') || clock.now() >= giveUp) throw error;
      if (!told) say('This trial was off for a while, or the computer was restarted. Dalan now checks the clock before it lets anyone in. This takes about a minute.');
      told = true;
    }
  }
}

// Once a person has the link, a command that fails does not end the trial: the bridge that holds the link is another process.
// An attempt is made again until it works, or until `endIfOver` throws why the trial is over. So an attempt holds only reads, or
// a change that is safe to repeat because it first finds out what the one before it did. An attempt counts for no longer than
// a command may take: a computer that slept meanwhile was not slow.
export const SLOW_NOTICE = "This computer is very slow right now, so Dalan's own checks get no answer. The trial goes on with the same link, and Dalan keeps trying.";
// The reason stands here too: some never pass by themselves (a result that was corrected meanwhile, a full disk), and a full disk has no log.
export const failingNotice = (logFile, reason) => `Dalan's own checks have failed for about a minute. The trial goes on with the same link, and Dalan keeps trying. The last reason: ${safeDiagnostic(reason.replace(/\s+/g, ' '), 300)}\nMore is in ${logFile}`;
function patience({ clock, pause, endIfOver, say, logFile }) {
  let failing = 0, told = false, logged = null;
  return async attempt => {
    for (;;) {
      const began = clock.now();
      try {
        const value = await attempt();
        failing = 0; told = false; logged = null;
        return value;
      } catch (error) {
        if (!error.commandFailed) throw error; // an answer that Dalan does not understand is not a slow one
        endIfOver();
        const took = clock.now() - began;
        failing += Math.min(took, COMMAND_MS) + POLL_MS;
        if (logged !== error.message) {
          logged = error.message;
          try { fs.appendFileSync(logFile, `trial ${new Date().toISOString()}: ${safeDiagnostic(logged.replace(/\s+/g, ' '), 1000)}; trying again\n`); } catch { /* the trial goes on */ }
        }
        if (failing >= TELL_AFTER_MS && !told) { told = true; say(took >= COMMAND_MS / 2 ? SLOW_NOTICE : failingNotice(logFile, error.message)); }
        await pause();
        endIfOver();
      }
    }
  };
}

// Approves the code that the owner said yes to. The bridge makes one connection for one code and answers the same approval with
// that connection again. So after a lost answer the code is read first, and the command is repeated only while the code still
// waits as the owner saw it, or, when it waits no more, to learn what the first one did. Resolves to the bridge's
// answer, or to a word: 'changed' (read it again), 'held' (`mayApprove` says not now) or 'gone'.
function approveCode({ keepTrying, pendingNow, approve, shown, mayApprove = () => true }) {
  let sent = false;
  return keepTrying(async () => {
    const waiting = (await pendingNow()).pending.find(p => p.code === shown.code);
    if (waiting && !sameApproval(waiting, shown)) return 'changed';
    if (waiting && !mayApprove()) return 'held';
    if (!waiting && !sent) return 'gone';
    sent = true;
    try { return JSON.parse(await approve()); }
    catch (error) { if (/No pending pairing matches this code/.test(error.message)) return 'gone'; throw error; }
  });
}

// A bridge that ran out of space may not even have room to log it, so a disk with no space left counts too.
function bridgeDiskFull(logFile) {
  try { if (isDiskFull(fs.readFileSync(logFile, 'utf8'))) return true; } catch { /* no log to read */ }
  try { const disk = fs.statfsSync(path.dirname(logFile)); return disk.bavail * disk.bsize < 64 * 1024; } catch { return false; }
}

function formatTryError(error, context, alternate = null) {
  const cause = safeDiagnostic(error?.message ?? String(error), 4000);
  const cli = context.cli ?? `node ${context.shellCli}`;
  const flags = context.tryFlags ?? ''; // a public trial restarts as a public trial
  if (error?.tryKind === 'shared_folder') return cause; // it already holds the commands to run
  // Before the general advice: another try, or a new home on the same disk, fails the same way until there is space.
  if (context.shellHome && (isDiskFull(cause) || (['startup', 'unexpected'].includes(error?.tryKind) && bridgeDiskFull(context.logFile)))) {
    return [`the disk that holds ${context.shellHome} is full, so the trial ${context.started ? 'stopped' : 'could not start'}. Your files there are kept.`,
      commandBlock('Free some space on that disk (20 MB is enough), then run:', `${cli} try${flags} --home ${context.shellHome}`),
      commandBlock('Or use a folder on another disk:', `${cli} try${flags} --home FOLDER`),
      ...(fs.existsSync(context.logFile ?? '') ? [`Server log: ${context.logFile}`] : [])].join('\n');
  }
  const newHome = label => alternate && commandBlock(label, `${cli} try${flags} --home ${shellQuote(alternate.home)}${alternate.port ? ` --port ${alternate.port}` : ''}`);
  // Two tries, no link handed out: nothing old to remove, and no log to read before starting again.
  if (error?.tryKind === 'unconfirmed') return [cause, commandBlock('Start again with:', context.freshTrialCommand ?? `${cli} try${flags}`),
    commandBlock('Or try on this computer only:', `${cli} try --local`)].join('\n');
  if (error?.tryKind === 'route_lost') {
    const command = context.freshTrialCommand ?? `${cli} try${flags}`;
    return `${cause}\nThe old connector URL cannot be used. Remove that connector, add the new URL from the fresh trial, then sign in and approve it again. Start fresh with:\n${commandBlock('', command).trimStart()}`;
  }
  const recover = (head, withNewHome) => [`${cause}${head}`, commandBlock('Read the log with:', `cat ${context.shellLog}`),
    commandBlock('Retry this home with:', `${cli} try${flags} --home ${context.shellHome}`), withNewHome ? newHome('To try again in a new home instead, run:') : null].filter(Boolean).join('\n');
  if (error?.tryKind === 'startup') return recover(`\nThe bridge did not start. Full log: ${context.logFile}`, true);
  if (context.started) {
    const invariant = error?.tryKind === 'invariant' ? '\nStop and report this failure; do not grant broader access.' : '';
    return recover(`${invariant}\nServer log: ${context.logFile}`, error?.tryKind === 'unexpected');
  }
  if (error?.tryKind === 'already_running') return cause;
  if (error?.tryKind === 'route_start') {
    // The route, not the home, failed: the same home retries cleanly, and the other route or a local trial are the real alternatives.
    const freshRelayHome = shellQuote(path.join(os.homedir(), '.local/share', `dalan-hosted-${randomUUID()}`));
    const otherRoute = /--route\b/.test(flags) ? commandBlock('Or let Gozar pick a route for this trial:', `${cli} try${flags.replace(/\s--route\s+\S+/, '')} --home ${freshRelayHome}`) : null;
    return [`${cause}\nThe public route did not start, so the bridge was not started.`, commandBlock('Try again with:', `${cli} try${flags} --home ${context.shellHome}`), otherRoute,
      commandBlock('Or try on this computer only:', `${cli} try --local`)].filter(Boolean).join('\n');
  }
  const notStarted = `${cause}\nThe server has not started; no server log was created for this attempt.`;
  if (error?.freePort && context.shellHome) return `${notStarted}\n${commandBlock('Stop that program, or run the trial on a free port:', `${cli} try${flags} --home ${context.shellHome} --port ${error.freePort}`)}`;
  return `${notStarted}\nFix the problem above, then run the command again.${alternate ? ` ${newHome('Or start a trial in a new home:')}` : ''}`;
}

function printTryError(out, error, context) { out.write(`dalan: ${formatTryError(error, context)}\n`); }

// The message `dalan try` prints for a failure, with a concrete new-home command where one helps.
export async function describeTryError(error, context) {
  return formatTryError(error, context, await alternateTrial(error?.alternatePort).catch(() => null));
}

const PUBLIC_CALLBACK_ERROR = "--callback is for a local client; a public trial uses the MCP client's own callback";

export function parseTryArgs(argv) {
  const out = { home: null, port: null, callbacks: [] };
  const seen = new Map();
  for (let i = 0; i < argv.length; i++) {
    const [flag, value] = [argv[i], argv[i + 1]];
    if (flag === '--local' || flag === '--public') {
      const mode = flag.slice(2);
      if (out.mode && out.mode !== mode) throw new Error('--local cannot be combined with --public');
      out.mode = mode;
      continue;
    }
    if (flag === '--verbose') { out.verbose = true; continue; }
    if (!['--home', '--port', '--callback', '--route'].includes(flag)) throw new Error(`unknown option ${JSON.stringify(flag)}\n${USAGE}${argv.includes('--local') ? '\nKeep --local for a trial on this computer; correct the unknown option.' : ''}`);
    if (!value || value.startsWith('--')) throw new Error(`${flag} needs a value\n${USAGE}`);
    if (flag !== '--callback' && seen.has(flag) && seen.get(flag) !== value) throw new Error(`conflicting ${flag} values\n${USAGE}`);
    seen.set(flag, value);
    i++;
    if (flag === '--home') out.home = value;
    else if (flag === '--callback') out.callbacks.push(value);
    else if (flag === '--route') out.route = value; // the owner's Gozar route name, passed through exactly
    else if (/^\d+$/.test(value) && Number(value) > 0 && Number(value) < 65536) out.port = Number(value);
    else throw new Error('--port requires a number from 1 to 65535');
  }
  // Conflicts are refused here, before any file, process or route exists. --client and --route only make sense for a public trial.
  if (out.mode === 'local' && out.route !== undefined) throw new Error('--local cannot be combined with --route; that option is for a public trial');
  if (out.route !== undefined && !out.mode) out.mode = 'public';
  if (out.mode === 'public' && out.callbacks.length) throw new Error(PUBLIC_CALLBACK_ERROR);
  return out;
}

// The shape of `dalan connect pending --json`. Anything else is an error: this decides what the owner is asked to
// approve, so a changed format must stop the command, not leave a connection silently unasked.
export function parsePending(result) {
  const bad = why => new Error(`unexpected output from \`dalan connect pending --json\` (${why}); not guessing which connection to approve`);
  if (!result || typeof result !== 'object' || !Array.isArray(result.pending)) throw bad('no pending list');
  if (result.window !== null && typeof result.window?.worker !== 'string') throw bad('bad window');
  const pending = result.pending.map(p => {
    for (const key of ['code', 'client_id', 'redirect_uri']) if (typeof p?.[key] !== 'string' || !p[key]) throw bad(`attempt without ${key}`);
    if (!Array.isArray(p.scopes)) throw bad('attempt without scopes');
    if (p.scopes.some(scope => typeof scope !== 'string' || scope.length === 0)) throw bad('attempt with invalid scopes');
    return {
      code: p.code, worker: typeof p.worker === 'string' ? p.worker : '', client_id: p.client_id, client_name: typeof p.client_name === 'string' ? p.client_name : '', redirect_uri: p.redirect_uri,
      resource: typeof p.resource === 'string' ? p.resource : '', scopes: [...p.scopes], native: p.native === true,
      expires_in_seconds: Number.isFinite(p.expires_in_seconds) ? p.expires_in_seconds : null,
      ...(p.approval ? { approval: p.approval } : {}),
    };
  });
  return { window: result.window, pending };
}

// Said before the question as soon as a second code asks. Nothing here says which one is the owner's: only their own page or terminal does.
export const SEVERAL_SIGN_INS = "More than one sign-in has asked for this worker. Approve only the code that your own browser page or \"dalan worker run\" terminal, or your teammate's, shows, even if it is not the newest. Your app may have started again by itself, or someone else has the connector URL: if you cannot tell which code is yours, answer N and stop this trial.";

// Said once each time the window fills up. The refused app only shows an error in its own browser page, and its code never appears here.
export function fullWindowNotice(say, resetCommand) {
  let told = false;
  return window => {
    if (window?.full && !told) say(`\nThe sign-in window is full, so Dalan refuses any new sign-in. If your app was refused, run this in another terminal, then start the sign-in again in your app. It drops every sign-in you have not approved.\n${commandLine(resetCommand)}`);
    told = Boolean(window?.full);
  };
}

// The end of a log. A crash of Node ends in details, so the line that names the error comes first when the end leaves it out.
export function lastLines(logged) {
  const lines = logged.split('\n'), end = lines.slice(-5), named = lines.findLast(line => /^\w*Error\b.*: /.test(line));
  return (named && !end.includes(named) ? [named, ...end] : end).join('\n');
}
// A trial's own last lines: what stopping it does, in place of the sign-in lifetime.
export const trialEnding = (limit = '') => [`It can reach Dalan only while this trial runs${limit}.`, 'Undo: stop the trial (Ctrl-C).'];
// The grants an answer was given to. A trial reads them again after the answer and asks once more when they differ.
export const sameApproval = (a, b) => JSON.stringify(a.approval) === JSON.stringify(b.approval);
export const APPROVAL_CHANGED = 'What this worker may do changed while you were reading. Nothing is approved yet: read it again.';

// What the owner sees for one attempt: first what approval means, then the IDs. The resource is the MCP URL the app asked to use. A bridge that does not report
// it is shown as such (not hidden), and a resource that is not this bridge's own URL blocks approval.
export function describeAttempt(attempt, expectedResource, ending = trialEnding(), command = 'dalan') {
  const q = value => JSON.stringify(untrusted(value, 200));
  const resourceMatches = attempt.resource === '' ? null : attempt.resource === expectedResource;
  const resourceLine = resourceMatches === null ? 'resource    (not reported: this bridge did not say which resource the app asked for)'
    : resourceMatches ? `resource    ${q(attempt.resource)}` : `resource    ${q(attempt.resource)}  <-- NOT this bridge's MCP URL`;
  const text = [
    ...pendingSummary(attempt, { ending, command }), approveIfShown(attempt.code), '',
    `code        ${attempt.code}`, `client_id   ${q(attempt.client_id)}`, `client_name [untrusted, set by the app] ${q(shownName(attempt.client_name))}`,
    `redirect    ${JSON.stringify(String(attempt.redirect_uri ?? '').replace(/[\p{C}\p{Z}]+/gu, ' ').trim())}`, resourceLine, `scopes      ${attempt.scopes.map(q).join(' ')}`,
    ...(attempt.native ? ['WARNING     native client identity is unverified; host and name prove nothing. Approve only if this code matches the browser page you opened or your "dalan worker run" terminal, or the code the person at the worker read to you over a trusted channel.'] : []),
  ].join('\n');
  return { text, blocked: resourceMatches === false, resourceReported: resourceMatches !== null };
}

const portFree = port => new Promise(resolve => {
  const probe = net.createServer();
  probe.once('error', () => resolve(false));
  probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
});

// Whether a bridge answers on this admin socket: then the trial bridge for that home is already running.
const socketAnswers = (file, connect = net.connect) => new Promise((resolve, reject) => {
  const probe = connect(file);
  let settled = false;
  const finish = (settle, value) => {
    if (settled) return;
    settled = true;
    probe.destroy();
    settle(value);
  };
  probe.setTimeout(1000, () => finish(reject, Object.assign(new Error('admin socket inspection timed out'), { code: 'ETIMEDOUT' })));
  probe.once('connect', () => finish(resolve, true));
  probe.once('error', error => {
    if (error.code === 'ENOENT' || error.code === 'ECONNREFUSED') finish(resolve, false);
    else finish(reject, error);
  });
});

// A free port is a hint: another process can take it before the server binds, so the caller retries on a bind failure.
async function choosePort({ requested, stored, skip = new Set() }) {
  const wanted = requested ?? stored;
  if (wanted) {
    if (await portFree(wanted)) return wanted;
    // A reused home is tied to its saved port: its issuer URL names it. Another port needs another home.
    if (stored) throw new Error(`port ${wanted} is in use (is another trial still running?). This trial home is tied to port ${stored}. Stop the process that uses it, or start a separate trial in a new home`);
    // This home is not tied to a port yet, so the same home can run on a free one.
    const error = new Error(`cannot start the trial bridge: port ${wanted} is in use by another program`);
    for (let port = 8799; port < 8820; port++) if (port !== wanted && !skip.has(port) && await portFree(port)) { error.freePort = port; break; }
    throw error;
  }
  for (let port = 8799; port < 8820; port++) if (!skip.has(port) && await portFree(port)) return port;
  throw new Error('no free port in 8799-8819; choose one with --port N');
}

// The real path of `target` even when it does not exist yet: the nearest existing ancestor, resolved, plus the rest.
function realPathThroughAncestors(target) {
  const rest = [];
  let existing = target;
  while (!fs.existsSync(existing) && path.dirname(existing) !== existing) { rest.unshift(path.basename(existing)); existing = path.dirname(existing); }
  return path.join(fs.realpathSync(existing), ...rest);
}

// Decide the trial home, and create it, only after every refusal has been checked. Nothing is created for a refused home.
function prepareHome(candidate, realHome) {
  const home = path.resolve(candidate);
  if (realPathThroughAncestors(home) === realHome) throw new Error('refusing to use your real home as the trial home; choose another with --home DIR');
  const existing = fs.lstatSync(home, { throwIfNoEntry: false });
  if (existing?.isSymbolicLink()) throw new Error(`${home}: the trial home is a symbolic link; choose another with --home DIR`);
  if (existing) {
    if (!existing.isDirectory()) throw new Error(`${home} is not a directory; choose another with --home DIR`);
    if (!fs.existsSync(path.join(home, MARKER)) && fs.readdirSync(home).length) {
      throw new Error(`${home} already holds files that a trial did not create (it could be a real Dalan home); choose a new or empty directory with --home DIR`);
    }
  }
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  fs.chmodSync(home, 0o700);
  fs.writeFileSync(path.join(home, MARKER), 'created by `dalan try`\n', { mode: 0o600 });
  return home;
}

function storedTrialPort(configDir) {
  try { return Number(new URL(JSON.parse(fs.readFileSync(path.join(configDir, 'as.json'), 'utf8')).public_url).port) || null; }
  catch { return null; }
}

function trialAlreadyRunning(port, shellHome) {
  const error = new Error(port
    ? `the trial bridge for this home is already running on http://127.0.0.1:${port}. Use it from another terminal (export DALAN_HOME=${shellHome}), or stop it with Ctrl-C in its terminal first.`
    : 'a trial is already running for this home. Stop it with Ctrl-C in its terminal first.');
  error.tryKind = 'already_running';
  return error;
}

// Keep the same SQLite inode for the lifetime of the home. A killed process releases the lock.
function acquireTrialHome(home) {
  const file = path.join(home, 'trial-owner.sqlite');
  // Do not open and close an existing file: POSIX close can release this process's SQLite lock.
  try { fs.closeSync(fs.openSync(file, 'wx', 0o600)); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || (stat.mode & 0o777) !== 0o600 ||
    (typeof process.getuid === 'function' && stat.uid !== process.getuid())) throw new Error('the trial lock must be a private regular file');
  const db = new DatabaseSync(file);
  try { db.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE'); }
  catch (error) {
    db.close();
    if (error.errcode === 5 || error.errcode === 6) throw trialAlreadyRunning(storedTrialPort(defaultPath(home, '.config/dot-bridge')), shellQuote(home));
    throw error;
  }
  return () => db.close();
}

// A one-commit repository that lives in the trial home. The commit time is fixed, so the revision is the same on every run.
// Returns the bare repository path and the full revision, or `skipped` with what to say when git or python3 (which the mirror
// fetch needs) is missing. That is no failure of the trial: a job without a repository needs neither.
async function prepareDemoRepository(home, signal, tryAgain) {
  const run = (cmd, args, options = {}) => new Promise((resolve, reject) => execFile(cmd, args, { timeout: 30_000, signal, ...options },
    (error, stdout, stderr) => error ? reject(new Error(`${cmd} ${args.join(' ')} failed: ${safeDiagnostic((stderr || error.message).trim(), 4000)}`)) : resolve(stdout.trim())));
  for (const [tool, arg, fix] of [['git', '--version', 'install Git'], ['python3', '--version', 'install Python 3.8 or newer']]) {
    try { await run(tool, [arg]); } catch (error) { if (signal?.aborted) throw error; return { skipped: `Skipped the example repository: could not run ${tool} --version. Questions without a repository still work. For repository jobs, ${fix} if needed and make sure ${tool} is on your PATH, then try again.` }; }
  }
  const dir = path.join(home, 'demo'), bare = path.join(dir, 'hello.git');
  if (fs.existsSync(dir) && (fs.lstatSync(dir).isSymbolicLink() || !fs.lstatSync(dir).isDirectory())) throw new Error(`${dir} is not a plain directory; remove it, then run this command again:\n${commandLine(tryAgain)}`);
  if (fs.existsSync(bare) && fs.lstatSync(bare).isSymbolicLink()) throw new Error(`${bare} is a symbolic link; remove it, then run this command again:\n${commandLine(tryAgain)}`);
  // The same sanitized environment builds the repository and reads its revision, so no host Git setting reaches either step.
  const when = '2026-01-01T00:00:00Z';
  const env = { PATH: process.env.PATH, HOME: home, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'Dalan demo', GIT_AUTHOR_EMAIL: 'demo@example.invalid', GIT_COMMITTER_NAME: 'Dalan demo', GIT_COMMITTER_EMAIL: 'demo@example.invalid', GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when };
  if (!fs.existsSync(bare)) {
    fs.mkdirSync(dir, { recursive: true });
    // A fresh scratch directory each time: an interrupted earlier run or a planted link cannot be reused or followed.
    const work = fs.mkdtempSync(path.join(dir, 'work-'));
    try {
      fs.writeFileSync(path.join(work, 'README.md'), `# ${DEMO_TITLE}\n\nThis repository exists only for \`dalan try\`.\n`);
      await run('git', ['-c', 'init.templateDir=', '-C', work, 'init', '-q', '-b', 'main', '--object-format=sha1'], { env });
      await run('git', ['-C', work, 'add', 'README.md'], { env });
      await run('git', ['-C', work, '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', 'commit', '-q', '--no-verify', '-m', 'Add the demo README'], { env });
      await run('git', ['-c', 'init.templateDir=', 'clone', '-q', '--bare', work, bare], { env });
    } finally { fs.rmSync(work, { recursive: true, force: true }); }
  }
  return { bare, sha: await run('git', ['-C', bare, 'rev-parse', 'refs/heads/main'], { env }) };
}

// `pickPort` and `clock` are seams for tests: the first stands in for the free-port search so a lost race can be reproduced,
// the second for the time and the wait between polls so minutes of waiting need no real minutes.
// The worker wrote the report; it reaches the terminal only through terminalSafe, right before the acceptance prompt.
export function finishedNotice(jobId, job) {
  if (job.report?.outcome !== 'completed') {
    return terminalSafe(`\nYour worker did not complete ${jobId}. Outcome: ${job.report?.outcome ?? 'unknown'}. Summary:\n${workerLines(job.report?.summary ?? job.report?.result ?? '(empty)')}`);
  }
  const report = workerLines(job.report?.result || '(empty)');
  // The job asks for an exact phrase, so that this can be seen without judging the answer.
  return terminalSafe(hasPhrase(job) ? `\n✔ Your worker finished ${jobId}. Report:\n${report}`
    : `\nYour worker finished ${jobId}, but the job asked for the exact phrase "${REPORT}", and it is not in the report:\n${report}`);
}
const hasPhrase = job => String(job.report?.result ?? '').includes(REPORT);

// Shared by runTry and its no-network regression: no non-completed report reaches ask or accept.
export async function reviewFinishedJob(jobId, job, { say, ask, accept, exited, stopRequested, ownCommand }) {
  say(finishedNotice(jobId, job));
  if (job.report?.outcome !== 'completed') return true;
  if (hasPhrase(job)) say(`The job asked for exactly: ${REPORT}`);
  const answer = await ask('Is this answer right? Your y is only noted; it changes no files. [y/N] ');
  if (exited() && !stopRequested()) return false;
  if (answer?.trim().toLowerCase() === 'y') { await accept(); say('Recorded as accepted.'); }
  else say(stopRequested() ? '\nNot recorded.' : `Not recorded. Decide later while the bridge runs:\n${commandLine(ownCommand('decide', jobId, hasPhrase(job) ? 'accepted' : 'not_useful'))}`);
  return true;
}

// The agent for the jobs: the first of them on the person's own PATH, or null. The program is only looked up: starting somebody's agent to ask its
// version can update it, sign it in or take seconds, so the lines for both versions of opencode are printed.
export const installedAgent = env => agentsHere(env)[0] ?? null;
// The agent that the person works in and that sends the jobs: Claude Code when it is there, as in the README.
const CODEX = { program: 'codex', name: 'Codex CLI' }; // it can send a trial's jobs; no printed line lets it do them
export const sendingAgent = env => { const here = agentsHere(env, [...AGENTS, CODEX]); return ['claude', 'codex', 'opencode'].map(name => here.find(({ program }) => program === name)).find(Boolean) ?? null; };
function agentsHere(env, agents = AGENTS) {
  const executable = file => { try { fs.accessSync(file, fs.constants.X_OK); return fs.statSync(file).isFile(); } catch { return false; } };
  return agents.filter(({ program }) => ownPathFolders(env).some(dir => executable(path.join(dir, program))));
}

// How the agent that a person works in gets Dalan's tools, with this trial's home.
export function connectAgent({ agent, home, cli, ownCommand }) {
  if (agent?.program === 'opencode') return commandBlock('For opencode:', ownCommand('setup', '--client', 'opencode', '--write'));
  // `setup` and not `codex mcp add`: only `setup` sets the long time limit that dalan_wait needs.
  if (agent?.program === 'codex') return commandBlock('For Codex CLI: this prints a few lines. Paste them at the end of ~/.codex/config.toml.', ownCommand('setup', '--client', 'codex-cli'));
  return commandBlock('For Claude Code, in that folder:', `claude mcp add dalan --env DALAN_HOME=${shellQuote(home)} -- ${cli === NPX_DALAN ? 'npx -y @tnunamak/dalan' : cli} mcp`);
}
// For the end of a trial that printed the Claude Code line. Claude Code keeps that entry for the one project, and there it comes
// before the entry of an installed Dalan.
export const removeFromClaude = 'If you added this trial to Claude Code, remove it there when you no longer use the trial, also if you install Dalan. Close Claude Code first, because it could write the entry back. In each folder where you added it, run:\n  claude mcp remove dalan --scope local';
const REMOVE_ENTRY = { codex: 'If you added this trial to Codex CLI, take it out when you no longer use the trial:\n  codex mcp remove dalan',
  opencode: 'If you added this trial to opencode, take it out when you no longer use the trial: delete the "dalan" entry in your opencode settings, normally ~/.config/opencode/opencode.json.' };
export const removeFrom = agent => REMOVE_ENTRY[agent?.program] ?? removeFromClaude;
const worksWithClaude = agent => !Object.hasOwn(REMOVE_ENTRY, agent?.program ?? '');
// Claude Code refuses a name that the folder has, such as the entry of an earlier trial.
export const CLAUDE_HAS_DALAN = '   If Claude Code says that "dalan" exists already, run this first, then the line above again:\n  claude mcp remove dalan --scope local';
// A first real job: the example project's failing tests. The sender's agent puts the files in the job, so it needs no repository.
export const firstQuestion = who => `"npm test fails. Have ${who} fix it with Dalan."`;

// After the first job, when the worker is proved: what is left before the agent that a person works in can send it a real job.
export const nextSteps = ({ agent, home, cli, ownCommand, example }) => `
Next, have it fix something. Open another terminal:
1. ${exampleLine(example)}
${commandLine(`cd ${shellQuote(example)}`)}
2. Connect the agent that you work in. ${connectAgent({ agent, home, cli, ownCommand })}
${worksWithClaude(agent) ? `${CLAUDE_HAS_DALAN}\n` : ''}   Other agents: ${docsUrl('docs/clients/README.md')}
3. Start that agent there and ask it: ${firstQuestion('another agent')}
The same works in a small project of your own.${worksWithClaude(agent) ? ' Run the line of step 2 in its folder first: Claude Code keeps it for one folder only.' : ''}
For a whole repository, let jobs read it on GitHub first:
${commandLine(ownCommand('worker', 'allow', WORKER, 'OWNER/REPO'))}
   Then go to your checkout of it${worksWithClaude(agent) ? ', run the line of step 2 there too' : ''}, start that agent and say: "Use Dalan to make this change: ..."
Leave this terminal and the worker's terminal open.`;

export async function runTry({ argv = [], env = process.env, out = process.stdout, input = process.stdin, signal, pickPort = choosePort, errorContext = {}, clock = { now: () => performance.now(), sleep }, beforeCommand = null, hosted = {}, spawnServer = spawn } = {}) {
  const options = parseTryArgs(argv);
  // The mode is asked only on a terminal. A pipe, CI or `< /dev/null` never opens a public route: it runs the local self-check.
  const interactive = hosted.interactive ?? Boolean(input.isTTY && out.isTTY);
  if (options.mode === 'public' || (!options.mode && interactive)) {
    const hostedMode = await import('./try-hosted.mjs');
    if (!options.mode) Object.assign(options, await (hosted.chooseMode ?? hostedMode.chooseMode)({ input, out, signal }));
    if (options.mode === 'cancelled' || signal?.aborted) { out.write('Stopped. Nothing was started.\n'); return; }
    if (options.mode === 'public') {
      if (options.callbacks.length) throw new Error(PUBLIC_CALLBACK_ERROR);
      const cli = errorContext.cli ?? `node ${errorContext.shellCli ?? shellQuote(path.join(repo, 'bin/dalan.mjs'))}`;
      if (!interactive) throw new Error(`Hosted setup needs an interactive terminal for the URL and connection approval. Run this in an interactive terminal:\n${commandLine(`${cli} try --public${options.route !== undefined ? ` --route ${shellQuote(options.route)}` : ''}`)}`);
      return (hosted.runHosted ?? hostedMode.runHosted)({ options, env, out, input, signal, errorContext, clock, deps: hosted, helpers: tryInternals });
    }
  }
  if (options.mode === 'local') errorContext.tryFlags = ' --local';
  const realHome = fs.realpathSync(os.homedir());
  const home = prepareHome(options.home ?? env.DALAN_HOME ?? path.join(realHome, '.local/share/dalan-trial'), realHome);
  errorContext.home = home;
  const release = acquireTrialHome(home);
  try { return await runLocalTrial({ home, options, env, out, input, signal, pickPort, errorContext, clock, beforeCommand, spawnServer }); }
  finally { release(); }
}

// Clock-driven seam for testing the startup wait without starting a bridge.
export async function waitForListening({ clock, signal, isListening, isExited, exitStatus, say, startedAt = clock.now() }) {
  const limitMs = 60_000;
  let told = false;
  for (;;) {
    signal?.throwIfAborted();
    const waitedMs = clock.now() - startedAt;
    if (isExited()) {
      const { exitCode, signalCode } = exitStatus();
      const status = signalCode ? `signal ${signalCode}` : Number.isInteger(exitCode) ? `exit code ${exitCode}` : 'exit status unavailable';
      return { ready: false, waitedMs, detail: `the server process ended (${status})` };
    }
    if (isListening()) return { ready: true, waitedMs };
    if (waitedMs >= limitMs) return { ready: false, waitedMs, detail: 'the server did not start listening within 60 seconds' };
    if (waitedMs >= 5_000 && !told) {
      say('The bridge is still starting. A slow computer may need up to 60 seconds.');
      told = true;
    }
    await clock.sleep(Math.min(100, limitMs - waitedMs));
  }
}

async function runLocalTrial({ home, options, env, out, input, signal, pickPort, errorContext, clock, beforeCommand, spawnServer }) {
  const say = line => out.write(`${terminalSafe(line)}\n`);
  // Commands the user is told to run: the checkout's own CLI by absolute path (dalan need not be on PATH), with the trial home.
  const cliPath = errorContext.shellCli ?? shellQuote(path.join(repo, 'bin/dalan.mjs'));
  const cli = errorContext.cli ?? `node ${cliPath}`;
  const ownCommand = (...words) => `DALAN_HOME=${shellQuote(home)} ${cli} ${words.join(' ')}`;
  const started = clock.now();
  say(`Dalan trial. Home: ${home}`);
  const shellHome = shellQuote(home);
  errorContext.shellHome = shellHome;

  const configDir = defaultPath(home, '.config/dot-bridge');
  const freshHome = !fs.existsSync(path.join(configDir, 'workers.json'));
  let storedPort = storedTrialPort(configDir);
  // This home's own bridge already holds its port. Say so before anything below touches the running trial's grant or files.
  if (storedPort && !await portFree(storedPort) && await socketAnswers(adminSocketPath(defaultPath(home, '.local/share/dot-bridge')))) {
    throw trialAlreadyRunning(storedPort, shellHome);
  }
  // The saved public URL names the port and is the issuer; changing it ends every connection. Do not start on another port.
  if (storedPort && options.port && options.port !== storedPort) {
    const error = new Error(`this trial home is tied to port ${storedPort}; it cannot run on port ${options.port}. Start a separate trial in a new home on that port`);
    error.alternatePort = options.port;
    throw error;
  }

  // Input that has ended (`dalan try < /dev/null`, a closed terminal) is treated like Ctrl-C once the demo is done:
  // nobody can answer a question or press Ctrl-C, so the bridge stops instead of waiting for a signal that cannot come.
  const lines = readline.createInterface({ input });
  let inputEnded = false;
  lines.once('close', () => { inputEnded = true; });
  const stopRequested = () => signal?.aborted || inputEnded;
  const { promise: stopPromise, resolve: requestStop } = Promise.withResolvers();
  if (signal?.aborted) requestStop();
  signal?.addEventListener('abort', requestStop, { once: true });
  lines.once('close', requestStop);
  // A wait for the owner also ends when the bridge process ends: nobody can finish what the owner is being asked about.
  // `stopped` is replaced when the server restarts, so it is read at the time of the wait.
  const untilStopRequested = () => Promise.race([stopPromise, stopped]);
  // null means no answer: Ctrl-C, the input ended, or the bridge exited.
  const ask = question => {
    if (stopRequested() || exited) return null;
    out.write(question);
    return new Promise(resolve => {
      const done = answer => { lines.off('line', done); lines.off('close', onClose); signal?.removeEventListener('abort', onClose); resolve(answer); };
      const onClose = () => done(null);
      lines.once('line', done); lines.once('close', onClose); signal?.addEventListener('abort', onClose, { once: true });
      stopped.then(onClose);
    });
  };

  // Repository workspaces are on in the trial. Only the demo repository is redirected, to the local copy above, so the
  // repository step needs no network and no GitHub login. Every other repository is denied until the owner grants it.
  const baseEnv = {
    ...Object.fromEntries(['PATH', 'TMPDIR', 'LANG', 'NODE_OPTIONS'].filter(k => env[k] !== undefined).map(k => [k, env[k]])),
    // A clone URL for a repository the owner names (a local path works), so a worker can use a local clone with no GitHub login.
    ...Object.fromEntries(Object.entries(env).filter(([k, v]) => /^DALAN_GITHUB_(?:URL|REPO_URL)_[A-Z0-9_]+$/.test(k) && v)),
    HOME: home, DALAN_LOOPBACK: '1', DALAN_AUTH_MODE: 'builtin',
    DALAN_ENABLE_WORKSPACE: '1', DALAN_WORKSPACE_ROOT: path.join(home, 'workspace'), DALAN_MIN_FREE_BYTES: String(256 * 2 ** 20),
  };
  let demoRepo = { skipped: 'Skipped one check: the demo repository was not prepared.' };
  let port = null;
  // Approving is the one command a person must confirm. This process already asked them on its own terminal (or is
  // approving its own demo worker), so the child gets a one-use nonce handoff, never an environment switch.
  const dalan = async args => {
    const env = { ...baseEnv, DALAN_PORT: String(port) };
    const fail = error => Object.assign(new Error(`dalan ${args.slice(0, 2).join(' ')} failed: ${safeDiagnostic(String(error.message ?? error).trim(), 4000)}`), { commandFailed: true });
    try { await beforeCommand?.(args); } catch (error) { throw fail(error); }
    if (args[0] === 'connect' && args[1] === 'approve')
      return runWithHumanHandoff({ home, command: process.execPath, args: [path.join(repo, 'bin/dalan.mjs'), ...args], env, cwd: repo, timeout: COMMAND_MS, signal }).catch(error => { throw fail(error); });
    return new Promise((resolve, reject) => execFile(process.execPath, [path.join(repo, 'bin/dalan.mjs'), ...args],
      { env, cwd: repo, timeout: COMMAND_MS, signal }, (error, stdout, stderr) =>
        error ? reject(fail(new Error((stderr || stdout || error.message).trim()))) : resolve(stdout)));
  };

  // The trial owns `demo/` and the `req_*.json` request files in its home. Its one authority change is the demo grant.
  // Cleanup runs from the same place on every exit, and again at the next start for a run that was killed. It uses no abort
  // signal, so Ctrl-C cannot cancel the revocation. Job history stays in the trial home: only the grant and the files go.
  const grantHeld = () => {
    try { return JSON.parse(fs.readFileSync(path.join(configDir, 'workers.json'), 'utf8')).workers?.[WORKER]?.repos?.some(r => String(r).toLowerCase() === DEMO_REPO) === true; }
    catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  };
  // Returns true only when the grant is confirmed gone and the demo files are removed.
  const cleanupTrial = async () => {
    let clean = true;
    try {
      if (grantHeld()) {
        await new Promise((resolve, reject) => execFile(process.execPath, [path.join(repo, 'bin/dalan.mjs'), 'worker', 'deny', WORKER, DEMO_REPO],
          { env: { ...baseEnv, DALAN_PORT: String(port ?? storedPort ?? 8799) }, cwd: repo, timeout: 30_000 }, error => error ? reject(error) : resolve()));
        if (grantHeld()) throw new Error('the grant is still in the profile');
      }
    } catch (error) {
      clean = false;
      printTryError(out, new Error(`Could not revoke the demo grant (${error.message.split('\n')[0]}).\n${commandBlock('Revoke it with:', ownCommand('worker', 'deny', WORKER, DEMO_REPO))}`), errorContext);
    }
    try {
      fs.rmSync(path.join(home, 'demo'), { recursive: true, force: true });
      for (const name of fs.readdirSync(home)) if (/^req_[0-9a-f-]+\.json$/.test(name)) fs.rmSync(path.join(home, name), { force: true });
    } catch (error) { clean = false; printTryError(out, new Error(`Could not remove the demo files in ${home}: ${error.message}`), errorContext); }
    return clean;
  };

  const logFile = path.join(home, 'server.log');
  errorContext.logFile = logFile;
  errorContext.shellLog = shellQuote(logFile);
  let server = null, exited = true, stopped = Promise.resolve();
  let listening = false, addressInUse = false, killed = false;
  const startServer = () => {
    const log = fs.openSync(logFile, 'w', 0o600);
    try { fs.fchmodSync(log, 0o600); } finally { fs.closeSync(log); }
    listening = false;
    addressInUse = false;
    killed = false;
    // Server output is sanitized line by line before it is persisted; a partial line is held until it completes.
    server = spawnServer(process.execPath, [path.join(repo, 'src/server.mjs')], { env: { ...baseEnv, DALAN_PORT: String(port), DALAN_TRIAL_WORKER: WORKER }, cwd: repo, stdio: ['pipe', 'pipe', 'pipe'] });
    exited = false;
    const child = server;
    const sinks = [child.stdout, child.stderr].map(stream => {
      const persist = createLineMasker(text => {
        fs.appendFileSync(logFile, text);
        // The masker emits complete lines even when the child splits a marker across chunks.
        listening ||= /^MCP listening(?:[ \t]|$)/m.test(text);
        addressInUse ||= /(?:^|\n)(?:Error:[ \t]*)?listen EADDRINUSE(?=[: \t\r\n]|$)/.test(text);
        signInEnded ||= /^Trial sign-in ended\./m.test(text);
        signInNotEnded ??= /^Trial sign-in not ended: (.*)/m.exec(text)?.[1] ?? null;
      });
      stream.setEncoding('utf8').on('data', chunk => persist(chunk));
      return persist;
    });
    stopped = waitForChildExit(child, {
      onClose: () => { for (const flush of sinks) flush('', true); exited = true; },
      onError: error => { fs.appendFileSync(logFile, `process error: ${safeDiagnostic(error.message, 1000)}\n`); },
    });
  };
  const stop = async () => {
    if (exited) return;
    server.kill('SIGTERM');
    await Promise.race([stopped, sleep(5000)]);
    if (!exited) { killed = true; server.kill('SIGKILL'); await stopped; }
  };

  let cleanupOnExit = false, failure, leaving = null;
  // What the bridge says about the sign-in it ends as it stops.
  let signInEnded = false, signInNotEnded = null;
  const stoppedByOwner = Symbol('trial stopped');
  try {
    if (!await cleanupTrial()) {
      throw new Error(`Previous trial cleanup failed in ${home}. Correct the cleanup error above.\n${commandBlock('Retry with:', `${cli} try --home ${shellHome}`)}`);
    }
    cleanupOnExit = true;
    signal?.throwIfAborted();
    demoRepo = await prepareDemoRepository(home, signal, `${cli} try --home ${shellHome}`);
    if (demoRepo.bare) baseEnv[githubCloneOverrideKey(DEMO_REPO)] = demoRepo.bare;
    // The probe for a free port can lose a race with another process, so a bind failure on a port this command chose
    // retries on the next free one. A port the user named, or one a reused home already points at, is not changed.
    const tried = new Set();
    const seconds = ms => `${(ms / 1000).toFixed(1)}s`;
    const startupTimings = [`preparation ${seconds(clock.now() - started)}`];
    const timing = () => `Startup timing: ${startupTimings.join('; ')}; total ${seconds(clock.now() - started)}.`;
    for (let attempt = 1; ; attempt++) {
      const attemptAt = clock.now();
      port = await pickPort({ requested: options.port, stored: storedPort, skip: tried });
      tried.add(port);
      if (freshHome) await dalan(['init', '--worker', WORKER, '--enable-workspace', '--public-url', `http://127.0.0.1:${port}`]);
      const serverAt = clock.now();
      startServer();
      const result = await waitForListening({
        // Real time, also when a test makes up the trial's: the server is a real process.
        clock: { now: () => performance.now(), sleep }, signal, say,
        isListening: () => listening, isExited: () => exited,
        exitStatus: () => ({ exitCode: server.exitCode, signalCode: server.signalCode }),
      });
      startupTimings.push(`attempt ${attempt}: setup ${seconds(serverAt - attemptAt)}, server ${seconds(result.waitedMs)}`);
      if (result.ready) break;
      const logged = fs.readFileSync(logFile, 'utf8').trim();
      const tail = lastLines(logged);
      const stopAt = clock.now();
      await stop();
      startupTimings[startupTimings.length - 1] += `, stop ${seconds(clock.now() - stopAt)}`;
      if (attempt < 3 && freshHome && !options.port && addressInUse) {
        fs.rmSync(configDir, { recursive: true, force: true });
        storedPort = null;
        continue;
      }
      const error = new Error(`the bridge did not start: ${result.detail}. ${timing()} Last log lines:\n${tail}`);
      error.tryKind = 'startup';
      throw error;
    }
    errorContext.started = true;
    say(`✔ Dalan is running at http://127.0.0.1:${port}, for this computer only. Log: ${logFile}`);
    const secret = /^BRIDGE_PATH_SECRET=(.+)$/m.exec(fs.readFileSync(path.join(configDir, 'env'), 'utf8'))?.[1];
    registerSecret(secret);
    const mcpUrl = `http://127.0.0.1:${port}/${secret}/mcp`;
    // `connect pending` masks the path secret, so compare against the masked form.
    const shownMcpUrl = `${new URL(mcpUrl).origin}/<secret>/mcp`;
    // The URL is a credential, so it goes to a private file in the trial home, never to the output.
    const urlFile = path.join(home, 'resource-url');
    fs.rmSync(urlFile, { force: true });
    fs.writeFileSync(urlFile, `${mcpUrl}\n`, { mode: 0o600 });
    fs.chmodSync(urlFile, 0o600);
    writeWorkerInstructions(home);

    // While a person may be using this trial, only these end it.
    const endIfOver = () => {
      if (stopRequested()) { if (!signal?.aborted) say('Input ended. Stopping the bridge.'); throw stoppedByOwner; }
      if (exited) { const error = new Error('the bridge stopped unexpectedly'); error.tryKind = 'unexpected'; throw error; }
    };
    const keepTrying = patience({ clock, pause: () => Promise.race([clock.sleep(POLL_MS), untilStopRequested()]), endIfOver, say, logFile });
    // A pause outlasts a restart, and no worker may take a job in it, the self-check's own one included. The bridge runs, so the owner
    // can read results and end the pause; the trial goes on when it is over.
    const pausedAt = clock.now();
    for (let told = null; ;) {
      const status = await keepTrying(async () => JSON.parse(await dalan(['status', '--json'])));
      if (!status.paused) { if (told) say('The pause is over. The trial goes on.'); break; }
      const line = `Dalan is paused${pauseEnds(status)}${status.pause_reason ? ` (${terminalSafeLine(status.pause_reason)})` : ''}, so no job is handed out. The trial goes on when the pause ends. To end it now, run in another terminal:`;
      if (line !== told) say(`${line}\n${commandLine(ownCommand('resume'))}`);
      told = line;
      await Promise.race([clock.sleep(POLL_MS), untilStopRequested()]);
      endIfOver();
    }
    const pausedMs = clock.now() - pausedAt;

    for (const pattern of [...DEFAULT_CALLBACKS, ...options.callbacks]) await dalan(['connect', 'allow-callback', pattern]);
    await dalan(['connect', 'stop']); // a window left from an earlier run cannot be extended
    await openSignIn({ dalan, worker: WORKER, say, clock });

    const submit = async (requestId = `req_${randomUUID()}`) => {
      const file = path.join(home, `${requestId}.json`);
      fs.writeFileSync(file, JSON.stringify({ schema_version: 1, request_id: requestId, brief: BRIEF, inputs: [], expected_output: `Text report containing: ${REPORT}.`, execution_scope: 'read-only' }), { mode: 0o600 });
      await dalan(['submit', '--worker', WORKER, '--execution', 'none', '--deliver', 'none', '--consumer', 'owner-digest', '--file', file, '--json']);
      return requestId;
    };
    const job = async requestId => JSON.parse(await dalan(['get', requestId, '--consumer', 'owner-digest', '--json']));
    const pendingNow = async () => parsePending(JSON.parse(await dalan(['connect', 'pending', '--json', '--verbose'])));

    // A demo job that an earlier start did not finish still holds the worker's only place, for up to an hour, and its demo
    // worker is gone. The trial made that job, so it cancels it. The file names the job from before it exists until it is done.
    const demoRunFile = path.join(home, '.demo-job');
    const demoRun = id => fs.writeFileSync(demoRunFile, id, { mode: 0o600 });
    let leftOver = null;
    try { leftOver = /^req_[0-9a-f-]{36}$/.exec(fs.readFileSync(demoRunFile, 'utf8'))?.[0]; } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (leftOver) await dalan(['cancel', leftOver]).catch(error => { if (signal?.aborted) throw error; }); // it may be finished, or never sent

    // 1. The built-in demo worker: real pairing, a real MCP session, real job tools. Ctrl-C stops every step.
    const demoId = `req_${randomUUID()}`;
    demoRun(demoId);
    await submit(demoId);
    const pairing = await beginPairing(mcpUrl, { signal });
    await dalan(['connect', 'approve', pairing.code, '--worker', WORKER, '--confirm-redirect', DEMO_REDIRECT, '--replace']);
    const token = await pairing.complete();
    // A job of the owner's from an earlier start can still hold the worker's only place. The trial is useful without its
    // self-check, and the owner needs it running to finish or cancel that job.
    const busy = await workJob(mcpUrl, token, demoId, { report: REPORT, signal }).then(() => false, error => { if (!/"error":"capacity_full"/.test(error.message)) throw error; return true; });
    if (busy) {
      await dalan(['cancel', demoId]);
      let noClaimed=false;
      try {
        const page=JSON.parse(await dalan(['jobs','--json','--status','claimed','--worker',WORKER,'--since','all','--limit','1']));
        noClaimed=Array.isArray(page?.jobs)&&page.jobs.length===0&&!page.next_cursor;
      } catch(error) { if(signal?.aborted)throw error; }
      if(noClaimed) say(`Self-check skipped: a cancelled job from an earlier start still holds the place of worker "${WORKER}". To get a worker now, start a new trial with --home and a new folder.`);
      else say(`Self-check skipped: a job from an earlier start is still open for worker "${WORKER}", which takes one job at a time. To see it:\n${commandLine(ownCommand('jobs', '--json', '--status', 'claimed'))}\nIf "dalan worker run" had that job, start it again: it puts the job back in the queue. If your agent still gets no job here, start a new trial with --home and a new folder.`);
    } else {
      const done = await job(demoId);
      if (done.status !== 'finished' || done.report?.result !== REPORT) throw new Error(`demo job did not finish as expected: ${done.status}`);
      await dalan(['decide', demoId, 'accepted']);
      const firstJobSeconds = ((clock.now() - started - pausedMs) / 1000).toFixed(1);
      let selfCheck = `a built-in test agent did a job`;

      // 2. A repository job: refused before a grant, then finished by the same demo worker through the real claim path.
      if (demoRepo.bare) {
        const submitRepo = async (repoName, requestId) => {
          const file = path.join(home, `${requestId}.json`);
          fs.writeFileSync(file, JSON.stringify({ schema_version: 1, request_id: requestId, brief: 'Read README.md at the pinned commit and report its title. Do not run checks or change files.',
            inputs: [{ github_repo: repoName, base_sha: demoRepo.sha }], expected_output: 'README title and pinned revision; no patch or check claim.', scope_paths: ['README.md'], execution_scope: 'read-only' }), { mode: 0o600 });
          return dalan(['submit', '--worker', WORKER, '--execution', 'none', '--deliver', 'none', '--consumer', 'owner-digest', '--file', file, '--json']);
        };
        let refusal = null;
        const deniedId = `req_${randomUUID()}`;
        try { await submitRepo(DENIED_REPO, deniedId); } catch (error) { refusal = error.message; }
        // The refusal must also leave no job behind: `get` must not find it.
        const leftBehind = await job(deniedId).then(() => true, error => { if (!/"code":"unknown_request"/.test(error.message)) throw error; return false; });
        if (!refusal || !/not allowed/.test(refusal) || leftBehind) { const error = new Error(`a repository job for ${DENIED_REPO} was not refused cleanly before any grant; stopping`); error.tryKind = 'invariant'; throw error; }
        await dalan(['worker', 'allow', WORKER, DEMO_REPO]);
        // The grant is exact: another repository is still refused, and the refusal is recorded.
        const stillDenied = await submitRepo(DENIED_REPO, `req_${randomUUID()}`).then(() => false, error => /not allowed/.test(error.message));
        if (!stillDenied) { const error = new Error(`a repository job for ${DENIED_REPO} was not refused after the grant; stopping`); error.tryKind = 'invariant'; throw error; }
        const repoId = `req_${randomUUID()}`;
        demoRun(repoId);
        // Dalan says "not stored" only when it is sure, so the same request can go once more.
        const exampleReason = error => /"stored":false|send_not_stored/.test(error.message) ? /"reason":"((?:[^"\\]|\\.)*)"/.exec(error.message)?.[1] ?? 'no reason given' : null;
        try { await submitRepo(DEMO_REPO, repoId); }
        catch (first) {
          if (exampleReason(first) === null) throw first;
          fs.appendFileSync(logFile, `trial ${new Date().toISOString()}: the example repository was not ready: ${safeDiagnostic(first.message.replace(/\s+/g, ' '), 1000)}; trying once more\n`);
          await clock.sleep(2000);
          await submitRepo(DEMO_REPO, repoId).catch(error => {
            const reason = exampleReason(error);
            throw reason === null ? error : new Error(`A test agent did a job without a repository, but the check with a small example repository failed twice. The example is on this computer, so this is not about GitHub or your accounts. The reason: ${safeDiagnostic(reason, 400)}`);
          });
        }
        await workRepositoryJob(mcpUrl, token, repoId, { sha: demoRepo.sha, signal });
        const repoDone = await job(repoId);
        if (repoDone.status !== 'finished' || !repoDone.report?.result?.includes(DEMO_TITLE) || !repoDone.report.result.includes(demoRepo.sha)) throw new Error(`repository demo job did not finish as expected: ${repoDone.status}`);
        await dalan(['decide', repoId, 'accepted']);
        selfCheck += '; it could read the one repository it was allowed, and no other';
      }
      say(`✔ Self-check passed in ${firstJobSeconds} s: ${selfCheck}.`);
      if (!demoRepo.bare) say(demoRepo.skipped);
    }
    fs.rmSync(demoRunFile, { force: true });
    // The demo's work is done, so end its connection. Your worker then pairs without replacing anything.
    await dalan(['connect', 'revoke', WORKER]);

    // 3. The user's own worker.
    if (inputEnded && !signal?.aborted) {
      say('\nInput ended, so nobody can approve a worker. Stopping the bridge. To connect your worker, run:');
      say(`  ${cli} try --home ${shellHome}`);
    } else {
      // The job of an earlier start that no worker took would be done first, and its report would turn up as an unread result.
      const firstJobFile = path.join(home, '.first-job');
      let earlier = null;
      try { earlier = /^req_[0-9a-f-]{36}$/.exec(fs.readFileSync(firstJobFile, 'utf8'))?.[0]; } catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (earlier) await dalan(['cancel-if-queued', earlier]).catch(error => { if (signal?.aborted) throw error; }); // a worker may have it, or have finished it
      // Before the first job, which a usage limit can stop: the example can then still be done with another agent.
      const example = placeExample(home);
      const jobId = `req_${randomUUID()}`;
      fs.writeFileSync(firstJobFile, jobId, { mode: 0o600 });
      await submit(jobId);
      let promptShown = false;
      const sayPrompt = lead => { promptShown = true; say(`${lead}\n  "${workerPrompt(jobId)}"`); };
      say('');
      const agent = installedAgent(env);
      say(`Job ${jobId} is queued for your worker. Now let a real agent do it. ${agentMay(true)} Open a second terminal and run:`);
      const runLine = command => commandLine(`${ownCommand('worker', 'run', WORKER)} -- ${command}`);
      say(runLine((agent ?? AGENTS[0]).run));
      if (agent?.older) say(`With ${agent.older.name}, run this instead:\n${runLine(agent.older.run)}`);
      if (!agent) say(`This line starts ${AGENTS[0].name}, which has a free model. Dalan did not find it on this computer. Install it first, then run the line above:\n${commandLine('npm install -g --allow-scripts=@opencode/cli @opencode/cli')}\nDo you use Codex CLI? It can send the jobs. Let opencode do them here, or connect Codex by hand (link below).`);
      else if (agent.program !== AGENTS[0].program) say(`This line starts ${agent.name}, which uses your own plan. Dalan did not find ${AGENTS[0].name}, which has a free model: to use that, follow step 2 of the example guide instead: ${docsUrl('docs/getting-started.md','try-the-example')}.`);
      say(`For another agent, put its command after the two dashes. More: ${docsUrl('docs/worker-run.md')}`);
      say('');
      say(`To connect an agent by hand instead: ${docsUrl('docs/worker-clients.md')}`);
      say(`  MCP URL file: ${urlFile}`);
      if (options.verbose) {
        say(`  MCP URL (secret hidden): ${shownMcpUrl}`);
        say('  It is an HTTP MCP server with OAuth. Keep the URL private.');
        say(`  Callbacks: ${[...DEFAULT_CALLBACKS, ...options.callbacks].join(', ')}. To add one, restart with:`);
        say(commandLine(`${cli} try --home ${shellHome}${options.callbacks.map(pattern => ` --callback ${shellQuote(pattern)}`).join('')} --callback PATTERN`));
        sayPrompt('When it is connected, send it:');
      }
      say('');
      say('Waiting for the agent in your second terminal. Ctrl-C stops the trial.');

      const seen = new Set();
      const tellWhenFull = fullWindowNotice(say, ownCommand('connect', 'reset'));
      let approved = false, dropped = false, reminded = 0, retryNow = false;
      let remindAt = clock.now() + DIAGNOSE_AFTER_MS;
      const remind = current => {
        // A job that was taken and is queued again was given back: the worker's own terminal knows why.
        if (current.timing?.attempts?.length) return say(`\nStill waiting: a worker took ${jobId} and gave it back. If you use "dalan worker run", its terminal says why.`);
        say(`\nStill waiting for your worker to claim ${jobId}.${approved ? ` It was approved but has not claimed the job yet.${promptShown ? ' If you have not sent it the prompt above, send it now.' : ''} If its sign-in failed, a new attempt appears here for approval.` : ''} Check from another terminal:`);
        for (const words of [['connect', 'pending'], ['connect', 'start', '--worker', WORKER], ['status']]) say(commandLine(ownCommand(...words)));
      };
      const pendingSoon = () => keepTrying(pendingNow);
      const deadlines = new Map();
      const showNext = () => { const sender = sendingAgent(env); leaving = removeFrom(sender); say(`The bridge stays up. Ctrl-C stops it.\n${nextSteps({ agent: sender, home, cli, ownCommand, example })}`); };
      const firstJob = () => job(jobId).catch(orDeleted);
      while (!exited && !stopRequested()) {
        const current = await keepTrying(firstJob);
        if (current.status === 'finished') {
          const reviewed = await reviewFinishedJob(jobId, current, {
            say, ask, accept: () => keepTrying(() => dalan(['decide', jobId, 'accepted'])), // the same decision again records nothing new
            exited: () => exited, stopRequested, ownCommand,
          });
          if (!reviewed) break;
          if (!stopRequested()) { showNext(); await untilStopRequested(); }
          break;
        }
        // Nobody does this job any more. The trial goes on without it, and a worker that is not let in yet still can be.
        if (current.status === 'cancelled' || current.status === 'deleted') {
          if (!dropped) { dropped = true; say(`\nThe test job ${jobId} was ${current.status}, so no worker does it. The trial goes on without it.${approved ? '' : ' Your worker can still ask to be let in.'}`); showNext(); } // at once: a worker can also be let in from another terminal
          if (approved) { await untilStopRequested(); break; }
        }
        // Until the worker claims the job, a client can still retry (its sign-in can fail after the owner approved), and
        // a retry is a new attempt that needs its own approval.
        if (current.status === 'queued' || dropped) {
          const view = await keepTrying(async () => {
            const found = await pendingNow();
            if (found.window) return found;
            await openSignIn({ dalan, worker: WORKER, say, clock });
            return pendingNow();
          });
          if (!approved) tellWhenFull(view.window);
          // A client can retry, so ask about each code, oldest first. A newer code never replaces an older one.
          for (const attempt of view.pending) {
            if (seen.has(attempt.code)) continue;
            seen.add(attempt.code);
            if (attempt.expires_in_seconds !== null) deadlines.set(attempt.code, clock.now() + attempt.expires_in_seconds * 1000);
            const { text, blocked, resourceReported } = describeAttempt(attempt, shownMcpUrl, trialEnding(), ownCommand().trimEnd());
            say(`\n${text}`);
            if (blocked) { say('Not approving: this attempt names a different MCP URL than this bridge.'); continue; }
            if (seen.size > 1 || view.pending.length > 1) say(SEVERAL_SIGN_INS);
            const note = resourceReported ? '' : ' The resource is not reported, so check that the redirect host is your client\'s.';
            const answer = await ask(`Approve this connection for worker "${WORKER}"?${note} [y/N] `);
            remindAt = Math.max(remindAt, clock.now() + DIAGNOSE_AFTER_MS);
            if (exited && !stopRequested()) break;
            if (answer?.trim().toLowerCase() === 'y') {
              // The client can have started a newer attempt meanwhile, or the bridge dropped this one: that is a refresh, not a failure.
              const result = await approveCode({ keepTrying, pendingNow, shown: attempt,
                approve: () => dalan(['connect', 'approve', attempt.code, '--worker', WORKER, ...(attempt.native ? ['--confirm-redirect', attempt.redirect_uri] : []), '--replace', '--json']) });
              if (result === 'changed') { say(APPROVAL_CHANGED); seen.delete(attempt.code); retryNow = true; break; }
              if (result !== 'gone') {
                if (result.replaced) say(`Replaced connection ${result.replaced}, your worker's earlier sign-in.`);
                approved = true; say(dropped ? 'Approved.' : 'Approved. Waiting for the worker to finish the job.');
                // `dalan worker run` fetches the job itself. The name is the program's own claim; here it only leaves out a hint.
                if (!dropped && !promptShown && attempt.client_name !== RUNNER_NAME) sayPrompt('If you connected your agent by hand, send it:');
              } else {
                if (deadlines.has(attempt.code) && clock.now() >= deadlines.get(attempt.code)) say(`That attempt expired after ${PAIRING_MINUTES} minutes. Start the sign-in again in your worker. If the pairing window closed, reopen it with:\n${commandLine(ownCommand('connect', 'start', '--worker', WORKER))}`);
                else say('That attempt is no longer waiting.');
                // Another code that nobody was asked about yet is asked next, without a wait; it is never offered in place of this one.
                retryNow = (await pendingSoon()).pending.some(p => !seen.has(p.code));
                if (!retryNow) say('No other new attempt is waiting. Start the sign-in again in your worker; its new code appears here.');
              }
              break;
            }
            if (stopRequested()) { say('\nNot approved.'); break; }
            // Another code is asked next: how to approve the refused one would only be in the way.
            if ((await pendingSoon()).pending.some(p => !seen.has(p.code))) say('Not approved.');
            else say(`Not approved. Approve later with:\n${commandLine(ownCommand('connect', 'approve', attempt.code, '--worker', WORKER, ...(attempt.native ? ['--confirm-redirect', attempt.redirect_uri] : [])))}${attempt.approval?.replaces ? '\nadd --replace to end the current sign-in' : ''}`);
          }
          if (!dropped && reminded < DIAGNOSE_LIMIT && !exited && !stopRequested() && clock.now() >= remindAt) {
            remind(current);
            reminded++;
            remindAt = clock.now() + DIAGNOSE_EVERY_MS;
          }
        }
        if (retryNow) { retryNow = false; continue; }
        await Promise.race([clock.sleep(POLL_MS), untilStopRequested()]);
      }
      endIfOver();
    }
  } catch (error) {
    // Ctrl-C can land anywhere (a child command, a request, a wait); that is a normal stop, not a failure.
    if (signal?.aborted || error === stoppedByOwner) { /* a normal stop */ }
    else if (exited && errorContext.started && !error.tryKind) {
      // A command failed because the bridge is gone: say that, with the same recovery as any other unexpected exit.
      const gone = new Error(`the bridge stopped unexpectedly (${String(error.message).split('\n')[0]})`);
      gone.tryKind = 'unexpected';
      failure = gone;
    } else failure = error;
  } finally {
    lines.close();
    signal?.removeEventListener('abort', requestStop);
    let stoppedCleanly = false;
    try { await stop(); stoppedCleanly = true; }
    catch (error) {
      say(`Could not confirm the trial bridge stopped: ${safeDiagnostic(error.message, 1000)}`);
      failure ??= new Error('the trial bridge stop could not be confirmed');
    }
    if (cleanupOnExit && stoppedCleanly && !await cleanupTrial()) failure ??= new Error('the trial could not be fully cleaned up');
  }
  if (signInNotEnded) say(`Could not end your worker's sign-in (${safeDiagnostic(signInNotEnded, 300)}). The next start of this trial ends it.`);
  if (killed) say("The trial's Dalan did not stop in time and was killed. Its sign-in is still recorded; nothing can use it now, and the next start of this trial ends it.");
  if (leaving) say(`${leaving}\nAlso press Ctrl-C in the terminal where "dalan worker run" is open.`);
  if (failure) throw failure;
  say(`Stopped. Trial home kept at ${home}; delete it to start over.${killed ? '' : ' Dalan\'s own test files are removed.'}${signInEnded ? ' Your worker\'s sign-in has ended.' : ''}`);
  say(`This was a trial: it works only while it is open. To use Dalan every day, on your own repositories, install it: ${docsUrl('README.md', 'quickstart')}`);
}

export { cliCommand };

// A job is queued, claimed, finished or cancelled. Only a job that has ended can be deleted, and then there is nothing to read.
function orDeleted(error) { if (/"code":"deleted"/.test(error.message)) return { status: 'deleted' }; throw error; }

// What the hosted flow shares with this one: the same home, port, quoting, approval and error rules.
export const tryInternals = { openSignIn, patience, approveCode, COMMAND_MS, prepareHome, portFree, socketAnswers, choosePort, shellQuote, commandLine, commandBlock, MARKER, WORKER, parsePending, SEVERAL_SIGN_INS, fullWindowNotice, describeAttempt, trialEnding, sameApproval, APPROVAL_CHANGED, formatTryError, alternateTrial, DIAGNOSE_AFTER_MS, DIAGNOSE_EVERY_MS, DIAGNOSE_LIMIT, POLL_MS, repo, sendingAgent, connectAgent, firstQuestion, removeFromClaude, removeFrom, CLAUDE_HAS_DALAN, orDeleted };

const STOP_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'];
export async function main() {
  const controller = new AbortController();
  // The first signal starts the stop. Later ones are ignored so the cleanup can finish: npx forwards the terminal's
  // Ctrl-C to this process, so one keypress can arrive twice. The stop is bounded (server 5 s, revoke 30 s).
  const requestStop = () => controller.abort();
  for (const sig of STOP_SIGNALS) process.on(sig, requestStop);
  // A closed terminal is a normal stop: writing to it must not end the cleanup.
  for (const stream of [process.stdout, process.stderr]) stream.on('error', requestStop);
  const errorContext = { started: false };
  errorContext.shellCli = shellQuote(path.resolve(process.argv[1] ?? path.join(repo, 'bin/dalan.mjs')));
  errorContext.cli = cliCommand(process.argv[1], process.env);
  try { await runTry({ argv: process.argv.slice(3), signal: controller.signal, errorContext }); }
  catch (error) { process.stderr.write(`dalan: ${await describeTryError(error, errorContext)}\n`); process.exitCode = 1; }
  finally { for (const sig of STOP_SIGNALS) process.off(sig, requestStop); }
}
