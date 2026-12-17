#!/usr/bin/env node
// The bridge worker verify check's entry point (the `verify` and `default` checks in
// .dalan.json). It runs tests in the same environment CI runs them in, from the one shared
// definition in scripts/test-runner-env.mjs, so a listed test cannot pass in CI and fail the
// verify check on setup it never touched (R-21: fixture submits refused consumer_required
// because only the CI runner loaded the fixture-consumer preload).
//
//   node scripts/verify-check.mjs [--syntax] <listed-test-file>...
//     Syntax-check src/*.mjs with --syntax, then run each test file by the exact command
//     scripts/test-segments.json lists for it, in the shared test environment.
//   node scripts/verify-check.mjs --exec <command> [args...]
//     Run one command (for example npm run test:sandbox) in the shared test environment.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { testRunnerEnv } from './test-runner-env.mjs';

const root = path.resolve(import.meta.dirname, '..');
const env = testRunnerEnv(root);
const args = process.argv.slice(2);

function run(label, command, commandArgs, shell = false) {
  console.log(`VERIFY ${label}`);
  const result = spawnSync(command, commandArgs, { cwd: root, env, stdio: 'inherit', shell });
  if (result.error) console.error(`VERIFY ${label}: ${result.error.message}`);
  return result.status ?? 1;
}

let failures = 0;
if (args[0] === '--exec') {
  if (args.length < 2) { console.error('usage: verify-check.mjs --exec <command> [args...]'); process.exit(2); }
  process.exit(run(args.slice(1).join(' '), args[1], args.slice(2)));
}

const files = args.filter(arg => arg !== '--syntax');
if (!args.length || files.some(file => file.startsWith('-'))) {
  console.error('usage: verify-check.mjs [--syntax] <listed-test-file>... | --exec <command> [args...]');
  process.exit(2);
}

if (args.includes('--syntax')) {
  for (const file of fs.readdirSync(path.join(root, 'src')).filter(name => name.endsWith('.mjs')).sort())
    if (run(`node --check src/${file}`, process.execPath, ['--check', path.join('src', file)]) !== 0) failures++;
}

// A listed test runs by its listed command, exactly as CI's segment runner runs it; a file the
// suite does not list is refused rather than run some other way.
const segments = JSON.parse(fs.readFileSync(path.join(root, 'scripts/test-segments.json'), 'utf8'));
for (const file of files) {
  const commands = segments.filter(segment => segment.split(/\s+/).includes(file));
  if (!commands.length) {
    console.error(`VERIFY ${file}: not listed in scripts/test-segments.json`);
    failures++;
    continue;
  }
  for (const command of commands) if (run(command, command, [], true) !== 0) failures++;
}

console.log(failures ? `VERIFY FAIL: ${failures} failure(s)` : 'VERIFY PASS');
process.exit(failures ? 1 : 0);
