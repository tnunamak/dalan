// What a later run finds on a Mac of a command whose runner crashed, when a program of it shows no environment (Apple's own
// programs never do). The first tests give the lists by hand and run everywhere; the last ones crash a real one on a Mac.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { macIdentities, startCommand, whatIsLeft } from './worker-command.mjs';

const record = { pid: null, marker: 'mine', serial: 100, coalition: 7 };
const over = { ...record, pid: 2 ** 30 }; // a process group that does not exist
// Each process: [pid, serial, parent's serial, coalition, environment it shows].
const world = (...processes) => {
  const text = shown => processes.map(([pid, , , , env = '']) => `${pid} ${pid} S /bin/x${pid}${shown && env ? ` ${env}` : ''}`).join('\n');
  const identities = pids => [...pids.map(pid => { const [, serial, parent, coalition] = processes.find(one => one[0] === pid); return { pid, serial, parent, coalition }; }), { pid: 1, serial: 999, parent: 1, coalition: 7 }];
  return { platform: 'darwin', ps: () => ({ status: 0, stdout: text(true) }), plain: () => ({ status: 0, stdout: text(false) }), identities };
};
const state = (look, of = over) => { const left = whatIsLeft(of, look); return [left.state, left.pids]; };

test('a program without its mark holds the job when its parent ended after the command began', () => {
  assert.deepEqual(state(world([11, 105, 101, 7])), ['unknown', [11]]);
  assert.deepEqual(state(world([11, 105, 101, 7], [12, 106, 105, 7])), ['unknown', [11, 12]], 'and what it started');
});

test('what cannot be the command\'s does not hold the job', () => {
  for (const [why, ...processes] of [
    ['another terminal or service', [11, 105, 101, 8]],
    ['started before the command', [11, 90, 80, 7]],
    ['started by a program that is older than the command and ended', [11, 105, 90, 7]],
    ['a new window of the same terminal', [10, 50, 1, 7, 'A=1'], [11, 105, 50, 7], [12, 106, 105, 7]],
    ['started by a program that shows another environment', [11, 105, 101, 7, 'A=1'], [12, 106, 105, 7]],
  ]) assert.deepEqual(state(world(...processes)), ['ended', undefined], why);
});

test('a list that is out of date is read again, and one that cannot be read proves nothing', () => {
  const late = world([11, 105, 101, 7]); let turns = 0;
  assert.deepEqual(state({ ...late, ps: () => turns++ ? late.ps() : { status: 0, stdout: '1 1 S x' } }), ['unknown', [11]]);
  assert.equal(turns, 2);
  let asked = 0;
  assert.deepEqual(state({ ...late, identities: pids => asked++ ? late.identities(pids) : [{ pid: 11, gone: true }, { pid: 1, serial: 999 }] }), ['unknown', [11]]);
  assert.equal(asked, 2);
  assert.equal(state({ ...late, identities: () => null })[0], 'unknown');
  assert.equal(state({ ...late, plain: () => ({ status: 1 }) })[0], 'unknown');
  assert.equal(state(late, { ...over, serial: null, coalition: null })[0], 'unknown', 'the start could not ask');
  assert.equal(state(late, { pid: over.pid, marker: 'mine' })[0], 'ended', 'a record of an older Dalan');
});

const macOnly = process.platform !== 'darwin' && 'needs a Mac';
const ends = pid => { try { process.kill(pid, 'SIGKILL'); } catch { /* it has ended */ } };

test('a Mac says who a process is, also after its parent ended', { skip: macOnly }, () => {
  const [me, asked] = macIdentities([process.pid]);
  assert.equal(asked.parent, me.serial); assert.equal(asked.coalition, me.coalition); assert.ok(asked.serial > me.serial);
});

for (const [how, env] of [['one of Apple\'s programs', ''], ['a program with an empty environment', ',env:{}']]) {
  test(`after a crash ${how} that left the group holds the job until it ends`, { skip: macOnly }, async t => {
    // The command starts it in a group of its own. Then the command is ended as in a crash.
    const code = `const c=require('child_process').spawn(${env ? 'process.execPath,["-e","setTimeout(()=>{},60000)"]' : '"/bin/sleep",["60"]'},{detached:true,stdio:'ignore'${env}});c.unref();console.log(c.pid);setTimeout(()=>{},60000)`;
    const { child, record: saved } = startCommand([process.execPath, '-e', code], { env: process.env, marker: randomUUID() });
    t.after(() => child.kill('SIGKILL'));
    const pid = Number(await new Promise(resolve => child.stdout.once('data', resolve)));
    t.after(() => ends(pid));
    const closed = new Promise(resolve => child.once('close', resolve));
    child.kill('SIGKILL'); await closed;
    // A window that is opened later in the same terminal is not the command's.
    const later = spawn('/bin/sleep', ['60'], { detached: true, stdio: 'ignore' }); t.after(() => later.kill('SIGKILL'));
    const kept = JSON.parse(JSON.stringify(saved)), left = whatIsLeft(kept);
    // A Mac with its system protection off, as at GitHub, shows the environment of Apple's programs too, and so the mark.
    if (env) assert.equal(left.state, 'unknown'); else assert.match(left.state, /^(unknown|running)$/);
    assert.deepEqual(left.pids, [pid]);
    ends(pid);
    for (let turn = 0; turn < 50 && whatIsLeft(kept).state !== 'ended'; turn++) await new Promise(resolve => setTimeout(resolve, 50));
    assert.deepEqual(whatIsLeft(kept), { state: 'ended' });
  });
}
