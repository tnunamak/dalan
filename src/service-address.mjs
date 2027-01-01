// The lasting public address of an installed service, when it is closed. Dalan never opens one by itself: the service only watches
// it, `dalan status` and an alert say that it is closed, and a person opens it again with `dalan service open-address`.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { writeAtomic } from './as-files.mjs';
import { shellQuote } from './cli-name.mjs';
import { sentBy } from './consumer.mjs';
import { OWNER, RouteError, approvalFor, buildQuery, chooseRoute, describeCandidate, describeDisclosure, explainRouteError, isPublished, resolveGozar } from './gozar-routes.mjs';
import { humanSeam, requireHuman } from './human-confirmation.mjs';
import { defaultPath } from './paths.mjs';
import { acquireUpdateLock } from './service-update-lock.mjs';

// The home is always named, so that the line works in every terminal and for a second install.
export const openAddressCommand = (home, cli = 'dalan') => `${cli} service open-address --home ${shellQuote(home)}`;
// Gozar comes with Dalan and is not a command of its own in every terminal, and its home can be another one than the usual: all of it is named.
// Looked up only here: without the package, dalan status still works.
export function stopAddressCommand({ home, handle }) {
  const program = path.join(path.dirname(createRequire(import.meta.url).resolve('@tnunamak/gozar/package.json')), 'bin', 'gozar.mjs');
  return `GOZAR_HOME=${shellQuote(home)} ${shellQuote(process.execPath)} ${shellQuote(program)} stop --route ${handle.id}`;
}
// What is wrong with an address, seen from outside this computer, and what helps. open-address mends only the ones in OPENS. The command
// stands at the end, so that it can be copied; where two are needed, dalan status names the second one after the first.
export function addressText({ state, origin, stop }, home) {
  const running = 'Dalan itself keeps running with all its jobs.', open = openAddressCommand(home);
  const remove = `Remove the address with the command below. After that, dalan status names the command that opens it again at the same place. To remove it: ${stop}`;
  if (state === 'renamed') return `The public address ${origin} does not work now, because its provider knows this computer by another name, for example after signing in with another account. ${running} Give the computer its old name or account back. A new name means a new address, and that needs a new setup of this install. If this message stays although the old name is back: ${remove}`;
  if (state === 'taken') return `The public address ${origin} has an entry at its provider that Dalan did not make or that somebody changed, so Dalan cannot say whether agents outside this computer reach it. ${running} Look at the entry with the provider's own program and remove it there. Then a person can open the address again, in their own terminal: ${open}`;
  if (state === 'elsewhere') return `The public address ${origin} now leads to another program on this computer, for example a second install of Dalan, so agents outside this computer cannot reach this one. ${running} Do this only when the other program does not need the address any more: ${remove}`;
  if (state === 'unfinished') return `The public address ${origin} was being opened and that was cut off, so agents outside this computer may not reach Dalan. ${running} A person can finish it, in their own terminal: ${open}`;
  if (state === 'pausing') return `The public address ${origin} was being closed and that was cut off, so it is not sure whether agents outside this computer reach Dalan. ${running} A person can open it again, in their own terminal: ${open}`;
  if (state === 'blocked') return `The last change to the public address ${origin} was cut off, and Gozar cannot finish it from here. ${running} ${remove}`;
  if (state === 'account') return `The provider of ${origin} is signed in to another account. Switch back to the account you used for this address. Dalan will check it again with your existing approval.`;
  if (state === 'terms') return `Your approval no longer covers the current terms for ${origin}. To review them and approve again, run ${open}`;
  if (state === 'refused_approved') return `Gozar did not open the public address ${origin} again, although a person approved it, because its record of the address no longer fits what the provider offers now. The address stays closed. ${running} ${remove}`;
  if (state === 'terms_while_asking') return `What the provider of the public address ${origin} does with it changed while the question was on the screen, so the approval does not count and the address was not opened. ${running} Run the same command again and read what it shows now: ${open}`;
  if (state === 'unconfirmed') return `The public address ${origin} has not answered a check for several minutes, so agents outside this computer may not reach Dalan. ${running} Dalan goes on checking. If this computer is online and the message stays, a person can open the address again, in their own terminal: ${open}`;
  if (state === 'removing') return `The public address ${origin} is being removed and that is not finished, so agents outside this computer may not reach Dalan. ${running} Run the command below again until it says that the address is stopped. After that, dalan status names the command that opens it again. To remove it: ${stop}`;
  return `The public address ${origin} is closed, so agents outside this computer cannot reach Dalan. ${running} Somebody may have closed the address with another program, or its provider dropped it. Only a person can open it again, in their own terminal: ${open}`;
}

// Only for an address that Gozar keeps for Dalan. `lost`: its entry at the provider is gone. `suspended`: Gozar noted that somebody
// ended it, or paused it. `uncertain`: another entry stands in its place, open or not. `creating`: the entry stands, but Gozar never
// learned that its own write succeeded. `releasing`: a removal did not come to its end. `suspending`: neither did a pause, or the closing
// that comes before an opening. null: it works, or nobody can tell now.
const PROBLEMS = { lost: 'closed', suspended: 'closed', address_changed: 'renamed', uncertain: 'taken', creating: 'unfinished', suspending: 'pausing', releasing: 'removing' };
const OPENS = ['closed', 'unfinished', 'pausing', 'terms'];
const REMOVES = ['renamed', 'elsewhere', 'removing'];
// What the service reports. The command that removes the address goes along only where it helps.
export const addressReport = (problem, { origin, ...ref }) => ({ state: problem, origin, ...(REMOVES.includes(problem) && { stop: stopAddressCommand(ref) }) });
// Every install calls its address `dalan-main`. Two installs with one Gozar home are told apart by the local target alone.
export function addressProblem(view, target) {
  if (view?.handle?.kind !== 'durable') return null;
  const leadsTo = view.hostConfiguration?.target;
  if (target && leadsTo?.known && leadsTo.value !== target) return 'elsewhere';
  if (view.state === 'unknown' && view.verification?.failure?.reason === 'PROVIDER_OTHER_ACCOUNT') return 'account';
  if (view.state === 'unverified' && view.consentChange) return 'terms';
  return PROBLEMS[view.state] ?? null;
}
// The user's own `gozar stop` removes the whole record.
export const isRemovedAddress = (error, handle) => handle?.kind === 'durable' && error?.code === 'route_not_found';

// Reads only. A saved handle can be older than Gozar's: open-address was cut off, the provider refused the opening, or an update wrote
// back the install receipt that it had read before. The same address with its newer handle then still tells what is true.
export async function readAddress(gozar, { home, handle, origin }) {
  try { return await gozar.routeStatus({ home, handle }); }
  catch (error) {
    if (error?.code !== 'route_conflict' || handle.kind !== 'durable') throw error;
    const { routes } = await gozar.listRoutes({ home, owner: OWNER });
    const same = routes.find(route => route.handle?.kind === 'durable' && route.handle.id === handle.id && route.origin === origin);
    if (!same) throw error;
    return gozar.routeStatus({ home, handle: same.handle });
  }
}

// Signs that a coding agent runs this command. An agent never answers for the person. This is a hurdle, not a wall: a program under the
// same account can still act as the person, as for every other approval in Dalan.
const AGENT_SIGNS = ['CLAUDECODE', 'CODEX_SANDBOX', 'GEMINI_CLI', 'OPENCODE', 'CURSOR_AGENT', 'AI_AGENT'];
export const runByAgent = env => { const by = sentBy(env); return Boolean(by.session || by.thread) || AGENT_SIGNS.some(name => env[name]); };

const readJson = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } };

// `dalan service install` keeps the reference in its receipt, the setup of one worker in a file of its own.
function savedAddress(home) {
  const dir = defaultPath(home, '.config/dot-bridge');
  const receiptFile = path.join(dir, 'service-install.json'), referenceFile = path.join(dir, 'route-reference.json');
  const receipt = readJson(receiptFile);
  if (receipt) return receipt.route_handle && { home: receipt.gozar_home, handle: receipt.route_handle, custody: receipt.route_custody, origin: receipt.origin, target: receipt.target,
    save: handle => writeAtomic(receiptFile, `${JSON.stringify({ ...readJson(receiptFile), route_handle: handle }, null, 2)}\n`) };
  const reference = readJson(referenceFile);
  return reference?.handle && { ...reference, save: handle => writeAtomic(referenceFile, JSON.stringify({ ...readJson(referenceFile), handle })) };
}

// Review the retained rule itself. A new catalog offer could name a different provider or another address.
async function reviewTerms(gozar, view, query, human) {
  const { home, target, origin } = query, { handle } = view;
  const review = await gozar.reviewRouteConsent({ home, handle });
  const { scope, disclosures, approvalToken, consentFactsDigest } = review;
  if (view.origin !== origin || !view.hostConfiguration?.target?.known || view.hostConfiguration.target.value !== target ||
      handle.kind !== 'durable' || handle.id !== query.usage.routeId || scope.kind !== 'route' ||
      scope.query.usage.kind !== 'durable' || scope.query.usage.routeId !== handle.id ||
      scope.reviewHandle !== handle.id || scope.handleGeneration !== handle.generation ||
      scope.query.target !== target || (scope.query.expectedOrigin !== null && scope.query.expectedOrigin !== origin)) {
    throw new RouteError('route_conflict', 'The address or local listener changed. Dalan did not approve it.');
  }
  const digest = createHash('sha256').update(JSON.stringify(['review-address', origin, target, handle, approvalToken, consentFactsDigest])).digest('hex');
  const { traffic, address, protocols } = disclosures;
  const reads = traffic.providerCanReadPayload === null ? 'It is unknown whether the provider can read traffic'
    : traffic.providerCanReadPayload ? 'The provider can read traffic' : 'The provider cannot read traffic';
  await requireHuman({ human, digest, what: `approve the new terms for ${origin}`, preview: [
    `If you approve, ${origin} can forward traffic to ${target} again.`,
    `Provider: ${scope.providerId}. Reach: ${disclosures.reach} over ${disclosures.transport}.`,
    `${reads}. Readers: ${traffic.readers.join(', ') || 'none listed'}. TLS ends at: ${traffic.tlsTermination}.`,
    `Connection details visible to: ${traffic.metadataVisibleTo.join(', ') || 'none listed'}.`,
    `Address: ${address.stability} (${address.scope}). Ports: ${address.ports?.join(', ') ?? 'chosen by the provider'}.`, ...address.conditions,
    `Ownership: ${disclosures.ownership}. Lifetimes: ${disclosures.lifetimes.join(', ')}. Supervision: ${disclosures.supervision}.`,
    `Protocols: ${Object.entries(protocols).map(([name, value]) => name + ' ' + value).join(', ')}.`,
    ...describeDisclosure({ consent: review, disclosure: disclosures.disclosure }), `Digest: ${digest}`,
  ].join('\n') });
  const approved = await gozar.approveRouteConsent({ home, handle, approvalToken, consentFactsDigest });
  // A review never lifts a pause or a user stop. The exact saved query must still pass Gozar's checks.
  return approved.state === 'suspended' ? gozar.ensureRoute(query) : approved;
}

export async function openServiceAddress({ home }, { env = process.env, gozar, human = humanSeam, out = console.log } = {}) {
  const saved = savedAddress(home);
  if (!saved || saved.handle.kind !== 'durable') throw new Error(`Dalan keeps no public address for the install in ${home}, so there is nothing to open. An address of your own is opened where you set it up.`);
  const command = openAddressCommand(home);
  // Before anything is asked or changed at the provider.
  if (runByAgent(env) || !human.interactive(env)) {
    throw Object.assign(new Error(`Not approved. Opening a public address needs a person. Ask the person to run this command in their own terminal: ${command}`), { code: 'human_confirmation_required' });
  }
  gozar ??= await resolveGozar({ env: { HOME: os.homedir(), ...env }, home: saved.home, custody: saved.custody });
  let view = null;
  // An update that runs right now would write the old receipt back. The service finds the address all the same (readAddress).
  const keep = ({ handle, ...found }) => {
    if (JSON.stringify(handle) === JSON.stringify(saved.handle)) return;
    let release;
    try { release = acquireUpdateLock(home); }
    catch (error) { out(`Dalan could not save the new reference of the address (${error.message}).${isPublished(found) ? ' The address works;' : ''} Run this command once more later: ${command}`); return; }
    try { saved.save(handle); } finally { release(); }
  };
  try { view = await readAddress(gozar, saved); }
  catch (error) { if (!isRemovedAddress(error, saved.handle)) throw refused(error, `Dalan cannot tell whether the public address${saved.origin ? ` ${saved.origin}` : ''} is open. Nothing was changed.`); }
  const origin = view?.origin ?? saved.origin, target = view?.hostConfiguration?.target?.value ?? saved.target;
  if (saved.origin && origin !== saved.origin) throw new RouteError('address_changed', 'Gozar returned a different address. Dalan did not take it over.');
  if (!origin || !target) throw new Error('Gozar no longer knows this address, and Dalan did not save what it needs to ask for it again. Run the setup of this install again.');
  const problem = view ? addressProblem(view, saved.target) : 'closed', stop = stopAddressCommand(saved);
  if (problem && !OPENS.includes(problem)) throw new Error(`Nothing was changed. ${addressText({ state: problem, origin, stop }, home)}`);
  // Gozar also says `unverified` when an opening was cut off during its last check. Only ensureRoute tells that apart: it then asks for a
  // new approval. An address that is merely not confirmed is checked once more there, without a question.
  const unconfirmed = !problem && view.state === 'unverified';
  if (!problem && !unconfirmed) {
    keep(view);
    out(isPublished(view) ? `The public address ${origin} is already open. Nothing was changed.`
      : `Dalan cannot tell right now whether the public address ${origin} is open (${view.state}). Nothing was changed. Try again in a moment.`);
    return { origin, opened: false, published: isPublished(view) };
  }
  const query = buildQuery({ home: saved.home, target, usage: { kind: 'durable', routeId: saved.handle.id }, origin, address: 'stable' });
  const before = JSON.stringify(view?.handle);
  let approvalSent = false;
  try {
    // Gozar first notes that the address was ended. Where its record says that nobody ended it, the approval still counts and this opens it.
    let review = problem === 'terms';
    try { if (!review) view = await gozar.ensureRoute(query); }
    catch (error) {
      if (error?.code === 'consent_mismatch' && view?.state === 'suspended') review = true;
      else {
        if (!['stopped_by_user', 'route_conflict', 'consent_required'].includes(error?.code)) throw error;
        const { candidate } = await chooseRoute({ gozar, query });
        const approval = approvalFor(candidate);
        // The token inside is good for one use, so the typed answer counts for this address, this provider and this one approval.
        const digest = createHash('sha256').update(JSON.stringify(['open-address', origin, target, candidate.providerId, approval])).digest('hex');
        await requireHuman({ digest, what: `open ${origin} again`, human,
          preview: [`Public address: ${origin}`, 'If you go on, this computer can be reached from the internet at this address again.', ...describeCandidate(candidate), ...describeDisclosure(candidate), `Digest: ${digest}`].join('\n') });
        approvalSent = true;
        view = await gozar.ensureRoute({ ...query, approval, reconsent: true });
      }
    }
    // A pause cut off halfway can hide a change in terms until the pause finishes.
    if (review || addressProblem(view, saved.target) === 'terms') {
      approvalSent = true;
      view = await reviewTerms(gozar, view, query, human);
    }
  } catch (error) {
    if (String(error.code).startsWith('human_')) throw error;
    // The provider can have made the entry although its answer never came.
    const now = await readAddress(gozar, saved).then(found => addressProblem(found, saved.target), failed => isRemovedAddress(failed, saved.handle) ? 'closed' : null);
    const fail = message => { throw Object.assign(new Error(message, { cause: error }), { code: error.code }); };
    if (error.code === 'consent_mismatch') fail(addressText({ state: approvalSent ? 'terms_while_asking' : 'terms', origin, stop }, home));
    // Asking once more would end the same way: Gozar compares its old record with an entry that its provider now describes differently.
    if (error.code === 'route_conflict' && approvalSent && now === 'closed') fail(addressText({ state: 'refused_approved', origin, stop }, home));
    if (now === 'closed' || !now) throw refused(error, now ? 'Dalan did not open the public address.' : `Dalan cannot tell whether the public address ${origin} is open now. dalan status shows it when Dalan can look again.`);
    if (!OPENS.includes(now)) fail(addressText({ state: now, origin, stop }, home));
    if (error.code === 'cleanup_debt') fail(addressText({ state: 'blocked', origin, stop }, home));
    fail(`${refused(error, 'Dalan did not open the public address.').message} ${addressText({ state: now, origin }, home)}`);
  }
  if (view.origin !== origin) throw new RouteError('address_changed', 'Gozar returned a different address. Dalan did not take it over.');
  keep(view);
  if (addressProblem(view, saved.target) === 'terms') throw new Error(addressText({ state: 'terms', origin, stop }, home));
  const published = isPublished(view);
  // Another handle means that it was opened anew, also when somebody paused it only now and no question was due.
  if (unconfirmed && JSON.stringify(view.handle) === before) {
    out(published ? `The public address ${origin} is open. Gozar has just confirmed it.`
      : `Dalan cannot tell right now whether the public address ${origin} is open (${view.state}). Try again in a moment.`);
    return { origin, opened: false, published };
  }
  out(published ? `The public address ${origin} is open again. Dalan notices it within a few seconds.`
    : `The public address ${origin} is open again, but Gozar has not confirmed yet that it reaches Dalan. dalan status shows when it does.`);
  return { origin, opened: true, published };
}

function refused(error, now) {
  if (!error?.code || String(error.code).startsWith('human_')) return error;
  const { line, fix } = explainRouteError(error);
  return Object.assign(new Error(`${now} ${[line, fix].filter(Boolean).join(' ')}`, { cause: error }), { code: error.code });
}
