#!/usr/bin/env node
// Execute the getting-started guide's first submission with a stub CLI, preserving its argument boundaries.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { RETRY_NOTICE } from '../src/try-hosted.mjs';
import { workerRunEvidenceLines } from '../src/worker-runs.mjs';
import { askedVersion, dalanTraces, firstLinePatch, main, ownsUnit, readmeJson, unitOf, hideSecrets, lastLines, readmeCommand, readmeCommandStarting, readmeCommands, routeCheckNotes } from './stranger-walk.mjs';

const readme = fs.readFileSync(new URL('../docs/getting-started.md', import.meta.url), 'utf8');
const heading = '## Give your connected agent a job';
const start = readme.indexOf(heading);
const section = start < 0 ? '' : readme.slice(start + heading.length).split('\n## ')[0];
const block = [...section.matchAll(/```sh\n([\s\S]*?)```/g)][0]?.[1];
const brief = block?.match(/--brief "([^"\n]+)"/)?.[1];

test('the result guide shows the command and output as the terminal prints them', () => {
  const page = fs.readFileSync(new URL('../docs/features/reading-results.md', import.meta.url), 'utf8');
  const lines = workerRunEvidenceLines({ worker_runs: [{ command: 'npm test', exit_code: 1, output_tail: 'Tests: 1 failed, 2 passed' }] });
  assert.equal(lines.length, 2);
  assert.ok(page.includes(lines.join('\n')));
});

function hasShell(name) {
  return spawnSync(name, ['-c', 'exit 0']).status === 0;
}

function runSnippet(shell) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'readme-first-job-'));
  try {
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    const stub = path.join(bin, 'dalan');
    // NUL separators retain argument boundaries, including the brief's spaces. Each call appends its argument count and then
    // its arguments, so a second submission is seen.
    fs.writeFileSync(stub, `#!/bin/sh\nprintf '%s\\0' "$#" "$@" >> '${path.join(dir, 'argv.bin')}'\n`, { mode: 0o755 });
    const result = spawnSync(shell, ['-s'], {
      input: block, encoding: 'utf8', cwd: dir, timeout: 20_000, killSignal: 'SIGKILL',
      env: { PATH: `${bin}${path.delimiter}${path.dirname(process.execPath)}${path.delimiter}/usr/bin:/bin`, HOME: dir },
    });
    const words = fs.existsSync(path.join(dir, 'argv.bin')) ? fs.readFileSync(path.join(dir, 'argv.bin'), 'utf8').split('\0').slice(0, -1) : [];
    const calls = [];
    while (words.length) calls.push(words.splice(0, Number(words.shift())));
    return { result, calls };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('the first-job section has one explicit submission command', () => {
  assert.ok(start >= 0, 'first-job section is missing');
  assert.match(block ?? '', /^dalan submit /);
  assert.ok(brief, 'the brief must be one nonempty quoted argument');
});

for (const shell of ['bash', 'zsh']) {
  test(`${shell}: the published first-job command preserves the CLI arguments`, { skip: !hasShell(shell) && `${shell} not installed` }, () => {
    const { result, calls } = runSnippet(shell);
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    assert.deepEqual(calls, [['submit', '--worker', 'assistant', '--execution', 'none', '--consumer', 'owner-digest', '--wait', '--brief', brief]]);
  });
}

test('each trial says once how to remove it from Claude Code, and the pages that connect Codex how to remove it there', () => {
  const pages = { 'README.md': [0, 0], 'docs/connect-muse-or-chatgpt.md': [1, 0], 'docs/whole-repositories.md': [0, 1], 'docs/getting-started.md': [2, 1], 'docs/service-setup.md': [1, 1] };
  for (const [page, [claude, codex]] of Object.entries(pages)) {
    const text = fs.readFileSync(new URL(`../${page}`, import.meta.url), 'utf8');
    assert.equal(text.split('claude mcp remove dalan --scope local').length - 1, claude, `${page}: remove from Claude Code`);
    assert.equal(text.split('codex mcp remove dalan').length - 1, codex, `${page}: remove from Codex`);
  }
});

// The pure parts of the release walk (scripts/stranger-walk.mjs), which runs the guide's commands on a new machine.
test('the release walk reads its commands from the shell blocks of the guide only', () => {
  const commands = readmeCommands('`dalan no`\n\n```sh\n# note\ndalan --version\n  dalan try --local\n```\n\n```text\ndalan other\n```\n');
  assert.deepEqual(commands, ['dalan --version', 'dalan try --local']);
  assert.equal(readmeCommand(commands, 'dalan try --local'), 'dalan try --local');
  assert.throws(() => readmeCommand(commands, 'dalan try --public'), /getting-started\.md no longer has the command: dalan try --public/);
});

test('the published guide still has every command the release walk runs', () => {
  const commands = readmeCommands(readme);
  for (const command of ['npm install -g --prefix "$HOME/.local" @tnunamak/dalan', 'export PATH="$HOME/.local/bin:$PATH"', 'dalan --version', 'dalan try --local </dev/null', 'dalan try --local', 'dalan try --public',
    'dalan service install --worker assistant --local', 'cat ~/.local/share/dalan-service/resource-url', 'dalan connect start --worker assistant', 'dalan connect pending']) readmeCommand(commands, command);
  for (const start of ['dalan submit --worker assistant --execution none --consumer owner-digest --wait --brief ', 'dalan get REQUEST_ID']) readmeCommandStarting(commands, start);
});

test('the guide still has the commands and the job file of its path to a code change', () => {
  const commands = readmeCommands(readme);
  for (const command of ['dalan service workspace on', 'dalan worker allow assistant OWNER/REPO', 'dalan worker list assistant --json',
    'dalan submit --worker assistant --consumer owner-digest --file change-job.json --wait', 'dalan apply REQUEST_ID --dir PATH', 'dalan worker deny assistant OWNER/REPO']) readmeCommand(commands, command);
  assert.deepEqual(readmeJson(readme, '"execution_scope": "implementation"').scope_paths, ['README.md']);
});

test('the release walk\'s scripted worker writes a patch git accepts', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'walk-patch-'));
  try {
    for (const text of ['one\ntwo\nthree\nfour\n', '# only line\n']) {
      fs.writeFileSync(path.join(dir, 'README.md'), text);
      const applied = spawnSync('git', ['apply', '-'], { cwd: dir, input: firstLinePatch('README.md', text), encoding: 'utf8', env: { PATH: process.env.PATH, GIT_CEILING_DIRECTORIES: path.dirname(dir) } });
      assert.equal(applied.status, 0, applied.stderr);
      assert.equal(fs.readFileSync(path.join(dir, 'README.md'), 'utf8'), text.replace('\n', ' (edited by the release walk)\n'));
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the release walk hides a connector secret in what it prints', () => {
  const secret = 'ab'.repeat(32);
  const shown = hideSecrets(`URL https://demo.example.test/${secret}/mcp and https://demo.example.test/short-password/mcp\nalone ${secret}\nhttp://127.0.0.1:8799/<secret>/mcp`);
  assert.equal(shown, 'URL https://demo.example.test/<secret>/mcp and https://demo.example.test/<secret>/mcp\nalone <secret>\nhttp://127.0.0.1:8799/<secret>/mcp');
  assert.deepEqual(lastLines(Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n') + '\n\n'), Array.from({ length: 20 }, (_, i) => `line ${i + 10}`));
});

// A made-up Dalan that shows a made-up pairing code on its terminal, serves the sign-in page with it, and then fails.
const CODE = 'ZZQX-7Q4K';
const FAKE = `#!/usr/bin/env node
const fs = require('node:fs'), http = require('node:http');
const [command] = process.argv.slice(2);
if (command === '--version') console.log('9.9.9');
else if (command === 'status') { console.log('cannot reach the bridge\\nNo worker is configured in this bridge home'); process.exit(1); }
else {
  const server = http.createServer((request, response) => {
    const origin = 'http://127.0.0.1:' + server.address().port, url = request.url;
    const json = (status, body) => response.writeHead(status).end(JSON.stringify(body));
    if (url.startsWith('/.well-known/oauth-protected')) json(200, { authorization_servers: [origin + '/as'] });
    else if (url.startsWith('/.well-known/')) json(200, { registration_endpoint: origin + '/register', authorization_endpoint: origin + '/authorize' });
    else if (url === '/register') json(201, { client_id: 'made-up' });
    else if (url.startsWith('/authorize')) response.writeHead(303, { location: '/page' }).end();
    else {
      response.end('<b class="code">${CODE}</b>');
      console.log('code        ${CODE}\\nAPPROVE     dalan connect approve ${CODE.replace('-', '')}');
      setTimeout(() => process.exit(1), 200);
    }
  }).listen(0, '127.0.0.1', () => {
    const file = process.env.HOME + '/url';
    fs.writeFileSync(file, 'http://127.0.0.1:' + server.address().port + '/made-up-password/mcp');
    console.log('MCP URL file: ' + file + '\\nJob req_made-up is queued\\nWaiting for your worker');
  });
}
`;

test('a walk that fails during a sign-in prints neither the pairing code nor the screen', { skip: spawnSync('python3', ['--version']).status !== 0 && 'python3 not installed' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'walk-code-'));
  try {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: '@tnunamak/dalan', version: '9.9.9', bin: { dalan: 'dalan.js' } }));
    fs.writeFileSync(path.join(dir, 'dalan.js'), FAKE, { mode: 0o755 });
    const packed = spawnSync('npm', ['pack', '--silent'], { cwd: dir, encoding: 'utf8', timeout: 60_000 });
    assert.equal(packed.status, 0, packed.stderr);
    const lines = [];
    const exit = await main(['--package', path.join(dir, packed.stdout.trim()), '--steps', 'agent'], line => lines.push(line));
    const shown = lines.join('\n');
    assert.equal(exit, 1, shown);
    assert.match(shown, /FAIL agent .*the command ended \(1\) before .*<secret>[\s\S]*\(the sign-in screen is not shown\)/);
    assert.doesNotMatch(shown, /ZZQX|7Q4K|APPROVE|made-up-password/);
    assert.equal(hideSecrets(`${CODE} ${CODE.replace('-', '')}`, [CODE]), '<secret> <secret>');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// A trial's private log, with its route check notes among lines that must never reach a CI log.
const PATH_SECRET = 'cd'.repeat(32);
const trialLog = home => [
  `MCP listening https://demo.example.test/${PATH_SECRET}/mcp`,
  'owner token made-up-owner-token',
  'route check +1.0s 2026-01-01T00:00:00.000Z: gozar state=unverified verification=unverified published=no checkedAt=never',
  `route check +2.0s x: asked https://demo.example.test/${PATH_SECRET}/mcp and https://demo.example.test/.gozar-${'ef'.repeat(24)}/identity`,
  `route check +3.0s x: https://demo.example.test/short-password/mcp alone ${PATH_SECRET} short ${'ab'.repeat(16)} at ${home}/trial`,
  '',
].join('\n');

test('a public step that fails prints the route check notes, and nothing else of the private log', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'walk-notes-'));
  try {
    assert.deepEqual(routeCheckNotes(home), []);
    const trial = path.join(home, '.local/share/dalan-hosted-abc123');
    fs.mkdirSync(trial, { recursive: true });
    fs.writeFileSync(path.join(trial, 'server.log'), trialLog(home));
    const shown = routeCheckNotes(home).join('\n');
    assert.equal(shown.split('\n').length, 3, shown);
    assert.match(shown, /gozar state=unverified/);
    assert.match(shown, /at ~\/trial/);
    assert.doesNotMatch(shown, /cdcd|efef|abab|short-password|owner-token|MCP listening/);
    assert.ok(!shown.includes(home));
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

const FAKE_TRIAL = `#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path');
const [command] = process.argv.slice(2);
if (command === '--version') console.log('9.9.9');
else if (command === 'status') { console.log('cannot reach the bridge\\nNo worker is configured in this bridge home'); process.exit(1); }
else {
  const trial = path.join(process.env.HOME, '.local/share/dalan-hosted-abc123');
  fs.mkdirSync(trial, { recursive: true });
  fs.writeFileSync(path.join(trial, 'server.log'), 'owner token made-up-owner-token\\nroute check +9.9s x: gozar did not open the route\\n');
  process.stdout.write('Use this route? [y/N]');
  process.stdin.once('data', () => { console.log('\\ndalan: made-up failure'); process.exit(1); });
}
`;

test('the walk prints those notes when the public trial does not reach sign-in', { skip: spawnSync('python3', ['--version']).status !== 0 && 'python3 not installed' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'walk-public-'));
  try {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: '@tnunamak/dalan', version: '9.9.9', bin: { dalan: 'dalan.js' } }));
    fs.writeFileSync(path.join(dir, 'dalan.js'), FAKE_TRIAL, { mode: 0o755 });
    const packed = spawnSync('npm', ['pack', '--silent'], { cwd: dir, encoding: 'utf8', timeout: 60_000 });
    assert.equal(packed.status, 0, packed.stderr);
    const lines = [];
    assert.equal(await main(['--package', path.join(dir, packed.stdout.trim()), '--steps', 'public'], line => lines.push(line)), 1);
    const shown = lines.join('\n');
    assert.match(shown, /FAIL public [\s\S]*  log \| route check \+9\.9s x: gozar did not open the route/);
    assert.doesNotMatch(shown, /owner-token/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

const PASSING_TRIAL = said => `#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path');
const [command] = process.argv.slice(2);
if (command === '--version') console.log('9.9.9');
else if (command === 'status') { console.log('cannot reach the bridge\\nNo worker is configured in this bridge home'); process.exit(1); }
else {
  const trial = path.join(process.env.HOME, '.local/share/dalan-hosted-abc123');
  fs.mkdirSync(trial, { recursive: true });
  fs.writeFileSync(path.join(trial, 'server.log'), 'route check +9.9s x: try 1: what the first try saw\\n');
  process.stdout.write('Use this route? [y/N]');
  process.stdin.once('data', () => {
    process.on('SIGINT', () => { console.log('Public route removed'); process.exit(0); });
    console.log('\\n' + ${JSON.stringify(said)} + '\\nWaiting for sign-in');
  });
}
`;

test('the path of a package file is not taken for a version number', () => {
  assert.equal(askedVersion('@tnunamak/dalan@9.9.9'), '9.9.9');
  for (const before of ['/tmp/walk-', '/tmp/walk-public-', '/tmp/x/']) for (let digits = 1; digits < 20; digits++)
    assert.equal(askedVersion(`${before}${'7'.repeat(digits)}/tnunamak-dalan-9.9.9.tgz`), null);
});

for (const [name, said, shows] of [['after a second try', RETRY_NOTICE, true], ['at the first try', 'all is well', false]]) {
  test(`a public step that passes ${name} ${shows ? 'prints' : 'does not print'} the route check notes`, { skip: spawnSync('python3', ['--version']).status !== 0 && 'python3 not installed' }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'walk-passed-'));
    try {
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: '@tnunamak/dalan', version: '9.9.9', bin: { dalan: 'dalan.js' } }));
      fs.writeFileSync(path.join(dir, 'dalan.js'), PASSING_TRIAL(said), { mode: 0o755 });
      const packed = spawnSync('npm', ['pack', '--silent'], { cwd: dir, encoding: 'utf8', timeout: 60_000 });
      assert.equal(packed.status, 0, packed.stderr);
      const lines = [];
      assert.equal(await main(['--package', path.join(dir, packed.stdout.trim()), '--steps', 'public'], line => lines.push(line)), 0, lines.join('\n'));
      assert.equal(/PASS public [\s\S]*  log \| route check \+9\.9s x: try 1: what the first try saw/.test(lines.join('\n')), shows, lines.join('\n'));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
}

test('the release walk stops only the units of the service folder it installed', () => {
  const unit = unitOf('/home/x/.local/share/dalan-service');
  for (const file of [`${unit}.service`, `${unit}-update.timer`, `${unit}-target.socket`, `org.dalan.${unit}.plist`]) assert.ok(ownsUnit(file, unit), file);
  for (const file of ['dalan-0000000000.service', `${unit}x.service`, `${unit}-other.service`, 'dalan-one.service']) assert.ok(!ownsUnit(file, unit), file);
});

test('the release walk refuses an account that has had Dalan', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'walk-account-'));
  try {
    assert.deepEqual(dalanTraces(home), []);
    fs.mkdirSync(path.join(home, '.config/systemd/user'), { recursive: true });
    fs.writeFileSync(path.join(home, '.config/systemd/user/dalan-0123456789.service'), '');
    fs.mkdirSync(path.join(home, '.local/share/dalan-one'), { recursive: true });
    assert.deepEqual(dalanTraces(home), ['.local/share/dalan-one', '.config/systemd/user/dalan-0123456789.service']);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('the OpenCode example names both actual configuration layouts and the fallback links to installation',()=>{
  const guide=readme.slice(readme.indexOf('<summary>You work in opencode'));
  assert.match(guide,/mcp\.servers\.dalan/);
  assert.match(guide,/mcp\.dalan/);
  assert.match(guide,/\$XDG_CONFIG_HOME\/opencode\/opencode\.json/);
  const source=fs.readFileSync(new URL('../src/try.mjs',import.meta.url),'utf8');
  assert.match(source,/follow step 2 of the example guide instead: \$\{docsUrl\('docs\/getting-started\.md','try-the-example'\)\}/);
});
