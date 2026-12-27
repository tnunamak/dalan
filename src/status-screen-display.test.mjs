import assert from 'node:assert/strict';
import test from 'node:test';
import {terminalSafeLine} from './terminal-safe.mjs';
import {screenWorkerRows, screenUnreadWorkerLines, fullUnreadWorkerLines} from './status-screen-display.mjs';

const age = ms => `${Math.round(ms/60000)} min`;
const waitingDetail = (oldest, background) => oldest === null ? '' : ` (oldest ${age(oldest)})`;
const now = Date.parse('2026-12-28T12:00:00Z');
const w = (name, queued, claimed, finished, sinceCall = 60000) => ({name, queued, claimed, finished, sinceCall, waitingTurn: 0});
const DAYS_9 = 9*24*60*60*1000;
const options = {age, waitingDetail, oldestMs: 300000, waitingCount: 1};

test('the short table puts active work first, keeps a free worker that is connected, and counts the rest', () => {
  const workers = [w('a-idle',0,0,12,DAYS_9),w('b-wait',2,0,3),w('c-idle',0,0,7,null),w('d-free',0,0,5),w('z-working',0,1,4)];
  const lines = screenWorkerRows(workers,options);
  assert.deepEqual(lines, ['', 'Workers',
    '  z-working  last seen 1 min ago · 0 waiting · 1 in progress · 4 finished',
    '  b-wait     last seen 1 min ago · 2 waiting (oldest 5 min) · 0 in progress · 3 finished',
    '  d-free     last seen 1 min ago · 0 waiting · 0 in progress · 5 finished',
    '  2 workers not seen for a day or more · 19 finished (individual rows in --all)']);
  assert.ok(lines.every(line => line.length <= 100));
  assert.equal(workers[0].name,'a-idle');
});

test('the compact alert lines name every worker and count repeated messages using the oldest timestamp', () => {
  const alert = (worker, minutes, preview) => ({worker,created_at:new Date(now-minutes*60000).toISOString(),preview});
  const unread = [alert('A',2,'a2'),alert('B',5,'b'),alert('A',10,'a10'),alert('A',4,'a4'),alert('C',3,'c'),alert('D',1,'d')];
  const lines = screenUnreadWorkerLines(unread,now,{age,terminalSafeLine});
  assert.equal(lines.length,4);
  assert.equal(lines[0],'A worked on, but has not read 3 of your messages (oldest 10 min ago).');
  assert.equal(lines[1],'B worked on, but has not read your message of 5 min ago: b');
  assert.match(lines[3],/^D worked on/);
  assert.ok(lines.every(line => line.length <= 100));
  assert.equal(unread.length,6);
});

test('the single idle worker remains counted and no rows are fabricated for an empty list', () => {
  assert.deepEqual(screenWorkerRows([w('one',0,0,0,null)],options),['','Workers','  1 worker not seen for a day or more · 0 finished (individual rows in --all)']);
  assert.deepEqual(screenWorkerRows([],options),[]);
  assert.deepEqual(screenUnreadWorkerLines([],now,{age,terminalSafeLine}),[]);
});

test('unknown alert ages are not reported as a known oldest time', () => {
  const lines = screenUnreadWorkerLines([
    {worker:'A',created_at:'invalid',preview:'unknown'},
    {worker:'A',created_at:new Date(now-60000).toISOString(),preview:'known'}
  ],now,{age,terminalSafeLine});
  assert.deepEqual(lines,['A worked on, but has not read 2 of your messages (oldest known 1 min ago).']);
});

test('full detail keeps every unread message and its existing sanitized words', () => {
  const unread=Array.from({length:7},(_,i)=>({
    worker:i===6?'B':'A',created_at:new Date(now-i*60000).toISOString(),preview:i===6?'last\u001b[31m line':'message '+i
  }));
  const lines=fullUnreadWorkerLines(unread,now,{age,terminalSafeLine});
  assert.equal(lines.length,7);
  assert.equal(lines[0],'A worked on, but has not read your message of 0 min ago: message 0');
  assert.equal(lines[6],terminalSafeLine('B worked on, but has not read your message of 6 min ago: last\u001b[31m line'));
  assert.ok(!lines[6].includes('\u001b'));
  assert.deepEqual(fullUnreadWorkerLines([{worker:'A',created_at:'not a time',preview:'hello'}],now,{age,terminalSafeLine}),
    ['A worked on, but has not read your message of unknown time: hello']);
});
