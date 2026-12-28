#!/usr/bin/env node
// How long the first start takes on a home that `history-growth.mjs fill` made, and how long the main thread
// stays silent meanwhile. Invented data only; opens one port on 127.0.0.1 and removes every copy it makes.
//
//   node scripts/history-growth.mjs fill --jobs 100000 --home DIR
//   node scripts/first-start-measure.mjs --home DIR [--runs 3] [--repo CHECKOUT] [--json FILE]
// Use the same synthetic home for both versions and pass each checkout with --repo. Each measured start gets a fresh copy.
// To measure all-read or 5,000-unread fixtures exactly, use history-growth.mjs fill --unread 0 or --unread 5000.
// The second status remains plain text; after it, JSON status and inbox are read for count comparison, not start timing.
// A cold run means a new process and copied database, not an operating-system page-cache flush. --profile-dir DIR saves CPU profiles.
// --hourly yes also times the new hourly unread count on a separate stopped synthetic copy (no alert route).
//
// Each run starts the server on a fresh copy of the home; one more start follows on the last copy (its second
// start). Times are from spawning the server: until it listens, until the first `dalan status` (spawned when it
// listens) is answered, and until the start work is over. "Over" is read from outside: the last busy moment,
// where busy is a probe answer slower than 100 ms or the status still running, confirmed by two quiet seconds.
// A small address (GET /) is asked every 50 ms from the spawn; the longest silence is the longest gap between
// two answers after the first one. Work that yields between small batches can outlast the busy moment without
// holding an answer up; it does not count as silence here.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = fileURLToPath(new URL('..', import.meta.url));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function environment(home, port) {
  const env = { ...process.env, HOME: home, DALAN_HOME: home, DALAN_LEGACY_PROFILE: '1', NODE_ENV: 'test',
    DALAN_WITNESS_DIR: `${home}-witness`, DALAN_ALLOW_INSECURE_PUBLIC: '1', DALAN_BIND_HOST: '127.0.0.1',
    DALAN_PORT: String(port), DALAN_T3_DRY_RUN: '1' };
  for (const name of ['CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID', 'DALAN_CONSUMER']) delete env[name];
  return env;
}
const freePort = () => new Promise((resolve, reject) => {
  const server = net.createServer();
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); });
});
// A copy can inherit a setgid bit from the folder it is made in; the server refuses a data directory that is
// not plain 0700, so clear that bit on copied folders (nothing else is changed).
function clearSetgid(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const child = path.join(dir, entry.name);
    fs.chmodSync(child, fs.statSync(child).mode & ~0o2000);
    clearSetgid(child);
  }
}

// After the start timing, collect the stable numeric fields of each version. A field that version does not report is null.
const countRows = rows => Array.isArray(rows) ? Object.fromEntries(rows.map(row => [row.status, row.count])) : null;
const countKinds = kinds => kinds && typeof kinds === 'object' ? Object.fromEntries(Object.entries(kinds).map(([kind, row]) => [kind, row.count])) : null;
function statusCounts(status) {
  return { assignments: countRows(status?.counts), workers: status?.by_worker ? Object.fromEntries(Object.entries(status.by_worker).map(([name, row]) => [name, countRows(row.counts)])) : null,
    unconsumed: countKinds(status?.unconsumed_results), waitingForPerson: status?.waiting_for_person?.count ?? null,
    unreadResults: status?.waiting_for_person?.unread_results?.count ?? null };
}
function measuredNode(atRepo, env, args, json) {
  return new Promise(resolve => {
    const began = performance.now(), child = spawn(process.execPath, args,
      { cwd: atRepo, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let text = '', error = '';
    child.stdout.on('data', c => { text += c; }); child.stderr.on('data', c => { error += c; });
    child.on('error', failure => { error += failure.message; });
    const timer = setTimeout(() => { child.kill('SIGKILL'); }, 120_000);
    child.on('close', code => { clearTimeout(timer); let value = null;
      if (code === 0 && json) try { value = JSON.parse(text); } catch { error += ' invalid JSON'; }
      resolve({ ms: Math.round(performance.now() - began), code, value, lastLines: (text || error).trim().split('\n').slice(-3), ...(error ? { error: error.slice(-400) } : {}) }); });
  });
}

const measuredCLI = (atRepo, env, args) => measuredNode(atRepo, env, [path.join(atRepo, 'bin/dalan.mjs'), ...args], args.includes('--json'));

// The actual hourly count path, on the stopped synthetic copy, with no alert route. This version may not have the new pass.
async function unreadPass(home, atRepo) {
  const file = path.join(atRepo, 'src/unread-return.mjs');
  if (!fs.existsSync(file)) return { unavailable: 'this version has no unread-return pass' };
  const { Store } = await import(pathToFileURL(path.join(atRepo, 'src/store.mjs')).href);
  const { createWorkOwner } = await import(pathToFileURL(path.join(atRepo, 'src/work-owner.mjs')).href);
  const { createUnreadReturn } = await import(pathToFileURL(file).href);
  const at = Date.now() + 3600_000, store = new Store(path.join(home, '.local/share/dot-bridge/bridge.db'), { now: () => at, elapsedNow: () => at });
  try {
    const workOwner = createWorkOwner({ store }), errors = [];
    const pass = createUnreadReturn({ store, workOwner, log: row => { if (row.kind === 'unread_results_error') errors.push(row.reason); } });
    const began = performance.now(); await pass.tick(); const ms = Math.round(performance.now() - began);
    const count = store.db.prepare('SELECT n FROM unread_counts WHERE hour=?').get(Math.floor(at / 3600_000))?.n;
    return { ms, count: count ?? null, ...(errors.length ? { errors } : {}), route: 'none' };
  } finally { store.db.close(); }
}


async function startOnce(home, atRepo, profileDir, measureHourly) {
  const port = await freePort(), env = environment(home, port);
  const t0 = performance.now(), rel = () => performance.now() - t0;
  const flags = profileDir ? ['--cpu-prof', `--cpu-prof-dir=${profileDir}`] : [];
  const child = spawn(process.execPath, [...flags, 'src/server.mjs'], { cwd: atRepo, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = '', listenMs = null, status = null, probing = true;
  const probes = [], abort = new AbortController();
  child.stderr.on('data', chunk => { err += chunk; });
  const probeLoop = (async () => {
    while (probing) {
      const started = performance.now();
      try {
        const reply = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.any([abort.signal, AbortSignal.timeout(120_000)]) });
        await reply.text();
        probes.push({ at: started - t0, ms: performance.now() - started, code: reply.status });
      } catch { probes.push({ at: started - t0, ms: performance.now() - started, code: null }); }
      await sleep(50);
    }
  })();
  child.stdout.on('data', chunk => {
    out += chunk;
    if (listenMs !== null || !/MCP listening/.test(out)) return;
    listenMs = rel();
    const started = rel();
    void measuredCLI(atRepo, env, ['status']).then(result => {
      status = { spawnMs: started, doneMs: rel(), ms: result.ms, code: result.code, lastLines: result.lastLines };
    });
  });
  const deadline = Date.now() + 300_000;
  let quietSince = null, lastBusyMs = null, again, statusJSON, inbox;
  try {
    while (Date.now() < deadline) {
      await sleep(100);
      if (child.exitCode !== null || child.signalCode !== null) throw new Error(`the server ended with ${child.exitCode}: ${err || out}`);
      if (listenMs === null || !status) continue;
      const busy = probes.filter(p => p.code !== null && p.ms > 100);
      lastBusyMs = Math.max(listenMs, status.doneMs, ...busy.map(p => p.at + p.ms));
      if (rel() - lastBusyMs >= 2000) { quietSince = rel(); break; }
    }
    if (listenMs === null || !status || quietSince === null)
      throw new Error(`the start did not settle: listen=${listenMs} status=${JSON.stringify(status)} ${err.slice(-400)}`);
    // One more plain status once quiet; stop measuring server silence before the separate count reads.
    again = await measuredCLI(atRepo, env, ['status']);
    probing = false; abort.abort(); await probeLoop;
    statusJSON = await measuredCLI(atRepo, env, ['status', '--json']);
    inbox = await measuredCLI(atRepo, env, ['inbox', '--all', '--since', 'all', '--json']);
  } finally {
    probing = false; abort.abort();
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise(resolve => child.once('exit', resolve));
      child.kill('SIGTERM'); const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
      await exited; clearTimeout(timer);
    }
    await probeLoop;
  }
  let hourly = null;
  if (measureHourly) {
    // The hourly pass writes its count and scan cursor. Use a separate copy so it cannot alter the second start.
    const copy = fs.mkdtempSync(path.join(path.dirname(home), 'hourly-'));
    try {
      fs.cpSync(home, copy, { recursive: true, filter: file => !file.endsWith('.sock') });
      clearSetgid(copy);
      // The Store reads the synthetic HOME in a child as the service does. Only the tick is timed.
      const program = `import fs from 'node:fs'; import path from 'node:path'; import {pathToFileURL} from 'node:url';\n${unreadPass.toString()}\ntry { console.log(JSON.stringify(await unreadPass(process.argv[1], process.argv[2]))); } catch (error) { console.log(JSON.stringify({error:String(error.message ?? error)})); }`;
      const result = await measuredNode(atRepo, environment(copy, 0), ['--input-type=module', '-e', program, copy, atRepo], true);
      hourly = result.value ?? { error: result.error ?? `hourly count process ended with ${result.code}` };
    } finally { fs.rmSync(copy, { recursive: true, force: true }); }
  }
  const answers = probes.filter(p => p.code !== null);
  let longestSilenceMs = 0, longestProbeMs = 0;
  for (let i = 0; i < answers.length; i++) {
    longestProbeMs = Math.max(longestProbeMs, answers[i].ms);
    if (i) longestSilenceMs = Math.max(longestSilenceMs,
      (answers[i].at + answers[i].ms) - (answers[i - 1].at + answers[i - 1].ms));
  }
  const round = value => Math.round(value);
  return { listenMs: round(listenMs), statusDoneMs: round(status.doneMs), statusMs: round(status.ms),
    statusCode: status.code, statusAgainMs: again.ms, statusAgainCode: again.code, statusLastLines: status.lastLines, startOverMs: round(lastBusyMs),
    counts: statusCounts(statusJSON.value), statusJSONCode: statusJSON.code, statusJSONError: statusJSON.error,
    inboxMs: inbox.ms, inboxCode: inbox.code, inboxCounts: inbox.value?.counts ?? null, inboxError: inbox.error, hourlyUnread: hourly,
    quietConfirmedMs: round(quietSince), longestSilenceMs: round(longestSilenceMs),
    longestProbeMs: round(longestProbeMs), probes: probes.length, answers: answers.length };
}

async function main(args) {
  const given = {};
  for (let i = 0; i < args.length; i += 2) {
    if (!['--home', '--runs', '--json', '--repo', '--profile-dir', '--hourly'].includes(args[i]) || args[i + 1] === undefined)
      throw new Error(`unknown or incomplete option ${args[i]}; see the top of scripts/first-start-measure.mjs`);
    given[args[i].slice(2)] = args[i + 1];
  }
  if (!given.home) throw new Error('--home DIR is required; make one with scripts/history-growth.mjs fill');
  const home = path.resolve(given.home), runs = Number(given.runs ?? 3), results = [];
  const atRepo = path.resolve(given.repo ?? repo), profileDir = given['profile-dir'] ? path.resolve(given['profile-dir']) : null;
  if (!Number.isSafeInteger(runs) || runs < 1) throw new Error('--runs must be a positive whole number');
  if (given.hourly !== undefined && given.hourly !== 'yes') throw new Error('--hourly takes yes');
  if (profileDir) fs.mkdirSync(profileDir, { recursive: true });
  const root = fs.mkdtempSync(path.join(path.dirname(home), 'dalan-first-start-'));
  let lastCopy = null;
  try {
    for (let run = 1; run <= runs; run++) {
      const copy = path.join(root, `start-${run}`);
      fs.cpSync(home, copy, { recursive: true, filter: file => !file.endsWith('.sock') });
      clearSetgid(copy);
      console.error(`start ${run} on a fresh copy`);
      results.push({ run, kind: 'fresh copy', ...(await startOnce(copy, atRepo, profileDir, given.hourly === 'yes')) });
      if (lastCopy) { fs.rmSync(lastCopy, { recursive: true, force: true }); fs.rmSync(`${lastCopy}-witness`, { recursive: true, force: true }); }
      lastCopy = copy;
    }
    console.error('second start on the same home');
    results.push({ run: runs + 1, kind: 'second start, same home as the last fresh copy', ...(await startOnce(lastCopy, atRepo, profileDir, given.hourly === 'yes')) });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
  const middle = values => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
  const fresh = results.filter(r => r.kind === 'fresh copy');
  const summary = {};
  for (const key of ['listenMs', 'statusDoneMs', 'statusMs', 'statusAgainMs', 'startOverMs', 'longestSilenceMs', 'longestProbeMs'])
    summary[key] = { middle: middle(fresh.map(r => r[key])), least: Math.min(...fresh.map(r => r[key])),
      most: Math.max(...fresh.map(r => r[key])) };
  const output = { home, checkout: atRepo, version: JSON.parse(fs.readFileSync(path.join(atRepo, 'package.json'), 'utf8')).version, results, freshSummary: summary };
  console.log(JSON.stringify(output, null, 2));
  if (given.json) fs.writeFileSync(given.json, `${JSON.stringify(output, null, 2)}\n`);
}
if (process.argv[1] === fileURLToPath(import.meta.url)) await main(process.argv.slice(2));
