import { safeGithubFailure } from './github-fetch-failure.mjs';
import { safeDownload } from './first-download.mjs';
import {SUCCESSOR_CAPACITY_FULL,safeSuccessorCapacityRefusal} from './w4-successor-capacity.mjs';
import {ONWARD_PROJECTION_UNQUALIFIED,NATIVE_HTTP_IDENTITY_MISMATCH,ARTIFACT_INTEGRITY_FAILURE} from './scoped-artifact-projection.mjs';
import http from 'node:http';
import { adminSocketPathError } from './admin-socket.mjs';
import { ownerAccessConcealed, ownerActionProblem } from './owner-http-problems.mjs';
import { safeHeldPlace, safeRequesterAdvice, isContinuingSelectionCode, safeDeferHint } from './requester-advice.mjs';

export class BridgeError extends Error {
  constructor(message, kind, httpStatus) { super(message); this.kind = kind; this.http_status = httpStatus ?? null; }
}
export const transient = e => e.retryable !== false && (e.kind === 'transport' || e.http_status >= 500);

const restartConnectCodes = new Set(['ECONNREFUSED', 'ENOENT']);
const failedConnectCodes = new Set([...restartConnectCodes, 'EACCES', 'EPERM']);
const quiescingReply = (status, value) => status === 503 && value.code === 'bridge_quiescing';
const declinedQuiescing = (status, value) => quiescingReply(status, value) && value.request_certainty === 'declined';
export const retryableAdminMutationRefusal = e => e?.retryable !== false &&
  ((e?.kind === 'transport' && e.request_certainty === 'not_sent' && restartConnectCodes.has(e.code)) ||
   (e?.kind === 'http' && declinedQuiescing(e.http_status, e)));

const isReplyRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
function validAdminVerdict(value) {
  return ['admissible', 'clarify', 'reject', 'defer'].includes(value.verdict) &&
    Array.isArray(value.reasons) && value.reasons.every(reason =>
      isReplyRecord(reason) && typeof reason.message === 'string' && typeof reason.fix === 'string' &&
      (reason.candidates === undefined || (Array.isArray(reason.candidates) &&
        reason.candidates.every(candidate => typeof candidate === 'string'))));
}

// Closed evidence for this exact write attempt. This supplies presentation
// and certainty, not permission to resend an ambiguous earlier attempt.
export function admissionRefusalEvidence(route,status,value,method='POST') {
  if(method!=='POST'||route!=='/submit'||value?.request_certainty!=='declined')return {};
  if(status===503&&value.code==='t3_metadata_timeout')return {code:value.code,action:'submit'};
  if(status===503&&value.stored===false)return {code:'send_not_stored',action:'submit',...(safeGithubFailure(value.github_failure)?{github_failure:safeGithubFailure(value.github_failure)}:{})};
  if(status===409&&value.code==='admission_deferred'&&value.verdict==='defer') {
    const hint=safeDeferHint(value.retry_after_seconds);
    return {code:value.code,action:'submit',...(hint===undefined?{}:{retry_after_seconds:hint})};
  }
  return {};
}

export function adminRequest(socket, route, { method = 'GET', payload, token, subagentOwner, signal, timeoutMs, maxResponseBytes, responseType, acceptedRecoveryReplay, headers: more } = {}) {
  const positive = (value, fallback) => Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : fallback;
  const baseMs = positive(process.env.DOT_ACP_HTTP_TIMEOUT_MS, 20000);
  const graceMs = positive(process.env.DOT_ACP_HTTP_GRACE_MS, 1000);
  const url = new URL(route, 'http://localhost');
  const pollMs = url.pathname === '/wait' ? positive(url.searchParams.get('timeout'), 30) * 1000 : 0;
  const deadlineMs = timeoutMs ?? (pollMs ? pollMs + graceMs : baseMs);
  return new Promise((resolve, reject) => {
    const socketPathError = adminSocketPathError(socket);
    if (socketPathError) return reject(Object.assign(new BridgeError(socketPathError.message, 'local'), { code: socketPathError.code, fix: socketPathError.fix }));
    const bytes = payload ? JSON.stringify(payload) : '';
    let timer, connecting = false, connected = false;
    const fail = (error, requestError = false) => {
      clearTimeout(timer);
      const beforeConnect = requestError && connecting && !connected &&
        error.syscall === 'connect' && failedConnectCodes.has(error.code);
      const normalized = error instanceof BridgeError ? error :
        Object.assign(new BridgeError(error.message, 'transport'), { name: error.name });
      if (normalized.kind === 'transport') {
        normalized.request_certainty = beforeConnect ? 'not_sent' : 'unconfirmed';
        if (beforeConnect) normalized.code = error.code;
      }
      reject(normalized);
    };
    const headers = { 'content-type': 'application/json', 'content-length': Buffer.byteLength(bytes), ...(token ? { 'x-owner-capability': token } : {}), ...(subagentOwner ? { 'x-subagent-owner-capability': subagentOwner } : {}),
      ...(acceptedRecoveryReplay ? { 'x-dalan-accepted-recovery-replay': acceptedRecoveryReplay } : {}), ...more };
    // A response intrinsically over the cap will be over it on every retry, so it is a
    // deterministic, nonretryable diagnostic (kind 'local'), never a transport error the
    // restart wrapper repeats. Output stays bounded: chunks past the cap are not retained.
    // An interrupted response (error/aborted/deadline) remains transport and retryable.
    const capBytes = positive(maxResponseBytes ?? process.env.DOT_ACP_ADMIN_RESPONSE_CAP_BYTES, 16 * 1024 * 1024);
    const tooLarge = status => Object.assign(
      new BridgeError(`admin response too large: ${method} ${url.pathname} exceeds the ${capBytes}-byte response cap (HTTP ${status}); not retrying`, 'local', status),
      { code: 'admin_response_too_large', retryable: false, cap_bytes: capBytes });
    const req = http.request({ socketPath: socket, path: route, method, headers, signal }, res => {
      connected = true;
      const chunks = [];
      let received = 0, capped = false;
      const declared = Number(res.headers['content-length']);
      if (Number.isFinite(declared) && declared > capBytes) {
        capped = true;
        res.destroy();
        req.destroy();
        return fail(tooLarge(res.statusCode));
      }
      res.on('data', b => {
        if (capped) return;
        received += b.length;
        if (received > capBytes) {
          capped = true;
          chunks.length = 0;
          res.destroy();
          req.destroy();
          fail(tooLarge(res.statusCode));
          return;
        }
        chunks.push(b);
      });
      res.on('error', error => { if (!capped) fail(error); });
      res.on('aborted', () => { if (!capped) fail(new Error('admin response aborted')); });
      res.on('end', () => {
        if (capped) return;
        clearTimeout(timer);
        const data = Buffer.concat(chunks);
        if(responseType==='w2-report'&&res.statusCode===200) {
          return resolve({bytes:data,sha256:res.headers['x-artifact-sha256'],
            requestId:res.headers['x-dalan-w2-request'],receiptId:res.headers['x-dalan-w2-receipt'],offset:res.headers['x-dalan-w2-offset']});
        }
        if (responseType==='artifact' && res.statusCode===200) {
          return resolve({bytes:data,sha256:res.headers['x-artifact-sha256'],
            requestId:res.headers['x-dalan-artifact-work'],artifactId:res.headers['x-dalan-artifact-id']});
        }
        const out = data.toString('utf8');
        let value;
        try { value = JSON.parse(out); } catch { return fail(new Error('invalid admin response')); }
        const admission = url.pathname === '/submit' || url.pathname === '/submit-preview';
        const previewSuccess = url.pathname === '/submit-preview' && res.statusCode >= 200 && res.statusCode < 300;
        if (!isReplyRecord(value) || ((previewSuccess || (admission && Object.hasOwn(value, 'verdict'))) && !validAdminVerdict(value))) {
          return fail(new Error('invalid admin response'));
        }
        if (res.statusCode < 200 || res.statusCode >= 300) {
          const advice=safeRequesterAdvice(value.requester_advice);
          const successorRefusal=url.pathname==='/submit'&&res.statusCode===409&&value.code===SUCCESSOR_CAPACITY_FULL&&
            value.request_certainty==='declined'?safeSuccessorCapacityRefusal(value.successor_refusal):null;
          const quiescing = declinedQuiescing(res.statusCode, value);
          // Sealed reads use the same closed 503 code without a mutation
          // decline. Preserve the code for reads, never as write evidence.
          const quiescingRead = method === 'GET' && quiescingReply(res.statusCode, value);
          const recoveryDeclined = url.pathname==='/submit' && res.statusCode===503 &&
            value.code==='recovery_point_unverified' && value.request_certainty==='declined';
          const admissionRefusal=admissionRefusalEvidence(url.pathname,res.statusCode,value,method);
          // Unknown 5xx outcomes may follow a committed mutation. A diagnostic
          // or a generic certainty string cannot authorize another send.
          const certainty = res.statusCode >= 500 && !quiescing && !recoveryDeclined && !['t3_metadata_timeout','send_not_stored'].includes(admissionRefusal.code)
            ? 'unconfirmed' : value.request_certainty;
          const ownerAction=method==='POST'&&!ownerAccessConcealed(value)?ownerActionProblem(value.code,{path:url.pathname,status:res.statusCode}):null;
          reject(Object.assign(new BridgeError(ownerAction?.detail || value?.error || `HTTP ${res.statusCode}`, 'http', res.statusCode),
            ownerAction?{code:ownerAction.code,local_code:ownerAction.code,fix:[ownerAction.fix]}:{},
            successorRefusal?{code:SUCCESSOR_CAPACITY_FULL,successor_refusal:successorRefusal}:{},
            value?.verdict ? { verdict:value.verdict,reasons:value.reasons,bytes:value.bytes,...(value.verdict==='defer'?{}:{retry_after_seconds:value.retry_after_seconds}) } : {},
            ['unconfirmed','declined'].includes(certainty)?{request_certainty:certainty}:{},
            // A wait goes on after an update (waitThroughRestart).
            url.pathname==='/wait'&&res.statusCode===503&&value.code==='service_updating'?{code:value.code}:{},
            quiescing||quiescingRead?{code:'bridge_quiescing',...(value.retryable===false?{retryable:false}:{})}:{},
            isContinuingSelectionCode(value.code)?{code:value.code,...(typeof value.detail==='string'?{detail:value.detail.slice(0,400)}:{}),...(url.pathname==='/submit'?{action:'submit'}:{})}:{},
            value.code==='subagent_offer_unresolved'&&url.pathname==='/submit'&&res.statusCode===409&&certainty==='declined'&&typeof value.unresolved_request_id==='string'?{code:value.code,unresolved_request_id:value.unresolved_request_id.slice(0,128),remedies:['wait','stop','overlap']}:{},
            ((value.code==='unknown_request'&&res.statusCode===404)||(value.code==='owner_unattributable'&&res.statusCode===400)||
              url.pathname==='/get'&&['work_offer_conflict','work_offer_unverified'].includes(value.code)||
              url.pathname==='/artifact'&&[ONWARD_PROJECTION_UNQUALIFIED,NATIVE_HTTP_IDENTITY_MISMATCH,ARTIFACT_INTEGRITY_FAILURE].includes(value.code)||
              url.pathname==='/cancel-if-queued'&&res.statusCode===409&&value.code==='withdrawal_key_conflict')?{code:value.code}:{},
            responseType==='w2-report'&&url.pathname==='/artifact'&&res.statusCode===501&&value.code==='w2_archive_platform_unsupported'
              ?{code:value.code,retryable:false}:{},
            value.code==='recovery_point_unverified'&&url.pathname==='/submit'&&res.statusCode===503
              ?{code:value.code,retry_after_seconds:value.retry_after_seconds}:{},
            admissionRefusal,
            // Diagnostic classification only, not proof that a request did not
            // commit. Keep the existing request-certainty rules unchanged.
            url.pathname==='/submit'&&res.statusCode===503&&value.code==='confined_workspace_unavailable'
              ?{diagnostic_code:value.code}:{},
            // The repository of this job is still on its way (src/first-download.mjs).
            admission&&res.statusCode===503&&safeDownload(value.repository_download)?{repository_download:safeDownload(value.repository_download)}:{},
            // The owner's own file that Dalan does not hand out: where and why.
            url.pathname==='/artifact'&&res.statusCode===422&&value.code==='artifact_secret_content'&&safeHeldPlace(value.held)?{code:value.code,held:safeHeldPlace(value.held)}:{},
            // A send held because its repository is not allowed yet: the two names that the command to allow it needs.
            /^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(value.held_repository?.worker)&&/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(value.held_repository?.repo)
              ?{held_repository:{worker:value.held_repository.worker,repo:value.held_repository.repo}}:{},
            // The code of a refused send, kept apart so that only the refusal text reads it.
            (url.pathname==='/submit'||url.pathname==='/submit-preview')&&certainty==='declined'&&typeof value.code==='string'?{refusal_code:value.code}:{},
            advice.length?{requester_advice:advice,owner_access_unavailable:advice.some(item=>item.code==='owner_access_unavailable')}:{}));
        }
        else resolve(value);
      });
    });
    req.on('socket', socket => {
      // A reused or already connected socket is never pre-connect evidence.
      connecting = socket.connecting === true;
      if (!connecting || req.reusedSocket) connected = true;
      socket.once('connect', () => { connected = true; });
    });
    req.on('error', error => fail(error, true));
    timer = setTimeout(() => req.destroy(new BridgeError(`admin request deadline exceeded (${deadlineMs} ms)`, 'transport')), deadlineMs);
    req.end(bytes);
  });
}

// A bridge restart closes the admin socket for about two minutes and, just before it, answers writes with bridge_quiescing.
// Neither sent anything the bridge acted on, so the call is safe to repeat: a refused connect (the socket is gone or not yet
// listening) and a bridge_quiescing answer are retried until the budget (DOT_ACP_RESTART_RETRY_MS, default 150 s) is spent.
// A read (GET) is also retried after a deadline or a typed quiescing response without a decline. A write that timed out after it was
// sent is not repeated here: whether it landed is the caller's own idempotency question (request_id conflict handling).
export async function adminRequestThroughRestart(socket, route, options = {}, { now = Date.now, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), request = adminRequest, onRetry } = {}) {
  const budgetMs = Number.isFinite(Number(process.env.DOT_ACP_RESTART_RETRY_MS)) ? Number(process.env.DOT_ACP_RESTART_RETRY_MS) : 150000;
  const stepMs = Number.isFinite(Number(process.env.DOT_ACP_RESTART_RETRY_STEP_MS)) ? Number(process.env.DOT_ACP_RESTART_RETRY_STEP_MS) : 2000;
  const started = now(), until = started + budgetMs;
  let notified = false;
  const read = (options.method ?? 'GET') === 'GET';
  for (;;) {
    try { return await request(socket, route, options); }
    catch (e) {
      const retry = retryableAdminMutationRefusal(e) || (read && e.retryable !== false &&
        (e.kind === 'transport' || (e.kind === 'http' && quiescingReply(e.http_status, e))));
      if (!retry || options.signal?.aborted || now() + stepMs > until) throw e;
      if (!notified && typeof onRetry === 'function' && now() - started >= 5000) {
        notified = true;
        // A chat notification cannot change retry or error semantics, even if its host disconnects.
        try { void Promise.resolve(onRetry()).catch(() => {}); } catch {}
      }
      await sleep(stepMs);
    }
  }
}

// One long wait for a job across a restart of the bridge, such as an update. The job goes on or keeps its place meanwhile, so an agent
// that is told "Dalan stopped answering" would do the same work twice. `read(seconds)` asks once, with the time that is left. A bridge that
// was not there at the first call is reported at once; one that goes away later has the usual restart time to come back.
const neverConnected = error => error.kind === 'transport' && (error.never_connected ?? failedConnectCodes.has(error.code));
export async function waitThroughRestart(read, seconds, { now = Date.now, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), awayMs = 150000, stepMs = 2000, signal } = {}) {
  const until = now() + seconds * 1000;
  for (let away = null, first = true; ; first = false) {
    const asked = now();
    try { return await read(Math.max(1, Math.ceil((until - asked) / 1000))); }
    catch (error) {
      const gone = error?.kind === 'transport' || error?.http_status === 503 && ['bridge_quiescing', 'service_updating'].some(code => [error.code, error.local_code].includes(code));
      if (!gone || first && neverConnected(error) || signal?.aborted) throw error;
      // It answered again for a while in between: a new absence starts.
      if (away === null || now() - asked > 2 * stepMs) away = now();
      if (now() + stepMs > Math.min(until, away + awayMs)) throw error;
      await sleep(stepMs);
    }
  }
}
