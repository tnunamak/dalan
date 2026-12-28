#!/usr/bin/env node
// How long the first start takes on a home that `history-growth.mjs fill` made, and how long the main thread
// stays silent meanwhile. Invented data only; opens one port on 127.0.0.1 and removes every copy it makes.
//
//   node scripts/history-growth.mjs fill --jobs 100000 --home DIR
//   node scripts/first-start-measure.mjs --home DIR [--runs 3] [--json FILE]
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
import { fileURLToPath } from 'node:url';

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

async function startOnce(home) {
  const port = await freePort(), env = environment(home, port);
  const t0 = performance.now(), rel = () => performance.now() - t0;
  const child = spawn(process.execPath, ['src/server.mjs'], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = '', listenMs = null, status = null, probing = true;
  const probes = [];
  child.stderr.on('data', chunk => { err += chunk; });
  const probeLoop = (async () => {
    while (probing) {
      const started = performance.now();
      try {
        const reply = await fetch(`http://127.0.0.1:${port}/`);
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
    const started = performance.now();
    const run = spawn(process.execPath, [path.join(repo, 'bin/dalan.mjs'), 'status'],
      { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let text = '', failure = '';
    run.stdout.on('data', c => { text += c; });
    run.stderr.on('data', c => { failure += c; });
    run.on('close', code => { status = { spawnMs: started - t0, doneMs: rel(), ms: performance.now() - started,
      code, lastLines: (text || failure).trim().split('\n').slice(-3) }; });
  });
  const deadline = Date.now() + 300_000;
  let quietSince = null, lastBusyMs = null;
  while (Date.now() < deadline) {
    await sleep(100);
    if (child.exitCode !== null) throw new Error(`the server ended with ${child.exitCode}: ${err || out}`);
    if (listenMs === null || !status) continue;
    const busy = probes.filter(p => p.code !== null && p.ms > 100);
    lastBusyMs = Math.max(listenMs, status.doneMs, ...busy.map(p => p.at + p.ms));
    if (rel() - lastBusyMs >= 2000) { quietSince = rel(); break; }
  }
  // One more status once quiet, so the first status can be read against a settled one.
  const againStarted = performance.now();
  const statusAgainMs = await new Promise(resolve => {
    const run = spawn(process.execPath, [path.join(repo, 'bin/dalan.mjs'), 'status'],
      { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
    run.stdout.resume(); run.stderr.resume();
    run.on('close', () => resolve(Math.round(performance.now() - againStarted)));
  });
  probing = false;
  await probeLoop;
  child.kill('SIGTERM');
  await new Promise(resolve => child.once('exit', resolve));
  if (listenMs === null || !status || quietSince === null)
    throw new Error(`the start did not settle: listen=${listenMs} status=${JSON.stringify(status)} ${err.slice(-400)}`);
  const answers = probes.filter(p => p.code !== null);
  let longestSilenceMs = 0, longestProbeMs = 0;
  for (let i = 0; i < answers.length; i++) {
    longestProbeMs = Math.max(longestProbeMs, answers[i].ms);
    if (i) longestSilenceMs = Math.max(longestSilenceMs,
      (answers[i].at + answers[i].ms) - (answers[i - 1].at + answers[i - 1].ms));
  }
  const round = value => Math.round(value);
  return { listenMs: round(listenMs), statusDoneMs: round(status.doneMs), statusMs: round(status.ms),
    statusCode: status.code, statusAgainMs, statusLastLines: status.lastLines, startOverMs: round(lastBusyMs),
    quietConfirmedMs: round(quietSince), longestSilenceMs: round(longestSilenceMs),
    longestProbeMs: round(longestProbeMs), probes: probes.length, answers: answers.length };
}

async function main(args) {
  const given = {};
  for (let i = 0; i < args.length; i += 2) {
    if (!['--home', '--runs', '--json'].includes(args[i]) || args[i + 1] === undefined)
      throw new Error(`unknown or incomplete option ${args[i]}; see the top of scripts/first-start-measure.mjs`);
    given[args[i].slice(2)] = args[i + 1];
  }
  if (!given.home) throw new Error('--home DIR is required; make one with scripts/history-growth.mjs fill');
  const home = path.resolve(given.home), runs = Number(given.runs ?? 3), results = [];
  let lastCopy = null;
  try {
    for (let run = 1; run <= runs; run++) {
      const copy = `${home}-start-${run}`;
      fs.rmSync(copy, { recursive: true, force: true });
      fs.cpSync(home, copy, { recursive: true, filter: file => !file.endsWith('.sock') });
      clearSetgid(copy);
      console.error(`start ${run} on a fresh copy`);
      results.push({ run, kind: 'fresh copy', ...(await startOnce(copy)) });
      if (lastCopy) { fs.rmSync(lastCopy, { recursive: true, force: true }); fs.rmSync(`${lastCopy}-witness`, { recursive: true, force: true }); }
      lastCopy = copy;
    }
    console.error('second start on the same home');
    results.push({ run: runs + 1, kind: 'second start, same home as the last fresh copy', ...(await startOnce(lastCopy)) });
  } finally {
    if (lastCopy) { fs.rmSync(lastCopy, { recursive: true, force: true }); fs.rmSync(`${lastCopy}-witness`, { recursive: true, force: true }); }
  }
  const middle = values => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
  const fresh = results.filter(r => r.kind === 'fresh copy');
  const summary = {};
  for (const key of ['listenMs', 'statusDoneMs', 'statusMs', 'statusAgainMs', 'startOverMs', 'longestSilenceMs', 'longestProbeMs'])
    summary[key] = { middle: middle(fresh.map(r => r[key])), least: Math.min(...fresh.map(r => r[key])),
      most: Math.max(...fresh.map(r => r[key])) };
  console.log(JSON.stringify({ home, results, freshSummary: summary }, null, 2));
  if (given.json) fs.writeFileSync(given.json, `${JSON.stringify({ home, results, freshSummary: summary }, null, 2)}\n`);
}
if (process.argv[1] === fileURLToPath(import.meta.url)) await main(process.argv.slice(2));
