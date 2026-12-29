#!/usr/bin/env node
// Dalan's T3 command. The T3 adapter (src/t3.mjs) runs this file as a child process for every thread operation, so a hung
// T3 call is bounded and killed like any CLI call. It speaks the small command language the adapter has always used
// (`threads inspect|read|send|list|create|wait|set`, `projects list`) and answers with one JSON envelope,
// `{ok:true,data}` or `{ok:false,error:{code,message}}`, and a non-zero exit on failure. `not_sent:true` beside the code says that
// `threads send` ended before it handed the message to T3; without it, nobody knows.
//
// It talks only to supported T3 surfaces: the local server's HTTP API and orchestration WebSocket, authorized by a short
// session from the matching `t3 auth session issue`, and the `t3 thread start` command. It never runs `t3code`, which on a
// desktop install is the T3 app itself, and it never opens T3's databases.
import { execFile } from 'node:child_process';
import { lstatSync, mkdirSync, readFileSync, realpathSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { t3Home, runtime, cliCommand, issueSession, revokeSession, authenticatedRequest, rpcRequest } from './t3-transport.mjs';
import { writeAtomic } from './as-files.mjs';

const execFileAsync = promisify(execFile);
const activeStatuses = new Set(['preparing', 'starting', 'running', 'waiting']);

export class T3CliError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

function parse(argv) {
  const positional = [], flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) { positional.push(arg); continue; }
    const name = arg.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) { flags[name] = true; continue; }
    i++;
    if (name === 'option') (flags.option ??= []).push(next);
    else flags[name] = next;
  }
  return { positional, flags };
}

const readStdin = async () => {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
};

export function assertT3Environment(actual, expected) {
  if(expected!==undefined&&(!actual||actual!==expected))
    throw new T3CliError('T3_AUDIENCE_CHANGED','T3 effect refused: the approved environment is not current');
}

// One T3 session per command: issued for this call, revoked when it ends, never printed.
async function withSession(fn, expectedEnvironment) {
  const target = await runtime(t3Home());
  assertT3Environment(target.environmentId,expectedEnvironment);
  const command = await cliCommand(target.serverVersion);
  const session = await issueSession(command, target.baseDir);
  try { return await fn({ ...target, command, token: session.token }); }
  finally { await revokeSession(command, target.baseDir, session.sessionId); }
}

const get = (s, pathname) => authenticatedRequest(s.origin, s.token, pathname);

export async function dispatch(s, command, {expectedEnvironment,readRuntime=runtime,request=authenticatedRequest,invoke=rpcRequest,onHandOver=()=>{}}={}) {
  const issued = await request(s.origin, s.token, '/api/auth/websocket-ticket', 'POST');
  if (typeof issued?.ticket !== 'string' || !issued.ticket) throw new T3CliError('T3_TICKET', 'T3 did not issue a WebSocket ticket');
  const url = new URL('/ws', s.origin);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.searchParams.set('wsTicket', issued.ticket);
  url.searchParams.set('orchestrationProtocol', '2');
  if(expectedEnvironment!==undefined) {
    const fresh=await readRuntime(s.baseDir);
    assertT3Environment(fresh?.environmentId,expectedEnvironment);
    if(fresh.origin!==s.origin||fresh.serverVersion!==s.serverVersion||fresh.baseDir!==s.baseDir)
      throw new T3CliError('T3_AUDIENCE_CHANGED','T3 effect refused: the approved session target is not current');
  }
  // No await between the final local environment observation and handing
  // the command to transport; this is not an atomic remote compare-and-send.
  onHandOver();
  return invoke(url, 'orchestration.dispatchCommand', { commandId: `dalan:${randomUUID()}`, ...command });
}

// The server's bounded thread view: the thread record, its recent runs and recent messages. A missing thread is null.
async function bounded(s, threadId) {
  try { return (await get(s, `/api/orchestration/threads/${encodeURIComponent(threadId)}/bounded`))?.projection ?? null; }
  catch (error) { if (error.status === 404) return null; throw error; }
}

const runView = run => run ? { runId: run.id, ordinal: run.ordinal, status: run.status, requestedAt: run.requestedAt ?? null, startedAt: run.startedAt ?? null, completedAt: run.completedAt ?? null } : null;
const byOrdinal = runs => [...(Array.isArray(runs) ? runs : [])].sort((a, b) => (a.ordinal ?? 0) - (b.ordinal ?? 0));

// A thread's lifecycle as Dalan names it. A settled thread stays settled until a send wakes it.
const lifecycle = thread => thread.deletedAt ? 'deleted' : thread.archivedAt ? 'archived' : thread.settledAt ? 'settled' : 'active';

// The thread metadata Dalan reads: lifecycle, latest and active run, queue and open requests.
export function threadMetadata(projection) {
  const thread = projection.thread;
  const runs = byOrdinal(projection.runs);
  const latest = runs.at(-1);
  const active = runs.filter(run => activeStatuses.has(run.status)).at(-1);
  return {
    id: thread.id, projectId: thread.projectId ?? null, title: thread.title ?? null,
    status: lifecycle(thread),
    runStatus: latest?.status ?? null,
    activeRun: runView(active), latestRun: runView(latest),
    queue: runs.filter(run => run.status === 'queued' || run.queuePosition != null).map(runView),
    pendingRequests: (projection.runtimeRequests ?? []).filter(request => request.status === 'pending').map(request => ({ id: request.id, kind: request.kind ?? request.type ?? null })),
    branch: thread.branch ?? null, worktreePath: thread.worktreePath ?? null,
    archivedAt: thread.archivedAt ?? null, deletedAt: thread.deletedAt ?? null, settledAt: thread.settledAt ?? null,
    settledOverride: thread.settledOverride ?? null, snoozedUntil: thread.snoozedUntil ?? null, updatedAt: thread.updatedAt ?? null,
  };
}

// Messages of the last `turns` runs (the first `turns` with `first`), newest last. `answers` keeps the agent's replies only. Text over maxChars is cut and marked.
export function threadMessages(projection, { detail = 'messages', turns, maxChars, first = false } = {}) {
  const runs = byOrdinal(projection.runs);
  const keep = Number.isInteger(turns) && turns > 0
    ? new Set((first ? runs.slice(0, turns) : runs.slice(-turns)).map(run => run.id)) : null;
  let messages = (projection.messages ?? []).filter(message => !keep || keep.has(message.runId));
  if (detail === 'answers') messages = messages.filter(message => message.role === 'assistant');
  return messages.map(message => {
    const text = typeof message.text === 'string' ? message.text : '';
    const cut = Number.isInteger(maxChars) && maxChars >= 0 && text.length > maxChars;
    return { messageId: message.id, role: message.role, runId: message.runId ?? null, createdAt: message.createdAt ?? null, text: cut ? text.slice(0, maxChars) : text, textTruncated: cut };
  });
}

const count = value => value === undefined ? undefined : Number(value);
const unsupported = (flags, names, verb) => {
  const given = names.filter(name => flags[name] !== undefined && flags[name] !== false);
  if (given.length) throw new T3CliError('T3_UNSUPPORTED', `${verb}: ${given.map(name => `--${name}`).join(', ')} has no equivalent on the supported T3 surface`);
};

function modelSelection(flags, verb) {
  unsupported(flags, ['speed-mode', 'permission', 'interaction-mode', 'thinking-effort'], verb);
  if (!flags.provider && !flags.model && !flags.option) return undefined;
  if (!flags.provider || !flags.model) throw new T3CliError('T3_USAGE', `${verb}: --provider and --model go together`);
  const options = (flags.option ?? []).map(option => {
    const at = option.indexOf('=');
    if (at < 1) throw new T3CliError('T3_USAGE', `${verb}: --option must be id=value`);
    return { id: option.slice(0, at), value: option.slice(at + 1) };
  });
  return { instanceId: flags.provider, model: flags.model, ...(options.length ? { options } : {}) };
}

// steer: join the active run; queue: run after it; either starts at once when the thread is idle.
function dispatchModeFor(projection, ifBusy) {
  const runs = byOrdinal(projection.runs);
  const active = runs.filter(run => activeStatuses.has(run.status)).at(-1);
  const queued = runs.some(run => run.status === 'queued' || run.queuePosition != null);
  if (ifBusy === 'steer') return active ? { type: 'steer_active', targetRunId: active.id } : queued ? { type: 'queue_after_active' } : { type: 'start_immediately' };
  if (ifBusy === 'queue' || ifBusy === undefined) return active || queued ? { type: 'queue_after_active' } : { type: 'start_immediately' };
  if (ifBusy === 'interrupt' || ifBusy === 'restart') return active ? { type: 'restart_active', targetRunId: active.id } : { type: 'start_immediately' };
  if (ifBusy === 'refuse') {
    if (active || queued) throw new T3CliError('THREAD_BUSY', 'thread is busy');
    return { type: 'start_immediately' };
  }
  throw new T3CliError('T3_USAGE', `unknown --if-busy ${ifBusy}`);
}

async function projects(s) {
  const data = await get(s, '/api/projects');
  return (data?.projects ?? []).filter(project => !project.deletedAt).map(project => ({ id: project.id, title: project.title ?? null, workspaceRoot: project.workspaceRoot ?? null, archivedAt: project.archivedAt ?? null }));
}

async function t3Json(command, args, input) {
  let stdout;
  try {
    const pending = execFileAsync(command, args, { timeout: 60000, maxBuffer: 16 * 1024 * 1024 });
    // A t3 that exits before reading stdin closes the pipe; its exit status, not EPIPE, is the error to report.
    pending.child.stdin.on('error', () => {});
    pending.child.stdin.end(input ?? '');
    ({ stdout } = await pending);
  }
  catch (error) { throw new T3CliError('T3_COMMAND', `t3 ${args.slice(0, 2).join(' ')} failed: ${(error.stderr || error.message || '').toString().slice(0, 500)}`); }
  try { return JSON.parse(stdout); } catch { throw new T3CliError('T3_COMMAND', `t3 ${args.slice(0, 2).join(' ')} printed invalid JSON`); }
}

async function readThread(s, threadId, flags) {
  const projection = await bounded(s, threadId);
  if (!projection||flags['expected-environment']!==undefined&&projection.thread?.id!==threadId) throw new T3CliError('THREAD_NOT_FOUND', 'thread not found');
  const first = flags['first-turn'] === true;
  if (flags.turns !== undefined && !(Number.isInteger(count(flags.turns)) && count(flags.turns) > 0)) throw new T3CliError('T3_USAGE', 'threads read: --turns must be a whole number of 1 or more');
  const turns = count(flags.turns) ?? (first || flags['last-turn'] === true ? 1 : undefined);
  const messages = threadMessages(projection, { detail: flags.detail, turns, maxChars: count(flags['max-chars']), first });
  const shownRuns = new Set(messages.map(message => message.runId));
  return { thread: { ...threadMetadata(projection), messages, view: { omittedTurns: Math.max(0, byOrdinal(projection.runs).length - shownRuns.size) } }, runtime: { environmentId: s.environmentId } };
}

// The marker Dalan's notices start with (`marker` in src/t3.mjs). Its event id is the notification id.
const eventMarker = /^\[dot-bridge event ([^\]\s]+)\]/;
// Ids for one send. T3 replays a dispatch whose command id it has already seen (docs/t3-wake-fence-r4.md finding 3), so ids
// derived from the caller's --idempotency-key, else from the notice's event id and exact text, make a retry after an unconfirmed
// send one message, not two (v3 T14: zero resends). The text is part of a notice's basis so another sender that copies the marker
// cannot claim that notice's ids. A send with neither key nor marker has nothing stable to derive from and draws fresh ids.
// A keyed send binds a digest of its parameters (the text and the model selection) into its ids (R-077): the message id is
// `dalan-message:<key part>:<parameter part>`, so the same key with other parameters is another id that shares the key part, and
// the thread's own messages show that the key was already used for something else.
const sha256 = value => createHash('sha256').update(value).digest('hex');
function sendIds(threadId, text, key, selection) {
  const event = key === undefined ? eventMarker.exec(text)?.[1] : undefined;
  if (key === undefined && event === undefined) return { commandId: `dalan:${randomUUID()}`, messageId: `dalan-message:${randomUUID()}`, keyPrefix: null, keyRecord: null, params: null };
  if (key !== undefined) {
    const keyPart = sha256(JSON.stringify(['key', threadId, key])).slice(0, 32);
    const params = sha256(JSON.stringify(['params', text, selection ?? null]));
    return { commandId: `dalan:${sha256(JSON.stringify(['key', threadId, key, params]))}`, messageId: `dalan-message:${keyPart}:${params.slice(0, 32)}`, keyPrefix: `dalan-message:${keyPart}:`, keyRecord: keyPart, params };
  }
  const digest = sha256(JSON.stringify(['event', threadId, event, sha256(text)]));
  return { commandId: `dalan:${digest}`, messageId: `dalan-message:${digest}`, keyPrefix: null, keyRecord: null, params: null };
}

// A projection snapshot is not a transaction: two racing keyed sends can both read a thread with no message for the key and
// both dispatch, even with conflicting payloads. So before dispatching a keyed send, atomically compare-and-record the key
// (thread+key, via keyRecord) against the canonical payload digest (params) in a file under the T3 home. A create-only
// atomic write publishes a complete record before dispatch. Keep the binding after acceptance: bounded readback is not
// permanent history. Pre-upgrade sends can be backfilled only while their exact accepted message is still visible.
function recordKeyedSend(s, keyRecord, params) {
  const dir = join(s.baseDir, '.dalan-keyed-sends');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${keyRecord}.json`);
  try {
    writeAtomic(file, JSON.stringify({ params }), { createOnly: true });
    return () => { try { unlinkSync(file); } catch {} };
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  let recorded;
  try {
    const stat=lstatSync(file);
    if(stat.isFile()&&stat.size<=256)recorded=JSON.parse(readFileSync(file,'utf8'))?.params;
  } catch { /* An unreadable record cannot authorize a send or prove a conflict. */ }
  if(typeof recorded!=='string'||!(/^[a-f0-9]{64}$/.test(recorded)))
    throw new T3CliError('T3_IDEMPOTENCY_BINDING_UNREADABLE','threads send: the saved key binding is unreadable; no message was dispatched');
  if(recorded===params)return null;
  throw new T3CliError('T3_IDEMPOTENCY_CONFLICT', 'threads send: this --idempotency-key was already used for a different message or model selection; use a new key for new content');
}

// A positive whole number of seconds within the documented bound, or null. A longer digit string would convert to Infinity or lose
// precision, and an unbounded deadline is never reached.
export const MAX_WAIT_SECONDS = 24 * 60 * 60;
const waitSeconds = value => {
  if (typeof value !== 'string' || !/^[1-9][0-9]*$/.test(value)) return null;
  const seconds = Number(value);
  return Number.isSafeInteger(seconds) && seconds <= MAX_WAIT_SECONDS ? seconds : null;
};

// Every option each verb takes. Anything else is refused by name before T3 is
// read or written, instead of being silently ignored and answering a different
// question than the caller asked. The lists cover every option Dalan itself
// passes to this command (callT3's --json/--origin prefix, the arg builders in
// src/t3.mjs, and src/t3-control.mjs appending --expected-environment), plus the
// names a verb refuses as unsupported, so those keep their specific refusal.
const VERB_OPTIONS = {
  'projects list': [],
  'threads inspect': ['thread', 'expected-environment'],
  'threads read': ['thread', 'detail', 'turns', 'max-chars', 'first-turn', 'last-turn', 'expected-environment'],
  'threads send': ['thread', 'stdin', 'prompt', 'if-busy', 'provider', 'model', 'option', 'wake-settled',
    'idempotency-key', 'expected-environment',
    'speed-mode', 'thinking-effort', 'permission', 'interaction-mode', 'wait', 'timeout', 'detail', 'max-chars'],
  'threads create': ['stdin', 'open', 'cwd', 'workspace-mode', 'provider', 'model', 'option', 'expected-environment',
    'project-policy', 'speed-mode', 'thinking-effort', 'env-mode', 'permission', 'interaction-mode',
    'wait', 'timeout', 'detail', 'max-chars'],
  'threads wait': ['thread', 'timeout', 'detail', 'turns', 'max-chars', 'expected-environment'],
  'threads list': ['cwd', 'project', 'status', 'workspace-mode', 'limit', 'expected-environment'],
  'threads set': ['thread', 'provider', 'model', 'thinking-effort', 'permission', 'interaction-mode', 'speed-mode', 'option'],
};

export async function run(argv, stdin = readStdin) {
  const { positional, flags } = parse(argv.filter(arg => arg !== '--json'));
  const [group, verb] = positional;
  if (flags.origin !== undefined) delete flags.origin; // The adapter passes the loopback origin; the runtime record decides it.
  const key = `${group} ${verb}`;
  const options = VERB_OPTIONS[key];
  if (options) {
    const unknown = Object.keys(flags).filter(name => !options.includes(name));
    if (unknown.length)
      throw new T3CliError('T3_UNSUPPORTED', `${key}: ${unknown.map(name => `--${name}`).join(', ')} is not an option this command takes`);
    if (positional.length > 2)
      throw new T3CliError('T3_USAGE', `${key}: unexpected argument ${positional[2]}`);
  }
  if (key === 'threads read' && flags['first-turn'] === true && flags['last-turn'] === true)
    throw new T3CliError('T3_USAGE', 'threads read: --first-turn and --last-turn cannot be combined');
  if (key === 'threads list' && flags['workspace-mode'] !== undefined
      && !['local', 'worktree'].includes(flags['workspace-mode']))
    throw new T3CliError('T3_UNSUPPORTED', `threads list: --workspace-mode ${flags['workspace-mode']} has no equivalent on the supported T3 surface`);
  if (key === 'projects list') return withSession(async s => ({ projects: await projects(s), runtime: { environmentId: s.environmentId } }));
  if (key === 'threads inspect') {
    return withSession(async s => {
      const projection = await bounded(s, flags.thread);
      // The development T3 answers only while the main one does not. That it does not know a thread says nothing about the main one.
      if (!projection && s.name === 'dev') throw new T3CliError('T3_PRE_DISPATCH', 'only the development T3 answers, and it does not know this thread; start the main T3');
      return { thread: projection ? threadMetadata(projection) : null, runtime: { environmentId: s.environmentId } };
    }, flags['expected-environment']);
  }
  if (key === 'threads read') return withSession(s => readThread(s, flags.thread, flags),flags['expected-environment']);
  if (key === 'threads send') {
    unsupported(flags, ['wait', 'timeout', 'detail', 'max-chars'], 'threads send');
    const selection = modelSelection(flags, 'threads send');
    const idempotencyKey = flags['idempotency-key'];
    if (idempotencyKey !== undefined && (typeof idempotencyKey !== 'string' || !idempotencyKey)) throw new T3CliError('T3_USAGE', 'threads send: --idempotency-key needs a value');
    const text = flags.stdin ? await stdin() : flags.prompt;
    if (typeof text !== 'string' || !text) throw new T3CliError('T3_USAGE', 'threads send: no message');
    // From here to the hand-over an error proves that this message is not in the thread. Finding it there ends that too.
    let mayHaveArrived = false;
    return withSession(async s => {
      const projection = await bounded(s, flags.thread);
      if (!projection||flags['expected-environment']!==undefined&&projection.thread?.id!==flags.thread)
        throw new T3CliError('THREAD_NOT_FOUND', 'thread not found');
      const { commandId, messageId, keyPrefix, keyRecord, params } = sendIds(flags.thread, text, idempotencyKey, selection);
      // An accepted exact request is looked up before any state gate (R-076): its answer is the past acceptance, whatever the thread
      // has become since (settled, archived), and wake authorization applies only to work that is about to be dispatched. The same
      // key on other parameters is refused, never answered with the old message's receipt (R-077).
      const earlier = (projection.messages ?? []).map(message => message?.id).filter(id => typeof id === 'string');
      if (earlier.includes(messageId)) {
        mayHaveArrived = true;
        const receipt={replayed:true,commandId};
        if(keyRecord) {
          try { recordKeyedSend(s,keyRecord,params); }
          catch(error) {
            // A local write failure cannot erase exact positive readback. Name
            // the missing persistence without echoing path or filesystem data.
            receipt.binding_warning=error instanceof T3CliError?error.code:'T3_IDEMPOTENCY_BINDING_UNAVAILABLE';
          }
        }
        return { thread: { id: flags.thread }, message: { messageId }, receipt, runtime: { environmentId: s.environmentId } };
      }
      if (keyPrefix && earlier.some(id => id.startsWith(keyPrefix))) throw new T3CliError('T3_IDEMPOTENCY_CONFLICT', 'threads send: this --idempotency-key was already used for a different message or model selection; use a new key for new content');
      const state = lifecycle(projection.thread);
      if (state === 'deleted' || state === 'archived') throw new T3CliError(state === 'deleted' ? 'THREAD_DELETED' : 'THREAD_ARCHIVED', `thread is ${state}`);
      if (state === 'settled' && !flags['wake-settled']) throw new T3CliError('THREAD_SETTLED', 'thread is settled; pass --wake-settled to wake it');
      const releaseRecord = keyRecord ? recordKeyedSend(s, keyRecord, params) : null;
      if (releaseRecord) {
        const fresh = await bounded(s, flags.thread);
        if(flags['expected-environment']!==undefined&&fresh?.thread?.id!==flags.thread)
          throw new T3CliError('THREAD_NOT_FOUND','thread not found');
        const freshEarlier = (fresh?.messages ?? []).map(message => message?.id).filter(id => typeof id === 'string');
        if (freshEarlier.includes(messageId)) { mayHaveArrived = true; return { thread: { id: flags.thread }, message: { messageId }, receipt: { replayed: true, commandId }, runtime: { environmentId: s.environmentId } }; }
        if (keyPrefix && freshEarlier.some(id => id.startsWith(keyPrefix))) { releaseRecord(); throw new T3CliError('T3_IDEMPOTENCY_CONFLICT', 'threads send: this --idempotency-key was already used for a different message or model selection; use a new key for new content'); }
      }
      const receipt = await dispatch(s, {
        type: 'message.dispatch', commandId, threadId: flags.thread, messageId, text, attachments: [], createdBy: 'user', creationSource: 'web',
        dispatchMode: dispatchModeFor(projection, flags['if-busy']), ...(selection ? { modelSelection: selection } : {}),
      },{expectedEnvironment:flags['expected-environment'],onHandOver:()=>{mayHaveArrived=true;}});
      return { thread: { id: flags.thread }, message: { messageId }, receipt, runtime: { environmentId: s.environmentId } };
    },flags['expected-environment']).catch(error=>{throw mayHaveArrived?error:Object.assign(error,{notSent:true});});
  }
  if (key === 'threads create') {
    unsupported(flags, ['env-mode', 'project-policy', 'wait', 'timeout', 'detail', 'max-chars'], 'threads create');
    if (flags.open && flags.open !== 'none') throw new T3CliError('T3_UNSUPPORTED', 'threads create: --open has no equivalent on the supported T3 surface');
    const selection = modelSelection(flags, 'threads create');
    if (!flags.cwd) throw new T3CliError('T3_USAGE', 'threads create: --cwd is required');
    const text = await stdin();
    if (!text) throw new T3CliError('T3_USAGE', 'threads create: no message');
    return withSession(async s => {
      const args = ['thread', 'start', '--json', '--base-dir', s.baseDir];
      if (selection) {
        args.push('--provider', selection.instanceId, '--model', selection.model);
        for (const option of selection.options ?? []) args.push('--option', `${option.id}=${option.value}`);
      }
      if (flags['workspace-mode'] === 'worktree') args.push('--worktree', 'HEAD');
      else if (flags['workspace-mode'] && flags['workspace-mode'] !== 'local') throw new T3CliError('T3_UNSUPPORTED', `threads create: --workspace-mode ${flags['workspace-mode']} has no equivalent`);
      // The message goes on stdin ('-'), so text that starts with '--' is never read as a flag.
      if (flags.cwd.startsWith('-')) throw new T3CliError('T3_USAGE', 'threads create: --cwd must be a path');
      args.push(flags.cwd, '-');
      const started = await t3Json(s.command, args, text);
      const id = started?.threadId ?? started?.thread?.threadId ?? started?.id;
      if (typeof id !== 'string') throw new T3CliError('T3_COMMAND', 't3 thread start did not return a thread id');
      return { thread: { id, projectId: started?.projectId ?? started?.thread?.projectId ?? null }, runtime: { environmentId: s.environmentId } };
    }, flags['expected-environment']);
  }
  if (key === 'threads wait') {
    // A non-numeric or out-of-range timeout would make the deadline NaN or Infinity, and such a deadline is never reached.
    const timeoutSeconds = flags.timeout === undefined ? 600 : waitSeconds(flags.timeout);
    if (timeoutSeconds === null) throw new T3CliError('T3_USAGE', `threads wait: --timeout must be a whole number of seconds from 1 to ${MAX_WAIT_SECONDS}`);
    const timeoutMs = timeoutSeconds * 1000;
    return withSession(async s => {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const projection = await bounded(s, flags.thread);
        if (!projection||flags['expected-environment']!==undefined&&projection.thread?.id!==flags.thread) throw new T3CliError('THREAD_NOT_FOUND', 'thread not found');
        const busy = byOrdinal(projection.runs).some(run => activeStatuses.has(run.status) || run.status === 'queued');
        if (!busy) return readThread(s, flags.thread, { ...flags, turns: flags.turns ?? '1' });
        if (Date.now() >= deadline) throw new T3CliError('THREAD_WAIT_TIMEOUT', `thread still running after ${timeoutMs / 1000} s`);
        await new Promise(resolve => setTimeout(resolve, Math.min(2000, Math.max(0, deadline - Date.now()))));
      }
    },flags['expected-environment']);
  }
  if (key === 'threads list') {
    // The server's shell snapshot holds every thread's summary in one read. Rows are cut to the fields Dalan shows, newest first.
    return withSession(async s => {
      const shell = await get(s, '/api/orchestration/shell');
      const all = (shell?.projects ?? []).filter(project => !project.deletedAt);
      let projectIds = null;
      if (flags.project || flags.cwd) {
        const chosen = all.filter(project => flags.project ? project.id === flags.project : project.workspaceRoot === flags.cwd);
        if (!chosen.length) throw new T3CliError('PROJECT_NOT_FOUND', 'project not found');
        projectIds = new Set(chosen.map(project => project.id));
      }
      const status = flags.status ?? 'active';
      // A worktree thread carries its worktree path in the shell snapshot; a local one does not.
      const workspaceMode = flags['workspace-mode'];
      const rows = [...(shell?.threads ?? []), ...(shell?.archivedThreads ?? [])]
        .filter(t => !t.deletedAt && (!projectIds || projectIds.has(t.projectId)) && (status === 'all' || lifecycle(t) === status)
          && (workspaceMode === undefined || (workspaceMode === 'worktree') === Boolean(t.worktreePath)))
        .sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')));
      const limit = count(flags.limit) ?? 2000;
      const threads = rows.slice(0, limit).map(t => ({
        id: t.id, title: t.title ?? null, projectId: t.projectId ?? null, status: lifecycle(t), runStatus: t.activityRunStatus ?? null,
        activityRunStatus: t.activityRunStatus ?? null, activeRunId: t.activeRunId ?? null, latestRunId: t.latestRunId ?? null,
        latestRunCompletedAt: t.latestRunCompletedAt ?? null, updatedAt: t.updatedAt ?? null, latestUserMessageAt: t.latestUserMessageAt ?? null,
        pendingRuntimeRequest: t.pendingRuntimeRequest ?? null, lastError: t.lastError ?? null, usageLimitResetAt: t.usageLimitResetAt ?? null,
        lineage: t.lineage ?? null, providerInstanceId: t.providerInstanceId ?? null, branch: t.branch ?? null, worktreePath: t.worktreePath ?? null,
        archivedAt: t.archivedAt ?? null, settledAt: t.settledAt ?? null,
      }));
      return { threads, total: rows.length, truncated: rows.length > threads.length, projects: all.map(project => ({ id: project.id, title: project.title ?? null, workspaceRoot: project.workspaceRoot ?? null })), runtime: { environmentId: s.environmentId } };
    },flags['expected-environment']);
  }
  if (key === 'threads set') throw new T3CliError('T3_UNSUPPORTED', 'threads set: changing a thread\'s provider, model or modes has no equivalent on the supported T3 surface; pass --provider/--model on the next send instead');
  throw new T3CliError('T3_USAGE', `unknown command: ${[group, verb].filter(Boolean).join(' ') || '(none)'}`);
}

const isMain = () => { try { return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; } catch { return false; } };
if (isMain()) {
  // Exit once the answer is written: a closing WebSocket or a kept-alive HTTP socket must not hold the process open.
  const answer = (body, code) => process.stdout.write(JSON.stringify(body), () => process.exit(code));
  try {
    answer({ ok: true, data: await run(process.argv.slice(2)) }, 0);
  } catch (error) {
    answer({ ok: false, error: { code: error.code ?? 'T3_ERROR', message: String(error.message ?? error).slice(0, 2000), ...(error.notSent === true ? { not_sent: true } : {}) } }, 1);
  }
}
