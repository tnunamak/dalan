// Reads a job's folder after an agent that was shut in. The agent wrote everything in it, also what git reads as its own settings, so
// what looks at it is shut in as the agent was: it can write only in the job's folder and in a folder of its own, and it has no
// network. Dalan's own reading starts nothing of the job (see `checker` in worker-folder.mjs); this is the second wall behind that.
// Whatever a file in there makes it do, it can only change what is said about the agent's own work.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { confined, noProtection, programRoots, removeAgentFolder } from './agent-confinement.mjs';
import { sandboxRefusal } from './host-sandbox-probe.mjs';
import { artifactSecretPlace, artifactSecretRule } from './redaction.mjs';
import { terminalSafeLine } from './terminal-safe.mjs';
import { setAside } from './worker-folder.mjs';

const PROGRAM = fileURLToPath(new URL('./confined-reading-child.mjs', import.meta.url));
const ANSWER_BYTES = { folderPatch: 256 * 1024 * 1024 }, FEW_BYTES = 1024 * 1024, LONGEST_MS = 900_000;
const HOME = 'reading-'; // each reading gets a new folder of its own with this and a random name

// Dalan's own code, for the program that reads: the packages it was installed with, or the parts of a source checkout.
function ownCode() {
  const [root] = programRoots(PROGRAM);
  if (root !== PROGRAM) return [root];
  return ['src', 'qualification', 'package.json', 'node_modules'].map(name => path.join(path.dirname(PROGRAM), '..', name)).filter(file => fs.existsSync(file));
}

const names = value => Array.isArray(value) && value.every(name => typeof name === 'string');
const SHAPES = {
  folderPatch: value => /^[0-9a-f]{40,64}$/.test(value?.tree) && names(value.files) && typeof value.patch === 'string' && typeof value.withheld === 'boolean' && typeof value.place === 'string',
  folderLeft: value => names(value?.kept) && typeof value.ignored === 'string',
  disarm: value => typeof value?.aside === 'boolean' && typeof value.project === 'string' && typeof value.whole === 'boolean' && names(value.moved) && value.moved.every(setAside),
};
const failed = (message, more = {}) => Object.assign(new Error(message), { code: 'READING_FAILED', ...more });

// Short enough for a line on the terminal and in a report, whatever the folder made of it.
const line = (text, most = 1000) => { const safe = terminalSafeLine(String(text ?? '').slice(0, most)); return safe.length > most ? `${safe.slice(0, most)}…` : safe; };

// Without the protection a folder stays unread for now: `later` says that a later start can read it. The repair is said too, with its
// commands on the same line, and `own`, the line of bubblewrap itself, because the repair is found with a smaller test that can fail
// for another reason.
export function unprotected(refusal, own = '') {
  const [why, ...commands] = refusal.split('\n').map(part => part.trim()).filter(Boolean);
  return failed(line(`it is read only inside the protection, which does not work here${own && !refusal.includes(own.slice(0, 200)) ? ` (${line(own, 300)})` : ''}: ${[why, commands.join(' && ')].filter(Boolean).join(' ')}`), { later: true, unprotected: true });
}

// What a run that was cut off left of its readings.
export function removeOldReadings(mine) {
  for (const name of fs.readdirSync(mine)) if (name.startsWith(HOME)) try { removeAgentFolder(path.join(mine, name)); } catch { /* tried again at the next start */ }
}

// One of `folderCalls` of worker-folder.mjs, without its last argument, for the job's folder `folder`. `mine` is the runner's own
// folder. Every fault is an error with a code, so it costs at most this folder's reading. `signal` ends it.
export async function readConfined(call, args, options) {
  try { return await read(call, args, options); }
  catch (error) { throw error.code === 'READING_FAILED' ? error : failed(line(error.message)); }
}
async function read(call, args, { folder, mine, env, userHome, signal }) {
  const none = noProtection();
  if (none) throw unprotected(none);
  const home = fs.mkdtempSync(path.join(mine, HOME));
  try {
    fs.mkdirSync(path.join(home, 'tmp'), { mode: 0o700 });
    return checked(call, await answer(confined([process.execPath, PROGRAM], { cwd: folder, home, env, userHome, folders: ownCode(), network: false }), { call, args }, { folder, signal }));
  } finally { try { removeAgentFolder(home); } catch { /* tried again at the next start */ } }
}

async function answer(box, request, { folder, signal }) {
  let child;
  // Its own process group: Ctrl-C at the terminal reaches the runner, which says when a reading has to end.
  try { child = spawn(box.argv[0], box.argv.slice(1), { cwd: folder, env: box.env, detached: true, stdio: ['pipe', 'pipe', 'pipe', ...(box.filter === null ? [] : [box.filter])] }); }
  finally { if (box.filter !== null) fs.closeSync(box.filter); }
  const said = [], errors = [], most = ANSWER_BYTES[request.call] ?? FEW_BYTES;
  let bytes = 0, why = '';
  const end = reason => { why ||= reason; try { process.kill(-child.pid, 'SIGKILL'); } catch { /* it has ended */ } };
  const ended = () => end('it was stopped'), timer = setTimeout(() => end('it took too long'), LONGEST_MS);
  child.stdout.on('data', chunk => { bytes += chunk.length; if (bytes > most) end('the answer is too long'); else said.push(chunk); });
  child.stderr.on('data', chunk => { if (errors.length < 100) errors.push(chunk); });
  child.stdin.on('error', () => {}); // it ended early, which is said below
  child.stdin.end(JSON.stringify(request));
  signal?.addEventListener('abort', ended);
  if (signal?.aborted) ended();
  let status;
  try { status = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', (code, name) => resolve(name ?? code)); }); }
  finally { clearTimeout(timer); signal?.removeEventListener('abort', ended); }
  let reply;
  try { reply = JSON.parse(Buffer.concat(said).toString('utf8')); } catch { /* said below */ }
  if (status !== 0 || !reply) {
    const words = Buffer.concat(errors).toString('utf8').trim(), refusal = !why && process.platform === 'linux' && /^bwrap: /m.test(words) && sandboxRefusal();
    if (refusal) throw unprotected(refusal, words.split('\n').find(said => said.startsWith('bwrap: ')));
    throw failed(`the folder could not be read (${why || line(words.split('\n').at(-1) || `status ${status}`, 300)})`, { later: Boolean(signal?.aborted) });
  }
  if (reply.error) {
    const { message, stderr, blocked } = reply.error;
    throw failed(line(message), { ...(stderr ? { stderr: line(stderr) } : {}), ...(blocked === 'patch_does_not_apply' ? { blocked } : {}) });
  }
  return reply.value;
}

// The answer comes from inside, so its form and length are looked at.
export function checked(call, value) {
  if (!SHAPES[call](value)) throw failed('the folder could not be read (the answer has another form)');
  if (call === 'folderLeft') return { kept: value.kept.slice(0, 20).map(text => line(text)), ignored: line(value.ignored) };
  if (call === 'disarm') return { ...value, project: line(value.project) };
  const place = line(value.place);
  // The keys that this runner knows, such as the agent's pass, stay out of there, so the change is looked at for them here.
  if (!value.withheld && value.patch && artifactSecretRule(Buffer.from(value.patch))) return { ...value, withheld: true, place: artifactSecretPlace(Buffer.from(value.patch)) };
  return { ...value, place };
}
