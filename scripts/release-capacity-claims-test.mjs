#!/usr/bin/env node
// v3:201-205 / row A-55: release notes cannot claim that capacity or usefulness improved without a recorded preregistered
// comparison, and utilization, occupancy and starts appear only labelled as diagnostics.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { capacityClaimViolations, claimRefusal, diagnosticRefusal } from './lib/release-capacity-claims.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = fs.mkdtempSync(path.join(process.env.TMPDIR ?? path.join(os.homedir(), '.tmp'), 'capacity-claims-'));
const record = (name, body) => {
  fs.mkdirSync(path.join(root, 'docs/comparisons'), { recursive: true });
  fs.writeFileSync(path.join(root, 'docs/comparisons', name), typeof body === 'string' ? body : JSON.stringify(body));
};
const good = { task_ids: ['t-01', 't-02'], arms: ['candidate', 'current', 'local-bounded'], acceptance_oracle: 'independent reviewer accepts the patch', outcome: { favorable_discordant_blocks: 6, p: 0.03 } };
const check = text => capacityClaimViolations(text, { root });
const refusedWith = (text, message) => {
  const found = check(text);
  assert.ok(found.length, `must refuse: ${text}`);
  assert.ok(found.every(v => v.message.startsWith(message)), found.map(v => v.message).join('\n'));
};

try {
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
  assert.equal(claimRefusal, 'v3:201: a capacity or usefulness claim needs a recorded preregistered comparison under docs/comparisons/');

  // 2. The same notes with a cited, complete comparison are accepted.
  for (const claim of [
    '- Dalan finishes more jobs per hour (docs/comparisons/pacing.json).',
    '- Throughput is up 20% on busy days; see `docs/comparisons/pacing.json`.',
    '- Workers return more useful results, per docs/comparisons/pacing.json.',
  ]) assert.deepEqual(check(claim), [], claim);

  // 3. A citation that is missing, incomplete or outside the directory does not count.
  refusedWith('- Dalan finishes more jobs (docs/comparisons/absent.json).', claimRefusal);
  record('no-oracle.json', { ...good, acceptance_oracle: '' });
  record('one-arm.json', { ...good, arms: ['candidate'] });
  record('no-tasks.json', { ...good, task_ids: [] });
  record('no-outcome.json', { ...good, outcome: {} });
  record('notes.md', '# a prose file is not a record');
  record('broken.json', '{ not json');
  for (const name of ['no-oracle.json', 'one-arm.json', 'no-tasks.json', 'no-outcome.json', 'notes.md', 'broken.json'])
    refusedWith(`- Dalan finishes more jobs (docs/comparisons/${name}).`, claimRefusal);
  refusedWith('- Dalan finishes more jobs (docs/comparisons/../../package.json).', claimRefusal);
  // One citation covers only the list item that holds it.
  refusedWith('- Dalan finishes more jobs (docs/comparisons/pacing.json).\n- Results come back faster.', claimRefusal);
  assert.equal(check('- Dalan finishes more jobs (docs/comparisons/pacing.json).\n- Results come back faster.')[0].line, 2);

  // 4. Utilization, occupancy and starts: accepted only labelled as diagnostics, and never as an improvement.
  assert.deepEqual(check('- Utilization is reported as a diagnostic only.'), []);
  assert.deepEqual(check('- Lane occupancy and start counts are diagnostics; they are not evidence of progress.'), []);
  refusedWith('- Lane utilization was 62% this week.', diagnosticRefusal);
  refusedWith('- Utilization rose 12% (diagnostic).', claimRefusal);
  refusedWith('- Better utilization (docs/comparisons/pacing.json).', claimRefusal);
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
  assert.match(run.stderr, /v3:201: a capacity or usefulness claim needs a recorded preregistered comparison under docs\/comparisons\//);
  fs.writeFileSync(claiming, 'Utilization is reported as a diagnostic only.\n');
  assert.equal(spawnSync(process.execPath, [...gate, claiming], { cwd: repo, encoding: 'utf8' }).status, 0);
  assert.match(fs.readFileSync(path.join(repo, 'scripts/publish-dalan.sh'), 'utf8'), /^node scripts\/check-release-route-claims\.mjs$/m);
  console.log('release capacity claims: ok');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
