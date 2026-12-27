// Dalan keeps its own folder at a bounded size: one odd job folder must not stop the clean-up of all repository copies, and a copy is
// packed again after many fetches. Real git, a throwaway home, injected free space.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { directoryChanges, every, until } from '../src/test-support/until.mjs';

const scratch = path.join(os.homedir(), '.tmp'); fs.mkdirSync(scratch, { recursive: true });
const home = fs.mkdtempSync(path.join(scratch, 'dalan-size-bound-')), root = path.join(home, 'work');
process.env.HOME = home; process.env.DALAN_WORKSPACE_ROOT = root;
const DAY = 86400000, GIB = 2 ** 30;
const git = (dir, ...args) => { const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' }); assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`); return r.stdout.trim(); };
const repos = {};
for (const [name, envName] of [['one', 'ONE'], ['two', 'TWO']]) {
  const dir = path.join(home, name); fs.mkdirSync(dir); git(dir, 'init', '-q'); git(dir, 'config', 'user.email', 't@example.com'); git(dir, 'config', 'user.name', 'T');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n'); git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'base');
  repos[name] = { dir, full: `example-owner/${name}`, base: git(dir, 'rev-parse', 'HEAD') };
  process.env[`DALAN_GITHUB_REPO_URL_EXAMPLE_HOWNER_S${envName}`] = dir;
}
const { Store } = await import('../src/store.mjs'), { Workspace } = await import('../src/workspace.mjs'), { mirrorPath } = await import('../src/projects.mjs');
const { parseWorkers } = await import('../src/workers.mjs'), { damagedFolderLines } = await import('../src/status-summary.mjs');
const store = new Store(path.join(home, 'bridge.db'), { workers: parseWorkers({ workers: { dot: { capabilities: [] } }, default_execution: 'host' }, { builtin: true }) });
const ws = new Workspace(store, true, { freeBytes: async () => 500 * GIB });
test.after(() => { store.db.close(); fs.rmSync(home, { recursive: true, force: true }); });

const mirrorOf = name => mirrorPath(repos[name].full, { worker: 'dot' }), folderOf = id => path.join(root, 'worktrees', id);
const row = id => store.db.prepare('SELECT 1 FROM workspaces WHERE request_id=?').get(id);
const ago = (file, days) => { const t = new Date(Date.now() - days * DAY); fs.utimesSync(file, t, t); };
// Who ended the job, as the live server records it ('system' is Dalan itself).
const endedBy = (id, actor) => store.db.prepare("INSERT INTO lifecycle_events(request_id,claim_id,epoch,type,at,actor,source,reason,worker) VALUES(?,NULL,NULL,'completed',?,?,'live','fixture','dot')").run(id, new Date().toISOString(), actor);
let made = 0;
function job(name, { finished = true, by = 'worker:subject' } = {}) {
  const id = `req_size_${++made}`, payload = { schema_version: 1, request_id: id, brief: 'size', inputs: [{ github_repo: repos[name].full, base_sha: repos[name].base }], expected_output: 'patch', execution_scope: 'implementation' };
  store.submit(payload, 'thread', 'env', 'owner', false, null, 'normal', null, payload, null, 'dot');
  const claim = store.claim(id, 'dot', 'subject', 99, null, 'dot').claim_id; ws.ensure(id, claim, 'subject', false, 'dot');
  if (finished) {
    store.db.prepare("UPDATE assignments SET status='finished' WHERE request_id=?").run(id);
    store.db.prepare("INSERT INTO reports(request_id,claim_id,outcome,summary,result,receipt_id,created_at) VALUES(?,?,'completed','s','r',?,?)").run(id, claim, `report_${id}`, new Date(Date.now() - DAY).toISOString());
    if (by) endedBy(id, by);
  }
  return id;
}
const sweep = async () => { const log = [], summary = await ws.sweepExpired(entry => log.push(entry)); return { log, summary }; };
// A copy that nobody used for 8 days.
async function idleCopy() { job('two'); await sweep(); ago(path.join(mirrorOf('two'), 'dot-last-used'), 8); }

test('a finished job whose folder lost its .git goes, and the unused repository copies go too', async () => {
  await idleCopy();
  const id = job('one'); fs.rmSync(path.join(folderOf(id), '.git'));
  const { log, summary } = await sweep();
  assert.equal(fs.existsSync(folderOf(id)), false); assert.equal(row(id), undefined);
  assert.equal(fs.existsSync(mirrorOf('two')), false); assert.equal(summary.mirrors_removed, 1); assert.deepEqual(log, []);
});

test('what Dalan itself ended stays without its .git, and stops nothing else', async () => {
  await idleCopy();
  // The event goes after 90 days. Without it nobody knows who ended the job, so the folder stays then too.
  const kept = [job('one', { by: 'system' }), job('one', { by: null })]; for (const id of kept) fs.rmSync(path.join(folderOf(id), '.git'));
  await sweep(); await sweep();
  for (const id of kept) assert.ok(fs.existsSync(folderOf(id)) && row(id));
  assert.equal(fs.existsSync(mirrorOf('two')), false);
  for (const id of kept) { store.db.prepare('DELETE FROM workspaces WHERE request_id=?').run(id); fs.rmSync(folderOf(id), { recursive: true }); }
});

test('a record that points to a folder which is not there stops nothing', async () => {
  await idleCopy();
  const id = job('one'); store.db.prepare('UPDATE workspaces SET path=? WHERE request_id=?').run(path.join(root, 'elsewhere', id), id);
  const { log } = await sweep();
  assert.deepEqual(log, []); assert.ok(row(id)); assert.equal(fs.existsSync(mirrorOf('two')), false);
  store.db.prepare('UPDATE workspaces SET path=? WHERE request_id=?').run(folderOf(id), id); await sweep();
  assert.equal(row(id), undefined);
});

test('a copy that cannot be removed is named, and holds the rest back for one more sweep only', async t => {
  await idleCopy();
  const id = job('one'), copy = mirrorOf('two'), name = `${['dot', repos.two.full].join('/')}.git`, rename = fs.renameSync; fs.rmSync(path.join(folderOf(id), '.git'));
  fs.renameSync = function (from, ...rest) { if (from === copy) throw Object.assign(new Error('injected'), { code: 'EACCES' }); return rename.call(this, from, ...rest); };
  t.after(() => { fs.renameSync = rename; });
  const started = new Workspace(store, true, { freeBytes: async () => 500 * GIB }), log = [], next = () => started.sweepExpired(entry => log.push(entry));
  assert.equal((await next()).workspaces_removed, 0); assert.deepEqual(started.stuckCopies, [name]); assert.match(log[0].reason, /could not be removed: injected/);
  assert.equal(damagedFolderLines({ stuck_repository_copies: started.stuckCopies })[0], `Dalan cannot read or remove 1 repository copy: ${name}. Its log says why; everything else is cleaned as usual.`);
  assert.equal((await next()).workspaces_removed, 0); assert.equal((await next()).workspaces_removed, 1, 'the third sweep goes on although the copy is still stuck'); assert.equal(row(id), undefined);
  fs.renameSync = rename; await next(); assert.deepEqual([started.stuckCopies, fs.existsSync(copy)], [[], false]);
});

test('low disk does not remove the private folder of a running fetch', async () => {
  job('two'); await sweep();
  const fetching = path.join(`${mirrorOf('one')}.fetch-lock`, 'repo.git'); fs.mkdirSync(fetching, { recursive: true }); fs.writeFileSync(path.join(fetching, 'HEAD'), 'ref: refs/heads/main\n');
  const low = new Workspace(store, true, { freeBytes: async () => 0 });
  await low.sweepExpired(() => {});
  assert.ok(fs.existsSync(fetching)); assert.equal(fs.existsSync(mirrorOf('two')), false, 'an unused copy goes at once when the disk is low');
  fs.rmSync(path.dirname(fetching), { recursive: true });
});

test('what a cut-off download left goes after a day, and then the copy too; one that still runs or is not ours stays', async () => {
  job('two'); await sweep();
  const copy = mirrorOf('two'), left = `${copy}.fetch-lock`, owner = `${copy}.fetch-owner.json`, receipt = fs.readFileSync(owner), old = () => { ago(path.join(copy, 'dot-last-used'), 8); ago(left, 2); };
  fs.mkdirSync(path.join(left, 'repo.git'), { recursive: true }); fs.writeFileSync(owner, 'odd'); old();
  let { log } = await sweep();
  assert.match(log[0].reason, /cut off could not be removed: .*receipt missing or corrupt/); assert.ok(fs.existsSync(left) && fs.existsSync(copy));
  fs.writeFileSync(owner, receipt);
  // A fetch that runs holds this lock.
  const holder = spawn('python3', ['-c', "import fcntl,sys\nf=open(sys.argv[1],'r+')\nfcntl.flock(f,fcntl.LOCK_EX)\nprint('held',flush=True)\nsys.stdin.read()", `${copy}.fetch-mutex`], { stdio: ['pipe', 'pipe', 'inherit'] });
  const ended = new Promise(resolve => holder.once('close', resolve)); await new Promise(resolve => holder.stdout.once('data', resolve));
  ({ log } = await sweep()); assert.match(log[0].reason, /already in progress/); assert.ok(fs.existsSync(left));
  holder.stdin.end(); await ended;
  ago(left, 0.5); ({ log } = await sweep()); assert.deepEqual(log, []); assert.ok(fs.existsSync(left), 'younger than a day');
  old(); ({ log } = await sweep());
  assert.deepEqual([log, fs.existsSync(left), fs.existsSync(copy)], [[], false, false]);
});

test('a pack run that is stopped for a restart ends with everything it started', async () => {
  const live = job('one', { finished: false }), copy = mirrorOf('one'), bin = path.join(home, 'bin'), pid = path.join(home, 'pack-child'); fs.mkdirSync(bin);
  // In place of git repack: a command that starts another one and waits for it.
  fs.writeFileSync(path.join(bin, 'nice'), `#!/bin/sh\nsleep 60 &\necho $! > ${pid}\nwait\n`, { mode: 0o755 });
  for (let i = 0; i < 21; i++) fs.writeFileSync(path.join(copy, 'objects/pack', `pack-fixture-${i}.pack`), '');
  const PATH = process.env.PATH; process.env.PATH = `${bin}:${PATH}`;
  try {
    const run = ws.packMirrors(1); await until(() => fs.existsSync(pid) && fs.readFileSync(pid, 'utf8').trim(), directoryChanges(home), { timeoutMs: 20_000, label: 'the started command' });
    ws.stopChecksForRestart(); assert.equal(await run, 0);
    const child = fs.readFileSync(pid, 'utf8').trim(), state = () => spawnSync('ps', ['-o', 'stat=', '-p', child], { encoding: 'utf8' }).stdout.trim();
    await until(() => !state() || state().startsWith('Z'), every(50), { timeoutMs: 10_000, label: 'the end of the started command' });
  } finally { process.env.PATH = PATH; ws.restartCalledOff(); for (let i = 0; i < 21; i++) fs.rmSync(path.join(copy, 'objects/pack', `pack-fixture-${i}.pack`)); }
  store.db.prepare("UPDATE assignments SET status='finished' WHERE request_id=?").run(live);
});

test('a folder whose .git cannot be read keeps its own copy only, and the status names it', async () => {
  await idleCopy();
  const id = job('one'), pointer = path.join(folderOf(id), '.git'), before = fs.readFileSync(pointer);
  fs.writeFileSync(pointer, 'odd\n'); ago(path.join(mirrorOf('one'), 'dot-last-used'), 8);
  const { log } = await sweep();
  assert.ok(fs.existsSync(mirrorOf('one')) && row(id)); assert.equal(fs.existsSync(mirrorOf('two')), false, 'one odd folder stops no other clean-up');
  assert.deepEqual([ws.damagedJobFolders, log], [[id], []]);
  assert.equal(damagedFolderLines({ damaged_job_folders: [id] })[0], `The folder of 1 finished job is damaged and still on disk: ${id}. The results are stored; everything else is cleaned as usual.`);
  fs.writeFileSync(pointer, before); await sweep();
  assert.equal(row(id), undefined); assert.deepEqual(ws.damagedJobFolders, []);
});

test('the first clean-up after a start removes unused copies only', async () => {
  await idleCopy();
  const id = job('one'); fs.rmSync(path.join(folderOf(id), '.git'));
  const started = new Workspace(store, true, { freeBytes: async () => 500 * GIB }), first = await started.sweepExpired(() => {});
  assert.deepEqual([first.mirrors_removed, first.mirrors_packed, first.workspaces_removed], [1, 0, 0]);
  assert.ok(row(id)); assert.deepEqual(started.damagedJobFolders, [id]);
  assert.equal((await started.sweepExpired(() => {})).workspaces_removed, 1);
});

test('a copy without a last-use mark counts from its last change', async () => {
  job('two'); await sweep();
  const copy = mirrorOf('two'); fs.rmSync(path.join(copy, 'dot-last-used'));
  for (const dir of ['objects/pack', 'objects', '.']) ago(path.join(copy, dir), 9);
  await sweep();
  assert.equal(fs.existsSync(copy), false);
  job('two'); await sweep(); fs.rmSync(path.join(copy, 'dot-last-used')); await sweep();
  assert.ok(fs.existsSync(path.join(copy, 'dot-last-used')), 'a copy that changed lately stays and gets its mark');
});

test('a check that never got an answer holds the folder for a week, an open one for as long as it is open', async () => {
  const id = job('one');
  store.db.exec('PRAGMA foreign_keys=OFF');
  store.db.prepare(`INSERT INTO delegated_result_obligations(report_id,request_id,kind,state,operation_id,receipt,created_at,updated_at)
    VALUES(?,?,'verification','unresolved',?,NULL,?,?)`).run(`report_${id}`, id, `report_${id}:verification`, new Date(0).toISOString(), new Date(Date.now() - 6 * DAY).toISOString());
  const set = (state, days) => store.db.prepare('UPDATE delegated_result_obligations SET state=?,updated_at=? WHERE request_id=?').run(state, new Date(Date.now() - days * DAY).toISOString(), id);
  await sweep(); assert.ok(row(id), 'six days: still held');
  set('open', 30); await sweep(); assert.ok(row(id), 'open: held');
  set('unresolved', 8); await sweep(); assert.equal(row(id), undefined); assert.equal(fs.existsSync(folderOf(id)), false);
  store.db.exec('PRAGMA foreign_keys=ON');
});

test('a copy with many packs becomes one pack; no object is lost and a running job reads on', async () => {
  const live = job('one', { finished: false }), copy = mirrorOf('one'), packs = () => fs.readdirSync(path.join(copy, 'objects/pack')).filter(name => name.endsWith('.pack')).length;
  for (let i = 0; i < 22; i++) {
    fs.writeFileSync(path.join(repos.one.dir, 'a.txt'), `${i}\n`); git(repos.one.dir, 'commit', '-qam', `c${i}`);
    git(copy, '-c', 'fetch.unpackLimit=1', '-c', 'gc.auto=0', 'fetch', '-q', '--no-tags', repos.one.dir, `+HEAD:refs/pins/${i}`);
  }
  // An object that no branch names: a job may still use it.
  const loose = spawnSync('git', ['-C', copy, 'hash-object', '-w', '--stdin'], { input: 'nobody names me', encoding: 'utf8' }).stdout.trim();
  const stopped = path.join(copy, 'objects/pack/tmp_pack_old'); fs.writeFileSync(stopped, 'half'); ago(stopped, 2);
  const objects = () => git(copy, 'cat-file', '--batch-all-objects', '--batch-check'), before = objects();
  assert.ok(packs() > 20);
  const real = ws.freeBytes; ws.freeBytes = async () => 31 * GIB; process.env.DALAN_MIN_FREE_BYTES = String(31 * GIB);
  assert.equal((await sweep()).summary.mirrors_packed, 0, 'without room for the new pack nothing is written');
  ws.freeBytes = real;
  const { summary, log } = await sweep();
  assert.deepEqual([summary.mirrors_packed, packs(), log], [1, 1, []]);
  assert.equal(objects(), before); assert.equal(git(copy, 'cat-file', '-p', loose), 'nobody names me');
  assert.equal(fs.existsSync(stopped), false); assert.equal(git(folderOf(live), 'status', '--porcelain'), '');
  assert.equal((await sweep()).summary.mirrors_packed, 0, 'a packed copy is left alone');
});
