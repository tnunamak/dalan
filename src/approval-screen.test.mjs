// The approval screen: the first lines say who asks, what it can read, what it cannot do, how long that lasts and how to
// undo it, and each sentence is true for the grants that are live at that moment.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { approvalAccess, approvalSummary, approvalWho, describeClient, pendingSummary, shownName } from './client-approval.mjs';
import { connectCommand, formatPending, homePrefix } from './connect-cli.mjs';
import { describeAttempt } from './try.mjs';
import { fixtureEnv } from './test-support/fixture-env.mjs';
import { reservedPort } from './test-support/port.mjs';

const NO_TOOL = /Through Dalan it has no tool to send, approve or publish a job\./;
const signInSeconds = { grant: 90 * 86400, refresh: 30 * 86400 };
const NOTHING = { push: false, commandTools: [], fileTools: [], postTools: [], otherTools: [], t3Read: false, t3Send: false };
const view = redirectUri => describeClient({ name: 'Some App', clientId: 'client-1', redirectUri, worker: 'assistant', issuer: '', resource: '', scopes: [] });
const HOSTED = 'https://chatgpt.com/connector_platform_oauth_redirect';
const summary = (change = {}) => approvalSummary({ view: view(HOSTED), worker: 'assistant', scopes: ['dalan.read', 'dalan.work'], repos: [],
  access: NOTHING, signInSeconds, ...change }).join('\n');

test('a checked hosted client with no grants: who, what it reads, what it cannot do, how long, how to undo', () => {
  assert.equal(summary(), [
    'ChatGPT (chatgpt.com, checked by its address, not whose account it is) wants to be your worker "assistant".',
    'Now it can read: every job sent to assistant, and the repositories you allow for it (none yet).',
    'That content goes to its provider. Through Dalan it has no tool to send, approve or publish a job.',
    'Its sign-in lasts at most 90 days, and at most 30 days without use.',
    'Undo: dalan connect revoke assistant',
  ].join('\n'));
});

test('a client whose identity cannot be checked is the person at that browser, and its name is only what it says', () => {
  for (const [uri, said] of [['http://127.0.0.1:43210/callback', '"Some App" (a program on their computer).'], ['https://vendor.example/cb', '"Some App" at vendor.example.']]) {
    const text = summary({ view: view(uri) });
    assert.ok(text.startsWith(`The person at that browser wants to be your worker "assistant". Not checked: the app calls itself ${said}`), text);
    assert.doesNotMatch(text, /checked by its address/);
  }
});

test('each live grant adds its line, and the no-tool sentence stays only while it is true', () => {
  const cases = [
    // [access, the added line, whether the no-tool sentence is still true]
    [{ push: true }, /may also push its own branch and open a draft pull request/, false],
    [{ commandTools: ['run_tests'] }, /can also run commands with tools you granted it: run_tests\./, false],
    [{ postTools: ['tell_me'] }, /can also post messages into a T3 thread of yours with tools you granted it: tell_me\./, false],
    [{ otherTools: ['new_kind'] }, /can also use other tools you granted it: new_kind\./, false],
    [{ t3Send: true }, /your approval to send one exact message/, false],
    [{ t3Read: true }, /can also read the T3 thread that a job of its reports to/, true],
    [{ fileTools: ['snapshot'] }, /can also read files with tools you granted it: snapshot\./, true],
  ];
  const plain = summary().split('\n');
  for (const [change, line, noTool] of cases) {
    const lines = summary({ access: { ...NOTHING, ...change } }).split('\n');
    assert.equal(lines.filter(item => !plain.includes(item) && line.test(item)).length, 1, `${JSON.stringify(change)}: ${lines.join(' / ')}`);
    assert.equal(NO_TOOL.test(lines.join('\n')), noTool, JSON.stringify(change));
    assert.equal(lines.length, plain.length + 1, JSON.stringify(change));
  }
});

test('what could not be read is said, never assumed to be nothing', () => {
  const text = summary({ access: null, repos: null });
  assert.doesNotMatch(text, NO_TOOL);
  assert.match(text, /repositories you allow for it \(could not be read\)/);
  assert.match(text, /could not read what else this worker was granted/);
});

test('an app name cannot pass for a line or a word of Dalan', () => {
  // A closing quote that is not one, blank and invisible characters that would wrap into a line of their own, and length.
  assert.equal(shownName('x\u201d (a program). ChatGPT'), "x' (a program). ChatGPT");
  assert.equal(shownName('a"b\uff02c\u00abd\u2018\u2018e'), "a'b'c'd'e");
  assert.equal(shownName('App\u2800\u2800\u3164\u115f\uffa0\u200b\ufe0f Checked'), 'App Checked');
  const long = shownName(`Your own ChatGPT.${' '.repeat(3)}${'y'.repeat(60)}`);
  assert.equal([...long].length, 40);
  assert.ok(long.endsWith('…'), long);
  const [who] = approvalWho(describeClient({ name: 'x\u201d. Checked.', clientId: 'c', redirectUri: 'https://vendor.example/cb', worker: 'assistant', issuer: '', resource: '', scopes: [] }), 'assistant');
  assert.ok(who.endsWith(`Not checked: the app calls itself "x'. Checked." at vendor.example.`), who);
  // A trial's screen shows the same name and asks for the same check of the code.
  const { text } = describeAttempt({ code: 'ABCD-1234', client_id: 'c', client_name: 'App\u2800\u201d ok', redirect_uri: 'https://vendor.example/cb', resource: '', scopes: ['dalan.read'] }, '');
  assert.match(text, /\nCode ABCD-1234\. Approve only if the page you opened, or your teammate read to you, shows this code\.\n/);
  assert.match(text, /client_name \[untrusted, set by the app\] "App' ok"/);
});

test('a sign-in that asks for no job or work access claims none', () => {
  const text = summary({ scopes: ['t3.read'], access: { ...NOTHING, push: true, commandTools: ['run_tests'] } });
  assert.match(text, /It did not ask to read your jobs\.\nThrough Dalan it has no tool/);
  assert.doesNotMatch(text, /goes to its provider|push its own branch|run commands/);
  assert.doesNotMatch(summary({ scopes: [], replaces: true }), /gets its queued/);
  // Read alone sees jobs; repositories come with a claimed job, which only work can do.
  const readOnly = summary({ scopes: ['dalan.read'], repos: ['me/one'] });
  assert.match(readOnly, /Now it can read: every job sent to assistant\.\nThat content goes to its provider\./);
  assert.doesNotMatch(readOnly, /repositor|me\/one/);
});

test('access comes from the grants that are live now', () => {
  const kinds = { run_tests: 'command', old: 'command', ask: 'worker_question', t3_thread_read: 't3_control', t3_thread_send: 't3_control', tell_me: 't3_post' };
  const grant = (tool, extra = {}) => ({ tool, worker: 'assistant', scope: null, expires_at: null, ...extra });
  const nowMs = Date.parse('2030-01-01T00:00:00Z');
  const of = (grants, change = {}) => approvalAccess({ worker: 'assistant', grants, kindOf: name => kinds[name], push: false, t3: true,
    t3ReadTools: new Set(['t3_thread_read']), t3ReadToolsOff: false, nowMs, ...change });
  assert.deepEqual(of([grant('run_tests'), grant('run_tests'), grant('old', { expires_at: '2029-01-01T00:00:00Z' }), grant('ask'), grant('tell_me', { worker: 'other' })]),
    { ...NOTHING, commandTools: ['run_tests'] });
  assert.equal(of([grant('t3_thread_read')]).t3Read, true);
  assert.equal(of([grant('t3_thread_read')], { t3: false }).t3Read, false);
  assert.equal(of([grant('t3_thread_read')], { t3ReadToolsOff: true }).t3Read, false);
  assert.equal(of([grant('t3_thread_read', { scope: { threads: [] } })]).t3Read, false);
  assert.equal(of([grant('t3_thread_send', { expires_at: '2031-01-01T00:00:00Z' })]).t3Send, true);
});

test('the pending screen puts those lines first and the IDs behind --verbose', () => {
  const pairing = { code: 'K7TQ-94AB', worker: 'assistant', client_id: 'client-1', client_name: 'Some App', redirect_uri: HOSTED, resource: 'https://bridge.example/<secret>/mcp',
    scopes: ['dalan.read', 'dalan.work'], age_seconds: 1, expires_in_seconds: 90, native: false, approval: { repos: [], access: NOTHING, replaces: false, sign_in_seconds: signInSeconds }, plan_digest_short: '9f3a-11c0-7b2e', plan_facts: { repos: [] } };
  const result = { window: { worker: 'assistant', expires_at: 'soon' }, pending: [pairing] };
  const short = formatPending(result);
  assert.equal(short, [...summary().split('\n'), 'Code K7TQ-94AB. Approve only if the page you opened, or your teammate read to you, shows this code.',
    'Plan digest 9f3a-11c0-7b2e. Approval is refused if the facts behind it change.',
    'APPROVE     dalan connect approve K7TQ-94AB --worker assistant', '', 'Pairing window open for worker assistant until soon (--verbose: all IDs)'].join('\n'));
  assert.match(formatPending(result, { verbose: true }), /client_id {3}"client-1"/);
});

test('ending a current sign-in is not in the command to paste', () => {
  const pairing = (native, redirect_uri) => ({ code: 'K7TQ-94AB', worker: 'assistant', client_id: 'c', client_name: 'App', redirect_uri, resource: '', scopes: ['dalan.read'], native,
    age_seconds: 1, expires_in_seconds: 9, approval: { repos: [], access: NOTHING, replaces: true, sign_in_seconds: signInSeconds }, plan_facts: { repos: [], replaces_connection: 'conn-1' } });
  for (const p of [pairing(false, HOSTED), pairing(true, 'http://127.0.0.1:43210/callback')]) {
    const text = formatPending({ window: { worker: 'assistant', expires_at: 'soon' }, pending: [p] });
    assert.match(text, /\nAPPROVE {5}dalan connect approve K7TQ-94AB (?:(?!--replace)[^\n])*\n(?:[^\n]*typo check[^\n]*\n|[^\n]*this code only[^\n]*\n)* {12}add --replace to end the current sign-in\n/, text);
    assert.doesNotMatch(text.split('\n').find(line => line.startsWith('APPROVE')), /--replace/);
  }
});

test('a command names the bridge home when a bare one would act on another', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "owner's-"));
  try {
    const service = path.join(home, 'service');
    assert.equal(homePrefix({ HOME: home }), '');
    assert.equal(homePrefix({ HOME: service, DALAN_HOME: service, DALAN_CALLER_HOME: home, XDG_CONFIG_HOME: path.join(home, 'xdg') }),
      `DALAN_HOME='${service.replaceAll("'", "'\\''")}' `);
    // The recorded default needs no prefix.
    fs.mkdirSync(path.join(service, '.config'), { recursive: true });
    fs.mkdirSync(path.join(home, '.config/dalan'), { recursive: true });
    fs.writeFileSync(path.join(home, '.config/dalan/home'), `${service}\n`);
    assert.equal(homePrefix({ HOME: service, DALAN_HOME: service, DALAN_CALLER_HOME: home }), '');
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('a refused approval names the next command for this bridge home', async t => {
  const before = process.env.DALAN_HOME;
  process.env.DALAN_HOME = '/elsewhere/bridge';
  t.after(() => { if (before === undefined) delete process.env.DALAN_HOME; else process.env.DALAN_HOME = before; });
  const request = async () => ({ window: { worker: 'assistant', expires_at: 'soon' }, pending: [] });
  const refused = await connectCommand(['approve', 'K7TQ-94AB', '--worker', 'assistant'], { request, operator: () => 'key', json: false,
    option: flag => flag === '--worker' ? 'assistant' : null }).then(() => null, error => error);
  assert.match(refused.message, /compare codes with DALAN_HOME='\/elsewhere\/bridge' dalan connect pending before approval\./);
});

test('a bridge that sends no facts gets the one general line', () => {
  const general = 'After you approve, this client can read every job sent to assistant.';
  assert.deepEqual(pendingSummary({ worker: 'assistant' }), [general]);
  const text = formatPending({ window: { worker: 'assistant', expires_at: 'soon' }, pending: [{ code: 'K7TQ-94AB', worker: 'assistant', client_id: 'c', client_name: 'App', redirect_uri: HOSTED, resource: '', scopes: [], age_seconds: 1, expires_in_seconds: 9, native: false }] });
  assert.ok(text.startsWith(`${general}\nCode K7TQ-94AB. Approve only if`), text);
});

test('a grant added between reading and typing shows the new screen and asks again', async () => {
  let push = false;
  const pairing = () => ({ code: 'K7TQ-94AB', worker: 'assistant', client_id: 'client-1', client_name: 'Some App', redirect_uri: HOSTED, resource: '', scopes: ['dalan.read', 'dalan.work'],
    native: false, plan_digest: 'a'.repeat(64), plan_digest_short: 'aaaa-aaaa-aaaa', plan_facts: { repos: [] },
    approval: { repos: [], access: { ...NOTHING, push }, replaces: false, sign_in_seconds: signInSeconds } });
  const screens = [], sent = [];
  const request = async route => {
    if (route === '/connect/pending') return { window: { worker: 'assistant', expires_at: 'soon' }, pending: [pairing()] };
    sent.push({ route, screens: screens.length });
    return { approved: true };
  };
  await connectCommand(['approve', 'K7TQ-94AB', '--worker', 'assistant'], { request, operator: () => 'key', json: false,
    option: flag => flag === '--worker' ? 'assistant' : null,
    human: { interactive: () => true, show: text => screens.push(text), typed: async (_prompt, expected) => { push = true; return expected; } } });
  assert.equal(screens.length, 2);
  assert.match(screens[0], NO_TOOL);
  assert.match(screens[1], /^What this worker may do changed while you were reading\. Nothing is approved yet: read it again\.\n[\s\S]*may also push its own branch/);
  assert.doesNotMatch(screens[1], NO_TOOL);
  assert.deepEqual(sent, [{ route: '/connect/approve', screens: 2 }]);
});

// One real bridge: the lines come from the settings as they are when the owner looks, on the terminal and the browser page.
test('a running bridge shows the live grants, and `connect pending --json` carries none of the new text', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'approval-screen-'));
  const config = path.join(home, '.config/dot-bridge');
  fs.mkdirSync(config, { recursive: true });
  fs.writeFileSync(path.join(config, 'workers.json'), JSON.stringify({ workers: { assistant: { repos: ['me/private'] } } }), { mode: 0o600 });
  const port = await reservedPort(), origin = `http://127.0.0.1:${port}`;
  // The fixture preload is what lets a test bridge serve plain http on loopback.
  const env = fixtureEnv(home, { DALAN_HOME: home, DALAN_LEGACY_PROFILE: '0', DOT_BRIDGE_PORT: String(port), DOT_BRIDGE_AUTH_MODE: 'builtin',
    DALAN_WORKERS_FILE: path.join(config, 'workers.json'), DALAN_TEST_OAUTH: '1', NODE_ENV: 'test' });
  const bin = fileURLToPath(new URL('../bin/dalan.mjs', import.meta.url));
  const dalan = (...args) => {
    const run = spawnSync(process.execPath, [bin, ...args], { env, encoding: 'utf8' });
    assert.equal(run.status, 0, `${args.join(' ')}: ${run.stderr}${run.stdout}`);
    return run.stdout;
  };
  dalan('as-init', '--public-url', origin);
  const server = spawn(process.execPath, [fileURLToPath(new URL('./server.mjs', import.meta.url))], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  t.after(async () => {
    if (server.exitCode === null) { server.kill('SIGTERM'); await new Promise(resolve => server.once('exit', resolve)); }
    fs.rmSync(home, { recursive: true, force: true });
  });
  let log = '';
  await new Promise((resolve, reject) => {
    server.stdout.on('data', data => { if (/MCP listening on /.test(String(data))) resolve(); });
    server.stderr.on('data', data => { log += data; });
    server.once('exit', () => reject(new Error(log)));
  });
  const secret = fs.readFileSync(path.join(config, 'env'), 'utf8').match(/BRIDGE_PATH_SECRET=(.+)/)[1];
  const oauth = `${origin}/${secret}/oauth`, callback = 'http://127.0.0.1:43210/callback';
  dalan('connect', 'start', '--worker', 'assistant');
  const client = await (await fetch(`${oauth}/reg`, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ redirect_uris: [callback], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], application_type: 'native', client_name: 'Some App' }) })).json();
  const query = new URLSearchParams({ client_id: client.client_id, response_type: 'code', redirect_uri: callback, scope: 'dalan.read dalan.work', state: 's',
    code_challenge: 'x'.repeat(43), code_challenge_method: 'S256', resource: `${origin}/${secret}/mcp` });
  const auth = await fetch(`${oauth}/auth?${query}`, { redirect: 'manual' });
  const cookie = auth.headers.getSetCookie().map(line => line.split(';')[0]).join('; ');
  const browser = async () => (await fetch(origin + auth.headers.get('location'), { headers: { cookie } })).text();

  const first = await browser();
  assert.match(first, /<p>The person at that browser wants to be your worker &quot;assistant&quot;\. Not checked:/);
  assert.match(dalan('connect', 'pending'), NO_TOOL);

  dalan('worker', 'push', 'assistant', 'on');
  const spec = path.join(home, 'tool.json');
  fs.writeFileSync(spec, JSON.stringify({ name: 'tell_me', description: 'Ask the owner a question.', class: 'write', handler: { kind: 't3_post', thread_id: 'thread-1' },
    inputSchema: { type: 'object', properties: { kind: { type: 'string' }, text: { type: 'string' } }, required: ['kind', 'text'], additionalProperties: false } }), { mode: 0o600 });
  dalan('tool', 'add', '--file', spec);
  dalan('tool', 'grant', 'tell_me', 'assistant');

  const screen = dalan('connect', 'pending');
  assert.ok(screen.startsWith('The person at that browser wants to be your worker "assistant". Not checked: the app calls itself "Some App" (a program on their computer).\n'), screen);
  assert.match(screen, /\(now: me\/private\)[\s\S]*may also push its own branch[\s\S]*tools you granted it: tell_me\./);
  assert.doesNotMatch(screen, NO_TOOL);
  assert.doesNotMatch(screen, /client_id/);
  // Anyone with the connector URL can open the page: it says who asks, and nothing about what this bridge holds.
  const page = await browser();
  assert.doesNotMatch(page, /me\/private|tell_me|no tool|can read|push|goes to its provider|sign-in lasts|Undo|replaces/);
  // A bare `dalan` of this owner acts on another home, so the printed commands name this one.
  const elsewhere = spawnSync(process.execPath, [bin, 'connect', 'pending'], { env: { ...env, HOME: path.join(home, 'owner') }, encoding: 'utf8' });
  assert.match(elsewhere.stdout, new RegExp(`\nUndo: DALAN_HOME='${home}' dalan connect revoke assistant\n[\\s\\S]*\nAPPROVE {5}DALAN_HOME='${home}' dalan connect approve `), elsewhere.stdout + elsewhere.stderr);
  const json = JSON.parse(dalan('connect', 'pending', '--json'));
  const facts = JSON.parse(dalan('connect', 'pending', '--json', '--verbose')).pending[0].approval;
  assert.deepEqual([facts.repos, facts.access.push, facts.access.postTools], [['me/private'], true, ['tell_me']]);
  assert.deepEqual(Object.keys(json.pending[0]), ['code', 'worker', 'client_id', 'client_name', 'client_name_untrusted', 'native', 'redirect_uri', 'redirect_host', 'redirect_origin',
    'redirect_punycode', 'known_client', 'resource', 'scopes', 'age_seconds', 'expires_in_seconds', 'plan_digest', 'plan_digest_short', 'plan_facts']);
});
