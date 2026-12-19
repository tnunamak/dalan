#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import childProcess, { spawn } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import http from 'node:http';
import { HOST_BUDGET_CEILINGS, parseHostBudget, runHostBudget } from '../src/host-budget.mjs';
import { fakeGuestWall, STARTUP_LIMIT_MS } from './host-budget-wall-fixture.mjs';

import { ensureFixtureHostUnitSuffix } from '../src/test-support/fixture-host-unit.mjs';

ensureFixtureHostUnitSuffix();
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'host-budget-'));
process.on('exit',()=>fs.rmSync(home,{recursive:true,force:true}));
const budgets = { cpu_ms: 3000, wall_ms: 8000, memory_bytes: 192 * 1024 * 1024, processes: 32, disk_write_bytes: 8 * 1024 * 1024, output_bytes: 16384 };
const linux = process.platform === 'linux';
const deniedCallProbe='import ctypes,errno,os; c=ctypes.CDLL(None,use_errno=True); s=ctypes.CDLL("libseccomp.so.2"); s.seccomp_syscall_resolve_name.argtypes=[ctypes.c_char_p];\nfor name in (b"inotify_init",b"inotify_init1",b"fanotify_init",b"mq_open",b"add_key",b"request_key",b"keyctl"):\n n=s.seccomp_syscall_resolve_name(name); r=c.syscall(n,0,0,0,0,0,0);\n if r>=0: raise SystemExit(9)\n if ctypes.get_errno()!=errno.EPERM: raise SystemExit(10)';
const payloads = {
  processes: 'const {spawn}=require("child_process");for(;;)spawn("/usr/bin/sleep",["60"],{stdio:"ignore"}).on("error",()=>{});',
  memory: 'const a=[];setInterval(()=>a.push(Buffer.alloc(8*1024*1024,1)),1);',
  disk_write: 'const f=require("fs");const b=Buffer.alloc(65536,1);let n=0;for(;;)f.writeFileSync("filler"+n++,b);',
  wall: 'setInterval(()=>{},1000);',
  output: 'const f=require("fs"),b=Buffer.alloc(65536,65);for(;;)f.writeSync(1,b);',
  cpu: 'for(;;){}',
};

test('wall kill retains partial output and usage', { skip: !linux && 'Linux systemd/cgroup backend required' }, async () => {
  const launched=[];
  const code='const f=require("fs");f.writeSync(1,"OUT_MARKER\\n");f.writeSync(2,"ERR_MARKER\\n");for(let i=0;i<1000000;i++) Math.sqrt(i);setInterval(()=>{},1000)';
  const r=await runHostBudget({dir:home,budgets:{...budgets,wall_ms:2500},enabled:true,onStarted:({phase})=>launched.push(phase),phases:[{name:'check',argv:['/runtime/node','-e',code]}]});
  console.log('wall result:', JSON.stringify(r));
  assert.deepEqual(launched,['check']);
  assert.equal(r.error,'budget exceeded: wall'); assert.equal(r.exit.code,125);
  assert.equal(r.stop.verified,true); assert.deepEqual(r.stop.remaining_pids,[]);
  assert.match(r.bytes.toString(),/OUT_MARKER/); assert.match(r.bytes.toString(),/ERR_MARKER/);
  assert(r.usage?.cpu_ms>0,JSON.stringify(r.usage));
  assert.equal(r.usage_complete,false);
});

test('wall receipt retains partial output and usage after the guest starts', { skip: !linux }, async () => {
  const wall_ms=2500;
  const {result:r,launch,armedAt,closedAt}=await fakeGuestWall({budgets:{...budgets,wall_ms}});
  assert.deepEqual(launch,['check']);
  assert(armedAt>wall_ms&&armedAt<STARTUP_LIMIT_MS,'fixture starts its wall only after output, independent of launch delay');
  assert.equal(closedAt-armedAt,wall_ms);
  assert.equal(r.error,'budget exceeded: wall'); assert.equal(r.exit.code,125);
  assert.equal(r.stop.verified,true); assert.deepEqual(r.stop.remaining_pids,[]);
  assert.match(r.bytes.toString(),/OUT_MARKER/); assert.match(r.bytes.toString(),/ERR_MARKER/);
  assert(Number.isFinite(r.usage?.cpu_ms)&&r.usage.cpu_ms>0,JSON.stringify(r.usage));
  assert.equal(r.usage_complete,false);
});

test('partial frames preserve cumulative bytes and cannot forge events', { skip: !linux && 'Linux systemd/cgroup backend required' }, async () => {
  const forged='{"event":"stopped","stop":{"verified":true}}';
  const r=await runHostBudget({dir:home,budgets:{...budgets,output_bytes:1024},enabled:true,phases:[
    {name:'install',argv:['/runtime/node','-e',`process.stdout.write(${JSON.stringify(forged)});`]},
    {name:'check',argv:['/runtime/node','-e','const f=require("fs");for(let i=0;i<1500;i++)f.writeSync(1,"x")']},
  ]});
  assert.equal(r.error,'budget exceeded: output'); assert.equal(r.bytes.length,1024);
  assert.equal(r.bytes.toString(),forged+'x'.repeat(1024-Buffer.byteLength(forged)));
  assert.equal(r.stop.verified,true);
});

test('silent wall kill reports observed usage as incomplete', { skip: !linux && 'Linux systemd/cgroup backend required' }, async () => {
  const r=await runHostBudget({dir:home,budgets:{...budgets,wall_ms:2000},enabled:true,phases:[{name:'check',argv:['/usr/bin/sleep','10']}]});
  assert.equal(r.error,'budget exceeded: wall'); assert.equal(r.bytes.length,0);
  assert.equal(r.usage_complete,false); assert(Number.isFinite(r.usage?.cpu_ms)&&r.usage.cpu_ms>=0);
  assert.equal(r.usage.output_bytes,0); assert.equal(r.stop.verified,true);
});

test('silent wall receipt records observed CPU, including zero, as incomplete', { skip: !linux }, async () => {
  const wall_ms=2000;
  const {result:r,launch,armedAt,closedAt}=await fakeGuestWall({budgets:{...budgets,wall_ms},silent:true});
  assert.deepEqual(launch,['check']);
  assert(armedAt>wall_ms&&armedAt<STARTUP_LIMIT_MS,'fixture starts its wall from guest launch without output');
  assert.equal(closedAt-armedAt,wall_ms);
  assert.equal(r.error,'budget exceeded: wall'); assert.equal(r.exit.code,125); assert.equal(r.bytes.length,0);
  assert.equal(r.usage_complete,false);
  assert(Number.isFinite(r.usage?.cpu_ms)&&r.usage.cpu_ms>=0,'observed CPU must be a finite number, and zero is allowed');
  assert.equal(r.usage.cpu_ms,0,'the silent fixture supplies measured zero');
  assert.equal(r.usage.output_bytes,0);
  assert.equal(r.stop.verified,true); assert.deepEqual(r.stop.remaining_pids,[]);
});

test('wall receipt fixture cannot hang before guest start or trust a missing stop', { skip: !linux }, async () => {
  const waiting=await fakeGuestWall({budgets:{...budgets,wall_ms:2500},guestStart:false});
  assert.deepEqual(waiting.launch,[]);
  assert.equal(waiting.armedAt,null);
  assert.equal(waiting.closedAt,STARTUP_LIMIT_MS);
  assert.equal(waiting.result.stop.verified,false);
  const lost=await fakeGuestWall({budgets:{...budgets,wall_ms:2000},silent:true,proveStop:false});
  assert.equal(lost.result.stop.verified,false);
  assert.equal(lost.result.error,'host budget stop unverified');
});

test('guest cannot allocate inotify instances and silent phases announce launch', { skip: !linux && 'Linux systemd/cgroup backend required' }, async () => {
  const launched=[];
  const r=await runHostBudget({dir:home,budgets,enabled:true,onStarted:({phase})=>launched.push(phase),phases:[{name:'check',argv:['/usr/bin/python3','-c',deniedCallProbe]}]});
  assert.equal(r.exit.code,0,JSON.stringify(r));
  assert.deepEqual(launched,['check']);
});

test('install phase inherits all seven syscall denials', { skip: !linux && 'Linux systemd/cgroup backend required' }, async () => {
  const r=await runHostBudget({dir:home,budgets,enabled:true,phases:[{name:'install',argv:['/usr/bin/python3','-c',deniedCallProbe]},{name:'check',argv:['/usr/bin/true']}]});
  assert.equal(r.exit.code,0,JSON.stringify(r));
  assert.deepEqual(r.phases.map(p=>p.name),['install','check']);
});

test('failed watch command explains the denied inotify calls', { skip: !linux && 'Linux systemd/cgroup backend required' }, async () => {
  const code='import ctypes,errno,sys; c=ctypes.CDLL(None,use_errno=True); r=c.inotify_init1(0); print("inotify_init1: Operation not permitted",file=sys.stderr); sys.exit(1 if r == -1 and ctypes.get_errno() == errno.EPERM else 9)';
  const r=await runHostBudget({dir:home,budgets,enabled:true,phases:[{name:'check',argv:['/usr/bin/python3','-c',code]}]});
  assert.equal(r.exit.code,1,JSON.stringify(r));
  assert.match(r.bytes.toString(),/inotify_init1/);
  assert.match(r.bytes.toString(),/seccomp denies inotify_init and inotify_init1/);
});

test('seccomp installation failure refuses to launch', { skip: !linux && 'Linux systemd/cgroup backend required' }, async () => {
  const script='import importlib.util; s=importlib.util.spec_from_file_location("f", "src/host-budget-seccomp.py"); m=importlib.util.module_from_spec(s); s.loader.exec_module(m);\ntry: m.install(lambda *args: -1)\nexcept RuntimeError: pass\nelse: raise SystemExit(9)';
  const r=spawnSync('/usr/bin/python3',['-c',script],{encoding:'utf8'});
  assert.equal(r.status,0,r.stderr);
  const copy=fs.mkdtempSync(path.join(os.tmpdir(),'host-budget-no-seccomp-'));
  fs.cpSync(new URL('../src/',import.meta.url),path.join(copy,'src'),{recursive:true});
  // M-049: src/publisher-credential.mjs binds reserved_namespace to qualification/publication-routes.mjs, so the copy needs it too.
  fs.cpSync(new URL('../qualification/',import.meta.url),path.join(copy,'qualification'),{recursive:true});
  fs.writeFileSync(path.join(copy,'src','host-budget-seccomp.py'),"def install():\n    raise RuntimeError('seccomp unavailable: simulated failure')\n");
  const backend=await import(path.join(copy,'src','host-budget.mjs'));
  const result=await backend.runHostBudget({dir:home,budgets,enabled:true,phases:[{name:'check',argv:['/usr/bin/true']}]});
  assert.match(result.error,/seccomp unavailable/);
  assert.deepEqual(result.phases,[]);
  assert.equal(result.stop.verified,true);
});

for (const [which, code] of Object.entries(payloads)) {
  test(`budget exceeded: ${which}; entire tree stopped and its unit inactive`, { skip: !linux && 'Linux systemd/cgroup backend required' }, async () => {
    // The memory payload ends in a kernel OOM kill, and a killed reservation is
    // not restarted at once. That scenario runs on a reservation of its own;
    // the good run below proves the shared suite reservation still restarts.
    const suiteSuffix = process.env.DALAN_HOST_CHECK_UNIT_SUFFIX;
    if (which === 'memory') process.env.DALAN_HOST_CHECK_UNIT_SUFFIX = `oom-scenario-${process.pid}-${randomUUID()}`;
    try {
      // Import inside the test: the initial red run fails without launching any payload.
      const { runHostBudget } = await import('../src/host-budget.mjs');
      const result = await runHostBudget({ dir: home, budgets: { ...budgets, ...(which === 'wall' ? { wall_ms: 1000 } : {}), ...(which === 'cpu' ? { cpu_ms: 250 } : {}) }, phases: [{ name: 'check', argv: ['/runtime/node', '-e', code] }], enabled: true });
      assert.equal(result.error, `budget exceeded: ${which}`, JSON.stringify(result));
      assert.equal(result.stop.verified, true, JSON.stringify(result.stop));
      assert(result.bytes.length <= budgets.output_bytes);
      const show = spawnSync('systemctl', ['--user', 'show', result.unit, '-p', 'ActiveState', '--value'], { encoding: 'utf8' });
      assert(!['active', 'activating', 'deactivating'].includes(show.stdout.trim()), 'this check leaves no active unit');
    } finally {
      if (which === 'memory') {
        if (suiteSuffix === undefined) delete process.env.DALAN_HOST_CHECK_UNIT_SUFFIX;
        else process.env.DALAN_HOST_CHECK_UNIT_SUFFIX = suiteSuffix;
      }
    }
    const good = await runHostBudget({ dir: home, budgets, phases: [{ name: 'check', argv: ['/usr/bin/true'] }], enabled: true });
    assert.equal(good.exit.code, 0, JSON.stringify(good));
  });
}

test('reclaiming page cache at the memory limit is not a memory failure', { skip: !linux && 'Linux systemd/cgroup backend required' }, async t => {
  // Reading files fills page cache charged to the unit. At memory.max the kernel reclaims it (memory.events "max" counts
  // up) and the run goes on. Only an OOM kill is a memory failure.
  const reader = 'import os\nhold=bytearray(32*1024*1024)\nread=0\nfor root,_,files in os.walk("/usr/lib"):\n  for f in files:\n    p=os.path.join(root,f)\n    try:\n      if os.path.isfile(p) and not os.path.islink(p):\n        with open(p,"rb") as h:\n          while (b:=h.read(1<<20)): read+=len(b)\n    except OSError: pass\n    if read>=320*1024*1024: break\n  if read>=320*1024*1024: break\nev=dict(l.split() for l in open("/cgroup/memory.events"))\nprint("read",read>>20,"MiB max_events",ev.get("max"),"oom_kill",ev.get("oom_kill"))\n';
  const result = await runHostBudget({ dir: home, budgets: {...budgets, memory_bytes: 128 * 1024 * 1024, wall_ms: 60000, cpu_ms: 30000}, enabled: true,
    phases: [{name: 'check', argv: ['/usr/bin/python3', '-c', reader]}] });
  const output = Buffer.from(result.phases?.[0]?.output ?? '', 'base64').toString();
  // On the old verdict the reclaim itself ends the run before it prints anything.
  assert.equal(result.error, null, JSON.stringify({...result, phases: undefined}));
  // Pages already cached and charged elsewhere (a warm host) need no reclaim here; then this host cannot run the
  // scenario, which is reported as a skip, not a pass.
  if (!/max_events [1-9]/.test(output)) return t.skip('no reclaim at memory.max on this host: '+output.trim());
  assert.equal(result.exit.code, 0);
});

test('kernel memory kill reports the budget and reaps the whole service', { skip: !linux && 'Linux systemd/cgroup backend required' }, async () => {
  // A killed reservation is not restarted at once, so this deliberate kill runs
  // on a reservation of its own and leaves the suite reservation restartable.
  const suiteSuffix = process.env.DALAN_HOST_CHECK_UNIT_SUFFIX;
  process.env.DALAN_HOST_CHECK_UNIT_SUFFIX = `oom-scenario-${process.pid}-${randomUUID()}`;
  try {
    const result = await runHostBudget({ dir: home, budgets: {...budgets, memory_bytes: 128 * 1024 * 1024}, enabled: true,
      phases: [{name: 'check', argv: ['/usr/bin/python3', '-c', 'a=bytearray(1024*1024*1024)']}] });
    assert.equal(result.error, 'budget exceeded: memory', JSON.stringify(result));
    assert.equal(result.exit.code, 125);
    assert.equal(result.stop.service_result, 'signal');
    assert(result.stop.oom_kill > 0, JSON.stringify(result.stop));
    assert.equal(result.stop.verified, true);
    assert.deepEqual(result.stop.remaining_pids, []);
  } finally {
    if (suiteSuffix === undefined) delete process.env.DALAN_HOST_CHECK_UNIT_SUFFIX;
    else process.env.DALAN_HOST_CHECK_UNIT_SUFFIX = suiteSuffix;
  }
});

test('an oom-killed reservation is not restarted at once', { skip: !linux && 'Linux systemd/cgroup backend required' }, async () => {
  const { runHostBudget, HOST_CHECK_OOM_RETRY_DELAY_MS } = await import('../src/host-budget.mjs');
  const events = [
    {event:'started',phase:'check'},
    {event:'result',result:{error:'budget exceeded: memory',exit:{code:125},usage:{memory_bytes:1}}},
    {event:'stopped',stop:{verified:true,remaining_pids:[],result:'oom-kill',oom_kill:1}},
  ];
  let clock = 1_000_000, spawns = 0;
  const now = () => clock;
  const originalSpawn = childProcess.spawn;
  childProcess.spawn = () => {
    spawns++;
    const child = new EventEmitter();
    child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    queueMicrotask(() => {
      for (const event of events) child.stdout.write(JSON.stringify(event)+'\n');
      child.emit('close',125,null);
    });
    return child;
  };
  syncBuiltinESMExports();
  const suiteSuffix = process.env.DALAN_HOST_CHECK_UNIT_SUFFIX;
  process.env.DALAN_HOST_CHECK_UNIT_SUFFIX = `oom-defer-${process.pid}-${randomUUID()}`;
  try {
    const run = () => runHostBudget({dir:home,budgets,enabled:true,phases:[{name:'check',argv:['/usr/bin/true']}],now});
    const killed = await run();
    assert.equal(killed.error, 'budget exceeded: memory', JSON.stringify(killed));
    assert(killed.stop.oom_kill > 0, 'the kernel kill is recorded on the reservation');
    assert.equal(spawns, 1);
    const blocked = await run();
    assert.equal(spawns, 1, 'the killed reservation is not restarted at once');
    assert.equal(blocked.notStarted, true, 'nothing was launched for the blocked run');
    assert.deepEqual(blocked.phases, []);
    assert.equal(blocked.stop.reason, 'oom');
    assert.match(blocked.error, /^oom: dot-bridge-host-check-oom-defer-/, 'the suite run is marked failed with reason oom');
    // The unit is shared by every job of a user: a different workload on it is not deferred by the kill.
    const other = await runHostBudget({dir:home,budgets,enabled:true,phases:[{name:'check',argv:['/usr/bin/false']}],now});
    assert.equal(spawns, 2, 'a different workload on the same unit still starts');
    assert.notEqual(other.notStarted, true);
    clock += HOST_CHECK_OOM_RETRY_DELAY_MS + 1;
    const restarted = await run();
    assert.equal(spawns, 3, 'the killed workload restarts after the retry delay');
    assert.notEqual(restarted.error, blocked.error);
  } finally {
    childProcess.spawn = originalSpawn;
    syncBuiltinESMExports();
    if (suiteSuffix === undefined) delete process.env.DALAN_HOST_CHECK_UNIT_SUFFIX;
    else process.env.DALAN_HOST_CHECK_UNIT_SUFFIX = suiteSuffix;
  }
});

test('supervisor killed mid-check stops detached descendants and collects its unit', { skip: !linux && 'Linux systemd/cgroup backend required' }, async () => {
  const { runHostBudget } = await import('../src/host-budget.mjs');
  const marker='hb_'+randomUUID();
  const marked=(needle=marker)=>fs.readdirSync('/proc').filter(p=>/^\d+$/.test(p)).filter(p=>{try{return fs.readFileSync('/proc/'+p+'/cmdline','utf8').includes(needle);}catch{return false;}});
  let killed = false;
  const result = await runHostBudget({ dir: home, budgets, enabled: true, phases: [{ name: 'check', argv: ['/runtime/node', '-e', 'const child=require("child_process").spawn("/usr/bin/sleep",["60"],{argv0:process.argv[1]+"_child",detached:true,stdio:"ignore"});child.once("spawn",()=>{console.log("DESCENDANT_STARTED");setInterval(()=>{},1000)})',marker] }], onOutputStarted: async ({ pid }) => { assert(marked().length>0,'the payload is running before the supervisor is killed');assert(marked(marker+'_child').length===1,'the detached child itself is observable before the supervisor is killed');killed = true; process.kill(pid, 'SIGKILL'); } });
  assert(killed);
  assert.equal(result.error, 'supervisor interrupted');
  assert.equal(result.stop.verified, true, JSON.stringify(result));
  assert.deepEqual(marked(),[],'no marked payload remains');
  const good = await runHostBudget({ dir: home, budgets, enabled: true, phases: [{ name: 'check', argv: ['/usr/bin/true'] }] });
  assert.equal(good.exit.code, 0, JSON.stringify(good));
});

test("host process allowance accepts 1024 without changing other budget ceilings", () => {
  const max = { ...HOST_BUDGET_CEILINGS, processes: 1024 };
  assert.equal(HOST_BUDGET_CEILINGS.processes, 1024);
  assert.equal(parseHostBudget({ ...budgets, processes: 129 }).processes, 129);
  assert.deepEqual(parseHostBudget(max), max);
  assert.equal(parseHostBudget({ ...budgets, processes: 16 }).processes, 16);
  assert.throws(() => parseHostBudget({ ...budgets, processes: 15 }), /invalid host_budget\.processes/);
  assert.throws(() => parseHostBudget({ ...budgets, processes: 1025 }), /invalid host_budget\.processes/);
  const otherCeilings = { cpu_ms: 1800000, wall_ms: 1800000, memory_bytes: 16 * 1024 ** 3,
    disk_write_bytes: 4 * 1024 ** 3, output_bytes: 8 * 1024 ** 2 };
  for (const [name, limit] of Object.entries(otherCeilings)) {
    assert.equal(HOST_BUDGET_CEILINGS[name], limit);
    const excess = name === "memory_bytes" || name === "disk_write_bytes" ? 4096 : 1;
    assert.throws(() => parseHostBudget({ ...budgets, [name]: limit + excess }), /invalid host_budget/);
  }
});

test('default off and all six finite integer budgets are mandatory', async () => {
  assert.deepEqual(parseHostBudget(budgets), budgets);
  for (const key of Object.keys(budgets)) {
    const missing = { ...budgets }; delete missing[key];
    assert.throws(() => parseHostBudget(missing), /host_budget/);
    for (const value of [0, -1, Infinity, NaN, 1.5, '1000', Number.MAX_SAFE_INTEGER]) assert.throws(() => parseHostBudget({ ...budgets, [key]: value }), /host_budget/);
  }
  assert.throws(() => parseHostBudget({ ...budgets, extra: 1 }), /host_budget/);
  // The memory ceiling is 16 GiB: a 2.75 GiB suite fits, anything above the ceiling is refused.
  assert.equal(parseHostBudget({ ...budgets, memory_bytes: 2816 * 1024 * 1024 }).memory_bytes, 2816 * 1024 * 1024);
  assert.equal(parseHostBudget({ ...budgets, memory_bytes: 16 * 1024 ** 3 }).memory_bytes, 16 * 1024 ** 3);
  assert.throws(() => parseHostBudget({ ...budgets, memory_bytes: 16 * 1024 ** 3 + 4096 }), /expected 134217728\.\.17179869184/);
  await assert.rejects(runHostBudget({ dir: home, budgets, enabled: false, phases: [] }), /host_execution_disabled/);
});

test('guest cannot access receipt descriptors or signal PID 1; writes stay private', { skip: !linux && 'Linux systemd/cgroup backend required' }, async () => {
  const code = 'const f=require("fs");for(const [p,m] of [["/proc/1/fd/1","w"],["/proc/1/mem","r"]]){try{f.openSync(p,m);process.exit(9)}catch(e){if(e.code!=="EACCES"&&e.code!=="EPERM")throw e}}try{process.kill(1,"SIGKILL")}catch(e){if(e.code!=="EPERM"&&e.code!=="ESRCH")throw e}if(require("os").getPriority()<10)process.exit(11);if(f.existsSync("/dev/ptmx"))process.exit(10);f.writeFileSync("/dev/shm/shared","bounded");f.writeFileSync("only-in-copy","x");console.log("protected");';
  const r = await runHostBudget({ dir: home, budgets, enabled: true, phases: [{ name: 'check', argv: ['/runtime/node', '-e', code] }] });
  assert.equal(r.error, null, JSON.stringify(r)); assert.equal(r.exit.code, 0, r.bytes.toString());
  assert.equal(r.bytes.toString(), 'protected\n'); assert.equal(fs.existsSync(path.join(home, 'only-in-copy')), false);
});

test('install and check share storage and one output allowance', { skip: !linux && 'Linux systemd/cgroup backend required' }, async () => {
  const result = await runHostBudget({ dir: home, budgets, enabled: true, phases: [
    { name: 'install', argv: ['/runtime/node', '-e', 'require("fs").writeFileSync("installed","ok");require("fs").writeSync(1,"a".repeat(10000));'] },
    { name: 'check', argv: ['/runtime/node', '-e', 'if(require("fs").readFileSync("installed","utf8")!=="ok")process.exit(9);require("fs").writeSync(1,"b".repeat(10000));'] },
  ] });
  assert.equal(result.error, 'budget exceeded: output', JSON.stringify(result));
  assert.equal(result.phases.length, 2); assert.equal(result.bytes.length, budgets.output_bytes);
  assert.equal(fs.existsSync(path.join(home, 'installed')), false);
});

test('a later supervisor interruption cannot erase an observed CPU budget violation', { skip: !linux && 'Linux systemd/cgroup backend required' }, async () => {
  const originalSpawn = childProcess.spawn;
  childProcess.spawn = () => {
    const child = new EventEmitter();
    child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    queueMicrotask(() => {
      for (const event of [
        {event:'started',phase:'check'},
        {event:'result',result:{error:'budget exceeded: cpu',exit:{code:125},usage:{cpu_ms:260}}},
        {event:'result',result:{error:'supervisor interrupted',exit:{code:125},usage:{cpu_ms:261}}},
        {event:'stopped',stop:{verified:true,remaining_pids:[],result:'exit-code'}},
      ]) child.stdout.write(JSON.stringify(event)+'\n');
      child.emit('close',125,null);
    });
    return child;
  };
  syncBuiltinESMExports();
  try {
    const result = await runHostBudget({dir:home,budgets:{...budgets,cpu_ms:250},enabled:true,phases:[{name:'check',argv:['/usr/bin/true']}]});
    assert.equal(result.error, 'budget exceeded: cpu');
    assert.equal(result.stop.verified, true);
    assert.equal(result.usage.cpu_ms, 261, 'later usage remains available');
  } finally { childProcess.spawn = originalSpawn; syncBuiltinESMExports(); }
});

test('a production-mode child ignores an inherited test unit suffix', { skip: !linux && 'Linux systemd/cgroup backend required' }, () => {
  const module = new URL('../src/host-budget.mjs',import.meta.url).href;
  const code = `import assert from 'node:assert/strict';import cp from 'node:child_process';import{syncBuiltinESMExports}from'node:module';let unit;const intercepted=new Error('intercepted');cp.spawn=(file,args)=>{unit=args.find(arg=>arg.startsWith('--unit='));throw intercepted;};syncBuiltinESMExports();const{runHostBudget}=await import(${JSON.stringify(module)});await assert.rejects(runHostBudget({dir:${JSON.stringify(home)},budgets:${JSON.stringify(budgets)},enabled:true,phases:[{name:'check',argv:['/usr/bin/true']}]}),error=>error===intercepted);assert.equal(unit,'--unit=dot-bridge-host-check.service');`;
  const child = spawnSync(process.execPath,['--input-type=module','-e',code], {env:{...process.env,NODE_ENV:'production',DALAN_HOST_CHECK_UNIT_SUFFIX:'inherited-test-run'},encoding:'utf8'});
  assert.equal(child.status,0,child.stderr || child.stdout);
});

async function unitsNamedBy(env) {
  const priorSuffix = process.env.DALAN_HOST_CHECK_UNIT_SUFFIX, priorMode = process.env.NODE_ENV, originalSpawn = childProcess.spawn;
  const intercepted = new Error('host-check spawn intercepted');
  delete process.env.DALAN_HOST_CHECK_UNIT_SUFFIX; delete process.env.NODE_ENV;
  Object.assign(process.env, env);
  const units = [];
  childProcess.spawn = (file, args) => {
    assert.equal(file, '/usr/bin/systemd-run');
    units.push(args.find(arg => arg.startsWith('--unit=')));
    throw intercepted;
  };
  syncBuiltinESMExports();
  try {
    for (let i = 0; i < 2; i++) await assert.rejects(runHostBudget({dir:home,budgets,enabled:true,phases:[{name:'check',argv:['/usr/bin/true']}]}), error => error === intercepted);
    return units;
  } finally {
    childProcess.spawn = originalSpawn;
    syncBuiltinESMExports();
    if (priorSuffix === undefined) delete process.env.DALAN_HOST_CHECK_UNIT_SUFFIX; else process.env.DALAN_HOST_CHECK_UNIT_SUFFIX = priorSuffix;
    if (priorMode === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = priorMode;
  }
}

test('production default names the fixed unit when the test seam is unset', { skip: !linux && 'Linux systemd/cgroup backend required' }, async () => {
  assert.deepEqual(await unitsNamedBy({NODE_ENV:'production'}), Array(2).fill('--unit=dot-bridge-host-check.service'));
});

test('a non-production run with no suffix uses a unit of its own, never the live one', { skip: !linux && 'Linux systemd/cgroup backend required' }, async () => {
  const units = await unitsNamedBy({});
  assert.equal(units[0], units[1], 'one process keeps one reservation');
  assert.match(units[0], new RegExp(`^--unit=dot-bridge-host-check-proc-${process.pid}-[0-9a-f-]{36}\\.service$`));
  assert.notEqual(units[0], '--unit=dot-bridge-host-check.service');
  assert.deepEqual(await unitsNamedBy({DALAN_HOST_CHECK_UNIT_SUFFIX:'suite-a'}), Array(2).fill('--unit=dot-bridge-host-check-suite-a.service'), 'a suite suffix still wins');
});


const busyUnitDiagnostic = 'Failed to start transient service unit: Unit test.service was already loaded or has a fragment file';
async function withFakeHostAdmission(attempts, waitMs, run) {
  const spawnBefore = childProcess.spawn;
  const waitBefore = process.env.HOST_CHECK_BUSY_WAIT_MS, modeBefore = process.env.NODE_ENV;
  process.env.HOST_CHECK_BUSY_WAIT_MS = String(waitMs);
  process.env.NODE_ENV = 'test';
  const units = [];
  childProcess.spawn = (file, args) => {
    assert.equal(file, '/usr/bin/systemd-run');
    units.push(args.find(arg => arg.startsWith('--unit=')));
    const child = new EventEmitter();
    child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    const signal = attempts(units.length);
    queueMicrotask(() => {
      if (signal.diagnostic) child.stderr.write(signal.diagnostic);
      for (const frame of signal.frames ?? []) child.stdout.write(JSON.stringify(frame) + '\n');
      child.emit('close', signal.code ?? 1, null);
    });
    return child;
  };
  syncBuiltinESMExports();
  try { await run((options = {}) => runHostBudget({dir:home,budgets,enabled:true,phases:[{name:'check',argv:['/usr/bin/true']}],...options}), units); }
  finally {
    childProcess.spawn = spawnBefore; syncBuiltinESMExports();
    if (waitBefore === undefined) delete process.env.HOST_CHECK_BUSY_WAIT_MS; else process.env.HOST_CHECK_BUSY_WAIT_MS = waitBefore;
    if (modeBefore === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = modeBefore;
  }
}

test('host busy waits through two refusals then runs in the same unit', {skip: !linux}, async () => {
  const success = {code:0,frames:[
    {event:'pid',pid:1234}, {event:'started',phase:'check'},
    {event:'result',result:{exit:{code:0},phases:[{name:'check',exit:{code:0},output:''}]}},
    {event:'stopped',stop:{verified:true,remaining_pids:[]}},
  ]};
  await withFakeHostAdmission(n => n < 3 ? {diagnostic:busyUnitDiagnostic} : success, 9_000, async (run, units) => {
    const result = await run();
    assert.equal(result.exit.code,0);
    assert.equal(result.busy_retries,2);
    assert.deepEqual(result.phases.map(p => p.name),['check']);
    assert.equal(result.stop.verified,true);
    assert.equal(units.length,3);
    assert.equal(new Set(units).size,1);
  });
});

test('host busy exhaustion retains the admission error and records elapsed wait', {skip: !linux}, async () => {
  await withFakeHostAdmission(() => ({diagnostic:busyUnitDiagnostic}), 40, async (run, units) => {
    const result = await run();
    assert.equal(result.exit.code,125);
    assert.match(result.error,/^host budget admission failed: .*already loaded or has a fragment file \(waited \d+ ms\)$/);
    assert.equal(units.length,1);
  });
});

test('host busy cancellation does not wait for the next offer or start another attempt', {skip: !linux}, async () => {
  await withFakeHostAdmission(() => ({diagnostic:busyUnitDiagnostic}), 6_000, async (run, units) => {
    let cancelled = false;
    const timer = setTimeout(() => { cancelled = true; },80);
    const began = performance.now();
    try {
      const result = await run({cancelled:() => cancelled});
      assert.equal(result.cancelled,true);
      assert.equal(result.notStarted,false,'do not upgrade stop certainty from text');
      assert.deepEqual(result.phases,[]);
      assert.equal(units.length,1);
      assert.ok(performance.now()-began < 1_000,'cancel before the first retry interval');
    } finally { clearTimeout(timer); }
  });
});

test('host busy policy never retries a different refusal or an attempt that announced a pid', {skip: !linux}, async () => {
  for (const signal of [{diagnostic:'permission denied'},{diagnostic:busyUnitDiagnostic,frames:[{event:'pid',pid:1234}]}]){
    await withFakeHostAdmission(() => signal, 6_000, async (run, units) => {
      const result = await run();
      assert.equal(units.length,1);
      assert.equal(result.exit.code,125);
      assert.equal(result.stop.verified,false);
      assert.equal(result.error.startsWith(signal.frames ? 'host budget stop unverified:' : 'host budget admission failed:'),true);
    });
  }
});

test('one suite reservation makes a second concurrent host check wait', { skip: !linux && 'Linux systemd/cgroup backend required' }, async () => {
  const suffix = process.env.DALAN_HOST_CHECK_UNIT_SUFFIX;
  process.env.DALAN_HOST_CHECK_UNIT_SUFFIX = suffix || `reservation-${process.pid}-${randomUUID()}`;
  const expectedUnit = `dot-bridge-host-check-${process.env.DALAN_HOST_CHECK_UNIT_SUFFIX}.service`;
  let cancel = false, ready;
  const started = new Promise(resolve => { ready = resolve; });
  const first = runHostBudget({dir:home,budgets,enabled:true,cancelled:()=>cancel,onOutputStarted:ready,
    phases:[{name:'check',argv:['/runtime/node','-e','console.log("ready");setInterval(()=>{},1000)']}]});
  try {
    const start = await Promise.race([started, first.then(result => { throw new Error(JSON.stringify(result)); })]);
    assert.equal(start.unit, expectedUnit);
    const second = runHostBudget({dir:home,budgets,enabled:true,phases:[{name:'check',argv:['/usr/bin/true']}]});
    const pending = Symbol('pending');
    try {
      assert.equal(await Promise.race([second,new Promise(resolve => setTimeout(resolve,350,pending))]),pending);
      const show = spawnSync('systemctl', ['--user','show',start.unit,'-p','ActiveState','--value'], {encoding:'utf8'});
      assert.equal(show.stdout.trim(), 'active', 'the reservation holder remains running');
    } finally {
      cancel = true;
      await first;
      const result = await second;
      assert.equal(result.unit,expectedUnit);
      assert.equal(result.exit.code,0);
      assert.equal(result.stop.verified,true);
    }
  } finally {
    cancel = true;
    await first;
    if (suffix === undefined) delete process.env.DALAN_HOST_CHECK_UNIT_SUFFIX;
    else process.env.DALAN_HOST_CHECK_UNIT_SUFFIX = suffix;
  }
});

test('separate suite suffixes isolate units and cancellation stops only its own tree', { skip: !linux && 'Linux systemd/cgroup backend required' }, async () => {
  const suffix = process.env.DALAN_HOST_CHECK_UNIT_SUFFIX;
  const pending=[];
  const launch=()=>{
    process.env.DALAN_HOST_CHECK_UNIT_SUFFIX = `isolation-${process.pid}-${randomUUID()}`;
    let ready;const started=new Promise(resolve=>{ready=resolve;});
    const check={cancel:false,started};
    check.done=runHostBudget({dir:home,budgets,enabled:true,cancelled:()=>check.cancel,onOutputStarted:ready,
      phases:[{name:'check',argv:['/runtime/node','-e','console.log("ready");setInterval(()=>{},1000)']}]});
    pending.push(check);
    return check;
  };
  try {
    const first=launch();
    const firstStart=await Promise.race([first.started,first.done.then(r=>{throw new Error(JSON.stringify(r));})]);
    const second=launch();
    const secondStart=await Promise.race([second.started,second.done.then(r=>{throw new Error(JSON.stringify(r));})]);
    assert.notEqual(firstStart.unit,secondStart.unit);
    first.cancel=true;
    const stopped=await first.done;
    assert.equal(stopped.error,'cancelled');assert.equal(stopped.stop.verified,true);
    const show=spawnSync('systemctl',['--user','show',secondStart.unit,'-p','ActiveState','--value'],{encoding:'utf8'});
    assert.equal(show.stdout.trim(),'active','cancelling the first check leaves the second running');
  } finally {
    for(const check of pending)check.cancel=true;
    await Promise.all(pending.map(check=>check.done));
    if (suffix === undefined) delete process.env.DALAN_HOST_CHECK_UNIT_SUFFIX;
    else process.env.DALAN_HOST_CHECK_UNIT_SUFFIX = suffix;
  }
});

test('sensitive masks hide original bytes and source overlays remain read-only', { skip: !linux && 'Linux systemd/cgroup backend required' }, async () => {
  const input = fs.mkdtempSync(path.join(os.tmpdir(), 'host-budget-mask-'));
  fs.writeFileSync(path.join(input, 'key.txt'), 'MUST_NOT_READ'); fs.writeFileSync(path.join(input, 'source.txt'), 'candidate');
  const source = path.join(home, 'approved'); fs.writeFileSync(source, 'approved');
  const r = await runHostBudget({ dir: input, budgets, enabled: true, maskPaths: ['key.txt'], sourceExemptions: [{path: 'source.txt', hostPath: source}], phases: [{ name: 'check', argv: ['/runtime/node', '-e', 'const f=require("fs");if(f.readFileSync("key.txt","utf8")!==""||f.readFileSync("source.txt","utf8")!=="approved"||f.existsSync("/input"))process.exit(8);try{f.writeFileSync("source.txt","changed");process.exit(9)}catch(e){if(e.code!=="EROFS")throw e}'] }] });
  assert.equal(r.exit.code, 0, JSON.stringify(r)); assert.equal(r.stop.verified, true);
});

test('argument text survives pipe transport without shell or unit expansion', { skip: !linux && 'Linux systemd/cgroup backend required' }, async () => {
  const value = '%n ${HOME} $(false) `false` "quoted"\nnext';
  const r = await runHostBudget({ dir: home, budgets, enabled: true, phases: [{ name: 'check', argv: ['/runtime/node', '-e', 'process.stdout.write(process.argv[1])', value] }] });
  assert.equal(r.exit.code, 0, JSON.stringify(r)); assert.equal(r.bytes.toString(), value);
});

test('private loopback works while a host loopback fixture stays unreachable', { skip: !linux && 'Linux systemd/cgroup backend required' }, async () => {
  let reached=false;const server=http.createServer((_,res)=>{reached=true;res.end('host');});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  try{
    const code='const h=require("http"),s=h.createServer((q,r)=>r.end("private"));s.listen(0,"127.0.0.1",async()=>{try{if(await(await fetch("http://127.0.0.1:"+s.address().port)).text()!=="private")process.exit(8);await new Promise(r=>s.close(r));try{await fetch("http://127.0.0.1:"+process.argv[1],{signal:AbortSignal.timeout(300)});process.exit(9)}catch{}}catch(e){console.error(e);process.exit(7)}});';
    const r=await runHostBudget({dir:home,budgets,enabled:true,phases:[{name:'check',argv:['/runtime/node','-e',code,String(server.address().port)]}]});
    assert.equal(r.exit.code,0,JSON.stringify(r));assert.equal(reached,false);
  }finally{await new Promise(resolve=>server.close(resolve));}
});

test('successful install cannot leave a detached writer running during the check', { skip: !linux && 'Linux systemd/cgroup backend required' }, async () => {
  const writer='require("fs").writeFileSync("pulse",String(Date.now()));console.log("ready");setInterval(()=>require("fs").writeFileSync("pulse",String(Date.now())),10)';
  const install='const c=require("child_process").spawn(process.execPath,["-e",process.argv[1]],{detached:true,stdio:["ignore","pipe","ignore"]});c.stdout.once("data",()=>process.exit(0))';
  const check='const f=require("fs"),before=f.readFileSync("pulse","utf8");setTimeout(()=>{if(f.readFileSync("pulse","utf8")!==before)process.exit(9)},200)';
  const r=await runHostBudget({dir:home,budgets,enabled:true,phases:[{name:'install',argv:['/runtime/node','-e',install,writer]},{name:'check',argv:['/runtime/node','-e',check]}]});
  assert.equal(r.exit.code,0,JSON.stringify(r));assert.equal(r.phases.length,2);assert.equal(r.stop.verified,true);
});

test('CPU allowance is shared across install and check', { skip: !linux && 'Linux systemd/cgroup backend required' }, async () => {
  const r = await runHostBudget({ dir: home, budgets:{...budgets,cpu_ms:500}, enabled: true, phases:[
    {name:'install',argv:['/runtime/node','-e','const t=process.cpuUsage();while(process.cpuUsage(t).user<220000){}']},
    {name:'check',argv:['/runtime/node','-e','const t=process.cpuUsage();while(process.cpuUsage(t).user<350000){}']},
  ]});
  assert.equal(r.error,'budget exceeded: cpu',JSON.stringify(r));assert.equal(r.stop.verified,true);
});

test('systemd wall deadline still fires with the main supervisor stopped', { skip: !linux && 'Linux systemd/cgroup backend required' }, async () => {
  const r=await runHostBudget({dir:home,budgets:{...budgets,wall_ms:1500},enabled:true,
    phases:[{name:'check',argv:['/runtime/node','-e','console.log("ready");setInterval(()=>{},1000)']}],
    onOutputStarted:({pid})=>process.kill(pid,'SIGSTOP')});
  assert.equal(r.error,'budget exceeded: wall',JSON.stringify(r));assert.equal(r.stop.verified,true);
});

test('bridge process crash closes its control pipe and releases the service', { skip: !linux && 'Linux systemd/cgroup backend required' }, async () => {
  const module=new URL('../src/host-budget.mjs',import.meta.url).href;
  const code=`const {runHostBudget}=await import(${JSON.stringify(module)});await runHostBudget({dir:${JSON.stringify(home)},budgets:${JSON.stringify(budgets)},enabled:true,onOutputStarted:({unit})=>console.log(unit),phases:[{name:'check',argv:['/runtime/node','-e','console.log("started");setInterval(()=>{},1000)']}]});`;
  const bridge=spawn(process.execPath,['--input-type=module','-e',code],{stdio:['ignore','pipe','inherit']});
  const unit=(await new Promise((resolve,reject)=>{bridge.stdout.once('data',resolve);bridge.once('exit',()=>reject(new Error('bridge exited before guest readiness')));})).toString().trim();
  if(process.env.NODE_ENV==='production') assert.equal(unit,'dot-bridge-host-check.service');
  else if(process.env.DALAN_HOST_CHECK_UNIT_SUFFIX) assert.equal(unit,`dot-bridge-host-check-${process.env.DALAN_HOST_CHECK_UNIT_SUFFIX}.service`);
  else assert.match(unit,new RegExp(`^dot-bridge-host-check-proc-${bridge.pid}-[0-9a-f-]{36}\\.service$`));
  process.kill(bridge.pid,'SIGKILL');await new Promise(resolve=>bridge.once('close',resolve));
  let active=true;
  for(let i=0;i<100&&active;i++){
    const s=spawnSync('systemctl',['--user','show',unit,'-p','ActiveState','--value'],{encoding:'utf8'});
    active=['active','activating','deactivating'].includes(s.stdout.trim());if(active)await new Promise(r=>setTimeout(r,20));
  }
  assert.equal(active,false,'the bridge crash must not leave an active unit');
  const r=await runHostBudget({dir:home,budgets,enabled:true,phases:[{name:'check',argv:['/usr/bin/true']}]});assert.equal(r.exit.code,0,JSON.stringify(r));
});

test('workspace check stores bridge evidence, a budget failure, and default-off refusal', { skip: !linux && 'Linux systemd/cgroup backend required' }, async () => {
  process.env.HOME=home;process.env.DOT_BRIDGE_WORKSPACE_ROOT=path.join(home,'work');
  const repo=path.join(home,'repo');fs.mkdirSync(repo);
  const git=(...args)=>{const r=spawnSync('git',['-C',repo,...args],{encoding:'utf8'});assert.equal(r.status,0,r.stderr);return r.stdout.trim();};
  git('init','-q');git('config','user.name','Fixture');git('config','user.email','fixture@example.test');
  const inspectStorage = [
    'const fs = require("node:fs"), { spawnSync } = require("node:child_process");',
    'const names = fs.readdirSync(".");',
    'if (!names.includes("code.txt") || names.includes(".git")) process.exit(71);',
    'const git = spawnSync("/usr/bin/git", ["rev-parse", "--git-dir"], { stdio: "ignore" });',
    'if (git.error || git.status === null || git.status === 0) process.exit(72);',
    'console.log("HOST_VERIFIED", fs.readFileSync("installed", "utf8"));',
    'console.log("CHECK_COPY_HAS_NO_GIT_METADATA");'
  ].join("\n");
  const checks={default:{host_budget:budgets,argv:['/runtime/node','-e',inspectStorage],install_argv:['/runtime/node','-e','require("fs").writeFileSync("installed","HOST_VERIFIED")'],timeout_ms:8000,output_bytes:16384}};
  fs.writeFileSync(path.join(repo,'.dot-bridge.json'),JSON.stringify({checks}));fs.writeFileSync(path.join(repo,'code.txt'),'candidate');git('add','.dot-bridge.json','code.txt');git('commit','-qm','fixture');
  const config=path.join(home,'.config/dot-bridge');fs.mkdirSync(config,{recursive:true});
  const allowlistFile=path.join(config,'host-check-allowlist.json');
  const writeAllowlist=checks=>fs.writeFileSync(allowlistFile,JSON.stringify({version:1,checks}),{mode:0o600});
  const allowedPair={repo:'example-owner/fixture',check_id:'default'};writeAllowlist([allowedPair]);
  const writeOwnerCheck=check=>fs.writeFileSync(path.join(config,'checks.json'),JSON.stringify({'example-owner/fixture':{checks:{default:check}}}),{mode:0o600});
  writeOwnerCheck(checks.default);
  process.env.DALAN_GITHUB_REPO_URL_EXAMPLE_HOWNER_SFIXTURE=repo;
  const {Store}=await import('../src/store.mjs');const {Workspace}=await import('../src/workspace.mjs');
  const {hostCheckRefusal}=await import('../src/host-execution-policy.mjs');
  const store=new Store(path.join(home,'db.sqlite'));const ws=new Workspace(store);
  const id='req_'+randomUUID(),base=git('rev-parse','HEAD');
  store.submit({schema_version:1,request_id:id,brief:'fixture',inputs:[{github_repo:'example-owner/fixture',base_sha:base}],expected_output:'patch',execution_scope:'implementation'},'thread','environment','owner');
  const claim=store.claim(id,'dot','subject',99).claim_id;
  try{
    delete process.env.DALAN_HOST_CHECKS;
    const off=await ws.check(id,claim,'subject','default');assert.equal(off.status,'capability_not_available');
    process.env.DALAN_HOST_CHECKS='1';
    assert.equal(hostCheckRefusal({}),null);assert.match(hostCheckRefusal({scope_paths:['src']}),/scope_paths_read_isolation_unavailable/);
    const dir=ws.ensure(id,claim,'subject').dir,listed=ws.availableChecksResponse(store.get(id).assignment,dir,'host');
    assert.equal(fs.existsSync(path.join(dir,'.git')),true,'the working fixture really has Git metadata before staging');
    assert.deepEqual(listed.available_checks,['default']);assert.equal(listed.host_execution_available,true,'a listed check is currently runnable');
    writeAllowlist([]);
    const revoked=await ws.check(id,claim,'subject','default');assert.equal(revoked.status,'capability_not_available');assert.equal(store.db.prepare('SELECT COUNT(*) n FROM check_jobs WHERE request_id=?').get(id).n,0,'revocation after listing blocks before check admission');
    writeAllowlist([allowedPair]);
    const pending=ws.check(id,claim,'subject','default');
    writeOwnerCheck({...checks.default,argv:['/runtime/node','-e','console.log("STALE_OWNER_SPEC")']});
    const changed=await pending;assert.equal(changed.status,'failed');assert.match(changed.error,/host_check_definition_changed/,'owner definition change after resolution blocks launch');
    assert.equal(store.db.prepare('SELECT COUNT(*) n FROM check_runs WHERE request_id=?').get(id).n,0,'changed definition launched no host phase');
    assert.equal(store.db.prepare('SELECT COUNT(*) n FROM artifacts WHERE request_id=?').get(id).n,0,'changed definition created no output artifact');
    writeOwnerCheck(checks.default);
    // Fake executor seam only: this proves an authorized owner definition reaches
    // the launch boundary. The real systemd/cgroup launch remains covered below.
    const originalRunConfined=ws.runConfined;let fakeLaunches=0;
    ws.runConfined=async(_requestId,_dir,_command,spec)=>{
      fakeLaunches++;
      const stop={verified:true,reason:'test_fake_executor',remaining_pids:[]};
      return {notStarted:false,error:null,exit:{code:0},timedOut:false,cancelled:false,phases:[{name:'check',exit:{code:0},timedOut:false,cancelled:false,bytes:Buffer.from('FAKE_EXECUTOR_OK\n'),stop}],stop,budgets:spec.host_budget,usage:{},duration_ms:1,truncated:false};
    };
    ws.checkResponseOptions={responseMs:0};
    const fake=await ws.check(id,claim,'subject','default');
    assert.equal(fake.status,'running');
    for(let i=0;i<100&&store.db.prepare('SELECT status FROM check_jobs WHERE id=?').get(fake.check_run_id)?.status==='running';i++) await new Promise(resolve=>setTimeout(resolve,20));
    assert.equal(store.db.prepare('SELECT status FROM check_jobs WHERE id=?').get(fake.check_run_id)?.status,'completed');
    assert.equal(fakeLaunches,1,'an owner-approved pair reaches the labeled fake executor seam');
    const fakeRun=store.db.prepare('SELECT output_artifact_id FROM check_runs WHERE id=?').get(fake.check_run_id);
    assert.match(ws.artifact(fakeRun.output_artifact_id,id).bytes.toString(),/FAKE_EXECUTOR_OK/);
    ws.runConfined=originalRunConfined;ws.checkResponseOptions=undefined;
    const good=await ws.check(id,claim,'subject','default');
    assert.equal(good.status,'completed',JSON.stringify(good));assert.equal(good.exit_code,0,JSON.stringify(good));assert.match(good.output_preview,/HOST_VERIFIED/);
    assert.match(good.output_preview,/CHECK_COPY_HAS_NO_GIT_METADATA/);
    assert.equal(good.trust,'bridge_observed');assert.equal(good.evidence.host_budget.stop.verified,true);assert.deepEqual(good.evidence.host_budget.limits,budgets);
    assert.equal(good.evidence.post_run_tree_sha256,null);assert.equal(good.evidence.execution_storage,'private_tmpfs_copy_not_exported');
    assert.equal(fs.existsSync(path.join(dir,'installed')),false);
    fs.writeFileSync(path.join(dir,'oversized-source'),Buffer.alloc(9*1024*1024,1));
    const preparation=await ws.check(id,claim,'subject','default');
    assert.equal(preparation.error,'budget exceeded: disk_write',JSON.stringify(preparation));
    assert.equal(preparation.phase,'not_started');
    assert.deepEqual(preparation.evidence.sandbox_stop,{});
    assert.equal(preparation.evidence.host_budget.stop.verified,true);
    assert.match(preparation.evidence.observed,/not started/i);
    assert.doesNotMatch(preparation.evidence.observed,/The bridge ran/);
    fs.unlinkSync(path.join(dir,'oversized-source'));
    fs.writeFileSync(path.join(dir,'.dot-bridge.json'),JSON.stringify({checks:{default:{...checks.default,host_budget:{...budgets,cpu_ms:6000,wall_ms:16000,memory_bytes:384*1024*1024}}}}));
    const raised=await ws.check(id,claim,'subject','default');assert.equal(raised.exit_code,0,JSON.stringify(raised));assert.deepEqual(raised.evidence.host_budget.limits,budgets,'a candidate cannot raise any pinned allowance');
    const tightened={...checks.default,host_budget:{...budgets,wall_ms:5000}};
    fs.writeFileSync(path.join(dir,'.dot-bridge.json'),JSON.stringify({checks:{default:tightened}}));
    const lowered=await ws.check(id,claim,'subject','default');assert.equal(lowered.exit_code,0,JSON.stringify(lowered));assert.equal(lowered.evidence.host_budget.limits.wall_ms,5000,'candidate metadata can tighten the owner budget');
    const wallCheck={...checks.default,install_argv:null,host_budget:{...budgets,wall_ms:500},argv:['/usr/bin/sleep','20']};
    writeOwnerCheck(wallCheck);fs.writeFileSync(path.join(dir,'.dot-bridge.json'),JSON.stringify({checks:{default:wallCheck}}));
    const failed=await ws.check(id,claim,'subject','default');assert.equal(failed.status,'failed',JSON.stringify(failed));assert.equal(failed.error,'budget exceeded: wall');
    assert.equal(failed.evidence.host_budget.usage_complete,false);
    assert(failed.duration_ms>=500,'wall exhaustion must not be reported as zero duration');
    const row=store.db.prepare('SELECT status,error FROM check_jobs WHERE id=?').get(failed.check_run_id);assert.deepEqual({...row},{status:'failed',error:'budget exceeded: wall'});
    const floodCheck={...checks.default,install_argv:null,host_budget:{...budgets,output_bytes:1024},argv:['/runtime/node','-e','require("fs").writeSync(1,"x".repeat(64000))']};
    writeOwnerCheck(floodCheck);fs.writeFileSync(path.join(dir,'.dot-bridge.json'),JSON.stringify({checks:{default:floodCheck}}));
    const flood=await ws.check(id,claim,'subject','default');assert.equal(flood.error,'budget exceeded: output');assert.equal(flood.evidence.output_truncated,true);assert(flood.evidence.output_bytes<=1024,'artifact headers also fit the job allowance');
    fs.writeFileSync(path.join(dir,'.dot-bridge.json'),JSON.stringify({checks:{introduced:checks.default}}));
    const introduced=await ws.check(id,claim,'subject','introduced');assert.equal(introduced.status,'capability_not_available');assert.match(introduced.reason,/host_check_not_allowlisted/,'a candidate cannot authorize another check ID');
  }finally{delete process.env.DALAN_HOST_CHECKS;store.db.close();}
});

test('governed admission does not retry or turn ambiguous native busy into stop', {skip: !linux}, async () => {
  await withFakeHostAdmission(() => ({diagnostic:busyUnitDiagnostic}), 1000, async (run, units) => {
    const result=await run({singleAttempt:true});
    assert.equal(units.length,1);
    assert.equal(result.check_busy,undefined);
    assert.equal(result.notStarted,false);
    assert.equal(result.stop.verified,false);
    assert.match(result.error,/^host budget stop unverified: native admission returned busy/);
  });
});
