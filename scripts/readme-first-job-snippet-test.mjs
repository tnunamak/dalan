#!/usr/bin/env node
// Execute the README's first submission with a stub CLI, preserving its argument boundaries.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { dalanTraces, firstLinePatch, readmeJson, hideSecrets, lastLines, readmeCommand, readmeCommandStarting, readmeCommands } from './stranger-walk.mjs';

const readme = fs.readFileSync(new URL('../README.md', import.meta.url), 'utf8');
const heading = '## Give your connected agent a job';
const start = readme.indexOf(heading);
const section = start < 0 ? '' : readme.slice(start + heading.length).split('\n## ')[0];
const block = [...section.matchAll(/```sh\n([\s\S]*?)```/g)][0]?.[1];
const brief = block?.match(/--brief "([^"\n]+)"/)?.[1];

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

test('the README first-job section has one explicit submission command', () => {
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

// The pure parts of the release walk (scripts/stranger-walk.mjs), which runs the README's commands on a new machine.
test('the release walk reads its commands from the README shell blocks only', () => {
  const commands = readmeCommands('`dalan no`\n\n```sh\n# note\ndalan --version\n  dalan try --local\n```\n\n```text\ndalan other\n```\n');
  assert.deepEqual(commands, ['dalan --version', 'dalan try --local']);
  assert.equal(readmeCommand(commands, 'dalan try --local'), 'dalan try --local');
  assert.throws(() => readmeCommand(commands, 'dalan try --public'), /README\.md no longer has the command: dalan try --public/);
});

test('the published README still has every command the release walk runs', () => {
  const commands = readmeCommands(readme);
  for (const command of ['npm install -g --prefix "$HOME/.local" @tnunamak/dalan', 'export PATH="$HOME/.local/bin:$PATH"', 'dalan --version', 'dalan try --local </dev/null', 'dalan try --local', 'dalan try --public',
    'dalan service install --worker assistant --local', 'cat ~/.local/share/dalan-service/resource-url', 'dalan connect start --worker assistant', 'dalan connect pending']) readmeCommand(commands, command);
  for (const start of ['dalan submit --worker assistant --execution none --consumer owner-digest --wait --brief ', 'dalan get REQUEST_ID']) readmeCommandStarting(commands, start);
});

test('the README still has the commands and the job file of its path to a code change', () => {
  const commands = readmeCommands(readme);
  for (const command of ['dalan service workspace on', 'dalan worker allow assistant OWNER/REPO', 'dalan worker list assistant --json',
    'dalan submit --worker assistant --execution none --consumer owner-digest --file change-job.json --wait', 'dalan apply REQUEST_ID --dir PATH', 'dalan worker deny assistant OWNER/REPO']) readmeCommand(commands, command);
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
