#!/usr/bin/env node
// A stop signal leaves one structured line naming the signal, and the process still ends by that signal.
// Node cannot see who sent a signal, so the line carries the signal name only.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import * as shutdownSignal from '../src/shutdown-signal.mjs';
const { logShutdownSignals }=shutdownSignal;
import { Deadman } from '../src/deadman.mjs';
import { portFromListeningBanner } from '../src/test-support/port.mjs';

async function shutdownFixtures() {
  const makeProc=()=>{
    const proc=new EventEmitter();
    Object.assign(proc,{pid:1,kill(_pid,signal){this.events.push(signal);},events:[]});
    return proc;
  };
  const turn=()=>new Promise(resolve=>setImmediate(resolve));
  const options={setTimer:()=>1,clearTimer:()=>{}};
  const proc=makeProc(), lines=[];
  let settle, calls=0;
  logShutdownSignals(()=>{}, {proc,write:line=>lines.push(JSON.parse(line)),...options,shutdown:()=>{
    calls++;
    return new Promise(resolve=>{settle=resolve;});
  }});
  proc.emit('SIGTERM');proc.emit('SIGINT');await turn();
  assert.equal(calls,1,'one managed drain');
  assert.deepEqual(proc.events,[],'do not re-raise before the drain settles');
  settle();await turn();
  assert.deepEqual(proc.events,['SIGTERM'],'preserve the first stop signal');
  assert.equal(lines.length,1);

  let expire;
  const deadline={setTimer:fn=>{expire=fn;return 1;},clearTimer:()=>{}};
  const uncertain=makeProc(), outcomes=[];
  logShutdownSignals(()=>{}, {proc:uncertain,write:line=>outcomes.push(JSON.parse(line)),...deadline,shutdown:()=>new Promise(()=>{})});
  uncertain.emit('SIGTERM');await turn();
  expire();await turn();
  assert.deepEqual(uncertain.events,['SIGTERM']);
  assert.equal(outcomes.at(-1).kind,'shutdown_unconfirmed');

  const fake=Object.create(Deadman.prototype), events=[];
  let listener,tick;
  Object.assign(fake,{
    stopTimer:()=>events.push('timer'),
    server:{close:done=>{events.push('listener');listener=done;}},
    receiving:new Set([{destroy:()=>events.push('body')}]),
    tickPromise:new Promise(resolve=>{tick=resolve;}),
    db:{close:()=>events.push('db')},
  });
  const closed=fake.close(deadline);
  assert.equal(fake.close(deadline),closed,'one dead-man close promise');
  await turn();
  assert.deepEqual(events,['timer','listener','body']);
  listener();await turn();assert.equal(events.includes('db'),false);
  tick();await closed;assert.deepEqual(events,['timer','listener','body','db']);
  const stuck=Object.create(Deadman.prototype);
  Object.assign(stuck,{receiving:new Set(),tickPromise:new Promise(()=>{}),db:{close:()=>assert.fail('unproved active tick cannot close Store')}});
  const failed=assert.rejects(stuck.close(deadline),{code:'shutdown_unconfirmed'});
  await turn();expire();await failed;
}
await shutdownFixtures();

async function intakeFixture() {
  const intake=shutdownSignal.createShutdownIntake?.();
  assert.ok(intake,'pre-admission bodies have their own shutdown stage');
  assert.equal(await intake.read(()=>Buffer.from('received')).then(b=>b.toString()),'received');
  const incoming=new EventEmitter();
  let completed, received=false;
  const stoppedReader=new Promise(resolve=>{completed=resolve;});
  incoming.destroy=()=>assert.fail('must not destroy the shared connection');
  incoming.iterator=async function* (options) {
    assert.deepEqual(options,{destroyOnReturn:false});
    try {
      const bytes=await new Promise(resolve=>this.once('body',resolve));
      yield bytes;
      received=true;
    } finally {completed();}
  };
  const body=intake.readBytes(incoming);
  const refused=assert.rejects(body,{code:'shutdown_intake_stopped'});
  await Promise.resolve();
  intake.stop();intake.stop();
  await refused;
  incoming.emit('body',Buffer.from('late fixture bytes'));
  await stoppedReader;
  assert.equal(received,false,'reader returns without consuming past shutdown');
  await assert.rejects(intake.read(()=>assert.fail('must not start intake after shutdown')),{code:'shutdown_intake_stopped'});
}
await intakeFixture();

const repoRoot = path.resolve(new URL('..', import.meta.url).pathname);
const base = path.join(process.env.HOME || os.homedir(), '.tmp'); fs.mkdirSync(base, { recursive: true });
const home = fs.mkdtempSync(path.join(base, 'dalan-signal-log-'));
const config = path.join(home, '.config/dot-bridge'); fs.mkdirSync(config, { recursive: true, mode: 0o700 }); fs.chmodSync(config, 0o700);
fs.writeFileSync(path.join(config, 'oauth.env'), 'OAUTH_ISSUER=http://127.0.0.1:9/realm\nOAUTH_AUDIENCE=https://dot-bridge.example.test\nOAUTH_JWKS_URI=http://127.0.0.1:9/jwks\nOAUTH_ALLOWED_SUBJECTS=dot\n', { mode: 0o600 });
fs.writeFileSync(path.join(config, 'workers.json'), JSON.stringify({ default_execution: 'host', workers: { dot: { connections: [{ issuer: 'http://127.0.0.1:9/realm', subject: 'dot', client_id: 'fixture-client' }], repos: ['example-owner/fixture'] } } }), { mode: 0o600 });

async function runUntilSignalled(signal) {
  const env = { ...process.env, HOME: home, DOT_BRIDGE_PORT: '0', DOT_BRIDGE_AUTH_MODE: 'oauth', DOT_BRIDGE_TEST_OAUTH: '1' };
  const server = spawn(process.execPath, ['src/server.mjs'], { cwd: repoRoot, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', port = null; server.stdout.on('data', b => { out += b; port = portFromListeningBanner(out); }); server.stderr.on('data', b => out += b);
  const closed = new Promise(resolve => server.once('close', (code, sig) => resolve({ code, sig })));
  for (let i = 0; i < 200 && !(port && out.includes('admin socket')); i++) await new Promise(r => setTimeout(r, 50));
  assert.ok(port && out.includes('admin socket'), `server did not start:\n${out}`);
  server.kill(signal);
  let timer;
  const deadline = new Promise(resolve => { timer = setTimeout(() => resolve(null), 10000); });
  const result = await Promise.race([closed, deadline]).finally(() => clearTimeout(timer));
  if (!result) { server.kill('SIGKILL'); assert.fail(`server ignored ${signal}`); }
  return { ...result, out };
}

try {
  for (const signal of ['SIGTERM', 'SIGINT']) {
    const { sig, out } = await runUntilSignalled(signal);
    const lines = out.split('\n').filter(l => l.startsWith('{')).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    const entry = lines.find(l => l.kind === 'shutdown_signal');
    assert.ok(entry, `no shutdown_signal line after ${signal}:\n${out}`);
    assert.deepEqual(Object.keys(entry).sort(), ['kind', 'signal'], 'the line names the signal only; the sender is unknowable');
    assert.equal(entry.signal, signal);
    assert.equal(sig, signal, 'the process must still end by the received signal');
    console.log(`PASS ${signal} is logged as shutdown_signal and the process still ends by it`);
  }
} finally { fs.rmSync(home, { recursive: true, force: true }); }
