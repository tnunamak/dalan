import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CROSSWALK_IDS } from './check-release-crosswalk.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const script = path.join(repo, 'scripts/check-release-crosswalk.mjs');
const V = '1.2.3';
const valid = () => ({
  version: V,
  items: CROSSWALK_IDS.map(id => ({ id, status: 'not_observed', evidence: '', issuer: null })),
  reviewer_verdict: { reviewer: 'dot', head_sha: 'a'.repeat(40), p1_count: 0 },
  serving_identity: { version: V, release_id: 'rel-1' },
  rollback_proof: { status: 'blocked', evidence: '', issuer: null },
  unresolved_routes: [],
});
function run(doc, args = []) {
  const root = fs.mkdtempSync(path.join(process.env.HOME, '.tmp', 'crosswalk-test-'));
  try {
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ version: V }));
    if (doc !== undefined) {
      fs.mkdirSync(path.join(root, 'qualification/crosswalk'), { recursive: true });
      fs.writeFileSync(path.join(root, `qualification/crosswalk/${V}.json`), typeof doc === 'string' ? doc : JSON.stringify(doc));
    }
    const r = spawnSync(process.execPath, [script, '--root', root, ...args], { encoding: 'utf8' });
    return { code: r.status, out: r.stdout, err: r.stderr };
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
const item = (d, id) => d.items.find(i => i.id === id);

test('there are exactly 34 ids', () => assert.equal(new Set(CROSSWALK_IDS).size, 34));

test('a complete honest file passes, mixing every status', () => {
  const d = valid();
  Object.assign(item(d, 'P1'), { status: 'observed', evidence: 'bridge.db jobs row 42', issuer: 'bridge' });
  Object.assign(item(d, 'P2'), { status: 'fixture', evidence: 'scripts/foo-test.mjs' });
  item(d, 'P3').status = 'blocked';
  const r = run(d);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /fixture: 1, observed: 1, blocked: 1, not_observed: 31/);
});

test('--print prints a summary line', () => {
  const r = run(valid(), ['--print']);
  assert.equal(r.code, 0);
  assert.match(r.out, /^crosswalk 1\.2\.3: fixture: 0, observed: 0, blocked: 0, not_observed: 34/);
});

const fails = [
  ['missing file', () => undefined, /crosswalk is missing/],
  ['invalid JSON', () => '{', /not valid JSON/],
  ['missing id', d => { d.items = d.items.filter(i => i.id !== 'T9'); return d; }, /T9: missing/],
  ['duplicate id', d => { d.items.push({ ...item(d, 'T9') }); return d; }, /T9: duplicated/],
  ['unknown id', d => { d.items.push({ id: 'T18', status: 'not_observed' }); return d; }, /unknown id "T18"/],
  ['bad status', d => { item(d, 'P1').status = 'green'; return d; }, /P1: status "green"/],
  ['observed without evidence', d => { Object.assign(item(d, 'P1'), { status: 'observed', issuer: 'bridge' }); return d; }, /P1: observed needs evidence/],
  ['observed without issuer', d => { Object.assign(item(d, 'P1'), { status: 'observed', evidence: 'r-1' }); return d; }, /P1: observed needs the issuer/],
  ['fixture without test', d => { item(d, 'T1').status = 'fixture'; return d; }, /T1: fixture needs the test name/],
  ['p1 count not zero', d => { d.reviewer_verdict.p1_count = 1; return d; }, /p1_count must be 0/],
  ['serving version differs', d => { d.serving_identity.version = '9.9.9'; return d; }, /serving_identity.version "9.9.9"/],
  ['file version differs', d => { d.version = '9.9.9'; return d; }, /crosswalk version "9.9.9"/],
  ['no serving release id or commit', d => { delete d.serving_identity.release_id; return d; }, /release_id or commit/],
  ['rollback proof missing', d => { delete d.rollback_proof; return d; }, /rollback_proof is missing/],
  ['placeholder reviewer', d => { d.reviewer_verdict.reviewer = 'unknown'; return d; }, /reviewer is missing or a placeholder/],
  ['unresolved routes not array', d => { d.unresolved_routes = null; return d; }, /unresolved_routes must be an array/],
];
for (const [name, mutate, message] of fails) {
  test(`refuses: ${name}`, () => {
    const r = run(mutate(valid()));
    assert.equal(r.code, 1);
    assert.match(r.err, message);
  });
}

test('the seeded file for the current package version fails until the release owner fills it in', () => {
  const version = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8')).version;
  const seeded = JSON.parse(fs.readFileSync(path.join(repo, `qualification/crosswalk/${version}.json`), 'utf8'));
  assert(seeded.items.every(i => ['not_observed', 'blocked', 'fixture', 'observed'].includes(i.status)));
  // Check the rule on an unfilled copy, so the test still holds after the release owner fills the real file in.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crosswalk-seed-'));
  try {
    fs.mkdirSync(path.join(root, 'qualification/crosswalk'), { recursive: true });
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ version }));
    const unfilled = { ...seeded,
      items: seeded.items.map(i => ({ ...i, status: 'not_observed', evidence: '', issuer: null })),
      reviewer_verdict: { reviewer: 'unknown', head_sha: 'unknown', p1_count: null },
      serving_identity: { version: 'unknown', release_id: 'unknown', commit: 'unknown' },
      rollback_proof: { status: 'unknown', evidence: '', issuer: null } };
    fs.writeFileSync(path.join(root, `qualification/crosswalk/${version}.json`), JSON.stringify(unfilled));
    const r = spawnSync(process.execPath, [script, '--root', root], { encoding: 'utf8', cwd: repo });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /reviewer/);
    assert.match(r.stderr, /rollback_proof/);
    assert.match(r.stderr, /serving_identity/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('publish-dalan.sh runs the crosswalk check before packing', () => {
  const s = fs.readFileSync(path.join(repo, 'scripts/publish-dalan.sh'), 'utf8');
  assert(s.indexOf('check-release-crosswalk.mjs') > 0 && s.indexOf('check-release-crosswalk.mjs') < s.indexOf('npm pack'));
});
