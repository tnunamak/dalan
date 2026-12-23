// A fake Gozar and relay that do not confirm the link, for the tests of the public trial's second try.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { hostedRun, sleepMs, URL_LINE } from './try-hosted-world.mjs';

// One behaviour per route Gozar starts. `ok` leaves the fake alone. `late` and `never` let the first confirmation through,
// as the real relay does, and then the watch shows the address as not confirmed: for a moment, or for good.
export const unconfirmedView = view => ({ ...view, state: 'unverified', routeState: 'detected', published: null, verification: { ...view.verification, status: 'unverified' } });
export function unconfirmedRoutes(behaviours, { atRead = view => view, onDeadline = () => {}, atWatch = view => view } = {}) {
  const routes = [], seen = [], waits = new Map(), probed = Promise.withResolvers();
  let fake = null;
  const gozarFor = base => (fake = base.fake, { ...base, watchRoutes: async function* (request) {
    if (!routes.includes(request.handle.id)) routes.push(request.handle.id);
    const behaviour = behaviours[routes.indexOf(request.handle.id)] ?? 'ok';
    let watches = 0;
    for await (const event of base.watchRoutes(request)) {
      // The first watch of a route is the wait for publication; the second is the one the handoff depends on.
      watches = seen.filter(id => id === request.handle.id).length;
      seen.push(request.handle.id);
      // Unpublished: not confirmed even at the first wait.
      if (behaviour === 'unpublished') { yield { ...event, route: atWatch(unconfirmedView(event.route)) }; continue; }
      if (behaviour === 'ok' || watches === 0) { yield event; continue; }
      yield { ...event, route: unconfirmedView(event.route) };
      // Late: confirmed only after Dalan has looked from outside once, so no timer is involved.
      if (behaviour === 'late') { await probed.promise; yield { ...event, type: 'changed', sequence: event.sequence + 1 }; }
    }
  }, routeStatus: async request => {
    // What Gozar says when it is asked once more at the handoff deadline.
    const view = await base.routeStatus(request);
    return ['never', 'unpublished'].includes(behaviours[routes.indexOf(request.handle.id)]) ? atRead(unconfirmedView(view)) : view;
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
  // Each route has two deadlines, the wait for publication and then the handoff. The one its behaviour misses has
  // come already; every other is far off.
  const clock = { now: () => performance.now(), sleep: sleepMs, timeout: ms => {
    const route = Math.max(0, fake.state.effects.filter(effect => effect.type === 'expose').length - 1);
    const wait = (waits.get(route) ?? 0) + 1;
    waits.set(route, wait);
    const behaviour = behaviours[route];
    if (!(behaviour === 'unpublished' && wait === 1) && !(behaviour === 'never' && wait === 2)) return AbortSignal.timeout(ms);
    onDeadline();
    return AbortSignal.abort();
  } };
  return { gozarFor, fetchImpl, lookup, secrets, clock };
}
export const unconfirmedRun = (name, behaviours, { read, ...options } = {}) => {
  const fake = unconfirmedRoutes(behaviours, read);
  return hostedRun(name, { clock: fake.clock, probeMs: 250, fetchImpl: fake.fetchImpl, lookup: fake.lookup, gozarFor: fake.gozarFor, ...options }).then(run => Object.assign(run, { secrets: fake.secrets }));
};
export const count = (text, pattern) => text.match(new RegExp(pattern, 'g'))?.length ?? 0;
export const serverLog = run => fs.readFileSync(path.join(run.home, 'server.log'), 'utf8');
export function assertNoSecretPath(run) {
  const secrets = run.secrets();
  assert.ok(secrets.length, 'the trial used a secret path');
  const log = serverLog(run);
  for (const secret of secrets) {
    assert.ok(!log.includes(secret), 'the server log never holds the secret path');
    for (const line of run.out.split('\n').filter(line => line.includes(secret))) assert.match(line, URL_LINE, 'only the handoff line shows the secret path');
  }
}

// The end of the run, or a link: a run that wrongly takes a second route would otherwise wait for a sign-in.
export const ended = run => Promise.race([run.finished, run.until(URL_LINE).then(() => ({ handedOff: true }))]);
export const noSecondTry = run => { assert.doesNotMatch(run.out, /trying once more|Connector name:/); assert.equal(run.route.started, 1, 'no second route'); };
