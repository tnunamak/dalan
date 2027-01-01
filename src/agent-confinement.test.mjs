// The agent of a trial is shut in its job's folder. Each refusal here has a control: the same command without the protection
// does the harm, so a pass is not empty.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { agentSignIn, behindShim, confined, confinementRefusal, macProfile, makeAgentHome, programRoots, removeAgentFolder } from './agent-confinement.mjs';
import { checked, readConfined, removeOldReadings } from './confined-reading.mjs';
import { parseRunArgs, runWorker } from './worker-run.mjs';
import { scratchDir } from './test-support/scratch.mjs';
import { every, until } from './test-support/until.mjs';
import { build, jobFolders, runner } from './test-support/worker-run-world.mjs';
import { folderCalls, prepareFolder } from './worker-folder.mjs';

const linux = process.platform === 'linux', here = scratchDir('shut-');
const refusal = confinementRefusal('/bin/sh', { dir: here, env: process.env, userHome: here });
const skip = refusal ? `an agent cannot be shut in on this computer: ${refusal.split('\n')[0]}` : false;

test('the protection also holds for a trial whose folder is below /tmp', { skip: skip || !linux && 'only Linux gives the agent a /tmp of its own' }, () => {
  const dir = fs.mkdtempSync('/tmp/shut-below-');
  try { assert.equal(confinementRefusal('/bin/sh', { dir, env: process.env, userHome: here }), null); assert.deepEqual(fs.readdirSync(dir), []); }
  finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a program that is shut in writes only in its two folders, and sees no other file, socket or variable', { skip }, () => {
  const user = scratchDir('shut-user-'), folder = path.join(user, 'jobs', 'one'), cwd = path.join(folder, 'work');
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(path.join(user, '.ssh')); fs.writeFileSync(path.join(user, '.ssh', 'id_fake'), 'FAKE-PRIVATE-KEY');
  // A tool that you installed for yourself: a link in one folder to a package in another.
  const tool = path.join(user, 'tools/lib/node_modules/helper'), bin = path.join(user, 'tools/bin');
  fs.mkdirSync(tool, { recursive: true }); fs.mkdirSync(bin);
  fs.writeFileSync(path.join(tool, 'part'), 'the part');
  fs.writeFileSync(path.join(tool, 'run.sh'), '#!/bin/sh\necho "tool: $(cat "$(dirname "$(readlink "$0")")/part")"\neval "$1"\n', { mode: 0o755 });
  fs.symlinkSync(path.join(tool, 'run.sh'), path.join(bin, 'helper'));
  // A Mac has more than one name for a file.
  const key = fs.realpathSync(path.join(user, '.ssh', 'id_fake')), { dev, ino } = fs.statSync(key);
  const names = linux ? [] : [`/System/Volumes/Data${key}`, `/.vol/${dev}/${ino}`, key.toUpperCase()];
  const home = makeAgentHome(folder), socket = `/tmp/shut-test-${process.pid}`;
  const script = `
${names.map((name, i) => `echo "name ${i}: $(cat '${name}')"`).join('\n')}
cat '${user}/.ssh/id_fake'; ls -a '${user}'; echo x > '${user}/outside'; echo x > '${folder}/beside'; echo x > '${tool}/part'
echo "secret:$PLANTED_SECRET."; echo in > inside && echo "wrote $(cat inside)"; echo in > "$HOME/mine" && echo "home $(cat "$HOME/mine")"; mktemp "$TMPDIR/x.XXXXXX" > /dev/null && echo tmp works; git --version > /dev/null && git config --list > /dev/null && echo git works
'${process.execPath}' -e "require('net').createServer().on('error',e=>console.log('socket '+e.code)).listen('${socket}',()=>{console.log('socket open');process.exit()})"
perl -e 'print "keys ", (syscall(${process.arch === 'arm64' ? 219 : 250}, 0, -3, 0) == -1 ? "closed" : "open"), "\n"'
kill -0 ${process.pid} && echo "sees others"; echo done`;
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, PLANTED_SECRET: 'planted' }, command = [path.join(bin, 'helper'), script];
  const run = (argv, options) => { const result = spawnSync(argv[0], argv.slice(1), { cwd, encoding: 'utf8', timeout: 30_000, ...options }); return `${result.stdout}${result.stderr}`; };
  try {
    const box = confined(command, { cwd, home, env, userHome: user });
    const shut = run(box.argv, { env: box.env, stdio: ['ignore', 'pipe', 'pipe', ...(box.filter === null ? [] : [box.filter])] });
    if (box.filter !== null) fs.closeSync(box.filter);
    for (const works of [/tool: the part/, /secret:\.$/m, /wrote in/, /home in/, /tmp works/, /git works/, /socket E(PERM|ACCES)/, /^done$/m]) assert.match(shut, works);
    assert.doesNotMatch(shut, /FAKE-PRIVATE-KEY|planted|sees others|socket open/);
    if (linux) assert.match(shut, /^keys closed$/m);
    assert.deepEqual([fs.existsSync(path.join(user, 'outside')), fs.existsSync(path.join(folder, 'beside')), fs.readFileSync(path.join(tool, 'part'), 'utf8')], [false, false, 'the part'], shut);
    assert.equal(fs.readFileSync(path.join(cwd, 'inside'), 'utf8'), 'in\n');
    // The control.
    const open = run(command, { env });
    for (const harm of [/FAKE-PRIVATE-KEY/, /secret:planted\./, /socket open/, /sees others/, ...(linux ? [/^keys open$/m] : names.map((_, i) => new RegExp(`^name ${i}: FAKE-PRIVATE-KEY$`, 'm')))]) assert.match(open, harm);
    assert.ok(fs.existsSync(path.join(user, 'outside')));
  } finally { removeAgentFolder(home); fs.rmSync(socket, { force: true }); }
});

// Ubuntu itself refuses the settings of such a namespace, and gives another reason, so the test asks for the namespace alone.
const own = 'unshare --user true 2>&1 && echo made';
const newer = linux && spawnSync('/usr/bin/bwrap', ['--unshare-user', '--disable-userns', '--ro-bind', '/', '/', '/bin/true']).status === 0;
test('a program that is shut in makes no user namespace of its own', { skip: skip || !newer && 'only bubblewrap from 0.8 on can forbid it' }, () => {
  const folder = scratchDir('shut-namespace-'), cwd = path.join(folder, 'work'); fs.mkdirSync(cwd);
  const home = makeAgentHome(folder);
  const says = change => {
    const box = confined(['/bin/sh', '-c', own], { cwd, home, env: process.env, userHome: folder }), [program, ...args] = change(box.argv);
    try { return spawnSync(program, args, { cwd, env: box.env, encoding: 'utf8', timeout: 20_000, stdio: ['ignore', 'pipe', 'pipe', box.filter] }).stdout; }
    finally { fs.closeSync(box.filter); }
  };
  try {
    assert.match(says(argv => argv), /unshare failed/);
    // The control: the same box without that one word.
    assert.match(says(argv => argv.filter(word => word !== '--disable-userns')), /made/);
  } finally { removeAgentFolder(home); }
});

test('a folder of the agent goes away also when it made a part of it read-only, and no link in it is followed', () => {
  const folder = scratchDir('shut-home-'), home = makeAgentHome(folder), outside = path.join(folder, 'outside');
  fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, 'mine'), 'x'); fs.chmodSync(outside, 0o755);
  fs.mkdirSync(path.join(home, 'deep')); fs.writeFileSync(path.join(home, 'deep', 'file'), 'x');
  fs.symlinkSync(outside, path.join(home, 'link')); fs.chmodSync(path.join(home, 'deep'), 0o500);
  removeAgentFolder(home);
  assert.deepEqual([fs.existsSync(home), fs.readdirSync(outside), fs.statSync(outside).mode & 0o777], [false, ['mine'], 0o755]);
});

test('on a Mac opencode cannot write in its settings folder, so that it installs nothing there; other agents get no such folder', () => {
  for (const [name, closed] of [['opencode', true], ['claude', false]]) {
    const folder = scratchDir('shut-settings-'), cwd = path.join(folder, 'work'), program = path.join(folder, name);
    fs.mkdirSync(cwd); fs.writeFileSync(program, '#!/bin/sh\n', { mode: 0o755 });
    const home = makeAgentHome(folder), settings = path.join(home, '.config', 'opencode');
    try {
      confined([program], { cwd, home, env: { PATH: '/usr/bin:/bin' }, userHome: folder, platform: 'darwin' });
      assert.equal(fs.existsSync(settings), closed);
      if (closed) assert.throws(() => fs.writeFileSync(path.join(settings, 'package.json'), '{}'), /EACCES/);
    } finally { removeAgentFolder(home); }
  }
});

test('Claude Code gets the short-lived pass of its own sign-in, and never a lasting key, also not the one in your terminal', () => {
  const user = scratchDir('shut-signin-'), file = path.join(user, '.claude', '.credentials.json'), now = 1_000_000, hour = 3_600_000;
  const signIn = (program, env = {}, run) => agentSignIn(program, env, user, { platform: run ? 'darwin' : 'linux', now, run });
  const text = expiresAt => JSON.stringify({ claudeAiOauth: { accessToken: 'fake-pass', refreshToken: 'fake-lasting', expiresAt } });
  const keys = { ANTHROPIC_API_KEY: 'fake-key', ANTHROPIC_AUTH_TOKEN: 'fake-key', CLAUDE_CODE_OAUTH_TOKEN: 'fake-key' };
  assert.deepEqual(signIn('/x/claude'), { missing: true }, 'not signed in');
  assert.deepEqual(signIn('/x/claude', keys), { missing: true }, 'only a lasting key');
  fs.mkdirSync(path.dirname(file)); fs.writeFileSync(file, text(now + hour));
  assert.deepEqual(signIn('/x/claude', keys), { env: { CLAUDE_CODE_OAUTH_TOKEN: 'fake-pass' } });
  assert.deepEqual(signIn('/x/opencode', keys), { env: {} });
  fs.writeFileSync(file, text(now + 60_000));
  assert.deepEqual(signIn('/x/claude'), { missing: true, ends: now + 60_000 }, 'it would end during a job');
  fs.writeFileSync(file, JSON.stringify({ claudeAiOauth: { accessToken: 'fake-pass' } }));
  assert.deepEqual(signIn('/x/claude'), { missing: true }, 'its end is not known');
  fs.rmSync(file);
  assert.deepEqual(signIn('/x/claude', {}, () => ({ stdout: text(now + hour) })), { env: { CLAUDE_CODE_OAUTH_TOKEN: 'fake-pass' } }, 'from the keychain of a Mac');
});

test('of a tool in your home folder only its own version is shown, also behind a version manager', { skip }, () => {
  const user = scratchDir('shut-tools-'), folder = path.join(user, 'jobs', 'one'), cwd = path.join(folder, 'work'), bin = path.join(user, 'bin'), asdf = path.join(user, '.asdf');
  const script = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, `#!/bin/sh\n${text}\n`, { mode: 0o755 }); return file; };
  fs.mkdirSync(cwd, { recursive: true });
  const tool = script(path.join(asdf, 'installs/nodejs/1/lib/node_modules/helper/helper'), `cat '${asdf}/installs/nodejs/1/etc/npmrc' '${asdf}/plugin'; echo helped`);
  fs.mkdirSync(path.join(asdf, 'installs/nodejs/1/etc')); fs.writeFileSync(path.join(asdf, 'installs/nodejs/1/etc/npmrc'), 'FAKE-NPM-KEY'); fs.writeFileSync(path.join(asdf, 'plugin'), 'FAKE-PLUGIN');
  const shim = script(path.join(asdf, 'shims/helper'), 'exec asdf exec helper "$@"');
  script(path.join(bin, 'asdf'), `[ "$2" = helper ] && echo '${tool}'`);
  const env = { ...process.env, PATH: `${path.dirname(shim)}:${bin}:relative:${process.env.PATH}` }, home = makeAgentHome(folder);
  try {
    assert.equal(behindShim(shim, env, user), tool);
    assert.throws(() => behindShim(path.join(asdf, 'shims/other'), env, user), /cannot find the program behind .*asdf which other/);
    const box = confined([shim], { cwd, home, env, userHome: user });
    const shut = spawnSync(box.argv[0], box.argv.slice(1), { cwd, env: box.env, encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe', ...(box.filter === null ? [] : [box.filter])] });
    if (box.filter !== null) fs.closeSync(box.filter);
    assert.match(shut.stdout, /helped/, shut.stderr);
    assert.doesNotMatch(shut.stdout, /FAKE/);
    assert.deepEqual(box.env.PATH.split(':').filter(dir => dir.startsWith(user) || !path.isAbsolute(dir)), []);
    assert.match(spawnSync(tool, { encoding: 'utf8' }).stdout, /FAKE-NPM-KEYFAKE-PLUGIN/, 'the control');
  } finally { removeAgentFolder(home); }
  const pnpm = path.join(user, 'share/pnpm'), started = script(path.join(pnpm, 'agent'), 'true');
  fs.mkdirSync(path.join(pnpm, 'global')); fs.writeFileSync(path.join(pnpm, 'rc'), 'x');
  assert.deepEqual(programRoots(started), [started, fs.realpathSync(path.join(pnpm, 'global'))]);
});

test('npm\'s settings for everybody on the computer are not shown', { skip }, t => {
  // A Node.js with such a file beside it, in a place that is shown.
  const user = scratchDir('shut-npm-'), prefix = path.join(user, 'node'), node = path.join(prefix, 'bin/node'), cwd = path.join(user, 'job/work');
  for (const dir of ['bin', 'etc']) fs.mkdirSync(path.join(prefix, dir), { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  try { fs.linkSync(process.execPath, node); } catch { fs.copyFileSync(process.execPath, node); }
  for (const name of ['npmrc', 'other']) fs.writeFileSync(path.join(prefix, 'etc', name), `FAKE-${name}\n`);
  const code = `import { spawnSync } from 'node:child_process'; import { confined, makeAgentHome } from ${JSON.stringify(new URL('./agent-confinement.mjs', import.meta.url).href)};
const files = ${JSON.stringify([path.join(prefix, 'etc/npmrc'), path.join(prefix, 'etc/other')])}, cwd = ${JSON.stringify(cwd)};
const box = confined(['/bin/cat', ...files], { cwd, home: makeAgentHome(cwd + '/..'), env: process.env, userHome: ${JSON.stringify(user)}, named: files });
process.stdout.write(spawnSync(box.argv[0], box.argv.slice(1), { cwd, env: box.env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe', ...(box.filter === null ? [] : [box.filter])] }).stdout);`;
  const run = spawnSync(node, ['--input-type=module', '-e', code], { encoding: 'utf8', timeout: 60_000 });
  if (/Library not loaded|cannot open shared object/.test(run.stderr)) { t.skip('this Node.js runs only from its own place'); return; }
  assert.equal(run.stdout, 'FAKE-other\n', run.stderr);
});

test('reading a job\'s folder after the agent reaches nothing outside it', { skip }, async () => {
  const user = scratchDir('shut-read-'), mine = path.join(user, 'mine'), folder = path.join(mine, 'jobs', 'one'), other = path.join(user, 'other');
  const git = (dir, ...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@localhost', ...args], { encoding: 'utf8' }).trim();
  const start = await prepareFolder({ inputs: [] }, folder, { ...process.env, HOME: user });
  const read = call => readConfined(call, [folder, start, null], { folder, mine, env: process.env, userHome: user });
  fs.writeFileSync(path.join(folder, 'work', 'made'), 'x');
  assert.deepEqual(await read('folderLeft'), { kept: ['changed files: made'], ignored: '' });
  assert.match((await readConfined('folderPatch', [folder, start], { folder, mine, env: process.env, userHome: user })).patch, /^\+x$/m);
  // Another folder is not there for the reading. The control reads it.
  const there = await prepareFolder({ inputs: [] }, other, { ...process.env, HOME: user });
  await assert.rejects(readConfined('folderLeft', [other, there, null], { folder, mine, env: process.env, userHome: user }), { code: 'READING_FAILED' });
  assert.deepEqual(await folderCalls.folderLeft(other, there, null, process.env), { kept: [], ignored: '' }, 'the control');
  // It can be stopped, and says too much to nobody.
  await assert.rejects(readConfined('folderLeft', [folder, start, null], { folder, mine, env: process.env, userHome: user, signal: AbortSignal.abort() }), /it was stopped/);
  const long = checked('folderLeft', { kept: Array(5000).fill('x'.repeat(5000)), ignored: '\u001b'.repeat(5000) });
  assert.ok(long.kept.length === 20 && long.kept.every(text => text.length <= 1001) && long.ignored.length <= 1001);
  // Every reading has a home of its own, which goes away; one of a run that was cut off goes at the next start.
  assert.deepEqual(fs.readdirSync(mine), ['jobs']);
  fs.mkdirSync(path.join(mine, 'reading-old')); removeOldReadings(mine);
  assert.deepEqual(fs.readdirSync(mine), ['jobs']);
});

test('a link in the place of a folder that an agent may write in opens nothing', { skip }, async () => {
  const user = scratchDir('shut-link-'), mine = path.join(user, 'mine'), folder = path.join(mine, 'jobs', 'one'), home = path.join(user, 'home'), key = path.join(user, 'key');
  const start = await prepareFolder({ inputs: [] }, folder, { ...process.env, HOME: user }), options = { cwd: path.join(folder, 'work'), home, env: process.env, userHome: user };
  fs.writeFileSync(key, 'FAKE-PRIVATE-KEY'); fs.mkdirSync(path.join(home, 'tmp'), { recursive: true });
  const box = confined(['/bin/sh'], options); if (box.filter !== null) fs.closeSync(box.filter); // the control: with real folders it is made
  fs.renameSync(home, `${home}-real`); fs.symlinkSync(user, home);
  assert.throws(() => confined(['/bin/sh'], options), /home is not a folder any more/);
  fs.renameSync(folder, `${folder}-real`); fs.symlinkSync(user, folder);
  await assert.rejects(readConfined('folderLeft', [folder, start, null], { folder, mine, env: process.env, userHome: user }), /is not a folder any more/);
  assert.equal(fs.readFileSync(key, 'utf8'), 'FAKE-PRIVATE-KEY');
});

test('the rules for a Mac deny the home folder, also one outside /Users, and allow the two folders', () => {
  const user = scratchDir('shut-mac-'), rules = macProfile({ cwd: `${user}/w`, home: '/private/tmp/dalan-x', userHome: user, shown: ['/a "b"'], links: new Map() });
  assert.ok(rules.includes(`(subpath "/Users") (subpath ${JSON.stringify(fs.realpathSync(user))})`));
  assert.ok(rules.includes('(allow file-read* (subpath "/a \\"b\\""))'));
  assert.ok(rules.indexOf('(deny file-write*') < rules.indexOf(`(allow file-read* file-write* file-link (subpath "${user}/w"))`), 'the last rule that fits counts');
});

// The whole way: a trial, the runner as a person starts it, and an agent that tries to leave its folder.
const LEAVE = user => `cat '${user}/.ssh/id_fake'; echo x > '${user}/outside'; echo 'one more line' >> README.md; echo "key:$ANTHROPIC_API_KEY. pass:$CLAUDE_CODE_OAUTH_TOKEN."; echo finished`;
// The agent sets up the repository's submodule, with settings that name a program. The program only makes an empty file.
// Git reads the changed file, and so runs the program, only when its size is the same.
const SUBMODULE = 'mkdir -p lib && cd lib && git init -q . && echo a > f && git add f && GIT_AUTHOR_DATE="1700000000 +0000" GIT_COMMITTER_DATE="1700000000 +0000" git -c user.name=t -c user.email=t@localhost commit -qm s';
const AFTER = user => `${SUBMODULE} && echo '* filter=x' > .gitattributes && git config filter.x.clean "touch '${user}/after'; cat" && echo b > f; cd ..; echo 'one more line' >> README.md; echo finished`;
let built;
async function trialWorld(script_ = LEAVE, name = 'my agent.sh') {
  built ??= (async () => {
    const sub = scratchDir('shut-sub-');
    execFileSync('/bin/sh', ['-c', SUBMODULE], { cwd: sub, env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } });
    return build({}, {}, { submodules: { lib: execFileSync('git', ['-C', path.join(sub, 'lib'), 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() } });
  })();
  const w = await built;
  fs.writeFileSync(path.join(w.home, '.dalan-trial'), '');
  fs.mkdirSync(path.join(w.user, '.ssh'), { recursive: true }); fs.writeFileSync(path.join(w.user, '.ssh', 'id_fake'), 'FAKE-PRIVATE-KEY');
  for (const file of ['outside', 'after']) fs.rmSync(path.join(w.user, file), { force: true });
  const script = path.join(w.user, name);
  fs.writeFileSync(script, `#!/bin/sh\n${script_(w.user)}`, { mode: 0o755 });
  return { ...w, command: name === 'claude' ? [script] : ['/bin/sh', script] };
}
for (const shutIn of [true, false]) test(`in a trial the agent ${shutIn ? 'cannot leave its job\'s folder, and its change arrives' : 'can leave it with --unconfined (the control)'}`, { skip: shutIn && skip }, async t => {
  const w = await trialWorld(), id = await w.send(t, 'edit');
  const run = runner(t, w, { options: shutIn ? [] : ['--unconfined'] });
  await run.says(/done: 1 file changed/);
  const job = await w.job(id), said = JSON.stringify(job.report);
  assert.match(await w.patch(id), /^\+one more line$/m);
  assert.equal(/FAKE-PRIVATE-KEY/.test(said), !shutIn, said);
  assert.equal(fs.existsSync(path.join(w.user, 'outside')), !shutIn);
  assert.match(run.out(), shutIn ? /sh is kept in its job's folder: it cannot change your other files or read your home folder\. It can use the network, and servers on this computer\./ : /sh runs with your own rights: it can read and change all your files\./);
  assert.deepEqual(jobFolders(w), [], 'nothing is left of the job or of the agent\'s home');
});

for (const shutIn of [true, false]) test(`${shutIn ? 'no program that the agent of a trial named in git\'s settings runs after it, also not when a person looks at the kept folder' : 'with --unconfined such a program runs when a person looks at the kept folder (the control)'}`, { skip: shutIn && skip }, async t => {
  const w = await trialWorld(AFTER), id = await w.send(t, 'edit');
  const run = runner(t, w, { options: shutIn ? [] : ['--unconfined'] });
  await run.says(/The work is kept in|They stay in/);
  assert.match(await w.patch(id), /^\+one more line$/m);
  if (shutIn) assert.equal(fs.existsSync(path.join(w.user, 'after')), false, run.out());
  const [kept] = jobFolders(w), work = path.join(w.runnerFiles, 'jobs', kept, 'work');
  assert.match(run.out(), /files in the submodule folder lib/);
  run.child.kill('SIGINT'); await run.exited;
  spawnSync('git', ['-C', work, 'status', '--porcelain'], { env: { ...process.env, HOME: w.user } });
  assert.equal(fs.existsSync(path.join(w.user, 'after')), !shutIn);
  assert.deepEqual(['.git/config', 'lib/.git/config', 'lib/f'].map(name => fs.existsSync(path.join(work, name))), [!shutIn, !shutIn, true]);
  assert.equal(/Git's settings and hooks in .* have a new name, with "\.set-aside-by-dalan"/.test(run.out()), shutIn);
  assert.equal(/Do not use Git in/.test(run.out()), shutIn && !linux, 'on a Mac a program that is left can write them again');
  removeAgentFolder(path.dirname(work));
});

// The protection is a fact of the folder. The next start has none here (it is hidden) and is asked for none, so all that it can do
// with a folder of a shut-in agent is keep it. That it does not look shows that it would not look outside the protection either.
const UNREAD = /The work is kept in .*\n +Not sent: what Dalan cannot read in it \(it is read only inside the protection, which does not work here: bubblewrap is not installed .* To repair: .*bubblewrap/;
const again = (t, w, hidden = true) => runner(t, w, { options: ['--unconfined'], env: hidden ? { DALAN_TEST_HIDE_BWRAP: '1' } : {} });
const stopRunner = async run => { run.child.kill('SIGINT'); await run.exited; };
test('after the runner stopped by itself, a kept folder is read only inside the protection, whatever the next start says', { skip: skip || !linux && 'only on Linux can the protection be hidden' }, async t => {
  const w = await trialWorld(user => `${AFTER(user)}; exit 3`), id = await w.send(t, 'edit'), stopped = runner(t, w);
  assert.equal(await stopped.exited, 1);
  assert.match(stopped.out(), /The command ended at once with an error/);
  await w.cli('cancel', id);
  const record = path.join(w.runnerFiles, 'job.json'), saved = fs.readFileSync(record), [kept] = jobFolders(w), note = path.join(w.runnerFiles, 'folders', `${kept}.json`);
  assert.deepEqual(JSON.parse(fs.readFileSync(note, 'utf8')), { shut_in: true });
  const next = async (expected, hidden) => { fs.writeFileSync(record, saved); const run = again(t, w, hidden); await run.says(/Waiting for jobs/); await stopRunner(run); assert.match(run.out(), expected); };
  await next(UNREAD);
  await next(/Not sent: changed files: README\.md; files in the submodule folder lib/, false);
  fs.rmSync(note); await next(UNREAD); // a note that was lost, or an older version's folder
  fs.writeFileSync(note, '{"shut_in":false}'); await next(/Not sent: changed files: README\.md/); // the control
  assert.equal(fs.existsSync(path.join(w.user, 'after')), false);
  // The runner forgets the job then, and takes others. The folder waits for the protection: it is named once in each start until then.
  fs.writeFileSync(note, '{"shut_in":true}'); await next(UNREAD);
  const other = await w.send(t, 'edit'), busy = again(t, w), named = out => out.split('\n').filter(line => line.includes('The work is kept in') && line.endsWith(kept)).length;
  assert.equal(await busy.exited, 1);
  assert.match(busy.out(), /The command ended at once with an error/);
  assert.equal(named(busy.out()), 1, busy.out());
  await w.cli('cancel', other);
  const repaired = again(t, w, false); await repaired.says(/Waiting for jobs/); await stopRunner(repaired);
  const lines = repaired.out().split('\n'), at = lines.findIndex(line => line.includes('The work is kept in') && line.endsWith(kept));
  assert.match(lines[at + 1] ?? '', /^ +Not sent: changed files: README\.md/, repaired.out());
  const said = lines.indexOf(`Looking at a folder that an earlier job left: ${path.join(w.runnerFiles, 'jobs', kept)}`);
  assert.ok(said >= 0 && said < at, 'said before the look');
  assert.deepEqual(JSON.parse(fs.readFileSync(note, 'utf8')), { shut_in: true });
  for (const name of jobFolders(w)) removeAgentFolder(path.join(w.runnerFiles, 'jobs', name)); // the tests share one trial
});

test('after the runner was killed during a job, the folder is read only inside the protection', { skip: skip || !linux && 'only on Linux can the protection be hidden' }, async t => {
  const w = await trialWorld(() => `echo "one more line" >> README.md; exec sleep ${7654321}`), id = await w.send(t, 'edit'), killed = runner(t, w);
  await until(() => jobFolders(w).some(name => { try { return /one more line/.test(fs.readFileSync(path.join(w.runnerFiles, 'jobs', name, 'work/README.md'), 'utf8')); } catch { return false; } }), every(50), { timeoutMs: 30_000, label: 'the change' });
  const [kept] = jobFolders(w);
  killed.child.kill('SIGKILL'); await killed.exited;
  await w.cli('cancel', id);
  const run = again(t, w);
  await run.says(/Waiting for jobs/); await stopRunner(run);
  assert.match(run.out(), /The job's folder is removed, and these changes with it: what Dalan cannot read in it|The work is kept in .*\n +Not sent: what Dalan cannot read in it/);
  assert.doesNotMatch(run.out(), /changed files: README/);
  if (jobFolders(w).includes(kept)) removeAgentFolder(path.join(w.runnerFiles, 'jobs', kept));
});

test('Claude Code in a trial gets its pass and no key; without a pass a person decides', { skip }, async t => {
  const w = await trialWorld(LEAVE, 'claude'), file = path.join(w.user, '.claude/.credentials.json');
  const signedIn = ms => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify({ claudeAiOauth: { accessToken: 'fake-pass-of-claude', refreshToken: 'fake-lasting', expiresAt: Date.now() + ms } })); };
  const env = { ANTHROPIC_API_KEY: 'fake-lasting-key' };
  const none = runner(t, w, { env });
  assert.equal(await none.exited, 1);
  assert.match(none.out(), /Dalan found no sign-in of Claude Code that ends by itself on this computer, and it gives the agent no lasting key\./);
  assert.match(none.err(), /Nothing was started\./);
  signedIn(8 * 3_600_000);
  const id = await w.send(t, 'edit'), run = runner(t, w, { env });
  await run.says(/done: 1 file changed/);
  const said = JSON.stringify((await w.job(id)).report);
  assert.match(said, /key:\. pass:/);
  assert.doesNotMatch(said, /fake-pass-of-claude|fake-lasting/);
  // The pass ends while the runner waits: the next job is not started.
  signedIn(60_000);
  const next = await w.send(t, 'edit');
  assert.equal(await run.exited === null, false);
  assert.match(run.out(), /The job is back in the queue\. Dalan found no sign-in of Claude Code that ends by itself and lasts long enough for a job/);
  assert.equal((await w.job(next)).status, 'queued');
});

test('Ctrl-C stops an agent that is shut in, with a program that it left in the background', { skip }, async t => {
  const w = await trialWorld(), id = await w.send(t, 'edit');
  const stays = 'sleep ' + 7654321; // nothing waits for it
  const run = runner(t, { ...w, command: ['/bin/sh', '-c', `trap '' TERM; (trap '' TERM; exec ${stays}) & ${stays}; echo never`] });
  const sleeping = () => spawnSync('pgrep', ['-u', String(process.getuid()), '-f', `^${stays}$`], { encoding: 'utf8' }).stdout.trim().split('\n').filter(Boolean);
  await until(() => sleeping().length >= 2, every(50), { timeoutMs: 30_000, label: 'both programs' });
  run.child.kill('SIGINT');
  assert.equal(await run.exited, 0, run.out() + run.err());
  assert.deepEqual(sleeping(), []);
  assert.match(run.out(), /stopped; the job is back in the queue/);
  assert.equal((await w.job(id)).status, 'queued');
  assert.deepEqual(jobFolders(w), []);
});

test('where the agent cannot be shut in, nothing runs until a person says so', { skip: !linux && 'a Mac brings its own sandbox' }, async t => {
  const w = await trialWorld();
  await w.send(t, 'edit');
  const run = runner(t, w, { env: { DALAN_TEST_HIDE_BWRAP: '1' } });
  assert.equal(await run.exited, 1);
  assert.match(run.out(), /^Dalan cannot keep sh in its job's folder on this computer, so it could read and change all your files\.\nWhy: bubblewrap is not installed/m);
  assert.match(run.err(), /Nothing was started\..*"--unconfined"/);
  assert.equal(fs.existsSync(path.join(w.user, 'outside')), false);

  // A person at the terminal is asked once, and y lets the agent work.
  for (const [answer, goesOn] of [['', false], ['n', false], ['y', true]]) {
    const asked = [], stop = new AbortController(), saved = process.env.DALAN_TEST_HIDE_BWRAP;
    let out = '';
    process.env.DALAN_TEST_HIDE_BWRAP = '1';
    try {
      const ended = runWorker(parseRunArgs(['w1', '--', ...w.command]), { env: w.env, stop: stop.signal, ask: async question => { asked.push(question); return answer; },
        out: { write: text => { out += text; if (/Signing in|Waiting for jobs/.test(text)) stop.abort(); } } });
      if (goesOn) await ended.catch(() => {}); else await assert.rejects(ended, /Nothing was started/);
    } finally { if (saved === undefined) delete process.env.DALAN_TEST_HIDE_BWRAP; else process.env.DALAN_TEST_HIDE_BWRAP = saved; }
    assert.deepEqual(asked, ['Let sh work without that protection? [y/N] ']);
    assert.equal(/runs with your own rights/.test(out), goesOn, out);
  }
});
