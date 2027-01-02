// `dalan worker run NAME [--max 60m] [--quiet|--show-output] -- COMMAND...`: Dalan starts your second agent for you. A plain program that asks
// for work, takes one job, makes a new folder with the exact commit, starts COMMAND there with the job as its last
// argument, sends the changes and the last words back, and waits for the next one. It signs in, claims and finishes
// through the same worker address as every other worker; it adds no new way into Dalan.
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';
import { adminRequest } from './admin-http-client.mjs';
import { adminSocketPath } from './admin-socket.mjs';
import { agentSignIn, confined, confinementRefusal, makeAgentHome, removeAgentFolder } from './agent-confinement.mjs';
import { writeAtomic } from './as-files.mjs';
import { readConfined, removeOldReadings } from './confined-reading.mjs';
import { connectCommand } from './connect-cli.mjs';
import { parseTestSummary } from './delegated-candidate-verifier.mjs';
import { beginPairing, DEMO_REDIRECT, openSession, refreshTokens } from './demo-worker.mjs';
import { readEnv, readFixtureEnv } from './env.mjs';
import { humanSeam } from './human-confirmation.mjs';
import { defaultPath, hasInstallation } from './paths.mjs';
import { shellWord } from './patch-apply.mjs';
import { redactOutput, registerSecret } from './redaction.mjs';
import { jobTitle } from './job-title.mjs';
import { runnerClaimant } from './runner-claim.mjs';
import { COMMAND_AT_LIMIT, COMMAND_MET_LIMIT, COMMAND_SAID, LIMIT_IN_LOG } from './release-end-context.mjs';
import { acquirePrivateLock } from './service-update-lock.mjs';
import { sensitivePolicyPaths } from './submission-policy.mjs';
import { terminalSafeLine } from './terminal-safe.mjs';
import { cliCommand, serviceInstallCommand } from './cli-name.mjs';
import { endCommand, startCommand, whatIsLeft } from './worker-command.mjs';
import { memoryWatch } from './worker-memory.mjs';
import { AGENTS, agentMay, FREE_LIMIT_SHARED, NO_WORK_YET, filesChanged, isFreeLimit, logReader, saidSomething, signsEnv, testsNeedPermission, transcriptWorked } from './worker-signs.mjs';
import { signInEnding } from './client-approval.mjs';
import { tryCommand } from './try-command.mjs';
import { passingStop } from './w4-clock.mjs';
import { NOT_HANDED_OUT, anything, fault, folderKeeper, patchPieces, prepareFolder, some } from './worker-folder.mjs';
import { loadOwnerWorkers } from './workers.mjs';

// How long the computer has worked since the start, in ms. A clock on the wall also runs while a closed laptop sleeps, and on a Mac so
// does performance.now(). So the time is added up once a second, and no step counts as more than ten seconds: a gap that long means that the
// computer slept or its clock was moved. The steps do not wait for a slow answer of Dalan, so real work counts in full.
export function workTime({ now = Date.now, everyMs = 1000, mostMs = 10_000 } = {}) {
  let total = 0, last = now();
  const read = () => { const at = now(); total += Math.min(Math.max(0, at - last), mostMs); last = at; return total; };
  const timer = setInterval(read, everyMs); timer.unref();
  return { read, stop: () => { clearInterval(timer); return read(); } };
}

export const RUN_USAGE = 'usage: dalan worker run NAME [--max 60m] [--quiet|--show-output] [--allow-agent-settings] [--unconfined] -- COMMAND...';
const ARGUMENT_BYTES = 131_071; // the longest single argument Linux accepts
const RESULT_BYTES = 262_144; // the longest result finish takes
const SAID_BYTES = 120 * 1024; // of the start of what the command says, and as much of its end
const TIMING = { pollMs: 10_000, tickMs: 5_000, beatMs: 20_000, retryMs: 5_000, waitMs: 60_000, graceMs: 10_000, stopMs: 5_000, fastMs: 30_000, hintMs: 30_000, silentMs: 60_000, settleMs: 5_000 };

export function parseRunArgs(argv) {
  const split = argv.indexOf('--');
  const before = split < 0 ? argv : argv.slice(0, split), command = split < 0 ? [] : argv.slice(split + 1);
  const [name, ...options] = before;
  const bad = why => new Error(`${why}\n${RUN_USAGE}`);
  if (!name || name.startsWith('-')) throw bad('Name the worker.');
  if (!command.length) throw bad('Put the command to run after "--".');
  let max = '60m', quiet = false, showOutput = false, allowAgentSettings = false, unconfined = false;
  for (let i = 0; i < options.length; i++) {
    if (options[i] === '--quiet') quiet = true;
    else if (options[i] === '--show-output') showOutput = true;
    else if (options[i] === '--allow-agent-settings') allowAgentSettings = true;
    else if (options[i] === '--unconfined') unconfined = true;
    else if (options[i] === '--max') max = options[++i] ?? '';
    else throw bad(`Unknown option ${JSON.stringify(options[i])}.`);
  }
  const time = /^([1-9]\d{0,5})(s|m|h)$/.exec(max);
  if (!time) throw bad('--max is a time such as 90s, 60m or 2h.');
  if (quiet && showOutput) throw bad('Use --quiet or --show-output, not both.');
  return { name, command, quiet, showOutput, allowAgentSettings, unconfined, max, maxMs: Number(time[1]) * { s: 1000, m: 60_000, h: 3_600_000 }[time[2]] };
}

const repositoryOf = assignment => assignment.inputs?.find(input => input.github_repo);
const changesCode = assignment => assignment.execution_scope === 'implementation' && !assignment.review;

// What Dalan's copy of the job changes before this run has sent anything, apart from the changes that the sender gave with the
// job, and from `known`, files that differ in an untouched copy too: null, or the files in words. The view
// shows the start of a long change only, so without such changes its size counts.
export function notFromThisRun(view, inputPatch, known = []) {
  const given = new Set([...known, ...[...(inputPatch ?? '').matchAll(/^(?:---|\+\+\+) [^/\n]+\/([^\t\n]+)/gm)].map(match => match[1])]);
  for (const match of (inputPatch ?? '').matchAll(/^diff --git a\/(.+) b\/\1$/gm)) given.add(match[1]);
  const named = [...(view.diff_preview ?? '').matchAll(/^diff --git a\/(.+) b\/\1$/gm)].map(match => match[1]), files = named.filter(file => !given.has(file));
  if (files.length) return `${files.slice(0, 5).map(terminalSafeLine).join(', ')}${files.length > 5 ? `, and ${files.length - 5} more` : ''}`;
  return !inputPatch && (view.diff_bytes > 0 && !named.length || view.diff_omissions_total > 0) ? 'files that it does not name' : null;
}

const NUL_REMOVED = '(NUL characters were removed from this text: no program can take them.)';
// The job as the command reads it. The first line is Dalan's, so a brief that starts with "-" is never read as an option.
export function jobText(assignment, notes = []) {
  const input = repositoryOf(assignment), code = changesCode(assignment), paths = assignment.scope_paths;
  const text = [
    'A job from Dalan.', '', assignment.brief,
    assignment.expected_output && `\nExpected result: ${assignment.expected_output}`,
    code && paths?.length && !(paths.length === 1 && paths[0] === '.') && `\nChange files only in: ${paths.join(', ')}`,
    code && assignment.output_paths?.length && `\nNew files you may also create: ${assignment.output_paths.join(', ')}`,
    input?.head_sha && !code && '\nThe change to look at is: git diff dalan-base HEAD',
    notes.length && `\nNotes from the sender:\n${notes.map(note => `- ${note.text}`).join('\n')}`,
    '', code ? 'Work in the current folder. Edit the files; do not commit. Run the project\'s tests. End with a short summary of what you changed, which tests you ran and what came out; if you ran none, say so and why.'
      : input ? 'Work in the current folder. Change no file. Your last message is the answer.' : 'Your last message is the answer.',
  ].filter(line => typeof line === 'string').join('\n');
  return text.includes('\0') ? `${text.replaceAll('\0', '')}\n\n${NUL_REMOVED}` : text;
}

// Variables that name the folder the runner was started in. An agent that believes them works there, on the owner's own
// files, and not in the job's folder (OpenCode 1 takes its folder from PWD).
const PLACE = /^(?:PWD|OLDPWD|INIT_CWD|PROJECT_CWD|npm_config_local_prefix|npm_package_json)$/;
// Of Git's own variables only the ones for sign-in, identity and the connection are passed on. Any other can name a
// repository, a folder or a program of the place the runner was started in: GIT_DIR, or settings of a parent `git -c`.
const GIT_KEPT = /^GIT_(?:SSH|SSH_COMMAND|SSH_VARIANT|ASKPASS|TERMINAL_PROMPT|(?:AUTHOR|COMMITTER)_(?:NAME|EMAIL)|CONFIG_(?:GLOBAL|SYSTEM|NOSYSTEM)|EDITOR|PAGER|SSL_\w+|HTTP_\w+|PROXY_COMMAND|ALLOW_PROTOCOL)$/;
// Whether a path belongs to the project the runner was started in: the Git repository around the start folder, else that
// folder. Your home folder, and any folder above it, is never a project, so what you installed for yourself stays.
function projectPath(home, from) {
  // A path that is not there yet is read through the part of it that is, also when that part is a link to nothing yet.
  const real = (file, links = 40) => {
    try { return fs.realpathSync(file); } catch {}
    const up = path.dirname(file), here = up === file ? file : path.join(real(up, links), path.basename(file));
    let to; try { to = links && fs.readlinkSync(here); } catch {}
    return to ? real(path.resolve(path.dirname(here), to), links - 1) : here;
  };
  const inside = (file, folder) => !path.relative(folder, file).split(path.sep).includes('..');
  const you = real(home), start = from && real(from);
  if (!start || inside(you, start)) return () => false;
  let project = start;
  for (let folder = start; !inside(you, folder); folder = path.dirname(folder)) if (fs.existsSync(path.join(folder, '.git'))) { project = folder; break; }
  // As written too: a linked node_modules leads to a place outside the project, and its programs are still the project's.
  return file => inside(real(file), project) || inside(path.resolve(file), project);
}

// A command that was killed from outside had no last word, so what it said before is no reason. 137 is how a shell or a wrapper
// passes the same signal on. A stop by the runner itself (time limit, cancelled job, Ctrl-C) is told before this is asked.
const KILLED = 'It was killed (SIGKILL) and Dalan did not do that; often it means that memory ran out.';
const wasKilled = exit => exit.signal === 'SIGKILL' || exit.code === 137;

// Read once: the folder can be deleted while the runner works on, and then nothing can say any more which one it was.
const STARTED_IN = (() => { try { return process.cwd(); } catch { return null; } })();

// The program of the command by its full path. Only a path finds a file in the folder you are in; no entry of PATH does.
export function findProgram(name, PATH) {
  return (name.includes('/') ? [name] : (PATH || '').split(path.delimiter).filter(path.isAbsolute).map(dir => path.join(dir, name)))
    .map(file => path.resolve(file)).find(file => { try { fs.accessSync(file, fs.constants.X_OK); return fs.statSync(file).isFile(); } catch { return false; } });
}

// The command gets your environment without Dalan's settings, without any value that holds one of Dalan's secrets, and
// with `folder` as the only place it is told of. The programs, libraries and Python environment of your project are left
// out: they would run your copy of the code in place of the job's, and an install by the command would change yours. So is
// an empty or relative entry: it names a place in whatever folder the command is in, and there it could be anything.
export function commandEnv(env, secrets = [], folder = null, from = STARTED_IN) {
  const kept = Object.fromEntries(Object.entries(env).filter(([key, value]) =>
    !/^(?:DALAN_|DOT_BRIDGE_|DOT_ACP_|BRIDGE_PATH_SECRET$)/.test(key) && !PLACE.test(key) && (!key.startsWith('GIT_') || GIT_KEPT.test(key)) && !secrets.some(secret => secret && value.includes(secret))));
  const inProject = projectPath(env.HOME || os.homedir(), from), yourProject = file => !path.isAbsolute(file) || inProject(file);
  for (const key of ['PATH', 'PYTHONPATH', 'NODE_PATH']) {
    if (kept[key] === undefined) continue;
    const rest = kept[key].split(path.delimiter).filter(entry => !yourProject(entry));
    if (rest.length) kept[key] = rest.join(path.delimiter); else delete kept[key];
  }
  for (const key of ['VIRTUAL_ENV', 'CONDA_PREFIX']) if (kept[key] !== undefined && yourProject(kept[key])) delete kept[key];
  return folder ? { ...kept, PWD: folder } : kept;
}

// A question to the person at this terminal: the answer, or '' when there is no terminal or it is left with Ctrl-C.
const askHere = question => process.stdin.isTTY && process.stdout.isTTY ? new Promise(resolve => {
  const lines = readline.createInterface({ input: process.stdin, output: process.stdout });
  lines.once('close', () => resolve(''));
  lines.question(question, answer => { resolve(answer); lines.close(); });
}) : Promise.resolve('');

// What a sender reads about a note that came too late for the command.
const UNREAD_NOTE = 'A note arrived while the command was running; this worker reads no notes during a run.';
// Dalan also writes notes of its own to a job; those are not from the sender.
const newNote = (notes, given) => !!notes?.some(note => !note.id.startsWith('note_bridge_') && !given.has(note.id));
const firstLine = text => String(text).split('\n').find(line => line.trim())?.trim() ?? '';
// The lines in which a test program counts its results, as pytest, Jest, Vitest and Cargo write them: "803 passed, 5 warnings in 2.81s".
const TEST_COUNT = /^[=\s]*((?:(?:Test Suites|Test Files|Tests|Errors|test result: \w+\.):?\s+)?(?:\d[\d,]* (?:passed|failed|skipped|errors?|warnings?|total|todo|xfailed|xpassed|deselected|ignored|measured|filtered out)\b[ ,;|]*)+(?:\(\d+\)|(?:;? ?finished)? ?in [\d.]+ ?m?s(?: \([\d:]+\))?)?)[=\s]*$/;
const FAILED = /[1-9][\d,]* (?:failed|errors?)\b/;
// Jest and Vitest count files, tests and errors in lines of their own, one below the other, and a file can fail before its tests
// run. So the last such lines that stand together are read as one, and one with a failure stands for all.
export const testLine = text => {
  const rows = stripVTControlCharacters(String(text)).split('\n').map((line, at) => ({ at, line: line.length < 300 ? TEST_COUNT.exec(line)?.[1].trim() : null }))
    // A lone "5 errors" can come from any program; a test program also gives a second number, the time, or a heading.
    .filter(({ line }) => line && /\d (?:passed|failed|errors?)\b/.test(line) && (line.match(/\d[\d.,:]*/g).length > 1 || /^Errors\s/.test(line)));
  const heading = row => /^[A-Z][A-Za-z ]*?(?=:?\s+\d)/.exec(row.line)?.[0], last = [];
  for (let i = rows.length - 1, seen = new Set(); i >= 0; i--) {
    const name = heading(rows[i]);
    if (last.length && (!name || seen.has(name) || rows[i].at < rows[i + 1].at - 1)) break;
    last.unshift(rows[i].line); seen.add(name);
  }
  return last.find(line => FAILED.test(line)) ?? last.filter(line => !/^Test (?:Suites|Files)/.test(line)).at(-1) ?? last.at(-1) ?? null;
};
// What the window says about tests. It is the worker's word. The two outputs of a command do not say which came last, so a
// failure is what the window shows, wherever it stands.
export function testWords(output, errors) {
  const both = [output, errors], tests = both.map(text => parseTestSummary(text).test_count), lines = both.map(testLine);
  if (tests.some(test => test?.fail)) return 'the worker says: tests failed';
  const failed = lines.find(line => line && FAILED.test(line)), line = failed ?? lines.find(Boolean);
  if (!failed && tests.some(test => test?.pass)) return 'the worker says: tests passed';
  return line ? `the worker's test run says: ${terminalSafeLine(line)}` : 'tests not reported by the agent';
}
const short = text => text.length <= 60 ? text : `${text.slice(0, 60).replace(/\s+\S*$/, '')}…`;
const span = ms => ms < 120_000 ? `${Math.round(ms / 1000)} seconds` : `${Math.round(ms / 60_000)} minutes`;
const cutNote = bytes => `\n\n[The middle was cut here: ${bytes} bytes.]\n\n`;

// What an agent prints when its allowance is used up, in the words of their own code and docs: Claude Code
// (code.claude.com/docs/en/errors), Codex (openai/codex, codex-rs/protocol/src/error.rs) and OpenCode (anomalyco/opencode,
// packages/core/src/session/to-session-error.ts). Each one is the whole text: a sentence about a limit is not one of these.
const LIMIT_MESSAGES = [
  /^You(?:'ve)? hit your (?:(?:session|weekly|Opus|Sonnet|usage|individual usage|(?:(?:org|channel)'s )?monthly spend|individual spend) )?limit(?: · .+|\.)?$/,
  /^You've hit your team's shared budget(?: · .+)?$/,
  /^Credit balance is too low\.?$/,
  /^You've hit your usage limit(?: for [^.]{1,60})?\. ?(?:(?:Upgrade to |To get more access now, send a request to your admin|Visit https:\/\/chatgpt\.com\/|Switch to another model now|Try again (?:at|later)).*)?$/,
  /^You hit your spend cap set (?:in|by the owner of) your workspace\. .+ your spend cap to continue\.$/,
  /^Your workspace is out of credits\. (?:Add credits|Ask your workspace owner to refill in order) to continue\.$/,
  /^Free usage limit reached\. Connect a provider or .+$/,
  /^OpenCode Go (?:\S+ )?usage limit reached\. Switch to a free model, or .+$/,
  /^Workspace usage limit reached\. Model use is paused until the limit resets\.$/,
  /^You've reached the spend limit for this model\. Switch models to keep going\.$/,
  /^ChatGPT usage limit reached\. Check ChatGPT Settings → Usage for details\.$/,
  /^You've reached the usage limit your ChatGPT workspace admin set for you\. .+$/,
];
// 'only' when `text` is one of these messages and nothing else. 'maybe' when it is as short and says something like it: it can
// still be the answer to a question about limits. Otherwise null.
export function limitMessage(text) {
  if (text.length > 400 || text.includes('\n')) return null;
  const line = text.replaceAll('’', "'").replace(/^(?:API )?error: /i, '');
  if (LIMIT_MESSAGES.some(message => message.test(line))) return 'only';
  return /\b(?:hit|reached|exceeded|used up|exhausted|out of)\b.{0,60}\b(?:limit|quota|allowance|credits)\b|\b(?:limit|quota|allowance|credits)\b.{0,30}\b(?:reached|exceeded|used up|exhausted)\b/i.test(line) ? 'maybe' : null;
}
const MAYBE_LIMIT = 'This looks like a usage-limit message from the agent and not like an answer. If it is one, send the job again when the limit resets.';

// The start and the end of what the command says, in whole lines where there are lines.
const capture = () => {
  let head = Buffer.alloc(0), end = Buffer.alloc(0), total = 0;
  const printable = bytes => stripVTControlCharacters(bytes.toString('utf8')).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
  return {
    size: () => total,
    add: chunk => {
      total += chunk.length;
      const room = Math.max(0, SAID_BYTES - head.length);
      if (room) head = Buffer.concat([head, chunk.subarray(0, room)]);
      end = Buffer.concat([end, chunk.subarray(room)]);
      if (end.length > SAID_BYTES) end = end.subarray(end.length - SAID_BYTES);
    },
    text: () => {
      if (total === head.length + end.length) return printable(Buffer.concat([head, end])).trim();
      // A line that the cut goes through is left out: a secret that is cut in two would not be seen as one.
      const first = head.subarray(0, head.lastIndexOf(10) + 1 || head.length), last = end.subarray(end.indexOf(10) + 1);
      return `${printable(first)}${cutNote(total - first.length - last.length)}${printable(last)}`.trim();
    },
  };
};
// At most `limit` bytes of `text`: its start and its end, and what was cut between them is said.
export function middleCut(text, limit = RESULT_BYTES) {
  const bytes = Buffer.from(text);
  if (bytes.length <= limit) return text;
  const half = Math.floor((limit - 100) / 2);
  let a = half, b = bytes.length - half;
  while ((bytes[a] & 0xc0) === 0x80) a--;
  while ((bytes[b] & 0xc0) === 0x80) b++;
  return `${bytes.subarray(0, a)}${cutNote(b - a)}${bytes.subarray(b)}`;
}

export async function runWorker(options, deps = {}) {
  // Without it Dalan cannot tell which programs are your project's, and keep them from the command.
  if (STARTED_IN === null) throw new Error('The folder you are in was deleted. Go to another folder and run the command again.');
  const { name, command, quiet, showOutput, allowAgentSettings, unconfined, max, maxMs } = options;
  const env = deps.env ?? process.env, out = deps.out ?? process.stdout, stop = deps.stop ?? new AbortController().signal, force = deps.force ?? new AbortController().signal;
  const err = deps.err ?? process.stderr;
  const quick = Number(readFixtureEnv('DALAN_TEST_WORKER_RUN_MS', env)) || 0;
  const timing = { ...TIMING, ...(quick ? { pollMs: quick, tickMs: quick, beatMs: quick * 2, retryMs: quick, waitMs: quick * 20, fastMs: quick * 30, hintMs: quick * 100, silentMs: quick * 10, settleMs: quick * 5 } : {}), ...deps.timing };
  // The command's own output is captured, and reaches the terminal as it comes only with --show-output. A line of the
  // runner's starts on a new line, or takes the place of the "still running" line.
  let midLine = false, running_line = '';
  const pass = (stream, chunk) => { if (showOutput) { stream.write(chunk); midLine = chunk.at(-1) !== 10; } };
  const say = line => { out.write(`${running_line ? '\r\x1b[K' : midLine ? '\n' : ''}${line}\n`); midLine = false; running_line = ''; };
  const clock = (at = Date.now()) => new Date(at).toTimeString().slice(0, 5);
  const report = line => say(`${clock()}  ${line}`);
  const pause = ms => delay(ms, undefined, { signal: stop }).catch(() => {});

  const home = env.DALAN_HOME ? path.resolve(env.DALAN_HOME) : os.homedir();
  const configDir = defaultPath(home, '.config/dot-bridge'), root = defaultPath(home, '.local/share/dot-bridge');
  const workersFile = readEnv('DALAN_WORKERS_FILE', env) || path.join(configDir, 'workers.json');
  const dalan = `${env.DALAN_HOME ? `DALAN_HOME=${shellWord(home)} ` : ''}${deps.cli ?? 'dalan'}`;
  // Without repository tools Dalan takes no change back from this worker. Read each time: they can be turned on meanwhile.
  const toolsOff = () => {
    let service = {};
    try { service = JSON.parse(fs.readFileSync(path.join(configDir, 'service-install.json'), 'utf8')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const profile = loadOwnerWorkers(workersFile);
    // As the bridge decides it: on a legacy profile no worker has a setting of its own.
    return service.enable_workspace === false || !profile.legacy && profile.workers.get(name)?.workspaceAllowed !== true;
  };
  const turnOn = `Turn them on: ${dalan} service workspace on`;
  let workers, address, pathSecret;
  try {
    workers = loadOwnerWorkers(workersFile).workers;
    pathSecret = /^BRIDGE_PATH_SECRET=(.+)$/m.exec(fs.readFileSync(path.join(configDir, 'env'), 'utf8'))?.[1];
    address = new URL(`/${pathSecret}/mcp`, JSON.parse(fs.readFileSync(path.join(configDir, 'as.json'), 'utf8')).public_url).href;
    registerSecret(pathSecret);
    registerSecret(fs.readFileSync(path.join(configDir, 'operator.key'), 'utf8').trim());
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    if (hasInstallation(home)) throw new Error(`Dalan has setup files in ${home}, but the worker runner cannot find everything it needs. Check the service: ${dalan} service status\nThen follow its guidance and run this again.`);
    throw new Error(`Dalan is not set up in ${home} yet. For a trial, run "${deps.cli ?? 'dalan'} try --local" in another terminal first, and wait until it shows the line that starts a worker. To set up a service that stays: ${serviceInstallCommand(dalan)} --worker ${name}`);
  }
  if (!workers.has(name)) throw new Error(`There is no worker named "${name}". Add it: ${dalan} worker add ${name}`);
  // Dalan's side reads the Dalan home, like every `dalan` command. Your command and your git get your own HOME back.
  const yours = env.DALAN_CALLER_HOME ? { ...env, HOME: env.DALAN_CALLER_HOME } : env;
  const policy = sensitivePolicyPaths();
  if (policy.error) throw new Error(`Dalan cannot read which files to withhold, so it takes no job: ${policy.error}`);
  // Found once, here, and started by its full path: the command's own PATH can be shorter than yours.
  const program = findProgram(command[0], env.PATH);
  if (!program) throw new Error(command[0].includes('/') ? `Cannot find the program "${command[0]}", or it may not be run. Look at it: ls -l ${shellWord(command[0])}`
    : `Cannot find the program "${command[0]}". Look for it in this terminal: command -v ${shellWord(command[0])}\nIf that prints a path, put this path after "--". If it prints nothing, the program is not installed or has another name.`);

  const mine = path.join(root, 'worker-run', name), jobs = path.join(mine, 'jobs');
  fs.mkdirSync(jobs, { recursive: true, mode: 0o700 });
  let unlock;
  try { unlock = acquirePrivateLock(path.join(mine, 'lock.sqlite'), 'busy', { waitMs: 1000 }); }
  catch (error) { throw error.message === 'busy' ? new Error(`A runner for "${name}" is already running. One runs for each worker.`) : error; }

  const stateFile = path.join(mine, 'job.json'), signInFile = path.join(mine, 'sign-in.json');
  const read = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } };
  let state = read(stateFile), signIn = read(signInFile), session = null;
  const save = change => { state = { ...state, ...change }; writeAtomic(stateFile, `${JSON.stringify(state)}\n`); };
  const forget = () => { state = null; fs.rmSync(stateFile, { force: true }); };
  const userHome = yours.HOME || os.homedir();
  // A folder that a shut-in agent wrote in is read inside the same protection. A reading that runs at Ctrl-C has a few seconds to end; one
  // that starts later, for what is left, ends at the second Ctrl-C.
  const confinedly = async (call, args, folder) => {
    const over = new AbortController(), end = () => over.abort(), soon = () => { timer = setTimeout(end, timing.stopMs); };
    let timer;
    force.addEventListener('abort', end); if (!stop.aborted) stop.addEventListener('abort', soon);
    if (force.aborted) end();
    try { return await readConfined(call, args, { folder, mine, env: commandEnv(yours), userHome, signal: over.signal }); }
    finally { clearTimeout(timer); force.removeEventListener('abort', end); stop.removeEventListener('abort', soon); }
  };
  const { again, ask, inspect, note, settle, unread } = folderKeeper({ mine, env: yours, report, confinedly });
  // In a trial, when the agent met its limit: another one that this computer has. Only its command is shown, because it would
  // use the person's own plan; running it is their yes. `free`: the limit was that of OpenCode's free models.
  const offerAnother = free => {
    if (!trial) return;
    if (free) say(FREE_LIMIT_SHARED);
    const other = AGENTS.find(agent => agent.program !== path.basename(program) && findProgram(agent.program, env.PATH));
    if (other) say(`${other.name} is on this computer too. ${other.instead} ${agentMay(true)} To start it:\n  ${dalan} worker run ${name} -- ${other.run}${other.older ? `\n  With ${other.older.name}: ${dalan} worker run ${name} -- ${other.older.run}` : ''}`);
  };
  // Stops what is left of a command, or ends the runner: a job is not given back while its command may still run.
  const stopped = async (record, how) => {
    const end = await endCommand(record, { graceMs: timing.graceMs, ...how });
    if (end.ended) return;
    throw Object.assign(new Error(`Could not prove that the command has stopped${end.pids.length ? ` (process ${end.pids.join(', ')})` : ''}: ${end.why}. Its job is not handed back and no other job is taken. Stop it, then start the runner again; if you know it has stopped and this message stays, delete ${stateFile} first.`), { fatal: true });
  };

  // In a trial the agent is shut in its job's folder. Where that cannot be done, a person decides before anything runs.
  const trial = fs.existsSync(path.join(home, '.dalan-trial')), agent = path.basename(command[0]);
  let shutIn = trial && !unconfined;
  // The agent's own pass must last for a usual job, or for the longest time that you allow one.
  const passNow = () => agentSignIn(program, yours, userHome, { needsMs: Math.min(maxMs, 15 * 60_000) });
  const noPass = ({ ends }) => `Dalan found no sign-in of Claude Code that ends by itself ${ends ? 'and lasts long enough for a job' : 'on this computer'}, and it gives the agent no lasting key.${ends > Date.now() ? ` The one here ends at ${clock(ends)}.` : ''} To repair: start "claude" by itself${ends > Date.now() ? ' after that' : ''}, sign in if it asks, send it one message, and run the same line again.`;
  const decideShutIn = async () => {
    const refusal = shutIn && confinementRefusal(program, { dir: mine, env: commandEnv(yours), userHome }), agentPass = shutIn && !refusal && passNow();
    if (refusal || agentPass?.missing) {
      say(refusal ? `Dalan cannot keep ${agent} in its job's folder on this computer, so it could read and change all your files.\nWhy: ${refusal}\n` : `${noPass(agentPass)}\n`);
      const answer = await (deps.ask ?? askHere)(`Let ${agent} work without ${refusal ? 'that protection' : 'being kept in its job\'s folder'}? ${refusal ? '' : 'It can then read and change all your files. '}[y/N] `);
      if (answer.trim().toLowerCase() !== 'y') throw new Error(`Nothing was started. Repair what is named above and run the same line again, or answer y. Where nobody can answer, "--unconfined" before the two dashes says the same as y.`);
      shutIn = false;
    }
    if (!trial) return;
    say(shutIn ? `${agent} is kept in its job's folder: it cannot change your other files or read your home folder. It can use the network, and servers on this computer.`
      : `${agent} runs with your own rights: it can read and change all your files.`);
  };
  const dropAgentHome = () => {
    if (!state?.agent_home) return;
    try { removeAgentFolder(state.agent_home); } catch (error) { report(`Could not remove ${state.agent_home}: ${error.code ?? error.message}`); }
    save({ agent_home: undefined });
  };

  const operator = () => fs.readFileSync(path.join(configDir, 'operator.key'), 'utf8').trim();
  const owner = async (route, method, body, headers) => {
    try { return await adminRequest(adminSocketPath(root), route, { method, payload: body, headers }); }
    catch (error) {
      if (error.kind === 'transport') throw new Error(trial
        ? `Dalan is not running. Start the trial in another terminal: ${tryCommand(deps.cli ?? 'dalan', home, env.DALAN_CALLER_HOME ?? os.homedir())} --local\nThen run this again.`
        : `Dalan is not running. See why, and how to start it: ${dalan} service status\nThen run this again.`);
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
  // sign-in needs. A window already open for this worker is used as it is, and this program neither extends nor closes it.
  // `dalan try` holds one and asks in its own terminal. With any other, the same typed confirmation is asked for here.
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
    // A trial says in its own terminal how long the sign-in lasts.
    const lasts = request?.approval?.sign_in_seconds;
    const covers = [
      `\nYou are letting this program work as "${name}":`,
      `  It takes the jobs sent to "${name}", also those already waiting, and reports on them.`,
      facts?.repos.length ? `  Repositories these jobs may use: ${facts.repos.join(', ')}` : `  No repository is allowed yet. To allow one: ${dalan} worker allow ${name} OWNER/REPO`,
      ...(facts?.replaces_connection ? [`  The sign-in that "${name}" has now ends. Whatever used it can no longer take its jobs.`] : []),
      `  "${command.join(' ')}" then runs on this computer ${shutIn ? 'and is kept in the folder of its job.' : 'with your own rights, without a sandbox.'}`,
      '  The text of a job can come from outside, for example from a GitHub issue that your agent read.',
      ...(lasts && !trial ? signInEnding(name, lasts, dalan).map(line => `  ${line}`) : []),
    ];
    const approve = ['approve', pairing.code, '--worker', name, '--confirm-redirect', DEMO_REDIRECT, '--replace'];
    if (!open || !trial && humanSeam.interactive()) await connect(approve, { ...humanSeam, show: () => say([...covers, `  Check number (digest): ${request?.plan_digest_short}\n`].join('\n')) });
    else {
      const line = `${dalan} ${['connect', ...approve].map(shellWord).join(' ')}`;
      const until = `Waiting until ${clock(Date.now() + waitMs)}.`;
      if (!trial) say([...covers, '', 'A sign-in window for this worker is open already, and nobody can type here. Approve this program in a terminal:', `  ${line}`, until].join('\n'));
      else {
        // The code of this program's own request, as Dalan answered it: what the person compares with the other terminal.
        say([...covers, '', `Code ${pairing.code}. Answer y in the terminal where "dalan try" runs, if it shows this code.`, until].join('\n'));
        hint = setTimeout(() => say(`No answer yet. If "dalan try" does not ask, approve in another terminal:\n  ${line}`), timing.hintMs);
      }
    }
    let tokens;
    try { tokens = await pairing.tokens(); }
    catch (error) {
      if (stop.aborted) throw error;
      // The service itself is gone: waiting was not the problem, and the same line alone cannot help.
      if (/fetch failed|ECONNREFUSED|ECONNRESET/.test(error.message)) throw new Error(`Dalan stopped before the sign-in was approved. Start ${trial ? 'the trial' : 'Dalan'} again, then run the same line here again. (${error.message})`);
      throw new Error(`Nobody approved the sign-in in time, so this program has no access to your jobs. Run the same line again to sign in. (${error.message})`);
    } finally { clearTimeout(hint); }
    keep(tokens, { client_id: pairing.clientId, token_endpoint: pairing.tokenEndpoint, resource: pairing.resource });
  };

  const token = async () => { if (Date.now() >= signIn.expires_at - 60_000) await renew(); return signIn.access_token; };
  // One call to the worker address. An access token that is refused is renewed once, and a session that Dalan no longer
  // knows is opened again once. After that, a 4xx is Dalan's no: the same request would get it for ever.
  const call = async (tool, args) => {
    for (let renewed = false, reopened = false; ;) {
      try {
        session ??= await openSession(address, token, { timeoutMs: 120_000, clientInfo: { name: 'dalan-worker-run', version: '1' } });
        return await session(tool, args);
      } catch (error) {
        if (!error.refused) session = null; // a restarted service does not know the old session
        if (error.status === 401 && !renewed) { renewed = true; await renew(); continue; }
        if (error.status === 404 && !reopened) { reopened = true; continue; }
        if (error.status >= 400 && error.status < 500 && error.status !== 408 && error.status !== 429) error.refused = true;
        throw error;
      }
    }
  };
  // Says, after a while and then less often, what the runner waits for.
  const waitingFor = what => {
    const began = Date.now();
    let next = timing.waitMs;
    return error => {
      if (Date.now() - began < next) return;
      next = Date.now() - began + timing.waitMs * 5;
      report(`Still waiting after ${span(Date.now() - began)} for Dalan to answer "${what}". The last try: ${firstLine(error.message)}`);
    };
  };
  // For calls that are safe to send again with the same arguments: a repeat gets the first answer (docs/pull-workers.md).
  const answered = async (tool, args) => {
    const waits = waitingFor(tool);
    for (let tries = 1; ; tries++) {
      try {
        const reply = await call(tool, args);
        if (tries > 1) report('Dalan answers again.');
        return reply;
      } catch (error) {
        if (error.refused || error.fatal || stop.aborted && tries >= 3) throw error;
        if (tries === 1) report(`Dalan does not answer. Trying again.${trial ? ' If you closed the trial, press Ctrl-C here, start the trial again and then this line.' : ''}`);
        waits(error);
        await delay(timing.retryMs);
      }
    }
  };

  const ids = job => ({ request_id: job.request_id, claim_id: job.claim_id });
  const handBack = async (job, note, endContext = { end_kind: 'handed_back', detail: 'run_ending' }, send = answered) => {
    try { await send('release', { ...ids(job), epoch: job.epoch, note, end_context: endContext }); return true; }
    catch (error) { if (!error.refused) throw error; return false; }
  };
  // The sign-in that took the job can have ended with the trial or with the computer, and Dalan takes a job back only from the
  // sign-in that took it. This program has proved that the command stopped, so it gives the job back with the owner's key:
  // 'queued', 'held' when the job may have acted outside Dalan (the end of the command does not undo that), or null when the
  // job has passed to another worker or has ended.
  const giveBackAsOwner = async job => {
    try {
      const { status } = await owner('/abandon', 'POST', { id: job.request_id, reason: 'The runner was cut off, and its command is proved stopped.', stopped: { claim_id: job.claim_id, epoch: job.epoch } },
        { 'x-operator-key': operator() });
      return status === 'queued' ? 'queued' : 'held';
    } catch (error) {
      if (!(error.http_status >= 400 && error.http_status < 500)) throw error;
      return /stop_unproved/.test(error.message) ? 'held' : null;
    }
  };
  // Stopping must not wait on repeated sign-in or request retries. Use the
  // existing sign-in and a short cancellable session for each unused grant.
  const releaseOnExit = async (tool,args) => {
    const signal=AbortSignal.any([AbortSignal.timeout(timing.stopMs),force]);
    const ending=await openSession(address, signIn.access_token, {signal,clientInfo:{name:'dalan-worker-run',version:'1'}});
    return ending(tool,args);
  };
  const jobStatus = async job => {
    try {
      const now = await call('get', { request_id: job.request_id });
      if (job.given && newNote(now.owner_notes, job.given)) job.unread = true;
      if (now.status === 'claimed' && now.cancellation_requested !== true && now.holds_your_slot !== false) return null;
      // 'cancelled' means here that the sender cancelled, which removes the folder. Any other stop keeps it, also when in doubt.
      return now.status === 'cancelled' && now.cancelled_by_sender !== true ? 'stopped' : now.status;
    } catch (error) {
      if (error.fatal) throw error;
      // A job that passed to another worker is no longer shown to this one. A read that fails once must stop nothing, so
      // the claim is asked too: Dalan takes its note only from the worker that has the job.
      if (!error.refused || !job.claim_id) return null;
      return call('progress', { ...ids(job), note: 'The runner asks whether this job is still its own.' })
        .then(() => null, refusal => { if (refusal.fatal) throw refusal; return refusal.refused ? 'gone' : null; });
    }
  };
  // The job is no longer this runner's (cancelled, stopped, or given to another worker), so there is nothing to hand back.
  const over = (status, stoppedNow) => report(`${status === 'cancelled' ? 'cancelled by the sender' : status === 'stopped' ? 'Dalan stopped this job' : 'Dalan took this job back'}; ${stoppedNow ? 'the command is stopped' : 'nothing is sent'}`);
  // Said on the job before it is given back, so that its sender can find what stays on this computer.
  const tellSender = async (job, record) => {
    if (!record.folder || !record.start) return;
    const left = await inspect(record, null);
    if (!anything(left)) return;
    await call('progress', { ...ids(job), note: `Work that was not sent is kept in ${record.folder} on the worker's computer: ${some(left)}`.slice(0, 1000) })
      .catch(error => { if (error.fatal) throw error; });
  };
  // The work cannot be delivered, and the command is not at fault: running it again at once would end the same way.
  const giveUp = async (job, note) => {
    await tellSender(job, state);
    await handBack(job, note);
    say(`The job is back in the queue, and no job is taken until you start the runner again. It takes this job again then. To drop the job instead: ${dalan} cancel ${job.request_id}`);
    halt = true;
  };
  // A patch is not safe to send twice, so after a lost answer the workspace says whether it arrived.
  const sendPatch = async (job, patch) => {
    for (const piece of patchPieces(patch)) {
      const before = (await answered('workspace_result', ids(job))).diff_sha256;
      const waits = waitingFor('apply_patch');
      for (;;) {
        let reply;
        try { reply = await call('apply_patch', { ...ids(job), patch: piece }); }
        catch (error) {
          if (error.refused || error.fatal || stop.aborted) throw error;
          waits(error);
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
  const withUnreadNote = sent => sent.result.includes(UNREAD_NOTE) ? sent : { ...sent, result: middleCut(`${sent.result}\n\n${UNREAD_NOTE}`) };
  // Dalan can answer that it has not stored a report yet: a reminder that it gives once per job, or a note that just
  // arrived. Reading the job and sending the report again stores it.
  const deliver = async () => {
    for (let tries = 1; ; tries++) {
      const reply = await answered('finish', state.finish);
      if (!reply.deferred) {
        // Dalan may hand the next job over with the answer, and names it again when the first answer was lost.
        for (const next of [...(reply.next_jobs ?? (reply.next_job?.claim_id ? [reply.next_job] : [])), ...(reply.handoff_replays ?? [])]) granted.push({ request_id: next.request_id, claim_id: next.claim_id, epoch: next.epoch });
        return reply;
      }
      if (tries === 5) throw Object.assign(new Error('it did not store it'), { refused: true });
      if (reply.owner_notes) save({ finish: withUnreadNote(state.finish) });
      await answered('get', { request_id: state.finish.request_id });
    }
  };
  // The exact report is saved before it is sent, so a run that is cut off here sends the same one again.
  const finish = (job, args) => { save({ finish: { ...ids(job), ...args, result: middleCut(args.result) } }); return deliver(); };
  const blocked = (code, why, output = '') => ({ outcome: 'blocked', summary: `reason: ${code}, ${why}`.slice(0, 4000), result: `${why}${output ? `\n\n${output}` : ''}` });
  // The command ran and did not deliver. A program cannot tell whether another try would go better (a used-up allowance
  // looks like any other error), so the sender decides: `needs_decision` says that, and it is never a reason for Dalan
  // to give the job to another worker by itself.
  const lastLines = (output, errors) => [output, errors].flatMap(text => text.split('\n').filter(line => line.trim()).slice(-3)).map(line => terminalSafeLine(line).slice(0, 300));
  const indented = lines => lines.map(line => `  ${line}`).join('\n');
  const undone = (what, output, errors) => {
    const last = lastLines(output, errors);
    return blocked('needs_decision', `the command of worker "${name}" ${what}. Sending the job again, to ${name} or to another allowed worker, is your choice.${last.length ? `\nIts last lines:\n${last.join('\n')}` : ''}`,
      [output, errors].filter(Boolean).join('\n\n'));
  };

  // One job from the claim to the hand-back.
  const work = async job => {
    const { assignment } = job, input = repositoryOf(assignment), started = Date.now();
    report(`${short(terminalSafeLine(jobTitle(assignment.brief)))}${input ? ` (${input.github_repo})` : ''}  started`);
    const text = jobText(assignment, job.owner_notes), bytes = Buffer.byteLength(text), limit = deps.argumentBytes ?? ARGUMENT_BYTES;
    if (text.endsWith(NUL_REMOVED)) report('NUL characters were removed from the text of this job.');
    if (bytes > limit) {
      const why = `I can't: the job's text is ${bytes} bytes and a program takes at most ${limit} in one argument`;
      if (declined.has(job.request_id)) await finish(job, blocked('needs_decision', why));
      else { declined.add(job.request_id); await handBack(job, why, { end_kind: 'tool_unavailable', detail: 'unspecified' }); }
      report(why);
      return;
    }
    const agentPass = shutIn ? passNow() : null;
    if (agentPass?.missing) {
      await handBack(job, 'The agent\'s sign-in on the worker\'s computer has ended.', { end_kind: 'handed_back', detail: 'no_worker_started' });
      report(`The job is back in the queue. ${noPass(agentPass)}`);
      halt = true;
      return;
    }
    const stopping = async () => {
      await tellSender(job, state);
      report(await handBack(job, 'The runner was stopped.') ? 'stopped; the job is back in the queue' : 'stopped');
    };
    const secrets = () => [signIn.access_token, signIn.refresh_token, operator(), pathSecret];
    const folder = path.join(jobs, `${job.request_id.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64)}-${randomBytes(4).toString('hex')}`);
    note(folder, shutIn);
    save({ folder });
    // What Dalan has of the folder, until a report is stored: nothing. So whatever goes wrong, work stays.
    let fate = {}, refusedForTools = false;
    try {
      let start, cause, given, exit = null, output = '', errors = '', elapsed = 0, running;
      try {
        refusedForTools = changesCode(assignment) && toolsOff();
        // The sender reads this: no path of yours, so no DALAN_HOME. Your terminal gets the line with it.
        if (refusedForTools) throw fault('needs_decision', `repository tools are off for "${name}", so Dalan could not take a change back. The command was not started. Turn them on: dalan service workspace on`);
        start = await prepareFolder(assignment, folder, commandEnv(yours, secrets()), { allowAgentSettings });
      }
      catch (error) {
        // With the tools off nothing ran and nobody decided anything, so the code says that this worker cannot do the
        // job: another allowed one may. It names no failure of the runner, which the sender would be told to look into.
        cause = blocked(refusedForTools ? 'tests_not_runnable' : error.blocked ?? 'needs_decision', error.blocked || refusedForTools ? error.message : `the folder could not be prepared: ${firstLine(error.stderr || error.message)}`);
      }
      if (stop.aborted) { await stopping(); return; }
      const stdout = capture(), stderr = capture();
      if (!cause) {
        save({ start });
        const cwd = path.join(folder, 'work');
        let box = { argv: [program, ...command.slice(1), text], env: commandEnv(yours, secrets(), cwd), filter: null };
        try {
          if (shutIn) {
            save({ agent_home: makeAgentHome(folder) });
            box = confined(box.argv, { cwd, home: state.agent_home, env: box.env, userHome, named: command.slice(1), signIn: agentPass.env });
          }
          given = { ...box.env, ...signsEnv([program]) };
          running = startCommand(box.argv, { cwd, env: given, files: box.filter === null ? [] : [box.filter], marker: randomUUID(), note: command_ => save({ command: command_ }) });
        }
        catch (error) {
          // Nothing was started, so nothing is left to look for.
          save({ command: undefined });
          dropAgentHome();
          cause = blocked('needs_decision', `the command could not be started (${error.code ?? firstLine(error.message)})`);
        }
        finally { if (box.filter !== null) fs.closeSync(box.filter); }
      }
      if (running) {
        const { child, record } = running, active = workTime();
        // Some agents say nothing and do not end once their limit is used up (see worker-signs.mjs).
        let heard = active.read(), limitAt = null;
        const log = logReader([program]);
        const silence = () => active.read() - heard >= timing.silentMs ? span(active.read() - heard) : '';
        child.stdout.on('data', chunk => { heard = active.read(); stdout.add(chunk); pass(out, chunk); });
        child.stderr.on('data', chunk => {
          const rest = log.take(chunk);
          if (rest.length) { heard = active.read(); stderr.add(rest); pass(err, rest); }
        });
        // Whether anything shows that the agent works. The dearer looks come last, and only while nothing has shown it.
        // Agents start their helpers in the first seconds; a process that is new after half of the time is a tool at work.
        const place = path.join(folder, 'work'), since = Date.now(), processes = () => whatIsLeft(record, { own: true }).pids ?? [];
        let first = null;
        const busy = () => processes().some(pid => !first.has(pid)) || filesChanged(place, since);
        const worked = () => saidSomething([program], stdout.text(), stderr.text()) || log.worked || transcriptWorked([program], place, given) || busy();
        // Known for certain: its log says so; or all that it has said is a known message, and it neither runs a tool nor has changed
        // a file, because such words can also be quoted from the job. A moment more, in case it goes on or ends.
        const onlyLimit = () => first && stdout.size() + stderr.size() <= 2000
          && limitMessage([stdout.text(), stderr.text()].filter(Boolean).join('\n')) === 'only' && !busy();
        const metLimit = () => {
          if (!log.limit && !onlyLimit()) limitAt = null;
          else limitAt ??= active.read();
          return limitAt !== null && active.read() - limitAt >= timing.settleMs;
        };
        const ended = new AbortController();
        const closed = new Promise(resolve => child.once('close', resolve));
        child.once('error', error => { exit = { error: error.code ?? error.message }; ended.abort(); });
        child.once('exit', (code, signal) => { exit = { code, signal }; ended.abort(); });
        let why = null, heavy = null, stopsHeavy = null, beat = Date.now(), told = false, looked = false;
        job.given = new Set((job.owner_notes ?? []).map(note => note.id));
        // On a clock of its own: a computer that runs out of memory answers the loop below late.
        const memory = memoryWatch(processes, { env }), guard = setInterval(() => {
          if (heavy || exit || why || !(heavy = memory())) return;
          stopsHeavy = stopped(record, { own: true, graceMs: timing.stopMs }).catch(error => { stopsHeavy = null; report(firstLine(error.message)); });
          ended.abort();
        }, timing.tickMs);
        try {
          while (!exit && !why) {
            await delay(Math.min(timing.tickMs, Math.max(1, maxMs - active.read())), undefined, { signal: AbortSignal.any([stop, ended.signal]) }).catch(() => {});
            if (stop.aborted) why = 'stopped';
            else if (heavy) why = 'memory';
            else if (exit) break;
            else if (active.read() >= maxMs) why = 'time';
            else if (metLimit()) why = 'limit';
            else {
              // Only a terminal can rewrite a line; a log file gets nothing while the command runs.
              const quietFor = silence();
              const now = out.isTTY && !quiet && !showOutput ? `${clock()}  still running, ${span(active.read())}${quietFor ? `; nothing said for ${quietFor} (it may be thinking, or stuck)` : ''}` : '';
              if (now && now !== running_line) { out.write(`\r${now}\x1b[K`); running_line = now; }
              const status = await jobStatus(job);
              if (status) why = `over:${status}`;
              else if (!first && active.read() >= timing.silentMs / 2) first = new Set(processes());
              else if (first && !looked && active.read() >= timing.silentMs) {
                // This ends the sender's wait, so that the sender can decide. The job goes on. When Dalan does not answer, the next
                // look tries again: waiting for it here would hide the time limit and the end of the command.
                if (worked()) looked = true;
                else await call('progress', { ...ids(job), note: NO_WORK_YET }).then(() => {
                  looked = true;
                  report('No work of the command is visible yet. The sender is told, and the job goes on.');
                }, error => { if (error.fatal) throw error; looked = !!error.refused; });
              }
              else if (Date.now() - beat >= timing.beatMs || job.unread && !told) {
                told = !!job.unread;
                beat = Date.now();
                // A note that changes keeps the job's time limit moving.
                await call('progress', { ...ids(job), note: `The command is running (${Math.round(active.read() / 1000)} s).${job.unread ? ` ${UNREAD_NOTE}` : ''}${quietFor ? ` It has said nothing for ${quietFor}.` : ''}` }).catch(error => { if (error.fatal) throw error; });
              }
            }
          }
        } finally {
          elapsed = active.stop();
          clearInterval(guard);
          await stopsHeavy;
          if (heavy && !why) why = 'memory'; // the loop ended with the command, before it saw this
          // Also after an exit: whatever the command left running is stopped before its folder is read.
          await stopped(record, { own: true, graceMs: why === 'stopped' ? timing.stopMs : timing.graceMs, hurry: force });
        }
        dropAgentHome();
        const exited = Boolean(exit) && why !== 'stopped' && !why?.startsWith('over:');
        await Promise.race([closed, delay(2000, undefined, { ref: false })]);
        child.stdout.destroy(); child.stderr.destroy();
        stderr.add(log.end());
        output = redactOutput(stdout.text()); errors = redactOutput(stderr.text().slice(-4000));
        if (!why && !stop.aborted) { const status = await jobStatus(job); if (status) why = `over:${status}`; }
        if (why?.startsWith('over:')) { fate = { cancelled: why === 'over:cancelled' }; over(why.slice(5), !exited); return; }
        if (why === 'stopped') { await stopping(); return; }
        // Some agents end without an error when their allowance is used up. Their message is then all that they say.
        // Others end with an error, and the message is the last line that they say.
        const named = !why && !exit.error && exit.code > 0 ? [errors, output].map(text => lastLine([text])).find(line => limitMessage(line) === 'only') : undefined;
        const atLimit = why === 'limit' || Boolean(named) || !why && (log.limit && (exit.code !== 0 || !output) || !exit.error && exit.code === 0 && limitMessage(output || errors.trim()) === 'only');
        const freeLimit = atLimit && (log.limit ? log.free : isFreeLimit(named ?? (output || errors)));
        if (why === 'time') cause = undone(`was stopped at the time limit of ${max}`, output, errors);
        else if (why === 'memory') cause = undone(`was stopped by Dalan to protect this computer: ${heavy}`, output, errors);
        else if ((exit?.error || exit?.code !== 0 || atLimit) && elapsed < timing.fastMs) {
          // Not this job's fault, most likely: a used-up allowance, a missing sign-in. Only the command's own words could
          // tell which, so none is guessed. The job goes back, and no job is taken until a person starts the runner again.
          const said = log.limit ? LIMIT_IN_LOG : !atLimit && wasKilled(exit) ? KILLED : named || lastLine([errors, output]) || exit.error || exit.signal || `status ${exit.code}`;
          const what = atLimit && (log.limit || named) ? COMMAND_MET_LIMIT : atLimit ? COMMAND_AT_LIMIT : 'The command ended at once with an error';
          await tellSender(job, state);
          await handBack(job, `${what}.${COMMAND_SAID}${said}`, { end_kind: 'handed_back', detail: 'no_worker_started' });
          // With --quiet none of the command's words are shown, and with --show-output they have been shown.
          const repeat = !quiet && !showOutput;
          report(`${what}. The job is back in the queue, and no job is taken until you start the runner again.${!atLimit && wasKilled(exit) ? ` ${KILLED}` : repeat ? ' The command said:' : ''}`);
          const last = repeat && !(atLimit && log.limit) ? lastLines(output, errors) : [];
          if (repeat && (atLimit || !wasKilled(exit))) say(indented(last.length ? last : [said]));
          say(`The runner takes this job again when you start it. To drop the job instead: ${dalan} cancel ${job.request_id}`);
          if (atLimit) offerAnother(freeLimit);
          if (shutIn && !atLimit) say(`${agent} was kept in the job's folder, so it had none of your settings${agent === 'claude' ? '' : ' or sign-ins'}. If it needs them, put "--unconfined" before the two dashes: it can then read and change all your files.`);
          halt = true;
          return;
        }
        else if (atLimit) {
          cause = undone(`${log.limit || named ? 'met its usage limit' : 'printed only a usage-limit message'} after ${span(elapsed)}`, output, errors);
          // The next job would meet the same limit, whatever becomes of this one's report.
          halt = true;
          report(`${log.limit || named ? COMMAND_MET_LIMIT : COMMAND_AT_LIMIT}. No job is taken until you start the runner again.`);
          offerAnother(freeLimit);
        }
        else if (exit.error) cause = blocked('needs_decision', `the command could not be started (${exit.error})`);
        else if (exit.code !== 0) cause = undone(`stopped with an error (${exit.signal ?? `status ${exit.code}`}) after ${span(elapsed)}${wasKilled(exit) ? `. ${KILLED.slice(0, -1)}` : ''}`, output, errors);
      }
      let files = [], have = null, unsent = false, withheld = false, place = '';
      if (running && input && changesCode(assignment)) {
        try {
          const made = await ask('folderPatch', folder, start);
          files = made.files;
          if (made.patch) {
            const foreign = notFromThisRun(await answered('workspace_result', ids(job)), input.input_patch, start.known);
            if (foreign) {
              // Finished now, the job would hand out edits that this command never saw. The next claim starts from a clean copy.
              report(`Dalan's copy of this job already holds changes that this run did not make: ${foreign}. Nothing was sent.`);
              await giveUp(job, 'Dalan already held changes that this run did not make, so nothing was sent.');
              return;
            }
            await sendPatch(job, made.patch);
            const view = await answered('workspace_result', ids(job));
            const missing = view.diff_unavailable ?? (view.diff_omissions_total ? view.diff_omissions.map(entry => `${entry.path} (${entry.reason})`).join(', ') : null);
            if (missing) throw fault('patch_does_not_apply', `Dalan does not keep all of it: ${missing}`);
          }
          // Dalan keeps a change that its download refuses, so the sender does not have it.
          ({ withheld, place } = made);
          if (!withheld) have = made.tree;
        } catch (error) {
          if (error.fatal || stop.aborted && !error.refused || !(error.refused || error.blocked || error.code || error.stderr)) throw error;
          unsent = true;
          const why = firstLine(error.stderr || error.message);
          report(`The changes could not be sent back: ${why}`);
          cause = blocked('patch_does_not_apply', `the changes could not be sent back: ${why}. The folder with them is kept: ${folder}`, output);
        }
      }
      // What would stay in the folder once Dalan has this report.
      const left = running ? await inspect(state, have) : { kept: [], ignored: '' };
      const noChange = !cause && changesCode(assignment) && !files.length;
      if (noChange) {
        cause = anything(left)
          ? undone(`made no change that can be sent, but left work in ${folder}, which is kept: ${some(left)}`, output, errors)
          : undone('ended without changing any file', output, errors);
      }
      if (!cause && !files.length && !output) cause = undone('ended without saying anything', output, errors);
      let args = cause ?? { outcome: 'completed', summary: output.split('\n').filter(line => line.trim()).at(-1)?.slice(0, 500) ?? `${files.length} files changed`, result: output || `${files.length} files changed.` };
      // Ignored files of a job whose result is delivered stay only until a later such job (see `settle`).
      const passing = !withheld && !left.kept.length && !unsent && (!cause || files.length > 0) && !noChange;
      const note = withheld ? `${NOT_HANDED_OUT}${place && ` Look${place}.`} The work is still on the worker's computer.`
        : !anything(left) || noChange ? null
          : passing ? `Not sent, because the repository ignores them: ${left.ignored}. They are in ${folder} on the worker's computer until a later job leaves such files.`
            : `Not sent, and kept in ${folder} on the worker's computer: ${some(left)}`;
      const maybeLimit = !cause && !files.length && limitMessage(output) === 'maybe';
      if (maybeLimit) args = { ...args, result: `${args.result}\n\n${MAYBE_LIMIT}` };
      if (note) args = { ...args, result: `${middleCut(args.result, RESULT_BYTES - Buffer.byteLength(note) - 200)}\n\n${note}` };
      save({ sent: have, passing, withheld });
      let reply;
      fate = { unconfirmed: true, withheld };
      try { reply = await finish(job, job.unread ? withUnreadNote(args) : args); }
      catch (error) {
        if (!error.refused) throw error;
        fate = { withheld };
        const status = await jobStatus(job);
        if (status) { fate = { cancelled: status === 'cancelled' }; over(status, false); return; }
        // Taking the same job again would run the command again for a result that may be refused again.
        report(`Dalan would not take the result: ${error.message}`);
        await giveUp(job, 'The result could not be delivered.');
        return;
      }
      // A finish of a cancelled job does not say who cancelled it.
      if (reply.cancelled) { const status = await jobStatus(job) ?? 'stopped'; fate = { cancelled: status === 'cancelled' }; over(status, false); return; }
      fate = { have, delivered: passing, withheld };
      save({ confirmed: true });
      const tests = testWords(output, errors);
      if (cause) {
        const why = firstLine(cause.summary.replace(/^reason: \w+, /, ''));
        report(`blocked: ${refusedForTools ? why.replace('dalan service workspace on', () => `${dalan} service workspace on`) : terminalSafeLine(why)}`);
        const last = cause.summary.split('\nIts last lines:\n')[1];
        if (last && !quiet && !showOutput) say(indented(last.split('\n')));
        if (reply.moved) say('  Dalan gave the job to another worker.');
      }
      else {
        report(`done: ${files.length ? `${files.length} file${files.length === 1 ? '' : 's'} changed` : 'answer sent'}, ${tests}`);
        if (maybeLimit) say(`  ${MAYBE_LIMIT}`);
        // A command that succeeds can still warn there. It is for the person here, not part of the answer. Many agents
        // also write their name or progress there, which says nothing.
        const warning = lastLine([errors.split('\n').filter(line => /warn|error|fail|deprecat|limit|quota|expire/i.test(line) && !testLine(line)).join('\n')]);
        if (warning && !quiet && !showOutput) say(`  It also warned: ${warning}`);
      }
      if (files.length) say(`  ${files.slice(0, 5).map(terminalSafeLine).join(', ')}${files.length > 5 ? `, and ${files.length - 5} more` : ''}`);
      say(`  Full text: ${dalan} get ${job.request_id}`);
      // A job that was refused before the command started says nothing about the command.
      if (refusedForTools) return;
      if (cause && Date.now() - started < timing.fastMs && elapsed < timing.fastMs) {
        failures++;
        lastWords = lastLine([errors, output, cause.result]);
      } else failures = 0;
    } finally {
      await settle(state, fate);
    }
  };

  try {
    // A fault with a folder of an earlier job must not keep the runner from its jobs. The next start looks again.
    const lookAt = async (record, fate) => {
      try { await settle(record, fate); }
      catch (error) {
        let next = ' The next start looks at it again.';
        try { again(record, fate); } catch { next = ''; }
        report(`Dalan could not look at ${record.folder}: ${firstLine(error.message)}. The folder stays.${next}`);
      }
    };
    // First what an earlier run left: its command is stopped before anything else happens.
    const left = state, waiting = unread().filter(({ record }) => record.folder !== left?.folder);
    if (left?.command) await stopped(left.command);
    dropAgentHome();
    removeOldReadings(mine);
    await decideShutIn();
    if (!signIn || signIn.resource !== address) await doSignIn();
    // A sign-in that has ended is asked for again here. Any other trouble is met by the calls below.
    else await renew().catch(async error => { if (error.fatal) await doSignIn(); });
    if (left) {
      let sent = false, cancelled = false, ended = false;
      if (left.finish) {
        try {
          if ((await deliver()).cancelled) {
            ended = true;
            cancelled = await jobStatus(left) === 'cancelled';
            report(`${cancelled ? 'An earlier job was cancelled by the sender' : 'Dalan stopped an earlier job'}; its result is not sent.`);
          }
          else { sent = true; report('The result of an earlier job was sent.'); }
        } catch (error) { if (!error.refused) throw error; }
      }
      if (!sent && !ended && left.claim_id) {
        cancelled = await jobStatus(left) === 'cancelled';
        if (!cancelled) {
          await tellSender(left, left);
          const back = await handBack(left, 'An earlier run of the runner was cut off.') ? 'queued' : await giveBackAsOwner(left);
          report('An earlier run was cut off. ' + (back === 'queued' ? 'Its job is back in the queue.'
            : back === 'held' ? `It may have acted outside Dalan, so Dalan does not start its job again by itself. ${dalan} get ${left.request_id} says more.`
              : 'Its job has since passed to another worker or ended, so nothing is sent.'));
        }
      } else if (left.claim && !left.claim_id) {
        // The answer to taking a job was lost. Asking again gives the same job, never a second one.
        try { granted.push(await answered('claim', left.claim)); } catch (error) { if (!error.refused) throw error; }
      }
      await lookAt(left, { ...(sent || left.confirmed ? { have: left.sent, delivered: left.passing } : {}), cancelled, withheld: left.withheld });
      forget();
    }
    // Folders that an earlier run could not read for want of the protection: looked at once in each start.
    // It can take minutes, so it is said first.
    for (const { record, fate } of waiting) if (!stop.aborted) {
      say(`Looking at a folder that an earlier job left: ${record.folder}`);
      await lookAt(record, fate);
    }
    const cannotTest = testsNeedPermission(command, { shutIn });
    if (cannotTest) say(cannotTest);
    say(`Waiting for jobs for "${name}". Ctrl-C stops it.`);
    if (toolsOff()) say(`Repository tools are off for "${name}": it can answer, but not change code. ${turnOn}`);
    let told = '';
    const tell = line => { if (line !== told) report(line); told = line; };
    while (!stop.aborted) {
      let job = granted[0];
      // A job handed over with a finish reply comes without its text and the sender's notes.
      if (job && !job.assignment) {
        const got = await answered('get', { request_id: job.request_id });
        Object.assign(job, { assignment: got.assignment, owner_notes: got.owner_notes?.filter(note => !note.id.startsWith('note_bridge_')) });
      }
      if (!job) {
        const list = await answered('list_pending', {});
        const next = list.assignments.find(item => item.kind === 'assignment');
        if (!next || list.claims_accepted === false || list.free_lanes === 0) {
          if (next) tell(list.free_lanes === 0 ? `A job waits. Dalan still counts an earlier job against this worker; use ${dalan} jobs --json --status claimed and ${dalan} cancel ID to end it. If the list is empty, a cancelled job still holds the place; ${dalan} status says more.${trial ? ' To get a worker for this trial now, start a new trial with --home and a new folder.' : ''}` : 'A job waits, but Dalan is not handing out jobs now.');
          await pause(timing.pollMs);
          continue;
        }
        const claim = { request_id: next.request_id, claimant: runnerClaimant(name), acquisition_id: `run-${randomUUID()}` };
        // Saved before asking: a lost answer is asked again and never becomes a second job.
        forget(); save({ claim });
        try { job = await answered('claim', claim); }
        catch (error) {
          if (!error.refused) throw error;
          forget();
          tell(passingStop(error) ? 'A job waits. Dalan checks the clock first. It does this after the computer slept or restarted, and it can take about a minute. The runner then takes the job.' : `Dalan did not give out the waiting job: ${error.message}`);
          await pause(timing.pollMs);
          continue;
        }
      }
      if(granted[0]===job) {
        if(stop.aborted) break;
        granted.shift();
      }
      told = '';
      save({ claim_id: job.claim_id, request_id: job.request_id, epoch: job.epoch });
      await work(job);
      // A folder that is kept when the runner stops by itself stays on record, so the next start names it again, and
      // with it what Dalan has of it.
      const stays = (halt || failures >= 3) && state.folder && fs.existsSync(state.folder)
        ? { folder: state.folder, start: state.start, ...(state.confirmed ? { confirmed: true, sent: state.sent, passing: state.passing, withheld: state.withheld } : {}) } : null;
      forget();
      if (stays) save(stays);
      if (halt) return 1;
      if (failures >= 3) {
        const words = quiet || showOutput ? '' : ` The last words were:\n  ${lastWords}\n`;
        say(`Stopped: three jobs in a row failed within ${Math.round(timing.fastMs / 1000)} s, so no more are taken.${words || ' '}Check the command (a used-up quota can look like this), then start the runner again.`);
        return 1;
      }
    }
    return 0;
  } catch (error) {
    if (stop.aborted && !error.fatal) {
      if (state?.claim_id) report(`Stopped before Dalan took the result or the job back: Dalan still holds the job for "${name}". Start the runner again to settle it.`);
      return 0;
    }
    throw error;
  } finally {
    try {
      await Promise.all(granted.splice(0).map(async job=>{
        try {
          const returned=await handBack(job,'The runner stopped before this job started.',undefined,releaseOnExit);
          report(returned?`Unused work ${job.request_id} is back in the queue.`:`Unused work ${job.request_id} is no longer held by this runner; nothing to return.`);
        } catch {
          report(`Dalan did not confirm the return of unused work ${job.request_id}; it returns by itself when its time is up.`);
        }
      }));
    } finally { unlock(); }
  }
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
  try { process.exitCode = await runWorker(parseRunArgs(argv), { stop: stop.signal, force: force.signal, cli: cliCommand(process.argv[1]) }); }
  catch (error) { process.stderr.write(`dalan: ${error.message}\n`); process.exitCode = /\nusage: /.test(error.message) ? 2 : 1; }
  finally { for (const signal of signals) process.off(signal, onSignal); }
}
