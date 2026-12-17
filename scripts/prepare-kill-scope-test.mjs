#!/usr/bin/env node
// The timeout kill of an automatic preparation is a kill(-pgid). If it ever hit the wrong group it would take down the bridge.
// This test is the bridge's stand-in: it spawns an innocent sibling in its own group, starts a preparation that stalls on a
// dead registry, and shows that the preparation runs in a group of its own, that the kill removes that whole group, and that
// this process, its group and the sibling are untouched.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'prepare-kill-scope-')));
process.env.HOME = home;
const { prepareNodeModulesInChild } = await import('../src/prepared-node-modules.mjs');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const stat = pid => {
  try {
    const text = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const rest = text.slice(text.lastIndexOf(')') + 2).split(' ');
    return { pid, state: rest[0], pgid: Number(rest[2]), start: rest[19] };
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ESRCH') return null;
    throw error;
  }
};
const running = process => process && process.state !== 'Z' && process.state !== 'X';
// Observing that a child no longer has a cwd isn't the same as observing its exit.
// Wait for an actual process-state predicate, not for one fixed scheduling delay.
async function until(read, done, deadlineMs = 5000) {
  const deadline = performance.now() + deadlineMs;
  for (let delay = 10; ; delay = Math.min(delay * 2, 100)) {
    const state = read();
    if (done(state) || performance.now() >= deadline) return state;
    await sleep(Math.min(delay, Math.max(1, deadline - performance.now())));
  }
}
const pids = () => fs.readdirSync('/proc').filter(pid => /^\d+$/.test(pid)).map(Number);
const groupMembers = pgid => pids().map(stat).filter(process => running(process) && process.pgid === pgid);
const sameProcessRunning = prior => {
  const current = stat(prior.pid);
  return running(current) && current.start === prior.start;
};
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const inStore = () => fs.readdirSync('/proc').filter(pid => /^\d+$/.test(pid)).map(Number).filter(pid => { try { return fs.readlinkSync(`/proc/${pid}/cwd`).startsWith(home); } catch { return false; } });

const sibling = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' }); // same group as this process
const siblingOwnGroup = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore', detached: true }); // a different group
const stalled = http.createServer(() => {});
try {
  await new Promise(resolve => stalled.listen(0, '127.0.0.1', resolve));
  const self = stat(process.pid);
  assert.equal(stat(sibling.pid).pgid, self.pgid, 'the first sibling shares this process\'s group, as a bridge child does');
  const slow = fs.realpathSync(fs.mkdtempSync(path.join(home, 'slow-')));
  const manifest = { name: 'slow-fixture', version: '1.0.0', dependencies: { stalled: '1.0.0' } };
  fs.writeFileSync(path.join(slow, 'package.json'), JSON.stringify(manifest));
  fs.writeFileSync(path.join(slow, 'package-lock.json'), JSON.stringify({ name: 'slow-fixture', version: '1.0.0', lockfileVersion: 3,
    packages: { '': manifest, 'node_modules/stalled': { version: '1.0.0', resolved: `http://127.0.0.1:${stalled.address().port}/stalled.tgz`, integrity: 'sha512-AAAA' } } }));

  const result = prepareNodeModulesInChild(slow, { timeoutMs: 4000, env: { ...process.env, npm_config_registry: `http://127.0.0.1:${stalled.address().port}/` } }).then(() => 'resolved', error => error);
  // While it stalls: every process the preparation started is in one group, and that group is not ours.
  let early;
  void result.then(outcome => { early = outcome; });
  const observed = await until(() => inStore().map(stat).filter(running), rows => rows.length > 0 || early !== undefined, 3900);
  assert(observed.length > 0, early === undefined ? 'the preparation is running' : `preparation ended before its group was seen: ${early.message ?? early}`);
  const groups = new Set(observed.map(process => process.pgid));
  assert.equal(groups.size, 1, `one process group, saw ${[...groups]}`);
  const [group] = groups;
  assert.notEqual(group, self.pgid, 'the preparation is not in this process\'s group');
  assert.notEqual(group, stat(siblingOwnGroup.pid).pgid);
  assert.notEqual(group, 0); assert.notEqual(group, 1);

  const outcome = await result;
  assert.equal(outcome.code, 'dependencies_install_failed'); assert.match(outcome.message, /timed out/);
  const remaining = await until(() => ({ group: groupMembers(group).map(process => process.pid),
    observed: observed.filter(sameProcessRunning).map(process => process.pid) }),
  state => state.group.length === 0 && state.observed.length === 0);
  assert.deepEqual(remaining, { group: [], observed: [] }, 'no runnable process remains in the preparation group');
  assert.deepEqual(inStore(), [], 'no process still has a working directory inside the preparation store');
  // And nothing else was touched.
  assert.equal(alive(process.pid), true);
  assert.equal(alive(sibling.pid), true, 'a child of this process in this process\'s group survives');
  assert.equal(alive(siblingOwnGroup.pid), true, 'a child in another group survives');
  assert.equal(stat(process.pid).pgid, self.pgid);
  console.log('PASS prepare-kill-scope: the timeout kill removes only the preparation\'s own process group');
} finally {
  for (const child of [sibling, siblingOwnGroup]) try { child.kill('SIGKILL'); } catch {}
  stalled.close();
  fs.chmodSync(home, 0o700);
  fs.rmSync(home, { recursive: true, force: true });
}
