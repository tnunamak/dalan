// Source for a lent run: a checkout at an exact commit, or the worker's claimed workspace (its pinned base plus its patch,
// committed locally so a tool that measures the committed HEAD sees the patch). Frozen when a start is accepted: the commit
// and, for a claim, the SHA-256 of the patch bytes and the claim epoch. Materialization uses exactly those bytes, and a claim
// whose epoch moved before launch refuses to start (source_changed).
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { LentError } from './lent-env.mjs';
import { gitEnv } from './git-env.mjs';

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SHA = /^[a-f0-9]{40}$/;
const sha256 = value => createHash('sha256').update(value).digest('hex');
export const validRepo = repo => typeof repo === 'string' && REPO.test(repo) && !repo.split('/').some(p => p === '.' || p === '..' || p.includes('..'));
export const validSha = sha => typeof sha === 'string' && SHA.test(sha);

const git = (args, { cwd, env, input, timeoutMs = 120_000 } = {}) => new Promise((resolve, reject) => {
  const child = execFile('git', args, { cwd, env: env ?? gitEnv(), timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' }, (error, stdout, stderr) => {
    if (error) return reject(Object.assign(new Error(`git ${args[0]} failed: ${String(stderr || error.message).slice(0, 300)}`), { cause: error }));
    resolve(stdout);
  });
  if (input !== undefined) child.stdin.end(input); else child.stdin.end();
});

export function createLentSource({ mirrorFor, fetchEnv = () => undefined, cloneUrl = repo => `https://github.com/${repo}.git` }) {
  // mirrorFor(repo, sha, {worker}) -> path of a git directory that holds the commit (it may fetch one). Owner-defined in the server.
  function freezeRepo({ repo, sha }) {
    if (!validRepo(repo)) throw new LentError('invalid_source', 'source repo must be OWNER/NAME');
    if (!validSha(sha)) throw new LentError('invalid_source', 'source sha must be a 40-character lowercase hex commit');
    return { kind: 'repo', repo, sha };
  }
  // `claim` carries what the caller read from the live claim: the pinned base, the patch text and the epoch.
  function freezeClaim({ repo, request_id, claim_id, epoch, base_sha, patch, mirror }) {
    if (!validRepo(repo) || !validSha(base_sha)) throw new LentError('invalid_source', 'claim source has no pinned repository base');
    const bytes = Buffer.from(patch ?? '', 'utf8');
    return { kind: 'claim', repo, request_id, claim_id, epoch, base_sha, patch_sha256: sha256(bytes), patch_bytes: bytes.length, patch, mirror };
  }
  const digestOf = frozen => frozen.kind === 'repo' ? `repo:${frozen.repo}@${frozen.sha}` : `claim:${frozen.request_id}:${frozen.claim_id}:${frozen.epoch}:${frozen.base_sha}:${frozen.patch_sha256}`;
  // What the database keeps: the frozen facts without the patch text (the patch lives in the run directory).
  const record = frozen => { const { patch, mirror, ...rest } = frozen; return rest; };

  // Clones from the mirror's objects (--shared: no copy), points origin at the real remote so a tool that fetches works,
  // checks out the commit detached, and for a claim applies the frozen patch and commits it on a throwaway branch.
  async function materialize(frozen, dest, { stillCurrent = () => true, worker } = {}) {
    if (!stillCurrent()) throw new LentError('source_changed', 'the claim changed before the run could start');
    const mirror = frozen.kind === 'claim' ? frozen.mirror : await mirrorFor(frozen.repo, frozen.sha, { worker });
    const base = frozen.kind === 'claim' ? frozen.base_sha : frozen.sha;
    try {
      fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
      await git(['clone', '--quiet', '--shared', '--no-checkout', mirror, dest]);
      await git(['remote', 'set-url', 'origin', cloneUrl(frozen.repo)], { cwd: dest });
      await git(['checkout', '--quiet', '--detach', base], { cwd: dest });
      let head = base;
      if (frozen.kind === 'claim' && frozen.patch_bytes > 0) {
        if (!stillCurrent()) throw new LentError('source_changed', 'the claim changed before the run could start');
        const patchFile = `${dest}.patch`;
        fs.writeFileSync(patchFile, frozen.patch, { mode: 0o600 });
        if (sha256(fs.readFileSync(patchFile)) !== frozen.patch_sha256) throw new LentError('source_changed', 'the frozen patch changed on disk');
        await git(['apply', '--index', '--whitespace=nowarn', '--binary', patchFile], { cwd: dest });
        await git(['checkout', '--quiet', '-b', `dalan-run-${frozen.claim_id.slice(0, 12).replace(/[^A-Za-z0-9_-]/g, '')}`], { cwd: dest });
        await git(['-c', 'user.name=dalan', '-c', 'user.email=dalan@localhost', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '--no-verify', '-m', 'claimed workspace'], { cwd: dest });
        head = (await git(['rev-parse', 'HEAD'], { cwd: dest })).trim();
      }
      const tree = (await git(['rev-parse', 'HEAD^{tree}'], { cwd: dest })).trim();
      return { repo: frozen.repo, base_sha: base, head_sha: head, tree_sha: tree, ...(frozen.kind === 'claim' ? { patch_sha256: frozen.patch_sha256 } : {}) };
    } catch (error) {
      fs.rmSync(dest, { recursive: true, force: true });
      if (error instanceof LentError) throw error;
      throw new LentError('source_unreachable', `cannot check out ${frozen.repo}: ${String(error.message).slice(0, 200)}`);
    }
  }
  return { freezeRepo, freezeClaim, digestOf, record, materialize };
}

// A mirror this module owns for repositories no worker mirrors: bare, with origin set, fetched by commit. `env` carries the
// bridge's credential helper. An existing mirror that already holds the commit is used without touching the network.
export function createMirrorProvider({ root, candidates = () => [], used = () => {}, env, cloneUrl = repo => `https://github.com/${repo}.git` }) {
  const has = async (dir, sha) => { try { await git(['-C', dir, 'cat-file', '-e', `${sha}^{commit}`], { env: env?.() }); return true; } catch { return false; } };
  // Serialize per mirror dir, not per dir@sha: two shas of a new repo must not both init the same dir,
  // and each queued caller still fetches its own sha before returning.
  const queues = new Map();
  const ensureOrigin = async (dir, repo) => {
    try { await git(['-C', dir, 'remote', 'get-url', 'origin'], { env: env?.() }); }
    catch { await git(['-C', dir, 'remote', 'add', 'origin', cloneUrl(repo)], { env: env?.() }); }
  };
  return async function mirrorFor(repo, sha, { worker } = {}) {
    for (const dir of candidates(repo, { worker })) if (fs.existsSync(dir) && await has(dir, sha)) { used(dir); return dir; }
    const [owner, name] = repo.split('/');
    const dir = path.join(root, owner, `${name}.git`);
    const run = async () => {
      if (!fs.existsSync(dir)) {
        // Init beside the target and rename, so a failure mid-init never leaves a broken mirror at dir.
        fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
        const tmp = fs.mkdtempSync(path.join(path.dirname(dir), `.${name}.git.tmp-`));
        try {
          await git(['init', '--quiet', '--bare', tmp]);
          await git(['-C', tmp, 'remote', 'add', 'origin', cloneUrl(repo)]);
          try { fs.renameSync(tmp, dir); }
          catch (error) { if (!fs.existsSync(dir)) throw error; fs.rmSync(tmp, { recursive: true, force: true }); }
        } catch (error) { fs.rmSync(tmp, { recursive: true, force: true }); throw error; }
      }
      await ensureOrigin(dir, repo); // repair a mirror an earlier failed init left without origin
      if (!await has(dir, sha)) await git(['-C', dir, 'fetch', '--quiet', '--no-tags', 'origin', sha], { env: env?.(), timeoutMs: 600_000 });
      if (!await has(dir, sha)) throw new LentError('source_unreachable', `commit ${sha.slice(0, 12)} is not available from ${repo}`);
      return dir;
    };
    const prior = queues.get(dir) ?? Promise.resolve();
    const task = prior.catch(() => {}).then(run);
    queues.set(dir, task);
    try { return await task; } finally { if (queues.get(dir) === task) queues.delete(dir); }
  };
}
