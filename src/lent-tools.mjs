// The registry side of lent execution: the `command` handler (an attached tool that starts a run), the run verbs a worker
// follows it with (run_follow, run_files, run_cancel), the owner's views of the same runs, and the attach step of a submit.
// Every read is a short call: a chunk is at most 16 KiB of redacted text and a wait is at most 12 s.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { RegistryError } from './tool-registry.mjs';
import { LentError, ENV_NAME, RESOURCE_NAME, maskBuffer, readMasked, maxSecretBytes as maxSecret } from './lent-env.mjs';
import { TERMINAL, openNoFollow, openAt, openOutDir, listOutFiles } from './lent-run.mjs';
import { validRepo, validSha } from './lent-source.mjs';
import { redactOutput } from './redaction.mjs';
import { createLentSnapshotHandler, snapshotSchema } from './lent-snapshot.mjs';

export const FOLLOW = Object.freeze({ chunkBytes: 16384, replyBytes: 30000, maxWaitMs: 12000, maxFiles: 200, maxGrepLines: 200, grepMs: 2000, grepFileBytes: 64 * 1024 ** 2 });
const sha256 = value => createHash('sha256').update(value).digest('hex');
const PARAM_TYPES = new Set(['string', 'integer', 'number', 'boolean']);
const CHECKOUT = /^[a-z][a-z0-9_]{0,15}$/;
export const RUN_ID = /^[a-f0-9]{16}$/;
export const ATTACH_DAYS = 30;

// Call only with the definitions returned from prepareAttach: every definition already passed
// the owner/job checks and the registry schema. Return labels, never contents or capabilities.
export function attachedReferenceNames(prepared, requestId) {
  const names = new Set();
  const add = value => {
    if (typeof value === 'string' && value.length <= 256 && /^[A-Za-z0-9_.@-]+(?:\/[A-Za-z0-9_.@-]+)*$/u.test(value)
        && !value.split('/').some(part => part === '.' || part === '..')) names.add(value);
  };
  for (const spec of prepared ?? []) {
    const handler = spec.handler;
    if (handler?.attached_request !== requestId) continue;
    add(spec.name);
    if (handler.kind === 'snapshot_read') {
      add(handler.archive);
      for (const file of handler.files) add(file.path);
    } else if (handler.kind === 'command') {
      for (const [alias, checkout] of Object.entries(handler.checkouts ?? {})) {
        add(alias);
        add(checkout.repo);
      }
      for (const [key, selector] of Object.entries(spec.inputSchema.properties ?? {})) {
        if (/^(?:path|file|filename|file_name|file_path|artifact_name|artifact_path)$/u.test(key)
            && selector?.type === 'string' && Array.isArray(selector.enum)) {
          for (const value of selector.enum) add(value);
        }
      }
    }
  }
  return [...names];
}

const attachedKind = kind => kind === 'command' || kind === 'snapshot_read';
const asRegistryError = error => error instanceof LentError ? new RegistryError(error.code, error.message) : error;

// ---- reading bytes ---------------------------------------------------------------------------------------------------------
// Cuts a buffer to at most `max` bytes ending on a line boundary when the window holds one, else on a character boundary.
// atEnd: the window reaches the end of the file, so a trailing partial line is returned whole.
export function cutWindow(buffer, max, atEnd) {
  let skip = 0;
  while (skip < buffer.length && (buffer[skip] & 0xc0) === 0x80) skip++; // an offset inside a character starts at the next one
  const body = buffer.subarray(skip, skip + max);
  if (atEnd && skip + body.length === buffer.length && buffer.length - skip <= max) return { skip, bytes: body };
  const newline = body.lastIndexOf(10);
  if (newline >= 0) return { skip, bytes: body.subarray(0, newline + 1) };
  let end = body.length;
  for (let back = 1; back <= 3 && back <= body.length; back++) {
    const lead = body[body.length - back];
    if ((lead & 0xc0) === 0x80) continue;
    const need = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
    if (need > back) end = body.length - back;
    break;
  }
  return { skip, bytes: body.subarray(0, Math.max(end, Math.min(body.length, 1))) };
}

// Reads one chunk of a file at a byte offset, masked, and shrinks it until `build(text)` serializes under the reply cap.
// `fd`: read the file the caller already opened (and closes) instead of opening `file`.
export function readChunk(file, offset, secrets, build, { maxBytes = FOLLOW.chunkBytes, fd: held, lookahead = 0, preserveRunCursor = false } = {}) {
  let fd = held;
  if (fd === undefined) {
    try { fd = openNoFollow(file); } catch (error) {
      if (error.code === 'ENOENT') return { text: '', next: offset, size: 0 };
      if (error.code === 'ELOOP') throw new RegistryError('invalid_path', 'the file is not a regular file');
      throw error;
    }
  }
  try {
    const stat = fs.fstatSync(fd), size = Math.max(0, stat.size - lookahead);
    if (!stat.isFile()) throw new RegistryError('invalid_path', 'the file is not a regular file');
    if (offset >= size) {
      // A live visibility window can trail the physical end. Only a smaller
      // regular-file snapshot proves the cursor is beyond the observed log.
      const cursor_reconciliation = preserveRunCursor && offset > stat.size
        ? { state: 'output_shorter_than_cursor', requested_offset: offset, observed_end_offset: stat.size }
        : undefined;
      return { text: '', next: preserveRunCursor ? offset : size, size,
        ...(cursor_reconciliation ? { cursor_reconciliation } : {}) };
    }
    let want = Math.min(maxBytes, size - offset);
    for (;;) {
      const window = readMasked(fd, offset, want, secrets);
      const { skip, bytes } = cutWindow(window, want, offset + want >= size);
      const text = bytes.toString('utf8');
      if (Buffer.byteLength(JSON.stringify(build(text))) <= FOLLOW.replyBytes || want <= 256) return { text, next: offset + skip + bytes.length, size };
      want = Math.floor(want * 0.7);
    }
  } finally { if (held === undefined) fs.closeSync(fd); }
}
const tailText = (file, lines, secrets, lookahead = 0) => {
  // One descriptor, opened without following a link: the command can replace out.log with a link to any bridge file.
  let fd;
  try { fd = openNoFollow(file); } catch (error) {
    if (error.code === 'ENOENT') return { text: '', next: 0, size: 0 };
    if (error.code === 'ELOOP') throw new RegistryError('invalid_path', 'the run output is not a regular file');
    throw error;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new RegistryError('invalid_path', 'the run output is not a regular file');
    const size = Math.max(0, stat.size - lookahead);
    if (!size) return { text: '', next: 0, size: 0 };
    const start = Math.max(0, size - 65536);
    const text = readMasked(fd, start, size - start, secrets).toString('utf8').split('\n');
    if (text.at(-1) === '') text.pop();
    return { text: `${text.slice(-lines).join('\n')}\n`, next: size, size };
  } finally { fs.closeSync(fd); }
};

// Worker claim replies and worker Get can name attached tools before list_tools.
export function noteAttachedClaimTools(store,response,{worker,subject,connectionId=null,names}) {
  return store.markClaimToolExposure({requestId:response.request_id,claimId:response.claim_id??response.claim?.claim_id,
    epoch:response.epoch??response.claim?.epoch,worker,subject,connectionId},
    response.claim_id?'attached_tools_grant':'attached_tools_get',names);
}

export function createLentTools({ store, lent, environments, source, claimSource, now = () => Date.now(), log = () => {}, recoveryReady = () => true }) {
  const db = store.db;
  // Fail closed: if the environment cannot be read, its secrets cannot be masked, so nothing is returned.
  // A run's output is masked with the environment version it ran under. After that environment's secrets rotate, a worker read is refused
  // (the old values are no longer known); the owner's own view uses what is current.
  const secretsFor = (r, { owner = false } = {}) => {
    try {
      const env = environments.environment(r.env_name);
      if (!owner && r.env_version && env.version !== r.env_version) throw new Error('rotated');
      return env.secretValues;
    }
    catch { throw new RegistryError('redaction_unavailable', 'the run\'s environment cannot be read, so its output cannot be masked; ask the owner to restore lent-exec.json'); }
  };
  const logOf = r => path.join(r.dir, 'out.log');
  // out.log's own size and time, never those of a file a link named out.log points to: a link or anything else reads as no output.
  const logStat = r => { try { const stat = fs.lstatSync(logOf(r)); return stat.isFile() ? stat : null; } catch { return null; } };
  const exitOf = r => r.exit_code === null && r.signal === null ? null : { code: r.exit_code, signal: r.signal };
  const ownRun = (worker, id) => {
    const r = typeof id === 'string' ? lent.row(id) : null;
    if (!r || (worker !== undefined && r.worker !== worker)) throw new RegistryError('run_not_found', 'no such run');
    return r;
  };
  const view = r => {
    const stat = logStat(r), t = now();
    return { run_id: r.id, tool: r.tool, state: r.state, isolation: r.isolation ? JSON.parse(r.isolation) : { home: 'visible', network: 'on' }, ...(r.cause ? { cause: r.cause } : {}), exit: exitOf(r), started_at: r.started_at, ended_at: r.ended_at,
      elapsed_ms: r.started_at ? Math.max(0, (r.ended_at ? Date.parse(r.ended_at) : t) - Date.parse(r.started_at)) : 0,
      output_bytes: stat?.size ?? 0, last_output_age_ms: stat && stat.size ? Math.max(0, t - stat.mtimeMs) : null, ...(r.purged_at ? { bytes: 'purged' } : {}) };
  };

  // ---- run_follow ----------------------------------------------------------------------------------------------------------
  async function follow(r, { offset = 0, wait_ms = 0, tail_lines } = {}, { owner = false } = {}) {
    const wait = Math.min(wait_ms, FOLLOW.maxWaitMs), deadline = now() + wait;
    const secrets = secretsFor(r, { owner });
    for (;;) {
      r = await lent.reconcile(r.id) ?? r;
      const size = logStat(r)?.size ?? 0;
      if (size > offset || TERMINAL.has(r.state) || now() >= deadline || tail_lines) break;
      await new Promise(done => setTimeout(done, Math.min(250, Math.max(1, deadline - now()))));
    }
    const head = view(r);
    const reply = text => ({ ...head, next_offset: 0, poll_after_ms: 0, chunk: text });
    // While the run is live the last bytes may be the start of a secret that is still being written: withhold them until more arrives.
    const lookahead = TERMINAL.has(r.state) ? 0 : Math.max(0, maxSecret(secrets) - 1);
    const got = tail_lines ? tailText(logOf(r), tail_lines, secrets, lookahead)
      : readChunk(logOf(r), offset, secrets, reply, { lookahead, preserveRunCursor: !r.purged_at });
    const quiet = head.last_output_age_ms ?? 0;
    const poll = TERMINAL.has(r.state) ? 0 : got.text ? 1000 : Math.min(30000, Math.max(2000, Math.floor(quiet / 2)));
    return { ...head, next_offset: got.next, poll_after_ms: poll, chunk: redactOutput(got.text),
      ...(got.cursor_reconciliation ? { cursor_reconciliation: got.cursor_reconciliation } : {}),
      ...(TERMINAL.has(r.state) ? {} : { in_flight: true }) };
  }
  // Prefer in-flight runs over recent receipts so a reclaim still sees work it should resume.
  // An exact assignment's complete run list remains available through get, then follow by run_id.
  const list = worker => ({ runs: db.prepare(`SELECT * FROM lent_runs WHERE worker=?
    ORDER BY CASE WHEN state IN ('queued','preparing','starting','working','stopping') THEN 0 ELSE 1 END,
      created_at DESC, rowid DESC LIMIT 20`).all(worker).map(r => ({ ...view(r), request_id: r.request_id })) });

  // ---- run_files -----------------------------------------------------------------------------------------------------------
  // Opens out/<rel> one part at a time from out/'s own descriptor, never following a link (openAt), so a running command that swaps
  // a folder for a link mid-call cannot move the read outside out/. Returns the regular file's descriptor (the caller closes it) and
  // its stat; the same descriptor serves the whole read.
  function openOut(r, rel) {
    if (typeof rel !== 'string' || !rel || path.isAbsolute(rel) || rel.split(/[\\/]/).includes('..')) throw new RegistryError('invalid_path', 'path must be relative to out/ and stay inside it');
    const parts = rel.split('/').filter(part => part && part !== '.');
    if (!parts.length) throw new RegistryError('invalid_path', 'path is not a file');
    let fd;
    try { fd = openOutDir(r.dir); } catch (error) {
      if (error.code === 'ENOENT') throw new RegistryError('file_not_found', 'no such file');
      throw new RegistryError('invalid_path', 'out/ is not a directory');
    }
    try {
      for (const [i, part] of parts.entries()) {
        let next;
        try { next = openAt(fd, part, { directory: i < parts.length - 1 }); } catch (error) {
          // A folder part that is a file is simply not there; one that is a link (ENOTDIR under O_DIRECTORY|O_NOFOLLOW) is refused.
          const asFile = () => { try { return !fs.lstatSync(`/proc/self/fd/${fd}/${part}`).isSymbolicLink(); } catch { return false; } };
          if (error.code === 'ENOENT' || (error.code === 'ENOTDIR' && i < parts.length - 1 && asFile())) throw new RegistryError('file_not_found', 'no such file');
          throw new RegistryError('invalid_path', 'path must stay inside out/ and name a regular file, not a link');
        }
        fs.closeSync(fd); fd = next;
      }
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) throw new RegistryError('invalid_path', 'path is not a file');
      return { fd, stat };
    } catch (error) { fs.closeSync(fd); throw error; }
  }
  function listFiles(r) {
    if (r.purged_at) return { files: [], bytes: 'purged' };
    return { files: listOutFiles(r.dir, { max: FOLLOW.maxFiles, hashCap: 16 * 1024 ** 2 }) };
  }
  function grepFile(r, { fd, stat }, pattern, cursor, owner) {
    let regex;
    try { if (pattern.length > 200) throw new Error('long'); regex = new RegExp(pattern); } catch { throw new RegistryError('invalid_arguments', 'grep must be a regular expression of at most 200 characters'); }
    // The descriptor openOut resolved serves the whole search.
    if (stat.size > FOLLOW.grepFileBytes) throw new RegistryError('too_large', 'file is too large to search; read it in chunks');
    // Mask the whole snapshot first, so a secret that crosses the visibility boundary is seen whole; only then cut the live tail off.
    const secrets = secretsFor(r, { owner });
    const visible = Math.max(0, stat.size - (TERMINAL.has(r.state) ? 0 : Math.max(0, maxSecret(secrets) - 1)));
    const content = Buffer.alloc(stat.size);
    fs.readSync(fd, content, 0, stat.size, 0);
    const lines = maskBuffer(content, secrets).subarray(0, visible).toString('utf8').split('\n');
    // A worker-supplied pattern can backtrack catastrophically on one long line (e.g. (a+)+$ or [ab]?[ab]?...c$ over
    // ababab...!), and a synchronous RegExp.test cannot be interrupted. Patterns with no repeat operator (+ * ? {}) and
    // no group cannot backtrack, so they run here under the grepMs budget checked between lines; any other pattern runs in a killable worker thread
    // under the same budget: on expiry the worker is terminated and the reply carries the matches found so far with
    // next_cursor at the first unscanned line. Lines are capped before testing so one line cannot be the whole
    // file; a match lying wholly past the cap on a longer line is not reported.
    const start = Math.min(Math.max(cursor ?? 0, 0), lines.length);
    const capped = lines.map(line => line.slice(0, 262144));
    let found = [], scanned = lines.length, skipped = null;
    if (!/[+*?{(]/.test(pattern)) {
      const end = now() + FOLLOW.grepMs;
      for (let at = start; at < lines.length; at++) {
        if (now() > end) { scanned = at; break; }
        if (!regex.test(capped[at])) continue;
        found.push(at);
        if (found.length > FOLLOW.maxGrepLines) { scanned = at + 1; break; }
      }
    } else {
      // Shared slots are [done, nextUnscanned, matchCount, began, ...matchLineIndexes]; each match is published before
      // it is counted, so the indexes read after a kill are whole. nextUnscanned starts at the caller's cursor, so a
      // worker killed before it stored anything still reports where the search began.
      const slots = new Int32Array(new SharedArrayBuffer(4 * (4 + FOLLOW.maxGrepLines + 1)));
      slots[1] = start;
      const { Worker } = process.getBuiltinModule('node:worker_threads');
      const worker = new Worker(`const { workerData } = require('node:worker_threads');
        const slots = new Int32Array(workerData.sab), regex = new RegExp(workerData.pattern);
        let count = 0, done = true;
        for (let at = workerData.start; at < workerData.lines.length; at++) {
          Atomics.store(slots, 1, at); Atomics.store(slots, 3, 1);
          if (!regex.test(workerData.lines[at])) continue;
          Atomics.store(slots, 4 + count, at); Atomics.store(slots, 2, ++count);
          if (count > workerData.max) { Atomics.store(slots, 1, at + 1); done = false; break; }
        }
        if (done) Atomics.store(slots, 1, workerData.lines.length);
        Atomics.store(slots, 0, 1); Atomics.notify(slots, 0);`,
        { eval: true, workerData: { sab: slots.buffer, pattern, start, max: FOLLOW.maxGrepLines, lines: capped } });
      worker.unref();
      const timedOut = Atomics.wait(slots, 0, 0, FOLLOW.grepMs) === 'timed-out';
      if (timedOut) worker.terminate().catch(() => {});
      found = Array.from(slots.subarray(4, 4 + Math.min(Atomics.load(slots, 2), FOLLOW.maxGrepLines + 1)));
      scanned = Atomics.load(slots, 1);
      // The first line this call tried used the whole budget: offering it again would repeat the same timeout forever,
      // so it is reported as skipped and the cursor moves past it.
      if (timedOut && scanned === start && Atomics.load(slots, 3) === 1 && found.length === 0 && start < lines.length) { skipped = start; scanned = start + 1; }
    }
    const matches = [];
    let next = null, bytes = 0;
    for (const at of found) {
      const hit = { line: at + 1, text: lines[at].slice(0, 500), before: lines.slice(Math.max(0, at - 2), at).map(l => l.slice(0, 500)), after: lines.slice(at + 1, at + 3).map(l => l.slice(0, 500)) };
      bytes += Buffer.byteLength(JSON.stringify(hit));
      if (matches.length >= FOLLOW.maxGrepLines || bytes > FOLLOW.replyBytes - 2000) { next = at; break; }
      matches.push(hit);
    }
    if (next === null && scanned < lines.length) next = scanned;
    return { matches, next_cursor: next, total_lines: lines.length,
      ...(skipped === null ? {} : { skipped_lines: [skipped + 1], note: `line ${skipped + 1} was not scanned: the pattern used the whole time budget on it` }) };
  }
  function files(r, { path: rel, offset = 0, length, grep, cursor } = {}, { owner = false } = {}) {
    const head = view(r);
    if (rel === undefined) { const secrets = secretsFor(r, { owner }); const listed = listFiles(r); return { ...head, ...listed, ...(listed.files ? { files: listed.files.map(f => ({ ...f, path: maskBuffer(Buffer.from(f.path), secrets).toString() })) } : {}) }; }
    if (r.purged_at) throw new RegistryError('purged', 'the files of this run were purged; its manifest remains');
    const opened = openOut(r, rel);
    try {
      if (grep !== undefined) return { ...head, path: rel, ...grepFile(r, opened, grep, cursor, owner) };
      const reply = text => ({ ...head, path: rel, next_offset: 0, size: 0, chunk: text });
      const secrets = secretsFor(r, { owner });
      const got = readChunk(null, offset, secrets, reply, { fd: opened.fd, maxBytes: Math.min(length ?? FOLLOW.chunkBytes, FOLLOW.chunkBytes), lookahead: TERMINAL.has(r.state) ? 0 : Math.max(0, maxSecret(secrets) - 1) });
      return { ...head, path: rel, size: got.size, next_offset: got.next, chunk: redactOutput(got.text), eof: got.next >= got.size };
    } finally { fs.closeSync(opened.fd); }
  }

  // ---- the owner's views (dalan run ...) -------------------------------------------------------------------------------------
  // The manifest the bridge wrote, or null: the file must be a regular file whose SHA-256 is the one recorded when it was written,
  // so a manifest.json the command planted or edited is never served as the run record.
  const MANIFEST_BYTES = 8 * 1024 ** 2;
  const manifestOf = r => {
    if (!r.manifest_sha256) return null;
    let fd;
    try { fd = openNoFollow(path.join(r.dir, 'manifest.json')); } catch { return null; }
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size > MANIFEST_BYTES) return null;
      const bytes = Buffer.alloc(stat.size);
      if (fs.readSync(fd, bytes, 0, stat.size, 0) !== stat.size || sha256(bytes) !== r.manifest_sha256) return null;
      return JSON.parse(bytes.toString('utf8'));
    } catch { return null; } finally { fs.closeSync(fd); }
  };
  const owner = {
    list: () => ({ runs: db.prepare('SELECT * FROM lent_runs ORDER BY created_at DESC LIMIT 50').all().map(r => ({ ...view(r), worker: r.worker, request_id: r.request_id })) }),
    get: id => { const r = ownRun(undefined, id); return { ...view(r), worker: r.worker, request_id: r.request_id, environment: r.env_name, unit: r.unit, sources: JSON.parse(r.sources), manifest: manifestOf(r) }; },
    tail: (id, args) => follow(ownRun(undefined, id), args, { owner: true }),
    files: (id, args) => files(ownRun(undefined, id), args, { owner: true }),
    cancel: async id => view(await lent.cancel(id)),
    purge: () => ({ purged: lent.purge({ force: true }) }),
  };

  // What a job's result carries about the runs it started: terminal runs from the immutable manifest, live ones as in_flight.
  function runsFor(requestId, { masked = false } = {}) {
    return lent.forRequest(requestId).map(r => {
      const manifest = TERMINAL.has(r.state) ? manifestOf(r) : null;
      // A worker-facing projection masks file names with the run's own environment mask, or withholds them when that mask is unavailable.
      let fileList = manifest?.files ?? [], withheld = false;
      if (masked) {
        try { const secrets = secretsFor(r); fileList = fileList.map(f => ({ ...f, path: maskBuffer(Buffer.from(f.path), secrets).toString() })); }
        catch { fileList = []; withheld = true; }
      }
      return { run_id: r.id, tool: r.tool, isolation: r.isolation ? JSON.parse(r.isolation) : { home: 'visible', network: 'on' }, state: TERMINAL.has(r.state) ? r.state : 'in_flight', ...(TERMINAL.has(r.state) ? {} : { run_state: r.state }),
        exit: exitOf(r), started_at: r.started_at, ended_at: r.ended_at, argv_digest: sha256(r.argv), out_log_sha256: manifest?.out_log_sha256 ?? null, files: fileList, ...(withheld ? { files_withheld: true } : {}),
        ...(r.cause ? { cause: r.cause } : {}) };
    });
  }

  // ---- the command handler -------------------------------------------------------------------------------------------------
  const paramNames = inputSchema => new Map(Object.entries(inputSchema.properties ?? {}).map(([k, v]) => [k, v]));
  const badCommandConfig = message => { throw new RegistryError('invalid_tool', `command tool: ${message}`); };
  function validateCommandShape(config, { inputSchema }) {
    const bad = badCommandConfig;
    const params = paramNames(inputSchema);
    if (config.environment !== undefined && (typeof config.environment !== 'string' || !ENV_NAME.test(config.environment))) bad('environment must be a name');
    if (config.wall_ms !== undefined && (!Number.isInteger(config.wall_ms) || config.wall_ms < 1000 || config.wall_ms > 24 * 3600_000)) bad('wall_ms must be 1000 to 86400000');
    if (config.requireIdempotencyKey !== undefined && config.requireIdempotencyKey !== true) bad('requireIdempotencyKey can only be true');
    const checkouts = config.checkouts ?? {};
    if (typeof checkouts !== 'object' || Array.isArray(checkouts) || Object.keys(checkouts).length > 4) bad('checkouts must be an object of at most 4 entries');
    const paramOf = (name, what) => { const schema = params.get(name); if (!schema || schema.type !== 'string') bad(`${what} names parameter "${String(name).slice(0, 40)}", which is not a string parameter`); };
    for (const [name, spec] of Object.entries(checkouts)) {
      if (!CHECKOUT.test(name)) bad(`checkout name "${name.slice(0, 40)}" is invalid`);
      if (!spec || typeof spec !== 'object' || !validRepo(spec.repo)) bad(`checkout "${name}" needs a repo OWNER/NAME`);
      const modes = ['sha', 'sha_param', 'claim_or_sha', 'claim'].filter(k => spec[k] !== undefined);
      if (modes.length !== 1 || Object.keys(spec).some(k => !['repo', 'sha', 'sha_param', 'claim_or_sha', 'claim'].includes(k))) bad(`checkout "${name}" must name exactly one of sha, sha_param, claim_or_sha, claim`);
      if (spec.sha !== undefined && !validSha(spec.sha)) bad(`checkout "${name}" sha must be 40 hex characters`);
      if (spec.sha_param !== undefined) paramOf(spec.sha_param, `checkout "${name}"`);
      if (spec.claim !== undefined && spec.claim !== true) bad(`checkout "${name}" claim must be true`);
      if (spec.claim_or_sha !== undefined) {
        const m = spec.claim_or_sha;
        if (!m || typeof m !== 'object' || Object.keys(m).sort().join() !== 'mode_param,sha_param') bad(`checkout "${name}" claim_or_sha needs mode_param and sha_param`);
        paramOf(m.mode_param, `checkout "${name}" mode_param`); paramOf(m.sha_param, `checkout "${name}" sha_param`);
        if (!(params.get(m.mode_param).enum ?? []).every(v => ['claim', 'sha'].includes(v)) || !params.get(m.mode_param).enum) bad(`mode_param "${m.mode_param}" must be an enum of claim and sha`);
      }
    }
    const argv = config.argv;
    if (!Array.isArray(argv) || argv.length < 1 || argv.length > 64) bad('argv must be an array of 1 to 64 items');
    if (typeof argv[0] !== 'string' || !argv[0]) bad('the first argv item must be the command, as a literal');
    for (const item of argv) {
      if (typeof item === 'string') { if (item.length > 1024 || item.includes('\0')) bad('an argv literal is too long'); continue; }
      const keys = item && typeof item === 'object' ? Object.keys(item) : [];
      if (keys.length !== 1) bad('an argv item must be a string, {param}, {checkout} or {out:true}');
      if (keys[0] === 'param') { const schema = params.get(item.param); if (!schema || !PARAM_TYPES.has(schema.type)) bad(`argv names parameter "${String(item.param).slice(0, 40)}", which is not a scalar parameter`); }
      else if (keys[0] === 'checkout') { if (!Object.hasOwn(checkouts, item.checkout)) bad(`argv names checkout "${String(item.checkout).slice(0, 40)}", which is not declared`); }
      else if (keys[0] === 'out') { if (item.out !== true) bad('{out} must be true'); }
      else bad('an argv item must be a string, {param}, {checkout} or {out:true}');
    }
    const resources = config.resources ?? [];
    if (!Array.isArray(resources) || resources.length > 4 || resources.some(x => typeof x !== 'string' || !RESOURCE_NAME.test(x))) bad('resources must be at most 4 names');
  }

  function validateConfig(config, tool) {
    if (typeof config.attached_request !== 'string' || !/^[-\w]{8,128}$/.test(config.attached_request))
      badCommandConfig('only a requester can attach a command tool (owner-standing tools are not available yet)');
    validateCommandShape(config, tool);
  }

  function validateReadOnlyDeclaration(config, tool) {
    if (Object.hasOwn(config, 'attached_request'))
      badCommandConfig('omit attached_request on a non-executable owner declaration');
    validateCommandShape(config, tool);
  }

  const toArg = value => typeof value === 'string' ? value : String(value);
  async function runCommand({ tool, worker, args, config, idempotencyKey, grantScope, context, stillAuthorized }) {
    const requestId = grantScope?.request_id;
    let row;
    try { row = store.get(requestId); } catch { throw new RegistryError('tool_unavailable', 'tool unavailable'); }
    // The store row is a projection that keeps showing a claim after its lease ran out; the real claim row and the store's own lease test decide.
    const leaseLive = claimId => { try { const c = db.prepare("SELECT * FROM claims WHERE request_id=? AND claim_id=? AND state='active'").get(requestId, claimId); return !!c && !store.leaseExpired(c); } catch { return false; } };
    const holds = row.status === 'claimed' && !row.cancelled_at && row.claim && (row.claim.worker === undefined || row.claim.worker === worker) && leaseLive(row.claim.claim_id) ? row.claim : null;
    const sources = {}, facts = {};
    // v3 W1.2 (W1-20): a run starts only for the session that holds the job's current claim. The worker name alone is not
    // enough: an earlier epoch of the same worker (another subject, or a replaced connection) is refused. A server call always
    // carries its principal as context; a direct in-process call without one keeps the worker-name check.
    const heldByCaller = claim => {
      if (!context) return true;
      const c = db.prepare("SELECT * FROM claims WHERE request_id=? AND claim_id=? AND state='active'").get(requestId, claim.claim_id);
      if (!c || c.subject !== context.subject) return false;
      try { store.assertMutationConnection(requestId, c, context.builtin ? (context.connection_id ?? '') : null); return true; } catch { return false; }
    };
    const claimed = () => {
      if (!holds || !heldByCaller(holds)) throw new RegistryError('no_active_claim', 'this tool starts runs only while you hold the claim on its job; claim the job first');
      return holds;
    };
    try {
      claimed(); // a run starts only under a live claim, whatever its checkouts are
      for (const [name, spec] of Object.entries(config.checkouts ?? {})) {
        let frozen;
        const mode = spec.claim_or_sha ? args[spec.claim_or_sha.mode_param] : spec.claim ? 'claim' : 'sha';
        if (mode === 'claim') {
          const claim = claimed();
          const actual = claimSource({ requestId, claimId: claim.claim_id, worker });
          if (String(actual.repo).toLowerCase() !== spec.repo.toLowerCase()) throw new RegistryError('claim_repo_mismatch', `checkout "${name}" names ${spec.repo}, but the claimed workspace is ${actual.repo}`);
          frozen = source.freezeClaim({ ...actual, repo: actual.repo });
        } else {
          const sha = spec.sha ?? args[spec.sha_param ?? spec.claim_or_sha?.sha_param];
          if (!validSha(sha)) throw new RegistryError('invalid_arguments', `checkout "${name}" needs a 40-character commit in its sha parameter`);
          frozen = source.freezeRepo({ repo: spec.repo, sha });
        }
        sources[name] = frozen; facts[name] = source.digestOf(frozen);
      }
      const argv = config.argv.map(item => typeof item === 'string' ? item : item.param !== undefined ? toArg(args[item.param] ?? '') : item);
      if(stillAuthorized&&!stillAuthorized()) throw new RegistryError('tool_unavailable','tool unavailable');
      const row2 = db.prepare('SELECT schema_hash FROM registered_tools WHERE name=?').get(tool);
      const current = claimed();
      store.markClaimToolExposure({requestId,claimId:current.claim_id,epoch:current.epoch,worker,
        subject:context?.subject??current.subject,connectionId:context?.builtin?(context.connection_id??''):null},'lent_command_dispatch',[tool]);
      const started = lent.start({ worker, requestId, claim: current, tool, schemaHash: row2.schema_hash, key: idempotencyKey, argsDigest: sha256(JSON.stringify(args)), argv, envName: config.environment ?? 'default',
        resources: config.resources ?? [], wallMs: config.wall_ms, sources, sourceFacts: facts,
        stillCurrent: () => { try { const now2 = store.get(requestId); return (!stillAuthorized || stillAuthorized()) && now2.status === 'claimed' && !now2.cancelled_at && now2.claim?.claim_id === holds?.claim_id && now2.claim?.epoch === holds?.epoch && leaseLive(holds.claim_id); } catch { return false; } } });
      return { run_id: started.run_id, state: started.state, follow_with: 'run_follow', ...(started.replayed ? { replayed: true } : {}) };
    } catch (error) { throw asRegistryError(error); }
  }

  const requireRecovery = () => {
    if(!recoveryReady())throw new RegistryError('lent_recovery_pending','Earlier lent runs are still being reconciled; retry with the same key.');
  };
  const handlers = {
    snapshot_read: createLentSnapshotHandler({ store }),
    command: {
      effectClass: 'write', scopedWrite: true, commandHandler: true,
      configKeys: ['environment', 'checkouts', 'argv', 'resources', 'wall_ms', 'requireIdempotencyKey', 'attached_request', 'saved_generation'],
      validateConfig,
      validateReadOnlyDeclaration,
      prepareGrant({ scope }) {
        if (Object.keys(scope).sort().join() !== 'expires_at,request_id' || typeof scope.request_id !== 'string') throw new RegistryError('invalid_tool', 'attached tool grant needs request_id and expires_at');
        return { request_id: scope.request_id, expires_at: scope.expires_at };
      },
      authorizeGrant(scope, _args, worker) { try { return store.mayAct(worker, scope.request_id); } catch { return false; } },
      run: args=>{requireRecovery();return runCommand(args);},
    },
    lent_follow: { effectClass: 'read', timeoutMs: 14_000, configKeys: [], run: async ({ worker, args }) => {
      requireRecovery();
      try { return args.run_id === undefined ? list(worker) : await follow(ownRun(worker, args.run_id), args); } catch (error) { throw asRegistryError(error); } } },
    lent_files: { effectClass: 'read', configKeys: [], run: async ({ worker, args }) => {
      try { return args.run_id === undefined ? list(worker) : files(ownRun(worker, args.run_id), args); } catch (error) { throw asRegistryError(error); } } },
    lent_cancel: { effectClass: 'write', configKeys: [], run: async ({ worker, args }) => {
      requireRecovery();
      try { ownRun(worker, args.run_id); return view(await lent.cancel(args.run_id, { worker })); } catch (error) { throw asRegistryError(error); } } },
  };

  const idString = { type: 'string', pattern: '^[a-f0-9]{16}$' };
  const verbs = [
    { name: 'run_follow', class: 'read', handler: { kind: 'lent_follow' },
      description: 'Follow a run started by an attached tool. With no run_id it lists your runs. Pass offset (the next_offset of the last reply) to read new output; wait_ms (up to 12000) waits for output. The reply has state, exit, output_bytes, next_offset, chunk (redacted output) and poll_after_ms (when to call again). A run keeps going after your turn ends; a later call with the same run_id continues.',
      inputSchema: { type: 'object', properties: { run_id: idString, offset: { type: 'integer', minimum: 0, maximum: 4503599627370496 }, wait_ms: { type: 'integer', minimum: 0, maximum: FOLLOW.maxWaitMs }, tail_lines: { type: 'integer', minimum: 1, maximum: 200 } }, additionalProperties: false } },
    { name: 'run_files', class: 'read', handler: { kind: 'lent_files' },
      description: 'Read the files a run wrote into its out/ directory. With only run_id it lists them with sizes and SHA-256. With path (relative to out/) it returns a chunk (offset, length up to 16384), or with grep (a regular expression) the matching lines with 2 lines of context and a cursor for more.',
      inputSchema: { type: 'object', properties: { run_id: idString, path: { type: 'string', minLength: 1, maxLength: 300 }, offset: { type: 'integer', minimum: 0, maximum: 4503599627370496 }, length: { type: 'integer', minimum: 1, maximum: FOLLOW.chunkBytes }, grep: { type: 'string', minLength: 1, maxLength: 200 }, cursor: { type: 'integer', minimum: 0, maximum: 100000000 } }, additionalProperties: false } },
    { name: 'run_cancel', class: 'write', handler: { kind: 'lent_cancel' },
      description: 'Stop a run you started. The process group gets SIGTERM, then SIGKILL after 10 seconds. A finished run cannot be cancelled.',
      inputSchema: { type: 'object', properties: { run_id: idString }, required: ['run_id'], additionalProperties: false } },
  ];

  // ---- attach ----------------------------------------------------------------------------------------------------------------
  function assertSameAttachment(registry, spec, requestId) {
    const hash = registry.prepare(spec, { allowExisting: true }).hash;
    const retired = spec.handler.kind === 'snapshot_read'
      ? db.prepare('SELECT schema_hash FROM retired_lent_snapshots WHERE request_id=? AND name=?').get(requestId, spec.name)
      : null;
    const held = retired ?? registry.getTool(spec.name);
    if (!held || (!retired && held.handler.attached_request !== requestId) || held.schema_hash !== hash)
      throw new LentError('attach_after_submit', `tool "${String(spec.name).slice(0, 40)}" cannot be attached to a job that already exists; submit a new job`);
  }
  // Everything that can be refused is refused here, before the job is stored. Returns the specs to register once it is.
  async function prepareAttach(registry, tools, { requestId, worker, exists = false, validateOnly = false, savedGenerations = new Map() }) {
    if (!Array.isArray(tools) || !tools.length || tools.length > 4) throw new LentError('invalid_tool', 'tools must be a list of 1 to 4 tool definitions');
    if (typeof worker !== 'string') throw new LentError('invalid_tool', 'a job with attached tools must name its worker (--worker NAME)');
    const seen = new Set(), prepared = [];
    for (const raw of tools) {
      if (!raw || typeof raw !== 'object' || !attachedKind(raw.handler?.kind))
        throw new LentError('invalid_tool', 'an attached tool must have handler.kind "command" or "snapshot_read"');
      if(Object.hasOwn(raw.handler,'saved_generation')) throw new LentError('invalid_tool','saved_generation is recorded only by the bridge');
      const generation=savedGenerations.get(raw.name);
      const command = raw.handler.kind === 'command';
      if (command && !await lent.systemd.available()) throw new LentError('systemd_unavailable', process.platform === 'linux' ? 'this computer has no user systemd manager, so it cannot run lent commands; host tools need Linux with a systemd user manager (check `systemctl --user status`)' : `not supported on this platform (${process.platform}): host tools need Linux with a systemd user manager`);
      if (!command && raw.inputSchema !== undefined) throw new LentError('invalid_tool', 'omit inputSchema for snapshots; the bridge supplies it');
      const spec = { ...raw, ...(!command ? { inputSchema: snapshotSchema } : {}),
        handler: { ...raw.handler, attached_request: requestId, ...(generation?{saved_generation:generation}:{}) } };
      if (seen.has(spec.name)) throw new LentError('invalid_tool', `tool "${String(spec.name).slice(0, 40)}" is attached twice`);
      seen.add(spec.name);
      if (command) {
        const env = spec.handler.environment ?? 'default';
        if (!environments.hasEnvironment(env)) throw new LentError('environment_unknown', `environment "${String(env).slice(0, 40)}" is not defined by the owner (lent-exec.json)`);
        for (const resource of spec.handler.resources ?? []) if (!environments.hasResource(resource)) throw new LentError('resource_unknown', `resource "${String(resource).slice(0, 40)}" is not defined by the owner (lent-exec.json)`);
      }
      // An exact submission retry never reattaches a retired snapshot, even if its name has been reused.
      if (exists) {
        assertSameAttachment(registry, spec, requestId);
        prepared.push(spec);
        continue;
      }
      const existing = registry.getTool(spec.name);
      if (!validateOnly && existing && !(attachedKind(existing.handler.kind) && existing.handler.attached_request === requestId)) {
        const other = attachedKind(existing.handler.kind) ? existing.handler.attached_request : null;
        let live = false;
        try { const row = other ? store.get(other) : null; live = !!row && ['queued', 'claimed', 'running', 'pending'].includes(row.status) && !row.cancelled_at; } catch { live = false; }
        if (!other || live) throw new LentError('tool_name_in_use', `a tool named "${spec.name}" is already registered${other ? ' for a job still in progress' : ''}; choose another name`);
      }
      try { registry.prepare(spec, { allowExisting: true }); } catch (error) { throw error instanceof RegistryError ? new LentError(error.code, error.message) : error; }
      prepared.push(spec);
    }
    return prepared;
  }
  // A name held by an earlier job's attached tool is released when that job is over (or gone); a live one refuses.
  function commitAttach(registry, prepared, { requestId, worker, exists = false, expiries = {}, savedCurrent }) {
    // `exists` is read at the committing boundary, with no await before the job is stored. A job that is already stored is only ever
    // given the identical tools it already has; nothing is written otherwise.
    if (exists) {
      for (const spec of prepared) assertSameAttachment(registry, spec, requestId);
      return prepared.map(s => s.name);
    }
    for(const spec of prepared) {
      const generation=spec.handler.saved_generation;
      if(generation!==undefined&&!savedCurrent?.(spec.name,generation))
        throw new LentError('saved_tool_unavailable','a saved tool changed during submission; submit again with its new definition');
    }
    const registeredNow = [];
    try {
    const defaultExpiry = now() + ATTACH_DAYS * 86_400_000;
    const done = [];
    for (const spec of prepared) {
      const expires_at = new Date(Math.min(defaultExpiry, Date.parse(expiries[spec.name] ?? '') || defaultExpiry)).toISOString();
      const existing = registry.getTool(spec.name);
      if (existing) {
        if (attachedKind(existing.handler.kind) && existing.handler.attached_request === requestId) {
          if (existing.schema_hash !== registry.prepare(spec, { allowExisting: true }).hash) throw new LentError('attach_conflict', `tool "${spec.name}" is already attached to this job with a different definition`);
          done.push(spec.name); continue;
        }
        const other = attachedKind(existing.handler.kind) ? existing.handler.attached_request : null;
        let live = false;
        try { const row = other ? store.get(other) : null; live = !!row && ['queued', 'claimed', 'running', 'pending'].includes(row.status) && !row.cancelled_at; } catch { live = false; }
        if (!other || live) throw new LentError('tool_name_in_use', `a tool named "${spec.name}" is already registered${other ? ' for a job still in progress' : ''}; choose another name`);
        registry.remove(spec.name);
      }
      registry.register(spec); registeredNow.push(spec.name);
      registry.grant(spec.name, worker, { request_id: requestId, expires_at });
      done.push(spec.name);
    }
    for (const verb of prepared.some(spec => spec.handler.kind === 'command') ? verbs : []) {
      if (!registry.getTool(verb.name)) registry.register(verb);
      registry.grant(verb.name, worker);
    }
    return done;
    } catch (error) {
      for (const name of registeredNow) { try { registry.remove(name); } catch { /* already gone */ } }
      throw error;
    }
  }
  // Tools registered for a request that never became a job (an interrupted or refused first submit) carry no authority.
  function dropOrphans(registry, exists, requestId) {
    for (const row of db.prepare("SELECT name,handler FROM registered_tools WHERE handler LIKE '%attached_request%'").all()) {
      try {
        const handler = JSON.parse(row.handler);
        if (!attachedKind(handler.kind) || !handler.attached_request) continue;
        if (requestId !== undefined && handler.attached_request !== requestId) continue;
        if (!exists(handler.attached_request)) registry.remove(row.name);
      } catch (error) { if (requestId !== undefined) throw error; /* a startup sweep skips a damaged row */ }
    }
  }
  // The names a worker should see on its claim: the job's attached tools and the verbs that follow them.
  function attachedNames(requestId,savedCurrent) {
    // Read as text and parse in JavaScript: one damaged registry row must never break a claim.
    const names = [];
    let command = false;
    for (const row of db.prepare("SELECT name,handler FROM registered_tools WHERE enabled=1 AND handler LIKE '%attached_request%' ORDER BY name").all()) {
      try {
        const handler = JSON.parse(row.handler);
        if (!attachedKind(handler.kind) || handler.attached_request !== requestId) continue;
        if(handler.saved_generation!==undefined&&!savedCurrent?.(row.name,handler.saved_generation,now())) continue;
        names.push(row.name);
        command ||= handler.kind === 'command';
      } catch { /* not ours */ }
    }
    return command ? [...names, ...verbs.map(v => v.name)] : names;
  }
  return { handlers, verbs, follow, files, owner, runsFor, prepareAttach, commitAttach, dropOrphans, attachedNames, view, secretsFor };
}
