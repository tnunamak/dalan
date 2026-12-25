// What a sender and the person at the runner learn when an agent is at its limit, says nothing, or works without a word.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { promisify } from 'node:util';
import { defaultPath } from './paths.mjs';
import { scratchDir } from './test-support/scratch.mjs';
import { bin, runner, world } from './test-support/worker-run-world.mjs';
import { FREE_LIMIT_SHARED, NO_WORK_YET, filesChanged, logReader, saidSomething, transcriptWorked } from './worker-signs.mjs';

const QUESTION = { inputs: [], execution_scope: 'read-only' };
// The same agent under the name of a program that Dalan knows.
const as = (w, name) => {
  const file = path.join(w.user, name);
  fs.writeFileSync(file, `#!/bin/sh\nexec '${w.command[0]}' "$@"\n`, { mode: 0o755 });
  return { ...w, command: [file, w.command[1], 'run'] };
};
// How often the sender got a message that this job met a limit.
const told = (w, id) => {
  const db = new DatabaseSync(path.join(defaultPath(w.home, '.local/share/dot-bridge'), 'bridge.db'), { readOnly: true });
  try { return db.prepare("SELECT count(*) n FROM notifications WHERE request_id=? AND body LIKE '%met its usage limit%'").get(id).n; }
  finally { db.close(); }
};
// What `dalan wait` answers, whatever its exit code says.
const waited = async (w, id) => {
  const { stdout } = await promisify(execFile)(process.execPath, [bin, 'wait', id, '--timeout', '50'], { env: w.cliEnv, encoding: 'utf8' }).catch(error => error);
  return JSON.parse(stdout);
};

test('an OpenCode that waits at its limit without a word is stopped, and the one who waits reads why', async t => {
  const w = await world(), id = await w.send(t, 'loglimit', QUESTION), wait = waited(w, id), run = runner(t, as(w, 'opencode'));
  assert.equal(await run.exited, 1);
  assert.match(run.out(), /The command met its usage limit\. The job is back in the queue.*until you start the runner again\. The command said:\n {2}The usage limit of its model is reached\./);
  const reply = await wait;
  assert.equal(reply.status, 'blocker');
  assert.match(reply.blocker_text, /w1's command met its usage limit: "The usage limit of its model is reached\."/);
  assert.match(reply.blocker_text, new RegExp(`dalan cancel ${id}`));
  assert.doesNotMatch(run.out() + run.err() + JSON.stringify(reply) + JSON.stringify(await w.job(id)), /Private words of the log|timestamp=/);
  // The runner has ended, so neither this job nor the next one is taken, and the sender was told once.
  const next = await w.send(t, 'answer', QUESTION);
  for (const job of [id, next]) assert.equal((await w.job(job)).status, 'queued');
  assert.equal(told(w, id), 1);
});

test('a limit in the middle of the work ends the job with a report, and the runner takes no next one', async t => {
  const w = await world(), id = await w.send(t, 'loglate', QUESTION), next = await w.send(t, 'answer', QUESTION), run = runner(t, as(w, 'opencode'));
  assert.equal(await run.exited, 1);
  assert.match(run.out(), /The command met its usage limit\. No job is taken until you start the runner again\./);
  const { report } = await w.job(id);
  assert.equal(report.outcome, 'blocked');
  assert.match(report.summary, /met its usage limit after/);
  assert.doesNotMatch(run.out() + run.err() + JSON.stringify(report), /Private words of the log|timestamp=/);
  assert.equal((await w.job(next)).status, 'queued');
});

test('an OpenCode that names its limit and ends with an error is at its limit, at once and later', async t => {
  const w = await world(), id = await w.send(t, 'limiterror', QUESTION), run = runner(t, as(w, 'opencode'));
  assert.equal(await run.exited, 1);
  assert.match(run.out(), /The command met its usage limit\. The job is back in the queue/);
  assert.match(run.out(), /Error: Free usage limit reached\. Connect a provider/);
  assert.doesNotMatch(run.out(), /ended at once with an error/);
  assert.equal((await w.job(id)).status, 'queued');
  assert.equal(told(w, id), 1);
  await w.cli('cancel', id);
  const late = await w.send(t, 'limitlate', QUESTION), next = await w.send(t, 'answer', QUESTION), again = runner(t, as(w, 'opencode'));
  assert.equal(await again.exited, 1);
  assert.match(again.out(), /The command met its usage limit\. No job is taken until you start the runner again\./);
  assert.match((await w.job(late)).report.summary, /met its usage limit after/);
  assert.equal((await w.job(next)).status, 'queued');
});

test('an agent that quotes a limit message from its job while it works is not stopped', async t => {
  const w = await world(), brief = 'mode:quoting\nThe file says: Free usage limit reached. Connect a provider or switch models.';
  const mark = path.join(w.home, '.dalan-trial');
  t.after(() => fs.rmSync(mark, { force: true }));
  for (const trial of [false, true]) {
    if (trial) fs.writeFileSync(mark, '');
    const id = await w.send(t, 'quoting', { ...QUESTION, brief }), run = runner(t, w);
    await run.says(/done: answer sent/);
    assert.match((await w.job(id)).report.result, /That is what the file says\.$/);
    run.child.kill('SIGINT'); await run.exited;
  }
});

test('an answer after the limit message, or a copied log line, stops nothing', async t => {
  const w = await world();
  for (const [mode, says] of [['logon', 'Another model answered.'], ['logcopy', 'The copied line is no limit.']]) {
    const id = await w.send(t, mode, QUESTION), run = runner(t, as(w, 'opencode'));
    await run.says(/done: answer sent/);
    const { report } = await w.job(id);
    assert.equal(report.outcome, 'completed', mode);
    assert.equal(report.result, says);
    run.child.kill('SIGINT'); await run.exited;
  }
});

test('a silent agent is not stopped: the wait ends with that, and a later answer still arrives', async t => {
  const w = await world(), id = await w.send(t, 'silent', QUESTION), wait = waited(w, id), run = runner(t, w);
  await run.says(/No work of the command is visible yet\. The sender is told, and the job goes on\./);
  const reply = await wait;
  assert.equal(reply.status, 'blocker');
  assert.match(reply.blocker_text, /No work is visible yet.*Dalan cannot tell which\. The job goes on\./);
  assert.equal(reply.requester_advice[0].code, 'no_work_visible');
  assert.equal((await w.job(id)).status, 'claimed');
  fs.writeFileSync(path.join(w.seen, 'go'), '');
  t.after(() => fs.rmSync(path.join(w.seen, 'go'), { force: true }));
  await run.says(/done: answer sent/);
  assert.equal((await w.job(id)).report.result, 'I was thinking.');
});

test('an agent that prints nothing but changes a file is at work, and nobody is told otherwise', async t => {
  const w = await world(), id = await w.send(t, 'silentwork'), run = runner(t, w);
  await run.says(/done: 1 file changed/);
  assert.doesNotMatch(run.out(), /No work/);
  assert.equal((await w.job(id)).report.outcome, 'completed');
});

test('a Claude Code that prints nothing before its end is at work once its transcript holds an answer, also in a trial', async t => {
  const w = await world(), mark = path.join(w.home, '.dalan-trial');
  // A trial starts Claude Code only with a sign-in.
  fs.mkdirSync(path.join(w.user, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(w.user, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: 'made-up', expiresAt: Date.now() + 3_600_000 } }));
  t.after(() => fs.rmSync(mark, { force: true }));
  for (const trial of [false, true]) {
    if (trial) fs.writeFileSync(mark, '');
    const id = await w.send(t, 'transcript', QUESTION), run = runner(t, as(w, 'claude'));
    await run.says(/done: answer sent/);
    assert.doesNotMatch(run.out(), /No work/);
    assert.equal((await w.job(id)).report.result, 'I read the files.');
    run.child.kill('SIGINT'); await run.exited;
  }
});

test('a trial shows the command of another agent, and starts none', async t => {
  const w = await world(), tools = scratchDir('wr-tools-'), started = path.join(tools, 'started'), mark = path.join(w.home, '.dalan-trial');
  fs.writeFileSync(path.join(tools, 'claude'), `#!/bin/sh\ntouch '${started}'\n`, { mode: 0o755 });
  const env = { PATH: `${tools}${path.delimiter}${w.env.PATH}` }, offer = /Claude Code is on this computer too\. If you are signed in to it.*your own plan.*\n  DALAN_HOME=.*worker run w1 -- claude -p/;
  t.after(() => fs.rmSync(mark, { force: true }));
  for (const [mode, trial] of [['loglimit', false], ['loglimit', true], ['limiterror', true]]) {
    if (trial) fs.writeFileSync(mark, '');
    const id = await w.send(t, mode, QUESTION), run = runner(t, as(w, 'opencode'), { env });
    assert.equal(await run.exited, 1);
    assert.equal(offer.test(run.out()), trial, run.out());
    assert.equal(run.out().includes(FREE_LIMIT_SHARED), trial, 'whose limit it is, once and only in a trial');
    assert.doesNotMatch(run.out(), /--unconfined/, 'the other agent is kept in its job\'s folder too');
    await w.cli('cancel', id);
  }
  assert.equal(fs.existsSync(started), false);
});

test('OpenCode\'s log is read in pieces, only for OpenCode, and the helper that names a session is not the job', () => {
  const line = (run, rest) => `timestamp=2026-12-25T13:14:05.615Z level=ERROR run=${run} ${rest}\n`;
  const limit = (small, words) => `message="stream error" providerID=opencode modelID=m session.id=s small=${small} agent=build mode=primary error.error="${words}"`;
  const read = (command, ...chunks) => { const log = logReader([command]); return [Buffer.concat([...chunks.map(chunk => log.take(Buffer.from(chunk))), log.end()]).toString(), log.limit]; };
  const free = 'AI_APICallError: Free usage limit reached. Free models work in OpenCode.', real = line('ef42', limit(false, free));
  assert.deepEqual(read('/bin/opencode', 'a wor', `d\n${real.slice(0, 90)}`, `${real.slice(90)}the end`), ['a word\nthe end', true]);
  assert.deepEqual(read('codex', real), [real, false]);
  assert.equal(read('opencode', line('ef42', limit(false, `AI_RetryError: Failed after 3 attempts. Last error: ${free}`)))[1], true);
  for (const words of ['AI_APICallError: Overloaded', 'AI_APICallError: the text says Free usage limit reached.']) assert.equal(read('opencode', line('ef42', limit(false, words)))[1], false, words);
  assert.equal(read('opencode', line('ef42', limit(true, free)))[1], false);
  // Only the limit of the free models is shared: a paid plan has its own.
  for (const [words, shared] of [[free, true], ['AI_APICallError: OpenCode Go weekly usage limit reached. Free usage limit reached.', false]]) {
    const log = logReader(['opencode']);
    log.take(Buffer.from(line('ef42', limit(false, words))));
    assert.deepEqual([log.limit, log.free], [true, shared], words);
  }
  assert.deepEqual(read('opencode', line('ef42', 'message=init'), line('0000', limit(false, free))), ['', false]);
  // Nothing of a log line is left, also when words stand before it, when it comes in two pieces, or when the output ends inside it.
  assert.deepEqual(read('opencode', `half ${real}`, 'more timestamp=2026-12-25T13:14:0'), ['half \nmore ', true]);
  for (let cut = 1; cut < real.length; cut++) assert.deepEqual(read('opencode', real.slice(0, cut), real.slice(cut)), ['', true]);
  // Without a line end, words go on at once and a log line is dropped, however long; what follows the line end is read as before.
  const long = 'x'.repeat(100_000), log = logReader(['opencode']);
  assert.ok(log.take(Buffer.from(long)).length > 99_000);
  assert.deepEqual(read('opencode', long, 'timest', `${real.slice(6, -1)} ${long}`, long, `\n${real}the end`), [`${long}\nthe end`, true]);
});

test('signs of work: OpenCode\'s header is none, a changed file and an answer in the job\'s own transcript are', () => {
  assert.equal(saidSomething(['opencode'], '', '\n> build · big-pickle\n'), false);
  assert.equal(saidSomething(['opencode'], '', '> build · big-pickle\n$ npm test'), true);
  assert.equal(saidSomething(['codex'], '', '> build · big-pickle'), true);
  const home = scratchDir('signs-'), folder = path.join(home, 'jobs', 'req_1.a', 'work'), later = Date.now() + 5000;
  fs.mkdirSync(path.join(folder, '.git'), { recursive: true }); fs.mkdirSync(path.join(folder, 'src'));
  for (const name of ['.git/index', 'src/a.js']) fs.writeFileSync(path.join(folder, name), 'x');
  assert.equal(filesChanged(folder, later), false);
  fs.utimesSync(path.join(folder, '.git/index'), later / 1000 + 9, later / 1000 + 9);
  assert.equal(filesChanged(folder, later), false);
  fs.utimesSync(path.join(folder, 'src/a.js'), later / 1000 + 9, later / 1000 + 9);
  assert.equal(filesChanged(folder, later), true);
  const transcript = path.join(home, '.claude', 'projects', fs.realpathSync(folder).replace(/[^A-Za-z0-9]/g, '-'));
  fs.mkdirSync(transcript, { recursive: true });
  fs.writeFileSync(path.join(transcript, 's.jsonl'), '{"type":"user"}\n');
  assert.equal(transcriptWorked(['claude'], folder, { HOME: home }), false);
  fs.appendFileSync(path.join(transcript, 's.jsonl'), '{"type":"assistant"}\n');
  assert.equal(transcriptWorked(['claude'], folder, { HOME: home }), true);
  assert.equal(transcriptWorked(['codex'], folder, { HOME: home }), false);
  fs.renameSync(path.join(transcript, 's.jsonl'), path.join(home, 'elsewhere'));
  fs.symlinkSync(path.join(home, 'elsewhere'), path.join(transcript, 's.jsonl'));
  assert.equal(transcriptWorked(['claude'], folder, { HOME: home }), false);
  assert.match(NO_WORK_YET, /^BLOCKED: /);
});
