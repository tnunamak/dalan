import readline from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { refusalText } from './requester-advice.mjs';

// v3 W6.2 fallback: an owner approval is recorded only after a person at a terminal types back the first six characters of the
// digest shown on that terminal. A model that runs the command through a pipe has no terminal, so it is refused; a model that
// reads the digest from the screen text still cannot answer a prompt it does not control. Same-user shell access stays the
// declared same_uid_operator_trusted caveat and is not defended here.
//
// This object is the one seam. Production reads the real terminal; a test replaces `interactive` and `typed` in process
// (pass `human` to the command). A spawned CLI is never trusted from its environment: no variable turns the confirmation
// off. The two non-terminal ways in are both files inside the home the command runs with, so an inherited or sourced
// environment alone grants nothing:
//  - `dalan try` already asked the person on its own terminal, so it hands its approve child a one-use nonce over an
//    inherited pipe (fd 3) and leaves only the nonce's hash in the trial home; the child consumes the hash file on first
//    use, so the handoff cannot be replayed by a later process.
//  - a test stands in for the person by creating the test flag file inside its fixture home (markTestHuman). The file counts only
//    in a source checkout, which has src/test-support; the published package leaves that folder out, so there the file means nothing.
export const TYPED_DIGEST_LENGTH = 6;
export const TEST_HUMAN_FLAG = '.dalan-test-human';
const HANDOFF_FILE = '.dalan-human-handoff';
const hashOf = nonce => createHash('sha256').update(nonce).digest('hex');

export function markTestHuman(home) {
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, TEST_HUMAN_FLAG), 'test\n', { mode: 0o600 });
}

// Parent side of the one-use handoff: run `command` with the nonce on fd 3. Resolves with stdout; rejects with an
// Error whose message is the child's stderr (or stdout, or the spawn error), like the execFile callers it replaces.
export function runWithHumanHandoff({ home, command, args, env, cwd, timeout, signal }) {
  const nonce = randomBytes(32).toString('hex');
  fs.mkdirSync(home, { recursive: true });
  const file = path.join(home, HANDOFF_FILE);
  fs.rmSync(file, { force: true });
  fs.writeFileSync(file, hashOf(nonce), { mode: 0o600, flag: 'wx' });
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, cwd, stdio: ['ignore', 'pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', settled = false;
    const timer = timeout ? setTimeout(() => child.kill('SIGTERM'), timeout) : null;
    const onAbort = () => child.kill('SIGTERM');
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.setEncoding('utf8').on('data', d => { stdout += d; });
    child.stderr.setEncoding('utf8').on('data', d => { stderr += d; });
    child.stdio[3].on('error', () => {}); child.stdio[3].end(nonce);
    const done = (error) => {
      if (settled) return; settled = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      fs.rmSync(file, { force: true });
      if (error) reject(error); else resolve(stdout);
    };
    child.on('error', error => done(new Error((stderr || stdout || error.message).trim())));
    child.on('close', code => done(code === 0 ? null : new Error((stderr || stdout || `exit ${code}`).trim())));
  });
}

// Child side, checked once and cached: interactive() runs before typed(), and consuming the handoff is one-use.
let handoff = null;
function parentHandoff(env) {
  if (handoff !== null) return handoff;
  handoff = false;
  try {
    // Only a home with a pending handoff file can be handed off to; checking it first means a stray fd 3 in an
    // ordinary invocation is never read (and never blocks the command).
    if (!env.HOME || !fs.existsSync(path.join(env.HOME, HANDOFF_FILE))) return handoff;
    const stat = fs.fstatSync(3);
    // The parent's pipe arrives as a socketpair on some platforms, a FIFO on others; a terminal or device is neither.
    if (!stat.isFIFO() && !stat.isFile() && !stat.isSocket()) return handoff;
    const chunks = []; const buffer = Buffer.alloc(256);
    for (let n = fs.readSync(3, buffer); n > 0; n = fs.readSync(3, buffer)) chunks.push(Buffer.from(buffer.subarray(0, n)));
    const nonce = Buffer.concat(chunks).toString('utf8').trim();
    if (!nonce) return handoff;
    const file = path.join(env.HOME, HANDOFF_FILE);
    const expected = fs.readFileSync(file, 'utf8').trim();
    fs.rmSync(file, { force: true });
    const got = Buffer.from(hashOf(nonce)), want = Buffer.from(expected);
    handoff = got.length === want.length && timingSafeEqual(got, want);
  } catch { /* no fd 3, no handoff file: not a parent handoff */ }
  return handoff;
}
const sourceCheckout = fs.existsSync(new URL('./test-support/fixture-consumer-preload.mjs', import.meta.url));
const testHuman = env => sourceCheckout && Boolean(env.HOME) && fs.existsSync(path.join(env.HOME, TEST_HUMAN_FLAG));
const stoodInFor = env => parentHandoff(env) || testHuman(env);

export const humanSeam = {
  interactive: (env = process.env) => Boolean(process.stdin.isTTY && process.stdout.isTTY) || stoodInFor(env),
  // A person at a real terminal, never somebody standing in: only there is "always" offered.
  terminal: () => Boolean(process.stdin.isTTY && process.stdout.isTTY),
  show: text => { process.stderr.write(text + '\n'); },
  // A free answer, such as the code from a sign-in page. Nobody stands in for it.
  async ask(prompt) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    try { return await new Promise(resolve => { rl.once('close', () => resolve(null)); rl.question(prompt, resolve); }); } finally { rl.close(); }
  },
  async typed(prompt, expected, env = process.env) {
    if (stoodInFor(env)) return expected;
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    try { return await new Promise(resolve => rl.question(prompt, resolve)); } finally { rl.close(); }
  },
};

export const shortOf = digest => String(digest).replace(/^sha256:/, '').replaceAll('-', '').slice(0, TYPED_DIGEST_LENGTH).toLowerCase();

// Throws before anything is committed unless a person at a terminal typed the matching characters. `always` says in words what a wider
// yes would allow. It takes the word "always" before the characters, so neither Enter nor the usual answer ever means it. Returns 'once' or 'always'.
export async function requireHuman({ digest, what, preview = '', always = null, human = humanSeam }) {
  if (!human.interactive()) {
    throw Object.assign(new Error(`${refusalText('human_confirmation_required')} Nothing was approved.`), { code: 'human_confirmation_required' });
  }
  const short = shortOf(digest);
  if (preview) human.show?.(preview);
  const wider = always && human.terminal?.() ? always : null;
  if (wider) human.show?.(wider);
  const prompt = `To ${what}, type the first ${TYPED_DIGEST_LENGTH} characters of the digest shown above (${short})${wider ? `. For this job and all later ones, type: always ${short}` : ''}: `;
  const answer = String(await human.typed(prompt, short) ?? '').trim().toLowerCase().replaceAll('-', '');
  if (wider && answer.replace(/\s+/g, ' ') === `always ${short}`) return 'always';
  if (answer !== short) throw Object.assign(new Error(`The characters typed do not match the digest shown (${short}). Nothing was approved.`), { code: 'human_confirmation_mismatch' });
  return 'once';
}
