// `dalan try --public`: the same trial, reached by a hosted agent. It starts a public route, a bridge whose
// OAuth issuer is that route's address, queues one demo job, prints the connector URL and the clicks, asks the owner to approve the
// sign-in, and calls the trial a success only when the hosted client finishes that job. The local flow in try.mjs is unchanged.
import { execFile, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { REPORT_NOTICE, terminalSafe, workerLines } from './terminal-safe.mjs';
import { TRIAL_CONNECTOR_NAME } from './worker-prompt.mjs';
import { displayFor } from './client-convenience.mjs';
import { docsUrl } from './docs-url.mjs';
import { ownCommands } from './connect-cli.mjs';
import { waitForChildExit } from './child-exit.mjs';
import { createLineMasker, safeDiagnostic } from './diagnostic.mjs';
import { registerSecret } from './redaction.mjs';
import { defaultPath } from './paths.mjs';
import { adminSocketPath } from './admin-socket.mjs';
import { PAIRING_MINUTES, writeAtomic } from './as-files.mjs';
import { checkPublicIdentity, identityMatches, verifyPublicReady, watchPublicIdentity } from './try-exposure.mjs';
import { RouteError, closeExactRoute, observeRetainedRoute, routeNotDispatched, monitorRoute, waitForPublication, onlyUnconfirmed, resolveRouteWord, buildQuery, describeCandidate, describeDisclosure, describeTemporaryAddress, ensureDurableRoute, explainRouteError, gozarHomeFor, resolveGozar, sharedFolderRefusal, startSessionRoute } from './gozar-routes.mjs';
import { muteableTerminal, runRouteSetup } from './route-setup.mjs';
import { readRouteSetting } from './route-setting.mjs';
import { childRegistry, registerChild, sweepChildren } from './child-registry.mjs';
import { acquirePrivateLock } from './service-update-lock.mjs';
import { runWithHumanHandoff } from './human-confirmation.mjs';
import { exampleLine, placeExample } from './trial-example.mjs';
import { describeProofFailure, describeRouteError, routeCheckLog } from './try-route-log.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const HOSTED_WORKER = 'hosted';
export function isTrialRevocationAbsent(error) {
  if (error?.code === 'no_active_connection' && (error.worker === undefined || error.worker === HOSTED_WORKER)) return true;
  return /^(?:dalan connect revoke failed: )?(?:dalan: )?(?:worker )?(?:hosted|"hosted"|'hosted') has no active connection\.?$/i
    .test(String(error?.message ?? '').trim());
}
const PUBLIC_READY_MS = 60_000;
// How long Gozar has to confirm the address. After a check that failed, it checks a temporary address again only 60.5 s
// later (half of the time after which its relay drops a silent connection). So this covers two checks that take up to half a minute each.
export const ROUTE_CONFIRM_MS = 130_000;
export const STILL_CONFIRMING = 'Still waiting: the public address is not confirmed yet. It is checked about once a minute, so this can take two more minutes.';
// Says so once when `wait` takes longer than `afterMs`.
export async function withWaitNotice(wait, say, afterMs = 20_000) {
  const timer = setTimeout(() => say(STILL_CONFIRMING), afterMs);
  try { return await wait(); } finally { clearTimeout(timer); }
}
export const CONNECTOR_NAME = TRIAL_CONNECTOR_NAME;
// Where the button is, in the words of docs/workers/. Every known app is shown, because the trial does not ask which one it is.
const STEPS = [
  `Add a connector in the agent that will do the jobs:
   - ChatGPT on the web: open Plugins, then +, then Add custom MCP server.
   - Claude: open Customize, then Connectors, then add a custom connector.
   - Muse: ask it in the chat: "Create a custom connector for a remote MCP server, with OAuth. Name it ${CONNECTOR_NAME}. Ask me for the URL in a form." Put the URL in the form, not in the chat. Tell Muse that you are done, then press Connect on the card.
   - Another agent: add a custom MCP server (a custom connector).`,
  `Name it "${CONNECTOR_NAME}", paste the URL above, choose OAuth (automatic client registration if asked) and create it. In Muse, the form and Connect do this.`,
  'Start the sign-in. A page opens and shows a code. If the same code appears in this terminal, answer y here.',
  `Open a new chat with "${CONNECTOR_NAME}" turned on. After your y, this terminal shows the text to paste there.`,
];
const WORKER_WROTE = `The lines below that start with "|" are ${REPORT_NOTICE}.`;
export const hostedPrompt = (requestId, requestPhrase) =>
  `Use ${CONNECTOR_NAME} to list pending jobs, claim only ${requestId}, read its brief, and finish it with the requested report (${requestPhrase}). Stop if the job is missing or cancelled. Do not read files, run commands, or call other services.`;
// `url` is a credential, so the caller writes this text to the owner's terminal only, never to a log.
export const handoffText = ({ url }) => [`Connector name: ${CONNECTOR_NAME}`, 'Paste this URL into your connector (it is a secret; it stays on this terminal and in the private resource-url file):', url, '', ...STEPS.map((step, i) => `${i + 1}. ${step}`)].map(line => terminalSafe(line)).join('\n');
// After the demo: the person sends real jobs into this same trial, from the agent that they work in. `worker` is the name of the
// signed-in app when its address is known, else null. `left` is null for a saved address, which has no time limit.
export function realJobSteps({ worker, left, connect, claude, question, folder }) {
  const who = worker ?? 'the connected agent';
  return `
It works: ${who} did a job for you. ${left === null ? 'Until you stop this trial' : `For at most ${left} more`}, you can send it real jobs.
Whoever provides the address may be able to read what passes through it, so keep private code out of this trial.
1. Open another terminal. ${folder}
2. Connect the agent that you work in. ${connect}
${claude ? `${claude}\n` : ''}   Other agents: ${docsUrl('docs/clients/README.md')}
3. Start that agent there and ask it: ${question(worker ?? 'another agent')}
4. In the chat with ${who}, say: "Take the next Dalan job."
${left === null ? '' : `After that, the address stops working. For every day, you need one that stays the same: ${docsUrl('docs/service-setup.md')}
It starts fresh, so save the results that you need first.
`}Leave this terminal open. Ctrl-C stops the trial.`;
}
// Files that hold a credential of a finished trial. The job history stays.
// A home that a restart reuses keeps the bridge's own config (its path secret); the others lose it.
export function removeTrialSecrets(home, configDir, { keepConfig = false, skipHandoff = false } = {}) {
  for (const file of [...(skipHandoff ? [] : [path.join(home, 'resource-url')]), ...(keepConfig ? [] : [path.join(configDir, 'env')])]) fs.rmSync(file, { force: true });
}
const REPORT = 'bridge first report';

// Keep a kernel-released lock while checking or replacing the PID marker used by older trials.
export function acquireHomeLock(home) {
  const file = path.join(home, '.hosted-lock');
  const token = `${process.pid} ${randomBytes(8).toString('hex')}`;
  const message = `another trial is using this home; stop it first or choose a new --home (if none is running, delete ${file})`;
  const busy = () => Object.assign(new Error(message), { tryKind: 'already_running' });
  let releaseLock;
  try { releaseLock = acquirePrivateLock(path.join(home, '.hosted-lock.sqlite'), message); }
  catch (error) { if (error.message === message) throw busy(); throw error; }
  try {
    let fd;
    try { fd = fs.openSync(file, 'wx', 0o600); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const raw = fs.readFileSync(file, 'utf8').trim();
      const match = /^([1-9]\d*)(?:\s+\S+)?$/.exec(raw);
      const pid = match ? Number(match[1]) : NaN;
      if (!Number.isSafeInteger(pid)) throw busy();
      try { process.kill(pid, 0); throw busy(); } catch (probe) { if (probe.code !== 'ESRCH') throw busy(); }
      fs.rmSync(file);
      fd = fs.openSync(file, 'wx', 0o600);
    }
    try { fs.writeSync(fd, token); }
    catch (error) { fs.rmSync(file, { force: true }); throw error; }
    finally { fs.closeSync(fd); }
    return () => {
      try { if (fs.readFileSync(file, 'utf8') === token) fs.rmSync(file); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      finally { releaseLock(); }
    };
  } catch (error) {
    releaseLock();
    throw error;
  }
}

// Said once, before any public address exists. Setup chooses a route; it does not install a service.
export const TRIAL_NOTICE = 'Temporary demo link. It can change or stop without warning. Run `dalan setup` to choose a stable route. Setup does not install a background service.';
// A trial's maximum local lifetime is a shutdown limit, not a promise that a public route will stay available.
export const TRIAL_MS = 3 * 60 * 60 * 1000;
export const timeLeft = ms => { const minutes = Math.max(0, Math.ceil(ms / 60_000)); return minutes >= 60 ? `${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, '0')} min` : `${minutes} min`; };
export const REAL_NOTICE = fromSetup => `Using a stable route${fromSetup ? ', the address you saved with `dalan setup`' : ''}. This is not a trial link.`;

// Reads answers from one terminal reader and closes it, so the trial's own reader starts clean.
export async function chooseMode({ input, out, signal }) {
  const terminal = muteableTerminal(input, out);
  const lines = readline.createInterface({ input, terminal: terminal.terminal, output: terminal.output });
  let ended = false;
  let interrupted = Boolean(signal?.aborted);
  const interrupt = () => { interrupted = true; lines.close(); };
  lines.once('SIGINT', interrupt);
  signal?.addEventListener('abort', interrupt, { once: true });
  lines.once('close', () => { ended = true; });
  const ask = question => ended || signal?.aborted ? Promise.resolve(null) : new Promise(resolve => {
    const finish = answer => { lines.off('line', finish); lines.off('close', onClose); resolve(answer); };
    const onClose = () => finish(null);
    out.write(question);
    lines.once('line', finish); lines.once('close', onClose);
  });
  const pick = async (question, count) => {
    for (;;) {
      const answer = (await ask(question))?.trim();
      if (answer === null || answer === undefined) return null;
      if (answer === '') return 1;
      if (/^\d+$/.test(answer) && Number(answer) >= 1 && Number(answer) <= count) return Number(answer);
      out.write(`Type 1${count > 1 ? ` to ${count}` : ''}, or press Enter for 1.\n`);
    }
  };
  try {
    out.write('Which agent will do the jobs?\n  1. One on this computer, such as Claude Code or opencode\n  2. ChatGPT, Claude or Muse, in the cloud. This opens a public address.\n');
    const where = await pick('Choose [1]: ', 2);
    if (interrupted || signal?.aborted) return { mode: 'cancelled' };
    return where === 2 ? { mode: 'public' } : { mode: 'local' }; // Enter, or an input that ends, opens no public address
  } finally { signal?.removeEventListener('abort', interrupt); lines.close(); }
}

// A trial that was killed (a crash, a closed laptop, a power cut) leaves its route recorded in its own home, and Gozar then refuses a
// new session for the same local port. Each trial has a new home, so nobody would come back to that record: the next trial closes it.
// Only homes named like a trial's, that no running trial holds, and that used this Gozar home. A record that cannot be settled stays.
export async function closeAbandonedTrialRoutes({ gozar, gozarHome, shareDir, ownHome }) {
  let names = [], closed = 0;
  try { names = fs.readdirSync(shareDir).filter(name => /^dalan-hosted-[A-Za-z0-9-]+$/.test(name)); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  for (const name of names) {
    const home = path.join(shareDir, name), file = path.join(home, '.route-reference.json');
    if (home === ownHome || !fs.lstatSync(home, { throwIfNoEntry: false })?.isDirectory() || !fs.existsSync(file)) continue;
    let release;
    try { release = acquireHomeLock(home); } catch { continue; } // a running trial owns this home
    try {
      const ref = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (ref?.home !== gozarHome || typeof ref.operationId !== 'string') continue;
      const observed = await observeRetainedRoute(gozar, ref);
      if (observed.state === 'unobserved') continue;
      const view = observed.view;
      const gone = !view || view.state === 'released' && view.published === null && view.cleanup.state === 'confirmed';
      if (!gone && !(await closeExactRoute(gozar, { ...ref, handle: view.handle })).removed) continue;
      fs.rmSync(file);
      if (!gone) closed++;
    } catch { /* the record stays for `dalan try --home` or `gozar route list` */ }
    finally { release(); }
  }
  return closed;
}

// A stable route keeps its home and address, but no sign-in between runs. A temporary route gets a new address, which needs a new home: a bare
// command makes one, so a folder is named only when the user chose one and the next run must not reuse it.
export const restartCommand = ({ cli, home, freshHome, shellQuote, route, stable, chosen }) => `${cli} try --public${route === undefined ? '' : ` --route ${shellQuote(route)}`}${stable || chosen ? ` --home ${shellQuote(stable ? home : freshHome)}` : ''}`;

// A temporary link that Gozar did not confirm in time gets one more try, with a new link. The first route is closed, nothing
// of it was handed out, and the end of the trial stays where the first one set it.
export const RETRY_NOTICE = 'The public relay or the network did not confirm the link, so Dalan closed it and is trying once more with a new link.';
export const NOT_CONFIRMED_TWICE = 'The public relay or the network did not confirm the link on two tries, so no link was handed out.';
// Less of the trial left than this, and no second route is opened. The link mostly takes under a minute, then the person adds it
// to their client and signs in, and one sign-in attempt stays open this long.
const SECOND_TRY_MIN_MS = PAIRING_MINUTES * 60_000;
export const TOO_LITTLE_TIME = `The public relay or the network did not confirm the link, and less than ${PAIRING_MINUTES} minutes of this trial are left, too little for another try, so no link was handed out.`;

// What a yes was given to: everything Gozar binds it to, except the one-time token and the session's lifetime, which is
// only ever shorter on a second try. Gozar's digest covers the lifetime, so where it shows what the digest is made of,
// those parts are compared without it; where it does not, the digest itself has to be the same.
export function approvedTerms(query, candidate) {
  const { consentFactsDigest, scope, ...review } = candidate.consent ?? {};
  const { lifetimeMs: _asked, ...usage } = query.usage;
  const reviewed = scope && { ...scope, query: { ...scope.query, usage: { ...scope.query?.usage, lifetimeMs: undefined } } };
  return JSON.stringify({ query: { ...query, usage, operationId: undefined }, providerId: candidate.providerId, name: candidate.name,
    ownership: candidate.ownership, properties: candidate.properties, disclosure: candidate.disclosure, review, scope: reviewed,
    digest: scope ? undefined : [consentFactsDigest, candidate.consentFactsDigest],
    shown: [...describeCandidate(candidate), ...describeDisclosure(candidate)] });
}

export async function runHosted(args) {
  const attempt = { number: 1, approved: null, endsAt: null, port: null, lines: [], retry: false };
  try { return await runHostedAttempt(args, attempt); }
  catch (error) {
    if (!attempt.retry || args.signal?.aborted) throw error;
    args.out.write(`${RETRY_NOTICE}\n`);
    args.errorContext.started = false;
    attempt.number = 2;
    return await runHostedAttempt(args, attempt);
  }
}

async function runHostedAttempt({ options, env, out, input, signal, errorContext, clock = { now: () => performance.now(), sleep }, deps = {}, helpers }, attempt) {
  attempt.retry = false;
  const { openSignIn, patience, approveCode, COMMAND_MS, prepareHome, portFree, socketAnswers, choosePort, shellQuote, commandLine, parsePending, SEVERAL_SIGN_INS, fullWindowNotice, describeAttempt, trialEnding, APPROVAL_CHANGED, MARKER, DIAGNOSE_AFTER_MS, DIAGNOSE_EVERY_MS, DIAGNOSE_LIMIT, POLL_MS, repo, sendingAgent, connectAgent, firstQuestion, removeFromClaude, removeFrom, CLAUDE_HAS_DALAN, orDeleted } = helpers;
  const say = line => out.write(`${terminalSafe(line)}\n`);
  // With no --route, a route saved by `dalan setup` is used as a durable route; an explicit --route name is a session route for this trial.
  const saved = options.route === undefined ? readRouteSetting(env) : null;
  const durable = saved !== null && saved.routeId !== null;
  const realHome = fs.realpathSync(os.homedir());
  // Before any folder is made or anything about routes is said. A test that supplies its own Gozar has no state folder.
  if (!deps.gozar) {
    const again = [errorContext.cli ?? `node ${errorContext.shellCli ?? shellQuote(path.join(repo, 'bin/dalan.mjs'))}`, 'try --public',
      ...(options.route === undefined ? [] : ['--route', shellQuote(options.route)]), ...(options.home ? ['--home', shellQuote(options.home)] : []),
      ...(options.port ? ['--port', String(options.port)] : [])].join(' ');
    const refusal = sharedFolderRefusal(saved?.gozarHome ?? gozarHomeFor(env), again);
    if (refusal) throw refusal;
  }
  let stableAddress = durable; // a session route learns its stability from Gozar once it exists
  const home = prepareHome(options.home ?? env.DALAN_HOME ?? path.join(realHome, '.local/share', durable ? 'dalan-hosted' : `dalan-hosted-${randomBytes(3).toString('hex')}`), realHome);
  errorContext.home = home;
  const cliPath = errorContext.shellCli ?? shellQuote(path.join(repo, 'bin/dalan.mjs'));
  const cli = errorContext.cli ?? `node ${cliPath}`;
  // The next steps outlast this trial, so their commands name no home; with npx only, they name npx.
  const nextStep = text => ownCommands(text, { ...env, DALAN_HOME: undefined });
  const ownCommand = (...words) => `DALAN_HOME=${shellQuote(home)} ${cli} ${words.join(' ')}`;
  const configDir = defaultPath(home, '.config/dot-bridge');
  const logFile = path.join(home, 'server.log');
  errorContext.shellHome = shellQuote(home); errorContext.logFile = logFile; errorContext.shellLog = shellQuote(logFile);
  errorContext.tryFlags = ` --public${options.route === undefined ? '' : ` --route ${shellQuote(options.route)}`}`;
  const freshRestartHome = path.join(realHome, '.local/share', `dalan-hosted-${randomBytes(3).toString('hex')}`);
  const retry = (keepReference = false) => commandLine(restartCommand({ cli, home, freshHome: freshRestartHome, shellQuote, route: options.route, stable: stableAddress || keepReference, chosen: Boolean(options.home ?? env.DALAN_HOME) }));
  errorContext.freshTrialCommand = retry().trim();
  // A second try needs an empty identity, so it is offered only where this run makes all of it and may remove it again.
  const made = [configDir, path.dirname(adminSocketPath(defaultPath(home, '.local/share/dot-bridge'))), defaultPath(home, '.local/share/dot-bridge')]
    .filter(dir => dir.startsWith(`${home}${path.sep}`));

  // A bridge or ssh that an earlier trial left behind (its process was killed without cleanup) is ended first; only a recorded, matching process is touched.
  const registry = childRegistry(env);
  let leftovers = [];
  try { leftovers = await (deps.sweepChildren ?? sweepChildren)({ registry }); }
  catch (error) {
    const detail = safeDiagnostic(error?.message ?? String(error), 160);
    out.write(`Could not check for leftovers from earlier trials (${detail}). Run gozar route list to check for old routes.\n`);
  }
  if (leftovers.length) out.write(`Ended ${leftovers.length} process${leftovers.length === 1 ? '' : 'es'} left by an earlier trial.\n`);
  // A home that already has a bridge or another trial's profile is never reused silently.
  const adminSock = adminSocketPath(defaultPath(home, '.local/share/dot-bridge'));
  if (await socketAnswers(adminSock)) throw Object.assign(new Error('the bridge for this home is already running; stop it with Ctrl-C in its terminal first, or choose a new --home'), { tryKind: 'already_running' });
  let freshHome = true, storedOrigin = null;
  try { freshHome = !JSON.parse(fs.readFileSync(path.join(configDir, 'workers.json'), 'utf8')).workers?.[HOSTED_WORKER]; if (freshHome) throw new Error(`${home} holds another trial's worker profile; choose a new --home`); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  try { storedOrigin = new URL(JSON.parse(fs.readFileSync(path.join(configDir, 'as.json'), 'utf8')).public_url).origin; } catch { /* a new home */ }

  const terminal = muteableTerminal(input, out);
  const lines = readline.createInterface({ input, terminal: terminal.terminal, output: terminal.output });
  lines.on('error', () => {}); // a closed terminal refuses raw mode; the stop goes on without it
  let inputEnded = false;
  lines.once('close', () => { inputEnded = true; });
  const stopRequested = () => signal?.aborted || inputEnded;
  let exited = true, stopped = Promise.resolve(), server = null, routeDied = false, routeLossReason = null;
  const stopPromise = new Promise(resolve => { if (signal?.aborted) resolve(); signal?.addEventListener('abort', resolve, { once: true }); lines.once('close', resolve); });
  let resolveRouteGone;
  let routeGone = new Promise(resolve => { resolveRouteGone = resolve; });
  const markRouteLost = reason => {
    if (routeDied) return;
    routeDied = true;
    routeLossReason = reason;
    if (reason !== 'handoff_failed') fs.rmSync(path.join(home, 'resource-url'), { force: true });
    resolveRouteGone();
  };
  // The trial's lifetime is a real timer, not a check in the polling loop, so it also ends an unanswered question or a wait after a result.
  const trialMs = durable ? null : (deps.trialMs ?? TRIAL_MS);
  let expired = false, expireTimer = null;
  const untilStopRequested = () => Promise.race([stopPromise, stopped, routeGone]);
  const ask = question => {
    if (stopRequested() || exited || routeDied || expired) return null;
    out.write(question);
    return new Promise(resolve => {
      const done = answer => { lines.off('line', done); lines.off('close', onClose); signal?.removeEventListener('abort', onClose); resolve(answer); };
      const onClose = () => done(null);
      lines.once('line', done); lines.once('close', onClose); signal?.addEventListener('abort', onClose, { once: true });
      stopped.then(onClose); routeGone.then(onClose);
    });
  };

  const baseEnv = {
    ...Object.fromEntries(['PATH', 'TMPDIR', 'LANG', 'NODE_OPTIONS'].filter(k => env[k] !== undefined).map(k => [k, env[k]])),
    HOME: home, DALAN_AUTH_MODE: 'builtin', DALAN_TRIAL_SSE: '1', DALAN_GOZAR_SERVICE: '1', ...(deps.serverEnv ?? {}),
  };
  let bindPort = null;
  // `abortable: false` is for cleanup: Ctrl-C must not cancel the revocation.
  // Approving is the one command a person must confirm; they answered on this terminal, so the child gets a one-use
  // nonce handoff, never an environment switch.
  const dalan = async (args, { abortable = true } = {}) => {
    const env = { ...baseEnv, DALAN_PORT: String(bindPort ?? 8799) };
    const fail = error => Object.assign(new Error(`dalan ${args.slice(0, 2).join(' ')} failed: ${safeDiagnostic(String(error.message ?? error).trim(), 4000)}`), { commandFailed: true });
    try { await deps.beforeCommand?.(args); } catch (error) { throw fail(error); }
    if (args[0] === 'connect' && args[1] === 'approve')
      return runWithHumanHandoff({ home, command: process.execPath, args: [path.join(repo, 'bin/dalan.mjs'), ...args], env, cwd: repo, timeout: COMMAND_MS, ...(abortable ? { signal } : {}) }).catch(error => { throw fail(error); });
    return new Promise((resolve, reject) => execFile(process.execPath, [path.join(repo, 'bin/dalan.mjs'), ...args],
      { env, cwd: repo, timeout: COMMAND_MS, ...(abortable ? { signal } : {}) }, (error, stdout, stderr) =>
        error ? reject(fail(new Error((stderr || stdout || error.message).trim()))) : resolve(stdout)));
  };

  const startServer = () => {
    const log = fs.openSync(logFile, 'w', 0o600); fs.fchmodSync(log, 0o600); fs.writeSync(log, attempt.lines.join('')); fs.closeSync(log);
    exited = false;
    server = (deps.spawnServer ?? spawn)(process.execPath, [path.join(repo, 'src/server.mjs')], { env: { ...baseEnv, DALAN_PORT: String(bindPort), DALAN_TRIAL_WORKER: HOSTED_WORKER }, cwd: repo, stdio: ['pipe', 'pipe', 'pipe'] });
    const forgetServer = registerChild({ registry, child: server });
    server.once('close', forgetServer);
    const child = server;
    const sinks = [child.stdout, child.stderr].map(stream => { const persist = createLineMasker(text => fs.appendFileSync(logFile, text)); stream.setEncoding('utf8').on('data', chunk => persist(chunk)); return persist; });
    stopped = waitForChildExit(child, {
      onClose: () => { for (const flush of sinks) flush('', true); exited = true; },
      onError: error => { fs.appendFileSync(logFile, `process error: ${safeDiagnostic(error.message, 1000)}\n`); },
    });
  };
  const stopServer = async () => {
    if (exited) return;
    server.kill('SIGTERM');
    await Promise.race([stopped, sleep(5000)]);
    if (!exited) { server.kill('SIGKILL'); await stopped; }
  };
  const waitForListening = async () => {
    const deadline = performance.now() + 20_000;
    while (!exited && performance.now() < deadline) {
      signal?.throwIfAborted();
      if (/MCP listening/.test(fs.readFileSync(logFile, 'utf8'))) return true;
      await Promise.race([stopped, sleep(100)]);
    }
    return false;
  };

  let gozar, route = null, routeStopped = null, cleaned = true;
  const earlyStop = Symbol('hosted trial stopped');
  let cleanupError, cleanupStep, trialError, trialFailed = false, handoffAnnounced = false, leaving = null;
  const stopResult = { workerAccessRevocationWarning: null };
  let approvedConnection = null, revocationUnconfirmed = false;
  const referenceFile = path.join(home, '.route-reference.json');
  let routeRef, dispatchedHere = false;
  const remember = ref => {
    const entry = { ...ref, port: bindPort };
    writeAtomic(referenceFile, JSON.stringify(entry));
    routeRef = entry;
    if (ref.phase === 'dispatching') dispatchedHere = true;
  };
  let identityWatcher = null;
  let trialEndsAt = null;
  // What the route check saw goes to the private server log. Lines from before the bridge starts are kept for it.
  const checks = routeCheckLog({ fetchImpl: deps.fetchImpl ?? fetch, lookup: deps.lookup, intervalMs: deps.probeMs, write: line => {
    attempt.lines.push(line);
    if (server) fs.appendFileSync(logFile, line);
  } });
  // `unconfirmed`: the one state a second route may follow. `refused`: the second route failed Gozar's check outright.
  let unconfirmed = false, refused = false, temporary = false, stoppedByOwner = false, outOfTime = false;
  let releaseHome;
  try { releaseHome = acquireHomeLock(home); } catch (error) { lines.close(); throw error; }
  const emptyIdentity = made.every(dir => !fs.existsSync(dir));
  try {
    say(nextStep(durable ? REAL_NOTICE(true) : TRIAL_NOTICE));
    say('Checking public routes…');
    const configuredHome = saved?.gozarHome ?? gozarHomeFor(env);
    try {
      routeRef = JSON.parse(fs.readFileSync(referenceFile, 'utf8'));
      errorContext.freshTrialCommand = retry(true).trim();
      if (typeof routeRef?.home !== 'string' || !path.isAbsolute(routeRef.home) || typeof routeRef.operationId !== 'string') {
        throw new RouteError('route_conflict', 'The saved trial route reference is invalid.');
      }
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const routeHome = routeRef?.home ?? configuredHome;
    gozar = deps.gozar ?? await resolveGozar({ env, home: routeHome });
    if (routeRef) {
      const observed = await observeRetainedRoute(gozar, routeRef);
      if (observed.state === 'recorded') {
        const { view } = observed;
        const result = view.state === 'released' && view.published === null && view.cleanup.state === 'confirmed' ? { removed: true }
          : await closeExactRoute(gozar, { ...routeRef, handle: view.handle });
        if (!result.removed) throw new RouteError('cleanup_debt', result.detail);
        fs.unlinkSync(referenceFile);
        routeRef = null;
      } else if (durable || (options.port && routeRef.port && options.port !== routeRef.port)) {
        throw new RouteError('route_conflict', 'Resume the saved trial operation with its original route mode and port.');
      }
    }
    if (!durable) {
      const closed = await closeAbandonedTrialRoutes({ gozar, gozarHome: routeHome, shareDir: path.join(realHome, '.local/share'), ownHome: home });
      if (closed) say(`Closed ${closed} public route${closed === 1 ? '' : 's'} left by an earlier trial.`);
    }
    // A second try keeps the port the yes was given for, when it is still free.
    const again = attempt.port && await portFree(attempt.port) ? attempt.port : null;
    bindPort = await (deps.pickPort ?? choosePort)({ requested: options.port ?? again, stored: routeRef?.port ?? (durable ? 8789 : null), skip: new Set() });
    errorContext.bindPort = bindPort;
    signal?.throwIfAborted();
    trialEndsAt = trialMs === null ? null : attempt.endsAt ?? clock.now() + trialMs;
    const lifetimeMs = attempt.endsAt === null ? trialMs : Math.max(1, Math.floor(attempt.endsAt - clock.now()));
    attempt.endsAt = trialEndsAt;
    attempt.port = bindPort;
    // Gozar answers the owner's questions; Dalan only shows what it returned and asks once.
    const askRoute = question => {
      say(question);
      return new Promise(resolve => {
        if (inputEnded || signal?.aborted) { resolve(null); return; }
        const finish = answer => { lines.off('line', onLine); lines.off('close', onClose); signal?.removeEventListener('abort', onClose); resolve(answer); };
        const onLine = answer => finish(answer);
        const onClose = () => finish(null);
        lines.once('line', onLine); lines.once('close', onClose); signal?.addEventListener('abort', onClose, { once: true });
      });
    };
    // A second try does not ask again for exactly what was already approved.
    let asked = null;
    const agreed = async candidate => {
      const terms = approvedTerms(asked, candidate);
      if (attempt.approved === terms) { say('Using the route and terms you approved above.'); return true; }
      say((durable ? [...describeCandidate(candidate), ...describeDisclosure(candidate)]
        : describeTemporaryAddress(candidate, { ends: `press Ctrl-C here. It also ends by itself after ${timeLeft(asked.usage.lifetimeMs)}.` })).join('\n'));
      const yes = /^y(es)?$/i.test(String(await askRoute('Use this route? [y/N]') ?? '').trim());
      if (yes) attempt.approved = terms;
      return yes;
    };
    // The route is opened right after the yes. Setup and the question take time, so a second try looks at the clock here.
    const consent = async candidate => {
      if (!await agreed(candidate)) return false;
      outOfTime = attempt.number === 2 && attempt.endsAt - clock.now() < SECOND_TRY_MIN_MS;
      if (!outOfTime) checks.note(`try ${attempt.number}: route approved`);
      return !outOfTime;
    };
    const setup = candidate => runRouteSetup({ gozar, candidate, home: routeHome, env, say, ask: askRoute,
      ...(terminal.terminal && {
        async askSecret(label) {
          terminal.mute(true);
          try { return Buffer.from(await askRoute(`${label} (hidden):`) ?? ''); }
          finally { terminal.mute(false); out.write('\n'); }
        },
        handoff(href) { out.write(`${href}\n`); },
      }),
    });
    try {
      const wanted = buildQuery({ home: routeHome, target: `127.0.0.1:${bindPort}`, route: options.route ?? saved?.routeName ?? undefined,
        usage: durable ? { kind: 'durable', routeId: saved.routeId } : { kind: 'session', lifetimeMs }, ...(durable ? { ...(saved.origin ? { origin: saved.origin } : {}), address: 'stable' } : {}) });
      const { query, pick } = await resolveRouteWord({ gozar, query: wanted });
      asked = query;
      if (durable) {
        const view = await ensureDurableRoute({ gozar, query, consent, pick, setup, askAgain: () => say('Somebody closed this address after you approved it, with another program or with Gozar. It opens again only if you say yes now.') });
        route = monitorRoute({ gozar, home: query.home, view, remove: false });
      } else route = await startSessionRoute({ gozar, query, consent, signal, wait: 'allocated', pick, remember, setup, recovery: routeRef });
      if (!durable) stableAddress = route.view?.properties?.address?.stability === 'stable';
      temporary = !durable && route.view?.properties?.address?.stability === 'ephemeral';
    }
    catch (error) {
      if (error && typeof error === 'object' && !signal?.aborted) {
        if (error.code === 'verification_failed') refused = attempt.number === 2;
        checks.note(`try ${attempt.number}: the route did not open: ${describeRouteError(error)}`);
        if (error.tryKind !== 'consent') {
          const known = explainRouteError(error);
          if (known.code && !(error instanceof RouteError && error.tryKind)) error.message = `${known.line}${known.fix ? `\nNext: ${known.fix}` : ''}`;
        }
        error.tryKind ??= 'route_start';
        if (durable && error instanceof Error) error.message += '\nA saved route never falls back to a temporary link on its own. Fix it and run again, or run with --route NAME.';
      }
      throw error;
    }
    if (route.exited) route.exited.then(() => markRouteLost(route.endedBecause() ?? 'route_lost'));
    const checkHandoff = () => {
      const error = route.handoffFailure?.();
      if (error) { error.tryKind = 'handoff'; throw error; }
    };
    const origin = route.origin;
    if (storedOrigin && storedOrigin !== origin) {
      const error = new Error(`this home was set up for ${storedOrigin}, but the new public address is ${origin}. A new address is a new sign-in identity. Start a fresh trial instead with: ${retry().trim()}`);
      error.tryKind = 'identity';
      throw error;
    }
    signal?.throwIfAborted();

    say('Starting isolated trial…');
    if (freshHome) await dalan(['init', '--worker', HOSTED_WORKER, '--public-url', origin]);
    const readSecret = () => /^BRIDGE_PATH_SECRET=(.+)$/m.exec(fs.readFileSync(path.join(configDir, 'env'), 'utf8'))?.[1];
    try { registerSecret(readSecret()); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    startServer();
    if (!await waitForListening()) {
      const log = fs.readFileSync(logFile, 'utf8');
      const portInUse = /(?:^|\n)(?:Error:[ \t]*)?listen EADDRINUSE(?=[: \t\r\n]|$)/.test(log);
      const error = new Error(portInUse ? 'the bridge did not start: listen EADDRINUSE' : 'the bridge did not start; see the private server log');
      error.tryKind = 'startup';
      throw error;
    }
    errorContext.started = true;
    const secret = readSecret();
    registerSecret(secret);
    // A trial that was killed did not end its connection. With the same address the app of that run could go on without a new
    // approval, so end it before anything else. A normal stop has done this already.
    if (!freshHome) await dalan(['connect', 'revoke', HOSTED_WORKER]).catch(error => { if (!isTrialRevocationAbsent(error)) throw error; });
    const mcpUrl = `${origin}/${secret}/mcp`;
    const shownResource = `${origin}/<secret>/mcp`;
    const urlFile = path.join(home, 'resource-url');
    checks.watch(origin);
    // At either deadline Gozar is asked once more, now. It must still say the same of the route, and the address must
    // still answer as this bridge; `seen` is the identity it answered with before, when there was a before.
    const judgeDeadline = async seen => {
      try {
        const limit = AbortSignal.any([AbortSignal.timeout(15_000), ...(signal ? [signal] : [])]);
        const view = await Promise.race([gozar.routeStatus({ home: routeHome, handle: route.handle }),
          new Promise((_, reject) => limit.addEventListener('abort', () => reject(limit.reason), { once: true }))]);
        checks.note(`at the deadline: state=${view?.state} routeState=${view?.routeState} published=${view?.published ? 'yes' : 'no'} verification=${view?.verification?.status} cleanup=${view?.cleanup?.state} consent=${view?.consentChange?.reason ?? 'unchanged'} address=${view?.origin === origin ? 'same' : 'other'} ${describeProofFailure(view?.verification?.failure)}`);
        if (!onlyUnconfirmed(view, route.handle, origin)) return;
        const now = await checkPublicIdentity({ origin, secret, fetchImpl: deps.fetchImpl ?? fetch, signal: limit, timeoutMs: 10_000 });
        unconfirmed = now.kind === 'ready' && (!seen || identityMatches(now.identity, seen)) && !routeDied;
      } catch (error) { checks.note(`the route could not be read at the deadline: ${error?.message}`); }
    };
    // Both waits for Gozar's confirmation, this one and the one before the link is handed out, end this long after they start.
    const proofMs = deps.readyMs ?? ROUTE_CONFIRM_MS;
    const proofDeadlineNow = () => clock.timeout?.(proofMs) ?? AbortSignal.timeout(proofMs);
    try { await withWaitNotice(() => waitForPublication({ gozar, home: routeHome, handle: route.handle, origin, signal, deadline: proofDeadlineNow(), onRoute: checks.route }), say); }
    catch (error) {
      if (!stopRequested()) checks.note(`try ${attempt.number}: ${describeRouteError(error)}`);
      if (error.late && !stopRequested()) {
        checks.note('gozar did not confirm the public address before the first deadline');
        await judgeDeadline(null);
      }
      // No hint to check by hand a temporary address that is about to be closed for this.
      const { fix } = explainRouteError(error);
      if (fix && !(unconfirmed && temporary && emptyIdentity)) say(`Next: ${fix}`);
      throw error;
    }
    let sdkPublished = false, handoffEnabled = false;
    let publication = Promise.withResolvers();
    const writeHandoff = () => writeAtomic(urlFile, `${mcpUrl}\n`);
    void route.watchPublished(available => {
      sdkPublished = available;
      if (available) {
        if (handoffEnabled && !routeDied && !stopRequested()) writeHandoff();
        publication.resolve();
      } else {
        fs.rmSync(urlFile, { force: true });
        publication = Promise.withResolvers();
        if (handoffEnabled) say('Gozar withdrew route proof. Waiting for verification of the same address.');
      }
    }, checks.route);
    // A local handoff failure the route watcher already recorded is the cause; a readiness failure it raced with is a symptom.
    const ready = await verifyPublicReady({ origin, secret, fetchImpl: deps.fetchImpl ?? fetch, clock, timeoutMs: deps.readyMs ?? PUBLIC_READY_MS, say, signal })
      .catch(error => { if (!stopRequested()) checkHandoff(); throw error; });
    checks.note(ready.ready ? 'dalan check of the public address passed' : `dalan check of the public address failed: ${ready.last}`);
    if (!ready.ready) { if (!stopRequested()) checkHandoff(); const error = new Error(`The public route is not ready (${ready.last}); the trial is stopping.`); error.tryKind = 'route'; throw error; }
    say("Public HTTPS, OAuth discovery and the authorization server's metadata verified.");

    if (!durable) {
      let silent = false;
      identityWatcher = await (deps.watchPublicIdentity ?? watchPublicIdentity)({
        origin, secret, identity: ready.identity, fetchImpl: deps.fetchImpl ?? fetch,
        onStatus: (status, detail) => {
          if (status === 'retrying') {
            silent = true;
            try { fs.appendFileSync(logFile, `trial ${new Date().toISOString()}: the check of the public link failed: ${safeDiagnostic(detail ?? 'no detail', 200)}; checking again\n`); } catch { /* the trial goes on */ }
            say('The temporary public link is not responding; checking again. The trial goes on with the same link.');
          } else if (silent) { silent = false; say('The temporary public link responds again.'); }
        },
      });
      identityWatcher.lost.then(loss => markRouteLost(loss.reason));
      const watcherReady = await identityWatcher.ready;
      if (!watcherReady) markRouteLost('identity_changed');
      checkHandoff();
      if (routeDied) throw Object.assign(new Error('The temporary demo link changed or stopped responding during startup; the trial is stopping.'), { tryKind: 'route_lost' });
    }

    checkHandoff();
    if (routeDied) throw Object.assign(new Error('Gozar withdrew the public route during startup.'), { tryKind: 'route_lost' });
    await dalan(['connect', 'stop']); // a window left from an earlier run cannot be extended
    await openSignIn({ dalan, worker: HOSTED_WORKER, say, clock });
    const requestId = `req_${randomUUID()}`;
    const phrase = `${REPORT} ${randomBytes(4).toString('hex')}`;
    const requestFile = path.join(home, `${requestId}.json`);
    fs.writeFileSync(requestFile, JSON.stringify({ schema_version: 1, request_id: requestId, brief: `Report the exact phrase: ${phrase}. Do not read files, run commands or call external services.`, inputs: [], expected_output: `Text report containing: ${phrase}.`, execution_scope: 'read-only' }), { mode: 0o600 });
    await dalan(['submit', '--worker', HOSTED_WORKER, '--execution', 'none', '--deliver', 'none', '--consumer', 'owner-digest', '--file', requestFile, '--json']);
    const job = async () => JSON.parse(await dalan(['get', requestId, '--consumer', 'owner-digest', '--json']));
    const pendingNow = async () => parsePending(JSON.parse(await dalan(['connect', 'pending', '--json', '--verbose'])));

    const trialOver = () => expired || (trialEndsAt !== null && clock.now() >= trialEndsAt);
    if (trialMs !== null) {
      const expiry = new Promise(resolve => {
        expireTimer = (clock.setTimeout ?? setTimeout)(() => { expired = true; resolve(); }, Math.max(0, trialEndsAt - clock.now()));
        expireTimer?.unref?.();
      });
      routeGone = Promise.race([routeGone, expiry]);
    }
    const trialLeft = () => trialEndsAt === null ? '' : ` Local shutdown limit: ${timeLeft(trialEndsAt - clock.now())}. The temporary link can stop earlier.`;
    const proofDeadline = proofDeadlineNow();
    const proofTimedOut = new Promise(resolve => proofDeadline.addEventListener('abort', resolve, { once: true }));
    await withWaitNotice(async () => {
      while (!sdkPublished && !routeDied && !stopRequested() && !trialOver() && !proofDeadline.aborted) {
        await Promise.race([publication.promise, untilStopRequested(), proofTimedOut]);
      }
    }, say);
    if (stopRequested()) throw earlyStop;
    checkHandoff();
    if (routeDied) throw Object.assign(new Error('Gozar withdrew the public route during startup.'), { tryKind: 'route_lost' });
    if (!sdkPublished || trialOver()) {
      checks.note('gozar did not confirm the same public address before the handoff deadline');
      await judgeDeadline(ready.identity);
      throw Object.assign(new Error('Gozar did not verify the same public address before the handoff deadline.'), { tryKind: 'route' });
    }
    checks.stop();
    handoffEnabled = true;
    writeHandoff();
    if (trialEndsAt !== null) say(nextStep(`This trial has a local shutdown limit of ${timeLeft(trialEndsAt - clock.now())}; the temporary link can stop earlier or without warning. Run \`dalan setup\` to choose a stable route. Setup does not install a background service.`));
    say('');
    handoffAnnounced = true;
    say(handoffText({ url: mcpUrl }));
    say('');
    say(`Waiting for sign-in. Ctrl-C stops the trial and attempts to remove its public route. This terminal shows the connection code. Type help here to see the steps again. The URL is also in ${urlFile}.`);

    const showPrompt = () => say(`Finish sign-in in its browser tab, then enable "${CONNECTOR_NAME}" in a chat. Paste this into the chat:\n${hostedPrompt(requestId, phrase)}`);
    const seen = new Set();
    const tellWhenFull = fullWindowNotice(say, ownCommand('connect', 'reset'));
    let reminded = 0, retryNow = false, stage = 'signin';
    let remindAt = clock.now() + DIAGNOSE_AFTER_MS;
    const stageNote = () => ({
      signin: `No sign-in request yet. Add ${CONNECTOR_NAME} in your agent and start the sign-in. Type help here to see the steps again.`,
      approved: 'Approval succeeded, but the client has not claimed the job. Finish sign-in and send this prompt in a chat with the connector enabled.',
      claimed: 'The demo is claimed. Check the chat for a tool approval or a stopped response.',
    }[stage]);
    // The person has the link now, so only these end the trial.
    const endIfOver = () => {
      if (stopRequested()) throw earlyStop;
      checkHandoff();
      if (routeDied) {
        const changed = routeLossReason === 'rotated' || routeLossReason === 'identity_changed';
        const error = new Error(`The temporary demo link ${changed ? 'changed its address' : 'stopped responding'}. The connector cannot use this URL; the trial is stopping. Its saved reports stay in the trial Home.`);
        error.tryKind = 'route_lost'; throw error;
      }
      if (trialOver()) { const error = new Error(nextStep(`The temporary trial reached its ${timeLeft(trialMs)} shutdown limit. Route cleanup will be attempted. Start a fresh trial for a new link, or run dalan setup to choose a stable route. Setup does not install a background service.`)); error.tryKind = 'route'; throw error; }
      if (exited) { const error = new Error('the bridge stopped unexpectedly'); error.tryKind = 'unexpected'; throw error; }
    };
    const keepTrying = patience({ clock, pause: () => Promise.race([clock.sleep(POLL_MS), untilStopRequested()]), endIfOver, say, logFile });
    const pendingSoon = () => keepTrying(pendingNow);
    const liveConnection = async () => JSON.parse(await keepTrying(() => dalan(['connect', 'list', '--json']))).connections?.find(c => c.worker === HOSTED_WORKER && c.revoked_at === null);
    // Help is read from the same input as the answers: a line that is not an answer is checked for it.
    let asking = false;
    lines.on('line', line => { if (line.trim().toLowerCase() === 'help' && !asking) {
      if (!sdkPublished) { say('Waiting for Gozar to verify the public route.'); return; }
      if (stage === 'approved') { showPrompt(); return; }
      say(`${STEPS.map((step, i) => `${i + 1}. ${step}`).join('\n')}\n(The connector URL is in ${urlFile}.)`);
    } });
    const askOnce = async question => { asking = true; try { return await ask(question); } finally { asking = false; } };

    const demoJob = () => job().catch(orDeleted);
    while (!exited && !stopRequested() && !routeDied && !trialOver()) {
      if (!sdkPublished) { await Promise.race([publication.promise, untilStopRequested()]); continue; }
      const current = await keepTrying(demoJob);
      if (current.status === 'cancelled' || current.status === 'deleted') {
        say(`\nThe demo job ${requestId} was ${current.status}, so your agent cannot do it any more. For a new one, press Ctrl-C and start the trial again.`);
        await untilStopRequested();
        break;
      }
      if (current.status === 'finished') {
        const result = String(current.report?.result ?? '');
        // Proof: this job, finished as completed, with this run's own phrase, by the one connection this owner approved.
        const connection = await liveConnection();
        const proven = current.report?.outcome === 'completed' && result.includes(phrase) && approvedConnection !== null && connection?.connection_id === approvedConnection;
        if (!proven) {
          say(`\nThe hosted client finished ${requestId}, but not as the demo asked (outcome ${terminalSafe(String(current.report?.outcome ?? 'unknown'))}). Not counting this as a confirmed run. ${result ? `${WORKER_WROTE} ` : ''}Report:\n${workerLines(result || '(empty)')}`);
          say('Ctrl-C stops the trial.');
          await untilStopRequested();
          break;
        }
        say('Hosted worker completed the demo.');
        say(`${WORKER_WROTE} Report:\n${workerLines(result)}`);
        say(`The job asked for exactly: ${phrase}`);
        const answer = await askOnce('Is this answer right? Your y is only noted; it changes no files. [y/N] ');
        if (answer?.trim().toLowerCase() === 'y') { await keepTrying(() => dalan(['decide', requestId, 'accepted'])); /* the same decision again records nothing new */ say('Recorded as accepted.'); }
        else say(stopRequested() ? '\nNot recorded.' : `Not recorded. Decide later while the trial runs:\n${commandLine(ownCommand('decide', requestId, 'accepted'))}`);
        if (!stopRequested() && !routeDied && !exited && !trialOver()) {
          const agent = sendingAgent(env);
          leaving = removeFrom(agent);
          say(realJobSteps({ worker: displayFor(connection.redirect_uri)?.name ?? null, left: trialEndsAt === null ? null : timeLeft(trialEndsAt - clock.now()),
            connect: connectAgent({ agent, home, cli, ownCommand }), claude: leaving === removeFromClaude && CLAUDE_HAS_DALAN, question: firstQuestion,
            folder: `${exampleLine(placeExample(home))}\n${commandLine(`cd ${shellQuote(placeExample(home))}`)}` }));
          await untilStopRequested();
        }
        break;
      }
      if (current.status === 'queued') {
        const view = await keepTrying(async () => {
          const found = await pendingNow();
          if (found.window) return found;
          await openSignIn({ dalan, worker: HOSTED_WORKER, say, clock });
          return pendingNow();
        });
        if (stage === 'signin') tellWhenFull(view.window);
        for (const attempt of view.pending) {
          if (seen.has(attempt.code)) continue;
          seen.add(attempt.code);
          const { text, blocked } = describeAttempt(attempt, shownResource, trialEnding(trialEndsAt === null ? '' : `, ${timeLeft(trialEndsAt - clock.now())} more at most`));
          say(`\nConnection waiting for your approval\n${text}`);
          if (blocked) { say('Not approving: this attempt names a different resource than this trial.'); continue; }
          if (attempt.native) { say('Not approving: this is a local program, not a hosted client.'); continue; }
          if (seen.size > 1 || view.pending.length > 1) say(SEVERAL_SIGN_INS);
          const answer = await askOnce('Approve this connection? [y/N] ');
          remindAt = Math.max(remindAt, clock.now() + DIAGNOSE_AFTER_MS);
          if (answer?.trim().toLowerCase() === 'y' && !routeDied) {
            const result = await approveCode({ keepTrying, pendingNow, shown: attempt, mayApprove: () => sdkPublished && !routeDied,
              approve: () => dalan(['connect', 'approve', attempt.code, '--worker', HOSTED_WORKER, '--replace', '--json']) });
            if (routeDied) {
              break;
            }
            if (result === 'changed') { say(APPROVAL_CHANGED); seen.delete(attempt.code); retryNow = true; break; }
            if (result === 'held') {
              seen.delete(attempt.code);
              say('The route is waiting for proof. Approval was not recorded.');
              break;
            }
            if (result !== 'gone') { approvedConnection = result.connection_id ?? (await liveConnection())?.connection_id ?? null; stage = 'approved'; say('Connection approved.'); showPrompt(); }
            else {
              say(`That attempt is no longer current or expired (attempts last ${PAIRING_MINUTES} minutes). Start the sign-in again in your agent; its new code appears here.`);
              retryNow = (await pendingSoon()).pending.some(p => !seen.has(p.code));
            }
            break;
          }
          if (stopRequested()) { say('\nNot approved.'); break; }
          if ((await pendingSoon()).pending.some(p => !seen.has(p.code))) say('Not approved.');
          else say(`Not approved. Start the sign-in again in your agent; approve the new matching code here to get the demo prompt.`);
        }
      } else if (stage !== 'claimed') { stage = 'claimed'; say(`Hosted worker claimed ${requestId}.`); }
      if (reminded < DIAGNOSE_LIMIT && !exited && !stopRequested() && clock.now() >= remindAt) { say(`\n${stageNote()}${trialLeft()}`); if (stage === 'approved') showPrompt(); reminded++; remindAt = clock.now() + DIAGNOSE_EVERY_MS; }
      if (retryNow) { retryNow = false; continue; }
      await Promise.race([clock.sleep(POLL_MS), untilStopRequested()]);
    }
    endIfOver();
  } catch (error) {
    if (error !== earlyStop && !signal?.aborted) {
      trialFailed = true;
      trialError = error;
    }

  } finally {
    checks.stop();
    stoppedByOwner = stopRequested(); // before this closes the terminal reader itself
    // A route that was refused before the bridge started has no server log yet.
    if (!server && attempt.lines.length) { try { fs.writeFileSync(logFile, attempt.lines.join(''), { mode: 0o600 }); } catch { /* the failure itself is reported */ } }

    const cleanup = async (step, run) => {
      try { await run(); }
      catch (cause) {
        if (!cleanupError) {
          cleanupStep = step;
          cleanupError = new Error(`Trial shutdown could not confirm ${step}.`, { cause });
        }
      }
    };
    lines.close();
    if (expireTimer !== null) (clock.clearTimeout ?? clearTimeout)(expireTimer);
    await cleanup('identity watcher cleanup', () => identityWatcher?.stop());
    // Withdraw handoff, revoke the trial's app credentials, then close the retained route.
    let ignoredHandoffCleanup = false;
    await cleanup('handoff cleanup', () => {
      try { fs.rmSync(path.join(home, 'resource-url'), { force: true }); }
      catch (error) {
        if (handoffAnnounced || !route?.handoffFailure?.()) throw error;
        ignoredHandoffCleanup = true;
      }
    });
    if (errorContext.started && !exited) {
      try {
        const revoke = deps.revokeWorkerAccess ?? (() => dalan(['connect', 'revoke', HOSTED_WORKER], { abortable: false }));
        await revoke();
      } catch (error) {
        if (!isTrialRevocationAbsent(error)) revocationUnconfirmed = true;
      }
    } else if (approvedConnection !== null) revocationUnconfirmed = true;
    if (revocationUnconfirmed) stopResult.workerAccessRevocationWarning = 'worker access revocation not confirmed';
    errorContext.stopResult = stopResult;
    if (route || (dispatchedHere && routeRef && !routeNotDispatched(routeRef))) {
      await cleanup('route cleanup', async () => {
        try { routeStopped = route ? await route.stop() : await closeExactRoute(gozar, routeRef); }
        catch (error) {
          routeStopped = { removed: false, detail: safeDiagnostic(error.message, 240) };
          throw error;
        }
      });
    }
    if (routeRef && routeStopped?.removed) {
      await cleanup('route reference cleanup', () => fs.rmSync(referenceFile, { force: true }));
    }
    if (routeRef && !routeStopped?.removed) errorContext.freshTrialCommand = retry(true).trim();
    await cleanup('bridge shutdown', stopServer);
    // Stable routes retain the bridge configuration, including its path secret, for the next run.
    // A failed handoff can also leave a private resource file when its removal was already attempted.
    await cleanup('trial secrets cleanup', () => removeTrialSecrets(home, configDir, { keepConfig: stableAddress, skipHandoff: ignoredHandoffCleanup }));
    const mayRetry = unconfirmed && attempt.number === 1 && temporary && emptyIdentity && !stoppedByOwner && !signal?.aborted && !cleanupError && !revocationUnconfirmed &&
        routeStopped?.removed && trialEndsAt !== null;
    if (mayRetry && trialEndsAt - clock.now() < SECOND_TRY_MIN_MS) outOfTime = true;
    else if (mayRetry) {
      try {
        for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
        attempt.retry = true;
      } catch (error) { checks.note(`no second try: the first identity could not be removed (${error.message})`); }
    }
    await cleanup('trial home release', releaseHome);
    if (revocationUnconfirmed) {
      const id = typeof approvedConnection === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(approvedConnection) ? ` (connection ${approvedConnection})` : '';
      say(`Credential revocation is unconfirmed for worker ${HOSTED_WORKER}${id}.`);
    }
    cleaned = routeStopped ? routeStopped.removed : true;
    if (!cleaned) out.write(`dalan: Bridge stopped; public-route cleanup is unconfirmed: ${terminalSafe(routeStopped.detail)}\n`);
    if (cleanupError) {
      stopResult.cleanupWarning = cleanupError.message;
      out.write(`dalan: ${cleanupError.message}\n`);
    }
  }
  if (leaving) say(leaving); // also when the time limit ends the trial, which is reported as an error
  if (trialFailed) {
    const why = outOfTime ? TOO_LITTLE_TIME : attempt.number === 2 && (unconfirmed || refused) ? NOT_CONFIRMED_TWICE : null;
    if (why && cleaned && !cleanupError && !revocationUnconfirmed) trialError = Object.assign(new Error(why, { cause: trialError }), { tryKind: 'unconfirmed' });
    // Cleanup that threw, or a started route whose removal was not confirmed, is reported with the trial failure as its
    // cause. A route that never started keeps the trial's own error.
    if (cleanupError || (route && !cleaned)) {
      const debt = new RouteError('cleanup_debt', `${trialError.message} Also: ${cleanupError?.message ?? 'Gozar could not confirm route removal.'}`);
      throw Object.assign(debt, { cause: trialError });
    }
    throw trialError;
  }
  if (!cleaned && (!cleanupError || cleanupStep === 'route cleanup')) throw new RouteError('cleanup_debt', 'Gozar could not confirm route removal.');
  if (stopResult.cleanupWarning) {
    throw Object.assign(cleanupError, { tryKind: 'unexpected' });
  }
  if (revocationUnconfirmed) throw new RouteError('cleanup_debt', `Credential revocation is unconfirmed for worker ${HOSTED_WORKER}.`);
  if (route) say(durable ? 'Bridge stopped. The saved route remains.' : 'Public route removed. Bridge stopped.');
  else if (routeRef) say('Bridge stopped. The saved route operation is retained.');
  else say('No public route was started. Bridge stopped.');
  say(`Trial history kept at ${home}`);
  const again = retry(!!routeRef && !routeStopped?.removed).trim();
  if (again.includes(' --home ') && !again.endsWith(shellQuote(home))) say('A new link needs a new folder, so this command names one.');
  say(`To run it again: ${again}`);
  return stopResult;
}
