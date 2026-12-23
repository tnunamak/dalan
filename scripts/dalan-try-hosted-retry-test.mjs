// `dalan try --public` when the public relay or the network does not confirm the link in time: what the server log
// says, the one automatic second try, and what the person is told. The same fakes as dalan-try-hosted-test.mjs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import * as tryHostedInternals from '../src/try-hosted.mjs';
import { describeTryError } from '../src/try.mjs';
import { routeCheckLog } from '../src/try-route-log.mjs';
import { hostedRun, sleepMs, URL_LINE } from '../src/test-support/try-hosted-world.mjs';

// ---- the relay does not confirm the address in time --------------------------------------------------------------------
// One behaviour per route Gozar starts. `ok` leaves the fake alone. `late` and `never` let the first confirmation through,
// as the real relay does, and then the watch shows the address as not confirmed: for a moment, or for good.
const unconfirmedView = view => ({ ...view, state: 'unverified', routeState: 'detected', published: null, verification: { ...view.verification, status: 'unverified' } });
function unconfirmedRoutes(behaviours, { atRead = view => view, onDeadline = () => {} } = {}) {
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
      yield { ...event, route: unconfirmedView(event.route) };
      // Late: confirmed only after Dalan has looked from outside once, so no timer is involved.
      if (behaviour === 'late') { await probed.promise; yield { ...event, type: 'changed', sequence: event.sequence + 1 }; }
    }
  }, routeStatus: async request => {
    // What Gozar says when it is asked once more at the handoff deadline.
    const view = await base.routeStatus(request);
    return behaviours[routes.indexOf(request.handle.id)] === 'never' ? atRead(unconfirmedView(view)) : view;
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
  const clock = { now: () => performance.now(), sleep: sleepMs, timeout: ms => behaviours[routes.length - 1] === 'never' ? (onDeadline(), AbortSignal.abort()) : AbortSignal.timeout(ms) };
  return { gozarFor, fetchImpl, lookup, secrets, clock };
}
const unconfirmedRun = (name, behaviours, { read, ...options } = {}) => {
  const fake = unconfirmedRoutes(behaviours, read);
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
// The end of the run, or a link: a run that wrongly takes a second route would otherwise wait for a sign-in.
const ended = run => Promise.race([run.finished, run.until(URL_LINE).then(() => ({ handedOff: true }))]);
const noSecondTry = run => { assert.doesNotMatch(run.out, /trying once more|Connector name:/); assert.equal(run.route.started, 1, 'no second route'); };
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

// ---- the second route lives only until the first one would have ended ----------------------------------------------------
const hour = 60 * 60 * 1000;
function lateClock(fake, passed) {
  let offset = 0, first = true;
  return { ...fake.clock, now: () => performance.now() + offset, timeout: ms => { const signal = fake.clock.timeout(ms); if (first) { first = false; offset = passed; } return signal; } };
}
const lifetimes = run => run.gozar.fake.state.effects.filter(effect => effect.type === 'expose').map(effect => effect.lifetimeMs);

test('the second route gets only the time that is left of the trial', async () => {
  const fake = unconfirmedRoutes(['never', 'ok']);
  const run = await hostedRun('time-left', { clock: lateClock(fake, hour), probeMs: 250, lookup: fake.lookup, fetchImpl: fake.fetchImpl, gozarFor: fake.gozarFor });
  try {
    await run.handoff();
    const [first, second] = lifetimes(run);
    assert.equal(first, 3 * hour);
    assert.ok(second <= 2 * hour && second > 2 * hour - 120_000, `${second}`);
    assert.match(run.out, /This trial has a local shutdown limit of 2 h 00 min/);
    assert.equal(count(run.out, 'Use this route\\?'), 1, 'a shorter lifetime is what was approved');
  } finally { await run.close(); }
});

test('no second route when the time of the trial is used up', async () => {
  const fake = unconfirmedRoutes(['never', 'ok']);
  const run = await hostedRun('time-gone', { clock: lateClock(fake, 4 * hour), probeMs: 250, lookup: fake.lookup, fetchImpl: fake.fetchImpl, gozarFor: fake.gozarFor });
  try { await ended(run); noSecondTry(run); } finally { await run.close(); }
});

// ---- the yes is reused only for exactly what it was given to -------------------------------------------------------------
// The catalog carries Gozar's review as the real one does: the scope holds the port and the lifetime, and the digest covers both.
function reviewedRoutes(fake, change) {
  return base => {
    const wrapped = fake.gozarFor(base);
    let exposed = false;
    return { ...wrapped, expose: request => { exposed = true; return wrapped.expose({ ...request, approval: { ...request.approval, consentFactsDigest: 'fixture-route-review', disclosureRevision: 'disc-fake-1' } }); },
      catalogRoutes: async query => {
        const catalog = await base.catalogRoutes(query);
        for (const candidate of catalog.candidates) {
          const digest = `digest-${query.usage.lifetimeMs}-${exposed}`;
          candidate.consentFactsDigest = digest;
          candidate.consent = { ...candidate.consent, consentFactsDigest: digest, scope: { providerId: 'fixture', configurationRevision: 'rev-1', query: { usage: { ...query.usage }, target: query.target } } };
          if (exposed) change(candidate);
        }
        return catalog;
      } };
  };
}
for (const [name, change, asked] of [
  ['nothing but the token and the lifetime changed', () => {}, 1],
  ['the disclosure revision changed', candidate => { candidate.disclosure = { ...candidate.disclosure, revision: 'disc-2' }; }, 2],
  ['the provider configuration changed', candidate => { candidate.consent.scope.configurationRevision = 'rev-2'; }, 2],
  ['a fact it was approved with changed', candidate => { candidate.consent.facts = [...(candidate.consent.facts ?? []), { id: 'new', value: true, known: true }]; }, 2],
]) {
  test(`the second try ${asked === 1 ? 'does not ask again' : 'asks again'} when ${name}`, async () => {
    const fake = unconfirmedRoutes(['never', 'ok']);
    const run = await hostedRun(`yes-${asked}-${name.replace(/\W+/g, '-').slice(0, 24)}`, { clock: lateClock(fake, hour), probeMs: 250, lookup: fake.lookup, fetchImpl: fake.fetchImpl, gozarFor: reviewedRoutes(fake, change) });
    try {
      await run.handoff();
      assert.equal(count(run.out, 'Use this route\\? \\[y/N\\]'), asked);
    } finally { await run.close(); }
  });
}

// ---- only a route that says it is temporary, and only an identity this run made, under the home's lock ----------------------
test('a route that does not say it is temporary gets no second try and keeps its identity', async () => {
  const fake = unconfirmedRoutes(['never', 'ok']);
  const gozarFor = base => { const wrapped = fake.gozarFor(base); return { ...wrapped, expose: async request => { const view = await wrapped.expose(request); return { ...view, properties: undefined }; } }; };
  const run = await hostedRun('not-said-temporary', { clock: fake.clock, probeMs: 250, lookup: fake.lookup, fetchImpl: fake.fetchImpl, gozarFor });
  try {
    await ended(run);
    noSecondTry(run);
    assert.ok(fs.existsSync(path.join(run.home, '.config/dalan/as.json')), 'nothing is deleted');
  } finally { await run.close(); }
});

// Stands in for the deletion of the first identity.
async function onIdentityDelete(name, act) {
  const real = fs.rmSync;
  const seen = [];
  fs.rmSync = (target, options) => {
    if (options?.recursive && String(target).endsWith(path.join(name, '.config/dalan'))) { seen.push(target); act(path.dirname(path.dirname(target))); }
    return real(target, options);
  };
  return { seen, restore: () => { fs.rmSync = real; } };
}

test('the first identity is deleted while the lock of the home is still held', async () => {
  let held = null;
  const hook = await onIdentityDelete('delete-locked', home => {
    try { tryHostedInternals.acquireHomeLock(home)(); held = false; } catch (error) { held = error.tryKind === 'already_running'; }
  });
  const run = await unconfirmedRun('delete-locked', ['never', 'ok']);
  try { await run.handoff(); assert.equal(hook.seen.length, 1); assert.equal(held, true, 'another trial cannot take the home meanwhile'); }
  finally { hook.restore(); await run.close(); }
});

test('when the first identity cannot be deleted, the first failure stays the message', async () => {
  const hook = await onIdentityDelete('delete-fails', () => { throw Object.assign(new Error('synthetic EACCES'), { code: 'EACCES' }); });
  const run = await unconfirmedRun('delete-fails', ['never', 'ok']);
  try {
    assert.equal((await ended(run)).error?.message, 'Gozar did not verify the same public address before the handoff deadline.');
    noSecondTry(run);
  } finally { hook.restore(); await run.close(); }
});

// ---- the log lines ----------------------------------------------------------------------------------------------------
test('a route check line is one line whatever Gozar says, and a log that cannot be written throws nothing', () => {
  const lines = [];
  const log = routeCheckLog({ write: line => lines.push(line) });
  log.route({ state: 'unverified\nroute check +0.0s: forged', verification: { status: 'x\r\ny' }, consentChange: { reason: 'a\u2028b' } });
  log.note('one\ntwo');
  for (const line of lines) assert.equal(line.split(/[\r\n\u2028\u2029]/).filter(Boolean).length, 1, JSON.stringify(line));
  const broken = routeCheckLog({ write: () => { throw new Error('disk full'); } });
  assert.doesNotThrow(() => { broken.note('x'); broken.route({ state: 'unverified' }); });
});

test('a route check line that cannot be written neither ends the route nor starts another', async () => {
  const real = fs.appendFileSync;
  fs.appendFileSync = (file, data, ...rest) => { if (String(data).startsWith('route check ')) throw new Error('synthetic disk full'); return real(file, data, ...rest); };
  const run = await unconfirmedRun('log-unwritable', ['late']);
  try { await run.handoff(); assert.equal(run.route.started, 1); assert.doesNotMatch(run.out, /trying once more/); }
  finally { fs.appendFileSync = real; await run.close(); }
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
