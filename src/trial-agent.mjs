// Who takes the jobs of a trial. A trial has one worker with a neutral name ("hosted" or "local"), but its user knows the
// agent by its own name and says "have Muse fix it". This module says which agent is signed in, and whether a name that
// the sender gives is that agent. A job holds the user's code, so a name that does not fit is refused, never sent on.
//
// The sign-in address decides. The bridge sends the sign-in code there, so an agent cannot borrow another's address. The
// name an agent registers with is its own claim: it counts only when the address belongs to no agent that Dalan knows.
import { displayFor } from './client-convenience.mjs';
import { shownName } from './client-approval.mjs';

const fold = name => String(name).normalize('NFKC').toLowerCase().replace(/[\s_-]+/gu, '');
const originOf = uri => { try { const { origin, protocol } = new URL(uri); return origin === 'null' ? protocol : origin; } catch { return 'an unreadable address'; } };

// `connection` is the worker's live sign-in, or undefined; `registeredName` is untrusted text.
export function agentOf(connection, registeredName) {
  if (!connection) return null;
  const known = displayFor(connection.redirect_uri), address = originOf(connection.redirect_uri);
  if (known) return { worker: connection.worker, name: known.name, address, names: [known.name, known.clientConvenienceId], known: true };
  const claimed = shownName(registeredName);
  return { worker: connection.worker, name: claimed ? `an agent that calls itself "${claimed}"` : 'an agent that gives no name', address, names: claimed ? [claimed] : [], known: false };
}

// What the sender is told about the agent. The replies also carry the worker's neutral name, and a sender took that for
// another agent, so the note says that the two are one. `names` stays inside: it is for the comparison only.
export const shownAgent = agent => ({ agent: agent.name, worker: agent.worker, signed_in_from: agent.address,
  note: agent.known ? `In this trial "${agent.worker}" is the worker name of ${agent.name}, not another agent.`
    : `In this trial "${agent.worker}" is its worker name. Dalan does not know this address, and the agent chose its name itself.` });

export const agentStartLine = agent => `${agent.known ? agent.name : 'The connected agent'} takes the job when your user says "Take the next Dalan job." in the chat with it. ` +
  'Tell your user so in one line, then call dalan_wait: it waits while they do it.';

// The worker for a name the sender gave. `configured` says whether a name is a worker's own; those need no translation.
export function trialWorkerFor(asked, { worker, agent, configured }) {
  if (asked === undefined || configured(asked)) return asked;
  const name = shownName(asked) || '(empty)';
  if (agent?.names.some(own => fold(own) === fold(asked))) return worker;
  const message = agent
    ? `"${name}" is not connected to this trial, so nothing was sent. The one connected agent is ${agent.name}, signed in from ${agent.address}`
    : `no agent is connected to this trial, so nothing was sent to "${name}"`;
  const fix = agent
    ? `if your user named "${name}", do not send this job without a worker: it would go to another agent, with your user's code. Tell your user who is connected, and ask whether that agent may have it. If your user named nobody, leave out worker`
    : 'ask your user to finish the sign-in that the terminal of the trial describes, then send the same job again';
  throw Object.assign(new Error(message), { code: 'agent_not_connected', fix });
}
