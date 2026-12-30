// What Dalan can see of an agent while `dalan worker run` waits for it, for each program that it knows. Two questions only:
// has it met its usage limit for certain, and has any work been visible yet. Silence answers neither: a healthy model can take
// over a minute for one answer, and OpenCode prints an answer only when it is complete. So silence is told to the one who waits,
// and never ends a job.
//
//   program       limit                                          work
//   opencode 1    its log says so, while it waits without a word  output, its log (an answer of the model has arrived)
//   claude -p     prints it and ends                             its transcript for this folder (it prints nothing before the end)
//   codex exec    prints it and ends                             output, all the time
//   any other     all its output is a known message, and it idles  output
//   all of them                                                  changed files, processes that it starts later
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The agents that Dalan prints a command for, in the order of the README: opencode does the jobs, and Claude Code is the way on
// when opencode has met its limit. Nobody is there to approve a command, so each line must let the agent run the project's tests
// by itself. Claude Code: `--allowedTools` takes every word up to the next option, and the job comes last, so another option
// stands behind it. Its own sandbox would be narrower, but it does not start on Ubuntu 24.04 and newer without an administrator
// (tried with 2.1.358 on 2026-12-30), and there it runs no test at all.
export const AGENTS = [
  { program: 'opencode', name: 'opencode', run: 'opencode run --standalone --auto', instead: 'It can do the job instead; its free model has a usage limit of its own.', older: { name: 'opencode 1', run: 'opencode run --auto' } },
  { program: 'claude', name: 'Claude Code', run: 'claude -p --allowedTools Bash --permission-mode acceptEdits', instead: 'If you are signed in to it, it can do the job instead; it then uses your own plan.' },
];

/** What the printed commands let an agent do. It stands before the command, for the person to read first. `shutIn`: a trial keeps
 * the agent in its job's folder. */
export const agentMay = shutIn => shutIn
  ? 'The agent can then run any command and change files in the folder of its job, and use the network and servers on this computer, without asking you, so that it can run the project\'s tests.'
  : 'The agent can then run any command on this computer as you, without asking, so that it can run the project\'s tests.';

/** Claude Code, started by a line that lets it run nothing: older versions of Dalan printed that one. Its settings can allow
 * commands too, and nobody here can see that, so this only says what to look for. Null for any other command. */
export function testsNeedPermission(command, { shutIn = false } = {}) {
  if (programOf(command) !== 'claude') return null;
  let option = '';
  for (const word of command.slice(1)) {
    const [name, value] = /^--[^=]+=/.test(word) ? [word.slice(0, word.indexOf('=')), word.slice(word.indexOf('=') + 1)] : word.startsWith('-') ? [word, ''] : [option, word];
    option = name;
    if (['--dangerously-skip-permissions', '--settings', '--permission-prompt-tool'].includes(name)) return null;
    if (name === '--permission-mode' && ['bypassPermissions', 'auto'].includes(value)) return null;
    if (['--allowedTools', '--allowed-tools'].includes(name) && value.split(/[\s,]+/).some(tool => /^Bash\b/.test(tool))) return null;
  }
  return 'Claude Code cannot run the project\'s tests with this command, unless its own settings allow commands: it asks first, and nobody is there to answer.\n'
    + `You can let it. ${agentMay(shutIn)} Stop this with Ctrl-C, add "--allowedTools Bash" in front of another option of your command, and start it again, for example:\n  ${AGENTS.find(agent => agent.program === 'claude').run}`;
}

// The sender's wait ends with this text. It is fixed, so that the bridge knows it from anything that a worker wrote itself.
export const NO_WORK_YET = 'BLOCKED: No work is visible yet, a minute after the agent was started. It may be thinking, or it may be stuck; Dalan cannot tell which. The job goes on.';

const programOf = command => path.basename(command[0] ?? '').replace(/\.(?:exe|cmd|js|mjs)$/, '');

// OpenCode waits as long as its provider asks, often hours, and `opencode run` does not say so. This setting, the same as its
// option --print-logs, sends a copy of its log to the error output, which the runner reads anyway.
export const signsEnv = command => programOf(command) === 'opencode' ? { OPENCODE_PRINT_LOGS: '1' } : {};

// The longest piece without a line end that is kept. A log line starts with `timestamp=`.
const PIECE = 64 << 10, LOG_START = 'timestamp=';
const LOG_LINE = /timestamp=\d{4}-\S+ level=[A-Za-z]+ run=(\S+) /;
// `small=true` is the helper that names the session: its limit is not the job's.
const LOG_LIMIT = / message="stream error" .*\bsmall=false .*\berror\.error="(?:AI_\w+: )?(?:Failed after \d+ attempts\. Last error: (?:AI_\w+: )?)?(?:Free usage limit reached\.|(?:OpenCode Go (?:\S+ )?|Workspace )usage limit reached\.)/;
// OpenCode's makers count the use of their free models for each internet address (their public code of September 2026; seen on
// 2026-12-25: at the same minute the same models refused one address and answered another).
export const isFreeLimit = text => /\bFree usage limit reached\./.test(text);
export const FREE_LIMIT_SHARED = "This free limit is counted for each internet address, so everyone behind yours shares it.";
const LOG_STEP = / message=loop .*\bstep=[1-9]/;

// Takes OpenCode's log lines out of its error output. `rest` is what remains, for the report and the terminal: of a log line
// nothing does, whichever run wrote it, because it can hold private words. As a sign only the run's own lines count. Its ID is in
// the first line, written before the agent has read the job; a line with another ID comes from a file or a tool.
export function logReader(command) {
  if (programOf(command) !== 'opencode') return { limit: false, free: false, worked: false, take: chunk => chunk, end: () => Buffer.alloc(0) };
  let part = Buffer.alloc(0), run = null;
  const reader = { limit: false, free: false, worked: false,
    take: chunk => {
      const all = Buffer.concat([part, chunk]), cut = all.lastIndexOf(10) + 1, rest = [];
      part = all.subarray(cut);
      for (let from = 0; from < cut;) {
        // One byte is one character here, so that a place in the text is the same place in the bytes.
        const to = all.indexOf(10, from) + 1, line = all.subarray(from, to), text = line.toString('latin1'), log = LOG_LINE.exec(text);
        from = to;
        if (!log) { rest.push(line); continue; }
        // Words without a line end can stand before it.
        if (log.index) rest.push(line.subarray(0, log.index), Buffer.from('\n'));
        run ??= log[1];
        if (log[1] !== run) continue;
        if (LOG_LIMIT.test(text)) { reader.limit = true; reader.free = isFreeLimit(LOG_LIMIT.exec(text)[0]); }
        // An answer of the model after a limit message: it goes on, for example with another model.
        else if (LOG_STEP.test(text)) { reader.worked = true; reader.limit = false; }
      }
      // Output without a line end does not grow here: words go on, and of what may be a log line only the start is kept.
      if (part.length > PIECE) {
        const at = part.indexOf(LOG_START), from = at < 0 ? part.length - LOG_START.length + 1 : at;
        rest.push(part.subarray(0, from), Buffer.from(at > 0 ? '\n' : ''));
        part = Buffer.from(part.subarray(from, from + PIECE));
      }
      return Buffer.concat(rest);
    },
    // The end can come in the middle of a log line, also before its ID.
    end: () => { const at = part.indexOf(LOG_START), rest = at < 0 ? part : part.subarray(0, at); part = Buffer.alloc(0); return rest; } };
  return reader;
}

// OpenCode names its model here before the model has said anything.
const HEADER = /^\s*(?:> .{1,80} · .{1,120})?\s*$/;
export const saidSomething = (command, output, errors) => output !== '' || !(programOf(command) === 'opencode' ? HEADER.test(errors) : errors === '');

// Whether a file in the folder changed after `since` (ms). Only times are read, no git: a look must not get in the way of a
// commit that the agent makes. A folder with very many files is not read to its end.
export function filesChanged(folder, since, most = 20_000) {
  const waiting = [folder];
  try {
    while (waiting.length) {
      const dir = waiting.pop();
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === '.git' || --most < 0) continue;
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) waiting.push(file);
        if (fs.lstatSync(file).mtimeMs > since) return true;
      }
    }
  } catch { /* what cannot be read shows nothing */ }
  return false;
}

function startOf(file, most = 4 << 20) {
  const open = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    if (!fs.fstatSync(open).isFile()) return '';
    const bytes = Buffer.alloc(Math.min(most, fs.fstatSync(open).size));
    return bytes.toString('utf8', 0, fs.readSync(open, bytes, 0, bytes.length, 0));
  } finally { fs.closeSync(open); }
}

// Claude Code keeps a transcript for each folder that it works in, and this folder is the job's alone. Only whether it holds an
// answer of the model is read. Only the start of a plain file is opened.
export function transcriptWorked(command, folder, env) {
  if (programOf(command) !== 'claude') return false;
  try {
    const dir = path.join(env.CLAUDE_CONFIG_DIR || path.join(env.HOME || os.homedir(), '.claude'), 'projects', fs.realpathSync(folder).replace(/[^A-Za-z0-9]/g, '-'));
    return fs.readdirSync(dir).some(name => name.endsWith('.jsonl') && /"type":"assistant"/.test(startOf(path.join(dir, name))));
  } catch { return false; }
}
