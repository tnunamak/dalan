import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { answerThroughJournal, journalPath, prepare, questionFromBridgeReadback, readJournal, reconcile, send } from '../src/answer-journal.mjs';

const job = 'synthetic-job';
const questionId = 'question-io';
const text = 'Synthetic answer only';

function fixture(t) {
  const receiptsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-answer-io-'));
  t.after(() => fs.rmSync(receiptsDir, { recursive: true, force: true }));
  return { receiptsDir, file: journalPath(receiptsDir, job, questionId) };
}

function recordingIo(calls, overrides = {}) {
  return new Proxy(fs, {
    get(target, key) {
      if (Object.hasOwn(overrides, key)) return overrides[key];
      const value = Reflect.get(target, key);
      if (typeof value !== 'function') return value;
      return (...args) => {
        calls.push({ op: key, args });
        return Reflect.apply(value, target, args);
      };
    },
  });
}

test('send writes and syncs committed state through the injected io', async t => {
  const { receiptsDir, file } = fixture(t);
  const calls = [];
  const io = recordingIo(calls);
  const prepared = await prepare(job, questionId, text, { receiptsDir, io, readRevision: async () => 7 });
  assert.ok(calls.some(c => c.op === 'readFileSync' && c.args[0] === file));
  calls.length = 0; // Observe send alone, not the preparation writes.
  const reply = { answered: true };
  assert.equal(await send(prepared, { io, post: async envelope => {
    assert.equal(envelope.expected_revision, 7);
    return reply;
  } }), reply);
  const writes = calls.filter(c => c.op === 'writeFileSync');
  assert.equal(writes.length, 1);
  assert.equal(JSON.parse(writes[0].args[1]).state, 'committed');
  const renames = calls.filter(c => c.op === 'renameSync');
  assert.equal(renames.length, 1);
  assert.equal(renames[0].args[1], file);
  assert.equal(calls.filter(c => c.op === 'fsyncSync').length, 2);
  assert.equal(readJournal(file, job, questionId, io).state, 'committed');
});

test('failed committed rename preserves and re-sends the original envelope', async t => {
  const { receiptsDir, file } = fixture(t);
  const calls = [];
  let failCommit = true;
  const crash = new Error('synthetic committed-state rename failure');
  const io = recordingIo(calls, {
    renameSync(from, to) {
      calls.push({ op: 'renameSync', args: [from, to] });
      const staged = JSON.parse(fs.readFileSync(from, 'utf8'));
      if (to === file && staged.state === 'committed' && failCommit) {
        failCommit = false;
        throw crash;
      }
      return fs.renameSync(from, to);
    },
  });
  let revisions = 0;
  const envelopes = [];
  const deps = {
    receiptsDir, io,
    readRevision: async () => { revisions++; return 7; },
    post: async envelope => { envelopes.push({ ...envelope }); return { answered: true }; },
  };
  await assert.rejects(answerThroughJournal({ job, questionId, text, ...deps }), error => error === crash);
  const saved = readJournal(file, job, questionId, io);
  assert.equal(saved.state, 'prepared');
  assert.equal(saved.expected_revision, 7);
  const links = calls.filter(c => c.op === 'linkSync').length;
  assert.equal(links, 1);
  await answerThroughJournal({ job, questionId, text, ...deps });
  assert.equal(revisions, 1); // No new prepare/revision fetch after the simulated crash.
  assert.equal(calls.filter(c => c.op === 'linkSync').length, links);
  assert.equal(envelopes.length, 2);
  assert.deepEqual(envelopes[1], envelopes[0]);
  assert.deepEqual(envelopes[0], {
    id: job, question_id: questionId, command_key: 'answer:' + questionId,
    expected_revision: 7, text,
  });
  assert.equal(readJournal(file, job, questionId, io).state, 'committed');
});

test('reconcile reads and confirms saved state using injected io', async t => {
  const { receiptsDir, file } = fixture(t);
  const calls = [];
  const io = recordingIo(calls);
  await prepare(job, questionId, text, { receiptsDir, io, readRevision: async () => 7 });
  calls.length = 0;
  assert.deepEqual(await reconcile(job, questionId, {
    receiptsDir, io, readQuestion: async () => ({ answer: text }),
  }), { state: 'confirmed' });
  assert.ok(calls.some(c => c.op === 'readFileSync' && c.args[0] === file));
  assert.ok(calls.some(c => c.op === 'writeFileSync' && JSON.parse(c.args[1]).state === 'committed'));
  assert.equal(calls.filter(c => c.op === 'renameSync').length, 1);
  assert.equal(calls.filter(c => c.op === 'fsyncSync').length, 2);
});

test('reconcile reports an expired question as stale, not pending (M-210)', async t => {
  const { receiptsDir, file } = fixture(t);
  await prepare(job, questionId, text, { receiptsDir, readRevision: async () => 7 });
  assert.deepEqual(await reconcile(job, questionId, {
    receiptsDir, readQuestion: async () => ({ answer: null, park: { state: 'expired' } }),
  }), { state: 'stale' });
  assert.equal(readJournal(file, job, questionId).state, 'stale');
});

test('send settles a server answer_conflict by reading back instead of resending (M-419)', async t => {
  const { receiptsDir, file } = fixture(t);
  const prepared = await prepare(job, questionId, text, { receiptsDir, readRevision: async () => 7 });
  let posts = 0;
  const conflict = Object.assign(new Error('answer_conflict: a different answer is recorded'), { kind: 'http', http_status: 409 });
  await assert.rejects(send(prepared, {
    post: async () => { posts++; throw conflict; },
    readQuestion: async () => ({ answer: 'A different synthetic answer' }),
  }), error => error.code === 'answer_conflict' && /different answer is already recorded/.test(error.message));
  assert.equal(posts, 1);
  assert.equal(readJournal(file, job, questionId).state, 'prepared');
});

function syntheticClockJournal() {
  const receiptsDir='/fixture/receipt-clock', file=journalPath(receiptsDir,job,questionId);
  const entry={v:1,job,question_id:questionId,key:'answer:'+questionId,text,expected_revision:7,state:'prepared'};
  const files=new Map([[file,JSON.stringify(entry)]]), handles=new Map(), operations=[];
  let nextFd=0;
  const io={
    readFileSync(name) { assert.ok(files.has(name),name); return files.get(name); },
    openSync(name) { const fd=++nextFd; handles.set(fd,name); return fd; },
    writeFileSync(fd,bytes) { files.set(handles.get(fd),bytes); },
    fsyncSync(fd) { operations.push(['sync',handles.get(fd)]); },
    closeSync(fd) { handles.delete(fd); },
    renameSync(from,to) { assert.ok(files.has(from)); files.set(to,files.get(from)); files.delete(from); operations.push(['rename',to]); },
    rmSync(name) { files.delete(name); },
  };
  const readback=listing=>reconcile(job,questionId,{
    receiptsDir,io,readQuestion:async()=>questionFromBridgeReadback(listing,job,questionId),
  });
  return {entry,file,io,operations,readback};
}

function listingAt(bridge_time, fields={}) {
  const {park,...question}=fields;
  return {request_id:job,bridge_time,questions:[
    {question_id:'different-fixture-question',answer:'Unrelated'},
    {question_id:questionId,answer:null,park:{state:'parked',...park},...question},
  ]};
}

test('a parked answer uses the matching bridge clock, independent of local wall time',async()=>{
  const local=Date.now(), live=syntheticClockJournal(), expired=syntheticClockJournal();
  const elapsedOnHost=local-3600000, futureOnHost=local+3600000;
  assert.deepEqual(await live.readback(listingAt(new Date(elapsedOnHost-1).toISOString(),
    {bridge_time:new Date(futureOnHost).toISOString(),park:{expires_ms:elapsedOnHost}})),{state:'pending'});
  assert.deepEqual(readJournal(live.file,job,questionId,live.io),live.entry);
  assert.deepEqual(live.operations,[],'pending readback must not change the saved attempt');
  assert.deepEqual(await expired.readback(listingAt(new Date(futureOnHost).toISOString(),
    {park:{expires_at:new Date(futureOnHost).toISOString()}})),{state:'stale'});
  assert.equal(readJournal(expired.file,job,questionId,expired.io).state,'stale');
});

test('missing, invalid, or mismatched bridge readback preserves the retry envelope as unknown',async()=>{
  const expiry=Date.now()+3600000;
  for(const listing of [
    listingAt(undefined,{park:{expires_ms:expiry}}),
    listingAt('invalid timestamp',{park:{expires_ms:expiry}}),
    {...listingAt(new Date().toISOString(),{park:{expires_ms:expiry}}),request_id:'different-fixture-job'},
  ]) {
    const f=syntheticClockJournal();
    await assert.rejects(f.readback(listing),{code:'answer_state_unknown'});
    assert.deepEqual(readJournal(f.file,job,questionId,f.io),{...f.entry,state:'unknown'});
  }
});

test('explicit terminal state and matching answer are conclusive even without usable clock evidence',async()=>{
  const stale=syntheticClockJournal(), confirmed=syntheticClockJournal();
  assert.deepEqual(await stale.readback(listingAt(undefined,{park:{state:'expired'}})),{state:'stale'});
  assert.equal(readJournal(stale.file,job,questionId,stale.io).state,'stale');
  assert.deepEqual(await confirmed.readback(listingAt('invalid timestamp',{answer:text})),{state:'confirmed'});
  const entry=readJournal(confirmed.file,job,questionId,confirmed.io);
  assert.equal(entry.state,'committed');
  assert.equal(Object.hasOwn(entry,'text'),false);
  assert.match(entry.text_sha256,/^[0-9a-f]{64}$/);
  assert.deepEqual(confirmed.operations.map(([op])=>op),['sync','rename','sync']);
});
