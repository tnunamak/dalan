import { readEnv } from './env.mjs';
import fs from 'node:fs';
import {resolvePreparedNodeModules} from './prepared-node-modules.mjs';
import {resolveGuestNpmMount} from './prepared-env.mjs';
import {resolvePreparedGoModules} from './prepared-go-modules.mjs';
import {resolvePreparedPnpm} from './prepared-pnpm.mjs';
import path from 'node:path';
import {prepareHostReceipts,assertHostReceiptIsolation,readVerifiedHostStop,sealHostNotStarted} from './host-budget-receipts.mjs';
import {credentialIsolationRefusal} from './host-credential-isolation.mjs';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash, randomUUID } from 'node:crypto';
import { normalizeFirstPartyBuild } from './delegated-build-output-cache.mjs';

// The fixed production unit reserves one active envelope per Unix user.
// The 4 GiB memory ceiling covers the heaviest measured suite-class workload. The metric is the cgroup's peak, which counts page cache and
// tmpfs pages, so it runs well above the largest single process: a vitest suite on my-two-cents peaked at 2.2 GiB (1.2 GiB resident) on
// 2026-11-26, and the full suite at over 3.1 GiB when stopped. One unit runs per user at a time.
export const HOST_BUDGET_CEILINGS = Object.freeze({ cpu_ms: 1800000, wall_ms: 1800000, memory_bytes: 16 * 1024 ** 3, processes: 1024, disk_write_bytes: 4 * 1024 ** 3, output_bytes: 8 * 1024 ** 2 });
// The 512 MiB disk ceiling (the tmpfs also holds the candidate copy) covers a cold Go build: the build cache of a mid-size module
// (clawmeter: 143 MB cached, about the same again in $WORK) did not fit in 256 MiB, measured 2026-11-26. A check asks for what it needs.
// A workload the kernel OOM-killed is not restarted at once: the same workload
// on the same unit fails fast with reason "oom" until this delay passes, so a
// caller's restart loop cannot re-kill it second after second. The production
// unit is shared by every job of a Unix user, so the key includes the workload:
// one job's memory kill must not fail another job's check.
export const HOST_CHECK_OOM_RETRY_DELAY_MS = 60_000;
export const HOST_CHECK_BUSY_WAIT_MS = 120_000;
const oomKilledReservations = new Map();
let processUnitSuffix;
const minima = { cpu_ms: 50, wall_ms: 100, memory_bytes: 128 * 1024 ** 2, processes: 16, disk_write_bytes: 1024 ** 2, output_bytes: 1024 };
const service = fileURLToPath(new URL('./host-budget-service.mjs', import.meta.url));
const stopRecorder = fileURLToPath(new URL('./host-budget-stop.mjs', import.meta.url));
const cgroupReader = fileURLToPath(new URL('./host-cgroup.mjs', import.meta.url));
const processSignaler = fileURLToPath(new URL('./signal-sandbox-processes.py', import.meta.url));

export function resolveHostStopEvidence(receipts, pipeStop) {
  const evidence=receipts?readVerifiedHostStop({receiptDir:receipts.receiptDir,checkRunId:receipts.checkRunId}):pipeStop;
  if(!evidence) return null;
  return {...evidence,verified:evidence.verified===true&&Array.isArray(evidence.remaining_pids)&&evidence.remaining_pids.length===0};
}

export function parseHostBudget(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 6) throw new Error('host_budget requires cpu_ms, wall_ms, memory_bytes, processes, disk_write_bytes, output_bytes');
  const result = {};
  for (const key of Object.keys(HOST_BUDGET_CEILINGS)) {
    if (!Number.isSafeInteger(value[key]) || value[key] < minima[key] || value[key] > HOST_BUDGET_CEILINGS[key]) throw new Error(`invalid host_budget.${key}: expected ${minima[key]}..${HOST_BUDGET_CEILINGS[key]}`);
    result[key] = value[key];
  }
  for(const key of ['memory_bytes','disk_write_bytes']) if(result[key]%4096!==0) throw new Error(`invalid host_budget.${key}: expected a multiple of 4096`);
  return result;
}

const propertyArg = value => '"' + value.replaceAll('%', '%%').replaceAll('\\', '\\\\').replaceAll('"', '\\"') + '"';

// The withheld-file manifest has no fixed size cap: it travels as bounded
// pages after the config line, never inside the 64 KiB serialized config.
// The service reassembles it and proves count + digest before any launch,
// so a truncated or altered manifest fails closed instead of unmasking.
export function maskManifestPages(maskPaths) {
  const pages=[]; let page=[], bytes=16;
  for(const name of maskPaths) {
    const size=Buffer.byteLength(JSON.stringify(name))+1;
    if(page.length&&bytes+size>16384){pages.push(JSON.stringify({maskPage:page}));page=[];bytes=16;}
    page.push(name); bytes+=size;
  }
  if(page.length) pages.push(JSON.stringify({maskPage:page}));
  return {manifest:{count:maskPaths.length,pages:pages.length,
    sha256:createHash('sha256').update(maskPaths.join('\n')).digest('hex')},pages};
}

export const provesHostNotStarted = ({ spawnError, pid, stopped }) => !!(spawnError && !pid && !stopped);

function markOomKilledReservation(key, at) {
  for (const [reservation, killedAt] of oomKilledReservations) if (at - killedAt >= HOST_CHECK_OOM_RETRY_DELAY_MS) oomKilledReservations.delete(reservation);
  oomKilledReservations.set(key, at);
}

// Nothing was launched: the caller marks the check failed with reason "oom"
// instead of handing the same workload back to the kernel that just killed it.
function deferredOomReservation({ unit, budgets, killedAt, at }) {
  return { unit, dependencies: null, exit: { code: 125 }, budgets, usage: null, usage_complete: false, bytes: Buffer.alloc(0), phases: [],
    error: `oom: ${unit} was kernel-killed and is not restarted at once (retry after ${Math.ceil((killedAt + HOST_CHECK_OOM_RETRY_DELAY_MS - at) / 1000)}s)`,
    stop: { verified: false, reason: 'oom', service_result: 'oom-kill', invocation_id: null, remaining_pids: null, oom_kill: null },
    notStarted: true, timedOut: false, cancelled: false, truncated: false, duration_ms: 0 };
}

function hostCheckBusyWaitMs() {
  const override = process.env.NODE_ENV === 'production' ? undefined : process.env.HOST_CHECK_BUSY_WAIT_MS;
  const value = override === undefined || override === '' ? NaN : Number(override);
  return Number.isSafeInteger(value) && value >= 0 ? Math.min(value, HOST_CHECK_BUSY_WAIT_MS) : HOST_CHECK_BUSY_WAIT_MS;
}

async function waitForHostAdmission(until, cancelled) {
  while (!cancelled()) {
    const remaining = until - performance.now();
    if (remaining <= 0) return;
    await delay(Math.min(50, Math.ceil(remaining)));
  }
}

const busyBeforeStart = Symbol('busyBeforeStart');
const NOTIFICATION_DEADLINE_MS = 5000;
// host-budget-storage.py reports progress at most every 100 ms. A progress frame
// without output is about 200 bytes at the budget ceilings; 512 leaves headroom.
const PROGRESS_FRAME_INTERVAL_MS = 100;
const PROGRESS_FRAME_BYTES = 512;

// Toolchain directories and binaries from prepared-env.mjs#resolveToolchain: read-only binds at absolute paths, never over the sandbox's own tree.
function normalizeToolchain(toolchain) {
  const binds=toolchain?.binds??[], pathDirs=toolchain?.pathDirs??[];
  const safe=value=>typeof value==='string'&&path.isAbsolute(value)&&path.posix.normalize(value)===value&&!value.includes('\0')&&!value.includes(':');
  const reserved=['/budget/workspace','/budget/cache','/budget/tmp','/budget/home','/workspace','/cache','/tmp','/home/worker','/proc','/dev','/runtime','/cgroup','/etc','/usr','/lib','/lib64','/bin'];
  if(!Array.isArray(binds)||!Array.isArray(pathDirs)||binds.length>32||pathDirs.length>32) throw new Error('invalid toolchain');
  for(const bind of binds) {
    const destOk=safe(bind?.dest)&&(bind.dest.startsWith('/budget/bin/')?/^\/budget\/bin\/[A-Za-z0-9._+-]+$/.test(bind.dest):!reserved.some(r=>bind.dest===r||bind.dest.startsWith(r+'/')));
    if(!safe(bind?.host)||!destOk||!fs.existsSync(bind.host)) throw new Error('invalid toolchain');
  }
  if(!pathDirs.every(safe)) throw new Error('invalid toolchain');
  return {binds:binds.map(({host,dest})=>({host,dest})),pathDirs:[...pathDirs]};
}

// Why a unit that stopped sent no receipt. A line that starts "bwrap: " is the sandbox's own: a check's output never
// reaches this stream, only the outer supervisor and the bwrap that it starts write to it.
export function supervisorFailure(invalidResponse, stderr) {
  const sandbox = !invalidResponse && /^bwrap: .*$/m.exec(stderr)?.[0];
  if (sandbox) return `host preparation failed: the sandbox did not start (${sandbox.slice(0, 200)}); run dalan doctor for the repair`;
  return `host preparation failed: ${invalidResponse ? 'invalid supervisor response' : 'supervisor exited without a receipt'}`;
}

export async function runHostBudget(options) {
  let spawned=false, waitStarted, busyRetries=0;
  const cancelled = options.cancelled ?? (() => false);
  const busyWait = hostCheckBusyWaitMs();
  try {
    for (;;) {
      const result = await runHostBudgetAttempt(options,()=>{spawned=true;});
      if (!result[busyBeforeStart]) return busyRetries ? {...result,busy_retries:busyRetries} : result;
      delete result[busyBeforeStart];
      // Governed callers wait once in the fair queue, not in competing native retry
      // loops. A busy reply is not a stop proof, even when no guest bytes arrived.
      if(options.singleAttempt) {
        // systemd refused a unit name that another process holds. The seal proves that this attempt can never start any more.
        const sealed=!result.notStarted&&options.checkRunId&&options.receiptDir?sealHostNotStarted(options):null;
        if(sealed?.notStarted) return {...result,notStarted:true,stop:{verified:true,remaining_pids:[],reason:'host_not_started'},check_busy:true,busy_retries:0};
        return result.notStarted ? {...result,check_busy:true,busy_retries:0} :
          {...result,error:'host budget stop unverified: native admission returned busy without an exact stop receipt'};
      }
      waitStarted ??= performance.now();
      const deadline = waitStarted + busyWait;
      await waitForHostAdmission(Math.min(deadline,performance.now()+1000+Math.random()*2000),cancelled);
      if (cancelled()) return {...result,cancelled:true,busy_retries:busyRetries};
      if (performance.now() >= deadline) {
        return {...result,check_busy:true,error:`${result.error} (waited ${Math.round(performance.now()-waitStarted)} ms)`,busy_retries:busyRetries};
      }
      busyRetries++;
    }
  } catch(error) { if(spawned) error.hostInvoked=true;throw error; }
}

// Every immutable attempt checks its original inputs immediately before the
// cache lookup. Ordinary runs and owner setup keep their existing semantics.
export function resolveHostPreparedInputs(dir,{setupCache=null,executionInputSha256=null,verifyDependencyInputs}={},
  {resolveNode=resolvePreparedNodeModules,resolvePnpm=resolvePreparedPnpm,resolveGo=resolvePreparedGoModules}={}) {
  if(setupCache!==null)return {dependencies:null,goModules:null,baseLockfileVerified:false};
  const pinned=executionInputSha256!==null;
  if(pinned&&verifyDependencyInputs?.(dir)!==true)
    throw Object.assign(new Error('setup_input_unverified: original dependency inputs were not verified'),{code:'setup_input_unverified'});
  const dependencies=resolveNode(dir)??resolvePnpm(dir), goModules=resolveGo(dir);
  return {dependencies,goModules,baseLockfileVerified:pinned&&!!(dependencies||goModules)};
}

async function runHostBudgetAttempt({ dir, budgets, phases, firstPartyBuild, maskPaths = [], sourceExemptions = [], executionInputSha256 = null, verifyDependencyInputs, checkRunId, receiptDir, setupCache = null, setupMaxBytes = null, preparedEnv = null, companionMount = null, changedFilesFile = null, toolchain = null, cancelled = () => false, onStarted, onOutputStarted, seat = 0, enabled = readEnv('DALAN_HOST_CHECKS') === '1', now = () => performance.now() }, onSpawned) {
  if (!enabled) throw new Error('host_execution_disabled: set DALAN_HOST_CHECKS=1 to opt in');
  if (process.platform !== 'linux') throw new Error(`host budget backend unavailable on ${process.platform}`);
  budgets = parseHostBudget(budgets);
  // A setup run (prepared-env.mjs) is its own single phase, on the base commit, with the network on and /cache on the owner's disk.
  if (setupCache !== null && (typeof setupCache !== 'string' || !path.isAbsolute(setupCache) || preparedEnv || firstPartyBuild !== undefined || executionInputSha256 !== null || sourceExemptions.length ||
      !(Number.isSafeInteger(setupMaxBytes) && setupMaxBytes > 0)))
    throw new Error('invalid host setup run');
  const validOrder = Array.isArray(phases) && (
    (setupCache !== null && phases.length === 1 && phases[0]?.name === 'setup') ||
    (setupCache === null && phases.length === 1 && phases[0]?.name === 'check') ||
    (setupCache === null && phases.length === 2 && phases[0]?.name === 'install' && phases[1]?.name === 'check'));
  const validArgv = phase => Array.isArray(phase.argv) && typeof phase.argv[0] === 'string' &&
    phase.argv[0].trim().length > 0 && phase.argv.every(arg => typeof arg === 'string' && !arg.includes('\0'));
  // Bound the serialized plan instead of inventing a separate argument-count limit.
  if (!validOrder || !phases.every(validArgv) || Buffer.byteLength(JSON.stringify(phases)) > 65536)
    throw new Error('invalid host phases');
  if (executionInputSha256!==null&&(typeof executionInputSha256!=='string'||!(/^[a-f0-9]{64}$/.test(executionInputSha256))||
      maskPaths.length||sourceExemptions.length))
    throw new Error('host_execution_input_attestation_unavailable');
  if (executionInputSha256!==null&&phases.length!==1) throw new Error('verification_install_unsupported');
  const receipts=prepareHostReceipts({checkRunId,receiptDir});
  const workingDir=fs.realpathSync(dir);
  // Setup sees the bare base commit: no prepared tree is mounted, and the guest skips the dependency-input checks.
  const {dependencies,goModules,baseLockfileVerified}=resolveHostPreparedInputs(workingDir,{setupCache,executionInputSha256,verifyDependencyInputs});
  const tools=normalizeToolchain(toolchain);
  const npmMount=resolveGuestNpmMount(process.execPath);
  if (toolchain && Object.hasOwn(toolchain, 'guestNpmMount') && toolchain.guestNpmMount!==npmMount)
    throw new Error('setup_toolchain_unverified: npm mount changed after verification');
  if(preparedEnv!==null&&(typeof preparedEnv?.treePath!=='string'||!path.isAbsolute(preparedEnv.treePath))) throw new Error('invalid prepared environment');
  if(companionMount!==null&&(typeof companionMount?.hostPath!=='string'||!path.isAbsolute(companionMount.hostPath)||!/^\/companions\/[A-Za-z0-9._-]+$/.test(companionMount.sandboxPath))) throw new Error('invalid companion mount');
  if(changedFilesFile!==null&&(typeof changedFilesFile!=='string'||!path.isAbsolute(changedFilesFile)||setupCache!==null)) throw new Error('invalid changed-files list');
  const protectedPaths=['node_modules','package.json','package-lock.json','pnpm-lock.yaml','pnpm-workspace.yaml','go.mod','go.sum',...Object.keys(dependencies?.workspaces??{}).flatMap(name=>[`${name}/node_modules`,`${name}/package.json`]),...Object.keys(dependencies?.local_files??{})];
  const overlaps=(a,b)=>a===b||a.startsWith(b+'/')||b.startsWith(a+'/');
  const rebuild=firstPartyBuild===undefined ? null : normalizeFirstPartyBuild(firstPartyBuild);
  if(rebuild) {
    const roots=Object.keys(dependencies?.workspaces??{});
    if(rebuild.output_paths.some(name=>!roots.some(root=>name.startsWith(root+'/'))||
      [...protectedPaths,...maskPaths,...sourceExemptions.map(e=>e.path)].some(p=>overlaps(name,p))))
      throw new Error('first_party_build_output_outside_workspace');
    phases=[...phases.slice(0,-1),{name:'build',argv:rebuild.argv},phases.at(-1)];
    if(Buffer.byteLength(JSON.stringify(phases))>65536) throw new Error('invalid host phases');
  }
  for(const name of [...maskPaths,...sourceExemptions.map(entry=>entry.path)]) {
    if(typeof name!=='string'||!name||path.posix.normalize(name)!==name||name.startsWith('/')||name==='..'||name.startsWith('../')||protectedPaths.some(p=>overlaps(name,p))) throw new Error('dependencies_invalid: overlay overlaps dependency inputs');
  }
  if(dependencies) for(const entry of sourceExemptions) {
    const host=fs.realpathSync(entry.hostPath);
    for(const treePath of [dependencies.treePath,...dependencies.workspaceTrees.map(tree=>tree.treePath)]) {
      const tree=fs.realpathSync(treePath);
      if(host===tree||host.startsWith(tree+path.sep)||tree.startsWith(host+path.sep)) throw new Error('dependencies_invalid: overlay exposes dependency tree');
    }
  }
  // Every host path the sandbox mounts, and the checkout it copies in (host-budget-storage.py). None may be or hold the owner
  // home or the publisher credential; otherwise nothing launches and the check is not run (v3 Amendment 3, item 3).
  const isolation=credentialIsolationRefusal([
    ...['/usr','/lib','/lib64','/etc/alternatives'].filter(name=>fs.existsSync(name)).map(name=>['system directory',name]),
    ['checkout',workingDir],['runtime',process.execPath],...(npmMount===null?[]:[['npm install',npmMount]]),
    ...[service,fileURLToPath(new URL('./host-budget-storage.py',import.meta.url)),fileURLToPath(new URL('./host-budget-seccomp.py',import.meta.url)),
      fileURLToPath(new URL('./host-budget-content-digest.py',import.meta.url))].map(file=>['Dalan supervisor',file]),
    ...(dependencies?[dependencies.treePath,...dependencies.workspaceTrees.map(tree=>tree.treePath)]:[]).map(tree=>['prepared dependency tree',tree]),
    ...(goModules?[['prepared Go module cache',goModules.treePath]]:[]),
    ...tools.binds.map(bind=>['toolchain',bind.host]),
    ...(preparedEnv?[['prepared environment',preparedEnv.treePath]]:[]),...(companionMount?[['companion file',companionMount.hostPath]]:[]),...(changedFilesFile?[['changed-files list',changedFilesFile]]:[]),
    ...(setupCache!==null?[['setup cache',setupCache]]:[]),
    ...sourceExemptions.map(entry=>['source exemption',entry.hostPath])]);
  if(isolation) throw new Error(isolation);
  if(receipts) {
    assertHostReceiptIsolation(receipts.receiptDir,[workingDir,'/usr','/lib','/lib64','/etc/alternatives',process.execPath,
      ...(npmMount===null?[]:[npmMount]),service,stopRecorder,
      cgroupReader,processSignaler,
      fileURLToPath(new URL('./host-budget-storage.py',import.meta.url)),fileURLToPath(new URL('./host-budget-seccomp.py',import.meta.url)),
      ...(executionInputSha256?[fileURLToPath(new URL('./host-budget-content-digest.py',import.meta.url))]:[]),
      ...sourceExemptions.map(entry=>entry.hostPath),...(dependencies?[dependencies.treePath,...dependencies.workspaceTrees.map(tree=>tree.treePath)]:[]),...(goModules?[goModules.treePath]:[]),
      ...tools.binds.map(bind=>bind.host),...(preparedEnv?[preparedEnv.treePath]:[]),...(companionMount?[companionMount.hostPath]:[]),...(changedFilesFile?[changedFilesFile]:[])]);
  }
  const maskManifest = maskManifestPages(maskPaths);
  const config = { dir: workingDir, budgets, phases, maskPaths: [], maskManifest: maskManifest.manifest, sourceExemptions, dependencies, goModules, toolchain: tools,
    ...(setupCache!==null?{setupCache:fs.realpathSync(setupCache),setupMaxBytes}:{}),...(preparedEnv?{preparedEnv:{treePath:fs.realpathSync(preparedEnv.treePath)}}:{}),...(companionMount?{companion:{hostPath:fs.realpathSync(companionMount.hostPath),sandboxPath:companionMount.sandboxPath}}:{}),...(changedFilesFile?{changedFilesFile:fs.realpathSync(changedFilesFile)}:{}), ...(rebuild?{firstPartyOutputPaths:rebuild.output_paths}:{}), node: process.execPath, npmMount, ...(receipts?{receipts}:{}),
    ...(executionInputSha256?{executionInputSha256}:{}) };
  const serialized = JSON.stringify(config);
  if (Buffer.byteLength(serialized) > 65536) throw new Error('host budget configuration exceeds 64 KiB');
  const properties = [
    'Type=exec', 'Nice=10', `MemoryMax=${budgets.memory_bytes}`, 'MemorySwapMax=0', `TasksMax=${budgets.processes}`,
    'CPUQuota=100%', 'CPUQuotaPeriodSec=10ms', `RuntimeMaxSec=${budgets.wall_ms}ms`,
    'KillMode=control-group', 'KillSignal=SIGKILL', 'TimeoutStopSec=1s', 'SendSIGKILL=yes', 'OOMPolicy=continue',
    'LimitCORE=0', 'UMask=0077',
    `ExecStopPost=${[process.execPath, stopRecorder,...(receipts?['--check-run-id',receipts.checkRunId,'--receipt-dir',receipts.receiptDir]:[])].map(propertyArg).join(' ')}`,
  ];
  // Only a process started with NODE_ENV=production uses the fixed unit. Any other process (a test, a bare script run) uses
  // the suffix its suite set, or else a unit of its own, so it can never occupy the unit the live bridge needs.
  const suffix = process.env.NODE_ENV === 'production' ? undefined : (process.env.DALAN_HOST_CHECK_UNIT_SUFFIX || (processUnitSuffix ??= `proc-${process.pid}-${randomUUID()}`));
  if (suffix && !/^[a-zA-Z0-9-]{1,80}$/.test(suffix)) throw new Error('invalid DALAN_HOST_CHECK_UNIT_SUFFIX');
  if (!Number.isSafeInteger(seat) || seat < 0 || seat > 999) throw new Error('invalid host check seat');
  // The first seat keeps the name that other bridge processes also reserve. Each further check beside it has its own (src/checker-lane.mjs).
  const base = `dot-bridge-host-check${suffix ? '-' + suffix : ''}`, unit = `${base}${seat ? `-seat-${seat + 1}` : ''}.service`;
  const oomKey = `${base}#${createHash('sha256').update(JSON.stringify({ dir: workingDir, phases, budgets })).digest('hex')}`;
  const oomKilledAt = oomKilledReservations.get(oomKey);
  if (oomKilledAt !== undefined && now() - oomKilledAt < HOST_CHECK_OOM_RETRY_DELAY_MS) return deferredOomReservation({ unit, budgets, killedAt: oomKilledAt, at: now() });
  const args = ['--user', '--quiet', '--wait', '--pipe', '--collect', `--unit=${unit}`, ...properties.map(p => `--property=${p}`), '--', process.execPath, service];
  const started=performance.now();
  const child = spawn('/usr/bin/systemd-run', args, { stdio: ['pipe', 'pipe', 'pipe'] });
  onSpawned();
  child.stdin.write(serialized+'\n'+(maskManifest.pages.length?maskManifest.pages.join('\n')+'\n':''));
  let buffer = '', message = null, stopped = null, pid = null, stderr = '', invalidResponse = false;
  let callbackError = null, cancellationSent = false, cpuExceeded = false, setupDiskExceeded = false, childClosed = false;
  const pendingNotifications = new Set();
  const launched = [];
  const partial = new Map();
  let partialUsage = null;
  const cancel = () => { if (!childClosed && !cancellationSent) { cancellationSent = true; child.stdin.write('cancel\n'); } };
  const notify = (kind, callback, phase) => {
    if (!callback) return;
    const event = { pid, unit, phase };
    let timer;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`host ${kind} notification timed out`)), NOTIFICATION_DEADLINE_MS);
    });
    const invoke = async () => callback(event);
    const notification = Promise.race([invoke(), deadline])
      .catch(error => {
        callbackError ??= error instanceof Error ? error : new Error(`host ${kind} notification failed`, { cause: error });
        cancel();
      }).finally(() => {
        clearTimeout(timer);
        pendingNotifications.delete(notification);
      });
    pendingNotifications.add(notification);
  };
  // Trusted supervisor messages only: guest stdout/stderr never reach this pipe
  // directly. Still cap transport before parsing, including a broken supervisor.
  // Output appears once in partial frames and once in the final receipt. The
  // supervisor also sends a usage frame every 100 ms for the whole run, even
  // when the check is silent, so the allowance grows with the wall budget.
  const transportCap = budgets.output_bytes * 3 + Math.ceil(budgets.wall_ms / PROGRESS_FRAME_INTERVAL_MS) * PROGRESS_FRAME_BYTES + 1048576;
  let received = 0;
  child.stdout.on('data', chunk => {
    received += chunk.length;
    if (received > transportCap) { cancel(); return; }
    buffer += chunk.toString('utf8');
    for (;;) {
      const end = buffer.indexOf('\n');
      if (end < 0) break;
      const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
      try {
        const event = JSON.parse(line);
        if (event.event === 'pid') pid = event.pid;
        if (event.event === 'started' && phases.some(p => p.name === event.phase)) {
          launched.push(event.phase);
          notify('start', onStarted, event.phase);
        }
        if (event.event === 'output_started') notify('output', onOutputStarted, event.phase);
        if (event.event === 'partial' && launched.includes(event.phase)) {
          const chunks = partial.get(event.phase) ?? [];
          chunks.push(Buffer.from(event.output, 'base64'));
          partial.set(event.phase, chunks);
          partialUsage = event.usage;
        }
        if (event.event === 'result') {
          // Both supervisors report here; EOF cleanup cannot undo an observed limit.
          cpuExceeded ||= event.result?.error === 'budget exceeded: cpu';
          setupDiskExceeded ||= event.result?.error === 'budget exceeded: setup disk';
          message = event.result;
        }
        if (event.event === 'stopped') stopped = event.stop;
      } catch { invalidResponse = true; }
    }
  });
  child.stderr.on('data', chunk => { if (stderr.length < 8192) stderr += chunk.toString('utf8').slice(0, 8192 - stderr.length); });
  child.stdin.on('error', () => {});
  const poll = setInterval(() => { if (cancelled()) cancel(); }, 50);
  const exit = await new Promise(resolve => {
    const finish = result => { childClosed = true; resolve(result); };
    child.once('error', e => finish({ code: null, error: e.message }));
    child.once('close', (code, signal) => finish({ code, signal }));
  });
  clearInterval(poll);
  child.stdin.end();
  await Promise.all(pendingNotifications);
  if (callbackError) throw callbackError;
  // ExecStopPost runs after systemd has killed/reaped every process in the unit,
  // even on OOM, RuntimeMaxSec, or loss of the main supervisor. No PID sweep or
  // application TTL can certify a still-running tree as stopped.
  const stopEvidence=resolveHostStopEvidence(receipts,stopped);
  // A clean service-manager exit and the exact durable stop can stand in for the final pipe frame.
  // The check's outcome still comes from the supervisor result, never from a receipt that only proves cessation.
  if(!stopped&&message&&exit.code===0&&!exit.signal&&stopEvidence?.kind==='stop'&&stopEvidence.verified)
    stopped={result:'success'};
  const stop = { verified: stopEvidence?.verified === true, reason: stopEvidence?.verified ? 'systemd_control_group_stopped' : 'service_stop_not_observed', service_result: stopped?.result ?? null, invocation_id: stopEvidence?.invocationId ?? stopped?.invocation_id ?? null, remaining_pids: stopEvidence?.remaining_pids ?? stopped?.remaining_pids ?? null, oom_kill: stopped?.oom_kill ?? null };
  if ((stopped?.oom_kill ?? 0) > 0 || stopped?.result === 'oom-kill') markOomKilledReservation(oomKey, now());
  // Recognize only the systemd admission refusal, with no supervisor bytes or stop evidence.
  // Never use this diagnosis to mark a started check stopped or retry it.
  const busy = Number.isInteger(exit.code) && exit.code !== 0 && !exit.signal && received === 0 && !stopEvidence &&
    stderr.includes('Failed to start transient service unit:') && stderr.includes('already loaded or has a fragment file');
  let error = cpuExceeded ? 'budget exceeded: cpu' : setupDiskExceeded ? 'budget exceeded: setup disk' : message?.error ?? null;
  if (stopped?.oom_kill > 0 || stopped?.result === 'oom-kill') error = 'budget exceeded: memory';
  else if (stopped?.result === 'timeout') error = 'budget exceeded: wall';
  else if (stopped && !message) {
    error = stopped.result === 'signal' ? 'supervisor interrupted' : supervisorFailure(invalidResponse, stderr);
  } else if (!stopped) {
    const admissionReason = busy ? 'transient service unit already loaded or has a fragment file' :
      exit.error ? 'could not launch the service manager' : 'service unavailable';
    error = pid ? 'host budget stop unverified: no service stop receipt' : `host budget admission failed: ${admissionReason}`;
  }
  if (stopped && !stop.verified) error = 'host budget stop unverified';
  const phaseResults = launched.map(name => {
    const p = (message?.phases ?? []).find(result => result.name === name);
    return p ? { ...p, bytes: Buffer.from(p.output, 'base64'), stop } : { name, exit: { code: 125 }, output: '', bytes: Buffer.concat(partial.get(name) ?? []), stop };
  });
  const bytes = Buffer.concat(phaseResults.map(p => p.bytes)).subarray(0, budgets.output_bytes);
  const notStarted=provesHostNotStarted({spawnError:exit.error,pid,stopped}); // stderr is not trusted for this decision.
  const usage = message?.usage ? { ...partialUsage, ...message.usage } : partialUsage;
  return { ...(busy ? {[busyBeforeStart]:true} : {}), unit, ...(baseLockfileVerified?{baseLockfileVerified:true}:{}), ...(executionInputSha256?{executionInputSha256:typeof message?.executionInputSha256==='string'&&/^[a-f0-9]{64}$/.test(message.executionInputSha256)?message.executionInputSha256:null}:{}), dependencies: dependencies ? {lock_sha256:dependencies.lock_sha256,manifest_sha256:dependencies.manifest_sha256,runtime:dependencies.runtime,...(dependencies.kind?{kind:dependencies.kind,workspace_yaml_sha256:dependencies.workspace_yaml_sha256}:{}),...(dependencies.workspaces?{workspaces:dependencies.workspaces}:{})} : null, go_modules: goModules ? {go_mod_sha256:goModules.go_mod_sha256,go_sum_sha256:goModules.go_sum_sha256,runtime:goModules.runtime} : null, exit: error ? { code: 125 } : message?.exit ?? { code: 125 }, error, budgets, usage, usage_complete: !!message?.usage && !!message?.phases?.length && stopped?.result !== 'timeout' && !stopped?.oom_kill, bytes, phases: phaseResults, stop, notStarted, timedOut: error === 'budget exceeded: wall', cancelled: !!message?.cancelled, truncated: error === 'budget exceeded: output', duration_ms: Math.round(performance.now()-started) };
}
