// What the tests of `dalan try` share: a private folder, the command under test, and a trial that runs in this process.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { runTry } from '../try.mjs';

const repo = path.resolve(import.meta.dirname, '../..');
const tempRoot = process.env.DOT_BRIDGE_TEST_TMP ?? os.tmpdir();
fs.mkdirSync(tempRoot, { recursive: true });
export const tmp = fs.mkdtempSync(path.join(tempRoot, 'dtry-'));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));
export const realHome = path.join(tmp, 'real-home');
fs.mkdirSync(realHome, { recursive: true });
// DALAN_TRY_TEST_BIN points the same tests at an installed copy of the package (see the npm install proof in the PR).
export const dalanBin = process.env.DALAN_TRY_TEST_BIN ?? path.join(repo, 'bin/dalan.mjs');
export const runCwd = process.env.DALAN_TRY_TEST_BIN ? tmp : repo;
// Failure output must not carry the trial's bridge secret into CI logs.
export const scrub = text => String(text).replace(/[0-9a-f]{64}/g, '<secret>');

// The MCP URL is a credential: `try` writes it to a private file and prints only that file's path.
export const tryUrl = async run => {
  const file = (await run.until(/^  MCP URL file: (.+)$/m))[1];
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  // The guide link sits beside the URL file, before the waiting line, so the reader knows how to use the file.
  await run.until(/^  How to connect Claude Code, Codex or another client: https:\/\/github\.com\/tnunamak\/dalan\/blob\/v[^/\s]+\/README\.md#connect-your-own-worker$/m);
  return fs.readFileSync(file, 'utf8').trim();
};
export const sleepMs = ms => new Promise(resolve => setTimeout(resolve, ms));

// An `opencode` that only says its version, so that the printed line does not depend on what this machine has.
export function fakeOpenCode(name, script) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'opencode'), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  return dir;
}

// `runTry` in this process with its input and output captured. `finished` settles with {} or { error }.
export async function liveTry(name, { clock, beforeCommand, opencode = 'echo "opencode v2.5.0"' } = {}) {
  const run = { port: null, out: '', fullOut: '', errorContext: { started: false, shellCli: `'${path.resolve(dalanBin)}'` }, input: new PassThrough(), controller: new AbortController(), home: path.join(tmp, name) };
  run.finished = runTry({
    argv: ['--home', run.home], env: { PATH: `${fakeOpenCode(`${name}-opencode`, opencode)}${path.delimiter}${process.env.PATH}`, ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}) },
    out: { write: text => { run.out += text; run.fullOut += text; const match=run.out.match(/Bridge up on http:\/\/127\.0\.0\.1:(\d+)/);if(match)run.port=Number(match[1]); } }, input: run.input, signal: run.controller.signal, clock, beforeCommand, errorContext: run.errorContext,
  }).then(() => ({}), error => ({ error }));
  run.until = async (pattern, ms = 60_000) => {
    for (let waited = 0; !pattern.test(run.out); waited += 50) {
      if (waited > ms) throw new Error(`never saw ${pattern}\n${scrub(run.out)}`);
      await sleepMs(50);
    }
    return run.out.match(pattern);
  };
  // Never leave the bridge running, whatever the test did.
  run.close = async () => { run.controller.abort(); await run.finished; };
  return run;
}
