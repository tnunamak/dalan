// Who takes the jobs of a trial. A trial has one worker with a neutral name ("hosted" or "local"), but its user knows the
// agent by its own name and says "have Muse fix it". This module says which agent is signed in, and whether a name that
// the sender gives is that agent. A job holds the user's code, so a name that does not fit is refused, never sent on.
//
// The sign-in address decides. The bridge sends the sign-in code there, so an agent cannot borrow another's address. The
// name an agent registers with is its own claim: it counts only when the address belongs to no agent that Dalan knows, and
// never when it is the name of one that Dalan knows by its address, such as Muse or ChatGPT.
import fs from 'node:fs';
import path from 'node:path';
import { bundledCatalog, displayFor } from './client-convenience.mjs';
import { shownName } from './client-approval.mjs';
import { isLoopbackCallback } from './as-files.mjs';
import { ownWorkers } from './workers.mjs';

const fold = name => String(name).normalize('NFKC').toLowerCase().replace(/[\s_-]+/gu, '');
const originOf = uri => { try { const { origin, protocol } = new URL(uri); return origin === 'null' ? protocol : origin; } catch { return 'an unreadable address'; } };

// The apps with a known sign-in address, each with its names as bare letters and digits.
// The emoji letters that make flags, and letters in a square or a circle, read as the letters they show.
const plainLetters = name => String(name).replace(/[\u{1F130}-\u{1F149}\u{1F150}-\u{1F169}\u{1F170}-\u{1F189}\u{1F1E6}-\u{1F1FF}]/gu, sign => {
  const at = sign.codePointAt(0);
  return String.fromCharCode(97 + (at >= 0x1F1E6 ? at - 0x1F1E6 : (at - 0x1F130) % 32));
});
const bare = name => plainLetters(name).normalize('NFKD').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
// Letters and digits that a reader takes for one another, written as one: "Mu5e", "rnuse" and "C1aude" read like the names they copy.
const LOOKS = { 0: 'o', 1: 'l', i: 'l', 3: 'e', 4: 'a', 5: 's', 7: 't' };
const looks = letters => letters.replace(/[01i3457]/g, sign => LOOKS[sign]).replace(/rn/g, 'm').replace(/vv/g, 'w');
// Signs that a reader takes for a letter, as in "Mu$e". They are also read as plain signs, because "Claude!" is a name with a sign.
const SIGNS = { $: 's', '|': 'l', '!': 'l', '@': 'a', '(': 'c' };
const readings = name => [name, String(name).normalize('NFKD').replace(/[$|!@(]/g, sign => SIGNS[sign])].map(text => looks(bare(text)));
const APPS = bundledCatalog.clients.filter(app => app.verifiedRedirectOrigins.length).map(app => ({ name: app.name, spellings: [bare(app.name), bare(app.id)].map(looks) }));
// A sign that is no letter, digit, punctuation or emoji can stand for a letter, as in "Mus\u212e". `bare` would drop it unseen.
const ODD_SIGN = /[^\p{ASCII}\p{L}\p{N}\p{M}\p{P}\p{Z}\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}\u{2190}-\u{21FF}\u{FE0F}\u{200D}]/u;
// Why a name from an unknown address does not count, or null when it does. "Muse Agent" and "M.u.s.e" are refused like "Muse".
// Letters outside a-z are refused because some look like others: a sender could copy such a name from the status.
// A program on this computer may carry more than the bare name: "Claude Code" always signs in from here.
function notItsName(claimed, uri) {
  const letters = bare(claimed), here = isLoopback(uri);
  const app = APPS.find(({ spellings }) => spellings.some(own => readings(claimed).some(seen => here ? seen === own : seen.includes(own))));
  if (app) return `which is not the known address of ${app.name}`;
  return /^[a-z0-9]*$/u.test(letters) && !ODD_SIGN.test(claimed) ? null : 'with a name that Dalan cannot tell from a look-alike';
}
const isLoopback = uri => { try { return isLoopbackCallback(new URL(uri)); } catch { return false; } };

// `connection` is the worker's live sign-in, or undefined; `registeredName` is untrusted text.
export function agentOf(connection, registeredName) {
  if (!connection) return null;
  const known = displayFor(connection.redirect_uri), address = originOf(connection.redirect_uri);
  if (known) return { worker: connection.worker, name: known.name, address, names: [known.name, known.clientConvenienceId], known: true };
  const claimed = shownName(registeredName), doubt = claimed ? notItsName(claimed, connection.redirect_uri) : null;
  return { worker: connection.worker, name: claimed ? `an agent that calls itself "${claimed}"` : 'an agent that gives no name', address,
    names: claimed && !doubt ? [claimed] : [], known: false, ...(doubt ? { doubt } : {}) };
}

// What the sender is told about the agent. The replies also carry the worker's neutral name, and a sender took that for
// another agent, so the note says that the two are one. `names` stays inside: it is for the comparison only.
export const shownAgent = agent => ({ agent: agent.name, worker: agent.worker, signed_in_from: agent.address,
  note: agent.known ? `In this trial "${agent.worker}" is the worker name of ${agent.name}, not another agent.`
    : `In this trial "${agent.worker}" is its worker name. Dalan does not know this address, and the agent chose its name itself.`,
  ...(agent.doubt ? { name_not_accepted: `It signed in from ${agent.address}, ${agent.doubt}, so a job for that name is refused.` } : {}) });

// The agent that took a job, for the sender who sends the same job again after another agent was connected.
export const shownEarlierAgent = agent => ({ agent: agent.name, worker: agent.worker, signed_in_from: agent.address,
  note: `This agent took the job. Its sign-in has ended, so "${agent.worker}" is no longer its worker name.` });

export const agentStartLine = agent => `${agent.known ? agent.name : 'The connected agent'} takes the job when your user says "Take the next Dalan job." in the chat with it. ` +
  'Tell your user so in one line, then call dalan_wait: it waits while they do it.';

// Whether a command leaves a worker name to the bridge. Only the bridge knows which agent is signed in to a trial, so in its
// home a name that is no worker's goes there as it is: for a new job, a follow-up and a correction alike.
export const bridgeKnowsName = (home, policy, asked) => typeof asked === 'string' && !policy.legacy && !policy.workers.has(asked) &&
  ownWorkers(policy).length === 1 && fs.existsSync(path.join(home, '.dalan-trial'));

// The worker for a name the sender gave. `configured` says whether a name is a worker's own; those need no translation.
export function trialWorkerFor(asked, { worker, agent, configured }) {
  if (asked === undefined || configured(asked)) return asked;
  if (typeof asked === 'string' && asked.toLowerCase() === worker.toLowerCase()) return worker;
  const name = shownName(asked) || '(empty)';
  if (agent?.names.some(own => fold(own) === fold(asked))) return worker;
  const message = agent
    ? `"${name}" is not connected to this trial, so nothing was sent. The one connected agent is ${agent.name}, signed in from ${agent.address}${agent.doubt ? `, ${agent.doubt}` : ''}`
    : `no agent is connected to this trial, so nothing was sent to "${name}"`;
  const fix = agent
    ? `if your user named "${name}", do not send this job without a worker: it would go to another agent, with your user's code. Tell your user who is connected, and ask whether that agent may have it. If your user named nobody, leave out worker`
    : 'ask your user to finish the sign-in that the terminal of the trial describes, then send the same job again';
  throw Object.assign(new Error(message), { code: 'agent_not_connected', fix });
}
