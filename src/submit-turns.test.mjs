// The same send twice at the same moment is one job, and both senders are told so.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { bridge, job, repo, short, sleep } from './test-support/running-bridge.mjs';
import { createSubmitTurns } from './submit-turns.mjs';

const settled = async promise => Promise.race([promise.then(() => true), sleep(20).then(() => false)]);

test('sends with one key take turns, others never wait, and nothing is kept', async () => {
  const turns = createSubmitTurns(), order = [];
  const first = await turns.take('a');
  const second = turns.take('a').then(end => { order.push('second'); return end; });
  const third = turns.take('a').then(end => { order.push('third'); return end; });
  (await turns.take('b'))();
  assert.equal(await settled(second), false);
  first(); (await second)(); (await third)();
  assert.deepEqual(order, ['second', 'third']);
  assert.equal(turns.size, 0);
});

test('a send that hangs holds the next one for a limited time only', async () => {
  const turns = createSubmitTurns({ longestWaitMs: 5 });
  const hangs = await turns.take('a'), next = await turns.take('a');
  hangs(); assert.equal(turns.size, 1, 'the running send still has its place');
  next(); assert.equal(turns.size, 0);
});

// Holds the first send at the place where the choice of a worker waits for the history, until the file `go` is there. After that, the
// connection of the worker `second` is over.
const preload = home => `
import fs from 'node:fs';
import { Store } from ${JSON.stringify(pathToFileURL(path.join(repo, 'src/store.mjs')).href)};
const read = Store.prototype.refreshForecasts, at = name => ${JSON.stringify(home)} + '/' + name;
Store.prototype.refreshForecasts = async function (...args) {
  if (fs.existsSync(at('hold'))) {
    fs.renameSync(at('hold'), at('held'));
    while (!fs.existsSync(at('go'))) await new Promise(resolve => setTimeout(resolve, 5));
    this.db.prepare("INSERT INTO relationships(relationship_id,my_roles,counterpart_ref,pattern,continuity,onward,created_at) VALUES('rel_second','[]','second','outbound_only','unknown','none',?)").run(new Date().toISOString());
    this.endRelationship('rel_second');
  }
  return read.apply(this, args);
};`;

test('two equal sends that overlap give one job and two good answers', async t => {
  const files = fs.mkdtempSync(path.join(process.env.TMPDIR ?? '/tmp', 'turns-'));
  t.after(() => fs.rmSync(files, { recursive: true, force: true }));
  fs.writeFileSync(path.join(files, 'preload.mjs'), preload(files));
  const connections = [{ issuer: 'https://issuer.example', subject: 'second', client_id: 'second' }];
  const b = await bridge(t, { others: { second: { connections } },
    env: { NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import=${path.join(files, 'preload.mjs')}` } });
  const send = (id, extra = {}) => b.admin('/submit', { method: 'POST', body: { assignment: job(id, extra), owner_token: 'owner-of-the-job', consumer: 'owner-digest' } });
  fs.writeFileSync(path.join(files, 'hold'), '');
  const early = send('req_turns_1');
  while (!fs.existsSync(path.join(files, 'held'))) assert.equal(await settled(early), false, 'the first send ended before it was held');
  const late = send('req_turns_1');
  assert.equal((await send('req_turns_other')).status, 200, 'another job does not wait');
  // Without turns, the late one is stored now, for the first worker of the list. The connection of that worker then ends, so the early
  // one, which has not chosen yet, chooses the other worker and finds its own job in the way.
  await Promise.race([late, sleep(500)]);
  fs.writeFileSync(path.join(files, 'go'), '');
  const answers = await Promise.all([early, late]);
  for (const answer of answers) assert.equal(answer.status, 200, short(answer.body));
  assert.deepEqual(answers.map(answer => answer.body.request_id), ['req_turns_1', 'req_turns_1']);
  assert.equal(answers.filter(answer => answer.body.duplicate === true).length, 1, short(answers.map(answer => answer.body)));
  const changed = await send('req_turns_1', { brief: 'Read another text.' });
  assert.equal(changed.status, 400); assert.match(changed.body.error, /conflict/);
});
