import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { describeSetupOffer, setupNotTaken } from './gozar-routes.mjs';
import { offerRouteSetup, runRouteSetup } from './route-setup.mjs';

const DISCLOSURE = 'Publish this service over HTTPS on the first free port.';

// A setup as the library gives it. It looks at the computer first: a step that the person finished meanwhile is then another
// step, and an answer to the old one is refused.
function fixture(t, steps) {
  const home = mkdtempSync(join(tmpdir(), 'dalan-setup-words-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const scope = { providerId: 'fixture', scopeId: 'scope', configurationRevision: 1, registryId: 'registry' };
  let at = 0;
  const approvals = [], said = [], asked = [];
  const view = operationId => { const s = steps[at]; return { scope, operationId, revision: at, state: s?.state ?? (s ? 'blocked' : 'complete'), resources: [],
    evidence: s?.why ? { known: true, value: { summary: s.why } } : { known: false, reason: 'setup-evidence-unavailable' },
    nextAction: s && { ...s, digest: `d${at}`, disclosure: { revision: '1', text: s.terms ?? DISCLOSURE, links: [{ href: 'https://example.test/terms' }] },
      step: { permission: { label: s.permission }, options: s.options }, consent: { facts: [{ label: 'Payload readers', known: true, value: 'only this computer' }], consentFactsDigest: 'f', scope: { ...scope, operation: { id: operationId, revision: at } } } } }; };
  const gozar = { async readSetupOperation(ref) { return view(ref.operationId); },
    async runSetupAction(command) {
      if (command.expectedSetupRevision !== at) throw Object.assign(new Error('consent mismatch'), { code: 'consent_mismatch' });
      if (steps[at].kind === 'gozar-runs' || command.value === steps[at].options?.[0].value) { approvals.push(steps[at].id); at++; }
      return view(command.operationId);
    } };
  // `finish`: the person did the step before the answer.
  const run = answers => runRouteSetup({ gozar, candidate: { providerId: 'fixture', setup: { state: 'action-required' } }, home, env: { XDG_CONFIG_HOME: home },
    say: line => said.push(line), ask: async question => { asked.push(question); const next = answers.shift() ?? 'n'; if (next !== 'finish') return next; at++; return 'y'; } });
  return { run, said, asked, approvals };
}

const start = { id: 'start', kind: 'gozar-runs', person: { title: 'Set up Example', obtainHelp: null }, label: 'Set up Example', instructions: 'Check the app.', permission: 'Read the setup' };
const install = { id: 'install', kind: 'instructions', person: { title: 'Install Example', obtainHelp: 'Download the app and open it.' }, label: 'Install Example', instructions: 'Use the signed package.', obtainUrl: 'https://example.test/download', href: 'https://example.test/download', permission: 'Install Example' };
const signIn = { id: 'login', kind: 'gozar-runs', person: { title: 'Sign in to Example', obtainHelp: 'Sign in with your account.' }, label: 'Sign in', help: 'If it refuses, run: sudo example allow USER', permission: 'Start the sign-in' };

test('a step that the person finished leads to the next one', async t => {
  const { run, said, asked, approvals } = fixture(t, [start, install, signIn]);
  assert.equal(await run(['y', 'finish', 'y']), true);
  assert.deepEqual(approvals, ['start', 'login']);
  assert.deepEqual(asked, ['Approve "Read the setup"? [y/N] ', 'Done? Type y, and Dalan looks again. [y/N] ', 'Approve "Start the sign-in"? [y/N] ']);
  const text = said.join('\n');
  assert.match(text, /Install Example\nDownload the app and open it\.\nUse the signed package\.\nhttps:\/\/example\.test\/download\n/);
  assert.match(text, /sudo example allow USER/, 'the command that helps when a step refuses stays on the screen');
  for (const covered of [DISCLOSURE, 'https://example.test/terms', 'Payload readers: only this computer']) assert.equal(said.filter(line => line === covered).length, 1, covered);
  assert.ok(said.indexOf(DISCLOSURE) < said.indexOf('Install Example'), 'the terms stand before the first approval');
});

test('a step that is not done yet says so and ends without an approval', async t => {
  const { run, said, approvals } = fixture(t, [install, signIn]);
  assert.equal(await run(['y']), false);
  assert.equal(said.at(-1), 'Dalan does not see yet that this step is done.');
  assert.deepEqual(approvals, []);
});

test('a step that changes while the person answers gets its own question', async t => {
  const { run, said, asked, approvals } = fixture(t, [start, signIn]);
  assert.equal(await run(['finish', 'n']), false);
  assert.deepEqual(approvals, [], 'the yes to the old step approves nothing new');
  assert.ok(said.includes('This step changed while you answered, so nothing was done.'));
  assert.equal(asked.at(-1), 'Approve "Start the sign-in"? [y/N] ');
});

test('a wrong number is asked again, and an answer in time is used', async t => {
  const choose = { id: 'node', kind: 'provide-value', label: 'Choose', valueLabel: 'Computer', permission: 'Use this computer', options: [{ label: 'host (account)', value: 'node-1' }] };
  const { run, said, asked } = fixture(t, [choose]);
  assert.equal(await run(['y', 'host', 'y', '1']), true);
  assert.ok(said.includes('1. host (account)') && said.includes('That is not one of the numbers.'));
  assert.equal(asked[1], 'Type the number of your choice (1-1): ');
});

test('terms that change are shown again, also when they change back', async t => {
  const { run, said } = fixture(t, [start, { ...signIn, terms: 'Other terms.' }, { ...signIn, id: 'again' }]);
  await run(['y', 'y', 'n']);
  assert.deepEqual(said.filter(line => line === DISCLOSURE || line === 'Other terms.'), [DISCLOSURE, 'Other terms.', DISCLOSURE]);
});

test('a refused step and an expired sign-in say why', async t => {
  const refused = fixture(t, [signIn, { ...signIn, why: 'Access denied.' }]);
  await refused.run(['y', 'n']);
  assert.ok(refused.said.includes('Access denied.'));
  const expired = fixture(t, [{ ...signIn, state: 'expired', why: 'The sign-in link expired.' }]);
  assert.equal(await expired.run([]), false);
  assert.ok(expired.said.includes('The sign-in link expired.'));
});

test('the offer before the setup says what the address gives, costs and needs', async () => {
  const candidate = { properties: { cost: { summary: 'Free plan' } }, display: { label: 'Example Address', needs: 'Its app.', person: { sentenceName: 'Example', address: 'You get an address that stays the same.', cost: 'It is free and needs an account.', needs: 'The app, signed in.', readers: 'Example cannot read it.' } } };
  const text = describeSetupOffer(candidate).join('\n');
  for (const part of ['set one up with Example.', 'stays the same', 'needs an account', 'The app, signed in.', 'cannot read it', 'answer n']) assert.ok(text.includes(part), part);
  assert.match(describeSetupOffer({ ...candidate, display: { label: 'Example Address', needs: 'Its app.', person: null } }).join('\n'), /Example Address\. Cost: Free plan\nIts app\./);
  for (const word of ['n', '', undefined, 'yess']) await assert.rejects(offerRouteSetup({ candidate, say() {}, ask: async () => word }), { noRoute: true, declined: true });
  await offerRouteSetup({ candidate, say() {}, ask: async question => { assert.equal(question, 'Set up Example now? [y/N] '); return 'y'; } });
  const refused = setupNotTaken(candidate);
  assert.equal(refused.noRoute, true);
  assert.deepEqual(refused.lacksOnlySetup.map(p => [p.label, p.cost]), [['Example', 'It is free and needs an account.']]);
});
