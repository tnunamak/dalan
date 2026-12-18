import { spawnSync } from 'node:child_process';
import { ownerCheck, mirrorPath } from './projects.mjs';
import { gitEnv } from './git-env.mjs';
import { verifyCompanionBinding, prepareCompanionFile, companionReceipt } from './check-companions.mjs';

// dalan prepare-deps --companion: freeze, ahead of any job, the companion declaration an owner-approved check names.
// It uses the same binding check as a launch: the owner's entry, the blob at BASE:PATH, the approved digest.
export function prepareCompanionForCheck({ repo, checkId = 'default', baseSha, dir = mirrorPath(repo), cacheDir }) {
  const owner = ownerCheck(repo, checkId);
  if (!owner?.companion) throw Object.assign(new Error(`companion_not_approved: the owner's check ${checkId} for ${repo} names no companion; add one with dalan checks enable --companion`), { code: 'companion_not_approved' });
  if (typeof baseSha !== 'string' || !/^[0-9a-f]{40}$/.test(baseSha)) throw Object.assign(new Error(`companion_base_sha_invalid: the companion base for ${repo} must be a pinned 40-character lowercase hex commit, not ${JSON.stringify(baseSha)}`), { code: 'companion_base_sha_invalid' });
  const verified = verifyCompanionBinding({
    approved: owner.companion, baseSha,
    readBlob: name => {
      const run = spawnSync('git', ['-C', dir, 'cat-file', 'blob', `${baseSha}:${name}`], { maxBuffer: 64 * 1024 * 1024, timeout: 10000, env: gitEnv() });
      if (run.status === 0) return run.stdout;
      const detail = String(run.stderr ?? '');
      if (!run.error && /does not exist|path .* not in|exists on disk, but not in/.test(detail)) return null;
      throw Object.assign(new Error(`companion_read_unavailable: could not read ${name} at ${baseSha} (${run.error?.message ?? detail.trim().slice(0, 300) ?? 'exit ' + run.status}); no setup or command ran`), { code: 'companion_read_unavailable' });
    },
  });
  const mount = prepareCompanionFile({ bytes: verified.bytes, digest: verified.receipt.digest, name: verified.receipt.path, cacheDir });
  return { companion: companionReceipt(verified.receipt, owner), mounted_at: mount.sandboxPath, stored: mount.hostPath };
}
