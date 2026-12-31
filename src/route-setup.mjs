import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { writeAtomic } from './as-files.mjs';
import { describeFacts, describeSetupOffer, OWNER, setupNotTaken } from './gozar-routes.mjs';
import { terminalSafe } from './terminal-safe.mjs';

const cleanupPurposes = new Set(['reconcile', 'stop-connector', 'remove-resource', 'revoke-credential', 'disconnect']);
const setupComplete = view => view.state === 'complete' &&
  !view.resources.some(resource => !resource.presence.known && resource.ownership !== 'foreign');
const yes = answer => /^y(es)?$/i.test(String(answer ?? '').trim());

function refDirectory(env) {
  return path.join(env.XDG_CONFIG_HOME || path.join(env.HOME || os.homedir(), '.config'), 'dalan', 'route-setup');
}

function referencePath(env, home, providerId) {
  const key = createHash('sha256').update(JSON.stringify([home, providerId])).digest('hex');
  return path.join(refDirectory(env), key + '.json');
}

function reserveReference(file, home, providerId) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { mode: 0o700, recursive: true });
  if (!fs.existsSync(file)) {
    const staged = path.join(dir, randomUUID());
    try {
      writeAtomic(staged, JSON.stringify({ home, owner: OWNER, providerId, operationId: randomUUID() }));
      try { fs.linkSync(staged, file); } catch (error) { if (error.code !== 'EEXIST') throw error; }
      const fd = fs.openSync(dir, 'r');
      try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    } finally { fs.rmSync(staged, { force: true }); }
  }
  const ref = readReference(file);
  if (ref.home !== home || ref.providerId !== providerId) throw new Error('The saved Gozar setup reference has a different scope.');
  return ref;
}

function readReference(file) {
  const ref = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (ref.owner !== OWNER || typeof ref.home !== 'string' || !path.isAbsolute(ref.home) ||
      typeof ref.providerId !== 'string' || typeof ref.operationId !== 'string') throw new Error('Invalid Gozar setup reference.');
  return ref;
}

export function muteableTerminal(input, output) {
  const terminal = Boolean(input.isTTY && output.isTTY);
  let muted = false;
  return {
    terminal,
    output: terminal ? Object.assign(new Writable({
      write(chunk, _encoding, done) { if (!muted) output.write(chunk); done(); },
    }), { columns: output.columns, isTTY: true }) : undefined,
    mute(value) { muted = value; },
  };
}

// The words of one step. The person's words from Gozar come first and say what to do and where. The provider's own words follow as
// details: they carry the exact command, record name or warning. What an approval covers (the disclosure, its links and the consent
// facts) is left out only when the step just before showed exactly the same. Returns that block for the next step.
function showAction(view, say, before) {
  const action = view.nextAction, { person, step } = action;
  if (person) { say(''); say(person.title); if (person.obtainHelp && !step.browser) say(person.obtainHelp); }
  else say(action.label);
  const details = new Set([action.instructions, action.help, action.obtainUrl, !step.browser && action.href]);
  for (const line of details) if (line && line !== person?.obtainHelp) say(line);
  const terms = [action.disclosure.text, ...action.disclosure.links.map(link => link.href), ...describeFacts(action.consent.facts)].filter(Boolean);
  const block = JSON.stringify(terms);
  if (block !== before) for (const line of terms) say(line);
  for (const line of [...(action.effects?.writes ?? []), ...(action.effects?.networkOrigins ?? [])]) say(line);
  if (action.artifact) say(`Software artifact SHA-256 ${action.artifact.sha256}`);
  if (action.effects?.requiresPrivilege) say('This effect requires elevated privileges.');
  if (action.effects?.restartRequired) say('This effect requires a restart.');
  if (step.resourceHandle) say(`Resource reference ${step.resourceHandle}`);
  for (const [index, option] of (step.options ?? []).entries()) say(`${index + 1}. ${option.label}`);
  return block;
}

// Instructions and links are for the person to follow: Dalan only looks again afterwards. Every other step does something, so the
// question names exactly what the person allows.
const followed = action => action.kind === 'instructions' || (action.kind === 'open-url' && !action.step.browser);
function stepQuestion(action) {
  if (followed(action)) return 'Done? Type y, and Dalan looks again. [y/N] ';
  if (action.kind === 'open-url') return `Approve "${action.step.permission.label}" and show the link for your browser? [y/N] `;
  return `Approve "${action.step.permission.label}"? [y/N] `;
}

async function drive({ gozar, ref, view, say, ask, askSecret, handoff, cancelling }) {
  // Cancellation offers are separate decisions, including disconnect versus remote revocation.
  // The state can change while the person reads. Gozar then refuses the answer to the old step; the new step gets its own question.
  let refused = false;
  const answer = async command => {
    try { return await gozar.runSetupAction(command); }
    catch (error) {
      if (error?.code !== 'consent_mismatch') throw error;
      const now = await gozar.readSetupOperation(ref);
      if (now.revision === command.expectedSetupRevision) throw Object.assign(new Error('This setup step changed while you answered. Nothing was done. Run the same command again.', { cause: error }), { code: error.code });
      say('This step changed while you answered, so nothing was done.');
      refused = true;
      return now;
    }
  };
  let terms, attempted = false;
  for (;;) {
    // A step with a person's words says itself where the setup stands, except when something went wrong or an attempt did not finish it.
    if (cancelling || !view.nextAction?.person || attempted || ['cancelled', 'denied', 'expired'].includes(view.state)) {
      say(`Gozar setup is ${view.state}.`);
      say(view.evidence.known ? view.evidence.value.summary : `Evidence unknown (${view.evidence.reason}).`);
    }
    for (const resource of view.resources) {
      say(`${resource.label} (${resource.ownership}): ${resource.presence.known ? resource.presence.value ? 'present' : 'absent' : 'presence unknown'}, removal ${resource.removal}.`);
    }
    const action = view.nextAction;
    if (view.operationId !== ref.operationId || view.scope.providerId !== ref.providerId) throw new Error('The Gozar setup offer does not match the retained operation.');
    if (!cancelling && setupComplete(view)) return view;
    if (!action || (cancelling && !cleanupPurposes.has(action.step.purpose)) ||
        (!cancelling && ['cancelled', 'expired', 'denied'].includes(view.state))) return view;
    const scopeReview = action.consent.scope;
    if (scopeReview.operation?.id !== ref.operationId || scopeReview.operation.revision !== view.revision ||
        scopeReview.configurationRevision !== view.scope.configurationRevision || scopeReview.scopeId !== view.scope.scopeId ||
        scopeReview.providerId !== view.scope.providerId || scopeReview.registryId !== view.scope.registryId || scopeReview.draftId !== view.scope.draftId) {
      throw new Error('The Gozar approval does not match the current setup offer.');
    }
    terms = showAction(view, say, terms);
    if (!ask || !yes(await ask(stepQuestion(action)))) return view;
    const approval = { kind: 'setup', digest: action.digest, disclosureRevision: action.disclosure.revision, consentFactsDigest: action.consent.consentFactsDigest };
    const scope = { ...ref, ...(view.scope.draftId && { draftId: view.scope.draftId }), expectedConfigurationRevision: view.scope.configurationRevision };
    const command = { ...scope, expectedSetupRevision: view.revision, actionId: action.id, approval };
    let next;
    if (action.kind === 'open-url' && action.step.browser) {
      if (!handoff) return view;
      const interactive = await gozar.readSetupOperation({ ...ref, includeBrowserHandoff: true });
      if (interactive.revision !== view.revision || interactive.nextAction?.consent.consentFactsDigest !== approval.consentFactsDigest) {
        view = await gozar.readSetupOperation(ref);
        continue;
      }
      if (interactive.nextAction.href) await handoff(interactive.nextAction.href);
      if (!yes(await ask('Finished in the browser? Type y, and Dalan looks again. [y/N] '))) return view;
      next = await gozar.readSetupOperation(ref);
    } else if (action.kind === 'provide-secret') {
      if (!askSecret) { say('Open Dalan in a private interactive terminal to enter the credential.'); return view; }
      const bytes = await askSecret(action.secretLabel ?? action.label);
      if (!bytes?.length) return view;
      let stored;
      try {
        stored = await gozar.storeSecret({ ...scope, inputId: action.inputId, scopeId: view.scope.scopeId, bytes });
      } finally { bytes.fill(0); }
      try { next = await answer({ ...command, secretHandle: stored.handle }); }
      finally {
        // Delete unused intake, including refusals. Gozar protects the handles already referenced by the operation or configuration.
        try { await gozar.discardSecret({ home: ref.home, handle: stored.handle }); }
        catch (error) {
          if (error?.code !== 'secret_in_use') {
            // Disposal is separate from the step result. Do not expose backend details or claim deletion.
            try { say('Unused setup input cleanup is unconfirmed.'); } catch { /* Reporting cannot replace the step outcome. */ }
          }
        }
      }
    } else if (action.kind === 'provide-value') {
      const options = action.step.options;
      const typed = await ask(options ? `Type the number of your choice (1-${options.length}): ` : `${action.valueLabel ?? action.label}: `);
      if (!typed) return view;
      const value = options ? options[Number(typed) - 1]?.value : typed;
      if (!value) { say('That is not one of the numbers.'); attempted = false; continue; }
      next = await answer({ ...command, value });
    } else if (followed(action)) {
      // Only an observation: the person's word cannot complete a step, and the step they finished is already another one for Gozar.
      next = await gozar.readSetupOperation(ref);
    } else next = await answer(command);
    attempted = !followed(action) && !refused && (next.state === 'blocked' || next.nextAction?.id === action.id);
    // An attempted effect can advance the revision even when it fails. Offer it again only on a new owner invocation.
    if (!refused && next.nextAction?.id === action.id && next.nextAction.digest === action.digest && next.state === view.state) {
      say(followed(action) ? 'Dalan does not see yet that this step is done.' : next.evidence.known ? next.evidence.value.summary : 'This step did not finish.');
      return next;
    }
    refused = false;
    view = next;
  }
}

// Asked before the first step. Only a typed yes goes on; everything else leaves the computer as it was.
export async function offerRouteSetup({ candidate, say, ask }) {
  for (const line of describeSetupOffer(candidate)) say(line);
  if (!yes(await ask(`Set up ${candidate.display.person?.sentenceName ?? candidate.display.label} now? [y/N] `))) throw setupNotTaken(candidate);
}

export async function runRouteSetup({ gozar, candidate, home, env, ...interaction }) {
  const file = referencePath(env, home, candidate.providerId);
  if (candidate.setup.state === 'ready' && !fs.existsSync(file)) return true;
  const ref = reserveReference(file, home, candidate.providerId);
  let view;
  try { view = await gozar.readSetupOperation(ref); }
  catch (error) {
    if (error.code !== 'route_not_found') throw error;
    const initial = candidate.setup.actions[0];
    if (!initial) throw Object.assign(new Error('No initial Gozar setup action is available; refresh the setup status before trying again.'),
      { code: 'setup_initial_action_unavailable' });
    view = await gozar.runSetupAction({ ...ref, expectedSetupRevision: 0,
      expectedConfigurationRevision: candidate.configuration.revision, actionId: initial.id });
  }
  interaction.say(`Setup operation ${ref.operationId} (you need this number only to cancel the setup).`);
  view = await drive({ gozar, ref, view, ...interaction });
  return setupComplete(view);
}

export async function cancelRouteSetup({ gozar, home, operationId, env, say, ask }) {
  const dir = refDirectory(env);
  let files;
  try { files = fs.readdirSync(dir); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    files = [];
  }
  const found = files.filter(name => /^[a-f0-9]{64}\.json$/.test(name)).flatMap(name => {
    const file = path.join(dir, name);
    // One unreadable or invalid reference must not block cancelling another operation.
    try { return [{ file, ref: readReference(file) }]; } catch { return []; }
  }).filter(({ ref }) => ref.home === home && ref.operationId === operationId);
  if (found.length !== 1) throw new Error('No exact Dalan setup reference matches that operation.');
  const { ref, file } = found[0];
  if (!ask || !yes(await ask('Cancel this Gozar setup operation? [y/N] '))) {
    say('No cancellation was requested. The local setup reference was kept.');
    return false;
  }
  const view = await drive({ gozar, ref, view: await gozar.cancelSetupOperation(ref), say, ask, cancelling: true });
  const settled = view.evidence.known && !view.nextAction && view.resources.every(resource => resource.removal === 'retained' ||
    (resource.ownership === 'owned' && resource.removal === 'confirmed' && resource.presence.known && !resource.presence.value));
  if (settled) {
    fs.unlinkSync(file);
    say('Cleanup confirmed for this setup operation. The local setup reference was removed; resources marked retained were not removed.');
  } else {
    say(`Cleanup is unconfirmed. The local setup reference was kept. Check the current Gozar setup status for operation ${ref.operationId} before requesting cleanup again.`);
  }
  return settled;
}

export const safeRouteOutput = output => line => output.write(`${terminalSafe(line)}\n`);
