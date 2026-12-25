#!/usr/bin/env node
// W6a human-only approval (v3 W6.2 fallback: approval comes from an authenticated owner control surface, not a prompt the model
// supplies). The real CLI command runs against a real provider and store; only the terminal is replaced, through the one seam.
// Each check names the v3 sentence it proves.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { initAsFiles, PAIRING_CODE_ALPHABET, PAIRING_CODE_LENGTH, PAIRING_WINDOW_MAX_MINUTES } from '../src/as-files.mjs';
import { createAs } from '../src/as.mjs';
import { AsStore, newPairingCode, showCode } from '../src/as-store.mjs';
import { spawnSync } from 'node:child_process';
import { connectCommand } from '../src/connect-cli.mjs';
import { humanSeam, markTestHuman, runWithHumanHandoff, TEST_HUMAN_FLAG } from '../src/human-confirmation.mjs';

const root = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'human-approval-'));
process.on('exit', () => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ } });
let as, clock = Date.now(), repos = ['org/alpha'], logs = [];
const server = http.createServer(async (req, res) => { if (!as.hostOk(req)) { res.writeHead(421); res.end(); return; } if (!(await as.handle(req, res))) { res.writeHead(404); res.end(); } });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const pub = `http://127.0.0.1:${port}`, resource = `${pub}/secret/mcp`, oauth = `${pub}/secret/oauth`;
const CALLBACK = 'https://vendor.example/oauth/callback', OTHER = 'https://other.example/oauth/callback';
const dir = path.join(root, 'cfg');
initAsFiles(dir, { publicUrl: pub, allowHttp: true });
const makeAs = () => createAs({ dir, resource, allowHttp: true, now: () => clock, workerNames: () => ['lark', 'duet', 'wren'], workerRepos: () => repos, log: entry => logs.push(entry) });
as = makeAs();
as.ops.allowCallback({ pattern: CALLBACK }); as.ops.allowCallback({ pattern: OTHER });

const failures = [];
async function check(id, name, fn) { try { await fn(); console.log(`PASS ${id} ${name}`); } catch (error) { failures.push(id); console.log(`FAIL ${id} ${name}: ${String(error.stack ?? error).split('\n').slice(0, 4).join(' | ')} ${error.cause ?? ''}`); } }

const header = jar => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
async function hit(url, jar = new Map()) {
  const res = await fetch(url, { redirect: 'manual', headers: jar.size ? { cookie: header(jar) } : {} });
  for (const line of res.headers.getSetCookie()) { const [pair] = line.split(';'); const i = pair.indexOf('='); const v = pair.slice(i + 1); if (v === '') jar.delete(pair.slice(0, i)); else jar.set(pair.slice(0, i), v); }
  return res;
}
async function register(redirect = CALLBACK) {
  const res = await fetch(`${oauth}/reg`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: [redirect], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] }) });
  return { status: res.status, clientId: res.status === 201 ? (await res.json()).client_id : null };
}
async function begin(clientId, redirect = CALLBACK) {
  const verifier = randomBytes(32).toString('base64url'), jar = new Map();
  const q = new URLSearchParams({ client_id: clientId, response_type: 'code', redirect_uri: redirect, scope: 'dot-bridge.read dot-bridge.work', state: 's', code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', resource });
  const res = await hit(`${oauth}/auth?${q}`, jar);
  const loc = res.headers.get('location'); assert.ok(loc?.startsWith('/secret/oauth/interaction/'), `auth gave ${res.status} ${loc}`);
  const page = await (await hit(pub + loc, jar)).text();
  return { jar, loc, page, code: page.match(/class="code">([A-Z0-9-]+)</)?.[1] };
}
const newFlow = async (worker = 'lark', redirect = CALLBACK) => {
  as.ops.stop(); as.ops.start({ worker, minutes: 5 });
  as.store.db.prepare("DELETE FROM oidc WHERE model='Interaction'").run(); // finished flows keep their interaction; only five may be live
  const { clientId } = await register(redirect);
  return { clientId, ...(await begin(clientId, redirect)) };
};
const entry = (code) => as.ops.pending().pending.find(p => p.code.replaceAll('-', '') === code.replaceAll('-', ''));
const connectionCount = () => as.store.db.prepare('SELECT count(*) n FROM connections').get().n;
const refusedWith = async (promise, code) => { const error = await promise.then(() => null, e => e); assert.ok(error, 'the approval was not refused'); assert.equal(error.code, code, error.message); assert.match(error.message, new RegExp(`^${code}: `)); return error; };


// The owner's CLI as the real command runs it, with the owner ops answering over the same routes the owner socket serves.
const request = async (route, method, body) => {
  const [pathname, query = ''] = route.split('?');
  if (pathname === '/connect/pending') return as.ops.pending();
  if (pathname === '/connect/approved') { assert.equal(method, 'POST'); assert.equal(query, '', 'the code must not travel in a URL'); return { approved: as.ops.approvedPairing({ code: body.code }) }; }
  if (pathname === '/connect/approve') return as.ops.approve({ code: body.code, worker: body.worker, plan_digest: body.plan_digest, replace: body.replace, confirm_redirect: body.confirm_redirect });
  throw new Error('unexpected route ' + route);
};
const seam = ({ tty = true, typed = null } = {}) => { const shown = []; return { shown, asked: [], interactive: () => tty, show(text) { shown.push(text); }, async typed(prompt, expected) { this.asked.push({ prompt, expected }); return typed === null ? expected : typed; } }; };
const optionOf = argv => name => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : null; };
const approveCli = (flow, human, extra = []) => { const argv = ['approve', flow.code, '--worker', 'lark', '--replace', '--json', ...extra];
  return connectCommand([...argv], { request, operator: () => 'key', option: optionOf(argv), json: true, human }); };
const isPending = flow => Boolean(entry(flow.code));

await check('H1', 'v3 W6.2 fallback: with no terminal the approval is refused with the typed refusal, and the pairing stays pending with nothing consumed', async () => {
  const flow = await newFlow('lark'), before = connectionCount(), human = seam({ tty: false });
  const error = await approveCli(flow, human).then(() => null, e => e);
  assert.ok(error, 'a non-terminal approval was accepted'); assert.equal(error.code, 'human_confirmation_required'); assert.match(error.message, /^human_confirmation_required: /);
  assert.match(error.message, /terminal/); assert.equal(human.asked.length, 0, 'the refused command still prompted');
  assert.equal(connectionCount(), before); assert.ok(isPending(flow), 'the refusal consumed the pairing');
});

await check('H2', 'v3 W6.2 fallback: a wrong typed digest commits nothing, and the pairing is still approvable', async () => {
  const flow = await newFlow('lark'), before = connectionCount();
  for (const typed of ['000000', '', 'zzzzzz']) {
    const error = await approveCli(flow, seam({ typed })).then(() => null, e => e);
    assert.ok(error, `typed ${JSON.stringify(typed)} approved`); assert.equal(error.code, 'human_confirmation_mismatch'); assert.match(error.message, /Nothing was approved/);
  }
  assert.equal(connectionCount(), before); assert.ok(isPending(flow));
});

await check('H3', 'v3 W6.2 fallback: the right typed digest, shown on the owner\'s screen first, commits exactly one connection', async () => {
  const flow = await newFlow('lark'), digest = entry(flow.code).plan_digest, before = connectionCount(), human = seam();
  const out = await approveCli(flow, human);
  assert.equal(out.result.approved, true); assert.equal(connectionCount(), before + 1);
  assert.equal(human.asked.length, 1); assert.equal(human.asked[0].expected, digest.slice(0, 6));
  assert.ok(human.shown[0].includes(entry(flow.code)?.plan_digest_short ?? digest.slice(0, 4)), 'the digest was not on screen before the prompt');
});

await check('H4', 'v3 W6.2 fallback: the digest the person types is checked against the digest shown on screen, not one a caller supplies', async () => {
  const flow = await newFlow('lark'), digest = entry(flow.code).plan_digest, before = connectionCount();
  // A caller that read the preview can pass --plan-digest, but that proves nothing about a person: without the typed answer it commits nothing.
  const error = await approveCli(flow, seam({ typed: 'ffffff' }), ['--plan-digest', digest.slice(0, 12)]).then(() => null, e => e);
  assert.equal(error?.code, 'human_confirmation_mismatch'); assert.equal(connectionCount(), before);
});

await check('H5', 'v3 W6.2 fallback (rule g at the CLI): a repeated approval after a lost reply returns the original connection and no new connection; it still needs the person', async () => {
  const flow = await newFlow('lark'), human = seam();
  const first = await approveCli(flow, human), count = connectionCount(); // the first reply is "lost"
  assert.equal(isPending(flow), false, 'the approved pairing is still listed as pending');
  const piped = await approveCli(flow, seam({ tty: false })).then(() => null, e => e); // a piped replay is refused like any approve
  assert.equal(piped?.code, 'human_confirmation_required', piped?.message);
  const again = seam();
  const replay = await approveCli(flow, again);
  assert.equal(replay.result.connection_id, first.result.connection_id); assert.equal(replay.result.already_approved, true);
  assert.equal(connectionCount(), count); assert.equal(again.asked.length, 1, 'the replay did not ask the person');
  const wrong = await approveCli(flow, seam(), ['--plan-digest', 'a'.repeat(12)]).then(() => null, e => e);
  assert.match(wrong?.message ?? '', /^pairing_plan_changed: /); assert.equal(connectionCount(), count);
  const unknown = await connectCommand(['approve', 'ABCD-EFGH-JKLM-NPQR-STUV-WXYZ-23', '--worker', 'lark', '--json'], { request, operator: () => 'key', option: optionOf(['--worker', 'lark']), json: true, human: seam() }).then(() => null, e => e);
  assert.match(unknown?.message ?? '', /No pending pairing matches/, 'an unknown code must not be answered as an approval');
  const other = await newFlow('lark');
  const miss = await connectCommand(['approve', 'ABCD-EFGH-JKLM-NPQR-STUV-WXYZ-23', '--worker', 'lark', '--json'], { request, operator: () => 'key', option: optionOf(['--worker', 'lark']), json: true, human: seam() }).then(() => null, e => e);
  assert.ok(!miss.message.replaceAll('-', '').includes(other.code.replaceAll('-', '')), 'a no-match error printed another pending code');
});

await check('H6', 'v3 W6.2 fallback: the browser page and the requester\'s own routes never commit an approval (the page is GET-only)', async () => {
  const flow = await newFlow('lark'), before = connectionCount();
  const page = await hit(pub + flow.loc, flow.jar); assert.equal(page.status, 200); assert.ok(isPending(flow), 'reading the page consumed the pairing');
  for (const sub of ['approve', 'confirm', 'login']) {
    const res = await fetch(`${pub}${flow.loc}/${sub}`, { method: 'POST', redirect: 'manual', headers: { cookie: header(flow.jar), 'content-type': 'application/x-www-form-urlencoded' }, body: 'approve=1' });
    assert.ok(res.status >= 300 || res.status === 200, 'the page route answered'); assert.equal(connectionCount(), before, `POST ${sub} on the page committed`);
  }
  assert.ok(isPending(flow), 'the page changed the pairing');
});

await check('H7', 'v3 W6.2 fallback: no environment variable turns the confirmation off; only a terminal, a one-use parent handoff, or a test flag file in the home counts', async () => {
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
  const probeHome = fs.mkdtempSync(path.join(root, 'probe-'));
  const probe = (extra = {}) => spawnSync(process.execPath, ['--input-type=module', '-e', "import {humanSeam} from './src/human-confirmation.mjs';process.stdout.write(String(humanSeam.interactive()))"],
    { cwd: repoRoot, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: probeHome, ...extra } }).stdout;
  assert.equal(probe(), 'false', 'a piped process reads as a person');
  assert.equal(probe({ DALAN_HUMAN_SEAM: 'parent' }), 'false', 'DALAN_HUMAN_SEAM=parent still turns the confirmation off');
  assert.equal(probe({ DALAN_HUMAN_SEAM: '1' }), 'false');
  // A test stands in only by a flag file inside the fixture home.
  markTestHuman(probeHome); assert.equal(probe(), 'true', 'the test flag file in the home does not stand in');
  // The published package has no src/test-support, and there the file means nothing. The copy has what the package has of src and
  // the route records that src reads (package.json, files).
  const installed = path.join(probeHome, 'installed', 'src');
  fs.cpSync(path.join(repoRoot, 'src'), installed, { recursive: true, filter: from => from !== path.join(repoRoot, 'src', 'test-support') });
  fs.cpSync(path.join(repoRoot, 'qualification'), path.join(probeHome, 'installed', 'qualification'), { recursive: true });
  fs.copyFileSync(path.join(repoRoot, 'package.json'), path.join(probeHome, 'installed', 'package.json'));
  fs.symlinkSync(fs.realpathSync(path.join(repoRoot, 'node_modules')), path.join(probeHome, 'installed', 'node_modules'));
  assert.equal(spawnSync(process.execPath, ['--input-type=module', '-e', "import {humanSeam} from './src/human-confirmation.mjs';process.stdout.write(String(humanSeam.interactive()))"],
    { cwd: path.dirname(installed), encoding: 'utf8', env: { PATH: process.env.PATH, HOME: probeHome } }).stdout, 'false', 'an installed Dalan takes the test flag file for a person');
  fs.rmSync(path.join(probeHome, TEST_HUMAN_FLAG)); assert.equal(probe(), 'false');
  // dalan try hands its approve child a one-use nonce over fd 3; the same child shape without the nonce, or a
  // replay after the handoff was consumed, has no terminal.
  const child = ['--input-type=module', '-e', "import {humanSeam} from './src/human-confirmation.mjs';const ok=humanSeam.interactive();process.stdout.write(String(ok)+'/'+(ok?await humanSeam.typed('x','abc123'):'none'))"];
  const handed = await runWithHumanHandoff({ home: probeHome, command: process.execPath, args: child, cwd: repoRoot, env: { PATH: process.env.PATH, HOME: probeHome, DALAN_HUMAN_SEAM: 'parent' } });
  assert.equal(handed, 'true/abc123', 'the one-use parent handoff does not stand in');
  assert.equal(probe(), 'false', 'the handoff can be replayed after it was consumed');
  assert.equal(typeof humanSeam.interactive, 'function');
});

server.close(); as.close();
if (failures.length) { console.log(`FAILED: ${failures.join(', ')}`); process.exit(1); }
console.log('RESULT PASS');
process.exit(0);
