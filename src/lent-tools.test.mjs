// The command handler and the run verbs, through the registry's real list_tools and call_tool_* envelopes, with real systemd
// units for the runs (skipped with a named reason where no user systemd manager exists).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { Store, HANDOFF_START_MS } from './store.mjs';
import { createToolRegistry, registryMcpErrorResult, RegistryError } from './tool-registry.mjs';
import { CAPS, createLentRuns, createSystemd, TERMINAL } from './lent-run.mjs';
import { createLentEnvironments, maskBuffer } from './lent-env.mjs';
import { createLentSource } from './lent-source.mjs';
import { createLentTools, cutWindow, readChunk, FOLLOW } from './lent-tools.mjs';
import { gitEnv } from './git-env.mjs';
import { fixtureEdit } from './test-support/witnessed-db.mjs';

const suffix = `u${process.pid}-${randomUUID().slice(0, 8)}`;
const systemd = createSystemd({ unitSuffix: suffix });
const skip = await systemd.available() ? false : 'no user systemd manager (systemctl --user and /usr/bin/systemd-run are needed)';
const node = process.execPath;
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env: gitEnv(), encoding: 'utf8' }).trim();

function fixture() {
  const root = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'lent-tools-'));
  // A mirror holding two commits, for the checkout cases.
  const work = path.join(root, 'work'), mirror = path.join(root, 'mirror.git');
  fs.mkdirSync(work); git(work, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(work, 'f.txt'), 'base\n'); git(work, 'add', '.');
  const commit = m => { git(work, '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '-q', '-am', m); return git(work, 'rev-parse', 'HEAD'); };
  const base = commit('base');
  git(root, 'clone', '-q', '--bare', work, mirror);
  const store = new Store(':memory:');
  const jobs = new Map();
  store.mayAct = (worker, id) => jobs.has(id) && jobs.get(id).worker === worker;
  store.get = id => { const j = jobs.get(id); if (!j) throw new Error('assignment not found'); return j.row; };
  const environments = createLentEnvironments({ file: path.join(root, 'lent-exec.json') });
  fs.writeFileSync(path.join(root, 'lent-exec.json'), JSON.stringify({ resources: ['pco-hosts'], environments: { live: { variables: { LIVE: '1' } } } }));
  const source = createLentSource({ mirrorFor: async () => mirror });
  const lent = createLentRuns({ store, root: path.join(root, 'runs'), environments, source, systemd, reconcileMs: 200 });
  const claimSource = () => ({ repo: 'o/suite', request_id: 'req_00000001', claim_id: 'claim_00000001', epoch: 1, base_sha: base, mirror,
    patch: `diff --git a/f.txt b/f.txt\n--- a/f.txt\n+++ b/f.txt\n@@ -1 +1 @@\n-base\n+patched\n` });
  const tools = createLentTools({ store, lent, environments, source, claimSource });
  const registry = createToolRegistry({ store, handlers: tools.handlers });
  const lease = (id, worker, deadline = new Date(Date.now() + 3_600_000).toISOString()) => {
    store.db.pragma?.('foreign_keys = OFF'); try { store.db.exec('PRAGMA foreign_keys = OFF'); } catch {}
    fixtureEdit(store.db, () => store.db.prepare("INSERT OR REPLACE INTO claims(request_id,claimant,claim_id,claimed_at,worker,lease_ms,lease_deadline_at,last_claim_activity_at) VALUES (?,?,?,?,?,?,?,?)")
      .run(id, 't', 'claim_00000001', new Date().toISOString(), worker, 3_600_000, deadline, new Date().toISOString()));
  };
  const job = (id, worker = 'dot') => { lease(id, worker); jobs.set(id, { worker, row: { status: 'claimed', cancelled_at: null, claim: { claim_id: 'claim_00000001', epoch: 1, worker, subject: 's' } } }); };
  job('req_00000001');
  const hashOf = (worker, tool) => registry.listTools(worker).tools.find(t => t.name === tool)?.schema_hash;
  let n = 0;
  const call = (worker, tool, args, cls) => registry.callTool({ worker, tool, class: cls ?? registry.listTools(worker).tools.find(t => t.name === tool).class, args, schema_hash: hashOf(worker, tool), ...((cls ?? 'x') === 'write' || registry.listTools(worker).tools.find(t => t.name === tool)?.class === 'write' ? { idempotency_key: `k-${n++}-${randomUUID()}` } : {}) }).then(r => r.result);
  const cleanup = () => { for (const verb of ['stop', 'reset-failed']) spawnSync('systemctl', ['--user', verb, `dalan-run-${suffix}-*`], { stdio: 'ignore' }); fs.rmSync(root, { recursive: true, force: true }); };
  const attach = async (spec, worker = 'dot', requestId = 'req_00000001') => { const prepared = await tools.prepareAttach(registry, [spec], { requestId, worker }); return tools.commitAttach(registry, prepared, { requestId, worker }); };
  return { root, base, mirror, store, registry, lent, tools, jobs, job, lease, call, attach, cleanup };
}
const spec = (over = {}) => ({
  name: 'show_args', description: 'Prints its arguments as JSON and writes a result file.', class: 'write',
  inputSchema: { type: 'object', properties: { text: { type: 'string', maxLength: 200 }, sha: { type: 'string', pattern: '^[a-f0-9]{40}$' }, mode: { type: 'string', enum: ['claim', 'sha'] } }, required: ['text'], additionalProperties: false },
  handler: { kind: 'command', environment: 'live', argv: [node, '-e', 'console.log(JSON.stringify(process.argv.slice(1)));require("fs").writeFileSync(process.env.DALAN_RUN_OUT+"/result.json",JSON.stringify({ok:true,LIVE:process.env.LIVE}))', { param: 'text' }, { out: true }], wall_ms: 60000 },
  ...over,
});
const finished = async (f, worker, run_id) => {
  for (let i = 0; i < 200; i++) { const r = await f.call(worker, 'run_follow', { run_id, wait_ms: 1000 }); if (TERMINAL.has(r.state)) return r; }
  assert.fail('run did not end');
};

test('cutWindow: line boundary, character boundary, never empty, offset inside a character', () => {
  const lines = Buffer.from('aaa\nbbb\nccc');
  assert.equal(cutWindow(lines.subarray(0, 9), 9, false).bytes.toString(), 'aaa\nbbb\n');
  assert.equal(cutWindow(lines, 99, true).bytes.toString(), 'aaa\nbbb\nccc', 'at the end of the file a last partial line is returned whole');
  const long = Buffer.from('é'.repeat(20)); // 2 bytes each, no newline
  const cut = cutWindow(long.subarray(0, 11), 11, false).bytes;
  assert.equal(cut.length, 10); assert.equal(cut.toString(), 'é'.repeat(5));
  assert.ok(cutWindow(Buffer.from('x'.repeat(50)), 7, false).bytes.length >= 1);
  const inside = cutWindow(Buffer.from('é'.repeat(3)).subarray(1), 9, true);
  assert.equal(inside.skip, 1); assert.equal(inside.bytes.toString(), 'éé');
});

test('readChunk: a single line longer than a chunk is split and every call advances; control characters shrink to fit the reply cap', () => {
  const dir = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'lent-chunk-'));
  try {
    const file = path.join(dir, 'out.log');
    fs.writeFileSync(file, 'x'.repeat(40000));
    let offset = 0, steps = 0, total = '';
    for (; offset < 40000; steps++) {
      const got = readChunk(file, offset, [], text => ({ chunk: text }));
      assert.ok(got.next > offset, 'next_offset advances');
      total += got.text; offset = got.next;
    }
    assert.equal(total.length, 40000); assert.ok(steps >= 3);
    fs.writeFileSync(file, '\u0001'.repeat(16384));
    const dense = readChunk(file, 0, [], text => ({ chunk: text }));
    assert.ok(Buffer.byteLength(JSON.stringify({ chunk: dense.text })) <= FOLLOW.replyBytes, 'escaped control characters stay under the cap');
    assert.ok(dense.next > 0);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a command tool starts a run through call_tool_write and the worker follows it to the end', { skip }, async () => {
  const f = fixture();
  try {
    await f.attach(spec());
    const names = f.registry.listTools('dot').tools.map(t => t.name).sort();
    assert.deepEqual(names, ['run_cancel', 'run_files', 'run_follow', 'show_args']);
    const started = await f.call('dot', 'show_args', { text: 'a b; --flag "q" $(x)' }, 'write');
    assert.match(started.run_id, /^[a-f0-9]{16}$/); assert.equal(started.state, 'queued', 'the start reply is the durable queued acknowledgment, not proof the command began');
    const end = await finished(f, 'dot', started.run_id);
    assert.equal(end.state, 'succeeded'); assert.equal(end.exit.code, 0);
    const out = await f.call('dot', 'run_follow', { run_id: started.run_id, offset: 0 });
    const argv = JSON.parse(out.chunk.trim().split('\n')[0]);
    assert.equal(argv[0], 'a b; --flag "q" $(x)', 'a parameter reaches the command as one argv item, unchanged');
    assert.match(argv[1], /out$/);
    const listed = await f.call('dot', 'run_files', { run_id: started.run_id });
    assert.deepEqual(listed.files.map(x => x.path), ['result.json']);
    assert.match(listed.files[0].sha256, /^[a-f0-9]{64}$/);
    const grep = await f.call('dot', 'run_files', { run_id: started.run_id, path: 'result.json', grep: 'LIVE' });
    assert.equal(grep.matches.length, 1); assert.match(grep.matches[0].text, /"LIVE":"1"/, 'the owner environment reached the command');
    assert.equal((await f.call('dot', 'run_follow', {})).runs[0].run_id, started.run_id, 'no run_id lists the worker\'s runs');
  } finally { f.cleanup(); }
});

test('the same idempotency key replays; a worker cannot see or cancel another worker\'s run; a path cannot leave out/', { skip }, async () => {
  const f = fixture();
  try {
    await f.attach(spec());
    const h = f.registry.listTools('dot').tools.find(t => t.name === 'show_args').schema_hash;
    const once = await f.registry.callTool({ worker: 'dot', tool: 'show_args', class: 'write', args: { text: 'x' }, schema_hash: h, idempotency_key: 'same-key' });
    const twice = await f.registry.callTool({ worker: 'dot', tool: 'show_args', class: 'write', args: { text: 'x' }, schema_hash: h, idempotency_key: 'same-key' });
    assert.equal(twice.replayed, true); assert.equal(twice.result.run_id, once.result.run_id);
    await finished(f, 'dot', once.result.run_id);
    // Another worker holds the verbs but not the run.
    for (const verb of ['run_follow', 'run_files', 'run_cancel']) f.registry.grant(verb, 'muse');
    const foreign = async (tool, args, cls) => { try { await f.call('muse', tool, args, cls); } catch (error) { return error; } assert.fail('expected a refusal'); };
    const unknown = await foreign('run_follow', { run_id: '0'.repeat(16) });
    const theirs = await foreign('run_follow', { run_id: once.result.run_id });
    assert.equal(theirs.code, 'run_not_found'); assert.equal(theirs.message, unknown.message, 'a foreign id and an unknown id are the same refusal');
    assert.equal((await foreign('run_cancel', { run_id: once.result.run_id }, 'write')).code, 'run_not_found');
    for (const bad of ['../exit.json', '/etc/passwd', 'a/../../exit.json']) {
      await assert.rejects(f.call('dot', 'run_files', { run_id: once.result.run_id, path: bad }), error => error instanceof RegistryError && error.code === 'invalid_path');
    }
    fs.symlinkSync('/etc/hostname', path.join(f.lent.row(once.result.run_id).dir, 'out', 'link.txt'));
    await assert.rejects(f.call('dot', 'run_files', { run_id: once.result.run_id, path: 'link.txt' }), error => error.code === 'invalid_path');
    await assert.rejects(f.call('dot', 'run_cancel', { run_id: once.result.run_id }, 'write'), error => error.code === 'already_terminal');
  } finally { f.cleanup(); }
});

test('a command that swaps out.log or out/ for a symlink cannot make run_follow or run_files read a bridge file (M-001, M-002)', { skip }, async () => {
  const f = fixture();
  try {
    await f.attach(spec());
    const { run_id } = await f.call('dot', 'show_args', { text: 'x' }, 'write');
    await finished(f, 'dot', run_id);
    const dir = f.lent.row(run_id).dir;
    // A bridge-user file the command must never reach: a publisher credential.
    const cred = path.join(f.root, 'publisher-gh');
    fs.mkdirSync(cred); fs.writeFileSync(path.join(cred, 'hosts.yml'), 'oauth_token: PUBLISHER-SECRET\n');
    fs.rmSync(path.join(dir, 'out.log')); fs.symlinkSync(path.join(cred, 'hosts.yml'), path.join(dir, 'out.log'));
    await assert.rejects(f.call('dot', 'run_follow', { run_id, tail_lines: 200 }), error => error.code === 'invalid_path');
    fs.rmSync(path.join(dir, 'out'), { recursive: true }); fs.symlinkSync(f.root, path.join(dir, 'out'));
    await assert.rejects(f.call('dot', 'run_files', { run_id, path: 'publisher-gh/hosts.yml' }), error => error.code === 'invalid_path');
  } finally { f.cleanup(); }
});

test('M-493: a folder inside out/ swapped for a link between the path check and the read cannot reach a bridge file', { skip }, async () => {
  const f = fixture();
  const saved = { realpathSync: fs.realpathSync, openSync: fs.openSync };
  try {
    await f.attach(spec());
    const { run_id } = await f.call('dot', 'show_args', { text: 'x' }, 'write');
    await finished(f, 'dot', run_id);
    const out = path.join(f.lent.row(run_id).dir, 'out'), bridge = path.join(f.root, 'bridge');
    fs.mkdirSync(bridge); fs.writeFileSync(path.join(bridge, 'secret.txt'), 'PUBLISHER-SECRET\n');
    fs.mkdirSync(path.join(out, 'sub')); fs.writeFileSync(path.join(out, 'sub', 'secret.txt'), 'inside\n');
    // The still-running command's move, made the moment the bridge has looked the folder up: sub/ becomes a link to a bridge folder.
    let swaps = 0;
    const swapAfter = original => function (...args) {
      const result = original.apply(this, args);
      const p = String(args[0]);
      if (!swaps && (p.includes(`${path.sep}sub${path.sep}`) || p.endsWith(`${path.sep}sub`))) {
        swaps++; fs.renameSync(path.join(out, 'sub'), path.join(out, `sub-${swaps}`)); fs.symlinkSync(bridge, path.join(out, 'sub'));
      }
      return result;
    };
    fs.realpathSync = swapAfter(saved.realpathSync); fs.openSync = swapAfter(saved.openSync);
    const read = async args => { try { return JSON.stringify(await f.call('dot', 'run_files', { run_id, path: 'sub/secret.txt', ...args })); } catch (error) { return `refused ${error.code}`; } };
    const chunk = await read({});
    assert.equal(swaps, 1, 'the swap happened during the call');
    assert.ok(!chunk.includes('PUBLISHER-SECRET'), `run_files returned the bridge file: ${chunk}`);
    fs.rmSync(path.join(out, 'sub')); fs.renameSync(path.join(out, 'sub-1'), path.join(out, 'sub')); swaps = 0;
    const grep = await read({ grep: 'SECRET|inside' });
    assert.equal(swaps, 1);
    assert.ok(!grep.includes('PUBLISHER-SECRET'), `grep searched the bridge file: ${grep}`);
    fs.realpathSync = saved.realpathSync; fs.openSync = saved.openSync;
    // A folder already linked before the call is refused outright.
    fs.symlinkSync(bridge, path.join(out, 'linked'));
    await assert.rejects(f.call('dot', 'run_files', { run_id, path: 'linked/secret.txt' }), error => error.code === 'invalid_path');
    await assert.rejects(f.call('dot', 'run_files', { run_id, path: 'result.json/x' }), error => error.code === 'file_not_found', 'a file used as a folder is not there');
  } finally { Object.assign(fs, saved); f.cleanup(); }
});

const linkedRun = async () => {
  const f = fixture();
  await f.attach(spec());
  const { run_id } = await f.call('dot', 'show_args', { text: 'x' }, 'write');
  await finished(f, 'dot', run_id);
  const dir = f.lent.row(run_id).dir, bridge = path.join(f.root, 'bridge');
  fs.mkdirSync(bridge); fs.writeFileSync(path.join(bridge, 'hosts.yml'), 'oauth_token: PUBLISHER-SECRET\n'.repeat(500));
  return { f, run_id, dir, bridge };
};
test('M-494: run_files lists nothing from a bridge folder that out/ was swapped to link to', { skip }, async () => {
  const { f, run_id, dir, bridge } = await linkedRun();
  try {
    fs.rmSync(path.join(dir, 'out'), { recursive: true }); fs.symlinkSync(bridge, path.join(dir, 'out'));
    const listed = await f.call('dot', 'run_files', { run_id });
    assert.deepEqual(listed.files, [], 'no name or digest from the linked folder');
  } finally { f.cleanup(); }
});

test('M-495: a linked out.log reports none of its target\'s size or time, and is not followed', { skip }, async () => {
  const { f, run_id, dir, bridge } = await linkedRun();
  try {
    fs.rmSync(path.join(dir, 'out.log')); fs.symlinkSync(path.join(bridge, 'hosts.yml'), path.join(dir, 'out.log'));
    const old = new Date('2001-01-01T00:00:00Z'); fs.utimesSync(path.join(bridge, 'hosts.yml'), old, old);
    const mine = (await f.call('dot', 'run_follow', {})).runs.find(r => r.run_id === run_id);
    assert.equal(mine.output_bytes, 0); assert.equal(mine.last_output_age_ms, null);
    assert.equal((await f.call('dot', 'run_files', { run_id })).output_bytes, 0, 'the run_files reply carries the same view');
    assert.equal(f.tools.owner.get(run_id).output_bytes, 0);
    await assert.rejects(f.call('dot', 'run_follow', { run_id, offset: 0 }), error => error.code === 'invalid_path', 'a linked out.log is refused, not followed');
  } finally { f.cleanup(); }
});

test('M-028: a manifest.json changed after the run ended is not served as its record', { skip }, async () => {
  const f = fixture();
  try {
    await f.attach(spec());
    const { run_id } = await f.call('dot', 'show_args', { text: 'x' }, 'write');
    await finished(f, 'dot', run_id);
    const file = path.join(f.lent.row(run_id).dir, 'manifest.json');
    assert.equal(f.tools.owner.get(run_id).manifest.run_id, run_id, 'the bridge\'s own manifest is served');
    assert.deepEqual(f.tools.runsFor('req_00000001').find(r => r.run_id === run_id).files.map(x => x.path), ['result.json']);
    const forged = { ...JSON.parse(fs.readFileSync(file, 'utf8')), files: [{ path: 'forged.bin', bytes: 1, sha256: '0'.repeat(64) }], out_log_sha256: '0'.repeat(64) };
    fs.chmodSync(file, 0o600); fs.writeFileSync(file, JSON.stringify(forged, null, 1));
    assert.equal(f.tools.owner.get(run_id).manifest, null);
    const projected = f.tools.runsFor('req_00000001').find(r => r.run_id === run_id);
    assert.deepEqual(projected.files, []); assert.equal(projected.out_log_sha256, null);
  } finally { f.cleanup(); }
});

test('a secret from the environment file never reaches the worker, even split across chunks', { skip }, async () => {
  const f = fixture();
  try {
    const secrets = path.join(f.root, 'live.env');
    fs.writeFileSync(secrets, 'API_TOKEN=tok-0123456789-abcdef\n', { mode: 0o600 });
    fs.writeFileSync(path.join(f.root, 'lent-exec.json'), JSON.stringify({ environments: { live: { env_files: [secrets] } } }));
    await f.attach(spec({ handler: { kind: 'command', environment: 'live', argv: [node, '-e', 'process.stdout.write("x".repeat(16380)+process.env.API_TOKEN+" tail\\n")'] }, inputSchema: { type: 'object', properties: { text: { type: 'string' } }, additionalProperties: false } }));
    const { run_id } = await f.call('dot', 'show_args', {}, 'write');
    await finished(f, 'dot', run_id);
    let offset = 0, all = '';
    for (let i = 0; i < 10; i++) { const r = await f.call('dot', 'run_follow', { run_id, offset }); all += r.chunk; if (r.next_offset === offset) break; offset = r.next_offset; }
    assert.ok(all.includes('tail') && !all.includes('tok-0123456789') && !all.includes('abcdef'), 'the value is masked in every chunk');
  } finally { f.cleanup(); }
});

test('checkouts: a sha checkout is that commit; a claim checkout is the base plus the worker patch; a bad sha is refused', { skip }, async () => {
  const f = fixture();
  try {
    const checkoutSpec = {
      name: 'measure', description: 'Prints the commit and file of two checkouts.', class: 'write',
      inputSchema: { type: 'object', properties: { kit_sha: { type: 'string', pattern: '^[a-f0-9]{40}$' }, suite_source: { type: 'string', enum: ['claim', 'sha'] }, suite_sha: { type: 'string', pattern: '^[a-f0-9]{40}$' } }, required: ['kit_sha', 'suite_source'], additionalProperties: false },
      handler: { kind: 'command', checkouts: { kit: { repo: 'o/kit', sha_param: 'kit_sha' }, suite: { repo: 'o/suite', claim_or_sha: { mode_param: 'suite_source', sha_param: 'suite_sha' } } },
        argv: ['/bin/sh', '-c', 'for d in "$0" "$1"; do git -C "$d" rev-parse HEAD; cat "$d/f.txt"; git -C "$d" config remote.origin.url; done', { checkout: 'kit' }, { checkout: 'suite' }] },
    };
    await f.attach(checkoutSpec);
    const { run_id } = await f.call('dot', 'measure', { kit_sha: f.base, suite_source: 'claim' }, 'write');
    await finished(f, 'dot', run_id);
    const lines = (await f.call('dot', 'run_follow', { run_id })).chunk.trim().split('\n');
    assert.equal(lines[0], f.base); assert.equal(lines[1], 'base'); assert.equal(lines[2], 'https://github.com/o/kit.git');
    assert.notEqual(lines[3], f.base, 'the claim checkout is a new commit'); assert.equal(lines[4], 'patched'); assert.equal(lines[5], 'https://github.com/o/suite.git');
    const manifest = JSON.parse(fs.readFileSync(path.join(f.lent.row(run_id).dir, 'manifest.json'), 'utf8'));
    assert.equal(manifest.sources.kit.sha, f.base); assert.match(manifest.sources.suite.patch_sha256, /^[a-f0-9]{64}$/);
    // A commit the mirror does not hold fails the run at preparation (source_unreachable), not the start call.
    const missing = await f.call('dot', 'measure', { kit_sha: 'f'.repeat(40), suite_source: 'sha', suite_sha: f.base }, 'write');
    const failed = await finished(f, 'dot', missing.run_id);
    assert.equal(failed.state, 'failed'); assert.equal(failed.cause, 'source_unreachable');
    await assert.rejects(f.call('dot', 'measure', { kit_sha: f.base, suite_source: 'sha' }, 'write'), error => error.code === 'invalid_arguments');
  } finally { f.cleanup(); }
});

test('a claim whose epoch moves before launch does not start (source_changed), and a call without the claim is refused', { skip }, async () => {
  const f = fixture();
  try {
    const none = { type: 'object', properties: {}, additionalProperties: false };
    await f.attach(spec({ name: 'claimed', inputSchema: none, handler: { kind: 'command', resources: ['pco-hosts'], checkouts: { suite: { repo: 'o/suite', claim: true } }, argv: ['/bin/true'] } }));
    // A row that holds the resource keeps the new run queued, so the claim can move between acceptance and launch.
    f.store.db.prepare(`INSERT INTO lent_runs(id,worker,request_id,tool,schema_hash,idempotency_key,inputs_digest,args_digest,argv,env_name,dir,state,resources,wall_ms,sources,plan,created_at)
      VALUES('holder0000000000','dot','r','t','h','k','i','a','[]','default','/nonexistent','working','["pco-hosts"]',1000,'{}','{}','2026-01-01T00:00:00.000Z')`).run();
    const { run_id, state } = await f.call('dot', 'claimed', {}, 'write');
    assert.equal(state, 'queued');
    const row = f.jobs.get('req_00000001').row;
    row.claim = { ...row.claim, epoch: 2 };
    f.store.db.prepare("DELETE FROM lent_runs WHERE id='holder0000000000'").run();
    await f.lent.advance();
    const end = await finished(f, 'dot', run_id);
    assert.equal(end.state, 'failed'); assert.equal(end.cause, 'source_changed');
    assert.ok(!fs.existsSync(path.join(f.lent.row(run_id).dir, 'src', 'suite')), 'no checkout is left behind');
    f.jobs.get('req_00000001').row.claim = null; f.jobs.get('req_00000001').row.status = 'queued';
    await assert.rejects(f.call('dot', 'claimed', {}, 'write'), error => error.code === 'no_active_claim');
  } finally { f.cleanup(); }
});

test('cancel through the verb stops a running command', { skip }, async () => {
  const f = fixture();
  try {
    await f.attach(spec({ name: 'sleeper', handler: { kind: 'command', argv: [node, '-e', 'setTimeout(()=>{},60000)'] }, inputSchema: { type: 'object', properties: {}, additionalProperties: false } }));
    const { run_id } = await f.call('dot', 'sleeper', {}, 'write');
    for (let i = 0; i < 50 && (await f.call('dot', 'run_follow', { run_id })).state !== 'working'; i++) await new Promise(r => setTimeout(r, 100));
    assert.equal((await f.call('dot', 'run_cancel', { run_id }, 'write')).state, 'stopping');
    assert.equal((await finished(f, 'dot', run_id)).state, 'cancelled');
  } finally { f.cleanup(); }
});

test('attach refusals: unknown environment and resource, and a name held by a live job, are named and write nothing', async () => {
  const f = fixture();
  try {
    const refusal = async over => { try { await f.tools.prepareAttach(f.registry, [spec(over)], { requestId: 'req_00000001', worker: 'dot' }); } catch (error) { return error.code; } return 'accepted'; };
    const argvOnly = { inputSchema: { type: 'object', properties: {}, additionalProperties: false } };
    assert.equal(await refusal({ ...argvOnly, handler: { kind: 'command', environment: 'nope', argv: ['/bin/true'] } }), 'environment_unknown');
    assert.equal(await refusal({ ...argvOnly, handler: { kind: 'command', resources: ['mystery'], argv: ['/bin/true'] } }), 'resource_unknown');
    assert.equal(await refusal({ ...argvOnly, handler: { kind: 'command', argv: [{ param: 'ghost' }] } }), 'invalid_tool');
    assert.equal(await refusal({ ...argvOnly, handler: { kind: 't3_post', thread_id: 'x' } }), 'invalid_tool');
    assert.equal(await refusal({ ...argvOnly, handler: { kind: 'command', argv: ['/bin/true'], checkouts: { a: { repo: 'o/a', sha: 'bad' } } } }), 'invalid_tool');
    assert.equal(f.registry.list().length, 0, 'a refusal registers nothing');
    // Owner-standing registration is a later phase: a command handler without an attaching request is refused by register().
    assert.throws(() => f.registry.register(spec()), error => error.code === 'invalid_tool' && /only a requester can attach/.test(error.message));
    await f.attach(spec());
    f.job('req_00000002');
    assert.equal(await f.tools.prepareAttach(f.registry, [spec()], { requestId: 'req_00000002', worker: 'dot' }).catch(e => e.code), 'tool_name_in_use');
    f.jobs.get('req_00000001').row.status = 'finished';
    assert.equal((await f.tools.prepareAttach(f.registry, [spec()], { requestId: 'req_00000002', worker: 'dot' })).length, 1, 'a finished job releases its tool name');
  } finally { f.cleanup(); }
});

test('a claim checkout must be the job\'s own workspace repository, and a changed definition for the same job is a conflict', { skip }, async () => {
  const f = fixture();
  try {
    const none = { type: 'object', properties: {}, additionalProperties: false };
    await f.attach(spec({ name: 'wrongrepo', inputSchema: none, handler: { kind: 'command', checkouts: { suite: { repo: 'someone/else', claim: true } }, argv: ['/bin/true'] } }));
    await assert.rejects(f.call('dot', 'wrongrepo', {}, 'write'), error => error.code === 'claim_repo_mismatch');
    await f.attach(spec({ name: 'same', inputSchema: none, handler: { kind: 'command', argv: ['/bin/true'] } }));
    await f.attach(spec({ name: 'same', inputSchema: none, handler: { kind: 'command', argv: ['/bin/true'] } })); // same definition: idempotent
    await assert.rejects(f.attach(spec({ name: 'same', inputSchema: none, handler: { kind: 'command', argv: ['/bin/false'] } })), error => error.code === 'attach_conflict');
  } finally { f.cleanup(); }
});

test('an unreadable environment fails closed: nothing is returned that could not be masked', { skip }, async () => {
  const f = fixture();
  try {
    await f.attach(spec({ name: 'quick', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, handler: { kind: 'command', environment: 'live', argv: [node, '-e', 'console.log("x")'] } }));
    const { run_id } = await f.call('dot', 'quick', {}, 'write');
    await finished(f, 'dot', run_id);
    fs.writeFileSync(path.join(f.root, 'lent-exec.json'), '{broken');
    await assert.rejects(f.call('dot', 'run_follow', { run_id }), error => error.code === 'redaction_unavailable');
  } finally { f.cleanup(); }
});

test('after the environment\'s secrets rotate a worker read is refused, while the owner view still works', { skip }, async () => {
  const f = fixture();
  try {
    const secrets = path.join(f.root, 'live.env');
    fs.writeFileSync(secrets, 'API_TOKEN=tok-0123456789-abcdef\n', { mode: 0o600 });
    fs.writeFileSync(path.join(f.root, 'lent-exec.json'), JSON.stringify({ environments: { live: { env_files: [secrets] } } }));
    await f.attach(spec({ name: 'quick', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, handler: { kind: 'command', environment: 'live', argv: [node, '-e', 'console.log("x")'] } }));
    const { run_id } = await f.call('dot', 'quick', {}, 'write');
    await finished(f, 'dot', run_id);
    assert.ok((await f.call('dot', 'run_follow', { run_id })).chunk.includes('x'));
    fs.writeFileSync(secrets, 'API_TOKEN=tok-rotated-9876543210\n', { mode: 0o600 });
    await assert.rejects(f.call('dot', 'run_follow', { run_id }), error => error.code === 'redaction_unavailable');
    await assert.rejects(f.call('dot', 'run_files', { run_id, path: 'nothing', grep: 'x' }), () => true);
    assert.ok((await f.tools.owner.tail(run_id, {})).chunk.includes('x'));
    // An edit that does not touch this environment (another environment, a resource) leaves its version alone.
    fs.writeFileSync(secrets, 'API_TOKEN=tok-0123456789-abcdef\n', { mode: 0o600 });
    fs.writeFileSync(path.join(f.root, 'lent-exec.json'), JSON.stringify({ resources: ['r1'], environments: { live: { env_files: [secrets] }, other: {} } }));
    assert.ok((await f.call('dot', 'run_follow', { run_id })).chunk.includes('x'));
  } finally { f.cleanup(); }
});

test('a job that already exists cannot be given new or different tools by a retry', { skip }, async () => {
  const f = fixture();
  try {
    await f.attach(spec());
    const again = await f.tools.prepareAttach(f.registry, [spec()], { requestId: 'req_00000001', worker: 'dot', exists: true });
    assert.equal(again.length, 1, 'the same tool is accepted');
    for (const other of [spec({ name: 'extra' }), spec({ description: 'changed' })]) {
      await assert.rejects(f.tools.prepareAttach(f.registry, [other], { requestId: 'req_00000001', worker: 'dot', exists: true }), error => error.code === 'attach_after_submit');
    }
    assert.deepEqual(f.registry.list().map(t => t.name).filter(n => n === 'extra'), [], 'nothing was registered');
  } finally { f.cleanup(); }
});

test('readChunk: a live file withholds its trailing lookahead so a half-written secret is never shown', () => {
  const dir = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'lent-look-'));
  try {
    const file = path.join(dir, 'out.log');
    fs.writeFileSync(file, 'hello sec');
    const got = readChunk(file, 0, [], text => ({ chunk: text }), { lookahead: 5 });
    assert.equal(got.text, 'hell');
    assert.equal(readChunk(file, 0, [], text => ({ chunk: text })).text, 'hello sec');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('grep on a live run masks the whole snapshot before cutting the live tail', () => {
  // The cut is applied after masking: the masked prefix of a secret that crosses the boundary is stars, never the secret's start.
  const secret = Buffer.from('SECRETVALUE');
  const content = Buffer.from('ok SECRETVALUE');
  const masked = maskBuffer(content, [secret.toString()]);
  assert.equal(masked.subarray(0, content.length - (secret.length - 1)).toString(), 'ok *');
});

test('a catastrophic grep pattern is cut off at the grep budget instead of stalling the bridge (M-029)', { skip }, async () => {
  const f = fixture();
  try {
    await f.attach(spec({ name: 'long_line', handler: { kind: 'command', environment: 'live', wall_ms: 60000,
      argv: [node, '-e', 'require("fs").writeFileSync(process.env.DALAN_RUN_OUT+"/big.txt", "a".repeat(60000)+"!\\nneedle here\\n")'] } }));
    const started = await f.call('dot', 'long_line', { text: 'x' }, 'write');
    await finished(f, 'dot', started.run_id);
    const before = Date.now();
    const stuck = await f.call('dot', 'run_files', { run_id: started.run_id, path: 'big.txt', grep: '(a+)+$' });
    assert.ok(Date.now() - before < 15000, 'the catastrophic pattern returned instead of hanging');
    assert.deepEqual(stuck.matches, []);
    assert.equal(stuck.next_cursor, 1, 'the line that used the whole budget is skipped, not offered again (R-174)');
    assert.deepEqual(stuck.skipped_lines, [1]); assert.match(stuck.note, /not scanned/);
    const next = await f.call('dot', 'run_files', { run_id: started.run_id, path: 'big.txt', grep: '(a+)+$|needle', cursor: stuck.next_cursor });
    assert.equal(next.matches.length, 1, 'following next_cursor makes progress past the pathological line'); assert.equal(next.matches[0].line, 2);
    const found = await f.call('dot', 'run_files', { run_id: started.run_id, path: 'big.txt', grep: 'needle' });
    assert.equal(found.matches.length, 1); assert.equal(found.matches[0].line, 2); assert.equal(found.next_cursor, null);
  } finally { f.cleanup(); }
});

test('an optional-repeat grep pattern runs under the kill budget, not on the bridge event loop (R-169)', { skip }, async () => {
  const f = fixture();
  try {
    await f.attach(spec({ name: 'ab_line', handler: { kind: 'command', environment: 'live', wall_ms: 60000,
      argv: [node, '-e', 'require("fs").writeFileSync(process.env.DALAN_RUN_OUT+"/ab.txt", "ab".repeat(30)+"!\\nneedle\\n")'] } }));
    const started = await f.call('dot', 'ab_line', { text: 'x' }, 'write');
    await finished(f, 'dot', started.run_id);
    // 26 optional classes then c$ over "abab...!" backtracks exponentially (23 s measured when run synchronously).
    const pattern = `${'[ab]?'.repeat(26)}c$`;
    const before = Date.now();
    let ticks = 0; const timer = setInterval(() => { ticks++; }, 50);
    const reply = await f.call('dot', 'run_files', { run_id: started.run_id, path: 'ab.txt', grep: pattern });
    clearInterval(timer);
    assert.ok(Date.now() - before < 10000, 'the pattern returned at the grep budget');
    assert.deepEqual(reply.skipped_lines, [1]);
    assert.equal(reply.next_cursor, 1);
  } finally { f.cleanup(); }
});

test('a claim whose lease has run out cannot start a run, even while the job row still shows it', { skip }, async () => {
  const f = fixture();
  try {
    await f.attach(spec({ name: 'claimed2', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, handler: { kind: 'command', checkouts: { suite: { repo: 'o/suite', claim: true } }, argv: ['/bin/true'] } }));
    f.lease('req_00000001', 'dot', new Date(Date.now() - 1000).toISOString());
    await assert.rejects(f.call('dot', 'claimed2', {}, 'write'), error => error.code === 'no_active_claim');
    await f.attach(spec({ name: 'plain2', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, handler: { kind: 'command', argv: ['/bin/true'] } }), 'dot', 'req_00000001').catch(() => {});
    await assert.rejects(f.call('dot', 'plain2', {}, 'write'), error => error.code === 'no_active_claim');
    assert.equal(f.lent.forRequest('req_00000001').length, 0, 'a refused start leaves no run record');
  } finally { f.cleanup(); }
});

test('a run starts only for the session holding the current claim, not another subject of the same worker (W1-20)', { skip }, async () => {
  const f = fixture();
  try {
    await f.attach(spec({ name: 'held_only', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, handler: { kind: 'command', argv: ['/bin/true'] } }));
    const subject = f.store.db.prepare("SELECT subject FROM claims WHERE request_id='req_00000001'").get().subject;
    const hash = f.registry.listTools('dot').tools.find(t => t.name === 'held_only').schema_hash;
    const call = (context, key) => f.registry.callTool({ worker: 'dot', tool: 'held_only', class: 'write', args: {}, schema_hash: hash, idempotency_key: key, context });
    await assert.rejects(call({ subject: `${subject}-earlier-epoch` }, 'k-stale'), error => error.code === 'no_active_claim');
    assert.equal(f.lent.forRequest('req_00000001').length, 0, 'a refused start leaves no run record');
    const started = await call({ subject }, 'k-holder');
    assert.ok(started.result?.run_id ?? started.run_id, `the holding session starts its run: ${JSON.stringify(started)}`);
  } finally { f.cleanup(); }
});

test('a submitted archive snapshot is read-class and claim-scoped, without a runner', async () => {
  const f = fixture();
  const text = 'x'.repeat(4095) + 'é\nfinal receipt\n';
  const sha256 = createHash('sha256').update(text).digest('hex');
  const tool = 'approved_receipts';
  const spec = { name: tool, description: 'Read already approved archived receipts.', class: 'read',
    handler: { kind: 'snapshot_read', archive: 'finished-fixture',
      files: [{ path: 'shard/report.txt', text, sha256 }] } };
  try {
    f.store.db.prepare('UPDATE claims SET subject=? WHERE request_id=?').run('s', 'req_00000001');
    assert.deepEqual(await f.attach(spec), [tool]);
    assert.deepEqual(f.tools.attachedNames('req_00000001'), [tool]);
    const registered = f.registry.listTools('dot').tools;
    assert.deepEqual(registered.map(t => [t.name, t.class]), [[tool, 'read']]);
    const call = (args, overrides = {}) => f.registry.callTool({ worker: 'dot', tool, class: 'read', args,
      context: { subject: 's' }, schema_hash: registered[0].schema_hash, ...overrides });
    const args = { claim_id: 'claim_00000001', action: 'list' };
    const list = (await call(args)).result;
    assert.equal(list.archive, 'finished-fixture');
    assert.deepEqual(list.files, [{ path: 'shard/report.txt', bytes: Buffer.byteLength(text), sha256 }]);
    const first = (await call({ ...args, action:'read', path:'shard/report.txt' })).result;
    const second = (await call({ ...args, action:'read', path:'shard/report.txt', offset:first.next_offset })).result;
    assert.equal(first.chunk + second.chunk, text);
    assert.equal(second.next_offset, null);
    assert.equal(first.sha256, sha256);
    await assert.rejects(call(args, { class:'write', idempotency_key:'wrong-class' }), { code:'wrong_class' });
    await assert.rejects(call(args, { idempotency_key:'no-read-receipt' }), { code:'invalid_arguments' });
    await assert.rejects(call(args, { context:{subject:'other'} }), { code:'no_active_claim' });
    await assert.rejects(call({ ...args, action:'read', path:'other.txt' }), { code:'file_not_found' });
    await assert.rejects(call({ ...args, action:'read', path:'shard/report.txt', offset:4096 }), { code:'invalid_arguments' });
    await assert.rejects(f.attach({ ...spec, name:'wrong_hash', handler:{ ...spec.handler, files:[{path:'report.txt',text,sha256:'0'.repeat(64)}] }}), { code:'invalid_tool' });
    await assert.rejects(f.attach({ ...spec, name:'snapshot_with_command', handler:{ ...spec.handler, argv:['example'] }}), { code:'invalid_tool' });
    f.jobs.get('req_00000001').row.cancelled_at = new Date().toISOString();
    await assert.rejects(call(args), { code:'no_active_claim' });
    assert.equal(f.store.db.prepare("SELECT count(*) AS n FROM lent_runs").get().n, 0);
  } finally { f.cleanup(); }
});

test('snapshot payload starts and renews a handoff, and terminal jobs retire snapshot text', async () => {
  const t0 = Date.UTC(2026, 0, 1);
  let now = t0;
  const store = new Store(':memory:', { now: () => now });
  const tools = createLentTools({ store, now: () => now });
  const registry = createToolRegistry({ store, handlers: tools.handlers, now: () => now });
  const worker = 'dot', subject = 'local-principal', owner = 'offline-owner';
  const name = 'approved_snapshot', path = 'report.txt', text = 'approved synthetic result\n';
  const sha256 = createHash('sha256').update(text).digest('hex');
  const spec = { name, description: 'Read a synthetic snapshot.', class: 'read',
    handler: { kind: 'snapshot_read', archive: 'fixture', files: [{ path, text, sha256 }] } };
  const submit = async requestId => {
    const job = { schema_version: 1, request_id: requestId, brief: 'Read one fixture result.', inputs: [],
      execution_scope: 'read-only', expected_output: 'Read receipt.' };
    const prepared = await tools.prepareAttach(registry, [spec], { requestId, worker });
    tools.commitAttach(registry, prepared, { requestId, worker });
    store.submit(job, { mode: 'none' }, null, owner, false, null, 'normal', null, job, null, worker, 'worker');
  };
  const id = 'snapshot-handoff';
  try {
    await submit(id);
    const grant = store.claim(id, 'holder', subject, 8, null, worker, 'handoff-test', 600000,
      null, null, null, null, HANDOFF_START_MS);
    const row = () => store.db.prepare('SELECT * FROM claims WHERE request_id=?').get(id);
    const hash = () => registry.listTools(worker).tools.find(t => t.name === name).schema_hash;
    const call = (action, extra = {}) => registry.callTool({ worker, tool: name, class: 'read', schema_hash: hash(),
      context: { subject }, args: { action, claim_id: grant.claim_id, ...extra } });
    now += 5000;
    await call('list');
    assert.equal(store.handoffAwaitingStart(row()), true, 'metadata is not work');
    assert.equal(Date.parse(store.leaseExpiresAt(row())), t0 + HANDOFF_START_MS);
    assert.equal((await call('read', { path })).result.chunk, text);
    assert.equal(store.handoffAwaitingStart(row()), false, 'the real read starts the handoff');
    assert.equal(Date.parse(row().first_workspace_tool_at), now);
    assert.equal(Date.parse(row().last_successful_work_at), now);
    assert.equal(Date.parse(store.leaseExpiresAt(row())), now + 600000);
    now = t0 + HANDOFF_START_MS + 1;
    assert.deepEqual(store.sweepStaleLeases(20, { handoffsOnly: true, worker }), []);
    assert.equal(store.get(id).status, 'claimed');
    await call('read', { path });
    assert.equal(Date.parse(store.leaseExpiresAt(row())), now + 600000, 'reads keep working lease current');
    store.finish(id, grant.claim_id, 'completed', 'receipt read', 'done', subject, null, worker);
    assert.equal(registry.getTool(name), null, 'finish drops stored snapshot text');
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM tool_grants WHERE tool=?').get(name).n, 0);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM retired_lent_snapshots WHERE request_id=?').get(id).n, 1);

    const replacement = 'snapshot-replacement';
    await submit(replacement);
    const oldRetry = { requestId: id, worker, exists: true };
    const prepared = await tools.prepareAttach(registry, [spec], oldRetry);
    tools.commitAttach(registry, prepared, oldRetry);
    assert.equal(registry.getTool(name).handler.attached_request, replacement, 'retry cannot restore or replace bytes');
    await assert.rejects(tools.prepareAttach(registry, [{ ...spec, description: 'Changed definition.' }], oldRetry),
      { code: 'attach_after_submit' });
    store.cancel(replacement, owner);
    assert.equal(registry.getTool(name), null, 'cancellation drops stored snapshot text');
  } finally { store.db.close(); }
});

test('commands cannot be registered as read tools', () => {
  const f = fixture();
  try {
    assert.throws(() => f.registry.prepare({ ...spec(), class:'read' }), { code:'invalid_tool' });
  } finally { f.cleanup(); }
});

test('a run refused because too many run now says so, with the limit and a time, and names no other worker', { skip }, async () => {
  const f = fixture();
  try {
    await f.attach(spec({ handler: { kind: 'command', environment: 'live', argv: [node, '-e', 'setTimeout(()=>{},20000)'] } }));
    const runs = [];
    for (let i = 0; i < CAPS.perWorker; i++) runs.push((await f.call('dot', 'show_args', { text: String(i) }, 'write')).run_id);
    for (let i = 0; i < 200 && !runs.every(id => f.lent.row(id).state === 'working'); i++) await new Promise(r => setTimeout(r, 100));
    const error = await f.call('dot', 'show_args', { text: 'one more' }, 'write').then(() => assert.fail('expected a refusal'), e => e);
    const reply = registryMcpErrorResult(error);
    assert.equal(reply.isError, true);
    assert.deepEqual(reply.structuredContent, { code: 'busy', retry_after_seconds: 5 });
    assert.equal(reply.content[0].text, 'busy: nothing was started, and your permission is fine; at most 3 runs of yours may be active at once. Try again after 5 s or when a run has ended, with the same idempotency_key');
  } finally { f.cleanup(); }
});

test('the busy answer never repeats the internal message, and a hidden tool stays hidden', () => {
  const busy = limit => registryMcpErrorResult(Object.assign(new RegistryError('busy', 'oldest running: r1 (other-worker, since now)'), limit ? { busy: limit } : {})).content[0].text;
  assert.match(busy({ limit: 'bridge', max: 6 }), /at most 6 runs of all workers together/);
  assert.match(busy({ limit: 'queue', max: 8 }), /at most 8 runs may wait to start/);
  for (const text of [busy(), busy({ limit: 'bridge', max: 6 }), busy({ limit: 'toString', max: 1 })]) assert.doesNotMatch(text, /other-worker|r1/);
  for (const code of ['tool_unavailable', 'no_active_claim', 'unheard_of']) assert.equal(registryMcpErrorResult(new RegistryError(code, 'private detail')).content[0].text, 'tool_unavailable: tool unavailable');
});
