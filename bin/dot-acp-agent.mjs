#!/usr/bin/env node
// Stdio ACP agent (v1) that fronts the dot-bridge for T3 Code's acpRegistry "local" driver.
// One process per T3 thread. stdout carries only protocol frames; every log line goes to stderr.
// Shared ACP support lives in integrations/t3/acp-kit/.
import { safeRequesterAdvice, requesterErrorFields, nativeSelectionDisposition } from '../src/requester-advice.mjs';
import { liveClaimQuestions } from '../src/live-claim-questions.mjs'; import { quoted, terminalSafe, workerLines } from '../src/terminal-safe.mjs'; import { REPORT_NOTICE_LINE } from '../src/owner-report-return.mjs';
import { Readable, Writable } from 'node:stream';
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';
import { answerThroughJournal, journalPath, readJournal } from '../src/answer-journal.mjs';
import { randomUUID } from 'node:crypto';
import * as acp from '@agentclientprotocol/sdk';
import { setTimeout as delay } from 'node:timers/promises';
import { sendThroughDownload } from '../src/first-download.mjs';
import { sentByHeader } from '../src/consumer.mjs';
import { readOwnerSecret } from '../src/owner-capability.mjs';
import { SESSION_ID, sessionPath, readJsonPrivate, writeJsonPrivate } from '../integrations/t3/acp-kit/src/session-store.mjs';
import { acquireLock, LockBusyError } from '../integrations/t3/acp-kit/src/lock.mjs';
import { createRefuse, cancelBudgetMs, CANCEL_CLEANUP_MS } from '../integrations/t3/acp-kit/src/errors.mjs';
import { detectPresentPatches } from '../src/patch-apply.mjs';
import { publicationLedgerOver } from '../src/publication-operations-client.mjs';
import { currentThread } from '../src/requester-thread.mjs';
import {
  buildExecution, paths, createRestartNotice, adminRequest, adminRequestThroughRestart, transient, sha256, parsePrompt, attemptId, ownerToken, readOrCreateSecret, bridgeRefusal, resolveAcpDefaultWorker,
  prepareAssignmentWithContext, correctionRepositoryContext, explicitReadIntent, nativeContinuingHandle, parseNativeFollow, sizeRefusal, withoutNote, Refusal, verdictRefusal, CONTINUE_PROMPT, promptText, isBuild, materializeBuildResult, decideHint, runBuildProseCheck, adminArtifact, withExpectedWait, workerRunEvidenceLines,
} from '../src/acp-bridge.mjs';

// ACP hosts may reflow the reserved continuation command.
const isContinuation = text => text.trim().replace(/\s+/g, ' ') === CONTINUE_PROMPT;
const num = (name, fallback) => { const v = Number(process.env[name]); return Number.isFinite(v) && v > 0 ? v : fallback; };
const HEARTBEAT_MS = num('DOT_ACP_HEARTBEAT_MS', 30_000);
const IN_FLIGHT_CAP = num('DOT_ACP_INFLIGHT_CAP', 10);
const VALID_MS = num('DOT_ACP_VALID_MINUTES', 30) * 60_000;
const OUTAGE_MS = num('DOT_ACP_OUTAGE_MS', 600_000);
const CANCEL_BUDGET_MS = cancelBudgetMs(process.env.DOT_ACP_CANCEL_BUDGET_MS); // T3 allows 10 s for the prompt to return after session/cancel
const CANCEL_GRACE_MS = 2000; // T3 uses cancel followed by a prompt for steering.
// Submit does server-side work that reads never do (it reads the pinned repository to scan the scope, checks pull request
// state and, for builds, runs the check-readiness probes), so it gets its own deadline; every other call keeps the 5 s
// DOT_ACP_HTTP_TIMEOUT_MS. A submit that times out is retried by request id, which the bridge treats as the same job.
const SUBMIT_DEADLINE_MS = num('DOT_ACP_SUBMIT_DEADLINE_MS', 30_000);
const SUBMIT_RETRIES = 2;
const MAX_ATTEMPTS = 6;
const MAX_EXPIRIES = 3;
// DOT_ACP_WORKER is the explicit worker in this adapter's owner configuration. If unset, a
// bridge default or its sole configured worker may bind the adapter session.
const CONFIGURED_WORKER = process.env.DOT_ACP_WORKER || null;
let WORKER = CONFIGURED_WORKER;
// Same rule as a worker name in workers.json (src/workers.mjs).
if (WORKER !== null && !/^[a-z][a-z0-9_-]{0,31}$/.test(WORKER)) throw new Error('DOT_ACP_WORKER must be a worker name');
const MODEL = process.env.DOT_ACP_MODEL || 'dot';
const LABEL = process.env.DOT_ACP_LABEL || (WORKER ? `Dalan worker: ${WORKER}` : 'Dalan worker');
const P = paths();
const chatSafe = text => terminalSafe(String(text).replace(/\r\n/g, '\n')); const log = (...a) => console.error('[dot-acp]', ...a);
const sleep = (ms, signal) => new Promise(resolve => {
  const t = setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
});

// Result text plus the requester advice lines that the first delivery carries (R-215).
async function resultTextWithAdvice(row, s, observeOnly = false) {
  return (await resultText(row, s, observeOnly))
    + safeRequesterAdvice(row.requester_advice).map(item=>`\n\n${item.cause} Next: ${item.fix}`).join('');
}
// The delivery event that carried the result, else the report receipt (R-216).
const terminalEventId = row => row.delivery?.findLast(e => ['result','t3','wait'].includes(e.kind) && !e.terminal_reason?.includes('question'))?.id ?? row.report?.receipt_id ?? null;
// Settles with the work, or rejects when the signal aborts first (R-213).
const abortable = (promise, signal) => new Promise((resolve, reject) => {
  if (signal.aborted) { reject(new Error('cancelled')); return; }
  const onAbort = () => reject(new Error('cancelled'));
  signal.addEventListener('abort', onAbort, { once: true });
  promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
});

// ---------------------------------------------------------------- durable session state
// One file per session (several adapter processes share the directory). Written atomically, mode 0600.
const sessions = new Map();
const MAX_RESIDENT_SESSIONS = 256;
function requireResidentSessionCapacity() {
  if (sessions.size < MAX_RESIDENT_SESSIONS) return;
  // Insertion order is LRU order. A live controller means a prompt (including
  // its wait/cleanup) owns this object; only a quiescent entry may be removed.
  for (const [id, session] of sessions) {
    if (session.ctl === null) {
      sessions.delete(id);
      return;
    }
  }
  throw acp.RequestError.invalidRequest(null, 'session capacity reached');
}
function touchSession(id) {
  const session = sessions.get(id);
  if (session) {
    sessions.delete(id);
    sessions.set(id, session);
  }
  return session;
}
const sessionFile = id => {
  try { return sessionPath(P.stateDir, id); }
  catch (e) { if (e.code === 'invalid_session_id') throw acp.RequestError.invalidParams(null, 'invalid session id'); throw e; }
};
// Keep active work and terminal receipts; probes and idle sessions leave nothing behind.
function saveSession(s) {
  if (!s.pending && !s.completed?.length && !s.builds?.length && !s.cancelledRid && !s.continuing) { fs.rmSync(sessionFile(s.id), { force: true }); return; }
  writeJsonPrivate(sessionFile(s.id), { id: s.id, cwd: s.cwd, model: s.model, pending: s.pending, continuing:s.continuing??null, cancelledRid: s.cancelledRid ?? null, keyedWithdrawal: s.keyedWithdrawal===true, cancelledAt:s.cancelledAt ?? null, cancelledByGrace:s.cancelledByGrace === true, finishedAfterCancel:s.finishedAfterCancel===true, graceWithoutBridge:s.graceWithoutBridge ?? [], builds: s.builds ?? [], completed: s.completed ?? [] });
}
const readSession = id => readJsonPrivate(sessionFile(id));
// Independent of the session lock: never overwrite another process's live session record.
const cancellationFile = id => `${sessionFile(id)}.cancel`;

// Hold the session's lock file for the whole turn (portable O_EXCL lock; a crashed owner is detected by pid and start
// time). Every writer/deleter runs while the session has one owner.
async function lockSession(id, retryMs = 0) {
  const deadline = performance.now() + retryMs;
  for (;;) {
    try { return await acquireLock(`${sessionFile(id)}.lock`); }
    catch (e) {
      if (!(e instanceof LockBusyError)) throw e;
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw refuse(`session ${id} is active in another adapter`,{failure_type:'adapter_error',failure_type_source:'dot_acp_adapter'});
      await sleep(Math.min(50, remaining));
    }
  }
}

const configOptions = current => [{
  id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: current,
  options: [{ value: MODEL, name: LABEL }],
}];
const refuse = createRefuse(acp.RequestError); // T3 records a prompt error as a provider_error failure

// ---------------------------------------------------------------- bridge operations
let secret = null;
const tokenFor = rid => ownerToken(secret ??= readOrCreateSecret(P.secretFile), rid);
const restartNotice = new AsyncLocalStorage();
const call = (route, rid, opts = {}) => adminRequestThroughRestart(P.socket, route, { ...opts, token: rid ? tokenFor(rid) : undefined }, {onRetry: restartNotice.getStore()});

// The local history supplies candidate IDs, never authority. The bridge checks both the exact job capability
// and its original sender before it names a result. Start this beside the turn and stop it when the turn ends.
async function remindUnread(s, saved, thread, signal, say) {
  const dir=path.join(P.stateDir,'unread-notices',sha256(thread));
  const examined=new Set(await fs.promises.readdir(dir).catch(error=>{
    if(error.code==='ENOENT') return [];
    throw error;
  }));
  const noticeSecret=secret??readOwnerSecret(P.secretFile);
  if(!noticeSecret) return;
  async function check(history) {
    const ids=[history?.pending,...(Array.isArray(history?.completed)?history.completed:[])].flatMap(work=>{
      const rid=work?.rid;
      if(typeof rid!=='string'||!/^[-\w]{8,128}$/.test(rid)||examined.has(rid)) return [];
      examined.add(rid);
      return [rid];
    });
    for(let start=0;start<ids.length;start+=20) {
      signal.throwIfAborted();
      const page=ids.slice(start,start+20);
      const {states}=await adminRequest(P.socket,'/owner-states',{method:'POST',signal,
        payload:{notice_thread:thread,items:page.map(id=>({id,capability:ownerToken(noticeSecret,id)}))}});
      signal.throwIfAborted();
      const commands=[];
      for(const row of states) {
        if(row?.notice_thread!==thread||row.error||!page.includes(row.request_id)) continue;
        fs.mkdirSync(dir,{recursive:true,mode:0o700});
        // Claim before writing the message, since another adapter can be showing results in the same thread.
        try { fs.closeSync(fs.openSync(path.join(dir,row.request_id),'wx',0o600)); }
        catch(error) { if(error.code==='EEXIST') continue; throw error; }
        commands.push(`\`dalan get ${row.request_id}\``);
      }
      if(commands.length) await say('agent_message_chunk',commands.length===1
        ? `Dalan has an unread result. Read it with ${commands[0]}.\n\n`
        : `Dalan has unread results. Read them with these commands.\n${commands.join('\n')}\n\n`);
    }
  }
  await check({...saved,pending:null}); // this turn collects the pending job itself
  // T3 can open a new ACP session for the same thread. Its earlier jobs may be in another saved session.
  const entries=await fs.promises.opendir(P.stateDir);
  for await(const entry of entries) {
    signal.throwIfAborted();
    const id=entry.name.slice(0,-5);
    if(!entry.isFile()||!entry.name.endsWith('.json')||!SESSION_ID.test(id)||id===s.id) continue;
    const file=sessionFile(id);
    let history;
    try {
      if(((await fs.promises.stat(file)).mode&0o777)!==0o600) continue;
      history=JSON.parse(await fs.promises.readFile(file,{encoding:'utf8',signal}));
    } catch { continue; }
    if(history?.id===id) await check(history);
  }
}

const SECRET_MISMATCH='The bridge does not recognize this adapter\'s owner secret, so it refuses every new offer from it. '+
  'Set DOT_ACP_SECRET_FILE for this provider to the acp-secret file the bridge reads (the bridge\'s DOT_ACP_SECRET_FILE, '+
  'or acp-secret in the bridge home\'s config directory), keep that file private to its owner (mode 600), and restart the provider.';
// Peek one random id that was never submitted. The bridge answers a plain "not found" only to a token from its own
// secret. It runs only after a denial, so it is not cached: a secret fixed on either side is seen on the next offer.
// A transport failure is rethrown, so the refusal reports the outage instead of a guess.
async function bridgeRefusesFreshIds(signal) {
  const probe='acp-'+randomUUID().replaceAll('-','').slice(0,24);
  try { await adminRequest(P.socket, `/get?id=${probe}&peek=1&admission=1`, { token: tokenFor(probe), signal, timeoutMs: 5000 }); return false; }
  catch(e) {
    if(e.message==='assignment not found'||e.message==='message not found') return false;
    // unknown_request means the bridge accepted this home's credentials but could not verify the ACP secret.
    if(e.owner_access_unavailable===true||e.message==='invalid owner capability'||e.code==='unknown_request') return true;
    throw e;
  }
}
// The stored row for this request id with our token: null when the bridge has no such row, a Refusal when it is not ours.
// With readers, the read also takes a finished result in for whichever of those names the job stores as its consumer.
async function readRow(rid, signal, admission = false, matchingWorkerOnly = false, readers = null) {
  try {
    const receive = readers ? `&receive=recover&reader=${encodeURIComponent(readers.join(','))}` : '';
    const row = await call(`/get?id=${encodeURIComponent(rid)}&peek=1${admission ? '&admission=1' : ''}${receive}`, rid, { signal });
    if (WORKER !== null && row.target_worker !== WORKER && matchingWorkerOnly) return null;
    if (WORKER !== null && row.target_worker !== WORKER) throw new Refusal(`request ${rid} belongs to a different worker`, 'adapter_error');
    return row;
  }
  catch (e) {
    if (e.message === 'message not found' || e.message === 'assignment not found') return null;
    if (e.code === 'unknown_request') {
      // A first dispatch whose id is outside the acp-/dec_ namespace (e.g. a plain uuid decision token) is
      // answered unknown_request, not "assignment not found", so acquire() can submit it. Keep the
      // secret-mismatch guard: if fresh ids are refused too, this adapter's secret is wrong, not absent.
      if (admission && await bridgeRefusesFreshIds(signal)) throw new Refusal(SECRET_MISMATCH,'adapter_error',{failure_type_source:'dot_acp_config'});
      return null;
    }
    if (e.owner_access_unavailable===true||e.message === 'invalid owner capability') {
      // The bridge names a never-used id as absent only when this adapter's token derives from the secret the bridge
      // reads. If a fresh random id is refused too, every new offer would be refused: report that configuration fault.
      if (admission && await bridgeRefusesFreshIds(signal)) throw new Refusal(SECRET_MISMATCH,'adapter_error',{failure_type_source:'dot_acp_config'});
      // Not an admission refusal: the bridge holds this id for another owner, so label it as the bridge response it is.
      throw new Refusal('The original work is unavailable to this requester. Recover from the original owner context.','adapter_error',
        {failure_type_source:'dot_acp_bridge_response',requester_advice:safeRequesterAdvice(e.requester_advice)});
    }
    throw e;
  }
}
function assertNativeBinding(s,continuing,row,follow=null) {
  if(!continuing) {
    if(row.subagent_id)throw new Refusal('Existing work belongs to a different continuation; no new work was submitted.');
  } else if(continuing.id!==nativeContinuingHandle(s.id)||row.subagent_id!==continuing.id||
    (s.continuing&&s.continuing.root_rid!==continuing.root_rid)) {
    throw new Refusal('The bridge did not confirm the original native continuation binding.');
  }
  if((row.follows?.request_id??null)!==follow)throw new Refusal('The bridge did not confirm the original predecessor link.');
  if(continuing&&!s.continuing)s.continuing=continuing;
}
// A per-job decision can observe that exact authenticated row without adopting its
// continuing handle. Persist the membership separately from native session identity.
function decisionMembership(row) {
  const assignment=row.assignment;
  return {rid:row.request_id,worker:row.target_worker,handle:row.subagent_id??null,
    briefHash:assignment.acp_brief_hash??sha256(withoutNote(assignment.brief??'')),
    pinHash:sha256(JSON.stringify([assignment.inputs??[],assignment.scope_paths??[],assignment.read_paths??[]]))};
}
function assertDecisionMembership(attachment,row) {
  const current=decisionMembership(row);
  if(row.follows||row.revises||Object.keys(current).some(key=>current[key]!==attachment[key]))
    throw new Refusal('The bridge did not confirm the original decision attachment. No new work was submitted.');
}
function attachExistingDecision(parsed,attempt,row,worker) {
  if(!parsed.root||row.request_id!==attemptId(parsed.root,attempt)||!worker||row.target_worker!==worker||row.follows||row.revises)
    throw new Refusal('Existing work belongs to a different continuation; no new work was submitted.');
  return decisionMembership(row);
}
const attachedAdmission = row => ({
  ...(row.status === 'queued' ? row.admission : {}),
  status: row.status,
  execution: row.execution ?? row.admission?.execution,
  submission_warnings: row.submission_warnings ?? row.admission?.submission_warnings,
});

function assertReadIntent(intent,assignment) {
  if(!intent) return;
  const input=assignment.inputs?.[0], paths=assignment.scope_paths;
  const original=explicitReadIntent(withoutNote(assignment.brief));
  if(!original||original.repo.toLowerCase()!==intent.repo.toLowerCase()||original.sha!==intent.sha||
      original.scope.length!==intent.scope.length||!original.scope.every(file=>intent.scope.includes(file))||
      input?.github_repo?.toLowerCase()!==intent.repo.toLowerCase()||input.base_sha!==intent.sha||input.head_sha!==intent.sha||
      !Array.isArray(paths)||!paths.length||!Array.isArray(assignment.read_paths)||
      assignment.read_paths.length!==paths.length||!paths.every(file=>assignment.read_paths.includes(file)&&
        intent.scope.some(entry=>file===entry||file.startsWith(entry+'/')))) {
    throw new Refusal('The existing work does not match the requested repository revision and read scope. Submit new work with the full task.');
  }
}

function withReadScope(context,scope,count) {
  const accepted=Number.isSafeInteger(count)&&count>0?`${count} files. Use list_files to page through them`
    :Array.isArray(scope)&&scope.length?JSON.stringify(scope):null;
  return accepted===null?context:`${context.split('\nAccepted read scope: ',1)[0]}\nAccepted read scope: ${accepted}.`;
}

const isKeyedWithdrawal = (row,rid) => typeof rid==='string'&&row?.request_id===rid&&row.status==='cancelled'&&
  row.offer?.state==='terminal'&&row.offer.status==='cancelled'&&
  row.offer.withdrawal_disposition==='withdrawn_while_queued';
const withdrawalText = rid => `Work ${rid}: withdrawn_while_queued before acceptance. No replacement work was submitted.`;
const withdrawalRefusal = rid => new Refusal(withdrawalText(rid),'owner_cancelled',
  {failure_type_source:'bridge_observed_transition'});
function rememberKeyedWithdrawal(s,ctl,rid) {
  s.cancelledRid=rid;
  s.keyedWithdrawal=true;
  s.cancelledAt=null;
  s.cancelledByGrace=false;
  s.finishedAfterCancel=false;
  ctl.pending=null;
  publishPending(s,ctl);
}

// The consumer names this session takes results in as (acquire names one at admission), and subagent:acp-<session>,
// the name earlier adapters gave work without continuation.
const sessionReaders = s => [`subagent:${nativeContinuingHandle(s.id)}`, 'owner-digest',
  `subagent:acp-${String(s.id).replace(/[^A-Za-z0-9._%-]/g,'-').slice(0,200)}`];

// Takes a finished result in for this session once its text is built: the bridge keeps one receipt per job and consumer, so a replay
// adds none. An observed decision belongs to another continuation and is not taken in. Returns the row the read saw, or null.
const takeIn = (s, rid, signal, decisionHandle) => decisionHandle ? Promise.resolve(null) : readRow(rid, signal, false, false, sessionReaders(s));

// Find the assignment for this brief, or submit one. A retried or restarted task attaches to the row it already
// submitted, so the worker never gets the same brief twice:
//   no row                     -> check eligibility, submit
//   row with another brief     -> refuse (one root token must not serve two briefs)
//   keyed pre-acceptance withdrawal -> report the terminal receipt; do not submit
//   other cancellation or expiry   -> next attempt id `<root>_r<n>`
//   row queued/claimed/finished-> attach; the wait returns the result or keeps waiting
function unconfirmedSubmit(info=requesterErrorFields(null,{mutationSent:true})) {
  return new Refusal(info.requester_advice.at(-1).fix,'transport_error',{
    code:info.code,action:'submit',request_certainty:info.request_certainty,
    requester_advice:info.requester_advice,failure_type_source:'dot_acp_transport'});
}

async function acquire(s, parsed, ctl, say = async () => {}) {
  const readIntent=explicitReadIntent(parsed.brief);
  // Reuse work admitted before worker-scoped anonymous identities were introduced.
  // A legacy row belongs to this retry only when its authenticated worker matches.
  if (!ctl.continuingSupported && !parsed.root && !ctl.correction &&
      typeof parsed.legacyRequestRoot==='string' && parsed.legacyRequestRoot !== parsed.requestRoot) {
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      const legacyRid=attemptId(parsed.legacyRequestRoot,attempt);
      const legacy = await readRow(legacyRid, undefined, true, true);
      if(isKeyedWithdrawal(legacy,legacyRid)) {
        const storedHash=legacy.assignment.acp_brief_hash??sha256(withoutNote(legacy.assignment.brief??''));
        if(storedHash!==sha256(parsed.brief))throw new Refusal('The withdrawn work does not match the original brief.');
        assertReadIntent(readIntent,legacy.assignment);
        throw withdrawalRefusal(legacyRid);
      }
      if (!legacy || legacy.status === 'cancelled') continue;
      parsed = { ...parsed, requestRoot: parsed.legacyRequestRoot, legacyAttempt: attempt }; break;
    }
  }
  const briefHash = sha256(parsed.brief);
  let submitRetries = 0;
  let previewRetries = 0;
  let priorSubmitUncertain = false;
  let lastDownloadNotice = -Infinity;
  // Keep the request and its deadline fixed while the first download proceeds.
  const downloadCall = (route, body, subagentOwner, until, dryRun) => {
    const left = () => until - Date.now();
    const deadline = AbortSignal.timeout(Math.max(1,left()));
    const guard = () => {
      ctl.abort.signal.throwIfAborted();
      if (!currentTurn(s, ctl)) throw new Error('Cannot submit outside the active ACP turn.');
      if (deadline.aborted||left()<=0) throw new Refusal('The admission window ended before the download finished.', 'deferred');
    };
    guard();
    const signal = AbortSignal.any([ctl.abort.signal,deadline]);
    return sendThroughDownload(async () => {
      guard();
      try {
        return await abortable(call(route, null, {method:'POST', payload:body, subagentOwner, signal,
          timeoutMs:Math.min(SUBMIT_DEADLINE_MS, Math.max(1, left())),
          ...(dryRun ? {} : {headers:sentByHeader()})}), signal);
      } catch (error) {
        // A timeout or cancellation during a send can hide its outcome. A later decline cannot erase that.
        if (!dryRun && (signal.aborted || error.request_certainty === 'unconfirmed' ||
            (transient(error) && !error.repository_download && error.request_certainty !== 'not_sent' && error.request_certainty !== 'declined' && error.code !== 'send_not_stored')))
          priorSubmitUncertain = true;
        throw error;
      }
    }, {
      dryRun, limitMs:Math.max(0, left()),
      pause: async ms => {
        try { await delay(Math.min(ms, Math.max(1, left())), undefined, {signal}); }
        catch(error) { guard(); throw error; }
        guard();
      },
      tell: text => {
        if (Date.now() - lastDownloadNotice < 30_000 || !currentTurn(s, ctl) || signal.aborted) return;
        lastDownloadNotice = Date.now();
        const notice = priorSubmitUncertain ? 'An earlier send has not been confirmed. Dalan is checking the same work ID while the repository downloads.' : text;
        void say('agent_message_chunk', notice + '\n').catch(() => {});
      },
    });
  };
  let conflictExhausted = false;
  let definitiveConflictRid = null;
  const preparedByAttempt=new Map();
  const clearDefinitiveConflict = rid => {
    if (currentTurn(s, ctl) && ctl.pending?.rid === rid && ctl.pending.submission_pending) {
      ctl.pending = null;
      publishPending(s, ctl);
    }
  };
  for (let attempt = parsed.legacyAttempt ?? 1; attempt <= MAX_ATTEMPTS; attempt++) {
    ctl.abort.signal.throwIfAborted();
    const rid = attemptId(parsed.requestRoot, attempt);
    const row = await readRow(rid, undefined, true);
    if (row) {
      const storedHash = row.assignment.acp_brief_hash ?? sha256(withoutNote(row.assignment.brief ?? ''));
      if (storedHash !== briefHash) {
        // A definite conflict plus the competing, owner-readable row means this intent cannot attach.
        if (definitiveConflictRid === rid && !priorSubmitUncertain) clearDefinitiveConflict(rid);
        throw new Refusal(`token ${parsed.requestRoot} was already used with a different brief`);
      }
      assertReadIntent(readIntent,row.assignment);
      if(isKeyedWithdrawal(row,rid)) throw withdrawalRefusal(rid);
      const prepared=preparedByAttempt.get(rid);
      const ownHandle=row.subagent_id&&row.subagent_id===nativeContinuingHandle(s.id);
      const expected=ctl.correction?ctl.correction.prior.continuing??null:
        prepared?prepared.continuing??null:
        ctl.pending?ctl.pending.continuing??null:
        ownHandle?s.continuing??{id:row.subagent_id,root_rid:rid}:null;
      const independent=!prepared&&!ctl.pending&&!ctl.correction&&!ctl.followup&&!expected;
      const attachment=independent&&row.status!=='cancelled'&&(row.subagent_id||ctl.continuingSupported)&&parsed.root
        ?attachExistingDecision(parsed,attempt,row,WORKER??ctl.initialStatus?.default_worker):null;
      if(!attachment&&(expected||ctl.followup||row.subagent_id&&(row.status!=='cancelled'||!independent)))
        assertNativeBinding(s,expected,row,ctl.followup?.prior??null);
      if (ctl.correction && row.revises?.request_id !== ctl.correction.prior.rid) throw new Refusal('the stored work does not match the requested correction');
      if (ctl.correction && row.status === 'cancelled') throw new Refusal(`correction ${rid} was withdrawn; no new work was submitted`);
      if (row.status === 'cancelled' && !conflictExhausted) continue;
      if (row.status === 'cancelled') {
        clearDefinitiveConflict(rid);
        throw new Refusal('request conflict persisted after the submit retry budget', 'adapter_error');
      }
      return { root: parsed.requestRoot, rid, attempt, briefHash, admission: attachedAdmission(row),
        ...(row.revises?.request_id ? { revises: row.revises.request_id } : {}),
        ...(expected?{continuing:expected}:{}),...(attachment?{decisionAttachment:attachment}:{}),...(ctl.followup?{follows:ctl.followup.prior}:{}),
        repositoryContext: storedRepositoryContext(row.assignment, preparedByAttempt.get(rid)?.repositoryContext),
        validUntil: row.assignment.valid_until ?? null, notes: [], startedAt: Date.now() };
    }
    // On the last conflict still reread once: the same brief may already exist.
    if (conflictExhausted) {
      if(priorSubmitUncertain) throw unconfirmedSubmit();
      clearDefinitiveConflict(rid);
      throw new Refusal('request conflict persisted after the submit retry budget', 'adapter_error');
    }
    const status = ctl.initialStatus??await call('/status', null);
    ctl.initialStatus=null;
    const target = CONFIGURED_WORKER ?? resolveAcpDefaultWorker(status);
    if (target !== WORKER) throw new Refusal('The bridge default changed. Restart the adapter or set DOT_ACP_WORKER. No work was submitted.',
      'clarification_required', { code: 'default_worker_changed', action: 'submit', verdict: 'clarify', request_certainty: 'declined' });
    const workerBreak = status.by_worker?.[target]?.worker_break ?? (target==='dot'?status.worker_break:null);
    const refusal = bridgeRefusal({...status,worker_break:workerBreak}, IN_FLIGHT_CAP+(ctl.correction?.row.status==='queued'?1:0), WORKER, parsed.priority, true);
    if (refusal) throw new Refusal(refusal,'deferred',{failure_type_source:'bridge_status_refusal',verdict:'defer'});
    let prepared=preparedByAttempt.get(rid);
    if(!prepared) {
      const validUntil = new Date(Date.now() + VALID_MS).toISOString();
      const correction=ctl.correction;
      const {assignment, repositoryContext} = correction
        ? {assignment:{...correction.row.assignment,request_id:rid,brief:parsed.brief,valid_until:validUntil,acp_brief_hash:briefHash},repositoryContext:await correctionRepositoryContext(s.cwd, correction.row.assignment)}
        : await prepareAssignmentWithContext({ cwd: s.cwd, requestId: rid, brief: parsed.brief, validUntil });
      const body = { ...(parsed.priority === 'background' ? {background:true} : {}), required_capabilities: parsed.requirements ?? [], max_queued: IN_FLIGHT_CAP, caller_waiting: true, delivery: 'none', ...(WORKER ? { worker: WORKER } : {}), assignment, owner_token: tokenFor(rid), meta: { source: 'agent', ...(assignment.execution_scope === 'implementation' ? { task_kind: 'build' } : {}) }, ...(assignment.execution_scope === 'implementation' && buildExecution() ? { execution: buildExecution() } : {}), ...(assignment.inputs.length && assignment.execution_scope !== 'implementation' ? { exclude_sensitive: true } : {}) };
      if(correction) {
        // The bridge derives inherited exclusions after checking the prior owner capability.
        delete assignment.scope_excluded;
        delete assignment.paged_read_scope;
        if(assignment.inputs.length) assignment.read_paths=assignment.scope_paths;
        body.revises={prior_id:correction.prior.rid,prior_token:tokenFor(correction.prior.rid),withdraw_prior:true,require_active_prior:true};
        body.command_key=`acp-correct:${rid}`;
        if(correction.row.execution) body.execution=correction.row.execution;
        if(correction.row.review) body.review=true;
      }
      // Legacy corrections retain their original one-job semantics. A continued
      // correction, follow-up, or ordinary submission uses the same owner anchor.
      const continuing=ctl.correction?ctl.correction.prior.continuing??null:
        ctl.continuingSupported?(s.continuing??{id:nativeContinuingHandle(s.id),root_rid:rid}):null;
      if(continuing) {
        if(!ctl.continuingSupported)throw new Refusal('This bridge no longer advertises native continuation. No work was submitted.');
        body.subagent_id=continuing.id;
        body.command_key??='acp-continuing:'+rid;
      }
      if(ctl.followup)body.follows={prior_id:ctl.followup.prior,prior_token:tokenFor(ctl.followup.prior)};
      // The editor session takes the result in. Continuing work names its continuing handle, which the bridge admits on
      // that offer. Other work names owner-digest: no subagent offer carries any other handle, and the session waits and
      // reads the result for the owner.
      body.consumer=continuing?`subagent:${continuing.id}`:'owner-digest';
      body.action='show the result to the editor session that asked for it';
      const subagentOwner=continuing&&continuing.root_rid!==rid?tokenFor(continuing.root_rid):undefined;
      // max_queued makes admission atomic; the bridge counts only this worker's waiting callers of the same priority.
      prepared={body,validUntil,repositoryContext,continuing,subagentOwner}; preparedByAttempt.set(rid,prepared);
    }
    const {body,validUntil,continuing,subagentOwner}=prepared;
    try {
      let preview;
      try { preview=await downloadCall('/submit-preview', body, subagentOwner, Math.min(Date.parse(validUntil), body.facade_submit_until ?? Infinity), true); }
      catch(error) {
        if(error.http_status===404) throw new Refusal('bridge does not support safe /submit-preview; no assignment was submitted','adapter_error',{failure_type_source:'bridge_compatibility'});
        throw error;
      }
      if(preview.verdict!=='admissible') throw verdictRefusal(preview);
      preparedByAttempt.set(rid,prepared);
    } catch(e) {
      if(!(e instanceof Refusal)&&transient(e)&&previewRetries++<SUBMIT_RETRIES) { attempt--; continue; }
      if(priorSubmitUncertain) throw unconfirmedSubmit();
      throw e;
    }
    // Persist only the deterministic work identity, not the request body or capability.
    // A late response may arrive after bounded cancel has released the session lock.
    ctl.abort.signal.throwIfAborted();
    if (!currentTurn(s, ctl)) throw new Error('Cannot submit outside the active ACP turn.');
    // All retries use the same deadline, within the bridge's pre-admission withdrawal retention.
    body.facade_submit_until ??= Math.min(Date.parse(validUntil),Date.now()+600_000);
    const originalIntent=priorSubmitUncertain&&ctl.pending?.rid===rid?ctl.pending:null;
    const intent = originalIntent??{ root: parsed.requestRoot, rid, attempt, briefHash, validUntil, repositoryContext: prepared.repositoryContext,
      priority: parsed.priority, requirements: parsed.requirements, notes: ctl.pending?.notes ?? [],
      // The bridge refuses this submit after facade_submit_until, so an unconfirmed one is settled then, not at validUntil.
      admitUntil: body.facade_submit_until,
      ...(ctl.correction ? { revises:ctl.correction.prior.rid, correctionPrior:ctl.correction.prior } : {}),
      ...(continuing?{continuing}:{}), ...(ctl.followup?{follows:ctl.followup.prior}:{}),
      work_id: rid, original_host_task_id: ctl.hostTaskId ?? null, original_prompt_request_id: ctl.promptRequestId,
      later_prompt_request_ids: [], later_host_task_ids: [], startedAt: Date.now(), submission_pending: true };
    ctl.pending = intent;
    publishPending(s, ctl);
    // Admission belongs to the bridge; the richer forecast can replace this reply without changing ACP.
    try {
      const admitted=await downloadCall('/submit', body, subagentOwner, body.facade_submit_until, false);
      if(continuing) {
        if(admitted.subagent_id!==continuing.id||admitted.request_id!==rid)
          throw new Refusal('The bridge did not confirm the work binding. Recover the original work before retrying.');
        s.continuing=continuing;
      }
      prepared.joined=admitted.duplicate===true;
      if (prepared.joined) {
        // A replay may return the original admission estimate even if the joined job is now active or done.
        // Failure to refresh a known successful join must not cause another submit.
        const current=await readRow(rid,ctl.abort.signal,true).catch(()=>null);
        const state=current?.status??admitted.status??'queued';
        prepared.admission=current ? attachedAdmission(current)
          : attachedAdmission({ ...admitted, status: state });
      } else {
        prepared.admission=attachedAdmission({ ...admitted, status: admitted.status ?? 'queued' });
      }
      prepared.repositoryContext=withReadScope(prepared.repositoryContext,admitted.repository_scope?.scope_paths,admitted.repository_scope?.file_count);
    }
    catch (e) {
      if (e.message === 'request_id conflict') {
        if (e.http_status === 409 && !priorSubmitUncertain) definitiveConflictRid = rid;
        if (priorSubmitUncertain || submitRetries >= SUBMIT_RETRIES) conflictExhausted = true;
        else submitRetries++;
        attempt--; continue;
      }
      const selection=nativeSelectionDisposition(e,{priorSubmitUncertain});
      const clearThisIntent=()=> {
        if(currentTurn(s,ctl)&&ctl.pending===intent) {
          ctl.pending=null;
          publishPending(s,ctl);
        }
      };
      if(selection) {
        if(!selection.clearPending) throw unconfirmedSubmit(selection.info);
        clearThisIntent();
        const info=selection.info;
        throw new Refusal(info.error,'admission_refused',{code:info.code,action:info.action,
          request_certainty:info.request_certainty,requester_advice:info.requester_advice,
          failure_type_source:'bridge_work_order_verdict'});
      }
      if(e.verdict&&e.request_certainty!=='unconfirmed') {
        if(priorSubmitUncertain) throw unconfirmedSubmit();
        clearThisIntent();
        throw verdictRefusal(e);
      }
      // Only actual submit failures can make the stored intent uncertain.
      if(e.request_certainty==='unconfirmed'||(transient(e)&&e.request_certainty!=='not_sent'&&e.code!=='send_not_stored'))
        priorSubmitUncertain=true;
      if (transient(e) && submitRetries++ < SUBMIT_RETRIES) { attempt--; continue; }
      if(priorSubmitUncertain) throw unconfirmedSubmit();
      if (/^(?:worker|dot) queue is full/.test(e.message)) throw new Refusal(e.message);
      const size = e.http_status === 400 ? sizeRefusal(e.message, Buffer.byteLength(parsed.brief)) : null;
      if (size) throw new Refusal(size);
      const info=requesterErrorFields(e,{mutationSent:true});
      if(info.code==='owner_result_unconfirmed') throw unconfirmedSubmit(info);
      throw e;
    }
    return { root: parsed.requestRoot, rid, attempt, briefHash, admission: prepared.admission, validUntil, repositoryContext: prepared.repositoryContext,
      ...(ctl.correction ? { revises:ctl.correction.prior.rid } : {}),
      ...(continuing?{continuing}:{}),...(ctl.followup?{follows:ctl.followup.prior}:{}),
      expectedWaitLine: prepared.joined ? '' : withExpectedWait('', status, WORKER).trimStart(), notes: [], startedAt: Date.now() };
  }
  throw new Refusal(`no usable assignment after ${MAX_ATTEMPTS} attempts for ${parsed.requestRoot}`);
}

async function resultText(row, s, observeOnly = false) {
  const r = row.report;
  if (r?.outcome === 'refused_by_provider') {
    const text = `[worker outcome: refused_by_provider]\n${r.result ?? r.summary ?? ''}`;
    const evidence = workerRunEvidenceLines(row);
    return [text, ...evidence].join('\n');
  }
  let text = (r?.result || r?.summary || '').trim() || '(the worker finished without a result)';
  if (r && r.outcome !== 'completed') text = `[worker outcome: ${r.outcome}]\n${text}`;
  if (observeOnly || !isBuild(withoutNote(row.assignment?.brief ?? ''))) {
    const evidence = workerRunEvidenceLines(row);
    return [text, ...(evidence.length ? [evidence.join('\n')] : []), decideHint(row.request_id)].join('\n\n');
  }
  const art = r?.workspace_evidence?.patch_artifact;
  const patch = art?.artifact_id && art.size ? await adminArtifact(P.socket, art.artifact_id, tokenFor(row.request_id)) : null;
  const proseCheck = await runBuildProseCheck(row.assignment?.inputs?.[0]?.github_repo, patch);
  return materializeBuildResult(row, text, patch, proseCheck, {cwd:s.cwd,
    ledger:publicationLedgerOver((route,payload,{signal}={})=>call(route,row.request_id,{method:'POST',payload,signal})),
    getCurrent:({signal})=>call('/get?id='+encodeURIComponent(row.request_id)+'&peek=1',row.request_id,{signal})});
}

// ---------------------------------------------------------------- patch observations
// A build result with a patch is remembered for this session (the last few). On the next prompt the adapter checks, read-only,
// whether that patch reverses cleanly against the requester's working tree. This
// is an advisory observation; only explicit owner actions record dispositions.
const MAX_TRACKED_BUILDS = 5;
function trackBuild(s, row) {
  const art = row.report?.workspace_evidence?.patch_artifact;
  if (!isBuild(withoutNote(row.assignment?.brief ?? '')) || !art?.artifact_id || !art.size) return;
  s.builds = [...(s.builds ?? []).filter(b => b.rid !== row.request_id), { rid: row.request_id, artifact_id: art.artifact_id, observed: false }].slice(-MAX_TRACKED_BUILDS);
}
async function reportPresentPatches(s, queue) {
  // The detector marks its input objects. Keep durable records unchanged until the notice is accepted.
  const builds = (s.builds ?? []).map(build => ({ ...build }));
  const observed = await detectPresentPatches(builds, s.cwd, {
    fetchPatch: b => adminArtifact(P.socket, b.artifact_id, tokenFor(b.rid)),
    onError: (b, e) => log(`patch observation for ${b.rid} failed: ${e.message}`),
  });
  if (!observed.length) return;
  const noticed = builds.filter(build => observed.includes(build.rid));
  queue('agent_message_chunk', `worker: patch for ${observed.join(', ')} matches the working tree; no owner decision recorded.\n\n`, noticed);
}

async function flushPatchObservations(s, ctl, say) {
  for (const [type, message, noticed] of ctl.observations.splice(0)) {
    if (ctl.cancelled || !currentTurn(s, ctl)) return;
    if (!await say(type, message) || !currentTurn(s, ctl)) continue;
    const builds = s.builds ?? [];
    const remaining = builds.filter(build => !noticed.some(item => item.rid === build.rid && item.artifact_id === build.artifact_id));
    if (remaining.length !== builds.length) {
      s.builds = remaining;
      saveSession(s);
    }
  }
}

// ---------------------------------------------------------------- the turn
function currentTurn(s, ctl) { return s.ctl === ctl && s.generation === ctl.generation; }
function publishPending(s, ctl) {
  if (!currentTurn(s, ctl)) return;
  s.pending = ctl.pending;
  saveSession(s);
}

function storedRepositoryContext(assignment, preparedContext) {
  const input = assignment?.inputs?.[0];
  if (!input) return preparedContext ?? 'No repository input was submitted. The worker sees only the local material included in the brief.';
  const context = preparedContext ?? `Repository input: ${input.github_repo} at pinned commit ${input.head_sha ?? input.base_sha}. The worker can see only local changes explicitly included in the brief. Other local work is unseen.`;
  const fileCount = assignment.paged_read_scope === true ? assignment.scope_paths.length : undefined;
  return withReadScope(context, assignment.read_paths, fileCount);
}

function admissionText(admission, attached) {
  const {start, status, execution, ahead, latency, worker_state, until, until_source, duration_ms, track_record, submission_warnings, reserved_until} = admission ?? {};
  const count = value => Number.isSafeInteger(value) && value >= 0;
  const duration = ms => ms < 1000 ? `${ms} ms` : ms < 60000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60000)} min`;
  const counts = (record, keys) => keys.filter(key => count(record?.[key])).map(key => `${key.replaceAll('_', ' ')} ${record[key]}`);
  const window = days => count(days) ? `, ${days} days` : '';
  const terminalOrHeld = ['claimed', 'finished', 'cancelled'].includes(status);
  const line = [terminalOrHeld ? status :
    start === 'now' && Date.parse(reserved_until)>Date.now() ? 'slot reserved' :
    status === 'queued' || ['queued','now'].includes(start) ? 'queued' : attached ? 'attached' : 'queued'];
  if (['host', 'worker', 'none'].includes(execution)) line.push(`execution ${execution}`);
  if (count(ahead?.count)) {
    const age = count(ahead.oldest_age_ms) ? ` (oldest ${duration(ahead.oldest_age_ms)})` : '';
    line.push(`${ahead.count} ${ahead.count === 1 ? 'job' : 'jobs'} ahead${age}`);
  }
  for (const [label, sample] of [['claimed', latency?.claimed], ['observed start', latency?.started]]) {
    if (!count(sample?.n)) continue;
    const basis = `n ${sample.n}${window(latency.window_days)}`;
    if (sample.insufficient_history) line.push(`${label}: not enough history (${basis})`);
    else if (count(sample.p50_ms) && count(sample.p90_ms)) line.push(`${label} p50 ${duration(sample.p50_ms)}, p90 ${duration(sample.p90_ms)} (${basis})`);
  }
  const censored = counts(latency?.censored, ['expired_unclaimed', 'cancelled_unclaimed', 'claimed_not_started', 'finished_unobserved_start']);
  if (censored.length) line.push(`censored: ${censored.join(', ')}`);
  if (worker_state === 'break') {
    const end = until_source === 'owner_reported' && typeof until === 'string' && Number.isFinite(Date.parse(until)) ? `estimated end ${until} (owner-reported)` : 'end unknown';
    line.push(`worker break ${end}${count(duration_ms) ? ` (${duration(duration_ms)} elapsed)` : ''}`);
  } else if (worker_state === 'signal_poll') {
    line.push('worker configured to poll the work signal');
  } else if (['live', 'paused', 'no_live_subscription'].includes(worker_state)) {
    line.push(`worker ${worker_state.replaceAll('_', ' ')}`);
  }
  if (count(track_record?.n)) {
    const kind = typeof track_record.kind === 'string' ? ` for ${track_record.kind}` : '';
    const basis = `n ${track_record.n}${window(track_record.window_days)}`;
    const outcomes = counts({ ...track_record.outcomes,
      accepted: track_record.accepted ?? track_record.outcomes?.accepted,
      check_passed: track_record.check_passed ?? track_record.outcomes?.check_passed,
    }, ['accepted', 'check_passed', 'landed', 'checks_failed', 'refused_by_provider', 'unable_to_run', 'owner_cancelled', 'finished_unchecked']);
    line.push(`track record${kind} (${basis})${outcomes.length ? `: ${outcomes.join(', ')}` : ''}`);
  }
  const timing = admission?.claim_to_report ?? track_record?.claim_to_report;
  if (count(timing?.n)) {
    const basis = timing.source === 'final_claim_to_report' ? `claim to report, n ${timing.n}` : `n ${timing.n}`;
    if (count(timing.p50_ms)) line.push(`claim-to-report duration ~${duration(timing.p50_ms)} (${basis})`);
    else if (timing.p50_ms === null) line.push(`claim-to-report duration: not enough history (${basis})`);
  }
  const session = admission?.session_length ?? track_record?.session_length;
  if (session?.source === 'worker_reported_sessions') {
    if (count(session.p50_ms)) line.push(`typical session ~${duration(session.p50_ms)} (worker reported, n ${session.n}${window(session.window_days)})`);
    else line.push(`typical session: not enough history (worker reported, n ${count(session.n) ? session.n : 0})`);
  } else if (session?.source === 'bridge_observed_acquisition_runs') {
    if (count(session.p50_ms)) line.push(`typical session estimate ~${duration(session.p50_ms)} (bridge-observed claim-to-final-report per run, n ${session.n}${window(session.window_days)})`);
    else line.push(`typical session estimate: not enough history (bridge-observed run spans, n ${count(session.n) ? session.n : 0})`);
  }
  const warnings = Array.isArray(submission_warnings) ? submission_warnings.filter(value => typeof value === 'string') : [];
  return [`${line.join('; ')}.`, ...warnings.map(warning => `Submission warning: ${warning}`)].join('\n');
}

async function runTurn(s, ctl, text, say, client) {
  const incoming = { ...parsePrompt(text, { worker: WORKER }), legacyRequestRoot: parsePrompt(text).requestRoot };
  let parsed = incoming;
  const follow=parseNativeFollow(incoming.brief);
  let feature;
  if(!ctl.pending||follow||ctl.pending.continuing) {
    feature=await call('/status',null,{signal:ctl.abort.signal});
    ctl.continuingSupported=feature.owner_features?.continuing_subagents===1;
    ctl.initialStatus=feature;
  }
  if(follow) {
    if(!ctl.continuingSupported)throw new Refusal('This bridge does not support native follow-up. No work was submitted.');
    if(!s.continuing)throw new Refusal('This native session does not own the named completed work. No work was submitted.');
    const completed=s.completed.find(item=>item.rid===follow.prior&&item.continuing?.id===s.continuing.id);
    // Work kept after a withdrawal that lost the race has no delivered result yet: Recover shows it, and then it can be followed.
    if(completed&&!completed.terminal)throw new Refusal(`The result of ${follow.prior} has not been shown in this session yet. Send "Recover ${follow.prior}" first, then send the follow-up. No work was submitted.`);
    if(!completed?.terminal?.report_receipt_id)throw new Refusal('This native session does not own the named completed work. No work was submitted.');
    const original=await readRow(follow.prior,ctl.abort.signal);
    if(original?.status!=='finished'||original.subagent_id!==s.continuing.id||
      original.report?.receipt_id!==completed.terminal.report_receipt_id)
      throw new Refusal('The bridge could not confirm the named original result. No work was submitted.');
    const linkedRoot='acp-'+sha256(JSON.stringify([s.continuing.id,WORKER,follow.prior,follow.brief,incoming.priority,incoming.requirements])).slice(0,24);
    if(ctl.pending&&(ctl.pending.follows!==follow.prior||ctl.pending.root!==linkedRoot))
      throw new Refusal('A different job is already open in this native session. No follow-up was submitted.');
    ctl.followup=follow;
    parsed={...incoming,brief:follow.brief,requestRoot:linkedRoot,legacyRequestRoot:linkedRoot,root:linkedRoot};
  } else if(!ctl.pending&&ctl.continuingSupported&&!incoming.root) {
    const nativeRoot='acp-'+sha256(JSON.stringify([nativeContinuingHandle(s.id),incoming.requestRoot])).slice(0,24);
    parsed={...incoming,requestRoot:nativeRoot,legacyRequestRoot:nativeRoot};
  }
  const notes = ctl.pending?.notes ?? [];
  const correction=/^Correct ([-\w]{8,128})\r?\n([\s\S]+)$/i.exec(incoming.brief);
  const incomingRead=explicitReadIntent(correction?correction[2].trim():follow?follow.brief:incoming.brief);
  const correctionRoot=correction ? `acp-${sha256(JSON.stringify([WORKER,correction[1],correction[2].trim()])).slice(0,24)}` : null;
  let correctionRetry=correction&&ctl.pending?.revises===correction[1]&&ctl.pending.root===correctionRoot;
  if(correction&&!correctionRetry&&ctl.pending?.rid!==correction[1]) throw new Refusal('the named work is not held by this child; no correction was sent');
  if (ctl.pending) {
    const pending = ctl.pending;
    // Take the deadline sample before the authoritative read. A read that
    // started before the deadline can still miss a concurrent first admission.
    const admissionExpired = (pending.admitUntil ?? Date.parse(pending.validUntil ?? '')) <= Date.now();
    let row = pending.submission_pending ? await readRow(pending.rid, undefined, true) : await readRowOrThrow(pending.rid, undefined, true);
    if (!row) {
      if (!admissionExpired) throw new Refusal(`submission ${pending.rid} is not yet confirmed; retained its identity and did not submit again`);
      const prior = pending.correctionPrior;
      if (prior) row = await readRow(prior.rid, undefined, true);
      if (!row || !['queued','claimed'].includes(row.status) || row.cancellation_requested) {
        ctl.pending = null;
        publishPending(s, ctl);
        const priorLocation = prior ? ` Find the earlier work with dalan get ${prior.rid}.` : '';
        throw new Refusal(`submission ${pending.rid} did not appear before its admission window ended; no new work was submitted.${priorLocation}`);
      }
      ctl.pending = prior;
      correctionRetry = false;
      publishPending(s, ctl);
      if (!correction) await say('agent_message_chunk', `The correction was not admitted. Continuing earlier work ${prior.rid}.\n`);
    }
    if(ctl.pending.decisionAttachment) {
      assertDecisionMembership(ctl.pending.decisionAttachment,row);
      if(correction&&ctl.pending.decisionAttachment.handle)
        throw new Refusal('This session can wait for the original decision, but cannot correct another continuation.');
    } else if(ctl.pending.continuing||row.subagent_id)assertNativeBinding(s,ctl.pending.continuing,row,ctl.pending.follows??null);
    assertReadIntent(incomingRead,row.assignment);
    if (ctl.pending.submission_pending) {
      const storedHash = row.assignment.acp_brief_hash ?? sha256(withoutNote(row.assignment.brief ?? ''));
      if (storedHash !== ctl.pending.briefHash) throw new Refusal(`request ${ctl.pending.rid} resolved to a different brief`);
      if (ctl.pending.revises && row.revises?.request_id !== ctl.pending.revises) throw new Refusal('the stored work does not match the requested correction');
      delete ctl.pending.submission_pending;
      delete ctl.pending.correctionPrior;
      delete ctl.pending.admitUntil;
    }
    if(isKeyedWithdrawal(row,ctl.pending.rid)) {
      const rid=ctl.pending.rid;
      rememberKeyedWithdrawal(s,ctl,rid);
      throw withdrawalRefusal(rid);
    }
    ctl.pending.admission = attachedAdmission(row);
    ctl.pending.revises ??= row.revises?.request_id;
    ctl.pending.repositoryContext = storedRepositoryContext(row.assignment, ctl.pending.repositoryContext);
    parsed = { brief: withoutNote(row.assignment.brief), priority: ctl.pending.priority ?? 'normal', requirements: ctl.pending.requirements ?? [], requestRoot: ctl.pending.root };
    if(ctl.pending.follows&&!ctl.followup)ctl.followup={prior:ctl.pending.follows};
    if(correction&&!correctionRetry) {
      const rawDelta=correction[2].trim();
      const delta=incomingRead?rawDelta.split(/\r?\n/).slice(1).join('\n').trim():rawDelta;
      const prior=ctl.pending;
      if(!delta)throw new Refusal('write the correction on the next line');
      ctl.correction={prior,row};
      parsed.brief=`${parsed.brief}\n\nRequester correction:\n${delta}`;
      parsed.requestRoot=correctionRoot;
      // Save the successor only when acquire has a durable submit identity to reconcile.
      ctl.pending=null;
    }
  }
  for (let expiries = 0; ; expiries++) {
    const attached = !!ctl.pending;
    if (ctl.pending) {
      // Attached already (a steer, or T3's continuation prompt after a restart): do not submit; report what was not sent.
      const steerText = text.trim();
      if (!correctionRetry && steerText && !isContinuation(steerText) && sha256(follow?follow.brief:incoming.brief) !== ctl.pending.briefHash && !ctl.pending.notes.includes(steerText.slice(0, 200))) ctl.pending.notes.push(steerText.slice(0, 200));
    } else {
      // An explicit withdrawal may still have landed despite a failed submit reply; clean up only that scoped request.
      try { ctl.pending = await acquire(s, parsed, ctl, say); }
      catch (e) {
        if(!ctl.pending&&ctl.correction) { ctl.pending=ctl.correction.prior; publishPending(s,ctl); }
        if (ctl.cancelled && ctl.withdrawWork && ctl.pending) await cancelPending(s, ctl);
        throw e;
      }
      ctl.pending.notes = ctl.correction ? [] : notes;
      if (ctl.cancelled) {
        if (ctl.withdrawWork) {
          ctl.cancelDone = Promise.resolve(ctl.cancelDone).then(() => cancelPending(s, ctl));
        }
        return { cancelled: true };
      }
    }
    ctl.pending.priority ??= parsed.priority;
    ctl.pending.requirements ??= parsed.requirements;
    ctl.pending.work_id ??= ctl.pending.rid;
    if (!Object.hasOwn(ctl.pending, 'original_host_task_id')) ctl.pending.original_host_task_id = ctl.hostTaskId;
    ctl.pending.original_prompt_request_id ??= ctl.promptRequestId;
    ctl.pending.later_prompt_request_ids ??= [];
    if (ctl.promptRequestId !== ctl.pending.original_prompt_request_id && !ctl.pending.later_prompt_request_ids.includes(ctl.promptRequestId)) ctl.pending.later_prompt_request_ids.push(ctl.promptRequestId);
    ctl.pending.later_host_task_ids ??= [];
    if (ctl.hostTaskId && ctl.hostTaskId !== ctl.pending.original_host_task_id && !ctl.pending.later_host_task_ids.includes(ctl.hostTaskId)) ctl.pending.later_host_task_ids.push(ctl.hostTaskId);
    publishPending(s, ctl);
    const admission = ctl.pending.admission;
    const line = admissionText(admission, attached);
    const contextLine = ctl.pending.repositoryContext ? `\n${ctl.pending.repositoryContext}` : '';
    const waitLine = !attached && ctl.pending.expectedWaitLine && !['break', 'no_live_subscription'].includes(admission?.worker_state)
      ? `\n${ctl.pending.expectedWaitLine}` : '';
    await say('agent_message_chunk', `Work ${ctl.pending.rid}${attached ? ': re-attached' : ''}${ctl.correction ? ` corrects ${ctl.correction.prior.rid}` : ''}. Admission: ${line}${contextLine}${waitLine}\n\n`);
    await flushPatchObservations(s, ctl, say);
    // A local interruption leaves the submitted work running. Only a scoped withdrawal changes its authority.
    if (ctl.cancelled) {
      if (ctl.withdrawWork) ctl.cancelDone = Promise.resolve(ctl.cancelDone).then(() => cancelPending(s, ctl));
      return { cancelled: true };
    }
    if (ctl.pending.terminal) return {text:ctl.pending.terminal.text};
    const outcome = await waitLoop(s, ctl, say, client);
    if (outcome.expired) {
      if (ctl.cancelled) {
        if (ctl.withdrawWork) ctl.cancelDone = Promise.resolve(ctl.cancelDone).then(() => cancelPending(s, ctl));
        return { cancelled: true };
      }
      // An expiry that ends the turn also releases the session: the next prompt is new intent, not this expired work again.
      const release = error => { ctl.pending = null; publishPending(s, ctl); return error; };
      if(ctl.pending.decisionAttachment?.handle)throw release(new Refusal('The observed decision expired. This session did not submit replacement work.'));
      if(ctl.pending.revises) throw release(refuse(`correction ${ctl.pending.rid} expired before it was claimed`,{failure_type:'expired',failure_type_source:'bridge_observed_transition'}));
      if (expiries + 1 >= MAX_EXPIRIES) throw release(refuse(`assignment ${ctl.pending.rid} expired ${MAX_EXPIRIES} times before the worker claimed it`,{failure_type:'expired',failure_type_source:'bridge_observed_transition'}));
      await say('agent_thought_chunk', `${ctl.pending.rid} expired unclaimed; resubmitting\n`);
      ctl.pending = null;
      publishPending(s, ctl);
      continue;
    }
    return outcome;
  }
}

// Reports the job's state to the requester. Returns the bridge's owner-states reply, or null when the bridge did not answer.
async function heartbeat(s, ctl, say, note = '', signal = ctl.abort.signal) {
  let state = '', reply = null;
  try {
    reply = await call('/owner-states', null, { method: 'POST', payload: { items: [{ id: ctl.pending.rid, capability: tokenFor(ctl.pending.rid) }] }, signal });
    state = reply.states?.[0]?.status ?? 'unknown';
  } catch (e) {
    state = Number.isInteger(e.http_status) ? `status unavailable (HTTP ${e.http_status})` : 'bridge unreachable';
  }
  if (ctl.cancelled) return reply;
  const age = Math.round((Date.now() - ctl.pending.startedAt) / 1000);
  await say('agent_thought_chunk', `worker ${state}, ${age < 120 ? `${age} s` : `${Math.round(age / 60)} min`}${note}\n`);
  return reply;
}

// Block until the assignment ends. Returns {text}, {cancelled} or {expired}; throws on a hard failure.
async function waitLoop(s, ctl, say, client) {
  const slice = Math.max(1, Math.ceil(HEARTBEAT_MS / 1000));
  let outageSince = null;
  let reportedWaiterConflict = false;
  let breakActive = false;
  let recoverSavedAnswers = true;
  for (;;) {
    if (ctl.cancelled) return { cancelled: true };
    const signal = ctl.abort.signal;
    // A saved answer whose reply was lost is sent again before the next wait: at start, and after every question round.
    if (recoverSavedAnswers && !ctl.pending.decisionAttachment?.handle) {
      try { await recoverAnswers(s, ctl, say, client); recoverSavedAnswers = false; }
      catch (error) {
        if (ctl.cancelled) return { cancelled: true };
        const message = String(error?.message ?? error);
        if (ctl.lastQuestionError !== message) {
          ctl.lastQuestionError = message;
          await say('agent_message_chunk', 'A saved worker answer is still awaiting delivery; retrying.\n\n');
        }
      }
      if (ctl.cancelled) return { cancelled: true };
    }
    let r, row, waiting = true;
    try {
      r = await call(`/wait?id=${encodeURIComponent(ctl.pending.rid)}&timeout=${slice}&peek=1`, ctl.pending.rid, { signal });
      waiting = false;
      if (ctl.cancelled) return { cancelled: true };
      if (ctl.pending.decisionAttachment||r.status !== 'progress' && r.status !== 'ack_message') {
        row = await readRowOrThrow(ctl.pending.rid, signal);
        // The result is taken in below, after its text is built and the turn is known not to be cancelled (R-101).
        if(ctl.pending.decisionAttachment)assertDecisionMembership(ctl.pending.decisionAttachment,row);
      }
      // A successful /wait alone is not recovery if its follow-up read still fails.
      outageSince = null;
      reportedWaiterConflict = false;
    } catch (e) {
      if (ctl.cancelled) return { cancelled: true };
      if (waiting && e.http_status === 409) {
        outageSince ??= Date.now();
        if (Date.now() - outageSince > OUTAGE_MS) throw refuse('worker bridge unreachable: previous waiter still attached',{failure_type:'transport_error',failure_type_source:'dot_acp_transport'});
        if (!reportedWaiterConflict) {
          reportedWaiterConflict = true;
          await say('agent_thought_chunk', 'previous waiter still attached; retrying\n');
        }
        await sleep(1000, signal);
        continue;
      }
      if (e instanceof acp.RequestError || e instanceof Refusal) throw e;
      if (!transient(e)) throw refuse(`worker bridge error: ${e.message}`,{failure_type:'adapter_error',failure_type_source:'dot_acp_bridge_response'});
      outageSince ??= Date.now();
      if (Date.now() - outageSince > OUTAGE_MS) throw refuse(`worker bridge unreachable for ${Math.round(OUTAGE_MS / 60000)} min: ${e.message}`,{failure_type:'transport_error',failure_type_source:'dot_acp_transport'});
      await say('agent_thought_chunk', `bridge unreachable (${e.message}); retrying\n`);
      await sleep(Math.min(2000, HEARTBEAT_MS), signal);
      continue;
    }
    if (ctl.cancelled) return { cancelled: true };
    if (r.status === 'progress' || r.status === 'ack_message') { await say('agent_message_chunk', `${REPORT_NOTICE_LINE}\n${workerLines(r.note ?? r.message?.text ?? r.text ?? r.status)}\n\n`); continue; }
    await relayProgress(s, ctl, say, row);
    if (ctl.cancelled) return { cancelled: true };
    if (['finished', 'cancelled'].includes(row.status)) r = {status:row.status};
    const attention = r.status === 'question' || r.status === 'blocker';
    // A parked question (v3 W2.3) leaves its job queued with no claim, so a queued job's open question is retried too.
    if (attention || (['claimed', 'queued'].includes(row.status) && (r.status === 'timeout' || r.status === 'worker_break'))) {
      // A question never ends the child turn: the job is still open, so report the failure once and try again next round.
      recoverSavedAnswers = true;
      try { if(!ctl.pending.decisionAttachment?.handle)await handleQuestions(s, ctl, say, client, r); }
      catch (error) {
        if (ctl.cancelled) return { cancelled: true };
        if (error instanceof acp.RequestError) throw error;
        const message = String(error?.message ?? error);
        if (ctl.lastQuestionError !== message) {
          ctl.lastQuestionError = message;
          await say('agent_message_chunk', `Work ${ctl.pending.rid}: a worker question could not be handled: ${message} (child turn held; trying again).\n\n`);
        }
      }
      if (attention) {
        await sleep(Math.min(1000, HEARTBEAT_MS), signal);
        continue;
      }
    }
    if (r.status === 'worker_break') {
      breakActive = true;
      await say('agent_message_chunk', `Work ${ctl.pending.rid}: worker usage break: ${r.notice ?? ''}; expected end: ${r.until ?? r.expected_end ?? 'unknown'}. The child turn remains held.\n\n`);
      await sleep(HEARTBEAT_MS, signal);
      continue;
    }
    if (r.status === 'timeout') {
      const status = await heartbeat(s, ctl, say, '', signal);
      if (ctl.cancelled) return { cancelled: true };
      const ownedBreak = status?.states?.find(state=>state.request_id===ctl.pending.rid)?.worker_break;
      const legacyBreak = (row.target_worker==='dot'||(breakActive&&!row.target_worker)) ? status?.refill?.worker_break : undefined;
      const confirmedBreak = typeof ownedBreak==='boolean' ? ownedBreak : legacyBreak;
      if (typeof confirmedBreak === 'boolean') {
        if (confirmedBreak && !breakActive) {
          await say('agent_message_chunk', `Work ${ctl.pending.rid}: worker usage break; expected end: unknown. The child turn remains held.\n\n`);
        }
        breakActive = confirmedBreak;
      }
      // A poll timeout is only a heartbeat. The bridge owns the job's validity window.
      continue;
    }


    if (r.status === 'finished') {
      const builtReceiptId = row.report?.receipt_id ?? null;
      let advice=safeRequesterAdvice(row.requester_advice);
      let text = (await resultText(row, s, !!ctl.pending.decisionAttachment?.handle))
        + advice.map(item=>`\n\n${item.cause} Next: ${item.fix}`).join('');
      if (ctl.cancelled) return { cancelled: true };
      // Taken in only now: a failed text build or a cancel in the window above leaves the result unconsumed.
      try { row = await takeIn(s, ctl.pending.rid, signal, !!ctl.pending.decisionAttachment?.handle) ?? row; }
      catch (e) {
        if (ctl.cancelled) return { cancelled: true };
        if (e instanceof acp.RequestError || e instanceof Refusal || !transient(e)) throw e;
        await say('agent_thought_chunk', `bridge unreachable (${e.message}); retrying\n`);
        await sleep(Math.min(2000, HEARTBEAT_MS), signal);
        continue;
      }
      // takeIn re-reads the row: if the report changed since the text was built, rebuild it
      // (advice included) so the terminal ids below identify the text actually delivered.
      if ((row.report?.receipt_id ?? null) !== builtReceiptId) {
        advice=safeRequesterAdvice(row.requester_advice);
        text = (await resultText(row, s, !!ctl.pending.decisionAttachment?.handle))
          + advice.map(item=>`\n\n${item.cause} Next: ${item.fix}`).join('');
      }
      trackBuild(s, row);
      const terminal = row.delivery?.findLast(e => ['result','t3','wait'].includes(e.kind) && !e.terminal_reason?.includes('question'));
      ctl.pending.terminal_event_id = terminal?.id ?? row.report?.receipt_id ?? null;
      ctl.pending.terminal = { text, report_receipt_id: row.report?.receipt_id ?? null };
      publishPending(s, ctl);
      return { text };
    }
    if (r.status === 'cancelled') {
      if (ctl.cancelled) return { cancelled: true };
      const rid = ctl.pending.rid;
      if(isKeyedWithdrawal(row,rid)) {
        rememberKeyedWithdrawal(s,ctl,rid);
        throw withdrawalRefusal(rid);
      }
      if (row.cancelled_reason === 'expired') return { expired: true };
      ctl.pending = null;
      publishPending(s, ctl);
      throw refuse(`assignment ${rid} was cancelled (not by this session)`,{failure_type:'owner_cancelled',failure_type_source:'bridge_observed_transition'});
    }
    throw refuse(`unexpected wait status ${r.status}`,{failure_type:'adapter_error',failure_type_source:'dot_acp_adapter'});
  }
}
// Send again any answer saved to disk but not confirmed delivered; it never asks the parent anything.
async function recoverAnswers(s, ctl, say, client) {
  if (fs.existsSync(path.join(P.stateDir, 'answers', ctl.pending.rid + '.answers')))
    await handleQuestions(s, ctl, say, client, {}, { savedOnly: true });
}
// Progress stays on this child transcript. The cursor survives adapter restarts.
async function relayProgress(s, ctl, say, row) {
  const progress = row.progress ?? [];
  const pending = ctl.pending;
  for (let i = pending.progress_count ?? 0; i < progress.length; i++) {
    if (!currentTurn(s, ctl) || ctl.cancelled || ctl.pending !== pending) return;
    if (!await say('agent_message_chunk', `${REPORT_NOTICE_LINE}\n${workerLines(progress[i].note)}\n\n`)) return;
    if (!currentTurn(s, ctl) || ctl.pending !== pending) return;
    pending.progress_count = i + 1;
    publishPending(s, ctl);
  }
}
// Method-not-found is an ACP-client capability decision, not a per-job failure.
let elicitationUnsupported = false;
async function handleQuestions(s, ctl, say, client, notice, { savedOnly = false } = {}) {
  const rid = ctl.pending.rid, receiptsDir = path.join(P.stateDir,'answers');
  const listQuestions = async () => (await call(`/questions?id=${encodeURIComponent(rid)}`, rid));
  // Read the question again before each step: the parent may take minutes, and meanwhile the job can finish, be claimed
  // again, or get the answer elsewhere. Only an open question of an open job under the current claim is live.
  const live = async questionId => {
    const listed = await listQuestions(), row = await readRowOrThrow(rid);
    return liveClaimQuestions(row, listed.questions ?? [], listed.bridge_time).find(question => question.question_id === questionId) ?? null;
  };
  const questions = (await listQuestions()).questions ?? [];
  if (ctl.cancelled) return;
  for (const listed of questions) {
    const q = await live(listed.question_id);
    if (ctl.cancelled) return;
    if (!q) continue;
    const purpose = q.purpose ?? 'clarification';
    const expectedRespondent = purpose === 'clarification' ? 'parent_agent' : 'human_owner';
    if (savedOnly && expectedRespondent !== 'parent_agent') continue;
    const identity = {work_id:rid, question_id:q.question_id, purpose, expected_respondent:expectedRespondent};
    if (expectedRespondent === 'human_owner') {
      if (!ctl.humanNotices?.has(q.question_id)) {
        (ctl.humanNotices ??= new Set()).add(q.question_id);
        await say('agent_message_chunk', `${JSON.stringify(identity)}: ${quoted(q.text)}. This question requires the human owner; it cannot be answered by the parent agent.\n\n`);
      }
      continue;
    }
    // An answer saved before a restart is sent again as saved; the parent is not asked a second time.
    const saved = readJournal(journalPath(receiptsDir, rid, q.question_id), rid, q.question_id);
    let text = saved && saved.state !== 'committed' ? saved.text : null;
    if (savedOnly && text === null) continue;
    if (text === null) {
      if (saved || ctl.askedQuestions?.has(q.question_id)) continue;
      let response;
      try {
        if (elicitationUnsupported) throw Object.assign(new Error('method not found'),{code:-32601});
        response = await client.request(acp.methods.client.elicitation.create, {
          sessionId:s.id, mode:'form', message:chatSafe(`${JSON.stringify(identity)}\n${REPORT_NOTICE_LINE}\n${workerLines(q.text)}`),
          requestedSchema:{type:'object', properties:{answer:{type:'string', title:q.question_id, description:chatSafe(quoted(q.text))}}, required:['answer']},
        });
      } catch (error) {
        if (ctl.cancelled) return;
        if (!Number.isInteger(error?.code)) throw error;
        if (error.code === -32601) {
          elicitationUnsupported = true;
          (ctl.askedQuestions ??= new Set()).add(q.question_id);
        } else if (ctl.questionRetryHints?.has(q.question_id)) {
          (ctl.askedQuestions ??= new Set()).add(q.question_id);
          continue;
        }
        (ctl.questionRetryHints ??= new Set()).add(q.question_id);
        const why = error?.code === -32601 ? 'this client cannot ask question' : `asking failed (${String(error?.message ?? error).slice(0,120)}) for question`;
        await say('agent_message_chunk', `Work ${rid}: ${why} ${q.question_id}. The question is still open. To answer it: dot-worker answer ${rid} ${q.question_id} TEXT\n\n`);
        continue;
      }
      if (ctl.cancelled) return;
      if (response?.action !== 'accept') {
        (ctl.askedQuestions ??= new Set()).add(q.question_id);
        await say('agent_message_chunk', `Work ${rid}: you declined to answer question ${q.question_id}. The question is still open and the job waits for an answer (child turn held).\n\n`);
        continue;
      }
      const accepted = response.content?.answer;
      if (typeof accepted !== 'string' || !accepted.trim()) {
        if (ctl.blankAnswerNotices?.has(q.question_id)) {
          (ctl.askedQuestions ??= new Set()).add(q.question_id);
        } else {
          (ctl.blankAnswerNotices ??= new Set()).add(q.question_id);
          await say('agent_message_chunk', `Work ${rid}: question ${q.question_id} received no answer. The question is still open. I will ask once more. To answer manually: dot-worker answer ${rid} ${q.question_id} TEXT\n\n`);
        }
        continue;
      }
      (ctl.askedQuestions ??= new Set()).add(q.question_id);
      const stillOpen = await live(q.question_id);
      if (ctl.cancelled) return;
      if (!stillOpen) {
        await say('agent_message_chunk', `Work ${rid}: question ${q.question_id} was answered or closed while you decided, so your answer was not sent.\n\n`);
        continue;
      }
      text = accepted;
    }
    await answerThroughJournal({receiptsDir, job:rid, questionId:q.question_id, text,
      readRevision:async () => (await readRowOrThrow(rid)).protocol_revision ?? null,
      post:payload => call('/answer',rid,{method:'POST',payload}),
      readQuestion:async () => (await call(`/questions?id=${encodeURIComponent(rid)}`,rid)).questions.find(item => item.question_id === q.question_id)});
    if (ctl.cancelled) return;
    await say('agent_message_chunk', `Answer recorded for work ${rid}, question ${q.question_id}.\n\n`);
  }
  if (ctl.cancelled || savedOnly) return;
  if (!questions.length && notice.blocker_text && ctl.lastBlocker !== notice.blocker_text) {
    ctl.lastBlocker = notice.blocker_text;
    await say('agent_message_chunk', `Work ${rid}: ${notice.blocker_text_is ? quoted(notice.blocker_text) : notice.blocker_text} (waiting; child turn held).\n\n`);
  }
}
async function readRowOrThrow(rid, signal, admission = false) {
  const row = await readRow(rid, signal, admission);
  if (!row) throw refuse(`assignment ${rid} disappeared from the bridge`,{failure_type:'adapter_error',failure_type_source:'dot_acp_bridge_response'});
  return row;
}

// ---------------------------------------------------------------- agent
const agent = acp.agent({ name: 'dot-acp', version: '0.1.0' })
  .onRequest(acp.methods.agent.initialize, () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentInfo: { name: 'dot-acp', version: '0.1.0' },
    agentCapabilities: { loadSession: true, promptCapabilities: { image: false, audio: false, embeddedContext: false } },
    authMethods: [],
  }))
  // Free and instant: T3's discovery probe calls this every refresh. Never touches the bridge; params.mcpServers is ignored.
  .onRequest(acp.methods.agent.session.new, ({ params }) => {
    requireResidentSessionCapacity();
    const s = { id: randomUUID(), cwd: params.cwd, model: MODEL, pending: null, ctl: null };
    sessions.set(s.id, s);
    return { sessionId: s.id, configOptions: configOptions(s.model) };
  })
  .onRequest(acp.methods.agent.session.load, ({ params }) => {
    sessionFile(params.sessionId); // validates the id
    const resident = touchSession(params.sessionId);
    if (resident) {
      resident.loaded = true;
      if (!resident.ctl) resident.cwd = params.cwd ?? resident.cwd;
      return { configOptions: configOptions(resident.model) };
    }
    requireResidentSessionCapacity();
    const saved = readSession(params.sessionId); // a session without an assignment has no file: it restores empty
    sessions.set(params.sessionId, { id: params.sessionId, cwd: params.cwd ?? saved?.cwd, model: MODEL, pending: saved?.pending ?? null, builds: saved?.builds ?? [], completed: saved?.completed ?? [], continuing:saved?.continuing??null, graceWithoutBridge:Array.isArray(saved?.graceWithoutBridge)?saved.graceWithoutBridge:[], loaded: true, ctl: null });
    return { configOptions: configOptions(MODEL) };
  })
  .onRequest(acp.methods.agent.session.setConfigOption, ({ params }) => {
    const s = touchSession(params.sessionId);
    if (!s) throw acp.RequestError.invalidParams(null, 'unknown session');
    // T3 lists a `default` slug beside the advertised model, so accept it as the same single model.
    if (params.configId !== 'model' || ![MODEL, 'default'].includes(params.value)) throw acp.RequestError.invalidParams(null, `only model "${MODEL}" exists`);
    return { configOptions: configOptions(MODEL) };
  })
  .onRequest(acp.methods.agent.session.prompt, async ({ params, client, requestId }) => {
    const s = touchSession(params.sessionId);
    if (!s) throw acp.RequestError.invalidParams(null, `unknown session ${params.sessionId}`);
    if (s.ctl) {
      const rid = s.ctl.pending?.rid;
      const correction = rid
        ? `Steer with "Correct ${rid}" on the first line and your correction on the next. You can also submit corrected work with dalan correct ${rid}.`
        : 'Once the work ID is available, submit corrected work with dalan correct WORK_ID or dalan_correct with revises=WORK_ID.';
      throw acp.RequestError.invalidRequest(null, `prompt already active. ${correction}`);
    }
    const ctl = s.ctl = { abort: new AbortController(), cancelled: false, cancelDone: null, pending: null, hostTaskId: params._meta?.delegatedTaskId ?? null, promptRequestId: requestId, generation: s.generation = (s.generation ?? 0) + 1 };
    const say = async (type, text) => {
      if (!currentTurn(s, ctl)) return false;
      try {
        await client.notify(acp.methods.client.session.update, { sessionId: s.id, update: { sessionUpdate: type, content: { type: 'text', text: chatSafe(text) } } });
        return true;
      } catch {
        return false;
      }
    };
    return restartNotice.run(createRestartNotice((type,text) => ctl.cancelled ? false : say(type,text)), async () => {
    // The notice a cancelled prompt ends with; a lost chunk or a caught error still carries withdrawal_confirmed in _meta (R-208, R-209).
    const cancelledOutcome = async () => {
      await Promise.race([ctl.cancelDone, sleep(CANCEL_CLEANUP_MS)]);
      const workId = ctl.pending?.rid ?? ctl.cancelledWorkId ?? null;
      await say('agent_message_chunk', `requester_interrupted: true; worker_state: ${ctl.workerState ?? 'still_running'}; work_id: ${workId ?? 'not yet assigned'}; compute_stopped: ${ctl.computeStopped === true ? 'true' : ctl.computeStopped === false ? 'false' : 'unknown'}\n`);
      const unconfirmed = !!(ctl.graceNotRecorded || ctl.graceUnconfirmed || ctl.withdrawWork && ctl.pending?.cancel_requested);
      if (ctl.graceNotRecorded)
        await say('agent_message_chunk', `withdrawal_confirmed: false; the cancellation could not be recorded, so no withdrawal is running and the work may still be running. ${ctl.graceNotRecorded.file} could not be read or written (${ctl.graceNotRecorded.reason}). Fix that file or its folder, or delete it, then run "dalan cancel ${workId ?? 'WORK_ID'}" to stop the work.\n`);
      else if (ctl.graceUnconfirmed || ctl.withdrawWork && ctl.pending?.cancel_requested)
        await say('agent_message_chunk', 'withdrawal_confirmed: false; Cancellation requested; bridge withdrawal not yet confirmed. Retrying in the background.\n');
      return { stopReason: 'cancelled', _meta: { dalan: { requester_interrupted: true, work_id: workId,
        ...(unconfirmed ? { withdrawal_confirmed: false } : {}) } } };
    };
    let inTurn = false;
    let lock;
    const reminder = new AbortController();
    try {
      lock = await lockSession(s.id);
      // session/load can precede another process finishing; read again under ownership.
      if (WORKER === null) {
        const status = await call('/status', null, { signal: ctl.abort.signal });
        try { WORKER = resolveAcpDefaultWorker(status); }
        catch (e) {
          if (!(e instanceof Refusal)) throw e;
          const { failure_type, verdict, reasons, code, action, request_certainty } = e;
          throw refuse(`worker refused: ${e.message}`, { failure_type, verdict, reasons, code, action, request_certainty });
        }
      }
      const saved = readSession(s.id);
      const thread = currentThread();
      if(thread) void remindUnread(s,saved,thread,
        AbortSignal.any([reminder.signal,ctl.abort.signal,AbortSignal.timeout(2500)]),say).catch(()=>{});
      ctl.pending = s.pending = saved?.pending ?? null;
      s.builds = saved?.builds ?? s.builds ?? [];
      s.continuing = saved?.continuing ?? null;
      s.completed = saved?.completed ?? s.completed ?? [];
      const text = promptText(params.prompt);
      s.cancelledRid = saved?.cancelledRid ?? null;
      s.keyedWithdrawal = saved?.keyedWithdrawal === true;
      s.cancelledAt = saved?.cancelledAt ?? null;
      s.cancelledByGrace = saved?.cancelledByGrace === true;
      s.finishedAfterCancel = saved?.finishedAfterCancel === true;
      const recovery=/^(?:Recover|Retrieve|Read) ([-\w]{8,128})$/i.exec(text.trim())?.[1];
      // Read-only prompts submit no new work, so a corrupt cancellation
      // record must not block recovering or waiting on the work it may name.
      const readOnly = !!recovery || /^Wait for [-\w]{8,128}$/i.test(text.trim());
      let intent = null;
      try { intent = readJsonPrivate(cancellationFile(s.id)); }
      catch (error) {
        if (!readOnly)
          throw refuse(`The saved cancellation record ${cancellationFile(s.id)} could not be read (${error.message}). No new work was submitted. Rename that file aside to quarantine it (do not delete it: it may be the only record naming the cancelled work) or restore its 0600 mode, then send the message again; the cancelled work may still be running.`,{failure_type:'adapter_error',failure_type_source:'dot_acp_adapter'});
        log(`saved cancellation record ${cancellationFile(s.id)} could not be read (${error.message}); allowing read-only prompt past it, record left in place`);
      }
      if (intent?.not_before && intent.rid === ctl.pending?.rid) {
        const followUp = !isContinuation(text);
        const insideGrace = Date.now() < intent.not_before;
        const kept = intent.bridge
          ? (await askGraceBridge(intent, followUp && insideGrace ? 'keep' : 'state', ctl.abort.signal)).kept
          : followUp && insideGrace;
        if (kept) {
          delete ctl.pending.cancel_requested; publishPending(s, ctl);
          fs.rmSync(cancellationFile(s.id), {force:true});
          intent=null;
        } else if (Date.now() < intent.not_before) {
          await sleep(intent.not_before-Date.now(), ctl.abort.signal);
        }
      }
      if (ctl.pending?.cancel_requested || (ctl.pending && intent?.rid === ctl.pending.rid)) {
        const completed = await withdrawSavedCancellation(s, ctl);
        if (completed?.terminal) {
          const unsent = isContinuation(text) || recovery === completed.rid ? ''
            : '\n\nThis message was not submitted. Resend the full task if you want new work.\n';
          const shown = await say('agent_message_chunk', completed.terminal.text + (completed.notes ?? []).map(n => `\n\nnot sent to the worker: ${n}`).join('') + unsent);
          if (!shown) return { stopReason: 'end_turn', _meta: { dalan: { result_delivery_confirmed: false, work_id: completed.rid } } };
          try { await takeIn(s, completed.rid, ctl.abort.signal, !!completed.decisionAttachment?.handle); }
          catch (error) { log(`result of ${completed.rid} was shown but not taken in: ${error.message}`); }
          return { stopReason: 'end_turn' };
        }
        if ((!ctl.pending && isContinuation(text)) || ctl.pending?.cancel_requested) {
          await say('agent_message_chunk', s.cancelledRid
            ? `Wait for work ${s.cancelledRid} was cancelled.\n`
            : 'Cancellation requested; continue to retry if it is not yet confirmed.\n');
          return await cancelledOutcome();
        }
      }
      if (!ctl.pending && s.cancelledRid && s.cancelledByGrace && recovery !== s.cancelledRid && Date.now()-Date.parse(s.cancelledAt)<60000) {
        s.cancelledByGrace=false;saveSession(s);
        const state = s.finishedAfterCancel
          ? `finished after cancellation was requested. Its result was not delivered to this turn; read it with "Recover ${s.cancelledRid}".`
          : `was cancelled at ${s.cancelledAt} (no follow-up within 2 s).`;
        await say('agent_message_chunk', `Your earlier work ${s.cancelledRid} ${state} This message was not submitted. Resend the full task if you want new work.\n`);
        return {stopReason:'end_turn'};
      }
      if (!ctl.pending && s.cancelledRid && s.keyedWithdrawal &&
          (isContinuation(text)||recovery===s.cancelledRid)) {
        const original=await readRow(s.cancelledRid,ctl.abort.signal);
        if(isKeyedWithdrawal(original,s.cancelledRid))
          throw refuse(withdrawalText(s.cancelledRid),{failure_type:'owner_cancelled',failure_type_source:'bridge_observed_transition'});
        throw refuse('The bridge could not confirm the original withdrawal. No new work was submitted.',{failure_type:'adapter_error'});
      }
      if (!ctl.pending && s.cancelledRid && isContinuation(text)) {
        await say('agent_message_chunk', `Wait for work ${s.cancelledRid} was cancelled.\n`);
        return await cancelledOutcome();
      }
      if (!ctl.pending && s.cancelledRid) {
        s.cancelledRid = null;
        s.keyedWithdrawal = false;
        saveSession(s);
      }
      const replay = completedReplay(s, text, recovery);
      if(recovery&&!replay&&ctl.pending?.rid!==recovery)
        throw refuse('This child cannot recover the named work. No new job was submitted.',{failure_type:'adapter_error'});
      s.loaded = false;
      if (!ctl.pending && replay) {
        if (!replay.terminal) {
          // A job that finished after its withdrawal started keeps its result; build the text only when asked.
          const row = await readRowOrThrow(replay.rid, ctl.abort.signal);
          if (row.status !== 'finished') throw new Refusal('The bridge could not confirm the original result.', 'adapter_error');
          const text = await abortable(resultTextWithAdvice(row, s, !!replay.decisionAttachment?.handle), ctl.abort.signal);
          if (ctl.cancelled) return await cancelledOutcome();
          trackBuild(s, row);
          replay.terminal = { text, report_receipt_id: row.report?.receipt_id ?? null };
          replay.terminal_event_id ??= terminalEventId(row);
          // The result is delivered by Recover now, so a later Continue replays it like any delivered result (R-211).
          delete replay.finished_after_withdrawal;
          replay.later_prompt_request_ids ??= []; replay.later_host_task_ids ??= [];
        }
        if(replay.continuing||replay.decisionAttachment) {
          const original=await readRow(replay.rid,ctl.abort.signal);
          if(!original||original.status!=='finished'||original.report?.receipt_id!==replay.terminal?.report_receipt_id)
            throw new Refusal('The bridge could not confirm the original result receipt.');
          if(replay.decisionAttachment)assertDecisionMembership(replay.decisionAttachment,original);
          else assertNativeBinding(s,replay.continuing,original,replay.follows??null);
        }
        if (ctl.hostTaskId && !replay.later_host_task_ids.includes(ctl.hostTaskId)) replay.later_host_task_ids.push(ctl.hostTaskId);
        if (requestId !== replay.original_prompt_request_id && !replay.later_prompt_request_ids.includes(requestId)) replay.later_prompt_request_ids.push(requestId);
        saveSession(s);
        // Replay what the first delivery sent, notes included.
        const shown = await say('agent_message_chunk', replay.terminal.text + (replay.notes ?? []).map(n => `\n\nnot sent to the worker: ${n}`).join(''));
        if (!shown) return { stopReason: 'end_turn', _meta: { dalan: { result_delivery_confirmed: false, work_id: replay.rid } } };
        // A result kept after a withdrawal, or built by Recover, is consumed only now that its text is shown. Without this read the
        // bridge keeps listing the job as unread. A failed read leaves it listed; the next Recover or Continue repeats it.
        try { await takeIn(s, replay.rid, ctl.abort.signal, !!replay.decisionAttachment?.handle); }
        catch (error) { log(`result of ${replay.rid} was shown but not taken in: ${error.message}`); }
        return { stopReason: 'end_turn' };
      }
      ctl.observations = [];
      await reportPresentPatches(s, (...notice) => { ctl.observations.push(notice); });
      if (ctl.cancelled) {
        if (ctl.withdrawWork) {
          await Promise.race([cancelPending(s, ctl), sleep(CANCEL_CLEANUP_MS)]);
        }
        return await cancelledOutcome();
      }
      let outcome;
      // T3 allows 10 s after session/cancel; if acquire or a notification stalls, answer anyway and let runTurn finish
      // in the background. The background operation preserves work unless a scoped withdrawal was requested.
      const cancelled = new Promise(r => ctl.abort.signal.addEventListener('abort', () => setTimeout(() => r({ cancelled: true }), CANCEL_BUDGET_MS), { once: true }));
      inTurn = true;
      const turn = runTurn(s, ctl, text, say, client);
      turn.catch(() => {});
      try { outcome = await Promise.race([turn, cancelled]); }
      catch (e) {
        await flushPatchObservations(s, ctl, say);
        if (!ctl.cancelled) throw e;
        outcome = { cancelled: true };
      }
      // Bounded: the 5 s fallback plus at most 2 s here stays inside T3's 10 s cancel window.
      if (outcome.cancelled) return await cancelledOutcome();
      const notes = ctl.pending.notes.map(n => `\n\nnot sent to the worker: ${n}`).join('');
      // Record completion before sending: a crash between the two then replays the saved result once on
      // CONTINUE_PROMPT, instead of finding the terminal still pending and sending it a second time.
      s.completed.push(ctl.pending);
      ctl.pending = null;
      publishPending(s, ctl);
      await say('agent_message_chunk', outcome.text + notes);
      return { stopReason: 'end_turn' };
    } catch (e) {
      // Under a cancel every error class ends in the same interrupted notice (R-209).
      if (ctl.cancelled) {
        // Log the original error first, so a non-cancel programming error (e.g. in the replay
        // rebuild above) is not masked as a clean cancellation; the outcome is unchanged.
        try { log(`prompt error under cancel (${e?.constructor?.name ?? typeof e}): ${e?.message ?? String(e)}`); } catch {}
        try { return await cancelledOutcome(); } catch { return { stopReason: 'cancelled' }; }
      }
      if (e instanceof acp.RequestError) throw e;
      if (e instanceof Refusal) {
        const data={};
        for(const key of ['failure_type','failure_type_source','verdict','reasons','bytes','requester_advice','request_certainty','code','action']) if(e[key]!==undefined) data[key]=e[key];
        // Only the worker's own refusals say so; adapter, bridge and binding checks before the turn keep their own words (R-217).
        throw refuse(inTurn ? `worker refused: ${e.message}` : e.message,data);
      }
      throw refuse(`worker adapter error: ${e.message}`,{failure_type:transient(e)?'transport_error':'adapter_error',failure_type_source:'dot_acp_adapter'});
    } finally {
      reminder.abort();
      if (currentTurn(s, ctl)) {
        s.ctl = null;
        touchSession(s.id);
      }
      lock?.release();
    }
    });
  })
  // ACP cancel is a local interruption; a prompt in the grace window is steering.
  // Without a follow-up prompt, withdraw the bound work after the grace window.
  .onNotification(acp.methods.agent.session.cancel, ({ params }) => {
    const s = sessions.get(params.sessionId);
    const ctl = s?.ctl;
    if (!s) return;
    if (ctl?.cancelled) return;
    const explicitControl = params._meta?.dalanControl !== undefined;
    const withdrawalRid = explicitControl ? explicitWithdrawalRid(params._meta)
      : ctl?.pending?.rid ?? s.pending?.rid ?? readSession(s.id)?.pending?.rid;
    const observed=ctl?.pending??s.pending??readSession(s.id)?.pending;
    const waitOnly=!!observed?.decisionAttachment?.handle;
    const grace = !waitOnly&&!explicitControl&&withdrawalRid
      ? armWithdrawalGrace(s, withdrawalRid, ctl).catch(error => log(`grace withdrawal failed for ${withdrawalRid}: ${error.message}`)) : null;
    if (!ctl) { if (!waitOnly&&explicitControl&&withdrawalRid) void cancelYieldedSession(s, withdrawalRid); return; }
    ctl.cancelled = true;
    ctl.withdrawWork = !waitOnly&&explicitControl && !!withdrawalRid && withdrawalRid === ctl.pending?.rid;
    if(!waitOnly&&!explicitControl) ctl.workerState='withdrawal_pending_grace';
    ctl.cancelDone = ctl.withdrawWork ? cancelPending(s, ctl) : grace ?? Promise.resolve();
    ctl.abort.abort();
  });

function askGraceBridge(intent, action, signal) {
  return adminRequest(P.socket,'/cancel-grace',{method:'POST',token:tokenFor(intent.rid),timeoutMs:1500,signal,
    payload:{id:intent.rid,intent:intent.bridge,action,...(intent.before_admission?{before_admission:true}:{})}});
}

async function armWithdrawalGrace(s, rid, ctl) {
  if (ctl) ctl.graceUnconfirmed=true;
  const file = cancellationFile(s.id);
  const newIntent=()=>({rid,requested_at:Date.now(),not_before:Date.now()+CANCEL_GRACE_MS,bridge:randomUUID(),
    before_admission:(ctl?.pending??s.pending)?.submission_pending===true});
  let intent, recorded=false, persistedNotBefore=0;
  // Tag intent-write failures so the catch can tell them from bridge errors, and remember
  // the not_before that is actually on disk: a retry reads the file, not this variable.
  const persist=()=>{ try { writeJsonPrivate(file,intent); } catch (e) { e.fromIntentWrite=true; throw e; }
    recorded=true; persistedNotBefore=intent.not_before; };
  try {
    const saved = readJsonPrivate(file);
    // A matching saved intent is already on disk, so a failed rewrite of it still leaves a retryable
    // record (R-207) -- but only while its grace is still running. Reviving a saved intent whose
    // not_before has passed would let the retry withdraw immediately, with no fresh grace window
    // for this cancellation, so a stale saved intent is replaced with a fresh one; if persisting
    // that fails, nothing durable names this job and the failure is surfaced below.
    intent = saved?.rid===rid && saved.not_before>Date.now() ? saved :newIntent();
    recorded = intent===saved;
    if (recorded) persistedNotBefore=intent.not_before;
    persist();
    if (intent.bridge) {
      let reply = await askGraceBridge(intent,'arm');
      if(reply.kept) {
        // A new cancellation of this session must not inherit an earlier keep decision.
        intent=newIntent(); persist();
        reply=await askGraceBridge(intent,'arm');
      }
      intent.not_before=reply.not_before;
      persist();
    }
    if (ctl) {
      ctl.graceUnconfirmed=false;
      ctl.workerState=intent.bridge ? 'withdrawal_scheduled' : 'withdrawal_pending_grace';
    }
  } catch (error) {
    // A mode/permission write failure will break every later intent update (the bridge
    // not_before, bridge removal) just as silently, and an unpersisted not_before extension
    // over an on-disk time that has already passed would let the retry act before the grace
    // ends. Neither may fall through to retryWithdrawal as if the intent were safely
    // recorded: surface the failure in the withdrawal notice instead (R-103, R-206, R-207).
    const writeBlocked = error.fromIntentWrite && ['EACCES','EPERM','EROFS'].includes(error.code);
    const retryWouldActEarly = persistedNotBefore && persistedNotBefore<=Date.now() && intent?.not_before>Date.now();
    if (!recorded || writeBlocked || retryWouldActEarly) {
      // The cancellation record could not be read or first written, so nothing durable names this job and no retry is
      // scheduled. The prompt handler must not claim a background retry is running (R-103, R-206, R-207).
      log(`grace withdrawal was not recorded for ${rid}: ${error.message}`);
      if (ctl) { ctl.graceUnconfirmed=false; ctl.graceNotRecorded={file,reason:error.message}; }
      return;
    }
    try {
      if (error.http_status===404 || error.message==='unknown route') {
        // Compatibility with a serving bridge from before durable withdrawal.
        delete intent.bridge;
        // Even if the rewrite fails, retries must not keep asking a bridge that has no such route (R-214). The marker is
        // per job and lives in the session record, apart from the intent file, so it survives a failed rewrite and a restart.
        s.graceWithoutBridge = [...new Set([...(s.graceWithoutBridge ?? []), rid])].slice(-16);
        try { saveSession(s); } catch (saveError) { log(`grace fallback marker for ${rid} was not saved: ${saveError.message}`); }
        persist();
        if (ctl) ctl.graceUnconfirmed=false;
      } else {
        log(`grace withdrawal was not confirmed for ${rid}: ${error.message}`);
      }
    } catch (writeError) {
      log(`grace withdrawal was not recorded for ${rid}: ${writeError.message}`);
      // Same rule as above for the compatibility rewrite: a mode/permission failure, or a
      // stale on-disk not_before under an unpersisted extension, is surfaced, not retried silently.
      if (['EACCES','EPERM','EROFS'].includes(writeError.code)
          || (persistedNotBefore && persistedNotBefore<=Date.now() && intent?.not_before>Date.now())) {
        if (ctl) { ctl.graceUnconfirmed=false; ctl.graceNotRecorded={file,reason:writeError.message}; }
        return;
      }
    }
  }
  retryWithdrawal(s,rid);
}

function explicitWithdrawalRid(meta) {
  const control = meta?.dalanControl;
  if (control?.intent !== 'withdraw_work' || typeof control.scope !== 'string') return null;
  const match = /^job:([A-Za-z0-9][A-Za-z0-9._-]{0,127})$/.exec(control.scope);
  return match?.[1] ?? null;
}

function completedReplay(s, text, recovery) {
  const last = s.completed.at(-1);
  const exact=recovery??text.trim();
  const explicitFollow=/^Follow-up(?:\s|$)/i.test(parsePrompt(text,{worker:WORKER}).brief.trim());
  if(explicitFollow)return null;
  return s.completed.findLast(item=>item.work_id===exact) ??
    (isContinuation(text) && (s.loaded || last?.preserved_on_cancel) && !last?.finished_after_withdrawal ? last : null);
}
const cancellationRetries = new Map();
// A transient failure to read the saved state backs off and tries again; only a settled state ends the retries (R-210).
const MAX_WITHDRAWAL_STATE_FAILURES = 8;
// Waiting (grace not yet elapsed, or a turn still running) backs off on its own counter: a reschedule neither resets the
// delay to 500 ms nor spends the bounded error budget above, so a long turn is polled at most every 8 s (lb91-018).
function retryWithdrawal(s, rid, failures = 0, waits = 0) {
  // Key by session and rid: a pending retry for an earlier rid must not suppress
  // (and thereby lose) the retry for a later rid in the same session.
  const key=JSON.stringify([s.id,rid]);
  if (cancellationRetries.has(key)) return;
  const timer=setTimeout(async () => {
    cancellationRetries.delete(key);
    try {
      const pending=readSession(s.id)?.pending;
      const intent=readJsonPrivate(cancellationFile(s.id));
      if(pending?.rid !== rid || (!pending.cancel_requested && intent?.rid !== rid)) return;
      if(intent?.not_before && Date.now()<intent.not_before) {retryWithdrawal(s,rid,failures,waits+1);return;}
      if(s.ctl) { retryWithdrawal(s,rid,failures,waits+1); return; }
      await cancelYieldedSession(s,rid);
      const remaining=readSession(s.id)?.pending;
      if(remaining?.rid===rid && (remaining.cancel_requested || readJsonPrivate(cancellationFile(s.id))?.rid===rid)) {
        // cancelYieldedSession/cancelPending swallow their own errors, so a still-pending
        // cancel_requested state is the failure signal here: count it toward the same
        // bounded backoff as a thrown state-read failure instead of resetting to 500ms (R-210/R-214).
        if (failures + 1 >= MAX_WITHDRAWAL_STATE_FAILURES) {
          log(`background withdrawal of ${rid} stopped after ${failures + 1} failures: cancellation still pending`);
          return;
        }
        retryWithdrawal(s,rid,failures+1);
      }
    } catch (error) {
      if (failures + 1 >= MAX_WITHDRAWAL_STATE_FAILURES) {
        // Still unreadable after the bounded retries: the next prompt in this session reports it.
        log(`background withdrawal of ${rid} stopped after ${failures + 1} failures: ${error.message}`);
        return;
      }
      log(`background withdrawal of ${rid} will retry after: ${error.message}`);
      retryWithdrawal(s, rid, failures + 1, waits);
    }
  }, Math.min(500 * 2 ** Math.max(failures, waits), 8000));
  timer.unref(); cancellationRetries.set(key,timer);
}
async function cancelYieldedSession(s, rid) {
  const ctl = s.ctl = { cancelled: true, pending: null, generation: s.generation = (s.generation ?? 0) + 1 };
  // Keep the intent bound to the job the user cancelled, not whichever job next owns this session.
  let lock;
  try {
    const original=readSession(s.id)?.pending;
    if (!rid||original?.rid!==rid||original.decisionAttachment?.handle) return;
    const intent=readJsonPrivate(cancellationFile(s.id));
    writeJsonPrivate(cancellationFile(s.id), { ...(intent?.rid===rid?intent:{}), rid });
    lock = await lockSession(s.id, CANCEL_BUDGET_MS);
    const saved = readSession(s.id);
    if (saved?.pending?.rid !== rid) {
      if (readJsonPrivate(cancellationFile(s.id))?.rid === rid) fs.rmSync(cancellationFile(s.id), { force: true });
      log('Stop target changed before lock acquisition; later work was not cancelled.');
      return;
    }
    if(saved.pending.decisionAttachment?.handle) return;
    ctl.pending = s.pending = saved.pending;
    s.completed = saved.completed ?? [];
    s.continuing = saved.continuing ?? null;
    s.builds = saved.builds ?? [];
    await withdrawSavedCancellation(s, ctl);
  } catch (error) {
    log(`ERROR: could not withdraw paused work; will retry before continuing: ${error.message}`);
  } finally {
    if (currentTurn(s, ctl)) s.ctl = null;
    lock?.release();
  }
}

async function withdrawSavedCancellation(s, ctl) {
  if(ctl.pending.decisionAttachment?.handle) return;
  ctl.pending.cancel_requested = true;
  publishPending(s, ctl);
  const rid = ctl.pending.rid;
  const completed = await cancelPending(s, ctl);
  if (!ctl.pending && (s.cancelledRid === rid || completed?.rid === rid) && readJsonPrivate(cancellationFile(s.id))?.rid === rid) {
    fs.rmSync(cancellationFile(s.id), { force: true });
  }
  return completed;
}

async function cancelPending(s, ctl) {
  const pending = ctl.pending;
  if (!pending||pending.decisionAttachment?.handle) return;
  try {
    if (currentTurn(s, ctl)) {
      pending.cancel_requested = true;
      publishPending(s, ctl);
      const intent=readJsonPrivate(cancellationFile(s.id));
      writeJsonPrivate(cancellationFile(s.id), { ...(intent?.rid===pending.rid?intent:{}), rid: pending.rid });
    }
    const clearIntent = () => {
      const intent=readJsonPrivate(cancellationFile(s.id));
      if (currentTurn(s, ctl) && intent?.rid === pending.rid) {
        if(intent.not_before && s.cancelledRid===pending.rid) {
          s.cancelledAt=new Date().toISOString();s.cancelledByGrace=true;
          s.finishedAfterCancel=ctl.workerState==='finished_after_withdrawal_request';saveSession(s);
        }
        fs.rmSync(cancellationFile(s.id), { force: true });
      }
    };
    ctl.cancelledWorkId = pending.rid;
    let row = await readRowOrThrow(pending.rid);
    if(isKeyedWithdrawal(row,pending.rid)) {
      ctl.workerState='withdrawn';
      clearIntent();
      rememberKeyedWithdrawal(s,ctl,pending.rid);
      return;
    }
    const grace = readJsonPrivate(cancellationFile(s.id));
    if (grace?.bridge && !ctl.withdrawWork && !(s.graceWithoutBridge ?? []).includes(pending.rid)) {
      const decision=await askGraceBridge(grace,'settle');
      if(decision.kept) {
        delete pending.cancel_requested;
        publishPending(s,ctl);
        clearIntent();
        return;
      }
      if(decision.status==='queued'||decision.status==='claimed') {
        if(!decision.pending) await askGraceBridge(grace,'arm');
        return;
      }
      if(decision.status!==row.status) row=await readRowOrThrow(pending.rid);
    }
    // The result stays on the bridge. Keep it for an explicit Recover; Continue still reports the cancellation.
    const keepFinished = () => {
      ctl.workerState = 'finished_after_withdrawal_request';
      s.completed ??= [];
      if (!s.completed.some(item => item.rid === pending.rid)) s.completed.push({...pending, work_id:pending.work_id ?? pending.rid,
        preserved_on_cancel:true, finished_after_withdrawal:true, terminal:null});
      s.cancelledRid = pending.rid; ctl.pending = null; publishPending(s, ctl); clearIntent();
    };
    const requestedAt = grace?.requested_at ?? (grace?.not_before-CANCEL_GRACE_MS);
    const finishedDuringGrace = Date.parse(row.report?.created_at)>=requestedAt;
    if (row.status === 'finished' && (pending.withdrawal_started || finishedDuringGrace)) { keepFinished(); return; }
    // A worker may have already finished. Cancel the wait, not its result.
    if (row.status === 'finished') {
      const text = pending.terminal?.text ?? await resultTextWithAdvice(row, s, !!pending.decisionAttachment?.handle);
      if (ctl.pending !== pending) return;
      trackBuild(s, row);
      const completed = {...pending,work_id:pending.work_id ?? pending.rid,preserved_on_cancel:true,
        terminal_event_id:terminalEventId(row),
        terminal:{text,report_receipt_id:row.report?.receipt_id ?? null}};
      s.completed ??= [];
      if (!s.completed.some(item => item.rid === completed.rid)) s.completed.push(completed);
      s.cancelledRid = null; ctl.pending = null; publishPending(s, ctl);
      clearIntent();
      return completed;
    }
    // The bridge expired it unclaimed: nobody cancelled the work, so the next prompt resubmits it.
    if (pending.cancel_requested && row.status === 'cancelled') {
      s.cancelledRid = pending.rid; ctl.pending = null; publishPending(s, ctl);
      clearIntent();
      return;
    }
    pending.withdrawal_started = true; publishPending(s, ctl);
    let r;
    const deadline = Date.now() + CANCEL_BUDGET_MS;
    for (let attempt = 0; attempt < 3; attempt++) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      try {
        r = await call('/cancel', pending.rid, { method: 'POST', timeoutMs: remaining, payload: {
          id: pending.rid, command_key: `acp-cancel:${pending.rid}:${row.protocol_revision ?? 'legacy'}`,
          ...(Number.isSafeInteger(row.protocol_revision) ? {expected_revision:row.protocol_revision} : {}) } });
        break;
      } catch (error) {
        if (!/revision_conflict/.test(error.message) || attempt === 2) throw error;
        row = await readRowOrThrow(pending.rid);
        if (row.status === 'finished') { keepFinished(); return; }
      }
    }
    ctl.computeStopped = r?.compute_stopped === true ? true : r?.compute_stopped === false ? false : null;
    ctl.workerState = !r ? 'still_running' : (r.scope?.not_controlled === 'nothing was running, so there was no worker compute to stop' || !r.scope && row.status === 'queued') ? 'withdrawn' : r.compute_stopped === true ? 'withdrawn' : 'stop_requested';
    if (r?.status === 'cancelled' && ctl.pending === pending) {
      s.cancelledRid = pending.rid;
      ctl.pending = null;
      publishPending(s, ctl);
      clearIntent();
    }
  } catch (e) { ctl.workerState = 'still_running'; log(`cancel failed for ${pending.rid}: ${e.message}`); }
  if (ctl.pending === pending && pending.cancel_requested) retryWithdrawal(s, pending.rid);
}

// T3 closing our stdin means it is done with this session. Exit without cancelling anything: queued rows expire by
// valid_until, claimed rows finish and stay retrievable.
process.stdin.on('end', () => process.exit(0));
process.stdin.on('close', () => process.exit(0));
agent.connect(acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
const buildExecutionSetting = process.env.DALAN_ACP_BUILD_EXECUTION || process.env.DOT_ACP_BUILD_EXECUTION || '';
// The adapter can request host execution without knowing whether the bridge can run this build's checks.
if (buildExecutionSetting === 'host') {
  log('builds: host mode is configured; bridge check availability is determined per build. A build can still be refused or left unchecked.');
} else {
  log(`builds: DALAN_ACP_BUILD_EXECUTION is ${buildExecutionSetting ? `${JSON.stringify(buildExecutionSetting.slice(0, 20))}, not host` : 'unset'}, so delegated builds may run without the bridge's checks; set it to host where the bridge runs host checks (docs/t3-integration.md)`);
}
log('ready');
