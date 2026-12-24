// What binds the public trial's second try: the end of the first yes, exactly what was agreed to, a temporary route,
// an identity this run made under the home's lock, and a log that decides nothing.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import * as tryHostedInternals from '../src/try-hosted.mjs';
import { describeRouteError, routeCheckLog } from '../src/try-route-log.mjs';
import { onlyUnconfirmed } from '../src/gozar-routes.mjs';
import { unconfirmedRoutes, unconfirmedRun, count, ended, noSecondTry } from '../src/test-support/try-hosted-unconfirmed.mjs';
import { hostedRun } from '../src/test-support/try-hosted-world.mjs';

// ---- the second route lives only until the first one would have ended ----------------------------------------------------
const hour = 60 * 60 * 1000;
function lateClock(fake, passed) {
  let offset = 0, first = true;
  return { ...fake.clock, now: () => performance.now() + offset, timeout: ms => { const signal = fake.clock.timeout(ms); if (first && signal.aborted) { first = false; offset = passed; } return signal; } };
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

const tooLittleTime = async (run, result) => {
  assert.equal(result.error?.message, tryHostedInternals.TOO_LITTLE_TIME);
  assert.equal(result.error.tryKind, 'unconfirmed', 'printed with the two commands');
  assert.doesNotMatch(run.out, /Connector name:/);
  assert.equal(run.route.started, 1, 'no second route');
};
const left = minutes => 3 * hour - minutes * 60_000;

for (const [name, passed] of [['is used up', 4 * hour], ['has only a few minutes left', left(5)]]) {
  test(`no second route when the trial ${name} at the deadline`, async () => {
    const fake = unconfirmedRoutes(['never', 'ok']);
    const run = await hostedRun(`time-${passed}`, { clock: lateClock(fake, passed), probeMs: 250, lookup: fake.lookup, fetchImpl: fake.fetchImpl, gozarFor: fake.gozarFor });
    try {
      await tooLittleTime(run, await ended(run));
      assert.doesNotMatch(run.out, /trying once more/);
    } finally { await run.close(); }
  });
}

test('time that runs out while the second route is set up opens no second route', async () => {
  const fake = unconfirmedRoutes(['never', 'ok']);
  let offset = 0;
  const clock = { ...fake.clock, now: () => performance.now() + offset };
  // The second try reads the catalog, as it does around a setup step; by then almost all of the trial has passed.
  const gozarFor = base => { const wrapped = fake.gozarFor(base); return { ...wrapped, catalogRoutes: async query => {
    if (base.fake.state.effects.some(effect => effect.type === 'expose')) offset = left(5);
    return base.catalogRoutes(query);
  } }; };
  const run = await hostedRun('time-in-setup', { clock, probeMs: 250, lookup: fake.lookup, fetchImpl: fake.fetchImpl, gozarFor });
  try {
    await tooLittleTime(run, await ended(run));
    assert.equal(count(run.out, 'trying once more'), 1);
  } finally { await run.close(); }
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

// ---- what counts as unchanged consent --------------------------------------------------------------------------------
// Gozar leaves `consentChange` out of a view when nothing changed (route-view.mjs adds it only when there is one).
test('a view with no consent change is the normal form, and any value there is not', () => {
  const handle = { kind: 'session', id: 'sess-1', generation: 1 }, origin = 'https://fake-1.route.invalid';
  const view = { handle, origin, state: 'unverified', routeState: 'detected', published: null, verification: { status: 'unverified' }, cleanup: { state: 'none' } };
  assert.equal(onlyUnconfirmed(view, handle, origin), true);
  for (const consentChange of [{ reason: 'consent-changed' }, {}, 'changed']) assert.equal(onlyUnconfirmed({ ...view, consentChange }, handle, origin), false);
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

test('what Gozar says about a route it did not open is all kept', () => {
  const said = describeRouteError(Object.assign(new Error('The route did not pass publication validation and was withdrawn'), {
    code: 'verification_failed', nextAction: { id: 'review-route' }, reason: 'why',
    route: { state: 'lost', routeState: 'withdrawn', verification: { status: 'unverified', checks: [] }, cleanup: { state: 'confirmed' } },
    cause: Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }),
  }));
  for (const part of ['code=verification_failed', 'did not pass publication validation', 'next=review-route', 'reason=why', 'state=lost', 'routeState=withdrawn', 'verification=unverified', 'checks=none', 'cleanup=confirmed', 'ECONNRESET']) assert.ok(said.includes(part), `${part} in ${said}`);
  assert.equal(describeRouteError(undefined), 'code=none message=none');
});

test('the reason Gozar gives for a failed proof is noted, and nothing is said where it gives none', () => {
  const failure = { step: 'connect', request: 'identity', reason: 'ECONNREFUSED', elapsedMs: 41, limit: null };
  const late = { step: 'name-server', request: null, reason: 'TIMEOUT', elapsedMs: 5000, limit: { name: 'proof', ms: 5000 } };
  const lines = [];
  const log = routeCheckLog({ write: line => lines.push(line) });
  const view = reason => ({ state: 'unverified', published: null, verification: { status: 'unverified', checkedAt: null, ...(reason && { failure: reason }) } });
  log.route(view(failure));
  log.route(view({ ...failure, elapsedMs: 44 }));
  log.route(view(late));
  log.route(view());
  assert.equal(lines.length, 3, 'a new reason is a new line, a new duration alone is not');
  assert.match(lines[0], /proof failed at connect \(identity request\): ECONNREFUSED after 41 ms/);
  assert.match(lines[1], /proof failed at name-server: TIMEOUT after 5000 ms, ended by the proof limit of 5000 ms/);
  assert.doesNotMatch(lines[2], /proof failed/);
  const said = describeRouteError({ code: 'verification_failed', message: 'withdrawn', route: { state: 'released', verification: { status: 'unverified', failure } } });
  assert.match(said, /proof failed at connect \(identity request\): ECONNREFUSED after 41 ms/);
});

test('while an address is unconfirmed the log also says what Gozar’s own way of asking sees', async () => {
  const asked = Promise.withResolvers(), written = Promise.withResolvers();
  const log = routeCheckLog({ write: written.resolve, intervalMs: 10, lookup: async () => [{}],
    fetchImpl: async () => ({ status: 200 }), publicCheck: async origin => { asked.resolve(origin); return 'public DNS status 3, 0 addresses'; } });
  log.watch('https://demo.example.test');
  assert.equal(await asked.promise, 'https://demo.example.test');
  const line = await written.promise;
  log.stop();
  assert.match(line, /seen from this computer: DNS 1 addresses in \d+ ms; HTTPS HTTP 200 in \d+ ms; public DNS status 3, 0 addresses/);
});

test('a route check line that cannot be written neither ends the route nor starts another', async () => {
  const real = fs.appendFileSync;
  fs.appendFileSync = (file, data, ...rest) => { if (String(data).startsWith('route check ')) throw new Error('synthetic disk full'); return real(file, data, ...rest); };
  const run = await unconfirmedRun('log-unwritable', ['late']);
  try { await run.handoff(); assert.equal(run.route.started, 1); assert.doesNotMatch(run.out, /trying once more/); }
  finally { fs.appendFileSync = real; await run.close(); }
});

// A never-settling DNS stub is not allowed to keep the diagnostic loop alive.
const within=(promise,ms=5000)=>{
  let timer;
  return Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('fixture diagnostic did not settle')),ms);})]).finally(()=>clearTimeout(timer));
};
test('stopping a diagnostic immediately settles its pending lookup and writes nothing later',async()=>{
  const began=Promise.withResolvers(),lines=[];let calls=0;
  const log=routeCheckLog({write:line=>lines.push(line),intervalMs:5,timeoutMs:5000,
    lookup:()=>{calls++;began.resolve();return new Promise(()=>{});},fetchImpl:async()=>({status:200})});
  try{
    log.watch('https://fixture.invalid');await within(began.promise);
    const stopped=log.stop();
    assert.equal(typeof stopped?.then,'function','completion of the in-flight check is observable');
    await within(stopped);
    log.note('late note');log.route({state:'later'});log.watch('https://fixture.invalid');
    // A second log with the same interval has looked three times by then, so the stopped one had its chance too.
    const looked=Promise.withResolvers();let looks=0;
    const other=routeCheckLog({write:()=>{},intervalMs:5,timeoutMs:5000,lookup:async()=>{if(++looks===3)looked.resolve();return [];},fetchImpl:async()=>({status:503})});
    try{other.watch('https://fixture.invalid');await within(looked.promise,5000);}finally{await other.stop();}
    assert.equal(calls,1);assert.deepEqual(lines,[]);
  }finally{log.stop();}
});

test('a lookup that never answers logs its deadline and permits the next diagnostic',async()=>{
  const second=Promise.withResolvers(),firstLine=Promise.withResolvers(),lines=[];let calls=0;
  const log=routeCheckLog({write:line=>{lines.push(line);firstLine.resolve(line);},intervalMs:5,timeoutMs:20,
    lookup:()=>{if(++calls===2)second.resolve();return new Promise(()=>{});},fetchImpl:async()=>({status:200})});
  try{
    log.watch('https://fixture.invalid');
    const line=await within(firstLine.promise);
    assert.match(line,/DNS failed \(DNS lookup timed out\) after \d+ ms; HTTPS HTTP 200/);
    await within(second.promise);assert.ok(calls>=2);
  }finally{await log.stop();}
});
