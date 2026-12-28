// The first download of a repository, in steps that stay. A download that is cut off, or a Dalan that is stopped, costs at most the
// step that was open: everything before it lies in `first-download/` inside the mirror and is used by the next try.
//
// Git cannot continue a pack that was cut off. So this asks for less at a time: first the commits and folders, in growing depth, without
// the contents of files (`--filter=blob:none`), then the contents by their own names. A server that does not know the filter sends the
// contents with the commits; the depth steps then hold everything. docs/mirror-fetch.md says why, and what was tried.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

export const FIRST_DOWNLOAD_FOLDER = 'first-download';
const FIRST_DEPTH = 1000, FIRST_FILES = 50, MOST_FILES = 4000;
// A step aims at five seconds of the line's speed, inside these limits. This is what a cut can cost.
const STEP_MS = 5000, STEP_LEAST = 2 ** 20, STEP_MOST = 32 * 2 ** 20;
const STEP_LIMIT_MS = 3600000;
// Tries in a row that bring nothing. A repository that never answered at all is told sooner.
const TRIES = 10, FIRST_TRIES = 3;
const passing = /early EOF|disconnect|RPC failed|hung up|connection (?:reset|refused|timed out|closed)|timed out|timeout|could not resolve host|could(?:n't| not) connect|failed to connect|unable to connect|invalid index-pack output|operation too slow|transfer closed|recv failure|send failure|network is unreachable|no route to host|the requested URL returned error: (?:429|5\d\d)|HTTP (?:429|5\d\d)|curl (?:\d+)|unexpected EOF|pack-objects died|bad band|protocol error: bad line length/i;
const permanent = /returned error: 4(?!29)\d\d|authentication failed|not our ref|not found|could not read (?:username|password)/i;
/** A cut line, not an answer of the server. */
export const lineWasCut = message => passing.test(message) && !permanent.test(message);

const read = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
export function writeJson(file, value) { fs.writeFileSync(file + '.new', JSON.stringify(value), { mode: 0o600 }); fs.renameSync(file + '.new', file); }
export const statusFile = mirror => path.join(mirror, FIRST_DOWNLOAD_FOLDER, 'status.json');
export const readStatus = mirror => read(statusFile(mirror));
const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };
// It writes its status every second, and the last part, which is silent, has two minutes. After a power cut another program can have its
// process number, so an old status alone is no sign of life.
const STATUS_OLD_MS = 600000;
export const stillRuns = (status, now = Date.now()) => status?.state === 'running' && Math.abs(now - status.at) < STATUS_OLD_MS && Number.isSafeInteger(status.pid) && alive(status.pid);

const packDir = repo => path.join(repo, 'objects', 'pack');
// Everything that has arrived, the open pack included.
function storedBytes(repo) {
  let bytes = 0;
  try { for (const name of fs.readdirSync(packDir(repo))) if (/\.pack$|^tmp_pack_/.test(name)) try { bytes += fs.statSync(path.join(packDir(repo), name)).size; } catch {} } catch {}
  return bytes;
}
function dropUnfinished(repo) {
  for (const name of fs.readdirSync(packDir(repo))) if (/^(?:tmp_|\.tmp-)/.test(name)) fs.rmSync(path.join(packDir(repo), name), { force: true });
}

/** What a person reads about it. No path, no address. */
export function downloadText(status, { dryRun = false } = {}) {
  const mb = `${((status?.bytes ?? 0) / 1e6).toFixed((status?.bytes ?? 0) < 1e7 ? 1 : 0)} MB`;
  const files = status?.files_total ? `, ${status.files_have} of ${status.files_total} file versions` : '';
  const waits = status?.waits_for_line ? '; the connection was cut and Dalan tries again' : '';
  return `The first download of this repository is still running: ${mb} so far${files}${waits}. Nothing has failed, and ${dryRun ? 'this is only a preview; no job is sent' : 'the job is not stored yet'}.`;
}

/** The figures of a reply, or null. */
export function safeDownload(value) {
  const whole = n => Number.isSafeInteger(n) && n >= 0;
  return value && whole(value.bytes) && whole(value.files_have) && whole(value.files_total)
    ? { bytes: value.bytes, files_have: value.files_have, files_total: value.files_total, waits_for_line: value.waits_for_line === true } : null;
}
const QUIET_MS = 600000, AWAY_MS = 180000;

// Stream local Git output, with a deadline that advances only when Git speaks.
export async function runLocalGit(args, stdio, line = () => {}, input = 'ignore', quietMs = QUIET_MS) {
  const child = spawn('git', args, { stdio: stdio(input) });
  let errors = '', rest = Buffer.alloc(0), timer, timedOut = false;
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); child.stdout.destroy(); child.stderr.destroy(); }, quietMs);
  };
  arm();
  child.stdout.on('data', data => {
    arm();
    const text = rest.length ? Buffer.concat([rest, data]) : data; let start = 0;
    for (let end; (end = text.indexOf(10, start)) >= 0; start = end + 1) line(text.subarray(start, end));
    rest = Buffer.from(text.subarray(start));
  });
  child.stderr.on('data', data => { arm(); if (errors.length < 1000) errors += data; });
  try {
    const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
    if (timedOut) throw new Error(`git ${args[2]} printed nothing for ${quietMs / 1000} seconds`);
    if (code !== 0) throw new Error(errors || 'git failed');
  } finally { clearTimeout(timer); }
}
/**
 * Sends a job, and sends the same request again while the bridge answers that the repository is still on its way. Such an answer stored
 * nothing, and a request ID never makes a second job. It waits for as long as the download moves, or for `limitMs`, and says every half
 * minute how far it is. A bridge that is away meanwhile is waited for too: the next start goes on with the download.
 */
export async function sendThroughDownload(send, { tell = () => {}, onRetry = () => {}, dryRun = false, limitMs = Infinity, now = () => performance.now(), pause = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  const began = now();
  let last = null, highBytes = -1, highFiles = -1, moved = began, answered = 0, told = -Infinity, away = false;
  for (;; await pause(2000)) {
    try { return await send(); }
    catch (error) {
      const at = now(), how = safeDownload(error?.repository_download);
      if (how) {
        if (how.bytes > highBytes || how.files_have > highFiles) moved = at;
        highBytes = Math.max(highBytes, how.bytes); highFiles = Math.max(highFiles, how.files_have);
        last = error; answered = at; away = false;
        if (at - moved >= QUIET_MS || at - began >= limitMs) throw error;
        if (at - told >= 30000) { tell(`${downloadText(how, { dryRun })} ${dryRun ? 'The preview continues when it is complete.' : 'The job is sent when it is complete.'}`); told = at; }
        onRetry(error);
        continue;
      }
      // The bridge went away, perhaps in the middle of an answer. The same request ID never makes a second job, so asking again is safe.
      if (!last || !(error?.kind === 'transport' || error?.code === 'bridge_quiescing')) throw error;
      if (at - answered >= AWAY_MS || at - began >= limitMs) throw error;
      if (!away) tell('Dalan is not running at the moment. The download goes on when it runs again; this command waits for it.');
      away = true; onRetry(error);
    }
  }
}

// `git` runs a short command, `fetch` one transfer under the lock and the writer barrier of src/mirror-fetch.mjs.
export async function downloadInSteps({ mirror, url, pins, owner, lock, git, fetch, stdio, pause = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
  const home = path.join(mirror, FIRST_DOWNLOAD_FOLDER), repo = path.join(home, 'repo.git'), planFile = path.join(home, 'plan.json');
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const status = { state: 'running', pid: process.pid, started_at: Date.now(), pins: [...pins], bytes: storedBytes(repo), files_have: 0, files_total: 0, waits_for_line: false };
  const tell = more => { Object.assign(status, more, { at: Date.now() }); writeJson(statusFile(mirror), status); };
  tell({});
  const failed = error => tell({ state: 'failed', error: String(error.message).replace(/https:\/\/[^/@\s]+@/g, 'https://<redacted>@').slice(-2000) });
  const timer = setInterval(() => {
    // The process that asked for it is gone: Dalan was stopped. The steps stay for the next start. Git ends with this process.
    if (owner && !alive(owner)) process.exit(1);
    try { tell({ bytes: storedBytes(repo) }); const now = new Date(); fs.utimesSync(lock, now, now); } catch {}
  }, 1000);
  try {
    if (!fs.existsSync(path.join(repo, 'HEAD'))) git(['init', '--bare', repo]);
    for (const [key, value] of [['gc.auto', '0'], ['maintenance.auto', 'false'], ['core.repositoryformatversion', '1']]) git(['-C', repo, 'config', '--local', key, value]);
    for (const name of ['shallow.lock', 'packed-refs.lock']) fs.rmSync(path.join(repo, name), { force: true });
    const plan = { depth: 0, step: FIRST_DEPTH, files: FIRST_FILES, speed: 0, ...read(planFile) };
    const save = () => writeJson(planFile, plan);
    // Named on the command line only, so that the address is never written to the configuration.
    const remote = ['-c', `remote.first-download.url=${url}`, '-c', 'remote.first-download.promisor=true', '-c', 'remote.first-download.partialclonefilter=blob:none',
      '-c', 'http.lowSpeedLimit=1', '-c', 'http.lowSpeedTime=120'];
    // The commits are here already, so a server that is told of them takes their files for present and leaves them out. Git's own fetch of
    // missing objects names nothing either.
    const ALONE = ['-c', 'fetch.negotiationAlgorithm=noop'];
    let empty = 0, silent = 0;
    // One transfer. `smaller` is stored before it starts, so that a stop in the middle also makes the next try smaller.
    const step = async (args, options, size, least, most, settings = []) => {
      dropUnfinished(repo);
      const before = storedBytes(repo), since = performance.now(), wanted = plan[size];
      plan[size] = Math.max(least, Math.floor(wanted / 4)); save();
      try {
        await fetch([...remote, ...settings, '-C', repo, 'fetch', '--no-auto-maintenance', '--no-tags', '--no-write-fetch-head', '--recurse-submodules=no', '--filter=blob:none', ...options, 'first-download', ...args], STEP_LIMIT_MS);
      } catch (error) {
        if (!lineWasCut(error.message)) throw error;
        // Nothing came at all: the server or the line is away, and a smaller step would not help.
        if (storedBytes(repo) > before) silent = 0;
        else { silent++; plan[size] = wanted; save(); }
        if (silent >= (before > 0 ? TRIES : FIRST_TRIES) || ++empty >= 3 * TRIES) throw error;
        tell({ waits_for_line: true });
        await pause(Math.min(30000, 500 * 2 ** Math.min(empty - 1, 6)));
        return null;
      }
      empty = silent = 0;
      const bytes = Math.max(1, storedBytes(repo) - before), ms = Math.max(1, performance.now() - since);
      plan.speed = plan.speed ? (plan.speed + bytes / ms) / 2 : bytes / ms;
      const aim = Math.min(STEP_MOST, Math.max(STEP_LEAST, plan.speed * STEP_MS));
      plan[size] = Math.min(most, Math.max(least, Math.floor(wanted * Math.min(8, Math.max(.25, aim / bytes)))));
      tell({ waits_for_line: false, bytes: storedBytes(repo) });
      return wanted;
    };
    const shallow = () => { try { return fs.readFileSync(path.join(repo, 'shallow'), 'utf8'); } catch { return ''; } };
    const refs = pins.map(sha => `+${sha}:refs/dot-bridge/pins/${sha}`), wantedPins = [...pins].sort().join(' ');
    // The commits and folders. Git names in `shallow` where the history still ends.
    while (plan.pins !== wantedPins || shallow()) {
      const edge = shallow(), same = plan.pins === wantedPins, depth = same ? plan.depth + plan.step : plan.depth || plan.step;
      if (await step(refs, [`--depth=${Math.min(depth, 2 ** 31 - 1)}`], 'step', 1, 2 ** 30) === null) continue;
      plan.pins = wantedPins; plan.depth = depth; save();
      if (same && edge && shallow() === edge) break; // the source itself ends here
    }
    // The contents. Asked for in the order of their paths, the versions of one file travel together and Git sends the differences only.
    // Each line goes to `line` as it comes: for a long history the whole answer would not fit into memory.
    const run = (args, line, input) => runLocalGit(args, stdio, line, input);
    const missing = async () => {
      const list = []; let total = 0;
      await run(['-C', repo, 'rev-list', '--objects', '--missing=print', ...pins], line => {
        total++; if (line[0] === 63) list.push(line.toString('latin1', 1, 41));
      });
      return { list, total };
    };
    let { list, total } = await missing(), last = null;
    if (list.length) {
      const place = new Map(), open = new Set(list); let n = 0;
      // Merges are left out: a version that only a merge has gets no place and comes first.
      await run(['-C', repo, 'log', '--raw', '--no-abbrev', '--no-renames', '--root', '--format=', ...pins], line => {
        if (line[0] !== 58) return;
        const oid = line.toString('latin1', 56, 96); // ":mode mode old new X\tpath"
        if (open.delete(oid)) place.set(oid, [line.subarray(line.indexOf(9) + 1).toString('latin1'), n++]);
      });
      const none = ['', 0];
      list.sort((a, b) => { const x = place.get(a) ?? none, y = place.get(b) ?? none; return x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : x[1] - y[1]; });
    }
    status.files_total = plan.files_total = Math.max(plan.files_total ?? 0, list.length);
    save();
    while (list.length) {
      let at = 0;
      tell({ files_have: Math.max(0, status.files_total - list.length) });
      while (at < list.length) {
        const count = plan.files;
        if (await step(list.slice(at, at + count), [], 'files', 1, MOST_FILES, ALONE) === null) continue;
        at += count;
        tell({ files_have: Math.max(0, status.files_total - (list.length - at)) });
      }
      // Ask Git, not the list, whether everything is there.
      last = list.length; ({ list } = await missing());
      if (list.length >= last) throw new Error('the server did not send every object of the repository');
    }
    // An ordinary fetch keeps a small repository as single files, up to the limit that Git or this mirror sets. So does this one.
    let source = repo;
    const setting = name => git(['-C', mirror, 'config', '--default', '', '--get', name]).trim();
    if (total < Number(setting('fetch.unpackLimit') || setting('transfer.unpackLimit') || 100)) {
      source = path.join(home, 'single.git');
      fs.rmSync(source, { recursive: true, force: true });
      git(['init', '--bare', source]);
      for (const name of fs.readdirSync(packDir(repo)).filter(name => name.endsWith('.pack'))) {
        const pack = fs.openSync(path.join(packDir(repo), name), 'r');
        try { await run(['-C', source, 'unpack-objects', '-q'], undefined, pack); } finally { fs.closeSync(pack); }
      }
    }
    clearInterval(timer);
    return { repo: source, failed, done: () => tell({ state: 'done', bytes: storedBytes(repo) }), 
      // Into the lock's folder first, which goes as a whole: a stop halfway would leave a folder that looks like an open download.
      remove: () => fs.renameSync(home, path.join(lock, FIRST_DOWNLOAD_FOLDER)) };
  } catch (error) {
    clearInterval(timer);
    failed(error);
    throw error;
  }
}
