// Reads a job's folder after an agent that was shut in. The agent wrote everything in it, also what git reads as its own settings, so
// what looks at it is shut in as the agent was: it can write only in the job's folder and in a folder of its own, and it has no
// network. Whatever a file in there makes it do, it can only change what is said about the agent's own work.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { confined, programRoots, removeAgentFolder } from './agent-confinement.mjs';
import { artifactSecretPlace, artifactSecretRule } from './redaction.mjs';
import { terminalSafeLine } from './terminal-safe.mjs';

const PROGRAM = fileURLToPath(new URL('./confined-reading-child.mjs', import.meta.url));
const ANSWER_BYTES = 256 * 1024 * 1024, LONGEST_MS = 900_000;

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
  disarm: value => value === null,
};
const failed = (message, more = {}) => Object.assign(new Error(message), { code: 'READING_FAILED', ...more });

// One of `folderCalls` of worker-folder.mjs, without its last argument, for the job's folder `folder`. `mine` is the runner's own folder.
export async function readConfined(call, args, { folder, mine, env, userHome }) {
  const home = path.join(mine, 'reading');
  removeAgentFolder(home);
  fs.mkdirSync(path.join(home, 'tmp'), { recursive: true, mode: 0o700 });
  const box = confined([process.execPath, PROGRAM], { cwd: folder, home, env, userHome, folders: ownCode(), network: false });
  let child;
  try { child = spawn(box.argv[0], box.argv.slice(1), { cwd: folder, env: box.env, stdio: ['pipe', 'pipe', 'pipe', ...(box.filter === null ? [] : [box.filter])], timeout: LONGEST_MS, killSignal: 'SIGKILL' }); }
  finally { if (box.filter !== null) fs.closeSync(box.filter); }
  const said = [], errors = [];
  let bytes = 0;
  child.stdout.on('data', chunk => { bytes += chunk.length; if (bytes > ANSWER_BYTES) child.kill('SIGKILL'); else said.push(chunk); });
  child.stderr.on('data', chunk => { if (errors.length < 100) errors.push(chunk); });
  child.stdin.on('error', () => {}); // it ended early, which is said below
  child.stdin.end(JSON.stringify({ call, args }));
  const status = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', (code, signal) => resolve(signal ?? code)); });
  try { removeAgentFolder(home); } catch { /* the next reading says so */ }
  let reply;
  try { reply = JSON.parse(Buffer.concat(said).toString('utf8')); } catch { /* said below */ }
  if (status !== 0 || !reply) throw failed(`the folder could not be read (${terminalSafeLine(Buffer.concat(errors).toString('utf8').trim().split('\n').at(-1) || `status ${status}`).slice(0, 300)})`);
  if (reply.error) {
    const { message, stderr, blocked } = reply.error;
    throw failed(terminalSafeLine(message ?? '').slice(0, 1000), { ...(stderr ? { stderr: terminalSafeLine(stderr).slice(0, 1000) } : {}), ...(blocked === 'patch_does_not_apply' ? { blocked } : {}) });
  }
  const { value } = reply;
  if (!SHAPES[call](value)) throw failed('the folder could not be read (the answer has another form)');
  if (call === 'folderLeft') return { kept: value.kept.map(terminalSafeLine), ignored: terminalSafeLine(value.ignored) };
  if (call !== 'folderPatch') return value;
  const place = terminalSafeLine(value.place);
  // The keys that this runner knows, such as the agent's pass, stay out of there, so the change is looked at for them here.
  if (!value.withheld && value.patch && artifactSecretRule(Buffer.from(value.patch))) return { ...value, withheld: true, place: artifactSecretPlace(Buffer.from(value.patch)) };
  return { ...value, place };
}
