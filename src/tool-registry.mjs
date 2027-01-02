// Owner-managed tool registry. The owner registers tools and grants them to worker identities; a worker can only list
// and call what was granted to it. Registering, removing or granting never changes the MCP tools/list (this module has no
// MCP surface). Policy lives here, not in the model-facing dispatch tool: default deny, class match, schema-checked
// arguments, a closed set of handler kinds, redacted and capped results, and an audit log that never holds argument values.
import { createHash, randomUUID } from 'node:crypto';
import { redactOutput, redactSecrets } from './redaction.mjs';
import { preDispatchFailure } from './send-failure-codes.mjs';
import { execFile } from 'node:child_process';
import { compileSchema, validateValue, SchemaError } from './schema-subset.mjs';

export class RegistryError extends Error {
  constructor(code, message) { super(message ?? code); this.name = 'RegistryError'; this.code = code; }
}
const refuse = (code, message) => { throw new RegistryError(code, message); };

// Only the registry's local rolling-window limiters can supply a machine-readable delay.
const limiterSeconds = new WeakMap();
const addressedArchiveRevocations = new WeakSet();
const uncertainLocalPosts = new WeakSet();
const uncertainLocalPostReceipts = new WeakSet();
const UNCERTAIN_POST = 'the post may have been delivered; check its destination before retrying';
function uncertainLocalPost() {
  const error=new RegistryError('outcome_uncertain',UNCERTAIN_POST);
  uncertainLocalPosts.add(error);
  return error;
}
function rateLimitError(seconds) {
  const error = new RegistryError('rate_limited', `too many calls; retry_after ${seconds} s`);
  if (Number.isInteger(seconds) && seconds >= 1 && seconds <= 60) limiterSeconds.set(error, seconds);
  return error;
}

const mcpGuidance = new Map([
  ['rate_limited', 'too many calls; retry later'],
  ['idempotency_conflict', 'the key already belongs to a different call or authority; do not retry with a new key until you check the earlier outcome'],
  ['stale_registry', 'call list_tools again'],
  ['wrong_class', 'use the call tool that matches the class listed by list_tools'],
  ['invalid_arguments', 'check the tool schema and idempotency_key requirements'],
  ['in_progress', 'an earlier call is in progress; retry later with the same idempotency_key'],
  ['outcome_uncertain', 'an earlier write may have taken effect; check its destination before using a new key'],
  ['already_dispatched', 'the original effect was acknowledged; check its destination'],
  ['t3_send_not_attempted', 'the original send was refused before dispatch; renew exact owner approval before retrying the same request'],
  ['read_only_not_enforced', 'this declaration cannot run; ask the owner for an approved snapshot'],
  ['owner_notes_pending', 'read the owner notes with get, then retry with the same idempotency_key'],
  ['run_not_found', 'you have no run with this run_id; call run_follow without one to list yours'],
  ['worker_authority_revoked', 'worker authority was revoked'],
  ['worker_authority_unconfirmed', 'worker authority could not be confirmed'],
]);

// A run was refused only because too many run now. It is decided after the permission check, so it tells nobody that a tool exists.
const BUSY_RETRY_SECONDS = 5;
const busyLimit = {
  worker: max => `at most ${max} runs of yours may be active at once`,
  bridge: max => `at most ${max} runs of all workers together may be active at once`,
  queue: max => `at most ${max} runs may wait to start`,
};
function busyText({ limit, max } = {}) {
  const which = Object.hasOwn(busyLimit, limit ?? '') && Number.isInteger(max) ? busyLimit[limit](max) : 'too many runs are active';
  return `busy: nothing was started, and your permission is fine; ${which}. Try again after ${BUSY_RETRY_SECONDS} s or when a run has ended, with the same idempotency_key`;
}

// The MCP call-result boundary emits only fixed guidance and allowlisted data, never the
// handler's message or extra fields. Private absence and unavailability are indistinguishable.
export function registryMcpErrorResult(error) {
  if (!(error instanceof RegistryError)) return null;
  const code = error.code;
  if (code === 'busy') return { content: [{ type: 'text', text: busyText(error.busy) }], structuredContent: { code, retry_after_seconds: BUSY_RETRY_SECONDS }, isError: true };
  const guidance = addressedArchiveRevocations.has(error)
    ? 'the addressed archive input was revoked; ask the owner for a newly approved input'
    : uncertainLocalPosts.has(error)?UNCERTAIN_POST:mcpGuidance.get(code);
  if (guidance === undefined) {
    return { content: [{ type: 'text', text: 'tool_unavailable: tool unavailable' }], isError: true };
  }
  const retry = code === 'rate_limited' ? limiterSeconds.get(error) : undefined;
  return {
    content: [{ type: 'text', text: retry === undefined ? `${code}: ${guidance}` : `${code}: too many calls; retry_after ${retry} s` }],
    structuredContent: { code, ...(retry === undefined ? {} : { retry_after_seconds: retry }) },
    isError: true,
  };
}

// The server supplies its real live-claim check and fixed reader. Do not promote
// a whole-job input error unless the addressed archive itself has a durable,
// exact, revoked binding. The proof reads metadata only.
export function createRegistryArchiveRead({db,authorize,qualified,checkInputs,read}) {
  const revoked=db.prepare(`SELECT 1 FROM job_inputs i JOIN job_input_bindings b
    ON b.request_id=i.request_id AND b.alias=i.alias AND b.kind=i.kind
    AND b.input_id=i.artifact_id AND b.owner_hash=i.owner_hash AND b.generation=i.generation
    AND b.sha256=i.sha256 AND b.size=i.size AND b.projection=i.projection
    WHERE i.request_id=? AND i.alias=? AND i.kind='artifact_file' AND i.media_type='application/x-tar'
    AND b.store_id='bridge-artifacts/v1' AND b.disposition='input_scope_revoked'`);
  return {
    effectClass:'read',requireCurrentRead:true,authorizeReplay:({args,context})=>authorize(args,context),
    run({args,context}) {
      const before=authorize(args,context);
      try {checkInputs(args);return read(args,context);}
      catch(error) {
        if(error?.code==='invalid_arguments') throw new RegistryError('invalid_arguments','invalid archive read arguments');
        if(error?.code!=='input_scope_revoked') throw error;
        const after=authorize(args,context);
        if(!qualified()||canonical(before)!==canonical(after)||!revoked.get(args.request_id,args.alias))
          throw new RegistryError('tool_unavailable','tool unavailable');
        const safe=new RegistryError('input_scope_revoked','the addressed archive input was revoked');
        addressedArchiveRevocations.add(safe);
        throw safe;
      }
    },
  };
}


const NAME = /^[a-z][a-z0-9_]{0,63}$/;
const WORKER = /^[a-z][a-z0-9_-]{0,31}$/;
const T3_STANDING_MAX_MS=24*60*60_000;
const t3AudienceId=value=>typeof value==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:%-]{0,1023}$/.test(value);
const T3_READ_NAMES=new Set(['t3_thread_list','t3_thread_read','t3_thread_wait']);
const T3_NAMES = new Set(['t3_thread_list','t3_thread_read','t3_thread_wait','t3_thread_create','t3_thread_send','t3_thread_set']);
const RESERVED = new Set(['list_tools', 'call_tool_read', 'call_tool_write', ...T3_NAMES]);
const OWNER_READ_DECLARATION = 'owner_read_only_declaration';
const SNAPSHOT_GUIDANCE = 'Use an owner-approved snapshot_read attachment via dalan submit --worker NAME --tool FILE to read immutable evidence.';
const FORBIDDEN_KIND = /(delete|overwrite|unlink|truncate|wipe|destroy|remove)/i;
const FORBIDDEN_WORD = /^(delete|overwrite|remove|unlink|truncate|wipe|destroy|rm|rmdir|erase|replace)$/i;
// A pending reservation keeps its lease for the handler timeout plus a margin. Expiry allows a read to run again.
// An unresolved write keeps its reservation unless its handler can repeat the same durable operation safely.
export const HANDLER_TIMEOUT_MS = 15_000;
const LEASE_MARGIN_MS = 30_000;
export const LIMITS = Object.freeze({ resultBytes: 32768, callsPerMinute: 30, admissionPerMinute: 120, idempotencyKeyMax: 128, idempotencyTtlMs: 7 * 86_400_000, idempotencyLeaseMs: HANDLER_TIMEOUT_MS + LEASE_MARGIN_MS });

const canonical = value => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  return JSON.stringify(value) ?? 'null';
};
const sha256 = text => createHash('sha256').update(text).digest('hex');
// The definition hash recorded in the audit log. The hash a caller pins (callerHash below) also covers the caller's grants.
export const schemaHash = ({ name, description, input_schema, class: toolClass, handler }) => sha256(canonical({ name, description, input_schema, class: toolClass, handler: handler ?? null }));

// The lease follows the handler's real timeout: that timeout plus a margin (a handler without one gets the maximum).
const leaseMs = impl => (impl?.timeoutMs ?? HANDLER_TIMEOUT_MS) + LEASE_MARGIN_MS;
const iso = ms => new Date(ms).toISOString();
const workerName = worker => typeof worker === 'string' ? worker : worker?.name;
// Older dispatchers ignore scope on ordinary grants. The reserved key never matches an authenticated worker.
const scopedGrantWorker = worker => '@' + worker;
const publicGrantWorker = worker => worker.startsWith('@') ? worker.slice(1) : worker;
// Owner grant durations for `dalan tool grant --for`: a positive count plus s, m, h, d or w (for example 2h, 7d).
export function parseGrantDurationMs(value) {
  const match = typeof value === 'string' ? /^(\d+)([smhdw])$/.exec(value.trim()) : null;
  const ms = match ? Number(match[1]) * { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 }[match[2]] : NaN;
  if (!Number.isSafeInteger(ms) || ms <= 0) refuse('invalid_tool', 'grant duration must look like 30m, 2h, 7d or 2w');
  return ms;
}
const grantScope = row => row.scope === null ? null : JSON.parse(row.scope);

// This owner view describes expiry alone. It deliberately does not decide call authority.
export function projectToolGrants(db, observedAt, malformedScope = () => null) {
  return db.prepare('SELECT g.tool,g.worker,g.granted_at,g.scope,g.expires_at AS grant_expires_at FROM tool_grants g JOIN registered_tools t ON t.name=g.tool WHERE t.enabled=1')
    .all().map(({ scope: rawScope, grant_expires_at, ...row }) => {
      const scoped = row.worker.startsWith('@');
      let scope = rawScope;
      if (rawScope !== null) { try { scope = JSON.parse(rawScope); } catch { scope = malformedScope(rawScope); } }
      const outer = grant_expires_at == null ? null : Date.parse(grant_expires_at);
      const inner = scoped ? Date.parse(scope?.expires_at) : null;
      const dates = [outer, inner].filter(value => value !== null);
      const expiry_status = dates.some(value => Number.isFinite(value) && value <= observedAt) ? 'expired'
        : !Number.isFinite(observedAt) || dates.some(value => !Number.isFinite(value)) ? 'unverified'
        : dates.length ? 'not_expired' : 'unbounded';
      return { ...row, worker: publicGrantWorker(row.worker), scope,
        expires_at: grant_expires_at ?? scope?.expires_at ?? null,
        expiry_status, age_seconds: Math.max(0, Math.floor((observedAt - Date.parse(row.granted_at)) / 1000)),
        enforcer: 'tool_registry' };
    });
}

const configStrings = (value, out = []) => {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) value.forEach(v => configStrings(v, out));
  else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) { out.push(k); configStrings(v, out); }
  return out;
};

// Reuse the Store's monotonic clock so a wall-clock step cannot shorten or stretch a lease in a running bridge.
// `hooks.afterIdempotencyLookup` is a test seam that pauses a call between its lookup and its reservation.
export function createToolRegistry({ store, now = store.nowMs, handlers = {}, savedCurrent = null, audit = null, callsPerMinute = LIMITS.callsPerMinute, admissionPerMinute = LIMITS.admissionPerMinute, hooks = {} }) {
  const db = store.db;
  const windows = new Map();
  const record = entry => {
    const row = { at: iso(now()), kind: entry.kind, tool: entry.tool ?? null, worker: entry.worker ?? null,
      args_digest: entry.args_digest ?? null, outcome: entry.outcome, schema_hash: entry.schema_hash ?? null,
      grant_id: entry.grant_id ?? null, request_id: entry.request_id ?? null };
    const inserted = db.prepare('INSERT INTO tool_registry_log(at,kind,tool,worker,args_digest,outcome,schema_hash,grant_id,request_id) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(row.at, row.kind, row.tool, row.worker, row.args_digest, row.outcome, row.schema_hash, row.grant_id, row.request_id);
    try { audit?.(row); } catch { /* an audit sink must not break the registry */ }
    return inserted.lastInsertRowid;
  };
  const getTool = name => db.prepare('SELECT * FROM registered_tools WHERE name=?').get(name);
  // The registry version moves on every register, remove, grant, revoke, enable and disable, and never goes back.
  const registryVersion = () => db.prepare("SELECT value FROM tool_registry_meta WHERE key='version'").get()?.value ?? 0;
  const bump = () => db.prepare("INSERT INTO tool_registry_meta(key,value) VALUES('version',1) ON CONFLICT(key) DO UPDATE SET value=value+1").run();
  // What a caller pins: everything that decides what the call does, for this caller. It is computed from the live row,
  // so a changed description, schema, class, handler kind or config (target thread, argv template) or grant set moves it.
  // A handler kind that declares an effect class (impl.effectClass) fixes the class of every tool that uses it. A stored row
  // whose class disagrees (written by an older build, or by hand) is served and enforced as the declared class.
  const handlerFor = row => handlers[JSON.parse(row.handler).kind];
  const isOwnerDeclaration = row => JSON.parse(row.handler).kind === OWNER_READ_DECLARATION;
  const toolClass = row => isOwnerDeclaration(row) ? 'write' : handlerFor(row)?.effectClass ?? row.class;
  const readGrant = (tool, worker) => db.prepare('SELECT worker,scope,expires_at FROM tool_grants WHERE tool=? AND worker=?').get(tool, worker);
  const grantExpired = grant => grant?.expires_at != null && !(Date.parse(grant.expires_at) > now());
  const currentGrant = (row, worker) => {
    if (typeof worker !== 'string' || !WORKER.test(worker)) return null;
    const {saved_generation:generation,attached_request:request}=JSON.parse(row.handler);
    if(generation!==undefined&&(!savedCurrent?.(row.name,generation,now())||
      !db.prepare("SELECT 1 FROM assignments WHERE request_id=? AND status IN ('queued','claimed') AND cancelled_at IS NULL").get(request??null))) return null;
    const grant = db.prepare('SELECT worker,scope,expires_at FROM tool_grants WHERE tool=? AND worker IN (?,?) ORDER BY worker LIMIT 1')
      .get(row.name, worker, scopedGrantWorker(worker));
    // An expired owner grant counts exactly like an absent grant everywhere a grant is checked.
    if (!grant || grantExpired(grant)) return null;
    if (grant.worker === worker) return grant;
    // A handler that declares scopedWrite may hold an assignment-scoped grant for a write tool (an attached command tool).
    if (!handlerFor(row)?.authorizeGrant || (toolClass(row) !== 'read' && handlerFor(row).scopedWrite !== true)) return null;
    const scope = grantScope(grant);
    return scope && Date.parse(scope.expires_at) > now() ? grant : null;
  };
  const authorizedGrant = (row, worker, args) => {
    const grant = currentGrant(row, worker);
    if (!grant) return null;
    const scope = grant.worker === scopedGrantWorker(worker) ? grantScope(grant) : null;
    if (scope && !handlerFor(row).authorizeGrant(scope, args, worker)) return null;
    return { scope };
  };
  function hasScopedReadGrant(tool, worker, args) {
    const row = getTool(tool);
    return !!row && row.enabled === 1 && toolClass(row) === 'read' &&
      authorizedGrant(row, worker, args)?.scope != null;
  }
  const callerHash = (row, worker) => sha256(canonical({
    name: row.name, description: row.description, input_schema: JSON.parse(row.input_schema), class: toolClass(row), handler: JSON.parse(row.handler),
    caller: worker, grants: db.prepare('SELECT tool,scope,expires_at FROM tool_grants WHERE worker IN (?,?) ORDER BY tool,worker')
      .all(worker,scopedGrantWorker(worker)),
  }));
  // Owner views retain the registration/audit definition hash; only worker views pin caller grants.
  // Never bind an absent owner caller to the worker-specific SQLite query.
  const readOnlyView = row => {
    const handler = JSON.parse(row.handler);
    if (handler.kind === OWNER_READ_DECLARATION) return { read_only_declaration: handler.declaration };
    const impl = handlerFor(row);
    if (handler.kind === 'snapshot_read' && impl?.effectClass === 'read' && impl.requireCurrentRead === true)
      return { read_only_enforcement: 'immutable_snapshot' };
    return {};
  };
  const view = (row, worker) => ({ name: row.name, description: row.description, input_schema: JSON.parse(row.input_schema),
    class: toolClass(row), schema_hash: worker === undefined ? row.schema_hash : callerHash(row, worker), ...readOnlyView(row) });

  // An authority change and the discarding of the messages queued under it commit together or not at all, so no crash can
  // leave an old message that a later register, grant or enable of the same tool would deliver.
  const atomically = fn => store.inTransaction(fn);

  atomically(()=>{
    // Remove legacy approvals on the same Store before a rollback can see them.
    // Idempotent on each start; only built-in write roles, never owner command names or read grants.
    const broad=db.prepare(`DELETE FROM tool_grants WHERE worker NOT LIKE '@%' AND tool IN (
      SELECT name FROM registered_tools WHERE name IN ('t3_thread_create','t3_thread_send','t3_thread_set')
        AND json_valid(handler) AND json_extract(handler,'$.kind')='t3_control') RETURNING tool,worker`).all();
    if(broad.length) bump();
    for(const g of broad) record({kind:'revoke',tool:g.tool,worker:g.worker,outcome:'legacy_t3_write_removed'});
  });

  // Validates a spec exactly as register() does, writes nothing and returns the normalized definition.
  function prepare(spec, { allowExisting = false } = {}) {
    return prepareDefinition(spec, allowExisting, false);
  }
  function prepareDefinition(spec, allowExisting, ownerRegistration) {
    const bad = (code, message) => refuse(code, message);
    if (!spec || typeof spec !== 'object') bad('invalid_tool', 'tool spec must be an object');
    const { name, description, inputSchema, handler } = spec;
    if (typeof name !== 'string' || !NAME.test(name) || RESERVED.has(name)) bad('invalid_tool', 'name must match [a-z][a-z0-9_]{0,63} and not be a dispatch tool');
    if (typeof description !== 'string' || !description || description.length > 1000) bad('invalid_tool', 'description must be 1-1000 characters');
    if (spec.class !== 'read' && spec.class !== 'write') bad('invalid_tool', 'class must be read or write');
    if (!inputSchema || inputSchema.type !== 'object') bad('invalid_schema', 'inputSchema must be an object schema');
    let normalized;
    try { normalized = compileSchema(inputSchema); }
    catch (error) { if (error instanceof SchemaError) bad('invalid_schema', error.message); throw error; }
    if (!handler || typeof handler !== 'object' || typeof handler.kind !== 'string') bad('invalid_tool', 'handler.kind is required');
    const impl = handlers[handler.kind];
    if (!Object.hasOwn(handlers, handler.kind) || !impl) bad('unknown_handler_kind', `handler kind "${handler.kind.slice(0, 40)}" is not available`);
    if (impl.destructive === true || FORBIDDEN_KIND.test(handler.kind)) bad('forbidden_handler', 'handlers that delete or overwrite are not allowed');
    const { kind, ...config } = handler;
    // A handler that runs a command declares destructive:false by contract (a test suite deletes its own temp files), so the word
    // filter covers only the name and description for it.
    const words = impl.commandHandler === true ? [name, description] : configStrings(config);
    if (words.some(s => FORBIDDEN_WORD.test(s.trim()))) bad('forbidden_handler', 'handlers that delete or overwrite are not allowed');
    const allowed = new Set(impl.configKeys ?? []);
    for (const key of Object.keys(config)) if (!allowed.has(key)) bad('invalid_tool', `handler config key "${key.slice(0, 40)}" is not allowed for ${kind}`);
    const commandDeclaration = ownerRegistration && kind === 'command' && impl.commandHandler === true &&
      impl.effectClass === 'write' && spec.class === 'read';
    if (impl.effectClass && spec.class !== impl.effectClass && !commandDeclaration)
      bad('invalid_tool', `${kind} tools have side effects, so they must be registered with class "${impl.effectClass}"`);
    const context = { name, inputSchema: normalized };
    if (commandDeclaration) {
      if (typeof impl.validateReadOnlyDeclaration !== 'function')
        bad('invalid_tool', 'command declaration shape validator is unavailable');
      impl.validateReadOnlyDeclaration(config, context);
    } else impl.validateConfig?.(config, context);
    if (!allowExisting && getTool(name)) bad('duplicate_tool', `tool "${name}" is already registered`);
    const hash = schemaHash({ name, description, input_schema: normalized, class: spec.class, handler: { kind, ...config } });
    return { name, description, normalized, kind, config, hash, spec, commandDeclaration };
  }
  const register = spec => registerDefinition(spec, false);
  // The operator endpoint calls this only after the operator-key check.
  const registerOwner = spec => registerDefinition(spec, true);
  function registerDefinition(spec, ownerRegistration) {
    const { name, description, normalized, kind, config, hash, commandDeclaration } =
      prepareDefinition(spec, false, ownerRegistration);
    const created = iso(now());
    const declaration = commandDeclaration ? {
      status: 'owner_declared_unenforced', declared_class: 'read',
      declared_by: 'authenticated_operator', declared_at: created,
    } : null;
    // Save only the approved definition digest and metadata, not executable argv.
    // A distinct unsupported kind makes even a rolled-back bridge fail closed.
    const handler = declaration ? { kind: OWNER_READ_DECLARATION, definition_sha256: hash, declaration } : { kind, ...config };
    const effective = declaration ? 'write' : spec.class;
    const definitionHash = declaration ?
      schemaHash({ name, description, input_schema: normalized, class: effective, handler }) : hash;
    // Unsent rows left under this name (by an older build or a crash) belong to no registration and are discarded here.
    atomically(() => {
      db.prepare('INSERT INTO registered_tools(name,description,input_schema,class,handler,schema_hash,enabled,created_at) VALUES(?,?,?,?,?,?,1,?)')
        .run(name, description, JSON.stringify(normalized), effective, JSON.stringify(handler), definitionHash, created);
      dropQueued(name);
      bump();
      record({ kind: 'register', tool: name, outcome: declaration?.status ?? 'ok', schema_hash: definitionHash });
    });
    return { name, schema_hash: definitionHash,
      ...(declaration ? { class: effective, read_only_declaration: declaration, guidance: SNAPSHOT_GUIDANCE } : {}) };
  }
  // Withdrawing a tool, or a worker's grant, discards the messages that worker queued but never delivered, so they cannot
  // take effect later or be sent to the destination of a tool that reuses the name.
  function dropQueued(tool, worker) {
    if (worker === undefined) db.prepare('DELETE FROM tool_outbox WHERE tool=? AND sent_at IS NULL').run(tool);
    else db.prepare('DELETE FROM tool_outbox WHERE tool=? AND worker=? AND sent_at IS NULL').run(tool, worker);
  }
  function remove(name) {
    const row = getTool(name);
    if (!row) refuse('unknown_tool', `tool "${String(name).slice(0, 64)}" is not registered`);
    atomically(() => {
      db.prepare('DELETE FROM tool_grants WHERE tool=?').run(name);
      db.prepare('DELETE FROM registered_tools WHERE name=?').run(name);
      dropQueued(name);
      bump();
      record({ kind: 'remove', tool: name, outcome: 'ok', schema_hash: row.schema_hash });
    });
    return { name };
  }
  function setEnabled(name, enabled) {
    const row = getTool(name);
    if (!row) refuse('unknown_tool', `tool "${String(name).slice(0, 64)}" is not registered`);
    atomically(() => {
      db.prepare('UPDATE registered_tools SET enabled=? WHERE name=?').run(enabled ? 1 : 0, name);
      if (!enabled) dropQueued(name);
      bump();
      record({ kind: enabled ? 'enable' : 'disable', tool: name, outcome: 'ok', schema_hash: row.schema_hash });
    });
  }
  function grantChange(kind, name, worker, scope, options = {}) {
    let replaced=false;
    // --for DURATION (or an explicit expires_at) bounds an owner grant; neither keeps it open-ended.
    let expiresAt = null;
    if (kind === 'grant' && options?.for !== undefined) expiresAt = iso(now() + parseGrantDurationMs(options.for));
    else if (kind === 'grant' && options?.expires_at !== undefined) {
      if (typeof options.expires_at !== 'string' || !(Date.parse(options.expires_at) > now())) refuse('invalid_tool', 'grant expires_at must be a future time');
      expiresAt = iso(Date.parse(options.expires_at));
    }
    const row = getTool(name);
    if (!row) refuse('unknown_tool', `tool "${String(name).slice(0, 64)}" is not registered`);
    if (typeof worker !== 'string' || !WORKER.test(worker)) refuse('invalid_tool', 'worker must be a worker name');
    const t3Write=JSON.parse(row.handler).kind==='t3_control'&&!T3_READ_NAMES.has(name);
    if(kind==='grant'&&t3Write) {
      if(name!=='t3_thread_send') refuse('invalid_tool','this T3 operation has no supported exact standing effect');
      const args=scope?.arguments;
      if(!scope||Object.keys(scope).sort().join()!=='arguments,environment_id,request_id,thread_id,version'||
        scope.version!==1||![scope.request_id,scope.thread_id,scope.environment_id].every(t3AudienceId)||
        !args||typeof args!=='object'||Array.isArray(args)||args.threadId!==scope.thread_id||
        typeof args.idempotency_key!=='string'||!args.idempotency_key||args.idempotency_key.length>128||
        typeof args.message!=='string'||!args.message||expiresAt===null||Date.parse(expiresAt)-now()>T3_STANDING_MAX_MS)
        refuse('invalid_tool','T3 send requires an owner-approved exact request, thread, environment, arguments with idempotency_key and an expiry within 24h');
      scope={version:2,approval_id:randomUUID(),request_id:scope.request_id,thread_id:scope.thread_id,environment_id:scope.environment_id,
        arguments_sha256:sha256(canonical(args)),operation_key_sha256:sha256(args.idempotency_key)};
    }
    const impl = handlerFor(row);
    const restricted = scope != null && typeof impl?.prepareGrant === 'function' && (toolClass(row) === 'read' || impl.scopedWrite === true);
    if (scope != null && !restricted && !t3Write) {
      if (!scope || Object.keys(scope).join() !== 'threads' || !Array.isArray(scope.threads) ||
          scope.threads.some(id=>typeof id!=='string'||!id||id.length>128)) refuse('invalid_tool', 'scope must be {threads: [thread IDs]}');
      if (JSON.parse(row.handler).kind !== 't3_control') refuse('invalid_tool','thread scope applies only to T3 control grants');
    }
    atomically(() => {
      const reserved = scopedGrantWorker(worker);
      const remove = db.prepare('DELETE FROM tool_grants WHERE tool=? AND worker=?');
      const entry = { kind, tool: name, worker, outcome: 'ok', schema_hash: row.schema_hash };
      bump();
      if (kind === 'revoke') {
        // Capture before deleting, within the same transaction. Record each row actually removed.
        const grants = db.prepare(`SELECT grant_id,CASE WHEN json_valid(scope) THEN json_extract(scope,'$.request_id') END request_id
          FROM tool_grants WHERE tool=? AND worker IN (?,?) ORDER BY worker`).all(name, worker, reserved);
        remove.run(name, worker);
        remove.run(name, reserved);
        dropQueued(name, worker);
        if (!grants.length) record({ ...entry, outcome: 'no_grant' });
        for (const grant of grants) record({ ...entry, ...grant });
        return;
      }
      let change;
      if (restricted) {
        const bound = impl.prepareGrant({ worker, scope });
        remove.run(name, worker);
        change = db.prepare('INSERT INTO tool_grants(tool,worker,granted_at,scope,expires_at) VALUES(?,?,?,?,NULL) ON CONFLICT(tool,worker) DO UPDATE SET scope=excluded.scope,granted_at=excluded.granted_at,expires_at=NULL')
          .run(name, reserved, iso(now()), JSON.stringify(bound));
      } else {
        if(t3Write) {
          const claims=db.prepare(`SELECT c.claim_id,c.epoch,a.payload_hash,a.revision FROM assignments a JOIN claims c USING(request_id)
            WHERE a.request_id=? AND a.status='claimed' AND a.cancelled_at IS NULL AND a.delivery=? AND a.thread_id=?
            AND a.environment_id=? AND c.worker=? AND c.state='active' LIMIT 2`)
            .all(scope.request_id,'t3:'+scope.thread_id,scope.thread_id,scope.environment_id,worker);
          if(claims.length!==1||typeof claims[0].payload_hash!=='string') refuse('invalid_tool','T3 send approval needs one exact active claim and its current material');
          scope={...scope,...claims[0]};
          const prior=readGrant(name,reserved);
          if(prior&&!grantExpired(prior)) {
            let old;
            try {old=grantScope(prior);} catch {/* Report replacement of unreadable authority. */}
            replaced=!old||['request_id','thread_id','environment_id','arguments_sha256','claim_id','epoch','payload_hash','revision'].some(field=>old[field]!==scope[field]);
          }
          // Older dispatchers cannot interpret the private worker key.
          remove.run(name, worker);
          db.prepare('INSERT INTO tool_grants(tool,worker,granted_at,scope,expires_at) VALUES(?,?,?,?,?) ON CONFLICT(tool,worker) DO UPDATE SET granted_at=excluded.granted_at,scope=excluded.scope,expires_at=excluded.expires_at')
            .run(name,reserved,iso(now()),JSON.stringify(scope),expiresAt);
          bump();
          record({kind,tool:name,worker,outcome:'ok',schema_hash:row.schema_hash});
          return;
        }
        if (readGrant(name, reserved)) refuse('invalid_tool', 'revoke the assignment grant before adding a worker-wide grant');
        if (scope === undefined && expiresAt === null) change = db.prepare('INSERT OR IGNORE INTO tool_grants(tool,worker,granted_at) VALUES(?,?,?)').run(name,worker,iso(now()));
        else if (scope === undefined) change = db.prepare('INSERT INTO tool_grants(tool,worker,granted_at,expires_at) VALUES(?,?,?,?) ON CONFLICT(tool,worker) DO UPDATE SET granted_at=excluded.granted_at,expires_at=excluded.expires_at').run(name, worker, iso(now()), expiresAt);
        else change = db.prepare('INSERT INTO tool_grants(tool,worker,granted_at,scope,expires_at) VALUES(?,?,?,?,?) ON CONFLICT(tool,worker) DO UPDATE SET scope=excluded.scope,expires_at=COALESCE(excluded.expires_at,tool_grants.expires_at)').run(name, worker, iso(now()), scope===null?null:JSON.stringify(scope), expiresAt);
      }
      const grantID = record(entry);
      if (change.changes) db.prepare('UPDATE tool_grants SET grant_id=? WHERE tool=? AND worker=?')
        .run(grantID, name, restricted ? reserved : worker);
    });
    const stored = kind === 'grant' ? readGrant(name, worker) ?? readGrant(name, scopedGrantWorker(worker)) : null;
    return { name, worker, granted: kind === 'grant', expires_at: stored?.expires_at ?? null, ...(replaced?{replaced_active_approval:true}:{}) };
  }
  const grant = (name, worker, scope, options) => grantChange('grant', name, worker, scope, options);
  const revoke = (name, worker) => grantChange('revoke', name, worker);
  // Takes back what was granted to one worker name, apart from the tools in `keep`. A revoked tool stays revoked.
  const takeBack = (worker, keep) => atomically(() => {
    for (const { tool } of db.prepare('SELECT DISTINCT tool FROM tool_grants WHERE worker IN (?,?)').all(worker, scopedGrantWorker(worker)))
      if (!keep.includes(tool)) revoke(tool, worker);
  });

  function list() {
    return db.prepare('SELECT * FROM registered_tools ORDER BY name').all().map(row => ({
      ...view(row), handler: JSON.parse(row.handler), enabled: row.enabled === 1, created_at: row.created_at,
      workers: db.prepare('SELECT worker FROM tool_grants WHERE tool=? ORDER BY worker').all(row.name).map(g => publicGrantWorker(g.worker)),
      grants: db.prepare('SELECT worker,granted_at,expires_at FROM tool_grants WHERE tool=? ORDER BY worker').all(row.name).map(g => ({
        worker: publicGrantWorker(g.worker), granted_at: g.granted_at, expires_at: g.expires_at,
        age_seconds: Math.max(0, Math.floor((now() - Date.parse(g.granted_at)) / 1000)),
        expired: grantExpired(g),
      })),
      uncertain: db.prepare('SELECT count(*) n FROM tool_outbox WHERE tool=? AND sent_at IS NULL AND uncertain_at IS NOT NULL').get(row.name).n,
    }));
  }
  function availableWorkerTools(name) {
    if (typeof name !== 'string' || !WORKER.test(name)) return [];
    return db.prepare("SELECT t.* FROM registered_tools t WHERE t.enabled=1 AND json_extract(t.handler,'$.kind')!='t3_control' AND EXISTS (SELECT 1 FROM tool_grants g WHERE g.tool=t.name AND g.worker IN (?,?)) ORDER BY t.name")
      .all(name, scopedGrantWorker(name)).filter(row => currentGrant(row, name));
  }
  function listTools(worker) {
    const name = workerName(worker);
    return { registry_version: registryVersion(), tools: availableWorkerTools(name).map(row => view(row, name)) };
  }
  function hasWorkerTools(worker, definitions, handler) {
    const available=new Map(availableWorkerTools(workerName(worker)).map(row=>[row.name,row]));
    return definitions.every(definition=>{
      const row=available.get(definition.name);
      if(!row||toolClass(row)!=='write'||canonical(JSON.parse(row.handler))!==canonical(handler)) return false;
      const actual=JSON.parse(row.input_schema), expected=compileSchema(definition.inputSchema);
      // An older registration can retain optional protocol fields after a catalog switch.
      return canonical([...(actual.required??[])].sort())===canonical([...(expected.required??[])].sort())
        &&Object.entries(expected.properties).every(([key,schema])=>canonical(actual.properties?.[key])===canonical(schema));
    });
  }
  function lastChange() {
    const row = db.prepare("SELECT at,kind,tool,worker,schema_hash FROM tool_registry_log WHERE kind IN ('register','remove','grant','revoke','enable','disable') ORDER BY id DESC LIMIT 1").get();
    return row ? { ...row } : null;
  }

  function rateLimited(key) {
    const t = now(), recent = (windows.get(key) ?? []).filter(at => t - at < 60_000);
    if (recent.length >= callsPerMinute) { windows.set(key, recent); return Math.max(1, Math.ceil((recent[0] + 60_000 - t) / 1000)); }
    recent.push(t); windows.set(key, recent); return 0;
  }
  // One admission budget per verified worker, shared by every tool name and checked before anything else: lookup, refusal,
  // replay and audit. A call past it writes no audit row; it only bumps one counter per worker in tool_registry_meta
  // (updated in place, so it cannot grow). The window is in memory and restarts empty; the counter is durable.
  const admissions = new Map();
  function admit(name) {
    const key = typeof name === 'string' ? name.slice(0, 32) : '';
    const t = now(), recent = (admissions.get(key) ?? []).filter(at => t - at < 60_000);
    if (recent.length >= admissionPerMinute) {
      admissions.set(key, recent);
      db.prepare("INSERT INTO tool_registry_meta(key,value) VALUES(?,1) ON CONFLICT(key) DO UPDATE SET value=value+1").run(`admission_refused:${key}`);
      return Math.max(1, Math.ceil((recent[0] + 60_000 - t) / 1000));
    }
    recent.push(t); admissions.set(key, recent); return 0;
  }
  // Redact first, then cap. A result over the cap becomes {truncated:true, preview} whose serialized form fits the cap.
  const capResult = result => {
    const clean = redactOutput(result ?? null);
    const text = JSON.stringify(clean) ?? 'null';
    if (Buffer.byteLength(text, 'utf8') <= LIMITS.resultBytes) return clean;
    let length = LIMITS.resultBytes - 64;
    for (;;) {
      const capped = { truncated: true, preview: redactSecrets(text.slice(0, length)).text };
      if (Buffer.byteLength(JSON.stringify(capped), 'utf8') <= LIMITS.resultBytes) return capped;
      length = Math.floor(length * 0.9);
    }
  };

  const keyProblem = (key, required) => {
    if (key === undefined) return required ? 'idempotency_key is required for write calls' : null;
    if (typeof key !== 'string' || !key.length || key.length > LIMITS.idempotencyKeyMax) return `idempotency_key must be 1-${LIMITS.idempotencyKeyMax} characters`;
    return null;
  };

  // The one enforcement function. Order: per-worker admission budget, exact lookup, grant, class, schema hash, idempotency, arguments, rate limit,
  // handler. Unknown, ungranted and disabled tools share one refusal (tool_unavailable) so a worker cannot enumerate
  // tools it cannot use. The handler takes its target and config only from the registry row.
  async function callTool({ worker, tool, class: callClass, args, schema_hash: pinnedHash, idempotency_key: key, context = null }) {
    const name = workerName(worker);
    const admitWait = admit(name);
    if (admitWait) throw rateLimitError(admitWait);
    let digest = null;
    try { digest = sha256(canonical(args ?? null)); } catch { /* an unserializable argument has no digest */ }
    const row = typeof tool === 'string' ? getTool(tool) : null;
    const done = (outcome, error) => {
      record({ kind: 'call', tool: typeof tool === 'string' ? tool.slice(0, 64) : null, worker: typeof name === 'string' ? name.slice(0, 32) : null, args_digest: digest, outcome, schema_hash: row?.schema_hash });
      if (error) throw error;
    };
    const leaseLive = stored => stored.lease_expires_at != null && Date.parse(stored.lease_expires_at) > now();
    // Retryable and machine-readable: the code is in_progress and the message names the seconds left on the lease.
    const inProgress = stored => {
      const seconds = Math.max(1, Math.ceil((Date.parse(stored?.lease_expires_at ?? '') - now()) / 1000) || 1);
      done('replay_unfinished', new RegistryError('in_progress', `an earlier call with this idempotency_key is in progress; retry later with the same key in about ${seconds} s`));
    };
    const uncertain = () => done('outcome_uncertain', new RegistryError('outcome_uncertain', 'an earlier write may have taken effect; check its destination before using a new key'));
    const unavailable = outcome => ({ outcome, error: new RegistryError('tool_unavailable', 'tool unavailable') });
    const stale = () => ({ outcome: 'stale_registry', error: new RegistryError('stale_registry', 'call list_tools again') });
    const authorize = (current, previousHash) => {
      try {store.assertWorkerEnrollment?.(name);}
      catch(error) {return {outcome:error.code??'worker_authority_unconfirmed',error};}
      if (!current || JSON.parse(current.handler).kind === 't3_control') return unavailable('unknown_tool');
      const grant = authorizedGrant(current, name, args);
      // Same refusal as an absent grant; only the owner-visible registry log names the expiry.
      if (!grant) return unavailable(typeof name === 'string' && grantExpired(readGrant(current.name, name)) ? 'grant_expired' : 'not_granted');
      const { scope } = grant;
      if (current.enabled !== 1) return unavailable('disabled');
      const cls = toolClass(current);
      if (callClass !== cls) return { outcome: 'wrong_class', error: new RegistryError('wrong_class', isOwnerDeclaration(current)
        ? `wrong class: the command declaration does not authorize execution. ${SNAPSHOT_GUIDANCE}`
        : 'wrong class for this tool; see list_tools') };
      const hash = callerHash(current, name);
      if ((pinnedHash === undefined ? cls === 'write' : pinnedHash !== hash) || (previousHash !== undefined && previousHash !== hash)) return stale();
      return { hash, scope };
    };
    const deny = ({ outcome, error }) => { if (error) done(outcome, error); };
    const initial = authorize(row);
    deny(initial);
    const keyError = keyProblem(key, callClass === 'write');
    if (keyError) done('invalid_arguments', new RegistryError('invalid_arguments', keyError));
    const config = JSON.parse(row.handler);
    if (config.kind === OWNER_READ_DECLARATION) done('read_only_not_enforced',
      new RegistryError('read_only_not_enforced', `This owner declaration cannot run. ${SNAPSHOT_GUIDANCE}`));
    const impl = handlers[config.kind];
    if (impl?.requireCurrentRead && key !== undefined)
      done('invalid_arguments', new RegistryError('invalid_arguments', 'omit idempotency_key for live reads'));
    const call = { tool: row.name, worker: name, args, config, now, idempotencyKey: key, context, grantScope: initial.scope };
    const assertArguments = () => {
      const errors = validateValue(JSON.parse(row.input_schema), args);
      if (errors.length) done('invalid_arguments', new RegistryError('invalid_arguments', errors.slice(0, 5).join('; ')));
    };
    const claimAuthority = () => {
      try { return { binding: sha256(canonical([impl.authorizeReplay(call), digest, row.schema_hash])) }; }
      catch (error) { return { outcome: error.code ?? 'authorization_failed', error }; }
    };
    let binding;
    if (impl?.authorizeReplay) {
      // Claim-scoped receipts contain owner data. Check the live grant before any cached
      // response, and bind reservation and receipt to the authenticated caller and payload.
      assertArguments();
      const scoped = claimAuthority();
      deny(scoped);
      binding = scoped.binding;
    }
    const latestAuthority = () => {
      const authority = authorize(getTool(row.name), initial.hash);
      if (authority.error || binding === undefined) return authority;
      const scoped = claimAuthority();
      if (scoped.error || scoped.binding === binding) return scoped;
      if (impl.requireCurrentRead)
        return { outcome: 'authorization_failed', error: new RegistryError('authorization_failed', 'the claim changed during the read') };
      return { outcome: 'idempotency_conflict', error: new RegistryError('idempotency_conflict', 'the call no longer belongs to the same claim authority') };
    };
    // A pending row written before M-041 holds only {binding}; the taker may still adopt it when the binding matches (SQL below).
    const mayRetakePending = callClass === 'read' || (impl?.recoverPendingWrite === true && binding !== undefined);
    // Every reservation records the argument digest and schema hash, with or without authorizeReplay,
    // so reusing a key for a different call is a conflict instead of a replay of the first result.
    // Rows written before this (no digest/hash, pending outcome NULL) cannot be checked and keep legacy behaviour.
    const identity = { args_digest: digest, schema_hash: row.schema_hash, ...(binding === undefined ? {} : { binding }) };
    const checkBinding = outcome => {
      if ((binding !== undefined && binding !== outcome?.binding) ||
          (outcome?.args_digest !== undefined && outcome.args_digest !== digest) ||
          (outcome?.schema_hash !== undefined && outcome.schema_hash !== row.schema_hash))
        done('idempotency_conflict', new RegistryError('idempotency_conflict', 'the key already belongs to a different call'));
    };
    const pending = JSON.stringify(identity);
    const replay = outcome => {
      checkBinding(outcome);
      done('replayed');
      return { ok: true, result: outcome.result, replayed: true };
    };
    const readKey = () => db.prepare('SELECT * FROM tool_idempotency WHERE worker=? AND tool=? AND key=?').get(name, row.name, key);
    if (key !== undefined) {
      // Age completed receipts only. Expiring an unresolved write would allow it to execute twice.
      db.prepare("DELETE FROM tool_idempotency WHERE tool<>'t3_thread_send' AND state='done' AND COALESCE(completed_at, created_at) < ? AND COALESCE(json_extract(CASE WHEN json_valid(outcome) THEN outcome ELSE '{}' END,'$.verified_delivery'),'')<>'t3_outbox'").run(iso(now() - LIMITS.idempotencyTtlMs));
      for (;;) {
        const stored = readKey();
        const paused = hooks.afterIdempotencyLookup?.(stored);
        if (paused) await paused;
        deny(latestAuthority());
        if (stored?.state === 'pending') {
          checkBinding(stored.outcome ? JSON.parse(stored.outcome) : null);
          if (leaseLive(stored)) inProgress(stored);
          if (!mayRetakePending) {
            const current = readKey();
            if (current?.state !== 'pending' || current.lease_expires_at !== stored.lease_expires_at) continue;
            uncertain();
          }
        } else if (stored) {
          const outcome = JSON.parse(stored.outcome);
          if (outcome.ok) return replay(outcome);
          checkBinding(outcome);
          if(outcome.verified_delivery==='t3_outbox'&&outcome.code==='outcome_uncertain') done('replayed_failure',uncertainLocalPost());
          if (!outcome.retryable) done('replayed_failure', new RegistryError(outcome.code, outcome.message));
          // Free exactly the row we read (outcome, reservation time, lease and completion time). If another caller already
          // replaced it, this changes nothing and we read again instead of erasing theirs.
          if (db.prepare("DELETE FROM tool_idempotency WHERE worker=? AND tool=? AND key=? AND state='done' AND outcome=? AND created_at=? AND lease_expires_at IS ? AND completed_at IS ?").run(name, row.name, key, stored.outcome, stored.created_at, stored.lease_expires_at, stored.completed_at).changes === 0) continue;
        }
        break;
      }
    }
    if (!impl?.authorizeReplay) assertArguments();
    const rateWait = rateLimited(`${row.name}\0${name}`);
    if (rateWait) done('rate_limited', rateLimitError(rateWait));
    // Every write below is bound to this call's own lease, so a first attempt that wakes up after a takeover cannot
    // overwrite or delete the taker's row.
    const lease = iso(now() + leaseMs(impl));
    const mine = 'WHERE worker=? AND tool=? AND key=? AND state=\'pending\' AND lease_expires_at=?';
    const settle = outcome => { if (key !== undefined) db.prepare(`UPDATE tool_idempotency SET state='done', outcome=?, completed_at=? ${mine}`).run(JSON.stringify({...outcome,...identity}), iso(now()), name, row.name, key, lease); };
    // Authorize and claim in one transaction. No handler runs with authority from before the lookup pause.
    if (key !== undefined) {
      const stamp = iso(now());
      const reservation = atomically(() => {
        const authority = latestAuthority();
        if (authority.error) return authority;
        const taken = mayRetakePending && db.prepare("UPDATE tool_idempotency SET lease_expires_at=?, created_at=?, outcome=? WHERE worker=? AND tool=? AND key=? AND state='pending' AND (lease_expires_at IS NULL OR lease_expires_at <= ?) AND (outcome IS NULL OR outcome=? OR (json_extract(outcome,'$.args_digest') IS NULL AND json_extract(outcome,'$.binding') IS ?))")
          .run(lease, stamp, pending, name, row.name, key, stamp, pending, binding ?? null).changes === 1;
        if (taken) return {};
        const inserted = db.prepare("INSERT INTO tool_idempotency(worker,tool,key,state,outcome,created_at,lease_expires_at) VALUES(?,?,?,'pending',?,?,?) ON CONFLICT DO NOTHING")
          .run(name, row.name, key, pending, stamp, lease).changes === 1;
        return inserted ? {} : { blocked: true };
      });
      deny(reservation);
      if (reservation.blocked) {
        const current = readKey();
        // The winner may already have finished: replay its result rather than report it as in progress.
        const finished = current?.state === 'done' ? JSON.parse(current.outcome) : null;
        if (finished?.ok) return replay(finished);
        if (current) checkBinding(current.outcome ? JSON.parse(current.outcome) : null);
        if (!mayRetakePending && current?.state === 'pending' && !leaseLive(current)) uncertain();
        inProgress(current);
      }
    }
    const postUnconfirmed = () => {
      // Keep the pending fence if this settlement write itself fails.
      try {settle({ok:false,code:'outcome_uncertain',verified_delivery:'t3_outbox',retryable:false});} catch { /* local outbox proof remains */ }
      done('outcome_uncertain',uncertainLocalPost());
    };
    let result, recordRead;
    try {
      result = await impl.run({ ...call, ...(config.saved_generation!==undefined?{stillAuthorized:()=>{
        const current=getTool(row.name);
        return !!current&&current.enabled===1&&current.schema_hash===row.schema_hash&&!!authorizedGrant(current,name,args);
      }}:{}), recordOnRead: fn => { recordRead = fn; } });
    } catch (error) {
      if(uncertainLocalPosts.has(error)) postUnconfirmed();
      if(addressedArchiveRevocations.has(error)) deny(latestAuthority());
      if (error instanceof RegistryError) {
        // The handler refused before doing anything, so the key is free to use again.
        if (key !== undefined) db.prepare(`DELETE FROM tool_idempotency ${mine}`).run(name, row.name, key, lease);
        done(error.code, error);
      }
      const message = redactSecrets(error?.userMessage ?? 'handler failed; retry later').text;
      settle({ ok: false, code: 'handler_failed', message, retryable: error?.notDelivered === true });
      done('handler_failed', new RegistryError('handler_failed', message));
    }
    if(uncertainLocalPostReceipts.has(result)) postUnconfirmed();
    // Replies containing current private data may not outlive the grant that permitted the read.
    if (impl?.requireCurrentRead) deny(latestAuthority());
    const capped = capResult(result);
    // Record delivery evidence only after the final authority check and with the exact reply intact.
    if (impl?.requireCurrentRead && recordRead) {
      if (JSON.stringify(capped) !== JSON.stringify(result)) {
        done('handler_failed', new RegistryError('handler_failed', 'live read reply was altered'));
      }
      recordRead();
    }
    settle({ ok: true, result: capped });
    done('ok');
    return { ok: true, result: capped };
  }

  // Internal registrations share the existing grant/revoke/enable policy, but are never dispatch tools.
  // Provision a worker once: restarting must not restore a revoked grant.
  function initializeT3Grants(names, workers) {
    atomically(()=>{
      // Older registries allowed these names. Never turn an ordinary tool into an
      // implicit grant while upgrading; leave it untouched for operator resolution.
      for(const name of names) {
        if(!T3_NAMES.has(name)) refuse('invalid_tool','unknown T3 authority tool');
        const existing=getTool(name);
        if(existing && JSON.parse(existing.handler).kind!=='t3_control') refuse('reserved_tool_conflict',`registered tool ${name} conflicts with T3 authority; remove or rename it before enabling T3 tools`);
      }
      for(const name of names) {
        const definition={name,description:'Job-scoped T3 authority',input_schema:{type:'object',properties:{},additionalProperties:false},
          class:['t3_thread_list','t3_thread_read','t3_thread_wait'].includes(name)?'read':'write',handler:{kind:'t3_control'}};
        db.prepare(`INSERT OR IGNORE INTO registered_tools(name,description,input_schema,class,handler,schema_hash,created_at)
          VALUES(?,?,?,?,?,?,?)`).run(name,definition.description,JSON.stringify(definition.input_schema),definition.class,JSON.stringify(definition.handler),schemaHash(definition),iso(now()));
      }
      for(const worker of workers) {
        const key=`t3_initialized:${worker}`;
        if(db.prepare('SELECT 1 FROM tool_registry_meta WHERE key=?').get(key)) continue;
        for(const name of names) if(T3_READ_NAMES.has(name)) grant(name,worker);
        db.prepare('INSERT INTO tool_registry_meta(key,value) VALUES(?,1)').run(key);
      }
    });
  }
  // Provision the built-in definitions and each worker's grant once. A removal or revocation
  // stays in force after restart, and an existing owner tool keeps its name and grants.
  function initializeWorkerTools(specs, workers) {
    return atomically(()=>{
      const conflicts=[];
      const names=[...workers];
      const seeded=db.prepare('SELECT 1 FROM tool_registry_meta WHERE key=?');
      const mark=db.prepare('INSERT INTO tool_registry_meta(key,value) VALUES(?,1)');
      for(const spec of specs) {
        const key=`worker_tool:${spec.name}`, existing=getTool(spec.name);
        if(existing && JSON.parse(existing.handler).kind!==spec.handler.kind) {
          conflicts.push(spec.name);
          continue;
        }
        if(!seeded.get(key)) {
          if(!existing) register(spec);
          mark.run(key);
        }
        if(!getTool(spec.name)) continue;
        for(const worker of names) {
          const grantKey=`${key}:${worker}`;
          if(seeded.get(grantKey)) continue;
          grant(spec.name,worker);
          mark.run(grantKey);
        }
      }
      return conflicts;
    });
  }
  async function dispatchT3Standing(tool,principal,args,dispatch) {
    const unavailable=()=>refuse('tool_unavailable','T3 effect needs a current, exact owner approval for this operation and audience');
    const uncertain=()=>refuse('outcome_uncertain','the original T3 effect may have been accepted; check its destination, do not send again');
    if(tool!=='t3_thread_send'||typeof principal?.worker!=='string'||!WORKER.test(principal.worker)) unavailable();
    const digest=sha256(canonical(args)), worker=principal.worker;
    const bound=store.transaction(()=>{
      const row=db.prepare(`SELECT g.scope,g.expires_at FROM tool_grants g JOIN registered_tools t ON t.name=g.tool
        WHERE g.tool=? AND g.worker=? AND t.enabled=1 AND json_valid(t.handler) AND json_extract(t.handler,'$.kind')='t3_control'`)
        .get(tool,scopedGrantWorker(worker));
      if(!row?.expires_at||grantExpired(row)) return unavailable();
      let scope;
      try {scope=JSON.parse(row.scope);} catch {return unavailable();}
      if(!scope||scope.version!==2||!t3AudienceId(scope.approval_id)||scope.thread_id!==args?.threadId||scope.arguments_sha256!==digest||
        ![scope.request_id,scope.thread_id,scope.environment_id].every(t3AudienceId)||
        typeof args.idempotency_key!=='string'||scope.operation_key_sha256!==sha256(args.idempotency_key)) return unavailable();
      const claim=db.prepare(`SELECT c.*,a.payload_hash,a.revision FROM assignments a JOIN claims c USING(request_id)
        WHERE a.request_id=? AND a.status='claimed' AND a.cancelled_at IS NULL AND a.delivery=? AND a.thread_id=?
        AND a.environment_id=? AND c.worker=? AND c.subject=? AND c.state='active'`)
        .get(scope.request_id,'t3:'+scope.thread_id,scope.thread_id,scope.environment_id,worker,principal.subject);
      if(!claim||['claim_id','epoch','payload_hash','revision'].some(field=>claim[field]!==scope[field])||!store.liveHeldClaim(claim.request_id,claim.claim_id,principal.subject,worker)) return unavailable();
      try {store.assertMutationConnection(claim.request_id,claim,principal.builtin?(principal.connection_id??''):null);}
      catch {return unavailable();}
      // A known acceptance is historical only. An unresolved record has no expiry/retry edge.
      // A new approval using the same operation key never extends its original semantics.
      const key=sha256(canonical(['t3-standing-v1',scope.request_id,scope.operation_key_sha256]));
      const past=db.prepare('SELECT state,outcome FROM tool_idempotency WHERE worker=? AND tool=? AND key=?').get(worker,tool,key);
      const binding={approval:scope.approval_id,digest,claim:scope.claim_id,epoch:scope.epoch,material:sha256(canonical([scope.payload_hash,scope.revision]))};
      if(past?.state==='done') refuse('already_dispatched','the original effect was already acknowledged; check its destination');
      if(past) {
        let old;
        try {old=JSON.parse(past.outcome);} catch {/* Legacy or unknown records are never retried. */}
        if(old?.stage!=='pre_send_refused') return uncertain();
        if(old.approval===binding.approval||['digest','claim','epoch','material'].some(k=>old[k]!==binding[k]))
          refuse('t3_send_not_attempted','The original T3 send was refused before dispatch. Renew exact owner approval for this same active claim and request before retrying.');
      }
      const pending=JSON.stringify({...binding,stage:'pending'});
      db.prepare(`INSERT INTO tool_idempotency(worker,tool,key,state,outcome,created_at) VALUES(?,?,?,'pending',?,?)
        ON CONFLICT(worker,tool,key) DO UPDATE SET outcome=excluded.outcome,created_at=excluded.created_at`)
        .run(worker,tool,key,pending,iso(now()));
      const soleExposure=store.markT3StandingExposure(claim,tool,scope.approval_id);
      return {key,binding,pending,soleExposure,audience:{threadId:scope.thread_id,environmentId:scope.environment_id,requestId:scope.request_id}};
    });
    // A later revoke does not undo a send already accepted by the host.
    let result;
    try { result=await dispatch(bound.audience); }
    catch(error) {
      const knownBeforeSend=preDispatchFailure(error)||(!error?.cleanupUnconfirmed&&
        ['T3_AUDIENCE_CHANGED','T3_USAGE','T3_TICKET','THREAD_NOT_FOUND','THREAD_DELETED','THREAD_ARCHIVED','THREAD_SETTLED'].includes(error?.t3ErrorCode??error?.code));
      if(!knownBeforeSend) return uncertain();
      try {
        store.transaction(()=>{
          if(db.prepare("UPDATE tool_idempotency SET outcome=? WHERE worker=? AND tool=? AND key=? AND state='pending' AND outcome=?")
            .run(JSON.stringify({...bound.binding,stage:'pre_send_refused'}),worker,tool,bound.key,bound.pending).changes!==1) return uncertain();
          if(bound.soleExposure!==null) db.prepare(`UPDATE claims SET effect_exposed_at=NULL,effect_exposed_basis=NULL
            WHERE request_id=? AND claim_id=? AND epoch=? AND state='active' AND effect_exposed_basis=?`)
            .run(bound.audience.requestId,bound.binding.claim,bound.binding.epoch,bound.soleExposure);
        });
      } catch { return uncertain(); }
      return refuse('t3_send_not_attempted','T3 refused before sending. Renew exact owner approval before retrying the same request.');
    }
    try {
      if(db.prepare("UPDATE tool_idempotency SET state='done',completed_at=? WHERE worker=? AND tool=? AND key=? AND state='pending' AND outcome=?")
        .run(iso(now()),worker,tool,bound.key,bound.pending).changes!==1) return uncertain();
    } catch { return uncertain(); }
    return result;
  }
  function t3Threads(tool, principal) {
    // The legacy local principal also resolves to a worker; it has no owner bypass.
    const row=db.prepare("SELECT g.scope,g.expires_at FROM tool_grants g JOIN registered_tools t ON t.name=g.tool WHERE g.tool=? AND g.worker=? AND t.enabled=1 AND json_extract(t.handler,'$.kind')='t3_control'").get(tool,principal.worker);
    if(!row||grantExpired(row)) refuse('tool_unavailable','tool unavailable');
    const scope=row.scope===null?null:JSON.parse(row.scope);
    if(scope!==null&&(!Array.isArray(scope.threads)||Object.keys(scope).join()!=='threads')) refuse('tool_unavailable','tool unavailable');
    const threads=new Map();
    for(const claim of db.prepare(`SELECT c.*,a.delivery,a.environment_id FROM assignments a CROSS JOIN claims c USING(request_id)
      WHERE c.worker=? AND c.subject=? AND c.state='active' AND a.status='claimed'`).all(principal.worker,principal.subject)) {
      if(store.leaseExpired(claim)||!claim.delivery?.startsWith('t3:')||!claim.environment_id) continue;
      try { store.assertWorkerConnection(claim.request_id,claim.claim_id,principal.subject,principal.worker,principal.builtin?(principal.connection_id??''):null); }
      catch { continue; }
      const thread=claim.delivery.slice(3);
      if(scope===null||scope.threads.includes(thread)) {
        if(!threads.has(claim.environment_id)) threads.set(claim.environment_id,new Set());
        threads.get(claim.environment_id).add(thread);
      }
    }
    return threads;
  }
  function listGrants() {
    return db.prepare('SELECT g.tool,g.worker,g.granted_at,g.scope,g.expires_at FROM tool_grants g JOIN registered_tools t ON t.name=g.tool WHERE t.enabled=1')
      .all().map(row => {
        const scope = grantScope(row);
        return {...row,worker:publicGrantWorker(row.worker),scope,expires_at:row.expires_at??scope?.expires_at??null,
          age_seconds:Math.max(0,Math.floor((now()-Date.parse(row.granted_at))/1000)),expired:grantExpired(row)};
      });
  }
  return { register, registerOwner, prepare, getTool: name => { const row = getTool(name); return row ? { ...row, handler: JSON.parse(row.handler) } : null; }, remove, grant, revoke, takeBack, list, listGrants, listTools, hasWorkerTools, registryVersion, callTool, hasScopedReadGrant, setEnabled, lastChange, initializeT3Grants, initializeWorkerTools, t3Threads, dispatchT3Standing };
}

// ---- t3_post: the owner_message handler ----------------------------------------------------------------------------
const MESSAGE_KINDS = new Set(['question', 'blocker']);
const MESSAGE_INTERVAL_MS = 10 * 60_000;
const MESSAGE_BATCH_CHARS = 8000;
// A global budget for the whole tool, across workers. Held and retried messages count; so does a failed attempt.
const MESSAGE_HOURLY_CAP = 6;
const MESSAGE_DAILY_CAP = 30;

// Default delivery: the host `t3-post` command, which posts through T3's /mcp so the message shows as an agent chip.
// execFile with an argv array (no shell); the message goes on stdin, never in argv. There is no fallback to posting as
// the owner: exit 3 (not sent), a timeout, a spawn failure and any other failure all leave the message queued.
const POST_TIMEOUT_MS = HANDLER_TIMEOUT_MS;
const senderName = worker => (String(worker).replace(/[^A-Za-z0-9-]/g, '-').slice(0, 40) || 'worker');

// A zero, negative, non-numeric or too long timeout is refused: the lease assumes no handler outlives HANDLER_TIMEOUT_MS.
const checkTimeout = timeoutMs => {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > HANDLER_TIMEOUT_MS) throw new RangeError(`timeoutMs must be a number from 1 to ${HANDLER_TIMEOUT_MS}`);
  return timeoutMs;
};

export function createT3PostCommand({ command = 't3-post', timeoutMs = POST_TIMEOUT_MS } = {}) {
  checkTimeout(timeoutMs);
  return ({ threadId, label, text }) => new Promise((resolve, reject) => {
    const args = ['--as', senderName(label), '--kind', 'script', '--mode', 'queue', '--thread', threadId];
    const child = execFile(command, args, { timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 64 * 1024, windowsHide: true }, (error, _out, stderr) => {
      if (!error) return resolve();
      const reason = error.killed ? 'timed out' : error.code === 'ENOENT' ? 't3-post not found on PATH' : `exit ${error.code}`;
      const detail = redactSecrets(String(stderr ?? '').trim().slice(0, 300)).text.slice(0, 300);
      reject(Object.assign(new Error(`t3-post failed: ${reason}${detail ? `: ${detail}` : ''}`), { exitCode: error.code }));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(text);
  });
}

export function createT3PostHandler({ store, post, command, timeoutMs, now = Date.now, intervalMs = MESSAGE_INTERVAL_MS, hourlyCap = MESSAGE_HOURLY_CAP, dailyCap = MESSAGE_DAILY_CAP }) {
  if (timeoutMs !== undefined) checkTimeout(timeoutMs);
  post ??= createT3PostCommand({ command, timeoutMs });
  const db = store.db;
  // The budget: every post attempt is a row in tool_post_log, whether a call or a timer retry made it.
  const since = ms => db.prepare("SELECT count(*) n FROM tool_post_log WHERE at > ? AND outcome != 'rate_limited'").get(iso(now() - ms)).n;
  const overBudget = () => since(3_600_000) >= hourlyCap || since(86_400_000) >= dailyCap;
  const logPost = (outcome, tool, worker, kind) => db.prepare('INSERT INTO tool_post_log(at,tool,worker,message_kind,outcome) VALUES(?,?,?,?,?)').run(iso(now()), tool, worker, kind, outcome).lastInsertRowid;
  const settleLog = (id, outcome) => db.prepare('UPDATE tool_post_log SET outcome=? WHERE id=?').run(outcome, id);

  // One flush at a time per tool, worker and thread. A flush selects its rows only after it holds the turn, so a message
  // another flush already sent is never selected twice. (One bridge process owns the database.)
  const turns = new Map();
  const inTurn = (key, fn) => {
    const result = (turns.get(key) ?? Promise.resolve()).then(fn);
    const tail = result.catch(() => {});
    turns.set(key, tail);
    tail.then(() => { if (turns.get(key) === tail) turns.delete(key); });
    return result;
  };
  const lastSent = (tool, worker) => db.prepare('SELECT max(sent_at) AS at FROM tool_outbox WHERE tool=? AND worker=?').get(tool, worker).at;
  // The shared delivery path, for calls and for the timer. Returns {held} while the 10-minute window is open; the timer
  // path also stays inside the budget and logs its attempt. A failure that does not prove the message was undelivered
  // (only t3-post exit 3 does) marks the rows uncertain: they are never retried automatically.
  function flush(tool, worker, threadId, { timer = false } = {}) {
    return inTurn(`${tool}\0${worker}\0${threadId}`, async () => {
      store.assertWorkerEnrollment?.(worker);
      const rows = db.prepare('SELECT * FROM tool_outbox WHERE tool=? AND worker=? AND thread_id=? AND sent_at IS NULL AND uncertain_at IS NULL ORDER BY id').all(tool, worker, threadId);
      if (!rows.length) return { sent: 0, remaining: 0 };
      const last = lastSent(tool, worker);
      if (last && now() - Date.parse(last) < intervalMs) return { held: true, retry_after_ms: Math.max(0, intervalMs - (now() - Date.parse(last))) };
      if (timer && overBudget()) return { held: true, retry_after_ms: 60_000 };
      const attempt = timer ? logPost('pending', tool, worker, rows[0].kind) : null;
      const batch = []; let chars = 0;
      for (const row of rows) {
        const part = `[${row.kind}] ${row.text}`;
        if (batch.length && chars + part.length > MESSAGE_BATCH_CHARS) break;
        batch.push({ row, part }); chars += part.length;
      }
      const marks = batch.map(() => '?').join(',');
      // An unresolved dispatch is durable before contacting the receiver.
      db.prepare(`UPDATE tool_outbox SET uncertain_at=? WHERE id IN (${marks})`).run(iso(now()), ...batch.map(b => b.row.id));
      try { await post({ threadId, label: worker, text: batch.map(b => b.part).join('\n\n') }); }
      catch (error) {
        if (error?.exitCode === 3) db.prepare(`UPDATE tool_outbox SET uncertain_at=NULL WHERE id IN (${marks})`).run(...batch.map(b => b.row.id));
        if (attempt) settleLog(attempt, 'failed');
        throw error;
      }
      db.prepare(`UPDATE tool_outbox SET sent_at=?, uncertain_at=NULL WHERE id IN (${marks})`).run(iso(now()), ...batch.map(b => b.row.id));
      if (attempt) settleLog(attempt, 'sent');
      return { sent: batch.length, remaining: rows.length - batch.length };
    });
  }
  // A queued message the timer can never deliver (no thread, or no enabled tool granted to its worker that still points at
  // its thread) is discarded, so it cannot sit in the queue forever or be revived by a later grant.
  const pruneUndeliverable = () => db.prepare(`DELETE FROM tool_outbox WHERE sent_at IS NULL AND (thread_id = '' OR NOT EXISTS (
    SELECT 1 FROM registered_tools t JOIN tool_grants g ON g.tool=t.name
    WHERE t.name=tool_outbox.tool AND t.enabled=1 AND g.worker=tool_outbox.worker AND (g.expires_at IS NULL OR g.expires_at > ?)
      AND json_extract(t.handler,'$.thread_id')=tool_outbox.thread_id))`).run(iso(now()));
  // Timer path: retry held messages whose rate window has passed. Returns the number of messages sent.
  async function flushDue() {
    pruneUndeliverable();
    const groups = db.prepare("SELECT tool, worker, thread_id FROM tool_outbox WHERE sent_at IS NULL AND uncertain_at IS NULL AND thread_id != '' GROUP BY tool, worker, thread_id").all();
    let sent = 0;
    for (const { tool, worker, thread_id } of groups) {
      // Authority is checked again at delivery: the tool is still registered and enabled, the worker still holds its grant,
      // and the tool still points at the thread the message was queued for.
      const row = db.prepare('SELECT t.handler FROM registered_tools t JOIN tool_grants g ON g.tool=t.name WHERE t.name=? AND t.enabled=1 AND g.worker=? AND (g.expires_at IS NULL OR g.expires_at > ?)').get(tool, worker, iso(now()));
      if (!row || JSON.parse(row.handler).thread_id !== thread_id) continue;
      try { sent += (await flush(tool, worker, thread_id, { timer: true })).sent ?? 0; }
      catch { /* kept queued; the next tick or call retries */ }
    }
    return sent;
  }
  const hasHeld = () => { pruneUndeliverable(); return db.prepare('SELECT 1 FROM tool_outbox WHERE sent_at IS NULL AND uncertain_at IS NULL LIMIT 1').get() !== undefined; };
  return {
    flushDue, hasHeld, timeoutMs: timeoutMs ?? POST_TIMEOUT_MS,
    configKeys: ['thread_id'],
    // Posting a message is a write effect, so a t3_post tool is always class write.
    effectClass: 'write',
    validateConfig(config, tool) {
      if (typeof config.thread_id !== 'string' || !config.thread_id || config.thread_id.length > 128) refuse('invalid_tool', 't3_post needs handler.thread_id');
      const props = tool.inputSchema.properties;
      if (props.kind?.type !== 'string' || props.text?.type !== 'string') refuse('invalid_tool', 't3_post tools take string "kind" and "text"');
    },
    async run({ tool, worker, args, config, idempotencyKey }) {
      if (!MESSAGE_KINDS.has(args.kind)) refuse('invalid_arguments', 'kind must be question or blocker');
      if (typeof args.text !== 'string' || !args.text.trim() || args.text.length > 2000) refuse('invalid_arguments', 'text must be 1-2000 characters');
      // A lost delivery acknowledgement stays uncertain. If an earlier attempt under this key already posted (its row is marked sent) but the
      // registry never settled, return that receipt instead of posting again.
      const digest = createHash('sha256').update(canonical([args.kind, args.text])).digest('hex');
      const earlier = idempotencyKey ? db.prepare('SELECT args_digest, sent_at, uncertain_at FROM tool_outbox WHERE tool=? AND worker=? AND idempotency_key=? ORDER BY id DESC LIMIT 1').get(tool, worker, idempotencyKey) : undefined;
      // A reused key must carry the same message. Rows from an older build have no digest and keep the old behaviour.
      if (earlier?.args_digest && earlier.args_digest !== digest) refuse('invalid_arguments', 'idempotency key reused with different content');
      const exactUncertain=()=>!!idempotencyKey&&!!db.prepare(`SELECT 1 FROM tool_outbox
        WHERE tool=? AND worker=? AND idempotency_key=? AND thread_id=? AND args_digest=?
        AND sent_at IS NULL AND uncertain_at IS NOT NULL`).get(tool,worker,idempotencyKey,config.thread_id,digest);
      const sentRow = earlier?.sent_at != null;
      if (sentRow) return { queued: false, sent: 1, remaining: 0, note: 'already sent; receipt reused' };
      if (earlier?.uncertain_at != null) {
        const receipt={queued:false,sent:0,remaining:0,delivery_uncertain:true,note:UNCERTAIN_POST};
        if(exactUncertain()) uncertainLocalPostReceipts.add(receipt);
        return receipt;
      }
      const stamp = iso(now());
      // Budget first: every attempt that gets this far is logged with its kind, and counts until it ages out.
      if (overBudget()) { logPost('rate_limited', tool, worker, args.kind); refuse('rate_limited', 'message budget reached; retry later'); }
      const logId = logPost('pending', tool, worker, args.kind);
      const settle = outcome => settleLog(logId, outcome);
      // A retry under the same key reuses its queued message instead of adding a second one.
      const queued = idempotencyKey ? db.prepare('SELECT 1 FROM tool_outbox WHERE tool=? AND worker=? AND idempotency_key=? AND sent_at IS NULL').get(tool, worker, idempotencyKey) : undefined;
      if (!queued) db.prepare('INSERT INTO tool_outbox(tool,worker,kind,text,created_at,thread_id,idempotency_key,args_digest) VALUES(?,?,?,?,?,?,?,?)').run(tool, worker, args.kind, args.text, stamp, config.thread_id, idempotencyKey ?? null, digest);
      try {
        const result = await flush(tool, worker, config.thread_id);
        if (result.held) { settle('held'); return { queued: true, retry_after_ms: result.retry_after_ms, note: 'held and merged into the next message' }; }
        settle('sent'); return { queued: false, ...result };
      }
      catch (error) {
        if(exactUncertain()) {
          try {settle('failed');} catch { /* the durable outbox already proves the uncertainty */ }
          throw uncertainLocalPost();
        }
        settle('failed');
        if(['worker_authority_revoked','worker_authority_unconfirmed'].includes(error?.code))
          throw new RegistryError(error.code,error.message); // the flush never reserved or attempted the send
        // Only exit 3 proves nothing was delivered,
        // which is the one case where the caller may retry under the same idempotency key.
        throw Object.assign(new Error('delivery failed'), { userMessage: error?.exitCode === 3 ? 'delivery failed; the message is kept queued, retry later' : 'delivery failed and the message may have been delivered; it is not retried automatically, check the thread', cause: error, notDelivered: error?.exitCode === 3 });
      }
    },
  };
}
