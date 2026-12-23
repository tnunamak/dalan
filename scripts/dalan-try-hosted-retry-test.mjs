// `dalan try --public` when the public relay or the network does not confirm the link in time: what the server log
// says, the one automatic second try, and what the person is told. The same fakes as dalan-try-hosted-test.mjs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import * as tryHostedInternals from '../src/try-hosted.mjs';
import { hostedRun, sleepMs, URL_LINE } from '../src/test-support/try-hosted-world.mjs';

// ---- the relay does not confirm the address in time --------------------------------------------------------------------
// One behaviour per route Gozar starts. `ok` leaves the fake alone. `late` and `never` let the first confirmation through,
// as the real relay does, and then the watch shows the address as not confirmed: for a moment, or for good.
function unconfirmedRoutes(behaviours) {
  const routes = [], seen = [], probed = Promise.withResolvers();
  const gozarFor = base => ({ ...base, watchRoutes: async function* (request) {
    if (!routes.includes(request.handle.id)) routes.push(request.handle.id);
    const behaviour = behaviours[routes.indexOf(request.handle.id)] ?? 'ok';
    let watches = 0;
    for await (const event of base.watchRoutes(request)) {
      // The first watch of a route is the wait for publication; the second is the one the handoff depends on.
      watches = seen.filter(id => id === request.handle.id).length;
      seen.push(request.handle.id);
      if (behaviour === 'ok' || watches === 0) { yield event; continue; }
      yield { ...event, route: { ...event.route, state: 'unverified', published: null, verification: { ...event.route.verification, status: 'unverified' } } };
      // Late: confirmed only after Dalan has looked from outside once, so no timer is involved.
      if (behaviour === 'late') { await probed.promise; yield { ...event, type: 'changed', sequence: event.sequence + 1 }; }
    }
  } });
  const urls = [];
  const fetchImpl = (input, init) => {
    const url = String(input?.url ?? input);
    urls.push(url);
    const answer = fetch(input, init);
    if (init?.headers?.connection === 'close') void answer.finally(probed.resolve).catch(() => {});
    return answer;
  };
  const secrets = () => [...new Set(urls.flatMap(url => url.match(/[0-9a-f]{64}/g) ?? []))];
  const lookup = async () => [{ address: '203.0.113.7', family: 4 }];
  // The handoff deadline has come for a route that is never confirmed, and is far off for any other.
  const clock = { now: () => performance.now(), sleep: sleepMs, timeout: ms => behaviours[routes.length - 1] === 'never' ? AbortSignal.abort() : AbortSignal.timeout(ms) };
  return { gozarFor, fetchImpl, lookup, secrets, clock };
}
const unconfirmedRun = (name, behaviours, options = {}) => {
  const fake = unconfirmedRoutes(behaviours);
  return hostedRun(name, { clock: fake.clock, probeMs: 250, fetchImpl: fake.fetchImpl, lookup: fake.lookup, gozarFor: fake.gozarFor, ...options }).then(run => Object.assign(run, { secrets: fake.secrets }));
};
const count = (text, pattern) => text.match(new RegExp(pattern, 'g'))?.length ?? 0;
const serverLog = run => fs.readFileSync(path.join(run.home, 'server.log'), 'utf8');
function assertNoSecretPath(run) {
  const secrets = run.secrets();
  assert.ok(secrets.length, 'the trial used a secret path');
  const log = serverLog(run);
  for (const secret of secrets) {
    assert.ok(!log.includes(secret), 'the server log never holds the secret path');
    for (const line of run.out.split('\n').filter(line => line.includes(secret))) assert.match(line, URL_LINE, 'only the handoff line shows the secret path');
  }
}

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

test('when neither try is confirmed, one sentence says what happened and what to do', async () => {
  const run = await unconfirmedRun('never-confirmed', ['never', 'never']);
  const result = await run.finished;
  assert.equal(result.error?.message, tryHostedInternals.relayFailure(`node ${run.errorContext.shellCli}`));
  assert.equal(result.error.tryKind, 'route');
  assert.doesNotMatch(run.out, /Connector name:/);
  assert.equal(count(run.out, 'trying once more'), 1);
  assert.equal(run.route.started, 2, 'there is no third try');
  assert.equal(run.route.stopped, 2);
});

test('a second try that the relay refuses ends with the same sentence and no third try', async () => {
  let exposes = 0;
  const fake = unconfirmedRoutes(['never']);
  const gozarFor = base => {
    const wrapped = fake.gozarFor(base);
    return { ...wrapped, expose: async request => {
      const view = await wrapped.expose(request);
      // As the real Gozar does it: the route exists, fails its check, and the error names it.
      if (++exposes > 1) throw Object.assign(new Error('The route did not pass publication validation and was withdrawn'), { code: 'verification_failed', route: view });
      return view;
    } };
  };
  const run = await hostedRun('second-refused', { clock: fake.clock, probeMs: 250, fetchImpl: fake.fetchImpl, gozarFor });
  const result = await run.finished;
  assert.match(result.error?.message ?? '', /did not confirm the link, so no link was handed out; start the trial again later, or run `.+ try --local`/);
  assert.equal(exposes, 2);
  assert.doesNotMatch(run.out, /Connector name:/);
});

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
