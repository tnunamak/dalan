// Lent runs: a run is a durable record of one command the bridge started for one worker, held in its own transient systemd
// unit. The bridge keeps no process handle: it writes intent first, launches, and later reconciles from kept evidence
// (exit.json from the wrapper, the manager's Result, the owner's cancel record). A run survives a bridge restart and ends by
// itself (RuntimeMaxSec is enforced by the manager). Recovery never relaunches.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { LentError, DEFAULT_ISOLATION } from './lent-env.mjs';
import { publisherCredentialDirs } from './publisher-credential.mjs';

export const TERMINAL = new Set(['succeeded', 'failed', 'cancelled', 'timed_out', 'lost']);
const ACTIVE = ['preparing', 'starting', 'working', 'stopping'];
export const CAPS = Object.freeze({ perWorker: 3, perBridge: 6, queueDepth: 8 });
export const RETENTION = Object.freeze({ logMs: 3 * 86_400_000, rowMs: 30 * 86_400_000, perRunBytes: 256 * 1024 ** 2, totalBytes: 5 * 1024 ** 3 });
const WRAPPER = fileURLToPath(new URL('./lent-wrapper.mjs', import.meta.url));
const sha256 = value => createHash('sha256').update(value).digest('hex');
const canonical = value => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  return JSON.stringify(value) ?? 'null';
};
// Maps an environment's isolation choice to systemd-run properties. The defaults add nothing, so existing setups launch
// exactly as before. ProtectHome=tmpfs hides the owner's home directories behind an empty tmpfs; the run's own directory
// (which usually lives under that home) is bound back in so its sources, log and out/ stay reachable and writable.
// Programs the run needs (the node that starts the wrapper, Dalan's own code, and the environment's PATH entries) often
// live under the home too (nvm, mise, a user npm prefix), so they are bound back read-only; "-" skips a missing path.
export function isolationProperties(isolation, runDir, readOnly = []) {
  const { home, network } = { ...DEFAULT_ISOLATION, ...(isolation ?? {}) };
  const properties = [];
  if (home === 'hidden') {
    properties.push('ProtectHome=tmpfs', `BindPaths=${runDir}`);
    for (const dir of [...new Set(readOnly.filter(d => typeof d === 'string' && path.isAbsolute(d) && !/\s/.test(d)))]) properties.push(`BindReadOnlyPaths=-${dir}`);
  }
  if (network === 'off') properties.push('PrivateNetwork=yes');
  return properties;
}
// Credentials only the owner's publisher holds (v3:467: workers never get them). The user service manager passes its own environment
// to every unit, and that environment can carry an ssh agent socket or a GitHub token, so a lent run unsets these whatever its
// isolation. An owner who names one in the environment's own variables or env files chose to lend it, and keeps it.
export const PUBLISHER_CREDENTIAL_ENV = Object.freeze(['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', 'GH_CONFIG_DIR',
  'SSH_AUTH_SOCK', 'SSH_ASKPASS', 'GIT_ASKPASS']);
export const maskedCredentials = (env = {}) => PUBLISHER_CREDENTIAL_ENV.filter(key => !Object.hasOwn(env ?? {}, key));
export const credentialMaskProperties = (env = {}) => { const keys = maskedCredentials(env); return keys.length ? [`UnsetEnvironment=${keys.join(' ')}`] : []; };
// The directories a hidden-home run must still read: the node install (bin's parent), Dalan's package root and each PATH entry.
export function programDirs(nodePath, wrapper, pathValue = '') {
  const real = file => { try { return fs.realpathSync(file); } catch { return file; } };
  const node = path.dirname(path.dirname(real(nodePath)));
  const pkg = path.dirname(path.dirname(real(wrapper)));
  return [node, pkg, ...String(pathValue ?? '').split(':').filter(Boolean)];
}
export const runId = ({ requestId, tool, schemaHash, key }) => sha256(canonical([requestId, tool, schemaHash, key])).slice(0, 16);
const iso = ms => new Date(ms).toISOString();
const run = (file, args, { timeoutMs = 15_000 } = {}) => new Promise(resolve => {
  execFile(file, args, { timeout: timeoutMs, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => resolve({ ok: !error, stdout, stderr: String(stderr ?? '').slice(0, 400), code: error?.code }));
});

// The only code that talks to systemd. Tests substitute a fake for the pure-logic cases and use this one for the real ones.
export function createSystemd({ unitSuffix = process.env.DALAN_HOST_CHECK_UNIT_SUFFIX } = {}) {
  if (unitSuffix && !/^[a-zA-Z0-9-]{1,80}$/.test(unitSuffix)) throw new Error('invalid DALAN_HOST_CHECK_UNIT_SUFFIX');
  let available;
  return {
    unitName: id => `dalan-run-${unitSuffix ? `${unitSuffix}-` : ''}${id}.service`,
    async available() {
      if (available === undefined) available = (await run('systemctl', ['--user', 'show-environment'], { timeoutMs: 5000 })).ok && fs.existsSync('/usr/bin/systemd-run');
      return available;
    },
    async launch({ unit, properties, env, cwd, argv }) {
      const args = ['--user', '--quiet', `--unit=${unit.replace(/\.service$/, '')}`, `--working-directory=${cwd}`,
        ...properties.map(p => `--property=${p}`), ...Object.entries(env).map(([k, v]) => `--setenv=${k}=${v}`), '--', ...argv];
      const result = await run('/usr/bin/systemd-run', args, { timeoutMs: 20_000 });
      if (!result.ok) throw new LentError('launch_failed', `systemd-run failed: ${result.stderr.trim().slice(0, 200)}`);
    },
    async show(unit) {
      const result = await run('systemctl', ['--user', 'show', unit, '-p', 'LoadState', '-p', 'ActiveState', '-p', 'Result', '-p', 'ExecMainStatus']);
      if (!result.ok) return null;
      return Object.fromEntries(result.stdout.split('\n').filter(Boolean).map(line => { const at = line.indexOf('='); return [line.slice(0, at), line.slice(at + 1)]; }));
    },
    async stop(unit) { return (await run('systemctl', ['--user', 'stop', '--no-block', unit])).ok; },
    async resetFailed(unit) { await run('systemctl', ['--user', 'reset-failed', unit]); },
  };
}

export function createLentRuns({ store, root, environments, source, systemd = createSystemd(), now = () => Date.now(), log = () => {}, wrapper = WRAPPER, nodePath = process.execPath, reconcileMs = 30_000 }) {
  const db = store.db;
  db.exec(`CREATE TABLE IF NOT EXISTS lent_runs(
    id TEXT PRIMARY KEY, worker TEXT NOT NULL, request_id TEXT NOT NULL, tool TEXT NOT NULL, schema_hash TEXT NOT NULL,
    idempotency_key TEXT NOT NULL, inputs_digest TEXT NOT NULL, args_digest TEXT NOT NULL, argv TEXT NOT NULL, env_name TEXT NOT NULL,
    env_version TEXT, unit TEXT, dir TEXT NOT NULL, state TEXT NOT NULL, cause TEXT, resources TEXT NOT NULL, wall_ms INTEGER NOT NULL,
    sources TEXT NOT NULL, plan TEXT NOT NULL, created_at TEXT NOT NULL, started_at TEXT, ended_at TEXT, exit_code INTEGER, signal TEXT,
    cancel_requested_at TEXT, manager_result TEXT, manifest_sha256 TEXT, purged_at TEXT);
    CREATE INDEX IF NOT EXISTS lent_runs_state ON lent_runs(state);
    CREATE INDEX IF NOT EXISTS lent_runs_request ON lent_runs(request_id);`);
  // Existing runs retain their receipts and can still be followed. Do not guess which epoch started one.
  for (const [name, type] of [['claim_id', 'TEXT'], ['claim_epoch', 'INTEGER'], ['claim_wall_until_ms', 'INTEGER'], ['claim_output_bytes', 'INTEGER NOT NULL DEFAULT 0'], ['claim_live_seen_ms', 'INTEGER'], ['isolation', 'TEXT']]) {
    if (!db.prepare("SELECT 1 FROM pragma_table_info('lent_runs') WHERE name=?").get(name)) db.exec(`ALTER TABLE lent_runs ADD COLUMN ${name} ${type}`);
  }
  const row = id => db.prepare('SELECT * FROM lent_runs WHERE id=?').get(id);
  // Permit one missed reconcile, not the whole wall limit on a cached working row. The flag authorizes no new epoch.
  const holdingClaim = () => db.prepare(`SELECT 1 FROM lent_runs r JOIN assignments a USING (request_id)
    WHERE r.request_id=? AND r.worker=? AND r.claim_id=? AND r.claim_epoch=? AND r.state='working'
      AND a.status='claimed' AND a.cancelled_at IS NULL AND r.cancel_requested_at IS NULL
      AND r.claim_wall_until_ms>? AND r.claim_live_seen_ms>=? LIMIT 1`);
  store.lentRunHoldingClaim = claim => {
    if (claim.state !== 'active' || !claim.request_id || !claim.worker || !claim.claim_id || !Number.isSafeInteger(claim.epoch)) return false;
    const t = now();
    return !!holdingClaim().get(claim.request_id, claim.worker, claim.claim_id, claim.epoch, t, t - 2 * reconcileMs);
  };
  const recordClaimWork = (r, { managerActive = false } = {}) => {
    if (r.state !== 'working' || r.cancel_requested_at || !r.claim_id || !Number.isSafeInteger(r.claim_epoch) || !(now() < r.claim_wall_until_ms)) return;
    let bytes = 0;
    try { const stat = fs.lstatSync(path.join(r.dir, 'out.log')); if (stat.isFile()) bytes = stat.size; } catch { /* no output yet */ }
    const grew = bytes > r.claim_output_bytes;
    if (grew) db.prepare('UPDATE lent_runs SET claim_output_bytes=max(claim_output_bytes,?) WHERE id=?').run(bytes, r.id);
    if (!managerActive && !grew) return;
    // This is work independently confirmed by the manager or newly observed output, not a poll from the agent.
    // Never let the command revive a revoked claim or fail run reconciliation because its old holder is gone.
    try {
      // Check the old grant/evidence before publishing fresh evidence: an expired active row cannot be revived.
      if (store.recordLentRunClaimWork?.(r.request_id, r.claim_id, r.claim_epoch, r.worker))
        db.prepare('UPDATE lent_runs SET claim_live_seen_ms=? WHERE id=?').run(now(), r.id);
    }
    catch (error) { log({ kind: 'lent_claim_activity_refused', run_id: r.id, reason: error.code ?? 'claim_not_current' }); }
  };
  const runDir = id => path.join(root, id);
  const setState = (id, state, fields = {}) => {
    const keys = Object.keys(fields);
    db.prepare(`UPDATE lent_runs SET state=?${keys.map(k => `,${k}=?`).join('')} WHERE id=?`).run(state, ...keys.map(k => fields[k]), id);
  };
  const count = (sql, ...args) => db.prepare(sql).get(...args).n;
  const marks = ACTIVE.map(() => '?').join(',');
  let chain = Promise.resolve();
  const serial = fn => { const next = chain.then(fn, fn); chain = next.catch(() => {}); return next; };

  // ---- start -------------------------------------------------------------------------------------------------------
  // `plan` is everything needed to build and launch the command later, with no secret in it: argv template already resolved
  // to paths, the sources to materialize (frozen), the environment's name.
  function start({ worker, requestId, claim, tool, schemaHash, key, argsDigest, argv, envName, resources = [], wallMs, sources = {}, sourceFacts = {}, stillCurrent }) {
    const id = runId({ requestId, tool, schemaHash, key });
    const env = environments.environment(envName);
    const inputs = sha256(canonical({ args: argsDigest, sources: sourceFacts, env: envName, version: env.version, argv }));
    const existing = row(id);
    if (existing) {
      if (existing.inputs_digest !== inputs) throw new LentError('idempotency_conflict', 'this idempotency key already started a run with different inputs');
      return { run_id: id, state: existing.state, replayed: true };
    }
    if (count(`SELECT count(*) n FROM lent_runs WHERE worker=? AND state IN (${marks})`, worker, ...ACTIVE) >= CAPS.perWorker) throw busy('worker', worker);
    if (count(`SELECT count(*) n FROM lent_runs WHERE state IN (${marks})`, ...ACTIVE) >= CAPS.perBridge) throw busy('bridge');
    if (count("SELECT count(*) n FROM lent_runs WHERE state='queued'") >= CAPS.queueDepth) throw busy('queue');
    const dir = runDir(id);
    // The run id is deterministic. A directory without its row means the database was restored from before this start: the command
    // may already have run, so fail closed and never launch it again under the same key.
    if (fs.existsSync(dir)) throw new LentError('launch_unconfirmed', 'a run with this key left files here but has no record (a restored database?); the owner can look in the runs directory under the bridge data directory, and a new key is safe only after the owner confirms it did not run');
    fs.mkdirSync(path.join(dir, 'out'), { recursive: true, mode: 0o700 });
    for (const [name, frozen] of Object.entries(sources)) if (frozen.patch !== undefined) { fs.mkdirSync(path.join(dir, 'inputs'), { recursive: true, mode: 0o700 }); fs.writeFileSync(path.join(dir, 'inputs', `${name}.patch`), frozen.patch, { mode: 0o600 }); }
    const frozenRecord = Object.fromEntries(Object.entries(sources).map(([name, frozen]) => [name, source.record(frozen)]));
    db.prepare(`INSERT INTO lent_runs(id,worker,request_id,tool,schema_hash,idempotency_key,inputs_digest,args_digest,argv,env_name,env_version,dir,state,resources,wall_ms,sources,plan,created_at,claim_id,claim_epoch,isolation)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'queued',?,?,?,?,?,?,?,?)`)
      .run(id, worker, requestId, tool, schemaHash, key, inputs, argsDigest, JSON.stringify(argv), envName, env.version, dir, JSON.stringify(resources), wallMs ?? env.limits.wall_ms, JSON.stringify(frozenRecord), JSON.stringify({ argv }), iso(now()), claim?.claim_id ?? null, claim?.epoch ?? null, JSON.stringify({ ...DEFAULT_ISOLATION, ...(env.isolation ?? {}) }));
    pending.set(id, { sources, stillCurrent });
    setImmediate(() => advance().catch(error => log({ kind: 'lent_advance_failed', error: String(error.message).slice(0, 200) })));
    return { run_id: id, state: 'queued' };
  }
  const busy = (what, who) => {
    const holder = db.prepare(`SELECT id,worker,created_at FROM lent_runs WHERE state IN (${marks}) ORDER BY created_at LIMIT 1`).get(...ACTIVE);
    return new LentError('busy', `too many runs (${what}${who ? ` ${who}` : ''}); ${holder ? `oldest running: ${holder.id} (${holder.worker}, since ${holder.created_at})` : 'retry later'}`);
  };
  const launching = new Set(); // runs whose launch() is in flight in this process: reconcile leaves them alone
  const pending = new Map(); // id -> {sources, stillCurrent}: in-memory, lost on restart (then the run is requeued only if it never launched)

  // ---- advance: queued -> preparing -> starting -> working -----------------------------------------------------------------
  const heldResources = () => {
    const held = new Set();
    for (const r of db.prepare(`SELECT resources FROM lent_runs WHERE state IN (${marks})`).all(...ACTIVE)) for (const name of JSON.parse(r.resources)) held.add(name);
    return held;
  };
  const advance = () => serial(async () => {
    // One scan: a resource held by a running or earlier-queued run stays blocked for every later run in the same scan.
    const blocked = heldResources();
    for (const next of db.prepare("SELECT id,worker,resources FROM lent_runs WHERE state='queued' ORDER BY created_at, rowid").all()) {
      const needs = JSON.parse(next.resources);
      const skip = needs.some(n => blocked.has(n));
      for (const n of needs) blocked.add(n);
      if (skip) continue;
      if (count(`SELECT count(*) n FROM lent_runs WHERE state IN (${marks})`, ...ACTIVE) >= CAPS.perBridge) break;
      if (count(`SELECT count(*) n FROM lent_runs WHERE worker=? AND state IN (${marks})`, next.worker, ...ACTIVE) >= CAPS.perWorker) continue;
      setState(next.id, 'preparing');
      launching.add(next.id);
      launch(next.id).finally(() => launching.delete(next.id)).catch(error => log({ kind: 'lent_launch_failed', run_id: next.id, error: String(error.message).slice(0, 200) }));
    }
  });
  async function launch(id) {
    const r = row(id), dir = r.dir;
    const fail = (cause, error) => { finish(id, 'failed', { cause, ended_at: iso(now()) }); log({ kind: 'lent_run_failed', run_id: id, cause, error: String(error?.message ?? error).slice(0, 200) }); advance().catch(() => {}); };
    const cancelled = () => { finish(id, 'cancelled', { cause: 'cancelled_before_launch', ended_at: iso(now()) }); advance().catch(() => {}); };
    let env, plan, held;
    const measured = {};
    try {
      env = environments.environment(r.env_name);
      // The environment the run was admitted with is the one it runs with; a rotated secret changes what the mask must hide.
      if (r.env_version && env.version !== r.env_version) throw Object.assign(new Error('the environment changed after the run was admitted'), { code: 'environment_changed' });
      plan = JSON.parse(r.plan);
      held = pending.get(id);
      const sources = held?.sources ?? {};
      for (const [name, frozen] of Object.entries(sources)) measured[name] = await source.materialize(frozen, path.join(dir, 'src', name), { stillCurrent: held.stillCurrent, worker: r.worker });
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true, mode: 0o700 });
    } catch (error) { pending.delete(id); return row(id).cancel_requested_at ? cancelled() : fail(['source_changed', 'source_unreachable', 'environment_changed'].includes(error.code) ? error.code : 'prepare_failed', error); }
    pending.delete(id);
    // A cancel that arrived while the sources were being prepared wins: nothing is launched.
    if (row(id).cancel_requested_at) return cancelled();
    // The claim is judged again at the launch boundary, after every await that prepared the checkouts.
    if (held?.stillCurrent && !held.stillCurrent()) return fail('source_changed', new Error('the claim changed while the checkouts were prepared'));
    // What was actually measured (repository, commit, tree, patch digest) goes into the record the manifest copies.
    db.prepare('UPDATE lent_runs SET sources=? WHERE id=?').run(JSON.stringify(Object.fromEntries(Object.entries(JSON.parse(row(id).sources)).map(([name, frozen]) => [name, { ...frozen, measured: measured[name] ?? null }]))), id);
    const argv = plan.argv.map(item => typeof item === 'string' ? item : item.checkout ? path.join(dir, 'src', item.checkout) : item.out ? path.join(dir, 'out') : '');
    // The wrapper refuses to run the command if the requested isolation did not take effect inside the unit (fail closed):
    // a user service manager without user-namespace rights logs "proceeding without" and runs the unit unconfined.
    const isolation = { ...DEFAULT_ISOLATION, ...(env.isolation ?? {}) };
    // The publisher credential folders that exist here are covered whatever the isolation (v3:571): the command never reads them.
    const hide = publisherCredentialDirs().filter(dir => { try { return fs.statSync(dir).isDirectory(); } catch { return false; } });
    const expect = { ...(isolation.home === 'hidden' || isolation.network === 'off'
      ? { isolation, home: os.homedir(), home_dev: fs.statSync(os.homedir()).dev } : {}), unset: maskedCredentials(env.env), ...(hide.length ? { hide } : {}) };
    fs.writeFileSync(path.join(dir, 'launch.json'), JSON.stringify({ argv, cwd: path.join(dir, 'src'), ...(expect ? { expect } : {}) }), { mode: 0o600 });
    fs.closeSync(fs.openSync(path.join(dir, 'out.log'), 'a', 0o600));
    const unit = systemd.unitName(id);
    // Intent first, guarded: only a run that is still preparing and not cancelled may take the launch.
    // Persist a conservative bound at launch intent, not at restart/reconciliation.
    if (db.prepare("UPDATE lent_runs SET state='starting', unit=?, env_version=?, claim_wall_until_ms=? WHERE id=? AND state='preparing' AND cancel_requested_at IS NULL").run(unit, env.version, now() + r.wall_ms, id).changes !== 1) return cancelled();
    const limits = env.limits;
    const properties = ['Type=exec', `RuntimeMaxSec=${Math.ceil(r.wall_ms / 1000)}`, `MemoryMax=${limits.memory_bytes}`, `TasksMax=${limits.tasks}`, `CPUWeight=${limits.cpu_weight}`,
      `Nice=${limits.nice}`, 'KillMode=control-group', 'TimeoutStopSec=10s', 'UMask=0077', 'OOMPolicy=continue',
      ...isolationProperties(env.isolation, dir, programDirs(nodePath, wrapper, env.env?.PATH)), ...credentialMaskProperties(env.env)];
    try {
      await systemd.launch({ unit, properties, env: { ...env.env, DALAN_RUN_OUT: path.join(dir, 'out'), DALAN_RUN_ID: id }, cwd: path.join(dir, 'src'), argv: [nodePath, wrapper, path.join(dir, 'launch.json')] });
    } catch (error) {
      // A failed systemd-run proves nothing started only when the manager says the unit does not exist. Otherwise leave the row at
      // `starting`: reconcile decides from evidence, and the resource stays held.
      const shown = await systemd.show(unit);
      if (shown && shown.LoadState === 'not-found') return fail('launch_failed', error);
      log({ kind: 'lent_launch_uncertain', run_id: id, error: String(error?.message).slice(0, 200) });
      return;
    }
    if (row(id).state === 'starting') setState(id, 'working', { started_at: iso(now()) });
    else if (!row(id).started_at) db.prepare('UPDATE lent_runs SET started_at=? WHERE id=?').run(iso(now()), id);
    recordClaimWork(row(id), { managerActive: true });
    // A cancel that arrived while the unit was being created stops the unit that now exists.
    if (row(id).cancel_requested_at) { if (row(id).state === 'working') setState(id, 'stopping'); await systemd.stop(unit); }
  }

  // ---- terminal: manifest, cleanup ---------------------------------------------------------------------------------------
  function listOut(dir) {
    const out = [], base = path.join(dir, 'out');
    const walk = rel => {
      for (const entry of fs.readdirSync(path.join(base, rel), { withFileTypes: true })) {
        const p = path.join(rel, entry.name);
        if (entry.isDirectory()) walk(p);
        else if (entry.isFile()) {
          const full = path.join(base, p), stat = fs.statSync(full);
          out.push({ path: p, bytes: stat.size, sha256: stat.size <= 256 * 1024 ** 2 ? hashFile(full) : null });
        }
        if (out.length >= 500) return;
      }
    };
    try { walk(''); } catch { /* an empty or unreadable out/ lists nothing */ }
    return out;
  }
  const hashFile = file => {
    const hash = createHash('sha256'), fd = fs.openSync(file, 'r'), buffer = Buffer.alloc(1 << 20);
    try { for (let n; (n = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0;) hash.update(buffer.subarray(0, n)); } finally { fs.closeSync(fd); }
    return hash.digest('hex');
  };
  function finish(id, state, fields) {
    const current = row(id);
    if (!current || TERMINAL.has(current.state)) return;
    // A real terminal transition is the last evidence. The ordinary silence window resumes from here.
    recordClaimWork(current, { managerActive: !!fields.ended_at && state !== 'lost' });
    setState(id, state, fields);
    const done = row(id);
    try {
      const log = path.join(done.dir, 'out.log');
      const manifest = { run_id: id, worker: done.worker, request_id: done.request_id, tool: done.tool, args_digest: done.args_digest, argv_digest: sha256(done.argv),
        environment: done.env_name, environment_version: done.env_version, isolation: done.isolation ? JSON.parse(done.isolation) : { ...DEFAULT_ISOLATION }, sources: JSON.parse(done.sources), state, cause: done.cause, exit_code: done.exit_code, signal: done.signal,
        started_at: done.started_at, ended_at: done.ended_at, captured_at: iso(now()),
        out_log_bytes: fs.existsSync(log) ? fs.statSync(log).size : 0, out_log_sha256: fs.existsSync(log) ? hashFile(log) : sha256(''), files: listOut(done.dir) };
      const text = JSON.stringify(manifest, null, 1);
      fs.writeFileSync(path.join(done.dir, 'manifest.json'), text, { mode: 0o400, flag: 'wx' });
      db.prepare('UPDATE lent_runs SET manifest_sha256=? WHERE id=?').run(sha256(text), id);
    } catch (error) { if (error.code !== 'EEXIST') log({ kind: 'lent_manifest_failed', run_id: id, error: String(error.message).slice(0, 200) }); }
    // The checkout is not evidence; the manifest records what it measured.
    try { fs.rmSync(path.join(done.dir, 'src'), { recursive: true, force: true }); } catch { /* best effort */ }
    advance().catch(() => {});
  }

  // ---- reconcile ---------------------------------------------------------------------------------------------------------
  const readExit = dir => { try { return JSON.parse(fs.readFileSync(path.join(dir, 'exit.json'), 'utf8')); } catch { return null; } };
  async function reconcile(id) {
    const r = row(id);
    if (!r || TERMINAL.has(r.state) || r.state === 'queued') return r;
    if (r.state === 'preparing' || launching.has(id)) return r; // owned by this process's launch(); recover() requeues it after a restart
    const shown = r.unit ? await systemd.show(r.unit) : null;
    const exit = readExit(r.dir);
    // Unknown is not absent: keep the unit/resource reserved. A wrapper exit, however, ends claim keepalive.
    if (r.unit && shown === null) {
      if (exit) db.prepare('UPDATE lent_runs SET claim_live_seen_ms=NULL WHERE id=?').run(id);
      else recordClaimWork(row(id));
      return row(id);
    }
    const loaded = shown && shown.LoadState !== 'not-found';
    const activeNow = loaded && ['active', 'activating', 'deactivating', 'reloading'].includes(shown.ActiveState);
    const managerResult = loaded && shown.Result && shown.Result !== 'success' ? shown.Result : r.manager_result;
    if (managerResult && managerResult !== r.manager_result) db.prepare('UPDATE lent_runs SET manager_result=? WHERE id=?').run(managerResult, id);
    const ended = iso(now());
    // The wrapper's exit record is not the end of the unit: wait until the manager says it is inactive before the resource is freed.
    if (activeNow && exit && !exit.wrapper_terminated) return row(id);
    if (exit && !exit.wrapper_terminated) {
      const cancelled = r.cancel_requested_at && (exit.signal || exit.code !== 0);
      finish(id, cancelled ? 'cancelled' : exit.code === 0 ? 'succeeded' : 'failed', { exit_code: exit.code, signal: exit.signal, ended_at: exit.ended_at ?? ended, ...(exit.signal && !cancelled ? { cause: 'signal' } : {}) });
    } else if (activeNow && r.cancel_requested_at) {
      // A stop intent is durable: whenever the unit is observable and a cancel was asked for, the stop is (re)issued. It is idempotent.
      if (r.state !== 'stopping') setState(id, 'stopping');
      await systemd.stop(r.unit);
      return row(id);
    } else if (activeNow) {
      if (r.state === 'starting') setState(id, 'working', { started_at: r.started_at ?? ended });
      const live = row(id);
      recordClaimWork(live, { managerActive: true });
      return live;
    } else if (r.cancel_requested_at) finish(id, 'cancelled', { exit_code: exit?.code ?? null, signal: exit?.signal ?? null, ended_at: ended });
    else if (managerResult === 'timeout') finish(id, 'timed_out', { cause: 'wall_limit', signal: exit?.signal ?? null, ended_at: ended });
    else if (managerResult === 'oom-kill') finish(id, 'failed', { cause: 'oom', signal: 'SIGKILL', ended_at: ended });
    else if (exit) finish(id, 'failed', { exit_code: exit.code, signal: exit.signal, cause: 'signal', ended_at: ended });
    // The manager saw the unit die by a signal or a non-zero exit with no exit.json (the wrapper was killed with the command).
    else if (['signal', 'exit-code', 'core-dump'].includes(managerResult)) finish(id, 'failed', { cause: managerResult === 'exit-code' ? 'exit_code' : 'signal', signal: Number(shown?.ExecMainStatus) === 9 ? 'SIGKILL' : null, ended_at: ended });
    else if (r.state === 'starting' && !loaded) finish(id, 'lost', { cause: 'launch_unconfirmed', ended_at: ended });
    else finish(id, 'lost', { cause: 'no_evidence', ended_at: ended });
    if (loaded && !activeNow && r.unit) await systemd.resetFailed(r.unit);
    return row(id);
  }
  async function reconcileAll() {
    for (const r of db.prepare(`SELECT id FROM lent_runs WHERE state IN ('starting','working','stopping')`).all()) {
      try { await reconcile(r.id); } catch (error) { log({ kind: 'lent_reconcile_failed', run_id: r.id, error: String(error.message).slice(0, 200) }); }
    }
    await advance();
  }
  // After a restart a `preparing` row never launched (intent is written at `starting`), so it goes back to the queue. Its
  // frozen sources lived in memory, so it is failed instead when they are gone.
  async function recover() {
    for (const r of db.prepare("SELECT id FROM lent_runs WHERE state='preparing'").all()) finish(r.id, 'failed', { cause: 'restarted_before_launch', ended_at: iso(now()) });
    for (const r of db.prepare("SELECT id FROM lent_runs WHERE state='queued'").all()) if (!pending.has(r.id)) finish(r.id, 'failed', { cause: 'restarted_before_launch', ended_at: iso(now()) });
    await reconcileAll();
  }

  // ---- cancel ------------------------------------------------------------------------------------------------------------
  async function cancel(id, { worker } = {}) {
    const r = row(id);
    if (!r || (worker !== undefined && r.worker !== worker)) throw new LentError('run_not_found', 'no such run');
    if (TERMINAL.has(r.state)) throw new LentError('already_terminal', `run is already ${r.state}`);
    if (r.state === 'queued') { pending.delete(id); finish(id, 'cancelled', { cause: 'cancelled_while_queued', cancel_requested_at: iso(now()), ended_at: iso(now()) }); return row(id); }
    db.prepare('UPDATE lent_runs SET cancel_requested_at=COALESCE(cancel_requested_at,?) WHERE id=?').run(iso(now()), id);
    if (r.state === 'working' || r.state === 'starting') setState(id, 'stopping');
    if (r.unit) await systemd.stop(r.unit);
    const watch = setInterval(() => { reconcile(id).then(next => { if (!next || TERMINAL.has(next.state)) clearInterval(watch); }).catch(() => clearInterval(watch)); }, 500);
    watch.unref?.(); setTimeout(() => clearInterval(watch), 60_000).unref?.();
    return row(id);
  }

  // ---- retention ---------------------------------------------------------------------------------------------------------
  const dirBytes = dir => { let n = 0; const walk = d => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (e.isFile()) n += fs.statSync(p).size; } }; try { walk(dir); } catch { /* gone */ } return n; };
  function purge({ force = false } = {}) {
    const t = now(), purged = [];
    const terminal = db.prepare("SELECT * FROM lent_runs WHERE state IN ('succeeded','failed','cancelled','timed_out','lost') AND purged_at IS NULL ORDER BY ended_at").all();
    let total = terminal.reduce((n, r) => n + dirBytes(r.dir), 0);
    for (const r of terminal) {
      const size = dirBytes(r.dir);
      if (force || t - Date.parse(r.ended_at) > RETENTION.logMs || size > RETENTION.perRunBytes || total > RETENTION.totalBytes) {
        for (const name of fs.existsSync(r.dir) ? fs.readdirSync(r.dir) : []) if (name !== 'manifest.json') fs.rmSync(path.join(r.dir, name), { recursive: true, force: true });
        db.prepare('UPDATE lent_runs SET purged_at=? WHERE id=?').run(iso(t), r.id);
        total -= size; purged.push(r.id);
      }
    }
    for (const r of db.prepare("SELECT id,dir FROM lent_runs WHERE ended_at IS NOT NULL AND ended_at < ?").all(iso(t - RETENTION.rowMs))) { fs.rmSync(r.dir, { recursive: true, force: true }); db.prepare('DELETE FROM lent_runs WHERE id=?').run(r.id); }
    return purged;
  }

  let timer = null;
  const startTimer = () => { timer ??= setInterval(() => { reconcileAll().then(() => purge()).catch(() => {}); }, reconcileMs); timer.unref?.(); };
  const stopTimer = () => { clearInterval(timer); timer = null; };
  const forRequest = requestId => db.prepare('SELECT * FROM lent_runs WHERE request_id=? ORDER BY created_at').all(requestId);
  return { start, advance, reconcile, reconcileAll, recover, cancel, purge, row, forRequest, startTimer, stopTimer, systemd, runDir };
}
