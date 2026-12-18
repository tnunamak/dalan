import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { maskManifestPages } from './host-budget.mjs';
import { validateSubmission } from './submission-policy.mjs';
import { excludedPathsAbsent, sensitiveMasks, withholdExcludedPaths } from './workspace.mjs';

// A large real repository can track thousands of sensitive files. Admission
// records every one in scope_excluded (the brief names only the first 20),
// and the result path must withhold/mask all of them: no fixed count cap
// may refuse the job, and no entry may be dropped to fit one.
const COUNT = 5000;
const withheld = Array.from({ length: COUNT }, (_, i) =>
  `pkg${String(i).padStart(5, '0')}/.env`);
const safe = 'src/index.mjs';

test('large withheld manifest is accepted and fully withheld', t => {
  const root = mkdtempSync(join(tmpdir(), 'dalan-large-withheld-'));
  const home = join(root, 'home'), repo = join(root, 'repo'), copy = join(root, 'copy');
  mkdirSync(home); mkdirSync(repo); mkdirSync(copy);
  const previous = { HOME: process.env.HOME, DALAN_HOME: process.env.DALAN_HOME };
  process.env.HOME = home; process.env.DALAN_HOME = home;
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });

  // Acceptance: the complete manifest survives admission and serialization.
  const files = [safe, ...withheld];
  const accepted = validateSubmission({
    schema_version: 1, request_id: 'req_large_withheld', brief: 'Fix the thing.',
    expected_output: 'A patch.', execution_scope: 'implementation',
    inputs: [{ github_repo: 'example/fixture', base_sha: 'a'.repeat(40) }],
    scope_paths: ['.'],
  }, { worker: 'muse', excludeSensitive: true,
    scanInput: () => ({ files, regularFiles: files, diffFiles: [], diff: '', symlinks: [] }) });
  assert.deepEqual(accepted.scope_excluded.map(entry => entry.path), withheld);
  assert.ok(accepted.scope_excluded.every(entry => entry.reason));
  const roundTrip = JSON.parse(JSON.stringify(accepted));
  assert.equal(roundTrip.scope_excluded.length, COUNT);
  assert.match(accepted.brief, new RegExp(`${COUNT} sensitive file\\(s\\)`));
  assert.ok(Buffer.byteLength(accepted.brief) < 1024, 'brief stays capped at 20 names');

  // Result: every withheld file is masked for checks, then physically absent.
  execFileSync('git', ['-C', repo, 'init', '-q']);
  for (const file of files) {
    mkdirSync(join(repo, dirname(file)), { recursive: true });
    writeFileSync(join(repo, file), 'fixture\n');
  }
  const masked = sensitiveMasks(repo, 'example/fixture', copy);
  assert.deepEqual(masked.paths, [...withheld].sort());
  assert.equal(masked.policyError, null);
  // Transport: the manifest pages outside the 64 KiB config, complete and
  // digest-pinned, so no payload boundary can drop or refuse an entry.
  const { manifest, pages } = maskManifestPages(masked.paths);
  assert.equal(manifest.count, COUNT);
  assert.ok(pages.length > 1 && pages.every(page => Buffer.byteLength(page) <= 16384));
  assert.deepEqual(pages.flatMap(page => JSON.parse(page).maskPage), masked.paths);
  assert.equal(manifest.sha256,
    createHash('sha256').update(masked.paths.join('\n')).digest('hex'));
  withholdExcludedPaths(repo, accepted);
  assert.equal(excludedPathsAbsent(repo, accepted), true);
  assert.ok(existsSync(join(repo, safe)), 'safe file remains');
  assert.ok(!existsSync(join(repo, withheld[0])));
  assert.ok(!existsSync(join(repo, withheld.at(-1))));
});
