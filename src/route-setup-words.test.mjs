import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { describeSetupOffer, setupNotTaken } from './gozar-routes.mjs';
import { runRouteSetup } from './route-setup.mjs';

const DISCLOSURE = 'Publish this service over HTTPS on the first free port.';

// Three steps as a provider gives them: one that does something, then two that the person follows.
function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'dalan-setup-words-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const scope = { providerId: 'fixture', scopeId: 'scope', configurationRevision: 1, registryId: 'registry' };
  const steps = [
    { id: 'start', kind: 'gozar-runs', person: { title: 'Set up Example', obtainHelp: null }, label: 'Set up Example', instructions: 'Check the installed CLI.', permission: 'Read the setup' },
    { id: 'install', kind: 'instructions', person: { title: 'Install Example', obtainHelp: 'Download the app and open it.' }, label: 'Install Example', instructions: 'Install the signed artifact on this host.', obtainUrl: 'https://example.test/download', href: 'https://example.test/download', permission: 'Install Example' },
    { id: 'plain', kind: 'instructions', label: 'A step without a person\'s words', instructions: 'Follow the manual.', permission: 'Follow' },
  ];
  let at = 0;
  const approvals = [];
  const view = operationId => ({ scope, operationId, revision: at, state: 'blocked', resources: [], evidence: { known: false, reason: 'setup-evidence-unavailable' },
    nextAction: steps[at] && { ...steps[at], digest: `d${at}`, disclosure: { revision: '1', text: DISCLOSURE, links: [{ href: 'https://example.test/terms' }] },
      step: { permission: { label: steps[at].permission } }, consent: { facts: [{ label: 'Payload readers', known: true, value: 'only this computer' }], consentFactsDigest: 'f', scope: { ...scope, operation: { id: operationId, revision: at } } } } });
  const gozar = { async readSetupOperation(ref) { return view(ref.operationId); },
    async runSetupAction(command) { approvals.push(command.approval.digest); at++; return view(command.operationId); } };
  const said = [], asked = [];
  const run = answers => runRouteSetup({ gozar, candidate: { providerId: 'fixture', setup: { state: 'action-required' } }, home, env: { XDG_CONFIG_HOME: home },
    say: line => said.push(line), ask: async question => { asked.push(question); return answers.shift() ?? 'n'; } });
  return { run, said, asked, approvals };
}

test('address setup shows a person\'s words, and the terms once', async t => {
  const { run, said, asked, approvals } = fixture(t);
  assert.equal(await run(['y', 'y', 'n']), false);
  const text = said.join('\n');
  assert.match(text, /Install Example\nDownload the app and open it\.\nhttps:\/\/example\.test\/download\n/);
  assert.doesNotMatch(text, /signed artifact/, 'the technical words of a step that has a person\'s words are left out');
  assert.equal(text.split('https://example.test/download').length, 2, 'the link stands once');
  for (const covered of [DISCLOSURE, 'https://example.test/terms', 'Payload readers: only this computer']) assert.equal(said.filter(line => line === covered).length, 1, covered);
  assert.ok(said.indexOf(DISCLOSURE) < said.indexOf('Install Example'), 'the terms stand before the first approval');
  assert.deepEqual(asked, ['Approve "Read the setup"? [y/N] ', 'Done? Type y, and Dalan looks again. [y/N] ', 'Done? Type y, and Dalan looks again. [y/N] ']);
  assert.deepEqual(approvals, ['d0', 'd1']);
  assert.match(text, /A step without a person's words\nFollow the manual\./, 'a step without such words keeps the provider\'s own');
  assert.equal(said.filter(line => /Evidence unknown/.test(line)).length, 1, 'only the step without a person\'s words says its raw state');
});

test('the offer before the setup says what the address gives, costs and needs', () => {
  const candidate = { properties: { cost: { summary: 'Free plan' } }, display: { label: 'Example Funnel', needs: 'Its app.', person: { sentenceName: 'Example', address: 'You get an address that stays the same.', cost: 'It is free and needs an account.', needs: 'The app, signed in.', readers: 'Example cannot read it.' } } };
  const text = describeSetupOffer(candidate).join('\n');
  for (const part of ['set one up with Example.', 'stays the same', 'needs an account', 'The app, signed in.', 'cannot read it', 'answer n']) assert.ok(text.includes(part), part);
  assert.match(describeSetupOffer({ ...candidate, display: { label: 'Example Funnel', needs: 'Its app.', person: null } }).join('\n'), /Example Funnel\. Cost: Free plan\nIts app\./);
  const refused = setupNotTaken(candidate);
  assert.equal(refused.noRoute, true);
  assert.deepEqual(refused.lacksOnlySetup.map(p => [p.label, p.cost]), [['Example', 'It is free and needs an account.']]);
});
