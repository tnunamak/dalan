// Finished results that nobody picked up: the session that asked is gone, and no other session is told. The next agent session that starts
// in the same repository gets one line with their number and the command that lists them, at most once a day for each repository.
// It is only a line: it starts nothing, marks nothing as read, and never changes who a result is for.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { gitEnv } from './git-env.mjs';
import { READ_AT, SETTLED } from './work-owner.mjs';

const DAY_MS = 86400000;
/** Sent between seven days and one day ago: younger ones may still be read by the session that asked. */
export const UNREAD_FROM_MS = 7 * DAY_MS, UNREAD_UNTIL_MS = DAY_MS;
const LISTED = 50;
export const isRepository = name => typeof name === 'string' && /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/.test(name);

/** Finished, not background work, read by nobody and not closed. Newest first; `count` is the whole number. */
export function unreadInRepository(db, { repository, nowMs, limit = LISTED }) {
  if (!isRepository(repository)) throw new Error('repository must be OWNER/NAME');
  const iso = ms => new Date(ms).toISOString();
  const rows = db.prepare(`SELECT a.request_id,a.target_worker worker,a.created_at sent_at FROM assignments a
    WHERE a.status='finished' AND a.priority='normal' AND a.created_at>=? AND a.created_at<? AND ${READ_AT} IS NULL
      AND NOT EXISTS(SELECT 1 FROM lifecycle_events e WHERE e.request_id=a.request_id AND +e.type='consumed') -- anybody's reading, also that of a later session
      AND json_extract(a.payload,'$.inputs[0].github_repo')=? COLLATE NOCASE
      AND NOT ${SETTLED}
    ORDER BY a.created_at DESC,a.request_id`).all(iso(nowMs - UNREAD_FROM_MS), iso(nowMs - UNREAD_UNTIL_MS), repository);
  return { repository, count: rows.length, items: rows.slice(0, limit) };
}

/** OWNER/NAME of a GitHub address, or null. */
export function githubName(url) {
  const found = /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|(?:ssh:\/\/)?git@github\.com[:/])([^/]+\/[^/]+?)(?:\.git)?\/?$/.exec(url);
  return found && isRepository(found[1]) ? found[1] : null;
}
/** The GitHub repository of a folder, from its `origin`, or null. Reads the git configuration only; nothing is contacted. */
export function repositoryOf(directory, { run = spawnSync, timeout = 1500 } = {}) {
  const read = run('git', ['-C', directory, 'config', '--get', 'remote.origin.url'], { encoding: 'utf8', timeout: Math.max(1, Math.min(1500, Math.ceil(timeout))), env: gitEnv(), stdio: ['ignore', 'pipe', 'ignore'] });
  return read.status === 0 ? githubName(read.stdout.trim()) : null;
}

// One mark for each repository and day (UTC). Its name holds the day, so a new day needs no removal first, and of two sessions that
// start at the same moment only one can make it.
const turnFile = (directory, repository, nowMs) => path.join(directory, `${Math.floor(nowMs / DAY_MS)}-${createHash('sha256').update(repository.toLowerCase()).digest('hex')}`);
export const turnTaken = (directory, repository, nowMs = Date.now()) => fs.existsSync(turnFile(directory, repository, nowMs));
/** True for the one session that may show the line today. Marks of earlier days are removed. */
export function takeDailyTurn(directory, repository, nowMs = Date.now()) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  try { fs.closeSync(fs.openSync(turnFile(directory, repository, nowMs), 'wx', 0o600)); }
  catch (error) { if (error.code === 'EEXIST') return false; throw error; }
  for (const name of fs.readdirSync(directory)) {
    if (/^\d+-[a-f0-9]{64}$/.test(name) && Number(name.split('-')[0]) < Math.floor(nowMs / DAY_MS)) try { fs.unlinkSync(path.join(directory, name)); } catch { /* Another session removed it. */ }
  }
  return true;
}

export const unreadLine = ({ repository, count }) => !count ? null
  : `Dalan: ${count} finished result${count === 1 ? '' : 's'} for ${repository}, sent in the last week, ${count === 1 ? 'was' : 'were'} never read. List ${count === 1 ? 'it' : 'them'}: dalan inbox --repository ${repository}. This is for information; do not start work on ${count === 1 ? 'it' : 'them'} unasked.`;
export const formatUnread = ({ repository, count, items }) => !count ? `No unread results for ${repository} from the last week.`
  : [`${count} finished result${count === 1 ? '' : 's'} for ${repository}, sent one to seven days ago and never read${items.length < count ? ` (the newest ${items.length})` : ''}:`,
    ...items.map(item => `  ${item.request_id}  ${item.worker}  sent ${item.sent_at}`), 'Read one: dalan get REQUEST_ID'].join('\n');
