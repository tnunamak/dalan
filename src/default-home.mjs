// The one default bridge home. `dalan service install` records it in a small pointer file; every other command reads it, so nobody
// exports DALAN_HOME. DALAN_HOME still wins when it is set. The pointer lives in the real user's config directory, never in the home it names.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeAtomic } from './as-files.mjs';
import { acquirePrivateLock } from './service-update-lock.mjs';

export const DEFAULT_SERVICE_HOME = '.local/share/dalan-service';
export const homePointerPath = (env = process.env) => path.join(env.XDG_CONFIG_HOME && path.isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : path.join(env.HOME || os.homedir(), '.config'), 'dalan', 'home');

// Read the identity and bytes from the same open pointer, then check whether
// its target was usable at this instant (which install itself may change).
export function inspectDefaultHome(env = process.env) {
  let fd, text, revision;
  try {
    fd = fs.openSync(homePointerPath(env), fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd, { bigint: true });
    if (!stat.isFile()) return { home: null, revision: null };
    text = fs.readFileSync(fd, 'utf8');
    revision = [stat.dev, stat.ino, stat.ctimeNs, stat.mtimeNs, text].join(':');
  } catch { return { home: null, revision: null }; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
  const target = text.trim();
  if (!target || target.includes('\n') || !path.isAbsolute(target) || path.resolve(target) !== target) return { home: null, revision };
  try { if (fs.statSync(path.join(target, '.config')).isDirectory()) return { home: target, revision }; }
  catch { /* the recognized pointer can still be stale */ }
  return { home: null, revision };
}
export const readDefaultHome = (env = process.env) => inspectDefaultHome(env).home;

export function recordDefaultHome(home, env = process.env) {
  if (!path.isAbsolute(home)) throw new Error('the default home must be an absolute path');
  const file = homePointerPath(env);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeAtomic(file, `${path.resolve(home)}\n`);
  fs.chmodSync(file, 0o600);
  return file;
}

// All installers serialize the final read/decision/write, even across homes.
export function finishDefaultHomeInstall(home, initial, { homeExplicit, setDefault }, env) {
  const file = homePointerPath(env);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const release = acquirePrivateLock(file + '.install.sqlite', 'another install is recording the default home; retry install');
  try {
    const current = inspectDefaultHome(env);
    const changed = current.revision !== initial.revision;
    if (changed && current.home && !setDefault) return { status: 'unchanged', home: current.home };
    // Preparing the target can make the very same stale record look usable.
    const previous = changed ? current.home : initial.home;
    if (homeExplicit && !setDefault && previous !== null) return { status: 'unchanged', home: previous };
    recordDefaultHome(home, env);
    return { status: 'recorded', previous, home };
  } finally { release(); }
}

export function forgetDefaultHome(home, env = process.env) {
  const file = homePointerPath(env);
  try { if (fs.readFileSync(file, 'utf8').trim() === path.resolve(home)) fs.rmSync(file); } catch { /* nothing recorded */ }
}

// DALAN_HOME, then the recorded home, then the service default. `service` commands use this for --home.
export const serviceHomeFor = (env = process.env) => path.resolve(env.DALAN_HOME || readDefaultHome(env) || path.join(env.HOME || os.homedir(), DEFAULT_SERVICE_HOME));
