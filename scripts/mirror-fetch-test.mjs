#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { gitEnv } from '../src/git-env.mjs';
import { randomBytes, createHash } from 'node:crypto';

const evidence = process.env.MIRROR_FETCH_EVIDENCE;
const live = pid => {
  if (process.platform === 'linux') {
    try { return !/\) [ZX] /.test(fs.readFileSync('/proc/' + pid + '/stat', 'utf8')); } catch { return false; }
  }
  try { return !/^Z/.test(execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], {encoding: 'utf8'}).trim()); } catch { return false; }
};
const scratch = process.env.TMPDIR || path.join(os.homedir(), '.tmp');
fs.mkdirSync(scratch, { recursive: true, mode: 0o700 });
const home = fs.mkdtempSync(path.join(scratch, 'mirror-fetch-'));
const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
fs.chmodSync(home, 0o700);
const git = (...args) => execFileSync(realGit, args, { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }).trim();
// Prerequisite failure must precede mutex/receipt/attempt creation.
const prerequisiteMirror = path.join(home, 'missing-python.git');
const prereq = spawnSync(process.execPath, [new URL('../src/mirror-fetch.mjs', import.meta.url).pathname, '--fetch'], {
  input: JSON.stringify({mirror: prerequisiteMirror, url:'file:///unused', timeoutMs:400}),
  env: {...process.env, PATH:home}, encoding:'utf8',
});
assert.equal(prereq.status, 1);
assert.match(prereq.stderr, /Install Python 3.*bridge service PATH/);
for (const suffix of ['', '.fetch-mutex', '.fetch-owner.json', '.fetch-lock', '.fetch-writers']) assert(!fs.existsSync(prerequisiteMirror+suffix));
console.log('PASS missing Python diagnostic before disposable state');
// An unguarded inner step must refuse before even parsing a request.
// Empty input makes a regression check safe: no mirror can be touched.
const missingGuard = spawnSync(process.execPath, [new URL('../src/mirror-fetch.mjs', import.meta.url).pathname, '--owned-fetch'], {
  input: '', encoding: 'utf8',
});
assert.equal(missingGuard.status, 1);
assert.match(missingGuard.stderr, /mirror fetch worker has no verified guardian/);
assert.deepEqual(fs.readdirSync(home), []);
console.log('PASS missing guardian diagnostic before request or disposable state');
const packs = dir => fs.readdirSync(path.join(dir, 'objects/pack')).filter(n => n.startsWith('tmp_pack_'));
try {
  const src = path.join(home, 'src');
  git('init', '-q', '-b', 'main', src);
  git('-C', src, 'config', 'user.email', 'test@example.invalid');
  git('-C', src, 'config', 'user.name', 'test');
  fs.writeFileSync(path.join(src, 'large'), randomBytes(2 * 1024 * 1024));
  git('-C', src, 'add', '.'); git('-C', src, 'commit', '-qm', 'base');
  const a = git('-C', src, 'rev-parse', 'HEAD');
  const pack = execFileSync(realGit, ['-C', src, 'pack-objects', '--all', '--stdout'], { maxBuffer: 8 * 1024 * 1024 });
  fs.writeFileSync(path.join(home, 'input.pack'), pack);
  const proof = path.join(home, 'descriptor.git');
  git('init', '-q', '--bare', proof);
  // Eliminate the wrapper, guardian, Node and anchor as possible lock holders:
  // actual Git alone must retain BOTH the high descriptor and stderr barrier.
  console.log(execFileSync('python3', ['-c', `
import fcntl,os,subprocess,sys,time,json
repo,pack,git=sys.argv[1:]
paths=[repo+'.main',repo+'.writers']
fds=[os.open(p,os.O_CREAT|os.O_RDWR,0o600) for p in paths]
for fd in fds: fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
p=subprocess.Popen([git,'-C',repo,'index-pack','--stdin'],stdin=subprocess.PIPE,stdout=subprocess.DEVNULL,stderr=fds[1],pass_fds=tuple(fds))
try:
 data=open(pack,'rb').read(); p.stdin.write(data[:-40]); p.stdin.flush()
 deadline=time.monotonic()+5
 while not any(n.startswith('tmp_pack_') for n in os.listdir(repo+'/objects/pack')):
  assert time.monotonic()<deadline; time.sleep(.01)
 for fd in fds: os.close(fd)
 for file in paths:
  fd=os.open(file,os.O_RDWR)
  try:
   try: fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
   except BlockingIOError: pass
   else: raise AssertionError('actual Git dropped inherited ownership: '+file)
  finally: os.close(fd)
 print('PASS sole actual Git descriptor propagation '+json.dumps({'pid':p.pid,'paths':paths}),flush=True)
 p.stdin.close(); assert p.wait(timeout=5)!=0
 for file in paths:
  fd=os.open(file,os.O_RDWR); fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB); os.close(fd)
finally:
 if p.poll() is None: p.kill(); p.wait()
`, proof, path.join(home,'input.pack'), realGit], {encoding:'utf8'}).trim());
  const bin = path.join(home, 'bin'); fs.mkdirSync(bin);
  // Fault injector: real index-pack receives an incomplete real local pack and
  // is killed only after its own tmp_pack exists. No test writes a tmp_pack.
  fs.writeFileSync(path.join(bin, 'git'), `#!${process.execPath}
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {spawn, spawnSync} from 'node:child_process';
const args=process.argv.slice(2);
// The fault wrapper must preserve the same inherited regular descriptors as
// trusted Git; Node's default spawn stdio would silently close those descriptors.
const fds=[];
for(const entry of fs.readdirSync('/dev/fd')) {
 const fd=Number(entry); if(fd<3)continue;
 try { if(fs.fstatSync(fd).isFile())fds.push(fd); } catch {}
}
const inherited=Array.from({length:Math.max(2,...fds)-2},(_,i)=>fds.includes(i+3)?i+3:'ignore');

if (args.includes('for-each-ref') && args.includes('--format=%(objectname) %(refname)') && process.env.FETCH_FAULT==='publication-list-timeout') {
  setInterval(()=>{},1000); await new Promise(()=>{});
} else
if (args.includes('update-ref') && process.env.FETCH_FAULT?.startsWith('publish-')) {
 if(process.env.FETCH_FAULT==='publish-after') {
  const r=spawnSync(${JSON.stringify(realGit)},args,{stdio:['inherit','inherit','inherit',...inherited]}); if(r.status!==0)process.exit(r.status??1);
 }
 fs.writeFileSync(${JSON.stringify(path.join(home, 'publication'))},process.env.FETCH_FAULT);
 setInterval(()=>{},1000);
 await new Promise(()=>{});
} else
if (!args.includes('fetch') || !process.env.FETCH_FAULT || process.env.FETCH_FAULT.startsWith('publish-') || process.env.FETCH_FAULT==='publication-list-timeout') {
 const r=spawnSync(${JSON.stringify(realGit)},args,{stdio:['inherit','inherit','inherit',...inherited]});process.exit(r.status??1);
}
const dir=args[args.indexOf('-C')+1];
// A live parent anchor must reserve the group while this fetch exits. A
// detached Git leader reaped before a later kill would permit PGID reuse.
const group=Number(spawnSync('ps',['-o','pgid=','-p',String(process.pid)],{encoding:'utf8'}).stdout.trim());
if(group!==process.ppid){console.error('fetch group is not reserved by its live parent anchor');process.exit(9);}
process.kill(group,0);
fs.appendFileSync(${JSON.stringify(path.join(home, 'invocations.jsonl'))},JSON.stringify({args,fault:process.env.FETCH_FAULT,gc:spawnSync(${JSON.stringify(realGit)},['-C',dir,'config','--get','gc.auto'],{encoding:'utf8'}).stdout.trim(),maintenance:spawnSync(${JSON.stringify(realGit)},['-C',dir,'config','--get','maintenance.auto'],{encoding:'utf8'}).stdout.trim()})+'\\n');

const before=new Set(fs.readdirSync(path.join(dir,'objects/pack')));
const child=spawn(${JSON.stringify(realGit)},['-C',dir,'index-pack','--stdin'],{stdio:['pipe','ignore','inherit',...inherited]});
child.stdin.on('error',()=>{});
const data=fs.readFileSync(${JSON.stringify(path.join(home, 'input.pack'))});
child.stdin.write(data.subarray(0,data.length-40));
const timer=setInterval(()=>{
 const files=fs.readdirSync(path.join(dir,'objects/pack')).filter(n=>n.startsWith('tmp_pack_')&&!before.has(n));
 if(!files.length)return;
 clearInterval(timer);
 fs.appendFileSync(${JSON.stringify(path.join(home, 'causal.jsonl'))},JSON.stringify({pid:child.pid,dir,files,mode:process.env.FETCH_FAULT})+'\\n');
 if(process.env.FETCH_FAULT==='combined') {
  // Model a transport that closes naturally after interruption. This timer is
  // owned by the transport, independent of Node and its guardian.
  setTimeout(()=>child.stdin.end(),2000);
  child.once('close',()=>process.exit(7)); return;
 }
 if(process.env.FETCH_FAULT==='timeout'||process.env.FETCH_FAULT==='corrupt-timeout'&&args.includes('--refetch'))return;
 child.kill('SIGKILL');child.once('close',()=>{console.error(process.env.FETCH_FAULT.startsWith('corrupt')&&!args.includes('--refetch')?'missing blob object':'injected interrupted index-pack');process.exit(7);});
},2);
`, { mode: 0o700 });
  const hostConfigs = [path.join(os.homedir(), '.gitconfig'), path.join(os.homedir(), '.config/git/config')];
  const beforeHostConfig = hostConfigs.map(file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null);
  process.env.DOT_BRIDGE_WORKSPACE_ROOT = path.join(home, 'ws');
  process.env.DOT_BRIDGE_GITHUB_URL_OWNER_REPO = 'file://' + src;
  const { prepareGithubRepo, mirrorPath } = await import('../src/projects.mjs');
  const input = { github_repo: 'owner/repo', base_sha: a };
  const expectedMirror = mirrorPath('owner/repo', { worker: 'test' });
  git('init', '-q', '--bare', expectedMirror); git('-C', expectedMirror, 'config', 'fetch.unpackLimit', '1');
  const mirror = prepareGithubRepo(input, { worker: 'test' });
  const consumer = path.join(home, 'consumer');
  git('clone', '-q', '--reference', mirror, 'file://' + src, consumer);
  const originalConfig = fs.readFileSync(path.join(mirror, 'config'), 'utf8');
  const originalPacks = fs.readdirSync(path.join(mirror, 'objects/pack'));
  assert(originalPacks.some(n => n.endsWith('.pack')), 'fixture must preserve real finalized packs');
  const digest = bytes => createHash('sha256').update(bytes).digest('hex');
  const packedHashes = originalPacks.map(name => digest(fs.readFileSync(path.join(mirror, 'objects/pack', name))));
  console.log('RETAINED', JSON.stringify({originalPacks,packedHashes,blobSHA256:digest(fs.readFileSync(path.join(src,'large')))}));
  const assertRetained = () => {
    assert(!fs.existsSync(mirror + '.fetch-lock'), 'settled attempt was not cleaned');
    assert.deepEqual(originalPacks.map(name => digest(fs.readFileSync(path.join(mirror, 'objects/pack', name)))), packedHashes);
    assert.deepEqual(execFileSync(realGit, ['-C', consumer, 'show', a + ':large'], { maxBuffer: 8 * 1024 * 1024 }), fs.readFileSync(path.join(src, 'large')));
  };
  const other = path.join(mirror, 'objects/pack/tmp_pack_unrelated');
  fs.writeFileSync(other, 'unrelated active output');
  process.env.PATH = bin + ':' + process.env.PATH;
  process.env.FETCH_FAULT = 'exit';
  for (let i = 0; i < 3; i++) {
    assert.throws(() => prepareGithubRepo(input, { worker: 'test' }), /GitHub mirror fetch failed/);
    console.log('CAUSAL', fs.readFileSync(path.join(home, 'causal.jsonl'), 'utf8'));
    assert.deepEqual(packs(mirror), ['tmp_pack_unrelated'], 'failed fetch leaked newly created Git tmp_pack');
    assertRetained();
  }
  delete process.env.FETCH_FAULT;
  prepareGithubRepo(input, { worker: 'test' });
  fs.writeFileSync(path.join(src, 'next'), 'incremental'); git('-C', src, 'add', '.'); git('-C', src, 'commit', '-qm', 'next');
  const b = git('-C', src, 'rev-parse', 'HEAD');
  prepareGithubRepo({ ...input, base_sha: b }, { worker: 'test' });
  assert.deepEqual(execFileSync(realGit, ['-C', consumer, 'show', a + ':large'], { maxBuffer: 8 * 1024 * 1024 }), fs.readFileSync(path.join(src, 'large')));
  assert.equal(git('-C', mirror, 'show', b + ':next'), 'incremental');
  assert.equal(fs.readFileSync(path.join(mirror, 'config'), 'utf8'), originalConfig);
  for (const file of originalPacks) assert(fs.existsSync(path.join(mirror, 'objects/pack', file)));
  git('-C',mirror,'fsck','--full');
  console.log('PASS repeated nonzero fetch, unrelated pack, pinned consumer, retry, noop, incremental, config preservation');
  // Short deadline exercises the same fetch helper used by prepareGithubRepo.
  const { fetchMirror } = await import('../src/mirror-fetch.mjs');
  fs.writeFileSync(path.join(src, 'deadline-fixture'), 'publish objects first');
  git('-C', src, 'add', '.'); git('-C', src, 'commit', '-qm', 'publication deadline');
  const deadlinePin = git('-C', src, 'rev-parse', 'HEAD');
  const deadlineRef = 'refs/dot-bridge/pins/' + deadlinePin;
  process.env.FETCH_FAULT = 'publication-list-timeout';
  assert.throws(() => fetchMirror(mirror, 'file://' + src, process.env, 5000, [deadlinePin]), /mirror fetch timed out/);
  assert.equal(git('-C', mirror, 'cat-file', '-t', deadlinePin), 'commit', 'object publication preceded ref listing');
  assert.equal(git('-C', mirror, 'for-each-ref', '--format=%(refname)', deadlineRef), '');
  assertRetained();
  delete process.env.FETCH_FAULT;
  fetchMirror(mirror, 'file://' + src, process.env, 5000, [deadlinePin]);
  assert.equal(git('-C', mirror, 'rev-parse', deadlineRef), deadlinePin);
  process.env.FETCH_FAULT = 'timeout';
  for (let i = 0; i < 2; i++) {
    assert.throws(() => fetchMirror(mirror, 'file://' + src, process.env, 400), /timed out/);
    assert.deepEqual(packs(mirror), ['tmp_pack_unrelated']);
    assertRetained();
  }
  process.env.FETCH_FAULT = 'corrupt';
  // Both injected failures share one deadline, including setup and settlement.
  // This positive retry case needs headroom; timeout cases stay at 400ms.
  assert.throws(() => fetchMirror(mirror, 'file://' + src, process.env, 5000), /interrupted index-pack/);
  assertRetained();
  process.env.FETCH_FAULT = 'corrupt-timeout';
  assert.throws(() => fetchMirror(mirror, 'file://' + src, process.env, 400), /timed out/);
  assert.deepEqual(packs(mirror), ['tmp_pack_unrelated']);
  assertRetained();
  const invocations = fs.readFileSync(path.join(home, 'invocations.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert(invocations.some(call => call.args.includes('--refetch')));
  assert(invocations.filter(call => call.fault === 'timeout').every(call => !call.args.includes('--refetch')), 'timeout must not trigger full refetch');
  for (const call of invocations) {
    assert.equal(call.gc, '0'); assert.equal(call.maintenance, 'false');
    assert(call.args.includes('--no-auto-maintenance'));
    assert(call.args.includes('gc.auto=0')); assert(call.args.includes('maintenance.auto=false'));
  }
  // A real competing supervisor holds the lock while its index-pack is blocked.
  process.env.FETCH_FAULT = 'timeout';
  const competitor = spawn(process.execPath, [new URL('../src/mirror-fetch.mjs', import.meta.url).pathname, '--fetch'], { env: gitEnv(), stdio: ['pipe', 'ignore', 'pipe'] });
  const competed = new Promise(resolve => competitor.once('close', resolve));
  competitor.stdin.end(JSON.stringify({ mirror, url: 'file://' + src, timeoutMs: 1500 }));
  const deadline = performance.now() + 5000;
  while (!fs.existsSync(mirror + '.fetch-lock/repo.git/objects/pack')) {
    assert(performance.now() < deadline, 'competitor did not acquire lock'); await delay(10);
  }
  assert.throws(() => prepareGithubRepo(input, { worker: 'test' }), /already in progress/);
  assert.equal(await competed, 1);
  assertRetained();
  const causes = fs.readFileSync(path.join(home, 'causal.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  for (const cause of causes) {
    assert(!fs.existsSync(cause.dir), 'attempt directory retained despite settled child');
    assert(!live(cause.pid), 'index-pack can still write after cleanup');
  }
  delete process.env.FETCH_FAULT;
  // Every signal to a process number below goes through signal(). The numbers come
  // from a file or from a parent lookup: after a death the parent can be the user's
  // service manager, and a signal to that ends or freezes the whole login. A number
  // counts only after prove() has seen that its parent is a process of this test.
  // The start time read then identifies it later, when that parent may be dead.
  const parseStat = text => {
    const fields = text.slice(text.lastIndexOf(')') + 2).split(' '); // the name before it may hold ') '
    return { parent: Number(fields[1]), start: fields[19] };
  };
  const observe = pid => {
    try {
      if (process.platform === 'linux') return parseStat(fs.readFileSync('/proc/' + pid + '/stat', 'utf8'));
      const [, parent, start] = /^\s*(\d+)\s+(\S.*?)\s*$/.exec(execFileSync('ps', ['-o', 'ppid=,lstart=', '-p', String(pid)], { encoding: 'utf8' }));
      return { parent: Number(parent), start };
    } catch { return null; }
  };
  const refusal = (pid, seen, expected) => {
    if (!Number.isInteger(pid) || pid <= 1) return 'not the number of one ordinary process';
    if (pid === process.pid || pid === process.ppid) return 'it is this test or the program that runs it';
    if (!seen?.start) return 'no such process';
    if ('parent' in expected) return seen.parent === expected.parent ? null : `its parent is ${seen.parent}, not ${expected.parent}`;
    return seen.start === expected.start ? null : 'the number now belongs to another process';
  };
  const check = (pid, expected) => {
    const seen = observe(pid), reason = refusal(pid, seen, expected);
    if (reason) throw new Error(`process ${pid} is not proven to belong to this test, no signal sent: ${reason}`);
    return { pid, start: seen.start };
  };
  // Without a proven parent, the process must be a direct child of this test.
  const prove = (pid, parent) => {
    const proven = check(pid, { parent: parent ? parent.pid : process.pid });
    if (parent) check(parent.pid, { start: parent.start }); // still the same parent, not a reused number
    return proven;
  };
  const signal = (proven, name) => {
    check(proven.pid, { start: proven.start });
    process.kill(proven.pid, name);
  };
  // The started process runs the guardian, and the guardian runs the lock-owning Node.
  const proveOwner = started => {
    const owner = JSON.parse(fs.readFileSync(mirror + '.fetch-lock/owner.json', 'utf8'));
    const guardian = prove(owner.guardian, prove(started.pid));
    return { guardian, node: prove(owner.pid, guardian) };
  };
  {
    const other = Math.max(process.pid, process.ppid) + 1;
    const seen = parseStat(`${other} (a) S 1 (b) S 70 ${'0 '.repeat(17)}900 0`);
    assert.deepEqual(seen, { parent: 70, start: '900' });
    for (const pid of [undefined, NaN, '70', 1.5, -other, -1, 0, 1, process.pid, process.ppid]) assert(refusal(pid, seen, { parent: 70 }), 'accepted ' + pid);
    assert.equal(refusal(other, seen, { parent: 70 }), null);
    assert.equal(refusal(other, seen, { start: '900' }), null);
    for (const expected of [{ parent: 71 }, { start: '901' }, { start: undefined }, {}]) assert(refusal(other, seen, expected));
    for (const gone of [null, { parent: 70, start: undefined }]) assert(refusal(other, gone, { parent: 70 }));
  }
  // Kill the actual lock-owning Node supervisor while real index-pack writes.
  process.env.FETCH_FAULT = 'timeout';
  const crashed = spawn(process.execPath, [new URL('../src/mirror-fetch.mjs', import.meta.url).pathname, '--fetch'], { env: gitEnv(), stdio: ['pipe', 'ignore', 'pipe'] });
  const crashedExit = new Promise(resolve => crashed.once('close', resolve));
  crashed.stdin.end(JSON.stringify({ mirror, url: 'file://' + src, timeoutMs: 10000 }));
  const count = causes.length;
  const crashDeadline = performance.now() + 5000;
  let writer;
  while (!writer) {
    const lines = fs.readFileSync(path.join(home, 'causal.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    writer = lines[count];
    assert(performance.now() < crashDeadline, 'crash fixture never started writing');
    if (!writer) await delay(10);
  }
  const { guardian, node } = proveOwner(crashed);
  try {
    signal(guardian, 'SIGSTOP');
    signal(node, 'SIGKILL');
    assert.throws(() => prepareGithubRepo(input, { worker: 'test' }), /already in progress/);
    assert(fs.existsSync(writer.dir), 'live orphan attempt deleted');
    // The independent anchor may already have settled the writer on either OS.
    signal(guardian, 'SIGCONT');
    delete process.env.FETCH_FAULT;
    // The guardian must settle the orphan without any test-assisted kill or
    // lock deletion. Baseline aa7 fails recovery even after child settlement.
    await crashedExit;
    prepareGithubRepo(input, { worker: 'test' });
    assert(!live(writer.pid), 'cleanup raced a live index-pack');
    assertRetained();
    assert(!fs.existsSync(writer.dir), 'crashed attempt retained after automatic recovery');
    console.log('PASS killed supervisor with live index-pack recovers without removing lock');
  } finally {
    try { signal(guardian, 'SIGCONT'); } catch {} // usually gone already
    crashed.kill('SIGKILL');
  }
  // Killing the guardian alone must not release Node's inherited ownership.
  process.env.FETCH_FAULT = 'timeout';
  const guardianCrash = spawn(process.execPath, [new URL('../src/mirror-fetch.mjs', import.meta.url).pathname, '--fetch'], { env: gitEnv(), stdio: ['pipe', 'ignore', 'pipe'] });
  let guardianSaid = '';
  guardianCrash.stderr.on('data', data => { guardianSaid += data; });
  const guardianExit = new Promise(resolve => guardianCrash.once('close', resolve));
  const priorCount = fs.readFileSync(path.join(home, 'causal.jsonl'), 'utf8').trim().split('\n').length;
  // Longer than this test waits for the first write: on a slow machine the fetch gave up before it had started.
  guardianCrash.stdin.end(JSON.stringify({ mirror, url: 'file://' + src, timeoutMs: 6000 }));
  const guardianDeadline = performance.now() + 5000;
  while (fs.readFileSync(path.join(home, 'causal.jsonl'), 'utf8').trim().split('\n').length === priorCount) {
    assert(performance.now() < guardianDeadline, `the fetch never started writing (exit ${guardianCrash.exitCode}): ${guardianSaid.slice(-2000)}`); await delay(10);
  }
  signal(proveOwner(guardianCrash).guardian, 'SIGKILL');
  assert.throws(() => prepareGithubRepo(input, { worker: 'test' }), /already in progress/);
  await guardianExit;
  delete process.env.FETCH_FAULT;
  prepareGithubRepo(input, { worker: 'test' });
  assertRetained();
  console.log('PASS guardian crash retains inherited ownership until Node settles Git');
  // Exercise both death orders and near-simultaneous death. The transport
  // eventually closes its own stream; no test signal settles the actual writer.
  for (const order of ['guardian-first', 'node-first', 'near-simultaneous']) {
    process.env.FETCH_FAULT = 'combined';
    const combined = spawn(process.execPath, [new URL('../src/mirror-fetch.mjs', import.meta.url).pathname, '--fetch'], { env: gitEnv(), stdio: ['pipe','ignore','pipe'] });
    const combinedExit = new Promise(resolve => combined.once('close', resolve));
    const prior = fs.readFileSync(path.join(home, 'causal.jsonl'), 'utf8').trim().split('\n').length;
    combined.stdin.end(JSON.stringify({mirror,url:'file://'+src,timeoutMs:10000}));
    let survivor;
    const deadline = performance.now()+5000;
    while(!survivor) {
      survivor=fs.readFileSync(path.join(home,'causal.jsonl'),'utf8').trim().split('\n').map(JSON.parse)[prior];
      assert(performance.now()<deadline); if(!survivor)await delay(10);
    }
    const {guardian,node}=proveOwner(combined);
    // The parent lookups only find candidates; each must link up to the proven Node.
    const transportPid=observe(survivor.pid)?.parent;
    const anchor=prove(observe(transportPid)?.parent,node);
    const transport=prove(transportPid,anchor);
    try {
      for(const target of [transport,anchor,guardian])signal(target,'SIGSTOP');
      const deaths=order==='node-first'?[node,guardian]:[guardian,node];
      signal(deaths[0],'SIGKILL');
      if(order!=='near-simultaneous')await delay(30);
      signal(deaths[1],'SIGKILL');
      assert(live(survivor.pid),'actual Git writer did not survive injected deaths');
      assert.throws(()=>prepareGithubRepo(input,{worker:'test'}),/already in progress/);
      assert(fs.existsSync(survivor.dir),'cleanup raced live writer');
      console.log('PASS combined-death exclusion',JSON.stringify({order,survivor,transport,anchor,guardian,node}));
    } finally {
      // One that is gone needs no signal; one that stays stopped fails the wait below.
      for(const target of [transport,anchor,guardian])try {signal(target,'SIGCONT');} catch {}
    }
    await combinedExit;
    delete process.env.FETCH_FAULT;
    const recoverUntil=performance.now()+5000;
    while([survivor.pid,transport.pid,anchor.pid].some(live)) {
      assert(performance.now()<recoverUntil,'production lifecycle/transport EOF failed to settle'); await delay(10);
    }
    prepareGithubRepo(input,{worker:'test'}); assertRetained();
    console.log('PASS combined-death recovery without writer kill or lock edits',order);
  }
  // Kill at both publication boundaries of the legacy full-ref API. Admission
  // now fetches immutable pins and intentionally leaves these branch refs alone.
  fetchMirror(mirror, 'file://' + src, process.env, 10000);
  for (const phase of ['publish-before', 'publish-after']) {
    fs.writeFileSync(path.join(src, 'boundary'), phase);
    git('-C', src, 'add', '.'); git('-C', src, 'commit', '-qm', phase);
    const previous = git('-C', mirror, 'rev-parse', 'refs/heads/main');
    const next = git('-C', src, 'rev-parse', 'HEAD');
    process.env.FETCH_FAULT = phase;
    const run = spawn(process.execPath, [new URL('../src/mirror-fetch.mjs', import.meta.url).pathname, '--fetch'], { env: gitEnv(), stdio: ['pipe', 'ignore', 'pipe'] });
    const exited = new Promise(resolve => run.once('close', resolve));
    run.stdin.end(JSON.stringify({ mirror, url: 'file://' + src, timeoutMs: 10000 }));
    const until = performance.now() + 5000;
    while (!fs.existsSync(path.join(home, 'publication'))) {
      assert(performance.now() < until, 'publication boundary not reached'); await delay(10);
    }
    try {
      assert.equal(git('-C', mirror, 'show', next + ':boundary'), phase, 'objects must precede refs');
      assert.equal(git('-C', mirror, 'rev-parse', 'refs/heads/main'), phase === 'publish-before' ? previous : next);
      signal(proveOwner(run).node, 'SIGKILL');
      await exited;
      delete process.env.FETCH_FAULT;
      fetchMirror(mirror, 'file://' + src, process.env, 10000);
      assertRetained();
      assert.equal(git('-C', mirror, 'rev-parse', 'refs/heads/main'), next);
    } finally { run.kill('SIGKILL'); fs.unlinkSync(path.join(home, 'publication')); }
  }
  // Receipt corruption must neither delete private data nor touch mirror packs.
  const receiptPath = mirror + '.fetch-owner.json';
  const receipt = fs.readFileSync(receiptPath);
  const mutexInode = fs.statSync(mirror + '.fetch-mutex').ino;
  for (const contents of [null, Buffer.from('corrupt')]) {
    fs.mkdirSync(mirror + '.fetch-lock');
    fs.writeFileSync(mirror + '.fetch-lock/sentinel', 'preserve');
    if (contents) fs.writeFileSync(receiptPath, contents); else fs.unlinkSync(receiptPath);
    assert.throws(() => prepareGithubRepo(input, { worker: 'test' }), /receipt missing or corrupt/);
    assert.equal(fs.readFileSync(mirror + '.fetch-lock/sentinel', 'utf8'), 'preserve');
    fs.writeFileSync(receiptPath, receipt);
    // Simulated restart: no owner process exists; stale PID/boot data has no authority.
    fs.writeFileSync(mirror + '.fetch-lock/owner.json', JSON.stringify({ pid: process.pid, boot: 'old-boot' }));
    prepareGithubRepo(input, { worker: 'test' });
    assertRetained();
    assert.equal(fs.statSync(mirror + '.fetch-mutex').ino, mutexInode, 'lock inode replaced');
  }
  fs.unlinkSync(receiptPath);
  fs.writeFileSync(receiptPath + '.new', 'interrupted publication');
  prepareGithubRepo(input, { worker: 'test' });
  assertRetained();
  assert(!fs.existsSync(receiptPath + '.new'));
  console.log('PASS publication crash boundaries, receipt fail-safe, restart/PID independence, stable lock inode');
  assert.equal(fs.readFileSync(other, 'utf8'), 'unrelated active output');
  assert.deepEqual(hostConfigs.map(file => fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null), beforeHostConfig);
  console.log('PASS corruption fallback failure, GC policy, timeout child settlement and fail-closed mirror contention');
} finally {
  if (evidence && fs.existsSync(path.join(home, 'causal.jsonl'))) fs.copyFileSync(path.join(home, 'causal.jsonl'), path.join(evidence, process.env.EVIDENCE_LABEL + '-causal.jsonl'));
  fs.rmSync(home, { recursive: true, force: true });
}
