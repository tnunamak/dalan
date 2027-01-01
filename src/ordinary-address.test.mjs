// The ordinary address without a bridge around it: the clock, and the command as a person at a terminal sees it.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import test from 'node:test';
import { initAsFiles } from './as-files.mjs';
import { createAs } from './as.mjs';
import { connectCommand } from './connect-cli.mjs';

const callback = 'https://agent.vendor.example/callback';
async function bridge(t) {
  const temp = new URL('../.test-home/', import.meta.url).pathname;
  fs.mkdirSync(temp, { recursive: true });
  const home = fs.mkdtempSync(path.join(temp, 'ordinary-'));
  const state = { ahead: 0 };
  const server = http.createServer(async (req, res) => { if (!await state.as.handle(req, res) && !await state.as.open.handle(req, res)) { res.writeHead(404); res.end(); } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const pub = `http://127.0.0.1:${server.address().port}`;
  initAsFiles(home, { publicUrl: pub, allowHttp: true });
  state.as = createAs({ dir: home, resource: `${pub}/fixture/mcp`, allowHttp: true, workerNames: () => ['muse', 'wren'], now: () => Date.now() + state.ahead });
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); state.as.close(); fs.rmSync(home, { recursive: true, force: true }); });
  // The owner's socket, as far as this command uses it.
  const ops = state.as.ops, routes = { 'POST /connect/open': b => ops.open(b), 'GET /connect/pending': () => ops.pending(), 'POST /connect/pending': b => ops.pending(b),
    'POST /connect/approve': b => ops.approve(b), 'POST /connect/approved': b => ({ approved: ops.approvedPairing(b) }) };
  const command = (words, human) => connectCommand(words, { request: async (route, method, body) => routes[`${method} ${route}`](body ?? {}), operator: () => 'key', json: false,
    option: flag => words.includes(flag) ? words[words.indexOf(flag) + 1] : null, human });
  const signIn = async () => {
    const jar = new Map();
    const get = async url => { const res = await fetch(url, { redirect: 'manual', headers: { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') } });
      for (const line of res.headers.getSetCookie()) { const pair = line.split(';')[0], i = pair.indexOf('='); jar.set(pair.slice(0, i), pair.slice(i + 1)); } return res; };
    const client = (await (await fetch(`${pub}/oauth/reg`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: [callback], client_name: 'Hosted agent' }) })).json()).client_id;
    const auth = await get(`${pub}/oauth/auth?${new URLSearchParams({ client_id: client, response_type: 'code', redirect_uri: callback, scope: 'dalan.read dalan.work', code_challenge: createHash('sha256').update(randomBytes(32)).digest('base64url'), code_challenge_method: 'S256' })}`);
    const page = () => get(new URL(auth.headers.get('location'), pub));
    return { page, code: /class="code">([A-Z0-9-]+)</.exec(await (await page()).text())[1] };
  };
  return { ...state, state, pub, command, signIn };
}
const person = answers => { const shown = []; return { shown, interactive: () => true, show: text => shown.push(text), typed: async prompt => { shown.push(prompt); return answers.yes ?? 'yes'; }, ask: async () => answers.codes.shift()() }; };

test('the command guides a person: one address, a mistyped code, who asks, connected', async t => {
  const b = await bridge(t);
  let mine;
  const human = person({ codes: [async () => 'ABCD-EFGH', async () => { await b.signIn(); mine = await b.signIn(); return mine.code.toLowerCase(); }] });
  const out = await b.command(['--worker', 'muse'], human);
  const shown = human.shown.join('\n');
  assert.ok(shown.includes(`${b.pub}/mcp`)); assert.ok(!shown.includes('fixture'), 'the private path was shown');
  assert.match(shown, /No sign-in has this code/);
  assert.match(shown, /wants to be your worker "muse"/);
  assert.equal(shown.match(/wants to be your worker/g).length, 1, 'a stranger\'s sign-in was shown');
  assert.match(out.result, /Connected as worker muse/);
  assert.equal((await mine.page()).status, 303);
  assert.equal(b.state.as.store.window(), null, 'the address goes on taking sign-ins');
});

test('no is no', async t => {
  const b = await bridge(t);
  await assert.rejects(b.command(['--worker', 'muse'], person({ yes: '', codes: [async () => (await b.signIn()).code] })), /Nothing was connected/);
  assert.equal(b.state.as.store.connections().length, 0);
});

test('when the ten minutes are over, the page and the command both say so and name the one next step', async t => {
  const b = await bridge(t);
  let late;
  const human = person({ codes: [async () => { late = await b.signIn(); b.state.ahead = 10 * 60000 + 1; return late.code; }] });
  // The command reads the clock of the bridge, not its own.
  await assert.rejects(b.command(['--worker', 'muse'], human), /ten minutes are over\. Nothing was connected\. Run dalan connect --worker muse again/);
  const page = await late.page(), text = await page.text();
  assert.match(text, /dalan connect --worker (muse|NAME)/);
  assert.match(text, /start the sign-in again in your app/);
});

test('a page whose time is over says so plainly while its sign-in is still known', async t => {
  const b = await bridge(t);
  b.state.as.ops.open({ worker: 'muse', minutes: 1 });
  const late = await b.signIn();
  b.state.ahead = 61000;
  const page = await late.page(), text = await page.text();
  assert.equal(page.status, 410); assert.match(text, /<h1>The time is over<\/h1>/); assert.match(text, /Nothing was connected/); assert.match(text, /dalan connect --worker muse/);
});

test('a worker whose sign-in has run out is connected again without another word; a connected one is not taken', async t => {
  const b = await bridge(t);
  await b.command(['--worker', 'muse'], person({ codes: [async () => { const one = await b.signIn(); return one.code; }] }));
  const { store } = b.state.as;
  store.upsert('RefreshToken', 'live', { grantId: store.activeConnection('muse').grant_id, clientId: store.activeConnection('muse').client_id }, 600);
  await assert.rejects(b.command(['--worker', 'muse'], person({ codes: [] })), /already connected/);
  store.db.prepare("DELETE FROM oidc WHERE model='RefreshToken'").run();
  const out = await b.command(['--worker', 'muse'], person({ codes: [async () => (await b.signIn()).code] }));
  assert.match(out.result, /earlier sign-in of this worker has ended/);
});
