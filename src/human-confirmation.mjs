import readline from 'node:readline';
import { refusalText } from './requester-advice.mjs';

// v3 W6.2 fallback: an owner approval is recorded only after a person at a terminal types back the first six characters of the
// digest shown on that terminal. A model that runs the command through a pipe has no terminal, so it is refused; a model that
// reads the digest from the screen text still cannot answer a prompt it does not control. Same-user shell access stays the
// declared same_uid_operator_trusted caveat and is not defended here.
//
// This object is the one seam. Production reads the real terminal; a test replaces `interactive` and `typed`, either in
// process (pass `human` to the command) or for a spawned CLI with the variable below.
export const TYPED_DIGEST_LENGTH = 6;
// A spawned CLI trusts DALAN_HUMAN_SEAM=parent only because its launcher already showed the plan to a person and got their
// answer (dalan try asks y/N on its own terminal before it approves), or because a test stands in for that person.
const SEAM_ENV = 'DALAN_HUMAN_SEAM', PARENT = 'parent';

export const humanSeam = {
  interactive: (env = process.env) => env[SEAM_ENV] === PARENT || Boolean(process.stdin.isTTY && process.stdout.isTTY),
  show: text => { process.stderr.write(text + '\n'); },
  async typed(prompt, expected, env = process.env) {
    if (env[SEAM_ENV] === PARENT) return expected;
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    try { return await new Promise(resolve => rl.question(prompt, resolve)); } finally { rl.close(); }
  },
};

export const shortOf = digest => String(digest).replace(/^sha256:/, '').replaceAll('-', '').slice(0, TYPED_DIGEST_LENGTH).toLowerCase();

// Throws before anything is committed unless a person at a terminal typed the matching characters.
export async function requireHuman({ digest, what, preview = '', human = humanSeam }) {
  if (!human.interactive()) {
    throw Object.assign(new Error(`${refusalText('human_confirmation_required')} Nothing was approved.`), { code: 'human_confirmation_required' });
  }
  const short = shortOf(digest);
  if (preview) human.show?.(preview);
  const answer = String(await human.typed(`To ${what}, type the first ${TYPED_DIGEST_LENGTH} characters of the digest shown above (${short}): `, short) ?? '').trim().toLowerCase().replaceAll('-', '');
  if (answer !== short) throw Object.assign(new Error(`The characters typed do not match the digest shown (${short}). Nothing was approved.`), { code: 'human_confirmation_mismatch' });
}
