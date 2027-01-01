import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { COMMANDS, resolveHelp as helpFor } from '../src/cli-help.mjs';
import { docsUrl } from '../src/docs-url.mjs';
import { handleFrame } from '../src/mcp-stdio.mjs';
import { SHORT_LIST } from '../src/mcp-short-list.mjs';
import { READ_API_COMMANDS } from '../src/read-api.mjs';
import { runtimeRefusalAsJson, unsupportedRuntime } from '../src/runtime-check.mjs';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-help-'));
process.on('exit', () => fs.rmSync(home, { recursive: true, force: true }));
const runDalan = (args, nodeArgs = []) => spawnSync(process.execPath, [...nodeArgs, 'bin/dalan.mjs', ...args],
  { env: { ...process.env, HOME: home, DALAN_HOME: '' }, encoding: 'utf8' });
const dalan = (...args) => runDalan(args);

test('no arguments print grouped help and exit 0', () => {
  const run = dalan();
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stderr, '');
  for (const heading of ['Getting started:', 'Everyday:', 'Operator:']) assert.match(run.stdout, new RegExp(`^${heading}$`, 'm'));
  assert.match(run.stdout, /^Start here: {2}dalan try$/m);
  assert.match(run.stdout, /dalan help --all/);
  assert.ok(run.stdout.split('\n').length < 40, 'the first screen stays short');
  assert.ok(!run.stdout.includes('break-usage-backfill'), 'internal commands stay off the first screen');
  assert.match(run.stdout, /^  offer\s/m);
  assert.match(run.stdout, /^  service\s/m);
  const all = dalan('help', '--all').stdout;
  for (const name of ['correct-active', 'follow', 'paths']) assert.match(all, new RegExp('^  ' + name + '\\s', 'm'));
  assert.ok(!run.stdout.includes('|'), 'no jammed usage line');
});

test('--help, -h and help print the same grouped screen as no arguments', () => {
  const bare = dalan().stdout;
  for (const args of [['--help'], ['-h'], ['help']]) assert.equal(dalan(...args).stdout, bare, args.join(' '));
});

test('an unknown command names itself, suggests a close match, points to --help and exits non-zero', () => {
  const run = dalan('bogus');
  assert.equal(run.status, 1);
  assert.equal(run.stdout, '');
  assert.equal(run.stderr, 'dalan: unknown command "bogus"\nRun \'dalan --help\' for usage.\n');
  for (const [typo, want] of [['stauts', 'status'], ['stat', 'status'], ['submitt', 'submit'], ['docter', 'doctor']]) {
    const close = dalan(typo);
    assert.equal(close.status, 1, typo);
    assert.match(close.stderr, new RegExp(`unknown command "${typo}"\\. Did you mean "${want}"\\?\\n`), typo);
    assert.match(close.stderr, /dalan --help/);
  }
  assert.deepEqual(JSON.parse(dalan('bogus', '--json').stderr), { error: 'unknown command "bogus"', kind: 'local' });
});

test('stop and uninstall name the commands that do it', () => {
  for (const [word, named] of [['stop', ['Ctrl-C', 'dalan cancel REQUEST_ID', 'dalan pause --reason TEXT', 'dalan service uninstall']],
    ['uninstall', ['dalan service uninstall', 'npm uninstall -g @tnunamak/dalan']]]) {
    const run = dalan(word), json = dalan(word, '--json');
    assert.deepEqual([run.status, json.status, run.stdout], [1, 1, '']);
    assert.ok(run.stderr.startsWith(`dalan: unknown command "${word}". Dalan has no "${word}".`), run.stderr);
    const parsed = JSON.parse(json.stderr);
    assert.deepEqual(Object.keys(parsed), ['error', 'kind']);
    for (const text of [run.stderr, parsed.error]) for (const command of named) assert.ok(text.includes(command), `${word}: ${command}`);
    for (const [, name, action] of run.stderr.matchAll(/\bdalan (service|cancel|pause) ?(uninstall)?/g)) {
      assert.match(dalan(name, '--help').stdout, new RegExp(action ?? name), 'the named command exists');
    }
  }
});

test('an unknown command is reported even when a default trial home exists', () => {
  fs.mkdirSync(path.join(home, '.local/share/dalan-trial'), { recursive: true });
  fs.writeFileSync(path.join(home, '.local/share/dalan-trial/.dalan-trial'), '');
  try {
    assert.match(dalan('bogus').stderr, /unknown command "bogus"/);
    assert.equal(dalan().status, 0);
  } finally { fs.rmSync(path.join(home, '.local'), { recursive: true, force: true }); }
});

test('help --all lists every command except internal ones, which help --internal lists', () => {
  const run = dalan('help', '--all'), internal = dalan('help', '--internal');
  assert.equal(run.status, 0, run.stderr);
  assert.equal(internal.status, 0, internal.stderr);
  for (const { name, internal: hidden } of COMMANDS) assert.match((hidden ? internal : run).stdout, new RegExp(`^  ${name} `, 'm'), name);
  assert.ok(run.stdout.startsWith(dalan().stdout), 'the full list extends the short screen');
});

test('per-command help prints usage and does not run the command', () => {
  for (const name of ['try', 'init', 'connect', 'submit', 'status', 'get', 'wait', 'inbox', 'worker', 'doctor', 'paths']) {
    for (const args of [[name, '--help'], ['help', name]]) {
      const run = dalan(...args);
      assert.equal(run.status, 0, `${args.join(' ')}: ${run.stderr}`);
      assert.equal(run.stderr, '');
      assert.match(run.stdout, new RegExp(`^Usage: dalan ${name}\\b`, 'm'), args.join(' '));
    }
  }
  assert.match(dalan('submit', '-h').stdout, /^Usage: dalan submit/m);
  assert.equal(dalan('help', 'bogus').status, 1);
});

test('admission accuracy help never opens the owner read route', () => {
  // Trap any attempted socket connection in the fixture child before I/O, rather than starting a bridge.
  const guard = 'data:text/javascript,' + encodeURIComponent(`
    import { Socket } from 'node:net';
    Socket.prototype.connect = function () {
      process.stderr.write('help attempted to open an admin socket\\n');
      process.exit(89);
    };
  `);
  for (const args of [['admission-accuracy', '--help'], ['admission-accuracy', '-h'], ['help', 'admission-accuracy']]) {
    const run = runDalan(args, ['--import', guard]);
    assert.equal(run.status, 0, `${args.join(' ')}: ${run.stderr}`);
    assert.equal(run.stderr, '');
    assert.match(run.stdout, /^Usage: dalan admission-accuracy\b/m);
  }
});

test('every command the CLI dispatches has a help entry', () => {
  const source = fs.readFileSync('bin/dot-worker.mjs', 'utf8');
  // bin/dalan.mjs dispatches these before the CLI loads, including the shared read commands.
  const dispatched = new Set(['try', 'setup', 'mcp', 'service', 'forecast', 'correct', ...READ_API_COMMANDS, 'offer', 'follow', 'correct-active']);
  for (const line of source.match(/^ {4}case '[a-z-]+'(?:: case '[a-z-]+')*/gm)) for (const m of line.matchAll(/'([a-z-]+)'/g)) dispatched.add(m[1]);
  const documented = new Set(COMMANDS.map(c => c.name));
  for (const name of dispatched) assert.ok(documented.has(name), `${name} has no entry in src/cli-help.mjs`);
  for (const name of documented) assert.ok(dispatched.has(name), `${name} is documented but not dispatched`);
});

test('required options are not shown as optional', () => {
  assert.match(dalan('wait', '--help').stdout, /wait --drained --producer-thread ID/);
  assert.doesNotMatch(dalan('wait', '--help').stdout, /\[--producer-thread/);
  // Outside an agent session plain `dalan inbox` lists every producer, so neither inbox flag is required.
  assert.match(dalan('inbox', '--help').stdout, /dalan inbox \[--all \| --producer ID\]/);
});

test('the flags that error messages tell users to pass appear in help', () => {
  assert.match(dalan('submit', '--help', '--all').stdout, /--allow-scope-prune/);
});

test('submit help starts with six existing options and offers the complete help', () => {
  const short = dalan('submit', '--help');
  assert.equal(short.status, 0, short.stderr);
  assert.deepEqual([...short.stdout.matchAll(/^  (--[a-z-]+)\b/gm)].map(m => m[1]),
    ['--brief', '--file', '--repo', '--worker', '--wait', '--json']);
  assert.match(short.stdout, /All options: dalan submit --help --all/);
  assert.doesNotMatch(short.stdout, /--allow-scope-prune/);
  assert.equal(dalan('submit', '-h').stdout, short.stdout);
  assert.equal(dalan('help', 'submit').stdout, short.stdout);
  const all = dalan('submit', '--help', '--all');
  assert.equal(all.status, 0, all.stderr);
  assert.match(all.stdout, /--allow-scope-prune/);
  assert.equal(dalan('help', 'submit', '--all').stdout, all.stdout);
});

test('submit, wait and get help show one first job, and short submit help keeps it on one screen', () => {
  const short = dalan('submit', '--help').stdout, all = dalan('submit', '--help', '--all').stdout;
  const lines = short.split('\n');
  const from = lines.findIndex(line => line.startsWith('First job: a question that needs no repository or job file.'));
  const to = lines.findIndex(line => line.startsWith('If a wait times out (exit 124), the job is still open'));
  assert.ok(from > 0 && to > from && to - from < 12, short);
  assert.ok(lines.length < 30, `the short submit help stays one screen: ${lines.length} lines`);
  for (const line of lines) assert.ok(line.length <= 100, `line too long: ${line}`);
  const block = lines.slice(from, to + 1).join('\n');
  assert.match(block, /assumes a worker that is\nconnected and listening for jobs/);
  assert.match(block, /With more than one worker, add --worker NAME/);
  let at = 0;
  for (const part of ['  dalan submit --wait --brief "What does a database index do?"\n', 'prints the Request ID, then the answer when it arrives',
    'To come back later instead, send it once without --wait', '  dalan submit --brief "What does a database index do?"\n',
    'Copy REQUEST_ID from the Request ID line it prints', '  dalan wait REQUEST_ID\n  dalan get REQUEST_ID\n', 'do not send it again']) {
    const i = block.indexOf(part, at); assert.ok(i >= at, part); at = i + part.length;
  }
  assert.ok(all.includes(block), 'the complete submit help shows the same first job');
  for (const name of ['wait', 'get']) {
    const help = dalan(name, '--help').stdout;
    assert.equal(help.split('\n').find(line => line.startsWith('Example: ')), 'Example: dalan wait REQUEST_ID, then dalan get REQUEST_ID', name);
    assert.ok(help.includes('REQUEST_ID is the ID on the Request ID line that dalan submit prints.'), name);
    assert.equal(dalan('help', name).stdout, help, `help ${name}`);
  }
  // The advanced flags stay documented, after the ordinary example.
  const get = dalan('get', '--help').stdout, wait = dalan('wait', '--help').stdout;
  assert.ok(get.indexOf('Example: dalan wait') < get.indexOf('Example (after an uncertain W2 submission): dalan get REQUEST_ID --w2-admission'), get);
  assert.match(get, /^Usage: dalan get ID \[--peek \| --w2-inbox \| --w2-report \| --w2-admission\] \[--json\]$/m);
  assert.match(wait, /^To wait up to an hour: dalan wait REQUEST_ID --timeout 3600$/m);
  assert.match(wait, /^Usage: dalan wait ID \[ID\.\.\.\] \[--timeout S\] \| wait --drained --producer-thread ID/m);
});


test('mcp help matches both tools/list profiles and documents the delegation requirement', async () => {
  const run = dalan('mcp', '--help');
  assert.equal(run.status, 0, run.stderr);
  const documented = [...new Set(run.stdout.match(/\bdalan_[a-z_]+\b/g) ?? [])].sort();
  const modernMeta = (extensions = {}) => ({
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientCapabilities': { extensions },
  });
  const noWork = () => assert.fail('advertising help and refusing unauthorised delegation must not submit a job');
  const rpc = (method, params) => handleFrame({ jsonrpc: '2.0', id: 1, method, params }, { requesterWork: noWork });
  const names = response => response.result.tools.map(tool => tool.name).sort();
  const legacy = names(await rpc('tools/list', {}));
  const modernWithoutTasks = names(await rpc('tools/list', { _meta: modernMeta() }));
  const modernWithTasks = names(await rpc('tools/list', {
    _meta: modernMeta({ 'io.modelcontextprotocol/tasks': {} }),
  }));
  assert.ok(!legacy.includes('dalan_delegate'));
  assert.ok(modernWithTasks.includes('dalan_delegate'));
  assert.deepEqual(modernWithoutTasks, modernWithTasks.filter(name => name !== 'dalan_delegate'), 'a client that did not declare Tasks is not offered dalan_delegate');
  // The help names the full list, and dalan_more, which only the short list has.
  assert.deepEqual(documented, [...new Set([...modernWithTasks, ...SHORT_LIST])].sort(), 'help must match advertised tool names');
  assert.deepEqual(documented.filter(name => !modernWithTasks.includes(name)), ['dalan_more']);
  assert.match(run.stdout, /eleven tools.*dalan_more.*DALAN_TOOLS=full/);
  for (const name of legacy) assert.ok(documented.includes(name), name);
  assert.match(run.stdout, /^.*dalan_delegate.*requires the MCP Tasks extension/m);
  assert.match(run.stdout, /^.*dalan_note adds context to a job you submitted.*It does not answer a question\./m);
  const blocked = await rpc('tools/call', { name: 'dalan_delegate', arguments: {}, _meta: modernMeta() });
  assert.equal(blocked.error.code, -32021);
});

test('submit help explains what follows does and which other options it excludes', () => {
  const run = dalan('submit', '--help', '--all');
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /--follows REQUEST_ID[^\n]*finished or cancelled job[^\n]*this bridge home/);
  assert.match(run.stdout, /its result is added to a plain-text brief/i);
  assert.match(run.stdout, /cannot combine with --eligible, --policy, or --revises/i);
});
test('apply help describes finished jobs, not accepted ones', () => {
  const text = dalan('apply', '--help').stdout;
  assert.match(text, /^Apply a finished job's patch/m);
  assert.ok(!/accepted job/i.test(text));
  assert.match(text, /records the decision "applied"/);
});

test('--json is listed wherever the command accepts it', () => {
  const connect = dalan('connect', '--help').stdout;
  for (const sub of ['remove-client CLIENT_ID [--json]', 'pending [--json]', 'list [--json]']) assert.ok(connect.includes(sub), sub);
  assert.match(dalan('as-init', '--help').stdout, /as-init --public-url https:\/\/HOST \[--json\]/);
  assert.match(dalan('as-rotate-keys', '--help').stdout, /\[--json\]/);
});

test('init help does not name the legacy worker as the default', () => {
  const text = dalan('init', '--help').stdout;
  assert.ok(!/\bdot\b/.test(text), 'init help names worker');
});

test('submit help states every default and shows the first-job sequence', () => {
  const text = dalan('submit', '--help', '--all').stdout;
  assert.match(text, /--deliver none\|t3:ID .*default: none/);
  assert.match(text, /--execution none\|worker\|host .*default: /);
  assert.match(text, /--timeout S .*default: 300/);
  assert.match(text, /--worker NAME .*default: /);
  assert.match(text, /^Examples\b.*:$/m);
  const examples = text.slice(text.indexOf('Examples'));
  const order = ['dalan submit --worker local --execution none --consumer owner-digest --file first-job.json --json', 'dalan wait REQUEST_ID', 'dalan get REQUEST_ID\n', 'dalan decide REQUEST_ID accepted'];
  let at = 0;
  for (const line of order) { const i = examples.indexOf(line, at); assert.ok(i >= at, line); at = i + line.length; }
  assert.match(examples, /REQUEST_ID/);
  assert.match(examples, /read the report before/i);
  assert.ok(examples.includes(docsUrl('docs/manual-setup.md', 'submit-finish-and-read-the-result')), examples);
});

test('connect help has a short usage line, a subcommand list and a pairing example', () => {
  const text = dalan('connect', '--help').stdout;
  assert.match(text, /^Usage: dalan connect --worker NAME \| dalan connect <subcommand> \[options\]$/m);
  for (const line of text.split('\n')) assert.ok(line.length <= 100, `line too long: ${line}`);
  const examples = text.slice(text.indexOf('Examples'));
  assert.ok(text.includes('Examples'));
  let at = 0;
  for (const line of ['dalan connect start --worker', 'dalan connect pending', 'dalan connect approve CODE --worker']) { const i = examples.indexOf(line, at); assert.ok(i >= at, line); at = i; }
  assert.match(examples, /--confirm-redirect/);
});

test('wait help states the timeout default and every exit status', () => {
  const text = dalan('wait', '--help').stdout;
  assert.match(text, /--timeout S .*default: 300/);
  assert.match(text, /124 timeout/);
  assert.match(text, /5 the worker is on a usage break/);
  assert.doesNotMatch(text, /worker break/);
});

test('init help does not say the public URL must be HTTPS', () => {
  const text = dalan('init', '--help').stdout;
  assert.doesNotMatch(text, /--public-url https:\/\//);
  assert.doesNotMatch(text, /the HTTPS address/);
  assert.match(text, /^Usage: dalan init --public-url URL /m);
  assert.match(text, /http:\/\/127\.0\.0\.1:8799/);
});

test('try help describes the self-check and the wait for your worker, not a printed result', () => {
  const text = dalan('try', '--help').stdout;
  assert.doesNotMatch(text, /prints the result/);
  assert.match(text, /self-check/);
  assert.match(text, /interactive terminal/);
  assert.match(text, /connect your own worker/);
});

test('top-level help names DALAN_HOME before "Start here"', () => {
  const text = dalan('--help').stdout;
  const line = '  DALAN_HOME   bridge home commands use: the Home line a run prints (local: ~/.local/share/dalan-trial)';
  assert.ok(text.split('\n').includes(line), text);
  assert.match(text, /^Environment:$/m);
  assert.ok(text.indexOf('Environment:') < text.indexOf('Start here:'));
  assert.ok(text.indexOf('Operator:') < text.indexOf('Environment:'));
});

test('submit help lists --brief with an example, and inbox help explains "producer"', () => {
  assert.match(dalan('submit', '--help').stdout, /^Example: dalan submit --repo OWNER\/REPO --brief "/m);
  const submit = dalan('submit', '--help', '--all').stdout;
  assert.match(submit, /^ {2}--repo OWNER\/REPO +with --brief/m);
  assert.match(submit, /^Usage: dalan submit \(--file PATH \| --stdin \| --brief TEXT\) \[options\]$/m);
  assert.match(submit, /^ {2}--file PATH \| --stdin \| --brief TEXT\n +where the job comes from \(exactly one\)/m);
  assert.match(submit, /^ {2}dalan submit --wait --brief "What does a database index do\?"$/m);
  const inbox = dalan('inbox', '--help').stdout;
  assert.equal(inbox.split('the shell or agent session that submitted the job').length, 2, 'explained once');
  assert.match(inbox, /--producer ID/);
});

test('Gemini CLI setup prints only a mergeable stdio server and never edits the client settings', () => {
  const cliHome = fs.mkdtempSync(path.join(home, 'gemini-fixture-'));
  const fixtureDir = path.join(cliHome, '.gemini');
  fs.mkdirSync(fixtureDir);
  const settings = path.join(fixtureDir, 'settings.json');
  const existing = '{"mcpServers":{"fictional":{"command":"do-not-run"}}}\n';
  fs.writeFileSync(settings, existing);
  const guard = 'data:text/javascript,' + encodeURIComponent(`
    import { Socket } from 'node:net';
    Socket.prototype.connect = function () { process.exit(89); };
  `);
  const run = (args, bridgeHome='') => spawnSync(process.execPath, ['--import', guard, 'bin/dalan.mjs', 'setup', ...args], {
    env: { ...process.env, HOME: cliHome, DALAN_HOME: bridgeHome }, encoding: 'utf8', timeout: 10_000,
  });
  const expected = { command: 'dalan', args: ['mcp','--client','gemini-cli'], env: { DALAN_TOOLS: 'short' } };
  const printed = run(['--client','gemini-cli']);
  assert.equal(printed.status, 0, printed.stderr);
  assert.equal(printed.stderr, '');
  assert.deepEqual(JSON.parse(printed.stdout), { mcpServers: { dalan: expected } });
  const selected = path.join(cliHome, 'bridge home');
  assert.deepEqual(JSON.parse(run(['--client','gemini-cli'], selected).stdout),
    { mcpServers: { dalan: { ...expected, env: { DALAN_TOOLS: 'short', DALAN_HOME: selected } } } });
  for (const denied of [['--client','gemini-cli','--route','fixture'], ['--client','gemini-cli','--cancel','fixture'],
    ['--client','gemini-cli','--client','gemini-cli'], ['--client','unknown']]) {
    const failure = run(denied);
    assert.notEqual(failure.status, 0, denied.join(' '));
    assert.notEqual(failure.status, 89, 'invalid profile flag must not try a connection');
    assert.equal(failure.stdout, '');
  }
  assert.equal(fs.readFileSync(settings, 'utf8'), existing);
  assert.deepEqual(fs.readdirSync(fixtureDir), ['settings.json']);
});

test('Gemini CLI requester profile uses ordinary tools and does not acquire native Tasks from wire metadata', () => {
  const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientCapabilities': { extensions: { 'io.modelcontextprotocol/tasks': {} } } };
  const req = (id, method, params) => JSON.stringify({jsonrpc:'2.0',id,method,params});
  const stdin = [
    req(1, 'initialize', {protocolVersion:'2025-11-25', capabilities:{roots:{listChanged:true}},
      clientInfo:{name:'fictional-gemini-cli',version:'0'}}),
    req(2, 'tools/list', {_meta:meta}),
    req(3, 'tools/list', {}),
  ].join('\n')+'\n';
  const run = (args,tools) => spawnSync(process.execPath, ['bin/dalan.mjs','mcp',...args],
    { env:{...process.env,HOME:home,DALAN_HOME:'',DALAN_TOOLS:tools},input:stdin,encoding:'utf8',timeout:10_000 });
  const replies = (args,tools='full') => {
    const child=run(args,tools);
    assert.equal(child.status,0,child.stderr);
    const frames=child.stdout.trim().split('\n').map(line=>JSON.parse(line));
    return id=>frames.find(x=>x.id===id).result;
  };
  const generic=replies([]), gemini=replies(['--client','gemini-cli']);
  assert.equal(gemini(1).protocolVersion,'2025-11-25');
  assert.match(gemini(1).instructions,/Gemini CLI/);
  assert.match(gemini(1).instructions,/dalan_wait.*dalan_result/u);
  const names = cap=>cap.tools.map(x=>x.name);
  for (const key of ['dalan_submit','dalan_wait','dalan_result','dalan_questions','dalan_answer','dalan_work_follow']) {
    assert.ok(names(gemini(2)).includes(key), key);
  }
  assert.deepEqual(names(gemini(2)),names(gemini(3)));
  assert.ok(!names(gemini(2)).includes('dalan_delegate'));
  assert.ok(names(generic(2)).includes('dalan_delegate'), 'generic requester still uses negotiated Tasks');
  // Without a choice both clients see the short list, whatever the wire metadata says.
  for (const args of [[],['--client','gemini-cli']]) {
    const plain=replies(args,'');
    for (const id of [2,3]) assert.deepEqual(names(plain(id)),[...SHORT_LIST]);
  }
  const denied=spawnSync(process.execPath,['bin/dalan.mjs','mcp','--client','gemini-cli'],{
    env:{...process.env,HOME:home,DALAN_HOME:''},
    input:req(4,'tasks/get',{_meta:meta,taskId:'fictional-task'})+'\n',encoding:'utf8',timeout:10_000,
  });
  assert.equal(denied.status,0,denied.stderr);
  assert.equal(JSON.parse(denied.stdout).error.code,-32021);
});

test('service help names every service command, and delete help does not promise that files are gone',()=>{
  const service=helpFor(['service','--help']).text, remove=helpFor(['delete','--help']).text;
  assert.match(service,/\|update\|recover\|go-back\|/);
  assert.match(service,/dalan service recover \[--home DIR\][^\n]*Stop the service first and start it again afterwards/);
  assert.doesNotMatch(remove,/removed at once/);
  assert.match(remove,/can finish later/);
});

// A supported Node with its SQLite builtin turned off, or a build without it, must get one plain line, not the
// ERR_UNKNOWN_BUILTIN_MODULE stack trace from loading a module that imports node:sqlite.
const SQLITE_OFF = '--no-experimental-sqlite';
const oneSentence = text => !/\.\s/.test(text.replace(/\.$/, ''));

test('a supported Node without node:sqlite gets one sentence that says how to fix it', () => {
  const base = { nodeVersion: '24.1.0', platform: 'linux', execArgv: [], nodeOptions: '' };
  // Changed line: the `sqliteAvailable` check in unsupportedRuntime.
  const missing = unsupportedRuntime({ ...base, sqliteAvailable: false });
  assert.match(missing, /^dalan needs the SQLite support built into Node\.js \(node:sqlite\), and this Node\.js 24\.1\.0 does not have it; use a normal build of Node\.js 24 or newer/);
  assert.ok(!missing.includes(SQLITE_OFF), 'no option to remove when none was given');
  for (const where of [{ execArgv: [SQLITE_OFF] }, { nodeOptions: `--max-old-space-size=64 ${SQLITE_OFF}` }]) {
    const off = unsupportedRuntime({ ...base, ...where, sqliteAvailable: false });
    assert.match(off, /the --no-experimental-sqlite option turns it off here; remove that option and run the command again\.$/, JSON.stringify(where));
  }
  assert.equal(unsupportedRuntime({ ...base, sqliteAvailable: true }), null, 'a normal Node 24 runs');
  assert.equal(unsupportedRuntime({ ...base, platform: 'darwin', sqliteAvailable: true }), null);
  // The earlier diagnoses still come first.
  assert.match(unsupportedRuntime({ ...base, platform: 'win32', sqliteAvailable: false }), /On Windows, use WSL/);
  assert.match(unsupportedRuntime({ ...base, platform: 'freebsd', sqliteAvailable: false }), /^dalan runs on Linux and macOS only\.$/);
  assert.match(unsupportedRuntime({ ...base, nodeVersion: '22.11.0', sqliteAvailable: false }), /needs Node\.js 24 or newer; this is Node\.js 22\.11\.0/);
  for (const text of [missing, unsupportedRuntime({ ...base, execArgv: [SQLITE_OFF], sqliteAvailable: false })]) {
    assert.ok(oneSentence(text), `one sentence: ${text}`);
    assert.ok(!text.includes('\n'));
  }
});

test('only a top-level status or doctor with its own --json gets the JSON refusal', () => {
  // Changed line: runtimeRefusalAsJson.
  assert.equal(runtimeRefusalAsJson(['status', '--json']), true);
  assert.equal(runtimeRefusalAsJson(['doctor', '--json']), true);
  assert.equal(runtimeRefusalAsJson(['doctor', '--readiness', '--json']), true);
  assert.equal(runtimeRefusalAsJson(['status']), false);
  assert.equal(runtimeRefusalAsJson(['doctor']), false);
  assert.equal(runtimeRefusalAsJson(['--json', 'status']), false);
  assert.equal(runtimeRefusalAsJson(['submit', '--brief', '--json']), false, 'submitted text is not an output flag');
  assert.equal(runtimeRefusalAsJson(['submit', '--brief', 'run status --json']), false);
  assert.equal(runtimeRefusalAsJson(['status', '--', '--json']), false);
  assert.equal(runtimeRefusalAsJson(['status', '--request', '--json']), false, 'a value is not a flag');
  assert.equal(runtimeRefusalAsJson(['doctor', '--auth', '--worker', '--json']), false);
  assert.equal(runtimeRefusalAsJson(['status', '--request', 'job', '--json']), true);
  assert.match(unsupportedRuntime({ sqliteAvailable: false, execArgv: [], nodeOptions: '--no-experimental-sqlite=false', nodeVersion: '24.1.0', platform: 'linux' }), /option turns it off here/);
  assert.equal(runtimeRefusalAsJson([]), false);
});

test('the runtime check loads on its own, needs nothing but node:module, and the launcher refuses before SQLite', () => {
  const check = fs.readFileSync('src/runtime-check.mjs', 'utf8');
  const imports = [...check.matchAll(/^import[^\n]*from '([^']+)'/gm)].map(match => match[1]);
  assert.deepEqual(imports, ['node:module'], 'no import that a Node older than 24 lacks');
  assert.doesNotMatch(check, /from 'node:sqlite'|import\('node:sqlite'\)|require\('node:sqlite'\)/, 'asks whether the builtin exists, never loads it');
  const launcher = fs.readFileSync('bin/dalan.mjs', 'utf8');
  const refusal = launcher.indexOf('if (unsupported) {');
  assert.ok(refusal > 0);
  for (const later of ["import('../src/read-api.mjs')", "import('./dot-worker.mjs')", "import('../src/follow-current.mjs')"]) {
    assert.ok(launcher.indexOf(later) > refusal, `${later} is loaded only after the runtime refusal`);
  }
});

const sqliteSwitch = spawnSync(process.execPath, [SQLITE_OFF, '-e', "process.exit(require('node:module').isBuiltin('node:sqlite') ? 3 : 0)"], { encoding: 'utf8' });
const canTurnSqliteOff = sqliteSwitch.status === 0;

test('the public launcher with node:sqlite turned off refuses in one line, keeps --version, and sets up nothing', { skip: canTurnSqliteOff ? false : `this Node (${process.versions.node}) has no ${SQLITE_OFF} switch; the injected case above covers the check, and the launcher case still needs a Node that has it` }, () => {
  const fake = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-no-sqlite-'));
  try {
    const run = (...args) => spawnSync(process.execPath, [SQLITE_OFF, 'bin/dalan.mjs', ...args], { env: { ...process.env, HOME: fake, DALAN_HOME: '', NODE_OPTIONS: '' }, encoding: 'utf8' });
    const status = run('status');
    assert.equal(status.status, 1, status.stderr);
    assert.equal(status.stdout, '');
    assert.match(status.stderr, /^dalan: dalan needs the SQLite support built into Node\.js \(node:sqlite\), and the --no-experimental-sqlite option turns it off here; remove that option and run the command again\.\n$/);
    assert.doesNotMatch(status.stderr, /ERR_UNKNOWN_BUILTIN_MODULE|\n\s+at /);

    const doctor = run('doctor', '--json');
    assert.equal(doctor.status, 1, doctor.stderr);
    assert.equal(doctor.stdout, '', 'stdout stays empty for a script');
    const lines = doctor.stderr.trim().split('\n');
    assert.equal(lines.length, 1);
    const body = JSON.parse(lines[0]);
    assert.deepEqual(Object.keys(body).sort(), ['error', 'kind']);
    assert.equal(body.kind, 'local');
    assert.match(body.error, /^dalan needs the SQLite support built into Node\.js/);

    const version = run('--version');
    assert.equal(version.status, 0, version.stderr);
    assert.equal(version.stdout.trim(), JSON.parse(fs.readFileSync('package.json', 'utf8')).version);
    assert.deepEqual(fs.readdirSync(fake), [], 'no bridge home or trial was set up');
  } finally { fs.rmSync(fake, { recursive: true, force: true }); }
});

test('a normal Node control: the same launcher calls do not report missing SQLite', () => {
  const fake = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-with-sqlite-'));
  try {
    const run = (...args) => spawnSync(process.execPath, ['bin/dalan.mjs', ...args], { env: { ...process.env, HOME: fake, DALAN_HOME: '', NODE_OPTIONS: '' }, encoding: 'utf8' });
    const version = run('--version');
    assert.equal(version.status, 0, version.stderr);
    assert.equal(version.stdout.trim(), JSON.parse(fs.readFileSync('package.json', 'utf8')).version);
    for (const args of [['status'], ['doctor', '--json']]) {
      const result = run(...args);
      assert.doesNotMatch(result.stderr, /node:sqlite|ERR_UNKNOWN_BUILTIN_MODULE/, args.join(' '));
    }
    const doctor = run('doctor', '--json');
    assert.ok(doctor.stdout.trim().startsWith('{'), 'doctor --json reports on stdout as before');
  } finally { fs.rmSync(fake, { recursive: true, force: true }); }
});
