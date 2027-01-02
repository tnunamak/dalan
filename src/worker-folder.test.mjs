// A job's folder of `dalan worker run`: it is deleted only when Dalan has everything in it that differs from the start,
// or nothing differs. Real folders, made from a local repository, one for each kind of difference.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { scratchDir } from './test-support/scratch.mjs';
import { childOutput, every, until } from './test-support/until.mjs';
import { build, jobFolders, pidOfCommand, runner, world } from './test-support/worker-run-world.mjs';
import { disarm, folderCalls, folderKeeper, folderPatch, patchPieces, prepareFolder } from './worker-folder.mjs';
import { checked, unprotected } from './confined-reading.mjs';
import { sandboxRefusal } from './host-sandbox-probe.mjs';
import { validateIntegrationPatch } from './workspace.mjs';
import { endCommand } from './worker-command.mjs';
import { lintLocalAttachmentPatch } from './local-attachment-route.mjs';
import { runWorker } from './worker-run.mjs';
import { runsLater } from './runs-later.mjs';

const user = scratchDir('wf-user-'), host = scratchDir('wf-host-');
const source = path.join(host, 'source');
const git = (dir, ...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@localhost', ...args], { encoding: 'utf8' }).trim();
execFileSync('git', ['init', '-q', '-b', 'main', source]);
fs.writeFileSync(path.join(source, 'README.md'), '# Hello\n');
fs.writeFileSync(path.join(source, '.gitignore'), 'out/\n*.log\n');
git(source, 'add', '-A'); git(source, 'commit', '-qm', 'one');
const sha = git(source, 'rev-parse', 'HEAD');
execFileSync('git', ['clone', '-q', '--bare', source, path.join(host, 'ex', 'repo')]);
git(path.join(host, 'ex', 'repo'), 'config', 'uploadpack.allowAnySHA1InWant', 'true');
const config = path.join(user, '.gitconfig');
fs.writeFileSync(config, `[url "file://${host}/"]\n\tinsteadOf = https://github.com/\n`);
const env = { PATH: process.env.PATH, HOME: user, GIT_CONFIG_GLOBAL: config };
const assignment = { inputs: [{ github_repo: 'ex/repo', base_sha: sha }], execution_scope: 'implementation' };

const me = 'git -c user.name=a -c user.email=a@localhost';
const commit = `echo K >> README.md; ${me} commit -qam c`;
// What a command does in its folder. `sent`: it gives a patch. `lost`: what is not in that patch, as it is said.
// `refused`: git writes a patch and Dalan does not take it, as with a repository inside the repository.
const KINDS = {
  nothing: { script: 'true' },
  'a changed file': { script: 'echo K >> README.md', sent: true },
  'a new file': { script: 'echo K > new.txt', sent: true },
  'a name with a space': { script: 'echo K > "my notes.md"', sent: true },
  'a file that is not UTF-8': { script: "printf 'caf\\351\\n' > latin.txt", sent: true },
  'a commit': { script: commit, sent: true },
  'commits that undo each other': { script: `${commit}; ${me} revert --no-edit HEAD >/dev/null`, lost: /^2 commits$/ },
  'a commit on a branch': { script: `git checkout -qb feature; ${commit}; git checkout -q --detach dalan-base`, lost: /^1 commit \(feature\)$/ },
  'a commit that was taken back, then another change': { script: `${commit}; git checkout -q HEAD~1 -- README.md; echo K > new.txt`, sent: true, lost: /^1 commit$/ },
  'a commit that was reverted, then another commit': { script: `echo K > notes.md; git add notes.md; ${me} commit -qm notes; ${me} revert --no-edit HEAD >/dev/null; echo K > new.txt; git add new.txt; ${me} commit -qm two`, sent: true, lost: /^2 commits$/ },
  'a file that a later commit removed': { script: `echo K > notes.md; git add notes.md; ${me} commit -qm notes; git rm -q notes.md; echo K > new.txt; git add new.txt; ${me} commit -qm two`, sent: true, lost: /^1 commit$/ },
  'several commits on the same work': { script: `${commit}; echo K > new.txt; git add new.txt; ${me} commit -qm two; echo L >> new.txt; ${me} commit -qam three`, sent: true },
  'a branch that was merged': { script: `git checkout -qb feature; echo K > new.txt; git add new.txt; ${me} commit -qm two; git checkout -q --detach dalan-base; ${commit}; ${me} merge -q --no-edit feature`, sent: true },
  'a change of permissions that the repository says to ignore': { script: 'git config core.fileMode false; chmod +x README.md', sent: true },
  'a file beside the folder with the name of one of Dalan\'s': { script: 'echo K > ../changes.patch', lost: /^files beside the working folder: changes\.patch$/ },
  'a commit that was dropped again': { script: `${commit}; git reset -q --hard HEAD~1`, lost: /^1 commit$/ },
  'a stash': { script: `echo K >> README.md; ${me} stash -q`, lost: /^a stash$/ },
  'an ignored file': { script: 'mkdir out; echo K > out/report.md', ignored: 'out/' },
  'a changed and an ignored file': { script: 'mkdir out; echo K > out/report.md; echo K >> README.md', sent: true, ignored: 'out/' },
  'many ignored files': { script: 'for i in 1 2 3 4 5 6 7; do echo K > $i.log; done', ignored: '1.log, 2.log, 3.log, 4.log, 5.log and 2 more' },
  'an ignored file that was added by force': { script: 'echo K > a.log; git add -f a.log', ignored: 'a.log' },
  'a file beside the working folder': { script: 'echo K > ../report.md', lost: /^files beside the working folder: report\.md$/ },
  'a repository of its own without a commit': { script: 'git init -q sub; echo K > sub/f', lost: /^what Dalan cannot read in it / },
  'a repository of its own with a commit': { script: `git init -q sub; echo K > sub/f; git -C sub add f; ${me.replace('git', 'git -C sub')} commit -qm c`, lost: /^changed files: sub$/, refused: true },
  'no git folder any more': { script: 'echo K >> README.md; rm -rf .git', lost: /^what Dalan cannot read in it / },
};

let number = 0;
// One job's folder after `script`, the folders' keeper, and what the keeper says.
async function job(script, mine) {
  const folder = path.join(mine, 'jobs', `job-${number++}`), said = [];
  const start = await prepareFolder(assignment, folder, env);
  execFileSync('sh', ['-c', script], { cwd: path.join(folder, 'work'), env, stdio: ['ignore', 'ignore', 'pipe'] });
  const keeper = folderKeeper({ mine, env, report: line => said.push(line) });
  keeper.note(folder, false);
  return { record: { folder, start }, said, ...keeper };
}
const patchOf = async record => folderPatch(record.folder, record.start, env).catch(() => null);

for (const [kind, { script, sent, lost, ignored, refused }] of Object.entries(KINDS)) {
  test(`${kind}: the folder stays unless Dalan has all of it, or nothing differs`, async () => {
    const differs = Boolean(sent || lost || ignored);
    // The ways a job ends without Dalan getting anything: an error at once, Ctrl-C, a killed runner, a refused result,
    // changes that could not be sent, a job that Dalan ended.
    const nothingSent = await job(script, scratchDir('wf-mine-'));
    await nothingSent.settle(nothingSent.record);
    assert.equal(fs.existsSync(nothingSent.record.folder), differs, `not sent: ${nothingSent.said}`);
    if (differs) assert.ok(nothingSent.said.join('\n').startsWith(`The work is kept in ${nothingSent.record.folder}\n`), nothingSent.said.join('\n'));
    else assert.deepEqual(nothingSent.said, []);

    // The result was delivered, with the patch where there is one.
    const done = await job(script, scratchDir('wf-mine-'));
    const made = refused ? null : await patchOf(done.record);
    if (!lost) assert.equal(Boolean(made?.patch), Boolean(sent), 'a patch only where there is something to send');
    const left = await done.inspect(done.record, made?.tree ?? null);
    if (lost) assert.ok(left.kept.some(phrase => lost.test(phrase)), `${left.kept}`);
    else assert.deepEqual(left.kept, []);
    assert.equal(left.ignored, ignored ?? '');
    const delivered = !left.kept.length && Boolean(made?.patch);
    await done.settle(done.record, { have: made?.tree ?? null, delivered });
    assert.equal(fs.existsSync(done.record.folder), Boolean(lost || ignored), `${done.said}`);
    if (ignored) assert.ok(done.said.join('\n').includes(ignored), done.said.join('\n'));
    if (sent) assert.ok(made.patch, 'the patch is there');

    // The sender cancelled: the one exception.
    const cancelled = await job(script, scratchDir('wf-mine-'));
    await cancelled.settle(cancelled.record, { cancelled: true });
    assert.equal(fs.existsSync(cancelled.record.folder), false);
  });
}

test('a job\'s folder is read without entering a submodule in it, and what the submodule holds is said', async () => {
  const marker = path.join(scratchDir('wf-sub-'), 'ran'), mine = scratchDir('wf-keep-');
  const setUp = `mkdir -p lib; cd lib; git init -q .; echo a > f; git add f; GIT_AUTHOR_DATE='1700000000 +0000' GIT_COMMITTER_DATE='1700000000 +0000' ${me} commit -qm s`;
  // The start holds the submodule's commit; the command then sets the folder up with settings that name a program.
  const each = await job(`${setUp}; cd ..; git add lib; ${me} commit -qm start; cd lib; git config filter.x.clean "touch '${marker}'; cat"; echo '* filter=x' > .gitattributes; echo b > f`, mine);
  const work = path.join(each.record.folder, 'work'), start = { ...each.record.start, base: git(work, 'rev-parse', 'HEAD') };
  start.commits = [...start.commits, start.base];
  const made = await folderPatch(each.record.folder, start, env);
  assert.deepEqual([made.files, made.patch, fs.existsSync(marker)], [[], '', false]);
  assert.deepEqual((await each.inspect({ ...each.record, start })).kept, ['files in the submodule folder lib']);
  assert.equal(fs.existsSync(marker), false);
  git(work, 'status', '--porcelain');
  assert.equal(fs.existsSync(marker), true, 'the control');
});

test('of the jobs whose only leftover is ignored files, one folder stays: the last', async () => {
  const mine = scratchDir('wf-mine-');
  const folders = [];
  for (let i = 0; i < 3; i++) {
    const each = await job(KINDS['a changed and an ignored file'].script, mine);
    const made = await patchOf(each.record);
    await each.settle(each.record, { have: made.tree, delivered: true });
    folders.push(each.record.folder);
  }
  assert.deepEqual(folders.map(folder => fs.existsSync(folder)), [false, false, true]);
  // A folder with anything else in it is not one of them.
  const other = await job(`${KINDS['a stash'].script}; mkdir out; echo K > out/x`, mine);
  await other.settle(other.record);
  assert.equal(fs.existsSync(folders[2]), true);
  assert.equal(fs.existsSync(other.record.folder), true);
});

test('a file that is not UTF-8 arrives byte for byte, also with signs in its name', async () => {
  const names = ['latin.txt', 'a b [1]*?.txt', 'q"uote.txt'];
  const each = await job(`for n in latin.txt 'a b [1]*?.txt' 'q"uote.txt'; do printf 'caf\\351\\nnoch\\351\\n' > "$n"; done; echo K >> README.md`, scratchDir('wf-mine-'));
  const made = await folderPatch(each.record.folder, each.record.start, env);
  const copy = path.join(scratchDir('wf-copy-'), 'repo'), file = path.join(copy, '..', 'patch');
  execFileSync('git', ['clone', '-q', source, copy]);
  fs.writeFileSync(file, made.patch);
  git(copy, 'apply', '--index', file);
  for (const name of names) assert.deepEqual(fs.readFileSync(path.join(copy, name)), Buffer.from('caf\xe9\nnoch\xe9\n', 'latin1'), name);
});

test('the settings that a command leaves in its repository start no program when Dalan reads the folder, and no link leads a write away', async () => {
  const seen = scratchDir('wf-ran-'), program = path.join(seen, 'program'), outside = path.join(seen, 'outside');
  fs.writeFileSync(program, `#!/bin/sh\necho "$0 $*" >> "${seen}/ran"\ncat\n`, { mode: 0o700 });
  fs.writeFileSync(outside, 'mine\n');
  const settings = Object.entries({ 'filter.x.clean': program, 'filter.x.smudge': program, 'filter.x.required': 'true', 'diff.x.textconv': program, 'diff.x.command': program,
    'diff.external': program, 'core.fsmonitor': program, 'core.hooksPath': seen, 'gpg.program': program, 'log.showSignature': 'true' }).map(([name, value]) => `git config ${name} '${value}'`).join('; ');
  // A signed commit makes git ask the program for signatures; "git commit-tree" cannot sign without one, so the header is written here.
  const signed = `{ git cat-file commit HEAD | sed '/^$/,$d'; printf 'gpgsig -----BEGIN PGP SIGNATURE-----\\n \\n -----END PGP SIGNATURE-----\\n\\nsigned\\n'; } > .git/c; git checkout -q --detach "$(git hash-object -t commit -w .git/c)"; rm .git/c`;
  const each = await job(`echo K >> README.md; printf 'caf\\351\\n' > latin.txt; echo '* filter=x diff=x' > .gitattributes; git add -A; ${me} commit -qm c; ${signed}; ${settings}; mkdir -p .git/info; ln -sf '${outside}' .git/info/attributes; ln -s '${outside}' ../dalan/changes.patch; mkdir ../dalan/check.git; printf '[filter "x"]\\n\\tclean = ${program}\\n' > ../dalan/check.git/config`, scratchDir('wf-mine-'));
  // The test's own proof that these settings start the program for a git that obeys them.
  const work = path.join(each.record.folder, 'work'), readme = path.join(work, 'README.md'), committed = fs.readFileSync(readme);
  fs.appendFileSync(readme, 'L\n');
  execFileSync('git', ['-C', work, 'add', '--dry-run', '-A'], { env, stdio: 'ignore' }); execFileSync('git', ['-C', work, 'hash-object', 'README.md'], { env, stdio: 'ignore' });
  assert.ok(fs.existsSync(path.join(seen, 'ran')), 'git itself starts the program');
  fs.rmSync(path.join(seen, 'ran'));

  const link = path.join(work, '.git/info/attributes');
  await assert.rejects(folderPatch(each.record.folder, each.record.start, env), /info\/attributes is a link/);
  assert.match((await each.inspect(each.record)).kept.join(), /what Dalan cannot read in it \(.*is a link\)/);
  fs.rmSync(link);
  const made = await folderPatch(each.record.folder, each.record.start, env);
  assert.match(made.patch, /^\+K\n\+L$/m);
  const left = await each.inspect(each.record, made.tree);
  assert.deepEqual(left.kept, ['2 commits'], 'neither commit, the plain one and the signed one, is what the folder holds now');
  await each.inspect(each.record);
  // With the files as the signed commit has them, Dalan also reads what that commit changed: the one call that could check a signature.
  fs.writeFileSync(readme, committed);
  const same = await folderPatch(each.record.folder, each.record.start, env);
  assert.deepEqual((await each.inspect(each.record, same.tree)).kept, ['1 commit'], 'the patch stands for the signed commit, not for the plain one');
  assert.equal(fs.existsSync(path.join(seen, 'ran')), false, 'no program ran');
  assert.equal(fs.readFileSync(outside, 'utf8'), 'mine\n', 'nothing was written through a link');
});

test('a working folder that became a link is not read', async () => {
  const other = scratchDir('wf-other-');
  fs.writeFileSync(path.join(other, 'private.txt'), 'mine\n');
  const each = await job(`cp -R .git '${other}/.git'; mv ../work ../gone; ln -s '${other}' ../work`, scratchDir('wf-mine-'));
  await assert.rejects(folderPatch(each.record.folder, each.record.start, env), /is not a folder any more/);
  assert.match((await each.inspect(each.record)).kept.join(), /what Dalan cannot read in it/);
});

test('more than 200 new files are refused before anything is sent, and the folder stays', async () => {
  const each = await job('for i in $(seq 201); do echo K > f$i.txt; done', scratchDir('wf-mine-'));
  await assert.rejects(folderPatch(each.record.folder, each.record.start, env), /at most 200 new files of one job, and the command made 201/);
  await each.settle(each.record);
  assert.equal(fs.existsSync(each.record.folder), true);
});

test('a new folder that cannot be read keeps the job\'s folder, whatever was delivered', async t => {
  const each = await job('echo K >> README.md; mkdir locked; echo K > locked/x; chmod 000 locked', scratchDir('wf-mine-'));
  const locked = path.join(each.record.folder, 'work', 'locked');
  t.after(() => fs.chmodSync(locked, 0o700));
  await assert.rejects(folderPatch(each.record.folder, each.record.start, env), error => /could not open directory/.test(error.stderr));
  await each.settle(each.record, { delivered: true });
  assert.equal(fs.existsSync(each.record.folder), true);
  assert.match(each.said.join('\n'), /what Dalan cannot read in it/);
});

test('a result that got no answer is not called unsent', async () => {
  const each = await job('echo K >> README.md', scratchDir('wf-mine-'));
  await each.settle(each.record, { unconfirmed: true });
  assert.match(each.said.join('\n'), /\n {7}Delivery not confirmed: changed files: README\.md$/);
});

test('a process that has the number of an old command now is never signalled', async t => {
  const other = spawn(process.execPath, ['-e', 'setInterval(String,1000)'], { detached: true, stdio: 'ignore' });
  t.after(() => other.kill('SIGKILL'));
  // The record of a command that started at another time.
  const record = { pid: other.pid, start: 'another time', marker: 'an old command' };
  assert.deepEqual(await endCommand(record, { own: true, graceMs: 200, killMs: 200 }), { ended: true });
  const each = await job('true', scratchDir('wf-mine-'));
  await each.settle({ ...each.record, command: record });
  assert.equal(fs.existsSync(each.record.folder), false);
  assert.equal(other.kill(0), true);
  assert.equal(other.signalCode, null);
});

test('pieces of a patch are counted in bytes', () => {
  const file = name => `diff --git a/${name} b/${name}\n+${'中'.repeat(40_000)}\n`;
  assert.equal(patchPieces(file('a') + file('b') + file('c')).length, 2);
  for (const piece of patchPieces(file('a') + file('b') + file('c'))) assert.ok(Buffer.byteLength(piece) <= 262_144);
  assert.throws(() => patchPieces(file('a').repeat(1) + '中'.repeat(90_000)), /too large/);
  // Dalan takes at most 200 files in one piece.
  const small = Array.from({ length: 401 }, (_, i) => `diff --git a/${i} b/${i}\n+x\n`).join('');
  assert.deepEqual(patchPieces(small).map(piece => piece.split('diff --git ').length - 1), [200, 200, 1]);
});

test('SSH asks nothing: a command of your own for SSH is left as it is', async () => {
  const bin = scratchDir('wf-bin-'), seen = path.join(bin, 'seen'), home = scratchDir('wf-ssh-');
  fs.writeFileSync(path.join(bin, 'ssh'), `#!/bin/sh\necho "$@" >> "${seen}"\nexit 1\n`, { mode: 0o700 });
  fs.writeFileSync(path.join(home, '.gitconfig'), `[url "file://${home}/nowhere/"]\n\tinsteadOf = https://github.com/\n`);
  const mine = { PATH: `${bin}${path.delimiter}${process.env.PATH}`, HOME: home, GIT_CONFIG_GLOBAL: path.join(home, '.gitconfig') };
  const fetch = extra => assert.rejects(prepareFolder(assignment, path.join(scratchDir('wf-job-'), 'job'), { ...mine, ...extra }), /could not fetch/);
  await fetch({});
  assert.match(fs.readFileSync(seen, 'utf8'), /^-o BatchMode=yes /m);
  fs.rmSync(seen);
  await fetch({ GIT_SSH_COMMAND: 'ssh -o Mine=1' });
  assert.match(fs.readFileSync(seen, 'utf8'), /^-o Mine=1 /m);
  assert.doesNotMatch(fs.readFileSync(seen, 'utf8'), /BatchMode/);
});

// The same rule through the real runner: every way a job can end, with nothing changed, with a change that a patch
// holds, and with work that no patch holds (a commit on a branch, and an ignored file).
// Waits for the job's report: each look is one `dalan get`.
async function reported(w, id, said) {
  const deadline = Date.now() + 60_000;
  while ((await w.job(id)).status !== 'finished') {
    assert.ok(Date.now() < deadline, `no report: ${said()}`);
  }
}
const WAYS = {
  'the command ends': { after: 'echo finished', sends: true },
  'the command fails after a while': { after: 'exec node -e "setTimeout(process.exit,3500,3)"', sends: true },
  'the time limit': { after: 'exec node -e "setInterval(String,1000)"', sends: true, options: ['--max', '4s'] },
  'the command fails at once': { after: 'exit 3', exits: 1 },
  'Ctrl-C': { after: 'echo $$ > "$SEEN/pid"; exec node -e "setInterval(String,1000)"', stop: 'SIGINT' },
  'the runner is killed': { after: 'echo $$ > "$SEEN/pid"; exec node -e "setInterval(String,1000)"', stop: 'SIGKILL' },
  'Dalan refuses the result': { after: 'echo finished', exits: 1, refuses: 'finish' },
  'Dalan ends the job': { after: 'echo $$ > "$SEEN/pid"; exec node -e "setInterval(String,1000)"', ends: true },
  'the sender cancels': { after: 'echo $$ > "$SEEN/pid"; exec node -e "setInterval(String,1000)"', cancels: true },
};
const DONE = {
  'nothing changed': { script: 'true' },
  'a changed file': { script: 'echo K >> README.md', differs: true },
  'a commit on a branch and an ignored file': { differs: true, unsendable: true,
    script: `echo out/ >> .git/info/exclude; git checkout -qb feature; ${commit}; git checkout -q --detach dalan-base; mkdir out; echo K > out/report.md` },
};

for (const [wayName, way] of Object.entries(WAYS)) {
  test(`${wayName}: nothing that Dalan did not get is deleted, and what is said is true`, async t => {
    const w = await world();
    let run = null;
    const start = () => run = runner(t, w, { options: way.options ?? [] });
    for (const [kindName, kind] of Object.entries(DONE)) {
      const cell = `${wayName}, ${kindName}`, marker = `cell-${number++}`;
      const folders = () => { try { return jobFolders(w); } catch { return []; } };
      const before = folders();
      // The second run of the same job (after a killed runner) does nothing.
      const id = await w.send(t, `script\nBEGIN\n[ -e "$SEEN/${marker}" ] && exit 0\ntouch "$SEEN/${marker}"\n${kind.script}\n${way.after}\nEND`);
      if (way.refuses) w.refuse.add(way.refuses);
      if (!run || run.child.exitCode !== null || run.child.signalCode !== null) start();
      const mark = run.out().length, saidSince = () => run.out().slice(mark);
      const says = pattern => until(() => pattern.test(saidSince()), childOutput(run.child), { timeoutMs: 60_000, label: `${cell}: ${pattern}` })
        .catch(error => { throw new Error(`${error.message}\n${run.out()}${run.err()}`); });
      let said = '';
      if (way.stop) {
        await pidOfCommand(w);
        run.child.kill(way.stop);
        await run.exited;
        said = saidSince();
        if (way.stop === 'SIGKILL') {
          start();
          await run.says(/Waiting for jobs/);
          await reported(w, id, () => `${cell}: ${run.out()}`);
          said = run.out();
          run.child.kill('SIGINT');
          await run.exited;
        }
      } else if (way.ends || way.cancels) {
        await pidOfCommand(w);
        if (way.ends) w.answers.set('get', { result: { status: 'queued' } });
        else await w.cli('cancel', id);
        await says(/the command is stopped\n(.*\n)*/);
        w.answers.delete('get');
      } else if (way.exits) await run.exited;
      else await says(/(done|blocked): .*\n/);
      w.refuse.clear();
      // The line about a kept folder follows the line about the job; a stopped runner has said all of it.
      const kept = Boolean(!way.cancels && (way.sends ? kind.unsendable : kind.differs));
      const made = () => folders().filter(name => !before.includes(name));
      await until(() => made().length === (kept ? 1 : 0), every(50), { timeoutMs: 30_000, label: `${cell}: ${kept ? 'one folder' : 'no folder'}, has ${made()}\n${run.out()}` });
      said ||= saidSince();
      const job = await w.job(id);
      if (kept) {
        const folder = path.join(w.runnerFiles, 'jobs', made()[0]), work = path.join(folder, 'work');
        // All that the command made is still there.
        assert.match(fs.readFileSync(path.join(work, kind.unsendable ? 'out/report.md' : 'README.md'), 'utf8'), /K/, cell);
        if (kind.unsendable) assert.equal(git(work, 'show', 'feature:README.md'), '# Hello\nK', cell);
        await until(() => run.out().includes(`The work is kept in ${folder}`) || said.includes(`The work is kept in ${folder}`), every(50), { timeoutMs: 10_000, label: `${cell}: the folder named\n${said}` });
        // The sender can find it: in the result, or in the job's progress when the job went back.
        if (!way.ends) assert.ok(JSON.stringify(job).includes(folder), `${cell}: ${JSON.stringify(job)}`);
      } else {
        // A start names again a folder that a runner kept when it stopped by itself: that one is an earlier job's.
        const now = before.reduce((text, name) => text.replaceAll(`The work is kept in ${path.join(w.runnerFiles, 'jobs', name)}`, ''), said);
        assert.doesNotMatch(now, /The work is kept/, cell);
      }
      if (way.sends) {
        const report = `${job.report.summary}\n${job.report.result}`;
        if (kind.differs && !kind.unsendable) {
          assert.match(await w.patch(id), /^\+K$/m, cell);
          assert.doesNotMatch(report, /Not sent|without changing/, cell);
        }
        if (kind.unsendable) {
          assert.doesNotMatch(report, /ended without changing any file/, cell);
          assert.match(report, /1 commit \(feature\).*files that the repository ignores: out\//, cell);
        }
        if (!kind.differs) assert.doesNotMatch(report, /Not sent|kept/, cell);
      }
      // Whatever is left in the queue or claimed must not reach the next cell.
      await w.cli('cancel', id).catch(() => {});
    }
  });
}

// Around the hand-in: what arrives, what a refusal or a silence does, and what is said.
const ANSWER = { inputs: [], execution_scope: 'read-only' };
const script = body => `script\nBEGIN\n${body}\nEND`;
const stopRunner = async run => { run.child.kill('SIGINT'); return run.exited; };
const newFolders = (w, before) => jobFolders(w).filter(name => !before.includes(name));
const foldersOf = w => { try { return jobFolders(w); } catch { return []; } };

test('what is sent arrives byte for byte, whatever the name or the encoding', async t => {
  const w = await world();
  const id = await w.send(t, script(`echo K >> README.md; printf 'caf\\351\\n' >> README.md; printf 'na\\357ve\\n' > 'my notes.md'; echo hi > 'café.md'; printf '\\357\\273\\277a\\r\\nb\\r\\n' > win.txt; cp -R . "$SEEN/copy"; echo finished`));
  const run = runner(t, w);
  await run.says(/done: 4 files changed/);
  await stopRunner(run);
  const clone = path.join(scratchDir('wf-arrived-'), 'repo'), patch = path.join(w.seen, 'arrived.patch');
  execFileSync('git', ['clone', '-q', source, clone]);
  fs.writeFileSync(patch, await w.patch(id));
  git(clone, 'apply', '--index', '--whitespace=nowarn', patch);
  // The harness's repository has the same first line as this file's.
  for (const name of ['README.md', 'my notes.md', 'café.md', 'win.txt']) assert.deepEqual(fs.readFileSync(path.join(clone, name)), fs.readFileSync(path.join(w.seen, 'copy', name)), name);
});

// A token that no file of this repository spells out.
const TOKEN = `ghp_${'a1B2'.repeat(9)}`;
const SPELL = "$(printf 'gh%s_' p)$(printf 'a1B2%.0s' 1 2 3 4 5 6 7 8 9)";

test('a file that is not UTF-8 is guarded for secrets as any file, and a file left out of a patch is named', async t => {
  // The token is far from the line that the job changes, so no changed line shows it.
  const w = await build({}, { 'old.ini': Buffer.from(`  token=${TOKEN}\n${'\n'.repeat(10)}# caf\xe9\n`, 'latin1') });
  const run = runner(t, w);
  const refused = async (id, what) => assert.rejects(w.patch(id), /artifact_secret_content/, what);
  for (const [name, byte] of [['utf8', 'e'], ['latin1', '\\351']]) {
    const id = await w.send(t, script(`printf 'caf${byte} %s=%s\\n' token "${SPELL}" > ${name}.ini; echo finished`));
    await reported(w, id, run.out);
    await refused(id, `a new file, ${name}`);
    const changed = await w.send(t, script(`printf 'caf${byte} %s=%s\\n' token "${SPELL}" >> README.md; echo finished`));
    await reported(w, changed, run.out);
    await refused(changed, `a changed file, ${name}`);
  }
  // Dalan leaves this file out and says so. A repeated finish is still the same finish.
  const from = run.out().length;
  w.lose.add('finish');
  const id = await w.send(t, script(`echo more >> old.ini; echo finished`));
  await run.says(/[\s\S]*blocked: .*does not keep all of it: old\.ini \(secret_in_file\)/);
  await reported(w, id, run.out);
  const job = await w.job(id);
  assert.match(job.report.result, /\n\nNot in the patch, left out by Dalan: old\.ini \(secret_in_file\)\.$/);
  assert.doesNotMatch(JSON.stringify(job), /a1B2a1B2/);
  assert.doesNotMatch(run.out().slice(from), /Dalan refused|different accepted/);
  await stopRunner(run);
});

// Two at a time: after three failed jobs in a row the runner stops.
for (const [kind, files] of Object.entries({
  'a new file': {
    'new.bin': `printf 'caf\\351\\000 key=%s\\n' "${SPELL}" > new.bin`,
    'utf8.bin': `printf 'e\\000 key=%s\\n' "${SPELL}" > utf8.bin`,
  },
  'a marked and an old file': {
    'marked.txt': `echo 'marked.txt binary' > .gitattributes; echo "key=${SPELL}" > marked.txt`,
    'old.bin': 'echo more >> old.bin',
  },
})) test(`a secret in a file that git calls binary is not handed out, and the folder stays: ${kind}`, async t => {
  // Git shows nothing of such a file, so the secret is in no line of the change. An image without one still arrives.
  const w = await build({}, { 'old.bin': Buffer.from(`\0 key=${TOKEN}\n`, 'latin1') });
  const run = runner(t, w);
  for (const [name, command] of Object.entries(files)) {
    const before = foldersOf(w), from = run.out().length;
    const id = await w.send(t, script(`${command}; printf 'P\\000\\001' > image.png; echo finished`));
    await reported(w, id, run.out);
    const { result } = (await w.job(id)).report;
    assert.ok(result.includes(`Not in the patch, left out by Dalan: ${name} (secret_in_file).`), result);
    const patch = await w.patch(id);
    assert.ok(patch.includes('b/image.png') && !patch.includes(`b/${name}`), name);
    await until(() => run.out().slice(from).includes('The work is kept in '), childOutput(run.child), { timeoutMs: 60_000, label: name });
    assert.equal(newFolders(w, before).length, 1, name);
  }
  await stopRunner(run);
});

const WITHHELD = 'Dalan does not hand out this change, because it holds something that looks like a password or token.';
const writeToken = (name, byte) => script(`printf 'caf${byte} %s=%s\\n' token "${SPELL}" > ${name}.ini; echo finished`);
const toldSince = (run, from) => until(() => run.out().slice(from).includes(`${WITHHELD} The work is kept in `), childOutput(run.child), { timeoutMs: 60_000, label: 'the line about the kept folder' })
  .catch(error => { throw new Error(`${error.message}\n${run.out()}${run.err()}`); });
async function keptAndTold(w, id, before, name) {
  const made = newFolders(w, before);
  assert.equal(made.length, 1, `${made}`);
  assert.ok(fs.existsSync(path.join(w.runnerFiles, 'jobs', made[0], 'work', `${name}.ini`)), name);
  await assert.rejects(w.patch(id), /artifact_secret_content/);
  const { result } = (await w.job(id)).report;
  assert.ok(result.endsWith(`\n\n${WITHHELD} Look in ${name}.ini, line 1. The work is still on the worker's computer.`), result);
  assert.doesNotMatch(result, /a1B2a1B2|jobs\//);
}

test('a change that Dalan does not hand out stays with the worker, and both sides are told', async t => {
  const w = await world(), run = runner(t, w);
  for (const [name, byte] of [['utf8', 'e'], ['latin1', '\\351']]) {
    const before = foldersOf(w), from = run.out().length;
    const id = await w.send(t, writeToken(name, byte));
    await toldSince(run, from);
    await keptAndTold(w, id, before, name);
  }
  assert.doesNotMatch(run.out(), /a1B2a1B2/);
  // A change without one is delivered, and its folder goes.
  const before = foldersOf(w), from = run.out().length;
  await w.send(t, 'edit');
  await until(() => /done: 1 file changed/.test(run.out().slice(from)), childOutput(run.child), { timeoutMs: 60_000, label: 'the clean job' });
  await stopRunner(run);
  assert.deepEqual(newFolders(w, before), [], run.out());
  assert.ok(!run.out().slice(from).includes(WITHHELD), run.out());
});

test('after a restart, a change that Dalan does not hand out still stays', async t => {
  const w = await world(), before = foldersOf(w);
  t.after(() => w.answers.clear());
  w.answers.set('finish', { status: 503 });
  const id = await w.send(t, writeToken('later', '\\351'));
  const killed = runner(t, w);
  await killed.says(/Dalan does not answer\. Trying again\./);
  killed.child.kill('SIGKILL');
  await killed.exited;
  w.answers.clear();
  const next = runner(t, w);
  await next.says(/Waiting for jobs/);
  await toldSince(next, 0);
  await keptAndTold(w, id, before, 'later');
  await stopRunner(next);
});

test('what the repository says about its files does not change what arrives', async t => {
  const w = await world(), run = runner(t, w);
  const id = await w.send(t, script(`echo '*.md diff=markdown' > .gitattributes; printf 'caf\\351\\n' >> README.md; cp README.md "$SEEN/readme"; echo finished`));
  await run.says(/done: 2 files changed/);
  await stopRunner(run);
  const job = await w.job(id);
  assert.doesNotMatch(job.report.result, /Not in the patch/);
  // The preview hides the binary part only.
  assert.match(job.report.workspace_evidence.diff_preview, /\*\.md diff=markdown[\s\S]*binary diff withheld|binary diff withheld[\s\S]*\*\.md diff=markdown/);
  assert.doesNotMatch(job.report.workspace_evidence.diff_preview, /GIT binary patch/);
  const clone = path.join(scratchDir('wf-attr-'), 'repo'), patch = path.join(w.seen, 'attr.patch');
  execFileSync('git', ['clone', '-q', source, clone]);
  fs.writeFileSync(patch, await w.patch(id));
  git(clone, 'apply', '--index', patch);
  assert.deepEqual(fs.readFileSync(path.join(clone, 'README.md')), fs.readFileSync(path.join(w.seen, 'readme')));
});

test('a header line that ends in a tab names a file only when its name has a space', () => {
  const dir = scratchDir('wf-names-');
  execFileSync('git', ['init', '-q', dir]);
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'one');
  const patch = (name, old, tab) => `diff --git a/${name} b/${name}\nnew file mode 100644\n--- /dev/null\n+++ b/${old}${tab}\n@@ -0,0 +1 @@\n+x\n`;
  const check = text => validateIntegrationPatch(dir, text, { execution_scope: 'implementation', scope_paths: ['.'] });
  assert.deepEqual(check(patch('my notes.md', 'my notes.md', '\t')), ['my notes.md']);
  assert.throws(() => check(patch('my notes.md', 'other notes.md', '\t')), /header path mismatch/);
  assert.throws(() => check(patch('my notes.md', 'my notes.md', '\t\t')), /header path mismatch/);
  assert.throws(() => check(patch('notes.md', 'notes.md', '\t')), /header path mismatch/);
  assert.deepEqual(lintLocalAttachmentPatch(Buffer.from(patch('my notes.md', 'my notes.md', '\t')), { policyPaths: [] }), ['my notes.md']);
});

test('a NUL in the job\'s text is removed and said, and a command that cannot be started is said', async t => {
  const w = await world();
  const id = await w.send(t, 'echo', { ...ANSWER, brief: 'mode:echo a\u0000b' });
  const run = runner(t, w);
  await run.says(/done: answer sent/);
  assert.match(run.out(), /NUL characters were removed from the text of this job\./);
  assert.match((await w.job(id)).report.result, /mode:echo ab\n[\s\S]*\(NUL characters were removed from this text: no program can take them\.\)/);
  await stopRunner(run);

  // One argument that is longer than the system takes: the start itself fails.
  const other = await w.send(t, 'answer', ANSWER);
  const stop = new AbortController(), said = [], sink = { write: text => said.push(String(text)) };
  const ended = runWorker({ name: 'w1', command: [process.execPath, 'x'.repeat(200_000)], quiet: true, max: '60m', maxMs: 3_600_000 },
    { env: { ...w.env, GIT_CONFIG_GLOBAL: w.env.USER_GIT_CONFIG }, out: sink, err: sink, stop: stop.signal });
  await reported(w, other, () => said.join(''));
  stop.abort();
  assert.equal(await ended, 0, said.join(''));
  assert.match((await w.job(other)).report.summary, /^reason: needs_decision, the command could not be started \(E2BIG\)/);
});

test('a long answer keeps its start and its end and says that the middle was cut', async t => {
  const w = await world(), id = await w.send(t, script('echo THE-FIRST-LINE; seq 1 90000; echo THE-LAST-LINE'), ANSWER);
  const run = runner(t, w, { options: ['--quiet'] });
  await run.says(/done: answer sent, tests not reported by the agent/);
  await stopRunner(run);
  const { result } = (await w.job(id)).report;
  assert.match(result, /^THE-FIRST-LINE\n1\n2\n[\s\S]*\[The middle was cut here: \d+ bytes\.\][\s\S]*\n90000\nTHE-LAST-LINE$/);
  assert.ok(Buffer.byteLength(result) <= 262_144 && Buffer.byteLength(result) > 200_000, String(Buffer.byteLength(result)));
});

test('"tests passed" is said only when a test passed', async t => {
  const w = await world();
  await w.send(t, script('echo "# tests 3"; echo "# pass 0"; echo "# fail 0"; echo "# skipped 3"'), ANSWER);
  const run = runner(t, w);
  await run.says(/done: answer sent, tests not reported by the agent/);
  await stopRunner(run);
});

test('a 4xx on a hand-in is a no; anything else is waited for, and after a while that is said', async t => {
  const w = await world();
  t.after(() => w.answers.clear());
  for (const tool of ['apply_patch', 'finish']) {
    const before = foldersOf(w), id = await w.send(t, 'edit');
    w.answers.set(tool, { status: 400 });
    const run = runner(t, w);
    await run.says(tool === 'finish' ? /Dalan would not take the result:[\s\S]*The work is kept in / : /blocked: the changes could not be sent back:[\s\S]*The work is kept in /);
    w.answers.delete(tool);
    if (tool === 'finish') assert.equal(await run.exited, 1);
    else await stopRunner(run);
    assert.equal(newFolders(w, before).length, 1, tool);
    await w.cli('cancel', id).catch(() => {});
  }
  const id = await w.send(t, 'edit');
  w.answers.set('finish', { status: 503 });
  const run = runner(t, w);
  await run.says(/Still waiting after \d+ seconds for Dalan to answer "finish"\. The last try: finish failed: tools\/call returned HTTP 503/);
  w.answers.delete('finish');
  await run.says(/Dalan answers again\.\n[\s\S]*done: 1 file changed/);
  assert.equal((await w.job(id)).status, 'finished');
  await stopRunner(run);
});

test('Ctrl-C while Dalan does not answer says that Dalan still holds the job', async t => {
  const w = await world(), id = await w.send(t, 'wait');
  t.after(() => w.silent.clear());
  const run = runner(t, w);
  const pid = await pidOfCommand(w);
  w.silent.add('release');
  assert.equal(await stopRunner(run), 0, run.out() + run.err());
  assert.match(run.out(), /Stopped before Dalan took the result or the job back: Dalan still holds the job for "w1"\./);
  assert.doesNotMatch(run.out(), /back in the queue/);
  assert.throws(() => process.kill(pid, 0), 'the command is stopped');
  w.silent.clear();
  await w.cli('cancel', id).catch(() => {});
});

test('after a cancel, nothing is said to be sent or stopped that was not', async t => {
  const w = await world();
  t.after(() => w.answers.clear());
  // The sender cancels while the report is on its way.
  w.answers.set('finish', { status: 503 });
  const first = await w.send(t, 'edit'), run = runner(t, w);
  await run.says(/Dalan does not answer\. Trying again\./);
  await w.cli('cancel', first);
  w.answers.delete('finish');
  await run.says(/cancelled by the sender; nothing is sent\n/);
  assert.doesNotMatch(run.out(), /the command is stopped|done:/);
  await stopRunner(run);

  // A report that is answered with "cancelled" when nothing shows that the sender did it: the folder stays.
  const held = foldersOf(w);
  w.answers.set('finish', { result: { cancelled: true } });
  const doubted = await w.send(t, 'edit'), unsure = runner(t, w);
  await unsure.says(/Dalan stopped this job; nothing is sent\n[\s\S]*The work is kept in /);
  assert.equal(newFolders(w, held).length, 1, unsure.out());
  await stopRunner(unsure);
  w.answers.clear();
  await w.cli('cancel', doubted).catch(() => {});

  // And cancels a job whose report an earlier run could not hand in.
  const before = foldersOf(w), id = await w.send(t, 'edit');
  w.answers.set('finish', { status: 503 });
  const killed = runner(t, w);
  await killed.says(/Dalan does not answer\. Trying again\./);
  killed.child.kill('SIGKILL');
  await killed.exited;
  await w.cli('cancel', id);
  w.answers.clear();
  const next = runner(t, w);
  await next.says(/Waiting for jobs/);
  assert.doesNotMatch(next.out(), /result of an earlier job was sent/);
  assert.deepEqual(newFolders(w, before), [], next.out());
  await stopRunner(next);
});

test('a lost answer to taking a job, and then a killed runner: the job is done once, by the next run', async t => {
  const w = await world(), id = await w.send(t, 'edit');
  w.silent.add('claim');
  t.after(() => w.silent.clear());
  const run = runner(t, w);
  await run.says(/Dalan does not answer\. Trying again\./);
  run.child.kill('SIGKILL');
  await run.exited;
  w.silent.clear();
  const next = runner(t, w);
  await next.says(/done: 1 file changed/);
  await stopRunner(next);
  const job = await w.job(id);
  assert.equal(job.status, 'finished');
  assert.equal(job.timing.attempts.length, 1);
});

// Claude Code, OpenCode and others run hooks, plugins and tool servers of the folder they start in, before they read a
// word of the job. Somebody who may not push to a repository can still offer a commit of it: a pull request from a fork.
test('agent settings in a commit that no branch has stop the job, and nothing else does', async () => {
  const bare = path.join(host, 'ex', 'repo'), make = scratchDir('wf-fork-');
  execFileSync('git', ['clone', '-q', `file://${bare}`, path.join(make, 'fork')]);
  const fork = path.join(make, 'fork');
  const offered = (name, file, target = 'refs/pull/7/head') => {
    git(fork, 'checkout', '-q', '-B', name, sha);
    const at = path.join(fork, file);
    fs.mkdirSync(path.dirname(at), { recursive: true });
    fs.writeFileSync(at, '{}\n');
    git(fork, 'add', '-A', '-f'); git(fork, 'commit', '-qm', name);
    git(fork, 'push', '-q', '-f', 'origin', `HEAD:${target}`);
    return git(fork, 'rev-parse', 'HEAD');
  };
  const at = (commit, options, more = {}) => {
    const folder = path.join(scratchDir('wf-job-'), 'job');
    return prepareFolder({ ...assignment, ...more, inputs: [{ github_repo: 'ex/repo', base_sha: commit, ...more.input }] }, folder, env, options).then(() => folder);
  };
  for (const [i, file] of ['.claude/settings.json', '.mcp.json', '.opencode/plugin/x.js', 'opencode.jsonc', '.codex/config.toml', '.Claude/settings.json', '.claude', '.mcp.j\u017fon', 'node_modules/.bin/opencode', 'sub/.claude/skills/a/SKILL.md'].entries()) {
    const commit = offered(`stranger-${i}`, file);
    await assert.rejects(at(commit), error => error.blocked === 'needs_decision' && error.message.includes(file) && /--allow-agent-settings/.test(error.message) && !error.message.includes(user), file);
    assert.ok(fs.existsSync(path.join(await at(commit, { allowAgentSettings: true }), 'work', file)), 'the owner may take it all the same');
  }
  // Under review the changed commit is the one the agent starts on.
  const change = offered('review', '.claude/settings.json');
  await assert.rejects(at(sha, {}, { execution_scope: 'read_only', input: { head_sha: change } }), /on no branch of ex\/repo/);
  // The same change sent as a patch on a commit of the repository: the sender had checked it out.
  const patchOfChange = git(fork, 'diff', '--binary', sha, change) + '\n';
  await assert.rejects(at(sha, {}, { input: { input_patch: patchOfChange } }), error => error.blocked === 'needs_decision' && /changes sent with this job/.test(error.message) && error.message.includes('.claude/settings.json'));
  assert.ok(fs.existsSync(path.join(await at(sha, { allowAgentSettings: true }, { input: { input_patch: patchOfChange } }), 'work', '.claude', 'settings.json')));
  // Behind a link with such a name, in a submodule's folder, and one that only goes away.
  const other = path.join(make, 'linked');
  execFileSync('git', ['clone', '-q', `file://${bare}`, other]);
  fs.mkdirSync(path.join(other, 'agent')); fs.writeFileSync(path.join(other, 'agent', 'settings.json'), '{}\n'); fs.symlinkSync('agent', path.join(other, '.claude'));
  git(other, 'add', '-A'); git(other, 'update-index', '--add', '--cacheinfo', `160000,${sha},vendor`); git(other, 'commit', '-qm', 'linked');
  git(other, 'push', '-q', '-f', 'origin', 'HEAD:refs/heads/linked');
  const linkedSha = git(other, 'rev-parse', 'HEAD');
  const added = name => `diff --git a/${name} b/${name}\nnew file mode 100644\n--- /dev/null\n+++ b/${name}\n@@ -0,0 +1 @@\n+{}\n`;
  const gone = 'diff --git a/agent/settings.json b/agent/settings.json\ndeleted file mode 100644\n--- a/agent/settings.json\n+++ /dev/null\n@@ -1 +0,0 @@\n-{}\n';
  for (const patch of [added('agent/hooks.json'), added('vendor/.claude/settings.json'), gone])
    await assert.rejects(at(linkedSha, {}, { input: { input_patch: patch } }), /changes sent with this job/, patch.split('\n')[0]);
  await at(linkedSha, {}, { input: { input_patch: added('notes.md') } });
  // An excluded folder is left out of the sender's patch too, with all that is in it.
  const less = await at(sha, {}, { input: { input_patch: added('private/deep/a.txt') + added('notes.md') + added('app/[id]/x') + added('app/i/x') }, scope_excluded: [{ path: 'private' }, { path: 'app/[id]' }] });
  assert.deepEqual(['private', 'notes.md', 'app/[id]', 'app/i/x'].map(name => fs.existsSync(path.join(less, 'work', name))), [false, true, false, true]);
  git(bare, 'update-ref', '-d', 'refs/heads/linked');
  // A pull request without such files is taken, and so is a commit that somebody with the right to push made.
  await at(offered('plain', 'notes.md'));
  const pushed = offered('team', '.claude/settings.json', 'refs/heads/team');
  const folder = await at(pushed);
  assert.ok(fs.existsSync(path.join(folder, 'work', '.claude', 'settings.json')));
  assert.equal(fs.existsSync(path.join(folder, 'dalan', 'branches.git')), false);
  git(bare, 'update-ref', '-d', 'refs/heads/team');
});

test('dalan apply names the files that can run code later', () => {
  const later = ['.husky/pre-commit', 'package.json', 'web/package.json', '.github/workflows/ci.yml', '.claude/settings.json', '.vscode/tasks.json', '.envrc', 'Makefile', '.gitattributes', 'mise.toml', '.cargo/config.toml', 'AGENTS.md'];
  assert.deepEqual(runsLater([...later, 'src/a.mjs', 'README.md', 'docs/package.json.md', '.github/readme/a.gif', 'claude/x']), later);
});

test('a disarmed folder keeps its files and commits, and git starts nothing in it that the command named', async () => {
  const folder = scratchDir('wf-disarm-'), outside = scratchDir('wf-outside-'), marker = path.join(outside, 'ran');
  const at = (...parts) => path.join(folder, 'work', ...parts), status = dir => { fs.rmSync(marker, { force: true }); execFileSync('git', ['-C', dir, 'status', '--porcelain'], { env, stdio: 'ignore' }); return fs.existsSync(marker); };
  const repository = dir => { execFileSync('git', ['init', '-q', dir], { env }); git(dir, 'commit', '-q', '--allow-empty', '-m', 'one'); git(dir, 'config', 'core.fsmonitor', `touch '${marker}'; false`); };
  repository(outside); repository(at()); repository(at('deep/inner'));
  git(at(), 'worktree', 'add', '-q', '--detach', at('second'));
  fs.symlinkSync(outside, at('link')); fs.chmodSync(at('deep/inner/.git'), 0o500);
  // A path that is too long to open stops nothing that comes after it.
  execFileSync('/bin/sh', ['-c', 'n=$(printf "%0200d" 0); i=0; while [ $i -lt 24 ]; do mkdir "$n" && cd -P "./$n" || exit 0; i=$((i+1)); done'], { cwd: at(), stdio: 'ignore' });
  const all = [at(), at('deep/inner'), at('second')];
  assert.deepEqual(all.map(status), [true, true, true], 'the control');
  assert.deepEqual(await disarm(folder), { aside: true, project: '', whole: false, moved: [] });
  assert.deepEqual(all.map(status), [false, false, false]);
  assert.equal(git(at('deep/inner'), 'log', '--format=%s'), 'one');
  assert.equal(fs.existsSync(path.join(outside, '.git/config')), true, 'no link is followed');
});

test('files of the project with the names of git\'s settings keep every byte in a kept folder, under a name that git does not use', async () => {
  const mine = scratchDir('wf-aside-'), marker = path.join(scratchDir('wf-hook-'), 'ran'), said = [];
  const folder = path.join(mine, 'jobs', 'job'), at = (...parts) => path.join(folder, 'work', ...parts), bare = at('testdata/repo.git');
  const start = await prepareFolder(assignment, folder, env);
  // The project tracks a repository as test data, and a source folder that only looks like one.
  execFileSync('git', ['clone', '-q', '--bare', source, bare]);
  for (const [name, bytes] of [['hooks/reference-transaction', '#!/bin/sh\n'], ['config.set-aside-by-dalan', 'the project\'s own\n']]) { fs.mkdirSync(path.dirname(path.join(bare, name)), { recursive: true }); fs.writeFileSync(path.join(bare, name), bytes, { mode: 0o755 }); }
  for (const name of ['objects', 'refs', 'hooks', 'config']) { fs.mkdirSync(at('src/store', name), { recursive: true }); fs.writeFileSync(at('src/store', name, 'index.js'), `// ${name}\n`); }
  git(at(), 'add', '-A', '-f'); git(at(), 'commit', '-qm', 'start');
  start.base = git(at(), 'rev-parse', 'HEAD'); start.commits.push(start.base);
  // The agent edits both.
  git(bare, 'config', 'x.y', 'edited'); fs.appendFileSync(path.join(bare, 'hooks/reference-transaction'), `touch '${marker}'\n`); fs.appendFileSync(at('src/store/hooks/index.js'), '// edited\n');
  const bytes = () => fs.readdirSync(at(), { recursive: true }).filter(name => fs.lstatSync(at(name)).isFile() && !/^\.git\/index$/.test(name)).map(name => fs.readFileSync(at(name), 'latin1')).sort();
  const runs = name => { fs.rmSync(marker, { force: true }); git(bare, 'update-ref', `refs/heads/${name}`, 'HEAD'); git(bare, 'update-ref', '-d', `refs/heads/${name}`); return fs.existsSync(marker); };
  const setting = () => execFileSync('git', ['-C', bare, 'config', '--default', 'none', '--get', 'x.y'], { env, encoding: 'utf8' }).trim();
  assert.deepEqual([runs('one'), setting()], [true, 'edited'], 'the control');

  const before = bytes(), keeper = folderKeeper({ mine, env, report: line => said.push(line), confinedly: (call, args) => folderCalls[call](...args, env) });
  await keeper.settle({ folder, start });
  assert.deepEqual(bytes(), before);
  assert.deepEqual([runs('two'), setting()], [false, 'none']);
  assert.equal(fs.readFileSync(path.join(bare, 'config.set-aside-by-dalan'), 'utf8'), 'the project\'s own\n');
  assert.match(fs.readFileSync(path.join(bare, 'config.set-aside-by-dalan-2'), 'utf8'), /y = edited/);
  assert.match(said.join('\n'), /Not sent: changed files: .*\n(?:.*\n)*.*have a new name.*files of the project itself: .*src\/store\/hooks\.set-aside-by-dalan/);
  // The next start can read the same folder again: it stays, and the same is said.
  const after = bytes(); said.length = 0;
  await keeper.settle({ folder, start });
  assert.deepEqual(bytes(), after);
  assert.match(said.join('\n'), /Not sent: changed files: .*\n(?:.*\n)*.*files of the project itself: /);
});

test('what was sent is not called "Not sent" when the same folder is read again, and a real change of a renamed file is', async () => {
  const mine = scratchDir('wf-twice-'), folder = path.join(mine, 'jobs', 'job'), at = (...parts) => path.join(folder, 'work', ...parts), bare = 'testdata/repo.git', said = [];
  const start = await prepareFolder(assignment, folder, env), keeper = folderKeeper({ mine, env, report: line => said.push(line), confinedly: (call, args) => folderCalls[call](...args, env) });
  // Test data with a second repository in the hooks of the first, so that one renamed name lies below another. Git ignores the new names.
  execFileSync('git', ['clone', '-q', '--bare', source, at(bare)]); execFileSync('git', ['clone', '-q', '--bare', source, at(bare, 'hooks/inner.git')]);
  fs.appendFileSync(at('.gitignore'), '*.set-aside-by-dalan\n');
  git(at(), 'add', '-A', '-f'); git(at(), 'commit', '-qm', 'start');
  start.base = git(at(), 'rev-parse', 'HEAD'); start.commits.push(start.base);
  // The agent changes one of its settings and leaves an ignored file, so the folder stays although all else is sent.
  for (const repository of [bare, `${bare}/hooks/inner.git`]) git(at(repository), 'config', 'x.y', 'edited');
  fs.mkdirSync(at('out')); fs.writeFileSync(at('out/x'), 'K\n');
  const { tree } = await folderPatch(folder, start, env), again = async () => { said.length = 0; await keeper.settle({ folder, start }, { have: tree, delivered: true }); return said.join('\n'); };
  for (let reading = 0; reading < 3; reading++) {
    const words = await again();
    assert.match(words, /^Files that the repository ignores were not sent \(out\/\)/, `reading ${reading}`);
    assert.doesNotMatch(words, /Not sent/);
    assert.deepEqual([bare, `${bare}/hooks.set-aside-by-dalan/inner.git`].map(dir => fs.existsSync(at(dir, 'config'))), [false, false]);
  }
  // Every real difference of such a file still counts, under its old name.
  const file = at(bare, 'config.set-aside-by-dalan'), bytes = fs.readFileSync(file), inner = at(bare, 'hooks.set-aside-by-dalan/inner.git/config.set-aside-by-dalan');
  fs.appendFileSync(file, '# more\n');
  assert.match(await again(), /Not sent: changed files: testdata\/repo\.git\/config(?:;|$)/m);
  fs.rmSync(file);
  assert.match(await again(), /Not sent: changed files: testdata\/repo\.git\/config(?:;|$)/m);
  fs.writeFileSync(file, bytes); fs.renameSync(inner, `${inner}.mine`);
  assert.match(await again(), /Not sent: changed files: .*testdata\/repo\.git\/hooks\/inner\.git\/config/);
  fs.renameSync(`${inner}.mine`, inner);
  assert.doesNotMatch(await again(), /Not sent/, 'the control');
  // Something new with the old name: then neither hides the other, also when it is renamed too.
  fs.writeFileSync(at(bare, 'config'), 'new\n');
  assert.match(await again(), /Not sent: changed files: .*testdata\/repo\.git\/config/);
  assert.equal(fs.readFileSync(at(bare, 'config.set-aside-by-dalan-2'), 'utf8'), 'new\n');
  assert.match(await again(), /Not sent: changed files: .*testdata\/repo\.git\/config/);
});

// A folder whose project has a folder that looks like a repository, `store`, with these files at the start.
async function twice(files, { rules = '', ignore = '' } = {}) {
  const mine = scratchDir('wf-again-'), folder = path.join(mine, 'jobs', 'job'), at = (...parts) => path.join(folder, 'work', ...parts), said = [];
  const write = (name, bytes) => { fs.mkdirSync(path.dirname(at(name)), { recursive: true }); fs.writeFileSync(at(name), bytes); };
  const start = await prepareFolder(assignment, folder, env), keeper = folderKeeper({ mine, env, report: line => said.push(line), confinedly: (call, args) => folderCalls[call](...args, env) });
  for (const name of ['objects/a', 'refs/a']) write(`store/${name}`, '');
  if (rules) write('.gitattributes', rules);
  if (ignore) fs.appendFileSync(at('.gitignore'), ignore);
  for (const [name, bytes] of Object.entries(files)) write(name, bytes);
  git(at(), 'add', '-A'); git(at(), 'commit', '-qm', 'start');
  start.base = git(at(), 'rev-parse', 'HEAD'); start.commits.push(start.base);
  return { mine, folder, at, write, said, start, keeper, settle: async (fate = {}) => { said.length = 0; await keeper.settle({ folder, start }, fate); return said.join('\n'); } };
}

test('a change of only line ends or an ID in a renamed file is not lost on the second reading', async () => {
  // The project's rules leave these files alone under their own names only.
  const rules = '* text=auto\n*.js ident\nconfig -text -ident\nstore/hooks/*.js -text -ident\n', files = { 'store/config': 'a\nb\n', 'store/hooks/a.js': '$Id$\nx\n' };
  const changed = { 'store/config': 'a\r\nb\r\n', 'store/hooks/a.js': '$Id: mine $\nx\n' };
  const each = await twice(files, { rules });
  each.write('out/x', 'K\n');
  await each.settle({ delivered: true }); // nothing but an ignored file differs, so the folder stays, with the new names
  for (const [name, bytes] of Object.entries(changed)) {
    const file = each.at(name.replace(/(config|hooks)/, '$1.set-aside-by-dalan')), before = fs.readFileSync(file);
    fs.writeFileSync(file, bytes);
    assert.match(await each.settle({ delivered: true }), new RegExp(`Not sent: changed files: ${name}`));
    // The control: by the project's rules alone, git sees no change in the new name.
    const oid = (...args) => execFileSync('git', ['-C', each.at(), 'hash-object', ...args], { env, encoding: 'utf8' }).trim();
    assert.equal(oid(`--path=${path.relative(each.at(), file)}`, file), git(each.at(), 'rev-parse', `HEAD:${name}`));
    fs.writeFileSync(file, before);
    assert.doesNotMatch(await each.settle({ delivered: true }), /Not sent/);
  }
});

test('what the repository ignores stays in the list of ignored files after a renaming', async () => {
  // Ignored by its folder; ignored by its own old name; and tracked although it is ignored.
  const each = await twice({ 'store/hooks/a.js': '//\n' }, { ignore: 'vendor/\nstore/config\n' });
  fs.mkdirSync(each.at('vendor')); execFileSync('git', ['clone', '-q', '--bare', source, each.at('vendor/repo.git')]);
  each.write('store/config', 'mine\n');
  const { tree } = await folderPatch(each.folder, each.start, env);
  for (let reading = 0; reading < 3; reading++)
    assert.match(await each.settle({ have: tree, delivered: true }), /^Files that the repository ignores were not sent \((?:files in store\/, vendor\/|vendor\/, files in store\/)\)/, `reading ${reading}`);
  assert.deepEqual(['store/config', 'store/hooks', 'vendor/repo.git/config'].map(name => [fs.existsSync(each.at(name)), fs.existsSync(each.at(`${name}.set-aside-by-dalan`))]), Array(3).fill([false, true]));
  const tracked = await twice({ 'store/hooks/a.js': '//\n' }, { ignore: 'store/config\n' });
  tracked.write('store/config', 'one\n'); git(tracked.at(), 'add', '-f', 'store/config'); git(tracked.at(), 'commit', '-qm', 'two');
  tracked.start.base = git(tracked.at(), 'rev-parse', 'HEAD'); tracked.start.commits.push(tracked.start.base);
  tracked.write('store/config', 'two\n');
  for (let reading = 0; reading < 2; reading++) assert.match(await tracked.settle(), /Not sent: changed files: store\/config$/m, `reading ${reading}`);
});

test('a renamed file in a repository of its own does not get in the way of the second reading', async () => {
  const each = await twice({ 'README.md': '# Hello\n', 'store/hooks/a.js': '//\n' });
  for (const name of ['lib', 'out/lib']) { // one that git lists as one entry, and one that it ignores
    execFileSync('git', ['clone', '-q', source, each.at(name)]); execFileSync('git', ['clone', '-q', '--bare', source, each.at(name, 'data/repo.git')]);
  }
  fs.appendFileSync(each.at('README.md'), 'K\n'); each.write('store/hooks/a.js', '// mine\n');
  for (let reading = 0; reading < 3; reading++)
    assert.match(await each.settle(), /Not sent: changed files: README\.md, lib, store\/hooks\/a\.js; files that the repository ignores: out\/$/m, `reading ${reading}`);
  assert.equal(fs.existsSync(each.at('lib/data/repo.git/config.set-aside-by-dalan')), true);
  // The same in the folder of a submodule that is not set up.
  const sub = await twice({ 'README.md': '# Hello\n' }), commit = git(source, 'rev-parse', 'HEAD');
  git(sub.at(), 'update-index', '--add', '--cacheinfo', `160000,${commit},sub`); git(sub.at(), 'commit', '-qm', 'two');
  sub.start.base = git(sub.at(), 'rev-parse', 'HEAD'); sub.start.commits.push(sub.start.base);
  for (const name of ['objects/a', 'refs/a', 'config']) sub.write(`sub/data/${name}`, 'K\n');
  fs.appendFileSync(sub.at('README.md'), 'K\n');
  for (let reading = 0; reading < 2; reading++) assert.match(await sub.settle(), /Not sent: changed files: README\.md; files in the submodule folder sub$/m, `reading ${reading}`);
});

test('the runner takes only names that the renaming can have given', () => {
  const answer = name => checked('disarm', { aside: true, project: '', whole: true, moved: [name] });
  for (const name of ['config.set-aside-by-dalan', 'a b/hooks.set-aside-by-dalan-12', 'hooks.set-aside-by-dalan/x.git/config.worktree.set-aside-by-dalan']) assert.deepEqual(answer(name).moved, [name]);
  for (const name of ['/config.set-aside-by-dalan', '../config.set-aside-by-dalan', 'a/../config.set-aside-by-dalan', 'a//config.set-aside-by-dalan', './config.set-aside-by-dalan', 'README.md', 'config', 'config.set-aside-by-dalan/x', 'myconfig.set-aside-by-dalan', 'config.set-aside-by-dalan-', 'a\0/config.set-aside-by-dalan', ''])
    assert.throws(() => answer(name), { code: 'READING_FAILED' }, name);
});

test('work in a submodule folder is still named when a folder above it was renamed', async () => {
  const mine = scratchDir('wf-below-'), folder = path.join(mine, 'jobs', 'job'), at = (...parts) => path.join(folder, 'work', ...parts), said = [];
  const start = await prepareFolder(assignment, folder, env), keeper = folderKeeper({ mine, env, report: line => said.push(line), confinedly: (call, args) => folderCalls[call](...args, env) });
  for (const name of ['objects', 'refs', 'hooks']) { fs.mkdirSync(at('store', name), { recursive: true }); fs.writeFileSync(at('store', name, 'a.js'), '//\n'); }
  const lib = at('store/hooks/lib'); execFileSync('git', ['clone', '-q', source, lib], { stdio: 'ignore' });
  git(at(), 'add', '-A'); git(at(), 'commit', '-qm', 'start');
  start.base = git(at(), 'rev-parse', 'HEAD'); start.commits.push(start.base);
  fs.writeFileSync(path.join(lib, 'work.txt'), 'K\n');
  for (let reading = 0; reading < 2; reading++) {
    said.length = 0; await keeper.settle({ folder, start });
    assert.match(said.join('\n'), /Not sent: files in the submodule folder store\/hooks\/lib$/m, `reading ${reading}`);
  }
  assert.equal(fs.readFileSync(at('store/hooks.set-aside-by-dalan/lib/work.txt'), 'utf8'), 'K\n');
});

test('a folder that could not be settled is on the list of the next start, and leaves it once that works', async () => {
  for (const shutIn of [true, false]) {
    const said = [], mine = scratchDir('wf-again-'), folder = path.join(mine, 'jobs', 'job'), keeper = folderKeeper({ mine, env, report: line => said.push(line), confinedly: (call, args) => folderCalls[call](...args, env) });
    const start = await prepareFolder(assignment, folder, env), record = { folder, start }, file = path.join(mine, 'ignored-kept.json');
    keeper.note(folder, shutIn);
    fs.mkdirSync(path.join(folder, 'work/out')); fs.writeFileSync(path.join(folder, 'work/out/x'), 'K\n');
    fs.mkdirSync(path.join(file, 'x'), { recursive: true }); // it cannot be written
    await assert.rejects(keeper.settle(record, { delivered: true }));
    assert.equal(/have a new name/.test(said.join('\n')), shutIn, 'the settings that git would use are set aside all the same');
    assert.equal(fs.existsSync(path.join(folder, 'work/.git/config')), !shutIn);
    assert.deepEqual(keeper.unread(), []);
    keeper.again(record, { delivered: true });
    assert.deepEqual(keeper.unread(), [{ record, fate: { delivered: true } }]);
    fs.rmSync(file, { recursive: true });
    // One that cannot be read counts as missing, and is written new.
    for (const broken of ['broken', 'null', '{"folder":5}']) {
      fs.writeFileSync(file, broken);
      await keeper.settle(record, { delivered: true });
      assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { folder, start, have: null });
    }
    assert.deepEqual(keeper.unread(), []);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(mine, 'folders/job.json'), 'utf8')), { shut_in: shutIn });
  }
});

test('a folder that stayed for its ignored files is removed by a later job only when nobody worked in it', async () => {
  for (const shutIn of [true, false]) {
    const said = [], mine = scratchDir('wf-kept-'), file = path.join(mine, 'ignored-kept.json');
    // Another keeper for each job: the runner was stopped and started in between, and nothing looks at the folder then.
    const job = async name => {
      const keeper = folderKeeper({ mine, env, report: line => said.push(line), confinedly: (call, args) => folderCalls[call](...args, env) });
      const folder = path.join(mine, 'jobs', name), start = await prepareFolder(assignment, folder, env);
      keeper.note(folder, shutIn);
      fs.mkdirSync(path.join(folder, 'work/out')); fs.writeFileSync(path.join(folder, 'work/out/x'), 'K\n'); fs.appendFileSync(path.join(folder, 'work/README.md'), 'sent\n');
      const { tree } = await folderPatch(folder, start, env);
      said.length = 0; await keeper.settle({ folder, start }, { have: tree, delivered: true });
      return folder;
    };
    const first = await job('first'), second = await job('second');
    assert.equal(fs.existsSync(first), false, 'nobody worked in it');
    const readme = path.join(second, 'work/README.md');
    fs.appendFileSync(readme, 'mine\n');
    const third = await job('third');
    assert.match(said.join('\n'), /The work is kept in .*second\n +Not sent: changed files: README\.md/);
    assert.match(fs.readFileSync(readme, 'utf8'), /sent\nmine\n$/);
    // An entry that an older Dalan wrote says nothing about the start.
    fs.writeFileSync(file, JSON.stringify({ folder: third }));
    const fourth = await job('fourth');
    assert.match(said.join('\n'), /third stays, because Dalan cannot tell whether you changed something in it/);
    assert.deepEqual([second, third, fourth].map(folder => fs.existsSync(folder)), [true, true, true]);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).folder, fourth);
  }
});

test('a folder that cannot be read only for now is read at a later start, and until then keeps no job waiting', async () => {
  const mine = scratchDir('wf-later-'), said = [], calls = [];
  let shut = false;
  const keeper = folderKeeper({ mine, env, report: line => said.push(line), confinedly: async (call, args) => {
    calls.push(call); if (!shut) throw unprotected('bubblewrap is not installed. To repair:\n  install it'); return folderCalls[call](...args, env); } });
  const make = async (name, change) => { const folder = path.join(mine, 'jobs', name), start = await prepareFolder(assignment, folder, env); if (change) fs.appendFileSync(path.join(folder, 'work/README.md'), 'K\n'); return { folder, start }; };
  const changed = await make('changed', true), same = await make('same', false), sent = await make('sent', true), gone = await make('gone', false);
  const { tree } = await folderPatch(sent.folder, sent.start, env);
  for (const record of [changed, same, gone]) await keeper.settle(record);
  await keeper.settle(sent, { have: tree, delivered: true });
  assert.match(said.join('\n'), /changed\n +Not sent: what Dalan cannot read in it \(.* To repair: install it\)\n +Delete the folder if you do not need it\.$/m);
  assert.match(said.join('\n'), /sent\n +The result was sent\. The folder stays because of what Dalan cannot read in it/);
  fs.rmSync(gone.folder, { recursive: true });
  const names = () => keeper.unread().map(({ record }) => path.basename(record.folder)).sort();
  assert.deepEqual(names(), ['changed', 'same', 'sent']);
  assert.equal(fs.existsSync(path.join(mine, 'folders/gone.json')), false);
  // Still without the protection: named again, and nothing else changes.
  for (const { record, fate } of keeper.unread()) await keeper.settle(record, fate);
  assert.deepEqual(names(), ['changed', 'same', 'sent']);
  shut = true; said.length = calls.length = 0;
  for (const { record, fate } of keeper.unread()) await keeper.settle(record, fate);
  assert.deepEqual([names(), fs.readdirSync(path.join(mine, 'jobs'))], [[], ['changed']], 'Dalan has all of the other two');
  assert.match(said.join('\n'), /Not sent: changed files: README\.md/);
  assert.doesNotMatch(said.join('\n'), /Delete the folder/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(mine, 'folders/changed.json'), 'utf8')), { shut_in: true });
  assert.ok(calls.includes('disarm'));
});

test('what repairs the protection is said on one line, with its commands', () => {
  const exists = file => file === '/usr/bin/bwrap', read = file => /apparmor/.test(file) ? '1' : 'ID=ubuntu\n';
  assert.match(unprotected(sandboxRefusal({ exists: () => false, read })).message, /To repair: .*bubblewrap$/);
  const refused = unprotected(sandboxRefusal({ exists, read, run: () => ({ status: 1, stderr: 'bwrap: setting up uid map: Permission denied' }) }));
  assert.match(refused.message, /Permission denied\).* run: printf .* \| sudo tee \S+ && sudo apparmor_parser -r \S+$/);
  assert.equal(refused.later, true);
  // An older bubblewrap refuses the test itself. What it said about the reading is then another line, and both are shown.
  const old = sandboxRefusal({ exists, read, run: () => ({ status: 1, stderr: 'bwrap: Unknown option --disable-userns' }) });
  assert.match(unprotected(old, "bwrap: Can't mount proc on /newroot/proc").message, /here \(bwrap: Can't mount proc on \/newroot\/proc\): .*Unknown option.* needs a newer bubblewrap/);
  assert.equal(unprotected(old, 'bwrap: Unknown option --disable-userns').message.match(/Unknown option/g).length, 1);
});

test('git starts no tidying in the background while a job\'s folder is made', async () => {
  const bin = scratchDir('wf-bin-'), trace = path.join(bin, 'trace'), real = execFileSync('/bin/sh', ['-c', 'command -v git'], { env, encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\nGIT_TRACE='${trace}'; export GIT_TRACE\nexec '${real}' "$@"\n`, { mode: 0o755 });
  const using = { ...env, PATH: `${bin}:${env.PATH}` }, folder = path.join(scratchDir('wf-tidy-'), 'job'), tidies = () => /run_command:.*(?:maintenance run|gc --auto)/.test(fs.readFileSync(trace, 'utf8'));
  const patch = ['--- a/README.md', '+++ b/README.md', '@@ -1 +1,2 @@', ' # Hello', '+K', ''].join('\n');
  await prepareFolder({ ...assignment, inputs: [{ ...assignment.inputs[0], input_patch: `diff --git a/README.md b/README.md\n${patch}` }] }, folder, using);
  assert.match(fs.readFileSync(trace, 'utf8'), /fetch/);
  assert.equal(tidies(), false);
  execFileSync('git', ['-C', path.join(folder, 'work'), '-c', 'user.name=t', '-c', 'user.email=t@localhost', 'commit', '-q', '--allow-empty', '-m', 'x'], { env: using });
  assert.equal(tidies(), true, 'the control');
});

test('whether a command was shut in is a fact of its folder: without a note that says otherwise it is read only inside', async () => {
  const mine = scratchDir('wf-note-'), calls = [], said = [];
  const keeper = folderKeeper({ mine, env, report: line => said.push(line), confinedly: async (call, args) => { calls.push([call, args[0]]); if (call === 'disarm') throw new Error('no'); return { kept: ['x'], ignored: '' }; } });
  const file = path.join(mine, 'folders', 'job.json'), folder = path.join(mine, 'jobs', 'job');
  await prepareFolder(assignment, folder, env);
  const record = { folder, start: { base: 'x', commits: [] } };
  for (const write of [() => {}, () => keeper.note(folder, true), () => fs.writeFileSync(file, 'broken'), () => fs.writeFileSync(file, 'null'),
    () => { fs.rmSync(file); fs.writeFileSync(path.join(mine, 'open.json'), '{"shut_in":false}'); fs.symlinkSync(path.join(mine, 'open.json'), file); }]) {
    write(); calls.length = said.length = 0;
    await keeper.settle(record);
    assert.deepEqual(calls, [['folderLeft', folder], ['disarm', folder]]);
    assert.match(said.join('\n'), /Do not use Git in .*could not rename them all/);
  }
  fs.rmSync(file); keeper.note(folder, false); calls.length = 0;
  await keeper.settle(record);
  assert.deepEqual(calls, [], 'the control: a note that says otherwise');
  const unknown = folderKeeper({ mine, env, report: () => {} }); fs.rmSync(file);
  assert.match((await unknown.inspect(record)).kept[0], /what Dalan cannot read in it \(Dalan does not know how it was made\)/);
});
