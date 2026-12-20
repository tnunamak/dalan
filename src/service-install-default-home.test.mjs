import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { homePointerPath, readDefaultHome, recordDefaultHome } from './default-home.mjs';
import { serviceMain } from './service.mjs';
import { installBox, makeRoot } from './test-support/service-install-box.mjs';

const fixture = (t, state) => {
  const root = makeRoot();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const box = installBox(root, 'u');
  const previous = path.join(box.userHome, 'prior');
  const pointer = homePointerPath(box.env);
  let before = null;
  if (state !== 'missing') {
    if (state === 'valid') fs.mkdirSync(path.join(previous, '.config'), { recursive: true });
    recordDefaultHome(previous, box.env);
    // A preserved pointer must stay byte-identical, not just resolve the same home.
    before = Buffer.from(previous + '\n\n');
    fs.writeFileSync(pointer, before);
  }
  const output = [];
  const run = (...args) => serviceMain(['install', '--worker', 'muse', '--route', 'work',
    '--accept-same-uid', ...args], { ...box.seams, out: line => output.push(line) });
  return { ...box, previous, pointer, before, output, run };
};

test('explicit install preserves a valid existing default and reports it', async t => {
  const f = fixture(t, 'valid');
  await f.run('--home', f.home);
  assert.deepEqual(fs.readFileSync(f.pointer), f.before);
  assert.ok(f.output.includes('Default home unchanged: ' + f.previous));
});

test('explicit set-default changes the pointer and reports both homes', async t => {
  const f = fixture(t, 'valid');
  await f.run('--home', f.home, '--set-default');
  assert.equal(readDefaultHome(f.env), f.home);
  assert.ok(f.output.includes('Default home: ' + f.previous + ' -> ' + f.home));
});

for (const state of ['missing', 'stale']) {
  test('explicit install replaces a ' + state + ' default and reports no prior default', async t => {
    const f = fixture(t, state);
    await f.run('--home', f.home);
    assert.equal(readDefaultHome(f.env), f.home);
    assert.ok(f.output.includes('Default home: none -> ' + f.home));
  });
}

test('DALAN_HOME overrides --set-default and never writes the pointer', async t => {
  const f = fixture(t, 'valid');
  f.env.DALAN_HOME = f.home;
  await f.run('--home', f.home, '--set-default');
  assert.deepEqual(fs.readFileSync(f.pointer), f.before);
});

test('implicit install still records its home', async t => {
  const f = fixture(t, 'missing');
  await f.run();
  assert.equal(readDefaultHome(f.env), f.home);
  assert.ok(f.output.includes('Default home: none -> ' + f.home));
});
