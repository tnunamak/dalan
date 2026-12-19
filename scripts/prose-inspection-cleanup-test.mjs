import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import { runBuildProseCheck } from '../src/acp-bridge.mjs';

test('failed descendant inspection retains the checker home and reports cleanup debt', async () => {
  const root = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'prose-inspection-'));
  let home;
  try {
    const checker = path.join(root, 'checker.mjs');
    fs.writeFileSync(checker, `#!${process.execPath}\nprocess.stdin.resume();process.stdin.on('end',()=>console.log(JSON.stringify({findings:[{text:process.env.HOME}]})));\n`, { mode: 0o700 });
    const result = await runBuildProseCheck('acme/repo', '+++ b/README.md\n+Hello.\n', { DALAN_ACP_PROSE_CHECK_OWNERS: 'acme', DALAN_ACP_PROSE_CHECK: checker }, { refusal: () => null, descendants() { throw new Error('injected process inspection failure'); } });
    home = result.findings?.[0]?.text;
    assert.equal(result.status,'PASS','the check verdict is separate from custody');
    assert.deepEqual(result.cleanup,{state:'unknown',reason:'process_inspection_unconfirmed',home_retained:true});
    home = result.cleanupHome;
    assert.ok(fs.statSync(home).isDirectory(), 'unknown descendants may still use this home');
  } finally {
    if (home && path.basename(home).startsWith('prose-check-')) fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// Inject only inert child events and file callbacks, executing the exact
// production checker body without spawning, signalling, or creating a home.
function proseCustodySeam({pid=21,internalPid=pid,descendants=()=>[],spawnError,removeError}={}) {
  const source=fs.readFileSync(new URL('../src/acp-bridge.mjs',import.meta.url),'utf8');
  const start=source.indexOf('export function runBuildProseCheck'),end=source.indexOf('\nfunction diffstat',start);
  const home='/fixture/prose-check';
  assert(start>=0&&end>start);
  const child=new EventEmitter();
  const seen=[];
  child.pid=internalPid;
  child.kill=()=>seen.push('fallback signal request');
  child.stdout=new EventEmitter(); child.stderr=new EventEmitter(); child.stdin=new EventEmitter();
  child.stdout.setEncoding=child.stderr.setEncoding=function(){return this;};
  child.stdin.end=()=>{};
  let timeout;
  const deps={path,os:{tmpdir:()=>'/fixture'},fs:{mkdtempSync:()=>home,rmSync(file){
    seen.push('remove:'+file);if(removeError)throw new Error('injected cleanup failure');
  }},process:{kill(){seen.push('signal request');}},spawn(){if(spawnError)throw spawnError;return child;},
  addedProse:()=>'',configuredOwners:()=>['acme'],checkerEnv:()=>({}),clip:String,
  hostCheckRefusal:()=>null,descendantPids:()=>[],sanitizeFinding:entry=>entry,
  setTimeout(fn){timeout=fn;return 1;},clearTimeout(){}};
  const {runBuildProseCheck:run,proseCheckText:render}=Function(...Object.keys(deps),source.slice(start,end).replace(/^export /,'')+
    '\nreturn {runBuildProseCheck,proseCheckText};')(...Object.values(deps));
  return {start:()=>run('acme/repo','synthetic additions',{DALAN_ACP_PROSE_CHECK:'fixture'},{descendants}),child,fire:()=>timeout(),seen,render,home};
}

test('checker verdict is preserved while observed descendants leave stop unconfirmed',async()=>{
  const f=proseCustodySeam({descendants:()=>[24]}),pending=f.start();
  f.child.emit('spawn');f.child.stdout.emit('data','{"findings":[]}');f.child.emit('close',0);
  const verdict=await pending;
  assert.equal(verdict.status,'PASS');
  assert.deepEqual(verdict.cleanup,{state:'unknown',reason:'stop_unconfirmed',home_retained:true});
  assert.equal(verdict.cleanupHome,f.home);
  assert(!f.seen.some(step=>step.startsWith('remove:')));
  assert.match(f.render(verdict),/PASS.*retained.*verify whole-tree stop/i);
  assert(!f.render(verdict).includes(f.home));
});

test('a successful snapshot and signal requests do not authorize cleanup on checker timeout',async()=>{
  const f=proseCustodySeam({descendants:()=>[24]}),pending=f.start();
  f.child.emit('spawn');f.fire();f.child.emit('close',null);
  const verdict=await pending;
  assert.equal(verdict.status,'ERROR');
  assert.equal(verdict.detail,'timed out');
  assert.deepEqual(verdict.cleanup,{state:'unknown',reason:'stop_unconfirmed',home_retained:true});
  assert.deepEqual(f.seen,['signal request','signal request']);
});

test('definitive absent command may clean its unused home; an ambiguous launch may not',async()=>{
  const f=proseCustodySeam({pid:null,internalPid:undefined});
  f.child.pid=undefined;
  const pending=f.start();
  f.child.emit('error',Object.assign(new Error('not found'),{code:'ENOENT'}));
  assert.equal((await pending).detail,'command not found');
  assert.deepEqual(f.seen,['remove:'+f.home]);
  const uncertain=proseCustodySeam({spawnError:new Error('injected launch failure')});
  const verdict=await uncertain.start();
  assert.deepEqual(verdict.cleanup,{state:'unknown',reason:'launch_unconfirmed',home_retained:true});
  assert.deepEqual(uncertain.seen,[]);
});


test('a normal direct-child completion with no observed descendants keeps existing housekeeping',async()=>{
  const f=proseCustodySeam(),pending=f.start();
  f.child.emit('spawn');f.child.stdout.emit('data','{"findings":[]}');f.child.emit('close',0);
  const verdict=await pending;
  assert.equal(verdict.status,'PASS');
  assert.equal(verdict.cleanup,undefined);
  assert(f.seen.includes('remove:'+f.home));
});
