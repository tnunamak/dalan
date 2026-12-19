#!/usr/bin/env node
// v3:201-205 / row A-55: release notes cannot claim that capacity or usefulness improved without a recorded preregistered
// comparison with qualified installed evidence and owner approval, and utilization, occupancy and starts appear only labelled as diagnostics.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { canonicalDigest } from './comparison-freeze.mjs';
import { comparisonResult } from './comparison-analyze.mjs';
import { fixtureManifest, fixtureEvidence } from './lib/comparison-test-fixture.mjs';
import { capacityClaimViolations, claimRefusal, diagnosticRefusal } from './lib/release-capacity-claims.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = fs.mkdtempSync(path.join(process.env.TMPDIR ?? path.join(os.homedir(), '.tmp'), 'capacity-claims-'));
const dir = path.join(root, 'qualification/comparison');
const record = (name, body) => {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), typeof body === 'string' ? body : JSON.stringify(body));
};
const manifest = fixtureManifest();
const input = fixtureEvidence(manifest);
const good = comparisonResult(manifest,input,canonicalDigest(manifest),'evidence.json').seal;
const check = text => capacityClaimViolations(text, { root });
const refusedWith = (text, message) => {
  const found = check(text);
  assert.ok(found.length, `must refuse: ${text}`);
  assert.ok(found.every(v => v.message.startsWith(message)), found.map(v => v.message).join('\n'));
};

try {
  record('manifest.json', manifest);
  record('evidence.json', input);
  record('pacing.json', good);

  // 1. A claiming note is refused, whatever the wording.
  for (const claim of [
    '- Dalan finishes more jobs per hour.',
    '- Throughput is up 20% on busy days.',
    '- Better utilization of worker capacity.',
    '- Results come back faster.',
    '- Workers return more useful results.',
    '- Capacity improved for both hosted workers.',
    '- Runs jobs faster.',
  ]) refusedWith(claim, claimRefusal);
  assert.match(claimRefusal,/independently verified evidence.*owner approval/);

  // 2. Complete offline arithmetic still does not justify any installed release claim.
  for (const claim of [
    '- Dalan finishes more jobs per hour (qualification/comparison/pacing.json).',
    '- Throughput is up 20% on busy days; see `qualification/comparison/pacing.json`.',
    '- Workers return more useful results, per qualification/comparison/pacing.json.',
  ]) {
    refusedWith(claim,claimRefusal);
    assert.match(check(claim)[0].message,/installed_comparison_evidence_unverified.*comparison_owner_approval_unverified/);
  }

  // 3. A citation that is missing, incomplete or outside the directory does not count.
  refusedWith('- Dalan finishes more jobs (qualification/comparison/absent.json).', claimRefusal);
  record('naked.json',{verdict:'progress_supported',manifest_digest:good.manifest_digest});
  refusedWith('- Dalan finishes more jobs (qualification/comparison/naked.json).',claimRefusal);
  const changed=structuredClone(input);
  changed.safety.fabricated_verification=1;
  record('evidence.json',changed);
  refusedWith('- Dalan finishes more jobs (qualification/comparison/pacing.json).',claimRefusal);
  record('tampered.json',{...good,evidence_digest:canonicalDigest(changed)});
  assert.match(check('- Dalan finishes more jobs (qualification/comparison/tampered.json).')[0].message,/does not pass offline reanalysis/);
  record('evidence.json',input);
  const editedManifest={...manifest,frozen_by:'different owner'};
  record('manifest.json',editedManifest);
  refusedWith('- Dalan finishes more jobs (qualification/comparison/pacing.json).',claimRefusal);
  record('rewritten.json',{...good,manifest_digest:canonicalDigest(editedManifest)});
  assert.match(check('- Dalan finishes more jobs (qualification/comparison/rewritten.json).')[0].message,/unbound use receipt/);
  record('manifest.json',manifest);
  record('claim-open.json', { ...good, verdict: 'claim_open', failed_conditions: ['too_few_favorable_blocks'] });
  record('stale.json', { ...good, manifest_digest: 'f'.repeat(64) });
  record('no-digest.json', { verdict: 'progress_supported' });
  record('notes.md', '# a prose file is not a result');
  record('broken.json', '{ not json');
  for (const name of ['claim-open.json', 'stale.json', 'no-digest.json', 'notes.md', 'broken.json'])
    refusedWith(`- Dalan finishes more jobs (qualification/comparison/${name}).`, claimRefusal);
  const why = name => check(`- Dalan finishes more jobs (qualification/comparison/${name}).`)[0].message;
  assert.match(why('claim-open.json'), /gate report does not match reanalysis/);
  assert.match(why('stale.json'), /manifest_digest that does not match/);
  assert.match(why('absent.json'), /cannot be read as JSON/);
  assert.match(why('broken.json'), /cannot be read as JSON/);
  assert.match(why('notes.md'), /not a \.json file/);
  // Without a frozen manifest no result can pass.
  fs.renameSync(path.join(dir, 'manifest.json'), path.join(dir, 'manifest.off'));
  assert.match(why('pacing.json'), /manifest\.json is missing/);
  fs.renameSync(path.join(dir, 'manifest.off'), path.join(dir, 'manifest.json'));
  refusedWith('- Dalan finishes more jobs (qualification/comparison/../../package.json).', claimRefusal);
  // One citation covers only the list item that holds it.
  refusedWith('- Dalan finishes more jobs (qualification/comparison/pacing.json).\n- Results come back faster.', claimRefusal);
  assert.deepEqual(check('- Dalan finishes more jobs (qualification/comparison/pacing.json).\n- Results come back faster.').map(v=>v.line),[1,2]);

  // 4. Utilization, occupancy and starts: accepted only labelled as diagnostics, and never as an improvement.
  assert.deepEqual(check('- Utilization is reported as a diagnostic only.'), []);
  assert.deepEqual(check('- Lane occupancy and start counts are diagnostics; they are not evidence of progress.'), []);
  refusedWith('- Lane utilization was 62% this week.', diagnosticRefusal);
  refusedWith('- Utilization rose 12% (diagnostic).', claimRefusal);
  refusedWith('- Better utilization (qualification/comparison/pacing.json).', claimRefusal);
  refusedWith('- Starts doubled.', claimRefusal);

  // 5. Denials and unrelated wording are not claims.
  for (const text of ['- This does not improve throughput.', '- No more results are lost.', '- A queued job keeps its requester until the job starts, ends, or the requester leaves.',
    '- Give a worker with free lanes another chance to pick up ready jobs.']) assert.deepEqual(check(text), [], text);

  // 6. The release gate that publish-dalan.sh runs applies the rule: the real CHANGELOG passes, a claiming file is refused.
  const gate = [path.join(repo, 'scripts/check-release-route-claims.mjs')];
  execFileSync(process.execPath, gate, { cwd: repo, stdio: 'pipe' });
  const claiming = path.join(root, 'notes.txt');
  fs.writeFileSync(claiming, 'Dalan finishes more jobs per hour.\n');
  const run = spawnSync(process.execPath, [...gate, claiming], { cwd: repo, encoding: 'utf8' });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /v3:201: installed claims need independently verified evidence/);
  fs.writeFileSync(claiming, 'Utilization is reported as a diagnostic only.\n');
  assert.equal(spawnSync(process.execPath, [...gate, claiming], { cwd: repo, encoding: 'utf8' }).status, 0);
  assert.match(fs.readFileSync(path.join(repo, 'scripts/publish-dalan.sh'), 'utf8'), /^node scripts\/check-release-route-claims\.mjs$/m);
  console.log('release capacity claims: ok');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
