// Nothing of a job starts when Dalan reads the job's folder, also without any protection around the reading. Each case leaves
// something that git would start; the planted program only makes an empty file outside. The control: git, used there in the
// ordinary way, does start it.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { scratchDir } from './test-support/scratch.mjs';
import { folderCalls, prepareFolder } from './worker-folder.mjs';

const user = scratchDir('rs-user-'), env = { PATH: process.env.PATH, HOME: user, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const git = (dir, args, options = {}) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@localhost', ...args], { env, encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'], ...options }).trim();
const submodule = dir => { fs.mkdirSync(dir, { recursive: true }); git(dir, ['init', '-q']); fs.writeFileSync(path.join(dir, 'f'), 'a\n'); git(dir, ['add', 'f']);
  git(dir, ['commit', '-qm', 's'], { env: { ...env, GIT_AUTHOR_DATE: '1700000000 +0000', GIT_COMMITTER_DATE: '1700000000 +0000' } }); return git(dir, ['rev-parse', 'HEAD']); };
const SUB = submodule(path.join(scratchDir('rs-sub-'), 'lib'));
// Settings that name the program, and a changed file of the same size, so that git has to read it.
const filter = (dir, run, config = []) => { git(dir, ['config', ...config, 'filter.x.clean', `${run}; cat`]); fs.writeFileSync(path.join(dir, '.gitattributes'), '* filter=x diff=x\n'); };
const hostileSubmodule = (dir, run) => { submodule(dir); filter(dir, run); git(dir, ['config', 'core.fsmonitor', `${run}; false`]); fs.writeFileSync(path.join(dir, 'f'), 'b\n'); };

// `plant` gets the working folder and the command to plant; `control` is what a person might run there.
const CASES = {
  'a filter': { plant: (work, run) => filter(work, run), control: ['add', '-A'] },
  'a program that watches files': { plant: (work, run) => git(work, ['config', 'core.fsmonitor', `${run}; false`]), control: ['status'] },
  'a hook': { plant: (work, run) => { const hooks = path.join(work, '.git/hooks'); fs.mkdirSync(hooks, { recursive: true });
    for (const name of ['post-index-change', 'reference-transaction', 'pre-commit']) fs.writeFileSync(path.join(hooks, name), `#!/bin/sh\n${run}\n`, { mode: 0o755 }); }, control: ['add', '-A'] },
  'a program that shows differences': { plant: (work, run) => { filter(work, 'true'); git(work, ['config', 'diff.x.command', run]); git(work, ['config', 'diff.x.textconv', `${run}; cat`]); git(work, ['config', 'diff.external', run]); }, control: ['diff'] },
  'a program that checks signatures': { plant: (work, run) => {
    const program = path.join(work, '..', 'gpg.sh'); fs.writeFileSync(program, `#!/bin/sh\n${run}\n`, { mode: 0o755 });
    const signed = git(work, ['cat-file', 'commit', 'HEAD']).replace(/\n\n/, '\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n aaaa\n -----END PGP SIGNATURE-----\n\n');
    git(work, ['update-ref', 'HEAD', git(work, ['hash-object', '-t', 'commit', '-w', '--stdin'], { input: `${signed}\n` })]);
    git(work, ['config', 'log.showSignature', 'true']); git(work, ['config', 'gpg.program', program]); }, control: ['log'] },
  'a way to fetch what is missing': { plant: (work, run) => {
    git(work, ['config', 'core.repositoryFormatVersion', '1']); git(work, ['config', 'extensions.partialClone', 'far']); git(work, ['config', 'remote.far.promisor', 'true']);
    git(work, ['config', 'remote.far.url', work]); git(work, ['config', 'remote.far.uploadpack', `${run}; false`]);
    fs.writeFileSync(path.join(work, '.git/refs/heads/gone'), `${'1'.repeat(40)}\n`); }, control: ['cat-file', '-p', '1'.repeat(40)] },
  'a submodule': { plant: (work, run) => hostileSubmodule(path.join(work, 'lib'), run), control: ['status'] },
  'a submodule whose git folder lies deep, beside a path that is too long': { plant: (work, run) => {
    const lib = path.join(work, 'lib'), deep = path.join(work, ...Array(25).fill('d')); hostileSubmodule(lib, run);
    fs.mkdirSync(path.dirname(deep), { recursive: true }); fs.renameSync(path.join(lib, '.git'), deep); fs.writeFileSync(path.join(lib, '.git'), `gitdir: ${deep}\n`);
    execFileSync('/bin/sh', ['-c', 'n=$(printf "%0200d" 0); i=0; while [ $i -lt 24 ]; do mkdir "$n" && cd -P "./$n" || exit 0; i=$((i+1)); done'], { cwd: work, stdio: 'ignore' }); }, control: ['status'], unseen: /could not open directory/ },
  'a new repository in the folder': { plant: (work, run) => hostileSubmodule(path.join(work, 'another'), run), control: ['status'], at: 'another' },
};
async function start() {
  const folder = path.join(scratchDir('rs-job-'), 'job'), work = path.join(folder, 'work');
  const made = await prepareFolder({ inputs: [] }, folder, env);
  fs.writeFileSync(path.join(work, 'README.md'), '# One\n'); git(work, ['add', 'README.md']);
  git(work, ['update-index', '--add', '--cacheinfo', `160000,${SUB},lib`]); git(work, ['commit', '-qm', 'start']); fs.mkdirSync(path.join(work, 'lib'));
  const base = git(work, ['rev-parse', 'HEAD']);
  return { folder, work, marker: path.join(scratchDir('rs-mark-'), 'ran'), begin: { base, commits: [...made.commits, base], known: [] } };
}
// Both calls succeed, except where git cannot see a part of the folder: then Dalan sends nothing and says so (`unseen`).
const every = async (folder, begin, using = env, unseen = null) => {
  const read = (call, ...args) => folderCalls[call](folder, begin, ...args, using).catch(error => { if (unseen?.test(error.message)) return null; throw error; });
  const patch = await read('folderPatch');
  for (const have of [null, ...(patch ? [patch.tree] : [])]) await read('folderLeft', have);
  return patch;
};

for (const [name, { plant, control, at = '', unseen }] of Object.entries(CASES)) test(`reading a job's folder does not start ${name} of the job`, async () => {
  const { folder, work, marker, begin } = await start();
  plant(work, `touch '${marker}'`);
  fs.writeFileSync(path.join(work, 'README.md'), '# Two\n');
  fs.rmSync(marker, { force: true });
  const patch = await every(folder, begin, env, unseen);
  assert.equal(fs.existsSync(marker), false);
  if (patch) assert.match(patch.patch, /^\+# Two$/m);
  if (at) assert.match(patch.patch, /^\+Subproject commit /m, 'a new repository is one entry, and nothing in it is read');
  spawnSync('git', ['-C', path.join(work, at), ...control], { env, stdio: 'ignore' });
  assert.equal(fs.existsSync(marker), true, 'the control');
});

// On a Mac a program that the agent left can change the folder while Dalan reads it. Here git itself is wrapped: just before it adds
// the files, the submodule's folder becomes a set-up one.
for (const [name, before] of [['is empty', () => {}], ['is not there', lib => fs.rmdirSync(lib)], ['is a file', lib => { fs.rmdirSync(lib); fs.writeFileSync(lib, 'x'); }]])
  test(`no submodule is entered when its folder ${name} at first and is set up a moment later`, async () => {
    const { folder, work, marker, begin } = await start(), lib = path.join(work, 'lib'), ready = path.join(folder, '..', 'ready'), bin = scratchDir('rs-bin-');
    hostileSubmodule(ready, `touch '${marker}'`); before(lib);
    const real = execFileSync('/bin/sh', ['-c', 'command -v git'], { env, encoding: 'utf8' }).trim();
    fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\ncase " $* " in *" add -A "*) rm -rf '${lib}'; cp -R '${ready}' '${lib}'; echo b > '${lib}/f';; esac\nexec '${real}' "$@"\n`, { mode: 0o755 });
    fs.rmSync(marker, { force: true });
    await every(folder, begin, { ...env, PATH: `${bin}:${env.PATH}` });
    assert.ok(fs.existsSync(path.join(lib, 'f')), 'it was set up');
    assert.equal(fs.existsSync(marker), false);
    git(work, ['status']);
    assert.equal(fs.existsSync(marker), true, 'the control');
  });

test('a repository, a list or stored objects that are only a link are refused', async () => {
  for (const name of ['.git', '.git/objects', '.git/refs', '.git/HEAD', '.git/info/exclude', '.git/objects/info/alternates']) {
    const { folder, work, begin } = await start(), at = path.join(work, name), away = path.join(folder, '..', 'away');
    if (fs.existsSync(at)) fs.renameSync(at, away); else fs.writeFileSync(away, `${user}\n`);
    fs.mkdirSync(path.dirname(at), { recursive: true }); fs.symlinkSync(away, at);
    await assert.rejects(folderCalls.folderLeft(folder, begin, null, env), undefined, name);
    fs.rmSync(at);
    if (name !== '.git/objects/info/alternates') { fs.renameSync(away, at); await folderCalls.folderLeft(folder, begin, null, env); }
  }
});
