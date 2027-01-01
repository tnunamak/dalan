// A trial that a person is using goes on while its own commands are slow or fail, and ends at once when its bridge is gone.
// The commands fail through a stand-in and the time is made up; the bridges behind the last two tests are real.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { beginPairing, workJob } from '../src/demo-worker.mjs';
import { markTestHuman } from '../src/human-confirmation.mjs';
import { SLOW_NOTICE, describeTryError, failingNotice, tryInternals } from '../src/try.mjs';
import { watchPublicIdentity } from '../src/try-exposure.mjs';
import { hostedRun, repo, tmp } from '../src/test-support/try-hosted-world.mjs';
import { liveTry, tryUrl } from '../src/test-support/try-world.mjs';

const { patience, approveCode, COMMAND_MS, POLL_MS } = tryInternals;
const CALLBACK = 'https://chatgpt.com/connector_platform_oauth_redirect';
const failed = (text = 'Command failed: node dalan.mjs get req_1') => Object.assign(new Error(text), { commandFailed: true });

// `takes` is how long each failing attempt lasts, in order; after them the attempt works.
function world(takes, { over = () => null, error = failed } = {}) {
  let now = 0, attempts = 0;
  const said = [], logFile = path.join(tmp, `patience-${randomBytes(4).toString('hex')}.log`);
  const keepTrying = patience({ logFile, say: line => said.push([now, line]), clock: { now: () => now }, pause: async () => { now += POLL_MS; },
    endIfOver: () => { const why = over(attempts); if (why) throw why; } });
  const attempt = async () => { const took = takes[attempts++]; if (took === undefined) return 'answer'; now += took; throw error(); };
  return { keepTrying, attempt, said, attempts: () => attempts, log: () => fs.readFileSync(logFile, 'utf8'), logFile };
}

test('one slow read is read again without a word, and its reason is in the private log', async () => {
  const w = world([COMMAND_MS]);
  assert.equal(await w.keepTrying(w.attempt), 'answer');
  assert.deepEqual([w.attempts(), w.said], [2, []]);
  assert.match(w.log(), /^trial \S+: Command failed: node dalan\.mjs get req_1; trying again\n$/);
});

test('reads that stay slow say it once, after about a minute, and the trial goes on', async () => {
  const w = world(Array(100).fill(COMMAND_MS));
  assert.equal(await w.keepTrying(w.attempt), 'answer');
  assert.deepEqual(w.said, [[2 * COMMAND_MS + POLL_MS, SLOW_NOTICE]]);
  assert.equal(w.log().trim().split('\n').length, 1, 'the same reason is logged once');
});

test('reads that fail quickly for a minute are not called a slow computer', async () => {
  const w = world(Array(100).fill(100));
  assert.equal(await w.keepTrying(w.attempt), 'answer');
  assert.equal(w.said.length, 1);
  assert.equal(w.said[0][1], failingNotice(w.logFile, 'Command failed: node dalan.mjs get req_1'));
  assert.match(w.said[0][1], /The last reason: Command failed: node dalan\.mjs get req_1\n/);
  assert.ok(w.said[0][0] >= 55_000 && w.said[0][0] <= 65_000, String(w.said[0][0]));
});

test('failures that are not in a row do not add up', async () => {
  let turn = 0;
  const w = world([]);
  for (let i = 0; i < 20; i++) assert.equal(await w.keepTrying(async () => { if (turn++ % 2 === 0) throw failed(); return 'ok'; }), 'ok');
  assert.deepEqual(w.said, []);
});

test('ten minutes of sleep during a read are not a slow computer', async () => {
  const w = world([10 * 60_000]);
  assert.equal(await w.keepTrying(w.attempt), 'answer');
  assert.deepEqual(w.said, []);
});

test('a read that fails because the trial is over is not repeated; an answer that makes no sense is not either', async () => {
  const gone = new Error('the bridge stopped unexpectedly');
  const w = world(Array(100).fill(10), { over: () => gone });
  await assert.rejects(w.keepTrying(w.attempt), error => error === gone);
  assert.equal(w.attempts(), 1);
  const late = world(Array(100).fill(10), { over: (() => { let asked = 0; return () => ++asked === 2 ? gone : null; })() });
  await assert.rejects(late.keepTrying(late.attempt), error => error === gone, 'the bridge is seen to be gone during the pause');
  assert.equal(late.attempts(), 1);
  const strange = new Error('unexpected output'), s = world([1], { error: () => strange });
  await assert.rejects(s.keepTrying(s.attempt), error => error === strange);
});

test('an approval with a lost answer is looked up before it is sent again', async () => {
  const shown = { code: 'AAAA', approval: { repos: [] } };
  const run = async ({ after, answers, mayApprove }) => {
    let pending = [shown], sent = 0;
    const result = await approveCode({ keepTrying: world([]).keepTrying, shown, mayApprove, pendingNow: async () => ({ pending }),
      approve: async () => { pending = after; const answer = answers[sent++]; if (answer instanceof Error) throw answer; return JSON.stringify(answer); } });
    return { result, sent };
  };
  const connection = { connection_id: 'c1' };
  assert.deepEqual(await run({ after: [], answers: [failed(), connection] }), { result: connection, sent: 2 }, 'it took effect: the bridge gives the same connection');
  assert.deepEqual(await run({ after: [shown], answers: [failed(), connection] }), { result: connection, sent: 2 }, 'it took no effect and the code still waits');
  assert.deepEqual(await run({ after: [{ ...shown, approval: { repos: ['a/b'] } }], answers: [failed()] }), { result: 'changed', sent: 1 }, 'what the owner read has changed: ask again');
  assert.deepEqual(await run({ after: [], answers: [failed(), failed('dalan: No pending pairing matches this code.')] }), { result: 'gone', sent: 2 });
  assert.deepEqual(await run({ after: [], answers: [], mayApprove: () => false }), { result: 'held', sent: 0 });
});

test('a public address that is silent or busy for some minutes is not a lost link; one that stays silent, or that somebody else has, is', { timeout: 20_000 }, async () => {
  const origin = 'https://trial.example', secret = randomBytes(24).toString('hex');
  const server = { issuer: origin, authorization_endpoint: `${origin}/a`, token_endpoint: `${origin}/t`, registration_endpoint: `${origin}/r` };
  const identity = { resource: `${origin}/${secret}/mcp`, authorizationServers: [origin], issuer: origin, authorizationServer: server };
  const silence = () => { throw new Error('network is down'); };
  const says = status => () => new Response('', { status });
  const watch = async (failingChecks, fail) => {
    let checks = 0, back;
    const answers = new Promise(resolve => { back = resolve; });
    const watcher = await watchPublicIdentity({ origin, secret, identity, intervalMs: 1, retryMs: 1, timeoutMs: 500, onStatus: status => { if (status === 'ready' && checks > failingChecks) back('back'); },
      fetchImpl: async url => {
        if (String(url).includes('oauth-protected-resource')) {
          if (++checks > 1 && checks <= failingChecks) return fail();
          return Response.json({ resource: identity.resource, authorization_servers: [origin] });
        }
        return String(url).includes('oauth-authorization-server') ? Response.json(server) : new Response('', { status: 401, headers: { 'www-authenticate': 'Bearer' } });
      } });
    try { return [await Promise.race([answers, watcher.lost.then(loss => loss.reason)]), checks]; } finally { await watcher.stop(); }
  };
  for (const fail of [silence, says(502), says(503), says(504), says(429)]) assert.equal((await watch(50, fail))[0], 'back');
  assert.deepEqual(await watch(Infinity, silence), ['unresponsive', 61]);
  assert.deepEqual(await watch(Infinity, says(404)), ['unresponsive', 3], 'two answers from somebody else end it');
  const moved = () => Response.json({ resource: 'https://trial.example/other/mcp', authorization_servers: [origin] });
  assert.deepEqual(await watch(Infinity, moved), ['identity_changed', 2], 'another identity ends it at once');
});

// A clock that the failing commands move. A wait takes no time, but gives the bridge's own events their turn.
function madeUpClock() {
  const clock = { at: 0, now: () => clock.at, sleep: async ms => { clock.at += ms; await new Promise(setImmediate); } };
  return clock;
}
// The command does its work, and then its answer is lost.
const dalanFor = (home, port, args, env = {}) => {
  const done = spawnSync(process.execPath, [path.join(repo, 'bin/dalan.mjs'), ...args], { env: { PATH: process.env.PATH, HOME: home, DALAN_AUTH_MODE: 'builtin', DALAN_PORT: String(port), ...env }, encoding: 'utf8' });
  assert.equal(done.status, 0, done.stderr);
};

test('a public trial outlives slow reads, a lost approval and a lost decision', { timeout: 180_000 }, async () => {
  const clock = madeUpClock(), calls = [];
  let slow = 0, relayBusy = false;
  const lose = new Set(['connect approve', 'connect start', 'decide']);
  const reopened = Promise.withResolvers();
  let armed = false;
  const run = await hostedRun('slow-public', { clock,
    fetchImpl: (...args) => relayBusy ? Promise.resolve(new Response('', { status: 504 })) : fetch(...args),
    watchPublicIdentity: options => watchPublicIdentity({ ...options, intervalMs: 50, retryMs: 50 }),
    beforeCommand: async args => {
      const name = args[0] === 'connect' ? args.slice(0, 2).join(' ') : args[0];
      if (armed) calls.push(name);
      if (slow > 0 && ['get', 'connect pending', 'connect list'].includes(name)) { slow--; clock.at += COMMAND_MS; throw new Error('Command failed: too slow'); }
      if (armed && lose.delete(name)) { dalanFor(run.home, run.errorContext.bindPort, args); if (name === 'connect start') reopened.resolve(); clock.at += COMMAND_MS; throw new Error('Command failed: too slow'); }
    } });
  try {
    const { url } = await run.handoff();
    markTestHuman(run.home); // the stand-in approves in place of the command that the trial itself hands its yes to
    relayBusy = true;
    await run.until(/The temporary public link is not responding; checking again\. The trial goes on/);
    relayBusy = false;
    await run.until(/The temporary public link responds again\./);
    assert.match(fs.readFileSync(path.join(run.home, 'server.log'), 'utf8'), /the check of the public link failed: .* returned HTTP 504; checking again/);
    armed = true;
    slow = 30;
    await run.until(/This computer is very slow right now/);
    // The window closes; the command that opens a new one works, but its answer is lost.
    dalanFor(run.home, run.errorContext.bindPort, ['connect', 'stop']);
    await reopened.promise;
    const pairing = await beginPairing(url, { redirect: CALLBACK, clientName: 'ChatGPT' });
    await run.until(/Approve this connection\? \[y\/N\] /);
    run.input.write('y\n');
    const token = await pairing.complete();
    await run.until(/Connection approved\./);
    assert.equal(calls.filter(name => name === 'connect start').length, 1, 'an opened window is found, not opened again');
    const { requestId, phrase } = await run.prompt();
    slow = 1;
    await workJob(url, token, requestId, { claimant: 'ChatGPT', report: phrase });
    await run.until(/Hosted worker completed the demo\./); // only with the connection that the lost approval made
    await run.until(/Is this answer right\?[^\n]*\[y\/N\] /);
    run.input.write('y\n');
    await run.until(/Recorded as accepted\./);
    assert.equal(lose.size, 0, 'every change lost its answer once');
    assert.equal(run.out.split(SLOW_NOTICE).length - 1, 1, 'said once');
  } finally { await run.close(); }
});

test('a public trial whose bridge exits ends at once, with that reason and the log', { timeout: 60_000 }, async () => {
  let bridge = null, dead = false, closed = null; // the failed read is the first sign of it
  const ending = await hostedRun('gone-public', { clock: madeUpClock(), spawnServer: (...args) => (bridge = spawn(...args)),
    beforeCommand: async () => {
      if (!dead) return;
      // The end of a real process takes real time, and a wait on the made-up clock takes none: a minute of failed reads could
      // pass before the news of it. So the second read lasts until then.
      if (closed) await closed;
      else { closed = new Promise(resolve => bridge.once('close', resolve)); bridge.kill('SIGKILL'); }
      throw new Error('cannot reach the bridge');
    } });
  try {
    await ending.handoff();
    dead = true;
    const { error } = await ending.finished;
    assert.equal(error?.message, 'the bridge stopped unexpectedly');
    assert.match(await describeTryError(error, ending.errorContext), /Read the log with:\n  cat .*server\.log/);
    assert.doesNotMatch(ending.out, /very slow|have failed for about a minute/);
  } finally { await ending.close(); }
});

test('a local trial outlives slow reads and a lost approval', { timeout: 120_000 }, async () => {
  const clock = madeUpClock();
  let slow = 0, lose = false;
  const run = await liveTry('slow-local', { clock, beforeCommand: async args => {
    if (slow > 0 && (args[0] === 'get' || args[1] === 'pending')) { slow--; clock.at += COMMAND_MS; throw new Error('Command failed: too slow'); }
    if (lose && args[1] === 'approve') { lose = false; dalanFor(run.home, run.port, args, { DALAN_LOOPBACK: '1' }); throw new Error('Command failed: too slow'); }
  } });
  try {
    const url = await tryUrl(run);
    await run.until(/Waiting for the agent in your second terminal\. Ctrl-C/);
    const jobId = /Job (req_[-\w]+) is queued for your worker/.exec(run.fullOut)[1];
    markTestHuman(run.home);
    slow = 10; lose = true;
    await run.until(/This computer is very slow right now/);
    const pairing = await beginPairing(url, { redirect: 'http://localhost:43191/callback', clientName: 'mine' });
    await run.until(/Approve this connection for worker "local"\? /);
    run.input.write('y\n');
    await workJob(url, await pairing.complete(), jobId, { claimant: 'mine', report: 'bridge first report' });
    await run.until(/Your worker finished req_/);
    assert.equal(lose, false);
    assert.match(run.fullOut, /Approved\. Waiting for the worker/);
    run.input.end();
    assert.deepEqual(await run.finished, {});
  } finally { await run.close(); }
});
