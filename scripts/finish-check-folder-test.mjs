#!/usr/bin/env node
// On Ubuntu, ~/.local is often writable by its group. Dalan then cannot check a finished patch. It must name the folder and
// the repair, not report only that the changed tree was unavailable.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { materializeDelegatedCandidate, untrustedFolders } from '../src/delegated-materialized-candidate.mjs';
import { folderWarning } from '../src/checks-enable.mjs';
import { serviceStatus } from '../src/service-update.mjs';

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-folder-'));
const shared = path.join(base, 'shared'), root = path.join(shared, 'home/candidates'), work = path.join(base, 'work');
fs.mkdirSync(root, { recursive: true, mode: 0o700 });
fs.chmodSync(path.join(shared, 'home'), 0o700);
fs.mkdirSync(work);
const git = (...args) => { const r = spawnSync('git', ['-C', work, ...args], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout; };
git('init', '-q'); git('-c', 'user.name=F', '-c', 'user.email=f@example.test', 'commit', '-q', '--allow-empty', '-m', 'base');
const baseSha = git('rev-parse', 'HEAD').trim();
const patch = Buffer.from('diff --git a/a.txt b/a.txt\nnew file mode 100644\n--- /dev/null\n+++ b/a.txt\n@@ -0,0 +1 @@\n+hello\n');
const build = () => materializeDelegatedCandidate({ root, mirror: path.join(work, '.git'), workerWorkspace: path.join(base, 'work'),
  request_id: 'req_folder_1', report_id: 'report_folder_1', base_sha: baseSha, patch, patch_sha256: createHash('sha256').update(patch).digest('hex') });

fs.chmodSync(shared, 0o775);
assert.deepEqual(untrustedFolders(root), [fs.realpathSync(shared)]);
assert.equal(build().reason, 'candidate_root_ancestor_untrusted');
assert.match(folderWarning(root), new RegExp(`chmod go-w ${shared}`));
fs.chmodSync(shared, 0o755);
assert.deepEqual(untrustedFolders(root), []);
assert.equal(folderWarning(root), null);
// `service status` on a computer with no service says so; it does not call a missing file unsupported.
assert.throws(() => serviceStatus({ home: work }), error => /no Dalan service is installed/.test(error.message) && !/unsupported/.test(error.message));
fs.rmSync(base, { recursive: true, force: true });
console.log('PASS a folder that stops the check of a finished patch is named with its repair');
