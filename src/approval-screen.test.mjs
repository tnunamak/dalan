// The approval screen: the first lines say who asks, what it can read, what it cannot do, how long that lasts and how to
// undo it, and each sentence is true for the grants that are live at that moment.
import { trustWorker } from '../scripts/lib/trust-worker.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { approvalAccess, approvalSummary, approvalWho, describeClient, pendingSummary, shownName } from './client-approval.mjs';
import { COMMANDS, resolveHelp } from './cli-help.mjs';
import { formatInbox } from './inbox.mjs';
import { connectCommand, dalanCommand, formatPending, ownCommands } from './connect-cli.mjs';
import { describeAttempt, runTry } from './try.mjs';
import { fixtureEnv } from './test-support/fixture-env.mjs';
import { reservedPort } from './test-support/port.mjs';
import { npxLayout } from './test-support/npx-layout.mjs';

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

test('a client whose identity cannot be checked is not called by a name of its own, and a program is not said to be in a browser', () => {
  for (const [uri, who, said] of [['http://127.0.0.1:43210/callback', 'A program on a computer', '"Some App".'], ['https://vendor.example/cb', 'The person at that browser', '"Some App" at vendor.example.']]) {
    const text = summary({ view: view(uri) });
    assert.ok(text.startsWith(`${who} wants to be your worker "assistant". Not checked: the app calls itself ${said}`), text);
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
  assert.match(text, /\nCode ABCD-1234\. Approve only if you see this code on the page you opened or in the terminal where you started "dalan worker run", or your teammate read it to you\.\n/);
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
  assert.equal(short, [...summary().split('\n'), 'Code K7TQ-94AB. Approve only if you see this code on the page you opened or in the terminal where you started "dalan worker run", or your teammate read it to you.',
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

test('a command names the bridge home when a bare one would act on another, and runs this CLI', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "owner's-"));
  try {
    const service = path.join(home, 'service'), bin = fileURLToPath(new URL('../bin/dalan.mjs', import.meta.url));
    const of = (env, argv1 = bin) => dalanCommand({ PATH: '', ...env }, argv1);
    assert.equal(of({ HOME: home }), 'dalan');
    assert.equal(of({ HOME: service, DALAN_HOME: service, DALAN_CALLER_HOME: home, XDG_CONFIG_HOME: path.join(home, 'xdg') }),
      `DALAN_HOME='${service.replaceAll("'", "'\\''")}' node '${bin.replaceAll("'", "'\\''")}'`);
    // The recorded default needs no prefix.
    fs.mkdirSync(path.join(service, '.config'), { recursive: true });
    fs.mkdirSync(path.join(home, '.config/dalan'), { recursive: true });
    fs.writeFileSync(path.join(home, '.config/dalan/home'), `${service}\n`);
    assert.equal(of({ HOME: service, DALAN_HOME: service, DALAN_CALLER_HOME: home }), 'dalan');

    // A person who has Dalan through npx only has no `dalan`, also when a coding agent started the MCP server that prints the command.
    const { bin: npxBin, script: npxScript } = npxLayout(home, bin), installed = path.join(home, 'installed');
    fs.mkdirSync(installed, { recursive: true }); fs.symlinkSync(bin, path.join(installed, 'dalan'));
    const npx = { PATH: npxBin, npm_command: 'exec' }, trial = path.join(home, 'trial');
    assert.equal(of({ HOME: home, ...npx }, npxScript), 'npx @tnunamak/dalan');
    assert.equal(of({ HOME: service, DALAN_HOME: service, DALAN_CALLER_HOME: home, ...npx }, npxScript), 'npx @tnunamak/dalan', 'the recorded default');
    assert.equal(of({ HOME: home, DALAN_HOME: trial, ...npx }, npxScript), `DALAN_HOME='${trial.replaceAll("'", "'\\''")}' npx @tnunamak/dalan`);
    assert.equal(of({ HOME: home, ...npx, PATH: installed }), 'dalan', 'an installed Dalan in a program that npx started');
    // The service hands a run to its own package, which is not in npx's folder.
    assert.equal(of({ HOME: home, DALAN_HOME: trial, PATH: npxBin, npm_command: 'exec', DALAN_FOLLOWED: '1' }).endsWith("' npx @tnunamak/dalan"), true);

    // What the user typed stays: a quoted word, and a folder also when its name holds a quote.
    const typed = "unknown decision 'say dalan submit'. Run dalan materialize r --dir '/tmp/it'\\''s dalan submit' --approve";
    assert.equal(ownCommands(typed, { HOME: home, ...npx }, npxScript), typed.replace('Run dalan', 'Run npx @tnunamak/dalan'));

    // The inbox: the command is Dalan's, the title is the user's.
    const row = { group: 'finished_unread', request_id: 'r1', worker: 'w', status: 'finished', title: 'say dalan submit now', next: ['dalan get r1'] };
    assert.match(formatInbox({ total: 1, items: [row], counts: {} }, line => ownCommands(line, { HOME: home, ...npx }, npxScript)), /say dalan submit now {2}-> npx @tnunamak\/dalan get r1/);

    // Every command that any help page names is one that works. ("the dalan entry" and "the dalan program" are not commands.)
    const pages = [['help'], ['help', '--all'], ['help', '--internal'], ['submit', '--help', '--all'], ...COMMANDS.map(({ name }) => [name, '--help'])].map(args => resolveHelp(args, { freeTextCommandHelp: true }).text);
    const under = pages.map(page => ownCommands(page, { HOME: home, DALAN_HOME: trial, ...npx }, npxScript));
    const installFirst = 'npm install -g @tnunamak/dalan && dalan service install';
    assert.ok(under.some(page => page.includes(`Install: ${installFirst} --worker NAME`)), 'a service needs an installed Dalan');
    assert.deepEqual(under.flatMap(page => page.replaceAll(installFirst, '').split('\n')).filter(line => /(?<![\w@/.-])(?!(?<=\bthe )dalan (?:entry|program)\b)dalan [a-z<-]/.test(line)), [], 'plain commands in the help');
    assert.match(under[0], /\n.*npx @tnunamak\/dalan <command> --help/);
    assert.doesNotMatch(under[0], /DALAN_HOME='[^']*' npx @tnunamak\/dalan (help|--version|<command>)/);
    assert.equal(ownCommands('dalan --versions, dalan help2', { HOME: home, ...npx }, npxScript), 'dalan --versions, dalan help2');
    const typedHelp = spawnSync(process.execPath, [path.join(npxBin, 'dalan'), 'help'], { env: { HOME: home, ...npx }, encoding: 'utf8' }).stdout;
    assert.match(typedHelp, /npx @tnunamak\/dalan <command> --help/);

    // An npx copy refuses to install a service, so that advice installs Dalan first, once.
    const forNpx = text => ownCommands(text, { HOME: home, DALAN_HOME: trial, ...npx }, npxScript);
    assert.equal(forNpx('Run `dalan service install --worker w` again.'), `Run \`${installFirst} --worker w\` again.`);
    const told = 'Run:\n  npm install -g @tnunamak/dalan\n  dalan service install --worker w';
    assert.equal(forNpx(told), told);
    assert.equal(forNpx('use dalan service install|uninstall'), 'use npx @tnunamak/dalan service install|uninstall');

    const advice = 'Start it: `npx @tnunamak/dalan try --local`. Look with `dalan service status`, or run dalan get ID. The dalan word stays.';
    assert.equal(ownCommands(advice, { HOME: home, PATH: installed }, bin), advice);
    assert.equal(ownCommands(advice, { HOME: home, DALAN_HOME: trial, ...npx }, npxScript), `Start it: \`npx @tnunamak/dalan try --local\`. Look with \`npx @tnunamak/dalan service status\`, or run ${of({ HOME: home, DALAN_HOME: trial, ...npx }, npxScript)} get ID. The dalan word stays.`);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('the address shows its port when it is not the usual one, and a very long one keeps its end', () => {
  const who = uri => approvalWho(view(uri), 'assistant')[0];
  assert.match(who('https://chatgpt.com:444/cb'), /calls itself "Some App" at chatgpt\.com:444\.$/);
  assert.match(who(HOSTED), /^ChatGPT \(chatgpt\.com, /);
  const long = who(`https://${'approve-this-it-is-checked.'.repeat(5)}not-yours.evil.example/cb`);
  assert.match(long, / at approve-this-it-is-…[a-z.-]*not-yours\.evil\.example\.$/);
  assert.ok(long.split(' at ').at(-1).length <= 61, long);
  // Signs that show nothing and are not default-ignorable.
  assert.equal(shownName('A\u{13441}\u{13442}\u{1D159}\u{16FE4}B'), 'AB');
});

test('the owner guides ask for --verbose where they ask for the client ID and redirect', () => {
  for (const name of ['chatgpt-worker-onboarding', 'claude-worker-onboarding', 'connect-chatgpt', 'manual-setup']) {
    const text = fs.readFileSync(new URL(`../docs/${name}.md`, import.meta.url), 'utf8');
    assert.match(text, /dalan connect pending --verbose/, name);
    assert.doesNotMatch(text, /^\s*dalan connect pending$/m, name);
  }
});

test('a refused approval names the next command for this bridge home', async t => {
  const before = process.env.DALAN_HOME;
  process.env.DALAN_HOME = '/elsewhere/bridge';
  t.after(() => { if (before === undefined) delete process.env.DALAN_HOME; else process.env.DALAN_HOME = before; });
  const request = async () => ({ window: { worker: 'assistant', expires_at: 'soon' }, pending: [] });
  const refused = await connectCommand(['approve', 'K7TQ-94AB', '--worker', 'assistant'], { request, operator: () => 'key', json: false,
    option: flag => flag === '--worker' ? 'assistant' : null }).then(() => null, error => error);
  assert.match(refused.message, /compare codes with DALAN_HOME='\/elsewhere\/bridge' [^\n]*' connect pending before approval\./);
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
  assert.match(first, /<p>A program on a computer wants to be your worker &quot;assistant&quot;\. Not checked:/);
  assert.match(dalan('connect', 'pending'), NO_TOOL);

  trustWorker(home, 'assistant');
  const spec = path.join(home, 'tool.json');
  fs.writeFileSync(spec, JSON.stringify({ name: 'tell_me', description: 'Ask the owner a question.', class: 'write', handler: { kind: 't3_post', thread_id: 'thread-1' },
    inputSchema: { type: 'object', properties: { kind: { type: 'string' }, text: { type: 'string' } }, required: ['kind', 'text'], additionalProperties: false } }), { mode: 0o600 });
  dalan('tool', 'add', '--file', spec);
  dalan('tool', 'grant', 'tell_me', 'assistant');

  const screen = dalan('connect', 'pending');
  assert.ok(screen.startsWith('A program on a computer wants to be your worker "assistant". Not checked: the app calls itself "Some App".\n'), screen);
  assert.match(screen, /\(now: me\/private\)[\s\S]*may also push its own branch[\s\S]*tools you granted it: tell_me\./);
  assert.doesNotMatch(screen, NO_TOOL);
  assert.doesNotMatch(screen, /client_id/);
  // Anyone with the connector URL can open the page: it says who asks, and nothing about what this bridge holds.
  const page = await browser();
  assert.doesNotMatch(page, /me\/private|tell_me|no tool|can read|push|goes to its provider|sign-in lasts|Undo|replaces/);
  // A bare `dalan` of this owner acts on another home, so the printed commands name this one.
  const elsewhere = spawnSync(process.execPath, [bin, 'connect', 'pending'], { env: { ...env, HOME: path.join(home, 'owner'), PATH: '' }, encoding: 'utf8' });
  assert.match(elsewhere.stdout, new RegExp(`\nUndo: DALAN_HOME='${home}' node '[^']+dalan\\.mjs' connect revoke assistant\n[\\s\\S]*\nAPPROVE {5}DALAN_HOME='${home}' node '[^']+dalan\\.mjs' connect approve `), elsewhere.stdout + elsewhere.stderr);
  const json = JSON.parse(dalan('connect', 'pending', '--json'));
  const facts = JSON.parse(dalan('connect', 'pending', '--json', '--verbose')).pending[0].approval;
  assert.deepEqual([facts.repos, facts.access.push, facts.access.postTools], [['me/private'], true, ['tell_me']]);
  assert.deepEqual(Object.keys(json.pending[0]), ['code', 'worker', 'client_id', 'client_name', 'client_name_untrusted', 'native', 'redirect_uri', 'redirect_host', 'redirect_origin',
    'redirect_punycode', 'known_client', 'resource', 'scopes', 'age_seconds', 'expires_in_seconds', 'plan_digest', 'plan_digest_short', 'plan_facts']);
});

// A bridge in its own home, and a native client that signs in, is approved and holds tokens.
async function ownBridge(t, { worker = {}, extraEnv = {} } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-'));
  const config = path.join(home, '.config/dot-bridge');
  fs.mkdirSync(config, { recursive: true });
  fs.writeFileSync(path.join(config, 'workers.json'), JSON.stringify({ workers: { assistant: { repos: [], ...worker } } }), { mode: 0o600 });
  const port = await reservedPort(), origin = `http://127.0.0.1:${port}`;
  const env = fixtureEnv(home, { DALAN_HOME: home, DALAN_LEGACY_PROFILE: '0', DOT_BRIDGE_PORT: String(port), DOT_BRIDGE_AUTH_MODE: 'builtin',
    DALAN_WORKERS_FILE: path.join(config, 'workers.json'), DALAN_TEST_OAUTH: '1', NODE_ENV: 'test', ...extraEnv });
  const bin = fileURLToPath(new URL('../bin/dalan.mjs', import.meta.url));
  const dalan = (...args) => {
    const run = spawnSync(process.execPath, [bin, ...args], { env, encoding: 'utf8' });
    assert.equal(run.status, 0, `${args.join(' ')}: ${run.stderr}${run.stdout}`);
    return run.stdout;
  };
  dalan('as-init', '--public-url', origin);
  let server = null;
  const ended = () => server.exitCode !== null || server.signalCode !== null ? Promise.resolve() : new Promise(resolve => server.once('exit', resolve));
  const start = async (trial = {}) => {
    server = spawn(process.execPath, [fileURLToPath(new URL('./server.mjs', import.meta.url))], { env: { ...env, ...trial }, stdio: ['pipe', 'pipe', 'pipe'] });
    let log = '';
    await new Promise((resolve, reject) => {
      server.stdout.on('data', data => { if (/MCP listening on /.test(String(data))) resolve(); });
      server.stderr.on('data', data => { log += data; });
      server.once('exit', () => reject(new Error(log)));
    });
    return server;
  };
  const stop = async (signal = 'SIGTERM') => { server.kill(signal); await ended(); };
  t.after(async () => { if (server && server.exitCode === null && server.signalCode === null) await stop('SIGKILL'); fs.rmSync(home, { recursive: true, force: true }); });
  const secret = () => fs.readFileSync(path.join(config, 'env'), 'utf8').match(/BRIDGE_PATH_SECRET=(.+)/)[1];
  // With `approve: false` it stops at the page that waits for the owner.
  const signIn = async ({ redirect = 'http://127.0.0.1:43210/callback', approve = true } = {}) => {
    const mcp = `${origin}/${secret()}/mcp`, oauth = `${origin}/${secret()}/oauth`;
    dalan('connect', 'stop');
    dalan('connect', 'start', '--worker', 'assistant');
    const client = await (await fetch(`${oauth}/reg`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ redirect_uris: [redirect], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], application_type: redirect.startsWith('https:') ? 'web' : 'native', client_name: 'Some App' }) })).json();
    const verifier = 'v'.repeat(43), jar = new Map();
    const send = async url => {
      const reply = await fetch(new URL(url, origin), { redirect: 'manual', headers: { connection: 'close', cookie: [...jar].map(pair => pair.join('=')).join('; ') } });
      for (const line of reply.headers.getSetCookie()) { const [pair] = line.split(';'), at = pair.indexOf('='); if (pair.slice(at + 1)) jar.set(pair.slice(0, at), pair.slice(at + 1)); else jar.delete(pair.slice(0, at)); }
      return reply;
    };
    const auth = await send(`${oauth}/auth?${new URLSearchParams({ client_id: client.client_id, response_type: 'code', redirect_uri: redirect, scope: 'dalan.read dalan.work', state: 's',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', resource: mcp })}`);
    const interaction = auth.headers.get('location');
    const waiting = await send(interaction), page = await waiting.text();
    const code = /class="code">([A-Z0-9-]+)</.exec(page)[1];
    if (!approve) return { page, code };
    dalan('connect', 'approve', code, '--worker', 'assistant', '--confirm-redirect', redirect);
    const done = await send(interaction);
    const back = await send(done.headers.get('location'));
    const token = await (await fetch(`${oauth}/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: client.client_id, grant_type: 'authorization_code', code: new URL(back.headers.get('location'), origin).searchParams.get('code'), redirect_uri: redirect, code_verifier: verifier, resource: mcp }) })).json();
    assert.ok(token.access_token, JSON.stringify(token));
    const call = (name, args = {}) => fetch(mcp, { method: 'POST', headers: { connection: 'close', authorization: `Bearer ${token.access_token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) }).then(async reply => ({ status: reply.status, challenge: reply.headers.get('www-authenticate'), text: await reply.text() }));
    return { call, page, headers: waiting.headers, code, clientId: client.client_id, oauth };
  };
  const live = () => JSON.parse(dalan('connect', 'list')).connections.filter(item => item.revoked_at === null).length;
  return { home, env, dalan, start, stop, ended, signIn, live };
}

const TRIAL = { DALAN_TRIAL_WORKER: 'assistant' };
const within = (promise, what) => Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error(what)), 8000).unref())]);

test('a trial bridge ends its sign-in when it stops and when it starts, and ends itself when its parent is gone', async t => {
  const bridge = await ownBridge(t);
  fs.writeFileSync(path.join(bridge.home, '.dalan-trial'), '');
  // A stop, by any of the signals, ends the sign-in: also one approved from another terminal that no trial screen ever showed.
  for (const signal of ['SIGTERM', 'SIGHUP']) {
    await bridge.start(TRIAL);
    const { call } = await bridge.signIn();
    assert.equal((await call('list_pending')).status, 200);
    await bridge.stop(signal);
    await bridge.start();
    assert.equal(bridge.live(), 0, `after ${signal}`);
    await bridge.stop();
  }
  // A trial's Dalan that was killed leaves a sign-in; the next start of the trial ends it before anything can use it.
  await bridge.start(TRIAL);
  const { call } = await bridge.signIn();
  await bridge.stop('SIGKILL');
  await bridge.start(TRIAL);
  assert.equal((await call('list_pending')).status, 401);
  // Its stdin closes when the process that started it is gone, however it went.
  const server = await (async () => { await bridge.stop(); return bridge.start(TRIAL); })();
  await bridge.signIn();
  server.stdin.end();
  await within(bridge.ended(), 'a trial bridge outlived its parent');
  await bridge.start();
  assert.equal(bridge.live(), 0, 'the sign-in ended with it');
  await bridge.stop();
});

test('the sign-in page of a trial sends the person to the terminal, that of a service names the commands, and the app has no say', async t => {
  const bridge = await ownBridge(t);
  // Everything an owner may want to check stays on the page, in both.
  const details = ({ page, headers, code, clientId }) => {
    const [top, facts] = page.split('<h2>Details</h2>');
    assert.ok(top.includes(`class="code">${code}<`) && !top.includes(clientId), page);
    assert.match(top, /Not checked: the app calls itself &quot;Some App&quot;/);
    for (const label of ['Client ID', 'Redirect', 'Issuer', 'Resource', 'Scopes', 'Plan digest', 'Window ends']) assert.match(facts, new RegExp(`<dt>${label}`), label);
    assert.ok(facts.includes(clientId));
    assert.match(facts, /identity not verified/);
    assert.match(headers.get('content-security-policy'), /^default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'/);
    assert.doesNotMatch(page, /<script|<link|url\(|@import/i);
  };
  const refusal = async ({ oauth }) => { bridge.dalan('connect', 'stop'); const reply = await fetch(`${oauth}/auth?response_type=code`, { redirect: 'manual' }); assert.equal(reply.status, 403); return reply.text(); };

  // The setting alone does not make a trial; the home must be one too.
  await bridge.start(TRIAL);
  const hosted = await bridge.signIn({ redirect: 'https://app.example.invalid/callback', approve: false });
  assert.ok(hosted.page.includes(`check that <code>dalan connect pending</code> shows this code. Then run:</p><pre>dalan connect approve ${hosted.code} --worker assistant</pre>`), hosted.page);
  // For a program on this computer Dalan refuses that short command, so the page must not show it.
  const service = await bridge.signIn();
  details(service);
  assert.ok(service.page.includes('run <code>dalan connect pending</code>. If it shows this code, run the line that it prints after <strong>APPROVE</strong>.'), service.page);
  assert.doesNotMatch(service.page, /<pre>|dalan connect approve/);
  assert.doesNotMatch(service.page, /trial/i);
  assert.match(await refusal(service), /<code>dalan connect start --worker NAME<\/code>/);
  await bridge.stop();

  fs.writeFileSync(path.join(bridge.home, '.dalan-trial'), '');
  await bridge.start(TRIAL);
  const trial = await bridge.signIn();
  details(trial);
  assert.ok(trial.page.includes('Look at the terminal where the trial runs. Wait a few seconds until it asks about this code, then answer <strong>y</strong> there. If it asks about another code, answer <strong>N</strong> and wait for this one. Close this page only if this code does not come.'), trial.page);
  const refused = await refusal(trial);
  assert.match(refused, /This Dalan trial is not waiting for a sign-in right now\./);
  for (const text of [trial.page, refused]) assert.doesNotMatch(text, /dalan (connect|try|service)|<pre>/, 'a trial page names no command');
  await bridge.stop();
});

test('an ordinary Dalan keeps its sign-ins and does not watch who started it', async t => {
  const bridge = await ownBridge(t);
  const server = await bridge.start();
  const { call } = await bridge.signIn();
  await new Promise(resolve => server.stdin.end(resolve));
  for (let asked = 0; asked < 5; asked++) assert.equal((await call('list_pending')).status, 200);
  await bridge.stop();
  await bridge.start();
  assert.equal((await call('list_pending')).status, 200);
  assert.equal(bridge.live(), 1);
});

test('a list_pending that waits gets nothing once the sign-in has ended', async t => {
  const bridge = await ownBridge(t, { worker: { pending_wait: true }, extraEnv: { DALAN_CATALOG_PROFILE: 'batch-claim-v1' } });
  await bridge.start();
  const { call } = await bridge.signIn();
  const held = call('list_pending', { wait_ms: 20_000, free_slots: 1 });
  // A second list on the same connection answers without waiting only while the first one waits.
  for (let probe = 0; probe < 100 && !/waited_ms\\?":0/.test((await call('list_pending', { wait_ms: 1, free_slots: 1 })).text); probe++);
  bridge.dalan('connect', 'revoke', 'assistant');
  const file = path.join(bridge.home, 'job.json');
  fs.writeFileSync(file, JSON.stringify({ schema_version: 1, request_id: 'req_after_revoke_01', brief: 'SENT-AFTER-REVOKE', inputs: [], expected_output: 'Text.', execution_scope: 'read-only' }), { mode: 0o600 });
  bridge.dalan('submit', '--worker', 'assistant', '--execution', 'none', '--deliver', 'none', '--consumer', 'owner-digest', '--file', file, '--json');
  const answer = await within(held, 'the held list never answered');
  // The call was let in, so it is told why it gets nothing; the next one is not let in.
  assert.equal(answer.status, 200, answer.text);
  assert.match(answer.text, /connection_not_live/);
  assert.match(answer.text, /"isError":true/);
  assert.doesNotMatch(answer.text, /req_after_revoke|SENT-AFTER-REVOKE/);
  const next = await call('list_pending');
  assert.equal(next.status, 401, next.text);
  assert.match(next.challenge, /^Bearer /);
});

test('the trial setting does nothing in a home that `dalan try` did not make', async t => {
  const bridge = await ownBridge(t);
  await bridge.start();
  const { call } = await bridge.signIn();
  await bridge.stop();
  const server = await bridge.start(TRIAL);
  const lines = fs.readFileSync(path.join(bridge.home, '.local/state/dot-bridge/requests.jsonl'), 'utf8').split('\n');
  assert.equal(lines.filter(line => line.includes('"trial_setting_ignored"')).length, 1, 'one line says why');
  assert.equal((await call('list_pending')).status, 200, 'the start ended nothing');
  await new Promise(resolve => server.stdin.end(resolve));
  for (let asked = 0; asked < 5; asked++) assert.equal((await call('list_pending')).status, 200);
  await bridge.stop();
  await bridge.start();
  assert.equal(bridge.live(), 1, 'the stop ended nothing');
});

test("a trial's Dalan that had to be killed is not reported as having ended its sign-in", { timeout: 30_000 }, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ak-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const config = path.join(home, '.config/dot-bridge');
  fs.mkdirSync(config, { recursive: true });
  fs.writeFileSync(path.join(home, '.dalan-trial'), '');
  fs.writeFileSync(path.join(config, 'workers.json'), '{}');
  const controller = new AbortController();
  let output = '';
  // A stand-in Dalan that says it listens and then ignores SIGTERM.
  const spawnServer = () => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
    child.kill = signal => { if (signal === 'SIGKILL') { child.stdout.end(); child.stderr.end(); child.emit('exit', null, signal); child.emit('close', null, signal); } };
    queueMicrotask(() => { child.stdout.write('MCP listening\n'); controller.abort(); });
    return child;
  };
  await runTry({ argv: ['--home', home], env: { PATH: process.env.PATH }, input: new PassThrough(), signal: controller.signal, pickPort: async () => 9876, spawnServer,
    out: { write: text => { output += text; } } });
  assert.match(output, /was killed\. Its sign-in is still recorded; nothing can use it now, and the next start of this trial ends it\./);
  assert.match(output, /Stopped\. Trial home kept at /);
  assert.doesNotMatch(output, /removed|sign-in has ended/);
});
