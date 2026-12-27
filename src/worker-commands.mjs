// A worker whose own computer has no room left can still read and write code, but its shell does not start. A job that it is
// sent to run something comes back empty. Until it shows a command that ran, or an hour has passed, such jobs go elsewhere.
import { isDiskFull } from './disk-full.mjs';

export const CANNOT_RUN_MS = 60 * 60_000;
// Only a job whose worker runs the commands: the checks of `host` run on the owner's computer, and `none` asks for no run.
export const needsCommands = execution => execution === 'worker';

// The worker's own bounded, exact measurement line. Quoted/code-fenced examples are not a signal.
function freeDiskLine(value) {
  let fenced=null, measurement=null;
  for(const line of String(value??'').split(/\r?\n/)) {
    const fence=line.match(/^ {0,3}(`{3,}|~{3,})/);
    if(fence) { if(!fenced)fenced=fence[1];else if(fenced[0]===fence[1][0]&&fence[1].length>=fenced.length&&/^ {0,3}(`{3,}|~{3,}) *$/.test(line))fenced=null;continue; }
    if(fenced)continue;
    const match=/^Free disk: ([0-9]+(?:\.[0-9]+)?) (GB|MB)$/.exec(line);
    if(match){const n=Number(match[1])/(match[2]==='MB'?1000:1);if(Number.isFinite(n))measurement=n;}
  }
  return measurement;
}
export function workerDiskSignal(db,worker,nowMs) {
  if(!Number.isFinite(nowMs))return null;
  const from=new Date(nowMs-CANNOT_RUN_MS).toISOString(), to=new Date(nowMs).toISOString(), found=[];
  const newest=rows=>{for(const row of rows){const gb=freeDiskLine(row.body);if(gb!==null){found.push({at:row.created_at,free_gb:gb});return;}}};
  // A report comes after the notes of its job, so at the same moment it wins.
  newest(db.prepare("SELECT created_at,result AS body FROM reports WHERE worker=? AND created_at>? AND created_at<=? AND instr(result,'Free disk:')>0 ORDER BY created_at DESC LIMIT 50").all(worker,from,to));
  newest(db.prepare("SELECT created_at,note AS body FROM progress WHERE worker=? AND created_at>? AND created_at<=? AND instr(note,'Free disk:')>0 ORDER BY created_at DESC LIMIT 50").all(worker,from,to));
  return found.length===2&&found[1].at>found[0].at?found[1]:found[0]??null;
}
export const lowDiskWords=(worker,{free_gb})=>`${worker} has ${free_gb} GB of free disk; build jobs wait or go to another worker.`;

// {at, reason} or null, from the newest report of the last hour in which this worker gave up a job as impossible for it. A report
// that completed is no proof either way: reviews of code quote the same error, and a job can be done without any command.
export function cannotRunCommands(db, worker, nowMs) {
  const [newest] = fullDiskReports(db, worker, nowMs, 1);
  if (newest && !ranCommandSince(db, worker, newest)) return { at: newest, reason: 'no space left' };
  // Little room is not the same: commands still run, so this holds back only new builds (Store.diskBuildHold).
  const disk = workerDiskSignal(db, worker, nowMs);
  return disk && disk.free_gb < 3 ? { ...disk, reason: 'low free disk' } : null;
}

// The times, newest first, of the newest reports of the last hour in which the worker gave up a job as impossible for it, up to the
// first one that names another cause.
export function fullDiskReports(db, worker, nowMs, most) {
  const rows = db.prepare(`SELECT created_at,summary,result FROM reports
    WHERE created_at>=? AND worker=? AND outcome='blocked' AND (summary GLOB 'reason: other*' OR summary GLOB 'reason: tests_not_runnable*' OR summary GLOB 'reason: pin_unavailable*')
    ORDER BY created_at DESC,request_id DESC LIMIT ?`).all(new Date(nowMs - CANNOT_RUN_MS).toISOString(), worker, most);
  const other = rows.findIndex(r => !isDiskFull(r.summary) && !isDiskFull(r.result));
  return rows.slice(0, other < 0 ? rows.length : other).map(r => r.created_at);
}

// The worker lists what it ran with its exit code. One such command since then shows that its shell works again.
export const ranCommandSince = (db, worker, at) => !!db.prepare(`SELECT 1 FROM reports r WHERE r.created_at>? AND r.worker=?
    AND EXISTS(SELECT 1 FROM worker_runs w WHERE w.request_id=r.request_id AND w.claim_id=r.claim_id) LIMIT 1`).get(at, worker);

// Two such reports at least 10 minutes apart, and no command that ran after the first of them.
const REPEATED_MS = 10 * 60_000;
export function cannotRunRepeatedly(db, worker, nowMs) {
  const times = fullDiskReports(db, worker, nowMs, 50), first = times.find(at => Date.parse(times[0]) - Date.parse(at) >= REPEATED_MS);
  return !!first && !ranCommandSince(db, worker, first);
}

// Candidates without the workers that cannot run commands now. While someone is listening, one that has shown no sign of it is never
// put before them: a job that comes back empty is seen, and a job that nobody fetches is not. `lacks` answers for one candidate.
export function ableFirst(list, lacks) {
  const listens = c => ['push', 'poll'].includes(c?.evidenced_mode), able = list.filter(c => !lacks(c));
  return able.length && (able.some(listens) || !list.some(listens)) ? able : list;
}

const clock = at => `${new Date(at).toISOString().slice(11, 16)} UTC`;
export const cannotRunWords = (worker, state) => state.free_gb!==undefined?lowDiskWords(worker,state):`${worker} could not run commands at ${clock(state.at)} (${state.reason})`;

// What the reply to a send says when the job needs commands and its worker cannot run them. `other`: a worker that could take it.
export function cannotRunWarning(worker, state, other = null) {
  if(state.free_gb!==undefined)return lowDiskWords(worker,state);
  return `${cannotRunWords(worker, state)}, and this job needs them. It can still read and write code. ` + (other
    ? `Worker "${other}" has not reported this; you may name it for a new send.`
    : 'Free space on its computer, or send a job that needs no command.');
}
