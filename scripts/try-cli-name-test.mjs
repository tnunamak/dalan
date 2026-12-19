#!/usr/bin/env node
// `dalan try` tells the user which command to run next. After a normal install that is `dalan`, not node and a path.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { cliCommand } from '../src/try.mjs';

const bin = path.resolve('bin/dalan.mjs');

test('the CLI is named dalan when dalan on PATH is this same file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'try-cli-'));
  try {
    fs.symlinkSync(bin, path.join(dir, 'dalan'));
    assert.equal(cliCommand(path.join(dir, 'dalan'), { PATH: `/nonexistent${path.delimiter}${dir}` }), 'dalan');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a checkout run by path is named with node and the quoted path', () => {
  assert.equal(cliCommand(bin, { PATH: '/nonexistent' }), `node '${fs.realpathSync(bin)}'`);
});

test('a null PATH falls back to the node and quoted path form', () => {
  assert.equal(cliCommand(bin, { PATH: null }), `node '${fs.realpathSync(bin)}'`);
});

test('another dalan on PATH is not taken for this one', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'try-cli-'));
  try {
    fs.writeFileSync(path.join(dir, 'dalan'), '#!/bin/sh\n');
    assert.match(cliCommand(bin, { PATH: dir }), /^node '/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('under npx the CLI is named npx @tnunamak/dalan, because npx puts its temporary bin on PATH only for that run', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'try-cli-'));
  try {
    fs.symlinkSync(bin, path.join(dir, 'dalan'));
    // npm sets npm_command=exec for both `npx @tnunamak/dalan` and `npm exec @tnunamak/dalan`.
    assert.equal(cliCommand(path.join(dir, 'dalan'), { PATH: dir, npm_command: 'exec' }), 'npx @tnunamak/dalan');
    assert.equal(cliCommand(path.join(dir, 'dalan'), { PATH: dir, npm_command: 'run-script' }), 'dalan');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

for (const executable of [true, false]) {
  test(`an earlier ${executable ? 'executable' : 'non-executable'} dalan ${executable ? 'shadows' : 'does not shadow'} this CLI`, { skip: process.platform === 'win32' }, () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'try-cli-'));
    try {
      const earlier = path.join(root, 'earlier');
      const later = path.join(root, 'later');
      fs.mkdirSync(earlier);
      fs.mkdirSync(later);
      const other = path.join(earlier, 'dalan');
      fs.writeFileSync(other, '#!/bin/sh\n');
      fs.chmodSync(other, executable ? 0o755 : 0o644);
      fs.symlinkSync(bin, path.join(later, 'dalan'));
      assert.equal(cliCommand(bin, { PATH: [earlier, later].join(path.delimiter) }),
        executable ? `node '${fs.realpathSync(bin)}'` : 'dalan');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
}

test('an earlier dalan disappearing during realpath does not hide the next executable', { skip: process.platform === 'win32' }, t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'try-cli-'));
  try {
    const earlier = path.join(root, 'earlier');
    const later = path.join(root, 'later');
    fs.mkdirSync(earlier);
    fs.mkdirSync(later);
    const disappearing = path.join(earlier, 'dalan');
    fs.symlinkSync(bin, disappearing);
    fs.symlinkSync(bin, path.join(later, 'dalan'));
    const realpath = fs.realpathSync;
    const resolve = t.mock.method(fs, 'realpathSync', (candidate, ...args) => {
      if (candidate === disappearing) {
        throw Object.assign(new Error('candidate disappeared'), { code: 'ENOENT' });
      }
      return realpath(candidate, ...args);
    });
    assert.equal(cliCommand(bin, { PATH: [earlier, later].join(path.delimiter) }), 'dalan');
    assert.ok(resolve.mock.calls.some(call => call.arguments[0] === disappearing));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

// Exercise the exact local command closure and built-in call site with only
// injected child creation. Running the full trial would start the bridge.
function pairingApprovalSeam({parent, beforeCommand, create}) {
  const source=fs.readFileSync(new URL('../src/try.mjs',import.meta.url),'utf8');
  const from=source.indexOf('  const dalan = async'),to=source.indexOf('  // The trial owns',from);
  const at=source.indexOf("    await dalan(['connect', 'approve', pairing.code,");
  assert(from>=0&&to>from&&at>=0);
  return Function('signal','beforeCommand','runWithHumanHandoff','path','repo','home','baseEnv','port','safeDiagnostic','execFile','WORKER','DEMO_REDIRECT',
    source.slice(from,to)+'\nreturn {dalan, approve: async pairing=>{'+source.slice(at,source.indexOf('\n',at))+'}};'
  )(parent,beforeCommand,create,path,'/fixture/repo','/fixture/home',{},8787,v=>v,()=>assert.fail('unrelated child'), 'fixture','fixture-redirect');
}

test('built-in approval receives the original shared pairing budget and does not retry an interrupted attempt',async()=>{
  const parent=new AbortController(),pairing=new AbortController(),created=Promise.withResolvers();
  const calls=[];
  const fake=pairingApprovalSeam({parent:parent.signal,create(options){
    calls.push(options);
    created.resolve(options);
    return new Promise((_,reject)=>options.signal.addEventListener('abort',()=>reject(new Error('fixture abort')), {once:true}));
  }});
  const pending=fake.approve({code:'fixture',signal:pairing.signal});
  const child=await created.promise;
  const observed=assert.rejects(pending,error=>error.request_certainty==='unconfirmed');
  // Abort both for a bounded red run; only the pairing signal should be
  // wired to this child, and the child must be attempted only once.
  pairing.abort();parent.abort();
  await observed;
  assert.equal(child.signal,pairing.signal);
  assert.equal(child.timeout,30_000);
  assert.equal(calls.length,1);
});

test('built-in approval does not start after a command wait exhausts its pairing budget',async()=>{
  const parent=new AbortController(),pairing=new AbortController();
  let starts=0;
  const fake=pairingApprovalSeam({parent:parent.signal,beforeCommand:()=>pairing.abort(new Error('fixture deadline')),create(){
    starts++;return Promise.resolve('');
  }});
  await assert.rejects(fake.approve({code:'fixture',signal:pairing.signal}),/fixture deadline/);
  assert.equal(starts,0);
});

test('an unrelated manual approval still uses only the original caller signal',async()=>{
  const parent=new AbortController(); let seen;
  const fake=pairingApprovalSeam({parent:parent.signal,create(options){seen=options;return Promise.resolve('ok');}});
  assert.equal(await fake.dalan(['connect','approve','fixture']),'ok');
  assert.equal(seen.signal,parent.signal);
  assert.equal(seen.timeout,30_000);
});
