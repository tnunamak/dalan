// What the tests of `dalan try --public` share: a private folder, a fake Gozar behind a relay on its own port, and a
// hosted trial that runs in this process. Importing this replaces the process's fetch for the fake's hosts.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { runTry } from '../try.mjs';
import { writeRouteSetting } from '../route-setting.mjs';
import { createFakeGozar } from './gozar-fake.mjs';
import { listenFixtureLoopback, reservedPort } from './port.mjs';

export const repo = path.resolve(import.meta.dirname, '../..');
const tempRoot = process.env.DOT_BRIDGE_TEST_TMP ?? path.join(os.homedir(), '.tmp');
fs.mkdirSync(tempRoot, { recursive: true });
export const tmp = fs.mkdtempSync(path.join(tempRoot, 'dhost-'));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));
export const sleepMs = ms => new Promise(resolve => setTimeout(resolve, ms));
export const URL_LINE = /^(https:\/\/fake-\d+\.route\.invalid\/[0-9a-f]{64}\/mcp)$/m;

// ---- fakes -------------------------------------------------------------------------------------------------------------
// The fake Gozar hands out https://fake-N.route.invalid origins. A relay on its own port stands behind each one: the test process's
// fetch sends that host to the relay, which sets the Host header and forwards to the gate port Dalan gave Gozar.
const relays = new Map(); // host -> relay port
export const realFetch = globalThis.fetch;
globalThis.fetch = (input, init = {}) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  const port = relays.get(url.host);
  if (!port) return realFetch(input, init);
  return realFetch(`http://127.0.0.1:${port}${url.pathname}${url.search}`, { ...init, headers: { ...(init.headers ?? {}), host: url.host } });
};

export function fakeRoute({ legacyOnExpose } = {}) {
  const gozar = createFakeGozar();
  const record = { gatePort: null, origin: null, servers: [], hosts: [], get started() { return gozar.fake.state.effects.filter(e => e.type === 'expose' || e.type === 'ensure').length; },
    get stopped() { return gozar.fake.state.effects.filter(e => e.type === 'close').length; }, id: null, die() { gozar.fake.change(record.id, { state: 'lost', published: null }); }, change(patch) { gozar.fake.change(record.id, patch); } };
  const relayFor = async (origin, target) => {
    const gatePort = Number(target.split(':').pop());
    record.gatePort = gatePort; record.origin = origin;
    const relay = http.createServer((req, res) => {
      const forward = http.request({ host: '127.0.0.1', port: gatePort, method: req.method, path: req.url, headers: { ...req.headers, host: new URL(origin).host } }, answer => { res.writeHead(answer.statusCode, answer.headers); answer.pipe(res); });
      forward.on('error', () => { res.writeHead(502); res.end(); });
      req.pipe(forward);
    });
    const relayPort = await listenFixtureLoopback(relay);
    record.servers.push(relay);
    relays.set(new URL(origin).host, relayPort); record.hosts.push(new URL(origin).host);
  };
  for (const name of ['expose', 'ensureRoute']) {
    const original = gozar[name];
    gozar[name] = async request => {
      const view = await original(request);
      if (name === 'expose' || !relays.has(new URL(view.origin).host)) await relayFor(view.origin, request.target);
      record.id = view.handle.id;
      return view;
    };
  }
  const closeAll = async () => { for (const host of record.hosts) relays.delete(host); for (const server of record.servers) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); } };
  return { gozar, record, closeAll };
}

// Retry a lost initial bind without changing an established trial home's identity.
export async function withTrialPort(home, start) {
  const established = fs.existsSync(path.join(home, '.config/dot-bridge/as.json')) || fs.existsSync(path.join(home, '.config/dalan/as.json'));
  return reservedPort({ attempts: 3, start: async port => {
    try { return await start(port); }
    catch (error) {
      if (established || error.tryKind !== 'startup' || !/EADDRINUSE/.test(error.message)) throw error;
      fs.rmSync(home, { recursive: true, force: true });
      throw Object.assign(error, { code: 'EADDRINUSE' });
    }
  } });
}

// ---- a hosted run ------------------------------------------------------------------------------------------------------
export async function hostedRun(name, { argv = [], gozar, gozarFor, clock, fetchImpl, route: savedRoute, trialMs, noHome, consentAnswer = 'y\n', watchPublicIdentity: watchIdentity, revokeWorkerAccess, spawnServer, beforeCommand, probeMs, lookup, cli, env = {} } = {}) {
  const home = path.join(tmp, name);
  const route = fakeRoute();
  if (savedRoute) writeRouteSetting(savedRoute, { XDG_CONFIG_HOME: path.join(tmp, `cfg-${name}`) });
  const run = { out: '', input: new PassThrough(), controller: new AbortController(), home, route: route.record, errorContext: { started: false, shellCli: `'${path.join(repo, 'bin/dalan.mjs')}'`, ...(cli ? { cli } : {}) } };
  const out = { write: text => {
    run.out += text;
    if (consentAnswer !== null && /Use this route\? \[y\/N\]/.test(text)) setImmediate(() => run.input.write(consentAnswer));
  } };
  run.finished = withTrialPort(home, port => runTry({
    argv: ['--public', ...(noHome ? [] : ['--home', home]), '--port', String(port), ...argv], env: { PATH: process.env.PATH, XDG_CONFIG_HOME: path.join(tmp, `cfg-${name}`), XDG_STATE_HOME: path.join(tmp, `state-${name}`), ...env },
    out, input: run.input, signal: run.controller.signal, errorContext: run.errorContext, clock,
    hosted: { interactive: true, gozar: gozar ?? gozarFor?.(route.gozar) ?? route.gozar, serverEnv: { DALAN_TEST_OAUTH: '1' }, fetchImpl, ...(watchIdentity ? { watchPublicIdentity: watchIdentity } : {}), ...(revokeWorkerAccess ? { revokeWorkerAccess } : {}), ...(spawnServer ? { spawnServer } : {}), ...(beforeCommand ? { beforeCommand } : {}), ...(trialMs ? { trialMs } : {}), ...(probeMs ? { probeMs, lookup } : {}) },
  })).then(() => ({}), error => ({ error })).finally(() => route.closeAll());
  run.gozar = route.gozar;
  run.until = async (pattern, ms = 60_000) => {
    for (let waited = 0; !pattern.test(run.out); waited += 50) {
      if (waited > ms) throw new Error(`never saw ${pattern}\n${run.out.replace(/[0-9a-f]{64}/g, '<secret>')}`);
      await sleepMs(50);
    }
    return run.out.match(pattern);
  };
  run.close = async () => { run.controller.abort(); return run.finished; };
  // Sign-in needs only the URL; the job prompt becomes available after approval.
  run.handoff = async () => ({ url: (await run.until(URL_LINE))[1] });
  run.prompt = async () => {
    const requestId = (await run.until(/claim only (req_[0-9a-f-]+),/))[1];
    const phrase = (await run.until(/requested report \((bridge first report [0-9a-f]{8})\)/))[1];
    return { requestId, phrase };
  };
  return run;
}
