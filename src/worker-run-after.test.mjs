// `dalan worker run`: what is left after a failed or refused job, how the runner starts, and how a person signs it in.
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { TEST_HUMAN_FLAG, markTestHuman } from './human-confirmation.mjs';
import { shellWord } from './patch-apply.mjs';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { resolveHelp } from './cli-help.mjs';
import { confinementRefusal } from './agent-confinement.mjs';
import { beginPairing } from './demo-worker.mjs';
import { defaultPath } from './paths.mjs';
import { reservedPort } from './test-support/port.mjs';
import { stopChild } from './test-support/process.mjs';
import { scratchDir } from './test-support/scratch.mjs';
import { childOutput, until } from './test-support/until.mjs';
import { PATCHED, alive, bin, build, collected, jobFolders, pidOfCommand, runner, world } from './test-support/worker-run-world.mjs';
import { patchPieces } from './worker-folder.mjs';
import { NONE_FOR_A_CHANGE } from './execution.mjs';
import { commandEnv, jobText, notFromThisRun, parseRunArgs, runWorker } from './worker-run.mjs';

const node = process.execPath;

test('a quick failure keeps the changed files and names them again at the next start; --quiet and --show-output repeat none of its words', async t => {
  const w = await world();
  const brief = 'mode:script\nBEGIN\necho HALF-DONE >> README.md\necho QUOTA-IS-GONE >&2\nexit 3\nEND';
  const id = await w.send(t, 'script', { brief, inputs: [{ github_repo: 'ex/repo', base_sha: w.sha }], scope_paths: ['.'], execution_scope: 'implementation' });
  const first = runner(t, w, { options: ['--quiet'] });
  assert.equal(await first.exited, 1, first.out() + first.err());
  assert.doesNotMatch(first.out() + first.err(), /QUOTA-IS-GONE|The command said/, '--quiet shows none of it');
  const folder = kept(first.out(), /The work is kept in (.+)$/m);
  assert.match(changedFile(folder), /HALF-DONE/);
  assert.ok(!(await w.job(id)).report, 'the changes are not a result');

  const next = runner(t, w, { options: ['--show-output'] });
  assert.equal(await next.exited, 1, next.out() + next.err());
  assert.equal([...next.out().matchAll(/The work is kept in (.+)$/gm)].filter(match => match[1] === folder).length, 1, next.out());
  assert.equal((next.out() + next.err()).match(/QUOTA-IS-GONE/g).length, 1, 'passed through once, and not said again');
  assert.doesNotMatch(next.out(), /The command said/);
  assert.match(changedFile(folder), /HALF-DONE/);
  for (const name of jobFolders(w)) fs.rmSync(path.join(path.dirname(folder), name), { recursive: true });
});

test('a folder that Dalan could not look at is looked at again at the next start', async t => {
  const w = await world(), broken = path.join(w.runnerFiles, 'ignored-kept.json');
  const brief = 'mode:script\nBEGIN\nmkdir -p .git/info out\necho out/ >> .git/info/exclude\necho K > out/x\necho K >> README.md\necho Done.\nEND';
  await w.send(t, 'script', { brief, inputs: [{ github_repo: 'ex/repo', base_sha: w.sha }], scope_paths: ['.'], execution_scope: 'implementation' });
  fs.mkdirSync(path.join(broken, 'x'), { recursive: true }); // it cannot be written
  const first = runner(t, w);
  await first.exited;
  const [name] = jobFolders(w), folder = path.join(w.runnerFiles, 'jobs', name);
  const start = async () => { const run = runner(t, w); await run.says(/Waiting for jobs/); run.child.kill('SIGINT'); await run.exited; return run.out(); };
  const could = `Dalan could not look at ${folder}: `, looks = `Looking at a folder that an earlier job left: ${folder}\n`;
  const second = await start(); // the last job's folder, from the record of the job
  assert.ok(second.includes(could) && second.includes('The folder stays. The next start looks at it again.') && !second.includes(looks), second);
  const third = await start(); // from the list, and still broken
  assert.ok(third.includes(looks) && third.includes(could), third);
  fs.rmSync(broken, { recursive: true });
  const fourth = await start();
  assert.ok(fourth.includes(looks) && fourth.includes(`They stay in ${folder}`) && !fourth.includes(could), fourth);
  assert.ok(!(await start()).includes(looks), 'done');
  fs.rmSync(folder, { recursive: true }); fs.rmSync(broken);
});

test('three jobs in a row that fail at once, without an error, stop the runner, which shows the last words', async t => {
  const w = await world(), ids = [];
  for (let i = 0; i < 4; i++) ids.push(await w.send(t, 'nothing'));
  // A longer limit for "failed at once", as below: a slow computer must not count a job as a slow failure.
  const env = { DALAN_TEST_WORKER_RUN_MS: '1000' }, run = runner(t, w, { env });
  assert.equal(await run.exited, 1);
  assert.equal(run.out().match(/blocked: the command of worker "w1" ended without changing any file/g).length, 3);
  assert.match(run.out(), /Stopped: three jobs in a row failed.*\n {2}I looked and did nothing\./);
  assert.equal((await w.job(ids[3])).status, 'queued');
  for (let i = 0; i < 2; i++) await w.send(t, 'nothing');
  const quiet = runner(t, w, { env, options: ['--quiet'] });
  assert.equal(await quiet.exited, 1, quiet.out() + quiet.err());
  assert.match(quiet.out(), /Stopped: three jobs in a row failed/);
  assert.doesNotMatch(quiet.out(), /I looked|The last words/);
});

test('a job handed over to a runner that then stops by itself is in the queue again', async t => {
  const w = await build({ finish_handoff: true }), ids = [];
  for (let i = 0; i < 4; i++) ids.push(await w.send(t, 'nothing'));
  // A longer limit for "failed at once", so that a slow computer does not count a job as a slow failure and wait for more.
  const run = runner(t, w, { env: { DALAN_TEST_WORKER_RUN_MS: '1000' } });
  assert.equal(await run.exited, 1);
  assert.match(run.out(), /Stopped: three jobs in a row failed/);
  assert.match(run.out(), new RegExp(`Unused work ${ids[3]} is back in the queue\\.`));
  assert.equal((await w.job(ids[3])).status, 'queued');
});

test('a job handed over with a report that is sent again at the next start is done too', async t => {
  const w = await build({ finish_handoff: true }), readOnly = { inputs: [], execution_scope: 'read-only' };
  const id = await w.send(t, 'answer', readOnly), next = await w.send(t, 'echo', readOnly);
  // Dalan does not get the report, and the runner is killed.
  w.unsent.add('finish');
  const first = runner(t, w);
  await first.says(/Dalan does not answer\. Trying again\./);
  first.child.kill('SIGKILL');
  await first.exited;
  assert.equal((await w.job(id)).status, 'claimed');
  w.unsent.clear();
  const second = runner(t, w);
  await second.says(/The result of an earlier job was sent\.[^]*done: answer sent/);
  assert.equal((await w.job(next)).status, 'finished');
});

test('the stop after three failures keeps the record of a folder that stays, and the next start names it again', async t => {
  // A longer limit for "failed at once", so that a slow computer does not count a job as a slow failure.
  // Its own world: the folders that stay must not be in the next test's.
  const w = await build(), run = () => runner(t, w, { env: { DALAN_TEST_WORKER_RUN_MS: '1000' } });
  // One changed file too large to send back: each job is blocked, and its folder stays.
  for (let i = 0; i < 3; i++) await w.send(t, 'script\nBEGIN\nyes a_long_line_of_text_to_fill_the_file | head -c 300000 > big.txt\nEND');
  const first = run();
  await first.says(/Stopped: three jobs in a row failed/);
  assert.equal(await first.exited, 1, first.out() + first.err());
  const kept = [...first.out().matchAll(/The work is kept in (\S+)/g)].map(match => match[1]).at(-1);
  assert.ok(fs.existsSync(kept), first.out());
  const again = run();
  await again.says(/Waiting for jobs/);
  assert.ok(again.out().includes(`The work is kept in ${kept}`), again.out());
});

test('a repository that your git sign-in cannot fetch makes the job blocked, and nothing is asked on the terminal', async t => {
  const w = await world();
  w.gitConfig(false);
  t.after(() => w.gitConfig(true));
  const id = await w.send(t, 'edit'), run = runner(t, w);
  await run.says(/blocked: your git sign-in could not fetch ex\/repo/);
  assert.equal((await w.job(id)).report.outcome, 'blocked');
});

const kept = (text, pattern) => pattern.exec(text)?.[1];
const changedFile = folder => fs.readFileSync(path.join(folder, 'work', 'README.md'), 'utf8');

test('when Dalan stops answering and the runner is stopped, the work is kept, also at the next start', async t => {
  const w = await world(), id = await w.send(t, 'edit');
  // The answers about the changes never arrive, as when the service is down while the command finishes.
  w.silent.add('workspace_result');
  t.after(() => w.silent.clear());
  const run = runner(t, w);
  await run.says(/Dalan does not answer\. Trying again\./);
  run.child.kill('SIGINT');
  assert.equal(await run.exited, 0, run.out() + run.err());
  const folder = kept(run.out(), /The work is kept in (.+)$/m);
  assert.match(changedFile(folder), new RegExp(PATCHED));

  w.silent.clear();
  const next = runner(t, w);
  await next.says(/done: 1 file changed/);
  next.child.kill('SIGINT');
  await next.exited;
  assert.equal(kept(next.out(), /The work is kept in (.+)$/m), folder);
  assert.match(changedFile(folder), new RegExp(PATCHED), 'the next start and the next job left it alone');
  assert.deepEqual(jobFolders(w), [path.basename(folder)]);
  assert.equal((await w.job(id)).status, 'finished');
  fs.rmSync(folder, { recursive: true });
});

test('a result that Dalan will not take keeps the work and stops the runner', async t => {
  const w = await world(), id = await w.send(t, 'edit');
  w.refuse.add('finish');
  t.after(() => w.refuse.clear());
  const run = runner(t, w);
  assert.equal(await run.exited, 1, run.out() + run.err());
  assert.match(run.out(), /Dalan would not take the result: .*the test says no/);
  assert.match(run.out(), /no job is taken until you start the runner again\./);
  const folder = kept(run.out(), /The work is kept in (.+)$/m);
  assert.match(changedFile(folder), new RegExp(PATCHED));
  assert.equal(run.out().match(/ {2}started$/gm).length, 1);
  assert.equal((await w.job(id)).status, 'queued');
  fs.rmSync(folder, { recursive: true });
});

test('a job done again after a refused result delivers the second try only', async t => {
  const w = await world();
  const id = await w.send(t, 'script\nBEGIN\nif [ -e "$SEEN/once" ]; then echo second > second.txt; else : > "$SEEN/once"; echo first > first.txt; fi; echo Done.\nEND');
  t.after(() => fs.rmSync(path.join(w.seen, 'once'), { force: true }));
  w.refuse.add('finish');
  t.after(() => w.refuse.clear());
  const first = runner(t, w);
  assert.equal(await first.exited, 1, first.out() + first.err());
  const folder = kept(first.out(), /The work is kept in (.+)$/m);
  w.refuse.clear();
  const second = runner(t, w);
  await second.says(/done: 1 file changed/);
  await second.says(/second\.txt/);
  assert.deepEqual([...(await w.patch(id)).matchAll(/^diff --git a\/(\S+)/gm)].map(match => match[1]), ['second.txt']);
  assert.match(JSON.stringify(await w.job(id)), /Set aside: what w1 changed before it started this job again is not part of it\./);
  fs.rmSync(folder, { recursive: true });
});

test('a change that Dalan already holds and this run did not make stops the runner before it sends or finishes', async t => {
  const w = await world(), id = await w.send(t, 'edit');
  w.answers.set('workspace_result', { result: { diff_bytes: 90, diff_omissions_total: 0, diff_sha256: 'a'.repeat(64), diff_preview: 'diff --git a/left.txt b/left.txt\nnew file mode 100644\n' } });
  t.after(() => w.answers.clear());
  const run = runner(t, w);
  assert.equal(await run.exited, 1, run.out() + run.err());
  assert.match(run.out(), /Dalan's copy of this job already holds changes that this run did not make: left\.txt\. Nothing was sent\./);
  assert.match(run.out(), /no job is taken until you start the runner again\./);
  const folder = kept(run.out(), /The work is kept in (.+)$/m);
  assert.equal((await w.job(id)).status, 'queued');
  fs.rmSync(folder, { recursive: true });
});

test('only changes that neither this run nor the sender made count as left by someone else', () => {
  const clean = { diff_bytes: 0, diff_omissions_total: 0, diff_preview: '' };
  const holds = (...files) => ({ ...clean, diff_bytes: 9, diff_preview: files.map(file => `diff --git a/${file} b/${file}\n`).join('') });
  assert.equal(notFromThisRun(clean), null);
  assert.equal(notFromThisRun(holds('a.txt', 'b.txt')), 'a.txt, b.txt');
  assert.equal(notFromThisRun({ ...holds(), diff_bytes: 9 }), 'files that it does not name');
  assert.equal(notFromThisRun({ ...clean, diff_omissions_total: 1 }), 'files that it does not name');
  const given = '--- a/sent.txt\n+++ b/sent.txt\n@@ -1 +1 @@\n-one\n+two\n';
  assert.equal(notFromThisRun(holds('sent.txt'), given), null);
  assert.equal(notFromThisRun(holds('sent.txt', 'other.txt'), given), 'other.txt');
  // Files that differ in an untouched copy as well: stored with other line ends, or named in quotes in the sender's patch.
  assert.equal(notFromThisRun(holds('run.bat'), undefined, ['run.bat']), null);
  assert.equal(notFromThisRun(holds('run.bat', 'left.txt'), undefined, ['run.bat']), 'left.txt');
  assert.equal(notFromThisRun(holds('café.txt'), '--- "a/caf\\303\\251.txt"\n+++ "b/caf\\303\\251.txt"\n', ['café.txt']), null);
});

test('a job too long for one argument is handed back as one this worker cannot do, then finished as such', async t => {
  const w = await world(), id = await w.send(t, 'edit');
  const stop = new AbortController();
  let text = '';
  const running = runWorker(parseRunArgs(['w1', '--', ...w.command]), { env: w.env, argumentBytes: 100, stop: stop.signal, out: { write: chunk => { text += chunk; if (text.match(/I can't: the job's text is \d+ bytes/g)?.length === 2) stop.abort(); } } });
  assert.equal(await running, 0);
  const job = await w.job(id);
  assert.equal(job.lifecycle_events.find(event => event.type === 'detach').end_context.end_kind, 'tool_unavailable');
  assert.equal(job.report.outcome, 'blocked');
  assert.match(job.report.summary, /^reason: needs_decision, I can't: /);
});

test('a folder that cannot be prepared leaves the job to its sender', async t => {
  const w = await world(), run = runner(t, w), jobs = path.join(w.runnerFiles, 'jobs');
  await run.says(/Waiting for jobs/);
  // A file where the folder for jobs belongs: no job folder can be made.
  fs.rmSync(jobs, { recursive: true, force: true });
  fs.writeFileSync(jobs, '');
  t.after(() => { fs.rmSync(jobs, { force: true }); fs.mkdirSync(jobs, { mode: 0o700 }); });
  const id = await w.send(t, 'edit');
  await run.says(/blocked: the folder could not be prepared: /);
  run.child.kill('SIGINT');
  await run.exited;
  assert.match((await w.job(id)).report.summary, /^reason: needs_decision, the folder could not be prepared: /);
});

test('a note sent during a run does not reach the command, and the sender is told', async t => {
  // With `finish_handoff` Dalan hands the next job over with the answer to a finish, without its text and notes.
  const w = await build({ finish_handoff: true }), readOnly = { inputs: [], execution_scope: 'read-only' };
  const slow = await w.send(t, 'hold', readOnly), next = await w.send(t, 'echo', readOnly);
  fs.rmSync(path.join(w.seen, 'pid'), { force: true }); // an earlier test may have left one
  const run = runner(t, w);
  // Before the second job starts: its command is given this one.
  await w.cli('note', next, 'Use the blue one.');
  await pidOfCommand(w);
  await w.cli('note', slow, 'Mind the title too.');
  // Said in the job while the command still runs.
  // Each look runs a command, so the loop needs no pause.
  let progress = false;
  for (let i = 0; i < 100 && !progress; i++) progress = /The command is running \(\d+ s\)\. A note arrived/.test(JSON.stringify(await w.job(slow)));
  assert.ok(progress, 'the progress note');
  fs.writeFileSync(path.join(w.seen, 'go'), '');
  await run.says(/done: answer sent[^]*done: answer sent/);
  const unread = /A note arrived while the command was running; this worker reads no notes during a run\./;
  const late = await w.job(slow), early = await w.job(next);
  assert.match(late.report.result, unread);
  assert.match(early.report.result, /Notes from the sender:\n- Use the blue one\./);
  assert.doesNotMatch(early.report.result, unread);
});

test('after the sender cancels, the command is stopped and the next job starts within 30 s', async t => {
  const w = await world(), id = await w.send(t, 'keep'), run = runner(t, w), command = await pidOfCommand(w);
  const next = await w.send(t, 'edit');
  const cancelled = Date.now();
  await w.cli('cancel', id);
  await run.says(/cancelled by the sender; the command is stopped/);
  assert.equal(alive(command), false);
  await run.says(/folder is removed, and these changes with it: .*README\.md/);
  await run.says(/done: 1 file changed/);
  assert.ok(Date.now() - cancelled < 30_000);
  assert.equal((await w.job(next)).status, 'finished');
});

test('a warning that dalan submit gives is printed as words', async t => {
  const w = await world(), id = `req_warn_${randomUUID().slice(0, 8)}`, file = path.join(w.home, `${id}.json`);
  // The test repository has a `.env`, so the submit warns that a file is withheld.
  fs.writeFileSync(file, JSON.stringify({ schema_version: 1, request_id: id, brief: 'mode:answer', expected_output: 'A result.', execution_scope: 'implementation', scope_paths: ['.'], inputs: [{ github_repo: 'ex/repo', base_sha: w.sha }] }));
  t.after(() => w.cli('cancel', id).catch(() => {}));
  const done = await promisify(execFile)(node, [bin, 'submit', '--worker', 'w1', '--execution', 'none', '--deliver', 'none', '--exclude-sensitive', '--file', file, '--json'],
    { env: { ...w.env, HOME: w.home }, encoding: 'utf8' });
  assert.match(done.stderr, /^dalan: WARNING: 1 path\(s\) will be withheld/m);
  assert.doesNotMatch(done.stderr, /\[object Object\]/);
  assert.equal(done.stderr.split(`dalan: ${NONE_FOR_A_CHANGE}\n`).length, 2, 'the sender of a change reads once what none means');
  // A job that only reads, a review, and a change sent with another setting are told nothing about none.
  for (const [execution, scope, ...more] of [['none', 'read-only'], ['none', 'implementation', '--review'], ['worker', 'implementation']]) {
    const other = `req_warn_${randomUUID().slice(0, 8)}`, job = path.join(w.home, `${other}.json`);
    fs.writeFileSync(job, JSON.stringify({ schema_version: 1, request_id: other, brief: 'mode:answer', expected_output: 'A result.', execution_scope: scope, scope_paths: ['.'], inputs: [{ github_repo: 'ex/repo', base_sha: w.sha }] }));
    const said = await promisify(execFile)(node, [bin, 'submit', '--worker', 'w1', '--execution', execution, '--deliver', 'none', '--file', job, '--exclude-sensitive', '--dry-run', ...more], { env: { ...w.env, HOME: w.home }, encoding: 'utf8' });
    assert.doesNotMatch(said.stderr, /execution none:/, `${execution} ${scope} ${more}`);
  }
});

test('inside a job the dalan command reads, and refuses what would send work or change a setting', async () => {
  const w = await world();
  const inside = (...words) => spawnSync(node, [bin, ...words], { env: { ...w.env, HOME: w.home, DALAN_WORKER_RUN: 'a-mark' }, encoding: 'utf8' });
  const sends = [['submit', '--worker', 'w1', '--brief', 'x'], ['correct', 'req_12345678', '--brief', 'x'], ['offer'], ['follow'], ['correct-active'],
    ['cancel', 'req_12345678'], ['cancel-if-queued', 'req_12345678'], ['materialize', 'req_12345678'], ['tell', 'x'], ['approve', 'req_12345678'],
    ['worker', 'allow', 'w2', 'ex/repo'], ['worker', 'deny', 'w1', 'ex/repo'], ['worker', 'run', 'w2', '--', 'true'], ['checks', 'enable', 'ex/repo'],
    ['connect', 'start', '--worker', 'w2'], ['connect', 'approve', 'ABCD-1234', '--worker', 'w1'], ['setup'], ['service', 'install']];
  for (const words of sends) {
    const done = inside(...words);
    assert.equal(done.status, 1, words.join(' '));
    assert.match(done.stderr, /^dalan: You are the worker; do this work yourself\.$/m, words.join(' '));
  }
  assert.equal(JSON.parse(inside('cancel', 'req_12345678', '--json').stderr).code, 'worker_run_cannot_send');
  for (const words of [['jobs', '--json'], ['worker', 'list'], ['connect', 'list'], ['submit', '--help']]) {
    const done = inside(...words);
    assert.equal(done.status, 0, `${words.join(' ')}: ${done.stderr}`);
  }
  assert.match(await w.cli('worker', 'list'), /ex\/repo/, 'nothing changed');
});

test('the command line is read as written, and the command gets your environment without Dalan in it', () => {
  assert.deepEqual(parseRunArgs(['a', '--max', '90s', '--', 'x', '--help', '--']), { name: 'a', command: ['x', '--help', '--'], quiet: false, showOutput: false, allowAgentSettings: false, unconfined: false, max: '90s', maxMs: 90_000 });
  assert.equal(parseRunArgs(['a', '--allow-agent-settings', '--', 'x']).allowAgentSettings, true);
  for (const bad of [[], ['a'], ['a', '--'], ['--', 'x'], ['a', '--max', '1d', '--', 'x'], ['a', '--fast', '--', 'x'], ['a', '--quiet', '--show-output', '--', 'x']]) assert.throws(() => parseRunArgs(bad), /usage: dalan worker run/);
  assert.equal(resolveHelp(['worker', 'run', 'a', '--', 'x', '--help']), null);
  assert.match(resolveHelp(['worker', 'run', '--help']).text, /run NAME/);
  assert.deepEqual(commandEnv({ A: '1', DALAN_HOME: 'h', BRIDGE_PATH_SECRET: 's', URL: 'http://x/s3cret/mcp' }, ['s3cret']), { A: '1' });
  assert.deepEqual(commandEnv({ A: '1', PWD: '/mine', GIT_DIR: '/mine/.git', GIT_AUTHOR_NAME: 'me' }, [], '/job'), { A: '1', GIT_AUTHOR_NAME: 'me', PWD: '/job' });
  const signIn = { GIT_SSH_COMMAND: 'ssh -i key', GIT_ASKPASS: '/ask', GIT_CONFIG_GLOBAL: '/me/.gitconfig', GIT_SSL_CAINFO: '/ca' };
  assert.deepEqual(commandEnv({ ...signIn, GIT_CONFIG_PARAMETERS: "'core.hooksPath'='/mine'", GIT_EXEC_PATH: '/mine', GIT_TRACE: '/mine/log' }), signIn);
  assert.ok(jobText({ brief: '--rm', execution_scope: 'read-only' }).startsWith('A job from Dalan.'));
  assert.deepEqual(patchPieces('diff --git a/x b/x\n1\ndiff --git a/y b/y\n2\n', 30).length, 2);
  assert.throws(() => patchPieces('diff --git a/x b/x\n123456789\n', 10), /too large/);
});

test('the command does not get the programs and libraries of the project you start in', () => {
  const home = fs.realpathSync(scratchDir('wr-home-')), project = path.join(home, 'code/shop'), at = path.join(project, 'web');
  fs.mkdirSync(path.join(project, '.git'), { recursive: true }); fs.mkdirSync(at);
  const list = (...entries) => entries.join(path.delimiter), mine = (...parts) => path.join(project, ...parts), yours = (...parts) => path.join(home, ...parts);
  const usual = [yours('.local/bin'), yours('node_modules/.bin'), yours('.venv/bin'), '/usr/bin'];
  const env = { HOME: home, PATH: list(mine('web/node_modules/.bin'), mine('node_modules/.bin'), mine('.venv/bin'), ...usual),
    VIRTUAL_ENV: mine('.venv'), CONDA_PREFIX: yours('conda'), PYTHONPATH: list(mine('src'), yours('lib')), NODE_PATH: mine('node_modules') };
  assert.deepEqual(commandEnv(env, [], '/job', at), { HOME: home, PATH: list(...usual), CONDA_PREFIX: yours('conda'), PYTHONPATH: yours('lib'), PWD: '/job' });
  // Started in your home folder, or above it, nothing of yours is a project's: all of it stays.
  for (const from of [home, path.dirname(home), '/']) assert.deepEqual(commandEnv(env, [], null, from), env, from);
  // An entry that is empty or relative means the folder of whoever reads it: for the command that is the job's folder.
  const loose = { HOME: home, PATH: list('', '.', 'node_modules/.bin', '../shop/bin', '/usr/bin'), PYTHONPATH: '.', NODE_PATH: '', VIRTUAL_ENV: '.venv', CONDA_PREFIX: '../shop/conda' };
  for (const from of [at, home, null]) assert.deepEqual(commandEnv(loose, [], null, from), { HOME: home, PATH: '/usr/bin' }, String(from));
  // A folder that is not there yet belongs to the project also when a link leads to it.
  fs.symlinkSync(project, yours('link'));
  fs.symlinkSync(mine('soon'), yours('early'));
  fs.symlinkSync('round', yours('round'));
  assert.deepEqual(commandEnv({ HOME: home, PATH: list(yours('link/later/bin'), yours('early/bin'), yours('round/bin'), '/usr/bin'), VIRTUAL_ENV: '', CONDA_PREFIX: '' }, [], null, at),
    { HOME: home, PATH: list(yours('round/bin'), '/usr/bin') });
  // The project's node_modules can be a link to a folder outside it (a shared store); its programs are the project's all the same.
  fs.mkdirSync(yours('store/.bin'), { recursive: true });
  fs.symlinkSync(yours('store'), mine('node_modules'));
  assert.deepEqual(commandEnv({ HOME: home, PATH: list(mine('node_modules/.bin'), yours('store/.bin'), '/usr/bin') }, [], null, at),
    { HOME: home, PATH: list(yours('store/.bin'), '/usr/bin') });
});

test('the runner goes on when the folder you started it in is deleted, and finds no program without a PATH', () => {
  const script = `import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
    const top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wr-gone-'))), gone = path.join(top, 'web');
    fs.mkdirSync(path.join(top, '.git')); fs.mkdirSync(gone); process.chdir(gone);
    const { commandEnv, findProgram } = await import(${JSON.stringify(pathToFileURL(path.join(import.meta.dirname, 'worker-run.mjs')).href)});
    fs.writeFileSync('agent', '#!/bin/sh', { mode: 0o755 });
    const found = [findProgram('agent', undefined), findProgram('agent', ''), findProgram('agent', '.:../web'), findProgram('./agent', undefined) !== undefined];
    fs.rmSync(gone, { recursive: true });
    const { PATH, VIRTUAL_ENV } = commandEnv({ HOME: os.homedir(), PATH: top + '/node_modules/.bin:/usr/bin', VIRTUAL_ENV: top + '/.venv' }, []);
    fs.rmSync(top, { recursive: true });
    console.log(JSON.stringify([PATH, VIRTUAL_ENV ?? null, ...found.map(x => x ?? null)]));`;
  const done = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
  assert.equal(done.status, 0, done.stderr);
  assert.deepEqual(JSON.parse(done.stdout), ['/usr/bin', null, null, null, null, true]);
});

test('started before the trial is set up, the runner says to start the trial first', async () => {
  const home = scratchDir('wr-none-');
  await assert.rejects(runWorker({ name: 'local', command: [node], max: '60m', maxMs: 3_600_000 }, { env: { HOME: home, DALAN_HOME: home, PATH: process.env.PATH }, cli: 'npx @tnunamak/dalan' }),
    /Dalan is not set up in \S+ yet\. For a trial, run "npx @tnunamak\/dalan try --local" in another terminal first/);
});

test('a missing program and a stopped Dalan each name the command to type', async () => {
  const home = scratchDir('wr-stopped-'), env = { HOME: home, DALAN_HOME: home, DALAN_CALLER_HOME: home, PATH: process.env.PATH };
  execFileSync(process.execPath, [bin, 'init', '--worker', 'local', '--public-url', 'http://127.0.0.1:8799'], { env: { ...env, DALAN_LOOPBACK: '1' } });
  // Dalan ran once and stopped: its first start writes these two.
  const config = defaultPath(home, '.config/dot-bridge');
  fs.writeFileSync(path.join(config, 'env'), `BRIDGE_PATH_SECRET=${'a'.repeat(64)}\n`, { mode: 0o600 });
  fs.writeFileSync(path.join(config, 'operator.key'), 'fixture-operator\n', { mode: 0o600 });
  const start = program => runWorker({ name: 'local', command: [program], unconfined: true, max: '60m', maxMs: 3_600_000 }, { env, cli: 'npx @tnunamak/dalan', out: { write() {} } });
  await assert.rejects(start('no-such-agent'), /^Error: Cannot find the program "no-such-agent"\. Look for it in this terminal: command -v no-such-agent\n/);
  await assert.rejects(start('./no such'), /^Error: Cannot find the program "\.\/no such", or it may not be run\. Look at it: ls -l '\.\/no such'$/);
  await assert.rejects(start(node), error => error.message === `Dalan is not running. See why, and how to start it: DALAN_HOME=${shellWord(home)} npx @tnunamak/dalan service status\nThen run this again.`);
  fs.writeFileSync(path.join(home, '.dalan-trial'), '');
  await assert.rejects(start(node), error => error.message === `Dalan is not running. Start the trial in another terminal: npx @tnunamak/dalan try --home '${home}' --local\nThen run this again.`);
});

test('started in a folder that was deleted, the runner says so and starts nothing', () => {
  const gone = scratchDir('wr-gone-'), home = scratchDir('wr-home-');
  // The process in between loses its folder, and the runner starts in what is left of it.
  const script = `import fs from 'node:fs'; import { spawnSync } from 'node:child_process';
    process.chdir(process.argv[1]); fs.rmdirSync(process.argv[1]);
    const { status, stderr } = spawnSync(process.execPath, [process.argv[2], 'worker', 'run', 'w1', '--', 'true'], { encoding: 'utf8' });
    console.log(JSON.stringify({ status, stderr }));`;
  const { status, stderr } = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script, gone, bin], { encoding: 'utf8', env: { ...process.env, HOME: home, DALAN_HOME: home } }));
  assert.match(stderr, /The folder you are in was deleted\. Go to another folder and run the command again\./);
  assert.notEqual(status, 0);
});

// The sign-in window that `dalan try` holds open, and one that somebody else opened.
async function signedOut(t, w) {
  const file = path.join(w.runnerFiles, 'sign-in.json'), kept = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  fs.rmSync(file, { force: true });
  t.after(async () => { await w.cli('connect', 'stop'); if (kept) fs.writeFileSync(file, kept, { mode: 0o600 }); });
  return file;
}

test('with a sign-in window open already, the runner asks in its own terminal and leaves the window open', async t => {
  const w = await world(); await signedOut(t, w);
  await w.cli('connect', 'stop');
  await w.cli('connect', 'start', '--worker', 'w1');
  const run = runner(t, w);
  await run.says(/Check number \(digest\): /);
  await run.says(/Waiting for jobs for "w1"/);
  assert.match(run.out(), /without a sandbox\.\n.*can come from outside/);
  assert.doesNotMatch(run.out(), /connect approve/, 'nothing to do in another terminal');
  assert.equal(JSON.parse(await w.cli('connect', 'pending', '--json')).window.worker, 'w1', 'whoever opened the window closes it');
  run.child.kill('SIGINT');
  assert.equal(await run.exited, 0);
});

test('where nobody can type, an open sign-in window does not approve the runner: a person does it in a terminal', async t => {
  const w = await world(), file = await signedOut(t, w);
  await w.cli('connect', 'stop');
  await w.cli('connect', 'start', '--worker', 'w1');
  // The `dalan` command runs with the Dalan home as its HOME, so the stand-in for the person is looked for there.
  fs.rmSync(path.join(w.home, TEST_HUMAN_FLAG));
  t.after(() => markTestHuman(w.home));
  const run = runner(t, w);
  await run.says(/nobody can type here\. Approve this program in a terminal:\n {2}\S.*connect approve .*\nWaiting until \d\d:\d\d\./);
  assert.match(run.out(), /without a sandbox\.\n.*can come from outside/);
  assert.equal(fs.existsSync(file), false, 'it does not approve itself');
  const words = /dalan (connect approve [^\n]*)/.exec(run.out())[1].split(' ').map(word => word.replace(/^'|'$/g, ''));
  markTestHuman(w.home); // the person, in that terminal
  await w.cli(...words);
  await run.says(/Waiting for jobs for "w1"/);
  run.child.kill('SIGINT');
  assert.equal(await run.exited, 0);
});

test('a sign-in window for another worker is not used and not touched', async t => {
  const w = await world(), file = await signedOut(t, w);
  await w.cli('connect', 'stop');
  await w.cli('connect', 'start', '--worker', 'w2');
  const run = runner(t, w);
  assert.equal(await run.exited, 1);
  assert.match(run.err(), /^dalan: A sign-in window for "w2" is open until \d\d:\d\d\. .*"dalan connect stop".*\n$/);
  assert.equal(fs.existsSync(file), false);
  const view = JSON.parse(await w.cli('connect', 'pending', '--json'));
  assert.equal(view.window.worker, 'w2');
  assert.deepEqual(view.pending, []);
});

// The runner's own code, in the form the approval shows it.
const OWN_CODE = /^Code ([A-Z0-9-]+)\. Answer y in the terminal where "dalan try" runs, if it shows this code\.$/m;
const ASKED_CODE = /^Code ([A-Z0-9-]+)\. Approve only if /m;

// The real trial, started as a person starts it, and the runner beside it.
async function trial(t, env = {}, beforeRunner) {
  const w = await world(), home = scratchDir('wr-try-');
  const child = spawn(node, [bin, 'try', '--local', '--home', home, '--port', String(await reservedPort())], { env: { PATH: process.env.PATH, HOME: w.user, TMPDIR: process.env.TMPDIR, NODE_OPTIONS: process.env.NODE_OPTIONS }, stdio: ['pipe', 'pipe', 'pipe'] });
  const out = collected(child.stdout), err = collected(child.stderr);
  const says = pattern => until(() => pattern.test(out()), childOutput(child), { timeoutMs: 90_000, label: String(pattern) })
    .catch(error => { throw new Error(`${error.message}\n${out()}${err()}`); });
  t.after(async () => { await stopChild(child, { signal: 'SIGINT', graceMs: 15_000 }); });
  await says(/Waiting for the agent/);
  const before = await beforeRunner?.(home);
  // Kept in its job's folder, as for a person, where this computer can do that.
  const open = confinementRefusal(node, { dir: home, env: process.env, userHome: w.user }) ? ['--unconfined'] : [];
  const run = spawn(node, [bin, 'worker', 'run', 'local', ...open, '--', ...w.command], { env: { ...w.env, DALAN_HOME: home, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  const runOut = collected(run.stdout), runErr = collected(run.stderr);
  const exited = new Promise(resolve => run.once('close', (code, signal) => resolve(signal ?? code)));
  t.after(async () => { await stopChild(run, { signal: 'SIGINT', graceMs: 15_000 }); });
  const runSays = pattern => until(() => pattern.test(runOut() + runErr()), childOutput(run), { timeoutMs: 90_000, label: String(pattern) })
    .catch(error => { throw new Error(`${error.message}\n${runOut()}${runErr()}\n--- trial ---\n${out()}`); });
  const signIn = path.join(defaultPath(home, '.local/share/dot-bridge'), 'worker-run', 'local', 'sign-in.json');
  return { child, out, says, run, runOut, runErr, runSays, exited, signIn, before };
}

test('beside `dalan try --local`, one answer signs the runner in and the trial\'s first job finishes', async t => {
  const both = await trial(t);
  await both.runSays(OWN_CODE);
  await both.says(/Approve this connection for worker "local"\?/);
  // The two terminals show one code: the person compares them before answering.
  assert.equal(ASKED_CODE.exec(both.out())[1], OWN_CODE.exec(both.runOut())[1]);
  both.child.stdin.write('y\n');
  await both.runSays(/done: answer sent, tests not reported by the agent/);
  await both.says(/Your worker finished req_.*Report:\n  \| The trial job is done\./);
  // The trial prints the whole line for the second terminal, with its own home.
  assert.match(both.out(), /^ *DALAN_HOME='?[^ ]*wr-try-[^ ]*'? .* worker run local -- (?:claude -p --allowedTools Bash --permission-mode acceptEdits|opencode run --standalone --auto)$/m);
  assert.doesNotMatch(both.out(), /send it:/, 'the runner fetches the job itself');
  assert.doesNotMatch(both.runOut(), /type the first|connect approve/, 'one thing to do, not two');
  assert.equal(both.out().match(/Approve this connection/g).length, 1);
});

test('beside `dalan try --local`, an answer of n leaves the runner with no access, and it says so', async t => {
  // Another sign-in waits already, so the terminal of `dalan try` shows more than one code.
  const both = await trial(t, { DALAN_TEST_WORKER_RUN_SIGN_IN_MS: '20000' }, async home => {
    const address = fs.readFileSync(path.join(home, 'resource-url'), 'utf8').trim();
    return (await beginPairing(address, { clientName: 'Dalan worker runner' })).code;
  });
  await both.says(/Approve this connection for worker "local"\?/);
  await both.runSays(OWN_CODE);
  const own = OWN_CODE.exec(both.runOut())[1];
  assert.notEqual(own, both.before, 'the runner shows the code of its own request, not the other one');
  // The trial asks about the other sign-in first. A person who compares says n, and is then asked about their own.
  assert.equal(ASKED_CODE.exec(both.out())[1], both.before);
  both.child.stdin.write('n\n');
  await both.says(new RegExp(`Code ${own}\\. Approve only if `));
  both.child.stdin.write('n\n');
  await both.runSays(/No answer yet\..*\n {2}DALAN_HOME=.* connect approve /);
  assert.equal(await both.exited, 1);
  assert.match(both.runErr(), /^dalan: Nobody approved the sign-in in time, so this program has no access to your jobs\..*\n$/);
  assert.equal(fs.existsSync(both.signIn), false);
});

test('a trial that closes before the approval is named as the cause, not a late approval', async t => {
  const gone = await trial(t, { DALAN_TEST_WORKER_RUN_SIGN_IN_MS: '60000' });
  await gone.runSays(OWN_CODE);
  gone.child.kill('SIGINT');
  assert.equal(await gone.exited, 1);
  assert.match(gone.runErr(), /^dalan: Dalan stopped before the sign-in was approved\. Start the trial again, then run the same line here again\./);
});
