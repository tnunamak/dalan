import { readEnv } from './env.mjs';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const protocolVersion = 2;
const activeStatuses = new Set(['preparing', 'starting', 'running', 'waiting']);
// Thrown only before the message reaches T3's dispatch: no runtime, no matching auth command, no session, a failed read or
// ticket, or a changed binding. Nothing was sent, so a retry under the same delivery ids is safe. The code survives the CLI.
export class T3PreDispatchError extends Error {
  constructor(message, fields = {}) { super(message); Object.assign(this, fields); this.code = 'T3_PRE_DISPATCH'; }
}
// HTTP 401 on an authenticated read or ticket issuance before dispatch.
export class T3PreDispatchAuthError extends T3PreDispatchError {
  constructor(message) { super(message); this.code = 'T3_PRE_DISPATCH_AUTH'; }
}

export function resultDeliveryIds(jobId, effectId) {
  if (typeof jobId !== 'string' || !jobId || typeof effectId !== 'string' || !effectId) {
    throw new Error('T3 result delivery requires job and effect IDs');
  }
  const digest = createHash('sha256').update(JSON.stringify([jobId, effectId])).digest('hex');
  return { commandId: `dot-bridge:${digest}`, messageId: `dot-bridge-message:${digest}` };
}

function loopbackOrigin(value) {
  const url = new URL(value);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) throw new Error('T3 transport requires a loopback origin');
  return url.origin;
}

export function t3Home() {
  return path.resolve(process.env.T3CODE_HOME || path.join(os.homedir(), '.t3'));
}

export async function runtime(home) {
  for (const name of ['userdata', 'dev']) {
    try {
      const value = JSON.parse(await readFile(path.join(home,name,'server-runtime.json'), 'utf8'));
      if (value.version === 1 && typeof value.origin === 'string' && typeof value.serverVersion === 'string') {
        const origin = loopbackOrigin(value.origin);
        const response = await fetch(`${origin}/.well-known/t3/environment`, { signal: AbortSignal.timeout(2500) });
        if (!response.ok) continue;
        const descriptor = await response.json();
        if (descriptor.orchestrationProtocolVersion !== protocolVersion || descriptor.serverVersion !== value.serverVersion || typeof descriptor.environmentId !== 'string') continue;
        return { origin, serverVersion: value.serverVersion, environmentId: descriptor.environmentId, baseDir: home };
      }
    } catch {}
  }
  throw new T3PreDispatchError('T3 local orchestrator V2 is unavailable');
}

export async function cliCommand(serverVersion) {
  const command = readEnv('DALAN_T3_COMMAND') || 't3';
  const version = await execFileAsync(command, ['--version'], { timeout: 5000 }).catch(() => null);
  if (!version || !version.stdout.includes(serverVersion)) throw new T3PreDispatchError('matching T3 auth command is unavailable');
  return command;
}

export async function issueSession(command, baseDir) {
  let stdout;
  try {
    ({ stdout } = await execFileAsync(command, [
      'auth', 'session', 'issue', '--json', '--ttl', '2m', '--label', 'dot-bridge-result-delivery',
      '--subject', 'dot-bridge', '--base-dir', baseDir,
      '--scope', 'orchestration:read', '--scope', 'orchestration:operate',
    ], { timeout: 15000, maxBuffer: 64 * 1024 }));
  } catch { throw new T3PreDispatchError('T3 auth session issue failed'); }
  let issued;
  try { issued = JSON.parse(stdout); } catch { throw new T3PreDispatchError('T3 auth returned invalid JSON'); }
  if (typeof issued.sessionId !== 'string' || typeof issued.token !== 'string') throw new T3PreDispatchError('T3 auth returned an invalid session');
  return issued;
}

export async function revokeSession(command, baseDir, sessionId, {strict=true}={}) {
  await execFileAsync(command, ['auth', 'session', 'revoke', sessionId, '--base-dir', baseDir], { timeout: 10000 }).catch(() => {
    if(strict) throw Object.assign(new Error('T3 credential revocation unconfirmed'),{code:'T3_CREDENTIAL_REVOCATION_UNCONFIRMED'});
  });
}

export async function authenticatedRequest(origin, token, pathname, method = 'GET') {
  // The thread read and the ticket request both come before dispatch, so a timeout or disconnect here, with no response at all or
  // with a body that never arrives, sent nothing and is typed as such (R-083). Loss after dispatch starts is rpcRequest's, and stays uncertain.
  let response;
  try {
    response = await fetch(new URL(pathname, origin), {
      method,
      headers: { authorization: `Bearer ${token}`, 'x-t3-orchestration-protocol': String(protocolVersion) },
      signal: AbortSignal.timeout(10000),
    });
  } catch (error) {
    throw new T3PreDispatchError(`T3 request failed before message dispatch (${error?.name === 'TimeoutError' ? 'timed out' : 'connection failed'})`, { cause: error });
  }
  if(response.status===401) throw new T3PreDispatchAuthError('T3 rejected authentication before message dispatch');
  if (!response.ok) {
    let reason = null;
    try { reason = (await response.json())?.reason ?? null; } catch {}
    throw new T3PreDispatchError(`T3 read failed with HTTP ${response.status}${reason ? ` (${reason})` : ''}`, { status: response.status, reason });
  }
  try { return await response.json(); }
  catch (error) { throw new T3PreDispatchError(`T3 response did not arrive intact before message dispatch (${error?.name === 'TimeoutError' ? 'timed out' : 'unreadable'})`, { cause: error }); }
}

export function dispatchMode(projection) {
  const active = projection.runs.filter(run => activeStatuses.has(run.status));
  const activeRun = active.sort((a, b) => b.ordinal - a.ordinal)[0];
  if (activeRun) return { type: 'steer_active', targetRunId: activeRun.id };
  if (projection.runs.some(run => run.status === 'queued' || run.queuePosition != null)) return { type: 'queue_after_active' };
  return { type: 'start_immediately' };
}

export function rpcRequest(url, tag, payload) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    socket.binaryType = 'arraybuffer';
    const requestId = '1';
    const timer = setTimeout(() => finish(new Error('T3 dispatch timed out')), 15000);
    let done = false;
    const finish = (error, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.close();
      error ? reject(error) : resolve(value);
    };
    socket.addEventListener('open', () => socket.send(JSON.stringify({ _tag: 'Request', id: requestId, tag, payload, headers: [] })));
    socket.addEventListener('message', event => {
      try {
        const messages = JSON.parse(typeof event.data === 'string' ? event.data : new TextDecoder().decode(event.data));
        for (const message of (Array.isArray(messages) ? messages : [messages])) {
          if (message._tag === 'Exit' && String(message.requestId) === requestId) {
            if (message.exit?._tag !== 'Success') return finish(new Error('T3 rejected message dispatch'));
            return finish(null, message.exit.value);
          }
          if (message._tag === 'Defect' || message._tag === 'ClientProtocolError') return finish(new Error('T3 WebSocket protocol error'));
        }
      } catch { finish(new Error('T3 returned an invalid WebSocket response')); }
    });
    socket.addEventListener('error', () => finish(new Error('T3 WebSocket request failed')));
    socket.addEventListener('close', () => { if (!done) finish(new Error('T3 closed before dispatch response')); });
  });
}

export async function dispatchWithSession(origin, token, threadId, message, ids, options) {
  const detail = await authenticatedRequest(origin, token, `/api/orchestration/threads/${encodeURIComponent(threadId)}`);
  const projection = detail?.projection;
  if (projection?.thread?.id !== threadId) throw new T3PreDispatchError('T3 thread binding changed');
  const issued = await authenticatedRequest(origin, token, '/api/auth/websocket-ticket', 'POST');
  if (typeof issued.ticket !== 'string' || !issued.ticket) throw new T3PreDispatchError('T3 did not issue a WebSocket ticket');
  const wsUrl = new URL('/ws', origin);
  wsUrl.protocol = wsUrl.protocol === 'https:' ? 'wss:' : 'ws:';
  wsUrl.searchParams.set('wsTicket', issued.ticket);
  wsUrl.searchParams.set('orchestrationProtocol', String(protocolVersion));
  const command = {
    type: 'message.dispatch', ...ids, threadId, messageId: ids.messageId,
    text: message, attachments: [], createdBy: 'user', creationSource: 'web',
    dispatchMode: options.dispatchMode ?? dispatchMode(projection),
  };
  return rpcRequest(wsUrl, 'orchestration.dispatchCommand', command);
}

class T3CleanupUnconfirmed extends Error {
  constructor(dispatchOutcome) {
    super('T3 credential revocation unconfirmed');
    this.code='T3_CREDENTIAL_REVOCATION_UNCONFIRMED';
    this.dispatchOutcome=dispatchOutcome;
  }
}
export const t3CleanupOutcome=error=>error instanceof T3CleanupUnconfirmed?error.dispatchOutcome:null;

// Cleanup is an independent result. Preserve positive acceptance, or typed
// non-dispatch, without letting failed revocation authorize another dispatch.
export async function withT3SessionCleanup(dispatch, revoke) {
  let value,failure,failed=false;
  try { value=await dispatch(); }
  catch(error) { failed=true; failure=error; }
  try { await revoke(); }
  catch {
    throw new T3CleanupUnconfirmed(!failed?'accepted':
      failure instanceof T3PreDispatchError&&!failure.cleanupUnconfirmed?'not_dispatched':'unknown');
  }
  if(failed)throw failure;
  return value;
}

export async function dispatchT3Result(threadId, environmentId, jobId, effectId, message, options = {}) {
  const ids = resultDeliveryIds(jobId, effectId);
  const home = await t3Home();
  const target = await runtime(home);
  if (target.environmentId !== environmentId) throw new T3PreDispatchError('T3 environment binding changed');
  const command = await cliCommand(target.serverVersion);
  const session = await issueSession(command, target.baseDir);
  return withT3SessionCleanup(async()=>{
    options.onSession?.(session.sessionId);
    return dispatchWithSession(target.origin, session.token, threadId, message, ids, options);
  },()=>revokeSession(command,target.baseDir,session.sessionId,{strict:true}));
}
