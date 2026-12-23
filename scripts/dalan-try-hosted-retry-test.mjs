// `dalan try --public` when the public relay or the network does not confirm the link in time: the one automatic second
// try, which states lead to it, and what the person is told. The same fakes as dalan-try-hosted-test.mjs.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as tryHostedInternals from '../src/try-hosted.mjs';
import { describeTryError } from '../src/try.mjs';
import { unconfirmedRoutes, unconfirmedRun, count, serverLog, assertNoSecretPath, ended, noSecondTry } from '../src/test-support/try-hosted-unconfirmed.mjs';
import { hostedRun } from '../src/test-support/try-hosted-world.mjs';

test('a late confirmation is waited for, and the server log says what the route check saw', async () => {
  const run = await unconfirmedRun('late-proof', ['late']);
  try {
    await run.handoff();
    assert.equal(run.route.started, 1);
    assert.doesNotMatch(run.out, /trying once more/);
    const log = serverLog(run);
    assert.match(log, /route check \+[\d.]+s \S+: gozar state=unverified verification=unverified published=no/);
    assert.match(log, /seen from this computer: DNS 1 addresses in \d+ ms; HTTPS HTTP \d+ in \d+ ms/);
    assert.match(log, /gozar state=usable verification=verified published=yes/);
    assertNoSecretPath(run);
  } finally { await run.close(); }
});

test('an unconfirmed link is closed and tried once more without a second question, and the second try works', async () => {
  const run = await unconfirmedRun('second-works', ['never', 'ok']);
  try {
    const { url } = await run.handoff();
    assert.equal(count(run.out, 'did not confirm the link, so Dalan closed it and is trying once more'), 1);
    assert.equal(run.route.started, 2);
    assert.equal(run.route.stopped, 1, 'the first route is closed before the second is used');
    assert.equal(count(run.out, 'Use this route\\?'), 1, 'consent is asked once');
    assert.equal(new URL(url).host, run.route.hosts[1], 'the link is the second route');
    assert.match(serverLog(run), /gozar did not confirm the same public address before the handoff deadline/, 'the first try stays in the log');
    assertNoSecretPath(run);
  } finally { await run.close(); }
  assert.equal(run.route.stopped, 2);
});

test('when neither try is confirmed, one sentence and the two commands, and nothing about an old link', async () => {
  const run = await unconfirmedRun('never-confirmed', ['never', 'never']);
  const result = await run.finished;
  assert.equal(result.error?.message, tryHostedInternals.NOT_CONFIRMED_TWICE);
  const printed = await describeTryError(result.error, run.errorContext);
  const lines = printed.split('\n').map(line => line.trim()).filter(Boolean);
  assert.equal(lines[0], tryHostedInternals.NOT_CONFIRMED_TWICE);
  assert.deepEqual(lines.filter(line => /\b(try|cat)\b.*(--|server\.log)/.test(line)).map(line => /try --local/.test(line) ? 'local' : /try --public/.test(line) ? 'again' : line), ['again', 'local'], printed);
  assert.doesNotMatch(printed, /old connector|Read the log|Retry this home/);
  assert.doesNotMatch(run.out, /Connector name:/);
  assert.equal(count(run.out, 'trying once more'), 1);
  assert.equal(run.route.started, 2, 'there is no third try');
  assert.equal(run.route.stopped, 2);
});

test('a second route that cannot be closed keeps its warning', async () => {
  const fake = unconfirmedRoutes(['never', 'never']);
  let closes = 0;
  const gozarFor = base => { const wrapped = fake.gozarFor(base); return { ...wrapped, closeRoute: async request => {
    if (++closes > 1) throw Object.assign(new Error('synthetic close failure'), { code: 'cleanup_debt' });
    return base.closeRoute(request);
  } }; };
  const run = await hostedRun('second-debt', { clock: fake.clock, probeMs: 250, lookup: fake.lookup, fetchImpl: fake.fetchImpl, gozarFor });
  const result = await run.finished;
  assert.equal(result.error?.code, 'cleanup_debt', result.error?.message);
  assert.match(run.out, /public-route cleanup is unconfirmed/);
});

test('a second try that the relay refuses ends with the same sentence and no third try', async () => {
  let exposes = 0;
  const fake = unconfirmedRoutes(['never']);
  const gozarFor = base => {
    const wrapped = fake.gozarFor(base);
    return { ...wrapped, expose: async request => {
      const view = await wrapped.expose(request);
      // As the real Gozar does it: the route exists, fails its check, and the error names it.
      if (++exposes > 1) throw refusal(view);
      return view;
    } };
  };
  const run = await hostedRun('second-refused', { clock: fake.clock, probeMs: 250, lookup: fake.lookup, fetchImpl: fake.fetchImpl, gozarFor });
  const result = await run.finished;
  assert.equal(result.error?.message, tryHostedInternals.NOT_CONFIRMED_TWICE);
  assert.equal(exposes, 2);
  assert.doesNotMatch(run.out, /Connector name:/);
});

// ---- the second try happens for one state only: the route lives, the yes stands, the address is ours, and it is late ----
const refusal = route => Object.assign(new Error('The route did not pass publication validation and was withdrawn'), { code: 'verification_failed', route });
for (const [name, atRead] of [
  ['the consent was withdrawn', view => ({ ...view, consentChange: { reason: 'consent-changed' } })],
  ['the route is being stopped', view => ({ ...view, state: 'releasing' })],
  ['the route has another address', view => ({ ...view, origin: 'https://other.route.invalid' })],
  ['the handle is another generation', view => ({ ...view, handle: { ...view.handle, generation: 2 } })],
  ['Gozar says something Dalan does not know', view => ({ ...view, state: 'paused-by-policy' })],
  ['cleanup of the route is owed', view => ({ ...view, cleanup: { state: 'unconfirmed' } })],
  ['the status cannot be read', () => { throw new Error('synthetic status failure'); }],
]) {
  test(`no second route when ${name} at the deadline`, async () => {
    const run = await unconfirmedRun(`one-route-${name.replace(/\W+/g, '-').slice(0, 30)}`, ['never', 'ok'], { read: { atRead } });
    try {
      const result = await ended(run);
      assert.equal(result.error?.message, 'Gozar did not verify the same public address before the handoff deadline.');
      noSecondTry(run);
    } finally { await run.close(); }
  });
}

test('no second route when the address no longer answers as this bridge at the deadline', async () => {
  let late = false;
  const fake = unconfirmedRoutes(['never', 'ok'], { onDeadline: () => { late = true; } });
  const fetchImpl = (input, init) => late && String(input).includes('/.well-known/oauth-protected-resource/')
    ? Promise.resolve(Response.json({ resource: 'https://other.example/mcp', authorization_servers: [] })) : fake.fetchImpl(input, init);
  const run = await hostedRun('one-route-identity', { clock: fake.clock, probeMs: 250, lookup: fake.lookup, fetchImpl, gozarFor: fake.gozarFor });
  try { assert.match((await ended(run)).error?.message ?? '', /did not verify the same public address/); noSecondTry(run); }
  finally { await run.close(); }
});

test('no second route when Gozar refuses the first one', async () => {
  let exposes = 0;
  const gozarFor = base => ({ ...base, expose: async request => { exposes++; throw refusal(await base.expose(request)); } });
  const run = await hostedRun('one-route-refused', { gozarFor });
  assert.match((await run.finished).error?.message ?? '', /did not pass Gozar's check/);
  assert.equal(exposes, 1);
  assert.doesNotMatch(run.out, /trying once more/);
});

// ---- the first wait has the same deadline and the same judgement ----------------------------------------------------------
const NOT_PROVEN = /Gozar could not prove that the route reaches this bridge/;
test('a route still unconfirmed when the first wait ends is closed and tried once more, and the second works', async () => {
  const run = await unconfirmedRun('first-wait-second-works', ['unpublished', 'ok']);
  try {
    const { url } = await run.handoff();
    assert.equal(count(run.out, 'trying once more'), 1);
    assert.equal(new URL(url).host, run.route.hosts[1], 'the link is the second route');
    assert.equal(count(run.out, 'Use this route\\?'), 1);
    assert.doesNotMatch(run.out, /Next:/, 'no hint to check by hand an address Dalan is about to close');
  } finally { await run.close(); }
});

for (const [name, read] of [
  ['the consent is withdrawn while it waits', { atWatch: view => ({ ...view, consentChange: { reason: 'consent-changed' } }) }],
  ['Gozar is uncertain about the route', { atWatch: view => ({ ...view, state: 'uncertain' }) }],
  ['the consent is withdrawn when the wait ends', { atRead: view => ({ ...view, consentChange: { reason: 'consent-changed' } }) }],
  ['Gozar says something Dalan does not know when the wait ends', { atRead: view => ({ ...view, state: 'paused-by-policy' }) }],
]) {
  test(`no second route from the first wait when ${name}`, async () => {
    const run = await unconfirmedRun(`first-wait-${name.replace(/\W+/g, '-').slice(0, 30)}`, ['unpublished', 'ok'], { read });
    try {
      assert.match((await ended(run)).error?.message ?? '', NOT_PROVEN);
      noSecondTry(run);
    } finally { await run.close(); }
  });
}

for (const behaviours of [['unpublished', 'unpublished'], ['unpublished', 'never'], ['never', 'unpublished']]) {
  test(`a second failure ends with the one sentence (${behaviours.join(', then ')})`, async () => {
    const run = await unconfirmedRun(`twice-${behaviours.join('-')}`, behaviours);
    // A rejected run is what \`dalan try\` turns into exit code 1.
    const result = await run.finished;
    assert.equal(result.error?.message, tryHostedInternals.NOT_CONFIRMED_TWICE);
    assert.equal(run.route.started, 2);
    assert.equal(run.route.stopped, 2);
    assert.doesNotMatch(run.out, /Connector name:/);
  });
}

test('Ctrl-C during the second try stops it and removes its route', async () => {
  const run = await unconfirmedRun('stop-second', ['never', 'never']);
  await run.until(/trying once more/);
  await run.until(/trying once more[\s\S]*metadata verified/);
  const result = await run.close();
  assert.equal(result.error, undefined, result.error?.message);
  assert.doesNotMatch(run.out, /no link was handed out|Connector name:/);
  assert.equal(run.route.started, 2);
  assert.equal(run.route.stopped, 2);
  assert.match(run.out, /Public route removed\. Bridge stopped\./);
});
