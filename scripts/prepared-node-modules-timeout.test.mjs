import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { prepareInChild } from '../src/prepared-node-modules.mjs';

test('preparation timeout settles callers but holds custody until close', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const base = mkdtempSync(join(tmpdir(), 'dalan-prepare-deadline-'));
  const children = [];
  const signals = [];
  let startFailure = false;
  const spawn = t.mock.method(childProcess, 'spawn', () => {
    if (startFailure) throw new Error('fixture synchronous spawn refusal');
    const child = Object.assign(new EventEmitter(), {
      pid: 10000 + children.length,
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
    });
    children.push(child);
    return child;
  });
  const kill = t.mock.method(process, 'kill', (...args) => { signals.push(args); return true; });
  syncBuiltinESMExports();
  try {
    const options = { root: base, base, key: 'fixture', flags: [], timeoutMs: 5, env: {} };
    const timeout = { code: 'dependencies_install_failed', message: /timed out/ };
    const first = prepareInChild(options);
    assert.strictEqual(prepareInChild(options), first, 'concurrent callers join before deadline');
    const oldStage = join(base, '.stage-10000-fixture');
    mkdirSync(oldStage);
    const rejected = assert.rejects(first, timeout);
    t.mock.timers.tick(5);
    assert.deepEqual(signals, [[-10000, 'SIGKILL']]);
    t.mock.timers.tick(100);
    await rejected;
    assert.equal(existsSync(oldStage), true, 'timeout must not clean a live child stage');
    assert.deepEqual(signals, [[-10000, 'SIGKILL']]);
    assert.strictEqual(prepareInChild(options), first, 'late callers receive the original timeout, not a new child');
    assert.equal(children.length, 1);
    const other = prepareInChild({ ...options, key: 'unrelated' });
    const nextStage = join(base, '.stage-10001-fixture');
    mkdirSync(nextStage);
    children[0].emit('close', null);
    assert.equal(existsSync(oldStage), false, 'late close cleans only its stage');
    assert.equal(existsSync(nextStage), true);
    const retry = prepareInChild(options);
    assert.notStrictEqual(retry, first);
    assert.equal(children.length, 3);
    children[2].stdout.emit('data', '{"qualified":true}');
    children[2].emit('close', 0);
    assert.deepEqual(await retry, {qualified:true});
    const otherRejected = assert.rejects(other, timeout);
    t.mock.timers.tick(5);
    t.mock.timers.tick(100);
    await otherRejected;
    children[1].emit('close', null);
    assert.deepEqual(signals, [[-10000, 'SIGKILL'], [-10001, 'SIGKILL']]);
    startFailure = true;
    await assert.rejects(prepareInChild(options), /fixture synchronous spawn refusal/);
    startFailure = false;
    const recovered = prepareInChild(options);
    children[3].stdout.emit('data', '{}');
    children[3].emit('close', 0);
    assert.deepEqual(await recovered, {}, 'no custody is held after a synchronous spawn refusal');

  } finally {
    spawn.mock.restore();
    kill.mock.restore();
    syncBuiltinESMExports();
    rmSync(base, { recursive: true, force: true });
  }
});

test('bridge post-publication retains default and hot preparations, then removes cold renames only after delay',async t=>{
  const { homedir }=await import('node:os');
  const { utimesSync, writeFileSync }=await import('node:fs');
  const { afterBridgePreparation, rememberBridgePreparation, pruneBridgePreparedStore }=await import('../src/bridge-prepared-retention.mjs');
  const scratch=mkdtempSync(join(homedir(),'dalan-post-publication-'));
  const base=join(scratch,'prepared-node-modules'),go=join(scratch,'prepared-go-modules');
  for(const store of [base,go]) mkdirSync(store,{mode:0o700});
  t.after(()=>rmSync(scratch,{recursive:true,force:true}));
  const now=Date.now(),hour=3600e3,repo='fixture/owner';
  function publish(letter,lastUsed,bytes,store=base) {
    const key=letter.repeat(64)+'/'+ 'a'.repeat(64),entry=join(store,key);
    mkdirSync(join(store,letter.repeat(64)),{mode:0o700});
    mkdirSync(entry,{mode:0o700});
    const treePath=join(entry,store===go?'modcache':'node_modules');
    mkdirSync(treePath,{mode:0o700});
    writeFileSync(join(treePath,'synthetic.bin'),Buffer.alloc(bytes,0x61));
    const metadata=join(entry,'metadata.json');
    writeFileSync(metadata,'{}',{mode:0o400});
    utimesSync(metadata,lastUsed/1000,lastUsed/1000);
    return {treePath,entry,key};
  }
  const defaultEntry=publish('1',now-4*hour,16384);
  const defaultGo=publish('6',now-4*hour,16384,go);
  const hot=publish('2',now-hour/2,16384);
  const coldA=publish('3',now-3*hour,1024*1024);
  const coldB=publish('4',now-2*hour,1024*1024,go);
  const current=publish('5',now,16384);
  for(const entry of [defaultEntry,defaultGo,hot,coldA,coldB]) rememberBridgePreparation(entry.treePath,repo);
  const opts={defaults:{[repo]:[defaultEntry.key,defaultGo.key]},capBytes:512*1024,keep:2,now};
  const busy=afterBridgePreparation(current,repo,{...opts,mayEvict:()=>false});
  assert.deepEqual(busy.renamed,[]);
  assert.equal(busy.over_cap,true);
  const cold=afterBridgePreparation(current,repo,{...opts,mayEvict:()=>true});
  assert.deepEqual(cold.renamed,[coldA.key,coldB.key]);
  assert.deepEqual(cold.deleted,[]);
  assert.equal(cold.over_cap,false);
  assert.ok(cold.live_bytes<=opts.capBytes);
  for(const entry of [defaultEntry,defaultGo,hot,current]) assert.equal(existsSync(entry.entry),true);
  for(const entry of [coldA,coldB]) assert.equal(existsSync(entry.entry),false);
  assert.equal(pruneBridgePreparedStore({...opts,bases:[base,go],now:now+hour/2,mayEvict:()=>true}).deleted.length,0);
  assert.equal(pruneBridgePreparedStore({...opts,bases:[base,go],now:now+2*hour,mayEvict:()=>true}).deleted.length,2);
});
