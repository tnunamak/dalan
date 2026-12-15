import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createEnrollmentFixture } from '../src/w6-enrollment.mjs';
import { createIntentFixture } from '../src/w6-direct-intent.mjs';
import { createComposerFixture } from '../src/w6-requester-composer.mjs';
import { createOriginFixture } from '../src/w6-origin-proof.mjs';
import { createCutoverFixture } from '../src/w6-cutover-journal.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const record = JSON.parse(readFileSync(join(root, 'docs/design/w6-slices.json'), 'utf8'));
const fixtureModules = record.slices.flatMap(s => s.modules);

// Amendment 7 item 4: a deferred slice may be wired in only once its implementer is named and its mutant tests exist.
function wiringRefusals(slices, imports, exists) {
  const open = new Map();
  for (const s of slices) {
    const named = typeof s.implementer === 'string' && s.implementer.length > 0;
    const mutants = Array.isArray(s.mutants) && s.mutants.length > 0 && s.mutants.every(m => exists(m));
    if (named && mutants) for (const m of s.modules) open.set(m, true);
  }
  return imports.filter(i => !open.has(i.module)).map(i =>
    `${i.file} imports ${i.module}: Amendment 7 item 4 refuses building or enabling a deferred slice until its implementer is named and its mutant tests exist; name both in docs/design/w6-slices.json first`);
}

function walk(dir) {
  return readdirSync(join(root, dir), { withFileTypes: true }).flatMap(e => {
    const p = join(dir, e.name);
    return e.isDirectory() ? walk(p) : [p];
  });
}
function liveImports() {
  const names = fixtureModules.map(m => m.replace(/^src\//, '').replace(/\.mjs$/, ''));
  const re = new RegExp(`(?:from|import|require)\\s*\\(?\\s*['"][^'"]*\\b(${names.join('|')})(?:\\.mjs)?['"]`, 'g');
  const found = [];
  for (const file of [...walk('src'), ...walk('bin')]) {
    if (fixtureModules.includes(file) || file.endsWith('.test.mjs')) continue;
    for (const m of readFileSync(join(root, file), 'utf8').matchAll(re)) found.push({ file, module: `src/${m[1]}.mjs` });
  }
  return found;
}

test('SliceGateRefusesLiveImportOfDeferredSlice', () => {
  const refusals = wiringRefusals(record.slices, liveImports(), p => existsSync(join(root, p)));
  assert.deepEqual(refusals, []);
});

test('SliceGateRecordNamesEveryFixtureModuleAndNoOneIsImplemented', () => {
  const onDisk = readdirSync(join(root, 'src')).filter(f => /^w6-.*\.mjs$/.test(f)).map(f => `src/${f}`).sort();
  assert.deepEqual([...fixtureModules].sort(), onDisk);
  for (const s of record.slices) assert.equal(s.implementer, null, `${s.slice} has no implementer today`);
});

test('SliceGateRule: an import is refused until implementer and mutants exist', () => {
  const imp = [{ file: 'src/server.mjs', module: 'src/w6-enrollment.mjs' }];
  const slice = (implementer, mutants) => [{ slice: 's', modules: ['src/w6-enrollment.mjs'], implementer, mutants }];
  const all = () => true, none = () => false;
  assert.equal(wiringRefusals(slice(null, []), imp, all).length, 1);
  assert.equal(wiringRefusals(slice('owner-x', []), imp, all).length, 1, 'implementer without mutants');
  assert.equal(wiringRefusals(slice(null, ['scripts/m.test.mjs']), imp, all).length, 1, 'mutants without implementer');
  assert.equal(wiringRefusals(slice('owner-x', ['scripts/m.test.mjs']), imp, none).length, 1, 'mutant file missing');
  assert.deepEqual(wiringRefusals(slice('owner-x', ['scripts/m.test.mjs']), imp, all), []);
  assert.match(wiringRefusals(slice(null, []), imp, all)[0], /src\/server\.mjs imports src\/w6-enrollment\.mjs.*Amendment 7 item 4/);
});

const refusedOrDisabled = r => ['disabled', 'refused'].includes(r?.status);
// Default (no options) instances report disabled and change nothing: every method refuses and the journal is unchanged.
const defaults = {
  enrollment: () => createEnrollmentFixture({ homes: [], actors: [], invitations: [] }),
  intent: () => createIntentFixture(() => true),
  composer: () => createComposerFixture({}),
  origin: () => createOriginFixture({}),
  cutover: () => createCutoverFixture({ release: 'r1', fragment: 'f1' }),
};
for (const [name, make] of Object.entries(defaults)) {
  test(`SliceDefaultIsDisabledAndInert: ${name}`, () => {
    const f = make();
    for (const [method, fn] of Object.entries(f)) {
      if (method === 'exportKey' || method === 'count' || method === 'verify') continue;
      const out = fn.call(f, {}, {}, {}, {});
      assert.ok(refusedOrDisabled(out) || out?.status === 'not-found', `${name}.${method} returned ${JSON.stringify(out)}`);
    }
    assert.equal(f.count?.() ?? 0, 0);
    assert.equal(f.verify?.({}) ?? false, false);
    if (name === 'enrollment') assert.equal(f.status({}, 'a').status, 'disabled');
    if (name === 'cutover') assert.equal(f.status().status, 'disabled');
  });
}

test('SliceDefaultLeavesItsJournalUntouched', () => {
  let touched = 0;
  const spy = { view: () => (touched++, { operations: new Map(), rows: new Map() }), transact: () => (touched++, {}), transaction: () => (touched++, {}), update: () => (touched++, {}) };
  const cut = createCutoverFixture({ release: 'r1', fragment: 'f1' }, { journal: spy });
  cut.transition({ approved: true }, 'prepare', {});
  createIntentFixture(() => true, { journal: spy }).admit({}, {}, {});
  const o = createOriginFixture({}, { journal: spy });
  o.issue({}, {}); o.serve('x', 'y', {}); o.observe({}, {}); o.historical('x');
  assert.equal(touched, 0, 'a disabled fixture never opens its journal');
});
