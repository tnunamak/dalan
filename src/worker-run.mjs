// `dalan worker run NAME [--max 60m] [--quiet] -- COMMAND...`: Dalan starts your second agent for you. A plain program that asks
// for work, takes one job, makes a new folder with the exact commit, starts COMMAND there with the job as its last
// argument, sends the changes and the last words back, and waits for the next one. It signs in, claims and finishes
// through the same worker address as every other worker; it adds no new way into Dalan.
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify, stripVTControlCharacters } from 'node:util';
import { adminRequest } from './admin-http-client.mjs';
import { adminSocketPath } from './admin-socket.mjs';
import { writeAtomic } from './as-files.mjs';
import { connectCommand } from './connect-cli.mjs';
import { parseTestSummary } from './delegated-candidate-verifier.mjs';
import { beginPairing, DEMO_REDIRECT, openSession, refreshTokens } from './demo-worker.mjs';
import { readEnv, readFixtureEnv } from './env.mjs';
import { gitEnv } from './git-env.mjs';
import { humanSeam } from './human-confirmation.mjs';
import { defaultPath } from './paths.mjs';
import { shellWord } from './patch-apply.mjs';
import { redactOutput, registerSecret } from './redaction.mjs';
import { acquirePrivateLock } from './service-update-lock.mjs';
import { sensitivePolicyPaths, withheldRepoPath } from './submission-policy.mjs';
import { terminalSafeLine } from './terminal-safe.mjs';
import { endCommand, startCommand } from './worker-command.mjs';
import { loadOwnerWorkers } from './workers.mjs';

export const RUN_USAGE = 'usage: dalan worker run NAME [--max 60m] [--quiet] -- COMMAND...';
const ARGUMENT_BYTES = 131_071; // the longest single argument Linux accepts
const PATCH_CHARS = 262_144; // the most apply_patch takes at once
const OUTPUT_BYTES = 32 * 1024;
const TIMING = { pollMs: 10_000, tickMs: 5_000, beatMs: 20_000, retryMs: 5_000, graceMs: 10_000, stopMs: 5_000, fastMs: 30_000, hintMs: 30_000 };
const run = promisify(execFile);

export function parseRunArgs(argv) {
  const split = argv.indexOf('--');
  const before = split < 0 ? argv : argv.slice(0, split), command = split < 0 ? [] : argv.slice(split + 1);
  const [name, ...options] = before;
  const bad = why => new Error(`${why}\n${RUN_USAGE}`);
  if (!name || name.startsWith('-')) throw bad('Name the worker.');
  if (!command.length) throw bad('Put the command to run after "--".');
  let max = '60m', quiet = false;
  for (let i = 0; i < options.length; i++) {
    if (options[i] === '--quiet') quiet = true;
    else if (options[i] === '--max') max = options[++i] ?? '';
    else throw bad(`Unknown option ${JSON.stringify(options[i])}.`);
  }
  const time = /^([1-9]\d{0,5})(s|m|h)$/.exec(max);
  if (!time) throw bad('--max is a time such as 90s, 60m or 2h.');
  return { name, command, quiet, max, maxMs: Number(time[1]) * { s: 1000, m: 60_000, h: 3_600_000 }[time[2]] };
}

const repositoryOf = assignment => assignment.inputs?.find(input => input.github_repo);
const changesCode = assignment => assignment.execution_scope === 'implementation' && !assignment.review;

// The job as the command reads it. The first line is Dalan's, so a brief that starts with "-" is never read as an option.
export function jobText(assignment, notes = []) {
  const input = repositoryOf(assignment), code = changesCode(assignment), paths = assignment.scope_paths;
  return [
    'A job from Dalan.', '', assignment.brief,
    assignment.expected_output && `\nExpected result: ${assignment.expected_output}`,
    code && paths?.length && !(paths.length === 1 && paths[0] === '.') && `\nChange files only in: ${paths.join(', ')}`,
    code && assignment.output_paths?.length && `\nNew files you may create: ${assignment.output_paths.join(', ')}`,
    input?.head_sha && !code && '\nThe change to look at is: git diff dalan-base HEAD',
    notes.length && `\nNotes from the sender:\n${notes.map(note => `- ${note.text}`).join('\n')}`,
    '', code ? 'Work in the current folder. Edit the files; do not commit. End with a short summary of what you changed and what you ran.'
      : input ? 'Work in the current folder. Change no file. Your last message is the answer.' : 'Your last message is the answer.',
  ].filter(line => typeof line === 'string').join('\n');
}

// The command gets your environment without Dalan's settings and without any value that holds one of Dalan's secrets.
export function commandEnv(env, secrets = []) {
  return Object.fromEntries(Object.entries(env).filter(([key, value]) =>
    !/^(?:DALAN_|DOT_BRIDGE_|DOT_ACP_|BRIDGE_PATH_SECRET$)/.test(key) && !secrets.some(secret => secret && value.includes(secret))));
}

// A fault of this job that the sender can read: a blocked report's code, and why.
// What a sender reads about a note that came too late for the command.
const UNREAD_NOTE = 'A note arrived while the command was running; this worker reads no notes during a run.';
// Dalan also writes notes of its own to a job; those are not from the sender.
const newNote = (notes, given) => !!notes?.some(note => !note.id.startsWith('note_bridge_') && !given.has(note.id));
const fault = (code, message) => Object.assign(new Error(message), { blocked: code });
const firstLine = text => String(text).split('\n').find(line => line.trim())?.trim() ?? '';
const short = text => text.length <= 60 ? text : `${text.slice(0, 60).replace(/\s+\S*$/, '')}…`;

// Makes `work` with the job's exact commit, fetched with your own git sign-in. Files that Dalan withholds are left out
// of every commit the folder gets, so their content is not in it in any form. Returns the commit the changes are
// compared with, or null for a job without a repository.
async function prepareFolder(assignment, folder, env) {
  const work = path.join(folder, 'work'), source = path.join(folder, 'source.git');
  fs.mkdirSync(work, { recursive: true, mode: 0o700 });
  // Fetching uses your git configuration; everything else runs without it.
  // Git never looks above the job's folder, also when the command has removed `.git`.
  const own = { GIT_CEILING_DIRECTORIES: folder, GIT_AUTHOR_NAME: 'Dalan', GIT_AUTHOR_EMAIL: 'dalan@localhost', GIT_COMMITTER_NAME: 'Dalan', GIT_COMMITTER_EMAIL: 'dalan@localhost' };
  const mine = { ...env, GIT_TERMINAL_PROMPT: '0' }, plain = { ...gitEnv(env), ...own };
  const raw = async (dir, args, extra = {}, base = plain) => (await run('git', ['-C', dir, ...args], { env: { ...base, ...extra }, maxBuffer: 64 * 1024 * 1024, timeout: 600_000 })).stdout;
  const git = async (...call) => (await raw(...call)).trim();
  await git(work, ['init', '-q']);
  const input = repositoryOf(assignment);
  if (!input) return null;
  const commits = [input.base_sha, ...(input.head_sha && !changesCode(assignment) ? [input.head_sha] : [])];
  await git(folder, ['init', '-q', '--bare', source]);
  let failure;
  for (const url of [`https://github.com/${input.github_repo}`, `git@github.com:${input.github_repo}.git`]) {
    try { await git(source, ['fetch', '-q', '--no-tags', '--depth', '1', url, ...commits], {}, mine); failure = null; break; }
    catch (error) { failure ??= firstLine(error.stderr || error.message); }
  }
  if (failure) throw fault('pin_unavailable', `your git sign-in could not fetch ${input.github_repo} at ${input.base_sha.slice(0, 12)}: ${failure}`);
  const policy = sensitivePolicyPaths();
  if (policy.error) throw fault('needs_decision', `the list of files to withhold cannot be read: ${policy.error}`);
  const excluded = (assignment.scope_excluded ?? []).map(entry => entry.path);
  const withheld = file => excluded.some(path_ => file === path_ || file.startsWith(`${path_}/`)) || withheldRepoPath(file, policy.paths);
  const files = async commit => (await raw(source, ['ls-tree', '-r', '-z', '--name-only', commit])).split('\0').filter(Boolean);
  const held = [];
  for (const commit of commits) held.push((await files(commit)).filter(withheld));
  if (held.some(list => list.length)) {
    let parent = null;
    for (const [i, commit] of commits.entries()) {
      // Git wants a work tree named to change an index, also when it touches no file in it.
      const index = { GIT_INDEX_FILE: path.join(folder, 'index'), GIT_WORK_TREE: work };
      await git(source, ['read-tree', commit], index);
      for (let at = 0; at < held[i].length; at += 500) await git(source, ['update-index', '--force-remove', '--', ...held[i].slice(at, at + 500)], index);
      const tree = await git(source, ['write-tree'], index);
      commits[i] = parent = await git(source, ['commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', 'The job\'s commit, without withheld files']);
    }
  }
  const refs = ['refs/heads/dalan-base', 'refs/heads/dalan-head'].slice(0, commits.length);
  for (const [i, commit] of commits.entries()) await git(source, ['update-ref', refs[i], commit]);
  await git(work, ['fetch', '-q', '--update-shallow', source, ...refs.map(ref => `${ref}:${ref}`)]);
  await git(work, ['checkout', '-q', '--detach', commits.at(-1)]);
  fs.rmSync(source, { recursive: true, force: true });
  if (input.input_patch) {
    const file = path.join(folder, 'sender.patch');
    fs.writeFileSync(file, input.input_patch);
    try {
      // The sender's checkout may already be in the commit.
      await git(work, ['apply', '--reverse', '--check', file]).catch(() => git(work, ['apply', '--whitespace=nowarn', ...excluded.map(name => `--exclude=${name}`), file]));
    } catch (error) { throw fault('patch_does_not_apply', `the sender's patch does not apply: ${firstLine(error.stderr || error.message)}`); }
    await git(work, ['add', '-A']);
    await git(work, ['commit', '-q', '--allow-empty', '--no-verify', '-m', 'The sender\'s patch']);
  }
  return { base: await git(work, ['rev-parse', 'HEAD']), patchFile: path.join(folder, 'changes.patch'), raw: args => raw(work, args) };
}

// Everything that differs from the start commit, also what the command committed or newly made.
async function changes({ base, patchFile, raw }) {
  await raw(['add', '-A']);
  const files = (await raw(['diff', '--cached', '--no-renames', '--name-only', '-z', base])).split('\0').filter(Boolean);
  await raw(['diff', '--cached', '--binary', '--full-index', '--no-renames', '--no-color', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/', `--output=${patchFile}`, base]);
  return { files, patch: fs.readFileSync(patchFile, 'utf8') };
}

// Whole files per piece; one file's part is never cut.
export function patchPieces(patch, limit = PATCH_CHARS) {
  const pieces = [];
  for (const file of patch.split(/^(?=diff --git )/m)) {
    if (file.length > limit) throw fault('patch_does_not_apply', 'one changed file is too large to send back');
    if (pieces.length && pieces.at(-1).length + file.length <= limit) pieces[pieces.length - 1] += file;
    else if (file) pieces.push(file);
  }
  return pieces;
}

const tail = () => {
  let kept = Buffer.alloc(0);
  return { add: chunk => { kept = Buffer.concat([kept, chunk]); if (kept.length > OUTPUT_BYTES) kept = kept.subarray(kept.length - OUTPUT_BYTES); }, text: () => stripVTControlCharacters(kept.toString('utf8')).trim() };
};

export async function runWorker(options, deps = {}) {
  const { name, command, quiet, max, maxMs } = options;
  const env = deps.env ?? process.env, out = deps.out ?? process.stdout, stop = deps.stop ?? new AbortController().signal, force = deps.force ?? new AbortController().signal;
  const err = deps.err ?? process.stderr;
  const quick = Number(readFixtureEnv('DALAN_TEST_WORKER_RUN_MS', env)) || 0;
  const timing = { ...TIMING, ...(quick ? { pollMs: quick, tickMs: quick, beatMs: quick * 2, retryMs: quick, fastMs: quick * 30, hintMs: quick * 100 } : {}), ...deps.timing };
  // The command's own output goes to the terminal as it comes; a line of the runner's starts on a new line.
  let midLine = false;
  const pass = (stream, chunk) => { if (!quiet) { stream.write(chunk); midLine = chunk.at(-1) !== 10; } };
  const say = line => { out.write(`${midLine ? '\n' : ''}${line}\n`); midLine = false; };
  const clock = (at = Date.now()) => new Date(at).toTimeString().slice(0, 5);
  const report = line => say(`${clock()}  ${line}`);
  const pause = ms => delay(ms, undefined, { signal: stop }).catch(() => {});

  const home = env.DALAN_HOME ? path.resolve(env.DALAN_HOME) : os.homedir();
  const configDir = defaultPath(home, '.config/dot-bridge'), root = defaultPath(home, '.local/share/dot-bridge');
  const workersFile = readEnv('DALAN_WORKERS_FILE', env) || path.join(configDir, 'workers.json');
  let workers, address, pathSecret;
  try {
    workers = loadOwnerWorkers(workersFile).workers;
    pathSecret = /^BRIDGE_PATH_SECRET=(.+)$/m.exec(fs.readFileSync(path.join(configDir, 'env'), 'utf8'))?.[1];
    address = new URL(`/${pathSecret}/mcp`, JSON.parse(fs.readFileSync(path.join(configDir, 'as.json'), 'utf8')).public_url).href;
    registerSecret(pathSecret);
    registerSecret(fs.readFileSync(path.join(configDir, 'operator.key'), 'utf8').trim());
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    throw new Error(`No Dalan service is set up in ${home}. Set one up first: dalan service install --worker ${name}`);
  }
  if (!workers.has(name)) throw new Error(`There is no worker named "${name}". Add it: dalan worker add ${name}`);
  // Dalan's side reads the Dalan home, like every `dalan` command. Your command and your git get your own HOME back.
  const yours = env.DALAN_CALLER_HOME ? { ...env, HOME: env.DALAN_CALLER_HOME } : env;
  const policy = sensitivePolicyPaths();
  if (policy.error) throw new Error(`Dalan cannot read which files to withhold, so it takes no job: ${policy.error}`);
  const program = command[0].includes('/') ? path.resolve(command[0]) : command[0];
  const found = (program.includes('/') ? [''] : (env.PATH ?? '').split(path.delimiter)).some(dir => {
    try { const file = dir ? path.join(dir, program) : program; fs.accessSync(file, fs.constants.X_OK); return fs.statSync(file).isFile(); } catch { return false; }
  });
  if (!found) throw new Error(`Cannot find the program "${command[0]}".`);

  const mine = path.join(root, 'worker-run', name), jobs = path.join(mine, 'jobs');
  fs.mkdirSync(jobs, { recursive: true, mode: 0o700 });
  let unlock;
  try { unlock = acquirePrivateLock(path.join(mine, 'lock.sqlite'), 'busy'); }
  catch (error) { throw error.message === 'busy' ? new Error(`A runner for "${name}" is already running. One runs for each worker.`) : error; }

  const stateFile = path.join(mine, 'job.json'), signInFile = path.join(mine, 'sign-in.json');
  const read = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } };
  let state = read(stateFile), signIn = read(signInFile), session = null;
  const save = change => { state = { ...state, ...change }; writeAtomic(stateFile, `${JSON.stringify(state)}\n`); };
  const forget = () => { state = null; fs.rmSync(stateFile, { force: true }); };
  // Removes one job's folder, and nothing outside this runner's own jobs folder.
  const remove = folder => {
    if (!folder || path.dirname(path.resolve(folder)) !== jobs) return;
    try { fs.rmSync(folder, { recursive: true, force: true }); }
    catch (error) { report(`Could not remove ${folder}: ${error.code ?? error.message}`); }
  };
  // Stops what is left of a command, or ends the runner: a job is not given back while its command may still run.
  const stopped = async (record, how) => {
    const end = await endCommand(record, { graceMs: timing.graceMs, ...how });
    if (end.ended) return;
    throw Object.assign(new Error(`Could not prove that the command has stopped${end.pids.length ? ` (process ${end.pids.join(', ')})` : ''}: ${end.why}. Its job is not handed back and no other job is taken. Stop it, then start the runner again; if you know it has stopped and this message stays, delete ${stateFile} first.`), { fatal: true });
  };

  const operator = () => fs.readFileSync(path.join(configDir, 'operator.key'), 'utf8').trim();
  const owner = async (route, method, body, headers) => {
    try { return await adminRequest(adminSocketPath(root), route, { method, payload: body, headers }); }
    catch (error) {
      if (error.kind === 'transport') throw new Error('The Dalan service is not running. Start it, then run this again.');
      throw error;
    }
  };
  const connect = (args, human) => connectCommand(args, { request: owner, operator, human, json: false, option: flag => args.includes(flag) ? args[args.indexOf(flag) + 1] : null });

  const keep = (tokens, from) => {
    signIn = { ...from, access_token: tokens.access_token, refresh_token: tokens.refresh_token ?? from.refresh_token, expires_at: Date.now() + (tokens.expires_in ?? 3600) * 1000 };
    registerSecret(signIn.access_token); registerSecret(signIn.refresh_token);
    writeAtomic(signInFile, `${JSON.stringify(signIn)}\n`);
  };
  const signedOut = () => Object.assign(new Error(`The sign-in of "${name}" has ended. Start the runner again to sign in.`), { fatal: true });
  const renew = async () => {
    try { keep(await refreshTokens({ tokenEndpoint: signIn.token_endpoint, clientId: signIn.client_id, refreshToken: signIn.refresh_token, resource: signIn.resource }, { signal: AbortSignal.timeout(30_000) }), signIn); }
    catch (error) {
      if (error.status !== 400 && error.status !== 401) throw error;
      fs.rmSync(signInFile, { force: true });
      throw signedOut();
    }
  };
  const pendingSignIns = () => owner('/connect/pending', 'GET', null, { 'x-operator-key': operator() });
  // Signs in as the worker. With no sign-in window open, this opens one and asks for the typed confirmation that every
  // sign-in needs. A window already open for this worker (`dalan try` holds one) is used as it is: whoever opened it
  // approves, and this program neither approves, extends nor closes it.
  const doSignIn = async () => {
    say(`Signing in as "${name}". This is asked once.`);
    const open = (await pendingSignIns()).window;
    if (open && open.worker !== name) throw new Error(`A sign-in window for "${open.worker}" is open until ${clock(open.expires_at)}. Finish that sign-in, or close it with "dalan connect stop", then run this again.`);
    if (open) return signInThrough(open);
    await connect(['start', '--worker', name, '--mode', 'poll']);
    try { await signInThrough(null); }
    finally { await connect(['stop']); }
  };
  const signInThrough = async open => {
    let hint;
    const waitMs = Number(readFixtureEnv('DALAN_TEST_WORKER_RUN_SIGN_IN_MS', env)) || (open ? Date.parse(open.expires_at) - Date.now() : undefined);
    const pairing = await beginPairing(address, { clientName: 'Dalan worker runner', signal: stop, ...(waitMs ? { timeoutMs: waitMs } : {}) });
    const request = (await pendingSignIns()).pending.find(item => item.code === pairing.code);
    const facts = request?.plan_facts;
    const covers = [
      `\nYou are letting this program work as "${name}":`,
      `  It takes the jobs sent to "${name}", also those already waiting, and reports on them.`,
      facts?.repos.length ? `  Repositories these jobs may use: ${facts.repos.join(', ')}` : `  No repository is allowed yet. To allow one: dalan worker allow ${name} OWNER/REPO`,
      ...(facts?.replaces_connection ? [`  The sign-in that "${name}" has now ends. Whatever used it can no longer take its jobs.`] : []),
      `  "${command.join(' ')}" then runs on this computer with your own rights, without a sandbox.`,
      '  The text of a job can come from outside, for example from a GitHub issue that your agent read.',
    ];
    const approve = ['approve', pairing.code, '--worker', name, '--confirm-redirect', DEMO_REDIRECT, '--replace'];
    if (!open) await connect(approve, { ...humanSeam, show: () => say([...covers, `  Check number (digest): ${request?.plan_digest_short}\n`].join('\n')) });
    else {
      const line = `${env.DALAN_HOME ? `DALAN_HOME=${shellWord(home)} ` : ''}dalan ${['connect', ...approve].map(shellWord).join(' ')}`;
      const until = `Waiting until ${clock(Date.now() + waitMs)}.`;
      if (!fs.existsSync(path.join(home, '.dalan-trial'))) say([...covers, '', 'A sign-in window for this worker is open already. Approve this program in another terminal:', `  ${line}`, until].join('\n'));
      else {
        say([...covers, '', 'Answer y in the terminal where "dalan try" runs.', until].join('\n'));
        hint = setTimeout(() => say(`No answer yet. If "dalan try" does not ask, approve in another terminal:\n  ${line}`), timing.hintMs);
      }
    }
    let tokens;
    try { tokens = await pairing.tokens(); }
    catch (error) {
      if (stop.aborted) throw error;
      throw new Error(`Nobody approved the sign-in in time, so this program has no access to your jobs. Run the same line again to sign in. (${error.message})`);
    } finally { clearTimeout(hint); }
    keep(tokens, { client_id: pairing.clientId, token_endpoint: pairing.tokenEndpoint, resource: pairing.resource });
  };

  const token = async () => { if (Date.now() >= signIn.expires_at - 60_000) await renew(); return signIn.access_token; };
  // One call to the worker address. An access token that is refused is renewed once.
  const call = async (tool, args) => {
    for (let renewed = false; ;) {
      try {
        session ??= await openSession(address, token, { timeoutMs: 120_000, clientInfo: { name: 'dalan-worker-run', version: '1' } });
        return await session(tool, args);
      } catch (error) {
        if (!error.refused) session = null; // a restarted service does not know the old session
        if (error.status !== 401 || renewed) throw error;
        renewed = true; await renew();
      }
    }
  };
  // For calls that are safe to send again with the same arguments: a repeat gets the first answer (docs/pull-workers.md).
  const answered = async (tool, args) => {
    for (let tries = 1; ; tries++) {
      try {
        const reply = await call(tool, args);
        if (tries > 1) report('Dalan answers again.');
        return reply;
      } catch (error) {
        if (error.refused || error.fatal || stop.aborted && tries >= 3) throw error;
        if (tries === 1) report('Dalan does not answer. Trying again.');
        await delay(timing.retryMs);
      }
    }
  };

  const ids = job => ({ request_id: job.request_id, claim_id: job.claim_id });
  const handBack = async (job, note, endContext = { end_kind: 'handed_back', detail: 'run_ending' }) => {
    try { await answered('release', { ...ids(job), epoch: job.epoch, note, end_context: endContext }); return true; }
    catch (error) { if (!error.refused) throw error; return false; }
  };
  const jobStatus = async job => {
    try {
      const now = await call('get', { request_id: job.request_id });
      if (job.given && newNote(now.owner_notes, job.given)) job.unread = true;
      return now.status !== 'claimed' || now.cancellation_requested === true || now.holds_your_slot === false ? now.status : null;
    } catch (error) { if (error.fatal) throw error; return null; }
  };
  // The job is over in Dalan (cancelled by the sender, mostly), so there is nothing to hand back.
  const over = status => report(status === 'cancelled' ? 'cancelled by the sender; the command is stopped' : 'Dalan ended this job; the command is stopped');
  // A patch is not safe to send twice, so after a lost answer the workspace says whether it arrived.
  const sendPatch = async (job, patch) => {
    for (const piece of patchPieces(patch)) {
      const before = (await answered('workspace_result', ids(job))).diff_sha256;
      for (;;) {
        let reply;
        try { reply = await call('apply_patch', { ...ids(job), patch: piece }); }
        catch (error) {
          if (error.refused || error.fatal || stop.aborted) throw error;
          await delay(timing.retryMs);
          if ((await answered('workspace_result', ids(job))).diff_sha256 !== before) break;
          continue;
        }
        if (reply.error || reply.ok === false) throw Object.assign(new Error(String(reply.error ?? 'refused')), { refused: true });
        break;
      }
    }
  };

  let failures = 0, lastWords = '', halt = false;
  const lastLine = texts => terminalSafeLine(texts.find(Boolean)?.split('\n').filter(line => line.trim()).at(-1) ?? '').slice(0, 300);
  const declined = new Set(), granted = [];
  // Also for a note that came after the last look at the job: Dalan then answers with it instead of storing the report.
  const withUnreadNote = sent => sent.result.includes(UNREAD_NOTE) ? sent : { ...sent, result: `${sent.result}\n\n${UNREAD_NOTE}` };
  // Dalan can answer that it has not stored a report yet: a reminder that it gives once per job, or a note that just
  // arrived. Reading the job and sending the report again stores it.
  const deliver = async () => {
    for (let tries = 1; ; tries++) {
      const reply = await answered('finish', state.finish);
      if (!reply.deferred) return reply;
      if (tries === 5) throw Object.assign(new Error('it did not store it'), { refused: true });
      if (reply.owner_notes) save({ finish: withUnreadNote(state.finish) });
      await answered('get', { request_id: state.finish.request_id });
    }
  };
  // The exact report is saved before it is sent, so a run that is cut off here sends the same one again.
  const finish = (job, args) => { save({ finish: { ...ids(job), ...args } }); return deliver(); };
  const blocked = (code, why, output = '') => ({ outcome: 'blocked', summary: `reason: ${code}, ${why}`.slice(0, 4000), result: `${why}${output ? `\n\n${output}` : ''}` });
  // The command ran and did not deliver. A program cannot tell whether another try would go better (a used-up allowance
  // looks like any other error), so the sender decides: `needs_decision` says that, and it is never a reason for Dalan
  // to give the job to another worker by itself.
  const undone = (what, output, errors) => {
    const last = [output, errors].flatMap(text => text.split('\n').filter(line => line.trim()).slice(-3)).map(line => terminalSafeLine(line).slice(0, 300));
    return blocked('needs_decision', `the command of worker "${name}" ${what}. Sending the job again, to ${name} or to another allowed worker, is your choice.${last.length ? `\nIts last lines:\n${last.join('\n')}` : ''}`,
      [output, errors].filter(Boolean).join('\n\n'));
  };
  const span = ms => ms < 120_000 ? `${Math.round(ms / 1000)} seconds` : `${Math.round(ms / 60_000)} minutes`;

  // One job from the claim to the hand-back.
  const work = async job => {
    const { assignment } = job, input = repositoryOf(assignment), started = Date.now();
    report(`${short(terminalSafeLine(firstLine(assignment.brief)))}${input ? ` (${input.github_repo})` : ''}  started`);
    const text = jobText(assignment, job.owner_notes), bytes = Buffer.byteLength(text), limit = deps.argumentBytes ?? ARGUMENT_BYTES;
    if (bytes > limit) {
      const why = `I can't: the job's text is ${bytes} bytes and a program takes at most ${limit} in one argument`;
      if (declined.has(job.request_id)) await finish(job, blocked('needs_decision', why));
      else { declined.add(job.request_id); await handBack(job, why, { end_kind: 'tool_unavailable', detail: 'unspecified' }); }
      report(why);
      return;
    }
    const stopping = async () => { await handBack(job, 'The runner was stopped.'); report('stopped; the job is back in the queue'); };
    const secrets = () => [signIn.access_token, signIn.refresh_token, operator(), pathSecret];
    const folder = path.join(jobs, `${job.request_id.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64)}-${randomBytes(4).toString('hex')}`);
    save({ folder });
    // From the start of the command the folder holds work, and it stays until Dalan has that work or the job is given up
    // on purpose. Whatever goes wrong in between, nothing is deleted.
    let keep = false;
    try {
      let tree, cause, exit = null, output = '', errors = '', elapsed = 0;
      try { tree = await prepareFolder(assignment, folder, commandEnv(yours, secrets())); }
      catch (error) { cause = blocked(error.blocked ?? 'needs_decision', error.blocked ? error.message : `the folder could not be prepared: ${firstLine(error.stderr || error.message)}`); }
      if (stop.aborted) { await stopping(); return; }
      if (!cause) {
        const stdout = tail(), stderr = tail(), marker = randomUUID(), began = Date.now();
        const { child, record } = startCommand([program, ...command.slice(1), text], { cwd: path.join(folder, 'work'), env: commandEnv(yours, secrets()), marker, note: command_ => save({ command: command_ }) });
        child.stdout.on('data', chunk => { stdout.add(chunk); pass(out, chunk); });
        child.stderr.on('data', chunk => { stderr.add(chunk); pass(err, chunk); });
        const ended = new AbortController();
        const closed = new Promise(resolve => child.once('close', resolve));
        child.once('error', error => { exit = { error: error.code ?? error.message }; ended.abort(); });
        child.once('exit', (code, signal) => { exit = { code, signal }; ended.abort(); });
        let why = null, beat = began, told = false;
        job.given = new Set((job.owner_notes ?? []).map(note => note.id));
        keep = true;
        try {
          while (!exit && !why) {
            await delay(Math.min(timing.tickMs, Math.max(1, maxMs - (Date.now() - began))), undefined, { signal: AbortSignal.any([stop, ended.signal]) }).catch(() => {});
            if (stop.aborted) why = 'stopped';
            else if (exit) break;
            else if (Date.now() - began >= maxMs) why = 'time';
            else {
              const status = await jobStatus(job);
              if (status) why = `over:${status}`;
              else if (Date.now() - beat >= timing.beatMs || job.unread && !told) {
                told = !!job.unread;
                beat = Date.now();
                // A note that changes keeps the job's time limit moving.
                await call('progress', { ...ids(job), note: `The command is running (${Math.round((beat - began) / 1000)} s).${job.unread ? ` ${UNREAD_NOTE}` : ''}` }).catch(error => { if (error.fatal) throw error; });
              }
            }
          }
        } finally {
          // Also after an exit: whatever the command left running is stopped before its folder is read.
          await stopped(record, { own: true, graceMs: why === 'stopped' ? timing.stopMs : timing.graceMs, hurry: force });
        }
        await Promise.race([closed, delay(2000, undefined, { ref: false })]);
        child.stdout.destroy(); child.stderr.destroy();
        elapsed = Date.now() - began;
        output = redactOutput(stdout.text()); errors = redactOutput(stderr.text().slice(-4000));
        if (!why && !stop.aborted) { const status = await jobStatus(job); if (status) why = `over:${status}`; }
        if (why?.startsWith('over:')) { keep = why !== 'over:cancelled'; over(why.slice(5)); return; }
        if (why === 'stopped') { keep = false; await stopping(); return; }
        if (why === 'time') cause = undone(`was stopped at the time limit of ${max}`, output, errors);
        else if ((exit.error || exit.code !== 0) && elapsed < timing.fastMs) {
          // Not this job's fault, most likely: a used-up allowance, a missing sign-in. Only the command's own words could
          // tell which, so none is guessed. The job goes back, and no job is taken until a person starts the runner again.
          const said = lastLine([errors, output]) || exit.error || exit.signal || `status ${exit.code}`;
          await handBack(job, 'The command ended at once with an error.', { end_kind: 'handed_back', detail: 'no_worker_started' });
          report('The command ended at once with an error. The job is back in the queue, and no job is taken until you start the runner again. The command said:');
          say(`  ${said}`);
          halt = true;
          keep = false;
          return;
        }
        else if (exit.error) cause = blocked('needs_decision', `the command could not be started (${exit.error})`);
        else if (exit.code !== 0) cause = undone(`stopped with an error (${exit.signal ?? `status ${exit.code}`}) after ${span(elapsed)}`, output, errors);
        // A run that is cut off from here on keeps the folder, also at the next start, until the report is delivered.
        save({ done: true });
      }
      let files = [], unsent = false;
      if (tree && changesCode(assignment)) {
        try {
          const made = await changes(tree);
          files = made.files;
          if (made.patch) await sendPatch(job, made.patch);
        } catch (error) {
          if (error.fatal || stop.aborted && !error.refused || !(error.refused || error.blocked || error.code || error.stderr)) throw error;
          unsent = true;
          save({ unsent });
          const why = firstLine(error.stderr || error.message);
          report(`The changes could not be sent back: ${why}`);
          cause = blocked('patch_does_not_apply', `the changes could not be sent back: ${why}`, output);
        }
      }
      if (!cause && changesCode(assignment) && !files.length) cause = undone('ended without changing any file', output, errors);
      if (!cause && !files.length && !output) cause = undone('ended without saying anything', output, errors);
      const args = cause ?? { outcome: 'completed', summary: output.split('\n').filter(line => line.trim()).at(-1)?.slice(0, 500) ?? `${files.length} files changed`, result: output || `${files.length} files changed.` };
      let reply;
      try { reply = await finish(job, job.unread ? withUnreadNote(args) : args); }
      catch (error) {
        if (!error.refused) throw error;
        const status = await jobStatus(job);
        if (status) { keep = status !== 'cancelled'; over(status); return; }
        // Taking the same job again would run the command again for a result that may be refused again.
        report(`Dalan would not take the result: ${error.message}`);
        await handBack(job, 'The result could not be delivered.');
        say('The job is back in the queue, and no job is taken until you start the runner again.');
        halt = true;
        return;
      }
      if (reply.cancelled) { keep = false; over('cancelled'); return; }
      keep = unsent;
      // Dalan may hand the next job over with the answer.
      for (const next of reply.next_jobs ?? (reply.next_job?.claim_id ? [reply.next_job] : [])) granted.push({ request_id: next.request_id, claim_id: next.claim_id, epoch: next.epoch });
      const test = parseTestSummary(output).test_count;
      const tests = test?.tests ? `the worker says: tests ${test.fail ? 'failed' : 'passed'}` : 'not tested';
      if (cause) report(`blocked: ${firstLine(cause.summary.replace(/^reason: \w+, /, ''))}`);
      else report(`done: ${files.length ? `${files.length} file${files.length === 1 ? '' : 's'} changed` : 'answer sent'}, ${tests}`);
      if (cause && Date.now() - started < timing.fastMs && elapsed < timing.fastMs) {
        failures++;
        lastWords = lastLine([errors, output, cause.result]);
      } else failures = 0;
    } finally {
      if (keep) report(`The work is kept in ${folder}`);
      else if (!state?.command || (await endCommand(state.command, { own: true, graceMs: 0 })).ended) remove(folder);
    }
  };

  try {
    // First what an earlier run left: its command is stopped before anything else happens.
    const left = state;
    if (left?.command) await stopped(left.command);
    if (!signIn || signIn.resource !== address) await doSignIn();
    // A sign-in that has ended is asked for again here. Any other trouble is met by the calls below.
    else await renew().catch(async error => { if (error.fatal) await doSignIn(); });
    if (left) {
      let sent = false;
      if (left.finish) {
        try { await deliver(); report('The result of an earlier job was sent.'); sent = true; }
        catch (error) { if (!error.refused) throw error; }
      }
      if (!sent && left.claim_id) {
        if (await handBack(left, 'An earlier run of the runner was cut off.')) report('An earlier run was cut off. Its job is back in the queue.');
      } else if (left.claim) {
        // The answer to taking a job was lost. Asking again gives the same job, never a second one.
        try { granted.push(await answered('claim', left.claim)); } catch (error) { if (!error.refused) throw error; }
      }
      if (left.done && (!sent || left.unsent)) report(`The work of that job is kept in ${left.folder}`);
      else remove(left.folder);
      forget();
    }
    say(`Waiting for jobs for "${name}". Ctrl-C stops it.`);
    let told = '';
    const tell = line => { if (line !== told) report(line); told = line; };
    while (!stop.aborted) {
      let job = granted.shift();
      // A job handed over with a finish reply comes without its text and the sender's notes.
      if (job && !job.assignment) {
        const got = await answered('get', { request_id: job.request_id });
        Object.assign(job, { assignment: got.assignment, owner_notes: got.owner_notes?.filter(note => !note.id.startsWith('note_bridge_')) });
      }
      if (!job) {
        const list = await answered('list_pending', {});
        const next = list.assignments.find(item => item.kind === 'assignment');
        if (!next || list.claims_accepted === false || list.free_lanes === 0) {
          if (next) tell(list.free_lanes === 0 ? 'A job waits. Dalan still counts an earlier job against this worker.' : 'A job waits, but Dalan is not handing out jobs now.');
          await pause(timing.pollMs);
          continue;
        }
        const claim = { request_id: next.request_id, claimant: `worker-run-${name}`, acquisition_id: `run-${randomUUID()}` };
        // Saved before asking: a lost answer is asked again and never becomes a second job.
        forget(); save({ claim });
        try { job = await answered('claim', claim); }
        catch (error) {
          if (!error.refused) throw error;
          forget();
          tell(`Dalan did not give out the waiting job: ${error.message}`);
          await pause(timing.pollMs);
          continue;
        }
      }
      told = '';
      save({ claim_id: job.claim_id, request_id: job.request_id, epoch: job.epoch });
      await work(job);
      forget();
      if (halt) return 1;
      if (failures >= 3) {
        say(`Stopped: three jobs in a row failed within ${Math.round(timing.fastMs / 1000)} s, so no more are taken. The last words were:\n  ${lastWords}\nCheck the command (a used-up quota can look like this), then start the runner again.`);
        return 1;
      }
    }
    return 0;
  } catch (error) {
    if (stop.aborted && !error.fatal) return 0;
    throw error;
  } finally { unlock(); }
}

// The first Ctrl-C stops the command and hands the job back; a second one does not wait for the command.
export async function main(argv) {
  const stop = new AbortController(), force = new AbortController();
  const onSignal = () => {
    if (stop.signal.aborted) force.abort();
    else { process.stdout.write('\nStopping.\n'); stop.abort(); }
  };
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const signal of signals) process.on(signal, onSignal);
  // A closed terminal must not end the runner before it has stopped the command.
  for (const stream of [process.stdout, process.stderr]) stream.on('error', () => stop.abort());
  try { process.exitCode = await runWorker(parseRunArgs(argv), { stop: stop.signal, force: force.signal }); }
  catch (error) { process.stderr.write(`dalan: ${error.message}\n`); process.exitCode = /\nusage: /.test(error.message) ? 2 : 1; }
  finally { for (const signal of signals) process.off(signal, onSignal); }
}
