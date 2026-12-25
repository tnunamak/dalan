// Reads what a repository points to without starting git there. The command of a job wrote its settings, and git runs programs
// that a repository's settings name. So its small files are read here as text, and git reads its commits only from a repository of
// Dalan's own. No link is followed.
import fs from 'node:fs';
import path from 'node:path';

const ID = '[0-9a-f]{40}(?:[0-9a-f]{24})?', NONE = /^0+$/;
const MOST_BYTES = 64 * 1024 * 1024;

// The path itself, with a real folder there. `null` when nothing is there and `optional`.
export function plainFolder(dir, optional = false) {
  const found = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!found && optional) return null;
  if (!found?.isDirectory()) throw new Error(`${dir} is not a folder any more`);
  return dir;
}
export function plainText(file, optional = false) {
  let open;
  try { open = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK); }
  catch (error) {
    if (optional && error.code === 'ENOENT') return null;
    throw error.code === 'ELOOP' ? new Error(`${file} is a link`) : error;
  }
  try {
    const found = fs.fstatSync(open);
    if (!found.isFile() || found.size > MOST_BYTES) throw new Error(`${file} is not a file that git writes`);
    return fs.readFileSync(open, 'utf8');
  } finally { fs.closeSync(open); }
}
// The folder with a repository's stored objects, for git to read from: plain files only, and no pointer to objects elsewhere.
export function plainObjects(dir) {
  const dirs = [plainFolder(dir)];
  for (const next of dirs) for (const entry of fs.readdirSync(next, { withFileTypes: true })) {
    const file = path.join(next, entry.name);
    if (entry.isDirectory()) dirs.push(file);
    else if (!entry.isFile() || entry.name === 'alternates') throw new Error(`${file} leads out of the repository`);
  }
  return dir;
}
function* files(dir, name) {
  if (!plainFolder(dir, true)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const [file, called] = [path.join(dir, entry.name), `${name}/${entry.name}`];
    if (entry.isDirectory()) yield* files(file, called);
    else if (!entry.name.endsWith('.lock')) yield [called, plainText(file)];
  }
}

// `dir` is the `.git` folder: { head, refs, stash, ids, shallow }. `head` is a commit, `refs` maps full names to objects, `stash` has the
// commits of every stash, `ids` everything that a name, a list of earlier places or another working folder points to, and `shallow`
// the commits whose parents were never fetched.
export function pointers(dir) {
  plainFolder(dir);
  if (plainFolder(path.join(dir, 'reftable'), true)) throw new Error('its branches are stored in a form that Dalan does not read');
  const refs = new Map(), ids = new Set(), stash = new Set(), links = new Map();
  const point = (name, text) => {
    const [, id, to] = new RegExp(`^(?:(${ID})|ref: (\\S+))\\s*$`).exec(text) ?? [];
    if (id) { refs.set(name, id); ids.add(id); } else if (to) links.set(name, to); else throw new Error(`${name} points to no commit`);
  };
  for (const line of (plainText(path.join(dir, 'packed-refs'), true) ?? '').split('\n')) {
    const [, id, name] = new RegExp(`^(${ID}) (\\S+)$`).exec(line) ?? [];
    if (id) point(name, id);
  }
  const others = plainFolder(path.join(dir, 'worktrees'), true);
  const places = [[dir, ''], ...(others ? fs.readdirSync(others).map(name => [plainFolder(path.join(others, name)), `worktrees/${name}/`]) : [])];
  for (const [place, prefix] of places) {
    for (const [name, text] of files(path.join(place, 'refs'), `${prefix}refs`)) point(name, text);
    point(`${prefix}HEAD`, plainText(path.join(place, 'HEAD')));
    for (const [name, text] of files(path.join(place, 'logs'), `${prefix}logs`)) for (const line of text.split('\n')) {
      const [, before, after] = new RegExp(`^(${ID}) (${ID}) `).exec(line) ?? [];
      for (const id of [before, after]) if (id && !NONE.test(id)) ids.add(id);
      if (after && name === 'logs/refs/stash') stash.add(after);
    }
  }
  const follow = (name, steps = 5) => refs.get(name) ?? (steps && links.has(name) ? follow(links.get(name), steps - 1) : null);
  if (refs.has('refs/stash')) stash.add(refs.get('refs/stash')); else stash.clear();
  const shallow = (plainText(path.join(dir, 'shallow'), true) ?? '').split('\n').filter(line => new RegExp(`^${ID}$`).test(line));
  return { head: follow('HEAD'), refs, stash: [...stash], ids: [...ids], shallow };
}
