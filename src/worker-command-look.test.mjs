// What a look at a command's processes says when they start and end while the list is read. The lists are given by hand, so
// the order of events is the same in every run.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { test } from 'node:test';
import { RUN_MARKER, whatIsLeft } from './worker-command.mjs';

const linuxOnly = process.platform !== 'linux' && 'reads /proc';
const cgroup = linuxOnly ? null : fs.readFileSync('/proc/self/cgroup', 'utf8');
const ended = () => new Promise(resolve => { const child = spawn('/bin/true'); child.once('close', () => resolve(child.pid)); });
const row = (pid, mark) => ({ pid, group: pid, zombie: false, mark });
// Gives the lists in this order, and the last one again after that.
const lists = (...tables) => { const given = () => tables[Math.min(given.times++, tables.length - 1)]; given.times = 0; return given; };

for (const own of [false, true]) {
  test(`a process that hid its mark and ended before it was looked at again: the list is read again (own: ${own})`, { skip: linuxOnly }, async () => {
    const first = await ended(), record = { pid: null, after: 0, marker: randomUUID(), cgroup };
    // The first process was just being started when it was listed. It started the second one and ended.
    const going = lists([row(first, 'hidden')], [row(process.ppid, 'ours')]);
    assert.deepEqual(whatIsLeft(record, { own, list: going }), { state: 'running', pids: [process.ppid], group: false });
    assert.equal(going.times, 2);
    const over = lists([row(first, 'hidden')], []);
    assert.deepEqual(whatIsLeft(record, { own, list: over }), { state: 'ended' });
    assert.equal(over.times, 2);
  });

  test(`a process that shows its mark at the second look is the command's (own: ${own})`, { skip: linuxOnly }, async t => {
    const marker = randomUUID();
    const child = spawn(process.execPath, ['-e', 'console.log(1);setInterval(()=>{},1000)'], { env: { ...process.env, [RUN_MARKER]: marker }, stdio: ['ignore', 'pipe', 'ignore'] });
    t.after(() => child.kill('SIGKILL'));
    await new Promise(resolve => child.stdout.once('data', resolve));
    assert.deepEqual(whatIsLeft({ pid: null, after: 0, marker, cgroup }, { own, list: lists([row(child.pid, 'hidden')]) }), { state: 'running', pids: [child.pid], group: false });
  });
}

test('processes that never stop starting and ending are not said to be over', { skip: linuxOnly }, async () => {
  const gone = await ended();
  const left = whatIsLeft({ pid: null, after: 0, marker: randomUUID(), cgroup }, { list: () => [row(gone, 'hidden')] });
  assert.equal(left.state, 'unknown');
});

// The control groups as version 2 alone shows them, and as a computer does that also has a part of version 1.
for (const [form, before] of [['one line', ''], ['two lines', '1:net_cls:/\n']]) {
  const mine = `${before}0::/user.slice/runner.scope\n`, record = () => ({ pid: null, after: 0, marker: randomUUID(), cgroup: mine });
  for (const own of [false, true]) {
    test(`programs of other services that end during every look do not keep a command from being over (${form}, own: ${own})`, { skip: linuxOnly }, async () => {
      const stranger = { ...row(await ended(), 'hidden'), cgroup: `${before}0::/another.service\n` };
      const list = lists([stranger]);
      assert.deepEqual(whatIsLeft(record(), { own, list }), { state: 'ended' });
      assert.equal(list.times, 2);
    });
  }
  test(`a program that ended and can be the command's still counts (${form})`, { skip: linuxOnly }, async () => {
    const gone = row(await ended(), 'hidden');
    // The command's own group; the same after it was removed; and only version 1, which shows "/" for any process that ends.
    for (const cgroup of [mine, mine.replace(/\n$/, ' (deleted)\n'), '1:net_cls:/\n', '1:name=systemd:/\n'])
      assert.equal(whatIsLeft(record(), { list: () => [{ ...gone, cgroup }] }).state, 'unknown', cgroup);
  });
}

test('where every process is in the group "/", an ended one still counts', { skip: linuxOnly }, async () => {
  const everyone = '1:name=systemd:/\n0::/\n', gone = { ...row(await ended(), 'hidden'), cgroup: everyone };
  assert.equal(whatIsLeft({ pid: null, after: 0, marker: randomUUID(), cgroup: everyone }, { list: () => [gone] }).state, 'unknown');
});

test('what a program of another service started just before it ended is found', { skip: linuxOnly }, async () => {
  const stranger = { ...row(await ended(), 'hidden'), cgroup: cgroup.replace(/^0::.*$/m, '0::/another.service') };
  const list = lists([stranger], [row(process.ppid, 'ours')]);
  assert.deepEqual(whatIsLeft({ pid: null, after: 0, marker: randomUUID(), cgroup }, { list }), { state: 'running', pids: [process.ppid], group: false });
  assert.equal(list.times, 2);
});
