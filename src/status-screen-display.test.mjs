import assert from 'node:assert/strict';
import test from 'node:test';
import {terminalSafeLine} from './terminal-safe.mjs';
import {screenWorkerRows, screenUnreadWorkerLines, fullUnreadWorkerLines} from './status-screen-display.mjs';
import {formatStatusScreen, formatStatusSummary} from './status-summary.mjs';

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

// The short screen, through the real formatter: invented workers, a fixed time.
const at = minutes => new Date(now - minutes*60000).toISOString();
const doc = (minutes, counts = {}) => ({last_call_at: minutes === null ? null : at(minutes), counts: Object.entries(counts).map(([status,count]) => ({status,count}))});
const screenOf = (status, more = {}) => formatStatusScreen(status, {home:'/h', url:'http://127.0.0.1:8799', now, ...more}).split('\n');
const busyWorkers = () => ({
  'build-a': doc(1,{claimed:1,finished:4}), 'build-b': doc(2,{claimed:2,finished:1}), 'review-c': doc(1,{queued:1,finished:3}),
  ...Object.fromEntries(['d','e','f','g','h','i','j'].map((x,i) => [`free-${x}`, doc(5+i,{finished:i+1})])),
  'old-k': doc(9*24*60,{finished:12}), 'new-l': doc(null),
});
const busy = () => ({by_worker: busyWorkers(), oldest_queue_age_ms: 120000,
  owner_attention: {unseen: {total: 4, counts: {open_questions: 2, blocked_notes: 1, failed_commands: 1}}},
  disk: {free_bytes: 5e8, low_below_bytes: 1e9}});

test('a busy screen gives the verdict, what waits and the next action before the worker table', () => {
  const status = busy(), before = JSON.stringify(status);
  const lines = screenOf(status);
  const action = lines.findIndex(line => line.startsWith('Do now:')), table = lines.indexOf('Workers');
  console.log(`busy example: ${action} lines before the action`);
  assert.ok(action >= 0 && table >= 0 && action < table, `the action is on line ${action+1}, below the worker table on line ${table+1}`);
  assert.deepEqual(lines.slice(0,3), ['Dalan is working.',
    'Waiting for you: 2 questions from workers, 1 note that a worker is blocked, 1 job whose command failed at once',
    'Do now: look at what waits for you: dalan inbox --all']);
  const rows = lines.slice(table+1, table+6);
  assert.deepEqual(rows.map(line => line.trim().split(' ')[0]), ['build-a','build-b','review-c','7','2']);
  assert.equal(rows[3], '  7 free workers seen in the last day · 28 finished (12 in all; each one: dalan status --all)');
  assert.equal(rows[4], '  2 workers not seen for a day or more · 12 finished (individual rows in --all)');
  assert.ok(!lines.some(line => /^ {2}free-/.test(line)), 'no free worker keeps a row of its own');
  assert.match(lines[table+6], /^Disk almost full/, 'the warning stays below the table');
  assert.ok(rows.every(line => line.length <= 100));
  assert.equal(JSON.stringify(status), before, 'the status document is not changed');
});

test('the same input gives the same screen, whatever order the workers arrive in', () => {
  const reversed = {...busy(), by_worker: Object.fromEntries(Object.entries(busyWorkers()).reverse())};
  assert.deepEqual(screenOf(reversed), screenOf(busy()));
  assert.deepEqual(screenOf(busy()), screenOf(busy()));
});

test('fresh setup, a worker that never connected, and a pause keep their next action at the top', () => {
  const none = screenOf({by_worker: {}});
  assert.deepEqual(none.slice(0,3), ['Dalan is running, but it has no worker yet.', 'Waiting for you: nothing', 'Do now: dalan worker add NAME, then dalan connect start --worker NAME']);
  assert.ok(!none.includes('Workers'));
  const solo = screenOf({by_worker: {solo: doc(null)}});
  assert.equal(solo[0], 'Dalan is running, but no worker has connected yet.');
  assert.match(solo[2], /^Do now: connect one: dalan connect start --worker solo /);
  const paused = screenOf({...busy(), paused: true});
  assert.match(paused[0], /^Dalan is running but paused, so no job is handed out/);
  assert.equal(paused[2], 'Do now: dalan resume');
  assert.ok(paused.indexOf('Do now: dalan resume') < paused.indexOf('Workers'));
});

test('an old unread result does not hide the fact that waiting work is still unclaimed', () => {
  const lines = screenOf({by_worker: {helper: doc(1, {queued:1,finished:2})}, oldest_queue_age_ms:120000,
    waiting_for_person:{unread_results:{count:1,oldest_at:at(2880)}}});
  assert.equal(lines[0], 'Dalan is running. No worker has the waiting work now.');
  const justSent = screenOf({by_worker: {helper: doc(1, {queued:1})}, oldest_queue_age_ms:null});
  assert.equal(justSent[0], 'Dalan is working.', 'a wait of unknown length is not called long');
  assert.match(lines[1], /1 finished result not read/);
  assert.match(lines.find(line => line.startsWith('Do now:')), /look at what waits for you: dalan inbox --all. Meanwhile, wait for helper to take its job/);
});

test('normal use with a few workers keeps a row for each one', () => {
  const lines = screenOf({by_worker: {'one-busy': doc(1,{claimed:1,finished:2}), 'two-free': doc(3,{finished:5}), 'three-free': doc(4)}});
  assert.deepEqual(lines.slice(0,3), ['Dalan is working.', 'Waiting for you: nothing', 'Do now: nothing. To send a job: dalan submit --help']);
  const table = lines.indexOf('Workers');
  assert.deepEqual(lines.slice(table+1, table+4).map(line => line.trim().split(' ')[0]), ['one-busy','three-free','two-free']);
  assert.ok(!lines.some(line => line.includes('free workers seen')));
});

test('up to three free connected workers keep their rows; a fourth makes one count line', () => {
  const free = n => Array.from({length:n}, (_,i) => w(`f${i}`,0,0,i));
  assert.equal(screenWorkerRows(free(3),options).length, 5);
  assert.deepEqual(screenWorkerRows([w('busy',0,1,0),...free(4)],{...options, cli:'npx dalan'}), ['', 'Workers',
    '  busy  last seen 1 min ago · 0 waiting · 1 in progress · 0 finished',
    '  4 free workers seen in the last day · 6 finished (5 in all; each one: npx dalan status --all)']);
});

test('detailed status still has one line for every worker, and no grouping', () => {
  const detail = formatStatusSummary(busy(), {home:'/h', url:'http://127.0.0.1:8799', now}).split('\n');
  assert.deepEqual(detail.filter(line => line.startsWith('Worker ')).map(line => line.split(':')[0].slice(7)), Object.keys(busyWorkers()).sort((a,b) => a.localeCompare(b)));
  assert.match(detail[0], /^Bridge: running/);
  assert.ok(!detail.some(line => line.includes('free workers seen')));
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
