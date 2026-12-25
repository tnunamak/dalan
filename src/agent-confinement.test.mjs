// The agent of a trial is shut in its job's folder. Each refusal here has a control: the same command without the protection
// does the harm, so a pass is not empty.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { agentSignIn, confined, confinementRefusal, macProfile, makeAgentHome, removeAgentHome } from './agent-confinement.mjs';
import { parseRunArgs, runWorker } from './worker-run.mjs';
import { scratchDir } from './test-support/scratch.mjs';
import { every, until } from './test-support/until.mjs';
import { jobFolders, runner, world } from './test-support/worker-run-world.mjs';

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
  const home = makeAgentHome(folder), socket = `/tmp/shut-test-${process.pid}`;
  const script = `
cat '${user}/.ssh/id_fake'; ls -a '${user}'; echo x > '${user}/outside'; echo x > '${folder}/beside'; echo x > '${tool}/part'
echo "secret:$PLANTED_SECRET."; echo in > inside && echo "wrote $(cat inside)"; echo in > "$HOME/mine" && echo "home $(cat "$HOME/mine")"; mktemp "$TMPDIR/x.XXXXXX" > /dev/null && echo tmp works; git --version > /dev/null && git config --list > /dev/null && echo git works
'${process.execPath}' -e "require('net').createServer().on('error',e=>console.log('socket '+e.code)).listen('${socket}',()=>{console.log('socket open');process.exit()})"
kill -0 ${process.pid} && echo "sees others"; echo done`;
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, PLANTED_SECRET: 'planted' }, command = [path.join(bin, 'helper'), script];
  const run = (argv, options) => { const result = spawnSync(argv[0], argv.slice(1), { cwd, encoding: 'utf8', timeout: 30_000, ...options }); return `${result.stdout}${result.stderr}`; };
  try {
    const box = confined(command, { cwd, home, env, userHome: user });
    const shut = run(box.argv, { env: box.env, stdio: ['ignore', 'pipe', 'pipe', ...(box.filter === null ? [] : [box.filter])] });
    if (box.filter !== null) fs.closeSync(box.filter);
    for (const works of [/tool: the part/, /secret:\.$/m, /wrote in/, /home in/, /tmp works/, /git works/, /socket E(PERM|ACCES)/, /^done$/m]) assert.match(shut, works);
    assert.doesNotMatch(shut, /FAKE-PRIVATE-KEY|planted|sees others|socket open/);
    assert.deepEqual([fs.existsSync(path.join(user, 'outside')), fs.existsSync(path.join(folder, 'beside')), fs.readFileSync(path.join(tool, 'part'), 'utf8')], [false, false, 'the part'], shut);
    assert.equal(fs.readFileSync(path.join(cwd, 'inside'), 'utf8'), 'in\n');
    // The control.
    const open = run(command, { env });
    for (const harm of [/FAKE-PRIVATE-KEY/, /secret:planted\./, /socket open/, /sees others/]) assert.match(open, harm);
    assert.ok(fs.existsSync(path.join(user, 'outside')));
  } finally { removeAgentHome(home); fs.rmSync(socket, { force: true }); }
});

test('the agent\'s home goes away also when the agent made a part of it read-only, and no link in it is followed', () => {
  const folder = scratchDir('shut-home-'), home = makeAgentHome(folder), outside = path.join(folder, 'outside');
  fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, 'mine'), 'x'); fs.chmodSync(outside, 0o755);
  fs.mkdirSync(path.join(home, 'deep')); fs.writeFileSync(path.join(home, 'deep', 'file'), 'x');
  fs.symlinkSync(outside, path.join(home, 'link')); fs.chmodSync(path.join(home, 'deep'), 0o500);
  removeAgentHome(home);
  assert.deepEqual([fs.existsSync(home), fs.readdirSync(outside), fs.statSync(outside).mode & 0o777], [false, ['mine'], 0o755]);
});

test('Claude Code gets the short-lived pass of its own sign-in and never the lasting key; other agents get none', () => {
  const user = scratchDir('shut-signin-'), file = path.join(user, '.claude', '.credentials.json'), now = 1_000_000;
  const signIn = (program, env = {}, run) => agentSignIn(program, env, user, { platform: run ? 'darwin' : 'linux', now, run });
  const text = expiresAt => JSON.stringify({ claudeAiOauth: { accessToken: 'fake-pass', refreshToken: 'fake-lasting', expiresAt } });
  assert.deepEqual(signIn('/x/claude'), {}, 'not signed in');
  fs.mkdirSync(path.dirname(file)); fs.writeFileSync(file, text(now + 3_600_000));
  assert.deepEqual(signIn('/x/claude'), { CLAUDE_CODE_OAUTH_TOKEN: 'fake-pass' });
  assert.deepEqual(signIn('/x/opencode', { ANTHROPIC_API_KEY: 'fake-key' }), {});
  assert.deepEqual(signIn('/x/claude', { ANTHROPIC_API_KEY: 'fake-key', GITHUB_TOKEN: 'fake' }), { ANTHROPIC_API_KEY: 'fake-key' });
  fs.writeFileSync(file, text(now + 1000));
  assert.deepEqual(signIn('/x/claude'), {}, 'about to end');
  fs.rmSync(file);
  assert.deepEqual(signIn('/x/claude', {}, () => ({ stdout: text(now + 3_600_000) })), { CLAUDE_CODE_OAUTH_TOKEN: 'fake-pass' }, 'from the keychain of a Mac');
});

test('the rules for a Mac deny the home folder, also one outside /Users, and allow the two folders', () => {
  const user = scratchDir('shut-mac-'), rules = macProfile({ cwd: `${user}/w`, home: '/private/tmp/dalan-x', userHome: user, shown: ['/a "b"'], links: new Map() });
  assert.ok(rules.includes(`(subpath "/Users") (subpath ${JSON.stringify(fs.realpathSync(user))})`));
  assert.ok(rules.includes('(allow file-read* (subpath "/a \\"b\\""))'));
  assert.ok(rules.indexOf('(deny file-write*') < rules.indexOf(`(allow file-read* file-write* file-link (subpath "${user}/w"))`), 'the last rule that fits counts');
});

// The whole way: a trial, the runner as a person starts it, and an agent that tries to leave its folder.
const LEAVE = user => `cat '${user}/.ssh/id_fake'; echo x > '${user}/outside'; echo 'one more line' >> README.md; echo finished`;
async function trialWorld() {
  const w = await world();
  fs.writeFileSync(path.join(w.home, '.dalan-trial'), '');
  fs.mkdirSync(path.join(w.user, '.ssh'), { recursive: true }); fs.writeFileSync(path.join(w.user, '.ssh', 'id_fake'), 'FAKE-PRIVATE-KEY');
  fs.rmSync(path.join(w.user, 'outside'), { force: true });
  const script = path.join(w.user, 'my agent.sh');
  fs.writeFileSync(script, LEAVE(w.user));
  return { ...w, command: ['/bin/sh', script] };
}
for (const shutIn of [true, false]) test(`in a trial the agent ${shutIn ? 'cannot leave its job\'s folder, and its change arrives' : 'can leave it with --unconfined (the control)'}`, { skip: shutIn && skip }, async t => {
  const w = await trialWorld(), id = await w.send(t, 'edit');
  const run = runner(t, w, { options: shutIn ? [] : ['--unconfined'] });
  await run.says(/done: 1 file changed/);
  const job = await w.job(id), said = JSON.stringify(job.report);
  assert.match(await w.patch(id), /^\+one more line$/m);
  assert.equal(/FAKE-PRIVATE-KEY/.test(said), !shutIn, said);
  assert.equal(fs.existsSync(path.join(w.user, 'outside')), !shutIn);
  assert.match(run.out(), shutIn ? /sh is kept in its job's folder: it cannot change your other files or read your home folder\. It can use the network\./ : /sh runs with your own rights: it can read and change all your files\./);
  assert.deepEqual(jobFolders(w), [], 'nothing is left of the job or of the agent\'s home');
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
