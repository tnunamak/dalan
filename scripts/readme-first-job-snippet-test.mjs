#!/usr/bin/env node
// Execute the README's first submission with a stub CLI, preserving its argument boundaries.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const readme = fs.readFileSync(new URL('../README.md', import.meta.url), 'utf8');
const heading = '## Give your connected agent a job';
const start = readme.indexOf(heading);
const section = start < 0 ? '' : readme.slice(start + heading.length).split('\n## ')[0];
const block = [...section.matchAll(/```sh\n([\s\S]*?)```/g)][0]?.[1];
const brief = block?.match(/--brief "([^"\n]+)"/)?.[1];

function hasShell(name) {
  return spawnSync(name, ['-c', 'exit 0']).status === 0;
}

function runSnippet(shell, input = block, assignment = null) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'readme-first-job-'));
  try {
    if (assignment) fs.writeFileSync(path.join(dir, 'repository-job.json'), JSON.stringify(assignment));
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(bin);
    const stub = path.join(bin, 'dalan');
    // NUL separators retain argument boundaries, including the brief's spaces.
    fs.writeFileSync(stub, `#!/bin/sh\nfor a in "$@"; do printf '%s\\0' "$a"; done > '${path.join(dir, 'argv.bin')}'\n`, { mode: 0o755 });
    const result = spawnSync(shell, ['-s'], {
      input, encoding: 'utf8', cwd: dir,
      env: { PATH: `${bin}${path.delimiter}${path.dirname(process.execPath)}${path.delimiter}/usr/bin:/bin`, HOME: dir },
    });
    const argv = fs.existsSync(path.join(dir, 'argv.bin')) ? fs.readFileSync(path.join(dir, 'argv.bin'), 'utf8').split('\0').slice(0, -1) : null;
    return { result, argv };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('the README first-job section has one explicit submission command', () => {
  assert.ok(start >= 0, 'first-job section is missing');
  assert.match(block ?? '', /^dalan submit /);
  assert.ok(brief, 'the brief must be one nonempty quoted argument');
});

for (const shell of ['bash', 'zsh']) {
  test(`${shell}: the published first-job command preserves the CLI arguments`, { skip: !hasShell(shell) && `${shell} not installed` }, () => {
    const { result, argv } = runSnippet(shell);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(argv, ['submit', '--worker', 'assistant', '--execution', 'none', '--deliver', 'none', '--brief', brief]);
  });
}


const manual = fs.readFileSync(new URL('../docs/manual-setup.md', import.meta.url), 'utf8');
const cookbook = fs.readFileSync(new URL('../docs/cookbook/README.md', import.meta.url), 'utf8');
const setupAnchor = '<a id="owner-and-requester-setup"></a>';
const recipeAnchor = '<a id="first-pinned-repository-job"></a>';
const recipeStart = manual.indexOf(recipeAnchor);
const recipeEnd = manual.indexOf('<a id="worker-setup"></a>', recipeStart);
const recipe = recipeStart < 0 || recipeEnd < 0 ? '' : manual.slice(recipeStart, recipeEnd);
const example = recipe.match(/^\x60{3}json\n([\s\S]*?)^\x60{3}$/m)?.[1];
const commands = [...recipe.matchAll(/^\x60{3}sh\n([\s\S]*?)^\x60{3}$/gm)].map(match => match[1]);
const expectedSubmit = ['submit', '--worker', 'local', '--execution', 'none', '--deliver', 'none', '--file', 'repository-job.json', '--json'];

test('the existing README setup anchor and cookbook lead to one complete pinned repository example', () => {
  assert.match(readme, /\]\(docs\/manual-setup\.md#owner-and-requester-setup\) has a complete \x60repository-job\.json\x60/);
  assert.match(cookbook, /\]\(\.\.\/manual-setup\.md#first-pinned-repository-job\)/);
  assert.equal(manual.split(setupAnchor).length, 2);
  assert.equal(manual.split(recipeAnchor).length, 2);
  assert.ok(manual.indexOf(setupAnchor) < recipeStart && recipeStart < recipeEnd);
  assert.match(manual.slice(manual.indexOf(setupAnchor), recipeStart), /\]\(#first-pinned-repository-job\)/);
  assert.ok(example);
  assert.equal(commands.length, 4);
  assert.equal(commands[0].trim(), 'dalan worker list local --json');
  assert.equal(commands[1].trim(), 'dalan ' + expectedSubmit.join(' '));
  assert.deepEqual(commands[2].trim().split('\n'), [
    'REQUEST_ID="$(node -p \'require("./repository-job.json").request_id\')"',
    'dalan wait "$REQUEST_ID"',
    'dalan get "$REQUEST_ID" --json',
  ]);
  assert.match(commands[3], /^dalan artifact ARTIFACT_ID --output repository-job\.patch\nnode -e '/);
  assert.match(commands[3], /createHash\("sha256"\).*readFileSync\("repository-job\.patch"\)/);
  assert.match(recipe, /report\.workspace_evidence.*patch_artifact\.artifact_id.*sha256/);
  assert.match(recipe, /Compare the printed digest with the receipt.*Stop on a mismatch/);
  assert.doesNotMatch(commands.join('\n'), /(?:dalan (?:apply|materialize|worker allow)|git (?:clone|push)|gh auth)|--execution host/);
});

test('the sample passes the native pinned assignment validator without a checkout or owner policy', () => {
  const assignment = JSON.parse(example);
  assert.match(assignment.request_id, /^req_[0-9a-f-]{36}$/);
  assert.equal(assignment.schema_version, 1);
  assert.deepEqual(assignment.inputs, [{
    github_repo: 'example-owner/first-pinned-repo',
    base_sha: '0123456789abcdef0123456789abcdef01234567',
  }]);
  assert.equal(assignment.execution_scope, 'implementation');
  assert.deepEqual(assignment.scope_paths, ['docs/welcome.md']);
  assert.deepEqual(assignment.read_paths, assignment.scope_paths);
  assert.ok(!Object.hasOwn(assignment, 'output_paths') && !Object.hasOwn(assignment, 'checks'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-repository-example-'));
  try {
    const validator = new URL('../src/submission-policy.mjs', import.meta.url).href;
    const program = [
      'import assert from "node:assert/strict";',
      'import { readFileSync } from "node:fs";',
      'import { validateSubmission } from ' + JSON.stringify(validator) + ';',
      'const a = JSON.parse(readFileSync(0, "utf8"));',
      'const scanInput = () => ({ files: ["docs/welcome.md", "docs/outside.md"], diff: "", diffFiles: [], symlinks: [] });',
      'const accepted = validateSubmission(a, { scanInput });',
      'assert.throws(() => validateSubmission({...a,read_paths:["docs/outside.md"]},{scanInput}), /contradictory read_paths and scope_paths/);',
      'process.stdout.write(JSON.stringify({ id: accepted.request_id, inputs: accepted.inputs, scope: accepted.scope_paths, read: accepted.read_paths }));',
    ].join('\n');
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', program], {
      input: example, encoding: 'utf8', cwd: dir, env: { PATH: process.env.PATH, HOME: dir, DALAN_HOME: dir },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), {
      id: assignment.request_id, inputs: assignment.inputs, scope: assignment.scope_paths, read: assignment.read_paths,
    });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

for (const shell of ['bash', 'zsh']) {
  test(shell + ': the first repository submit and receipt read preserve the documented arguments', {
    skip: !hasShell(shell) && shell + ' not installed',
  }, () => {
    const assignment = JSON.parse(example);
    const submit = runSnippet(shell, commands[1], assignment);
    assert.equal(submit.result.status, 0, submit.result.stderr);
    assert.deepEqual(submit.argv, expectedSubmit);
    // The same saved file sets REQUEST_ID for both commands. The stub's last call is the owner read.
    const readback = runSnippet(shell, commands[2], assignment);
    assert.equal(readback.result.status, 0, readback.result.stderr);
    assert.deepEqual(readback.argv, ['get', assignment.request_id, '--json']);
  });
}
