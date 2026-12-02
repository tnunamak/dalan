import {bindWriterAuthority} from './writer-authority.mjs';
import fs from 'node:fs';
import path from 'node:path';

const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const exists = file => {
  try { fs.lstatSync(file); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
};

export function managedControl(home) {
  const logical = path.resolve(home);
  const adjacent = logical + '.promotion';
  if (exists(adjacent) || exists(path.join(logical, '.dalan-managed-home'))) return adjacent;
  // A physical generation is reserved for the launcher even when named directly.
  const canonical = fs.realpathSync.native;
  let physical;
  try { physical = canonical(logical); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  const parent = path.dirname(physical);
  if (path.basename(parent) === 'generations' && path.dirname(parent).endsWith('.promotion')) {
    return path.dirname(parent);
  }
  return null;
}

export function refuseManagedMutation(home, command) {
  if (managedControl(home)) throw new Error(command + ' is disabled for a managed Dalan home');
}

const sync = file => {
  const fd = fs.openSync(file, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
};

export function activationAdmission(home, env = process.env) {
  const control = managedControl(home);
  const release = new URL('../.dalan-managed-release', import.meta.url);
  if (!control && !exists(release) && !env.DALAN_WRITER_ROOT) return null;
  const root = env.DALAN_WRITER_ROOT;
  const instance = env.DALAN_WRITER_INSTANCE;
  const epoch = env.DALAN_WRITER_EPOCH;
  const fd = Number(env.DALAN_WRITER_FD);
  if (!control || root !== control || !exists(release) || !Number.isSafeInteger(fd) || fd < 3) {
    throw new Error('Managed Dalan requires its release stamp and writer lease');
  }
  const config = read(path.join(root,'config.json'));
  if (home !== config.home) throw new Error('Managed Dalan requires its logical home');
  const journal = path.join(root,'journal.json');
  const physical = fs.realpathSync(home);
  const initial = read(journal);
  const staged = initial.phase === 'stage';
  const bootAllowed = initial.phase !== 'stop';
  function assertWrite() {
    const held = fs.fstatSync(fd, {bigint:true});
    const fixed = fs.statSync(path.join(root,'writer.lock'), {bigint:true});
    const info = fs.readFileSync('/proc/self/fdinfo/' + fd, 'utf8');
    const owns = info.split('\n').some(line => {
      const fields = line.trim().split(/\s+/);
      return fields[0] === 'lock:' && fields[2] === 'FLOCK' && fields[4] === 'WRITE' && fields[5] === String(process.pid);
    });
    if (held.ino !== fixed.ino || held.dev !== fixed.dev || !owns) throw new Error('Dalan writer flock lost');
    const state = read(journal);
    if((state.minimum_reader??0)!==0) throw new Error('OLD reader permanently retired');
    if (!['old','armed','stop','stage','candidate'].includes(state.phase)
        || state.writer.instance !== instance || state.writer.epoch !== epoch
        || state.writer.home !== physical || fs.realpathSync(home) !== physical) {
      throw new Error('Dalan writer generation is stale');
    }
    return state;
  }

  bindWriterAuthority(assertWrite);
  let granted = !staged && initial.phase !== 'candidate';
  return {
    assertWrite,
    verifyBoot() {
      if (!bootAllowed) throw new Error('Dalan writer generation is closed to boot');
      assertWrite();
      this.poll();
    },
    pending: () => !granted,
    poll() {
      if (granted) return;
      const state = assertWrite();
      if (state.phase !== 'candidate') return;
      if (state.decision?.epoch !== epoch) throw new Error('Candidate decision epoch is invalid');
      sync(journal);
      sync(root);
      granted = true;
    },
  };
}
