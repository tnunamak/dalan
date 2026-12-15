#!/usr/bin/env node
// Run the package's ordered test segments to completion and report every exit.
import assert from 'node:assert/strict';
import { appendFile, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';

const invoked = !new URL(import.meta.url).search && process.argv[1] && existsSync(process.argv[1]) &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
const qualificationRequested = process.argv.length === 4 && process.argv[2] === '--qualification-plan';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const segmentFile = path.join(root, 'scripts/test-segments.json');
const packageFile = path.join(root, 'package.json');
const shellOverride = process.env.npm_config_script_shell;
const shell = shellOverride ?? '/bin/sh';
const profilePath = process.env.DALAN_TEST_PROFILE_JSONL;
// Leave room for the longest explicitly timed manifest command (six minutes).
const segmentTimeoutMs = Number(process.env.DALAN_TEST_SEGMENT_TIMEOUT_MS ?? 420_000);
if (invoked && (!Number.isSafeInteger(segmentTimeoutMs) || segmentTimeoutMs < 1 || segmentTimeoutMs > 2_147_483_647))
  throw new Error('DALAN_TEST_SEGMENT_TIMEOUT_MS must be a positive timer interval');
const timingTool = '/usr/bin/time';
const canProfileCpu = profilePath && process.platform === 'linux' && existsSync(timingTool);
const digest = value => createHash('sha256').update(value).digest('hex');
// Node 24 tags SQLite's startup warning as ExperimentalWarning. This suppresses
// that warning class in test subprocesses that assert clean JSON or diagnostics.
const sqliteWarningFlag = '--disable-warning=ExperimentalWarning';
if (invoked && !process.env.NODE_OPTIONS?.includes(sqliteWarningFlag)) {
  process.env.NODE_OPTIONS = [process.env.NODE_OPTIONS, sqliteWarningFlag].filter(Boolean).join(' ');
}
// Test fixtures name a consumer for the jobs they submit (src/test-support/fixture-consumer.mjs): a product submit always
// does, and from the W1 legacy cutover release a job with none gets no claim.
const fixtureConsumerPath = path.join(root, 'src/test-support/fixture-consumer-preload.mjs');
// Quoted so a checkout path with a space survives NODE_OPTIONS parsing.
const fixtureConsumerFlag = `--import=${JSON.stringify(fixtureConsumerPath)}`;
// A fixture checkout made by a runner test may not carry the preload; its runner then adds nothing.
if (invoked && existsSync(fixtureConsumerPath) && !process.env.NODE_OPTIONS?.includes(fixtureConsumerFlag)) {
  process.env.NODE_OPTIONS = [process.env.NODE_OPTIONS, fixtureConsumerFlag].filter(Boolean).join(' ');
}
// A suite started from a git hook or `git rebase --exec` inherits GIT_DIR (with GIT_INDEX_FILE, GIT_PREFIX, GIT_CONFIG_PARAMETERS)
// naming the caller's checkout. Git obeys GIT_DIR over a command's own directory, so each `git init --bare` or `git config user.name`
// a test runs for its fixture repository then lands in the caller's shared config instead: 31 tests set core.bare=true or a fixture
// author there that way. Drop every inherited GIT_* variable but the documented GIT_CONFIG_GLOBAL override before anything runs.
export function withoutCallerGit(env) {
  return Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith('GIT_') || key === 'GIT_CONFIG_GLOBAL'));
}
if (invoked) { const kept = withoutCallerGit(process.env); for (const key of Object.keys(process.env)) if (!(key in kept)) delete process.env[key]; }
// The keys a leaked fixture write breaks for everyone using the checkout (a bare flag, a fixture author on every commit). Only these
// are compared: other agents legitimately add branch and remote entries to a shared config while a suite runs.
const callerGitKeys = ['core.bare','core.worktree','user.name','user.email'];
export function callerGitIdentity(checkout) {
  const git = args => spawnSync('git', args, {cwd:checkout,encoding:'utf8',env:{...withoutCallerGit(process.env),GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null'}});
  const common = git(['rev-parse','--path-format=absolute','--git-common-dir']);
  if (common.status !== 0) return null; // not a git checkout (an unpacked package): nothing to guard
  const file = path.join(common.stdout.trim(), 'config');
  return {file, values:Object.fromEntries(callerGitKeys.map(key => [key, git(['config','--file',file,'--get-all',key]).stdout.trim() || null]))};
}
export function callerGitChanges(before, after) {
  if (!before) return [];
  return callerGitKeys.filter(key => before.values[key] !== after?.values[key])
    .map(key => `${key}: ${JSON.stringify(before.values[key])} -> ${JSON.stringify(after?.values[key] ?? null)}`);
}
// Tests make their own commits. A developer's global git config (commit signing with a key that this machine lacks, for
// example) must not decide whether they pass. A caller can still set GIT_CONFIG_GLOBAL to use another file.
if (invoked) process.env.GIT_CONFIG_GLOBAL ??= '/dev/null';
// Tests are scripts, not agent sessions: a submit must name its consumer, and the suite names one for all of them. A test that
// checks the refusal clears this variable itself.
if (invoked) process.env.DALAN_CONSUMER ??= 'owner-digest';
// One host-check reservation per suite, inherited by every segment and bridge.
if (invoked) process.env.DALAN_HOST_CHECK_UNIT_SUFFIX = `suite-${process.pid}-${randomUUID()}`;
let suiteRoot = null, suiteHome = null;
let interrupted = null;
let activeRun = null;

async function initializeSuite() {
  // Keep fixture socket paths short. Prepared caches also need a home with private ancestors.
  suiteRoot = await mkdtemp(path.resolve(os.tmpdir()) + path.sep);
  const homeScratch = path.join(os.homedir(), '.tmp');
  await mkdir(homeScratch, {recursive:true,mode:0o700});
  const scratch = await lstat(homeScratch);
  if (!scratch.isDirectory() || (process.getuid && ((scratch.mode & 0o022) || ![0, process.getuid()].includes(scratch.uid)))) {
    throw new Error(`unsafe suite home scratch directory: ${homeScratch}`);
  }
  suiteHome = await mkdtemp(homeScratch + path.sep);
  const suiteDirs = {
    HOME: suiteHome, TMPDIR: suiteRoot, TEMP: suiteRoot, TMP: suiteRoot,
    DOT_BRIDGE_TEST_TMP: suiteRoot,
    DALAN_SETUP_LOCK_DIR: path.join(suiteRoot, 'l'),
    npm_config_cache: path.join(suiteRoot, 'npm'),
    COREPACK_HOME: path.join(suiteRoot, 'corepack'),
    XDG_CACHE_HOME: path.join(suiteRoot, 'xdg-cache'),
  };
  const dirs = [...new Set([...Object.values(suiteDirs), path.join(suiteHome, '.tmp')])];
  const prepared = await Promise.allSettled(dirs.map(dir => mkdir(dir, {recursive:true,mode:0o700})));
  const failed = prepared.find(result => result.status === 'rejected');
  if (failed) throw failed.reason;
  Object.assign(process.env, suiteDirs, {NODE_ENV:'test'});
  // Config/data/state follow each fixture HOME; mutable caches are suite-owned above. Retain the real user bus.
  for (const key of ['XDG_CONFIG_HOME','XDG_DATA_HOME','XDG_STATE_HOME']) delete process.env[key];
}

function survivingGroupPids(run) {
  if (process.platform !== 'linux') return null;
  const found=[];
  // Best-effort diagnostics must not reuse the async probe that failed to settle.
  for (const pid of readdirSync('/proc')) {
    if (!/^\d+$/.test(pid)) continue;
    try {
      const stat=readFileSync(`/proc/${pid}/stat`,'utf8'), fields=stat.slice(stat.lastIndexOf(')')+2).split(' ');
      if (Number(fields[2])===run.child.pid&&!['Z','X'].includes(fields[0])) found.push(Number(pid));
    } catch {}
  }
  return found;
}

async function finalizeSuite() {
  if (activeRun) {
    let survivingPids=null;
    try { survivingPids=survivingGroupPids(activeRun); } catch {}
    console.error('SUITE ROOTS RETAINED '+JSON.stringify({home:suiteHome,tmp:suiteRoot,setupLock:process.env.DALAN_SETUP_LOCK_DIR,processGroup:activeRun.child.pid,survivingPids,stopConfirmed:false}));
    return;
  }
  await Promise.all([suiteRoot,suiteHome].filter(Boolean).map(dir => rm(dir, {recursive:true,force:true})));
}

function signalRun(run, signal) {
  if (!run.child.pid) return false;
  try {
    if (process.platform === 'win32') return run.child.kill(signal);
    process.kill(-run.child.pid, signal);
    return true;
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
    return false;
  }
}

const settlementTimeoutMessage = 'segment process group did not stop before settlement deadline';

function assertSettlementTime(deadline) {
  if (performance.now() >= deadline) throw new Error(settlementTimeoutMessage);
}

async function groupIsRunning(run, deadline) {
  assertSettlementTime(deadline);
  // Windows does not create a process group here. Only the launched child is observable.
  if (process.platform === 'win32') return run.child.exitCode === null && run.child.signalCode === null;
  try { process.kill(-run.child.pid, 0); }
  catch (error) {
    assertSettlementTime(deadline);
    if (error.code === 'ESRCH') return false;
    // Darwin can report EPERM while a killed group is being reaped. Keep
    // ownership and retry within the deadline; permission denial is not absence.
    if (process.platform === 'darwin' && error.code === 'EPERM') return true;
    throw error;
  }
  assertSettlementTime(deadline);
  if (process.platform !== 'linux') return true;
  // Linux can retain nonexecuting orphan zombies after the leader has exited.
  // Check group membership, rather than mistaking those zombies for live work.
  for (const pid of await readdir('/proc')) {
    assertSettlementTime(deadline);
    if (!/^\d+$/.test(pid)) continue;
    let stat;
    try { stat = await readFile(`/proc/${pid}/stat`, 'utf8'); }
    catch (error) { if (error.code === 'ENOENT' || error.code === 'ESRCH') continue; throw error; }
    assertSettlementTime(deadline);
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    if (Number(fields[2]) === run.child.pid && !['Z', 'X'].includes(fields[0])) return true;
  }
  assertSettlementTime(deadline);
  return false;
}

async function awaitGroupStop(run) {
  const deadline = performance.now() + 5000;
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(settlementTimeoutMessage)), Math.max(0, deadline - performance.now()));
  });
  const observe = async () => {
    for (;;) {
      const running = await groupIsRunning(run, deadline);
      assertSettlementTime(deadline);
      if (!running) return;
      await delay(10);
    }
  };
  try {
    // Promise.race retains a rejection handler for a probe that settles late.
    await Promise.race([observe(), timeout]);
    assertSettlementTime(deadline);
  } finally {
    clearTimeout(timer);
  }
}

function interruptRun(run, signal) {
  // The shell can exit before its descendants. Retain this group's identity
  // until escalation finishes, even after the shell's close event.
  run.cleanup ??= (async () => {
    if (!signalRun(run, signal)) return;
    await delay(5000);
    if (signalRun(run, 'SIGKILL')) await awaitGroupStop(run);
  })();
}

if (invoked) for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(signal, () => {
    interrupted ??= signal;
    if (activeRun) interruptRun(activeRun, interrupted);
    for (const child of qualificationChildren) child.kill(interrupted);
  });
}

async function runCommand(command, { cwd = root, env = process.env, quiet = false, cpuFile = null, traceFile = null } = {}) {
  let executable = shell;
  let args = ['-c', command];
  if (cpuFile) {
    args = ['-q', '-f', '%U %S', '-o', cpuFile, executable, ...args];
    executable = timingTool;
  }
  if (traceFile) {
    args = ['-f', '--seccomp-bpf', '-qq', '-z', '-y', '-e', 'trace=open,openat,openat2', '-o', traceFile,
      '--', executable, ...args];
    executable = 'strace';
  }
  const child = spawn(executable, args, {
    cwd,
    env,
    stdio: quiet ? ['ignore', 'ignore', 'ignore'] : 'inherit',
    detached: process.platform !== 'win32'
  });
  const run = { child, cleanup: null };
  activeRun = run;
  if (interrupted) interruptRun(run, interrupted);
  let timeout;
  try {
    return await new Promise(resolve => {
      child.once('error', error => resolve({ code: null, signal: null, error }));
      child.once('close', (code, signal) => resolve({ code, signal }));
      timeout = setTimeout(() => {
        interruptRun(run, 'SIGTERM');
        resolve({ code: 124, signal: null, error: new Error(`segment timed out after ${segmentTimeoutMs}ms`) });
      }, segmentTimeoutMs);
    });
  } finally {
    clearTimeout(timeout);
    // Shell close only settles the leader. A signal during this probe can start
    // cleanup, which must then provide the final observation before ownership is released.
    try {
      if (child.pid && !run.cleanup && process.platform !== 'win32') signalRun(run, 'SIGKILL');
      if (child.pid && !run.cleanup) await awaitGroupStop(run);
    } catch (error) {
      if (!run.cleanup) throw error;
    }
    await run.cleanup;
    if (activeRun === run) activeRun = null;
  }
}

function exitStatus({ code, signal }) {
  return code ?? (signal ? signalStatus(signal) : 1);
}

const signalStatus = signal => 128 + (os.constants.signals[signal] ?? 1);

// skipCheck records a skipped group once, with the number of checks in it.
const countSkipped = checks => checks.reduce((sum, check) => sum + (check.count ?? 1), 0);

function failureSummary(results, total = results.length) {
  const failures = results.filter(result => result.exitCode !== 0 && result.exitCode !== 77);
  const skipped = results.filter(result => result.exitCode === 77);
  const skippedChecks = results.flatMap(result => (result.skippedChecks ?? []).map(check => ({ ...check, index: result.index })));
  const skippedCount = countSkipped(skippedChecks);
  return [
    `TEST SEGMENTS: ${results.length} total, ${results.length - failures.length - skipped.length} passed, ${failures.length} failed, ${skipped.length} skipped${skippedCount ? `, ${skippedCount} checks skipped` : ''}`,
    ...failures.map(result => `FAIL #${result.index}/${total} exit=${result.exitCode}: ${result.command}${result.error ? ` (${result.error.message})` : ''}`),
    ...skipped.map(result => `SKIP #${result.index}/${total}: ${result.command}`),
    ...skippedChecks.map(check => `SKIPPED CHECK #${check.index}/${total} count=${check.count ?? 1}: ${check.name} — ${check.reason}`)
  ].join('\n');
}

// Each segment gets its own report file in DALAN_TEST_SKIP_REPORT; skipCheck appends one JSON line per skipped check.
async function runSegment(command, verifyReads) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dalan-skips-'));
  const report = path.join(dir, 'skips.jsonl');
  try {
    const cpuFile = canProfileCpu ? path.join(dir, 'cpu') : null;
    const env = { ...process.env, DALAN_TEST_SKIP_REPORT: report };
    delete env.DALAN_TEST_PROFILE_JSONL;
    const traceFile = verifyReads ? path.join(dir, 'reads') : null;
    const result = await runCommand(command, { env, cpuFile, traceFile });
    if (traceFile && [0, 77].includes(exitStatus(result))) {
      try {
        const missing = verifyReads(await readFile(traceFile, 'utf8'));
        if (missing.length) throw new Error('source read outside the test dependency graph: ' + missing.join(', '));
      } catch (error) {
        return {...result, code:1, error, skippedChecks:[]};
      }
    }
    if (cpuFile) {
      const timing = await readFile(cpuFile, 'utf8').catch(() => '');
      const numbers = timing.trim().match(/^(\d+[.,]\d+) (\d+[.,]\d+)$/);
      if (numbers) {
        const [, user, system] = numbers.map(value => Number(value.replace(',', '.')));
        result.waited_cpu_ms = Math.round((user + system) * 1000);
      }
    }
    let text;
    try { text = await readFile(report, 'utf8'); }
    catch (error) {
      if (error.code === 'ENOENT') text = '';
      else {
        const status = exitStatus(result);
        return { ...result, code: status === 0 || status === 77 ? 1 : status,
          error: new Error(`unreadable skip report: ${error.code}`), skippedChecks: [] };
      }
    }
    const skippedChecks = [], malformedLines = [];
    for (const [offset, line] of text.split('\n').entries()) {
      if (!line) continue;
      try {
        const check = JSON.parse(line);
        if (!check || typeof check.name !== 'string' || typeof check.reason !== 'string' ||
            (check.count !== undefined && (!Number.isSafeInteger(check.count) || check.count < 1))) {
          malformedLines.push(offset + 1);
        } else skippedChecks.push(check);
      } catch { malformedLines.push(offset + 1); }
    }
    if (malformedLines.length) {
      const status = exitStatus(result);
      // Corrupt skip evidence is a failure, even when the child passed or skipped.
      // Do not echo report contents or parser messages into the summary.
      return {
        ...result, code: status === 0 || status === 77 ? 1 : status,
        error: new Error(`malformed skip report JSON at line(s): ${malformedLines.join(', ')}`),
        skippedChecks
      };
    }
    return { ...result, skippedChecks };
  } finally { if (!activeRun) await rm(dir, { recursive: true, force: true }); }
}

async function verifyFailureDoesNotShortCircuit() {
  const node = "'" + process.execPath.replaceAll("'", "'\"'\"'") + "'";
  const fixture = [
    `${node} -e 'process.exit(7)'`,
    `${node} -e 'require("node:fs").mkdirSync(process.env.DALAN_TEST_SKIP_REPORT)'`,
    `${node} -e 'process.stdout.write("later segment ran")'`,
    `${node} -e 'process.exit(9)'`
  ];
  const results = [];
  for (const [index, command] of fixture.entries()) {
    const result = await runSegment(command);
    if (index === 1) assert.equal(result.error?.message, 'unreadable skip report: EISDIR');
    results.push({ index: index + 1, command, exitCode: exitStatus(result) });
  }
  assert.deepEqual(results.map(result => result.exitCode), [7, 1, 0, 9]);
  const report = failureSummary(results);
  assert.match(report, /FAIL #1\/4 exit=7/);
  assert.match(report, /FAIL #2\/4 exit=1/);
  assert.match(report, /FAIL #4\/4 exit=9/);
  assert(!report.includes('FAIL #3/4'), 'passing fixture segment was reported as failed');
  console.log('PASS segment runner continues after command and unreadable skip report failures');
}


// Opt-in qualification only. Caller stages separate, reviewed worktrees with
// the identical commit and shared dependencies, and starts the parent inside its governor.
function selectedOrdinals(value, size) {
  assert(Array.isArray(value) && value.length > 0 &&
    value.every(n => Number.isSafeInteger(n) && n > 0 && n <= size), 'invalid manifest ordinal selection');
  assert.equal(new Set(value).size, value.length, 'duplicate manifest ordinal');
  return [...value];
}

export async function observeQualificationGovernor() {
  assert.equal(process.platform,'linux','qualification needs a shared Linux cgroup v2 governor');
  const entry = (await readFile('/proc/self/cgroup','utf8')).split('\n').find(line => line.startsWith('0::'));
  const cgroup = entry?.slice(3);
  assert(cgroup?.startsWith('/') && cgroup !== '/' && path.posix.normalize(cgroup) === cgroup,
    'qualification must run inside a dedicated owner cgroup');
  const dir = await realpath(path.join('/sys/fs/cgroup', cgroup));
  assert(dir.startsWith('/sys/fs/cgroup/'), 'cannot verify qualification governor directory');
  const values = await Promise.all(['cpu.max','memory.max','pids.max'].map(async key =>
    (await readFile(path.join(dir,key),'utf8')).trim()));
  assert(/^[1-9]\d* [1-9]\d*$/.test(values[0]) && values.slice(1).every(v => /^[1-9]\d*$/.test(v)),
    'qualification governor must have explicit CPU, memory and PID limits');
  return {cgroup,cpu_max:values[0],memory_max:values[1],pids_max:values[2]};
}

export function validateQualificationReceipts(records, ordinals, segments, manifestHash) {
  assert.equal(records.length, ordinals.length, 'missing or extra ordinal receipts');
  const remaining = new Set(ordinals);
  const runId = records[0]?.run_id;
  assert(typeof runId === 'string' && runId.length > 0, 'missing lane run identity');
  for (const row of records) {
    assert(row?.schema === 'dalan-test-segment-v1' && row.run_id === runId &&
      row.manifest_sha256 === manifestHash && row.total === segments.length, 'wrong lane or manifest receipt');
    assert(remaining.delete(row.segment), 'unexpected or duplicate ordinal receipt');
    assert.equal(row.command_sha256, digest(segments[row.segment-1]), 'wrong command at original ordinal');
    assert(Number.isSafeInteger(row.exit_code) && row.exit_code >= 0 && row.exit_code <= 255 &&
      Number.isSafeInteger(row.skipped_checks) && row.skipped_checks >= 0, 'invalid exit or skip evidence');
    assert(Number.isSafeInteger(row.wall_ms) && row.wall_ms >= 0 &&
      (row.waited_cpu_ms === null ? row.cpu_source === 'unavailable' :
        Number.isSafeInteger(row.waited_cpu_ms) && row.waited_cpu_ms >= 0 &&
        row.cpu_source === 'gnu_time_waited_children'), 'invalid timing evidence');
  }
  assert.equal(remaining.size, 0, 'missing original ordinal receipt');
  return runId;
}

const qualificationChildren = new Set();
export const runQualificationLane = async ({ name, checkout, network, ordinals, manifestHash, outputDir }) => {
  const log = path.join(outputDir,name + '.log');
  const profile = path.join(outputDir,name + '.jsonl');
  const file = await open(log,'wx',0o600);
  try {
    const args = [path.join(checkout,'scripts/test-segments.mjs'),'--ordinals',ordinals.join(','),
      '--manifest-sha256',manifestHash];
    // Loopback lanes keep identical ports available in independent network namespaces.
    // Run nested sandbox and external-network fixtures in the host lane instead.
    const loopback = network === 'loopback';
    const executable = loopback ? '/usr/bin/bwrap' : process.execPath;
    const argv = loopback ? ['--dev-bind','/','/','--unshare-net','--unshare-pid','--proc','/proc',
      '--die-with-parent','--',process.execPath,...args] : args;
    // Intentional process failures are covered by their exit and log receipts.
    // Core dumps are unrelated to the tests and can fill the staged checkout.
    const child = spawn('/bin/sh',['-c','ulimit -c 0 && exec "$@"','qualification-lane',executable,...argv],{
      cwd:checkout,env:{...process.env,DALAN_TEST_PROFILE_JSONL:profile},stdio:['ignore',file.fd,file.fd],
    });
    qualificationChildren.add(child);
    if (interrupted) child.kill(interrupted);
    let exit;
    try {
      exit = await new Promise((resolve,reject) => {
        child.once('error',reject);
        child.once('close',(code,signal)=>resolve({code,signal}));
      });
    } finally { qualificationChildren.delete(child); }
    const records = (await readFile(profile,'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    return {...exit,records};
  } finally { await file.close(); }
};

async function verifyCheckout(checkout, commit, manifestHash) {
  const git = (...args) => execFileSync('git',['-C',checkout,...args],{
    encoding:'utf8',env:{...process.env,GIT_OPTIONAL_LOCKS:'0'},
  }).trim();
  assert.equal(await realpath(git('rev-parse','--show-toplevel')),checkout,'not a Git checkout root');
  assert.equal(git('rev-parse','HEAD'),commit,'checkout is not at the approved commit');
  assert.equal(git('status','--porcelain','--untracked-files=all','--','.', ':(exclude)node_modules'),
    '', 'qualification checkout is dirty');
  assert.equal(digest(await readFile(path.join(checkout,'scripts/test-segments.json'))),manifestHash,'checkout manifest mismatch');
  try { return await realpath(path.join(checkout,'node_modules')); }
  catch(error) { if (error.code === 'ENOENT') return null; throw error; }
}

// The CLI always uses the actual governor and subprocess runner. Injection is
// only through this module API for disposable fixtures; it is not a CLI knob.
export async function runTestQualification(plan, {manifest,segments, sourceRoot=root,
  observeGovernor=observeQualificationGovernor, runLane=runQualificationLane} ) {
  assert(plan && Object.keys(plan).sort().join(',') === 'baseline_sha256,commit,expected,governor,lanes,manifest_sha256,output_dir',
    'invalid qualification plan fields');
  assert(typeof plan.commit === 'string' && /^[0-9a-f]{40}$/.test(plan.commit),'exact qualification commit required');
  assert(typeof plan.baseline_sha256 === 'string' && /^[0-9a-f]{64}$/.test(plan.baseline_sha256),
    'serial baseline identity required');
  assert(Array.isArray(plan.expected) && plan.expected.length===segments.length &&
    plan.expected.every(row=>Array.isArray(row) && row.length===2 && [0,77].includes(row[0]) &&
      Number.isSafeInteger(row[1]) && row[1]>=0), 'invalid expected segment outcomes');
  const manifestHash = digest(manifest);
  assert.equal(plan.manifest_sha256,manifestHash,'qualification manifest mismatch');
  assert(Array.isArray(plan.lanes) && plan.lanes.length >= 2 && plan.lanes.length <= 12,
    'qualification requires 2 to 12 reviewed lanes');
  assert(typeof plan.output_dir === 'string' && path.isAbsolute(plan.output_dir),'absolute fresh output directory required');
  const governor = await observeGovernor();
  assert.deepEqual(plan.governor,governor,'running governor differs from approved envelope');
  const source = await realpath(sourceRoot);
  const dependencyRoot = await verifyCheckout(source,plan.commit,manifestHash);
  const selected = new Set(), roots = [source], lanes = [];
  for (const [i,lane] of plan.lanes.entries()) {
    assert(lane && Object.keys(lane).sort().join(',') === 'network,ordinals,root','invalid reviewed lane');
    assert(['loopback','local','host'].includes(lane.network),'invalid lane network');
    assert(lane.network !== 'host' || !lanes.some(other=>other.network==='host'),
      'qualification permits one shared-network lane');
    assert(typeof lane.root === 'string' && path.isAbsolute(lane.root),'absolute staged worktree required');
    const checkout = await realpath(lane.root);
    assert(!roots.some(r=>r===checkout || r.startsWith(checkout+path.sep) || checkout.startsWith(r+path.sep)),
      'qualification worktrees must be separate');
    roots.push(checkout);
    assert.equal(await verifyCheckout(checkout,plan.commit,manifestHash),dependencyRoot,
      'lane dependencies differ from the source checkout');
    const ordinals = selectedOrdinals(lane.ordinals,segments.length);
    for (const n of ordinals) {
      assert(!selected.has(n),'ordinal appears in more than one reviewed lane');
      selected.add(n);
    }
    lanes.push({name:'lane-'+(i+1),checkout,network:lane.network,ordinals});
  }
  const exclusive = segments.map((_,i)=>i+1).filter(i=>!selected.has(i));
  const outputDir = path.join(await realpath(path.dirname(plan.output_dir)),path.basename(plan.output_dir));
  assert(!roots.some(checkout=>outputDir===checkout || outputDir.startsWith(checkout+path.sep)),
    'qualification evidence must be outside the worktrees');
  await mkdir(outputDir,{mode:0o700}); // exclusive; never append to previous evidence
  const runIds = new Set(), records = [], failures = [];
  const run = async spec => {
    try {
      const result = await runLane({...spec,manifestHash,outputDir});
      const id = validateQualificationReceipts(result.records,spec.ordinals,segments,manifestHash);
      assert(!runIds.has(id),'lane run identity repeats');
      runIds.add(id);
      records.push(...result.records);
      if (result.code !== 0 || result.signal || result.records.some(r=>r.exit_code!==0 && r.exit_code!==77))
        failures.push(spec.name + ': lane failed');
    } catch(error) { failures.push(spec.name + ': ' + error.message); }
  };
  await Promise.all(lanes.map(run));
  // Do not run unreviewed commands alongside another lane.
  if (!interrupted && exclusive.length > 0) await run({name:'serial',checkout:source,ordinals:exclusive});
  if (records.length !== segments.length) failures.push('combined coverage incomplete');
  try { assert.deepEqual(await observeGovernor(),governor,'governor changed during qualification'); }
  catch(error) { failures.push(error.message); }
  for (const checkout of roots) {
    try {
      assert.equal(await verifyCheckout(checkout,plan.commit,manifestHash),dependencyRoot,
        'dependencies changed during qualification');
    } catch(error) { failures.push(error.message); }
  }
  records.sort((a,b)=>a.segment-b.segment);
  for (const row of records) {
    const [exit, skipped] = plan.expected[row.segment-1];
    if (row.exit_code!==exit || row.skipped_checks!==skipped) failures.push('outcome differs from serial baseline at ordinal '+row.segment);
  }
  if (interrupted) failures.push('qualification interrupted');
  const runId = randomUUID();
  const result = {ok:failures.length===0,commit:plan.commit,run_id:runId,manifest_sha256:manifestHash,
    baseline_sha256:plan.baseline_sha256,governor,
    parallel_lanes:lanes.map(({network,ordinals})=>({network,ordinals})),serial_ordinals:exclusive,records,failures};
  if (result.ok) {
    const rows = records.map(row=>JSON.stringify({...row,lane_run_id:row.run_id,run_id:runId}));
    await writeFile(path.join(outputDir,'segments.jsonl'),rows.join('\n')+'\n',{flag:'wx',mode:0o600});
  }
  await writeFile(path.join(outputDir,'qualification.json'),JSON.stringify(result,null,2)+'\n',{flag:'wx',mode:0o600});
  return result;
}

async function main() {
  const requested = process.argv.slice(2);
  const fullSelfTest = requested.length === 1 && requested[0] === '--self-test';
  if (fullSelfTest || (requested.length === 1 && requested[0] === '--summary-self-test')) {
    await verifyFailureDoesNotShortCircuit();
    if (fullSelfTest) await import('./test-segments-test.mjs');
    return;
  }
  const manifest = await readFile(segmentFile, 'utf8');
  const segments = JSON.parse(manifest);
  const pkg = JSON.parse(await readFile(packageFile, 'utf8'));
  assert(Array.isArray(segments) && segments.length > 0, 'test segment list must be a non-empty array');
  assert(segments.every(command => typeof command === 'string' && command.trim()), 'test segments must contain non-empty command strings');
  assert.equal(pkg.scripts.test?.split(' && ').at(-1), 'node scripts/test-segments.mjs', 'npm test must use the sequential runner');

  const args = process.argv.slice(2);
  if (args.length === 2 && args[0] === '--qualification-plan') {
    const { assertTestPerformance } = await import('./check-test-performance.mjs');
    assertTestPerformance();
    const result = await runTestQualification(JSON.parse(await readFile(args[1],'utf8')), {manifest,segments});
    console.log(JSON.stringify({ok:result.ok, receipt_count:result.records.length, failures:result.failures}));
    if (!result.ok) process.exitCode = 1;
    return;
  }
  let ordinals = segments.map((_,i)=>i+1);
  let graph, verifyReads;
  const full = args.length === 1 && args[0] === '--full';
  const pr = args.length === 2 && args[0] === '--pr-base';
  const exactOrdinals = args[0] === '--ordinals';
  const hostedShard = exactOrdinals && !profilePath;
  const hostedBase = hostedShard ? process.env.DALAN_TEST_DEPENDENCY_PR_BASE : undefined;
  let traceOrdinals;
  if (!full && !pr && args.length) {
    assert(args.length === 4 && args[0] === '--ordinals' && args[2] === '--manifest-sha256' &&
      /^[1-9]\d*(?:,[1-9]\d*)*$/.test(args[1]),
    'use --full, --pr-base SHA, --ordinals N,N --manifest-sha256 SHA or --qualification-plan FILE');
    assert.equal(args[3],digest(manifest),'ordinal manifest mismatch');
    ordinals = selectedOrdinals(args[1].split(',').map(Number),segments.length);
  }
  if ((!full && !profilePath && !exactOrdinals) || hostedBase) {
    if (existsSync(path.join(root, '.git')) && existsSync(path.join(root, 'scripts/test-affected.mjs'))) {
      const { planAffectedOrdinals, readTestChanges } = await import('./test-affected.mjs');
      const changes = readTestChanges(root, hostedBase || (pr ? args[1] : undefined));
      const {manifest_sha256: manifestSha256} = JSON.parse(await readFile(path.join(root,'scripts/test-qualification-policy.json'),'utf8'));
      const reviewedFixtures = JSON.parse(await readFile(path.join(root,'scripts/test-affected.json'),'utf8'));
      const canTrace = process.platform === 'linux' && !shellOverride &&
        spawnSync('strace', ['-f', '-qq', '-e', 'trace=none', '--', '/bin/true'], {stdio:'ignore'}).status === 0;
      const plan = planAffectedOrdinals({
        manifest, manifestSha256, changes, reviewedFixtures, root: canTrace ? root : undefined,
      });
      if (canTrace) graph = plan.graph;
      if (exactOrdinals) {
        if (graph) traceOrdinals = new Set(plan.ordinals);
        console.log(`SHARD READ DIAGNOSTICS: ${plan.reason}, ${traceOrdinals?.size ?? 0} traced candidates`);
      } else {
        ordinals = plan.ordinals;
        console.log(`TEST SELECTION: ${plan.selection} (${plan.reason}), ${ordinals.length}/${segments.length} segments`);
      }
    } else {
      console.log(`TEST SELECTION: full (no-verifiable-checkout), ${segments.length}/${segments.length} segments`);
    }
  }
  // Explicit full audits keep their dependency checks. PR shards use the
  // same graph eligibility as the prior affected/full PR path.
  if ((full || (hostedShard && !hostedBase)) && process.env.DALAN_TEST_VERIFY_DEPENDENCIES === '1') {
    const {buildTestDependencies} = await import('./test-dependencies.mjs');
    graph ??= buildTestDependencies(root, segments);
  }
  if (graph) ({untrackedTestReads: verifyReads} = await import('./test-dependencies.mjs'));
  const results = [];
  const profile = profilePath ? { runId: randomUUID(), manifest: digest(manifest) } : null;
  for (const index of ordinals) {
    const command = segments[index-1];
    console.log(`\n=== SEGMENT ${index}/${segments.length}: ${command} ===`);
    if (interrupted) {
      results.push({ index, command, exitCode: signalStatus(interrupted) });
      break;
    }
    const segmentStart = performance.now();
    const reachable = traceOrdinals && !traceOrdinals.has(index) || graph?.unresolved.includes(index)
      ? null : graph?.bySegment.get(index);
    const result = await runSegment(command,
      reachable ? trace => verifyReads(trace, root, reachable) : undefined);
    const exitCode = exitStatus(result);
    const seconds = (performance.now() - segmentStart) / 1000;
    results.push({ index, command, exitCode, error: result.error, seconds, skippedChecks: result.skippedChecks });
    if (profile) {
      const record = {
        schema: 'dalan-test-segment-v1', run_id: profile.runId, manifest_sha256: profile.manifest,
        segment: index, total: segments.length, command_sha256: digest(command),
        exit_code: exitCode, skipped_checks: countSkipped(result.skippedChecks ?? []),
        wall_ms: Math.round(seconds * 1000), waited_cpu_ms: result.waited_cpu_ms ?? null,
        cpu_source: result.waited_cpu_ms === undefined ? 'unavailable' : 'gnu_time_waited_children',
      };
      try { await appendFile(profilePath, JSON.stringify(record) + '\n', { mode: 0o600 }); }
      catch { console.error(`Could not record test profile for segment ${index}`); }
    }
    console.log(`=== SEGMENT ${index}/${segments.length}: ${exitCode === 77 ? 'SKIP' : exitCode === 0 ? (result.skippedChecks.length ? `PASS, ${countSkipped(result.skippedChecks)} check(s) SKIPPED` : 'PASS') : `FAIL exit=${exitCode}`} === ${seconds.toFixed(3)}s`);
    if (interrupted) break;
  }

  const report = failureSummary(results,segments.length);
  console.log(`\n${report}`);
  const slowest = results
    .filter(result => typeof result.seconds === 'number')
    .sort((a, b) => b.seconds - a.seconds || a.index - b.index)
    .slice(0, 20);
  if (slowest.length > 0) {
    console.log('SLOWEST SEGMENTS:');
    for (const result of slowest) {
      console.log(`#${result.index}/${segments.length} ${result.seconds.toFixed(3)}s: ${result.command}`);
    }
  }
  if (interrupted) process.exitCode = signalStatus(interrupted);
  else if (results.some(result => result.exitCode !== 0 && result.exitCode !== 77)) process.exitCode = 1;
}

// Register the finalizer and signal handlers before allocating any suite state.
// Read before any segment runs; compared after the last. Each qualification lane runs this runner in its own checkout and guards it.
const callerGitBefore = invoked && !qualificationRequested ? callerGitIdentity(root) : null;
if (invoked) try {
  // The qualification parent only coordinates. Allocate a private HOME and
  // short socket paths once in each lane, as in the original serial run.
  if (!qualificationRequested) await initializeSuite();
  if (interrupted) process.exitCode = signalStatus(interrupted);
  else await main();
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  await finalizeSuite();
  const changed = callerGitChanges(callerGitBefore, callerGitBefore && callerGitIdentity(root));
  if (changed.length) {
    console.error(`SUITE CHANGED THE CALLER REPOSITORY'S GIT CONFIG ${callerGitBefore.file}: ${changed.join('; ')}. A test ran git against this `+
      'checkout instead of its fixture repository. Every commit made from this checkout now carries the wrong setting until it is reset with git config.');
    process.exitCode ||= 1;
  }
  if (interrupted && !process.exitCode) process.exitCode = signalStatus(interrupted);
}
