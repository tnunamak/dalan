import { spawnSync } from 'node:child_process';

/** From this many files on, one flush of the whole disk is asked for first. Fewer are flushed one by one, which bothers no other program. */
export const MANY_FILES = 500;
/**
 * Everything written so far on the disk that holds `file` is on it when this returns true. One flush for each file can take many milliseconds
 * while other programs write, also for a file that is long saved; for 172,000 files that was 13 minutes, and this takes seconds.
 * False: this computer cannot do it (it is not Linux, or `sync` is missing, too old or too slow), so the caller flushes each file.
 */
export function flushDisk(file, { run = spawnSync, platform = process.platform } = {}) {
  if (platform !== 'linux') return false;
  try { return run('sync', ['-f', file], { stdio: 'ignore', timeout: 120_000 }).status === 0; } catch { return false; }
}
