import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { acquirePreparedRetention } from './prepared-retention-lock.mjs';
import { failure, checkParents, checkDirectory, thawTree, preparedNodeStore } from './prepared-node-modules.mjs';

// Keep-newest-N pruning for the prepared node_modules store (npm and pnpm entries share it) and, with `base`, the Go module store (same
// <lock>/<key>/metadata.json layout). A running check bind-mounts an entry
// read-only, so an entry is never deleted in place: it is renamed to `.pruned-<uuid>` (open files and mounts keep their inodes), and only a
// later pass, at least an hour after, deletes it. Entries younger than a day are never touched, which also spares an entry a check
// resolved moments ago. Entries rank by last use (markUsed touches metadata.json when a check resolves one), not publication time, so a
// busy repository's entry is not evicted by newer entries of idle ones. Stale `.replaced-*` and abandoned `.stage-*` directories follow the same age rule.
const HOUR = 3600e3, DAY = 24 * HOUR;
const list = dir => {
  try { return fs.readdirSync(dir); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
};
const optionalStat = file => fs.lstatSync(file, { throwIfNoEntry: false });
const remove = target => { try { thawTree(target); fs.rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); return null; } catch (error) { return String(error?.message ?? error).slice(0, 300); } };

// The deleting half of a pass: what an earlier pass renamed (`.pruned-*`, an hour after the rename; ctime moves on rename) and what has
// been stale for a day (`.replaced-*`, `.stage-*`). The bridge runs it on its own cadence too, since the CLI pass that renamed an entry
// may never run again. `mayDelete(renamedAtMs)` lets a caller that knows the live checks hold a tombstone a check may still have mounted.
// An unsafe store throws; a tombstone that cannot be removed is reported in `failed`, never dropped.
export function sweepStoreTombstones(base, { now = Date.now(), mayDelete = () => true } = {}) {
  const result = { deleted: [], failed: [], held: [] };
  if (!optionalStat(base)) return result;
  checkParents(base); checkDirectory(base, true);
  const eligible = [];
  for (const name of list(base)) {
    const limit = name.startsWith('.pruned-') ? HOUR : /^\.(replaced|stage)-/.test(name) ? DAY : Infinity;
    if (limit === Infinity) continue;
    const target = path.join(base, name);
    const st = optionalStat(target);
    if (!st || now - (name.startsWith('.stage-') ? st.mtimeMs : st.ctimeMs) < limit) continue;
    if (!mayDelete(st.ctimeMs)) { result.held.push(target); continue; }
    eligible.push({ target, stat: st });
  }
  for (const { target, stat } of eligible) {
    const current = optionalStat(target);
    if (!current) continue;
    if (current.dev !== stat.dev || current.ino !== stat.ino || current.ctimeMs !== stat.ctimeMs) {
      result.held.push(target);
      continue;
    }
    const error = remove(target);
    if (error) result.failed.push({ path: target, error }); else result.deleted.push(target);
  }
  return result;
}

const bridgeMarker='.bridge-prepared-store';
const bridgeReceipt='.bridge-repositories.json';
const cacheKey=/^[a-f0-9]{64}$/;
function bridgeRootMarked(base) {return !!optionalStat(path.join(base,bridgeMarker));}
function bridgeOwnsPreparedRoot(base) {
  if(bridgeRootMarked(base))return true;
  // Preserve pre-marker installations as well. Attribution can be incomplete;
  // its mere presence is enough to defer to the bridge's pin-aware cleanup.
  for(const lock of list(base)) {
    const dir=path.join(base,lock);
    if(!optionalStat(dir)?.isDirectory())continue;
    if(/^\.(?:pruned|bridge-pruned|replaced)-/.test(lock)&&optionalStat(path.join(dir,bridgeReceipt)))return true;
    if(!cacheKey.test(lock))continue;
    for(const name of list(dir)) {
      const entry=path.join(dir,name);
      if(cacheKey.test(name)&&optionalStat(entry)?.isDirectory()&&optionalStat(path.join(entry,bridgeReceipt)))return true;
    }
  }
  return false;
}

export function pruneNodeStore(options = {}) {
  const keep = options.keep ?? 4, now = options.now ?? Date.now();
  if (!Number.isInteger(keep) || keep < 1) throw failure('dependencies_invalid', 'keep must be a positive integer');
  const base = options.base ?? preparedNodeStore(options);
  const result = { kept: [], renamed: [], deleted: [], skipped_young: [], failed: [] };
  if (!optionalStat(base)) return result;
  checkParents(base); checkDirectory(base, true);
  const release = acquirePreparedRetention(base);
  if (!release) return {...result,reason:'prepared_store_retention_busy'};
  try { return pruneNodeStoreLocked(base, result, keep, now); }
  finally { release(); }
}

function pruneNodeStoreLocked(base, result, keep, now) {
  if(bridgeOwnsPreparedRoot(base))return {...result,held_managed:true,reason:'bridge_prepared_store_requires_managed_prune'};
  // Published entries: <lock hash>/<key>/metadata.json; its mtime is the last use (publication time until a check resolves the entry).
  const entries = [];
  for (const lockName of list(base).filter(name => !name.startsWith('.'))) {
    for (const key of list(path.join(base, lockName))) {
      const entry = path.join(base, lockName, key);
      const metadata = optionalStat(path.join(entry, 'metadata.json'));
      if (metadata) entries.push({ entry, published: metadata.mtimeMs });
    }
  }
  entries.sort((a, b) => b.published - a.published);
  entries.forEach((item, index) => {
    if (index < keep) return result.kept.push(item.entry);
    if (now - item.published < DAY) return result.skipped_young.push(item.entry);
    if(bridgeRootMarked(base))return result.kept.push(item.entry);
    try { fs.renameSync(item.entry, path.join(base, `.pruned-${randomUUID()}`)); result.renamed.push(item.entry); } catch { result.kept.push(item.entry); }
  });
  // An empty lock directory may belong to a preparation that is still fetching (it creates the directory first and publishes last), so
  // only one that has stayed empty for a day is removed. Age alone is not enough: the directory may predate the preparation (a leftover
  // from an earlier attempt, its mtime untouched by the publisher's recursive mkdir), so while any live `.stage-*` sits in the store a
  // preparation may be about to publish into one of these directories, and removing it would fail that publish with ENOENT. A stage
  // does not name its lock, so every empty lock directory waits for a pass with no live stage. A preparation can start a stage at any
  // moment, so the stage check runs again right before each removal, and a stage that appeared after the removal gets its directory back
  // (the publish is far later than the stage's creation, so the directory is in place before it).
  const liveStage = () => list(base).some(name => {
    if (!name.startsWith('.stage-')) return false;
    const stage = optionalStat(path.join(base, name));
    return !!stage && now - stage.mtimeMs < DAY;
  });
  for (const lockName of list(base).filter(name => !name.startsWith('.'))) {
    const dir = path.join(base, lockName);
    const stat = optionalStat(dir);
    if (!stat || now - stat.mtimeMs < DAY || liveStage()) continue;
    try { fs.rmdirSync(dir); }
    catch (error) { if (['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) continue; throw error; }
    const restore = () => {
      try { fs.mkdirSync(dir, { mode: 0o700 }); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
    };
    let stageAfterRemoval;
    try { stageAfterRemoval = liveStage(); }
    catch (error) { restore(); throw error; }
    if (stageAfterRemoval) restore();
  }
  const swept = sweepStoreTombstones(base, { now, mayDelete:()=>!bridgeRootMarked(base) });
  result.deleted.push(...swept.deleted);
  result.failed = swept.failed;
  return result;
}
