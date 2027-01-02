// A job's folder for `dalan worker run`: how it is made, what is sent back from it, and what in it Dalan does not have.
import { execFile } from 'node:child_process';
import { isUtf8 } from 'node:buffer';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { removeAgentFolder } from './agent-confinement.mjs';
import { writeAtomic } from './as-files.mjs';
import { SKIP_FOLDERS, binaryAttribute, gitEnv, neverAsk, skipInput, submoduleFolders, unreadableParts } from './git-env.mjs';
import { plainFolder, plainObjects, plainText, pointers } from './plain-git-folder.mjs';
import { artifactSecretPlace, artifactSecretRule } from './redaction.mjs';
import { isAgentSettings } from './runs-later.mjs';
import { sensitivePolicyPaths, withheldRepoPath } from './submission-policy.mjs';
import { whatIsLeft } from './worker-command.mjs';

export const PATCH_BYTES = 262_144; // the most apply_patch takes at once
export const PATCH_FILES = 200; // the most files apply_patch takes at once, and the most new files Dalan keeps of a job
const NAMES_SHOWN = 5;
export const NOT_HANDED_OUT = 'Dalan does not hand out this change, because it holds something that looks like a password or token.';
// Beside the working folder `work`, what this program itself puts into a job's folder has a folder of its own, with these
// names in it. Anything else in either place is the command's.
const OWN = 'dalan';
const OWN_FILES = new Set(['source.git', 'branches.git', 'index', 'sender.patch', 'changes.patch', 'check.index', 'check.git']);
const run = promisify(execFile);
const named = files => `${files.slice(0, NAMES_SHOWN).join(', ')}${files.length > NAMES_SHOWN ? ` and ${files.length - NAMES_SHOWN} more` : ''}`;
const firstLine = text => String(text).split('\n').find(line => line.trim())?.trim() ?? '';
// A fault of this job that the sender can read: a blocked report's code, and why.
export const fault = (code, message) => Object.assign(new Error(message), { blocked: code });
const repositoryOf = assignment => assignment.inputs?.find(input => input.github_repo);

async function git(dir, args, env, encoding = 'utf8') {
  return (await run('git', ['-C', dir, ...args], { env, encoding, maxBuffer: 256 * 1024 * 1024, timeout: 600_000 })).stdout;
}

// Makes `work` with the job's exact commit, fetched with your own git sign-in. Files that Dalan withholds are left out
// of every commit the folder gets, so their content is not in it in any form. Returns where the command starts: the
// commit the changes are compared with, and every commit that the folder has before the command runs.
// Agent settings in a commit that no branch of the repository has stop the job, unless `allowAgentSettings`.
export async function prepareFolder(assignment, folder, env, { allowAgentSettings = false } = {}) {
  const work = path.join(folder, 'work'), ownFolder = path.join(folder, OWN), source = path.join(ownFolder, 'source.git');
  fs.mkdirSync(work, { recursive: true, mode: 0o700 });
  fs.mkdirSync(ownFolder, { mode: 0o700 });
  // Fetching uses your git configuration; everything else runs without it.
  // Git never looks above the job's folder, also when the command has removed `.git`.
  const own = { GIT_CEILING_DIRECTORIES: folder, GIT_DEFAULT_REF_FORMAT: 'files', GIT_AUTHOR_NAME: 'Dalan', GIT_AUTHOR_EMAIL: 'dalan@localhost', GIT_COMMITTER_NAME: 'Dalan', GIT_COMMITTER_EMAIL: 'dalan@localhost' };
  const plain = { ...gitEnv(env), ...own };
  // Git tidies up in the background after some calls. That would still run, and read the folder's settings, when the command has started.
  const raw = (dir, args, extra = {}, base = plain) => git(dir, ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', ...args], { ...base, ...extra });
  const out = async (...call) => (await raw(...call)).trim();
  await out(work, ['init', '-q']);
  const input = repositoryOf(assignment), known = [];
  if (input) await checkOut();
  // A job without a repository starts from nothing; an empty commit says so.
  else await out(work, ['commit', '-q', '--allow-empty', '--no-verify', '-m', 'No repository']);
  const base = await out(work, ['rev-parse', 'HEAD']);
  return { base, commits: (await out(work, ['rev-list', '--all', '--reflog', 'HEAD'])).split('\n'), known };

  async function checkOut() {
    // SSH must not stop to ask for a password or a new host either; a command of your own for it is left as it is.
    const sshIsYours = env.GIT_SSH_COMMAND || env.GIT_SSH || await out(folder, ['config', '--get', 'core.sshCommand'], {}, env).catch(() => '');
    // Nor may Git open a password window; a sign-in helper that you named yourself still answers.
    const mine = { ...neverAsk(env, env.GIT_ASKPASS), ...(sshIsYours ? {} : { GIT_SSH_COMMAND: 'ssh -o BatchMode=yes' }) };
    // A job that looks at a change and changes nothing also gets the changed commit.
    const reads = assignment.review || assignment.execution_scope !== 'implementation';
    const commits = [input.base_sha, ...(input.head_sha && reads ? [input.head_sha] : [])];
    await out(folder, ['init', '-q', '--bare', source]);
    let failure, from;
    for (const url of [`https://github.com/${input.github_repo}`, `git@github.com:${input.github_repo}.git`]) {
      try { await out(source, ['fetch', '-q', '--no-tags', '--depth', '1', url, ...commits], {}, mine); failure = null; from = url; break; }
      catch (error) { failure ??= firstLine(error.stderr || error.message); }
    }
    if (failure) throw fault('pin_unavailable', `your git sign-in could not fetch ${input.github_repo} at ${input.base_sha.slice(0, 12)}: ${failure}`);
    const policy = sensitivePolicyPaths();
    if (policy.error) throw fault('needs_decision', `the list of files to withhold cannot be read: ${policy.error}`);
    const excluded = (assignment.scope_excluded ?? []).map(entry => entry.path);
    const withheld = file => excluded.some(path_ => file === path_ || file.startsWith(`${path_}/`)) || withheldRepoPath(file, policy.paths);
    const files = async commit => (await raw(source, ['ls-tree', '-r', '-z', '--name-only', commit])).split('\0').filter(Boolean);
    const held = [];
    for (const commit of commits) {
      const names = await files(commit);
      held.push(names.filter(withheld));
      const settings = names.filter(isAgentSettings);
      if (settings.length && !allowAgentSettings && !await onABranch(commit, from, mine))
        throw fault('needs_decision', `the command was not started. Commit ${commit.slice(0, 12)} is on no branch of ${input.github_repo}, as with a pull request from a fork, and it holds settings that an agent can run as soon as it starts: ${named(settings)}. If you trust this commit, start the runner with --allow-agent-settings and send the job again.`);
    }
    if (held.some(list => list.length)) {
      let parent = null;
      for (const [i, commit] of commits.entries()) {
        // Git wants a work tree named to change an index, also when it touches no file in it.
        const index = { GIT_INDEX_FILE: path.join(ownFolder, 'index'), GIT_WORK_TREE: work };
        await out(source, ['read-tree', commit], index);
        for (let at = 0; at < held[i].length; at += 500) await out(source, ['update-index', '--force-remove', '--', ...held[i].slice(at, at + 500)], index);
        const tree = await out(source, ['write-tree'], index);
        commits[i] = parent = await out(source, ['commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', 'The job\'s commit, without withheld files']);
      }
    }
    const refs = ['refs/heads/dalan-base', 'refs/heads/dalan-head'].slice(0, commits.length);
    for (const [i, commit] of commits.entries()) await out(source, ['update-ref', refs[i], commit]);
    await out(work, ['fetch', '-q', '--update-shallow', source, ...refs.map(ref => `${ref}:${ref}`)]);
    await out(work, ['checkout', '-q', '--detach', commits.at(-1)]);
    fs.rmSync(source, { recursive: true, force: true });
    // Files stored with Windows line ends, although .gitattributes asks for other ones, count as changed in every untouched copy.
    for (const row of (await raw(work, ['ls-files', '--eol', '-z'])).split('\0'))
      if (/^i\/(?:crlf|mixed)\s.*\battr\/(?:text\s|.*\beol=)[^\t]*\t/.test(row)) known.push(row.slice(row.indexOf('\t') + 1));
    if (input.input_patch) {
      const file = path.join(ownFolder, 'sender.patch');
      fs.writeFileSync(file, input.input_patch);
      const without = excluded.map(name => name.replace(/[\\*?[\]]/g, '\\$&')).flatMap(name => [`--exclude=${name}`, `--exclude=${name}/*`]);
      let touched = [];
      // The names as git reads them: in the patch itself a name such as café.txt can stand in quotes.
      const patched = async (...options) => (await raw(work, ['apply', '--numstat', '-z', ...options, file])).split('\0').filter(Boolean).map(row => row.split('\t').slice(2).join('\t'));
      const before = await linkedSettings();
      try {
        known.push(...await patched());
        // The sender's checkout may already be in the commit.
        const there = await out(work, ['apply', '--reverse', '--check', file]).then(() => true, () => false);
        if (!there) {
          // The patch itself is asked too: git lists no file inside a submodule's folder.
          touched = await patched(...without);
          await out(work, ['apply', '--whitespace=nowarn', ...without, file]);
        }
      } catch (error) { throw fault('patch_does_not_apply', `the sender's patch does not apply: ${firstLine(error.stderr || error.message)}`); }
      // Also a file that the repository ignores: it is the sender's, so it is part of the start.
      await out(work, ['add', '-A', '-f']);
      await out(work, ['commit', '-q', '--allow-empty', '--no-verify', '-m', 'The sender\'s patch']);
      // The sender may have checked out somebody else's change, so where it came from is not known here.
      const changed = [...new Set([...touched, ...(await raw(work, ['diff', '--name-only', '--no-renames', '-z', 'HEAD^', 'HEAD'])).split('\0').filter(Boolean)])];
      const linked = [...before, ...await linkedSettings()]; // the change may remove or make the place
      const sent = changed.filter(name => isAgentSettings(name) || linked.some(place => name === place || name.startsWith(`${place}/`)));
      if (sent.length && !allowAgentSettings)
        throw fault('needs_decision', `the command was not started. The changes sent with this job change settings that an agent can run or obey as soon as it starts: ${named(sent)}. If you trust them, start the runner with --allow-agent-settings and send the job again.`);
    }
  }

  // Where the links lead that have the name of agent settings, for example `.claude` to `tools/agent`.
  async function linkedSettings() {
    const top = fs.realpathSync(work);
    const links = (await raw(work, ['ls-files', '-s', '-z'])).split('\0').filter(row => row.startsWith('120000 ')).map(row => row.slice(row.indexOf('\t') + 1)).filter(isAgentSettings);
    return links.flatMap(link => { try { return [path.relative(top, fs.realpathSync(path.join(top, link))).split(path.sep).join('/')]; } catch { return []; } })
      .filter(place => place && place !== '..' && !place.startsWith('../'));
  }

  // Only somebody who may push to the repository can put a commit on one of its branches. GitHub also hands out commits
  // of forks under the repository's name. The history alone answers this, so no files are fetched.
  async function onABranch(commit, url, mine) {
    const branches = path.join(ownFolder, 'branches.git');
    try {
      await out(folder, ['init', '-q', '--bare', branches]);
      await out(branches, ['fetch', '-q', '--no-tags', '--filter=tree:0', url, '+refs/heads/*:refs/heads/*'], {}, mine);
      const known = await out(branches, ['cat-file', '-e', `${commit}^{commit}`]).then(() => true, () => false);
      return known && Boolean(await out(branches, ['for-each-ref', '--count=1', `--contains=${commit}`, 'refs/heads']));
    } catch (error) { throw fault('pin_unavailable', `your git sign-in could not read the branches of ${repositoryOf(assignment).github_repo}: ${firstLine(String(error.stderr ?? '').split('\n').filter(line => !/^warning:/.test(line)).join('\n')) || 'git was stopped or took too long'}`); }
    finally { fs.rmSync(branches, { recursive: true, force: true }); }
  }
}

// Git on a folder after the command. NOTHING OF THE JOB STARTS here: git uses a repository, an index and settings of this
// program's own, because it runs the programs that settings name (filters, hooks, a watcher, a pager, a way to fetch) and the
// command wrote those of the repository in `work`. From that one come only stored objects, and names and commits read as text
// (`theirs`). Git enters no submodule, whose settings are the command's too. So nothing that the command told its index hides a
// change either. `again` goes on with the repository that `folderPatch` made.
async function checker(folder, env, again = false) {
  const work = path.join(folder, 'work'), index = path.join(folder, OWN, 'check.index'), repository = path.join(folder, OWN, 'check.git');
  // A link here would lead what is read or written below out of the job's folder.
  const [, , dotGit] = [work, path.join(folder, OWN), path.join(work, '.git')].map(dir => plainFolder(dir));
  // LC_ALL: git's warnings are read below.
  const settings = { ...gitEnv(env), LC_ALL: 'C', GIT_CEILING_DIRECTORIES: folder, GIT_DIR: repository, GIT_WORK_TREE: work, GIT_INDEX_FILE: index };
  const config = ['-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false', '-c', 'core.quotePath=false', '-c', 'core.fileMode=true',
    '-c', 'log.showSignature=false']; // it would start the program that the settings name for signatures
  const theirs = pointers(dotGit);
  if (!again) await make();
  const raw = (args, encoding) => git(work, [...config, ...args], settings, encoding);
  const text = async args => (await raw(args)).trim();
  const given = (args, input, encoding = 'utf8') => {
    const running = run('git', ['-C', work, ...config, ...args], { env: settings, encoding, maxBuffer: 256 * 1024 * 1024, timeout: 600_000 });
    running.child.stdin.on('error', () => {}); // it ended early, which its status says
    running.child.stdin.end(input);
    return running;
  };
  // Git leaves out a folder that it cannot open and only warns. What it cannot see must not count as not there.
  const whole = async (args, input = '') => {
    const { stdout, stderr } = await given(args, input);
    const unseen = stderr.split('\n').find(line => /could not open directory|Permission denied/.test(line));
    if (unseen) throw Object.assign(new Error(unseen), { stderr: unseen });
    return stdout;
  };
  const list = async args => (await whole(args)).split('\0').filter(Boolean);
  const fed = async (args, input, encoding) => (await given(args, input, encoding)).stdout;
  // The commits of `ids` and before them, without those of `without`. An object that is not there any more counts in neither.
  const commitsOf = async (ids, without) => {
    const there = new Set((await fed(['cat-file', '--batch-check=%(objectname)'], [...ids, ...without].map(id => `${id}\n`).join(''))).split('\n').filter(line => !line.includes(' ')));
    const asked = [...ids.filter(id => there.has(id)), ...without.filter(id => there.has(id)).map(id => `^${id}`)];
    return (await fed(['rev-list', '--stdin'], asked.map(line => `${line}\n`).join(''))).split('\n').filter(Boolean);
  };
  const indexOf = async commit => { fs.rmSync(index, { force: true }); await raw(['read-tree', commit]); };
  const entries = async () => (await raw(['ls-files', '--stage', '-z'], 'latin1')).split('\0').filter(Boolean)
    .map(row => ({ facts: row.slice(0, row.indexOf('\t')), name: row.slice(row.indexOf('\t') + 1) })); // one byte is one character: a name need not be UTF-8
  // The files as they are now, as a `tree` of git. Files that the repository ignores are not in it, and a submodule's folder counts
  // as unchanged: folderLeft says when it holds something. A file that `disarm` renamed (`aside`) counts under its old name, with the
  // bytes that it has now, so only Dalan's own renaming is no difference. `moved` are the renames that count so, as [old, new].
  // `ignored` are files below them that the repository ignores under their old name.
  const now = async (base, aside = []) => {
    if (aside.length) exactBytes();
    await indexOf(base);
    const { folders, gone } = submoduleFolders(work, await raw(['ls-files', '--stage', '-z'], 'buffer'));
    const tracked = aside.length ? new Set((await entries()).map(({ name }) => name)) : null;
    if (folders.length) await fed(SKIP_FOLDERS, skipInput(folders));
    if (gone.length) await fed(['update-index', '--force-remove', '-z', '--stdin'], skipInput(gone));
    await whole(['add', '-A']);
    const links = aside.length ? (await entries()).filter(({ facts }) => facts.startsWith('160000 ')).map(({ name }) => name) : [];
    const moved = movedNow(work, aside).filter(([, name]) => !links.some(link => under(latin(name), link)));
    return moved.length ? { moved, ...await underOldNames(moved, tracked) } : { moved, ignored: [], tree: await text(['write-tree']) };
  };
  const latin = name => Buffer.from(name).toString('latin1');
  async function underOldNames(moved, tracked) {
    await whole(['add', '-A', '-f', '--pathspec-from-file=-', '--pathspec-file-nul'], moved.map(([, name]) => `:(literal)${name}\0`).join(''));
    const back = moved.map(([old, name]) => [latin(name), latin(old)]).reverse();
    const files = (await entries()).map(entry => ({ ...entry, old: renamed(entry.name, back) })).filter(({ name, old }) => name !== old);
    const asked = files.map(({ old }) => old).filter(old => !tracked.has(old));
    const ignored = new Set(asked.length ? (await fed(['check-ignore', '--no-index', '-z', '--stdin'], Buffer.from(asked.map(name => `${name}\0`).join(''), 'latin1'), 'latin1')
      .catch(error => { if (error.code === 1) return ''; throw error; })).split('\0').filter(Boolean) : []); // 1: it ignores none of them
    const rows = files.flatMap(({ facts, name, old }) => [`0 ${facts.split(' ')[1].replace(/./g, '0')}\t${name}\0`, ...(ignored.has(old) ? [] : [`${facts}\t${old}\0`])]);
    await fed(['update-index', '-z', '--index-info'], Buffer.from(rows.join(''), 'latin1'));
    return { ignored: [...ignored].map(name => Buffer.from(name, 'latin1').toString()), tree: await text(['write-tree']) };
  }
  // The project's rules for line ends, `$Id$` and encodings go by the name, so they can differ for the new one and hide a change. This
  // list of Dalan's own repository outranks the project's. A file for which the old name has such a rule can then count as changed.
  function exactBytes() {
    const file = path.join(repository, 'info', 'attributes'), rules = [`*${ASIDE}*`, `**/*${ASIDE}*/**`].map(names => `${names} -text -ident !working-tree-encoding\n`).join('');
    const before = plainText(file, true) ?? '';
    if (!before.endsWith(`\n${rules}`)) fs.writeFileSync(file, `${before}\n${rules}`);
  }
  return { work, repository, raw, text, list, theirs, commitsOf, indexOf, now };

  async function make() {
    const objects = plainObjects(path.join(dotGit, 'objects')), info = plainFolder(path.join(dotGit, 'info'), true);
    fs.rmSync(repository, { recursive: true, force: true });
    await run('git', ['init', '-q', '--bare', '--template=', repository], { env: { ...gitEnv(env), GIT_CEILING_DIRECTORIES: folder } });
    fs.writeFileSync(path.join(repository, 'objects', 'info', 'alternates'), `${objects}\n`);
    // What the command or its agent chose to leave out of git stays left out. These two lists name no program.
    fs.mkdirSync(path.join(repository, 'info'), { recursive: true });
    for (const name of info ? ['exclude', 'attributes'] : []) fs.writeFileSync(path.join(repository, 'info', name), plainText(path.join(info, name), true) ?? '');
    if (theirs.shallow.length) fs.writeFileSync(path.join(repository, 'shallow'), theirs.shallow.map(id => `${id}\n`).join(''));
  }
}

const DIFF = ['diff', '--binary', '--full-index', '--no-renames', '--no-color', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/'];

// Everything that differs from the start, also what the command committed or newly made, as one patch. The patch is
// sent as text, so git writes a file that is not UTF-8 as a binary patch. The patch is then tried on the start: it must
// give exactly the folder's files, or nothing of it is sent.
export async function folderPatch(folder, start, env) {
  const { repository, raw, list, text, indexOf, now } = await checker(folder, env);
  const { tree } = await now(start.base);
  const files = await list(['diff', '--name-only', '--no-renames', '-z', start.base, tree, '--']);
  const diff = only => raw([...DIFF, start.base, tree, '--', ...only], 'buffer');
  // More new files than this never all reach the sender, so nothing is sent.
  const added = await list(['diff', '--name-only', '--no-renames', '--diff-filter=A', '-z', start.base, tree, '--']);
  if (added.length > PATCH_FILES) throw fault('patch_does_not_apply', `Dalan keeps at most ${PATCH_FILES} new files of one job, and the command made ${added.length}`);
  let bytes = await diff([]);
  // The guard of Dalan's download, on the change as text: a binary part would hide what it holds from it.
  const withheld = Boolean(artifactSecretRule(bytes)), place = withheld ? artifactSecretPlace(bytes) : '';
  if (!isUtf8(bytes)) {
    const parts = unreadableParts(bytes, files);
    const unreadable = parts ? [...parts.keys()] : [];
    if (!parts) for (const file of files) if (!isUtf8(await diff([`:(literal)${file}`]))) unreadable.push(file);
    fs.appendFileSync(path.join(repository, 'info', 'attributes'), `\n${unreadable.map(binaryAttribute).join('')}`);
    bytes = await diff([]);
    if (!isUtf8(bytes)) throw fault('patch_does_not_apply', 'a changed file is not UTF-8 text, and git would not write it as a binary patch');
  }
  const patch = bytes.toString('utf8');
  if (patch) {
    const file = path.join(folder, OWN, 'changes.patch');
    fs.rmSync(file, { force: true }); // it may be a link of the command's
    fs.writeFileSync(file, patch, { flag: 'wx' });
    await indexOf(start.base);
    await raw(['apply', '--cached', '--whitespace=nowarn', file]);
  }
  if ((patch ? await text(['write-tree']) : await text(['rev-parse', `${start.base}^{tree}`])) !== tree) throw fault('patch_does_not_apply', 'the patch does not give the same files as the folder');
  return { tree, files, patch, withheld, place };
}

const few = names => names.length > NAMES_SHOWN ? `${names.slice(0, NAMES_SHOWN).join(', ')} and ${names.length - NAMES_SHOWN} more` : names.join(', ');

const ASIDE = '.set-aside-by-dalan', SETTINGS = ['config', 'config.worktree', 'hooks'];
// Whether `name` is one that `disarm` can have given to something below the working folder.
export const setAside = name => typeof name === 'string' && name.split('/').every(part => !['', '.', '..'].includes(part) && !part.includes('\0'))
  && /^(?:config|config\.worktree|hooks)\.set-aside-by-dalan(?:-\d+)?$/.test(name.split('/').at(-1));
const under = (name, dir) => name === dir || name.startsWith(`${dir}/`);
// `name` after the renames `pairs` ([from, to]), one after the other.
const renamed = (name, pairs) => pairs.reduce((at, [from, to]) => under(at, from) ? to + at.slice(from.length) : at, name);
// Of the names that `disarm` gave below `work` those that still stand for the old one, as [old, new], in the order of the renaming.
// Where something has the old name again, or two have the same old name, each counts under the name that it has: nothing may hide it.
// So does what lies in a repository of its own, into which git does not look.
function movedNow(work, names) {
  const there = name => Boolean(fs.lstatSync(path.join(work, name), { throwIfNoEntry: false }));
  const inner = name => name.split('/').slice(0, -1).some((_, at, parts) => there(path.join(...parts.slice(0, at + 1), '.git')));
  const pairs = names.map(name => [name.slice(0, name.lastIndexOf(ASIDE)), name]).filter(([old, name]) => there(name) && !there(old) && !inner(name));
  return pairs.filter(([old]) => pairs.filter(([other]) => other === old).length === 1);
}

// What in the folder differs from the start and is not in `have`, the tree of the files that Dalan has (null: none).
// `kept` says it in words; `ignored` names the files that the repository ignores a folder that is ignored as a whole by its name, single files by their first folder.
export async function folderLeft(folder, start, have, env) {
  const { work, text, list, theirs, commitsOf, now } = await checker(folder, env, have !== null);
  const { head, refs, stash: stashed } = theirs;
  if (!head) throw new Error('its repository is on no commit');
  const { tree, moved, ignored: below } = await now(start.base, start.aside), atStart = await text(['rev-parse', `${start.base}^{tree}`]);
  const kept = [];
  if (tree !== atStart && tree !== have) kept.push(`changed files: ${few(await list(['diff', '--name-only', '--no-renames', '-z', have ?? atStart, tree, '--']))}`);

  // Commits that the patch stands for are those the folder is on, and only when what they give is what Dalan has, and
  // differs from the start: a commit whose content was changed again since is not in the patch. When one of them puts a
  // file back as it was at the start, the work of an earlier one is gone from the patch: it then stands for the last only.
  const covered = have !== null && have !== atStart && await text(['rev-parse', `${head}^{tree}`]) === have;
  const last = covered && await tookBack() ? head : null;
  const made = (await commitsOf(theirs.ids, [...start.commits, ...stashed, ...(covered && !last ? [head] : [])])).filter(commit => commit !== last);
  if (made.length) {
    const tips = [...refs].filter(([name, commit]) => /^refs\/(?:heads|tags)\//.test(name) && made.includes(commit)).map(([name]) => name.replace(/^refs\/\w+\//, ''))
      .filter(name => !/^dalan-(base|head)$/.test(name)).sort();
    kept.push(`${made.length} commit${made.length === 1 ? '' : 's'}${tips.length ? ` (${few(tips)})` : ''}`);
  }
  if (stashed.length) kept.push('a stash');

  const inOwn = fs.readdirSync(path.join(folder, OWN)).filter(name => !OWN_FILES.has(name)).map(name => `${OWN}/${name}`);
  const beside = [...fs.readdirSync(folder).filter(name => name !== 'work' && name !== OWN), ...inOwn];
  if (beside.length) kept.push(`files beside the working folder: ${few(beside)}`);
  // Git looks into no submodule that was not set up, so what a command writes there is in no list of git's.
  for (const line of await list(['ls-tree', '-r', '-z', start.base])) {
    const [mode, name] = [line.slice(0, 6), line.slice(line.indexOf('\t') + 1)];
    if (mode !== '160000') continue;
    // Something else in its place is a changed file, which is named above.
    const there = path.join(work, renamed(name, moved));
    if (fs.lstatSync(there, { throwIfNoEntry: false })?.isDirectory() && fs.readdirSync(there).length) kept.push(`files in the submodule folder ${name}`);
  }
  const names = [...new Set((await list(['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '--no-empty-directory', '-z']))
    .filter(name => !moved.some(([, to]) => under(name, to))).concat(below) // the files below those are in the tree or in this list
    .map(name => name.includes('/') && !name.endsWith('/') ? `files in ${name.slice(0, name.indexOf('/'))}/` : name))];
  const ignored = names.filter(name => !(name.startsWith('files in ') && names.includes(name.slice('files in '.length))));
  return { kept, ignored: ignored.length ? few(ignored) : '' };

  async function tookBack() {
    const first = new Map((await list(['ls-tree', '-r', '-z', start.base])).map(line => [line.slice(line.indexOf('\t') + 1), line.slice(0, line.indexOf('\t')).replace(/ \w+ /, ' ')]));
    const steps = await list(['log', '--raw', '--no-abbrev', '--no-renames', '-m', '-z', '--format=', head, '--not', ...start.commits]);
    // Two entries for each file of each commit: what it became, and its name.
    for (let at = 0; at < steps.length; at += 2) {
      const [, mode, , id] = steps[at].trim().split(' '), name = steps[at + 1];
      if (mode === '000000' ? !first.has(name) : first.get(name) === `${mode} ${id}`) return true;
    }
    return false;
  }
}

// Gives a new name to what can start a program in every git folder below `folder`: its settings and its hooks. The command wrote them,
// and a person who looks at a kept folder with git would run them; Dalan itself never uses them. Nothing is deleted: a project can
// hold git repositories or folders with such names as its own files, and the kept folder can have the only copy of a change to them.
// Follows no link, and goes on after what it cannot open or rename. The answer: `aside` some have such a name now, `project` those
// that are files of the project, in words, `whole` nothing was passed over, `moved` the new names below the working folder that this
// call gave and that are no part of a `.git`, for the next reading. A very long list is cut; the rest then counts as changed files.
export async function disarm(folder) {
  const there = file => Boolean(fs.lstatSync(file, { throwIfNoEntry: false }));
  const dirs = [folder], aside = [], moved = [];
  let whole = true, room = 100_000;
  const [work, parts] = [path.join(folder, 'work'), file => path.relative(folder, file).split(path.sep)];
  for (const dir of dirs) try {
    const { mode } = fs.lstatSync(dir);
    if ((mode & 0o700) !== 0o700) fs.chmodSync(dir, mode & 0o777 | 0o700);
    // Git takes a folder for its own by two of these names, and the one with the settings need not have `HEAD`.
    const gits = ['HEAD', 'commondir', 'objects', 'refs'].filter(name => there(path.join(dir, name))).length > 1;
    if (gits) for (const name of SETTINGS) try {
      if (!there(path.join(dir, name))) continue;
      let to = `${name}${ASIDE}`;
      for (let next = 2; there(path.join(dir, to)); next++) to = `${name}${ASIDE}-${next}`; // a rename would replace what is there
      fs.renameSync(path.join(dir, name), path.join(dir, to));
      const at = path.join(dir, to);
      if (under(at, work) && !parts(at).includes('.git') && (room -= at.length) > 0) moved.push(path.relative(work, at).split(path.sep).join('/'));
    } catch { whole = false; }
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (gits && SETTINGS.some(name => entry.name.startsWith(`${name}${ASIDE}`))) aside.push(parts(file));
      if (entry.isDirectory()) dirs.push(file);
    }
  } catch { whole = false; }
  const theirs = aside.filter(([top, next]) => top !== OWN || !OWN_FILES.has(next));
  const project = theirs.filter(names => !names.includes('.git')).map(names => (names[0] === 'work' ? names.slice(1) : names).join('/'));
  return { aside: theirs.length > 0, project: project.length ? few(project) : '', whole, moved };
}

// What reads or changes a job's folder after its command. Each takes the environment for git last.
export const folderCalls = { folderPatch, folderLeft, disarm };

// Whole files per piece; one file's part is never cut.
export function patchPieces(patch, limit = PATCH_BYTES) {
  const pieces = [];
  let size = 0, count = 0;
  for (const file of patch.split(/^(?=diff --git )/m)) {
    const bytes = Buffer.byteLength(file);
    if (bytes > limit) throw fault('patch_does_not_apply', 'one changed file is too large to send back');
    if (pieces.length && size + bytes <= limit && count < PATCH_FILES) { pieces[pieces.length - 1] += file; size += bytes; count++; }
    else if (file) { pieces.push(file); size = bytes; count = 1; }
  }
  return pieces;
}

export const anything = left => left.kept.length > 0 || Boolean(left.ignored);
// What would be lost, in words.
export const some = left => [...left.kept, ...(left.ignored ? [`files that the repository ignores: ${left.ignored}`] : [])].join('; ');

// The folders of one runner, under `mine`: what Dalan does not have of one, and the one place that deletes one.
// Whether a command was shut in is a FACT OF ITS FOLDER: a note that is written before the command starts, where neither the command
// nor what reads its folder can write. It outlives the record and the run. Without a note that says otherwise a folder counts as
// shut in, and `confinedly(call, args, folder)` does each call above, whatever the present run was started with. When that cannot read
// a folder only for now (`later` on its error), or settling it failed (`again`), the note also keeps what a later start needs to do it:
// `unread` gives those folders. It also keeps the names that `disarm` gave (`aside`).
export function folderKeeper({ mine, env, report, confinedly = async () => { throw new Error('Dalan does not know how it was made'); } }) {
  const jobs = path.join(mine, 'jobs'), notes = path.join(mine, 'folders'), ignoredKept = path.join(mine, 'ignored-kept.json');
  const noteOf = folder => path.join(notes, `${path.basename(folder)}.json`);
  const note = (folder, shutIn, more = {}) => { fs.mkdirSync(notes, { recursive: true, mode: 0o700 }); writeAtomic(noteOf(folder), `${JSON.stringify({ ...more, shut_in: shutIn })}\n`); };
  const noted = folder => { try { return JSON.parse(plainText(noteOf(folder))) ?? {}; } catch { return {}; } };
  const shutIn = folder => noted(folder).shut_in !== false;
  const alsoNote = (folder, more) => note(folder, shutIn(folder), { ...noted(folder), ...more });
  const again = ({ folder, start }, fate = {}) => alsoNote(folder, { later: { start, fate } });
  const unread = () => (fs.existsSync(notes) ? fs.readdirSync(notes) : []).filter(name => name.endsWith('.json')).flatMap(name => {
    const folder = path.join(jobs, name.slice(0, -'.json'.length)), { later } = noted(folder);
    if (!later) return [];
    if (!fs.existsSync(folder)) { fs.rmSync(noteOf(folder), { force: true }); return []; }
    return [{ record: { folder, start: later.start }, fate: later.fate }];
  });
  const ask = async (call, folder, ...args) => shutIn(folder) ? confinedly(call, [folder, ...args], folder) : folderCalls[call](folder, ...args, env);
  // Removes one job's folder, and nothing outside this runner's own jobs folder.
  const remove = folder => {
    if (!folder || path.dirname(path.resolve(folder)) !== jobs) return;
    try { if (shutIn(folder)) removeAgentFolder(folder); else fs.rmSync(folder, { recursive: true, force: true }); fs.rmSync(noteOf(folder), { force: true }); }
    catch (error) { report(`Could not remove ${folder}: ${error.code ?? error.message}`); }
  };
  // What is in a job's folder that differs from its start and is not in `have`. What cannot be read counts as such.
  const inspect = async (record, have = null) => {
    try { return await ask('folderLeft', record.folder, { ...record.start, aside: noted(record.folder).aside }, have); }
    catch (error) { return { kept: [`what Dalan cannot read in it (${firstLine(error.stderr || error.message)})`], ignored: '', unread: true, later: Boolean(error.later), unprotected: Boolean(error.unprotected) }; }
  };
  // A job's folder is deleted only when Dalan has everything in it that differs from the start, or nothing differs.
  // `have` is the tree of the files that Dalan has; `delivered` says that it has the result and that only ignored files
  // may stay behind. A job that its sender cancelled is the one exception.
  // `unconfirmed` says that the result was sent and no answer came, so what Dalan has is not known.
  // A fault in one step is thrown at the end: a folder that stays is disarmed, or the person is told, also when nothing else works.
  const settle = async (record, fate = {}) => {
    const faults = [], tried = async step => { try { return await step(); } catch (error) { faults.push(error); } };
    const left = await tried(() => decide(record, fate));
    const { folder } = record;
    if (folder && fs.existsSync(folder)) {
      if (left?.later) await tried(() => again(record, fate));
      else if (left && noted(folder).later) await tried(() => alsoNote(folder, { later: undefined }));
      if (shutIn(folder)) await tried(() => setAsideIn(folder, tried));
    }
    if (faults.length) throw faults[0];
  };
  const setAsideIn = async (folder, tried) => {
    const { aside, project, whole, moved = [] } = await ask('disarm', folder).catch(() => ({ whole: false }));
    if (moved.length) await tried(() => alsoNote(folder, { aside: [...(noted(folder).aside ?? []), ...moved] }));
    if (aside) report(`Git's settings and hooks in ${folder} have a new name, with "${ASIDE}" at the end, so that Git starts nothing that they name.${project ? ` Some are files of the project itself: ${project}. Look at them before you give them their old names back.` : ''}`);
    // On a Mac a program that the command left can write them again.
    if (!whole || process.platform === 'darwin') report(`Do not use Git in ${folder}: ${whole ? 'a program that the command left can still write settings there that start programs' : 'the command could write settings there that start programs, and Dalan could not rename them all'}. You can open and copy its files.`);
  };
  // Removes the folder that stayed for its ignored files alone, unless somebody worked in it since. Nobody else looks at it again.
  const replaceIgnored = async folder => {
    let before;
    try { before = JSON.parse(fs.readFileSync(ignoredKept, 'utf8')); } catch { return; } // it is not there, or cannot be read: no older folder is known
    if (typeof before?.folder !== 'string' || before.folder === folder || !fs.existsSync(before.folder)) return;
    // Dalan up to 0.9.127 did not write down the start, and without it no change can be seen.
    if (!before.start) { report(`${before.folder} stays, because Dalan cannot tell whether you changed something in it. Delete the folder if you do not need it.`); return; }
    const left = await inspect(before, before.have);
    if (left.kept.length) report(`The work is kept in ${before.folder}\n       ${left.unread ? 'The folder stays because of' : 'Not sent:'} ${some(left)}${left.unread ? '\n       Delete the folder if you do not need it.' : ''}`);
    else remove(before.folder);
  };
  // The answer is what was found in a folder that stays; nothing when nobody looked.
  const decide = async (record, { have = null, delivered = false, cancelled = false, unconfirmed = false, withheld = false } = {}) => {
    const { folder } = record;
    if (!folder || !fs.existsSync(folder)) return;
    // Only a look: nothing is signalled here. A command that is not proved to have ended keeps its folder. `own`, because the
    // runner has already asked the stricter question of a later process before it settles an earlier run's job.
    if (record.command && whatIsLeft(record.command, { own: true }).state !== 'ended') { report(`The work is kept in ${folder}`); return; }
    // Without a start, the command never ran: nothing in the folder is its work.
    if (!record.start) { remove(folder); return; }
    // The one folder that goes with work in it, so that is said.
    if (cancelled) {
      const lost = await inspect(record, have);
      remove(folder);
      if (anything(lost)) report(`The job's folder is removed, and these changes with it: ${some(lost)}`);
      return;
    }
    const left = await inspect(record, have);
    if (!anything(left)) { remove(folder); return; }
    // Where the protection can never work, this comes at every start.
    const drop = left.unprotected ? '\n       Delete the folder if you do not need it.' : '';
    if (left.kept.length || !delivered) { report((withheld ? `${NOT_HANDED_OUT} The work is kept in ${folder}` : `The work is kept in ${folder}\n       ${left.unread && delivered ? 'The result was sent. The folder stays because of' : unconfirmed ? 'Delivery not confirmed:' : 'Not sent:'} ${some(left)}`) + drop); return left; }
    // Only ignored files are left, of a job whose result Dalan has. One such folder stays, so they cannot fill the disk.
    await replaceIgnored(folder);
    writeAtomic(ignoredKept, `${JSON.stringify({ folder, start: record.start, have })}\n`);
    report(`Files that the repository ignores were not sent (${left.ignored}). They stay in ${folder} until a later job leaves such files, unless you change one of its other files.`);
    return left;
  };
  return { again, ask, inspect, note, settle, unread };
}
