import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { runTry } from './try.mjs';

// The example repository is moved away before `missing` sends of its job, and put back after them.
async function trial(t, missing) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-example-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const bare = path.join(home, 'demo', 'hello.git'), away = `${bare}.away`;
  const input = new PassThrough(); input.end();
  const lines = [], allowed = { now: false };
  let sends = 0;
  const end = await runTry({
    argv: ['--local', '--home', home], env: { PATH: process.env.PATH, HOME: process.env.HOME }, input, out: { write: text => lines.push(text) },
    async beforeCommand(args) {
      if (args[0] === 'worker' && args[1] === 'allow') allowed.now = true;
      if (args[0] !== 'submit' || !allowed.now || !JSON.parse(fs.readFileSync(args[args.indexOf('--file') + 1], 'utf8')).inputs.some(i => i.github_repo === 'dalan-demo/hello')) return;
      if (++sends <= missing) { if (fs.existsSync(bare)) fs.renameSync(bare, away); }
      else if (fs.existsSync(away)) fs.renameSync(away, bare);
    },
  }).then(() => null, error => error);
  return { end, sends, text: lines.join(''), log: fs.readFileSync(path.join(home, 'server.log'), 'utf8') };
}

test('an example repository that is not ready once does not end the trial', { timeout: 90_000 }, async t => {
  const { end, sends, text, log } = await trial(t, 1);
  assert.equal(end, null, end?.message);
  assert.equal(sends, 2);
  assert.match(text, /Self-check passed/);
  assert.match(log, /the example repository was not ready: .*The copy of the repository on this computer failed: .*trying once more/);
});

test('an example repository that stays away ends the trial with the real reason, in words, and without blaming GitHub', { timeout: 90_000 }, async t => {
  const { end, sends } = await trial(t, 2);
  assert.equal(sends, 2);
  assert.match(end?.message ?? '', /failed twice\. The example is on this computer, so this is not about GitHub or your accounts\. The reason: The copy of the repository on this computer failed: .+/);
  assert.doesNotMatch(end.message, /[{}]|dalan submit/);
});
