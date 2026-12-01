// A fetch owns a private object store. Publish complete objects before refs so
// reference clones and live worktrees never depend on disposable attempt files.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { gitEnv } from './git-env.mjs';

const file = fileURLToPath(import.meta.url);
const guardianFile = fileURLToPath(new URL('./mirror-fetch-lock.py', import.meta.url));
let lockFd;
const inheritedLock = () => lockFd === undefined ? [] : Array.from({ length: lockFd - 2 }, (_, i) => i + 3 === lockFd ? lockFd : 'ignore');
const retention = ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-c', 'gc.autoDetach=false'];
const corrupt = /unresolved deltas|unpack-objects failed|index-pack failed|missing (?:blob|tree|commit) object|did not send all necessary objects|bad object|is corrupt/i;

const WRITER_SETTLE_MS = 5000;
const ANCHOR_EXIT_GRACE_MS = 500;
const SUPERVISOR_GRACE_MS = WRITER_SETTLE_MS + ANCHOR_EXIT_GRACE_MS + 1000;
const MAX_ANCHOR_RECEIPT_BYTES = 64 * 1024;
const PYTHON_REQUIRED = 'Mirror fetch requires Python 3.8+ on Linux or macOS. Install Python 3 and put python3 on the bridge service PATH, then retry.';
const failures = {
  fetch_failed: 'mirror fetch failed',
  git_failed: 'mirror Git command failed',
  timeout: 'mirror fetch timed out',
  anchor_failed: 'mirror fetch anchor failed',
  anchor_receipt_too_large: 'fetch anchor receipt exceeded its size limit',
  writers_settling: 'fetch writers still settling; attempt retained',
  object_publication_failed: 'mirror object publication failed',
  authentication_failed: 'GitHub authentication failed',
  corrupt: 'mirror fetch found incomplete or corrupt objects',
};
const guardianFailures = new Set([
  'mirror fetch already in progress (kernel lock held)',
  'mirror fetch already in progress (writers still settling)',
  'mirror fetch ownership receipt missing or corrupt; private attempt left untouched',
]);
const authentication = /could not read (?:Username|Password)|authentication failed|terminal prompts disabled|repository not found|gh:\s*(?:not found|not installed)|not logged in|no oauth token|not authenticated/i;

class FetchFailure extends Error {
  constructor(reason, pin) {
    super(reason);
    this.reason = reason;
    this.pin = pin;
  }
}

function validateTimeout(timeoutMs) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2 ** 31 - 1 - SUPERVISOR_GRACE_MS) {
    throw new RangeError('timeoutMs must be a positive integer within the supported timer range');
  }
}

function supervisorDiagnostic(stderr, revisions) {
  let message = failures.fetch_failed;
  for (const line of String(stderr || '').split('\n')) {
    if (guardianFailures.has(line)) { message = line; continue; }
    if (line === PYTHON_REQUIRED) { message = PYTHON_REQUIRED; continue; }
    if (!line.startsWith('{')) continue;
    let record;
    try { record = JSON.parse(line); } catch { continue; }
    if (record?.repair === 'reinitialized') {
      console.error('mirror repair: re-initialised a mirror without HEAD or config');
    } else if (record?.repair === 'missing_refs' && Number.isSafeInteger(record.count) && record.count > 0) {
      console.error(`mirror repair: deleted ${record.count} missing-object refs`);
    } else if (record?.reason === 'pin_missing' && revisions?.includes(record.pin)) {
      message = `not our ref ${record.pin}`;
    } else if (typeof record?.reason === 'string' && Object.hasOwn(failures, record.reason)) {
      message = failures[record.reason];
    }
  }
  return message;
}

export function fetchMirror(mirror, url, env, timeoutMs = 900000, revisions = null, { refetch = false } = {}) {
  validateTimeout(timeoutMs);
  if(revisions!==null&&(!Array.isArray(revisions)||!revisions.length||revisions.some(sha=>typeof sha!=='string'||!/^[a-f0-9]{40}$/.test(sha)))) throw new Error('full pinned revisions required');
  // The caller may return while the guardian still holds the writer lock. Keep
  // that guardian alive to settle writes and prevent an unsafe cleanup on retry.
  const result = spawnSync(process.execPath, [file, '--fetch'], {
    input: JSON.stringify({ mirror, url, timeoutMs, revisions, refetch: refetch === true }),
    env: gitEnv(env), encoding: 'utf8', maxBuffer: 64 * 1024,
    stdio: ['pipe', 'ignore', 'pipe'], timeout: timeoutMs + SUPERVISOR_GRACE_MS, killSignal: 'SIGKILL',
  });
  const diagnostic = supervisorDiagnostic(result.stderr, revisions);
  if (result.error?.code === 'ETIMEDOUT') throw new Error(`git failed: ${failures.timeout}`);
  if (result.error || result.status !== 0) throw new Error(`git failed: ${diagnostic}`);
}

function git(args, input, timeoutMs) {
  const result = spawnSync('git', [...retention, ...args], {
    input, stdio: ['pipe', 'pipe', 'pipe', ...inheritedLock()], encoding: 'utf8',
    timeout: Math.min(30_000, timeoutMs), killSignal: 'SIGKILL', maxBuffer: 12 * 1024 * 1024,
  });
  if (result.error?.code === 'ETIMEDOUT') throw new FetchFailure('timeout');
  if (result.error || result.status !== 0) throw new FetchFailure('git_failed');
  return result.stdout;
}

async function fetch(args, timeoutMs, state, revisions) {
  const mirror = path.dirname(args[1]).slice(0, -'.fetch-lock'.length);
  const child = spawn('python3', [guardianFile, '--anchor', mirror, String(timeoutMs), String(lockFd), 'git', ...retention, ...args], {
    detached: true, stdio: ['pipe', 'pipe', 'ignore', ...inheritedLock()],
  });
  // Only Node holds this pipe open. EOF asks the anchor to stop its own group.
  child.stdin.on('error', () => {});
  let size = 0, oversized = false;
  const chunks = [];
  child.stdout.on('data', chunk => {
    if (oversized) return;
    size += chunk.length;
    if (size > MAX_ANCHOR_RECEIPT_BYTES) {
      oversized = true;
      chunks.length = 0;
      child.stdin.destroy();
      return;
    }
    chunks.push(chunk);
  });
  const closed = await new Promise(resolve => {
    const finish = value => { clearTimeout(timer); resolve(value); };
    const timer = setTimeout(() => finish(false), timeoutMs + ANCHOR_EXIT_GRACE_MS);
    child.once('error', () => finish(!child.pid));
    child.once('close', () => finish(true));
  });
  if (!closed) {
    state.settled = false;
    child.stdin.destroy();
    child.stdout.destroy();
    child.unref();
    throw new FetchFailure('writers_settling');
  }
  const barrier = spawnSync('python3', [guardianFile, '--settle', mirror], {
    timeout: WRITER_SETTLE_MS, killSignal: 'SIGKILL', stdio: 'ignore',
  });
  if (barrier.error || barrier.status !== 0) {
    state.settled = false;
    throw new FetchFailure('writers_settling');
  }
  if (oversized) throw new FetchFailure('anchor_receipt_too_large');
  let result;
  try { result = JSON.parse(Buffer.concat(chunks, size)); } catch { throw new FetchFailure('anchor_failed'); }
  if (typeof result?.timedOut !== 'boolean' || typeof result.stderr !== 'string') throw new FetchFailure('anchor_failed');
  if (result.timedOut) throw new FetchFailure('timeout');
  if (result.code === 0) return;
  if (!Number.isInteger(result.code)) throw new FetchFailure('anchor_failed');
  const missing = revisions?.find(sha => result.stderr.split(/\r?\n/).some(line =>
    line.endsWith(`not our ref ${sha}`) || line.endsWith(`couldn't find remote ref ${sha}`)));
  if (missing) throw new FetchFailure('pin_missing', missing);
  if (authentication.test(result.stderr)) throw new FetchFailure('authentication_failed');
  if (corrupt.test(result.stderr)) throw new FetchFailure('corrupt');
  throw new FetchFailure('fetch_failed');
}

function syncPath(file) {
  const fd = fs.openSync(file, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function publishObjects(source, target, remaining) {
  for (const dir of fs.readdirSync(source)) {
    if (dir !== 'pack' && !/^[a-f0-9]{2}$/.test(dir)) continue;
    const targetDir = path.join(target, dir);
    fs.mkdirSync(targetDir, { recursive: true });
    for (const name of fs.readdirSync(path.join(source, dir))) {
      if (dir === 'pack' && !/^pack-[a-f0-9]+\.(pack|idx|rev)$/.test(name)) continue;
      if (dir !== 'pack' && !/^[a-f0-9]{38}$/.test(name)) continue;
      remaining();
      const targetFile = path.join(targetDir, name);
      try { fs.linkSync(path.join(source, dir, name), targetFile); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      syncPath(targetFile);
    }
    syncPath(targetDir);
  }
  syncPath(target);
  syncPath(path.dirname(target));
  syncPath(path.dirname(path.dirname(target)));
}

// Returns the listing of the refs that remain, in `for-each-ref` format.
function removeMissingRefs(mirror, refs, runGit) {
  const entries = refs.split('\n').filter(Boolean).map(line => {
    const match = /^([a-f0-9]{40}) (refs\/[^\t\n]+)\t([^\t\n]*)$/.exec(line);
    if (!match) throw new Error('invalid mirror ref listing');
    return { oid: match[1], ref: match[2], symbolic: Boolean(match[3]), line: match[1] + ' ' + match[2] };
  });
  if (!entries.length) return '';
  const result = runGit(['-C', mirror, 'cat-file', '--batch-check=%(objectname) %(objecttype)'],
    entries.map(entry => entry.oid).join('\n') + '\n').trimEnd().split('\n');
  if (result.length !== entries.length) throw new Error('incomplete mirror object check');
  const missing = new Set();
  const healthy = [];
  entries.forEach((entry, index) => {
    if (result[index] === entry.oid + ' missing') { if (!entry.symbolic) missing.add(entry.ref); }
    else if (new RegExp('^' + entry.oid + ' (commit|tree|blob|tag)$').test(result[index])) healthy.push(entry.line);
    else throw new Error('unexpected mirror object check result');
  });
  if (missing.size) {
    const commands = ['start'];
    for (const entry of entries) if (missing.has(entry.ref)) commands.push(`delete ${entry.ref} ${entry.oid}`);
    commands.push('prepare', 'commit', '');
    runGit(['-C', mirror, 'update-ref', '--stdin'], commands.join('\n'));
    console.error(JSON.stringify({ repair: 'missing_refs', count: missing.size }));
  }
  return healthy.length ? healthy.join('\n') + '\n' : '';
}

async function prepare({ mirror, url, timeoutMs, revisions = null, refetch = false }) {
  if(revisions!==null&&(!Array.isArray(revisions)||!revisions.length||revisions.some(sha=>typeof sha!=='string'||!/^[a-f0-9]{40}$/.test(sha)))) throw new Error('full pinned revisions required');
  validateTimeout(timeoutMs);
  const deadline = performance.now() + timeoutMs;
  const remaining = () => {
    const ms = Math.floor(deadline - performance.now());
    if (ms <= 0) throw new FetchFailure('timeout');
    return ms;
  };
  const runGit = (args, input) => git(args, input, remaining());
  const lock = mirror + '.fetch-lock';
  fs.mkdirSync(lock, { mode: 0o700 });
  const state = { settled: true };
  try {
    fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, guardian: process.ppid, mirror }), { mode: 0o600 });
    // A mirror directory that lost HEAD or config is not a repository to git, but its objects and refs are intact.
    // `git init --bare` on an existing directory only adds what is missing, so it repairs the mirror in place.
    if (!fs.existsSync(mirror) || !fs.existsSync(path.join(mirror, 'HEAD')) || !fs.existsSync(path.join(mirror, 'config'))) {
      const repairing = fs.existsSync(mirror);
      runGit(['init', '--bare', mirror]);
      if (repairing) console.error(JSON.stringify({ repair: 'reinitialized' }));
    }
    if (runGit(['-C', mirror, 'remote']).trim().split('\n').includes('origin')) runGit(['-C', mirror, 'remote', 'remove', 'origin']);
    for (const [key, value] of [['gc.auto', '0'], ['maintenance.auto', 'false'], ['gc.autoDetach', 'false']]) runGit(['-C', mirror, 'config', '--local', key, value]);
    const stage = path.join(lock, 'repo.git');
    runGit(['init', '--bare', stage]);
    // Carry bridge-owned settings (notably fetch.unpackLimit) into the attempt.
    // Local retention settings also protect consumers between bridge invocations.
    fs.copyFileSync(path.join(mirror, 'config'), path.join(stage, 'config'));
    fs.writeFileSync(path.join(stage, 'objects/info/alternates'), path.join(mirror, 'objects') + '\n');
    // A ref whose object is missing makes every fetch fail connectivity checks with "bad object".
    // Delete only those refs, in the mirror itself and under the fetch lock: Git also advertises refs
    // from the alternate object store, not only the stage's packed-refs. The fetch below restores
    // whatever the caller needs.
    const refs = removeMissingRefs(mirror, runGit(['-C', mirror, 'for-each-ref', '--format=%(objectname) %(refname)%09%(symref)']), runGit);
    fs.writeFileSync(path.join(stage, 'packed-refs'), '# pack-refs with: sorted\n' + refs);
    // A job names immutable commits, not every branch/tag/PR in the repository.
    // Keep prior refs seeded above; only the requested pins may change here.
    const selection=revisions===null?['--prune',url,'+refs/heads/*:refs/heads/*','+refs/tags/*:refs/tags/*','+refs/pull/*/head:refs/pull/*/head']:['--no-tags',url,...[...new Set(revisions)].map(sha=>`+${sha}:refs/dot-bridge/pins/${sha}`)];
    // refetch: the caller proved the mirror lacks objects under a pin; ignore what it claims to have.
    const args = ['-C', stage, 'fetch', '--no-auto-maintenance', ...(refetch === true ? ['--refetch'] : []), ...selection];
    try { await fetch(args, remaining(), state, revisions); }
    catch (error) {
      if (!state.settled || refetch === true || error.reason !== 'corrupt') throw error;
      await fetch([...args.slice(0, 3), '--refetch', ...args.slice(3)], remaining(), state, revisions);
    }
    try { publishObjects(path.join(stage, 'objects'), path.join(mirror, 'objects'), remaining); }
    catch (error) {
      if (error instanceof FetchFailure) throw error;
      throw new FetchFailure('object_publication_failed');
    }
    const after = runGit(['-C', stage, 'for-each-ref', '--format=%(objectname) %(refname)']);
    const old = new Map(refs.split('\n').filter(Boolean).map(line => { const [sha, ref] = line.split(' '); return [ref, sha]; }));
    const commands = ['start'];
    for (const line of after.split('\n').filter(Boolean)) {
      const [sha, ref] = line.split(' ');
      commands.push(`update ${ref} ${sha} ${old.get(ref) || '0'.repeat(40)}`); old.delete(ref);
    }
    for (const [ref, sha] of old) commands.push(`delete ${ref} ${sha}`);
    commands.push('prepare', 'commit', '');
    runGit(['-C', mirror, 'update-ref', '--stdin'], commands.join('\n'));
  } finally {
    if (state.settled) fs.rmSync(lock, { recursive: true, force: true });
  }
}

if (process.argv[1] === file && process.argv[2] === '--fetch') {
  const check = spawnSync('python3', [guardianFile, '--check'], { timeout: 5000, killSignal: 'SIGKILL', stdio: 'ignore' });
  if (check.error || check.status !== 0) {
    console.error(PYTHON_REQUIRED);
    process.exit(1);
  }
  const result = spawnSync('python3', [guardianFile, process.execPath, file], {
    input: fs.readFileSync(0), stdio: ['pipe', 'inherit', 'inherit'],
  });
  if (result.error) console.error(JSON.stringify({ reason: 'fetch_failed' }));
  process.exitCode = result.status ?? 1;
}
if (process.argv[1] === file && process.argv[2] === '--owned-fetch') {
  lockFd = Number(process.argv[3]);
  try { await prepare(JSON.parse(fs.readFileSync(0, 'utf8'))); }
  catch (error) {
    console.error(JSON.stringify(error instanceof FetchFailure
      ? { reason: error.reason, pin: error.pin }
      : { reason: 'fetch_failed' }));
    process.exitCode = 1;
  }
}
