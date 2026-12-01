import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { runBuildProseCheck } from '../src/acp-bridge.mjs';

const flock = '/usr/bin/flock';

test('a new prose check reclaims retired homes and respects an active checker lease', {
  skip: process.platform !== 'linux' || !fs.existsSync(flock)
}, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-prose-restart-'));
  const previousTemp = process.env.TMPDIR;
  process.env.TMPDIR = root;
  t.after(() => {
    if (previousTemp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previousTemp;
    fs.rmSync(root, { recursive: true, force: true });
  });

  const retired = spawnSync(process.execPath, ['-e', '']);
  assert.equal(retired.status, 0);
  const ns = fs.statSync('/proc/self/ns/pid').ino;
  const homes = path.join(root, `prose-check-homes-${process.getuid()}-${ns}`);
  fs.mkdirSync(homes, { mode: 0o700 });
  const stale = fs.mkdtempSync(path.join(homes, `prose-check-${retired.pid}-`));
  const active = fs.mkdtempSync(path.join(homes, `prose-check-${retired.pid}-`));
  const own = fs.mkdtempSync(path.join(homes, `prose-check-${process.pid}-`));
  const unowned = fs.mkdtempSync(path.join(homes, 'similar-check-'));
  const holder = spawn(flock, ['-Fxn', active, process.execPath, '-e', 'console.log("ready"); process.stdin.resume()']);
  const stopped = once(holder, 'close');
  try {
    const [bytes] = await once(holder.stdout, 'data', { signal: AbortSignal.timeout(3000) });
    assert.equal(bytes.toString().trim(), 'ready');
    const checker = path.join(root, 'checker.mjs');
    fs.writeFileSync(checker, `#!${process.execPath}\nprocess.stdin.resume(); process.stdin.on('end', () => console.log('{}'));\n`, { mode: 0o700 });
    const run = () => runBuildProseCheck('acme/repo', '+++ b/README.md\n+Fixture prose.\n', {
      DALAN_ACP_PROSE_CHECK_OWNERS: 'acme', DALAN_ACP_PROSE_CHECK: checker
    }, { refusal: () => null });
    assert.equal((await run()).status, 'PASS');
    assert.ok(!fs.existsSync(stale));
    assert.ok(fs.existsSync(active));
    assert.ok(fs.existsSync(own));
    assert.ok(fs.existsSync(unowned));
    holder.stdin.end();
    await stopped;
    assert.equal((await run()).status, 'PASS');
    assert.ok(!fs.existsSync(active));
  } finally {
    holder.stdin.end();
    await stopped;
  }
});
