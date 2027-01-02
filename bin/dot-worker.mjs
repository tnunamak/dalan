#!/usr/bin/env node
import { safeGithubFailure } from '../src/github-fetch-failure.mjs';
import { notStoredAdvice } from '../src/requester-advice.mjs';
import {applySubmitAttemptFlags} from '../src/assignment-attempt-controls.mjs';
import {assertBridgeDatabaseOpen,openBridgeDatabaseIfPresent,provisionEmptyBridgeDatabase} from '../src/restore-start-fence.mjs';
import {parsedCommandOptions,SUBMIT_OPTIONS,unknownOptionMessage} from '../src/cli-options.mjs';
import {submitIntent,senderIsDone,alreadySentNote} from '../src/submit-intent.mjs';
import { ownerQuestionCommands, ownerQuestionReadback } from '../src/answer-owner-receipt.mjs';
import {INVALID_SUBMIT_CONTROLS,validateSubmitCliEarly,validateSubmitControls} from '../src/submit-controls.mjs';
import {cancelJsonRequested,localCancelArguments} from '../src/protocol-owner-mutations.mjs';
import {SUCCESSOR_CAPACITY_FULL,safeSuccessorCapacityRefusal} from '../src/w4-successor-capacity.mjs';
import { ownerAccessConcealed, ownerActionProblem } from '../src/owner-http-problems.mjs';
import { heldPlaceNext, heldPlaceText } from '../src/secret-place.mjs';
import { safeHeldPlace, safeRequesterAdvice, adminRequestContext, requesterTransportFields, refusalText as adviceRefusal } from '../src/requester-advice.mjs';
import { requesterWaitExitCodes } from '../src/requester-wait-budget.mjs';
import { WAIT_BATCH_MAX, summarizeWaitResults } from '../src/wait-batch-summary.mjs';
import { defaultPath,hasInstallation,workspaceRoot,rootWarnings,ownerReceiptFile,workerRepoDenialFile } from '../src/paths.mjs';
import { callerHome, readDefaultHome } from '../src/default-home.mjs';
import { producerReceipts } from '../src/receipt-index.mjs';
import { fixtureOAuthHttpAllowed, readEnv } from '../src/env.mjs';
import { parseResumeAddress } from '../src/destinations/index.mjs';
import { metricsClientTimeoutMs } from '../src/metrics-deadline.mjs';
import http from 'node:http';
import net from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { prepareNodeModules } from '../src/prepared-node-modules.mjs';
import { prepareGoModules, pruneGoStore } from '../src/prepared-go-modules.mjs';
import { prunePreparedEnvStore } from '../src/prepared-env.mjs';
import { preparePnpm } from '../src/prepared-pnpm.mjs';
import { pruneNodeStore } from '../src/prepared-store-prune.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, randomUUID, createHash, createHmac } from 'node:crypto';
import { readServiceReadiness } from '../src/service-readiness.mjs';
import { buildDoctorLayers, formatDoctorLayers, formatDoctorSummary } from '../src/doctor-layers.mjs';
import { workspaceDiskFloor } from '../src/disk-floor.mjs';
import { explainStatus } from '../src/status-evidence.mjs';
import { currentSession, defaultReturnBinding, wakeRouteDecision, RETURN_BINDING_OPTED_OUT, RETURN_BINDING_WAITING } from '../src/wake.mjs';
import { newSessionNotice } from '../src/work-recovery.mjs';
import { readTrustForHome } from '../src/service-trust.mjs';
import { bridgeKnowsName } from '../src/trial-agent.mjs';
import { age, formatStatusScreen, formatStatusSummary, ownerAttentionLine, statusVerdict, T3_STOP_FENCE_LINE } from '../src/status-summary.mjs';
import { explainMetrics } from '../src/lifecycle.mjs';
import { normalizeMeta, metaFields, deriveObjectives } from '../src/objectives.mjs';
import { legacyFixLedgerPath } from '../src/legacy-names.mjs';
import { formatUnread, isRepository, repositoryOf, takeDailyTurn, turnTaken, unreadLine } from '../src/unread-in-repository.mjs';
import { isAgentMessageId } from '../src/agent-messages.mjs';
import { RUN_MARKER } from '../src/worker-command.mjs';
import { buildInbox, formatInbox, withAgentWords, readAgentMessagePages, parseWhen, decideWords, decideWordList, readInboxPages, sessionNoticeStates, claimNotices, unannouncedNoticeIds, formatNotice, noticeWindowMs, INBOX_READ_HARD_CAP_MS, noticeReadDeadline, inboxNoticeOutcome, noticeAfterRead, scanSessionInboxNotice } from '../src/inbox.mjs';
import { decideDrained, drainedExitCodes, terminal } from '../src/drained.mjs';
import { takeSlot, releaseSlot } from '../src/drained-slot.mjs';
import { liveWaiter } from '../src/drained-owner.mjs';
import { parseToolGrantFlags } from '../src/tool-grant-cli.mjs';
import { resolveHelp } from '../src/cli-help.mjs';
import { recentJobCliOptions, recentReceiptProofs, recentJobTargetText } from '../src/recent-requester-jobs.mjs';
import { localAttachmentCommand } from '../src/local-attachment-cli.mjs';
import { applyLocalAttachmentResult } from '../src/local-attachment-result-apply.mjs';
import { readLines } from '../src/request-log.mjs';
import { lintChecksFile, formatChecksReport } from '../src/check-lint.mjs';
import { parseExecution, parseRequiredCapabilities, hostReadiness, hostBackend, NONE_FOR_A_CHANGE } from '../src/execution.mjs';
import { sandboxRefusal } from '../src/host-sandbox-probe.mjs';
import { RESOURCE_LIMITS_UNAVAILABLE } from '../src/host-execution-policy.mjs';
import { summarizeRejections, formatRejections } from '../src/rejections.mjs';
import { VERDICT_EXIT, formatVerdict } from '../src/work-order.mjs';
import { connectCommand, dalanCommand, ownCommands } from '../src/connect-cli.mjs';
import { workerAllowNotice } from '../src/client-approval.mjs';
import { repositoryOfCorrected, sameRepository } from '../src/correction-repository.mjs';
import { renderScopeConfirmation, scopeConfirmationProof } from '../src/scope-confirmation.mjs';
import { requireHuman } from '../src/human-confirmation.mjs';
import { runAuthCheck } from '../src/auth-check.mjs';
import { initAsFiles, rotateKeys, writeAtomic } from '../src/as-files.mjs';
import { docsUrl } from '../src/docs-url.mjs';
import { configuredStandingWorkerPrompt, isTrialHome, ownStartLine, pickupLines, pickupPrompt, silentWakesLine, startLine, stoppedLine, workerPrompt } from '../src/worker-prompt.mjs';
import { stoppedTrialFix } from '../src/try-command.mjs';
import { formatGetSummary, formatGetEndNote, formatWaitLine, afterJobFields, afterJobNote } from '../src/get-summary.mjs';
import { matchingFinishedReply } from '../src/after-job-cost.mjs';
import { ownerForgeWorkflow } from '../src/forge-owner-workflow.mjs';
import { FORGE_FOLLOW_MAX_MS } from '../src/forge-follow.mjs';
import {forgeObservationHttpErrorFields, readForgeChecksBounded, readJobVerificationWithRecovery, resolveOwnerJobVerification, verificationEvidence, forgeObservationRouteMissing} from '../src/forge-verification.mjs';
import {readW2InboxViaOwner,readW2ReportViaOwner,readW2AdmissionViaOwner,formatW2Inbox,formatW2Admission} from '../src/w2-owner-inbox.mjs';
import {adminRequest,waitThroughRestart} from '../src/admin-http-client.mjs'; import {sendAfterClockStop} from '../src/w4-clock.mjs';
import {entryRouteHeader} from '../src/requester-route.mjs';
import {w2ReturnStatement} from '../src/w2-return-journal.mjs';
import {parseW2SubmitConsent,reconcileW2SubmitConsent,w2SubmitEnvelope,assertW2SubmitReceipt,assertW2OrdinarySubmission} from '../src/w2-submit-consent.mjs';
import { parseDelivery, routeQualification } from '../src/destinations/index.mjs';
import { cliCommand, serviceInstallCommand } from '../src/cli-name.mjs'; import { isDiskFull,plainDiskFull } from '../src/disk-full.mjs';
import { publicationLedgerOver } from '../src/publication-operations-client.mjs';
import { PUBLICATION_RESOLUTIONS, publicationRequestOf } from '../src/publication-operations.mjs';
import {REFUSED_BEFORE_WRITE, STOP_SIGNALS, appliedBefore, applyConflict, applyPatch, holdStops, listPatchFiles, materialize, newOperationNote, publicationReasonHelp, readMaterializeGrant, patchMatchesWorktree, worktreeRoot, resolveUploadedApplyPatch} from '../src/patch-apply.mjs';
import {applyPlace} from '../src/apply-place.mjs';
import {assertPatchToApply, patchEvidenceHttpFields} from '../src/patch-evidence-binding.mjs';
import { terminalSafe, jsonTerminalSafe } from '../src/terminal-safe.mjs'; import { holdsWorkerWords, REPORT_NOTICE_LINE } from '../src/owner-report-return.mjs'; import { warnLater } from '../src/runs-later.mjs';
import { hasInstalledDatabase, legacyMarkerPath, loadOwnerWorkers, parseWorkers, submitTarget, submitFreshExplicitTarget, earlierWorkerRefusal, updateWorkerRepoPolicy, addWorker, removeWorker, writeGenericProfile, writeLegacyMarker, readWorkerRepoHistory, seedWorkerRepos, inspectGrantAudit, ensureWorkerRelationship, AUDIT_INTEGRITY_HINT, LEGACY_PROFILE, lenderRecord, forgetLenderName, lenderNames, ownWorkers } from '../src/workers.mjs';
import { forgetWakeAddress, keepWakeAddress } from '../src/signal.mjs';
import { adminSocketPathError, adminSocketPath } from '../src/admin-socket.mjs';
import { safeDownload, sendThroughDownload } from '../src/first-download.mjs';
import { answerThroughJournal, MAX_ANSWER_BYTES } from '../src/answer-journal.mjs';
import { submissionLimits } from '../src/submission-policy.mjs';
import { admissionAction, consumerCandidates, sentBy, sentByHeader, readerNames, resultReaderQuery, sessionNoticeConsumer, isConsumerName, UNNAMED_LEGACY } from '../src/consumer.mjs';
import { currentThread, returnThread } from '../src/requester-thread.mjs';
import { SESSION_ID, readJsonPrivate, sessionPath } from '../integrations/t3/acp-kit/src/session-store.mjs';
import { completeRequest, pinRepositoryInputs, repositoryAlias, repositoryInput } from '../src/requester-defaults.mjs';
import { plainBranchName } from '../src/publication-binding.mjs';
// An answer reply that takes longer than this counts as lost; the journaled envelope is sent again.
const ANSWER_TIMEOUT_MS=30000;

// Every line this command writes to stderr can quote a worker's report, error or path. JSON lines stay JSON; the rest is made inert.
const writeStderr=console.error.bind(console);
const jsonLine=text=>{ if(!text.startsWith('{')) return false; try { JSON.parse(text); return true; } catch { return false; } };
console.error=(...parts)=>writeStderr(...parts.map(part=>typeof part==='string'?(jsonLine(part)?jsonTerminalSafe(part):terminalSafe(part)):part));

let endNote=null, workerWords=false, afterOutput=null;
const args = process.argv.slice(2), command = args.shift();
const parsedArgs=parsedCommandOptions(command,args), json=parsedArgs?parsedArgs.has('--json'):command==='cancel'?cancelJsonRequested(args):args.includes('--json');
const submitOptions=command==='submit'?parsedArgs:null;
const supportMode=command==='status'&&args.includes('--support');
const home=os.homedir(), root=defaultPath(home,'.local/share/dot-bridge'), socket=adminSocketPath(root), receipts=path.join(root,'receipts');
const noticeDir=path.join(root,'inbox-noticed');

// Closed, copy-safe owner diagnostics. Read only data properties of the current
// status reply; never serialize part of that reply or run any other observation.
const supportField = (row, key) => {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(row, key);
  return descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
};
const UNKNOWN = 'unknown';
const supportEnum = (value, allowed) => allowed.includes(value) ? value : UNKNOWN;
const supportCount = value => Number.isSafeInteger(value) && value >= 0 && value <= 10_000 ? value : null;
// Release versions are bare public major.minor.patch numbers, not arbitrary SemVer labels or build metadata.
const supportVersion = value => typeof value === 'string' &&
  /^(?:0|[1-9][0-9]{0,3})\.(?:0|[1-9][0-9]{0,3})\.(?:0|[1-9][0-9]{0,3})/.exec(value)?.[0] === value ? value : UNKNOWN;
const supportAge = (value, now) => {
  if (typeof value !== 'string' || value.length !== 24 || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) ||
      !Number.isSafeInteger(now)) return UNKNOWN;
  const at = Date.parse(value);
  if (!Number.isFinite(at) || at > now || new Date(at).toISOString() !== value) return UNKNOWN;
  const age = now - at;
  if (age < 5 * 60_000) return 'under_5m';
  if (age < 60 * 60_000) return '5m_to_1h';
  if (age < 24 * 60 * 60_000) return '1h_to_24h';
  return '24h_or_more';
};

/** Use the single owner /status observation. No paths, credentials, job results, or identifiers. */
function supportStatus(status, { unavailable = false, now = Date.now() } = {}) {
  const get = (row, key) => supportField(row, key);
  const dispatch = get(status, 'dispatch');
  const subscriptions = get(status, 'subscription');
  const attention = get(status, 'owner_attention');
  const priorities = get(status, 'priority_counts');
  const normalQueued = supportCount(get(get(priorities, 'normal'), 'queued'));
  const backgroundQueued = supportCount(get(get(priorities, 'background'), 'queued'));
  const paused = get(status, 'paused');
  // Compatibility scope "none" rules out the legacy profile. The other scope
  // can belong to either mode. The public route kind is not in this response.
  const profile = get(dispatch, 'scope') === 'none' || get(status, 'default_worker') === null ? 'named_worker' : UNKNOWN;
  const route = supportEnum(get(status, 'owner_alert_channel'), ['none','t3']);
  return {
    schema_version: 1,
    read_state: unavailable ? 'unavailable' : status && typeof status === 'object' && !Array.isArray(status) ? 'available' : UNKNOWN,
    server_version: supportVersion(get(status, 'version')),
    profile_kind: profile,
    route: { status_transport: 'local_admin_socket', owner_alert: route, public_kind: UNKNOWN },
    capacity: {
      queued_global: get(status, 'priority_counts_scope') === 'global' && normalQueued !== null && backgroundQueued !== null
        ? supportCount(normalQueued + backgroundQueued) : null,
      claimed_default_scope: supportCount(get(status, 'claimed_outer_count')),
      free_lanes_default_scope: supportCount(get(dispatch, 'free_lanes')),
      max_claims_per_lane: supportCount(get(status, 'max_claimed_outer_assignments')),
    },
    timing: {
      last_verified_pickup: supportAge(get(status, 'last_claim_at'), now),
      // /status reports open start clocks, not the latest verified work start.
      last_verified_start: UNKNOWN,
    },
    health: {
      bridge: paused === true ? 'paused' : paused === false ? 'running' : UNKNOWN,
      dispatch: supportEnum(get(dispatch, 'state'), ['dispatch_gap','supply_gap','full','paused']),
      subscription: supportEnum(get(subscriptions, 'state'), ['active','absent','expired','revoked','rotation_blocked','callback_blocked']),
      owner_attention: supportEnum(get(attention, 'state'), ['ready','accepted','written','unresolved']),
    },
  };
}

// Add or remove a worker name in workers.json. A running service reads the names once at start, so the reply names the one
// restart command that makes it take effect; `remove` also revokes the worker's connect client when the service answers.
async function workerAddRemove({action,name,file,root,authDir,request,operator}) {
  const dbFile=path.join(root,'bridge.db');
  let revoked=false,fenced=[],held=[],fenceStatus='unconfirmed';
  if(action==='add') {
    const db=openBridgeDatabaseIfPresent(dbFile);
    try {
      // The name is the owner's from here, also if a click once made it.
      if(!addWorker(file,name,{},names=>{ const lent=lenderNames(authDir); keepWakeAddress(authDir,names.filter(other=>!lent?.has(other))); forgetLenderName(authDir,name); forgetWakeAddress(authDir,name); })) throw new Error(`worker "${name}" already exists; list workers with dalan worker list`);
      if(db) {
        db.exec('PRAGMA busy_timeout=5000');
        if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='relationships'").get()) ensureWorkerRelationship(db,name);
      }
    } finally { db?.close(); }
  } else {
    // Removing a worker never waits for its claimed jobs: revoking authority does not depend on settling the work (v3 W6.1).
    // A lender's worker never owned the old shared wake address: it stays with the owner's own worker.
    removeWorker(file,name,authDir,own=>keepWakeAddress(authDir,own));
    forgetWakeAddress(authDir,name,{removed:true});
    // Queued jobs for the removed worker settle worker_authority_revoked and its claimed jobs are fenced with the same reason;
    // no running service means the next start does both. A fence is not proof the worker stopped.
    try {
      const receipt=await request('/worker/removed','POST',{worker:name},{'x-operator-key':operator()});
      if(receipt?.worker===name&&receipt.fence_status==='recorded'&&Array.isArray(receipt.fenced)&&Array.isArray(receipt.held)) {
        ({fenced,held}=receipt);
        fenceStatus='recorded';
      }
    } catch { /* No authenticated receipt: removal of the roster entry does not prove durable fences. */ }
    // The service still knows the name until it restarts, so it can revoke; no service or no connection is not an error.
    try { await request('/connect/revoke','POST',{worker:name},{'x-operator-key':operator()}); revoked=true; } catch { /* no running service, or no active connection */ }
  }
  const {serviceRestartCommand}=await import('../src/service.mjs');
  const restart=serviceRestartCommand(home);
  const next=restart?`Restart the service so it takes effect: ${restart}`:`Restart your Dalan service so it takes effect (no installed service was found for ${home}).`;
  const fence=action==='remove'&&(fenced.length||held.length)?`${fenced.length?`\nFenced ${fenced.length} claimed job${fenced.length===1?'':'s'} (${fenced.join(', ')}): the worker can no longer report on ${fenced.length===1?'it':'them'}. Withdrawing the worker's authority is not proof that its work stopped.`:''}${held.length?`\n${held.length} job${held.length===1?'':'s'} could not be settled yet and stay${held.length===1?'s':''} as ${held.length===1?'it was':'they were'} (${held.map(h=>h.request_id).join(', ')}); a service restart retries ${held.length===1?'it':'them'}.`:''}`:'';
  const unconfirmed=action==='remove'&&fenceStatus==='unconfirmed'?'\nDurable job fencing was not confirmed. Keep this worker out of the roster until the service has reconciled its old grants. This does not prove any run stopped.':'';
  const text=`${action==='add'?`added worker ${name} (no repositories granted; use dalan worker allow ${name} OWNER/REPO)`:`removed worker ${name}${revoked?' and revoked its connection':''}`}${fence}${unconfirmed}\n${next}${action==='add'?`\nThen: dalan connect --worker ${name}\nTo let it change code with an installed service, turn on repository tools: dalan service workspace on`:''}`;
  return {worker:name,action,...(action==='remove'?{connection_revoked:revoked,fence_status:fenceStatus,fenced_jobs:fenced,held_jobs:held}:{}),restart_command:restart,text:ownCommands(text)};
}

function workerSetup() {
  const configDir=defaultPath(home,'.config/dot-bridge');
  const workersFile=readEnv('DALAN_WORKERS_FILE')||path.join(configDir,'workers.json');
  // Match server startup: a schema-less placeholder is not an existing bridge.
  const configured=!!(fs.statSync(workersFile,{throwIfNoEntry:false})||
    readEnv('DALAN_LEGACY_PROFILE')==='1'||fs.existsSync(legacyMarkerPath(configDir))||
    hasInstalledDatabase(path.join(root,'bridge.db')));
  return {workersFile,configured};
}

function missingProfileWarning(worker,policy) {
  if(policy?.source==='admitted-history')return `worker "${worker}" uses a persisted exact repository list; no identity profile was created`;
  return `worker "${worker}" has no workers.json; repository jobs are denied until an explicit repository allow-list is configured (docs/operations.md#legacy-repository-policy-migration)`;
}
// The bridge's public origin from its authorization server settings, without any path (the MCP path holds a secret).
function bridgeOrigin() {
  try { return new URL(JSON.parse(fs.readFileSync(defaultPath(home,'.config/dot-bridge/as.json'),'utf8')).public_url).origin; } catch { return null; }
}
function option(name) { if(parsedArgs)return parsedArgs.value(name); const i = args.indexOf(name); return i < 0 ? null : args[i + 1]; }
const shellQuote=value=>`'${String(value).replaceAll("'","'\\''")}'`;
// The same for a printed command, where a plain path stays easy to read.
const quotePath=value=>/^[\w@%+=:,./-]+$/.test(value)?value:shellQuote(value);
// first-job.json, a complete valid job, and the full submit walk-through live in the manual setup.
const FIRST_JOB_URL=docsUrl('docs/manual-setup.md','submit-finish-and-read-the-result'), JOB_EXAMPLE_URL=FIRST_JOB_URL;
// The commands that plain output tells the user to run next use the form they ran: `npx @tnunamak/dalan`, `dalan` or node and a path.
// --json output keeps `dalan`, so scripts see the same text as before.
const cli=json?'dalan':cliCommand(process.argv[1]); const ONLINE_FIX='check the internet connection of this computer, then run the same command again'; const SIGN_IN_FIX='run `gh auth login`, or correct the repository name, then run the same command again';
// Every option a command reads. An option it does not know is refused, so a typo is not ignored in silence.
// One line naming where a job's patch would be published (M-509): the branch selected at submit, or none. A branch or draft job with
// none was admitted on the owner's enrolled pr_base for the repository, which publication reads itself.
const targetBranchLine=(target,publication)=>typeof target==='string'?`Target branch: ${target}`:
  `Target branch: none${publication==='branch'||publication==='draft'?' named; the owner\'s pr_base for this repository applies':' (the patch is not published)'}`;
const publicationOpShape=op=>!!op&&typeof op==='object'&&!Array.isArray(op)&&typeof op.op_id==='string'
  &&typeof op.branch_ref==='string'&&typeof op.commit_oid==='string'&&Array.isArray(op.observations)
  &&op.observations.every(o=>o!==null&&typeof o==='object'&&!Array.isArray(o));
const existingRequestId=/^[-\w]{8,128}$/;
// A single-dash request ID is positional; double-dash words are still options.
const positionalRequestId=id=>id&&(!id.startsWith('-')||(!id.startsWith('--')&&existingRequestId.test(id)));
// extraPositional(extra,first) gives the error for a second positional in strict mode, in place of the generic one.
function refuseUnknownOptions(name,{flags=[],values=[],requestId=false,multipleIds=false,strictPositionals=false,extraPositional,validateValue,onOption,helpCommand='dalan'}) {
  let id;
  for(let i=0;i<args.length;i++) {
    const arg=args[i];
    if(values.includes(arg)) { i++; validateValue?.(arg,args[i]); onOption?.(arg,args[i]); continue; }
    if(flags.includes(arg)) { onOption?.(arg); continue; }
    if(requestId&&positionalRequestId(arg)) {
      if(id===undefined) { id=arg; continue; }
      if(multipleIds) continue;
      if(strictPositionals) throw extraPositional?.(arg,id)??new Error(`${name}: unexpected argument ${JSON.stringify(arg)}. See the options with: ${helpCommand} ${name} --help`);
    }
    if(arg.startsWith('-')) throw new Error(`${name}: unknown option ${JSON.stringify(arg)}. See the options with: ${helpCommand} ${name} --help`);
  }
  return id;
}
// The first unknown option of NAME, with the right spelling when it is a plain slip on a first-job option.
function refuseParsedUnknown(name) {
  if(parsedArgs.unknown.length) throw new Error(unknownOptionMessage(name,parsedArgs.unknown[0]));
}
// Whether a bridge listens on the admin socket. Only connects; sends nothing.
function socketListening(file) {
  return new Promise(resolve => {
    const probe=net.connect(file); const done=value=>{probe.destroy();resolve(value);};
    probe.setTimeout(1000,()=>done(false)); probe.once('connect',()=>done(true)); probe.once('error',()=>done(false));
  });
}
// The admin socket is missing or nobody listens on it: the bridge for this home is not running. Say so, and how to start it.
function bridgeNotRunning(error) {
  const selected=process.env.DALAN_HOME, trialHome=selected&&fs.existsSync(path.join(home,'.dalan-trial'));
  const cause=`connect ${error.code} ${socket}`;
  if(trialHome) return Object.assign(error,{message:`cannot reach the bridge: the trial bridge in ${home} is not running (${cause}; that socket path is inside the trial home by design, and nothing is listening on it)`,fix:[`start it in another terminal, then run this command again: ${cli} try --home ${shellQuote(home)}`]});
  const recorded=readDefaultHome({...process.env, HOME: callerHome(process.env)});
  if(selected&&recorded===path.resolve(selected)) return Object.assign(error,{message:`the installed Dalan is not running (${cause})`,fix:[`check it with: ${cli} service status`]});
  const details=selected?{message:`cannot reach the bridge: no bridge is running for DALAN_HOME=${selected} (${cause})`,fix:[`start the bridge for this home the way you set it up (${docsUrl('docs/manual-setup.md','owner-and-requester-setup')}), then run this command again`]}:
    {message:`cannot reach the bridge: DALAN_HOME is not set and no bridge is running in ${home} (${cause})`,fix:[`export DALAN_HOME=DIR for the bridge home you made, or start a trial bridge with: ${cli} try`]};
  // A setup hint explains a confirmed disconnected fresh home. It is not an admission check for reads.
  if(command==='submit'||command==='status'&&!args.includes('--request')) {
    let needsSetup=false;
    try { needsSetup=!workerSetup().configured; } catch { /* Do not guess about inaccessible setup files. */ }
    if(needsSetup) {
      details.message+=`\nNo worker is configured in this bridge home: ${home}`;
      details.fix.push('run dalan service install --worker NAME, or dalan init --worker NAME --public-url URL');
      details.local_code='worker_setup_required';
    }
  }
  return Object.assign(error,details);
}
function request(route, method = 'GET', payload, headers={}, timeoutMs=30000, wallDeadline=false, signal=null) {
  return new Promise((resolve, reject) => {
    const bytes = payload ? JSON.stringify(payload) : '';
    const context=adminRequestContext(route,method,payload);
    const supportRead=supportMode&&route==='/status'&&method==='GET';
    const supportUnavailable=()=>reject(new Error('support status unavailable'));
    const transportFailure=error=>{
      if(supportRead) return supportUnavailable();
      const beforeConnect=error.syscall==='connect'&&['ENOENT','ECONNREFUSED','EACCES','EPERM'].includes(error.code);
      let stopped=beforeConnect&&['ENOENT','ECONNREFUSED'].includes(error.code);
      if(beforeConnect&&!stopped) {
        // Some restricted hosts deny connect before checking filesystem
        // existence. Only report an absent socket when stat confirms absence.
        try { fs.lstatSync(socket); }
        catch(e) { if(e.code==='ENOENT'){stopped=true;error.code='ENOENT';} }
      }
      const detail=requesterTransportFields(context,{mayHaveReachedBridge:!beforeConnect,stopped});
      const diagnosed=stopped?bridgeNotRunning(error):error;
      reject(Object.assign(diagnosed,{...detail,kind:'transport',never_connected:beforeConnect,message:stopped?`${diagnosed.message}\n${detail.error}`:detail.error,
        fix:stopped?diagnosed.fix:detail.fix,local_code:diagnosed.local_code??detail.code}));
    };
    const socketPathError=adminSocketPathError(socket); if(socketPathError) return reject(socketPathError);
    const req = http.request({ socketPath: socket, path: route, method, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(bytes),...headers } }, res => {
      let out = '';
      res.setEncoding?.('utf8');
      res.on('data', b => out += b);
      res.on('error',transportFailure);
      res.on('aborted',()=>transportFailure(new Error('admin response aborted')));
      res.on('end', () => {
        if(supportRead&&(res.statusCode<200||res.statusCode>=300)) return supportUnavailable();
        let value;
        try { value=JSON.parse(out); }
        catch { return transportFailure(new Error('invalid admin response')); }
        const download=res.statusCode===503?safeDownload(value?.repository_download):null;
        if(download) return reject(Object.assign(new Error(value.error),{kind:'http',http_status:503,repository_download:download,
          ...(['unconfirmed','declined'].includes(value.request_certainty)?{request_certainty:value.request_certainty}:{})}));
        const successorRefusal=res.statusCode===409&&value?.code===SUCCESSOR_CAPACITY_FULL&&value.request_certainty==='declined'?
          safeSuccessorCapacityRefusal(value.successor_refusal):null;
        const ownerAction=method==='POST'&&['/answer','/continuing/decline','/confirmation'].includes(route)&&!ownerAccessConcealed(value)
          ? ownerActionProblem(value?.code,{path:route,status:res.statusCode}) : null;
        if(ownerAction) {
          const certainty=['declined','unconfirmed'].includes(value.request_certainty)?value.request_certainty:undefined;
          return reject(Object.assign(new Error(ownerAction.detail),{kind:'http',http_status:res.statusCode,
            code:ownerAction.code,local_code:ownerAction.code,ownerActionRefusal:true,
            ...(certainty===undefined?{}:{request_certainty:certainty}),
            fix:[certainty==='declined'?ownerAction.fix:'Read the original request and its current state before trying again.']}));
        }
        if(res.statusCode<200||res.statusCode>=300) reject(Object.assign(new Error(value?.error||`HTTP ${res.statusCode}`),{kind:'http',http_status:res.statusCode,...patchEvidenceHttpFields(res.statusCode,value),...forgeObservationHttpErrorFields(res.statusCode,value),...(successorRefusal?{code:SUCCESSOR_CAPACITY_FULL,successor_refusal:successorRefusal}:{}),requester_advice:safeRequesterAdvice(value?.requester_advice),...(res.statusCode===503&&value?.stored===false&&value.request_certainty==='declined'?{refusal_code:'send_not_stored',github_failure:safeGithubFailure(value.github_failure)}:{}),...(['unconfirmed','declined'].includes(value?.request_certainty)?{request_certainty:value.request_certainty}:{}),...(res.statusCode>=500&&value?.reason?{code:value.code??null,reason:value.reason}:{}),...(value?.code==='deleted'||route.startsWith('/wait?')&&['bridge_quiescing','service_updating'].includes(value?.code)?{code:value.code}:{}),...(res.statusCode===400&&value?.code===INVALID_SUBMIT_CONTROLS&&['/submit','/submit-preview','/owner/v1/job/submit-w2','/owner/v1/job/preview-w2'].includes(route)?{local_code:INVALID_SUBMIT_CONTROLS}:{}),...(value?.code==='settlement_capacity_full'?{code:value.code,...(value.subreason?{subreason:value.subreason}:{}),...(value.scope?{scope:value.scope}:{})}:{}),...(Array.isArray(value?.suggested_scope_paths)?{suggested_scope_paths:value.suggested_scope_paths}:{}),...(['consumer_required','consumer_unreachable'].includes(value?.code)&&Array.isArray(value?.fix)?{code:value.code,fix:value.fix}:{}),...(value?.code==='assignment_version_unsupported'?{local_code:value.code,version_refusal:{supported_versions:value.supported_versions,sent_version:value.sent_version,dalan_version:value.dalan_version},fix:[value.fix]}:{}),...(value?.verdict?{verdict:value.verdict,reasons:value.reasons,bytes:value.bytes,...(value.retry_after_seconds?{retry_after_seconds:value.retry_after_seconds}:{})}:{})}));
        else resolve(value);
      });
    });
    if(timeoutMs>0) {
      // Marks a request that got no answer in time, so the doctor can name a busy service. A symbol never reaches printed error fields; a
      // registered one (Symbol.for), not a module constant, because tests evaluate this function on its own.
      const expire=()=>req.destroy(Object.assign(new Error(`admin request timed out after ${timeoutMs} ms`),{code:'ETIMEDOUT',[Symbol.for('dalan.admin_timed_out')]:true}));
      if(wallDeadline) { const deadline=setTimeout(expire,timeoutMs); deadline.unref?.(); req.once('close',()=>clearTimeout(deadline)); }
      else req.setTimeout(timeoutMs,expire);
    }
    if(signal) { const gone=()=>req.destroy(Object.assign(new Error('admin request abandoned'),{code:'ETIMEDOUT',[Symbol.for('dalan.admin_timed_out')]:true})); if(signal.aborted) gone(); else signal.addEventListener('abort',gone,{once:true}); }
    req.on('error',transportFailure); req.end(bytes);
  });
}
const submitBridgeRequest=request;
// Whether the bridge holds this job, asked a few times: a busy bridge may store it some seconds after the sender gave up. Null
// when the last question got no answer, because an older "no" may be out of date by then.
async function sendArrived(id) {
  let there=null;
  for(const pause of [0,1000,2000,3000]) {
    if(pause) await new Promise(resolve=>setTimeout(resolve,pause));
    there=(await request('/admission?id='+encodeURIComponent(id),'GET',undefined,{},1500,true).catch(()=>null))?.exists??null;
    if(there===true) return true;
  }
  return there;
}

// The job that a listed artifact belongs to, as `get` and `wait` recorded it.
const jobOfArtifact=id=>{ try { return fs.readFileSync(path.join(root,'artifact-index',id),'utf8').trim(); } catch { return 'REQUEST_ID'; } };
function download(id,output,ownerHeaders) {
  return new Promise((resolve,reject)=>{
    const socketPathError=adminSocketPathError(socket);
    if(socketPathError) return reject(socketPathError);
    if(!artifactIdPattern.test(id)) return reject(new Error('invalid artifact ID'));
    // Settle once: a response error, abort, stall or late end after any of those must neither
    // write a file nor settle again. The socket timeout bounds a stalled stream, as in request().
    let settled=false;
    const req=http.request({socketPath:socket,path:'/artifact?id='+encodeURIComponent(id),headers:ownerHeaders??{'x-owner-capability':receiptForArtifact(id).token}},res=>{
      const fail=error=>{ if(settled) return; settled=true; req.setTimeout(0); reject(error); };
      const done=value=>{ if(settled) return; settled=true; req.setTimeout(0); resolve(value); };
      const cut=error=>fail(Object.assign(error,{kind:'transport'}));
      res.on('error',error=>{ cut(error); req.destroy(); });
      res.on('aborted',()=>{ cut(new Error('artifact download aborted')); req.destroy(); });
      res.once('close',()=>{ if(!settled) cut(new Error('artifact download interrupted before the response ended')); });
      if(res.statusCode!==200){
        let body='', tooLarge=false;
        res.on('data',chunk=>{
          if(tooLarge) return;
          body+=chunk;
          if(body.length>8192){ body=''; tooLarge=true; }
        });
        res.on('end',()=>{
          let error, code, held=null;
          try { const value=JSON.parse(body); ({error,code}=value); if(code==='artifact_secret_content') held=safeHeldPlace(value.held); } catch { /* status fallback */ }
          fail(Object.assign(new Error(typeof error==='string'&&error.trim() ? error : `HTTP ${res.statusCode}`),
            ['artifact_integrity_failure','bridge_quiescing'].includes(code)?{local_code:code}:{},
            held?{local_code:code,held,message:`${heldPlaceText(held)} (${code})`,fix:[heldPlaceNext(held,`${cli} correct ${jobOfArtifact(id)}`)]}:{}));
        });
        return;
      }
      const bytes=[];
      res.on('data',b=>bytes.push(b));
      res.on('end',()=>{
        if(settled) return;
        const data=Buffer.concat(bytes),digest=createHash('sha256').update(data).digest('hex');
        if(digest!==res.headers['x-artifact-sha256']) return fail(Object.assign(new Error('artifact digest mismatch'),{local_code:'artifact_integrity_failure'}));
        try { fs.writeFileSync(output,data,{flag:'wx',mode:0o600}); }
        catch (error) { return fail(error); }
        done({artifact_id:id,output,bytes:data.length,sha256:digest});
      });
    });
    req.setTimeout(30000,()=>{ const error=Object.assign(new Error('artifact download timed out after 30000 ms'),{code:'ETIMEDOUT',kind:'transport'}); if(!settled){ settled=true; req.setTimeout(0); reject(error); } req.destroy(); });
    req.on('error',error=>{ if(settled) return; settled=true; req.setTimeout(0); reject(Object.assign(error,{kind:'transport'})); });
    req.end();
  });
}
const artifactIdPattern=/^art_[-\w]{8,128}$/;
function receiptForArtifact(id) { if(!artifactIdPattern.test(id)) throw new Error('invalid artifact ID');let requestId;try{requestId=fs.readFileSync(path.join(root,'artifact-index',id),'utf8').trim();}catch{throw new Error('artifact owner unknown; run dalan get REQUEST_ID or wait REQUEST_ID first');}return receipt(requestId); }
function canonical(value) { if(Array.isArray(value)) return value.map(canonical); if(value&&typeof value==='object') return Object.fromEntries(Object.keys(value).sort().map(k=>[k,canonical(value[k])])); return value; }
const findRecentJobs=()=>`find active or earlier jobs in this home with: ${cli} recent-jobs`;
function receiptPath(id) { if(!/^[-\w]{8,128}$/.test(id)) throw Object.assign(new Error(`invalid request ID ${JSON.stringify(String(id).slice(0,140))}: a request ID has 8 to 128 letters, digits, _ or -`),{fix:[`check the ID, or list your jobs with: ${cli} inbox --all`,findRecentJobs()]}); return ownerReceiptFile(receipts,id); }
function receipt(id) {
  let text;
  try { text=fs.readFileSync(receiptPath(id),'utf8'); }
  catch(e) { if(e.code!=='ENOENT') throw e; const acp=acpReceipt(id); if(acp) return acp;
    // Every job this home submitted has a receipt, so a missing one means the ID is mistyped or the job came from another home.
    throw Object.assign(new Error(`no job "${id}" in this bridge home: ${home} has no receipt for it`),{code:'ENOENT',local_code:'unknown_request',fix:[`check the ID and DALAN_HOME, or list your jobs with: ${cli} inbox --all`,findRecentJobs()]}); }
  const value=JSON.parse(text); if(value.request_id!==id) throw new Error('receipt mismatch'); return value;
}
// A row the ACP adapter (T3 worker provider) submitted has no CLI receipt: its owner token is HMAC(acp-secret, request id).
// Deriving it lets the T3 parent get, download, accept and reject that row. The bridge still checks the token.
function acpOwnerSecret() {
  const file=process.env.DOT_ACP_SECRET_FILE||defaultPath(home,'.config/dot-bridge/acp-secret');
  try {
    if((fs.statSync(file).mode&0o777)!==0o600) return null;
    const secret=fs.readFileSync(file,'utf8').trim();
    return secret.length>=32?secret:null;
  } catch { return null; }
}
const acpOwnerToken=(secret,id)=>createHmac('sha256',secret).update(id).digest('hex');
function acpReceipt(id) {
  const secret=acpOwnerSecret();
  return secret?{request_id:id,token:acpOwnerToken(secret,id),acp:true}:null;
}
function writeReceipt(id, token, body, delivery, review=false, background=false, meta=null, producer=null, routing=null, destinationRevisions=null, revises=null, follows=null, callerWaiting=false,w2Submission=null,wakeIntent=null) {
  fs.mkdirSync(receipts,{recursive:true,mode:0o700});
  const file=receiptPath(id);
  try {
    // Whole or not there: half a receipt would refuse every later try with this ID.
    writeAtomic(file,JSON.stringify({request_id:id,token,body,delivery,...(delivery.startsWith('t3:')?{thread:delivery.slice(3)}:{}),...(review?{review:true}:{}),...(background?{background:true}:{}),...(meta?{meta}:{}),...(producer?{producer}:{}),...(routing?{routing,destination_revisions:destinationRevisions??{}}:{}),...(revises?{revises}:{}),...(follows?{follows}:{}),...(callerWaiting?{caller_waiting:true}:{}),...(wakeIntent?{wake_intent:wakeIntent}:{}),...(w2Submission?{w2_submission:w2Submission}:{})})+'\n',{createOnly:true});
  } catch(e) { if(e.code!=='EEXIST') throw e; }
  const dir=fs.openSync(receipts,'r'); try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
  return receipt(id);
}
function notInstalled() { return Object.assign(new Error(`Dalan is not installed here: there is no bridge in ${home}`),{code:'ENOENT',fix:[`install it: ${serviceInstallCommand(cli)} --worker NAME`,`or try it first, without an installation: ${cli} try`,`if your bridge is in another folder, name it: export DALAN_HOME=DIR`]}); } function operator() { const file=defaultPath(home,'.config/dot-bridge/operator.key'); let mode; try { mode=fs.statSync(file).mode&0o777; } catch(error) { if(error.code==='ENOENT'&&!hasInstallation(home)) throw notInstalled(); throw error; } if(mode!==0o600) throw new Error('operator key must be mode 0600'); const value=fs.readFileSync(file,'utf8').trim(); if(!value) throw new Error(`operator key file is empty: ${file}`); return value; }
// Only local operator reads can recover facade handles without copying its host's secret.
// A saved receipt always keeps its own authority; this never applies to writes or waits.
function getReadHeaders(id) {
  if(id.startsWith('msg_')) return {};
  let missing=false;
  try { fs.lstatSync(receiptPath(id)); }
  catch(error) { if(error.code!=='ENOENT') throw error; missing=true; }
  if(missing && /^acp-[a-f0-9]{24}(?:_r[2-6])?$/.test(id)) {
    try { return {'x-operator-key':operator()}; }
    catch(error) { if(error.code!=='ENOENT') throw error; }
  }
  return {'x-owner-capability':receipt(id).token};
}

async function readAnswerStdin(input,{kind='answer',maxBytes=MAX_ANSWER_BYTES,allowWhitespace=false}={}) {
  const chunks=[];
  let size=0;
  for await (const chunk of input) {
    const b=Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk);
    size+=b.length;
    if(size>maxBytes) throw new Error(`${kind} stdin exceeds the ${maxBytes} UTF-8 byte limit. Nothing was sent or saved; shorten it, it is never truncated`);
    chunks.push(b);
  }
  let text;
  try { text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(Buffer.concat(chunks,size)); }
  catch { throw new Error(`${kind} stdin must be valid UTF-8. Nothing was sent or saved`); }
  if(text.includes('\u0000')) throw new Error(`${kind} text must not contain NUL`);
  if(!(allowWhitespace?text:text.trim())) throw new Error(`${kind} text must not be blank`);
  return text;
}


// Who checked a finished job's change: owner host, the repository's CI on the published head SHA, or nobody (with the fix).
const forgeEnabled=()=>process.env.DALAN_ENABLE_FORGE_OBSERVATION_RECORD==='1';
function ownerForge(job,headers) {
  const token=headers?.['x-owner-capability'];
  if(!forgeEnabled()||!token)return null;
  const auth={'x-owner-capability':token};
  return ownerForgeWorkflow({job,readChecks:readForgeChecksBounded,
    get:(id,{signal})=>request('/publication/forge-evidence?id='+encodeURIComponent(id),'GET',null,auth,2000,true,signal),
    post:(id,observation,{signal,expectedBinding})=>request('/publication/forge-evidence','POST',
      {id,observation,expected_binding:expectedBinding},auth,2000,true,signal)});
}
const ordinaryVerification=row=>readJobVerificationWithRecovery(row,{grantFile:defaultPath(home,'.config/dot-bridge/materialize.json'),
  readOperation:async id=>(await request('/publication/show?job='+encodeURIComponent(id),'GET',null,
    {'x-owner-capability':receipt(id).token},1500,true))?.op??null});
const SILENT_MS=120_000;
// The worker of a job just sent, when it is listening now, so nobody has to tell it. The rule is the one behind how_it_starts
// (seen polling or subscribed). That evidence outlives a worker that stopped, so it must also have called within the status
// view's ten minutes. `dalan worker run` calls every few seconds: after two minutes of silence only the time is a fact. Any
// doubt, or a read that fails, is null. `stopped`: its runner has ended, so there is nobody to send the job to either.
async function pickupOf(id,submitted) {
  if(['paused','break'].includes(submitted?.admission?.worker_state)) return null;
  try {
    const worker=(await request('/get?id='+encodeURIComponent(id)+'&peek=1','GET',null,{'x-owner-capability':receipt(id).token})).target_worker;
    const status=await request('/status'), view=status.by_worker?.[worker];
    if(submitted?.how_it_starts) return view?.wake_mode?.runner==='stopped'?{stopped:true}:null;
    const mode=view?.wake_mode?.evidenced_mode, silent=Date.now()-Date.parse(view?.last_call_at);
    if(!['push','poll'].includes(mode)||!statusVerdict(status).workers_connected.includes(worker)||status.paused||view.worker_break?.source==='owner') return null;
    return {line:mode==='push'||silent<SILENT_MS?`${worker} is waiting for jobs and takes this job by itself.`:`${worker} was last seen ${age(silent)} ago. If it still runs, it takes this job by itself.`};
  } catch { return null; }
}
async function jobVerification(job,headers,{recordForge=false}={}) {
  if(recordForge) {
    const workflow=ownerForge(job,headers);
    if(workflow) {
      try {
        const observation=await workflow.record();
        if(observation.state!=='not_run'||observation.evidence)return observation;
        return {...verificationEvidence(job,{forge:{reason:observation.reason}}),observation_not_recorded:true};
      } catch(error) {
        if(!forgeObservationRouteMissing(error))
          return {...verificationEvidence(job,{forge:{reason:'forge_ci_unreadable'}}),observation_not_recorded:true};
        // Only an old or disabled route can use the legacy read below.
      }
    }
    return {...await ordinaryVerification(job),observation_not_recorded:true};
  }
  const ownerCapability=headers?.['x-owner-capability'];
  const readOwnerEvidence=process.env.DALAN_ENABLE_FORGE_OBSERVATION_RECORD==='1'&&ownerCapability
    ? id=>request('/publication/forge-evidence?id='+encodeURIComponent(id),'GET',null,{'x-owner-capability':ownerCapability},2000,true)
    : undefined;
  return resolveOwnerJobVerification(job,{readOwnerEvidence,
    fallback:ordinaryVerification});
}
async function waitForAssignment(id, timeout) {
  const seconds=timeout===null?300:Number(timeout);
  if(!Number.isInteger(seconds)||seconds<1||seconds>3600) throw new Error('wait timeout must be an integer from 1 to 3600 seconds');
  const token=receipt(id).token;
  const result=await waitThroughRestart(left=>request(`/wait?id=${encodeURIComponent(id)}&timeout=${left}${readerQuery()}`,'GET',null,{'x-owner-capability':token},(left+20)*1000,true),seconds); // The server ends the wait; the 20 seconds more are for one that no longer answers.
  warnAnonymousRead(result);
  const starts=result?.status==='timeout'?await howItStarts(id):null;
  return starts?{...result,how_it_starts:starts}:result;
}
// Waits side by side until every job has stopped, or one of them needs an answer. It returns states only and marks nothing
// read, so a job that stops at the same moment as another one's question is not lost: each result is read with `get`.
async function waitForSeveral(ids,timeout) {
  const seconds=timeout===null?300:Number(timeout), wanted=[...new Set(ids)];
  if(wanted.length>WAIT_BATCH_MAX) throw new Error(`wait takes at most ${WAIT_BATCH_MAX} request IDs at a time`);
  const tokens=new Map(wanted.map(id=>[id,receipt(id).token])), states=new Map(wanted.map(id=>[id,{request_id:id,status:'timeout'}]));
  const stop=new AbortController();
  const settled=await Promise.allSettled(wanted.map(async id=>{
    try {
      const {status}=await waitThroughRestart(left=>adminRequest(socket,`/wait?id=${encodeURIComponent(id)}&timeout=${left}&peek=1`,{token:tokens.get(id),signal:stop.signal,timeoutMs:(left+20)*1000}),seconds,{signal:stop.signal}); // A late reply of one job must not drop the states of the others.
      if(Object.hasOwn(requesterWaitExitCodes,status)) states.set(id,{request_id:id,status});
      if(status==='question'||status==='blocker') stop.abort();
    } catch(error) { if(!stop.signal.aborted) { stop.abort(); throw error; } }
  }));
  const failed=settled.find(row=>row.status==='rejected'); if(failed) throw failed.reason;
  return summarizeWaitResults(wanted.map(id=>({id,result:states.get(id)})));
}
// A wait ended and the job still stands in the queue. `dalan worker run` calls every few seconds, so a worker that has not
// called for two minutes is most likely not running: the line that starts it. A worker that gets a push never calls while it
// is idle, so only wakes without an answer count against it. Any doubt, or a read that fails, is null.
async function howItStarts(id) {
  try {
    const job=await request('/get?id='+encodeURIComponent(id)+'&peek=1','GET',null,{'x-owner-capability':receipt(id).token});
    if(job.status!=='queued'||!job.target_worker) return null;
    const status=await request('/status'), view=status.by_worker?.[job.target_worker];
    if(!view||status.paused||view.worker_break?.source==='owner') return null;
    if(view.wake_mode?.evidenced_mode==='push') return view.unanswered_wakes?silentWakesLine(job.target_worker,view.unanswered_wakes):null;
    const stopped=view.wake_mode?.runner==='stopped';
    if(!stopped&&Date.now()-Date.parse(view.last_call_at)<SILENT_MS) return null;
    return ownStartLine((stopped?stoppedLine:startLine)(job.target_worker),dalanCommand());
  } catch { return null; }
}
// Records which request owns each artifact so `artifact ART_ID` can find the owner receipt. Called by get and wait.
function indexArtifacts(requestId,result) {
  try { indexArtifactIds(requestId,result); } catch(e) { console.error(`dalan: could not index artifacts: ${e.message}`); }
}
function indexArtifactIds(requestId,result) {
  const index=path.join(root,'artifact-index');fs.mkdirSync(index,{recursive:true,mode:0o700});
  for(const entry of [...(result.artifacts||[]).map(x=>({artifact_id:x.id})),...(result.set_aside_artifacts||[]).map(x=>({artifact_id:x.id})),...(result.artifact_ids||[]).map(x=>({artifact_id:x})),...(result.checks||[]).map(x=>({artifact_id:x.output_artifact_id})),result.report?.workspace_evidence?.patch_artifact,...(result.report?.workspace_evidence?.artifacts||[]).map(x=>({artifact_id:x.id})),...(result.report?.workspace_evidence?.checks||[]).map(x=>({artifact_id:x.output_artifact_id}))]){
    const id=entry?.artifact_id; if(!id) continue;
    // Ids come from the bridge response. Never let one pick a path or abort the command that already got its result.
    if(typeof id!=='string'||!artifactIdPattern.test(id)) { console.error(`dalan: skipped invalid artifact id in response: ${JSON.stringify(String(id).slice(0,40))}`); continue; }
    try { fs.writeFileSync(path.join(index,id),requestId+'\n',{mode:0o600}); } catch(e) { console.error(`dalan: could not index artifact ${id}: ${e.message}`); }
  }
}
// stdout stays the JSON result; a timeout also gets one plain line on stderr, because exit 124 alone does not say what to do.
function waitTimeoutNote(id,result) {
  if(result?.status!=='timeout') return;
  const seconds=option('--timeout')===null?300:Number(option('--timeout'));
  console.error(`dalan: wait timed out after ${seconds} s: job ${id} is not finished yet (a worker may not have claimed it). Wait longer with: ${cli} wait ${id} --timeout 3600, or check it with: ${cli} get ${id}`);
  if(result.how_it_starts) console.error(`dalan: ${result.how_it_starts}`);
}
function waitExitCode(status) {
  if(!Object.hasOwn(requesterWaitExitCodes,status)) throw new Error(`unexpected wait status ${status}`);
  return requesterWaitExitCodes[status];
}
// Per-tool calls and response bytes from the request log's mcp_outcome lines in the 1h/6h/24h before sinceMs. Reads
// complete (newline-terminated) lines only: a line being appended can be half-visible; skips lines that do not parse.
async function requestLogUsage(file,sinceMs) {
  const spans=[['1h',3600000],['6h',21600000],['24h',86400000]], windows=Object.fromEntries(spans.map(([name])=>[name,{response_bytes:0,calls:0,by_tool:{}}]));
  const log={file,lines:0,outcomes:0,skipped:0,first_at:null};
  const take=line=>{
    if(!line) return; log.lines++;
    if(!line.includes('"mcp_outcome"')) return;
    let entry; try { entry=JSON.parse(line); } catch { log.skipped++; return; }
    const at=Date.parse(entry.at);
    if(entry.kind!=='mcp_outcome'||!Number.isFinite(at)) return;
    if(log.first_at===null||at<Date.parse(log.first_at)) log.first_at=new Date(at).toISOString();
    if(typeof entry.tool!=='string'||!/^[a-z0-9_]{1,64}$/.test(entry.tool)||!Number.isInteger(entry.response_bytes)||entry.response_bytes<0) return;
    log.outcomes++;
    for(const [name,ms] of spans) if(at>=sinceMs-ms&&at<sinceMs) {
      const w=windows[name], t=w.by_tool[entry.tool]??={calls:0,bytes:0};
      t.calls++; t.bytes+=entry.response_bytes; w.calls++; w.response_bytes+=entry.response_bytes;
    }
  };
  for (const line of readLines(file)) take(line);
  // A window that starts before the log's first outcome is partial.
  for(const [name,ms] of spans) if(log.first_at===null||Date.parse(log.first_at)>sinceMs-ms) windows[name].partial=true;
  return {windows,log};
}
// The agent session a submit belongs to, so `wait --drained` can find that session's own work. Explicit flag first, then the
// harness session id (CLAUDE_CODE_SESSION_ID, CODEX_THREAD_ID or OPENCODE_SESSION_ID in shell commands). Only the flag is
// validated strictly; an odd environment value is ignored, so it can never break a submit.
const producerPattern=/^[A-Za-z0-9._:%-]{1,256}$/;
function producerId() {
  const flag=option('--producer-thread');
  if(flag!==null) { if(typeof flag!=='string'||!producerPattern.test(flag)) throw new Error('invalid --producer-thread'); return flag; }
  return [process.env.CLAUDE_CODE_SESSION_ID,process.env.CODEX_THREAD_ID,process.env.OPENCODE_SESSION_ID].find(v=>v&&producerPattern.test(v))??null;
}
// Who takes a job's result in. `--consumer NAME` wins, then a T3 thread, then the agent session (Claude Code, Codex or OpenCode), then
// DALAN_CONSUMER. Nothing is guessed: with none of these a submit is refused, not stored without a consumer.
let readerThread=null;
function explicitConsumer() {
  const value=option('--consumer');
  if(value===null) return null;
  if(!isConsumerName(value)||value===UNNAMED_LEGACY) throw Object.assign(new Error(`invalid --consumer ${JSON.stringify(String(value).slice(0,80))}`),{fix:['use owner-digest, steward, t3:THREAD_ID or subagent:HANDLE; an agent session is written as three words joined by colons: session, then claude or codex, then its ID']});
  return value;
}
const consumerNames=()=>consumerCandidates({explicit:explicitConsumer(),thread:readerThread});
// The names a read speaks as, sent with get and wait. The bridge records a receipt only when one of them is the job's consumer.
const readers=()=>readerNames({explicit:explicitConsumer(),thread:readerThread});
const anonymousInspection=()=>!readers().length&&!process.stdout.isTTY;
const readerQuery=({peek=false}={})=>resultReaderQuery(readers(),{terminal:process.stdout.isTTY,peek});
function warnAnonymousRead(result) {
  if(result?.status==='finished'&&anonymousInspection()&&!args.includes('--peek'))
    console.error(`dalan: This did not count as read. Use --consumer owner-digest to name the person, or ${cli} inbox --mark-read ${result.request_id??'ID'} when done.`);
}
const drainedDir=defaultPath(home,'.local/state/dot-bridge/drained');
function drainedPidfile(producer) { return path.join(drainedDir,createHash('sha256').update(producer).digest('hex').slice(0,32)+'.json'); }
// Native sessions are a local discovery index, never proof of owner authority.
function nativeInboxReceipts(producer) {
  const dir=process.env.DOT_ACP_STATE_DIR||defaultPath(home,'.local/state/dot-bridge/acp');
  let files;
  try { files=fs.readdirSync(dir,{withFileTypes:true}); }
  catch(error) { if(error.code==='ENOENT') return []; throw error; }
  const secret=acpOwnerSecret();
  if(!secret) return [];
  const owned=new Map();
  for(const file of files) {
    const sessionId=file.name.slice(0,-5);
    if(!file.isFile()||!file.name.endsWith('.json')||!SESSION_ID.test(sessionId)) continue;
    let saved;
    try { saved=readJsonPrivate(sessionPath(dir,sessionId)); }
    catch(error) { if(['invalid_session_state','state_permissions'].includes(error.code)) continue; throw error; }
    if(saved?.id!==sessionId) continue;
    const completed=Array.isArray(saved.completed)?saved.completed:[];
    for(const work of [saved.pending,...completed]) {
      const id=work?.rid;
      if(typeof id!=='string'||!/^[-\w]{8,128}$/.test(id)||owned.has(id)) continue;
      if(producer!==null&&producer!==sessionId&&producer!==work.original_host_task_id) continue;
      if(fs.existsSync(receiptPath(id))) continue;
      owned.set(id,{id,token:acpOwnerToken(secret,id)});
    }
  }
  return [...owned.values()];
}
// list_only: the bridge answers with the id alone for a job this list does not show. An older bridge sends every row whole.
const peekInboxPage=(items,timeoutMs,signal)=>request('/owner-states','POST',{items,list_only:true},{},timeoutMs,true,signal);

// A failure worth retrying: the bridge restarting (transport) or unavailable (5xx).
const transient=e=>e.kind==='transport'||e.http_status>=500;
// /owner-states is explicitly non-consuming. A bridge lacking it might also
// silently ignore /get's peek parameter; do not probe it with an actual receipt.
async function ownerStates(items,legacy,deadline=null,now=()=>performance.now()) {
  const remainingWait=deadline===null?Infinity:deadline-Date.now();
  const budget=Math.min(30000,remainingWait), waitLimited=remainingWait<=30000;
  const expires=now()+budget;
  const read=async(route,method,payload)=>{
    const remaining=Math.ceil(expires-now());
    if(remaining<=0) throw Object.assign(new Error('owner-state read deadline reached'),{kind:'transport',code:'ETIMEDOUT',
      ...(waitLimited?{[Symbol.for('dalan.drained_deadline')]:true}:{})});
    try { return await request(route,method,payload,{},remaining,true); }
    catch(error) {
      // The local request timer is evidence of our deadline only when the
      // waiter's shorter budget actually set it, not any remote transport error.
      if(waitLimited&&error?.[Symbol.for('dalan.admin_timed_out')])error[Symbol.for('dalan.drained_deadline')]=true;
      throw error;
    }
  };
  if(!legacy.on) try {
    let out=null;
    for(let i=0;i===0||i<items.length;i+=500) { // the route takes at most 500 items
      const part=await read('/owner-states','POST',{items:items.slice(i,i+500).map(x=>({id:x.id,capability:x.token})),reader:'wait'});
      out=out?{...part,states:[...out.states,...part.states]}:part;
    }
    return out;
  }
  catch(e) { if(e.http_status!==404) throw e; legacy.on=true; }
  const states=items.map(x=>({request_id:x.id,error:'unreadable'}));
  const s=await read('/status');
  // Only evidence holds refill: a pause or an owner-confirmed break (not an inferred break, not an estimated limit).
  const held=s.paused?'paused':s.worker_break?.active&&s.worker_break.source==='owner'?'worker_break':null;
  return {states,refill:{held}};
}
const inboxStreamPageCap=50;
// `--installation ID` reads the stream as that paired installation; without it the bridge picks the one active installation.
const inboxStreamRoute=path=>parsedArgs?.has('--installation')?`${path}?installation=${encodeURIComponent(option('--installation'))}`:path;
// Reads the owner inbox stream from its server-stored position without acknowledging it. A bridge that predates the
// stream, or a missing operator key, leaves the receipt-based inbox as the only source and says so.
async function readOwnerInboxStream() {
  const out={pages:[],states:[],gaps:[],held:[],parked:[]};
  // The newest page read counts, also when the walk ends before one is shown. `gaps`: those of the page that are listed.
  const showParked=(page,gaps=[])=>{ out.parked=page.parked_effects??[]; out.parkedMore=Math.max(0,(page.parked_total??0)-gaps.length-out.parked.length); };
  try {
    const headers={'x-operator-key':operator()};
    for(let i=0;i<inboxStreamPageCap;i++) {
      const got=await request(inboxStreamRoute('/owner-inbox'),'GET',null,headers);
      const page=got.page;
      // Held entries and standing parked entries come back on every page; they alone do not stop the walk.
      const seen=new Set(out.held.map(h=>h.request_id));
      if(page.events.length||page.gaps?.some(g=>!g.standing)||!page.hasMore) {
        // Shown page: acknowledged only after the listing is built, so a crash before display loses nothing.
        showParked(page,page.gaps);
        out.pages.push(page); out.states.push(...got.states); out.gaps.push(...(page.gaps??[])); out.held.push(...(page.held??[]).filter(h=>!seen.has(h.request_id))); out.more=page.hasMore;
        break;
      }
      out.held.push(...(page.held??[]).filter(h=>!seen.has(h.request_id)));
      showParked(page);
      // Rows the audience filter hides: advance the stored position over them, nobody has anything to read there.
      if(!await acknowledgeOwnerInboxPage(page,headers)) break;
    }
  } catch(error) { if(error.http_status!==404) out.error=String(error?.message??error); }
  return out;
}
async function acknowledgeOwnerInboxPage(page,headers) {
  try { await request(inboxStreamRoute('/owner-inbox/ack'),'POST',{receipt:{position:page.position,through:page.through,limit:page.limit,witness:page.witness,installation:page.installation,scope_generation:page.scope_generation}},headers); return true; }
  catch { return false; }
}
async function acknowledgeOwnerInboxStream(stream) {
  if(!stream.pages.length) return;
  try { await acknowledgeOwnerInboxPage(stream.pages.at(-1),{'x-operator-key':operator()}); } catch {}
}
// The requests the bridge says changed since `cutoff` (ms), joined to the receipt files this host holds for them. Only those
// files are opened, by name, so the cost is the window's size, not the host's lifetime receipt count. Null means the bridge
// has no such route (an older bridge) or could not answer: the caller then walks every receipt, bounded by its read budget.
async function readRecentWindow(cutoff, deadline = null, consumer = null, offset = 0, after = null, session = null) {
  const timeLeft = deadline === null ? 30000 : Math.ceil(deadline-performance.now());
  if(timeLeft<=0) return {timed_out:true};
  let got;
  try {
    got=await request('/owner-inbox/recent?since='+Math.trunc(cutoff)+(session===null?'':'&unfinished=1')+(consumer===null?'':'&consumer='+encodeURIComponent(consumer))+(after?'&after_at='+encodeURIComponent(after.at)+'&after_id='+encodeURIComponent(after.id):offset>0?'&offset='+offset:''),'GET',null,{'x-operator-key':operator()},timeLeft,deadline!==null);
  }
  catch(error) {
    if(deadline!==null&&(performance.now()>=deadline||error?.[Symbol.for('dalan.admin_timed_out')])) return {timed_out:true};
    return null;
  }
  if(!Array.isArray(got?.ids)||(consumer!==null&&got.consumer!==consumer)) return null;
  // For one session the list must be whole: every request without an end, and none cut off. Otherwise its receipts are walked.
  if(session!==null&&(got.unfinished!==true||got.more===true)) return null;
  const receiptsFor=[];
  for(const id of got.ids) {
    let r; try { r=JSON.parse(fs.readFileSync(receiptPath(id),'utf8')); } catch { continue; }
    if(r&&typeof r==='object'&&r.request_id===id&&typeof r.token==='string'&&(session===null||r.producer===session||r.thread===session)) receiptsFor.push({id,token:r.token,local:true});
  }
  return {ids:new Set(got.ids),receipts:receiptsFor,more:got.more===true,next_cursor:got.next_cursor};
}
// What the agent that runs this command has not taken yet (src/work-owner.mjs), or null. Best effort, and never a reason to fail.
// `messages`: only what remote agents wrote to the user, which belongs to no session. A person at a terminal hears of that, too.
async function waitingLine({reply=false,all=false,messages=false}={}) {
  const {session,thread}=sentBy(), who=new URLSearchParams({...(session?{consumer:session}:{}),...(thread?{thread}:{}),...(reply?{reply:'1'}:{}),...(all?{all:'1'}:{}),...(messages?{messages:'1'}:{})});
  if(process.env[RUN_MARKER]&&messages||!session&&!thread&&!messages&&!process.stderr.isTTY) return null;
  try { return (await request('/owner-inbox/turn?'+who,'GET',null,{'x-operator-key':operator()},3000,true)).line; } catch { return null; }
}
// A peek at the owner's receipts: finished results nobody read, questions, and cancellations. Records no owner read.
// With --mark-read it records the owner read, without fetching results, for the listed ids or for items older than --before.
async function inbox() {
  if(parsedArgs.has('--notice')) {
    if(parsedArgs.positionals.length||parsedArgs.unknown.length||parsedArgs.controls.some(a=>!['--notice','--json'].includes(a))) throw new Error('usage: dalan inbox --notice [--json]');
    return inboxNotice();
  }
  if(parsedArgs.has('--messages')) {
    if(parsedArgs.positionals.length||parsedArgs.unknown.length||parsedArgs.controls.some(a=>!['--messages','--json'].includes(a))) throw new Error('usage: dalan inbox --messages [--json]');
    return {notice:await waitingLine({messages:true})};
  }
  // What the agent whose turn begins has not read yet. Like --notice it never fails, so a turn always begins.
  if(parsedArgs.has('--turn')) {
    if(parsedArgs.positionals.length||parsedArgs.unknown.length||parsedArgs.controls.some(a=>!['--turn','--all','--json'].includes(a))) throw new Error('usage: dalan inbox --turn [--all] [--json]');
    if(process.env.DALAN_TYPED_PROMPT==='1') {
      const {seenAgent}=await import('../src/agent-doors.mjs');
      await seenAgent(process.env,true).catch(()=>{});
    }
    return {notice:await waitingLine({all:parsedArgs.has('--all')})};
  }
  if(parsedArgs.has('--repository')) {
    const repository=option('--repository');
    if(parsedArgs.positionals.length||parsedArgs.unknown.length||parsedArgs.controls.some(a=>!['--repository','--json'].includes(a))||!isRepository(repository)) throw new Error('usage: dalan inbox --repository OWNER/NAME [--json]');
    return unreadFor(repository);
  }
  const valued=['--producer','--since','--before','--consumer','--installation'];
  refuseParsedUnknown('inbox');
  for(const flag of valued) for(const value of parsedArgs.values(flag))
    if(!value||value.startsWith('--')) throw new Error(flag==='--producer'?'invalid --producer':flag==='--consumer'?'invalid --consumer':`${flag} requires a time`);
  const all=parsedArgs.has('--all'), explicit=option('--producer');
  if(parsedArgs.has('--producer')&&(explicit===null||!producerPattern.test(explicit))) throw new Error('invalid --producer');
  const markRead=parsedArgs.has('--mark-read');
  const ids=parsedArgs.positionals;
  const before=parsedArgs.has('--before')?option('--before'):null;
  if(parsedArgs.has('--before')&&!markRead) throw new Error('--before only applies to --mark-read');
  if(ids.length&&!markRead) throw new Error(`unexpected argument '${ids[0]}' (request IDs go after --mark-read)`);
  if(markRead&&!ids.length&&before===null) throw new Error('--mark-read needs request IDs or --before TIME (Nh, Nd or RFC3339); it never marks everything');
  if(markRead&&ids.length&&before!==null) throw new Error('--mark-read takes request IDs or --before, not both');
  if(markRead&&before==='all') throw new Error('--before needs a time (Nh, Nd or RFC3339), not all');
  const sinceText=parsedArgs.has('--since')?option('--since'):'72h', cutoff=parseWhen(sinceText), beforeCutoff=before===null?null:parseWhen(before);
  const detectedProducer=explicit??producerId();
  const scopeAll=all||(!markRead&&!detectedProducer);
  const producer=scopeAll||(markRead&&ids.length)?null:detectedProducer;
  if(!scopeAll&&!producer&&!(markRead&&ids.length)) throw new Error('inbox needs --producer ID (or CLAUDE_CODE_SESSION_ID / CODEX_THREAD_ID / OPENCODE_SESSION_ID), or --all for every receipt on this host');
  const legacy={on:false};
  // Ask the bridge which requests changed inside the window, then read only those receipts.
  // Its cost does not grow with the receipts on the host. A bridge without the route is walked receipt by receipt.
  const recent=!markRead&&cutoff!==null?await readRecentWindow(cutoff,null,null,0,null,producer):null;
  const receiptsInScope=recent?recent.receipts.filter(r=>r.local):producerReceipts(receipts,producer);
  if(markRead&&ids.length) {
    return markInboxRead(ids.map(id=>({id,token:receipt(id).token}))); // the same proof as `dalan get`
  }
  if(!markRead) {
    const owned=new Map(nativeInboxReceipts(producer).filter(r=>!recent||recent.ids.has(r.id)).map(r=>[r.id,r]));
    for(const receipt of receiptsInScope) owned.set(receipt.id,receipt);
    const read=await readInboxPages([...owned.values()],peekInboxPage);
    if(read.legacy) throw new Error('this bridge predates dalan inbox; update and restart it');
    if(read.error) throw read.error;
    if(read.partial_read) process.exitCode=1;
    // The bridge's own inbox stream answers "what have I not read" for the whole owner, so a lost receipt file loses
    // nothing. A producer-scoped view shows only part of the owner's stream and so neither reads nor acknowledges it.
    const stream=scopeAll?await readOwnerInboxStream():{pages:[],states:[],gaps:[],held:[],parked:[]};
    const streamIds=new Set(stream.states.map(x=>x.request_id));
    const states=[...read.states.filter(x=>!streamIds.has(x.request_id)),...stream.states];
    // The age window is for receipt discovery, not for results this stream page acknowledges.
    const box=buildInbox(states,scopeAll?'all':producer,{cutoff,streamIds});
    // A job the owner has seen listed is not announced again at a later session start.
    try { claimNotices(noticeDir,box.items); } catch {}
    // The position acknowledges that this page was shown, nothing more; a result is consumed only by reading it.
    await acknowledgeOwnerInboxStream(stream);
    return {...box,...await readAgentMessages(all),...await readNotRead(box.items),...(read.partial_read?{partial_read:read.partial_read}:{}),...(recent?.more?{inbox_recent_more:true}:{}),...(stream.gaps.length?{inbox_gaps:stream.gaps}:{}),...(stream.held.length?{inbox_held:stream.held}:{}),...(stream.parked.length?{inbox_parked_effects:stream.parked}:{}),...(stream.parkedMore?{inbox_parked_more:stream.parkedMore}:{}),...(stream.more?{inbox_more:true}:{}),...(stream.error?{inbox_stream_error:stream.error}:{})};
  }
  const read=await ownerStates(receiptsInScope,legacy);
  if(legacy.on) throw new Error('this bridge predates dalan inbox; update and restart it');
  const due=buildInbox(read.states,all?'all':producer).items.filter(i=>!['question','undecided','running'].includes(i.group)&&Date.parse(i.updated_at)<beforeCutoff);
  const byId=new Map(receiptsInScope.map(r=>[r.id,r]));
  return markInboxRead(due.map(i=>byId.get(i.request_id)));
}
// How many finished results nobody has read, on this whole computer. A bridge without the route says nothing here.
async function readNotRead(items) {
  try {
    const full=await request('/owner-inbox/not-read?all=1','GET',null,{'x-operator-key':operator()});
    const unread=full.unread_results??full;
    if(!(unread?.count>0)) return {};
    if(!Array.isArray(full.items)) return {not_read:unread}; // older bridge
    const shown=new Set(items.map(item=>item.request_id));
    const items_omitted=full.items.filter(item=>!item.question_id&&!shown.has(item.request_id)).length;
    return {not_read:{...unread,items_omitted,...(items_omitted?{items_next:'dalan status --all --json'}:{})}};
  } catch { return {}; }
}
// What agents wrote to the owner. A bridge that cannot answer costs the inbox only this part, and the inbox says so.
async function readAgentMessages(all) {
  return readAgentMessagePages(path=>request(path,'GET',null,{'x-operator-key':operator()}),{all});
}
// One line for this session’s own finished jobs, not announced before. Best effort:
// with no bridge or no receipts it returns no notice and never fails, so a session-start hook stays quiet.
async function inboxNotice() {
  const readOriginMs=performance.now();
  const consumer=sessionNoticeConsumer();
  const own=await scanSessionInboxNotice({consumer,noticeDir,readRecentWindow,nativeInboxReceipts,originMs:readOriginMs,deadlineMs:noticeReadDeadline(readOriginMs),
    readPage:(items,timeout,signal)=>request('/owner-states','POST',{items,notice_consumer:consumer},{},timeout,true,signal)});
  const [others,messages]=await Promise.all([consumer?repositoryNotice(noticeReadDeadline(readOriginMs)):null,waitingLine({messages:true})]);
  return others||messages?{...own,notice:[own.notice,others,messages].filter(Boolean).join(' ')}:own;
}
const unreadFor=(repository,timeout=30000,key=operator())=>request('/owner-inbox/unread?repository='+encodeURIComponent(repository),'GET',null,{'x-operator-key':key},timeout,true);
// What other sessions left unread in this repository. Never in the way of a session's own results: any failure is silence. A T3 helper
// thread reports to its parent thread only, so it does not use up the day's line.
async function repositoryNotice(deadline) {
  try {
    if(currentThread()?.startsWith('thread:delegated-task:')) return null;
    if(performance.now()>=deadline) return null;
    const key=operator(), repository=repositoryOf(process.cwd(),{timeout:deadline-performance.now()}), turns=path.join(root,'repository-notices'), left=Math.ceil(deadline-performance.now());
    if(!repository||left<=0||turnTaken(turns,repository)) return null;
    // An empty, failed or late answer leaves the day's turn free. A process that stops between the turn and its output has used it: one line too few, never two.
    const line=unreadLine(await unreadFor(repository,left,key));
    return line&&performance.now()<deadline&&takeDailyTurn(turns,repository)?terminalSafe(line):null;
  } catch { return null; }
}
async function markInboxRead(items) {
  let marked=0, unknown=[];
  for(let i=0;i<items.length;i+=500) {
    let part; try { part=await request('/owner-mark-read','POST',{items:items.slice(i,i+500).map(x=>({id:x.id,capability:x.token}))}); }
    catch(e) { if(e.http_status===404) throw new Error('this bridge predates dalan inbox --mark-read; update and restart it'); throw e; }
    marked+=part.marked; unknown.push(...part.results.filter(r=>r.error).map(r=>r.request_id));
  }
  return {marked,requested:items.length,...(unknown.length?{unknown}:{})};
}
async function waitDrained() {
  const producer=producerId();
  if(!producer) throw new Error('wait --drained needs --producer-thread ID (or CLAUDE_CODE_SESSION_ID / CODEX_THREAD_ID / OPENCODE_SESSION_ID)');
  const seconds=option('--timeout')===null?1740:Number(option('--timeout'));
  if(!Number.isInteger(seconds)||seconds<1||seconds>86400) throw new Error('wait --drained timeout must be an integer from 1 to 86400 seconds');
  const limits={};
  for(const [flag,key,fallback] of [['--max-claimed','maxClaimed',0],['--max-queued','maxQueued',1]]) {
    const v=option(flag)===null?fallback:Number(option(flag));
    if(!Number.isInteger(v)||v<0||v>100) throw new Error(`${flag} must be an integer from 0 to 100`);
    limits[key]=v;
  }
  const intervalMs=Number(process.env.DOT_DRAINED_INTERVAL_MS ?? 15000);
  if(!Number.isSafeInteger(intervalMs)||intervalMs<1||intervalMs>2147483647) throw new Error('DOT_DRAINED_INTERVAL_MS must be a positive integer no greater than 2147483647');
  const unreachableMs=Number(process.env.DOT_DRAINED_UNREACHABLE_MS ?? 600000);
  if(!Number.isSafeInteger(unreachableMs)||unreachableMs<1||unreachableMs>2147483647) throw new Error('DOT_DRAINED_UNREACHABLE_MS must be a positive integer no greater than 2147483647');
  // One waiter per producer: a second one exits at once, so the hook and a forgetful agent cannot stack them.
  fs.mkdirSync(drainedDir,{recursive:true,mode:0o700});
  const file=drainedPidfile(producer), mine={pid:process.pid,token:randomBytes(8).toString('hex'),producer,started_at:new Date().toISOString()};
  const other=takeSlot(file,mine,{isLive:liveWaiter});
  if(other) return {status:'already_running',producer,pid:other.pid,started_at:other.started_at};
  const release=()=>releaseSlot(file,mine);
  process.once('exit',release);
  for(const signal of ['SIGTERM','SIGINT','SIGHUP']) process.once(signal,()=>{ release(); process.exit(128+({SIGTERM:15,SIGINT:2,SIGHUP:1})[signal]); });
  const cache=new Map(), memo={baseline:new Map(),startTerminal:new Set(),lastHeld:undefined}, legacy={on:false}, done=new Map();
  const deadline=Date.now()+seconds*1000;
  let failingSince=null,lastRead=null;
  // Counts from before an outage are not shown as if they were of now.
  const timeOver=()=>failingSince!==null?{status:'timeout',producer,error:'bridge unreachable'}
    :lastRead??{status:'timeout',producer,reason:'The waiting time was over before the jobs could be read.'};
  for(;;) {
    let read=null;
    try { read=await ownerStates(producerReceipts(receipts,producer,cache).filter(x=>!done.has(x.id)),legacy,deadline); failingSince=null; }
    catch(e) {
      if(e?.[Symbol.for('dalan.drained_deadline')])return timeOver();
      // Keep waiting through a bridge restart; give up with a JSON line only after a sustained outage.
      if(!transient(e)) return {status:'error',producer,error:e.message};
      failingSince??=Date.now();
      if(Date.now()-failingSince>=unreachableMs) return {status:'bridge_unreachable',producer,error:e.message};
    }
    if(read) {
      // Terminal tasks stay terminal; they are never read from the bridge again.
      for(const s of read.states) if(terminal.has(s.status)) done.set(s.request_id,s.status);
      const unknown=read.states.filter(s=>s.error).map(s=>s.request_id);
      const states=[...read.states.filter(s=>!s.error&&!terminal.has(s.status)),...[...done].map(([id,status])=>({request_id:id,status,blocker_count:0,last_blocker:null}))];
      let outcome=decideDrained(states,read.refill,memo,limits);
      // Nothing readable and nothing finished (e.g. the bridge lost these requests): not a refill signal; hold to the timeout.
      if(outcome?.status==='drained'&&unknown.length&&!outcome.finished.length&&!states.some(s=>!terminal.has(s.status))) outcome=null;
      const extra={producer,...(unknown.length?{unknown}:{}),...(legacy.on?{legacy_reads:true}:{})};
      lastRead={status:'timeout',in_flight:{queued:states.filter(s=>s.status==='queued').length,claimed:states.filter(s=>s.status==='claimed').length},...extra};
      if(outcome) return {...outcome,...extra};
      if(Date.now()>=deadline) return timeOver();
    } else if(Date.now()>=deadline) return timeOver();
    await new Promise(r=>setTimeout(r,Math.min(intervalMs,Math.max(0,deadline-Date.now()))));
  }
}
async function main() {
  let result, waitOutput=false, plainOutput=false, earlyId=false, oneLine=false;
  parsedArgs?.assertRequiredValues();
  const help=resolveHelp([command,...args]);
  if(help){ if(help.stream==='stdout') console.log(help.text); else console.error(help.text); process.exitCode=help.code; return; }
  // The one way a repository is allowed or denied: `dalan worker allow|deny`, and "always" at a held job.
  const workersFilePath=()=>readEnv('DALAN_WORKERS_FILE')||defaultPath(home,'.config/dot-bridge/workers.json');
  async function changeWorkerRepository({action,name,repo,file}) {
    // Enroll first: a database failure must not leave newly granted repository authority without a relationship.
    const workerDb=path.join(root,'bridge.db'); if(!fs.existsSync(file)&&!hasInstallation(home)) throw notInstalled();
    if(action==='allow') {
      const db=openBridgeDatabaseIfPresent(workerDb);
      try {
        if(db) {
          db.exec('PRAGMA busy_timeout=5000');
          if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='relationships'").get()) ensureWorkerRelationship(db,name);
        }
      } finally { db?.close(); }
    }
    const policyFile=action==='deny'?workerRepoDenialFile(file,defaultPath(home,'.config/dot-bridge/workers.json')):file;
    const result=updateWorkerRepoPolicy(policyFile,name,action,repo);
    if(json) return {result,plainOutput:false};
    const line=`${name}: ${result.mode}${result.repos?.length?` (${result.repos.join(', ')})`:''}${result.denied?.length?` except ${result.denied.join(', ')}`:''}${result.reset_to_audited?.length?`\nthe audit log failed its checkpoint, so workers.json was reset to the audited grants; allow again: ${result.reset_to_audited.map(item=>`${item.worker}${item.repos.length?` (${item.repos.join(', ')})`:''}`).join('; ')}`:''}`;
    let notice='';
    if(action==='allow'&&!result.reset_to_audited?.length) {
      let connections=[]; try { connections=(await request('/connect/list','GET',null,{'x-operator-key':operator()},2500,true))?.connections??[]; } catch { /* no live sign-in list: name no provider */ }
      notice=`\n${workerAllowNotice(name,repo,connections)}`;
    }
    return {result:line+notice,plainOutput:true};
  }
  /** The one repository for which a job is held, when "always" would settle exactly that; null for anything else, and then nothing wider is offered. */
  function repositoryToAllow(held) {
    const {worker,exceeds,scopes}=held.snapshot??{}, asked=[...new Set(scopes?.repositories??[])];
    if(json||exceeds?.length!==1||exceeds[0]!=='repo'||typeof worker!=='string') return null;
    try {
      const profile=loadOwnerWorkers(workersFilePath()), closed=asked.filter(repo=>!profile.allowsRepo(worker,repo));
      return profile.workers.has(worker)&&closed.length===1&&/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(closed[0])?{worker,repo:closed[0]}:null;
    } catch { return null; }
  }
  // A shell can know the session ID even when the client's stdio server does not.
  if (['submit','get','wait','questions','answer','tell','status'].includes(command) && !process.env.DALAN_ENTRY_ROUTE &&
      (process.env.OPENCODE_SESSION_ID || process.env.CLAUDE_CODE_SESSION_ID || process.env.CODEX_THREAD_ID)) {
    const {seenAgent}=await import('../src/agent-doors.mjs');
    await seenAgent(process.env,false).catch(()=>{});
  }
  switch (command) {
    case 'attachment': {
      if(args[0]==='verify') {
        // The owner's check of a bound job's result, on the bridge: rebuild input and output, then store a receipt.
        const work=args[args.indexOf('--work')+1];
        if(args.indexOf('--work')!==1||!positionalRequestId(work)||args.slice(3).some(a=>a!=='--json')) throw new Error('usage: dalan attachment verify --work ID [--json]');
        result=await request('/local-attachments/verify','POST',{work},{'x-owner-capability':receipt(work).token});
        if(!json) { result=`Verified ${work}: input ${result.input_tree}, output ${result.output_tree} (${result.verification_id}). Accept it with dalan accept ${work}.`; plainOutput=true; }
        break;
      }
      result=localAttachmentCommand(args);
      if(!json) {
        const lines=[`Local preview for ${result.repo}. Nothing sent; sending is not available.`,
          `Manifest ${result.manifest_sha256} (${result.patch_bytes} patch bytes)`,
          ...result.selected.map(({path,disposition})=>`Include ${path}: ${disposition}`),
          ...result.omitted.map(({path,reason})=>`Omit ${path}: ${reason.replaceAll('_',' ')}`)];
        result=lines.join('\n');plainOutput=true;
      }
      break;
    }
    case 'paths': {
      const selectors={'--workspace-root':()=>workspaceRoot(home),'--config-root':()=>defaultPath(home,'.config/dot-bridge'),'--data-root':()=>root,'--state-root':()=>defaultPath(home,'.local/state/dot-bridge')};
      if(args.some(arg=>arg!=='--json'&&!Object.hasOwn(selectors,arg))||args.filter(arg=>Object.hasOwn(selectors,arg)).length>1)throw new Error('usage: dalan paths [--json | --workspace-root | --config-root | --data-root | --state-root]');
      const selector=args.find(arg=>Object.hasOwn(selectors,arg));
      const warnings=rootWarnings(home);
      if(!json||selector)for(const warning of warnings) console.error(`dalan: WARNING root_passed_over ${warning.area}: using ${JSON.stringify(warning.chosen)}; passed over ${JSON.stringify(warning.passed_over)}; missing ${JSON.stringify(warning.missing)}`);
      if(selector) {result=selectors[selector]();plainOutput=true;}
      else result={config_dir:selectors['--config-root'](),data_dir:root,state_dir:selectors['--state-root'](),workspace_root:workspaceRoot(home),...(json?{warnings}:{})};
      break;
    }
    case 'backup': case 'restore': {
      const { dbBackupCommand }=await import('../src/db-backup-cli.mjs'), running=command==='restore'&&await socketListening(socket);
      ({result,plain:plainOutput}=dbBackupCommand(command,args,{dbFile:path.join(root,'bridge.db'),configRoot:defaultPath(home,'.config/dot-bridge'),bridgeHome:home,json,isRunning:()=>running}));
      break;
    }
    case 'relationships': {
      const [action,relationshipId,...extra]=args.filter(a=>a!=='--json');
      const headers={'x-operator-key':operator()};
      if(action==='list'&&!relationshipId&&!extra.length) result=await request('/relationships','GET',null,headers);
      else if(action==='publish'&&relationshipId&&(extra.length===1&&extra[0]==='--revoke'||extra.length>=1&&extra.length%2===0&&extra.every((a,i)=>i%2?true:a==='--grant'))) {
        // A grant names an organization or one repository; a typo is refused here, before it reaches the bridge (R-223).
        const grants=extra[0]==='--revoke'?[]:extra.filter((_,i)=>i%2);
        const validOwner=name=>name.length<=39&&/^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$(?![\s\S])/.test(name);
        const badGrant=grants.find(g=>{
          if(g.startsWith('org:')) return !validOwner(g.slice(4));
          const m=/^repo:([^/]+)\/([A-Za-z0-9._-]{1,100})$(?![\s\S])/.exec(g);
          return !m||!validOwner(m[1])||m[2]==='.'||m[2]==='..'||/\.git$/i.test(m[2]);
        });
        if(badGrant!==undefined) throw Object.assign(new Error(`${JSON.stringify(badGrant)} is not a grant: a grant is org:NAME or repo:OWNER/NAME`),{fix:[`${cli} relationships ${action} ${relationshipId} --grant org:NAME`,`or ${cli} relationships ${action} ${relationshipId} --grant repo:OWNER/NAME`]});
        const normalized=grants.map(g=>g.toLowerCase());
        const repeated=grants.find((g,i)=>normalized.indexOf(normalized[i])!==i);
        if(repeated!==undefined) throw Object.assign(new Error(`the grant ${repeated} is given more than once`),{fix:['name each grant once, then run the command again']});
        result=await request(`/relationships/${action}`,'POST',{relationship_id:relationshipId,grant:extra[0]==='--revoke'?null:grants},headers);
      } else if(action==='end'&&relationshipId&&!extra.length) { result=await request('/relationships/end','POST',{relationship_id:relationshipId},headers); if(!json) { result=`ended ${relationshipId}: ${result.cancelled} queued job(s) cancelled, ${result.fenced} claimed job(s) fenced`+(result.held?.length?`; ${result.held.length} job(s) could not be stopped yet and stay pending:\n${result.held.map(h=>`  ${h.request_id} (${h.reason})`).join('\n')}\nThe owner was alerted. Settle them, then run dalan relationships end ${relationshipId} again.`:''); plainOutput=true; } }
      else throw new Error('usage: dalan relationships list | end RELATIONSHIP_ID | publish RELATIONSHIP_ID (--grant org:NAME|repo:OWNER/NAME)... | publish RELATIONSHIP_ID --revoke [--json]');
      break;
    }
    case 'approve': {
      const [id]=parsedArgs.positionals, usage='usage: dalan approve ID [--revision DIGEST [--decline]] [--json]';
      if(parsedArgs.tokens[0]!==id||!positionalRequestId(id)||parsedArgs.positionals.length!==1||parsedArgs.unknown.length||parsedArgs.has('--decline')&&!parsedArgs.has('--revision')) throw new Error(usage);
      const ownerSecret=acpOwnerSecret();
      if(!ownerSecret) throw Object.assign(new Error('The authenticated home owner credential is unavailable. Use the configured owner home to review held scope; no decision was recorded.'),{code:'human_confirmation_required'});
      const headers={'x-operator-key':operator(),...entryRouteHeader(ownerSecret,'cli',id)}, revision=parsedArgs.has('--revision')?option('--revision'):null;
      const decision=parsedArgs.has('--decline')?'decline':'confirm';
      if(parsedArgs.has('--revision')&&(!revision||revision.startsWith('--'))) throw new Error('--revision requires a digest');
      if(revision!==null) {
        // The owner sees the exact held preview and types back its digest; a model's pipe has no terminal and is refused.
        // The digest typed is the bridge's held revision, shown with every fact it binds; a revision the bridge does not hold is refused before any prompt.
        const held=(await request('/confirmation?review=1&id='+encodeURIComponent(id),'GET',null,headers))?.confirmation;
        if(!held||held.state!=='pending'||held.expired) throw new Error(`No pending confirmation is held for job ${id}${held?` (it is ${held.expired?'expired':held.state})`:''}. Nothing was confirmed.`);
        if(held.revision!==revision) throw Object.assign(new Error(`${adviceRefusal('confirmation_stale',`The held job is now at revision ${held.revision}, not ${revision}.`)} Nothing was confirmed. Run dalan approve ${id} to see it.`),{code:'confirmation_stale'});
        const allow=decision==='confirm'?repositoryToAllow(held):null;
        const answer=await requireHuman({digest:held.revision,what:`${decision} held job ${id}`,preview:renderScopeConfirmation(held,{decision}),
          always:allow&&`\nThe usual answer is for this job only. You can also answer "always": then all later jobs of worker ${allow.worker} may read ${allow.repo}, and you are not asked again.\nTo undo it: ${dalanCommand()} worker deny ${allow.worker} ${allow.repo}`});
        headers['x-dalan-scope-confirmation']=scopeConfirmationProof(ownerSecret,held,decision);
        result=await request('/confirmation','POST',{id,revision,decision},headers);
        if(answer==='always') {
          // This job first: if it can no longer be confirmed, nothing wider is allowed either.
          try { console.error((await changeWorkerRepository({action:'allow',name:allow.worker,repo:allow.repo,file:workersFilePath()})).result); }
          catch(error) { throw new Error(`This job is confirmed, but "always" was not stored: ${error?.message??error}. Later jobs are held as before. To allow the repository: ${dalanCommand()} worker allow ${allow.worker} ${allow.repo}`); }
        }
        break;
      }
      result=await request('/confirmation?id='+encodeURIComponent(id),'GET',null,headers);
      break;
    }
    case 'grants': {
      if(args.some(a=>a!=='--json')) throw new Error('usage: dalan grants [--json]');
      result=await request('/grants','GET',null,{'x-operator-key':operator()});
      break;
    }
    case 'worker': {
      const [action,name,repo,...extra]=args.filter(a=>a!=='--json');
      if(args.filter(a=>a==='--json').length>1) throw new Error('usage: dalan worker add|remove NAME [--json] | worker allow|deny NAME OWNER/REPO [--json] | worker list [NAME] [--json] | worker prompt NAME [--for muse|chatgpt] [--json]');
      const file=workersFilePath();
      if(action==='prompt') {
        // --for APP prints what to paste into that app once, so that it checks for jobs by itself.
        if(repo==='--for'&&name&&extra.length===1) {
          configuredStandingWorkerPrompt(loadOwnerWorkers(file),name); // refuses an unknown worker
          const where={trial:isTrialHome(home)};
          result=json?{worker:name,...pickupPrompt(extra[0],where)}:pickupLines(extra[0],where);
          plainOutput=!json;
          break;
        }
        if(!name||repo!==undefined||extra.length) throw new Error('usage: dalan worker prompt NAME [--for muse|chatgpt] [--json]');
        result=configuredStandingWorkerPrompt(loadOwnerWorkers(file),name);
        if(!json) { result=result.prompt; plainOutput=true; }
        break;
      }
      if(action==='migrate-repos') {
        if(name!==undefined)throw new Error('usage: dalan worker migrate-repos [--json]; stop the service first');
        // Read existing history without opening Store or migrating its schema.
        const db=new DatabaseSync(path.join(root,'bridge.db'),{readOnly:true});
        // Name both inputs: a HOME and a DALAN_WORKERS_FILE from different bridges would seed one bridge's history into the other.
        try {loadOwnerWorkers(file);result={...seedWorkerRepos(file,db),database:path.join(root,'bridge.db'),workers_file:file};} finally {db.close();}
        break;
      }
      if(action==='list') {
        if(repo!==undefined||extra.length) throw new Error('usage: dalan worker list [NAME] [--json]');
        const profile=loadOwnerWorkers(file);
        const names=name===undefined?[...profile.workers.keys()]:[name];
        const history=readWorkerRepoHistory(path.join(path.dirname(file),'workers-audit.jsonl'),{workersFile:file});
        const grantAudit=fs.existsSync(file)?inspectGrantAudit(file):{unaudited:[],integrity_error:null},unauditedGrants=grantAudit.unaudited;
        const integrityNote=grantAudit.integrity_error?`${grantAudit.integrity_error}. ${AUDIT_INTEGRITY_HINT}`:null;
        // The mode lives in the bridge's database: ask the running bridge, and say so when it cannot answer.
        let modes={},modeError=null;
        try {modes=(await request('/workers/modes','GET',null,{'x-operator-key':operator()})).modes;} catch(error) {modeError=`bridge not reachable: ${String(error?.message??error).slice(0,120)}`;}
        const modeOf=worker=>modes[worker]??{declared_mode:null,evidenced_mode:'unknown',evidence:modeError??'the bridge has no record for this worker',since:null,unattended:false};
        const policies=names.map(worker=>{
          if(!profile.workers.has(worker)) throw new Error(`unknown worker "${worker}"; configured workers: ${[...profile.workers.keys()].join(', ')}`);
          const policy=profile.repoPolicy(worker);
          const changes=history.events.filter(event=>event.worker===worker),changeCount=history.complete?changes.length:null;
          const unaudited=unauditedGrants.find(item=>item.worker===worker)?.repos;
          return {worker,...policy,wake_mode:modeOf(worker),...(unaudited?{unaudited_grants:unaudited}:{}),...(integrityNote?{audit_integrity_error:integrityNote}:{}),changes:changes.slice(-20),change_count:changeCount,changes_truncated:!history.complete||changes.length>20,
            ...(history.error?{changes_error:history.error}:{}),...(!fs.existsSync(file)?{warning:missingProfileWarning(worker,policy)}:{})};
        });
        if(!json) { result=policies.map(policy=>`${policy.worker}: ${policy.mode}${policy.repos?.length?` (${policy.repos.join(', ')})`:''}; wake ${policy.wake_mode.evidenced_mode}${policy.wake_mode.declared_mode?` (declared ${policy.wake_mode.declared_mode})`:''}${policy.wake_mode.unattended?'':', not unattended'}${policy.warning?` WARNING: ${policy.warning}`:''}${policy.changes.map(event=>`\n  ${event.at} uid=${event.actor.host_uid}${event.source?.startsWith('worker-')?` ${event.source}`:''}: ${event.before.repos?.join(', ')||'(none)'} -> ${event.after.repos?.join(', ')||'(none)'}`).join('')}${policy.changes_truncated?`\n  showing ${policy.changes.length} retained changes; ${policy.change_count===null?'older history count unknown':`${policy.change_count} recorded changes in total`}`:''}${policy.changes_error?`\n  WARNING: ${policy.changes_error}`:''}${policy.audit_integrity_error?`\n  WARNING: ${policy.audit_integrity_error}`:''}`).join('\n')||'No workers configured.'; plainOutput=true; }
        else result={workers:policies};
        break;
      }
      if(action==='add'||action==='remove') {
        if(!name||repo!==undefined||extra.length) throw new Error(`usage: dalan worker ${action} NAME [--json]`);
        const {text,...summary}=await workerAddRemove({action,name,file,root,authDir:defaultPath(home,'.config/dot-bridge'),request,operator});
        if(json) result=summary; else { result=text; plainOutput=true; }
        break;
      }
      if(!['allow','deny'].includes(action)||!name||!repo||extra.length) throw new Error('usage: dalan worker allow|deny NAME OWNER/REPO [--json]');
      ({result,plainOutput}=await changeWorkerRepository({action,name,repo,file}));
      break;
    }
    case 'submit': {
      if(submitOptions.unknown.length) throw new Error(unknownOptionMessage('submit',submitOptions.unknown[0]));
      if(submitOptions.positionals.length) throw new Error(submitOptions.has('--brief') ? 'put the whole text in quotes after --brief; nothing was sent' : 'submit takes job input with --file, --stdin or --brief; nothing was sent');
      validateSubmitCliEarly(submitOptions);
      let activeW2=null;
      const parsedOptions=[...parsedArgs.values('--attempt-pin').map(v=>['--attempt-pin',v]),...parsedArgs.values('--also-worker').map(v=>['--also-worker',v]),...parsedArgs.values('--attempt-opt-out').map(()=>['--attempt-opt-out'])];
      const request=async(path,method,payload,headers,...rest)=>{
        const envelope=w2SubmitEnvelope(path,payload,activeW2);
        const reply=await submitBridgeRequest(envelope.path,method,payload===undefined?undefined:envelope.payload,headers,...rest);
        if(activeW2&&path==='/submit')assertW2SubmitReceipt(activeW2,reply);
        return reply;
      };
      let callerWaiting = parsedArgs.has('--caller-waiting');
      if (callerWaiting && parsedArgs.has('--background')) throw new Error('--caller-waiting cannot be combined with --background');
      const thread = option('--thread'), requestedDelivery = option('--deliver'), file = option('--file');
      if (thread && requestedDelivery) throw new Error('submit accepts either --thread or --deliver, not both');
      let delivery = requestedDelivery ?? (thread ? `t3:${thread}` : null);
      if (delivery !== null && delivery !== 'none' && !/^t3:[A-Za-z0-9._:%-]{8,1024}$/.test(delivery) && !(delivery.startsWith('resume:')&&parseResumeAddress(delivery.slice(7)))) throw new Error('invalid delivery; expected none, t3:<thread-id> or resume:<harness>:<session-id>');
      const jobFix=(message,...fix)=>Object.assign(new Error(message),{fix});
      const stdin=parsedArgs.has('--stdin'), briefGiven=parsedArgs.has('--brief'), briefText=option('--brief');
      if (!file && !stdin && !briefGiven) throw jobFix('submit needs a job: pass --file PATH, --stdin or --brief TEXT', `for the first job: ${cli} submit --worker local --execution none --consumer owner-digest --file first-job.json`, `first-job.json is in ${FIRST_JOB_URL}`, `or for a text-only question: ${cli} submit --worker local --consumer owner-digest --brief "your question"`);
      if ([file,stdin,briefGiven].filter(Boolean).length>1) throw jobFix('submit reads one job: pass exactly one of --file PATH, --stdin and --brief TEXT, not several', 'run the same command again with only one of them');
      if (briefGiven&&(briefText===undefined||briefText===null||SUBMIT_OPTIONS.includes(briefText)||!briefText.trim())) throw jobFix('--brief needs the text of the job, and it is empty or missing', `pass the text after --brief, in quotes: ${cli} submit --brief "your question"`);
      let input;
      if (briefGiven) {
        // A text-only job: the text is the brief exactly as typed, with no repository and no file access.
        input = JSON.stringify({ schema_version: 1, request_id: `req_${randomUUID()}`, brief: briefText, inputs: [], expected_output: 'A plain-text answer.', execution_scope: 'read-only' });
      } else {
        let bytes;
        try { bytes = fs.readFileSync(file || 0); }
        catch(e) { if(!file) throw e; throw jobFix(`cannot read the job file ${JSON.stringify(file)}: ${e.code==='ENOENT'?'no such file':e.code==='EISDIR'?'it is a directory':e.message}`, 'check the path, then run the same dalan submit command again'); }
        try { input = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
        catch { throw jobFix(`${file ? `the job file ${JSON.stringify(file)}` : 'the job on standard input'} is not valid UTF-8`, 'save the JSON as UTF-8, then run the same dalan submit command again'); }
      }
      const source=briefGiven?'the --brief job':file?`the job file ${JSON.stringify(file)}`:'the job on standard input';
      let body;
      try { body=JSON.parse(input); }
      catch(e) { throw jobFix(`${source} is not valid JSON: ${e.message}`, 'correct the JSON, then run the same dalan submit command again', `a valid example: ${JOB_EXAMPLE_URL}`); }
      if(!body||typeof body!=='object'||Array.isArray(body)) throw jobFix(`${source} is not a job: it must be a JSON object`, `a valid example: ${JOB_EXAMPLE_URL}`);
      if(typeof body.request_id!=='string'||!/^[-\w]{8,128}$/.test(body.request_id)) throw jobFix('the job has no valid request_id: request_id is required and must be 8-128 letters, digits, _ or -', 'add "request_id": "req_" followed by a new UUID; make one with: node -e "console.log(require(\'node:crypto\').randomUUID())"');
      const preview=submitOptions.has('--dry-run');
      // How long the sender judges the job to be: used once, to choose a worker. A repeated option is two answers to one question.
      if(submitOptions.values('--minutes').length>1) throw jobFix('--minutes was given more than once','keep one --minutes N, then run the same command again');
      const minutes=submitOptions.has('--minutes')?Number(submitOptions.value('--minutes')??NaN):undefined;
      validateSubmitControls({assignment:submitOptions.has('--publication')?{...body,publication:option('--publication')??null}:body,caller_waiting:callerWaiting,
        ...(submitOptions.has('--background')?{background:true}:{}),
        ...(submitOptions.has('--execution')?{execution:option('--execution')??null}:{}),
        ...(submitOptions.has('--defer-if-queued')?{defer_queued:Number(option('--defer-if-queued'))}:{}),
        ...(minutes===undefined?{}:{minutes}),
        queue_anyway:submitOptions.has('--queue-anyway'),refuse_defer:submitOptions.has('--refuse-defer'),
        consumer_waits:submitOptions.has('--wait')||submitOptions.has('--consumer-waits')},
        {preview,route:submitOptions.has('--eligible')||submitOptions.has('--policy')?'policy':submitOptions.has('--after')?'held':'ordinary'});
      // A dry run leaves this to the bridge, which answers it with a typed verdict.
      if(!Array.isArray(body.inputs)&&!parsedArgs.has('--dry-run')) throw jobFix('the job has no inputs array: inputs must be an array', 'add "inputs": [] when the job has no repository input');
      // --brief with --repo: the fields of the agent's submit tool, filled in by the same code. --change asks for a code change.
      let repoGiven=parsedArgs.has('--repo'), carried=null;
      // A correction by --brief is about the repository of the job it corrects, unless it names one itself.
      const corrected=briefGiven?option('--revises'):undefined;
      let correction=false;
      if(corrected) {
        const earlier=await submitBridgeRequest('/get?id='+encodeURIComponent(corrected)+'&peek=1','GET',null,{'x-owner-capability':receipt(corrected).token});
        if(!repoGiven) {
          const again=(repo,commit)=>`${cli} correct ${corrected} --brief "..." --repo ${repo} --base ${commit}`;
          carried=repositoryOfCorrected(corrected,earlier,parsedArgs.has('--change')?'implementation':undefined,
            {repository:again,change:`${cli} correct ${corrected} --brief "..." --change`,readOnly:again});
          if(carried) { repoGiven=true; if(parsedArgs.has('--base')) carried.base=option('--base'); }
        }
        // The bridge fills in the paths of the job that is corrected.
        correction=repoGiven&&sameRepository(earlier?.assignment,{inputs:[{github_repo:carried?.repo??option('--repo')}]});
      }
      let excludeSensitive=false, filledIn=[];
      // What leaves this computer with the job is said once the bridge has taken it.
      const shared=[], sharing=line=>line.includes('carries your changes');
      if((parsedArgs.has('--repo')||parsedArgs.has('--change'))&&!briefGiven) throw jobFix('--repo and --change go with --brief: a job file names its repository in inputs', `${cli} submit --brief "what to do" --repo OWNER/REPO`);
      if(parsedArgs.has('--change')&&!repoGiven) throw jobFix('--change asks for a code change, so it needs a repository', `${cli} submit --brief "what to change" --repo OWNER/REPO --change`);
      if(repoGiven) {
        const repo=carried?.repo??option('--repo'), revision=carried?.base??(parsedArgs.has('--base')?option('--base'):undefined);
        if(!repo||SUBMIT_OPTIONS.includes(repo)) throw jobFix('--repo needs OWNER/REPO', `${cli} submit --brief "what to do" --repo OWNER/REPO`);
        if(parsedArgs.values('--base').length>1) throw jobFix('--base was given more than once','keep one --base, then run the same command again');
        let completed;
        try { completed=await completeRequest({repo,...(revision!==undefined?{base:revision}:{}),assignment:{...body,...(parsedArgs.has('--change')?{execution_scope:'implementation'}:{})}},{correction,say:value=>`--base ${value}`,preview:parsedArgs.has('--dry-run')}); }
        catch(e) { if(e.code==='build_input_unpublished') e.message+='\nIf you sent this job before, it may exist already: look with `'+cli+' jobs --json`.';
          if(!e.code||e.request_certainty==='not_sent') throw e; throw jobFix(`${e.message}; nothing was sent`, e.unreachable?ONLINE_FIX:e.sign_in?SIGN_IN_FIX:'check the repository and branch name, or name a branch that is pushed with --base BRANCH'); }
        const {assignment,...plain}=completed.args;
        body=plain.repo===undefined?assignment:{...assignment,inputs:[repositoryInput(plain)]};
        excludeSensitive=completed.excludeSensitive===true; filledIn=completed.filled;
        if(carried) process.stderr.write(`dalan: taken over from ${corrected}: ${carried.repo} at ${carried.base}\n`);
      }
      // --brief makes up the ID. When the reply to an equal earlier send of this session was lost, that send's ID is used again.
      let repeated=false;
      if(briefGiven&&!preview) {
        const {request_id:freshId,...job}=body;
        const intent=await submitIntent({dir:path.join(root,'submit-intents'),session:producerId(),freshId,
          content:{options:[...new Set(submitOptions.controls)].filter(name=>!['--json','--wait','--timeout','--consumer-waits'].includes(name)).sort().map(name=>[name,submitOptions.values(name)]),job},
          isDone:async earlier=>{ try { return senderIsDone(await submitBridgeRequest('/get?id='+encodeURIComponent(earlier)+'&peek=1','GET',null,{'x-owner-capability':receipt(earlier).token})); } catch(error) { return senderIsDone(null,error); } }});
        body.request_id=intent.id;repeated=intent.repeated;
      }
      body=applySubmitAttemptFlags(body,parsedOptions);
      // --base BRANCH: the branch a published patch targets, sent as the repository input's base_ref so the bridge freezes it with the
      // job at admission (M-509, v3:577). It is the requester's explicit selection; nothing here reads the repository's default branch.
      if(parsedArgs.has('--base')&&!repoGiven) {
        const target=option('--base');
        // A second --base would silently lose to the first, so a corrected value must not be appended (R-220).
        if(parsedArgs.values('--base').length>1) throw jobFix('--base was given more than once, and a job has one target branch', `keep a single --base BRANCH, then run the same command again`);
        if(!target||target.startsWith('--')||!plainBranchName(target)) throw jobFix('--base needs one branch name, such as main (a plain name: not HEAD, a refs/ path, or a name with an empty part or a part starting with a period)', `${cli} submit --file job.json --base main`);
        // The older {kind:'repo',repo,ref} entry is a repository input too: turn it into the pin it becomes, so --base can name its branch (R-218).
        if(Array.isArray(body.inputs)) body.inputs=body.inputs.map(input=>{ const alias=repositoryAlias(input); return alias?{github_repo:alias.github_repo,...(alias.ref!==undefined?{base_sha:alias.ref}:{})}:input; });
        const pinned=Array.isArray(body.inputs)?body.inputs.filter(input=>input?.github_repo!==undefined):[];
        // A dry run leaves the job's shape to the bridge, which answers with a typed verdict (R-222).
        if(pinned.length!==1&&!parsedArgs.has('--dry-run')) throw jobFix('--base names the target branch of the job\'s repository, and this job has '+(pinned.length?'several':'no')+' repository input', briefGiven?'a --brief job has no repository input: use --file or --stdin with a job that has exactly one inputs entry with github_repo, or drop --base':'give the job exactly one inputs entry with github_repo, then run the same command again');
        if(pinned.length===1) {
          if(pinned[0].base_ref!==undefined&&pinned[0].base_ref!==target) throw jobFix(`--base ${target} differs from the job's base_ref ${JSON.stringify(pinned[0].base_ref)}`, 'keep one of them, then run the same command again');
          pinned[0].base_ref=target;
        }
      }
      // A repository named by a branch, tag or short name is pinned here, before anything is sent: the bridge takes only a
      // full commit (src/requester-defaults.mjs pinRepositoryInputs). A name that cannot be resolved fails here and sends nothing.
      if(Array.isArray(body.inputs)) {
        let pinned;
        // A job file names its start in base_sha, not with --base. A repeat of a job the bridge has is not stopped by the folder.
        try { pinned=await pinRepositoryInputs(body.inputs,{change:body.execution_scope==='implementation',preview:parsedArgs.has('--dry-run'),jobFile:true,
          accepted:async()=>typeof body.request_id==='string'&&(await request('/admission?id='+encodeURIComponent(body.request_id)).catch(()=>null))?.exists===true}); }
        catch(e) { if(!['base_unresolved','invalid_repo','invalid_base'].includes(e.code)) throw e;
          throw jobFix(`${e.message}; nothing was sent`, e.unreachable?ONLINE_FIX:e.sign_in?SIGN_IN_FIX:'check the repository and branch name and that the branch is pushed, or set base_sha to the full 40-character commit SHA'); }
        body.inputs=pinned.inputs;
        for(const line of pinned.filled) if(!sharing(line)) process.stderr.write(`dalan: pinned ${line}\n`); else shared.push(`dalan: pinned ${line}\n`);
        // A working-tree input of a job file: its review gets the whole repository, secret files left out.
        if(pinned.excludeSensitive) { excludeSensitive=true; if(body.scope_paths===undefined&&!parsedArgs.has('--revises')) body.scope_paths=['.']; }
      }
      for(const line of filledIn) if(!sharing(line)) process.stderr.write(`dalan: ${line}\n`); else shared.push(`dalan: ${line}\n`);
      const id=body.request_id, review=parsedArgs.has('--review'), background=parsedArgs.has('--background'), worker=option('--worker');
      if(parsedArgs.has('--worker')&&(!worker||worker.startsWith('--'))) throw new Error('--worker requires a name');
      if(parsedArgs.has('--eligible')&&parsedArgs.has('--policy'))throw new Error('use either --eligible or --policy');
      let routing=null,destinationRevisions={};
      if(parsedArgs.has('--eligible')) {
        const list=option('--eligible');if(!list||list.startsWith('--'))throw new Error('--eligible requires a comma-separated worker list');
        routing={version:1,allowed_workers:list.split(','),fan_out:1,...(body.valid_until?{deadline_at:body.valid_until}:{})};
      }
      if(parsedArgs.has('--policy')) {
        const file=option('--policy');if(!file||file.startsWith('--'))throw new Error('--policy requires a JSON file');
        const value=JSON.parse(fs.readFileSync(file,'utf8'));
        if(value?.routing&&Object.keys(value).some(key=>!['routing','destination_revisions'].includes(key)))throw new Error('unsupported policy file field');
        routing=value.routing??value;destinationRevisions=value.destination_revisions??{};
      }
      if(routing&&worker)throw new Error('--worker cannot be combined with --eligible or --policy');
      // Execution capability (none|worker|host) and required backend capabilities travel beside the assignment, like --worker.
      const execution=option('--execution'), requireCaps=option('--require-capability');
      if(parsedArgs.has('--execution')) parseExecution(execution);
      if(parsedArgs.has('--require-capability')&&(!requireCaps||requireCaps.startsWith('--'))) throw new Error('--require-capability requires a comma-separated list');
      const requiredCapabilities=requireCaps?parseRequiredCapabilities(requireCaps.split(',')):null;
      if(review&&body.execution_scope===undefined) body.execution_scope='implementation';
      // What Dalan may do with the checked patch; the bridge freezes it with the owner check plan (v3:551).
      if(parsedArgs.has('--publication')) {
        if(Object.hasOwn(body,'publication')) throw new Error('--publication cannot be combined with an assignment that sets publication');
        if(!['patch_only','branch','draft'].includes(option('--publication'))) throw new Error('--publication must be patch_only, branch or draft');
        body.publication=option('--publication');
      }
      for(const flag of ['--objective-key','--revision','--task-kind','--source']) if(parsedArgs.has(flag)&&(!option(flag)||option(flag).startsWith('--'))) throw new Error(`${flag} requires a value`);
      // Objective identity travels beside the assignment, never inside it; a plain dalan submit is an agent's.
      const given=normalizeMeta({objective_key:option('--objective-key'),revision:option('--revision'),task_kind:option('--task-kind'),source:option('--source')});
      // --revises PRIOR_ID: this job corrects a job this home submitted. It cancels nothing; the prior job's result can no longer be accepted.
      if(parsedArgs.has('--revises')&&(!option('--revises')||option('--revises').startsWith('--'))) throw new Error('--revises requires the request ID of the job this one corrects');
      const revisesGiven=option('--revises')??null;
      if(revisesGiven&&routing) throw new Error('--revises needs one worker: it cannot be combined with --eligible or --policy');
      const followsGiven=option('--follows')??null;
      if(parsedArgs.has('--follows')&&(!followsGiven||followsGiven.startsWith('--'))) throw new Error('--follows requires the request ID of a finished or cancelled job');
      if(followsGiven&&(routing||revisesGiven)) throw new Error('--follows cannot be combined with routing or --revises');
      // --after PRIOR_ID: hold this job until a job from this home ends, then submit it (--pass-result adds that job's result to the brief).
      const afterGiven=option('--after')??null;
      if(parsedArgs.has('--after')&&(!afterGiven||afterGiven.startsWith('--'))) throw new Error('--after requires the request ID of the job to wait for');
      if(!afterGiven&&(parsedArgs.has('--pass-result')||parsedArgs.has('--on-failure'))) throw new Error('--pass-result and --on-failure need --after PRIOR_ID');
      if(parsedArgs.has('--on-failure')&&!['run','cancel'].includes(option('--on-failure'))) throw new Error('--on-failure must be run or cancel');
      if(afterGiven&&(routing||revisesGiven||followsGiven||['--tool','--allow-main','--dry-run','--eligible','--policy'].some(flag=>parsedArgs.has(flag)))) throw new Error('--after cannot be combined with --follows, --revises, routing, --tool, --allow-main or --dry-run');
      const dryRun=parsedArgs.has('--dry-run'), queueAnyway=parsedArgs.has('--queue-anyway'), refuseDefer=parsedArgs.has('--refuse-defer');
      if(dryRun&&queueAnyway) throw new Error('--dry-run stores nothing; it cannot be combined with --queue-anyway');
      if(dryRun&&parsedArgs.has('--wait')) throw new Error('--dry-run stores nothing; it cannot be combined with --wait');
      // The consumer is named before anything is sent or saved. A dry run only previews, so it needs none.
      readerThread=thread??(delivery?.startsWith('t3:')?delivery.slice(3):null);
      let consumer=consumerNames()[0]??null;
      // No destination given: the result belongs to the calling session (the session its consumer names), recorded whether or not
      // wake is on. A retry keeps the route its receipt recorded. An explicit --deliver none is the caller's own opt-out.
      let bindingReason=null, keptReceipt=null, wakeIntent=null;
      try { keptReceipt=receipt(id); } catch {} // W2cont-R15: a dry-run retry previews the sealed disposition it would keep; reading writes nothing
      // Nobody else is named, so you read the result yourself. A retry of an admitted job keeps the reader it was admitted
      // with: naming one now would count as a changed request.
      const named=consumer;
      if(!consumer&&(dryRun||!(keptReceipt&&(await request('/admission?id='+encodeURIComponent(id)).catch(()=>null))?.exists===true))) consumer='owner-digest';
      if(delivery===null) {
        // Why nothing is bound is said from the name the caller had, not from the one filled in here.
        const bound=defaultReturnBinding({consumer:named,callerWaiting:callerWaiting||keptReceipt?.caller_waiting===true||parsedArgs.has('--wait'),
          w2Return:parsedArgs.has('--w2-retain-seconds')||parsedArgs.has('--w2-accept-shorter-seconds')});
        delivery=keptReceipt?.delivery??bound.route??'none';
        bindingReason=delivery==='none'?bound.reason??RETURN_BINDING_OPTED_OUT:null;
      } else if(delivery==='none') bindingReason=(callerWaiting||keptReceipt?.caller_waiting===true)?RETURN_BINDING_WAITING:RETURN_BINDING_OPTED_OUT; // M-257: a waiting caller (e.g. native Tasks) did not opt out
      // Replays keep the original disposition. A fresh submit may arm only a terminal route known to its inspector.
      const keptWake=keptReceipt?.wake_intent;
      // A saved receipt alone does not prove admission (it is written before the send): a job the bridge does not know
      // is decided again, as is a requested route that differs from the sealed one. An admitted job, or one whose
      // admission cannot be checked, keeps its sealed disposition exactly.
      let knownAdmitted=null;
      if(keptReceipt&&!dryRun&&(keptWake||delivery.startsWith('resume:')||keptReceipt.delivery?.startsWith('resume:'))) {
        const admission=await request('/admission?id='+encodeURIComponent(id)).catch(()=>null);
        knownAdmitted=admission?.exists===true?true:admission?.exists===false?false:null;
      }
      if(knownAdmitted===false&&keptWake&&delivery===keptReceipt.delivery) delivery=keptWake.requested;
      if(keptReceipt&&knownAdmitted!==false&&(delivery===keptWake?.requested||delivery===keptReceipt.delivery)) {
        wakeIntent=keptWake??null; delivery=keptReceipt.delivery; bindingReason=keptWake?.reason??(delivery==='none'?bindingReason:null);
      } else if((!keptReceipt||knownAdmitted===false||delivery!==keptReceipt.delivery)&&delivery.startsWith('resume:')) {
        if(!dryRun&&delivery.startsWith('resume:claude:')) try { currentSession({dataDir:root}); } catch {}
        const decision=parsedArgs.has('--native-tasks')
          ?{route:'none',mode:'native_followed',reason:'native_follower_exclusive'}
          :wakeRouteDecision(delivery,{dataDir:root});
        if(decision.route==='none') {
          wakeIntent={requested:delivery,mode:decision.mode,reason:decision.reason};
          delivery='none'; bindingReason=decision.reason;
        }
      }
      // Guided order (v3 line 750): a home with no bridge and no worker hears the setup step before any requester refusal below.
      // A responding bridge is authoritative even if the CLI has no local profile. A retry with a saved receipt skips this.
      if(!dryRun&&!fs.existsSync(receiptPath(id))&&!workerSetup().configured&&!(await socketListening(socket)))await request('/status');
      // What will be done with the result. Contract version 2 refuses a job that says nothing; the bridge checks it again.
      const action=admissionAction(option('--action'),[1,2].includes(body.schema_version)?body.schema_version:1);
      if(parsedArgs.has('--defer-if-queued')&&!(Number.isSafeInteger(Number(option('--defer-if-queued')))&&Number(option('--defer-if-queued'))>=1)) throw new Error('--defer-if-queued requires a positive integer');
      for(const flag of ['--w2-retain-seconds','--w2-accept-shorter-seconds'])
        if(parsedArgs.values(flag).length>1)throw new Error('repeat W2 consent flags are not allowed');
      const requestedW2=parseW2SubmitConsent(id,{
        minimum:parsedArgs.has('--w2-retain-seconds')?option('--w2-retain-seconds'):undefined,
        shorter:parsedArgs.has('--w2-accept-shorter-seconds')?option('--w2-accept-shorter-seconds'):undefined,
      });
      function checkW2Cli(intent) {
        if(!intent)return;
        if(briefGiven)throw new Error('W2 opt-in requires --file or --stdin with a stable request_id for recovery');
        if(routing||revisesGiven||followsGiven||['--wait','--tool','--use-tool','--allow-main','--allow-scope-prune','--fix-scope'].some(flag=>parsedArgs.has(flag)))
          throw new Error('W2 return requires ordinary read-only work without waiting, routing or scope changes');
        assertW2OrdinarySubmission({assignment:body,delivery,review,caller_waiting:callerWaiting});
      }
      checkW2Cli(requestedW2);
      // Refuse a new local request before creating its durable owner receipt. The server repeats this check from its current
      // workers.json, so a stale CLI profile cannot authorize an assignment.
      let localWorkers=null;
      if(!dryRun&&!fs.existsSync(receiptPath(id))) {
        // A disconnected unconfigured home was already diagnosed before the requester checks above.
        const {workersFile,configured}=workerSetup();
        if(configured||body.inputs.length||routing||revisesGiven||followsGiven||afterGiven)localWorkers=workersFile;
      }
      if(localWorkers) {
        const policy=loadOwnerWorkers(localWorkers);
        policy.lenders=lenderRecord(defaultPath(home,'.config/dot-bridge'));
        // A new explicit worker name may differ in capitals, as on the server; follow-ups and revisions keep exact names.
        const freshExplicit=worker!==null&&worker!==undefined&&!routing&&!revisesGiven&&!followsGiven;
        // With no worker named, the bridge picks one the owner allowed: here it is enough that one of them is.
        const unnamed=(worker===null||worker===undefined)&&!routing&&!revisesGiven&&!followsGiven&&!policy.legacy&&ownWorkers(policy).length>1;
        const repoAsked=Array.isArray(body.inputs)?body.inputs.find(input=>typeof input?.github_repo==='string')?.github_repo:undefined;
        // A follow-up or correction without a worker is refused here; say which worker had the earlier job, if the bridge tells.
        const earlier=revisesGiven??followsGiven;
        if((worker===null||worker===undefined)&&earlier&&!routing&&!policy.legacy&&ownWorkers(policy).length>1) {
          let had;
          try { had=(await request('/get?id='+encodeURIComponent(earlier)+'&peek=1','GET',null,{'x-owner-capability':receipt(earlier).token})).target_worker; } catch {}
          if(policy.workers.has(had)&&(repoAsked===undefined||policy.allowsRepo(had,repoAsked))) throw earlierWorkerRefusal(policy,had,earlier);
        }
        // In a trial the user may name the connected agent, for any kind of job; the bridge decides (trial-agent.mjs).
        const agentName=!routing&&bridgeKnowsName(home,policy,worker);
        // This command says no itself, before anything is sent: whoever runs it (the steward) must be able to tell that from a lost answer.
        const refuse=error=>{ throw Object.assign(error,{local_code:'refused_before_send'}); };
        const chosen=()=>routing?.allowed_workers??(unnamed
          ?(repoAsked===undefined?ownWorkers(policy):ownWorkers(policy).filter(name=>policy.allowsRepo(name,repoAsked))).slice(0,1)
          :[(agentName?ownWorkers(policy)[0]:freshExplicit?submitFreshExplicitTarget(policy,worker):submitTarget(policy,worker??undefined))??'dot']);
        let targets; try { targets=chosen(); } catch(error) { refuse(error); }
        const inputs=body.inputs;
        if(unnamed&&!targets.length) refuse(new Error(`repository ${repoAsked} is not allowed for any worker; update one with dalan worker allow NAME OWNER/REPO`));
        for(const target of targets) {
          if(routing&&!policy.workers.has(target))throw new Error('unknown eligible worker '+target);
          if(Array.isArray(inputs)&&inputs.some(input=>input?.github_repo!==undefined)) {
            const repoName=inputs[0]?.github_repo;
            if(inputs.length!==1) throw new Error('one repository input per job; submit separate jobs for multiple repositories');
            if(typeof repoName!=='string'||!policy.allowsRepo(target,repoName)) refuse(new Error(`repository ${typeof repoName==='string'?repoName:'(invalid repository)'} is not allowed for worker "${target}"; update it with dalan worker allow ${target} OWNER/REPO, or choose another worker`));
          }
        }
      }
      const token=randomBytes(32).toString('hex');
      const write=()=>writeReceipt(id,token,JSON.stringify(body),delivery,review,background,{...given,source:given.source??'agent'},producerId(),routing,destinationRevisions,revisesGiven,followsGiven,callerWaiting,requestedW2,wakeIntent);
      let saved, previewHasReceipt=false;
      if(dryRun) {
        try {
          saved=receipt(id);
          // An ACP-derived token is not a journalled submit and has no saved body.
          previewHasReceipt=saved.acp!==true || saved.body!==undefined;
        }
        catch(error) { if(error.code!=='ENOENT') throw error; saved={request_id:id,token,delivery,background}; }
      } else saved=write();
      activeW2=reconcileW2SubmitConsent(id,requestedW2,dryRun&&!previewHasReceipt?null:saved);
      if ((!dryRun||previewHasReceipt) && callerWaiting && saved.token !== token && saved.caller_waiting !== true)
        throw Object.assign(new Error('--caller-waiting cannot be added to a saved request; reconcile the saved request before submitting a new request ID'), {local_code:'receipt_conflict'});
      callerWaiting ||= saved.caller_waiting === true;
      checkW2Cli(activeW2);
      if (callerWaiting && background) throw new Error('--caller-waiting cannot be combined with --background');
      if(!routing&&saved.routing) {routing=saved.routing;destinationRevisions=saved.destination_revisions??{};}
      let fresh=!dryRun&&saved.token===token;
      // Receipts written by earlier releases may carry the old spelling of a source; compare the normalized form.
      const savedMeta=()=>{ try { return normalizeMeta(saved.meta); } catch { return {}; } };
      const conflicts=(assignment=body)=>{ const savedDelivery=saved.delivery ?? (saved.thread ? `t3:${saved.thread}` : null);
        return JSON.stringify(canonical(saved.routing??null))!==JSON.stringify(canonical(routing))||JSON.stringify(canonical(saved.destination_revisions??{}))!==JSON.stringify(canonical(destinationRevisions))||JSON.stringify(canonical(JSON.parse(saved.body)))!==JSON.stringify(canonical(assignment))||savedDelivery!==delivery||!!saved.review!==review||!!saved.background!==background||metaFields.some(k=>savedMeta()[k]!=null&&given[k]!==null&&savedMeta()[k]!==given[k])||saved.revises!=null&&revisesGiven!==null&&saved.revises!==revisesGiven||followsGiven!==null&&(saved.follows??null)!==followsGiven; };
      const conflict=()=>Object.assign(new Error('request_id conflict with local receipt'),{local_code:'receipt_conflict'});
      // A refused submit stores no assignment, so its receipt guards nothing. Replace it instead of refusing a corrected retry.
      if(((dryRun&&previewHasReceipt)||(!dryRun&&activeW2))&&conflicts()) throw conflict();
      if(!dryRun&&conflicts()) {
        const admission=await request('/admission?id='+encodeURIComponent(id)).catch(()=>null);
        // Before corrections inherited scope, the requester filled in the whole repository. For an admitted job replay
        // that exact old body when today's correction only omits the default; the bridge still checks its full identity.
        const oldDefault={...body,scope_paths:['.']};
        if(admission?.exists===true&&revisesGiven!==null&&saved.revises===revisesGiven&&body.execution_scope==='implementation'&&
          body.scope_paths===undefined&&body.read_paths===undefined&&body.read_list===undefined&&!conflicts(oldDefault)) body=oldDefault;
        else {
          if(admission?.exists!==false) throw conflict();
          fs.unlinkSync(receiptPath(id));saved=write();fresh=saved.token===token;
          if(conflicts()) throw conflict();
        }
      }
      // A retry inherits what the receipt recorded for any flag it omits, so replaying a drainer request by hand stays one request.
      const meta=Object.fromEntries(metaFields.map(k=>[k,given[k]??savedMeta()[k]??(k==='source'?'agent':null)]));
      const revisesId=revisesGiven??saved.revises??null;
      const followsId=followsGiven??saved.follows??null;
      // The saved receipt keeps the push request, so a replay without the flag still sends it (R-199).
      // --tool FILE (repeatable): command tools the worker may call for this job. Reading and parsing happen here; the bridge validates.
      const toolFiles=parsedArgs.values('--tool');
      if(parsedArgs.has('--tool')&&toolFiles.some(f=>!f||f.startsWith('--'))) throw new Error('--tool requires the path of a tool definition file');
      const attachTools=toolFiles.map(f=>{ let text; try { text=fs.readFileSync(f,'utf8'); } catch(e) { throw jobFix(`cannot read the tool file ${JSON.stringify(f)}: ${e.code==='ENOENT'?'no such file':e.message}`,'check the path, then run the same dalan submit command again'); } try { return JSON.parse(text); } catch(e) { throw jobFix(`the tool file ${JSON.stringify(f)} is not valid JSON: ${e.message}`,'correct the JSON, then run the same dalan submit command again'); } });
      const useTools=parsedArgs.values('--use-tool');
      if(parsedArgs.has('--use-tool')&&useTools.some(n=>!n||n.startsWith('--'))) throw new Error('--use-tool requires the name of a saved tool (list them with: dalan tool saved)');
      if((attachTools.length||useTools.length)&&!worker) throw jobFix(`${attachTools.length?'--tool':'--use-tool'} needs --worker NAME: attached tools belong to one worker`,'add --worker NAME (the worker that should run the job)');
      const resultThread=dryRun?null:returnThread({consumer,delivery,optedOut:option('--deliver')==='none'}); // the T3 thread to tell when the result is ready
      const sendOnce=(timeoutMs=30000)=>request(dryRun?'/submit-preview':'/submit', 'POST', { ...(attachTools.length?{tools:attachTools}:{}), ...(useTools.length?{tool_names:useTools}:{}), ...(worker?{worker}:{}), ...(minutes===undefined?{}:{minutes}), ...(routing?{routing,destination_revisions:destinationRevisions}:{}), delivery, ...(consumer?{consumer}:{}), ...(resultThread?{requester_thread:resultThread}:{}), ...(bindingReason?{return_binding_reason:bindingReason}:{}), ...(action?{action}:{}), assignment: body, owner_token:saved.token, review, ...(background?{background:true}:{}), ...(callerWaiting?{caller_waiting:true}:{}), ...(parsedArgs.has('--wait')||parsedArgs.has('--consumer-waits')?{consumer_waits:true}:{}), ...(parsedArgs.has('--native-tasks')?{return_mode:'native_followed',return_route:'mcp-tasks'}:wakeIntent?.mode==='native_followed'&&!routing&&!requestedW2?{return_mode:'native_followed',return_route:'claude-transcript'}:{}), meta, ...(revisesId?{revises:{prior_id:revisesId,prior_token:receipt(revisesId).token}}:{}), ...(followsId?{follows:{prior_id:followsId,prior_token:receipt(followsId).token}}:{}), ...(afterGiven?{after:{prior_id:afterGiven,prior_token:receipt(afterGiven).token,...(parsedArgs.has('--pass-result')?{pass_result:true}:{}),...(parsedArgs.has('--on-failure')?{on_failure:option('--on-failure')}:{})}}:{}), ...(parsedArgs.has('--sensitive-scope-override')?{sensitive_scope_override:option('--sensitive-scope-override')}:{}), ...(parsedArgs.has('--allow-main')?{allow_main:true}:{}), ...(parsedArgs.has('--exclude-sensitive')||excludeSensitive?{exclude_sensitive:true}:{}), ...(execution?{execution}:{}), ...(requiredCapabilities?{required_capabilities:requiredCapabilities}:{}), ...(dryRun?{dry_run:true}:{...(refuseDefer?{refuse_defer:true}:{}),...(queueAnyway?{queue_anyway:true}:{})}), ...(parsedArgs.has('--defer-if-queued')?{defer_queued:Number(option('--defer-if-queued'))}:{}) },{...sentByHeader(),...entryRouteHeader(acpOwnerSecret(),process.env.DALAN_ENTRY_ROUTE==='mcp_stdio'?'mcp_stdio':'cli',id),...(parsedArgs.has('--allow-main')||attachTools.length?{'x-operator-key':operator()}:{})},timeoutMs);
      // No clear answer to a send: ask the bridge whether the job is there. When it is, the same request again returns the reply
      // that was lost; a request ID never makes a second job.
      const send=async()=>{
        const tell=line=>console.error(`dalan: ${line}`), fromMcp=process.env.DALAN_ENTRY_ROUTE==='mcp_stdio'; // an MCP call has a time limit of its own
        const waiting={tell,dryRun,...(fromMcp?{limitMs:60_000}:{})};
        if(dryRun) return sendThroughDownload(()=>sendOnce(),waiting);
        try { return await sendThroughDownload(()=>sendAfterClockStop(()=>sendOnce(),{tell}),waiting); }
        catch(error) {
          if(activeW2||error.repository_download||error.request_certainty!=='unconfirmed') throw error;
          error.arrived=await sendArrived(id);
          if(error.arrived!==true) throw error;
          // The stored job can be another one under the same ID; then that refusal is the answer.
          const reply=await sendOnce(10000).catch(again=>{ throw again.http_status===400&&/^request_id conflict/.test(again.message)?again:error; });
          console.error(`dalan: the first reply was lost; the job was sent once, as ${id}`);
          return reply;
        }
      };
      try {
        try { result=await send(); }
        catch(error) {
          // Default: refuse with the exact scope fix. The bridge's suggested_scope_paths (unknown scope paths dropped) are applied and the submit retried once only with --allow-scope-prune (--fix-scope is its old spelling).
          // The refused first submit stored nothing, so the same request_id and receipt stay valid.
          if(!(error.kind==='http'&&error.http_status===400&&error.suggested_scope_paths)) throw error;
          if(body.read_paths!==undefined||body.read_list!==undefined) {
            error.fix=['Correct the explicit read paths and scope_paths together in the assignment.'];
            throw error;
          }
          // The bridge answers without a leading ./ or a trailing /, so the entries are compared that way.
          const plain=p=>p.replace(/^\.\//,'').replace(/\/$/,'');
          const was=body.scope_paths||[], had=new Set(was.map(plain)), removed=was.filter(p=>!error.suggested_scope_paths.includes(plain(p)));
          // A newer CLI talking to an old server must never turn pruning into a scope expansion.
          if(!removed.length||error.suggested_scope_paths.some(p=>!had.has(plain(p)))) throw error;
          const change=`removed ${removed.join(', ')}`;
          if(!parsedArgs.has('--allow-scope-prune')&&!parsedArgs.has('--fix-scope')) {
            error.fix=[...(removed.length?[`remove these from scope_paths: ${removed.join(', ')} (not in the repository tree at the pinned revision; to have the job CREATE a new file, list it in output_paths instead)`]:[]),
              `corrected scope_paths: ${JSON.stringify(error.suggested_scope_paths)}`,
              'or rerun with --allow-scope-prune to let submit apply this scope change and retry once'];
            throw error;
          }
          body.scope_paths=error.suggested_scope_paths;
          console.error(`dalan: --allow-scope-prune: changed scope_paths (${change}) and retried once`);
          result=await send();
        }
      } catch(error) {
        if(error.repository_download) error.fix=['run the same command again; the download goes on meanwhile and keeps what it has'];
        if(dryRun&&error.kind==='http'&&error.http_status===404) throw new Error('bridge does not support the safe /submit-preview route; no submission was attempted');
        if(error.kind==='http'&&error.http_status===400&&!error.fix&&!error.verdict&&/^invalid assignment\b/.test(error.message)) error.fix=['correct the job, then run the same dalan submit command again',`a valid example: ${JOB_EXAMPLE_URL}`];
        if(!dryRun&&!activeW2&&error.refusal_code==='send_not_stored') { error.local_code='send_not_stored';if(error.github_failure) error.requester_advice=[notStoredAdvice(error.github_failure)];error.fix=[error.github_failure?notStoredAdvice(error.github_failure).fix:'wait a minute, then run the same dalan submit command again; if it fails three times, look with dalan doctor']; }
        else if(!dryRun&&!activeW2&&error.arrived===true) {
          delete error.request_certainty;
          Object.assign(error,{message:`The job was sent and Dalan has it, as ${id}. Only its reply was lost.`,fix:[`do not send it again; read it with: ${cli} get ${id}`]});
        } else if(!dryRun&&!activeW2&&error.request_certainty==='unconfirmed') Object.assign(error,{
          message:error.arrived===false?`Dalan gave no clear answer. The job is not there yet; it may still arrive, as ${id}.`
            :`Dalan does not answer. Whether the job arrived is not known; its ID is ${id}.`,
          fix:[`find out with: ${cli} get ${id}`,`to send it again, keep request_id ${id}: the same ID never makes a second job`]});
        if(activeW2&&error.request_certainty==='unconfirmed') {
          const recovery=`check original admission without resubmitting: ${cli} get ${id} --w2-admission`;
          error.fix=[recovery,...(Array.isArray(error.fix)?error.fix:[])];
          // Keep the receipt's local ID for human output; this does not change the JSON error envelope.
          if(!dryRun&&error.kind==='http') error.unconfirmedSubmit={id,recovery};
        }
        // Refused (400): the bridge stored nothing, so a receipt this call created goes too.
        if(fresh&&!activeW2&&error.kind==='http'&&error.arrived!==true&&error.request_certainty!=='unconfirmed'&&
          !error.requester_advice?.some(item=>item.code==='owner_access_unavailable')&&
          (error.http_status===400||error.http_status===409&&error.verdict==='defer')) try { fs.unlinkSync(receiptPath(id)); } catch {}
        // No answer came back, so the job may be there, and with it what was to be said about your files.
        if(error.arrived===true) for(const line of shared) process.stderr.write(line);
        else if(error.request_certainty==='unconfirmed') for(const line of shared) process.stderr.write(line.replace('carries your changes','MAY carry your changes'));
        throw error;
      }
      for(const line of shared) process.stderr.write(line);
      for(const w of result?.submission_warnings??[]) console.error(`dalan: WARNING: ${w?.message??w}`);
      if(execution==='none'&&body.execution_scope==='implementation'&&!review) console.error(`dalan: ${NONE_FOR_A_CHANGE}`);
      if(result?.worker_record?.note) console.error(`dalan: ${result.worker_record.note}`);
      if(result?.hand_over?.note) console.error(`dalan: ${result.hand_over.note}`);
      if(result?.automatic_draft?.note) console.error(`dalan: ${result.automatic_draft.note}`);
      if(result?.open_results?.note) console.error(`dalan: ${result.open_results.note}`);
      if(repeated&&result?.duplicate===true) { if(json) result={...result,already_sent:alreadySentNote(id,{typed:true})}; else console.error(`dalan: ${alreadySentNote(id,{typed:true})}`); }
      if(dryRun) { if(!json) console.error(formatVerdict(result)); process.exitCode=VERDICT_EXIT[result.verdict]??0; break; }
      // Only the human lines change, so only they ask: a worker that is listening takes the job with nothing to pass on.
      const pickup=!json&&!activeW2&&(parsedArgs.has('--wait')||briefGiven||delivery==='none')?await pickupOf(id,result):null;
      if(typeof result?.how_it_starts==='string') result.how_it_starts=ownStartLine(result.how_it_starts,dalanCommand());
      const handOff=pickup?.stopped?result.how_it_starts:pickup?.line??`Send your worker: ${workerPrompt(id)}`;
      // A person driving a worker by hand needs the ID while the wait runs. On a terminal the lines go to stdout; piped, they go to stderr so stdout stays the one JSON result.
      // The wait reply replaces the submit reply, so the target branch the job carries is shown here, before the wait (R-200).
      if(parsedArgs.has('--wait')&&!json) { (process.stdout.isTTY?console.log:console.error)(`Request ID: ${id}\n${handOff}${result&&Object.hasOwn(result,'target_branch')?`\n${targetBranchLine(result.target_branch,body.publication)}`:''}`); earlyId=true; }
      if(parsedArgs.has('--wait')&&!json&&result?.how_it_starts&&!pickup?.stopped) process.stderr.write(`dalan: ${result.how_it_starts}\n`);
      if(parsedArgs.has('--wait')) { result=await waitForAssignment(id,option('--timeout')); indexArtifacts(id,result);
      // The wait reply has no assignment or patch identity; one owner read (no read marker) supplies them.
      // On a terminal the same read gives the person the answer itself; a timeout has none.
      const shown=!json&&!activeW2&&process.stdout.isTTY; let job=null;
      if(result?.status==='finished'||shown&&result?.status!=='timeout') { try { const headers={'x-owner-capability':receipt(id).token}; job=await request('/get?id='+encodeURIComponent(id)+'&peek=1','GET',null,headers); if(result.status==='finished') job.verification_evidence=result.verification_evidence=await jobVerification(job,headers); } catch {} } waitOutput=true; process.exitCode=waitExitCode(result.status);
      if(shown) { result=job?formatGetSummary(job,{id,cli}):formatWaitLine(result,{id,cli,seconds:option('--timeout')===null?300:Number(option('--timeout'))}); plainOutput=true; break; }
      if(!json) waitTimeoutNote(id,result); }
      // Discovery labels are not capabilities. Report only the persisted, validated binding.
      const producer=typeof saved.producer==='string'&&producerPattern.test(saved.producer)?saved.producer:null;
      const binding=producer===null?'missing':producer!==producerId()?'different':'saved';
      const recovery={producer,get:`${cli} get ${id}${activeW2?' --w2-inbox':''}`,...(producer?{inbox:`${cli} inbox --producer ${producer}`}:{}),
        binding,wake:parsedArgs.has('--wait')?'wait_returned':delivery==='none'?'not_registered_by_this_submit':'delivery_destination',
        ...(result?.your_session?{result_waits:result.your_session}:delivery==='none'&&w2ReturnStatement(result?.return_record)?{result_waits:ownCommands(w2ReturnStatement(result.return_record))}:{})};
      if(json) result={...result,recovery,route_qualification:routeQualification(parseDelivery(delivery).mode)};
      // Human mode: one plain next step on stderr, so stdout stays the JSON document. --json carries the full recovery record.
      else if(activeW2)endNote=`W2 return: check the saved original request with ${recovery.get}`;
      else endNote=`${briefGiven&&!earlyId?`Request ID: ${id}\n${handOff}\n`:pickup&&!earlyId?`${handOff}\n`:''}Next: ${recovery.wake==='wait_returned'?`${result?.status==='finished'?'read the result':'see where the job stands'} with: ${recovery.get}`:recovery.wake==='delivery_destination'?`the result is bound to ${delivery}${delivery.startsWith('resume:')?' and also waits in your inbox, whether or not a turn starts there':''}; check it any time with: ${recovery.get}`:`${pickup?'wait for the result with:':'send your worker the job, then run:'} ${cli} wait ${id} (check it any time with: ${recovery.get})`}${recovery.inbox?`. List your jobs with: ${recovery.inbox}`:''}${recovery.result_waits?`. ${recovery.result_waits}`:''}${delivery==='none'&&result?.return_binding?.reason&&!result.your_session&&!activeW2?`. No session is bound to this result (${result.return_binding.reason}); it waits in your inbox`:''}`;
      // A retry, or a worker seen polling or subscribed, gets no line.
      if(!json&&!activeW2&&result?.how_it_starts&&!waitOutput&&!pickup?.stopped) endNote=`${result.how_it_starts}\n${endNote}`;
      // On a terminal, a person reads the output: show the human lines instead of the JSON receipt. Piped output stays
      // the JSON document, so scripts that read submit's standard output keep working; --json always prints it.
      if(!json&&!waitOutput&&typeof result?.prior_result_carried==='boolean') endNote=`Earlier result: ${result.prior_result_carried?'carried along':'not carried along'}.\n${endNote}`;
      // The receipt shows the target the job carries (M-509): the branch selected at submit, or that it has none.
      if(!json&&!waitOutput&&process.stdout.isTTY) { result=`Request ID: ${id}${briefGiven?`\n${handOff}`:''}${result&&Object.hasOwn(result,'target_branch')?`\n${targetBranchLine(result.target_branch,body.publication)}`:''}`; plainOutput=true; endNote=endNote.split('\n').filter(l=>!l.startsWith('Request ID: ')&&!l.startsWith('Send your worker: ')&&!(briefGiven&&l===handOff)).join('\n'); }
      break;
    }
    case 'get': {
      const w2=args.includes('--w2-inbox'), w2Report=args.includes('--w2-report'), w2Admission=args.includes('--w2-admission');
      // get reads one ID. A second ID, or any extra word, is refused before anything is read, so a person who pasted two
      // IDs does not take the first job's result for both. The --w2-* forms keep their own wording.
      // The commands it offers read as this one would have: --peek leaves a result unread.
      const named=args.indexOf('--consumer');
      const readAs=['--peek','--record-forge'].filter(flag=>args.includes(flag)).map(flag=>` ${flag}`).join('')+(named>=0&&args[named+1]?` --consumer ${quotePath(args[named+1])}`:'');
      const oneId=(extra,first)=>Object.assign(new Error(`get takes one ID; ${JSON.stringify(extra)} is an extra argument${extra===first?' (the same ID twice)':''}. `+
        `To read more than one job, run get once for each ID. See the options with: ${cli} get --help`),
        {fix:(extra!==first&&(existingRequestId.test(extra)||isAgentMessageId(extra))?[first,extra]:[first]).map(each=>`${cli} get ${quotePath(each)}${readAs}`)});
      const id=refuseUnknownOptions('get',{flags:['--json','--peek','--w2-inbox','--w2-report','--w2-admission','--record-forge'],values:['--consumer'],requestId:true,strictPositionals:true,
        extraPositional:w2||w2Report||w2Admission?undefined:oneId});
      if(!id) throw Object.assign(new Error(`get needs a request ID: ${cli} get REQUEST_ID (list your jobs with: ${cli} inbox --all)`),{fix:[findRecentJobs()]});
      if(args.includes('--record-forge')&&(w2Admission||w2Report||w2||id.startsWith('msg_'))) throw new Error('--record-forge needs an ordinary owner job');
      if(w2Admission) {
        if(id.startsWith('msg_')||w2||w2Report||args.includes('--peek'))throw new Error('usage: dalan get JOB_ID --w2-admission [--json]');
        const original=receipt(id);
        const consent=reconcileW2SubmitConsent(id,null,original);
        result=await readW2AdmissionViaOwner(request,id,original.token,consent);
        if(!json&&process.stdout.isTTY){result=formatW2Admission(result);plainOutput=true;}
        break;
      }
      if(w2Report) {
        if(id.startsWith('msg_')||w2||args.includes('--peek'))throw new Error('usage: dalan get JOB_ID --w2-report [--json]');
        const original=receipt(id);
        const consent=reconcileW2SubmitConsent(id,null,original);
        const exact=await readW2ReportViaOwner(request,(route,options)=>adminRequest(socket,route,options),id,original.token,consent);
        result=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(exact)); workerWords=true;
        break;
      }
      if(w2) {
        if(id.startsWith('msg_')||args.includes('--peek'))throw new Error('usage: dalan get JOB_ID --w2-inbox [--json]');
        const original=receipt(id);
        const consent=reconcileW2SubmitConsent(id,null,original);
        result=await readW2InboxViaOwner(request,id,original.token,consent);
        if(!json&&process.stdout.isTTY){result=formatW2Inbox(result);plainOutput=true;}
        break;
      }
      if(isAgentMessageId(id)) { // a message from an agent: opening it marks it read, --peek does not
        result=withAgentWords(await request('/agent-messages?id='+encodeURIComponent(id)+(args.includes('--peek')?'&peek=1':'&confirm=1'),'GET',null,{'x-operator-key':operator()}));
        // Only after the text is out: a command that dies before that leaves the message unread. An MCP server says it itself, once its reply is out.
        if(!args.includes('--peek')&&process.env.DALAN_ENTRY_ROUTE!=='mcp_stdio') afterOutput=()=>request('/agent-messages/'+encodeURIComponent(id)+'/handed','POST',{},{'x-operator-key':operator()});
        break;
      }
      const headers=getReadHeaders(id); result=await request('/get?id='+encodeURIComponent(id)+readerQuery({peek:Boolean(headers['x-operator-key'])||args.includes('--peek')}),'GET',null,headers); if(!id.startsWith('msg_')) { indexArtifacts(id,result); if(!headers['x-operator-key']) warnAnonymousRead(result); }
      if(!id.startsWith('msg_')&&result?.status==='finished') result.verification_evidence=await jobVerification(result,headers,{recordForge:args.includes('--record-forge')});
      // These notes accompany the existing owner read of this job.
      if (!id.startsWith('msg_') && headers['x-owner-capability']) Object.assign(result, afterJobFields(result, {id, cli}));
      // v3 W2b-32: a different session than the job recorded is reading it back; say the original did not resume.
      if(!id.startsWith('msg_')) { let reader=null; try { reader=currentSession({dataDir:root})?.session_id??null; } catch {}
        const notice=newSessionNotice(result?.delivery_mode,reader);
        if(notice) { result.session_notice=notice; if(!json) console.error(notice); } }
      // Human mode: one extra line on stderr so stdout stays the JSON document.
      if(!json&&result?.claim?.activity) { const a=result.claim.activity, age=a.last_tool_at?Math.max(0,Math.round((Date.now()-Date.parse(a.last_tool_at))/1000)):null;
        console.error(`worker activity: ${a.tool_calls} call${a.tool_calls===1?'':'s'}${a.last_tool?`, last ${a.last_tool} at ${a.last_tool_at.slice(11,19)}Z (${age<90?age+'s':age<5400?Math.round(age/60)+'m':Math.round(age/3600)+'h'} ago)`:''}${a.first_workspace_tool_at?'':', no workspace tool'}${a.last_tool_error?`, last error: ${a.last_tool_error}`:''}`); }
      // On a terminal, a person reads the output: show the short human view. Piped output stays the JSON document.
      if(!json&&!id.startsWith('msg_')&&process.stdout.isTTY) { result=formatGetSummary(result,{id,cli}); plainOutput=true; }
      else if(!json&&!id.startsWith('msg_')) endNote=formatGetEndNote(result,{id,cli});
      break; }
    case 'acknowledge-result': {
      const id=refuseUnknownOptions('acknowledge-result',{flags:['--json'],values:['--event','--receipt'],requestId:true}),
        event=option('--event'),reportReceipt=option('--receipt');
      if(!id||args.filter(arg=>arg!=='--json').length!==5||
        !/^[-\w]{1,128}$/.test(event??'')||!/^[-\w]{1,128}$/.test(reportReceipt??''))
        throw new Error('usage: dalan acknowledge-result ID --event EVENT_ID --receipt REPORT_RECEIPT_ID [--json]');
      const headers={'x-owner-capability':receipt(id).token};
      const row=await request('/get?id='+encodeURIComponent(id)+'&peek=1','GET',null,headers);
      if(row.status!=='finished'||row.owner_report_exact!==true||row.report?.receipt_id!==reportReceipt||
        row.result_delivery?.event_id!==event||row.result_delivery.report_receipt_id!==reportReceipt||
        !row.thread_id||!row.environment_id||row.delivery_mode!==`t3:${row.thread_id}`)
        throw new Error('result delivery not available for this request, event and receipt');
      result=await request('/result-ack','POST',{id,event_id:event,report_receipt_id:reportReceipt,
        thread_id:row.thread_id,environment_id:row.environment_id},headers);
      break;
    }
    case 'cancel-if-queued': {
      let id, key, jsonSeen=false;
      const usage='usage: dalan cancel-if-queued ID [--command-key KEY] [--json]';
      for(let i=0;i<args.length;i++) {
        const arg=args[i];
        if(arg==='--json') {
          if(jsonSeen)throw new Error(`duplicate --json; ${usage}`);
          jsonSeen=true;
        } else if(arg==='--command-key') {
          if(key!==undefined)throw new Error(`duplicate --command-key; ${usage}`);
          const value=args[++i];
          if(!value||!value.trim()||value.startsWith('-')||value.length>128)
            throw new Error(`--command-key requires a nonempty key of at most 128 characters; ${usage}`);
          key=value;
        } else if(!positionalRequestId(arg)||id!==undefined)throw new Error(usage);
        else id=arg;
      }
      if(!id)throw new Error(usage);
      const payload={id,...(key===undefined?{}:{command_key:key})};
      result=await request('/cancel-if-queued','POST',payload,{'x-owner-capability':receipt(id).token});
      break;
    }
    case 'artifact': { const artifactId=args[0],output=option('--output');if(!artifactId||!output) throw new Error('artifact requires ID --output PATH');result=await download(artifactId,output);break; }
    case 'delete': { const id=refuseUnknownOptions('delete',{flags:['--json'],requestId:true,multipleIds:true}); if(!id) throw new Error('delete requires request id'); if(args.filter(positionalRequestId).length>1) throw new Error(`delete takes one request ID, so nothing was deleted. Run it once for each job, for example: dalan delete ${id}`); result=await request('/delete','POST',{id},{'x-owner-capability':receipt(id).token}); if(!json&&result?.deleted) console.error('Deleted the stored result and notices; result files may remain if cleanup is pending. The original job text remains in the database and may remain in backups or requester receipts. To remove the service data, run dalan service uninstall and inspect and remove the folder it names. The worker’s provider may keep its own copy.'); break; }
    case 'cancel': { const {id,reason}=localCancelArguments(args); result=await request('/cancel','POST',{id,reason},{'x-owner-capability':receipt(id).token}); if(result?.unanswered_question?.note) console.error(`dalan: ${result.unanswered_question.note}`); break; }
    case 'desktop-notices': {
      if(args.length!==1||!['on','off'].includes(args[0]))throw new Error('usage: dalan desktop-notices on | off');
      const {setDesktopNotice}=await import('../src/desktop-result-notice.mjs');
      setDesktopNotice(defaultPath(home,'.config/dot-bridge'),args[0]==='on');
      result=`Desktop result notices: ${args[0]}.`; plainOutput=true; break;
    }
    case 'status': {
      if(supportMode) {
        if(!json||args.length!==2) throw new Error('usage: dalan status --support --json');
        try { result=supportStatus(await request('/status')); }
        catch { result=supportStatus(undefined,{unavailable:true}); process.exitCode=1; }
        break;
      }
      refuseUnknownOptions('status',{flags:['--json','--explain','--all'],values:['--request']});
      if(args.includes('--request')) {
        const id=option('--request');
        if(!positionalRequestId(id)||args.filter(arg=>arg!=='--json').length!==2)
          throw new Error('usage: dalan status --request ID [--json]');
        const row=await request('/get?id='+encodeURIComponent(id)+'&peek=1','GET',null,getReadHeaders(id));
        result={request_id:row.request_id,status:row.status,timing:row.timing??null,...(row.worker_published?.length?{worker_published:row.worker_published}:{})};
        break;
      }
      result = await request('/status');
      // Wake has one source, the bridge's /w2/wake/status, the same answer `dalan wake status` prints (R-26). If only
      // that request fails, say so in the wake block instead of a silent null set that reads as off and unpaired.
      const {wakeStatus}=await import('../src/wake-cli.mjs');
      let wake, operatorKey=null;
      try { operatorKey=operator(); } catch { wake={...wakeStatus(),reason:'operator_key_unavailable'}; }
      if(operatorKey!==null) {
        try { wake=wakeStatus(await request('/w2/wake/status','GET',null,{'x-operator-key':operatorKey},2000,true)); }
        catch { wake={...wakeStatus(),reason:'bridge_status_unavailable'}; }
      }
      if(json&&args.includes('--all')&&result.waiting_for_person?.count>0) {
        try {
          const full=await request('/owner-inbox/not-read?all=1','GET',null,{'x-operator-key':operator()});
          if(!Array.isArray(full.items)||full.items.length!==full.count) throw new Error('incomplete list');
          result={...result,waiting_for_person:full};
        } catch {
          result={...result,waiting_for_person:{...result.waiting_for_person,items_list_error:'Full unread list unavailable. Check the bridge and try again.'}};
          process.exitCode=1;
        }
      }
      result = {...result,caller_routes:(await import('../src/caller-route-status.mjs')).callerRoutes(undefined,{workers:result.configured_workers??Object.keys(result.by_worker??{})}),wake,trust:readTrustForHome(home)};
      if(operatorKey!==null&&process.env.DALAN_ENABLE_FORGE_OBSERVATION_RECORD==='1') {
        try { result.forge_verification=await request('/publication/forge-status','GET',null,{'x-operator-key':operatorKey},2000,true); }
        catch { /* Old, disabled or unavailable operator route: retain normal status. */ }
      }
      let recoveryLine='';
      if(result.desktop_result_notice?.enabled&&!result.desktop_result_notice.available) recoveryLine+='\nDesktop result notices unavailable: '+result.desktop_result_notice.reason+'.';
      else if(result.desktop_result_notice?.enabled&&['failed_or_unknown','outcome_unknown'].includes(result.desktop_result_notice.last_attempt)) recoveryLine+='\nDesktop result notice program failed or outcome uncertain; results remain in dalan inbox.';
      const native=nativeInboxReceipts(producerId());
      if(native.length) {
        const recovery=await readInboxPages(native,peekInboxPage,{budgetMs:500,hardCapMs:500});
        if(!recovery.legacy) {
          const available=buildInbox(recovery.states,'native').counts.finished_unread;
          result={...result,native_results_available:available,
            ...(recovery.partial_read?{native_recovery_partial:recovery.partial_read}:{})};
          if(available) recoveryLine+=`\n${available} unread native result(s) available (dalan inbox --all).`;
          if(recovery.partial_read) recoveryLine+='\nNative inbox scan incomplete (dalan inbox --all).';
        }
      }
      if (args.includes('--explain')) {
        let metrics = null;
        try { metrics = await request('/metrics'); if (!metrics?.window) metrics = null; } catch { /* an older bridge has no /metrics */ }
        const explanation = explainStatus(result) + '\n' + (metrics ? explainMetrics(metrics) : 'metrics=unavailable');
        if (json) result = { ...result, explanation, ...(metrics ? { metrics } : {}) };
        else { result = explanation+recoveryLine; plainOutput = true; }
      } else if (!json) { result = (args.includes('--all') ? formatStatusSummary : formatStatusScreen)(result, { home, url: bridgeOrigin(), trial: fs.existsSync(path.join(home, '.dalan-trial')), cli, elsewhere: dalanCommand(), envHome: process.env.DALAN_HOME })+recoveryLine; plainOutput = true; }
      break;
    }
    case 'run': {
      const usage='usage: dalan run list | get RUN_ID | tail RUN_ID [--offset N] [--lines N] [--wait MS] | files RUN_ID [PATH [--grep REGEX] [--offset N]] | cancel RUN_ID | purge [--json]';
      const rest=args.filter(a=>a!=='--json'), [action,id]=rest, headers={'x-operator-key':operator()};
      const flag=name=>{const i=rest.indexOf(name);return i<0?undefined:rest[i+1];};
      const q=params=>Object.entries(params).filter(([,v])=>v!==undefined).map(([k,v])=>`${k}=${encodeURIComponent(v)}`).join('&');
      const runId=/^[a-f0-9]{16}$/;
      if(action==='list'&&rest.length===1) { result=await request('/runs','GET',null,headers); if(!json) { result=result.runs.length?result.runs.map(r=>`${r.run_id} ${r.state.padEnd(10)} ${r.worker} ${r.tool} job ${r.request_id} ${r.output_bytes} bytes${r.exit?` exit ${r.exit.code??r.exit.signal}`:''}`).join('\n'):'no runs'; plainOutput=true; } }
      else if(action==='get'&&runId.test(id??'')) result=await request('/runs/get?'+q({id}),'GET',null,headers);
      else if(action==='tail'&&runId.test(id??'')) { result=await request('/runs/tail?'+q({id,offset:flag('--offset'),tail_lines:flag('--lines'),wait_ms:flag('--wait')}),'GET',null,headers); if(!json) { result=`${result.chunk}${result.chunk.endsWith('\n')||!result.chunk?'':'\n'}-- ${result.state}, next offset ${result.next_offset}${result.exit?`, exit ${result.exit.code??result.exit.signal}`:''}`; plainOutput=true; } }
      else if(action==='files'&&runId.test(id??'')) { const filePath=rest[2]&&!rest[2].startsWith('--')?rest[2]:undefined; result=await request('/runs/files?'+q({id,path:filePath,grep:flag('--grep'),offset:flag('--offset')}),'GET',null,headers); }
      else if(action==='cancel'&&runId.test(id??'')) result=await request('/runs/cancel','POST',{id},headers);
      else if(action==='purge'&&rest.length===1) result=await request('/runs/purge','POST',{},headers);
      else throw new Error(usage);
      break;
    }
    case 'tool': {
      const rest=args.filter(a=>a!=='--json'),[action,name,workerArg,...extra]=rest;
      const usage='usage: dalan tool add --file PATH | remove NAME | list | grant NAME WORKER [--for DURATION] [--scope-file PATH] | revoke NAME WORKER | save --file PATH | saved | unsave NAME [--json]\nT3 send approval: dalan tool grant t3_thread_send WORKER --for DURATION --scope-file PATH (both flags required).';
      const headers={'x-operator-key':operator()};
      if(action==='list'&&rest.length===1) result=await request('/tools','GET',null,headers);
      else if(action==='add'&&name==='--file'&&workerArg&&!extra.length) result=await request('/tools/add','POST',{spec:JSON.parse(fs.readFileSync(workerArg,'utf8'))},headers);
      else if(action==='remove'&&name&&workerArg===undefined) result=await request('/tools/remove','POST',{name},headers);
      else if(action==='grant'&&name&&workerArg) {
        const grant=parseToolGrantFlags(name,workerArg,extra,usage);
        result=await request('/tools/grant','POST',grant,headers);
      }
      else if(action==='revoke'&&name&&workerArg&&!extra.length) result=await request('/tools/revoke','POST',{name,worker:workerArg},headers);
      else if(action==='save'&&name==='--file'&&workerArg&&!extra.length) result=await request('/tools/save','POST',{spec:JSON.parse(fs.readFileSync(workerArg,'utf8'))},headers);
      else if(action==='saved'&&rest.length===1) result=await request('/tools/saved','GET',null,headers);
      else if(action==='unsave'&&name&&workerArg===undefined) result=await request('/tools/unsave','POST',{name},headers);
      else throw new Error(usage);
      if(!json&&action==='saved') { result=result.tools.length?result.tools.map(t=>`${t.name} [${t.class}] ${t.description}`).join('\n'):'no saved tools (save one with: dalan tool save --file PATH)'; plainOutput=true; }
      if(!json&&action==='list') { result=result.tools.length?result.tools.map(t=>`${t.name} [${t.class}${t.read_only_declaration?', declared read-only; not executable':''}${t.enabled?'':', disabled'}] ${t.schema_hash.slice(0,12)} workers: ${t.workers.join(', ')||'none'}${t.grants?.length?` grants: ${t.grants.map(g=>`${g.worker} granted ${g.granted_at} age ${g.age_seconds}s expires ${g.expires_at??'never'}${g.expired?' (expired)':''}`).join('; ')}`:''}${t.uncertain?`, ${t.uncertain} message(s) may have been delivered and are not retried`:''}`).join('\n'):'no registered tools'; plainOutput=true; }
      break;
    }
    case 'recent-jobs': {
      const options=recentJobCliOptions(args), {items,partial,warning}=recentReceiptProofs(receipts);
      result=items.length?await request('/owner-recent-jobs','POST',{...options,items}):{jobs:[]};
      if(partial) result={...result,partial:true,warning};
      if(!json&&process.stdout.isTTY) {
        result=(result.jobs.map(job=>[job.request_id,job.waiting_on_answer?`${job.status}, ${job.waiting_on_answer.message}`:job.status,job.worker??'-',job.created_at,`target: ${recentJobTargetText(job)}`,job.summary??''].join('  ')).join('\n')||'No matching jobs with a recent receipt in this home.')+(partial?`\nWarning: ${warning}`:'');
        plainOutput=true;
      }
      break;
    }
    case 'listen': {
      refuseParsedUnknown('listen');
      if(parsedArgs.positionals.length || parsedArgs.values('--timeout').length>1) throw new Error('usage: dalan listen [--timeout SECONDS] [--json]');
      const {listenOnce}=await import('../src/agent-doors.mjs');
      const notice=await listenOnce(Number(option('--timeout')??3600));
      if(!notice) process.exitCode=3;
      if(!json) { if(notice) console.log(terminalSafe(notice)); return; }
      result={notice};
      break;
    }
    case 'inbox': { result=await inbox();
      if('notice' in result&&!json) { if(result.notice) console.log(result.notice); return; }
      if(!json&&result.inbox_stream_error) process.exitCode=1;
      // An interactive inbox is laid out for the terminal's width; piped text keeps one line per item.
      if(!json) { result='marked' in result?`marked ${result.marked} read${result.unknown?` (${result.unknown.length} not owned: ${result.unknown.join(', ')})`:''}`:'repository' in result?ownCommands(terminalSafe(formatUnread(result))):formatInbox(result,line=>ownCommands(line.replace(/^start the runner again: dalan /,()=>`start the runner again: ${dalanCommand()} `)),
        {width:process.stdout.isTTY?process.stdout.columns:undefined}); plainOutput=true; } break; }
    case 'wait': { refuseParsedUnknown('wait'); const [id]=parsedArgs.positionals;
      if(parsedArgs.has('--drained')&&parsedArgs.positionals.length) throw new Error('wait --drained takes no request ID');
      const forChecks=parsedArgs.has('--for-checks'), checkMs=option('--timeout-ms');
      if(forChecks&&parsedArgs.has('--drained') || checkMs!==null&&(!forChecks||!/^\d+$/.test(checkMs)||Number(checkMs)<1||Number(checkMs)>FORGE_FOLLOW_MAX_MS))
        throw new Error('--timeout-ms needs --for-checks and a bound of 1 ms to 2 hours; --drained cannot follow checks');
      if(!parsedArgs.has('--drained')) {
        for(const flag of ['--producer-thread','--max-claimed','--max-queued'])
          if(parsedArgs.has(flag)) throw new Error(`${flag} needs --drained`);
      }
      if(parsedArgs.has('--drained')) { result=await waitDrained(); waitOutput=true; process.exitCode=drainedExitCodes[result.status]; break; }
      if(parsedArgs.positionals.length>1) {
        if(forChecks) throw new Error('--for-checks takes one request ID');
        const {exitCode,...summary}=await waitForSeveral(parsedArgs.positionals,option('--timeout'));
        result=summary; waitOutput=true; process.exitCode=exitCode;
        endNote=`dalan: read each finished or cancelled job with: ${cli} get ID${summary.open.length?`. Still open: ${cli} wait ${summary.open.join(' ')}`:''}`;
        break;
      }
      if(!id) throw Object.assign(new Error(`wait needs a request ID: ${cli} wait REQUEST_ID (list your jobs with: ${cli} inbox --all)`),{fix:[findRecentJobs()]}); result=await waitForAssignment(id,option('--timeout')); indexArtifacts(id,result);
      // The wait reply has no assignment or patch identity; one owner read (no read marker) supplies them.
      if(result?.status==='finished') { try {
        const headers={'x-owner-capability':receipt(id).token};
        const job=await request('/get?id='+encodeURIComponent(id)+'&peek=1','GET',null,headers);
        if (matchingFinishedReply(job, result, id)) {
          const fields = afterJobFields(job, {id, cli, offerDecision: result.decision_open === true});
          Object.assign(result, fields);
        }
        if(forChecks) {
          result.forge_follow=await ownerForge(job,headers)?.follow(checkMs===null?{}:{timeoutMs:Number(checkMs)})
            ??{state:'not_run',reason:'forge_observation_route_unavailable'};
          // Show bridge evidence independently without starting a fallback forge subprocess afterward.
          result.verification_evidence=verificationEvidence(job);
        } else result.verification_evidence=await jobVerification(job,headers);
      } catch(error) {if(forChecks)result.forge_follow={state:'not_run',reason:forgeObservationRouteMissing(error)?error.code:'forge_ci_unreadable'};} } waitOutput=true; process.exitCode=result.forge_follow?.reason==='forge_follow_timeout'?2:result.forge_follow?.state==='failed'?1:waitExitCode(result.status); if(!forChecks&&!json&&process.stdout.isTTY) { result=formatWaitLine(result,{id,cli,seconds:option('--timeout')===null?300:Number(option('--timeout'))}); plainOutput=true; } else if(!json) { waitTimeoutNote(id,result); endNote=afterJobNote(result); } break; }
    case 'note': {
      const stdinCount=args.filter(a=>a==='--stdin').length;
      const [id,...parts]=args.filter(a=>!['--json','--stdin'].includes(a));
      if((id&&!positionalRequestId(id))||parts.some(a=>a.startsWith('-'))) throw Object.assign(new Error('note accepts only --json and --stdin as options'),id&&positionalRequestId(id)?{fix:[`if the text itself starts with a dash, send it on standard input: printf '%s' 'TEXT' | ${cli} note ${id} --stdin`]}:{});
      if(!id||stdinCount>1||(stdinCount&&parts.length)||(!stdinCount&&!parts.join(' '))) throw new Error('note requires request id and exactly one of text or --stdin');
      const text=stdinCount?await readAnswerStdin(process.stdin,{kind:'note',maxBytes:submissionLimits.note}):parts.join(' ');
      result=await request('/note','POST',{id,text},{'x-owner-capability':receipt(id).token});
      if(!json&&process.stdout.isTTY) endNote=`Note queued for the worker on ${id}; read not confirmed.`;
      break;
    }
    case 'questions': { const ids=args.filter(a=>a!=='--json');if(ids.length!==1||!existingRequestId.test(ids[0])) throw new Error('questions requires one request id (optional --json)');result=await request('/questions?id='+encodeURIComponent(ids[0]),'GET',null,{'x-owner-capability':receipt(ids[0]).token});result=ownerQuestionCommands(result,ids[0]);break; }
    case 'answer': {
      if(args.some((a,i)=>a.startsWith('-')&&!['--json','--stdin'].includes(a)&&!(i===0&&existingRequestId.test(a)))) throw new Error('answer accepts only --json and --stdin as options');
      const stdinCount=args.filter(a=>a==='--stdin').length;
      const [id,questionId,...parts]=args.filter(a=>!['--json','--stdin'].includes(a));
      if(!id||!questionId||stdinCount>1||(stdinCount&&parts.length)||(!stdinCount&&!parts.join(' ')))
        throw new Error('answer requires request id, question id and exactly one of text or --stdin');
      const text=stdinCount ? await readAnswerStdin(process.stdin) : parts.join(' ');
      // Every answer goes through the journal: the key and expected revision are saved before the first send, so a crash or a lost reply is retried with the same envelope.
      const owner=()=>({'x-owner-capability':receipt(id).token});
      const questionPath='/questions?id='+encodeURIComponent(id);
      const unavailable=()=>new Error(`Question ${questionId} is no longer answerable.`);
      let listing;
      try { listing=await request(questionPath,'GET',null,owner()); }
      catch(error) { if([401,403,404,410].includes(error.http_status)) throw unavailable(); throw error; }
      if(listing?.available===false||!Array.isArray(listing?.questions)||!listing.questions.some(q=>q?.question_id===questionId))throw unavailable();
      result=await answerThroughJournal({receiptsDir:receipts,job:id,questionId,text,returnStale:true,
        readRevision:async()=>{const got=await request('/get?id='+encodeURIComponent(id)+'&peek=1','GET',null,owner());return Number.isSafeInteger(got.protocol_revision)?got.protocol_revision:null;},
        // v3 W2.3: the requester tool sets DALAN_ANSWERED_BY=model for its model caller; the bridge then needs opt-in, budget and exact authority.
        post:envelope=>request('/answer','POST',process.env.DALAN_ANSWERED_BY==='model'
          ?{...envelope,answered_by:'model',authority:{request_id:id,question_id:questionId,epoch:listing.questions.find(q=>q.question_id===questionId).epoch,
            answer_digest:createHash('sha256').update(text).digest('hex')}}:envelope,owner(),ANSWER_TIMEOUT_MS),
        readQuestion:async()=>ownerQuestionReadback(await request(questionPath,'GET',null,owner()),id,questionId)});
      break; }
    case 'decline': {
      const usage='usage: dalan decline ID QUESTION_ID [--json]', rest=args.filter(a=>a!=='--json');
      if(rest.length!==2||!positionalRequestId(rest[0])||!rest[1]||rest[1].startsWith('-')) throw new Error(usage);
      const [id,questionId]=rest;
      result=await request('/continuing/decline','POST',{id,question_id:questionId},{'x-owner-capability':receipt(id).token});
      break; }
    case 'tell': {
      const worker=option('--worker'), work=option('--work'), reply=option('--reply');
      if((parsedArgs.has('--worker')&&!worker)||(parsedArgs.has('--work')&&!work)||(parsedArgs.has('--reply')&&!reply)) throw new Error('tell options require a value');
      const rest=parsedArgs.positionals;
      if(parsedArgs.unknown.length||parsedArgs.has('--help')||parsedArgs.has('-h')||rest.some(arg=>arg.startsWith('-'))) throw new Error('tell accepts --worker NAME, --work ID, --reply MESSAGE_ID, --stdin and --json');
      if(reply&&(worker||work)) throw new Error('--reply goes to the agent that wrote the message; leave out --worker and --work');
      if(reply&&!isAgentMessageId(reply)) throw new Error(`--reply needs the ID of a message from an agent (amsg_...); see: ${cli} inbox`);
      const stdinCount=parsedArgs.values('--stdin').length;
      if(stdinCount>1||(stdinCount&&rest.length)||(!stdinCount&&!rest.join(' '))) throw new Error('tell requires exactly one of text or --stdin');
      const text=stdinCount?await readAnswerStdin(process.stdin,{kind:'tell',maxBytes:4096,allowWhitespace:true}):rest.join(' ');
      const headers=work?{'x-owner-capability':receipt(work).token}:{};
      result=await request('/tell','POST',{text,...(worker?{worker}:{}),...(work?{request_id:work}:{}),...(reply?{in_reply_to:reply}:{})},headers);
      if(!parsedArgs.has('--json')&&process.stdout.isTTY) endNote=`Message queued for ${worker??(work?`the worker on ${work}`:reply?'the agent who wrote the message':'the selected worker')}; read not confirmed.`;
      if(!parsedArgs.has('--json')&&result?.unread?.count>1) process.stderr.write(`This worker has ${result.unread.count} unread messages, this one included. The oldest waits since ${result.unread.oldest_at}.\n`);
      break;
    }
    case 'untell': { const worker=option('--worker'),rest=parsedArgs.positionals;if(parsedArgs.has('--worker')&&!worker)throw new Error('--worker requires a name');if(parsedArgs.unknown.length||rest.length!==1||rest[0].startsWith('-')) throw new Error('untell requires message ID (optional --worker NAME, --json)');result=await request('/untell','POST',{message_id:rest[0],...(worker?{worker}:{})});break; }
    case 'audit': { const since=option('--since'); result=await request('/audit'+(since?'?since='+encodeURIComponent(since):''),'GET',null,{'x-operator-key':operator()}); break; }
    case 'pause': {
      const asked={};
      for(let i=0;i<args.length;i++) {
        const arg=args[i], name=arg.slice(2);
        if(arg==='--json') continue;
        if(!['--reason','--for','--until'].includes(arg)) throw new Error('pause accepts only --reason TEXT, --for 30m (or 2h), --until TIME and --json');
        if(Object.hasOwn(asked,name)) throw new Error(`pause: repeated option ${arg}`);
        const value=args[++i];
        if(!value||value.startsWith('--')) throw new Error(`${arg} requires a value`);
        asked[name]=value;
      }
      if(!asked.reason) throw new Error('pause requires --reason');
      result=await request('/pause','POST',asked,{'x-operator-key':operator()});
      if(result?.paused===true&&!result.until) process.stderr.write('The running Dalan service is older than this command and does not know an end: this pause lasts until you run dalan resume.\n');
      break;
    }
    case 'break': {
      const selection={}, seen=new Set();
      let clear=false;
      for(let i=0;i<args.length;i++) {
        const arg=args[i];
        if(seen.has(arg)) throw new Error(`break: repeated option ${arg}`);
        seen.add(arg);
        if(arg==='--json') continue;
        if(arg==='--clear') { clear=true;continue; }
        if(!['--worker','--reason','--since'].includes(arg)) throw new Error('break accepts only --worker NAME, --reason TEXT, --since RFC3339, --clear and --json');
        const value=args[++i];
        if(!value||value.startsWith('--')) throw new Error(arg==='--since'?'--since requires an RFC 3339 time':`${arg} requires a value`);
        selection[arg.slice(2)]=value;
      }
      if(clear&&(selection.reason||selection.since)) throw new Error('break --clear takes no --reason or --since');
      if(!clear&&!selection.reason) throw new Error('break requires --reason TEXT (or --clear)');
      result=await request('/break','POST',{...selection,...(clear?{clear:true}:{})},{'x-operator-key':operator()}); break;
    }
    case 'learned': {
      if(args.some(a=>!['--json','--clear'].includes(a))) throw new Error('learned accepts only --clear and --json');
      result=args.includes('--clear')?await request('/learned','POST',{clear:true},{'x-operator-key':operator()}):await request('/learned','GET',null,{'x-operator-key':operator()}); break;
    }
    case 'breaks': {
      const rest=args.filter(a=>a!=='--json');
      if(rest.length&&(rest.length!==2||rest[0]!=='--worker'||!rest[1]||rest[1].startsWith('--'))) throw new Error('breaks accepts only --worker NAME and --json');
      result=await request('/breaks'+(rest.length?'?worker='+encodeURIComponent(rest[1]):''),'GET',null,{'x-operator-key':operator()}); break;
    }
    case 'break-usage-backfill': {
      if(args.some((a,i)=>a.startsWith('--')&&!['--json','--id','--log'].includes(a)&&!['--id','--log'].includes(args[i-1]))) throw new Error('break-usage-backfill accepts only --id N, --log PATH and --json');
      const breakId=Number(option('--id')), logFile=option('--log')??defaultPath(home,'.local/state/dot-bridge/requests.jsonl');
      if(!Number.isInteger(breakId)||breakId<1) throw new Error('break-usage-backfill requires --id N');
      if(args.includes('--log')&&(!option('--log')||option('--log').startsWith('--'))) throw new Error('--log requires a path');
      const key=operator(), target=(await request(`/breaks?worker=${LEGACY_PROFILE.resolve()}`,'GET',null,{'x-operator-key':key})).breaks.find(b=>b.id===breakId);
      if(!target) throw new Error(`break ${breakId} not found`);
      const scanned=await requestLogUsage(logFile,Date.parse(target.since));
      result={...await request('/break-usage-backfill','POST',{id:breakId,since:target.since,windows:scanned.windows},{'x-operator-key':key}),log:scanned.log};
      break;
    }
    case 'resume': result=await request('/resume','POST',{}, {'x-operator-key':operator()}); break;
    case 'quiesce': {
      const modes=args.filter(x=>x!=='--json'&&!x.startsWith('-')),mode=modes[0];
      if(modes.length!==1||!['on','off','status','drain','seal'].includes(mode)||args.some(x=>x.startsWith('-')&&x!=='--json'&&!(x==='--stop-checks'&&mode==='drain')))
        throw new Error('quiesce takes on, off, status, drain (optional --stop-checks) or seal (optional --json)');
      const phase=mode==='drain'?'draining':mode==='seal'?'sealed':null;
      const headers={'x-operator-key':operator()};
      result=mode==='status'?await request('/quiesce','GET',null,headers):
        await request('/quiesce','POST',{on:mode!=='off',...(phase?{phase}:{}),...(args.includes('--stop-checks')?{stop_checks:true}:{})},headers);
      break;
    }
    case 'pool': {
      // W1 pool cap K (owner only): show K, charges, the enrolled tenant and the generation each write must name.
      const [sub,...rest]=args.filter(a=>a!=='--json'), headers={'x-operator-key':operator()};
      const generation=()=>{ const i=rest.indexOf('--generation'), n=Number(rest[i+1]); if(i<0||!/^\d+$/.test(rest[i+1]??'')) throw new Error('pool writes require --generation N from dalan pool show'); rest.splice(i,2); return n; };
      const count=(value,name)=>{ if(!/^\d+$/.test(value??'')) throw new Error(`${name} must be a whole number`); return Number(value); };
      if(sub==='show'&&!rest.length) {
        result=await request('/pool','GET',null,headers);
        const inactive=result.w1_live===false?' [recorded, not in force: the W1 go-live switch is off]':'';
        const widths=new Map((result.route_widths??[]).map(w=>[w.worker,w])),starts=new Map((result.route_pending_starts??[]).map(w=>[w.worker,w]));
        if(!json) { result=result.pools.map(p=>`${p.pool}: K=${p.cap_k} (${p.cap_k_source==='configured'?'set by the owner':'the worker job limit'}) charged=${p.charges}${p.over_cap?' (over cap: fresh grants refused)':''} generation=${p.generation}${p.recorded?'':' (default, not yet recorded)'}${(w=>w?`\n  route width: ${w.effective_width??w.width} per poll${inactive} (${w.installation_qualification==='unqualified'?`installation unqualified; owner ceiling ${w.width}: ${w.evidence}`:w.source==='record'?`owner record: ${w.evidence}`:'default, no record'}) width-generation=${w.generation}\n  pending-start: ${(s=>s?.qualified?`${s.pending_start_ms} ms${inactive} (owner record: ${s.evidence})`:'unqualified (the bridge-wide start bound applies)')(starts.get(p.pool))}`:'')(widths.get(p.pool))}${(a=>a?`\n  seat accounting: ${Object.entries(a.counts).filter(([,n])=>n).map(([k,n])=>`${k.replace(/_/g,' ')} ${n}`).join(', ')||'no claims'}${a.unaccounted.length?` (UNACCOUNTED, report this: ${a.unaccounted.join(', ')})`:''}${a.unmarked.length?` (unmarked, written before the disclosure mark: ${a.unmarked.length})`:''}`:'')(p.charge_accounting)}\n  tenant: ${p.tenants.map(t=>`${t.tenant}${t.cap_c_recorded===null?'':` (C_t ${t.cap_c_recorded} recorded, not in force)`}`).join(', ')}`).join('\n'); plainOutput=true; }
      } else if(sub==='set-cap') { const g=generation(); if(rest.length!==2) throw new Error('usage: dalan pool set-cap WORKER K|live --generation N'); result=await request('/pool','POST',{op:'set_cap',pool:rest[0],cap_k:rest[1]==='live'?null:count(rest[1],'K'),generation:g},headers); }
      else if(sub==='set-width') {
        // W1-03: how many jobs one poll of this worker's route may start. "default" removes the record (width 1).
        const g=generation(), i=rest.indexOf('--evidence'); const evidence=i<0?undefined:rest[i+1]; if(i>=0) rest.splice(i,2);
        if(rest.length!==2) throw new Error('usage: dalan pool set-width WORKER N|default --evidence "why" --generation N');
        result=await request('/pool','POST',{op:'set_width',pool:rest[0],width:rest[1]==='default'?null:count(rest[1],'width'),evidence,generation:g},headers);
      }
      else if(sub==='set-start') {
        // W1-17: the route's pending-start bound in milliseconds (at most 90000). "default" returns the route to the bridge-wide start bound.
        const g=generation(), i=rest.indexOf('--evidence'); const evidence=i<0?undefined:rest[i+1]; if(i>=0) rest.splice(i,2);
        if(rest.length!==2) throw new Error('usage: dalan pool set-start WORKER MS|default --evidence "why" --generation N');
        result=await request('/pool','POST',{op:'set_pending_start',pool:rest[0],pending_start_ms:rest[1]==='default'?null:count(rest[1],'MS'),evidence,generation:g},headers);
      }
      else if(sub==='enroll-tenant') { const g=generation(), i=rest.indexOf('--cap'); const cap=i<0?null:count(rest[i+1],'--cap'); if(i>=0) rest.splice(i,2); if(rest.length!==2) throw new Error('usage: dalan pool enroll-tenant WORKER TENANT [--cap C] --generation N'); result=await request('/pool','POST',{op:'enroll_tenant',pool:rest[0],tenant:rest[1],cap_c:cap,generation:g},headers); }
      else throw new Error('pool takes show, set-cap WORKER K|live, set-width WORKER N|default --evidence TEXT, set-start WORKER MS|default --evidence TEXT or enroll-tenant WORKER TENANT [--cap C], with --generation N for writes (optional --json)');
      break;
    }
    case 'settlement': {
      const sargs=args.filter(a=>a!=='--json'), action=sargs[0];
      if(action==='ack'){ if(sargs.length!==2||!/^inc_[0-9a-f-]{36}$/.test(sargs[1])) throw new Error('settlement ack requires one incident id (inc_...)'); }
      else if(['reconcile','attest-unable'].includes(action)){ if(sargs.length!==2||!existingRequestId.test(sargs[1])) throw new Error(`settlement ${action} requires one request id`); }
      else if(!['attest-clock','reconcile-version'].includes(action)||sargs.length!==1) throw new Error('settlement requires ack INCIDENT_ID, attest-clock, reconcile-version, reconcile REQUEST_ID or attest-unable REQUEST_ID');
      result=await request('/settlement','POST',{action,...(action==='ack'?{incident_id:sargs[1]}:['reconcile','attest-unable'].includes(action)?{request_id:sargs[1]}:{})},{'x-operator-key':operator()}); break;
    }
    case 'input': {
      const [action,artifactId,...extra]=args.filter(a=>a!=='--json');
      if(!['revoke','regrant'].includes(action)||extra.length||!/^[-\w]{8,128}$/.test(artifactId??'')) throw new Error('usage: dalan input revoke ARTIFACT_ID | dalan input regrant ARTIFACT_ID [--json]');
      result=await request('/inputs','POST',{action,artifact_id:artifactId},{'x-operator-key':operator()}); break;
    }
    case 'claims': { if(args.some(a=>a!=='--json')) throw new Error('claims accepts only --json'); result=await request('/claims','GET',null,{'x-operator-key':operator()}); break; }
    case 'retire': {
      // v3 W1.2 explicit retirement of one held charge (owner only; off by default).
      const headers={'x-operator-key':operator()},sub=args[0],int=name=>{const v=option(name);if(v===null)return undefined;if(!/^\d+$/.test(v))throw new Error(`${name} requires a whole number`);return Number(v);};
      if(sub==='list') { if(args.slice(1).some(a=>a!=='--json')) throw new Error('retire list accepts only --json'); result=await request('/retire/reviews','GET',null,headers); }
      else if(sub==='decide') {
        const reviewId=args[1]; if(!reviewId||reviewId.startsWith('-')) throw new Error('usage: dalan retire decide REVIEW_ID --generation N');
        const generation=int('--generation'); if(generation===undefined) throw new Error('retire decide requires --generation (see dalan retire policy show --pool WORKER)');
        result=await request('/retire/decide','POST',{review_id:reviewId,generation},headers);
      } else if(sub==='relink') {
        const reviewId=args[1]; if(!reviewId||reviewId.startsWith('-')||!option('--reason')) throw new Error('usage: dalan retire relink REVIEW_ID --reason new_evidence|late_consent|cooling_completed');
        result=await request('/retire/relink','POST',{review_id:reviewId,reason:option('--reason')},headers);
      } else if(sub==='policy'&&args[1]==='show') {
        const pool=option('--pool'); if(!pool) throw new Error('usage: dalan retire policy show --pool WORKER');
        result=await request(`/retire/policy?pool=${encodeURIComponent(pool)}`,'GET',null,headers);
      } else if(sub==='policy'&&args[1]==='set') {
        const pool=option('--pool'),generation=int('--generation');
        if(!pool||generation===undefined) throw new Error('usage: dalan retire policy set --pool WORKER --generation N [--enabled true|false] [--cooling-ms MS] [--review-ms MS] [--allowance-per-24h N] [--max-pending N] [--require-physical-headroom true|false]');
        const bool=name=>{const v=option(name);if(v===null)return undefined;if(v!=='true'&&v!=='false')throw new Error(`${name} takes true or false`);return v==='true';};
        const fields={enabled:bool('--enabled'),require_physical_headroom:bool('--require-physical-headroom'),cooling_ms:int('--cooling-ms'),review_ms:int('--review-ms'),allowance_per_24h:int('--allowance-per-24h'),max_pending:int('--max-pending')};
        result=await request('/retire/policy','POST',{pool,generation,...Object.fromEntries(Object.entries(fields).filter(([,v])=>v!==undefined))},headers);
      } else throw new Error('usage: dalan retire list|decide|relink|policy show|policy set');
      break;
    }
    case 'abandon': { const id=args[0]; if(!positionalRequestId(id)) throw new Error('abandon requires request id'); if(args.includes('--reason')&&!option('--reason')) throw new Error('--reason requires text'); result=await request('/abandon','POST',{id,...(args.includes('--reason')?{reason:option('--reason')}:{})},{'x-operator-key':operator()}); break; }
    case 'accept': case 'reject': { refuseParsedUnknown(command); const [id]=parsedArgs.positionals; if(parsedArgs.tokens[0]!==id||parsedArgs.positionals.length!==1||!id||!existingRequestId.test(id)) throw new Error(`${command} requires request id`); if(parsedArgs.has('--note')&&!option('--note')) throw new Error('--note requires text');
      if(parsedArgs.has('--actor-kind')&&!option('--actor-kind')) throw new Error('--actor-kind requires a value'); if(parsedArgs.has('--expected-result-digest')&&!option('--expected-result-digest')) throw new Error('--expected-result-digest requires a digest'); result=await request(`/${command}`,'POST',{id,...(parsedArgs.has('--note')?{note:option('--note')}:{}),...(parsedArgs.has('--actor-kind')?{actor_kind:option('--actor-kind')}:{}),...(parsedArgs.has('--expected-result-digest')?{expected_result_digest:option('--expected-result-digest')}:{})},{'x-owner-capability':receipt(id).token}); break; }
    case 'decide': {
      refuseParsedUnknown(command); const [id,decision]=parsedArgs.positionals; if(parsedArgs.tokens[0]!==id||parsedArgs.tokens[1]!==decision||parsedArgs.positionals.length!==2||!positionalRequestId(id)||!decision||decision.startsWith('-')) throw new Error(`decide requires ID and one of ${decideWordList}`);
      if(!decideWords.split('|').includes(decision)) throw new Error(`unknown decision '${decision}': use ${decideWordList}`);
      if(parsedArgs.has('--note')&&!option('--note')) throw new Error('--note requires text');
      if(parsedArgs.has('--actor-kind')&&!option('--actor-kind')) throw new Error('--actor-kind requires a value');
      if(parsedArgs.has('--expected-result-digest')&&!option('--expected-result-digest')) throw new Error('--expected-result-digest requires a digest');
      result=await request('/decide','POST',{id,decision,...(parsedArgs.has('--note')?{note:option('--note')}:{}),...(parsedArgs.has('--actor-kind')?{actor_kind:option('--actor-kind')}:{}),...(parsedArgs.has('--expected-result-digest')?{expected_result_digest:option('--expected-result-digest')}:{})},{'x-owner-capability':receipt(id).token});
      if(!json&&process.stdout.isTTY) { result=`Recorded ${id} as ${decision}.`; plainOutput=true; }
      break;
    }
    // The owner's view of one publication, and the three ways to settle one the bridge could not confirm (v3:496). Neither writes to the forge.
    case 'publication': {
      const usage='usage: dalan publication show OPERATION_ID [--json] | dalan publication nonapplication OPERATION_ID branch|draft --evidence TEXT [--json] | dalan publication resolve OPERATION_ID accept_observed|proved_nonapplication|abandon_with_tombstone --reason TEXT [--json]';
      const [sub,opId,action]=args, requestId=publicationRequestOf(opId);
      if(!requestId||!['show','nonapplication','resolve'].includes(sub)) throw new Error(usage);
      const headers={'x-owner-capability':receipt(requestId).token};
      if(sub==='show') {
        if(args.slice(2).some(a=>a!=='--json')) throw new Error(usage);
        result=(await request('/publication/show?op='+encodeURIComponent(opId),'GET',null,headers))?.op;
        if(!publicationOpShape(result)) throw new Error(`the bridge returned no usable publication operation for ${opId}`);
      } else if(sub==='nonapplication') {
        // The owner's record of GitHub's own statement that a stage did not happen (v3:609), which proved_nonapplication needs. Nothing is sent to GitHub.
        // Exactly OPERATION_ID, the stage, one --evidence TEXT and at most one --json; anything else could record the wrong stage or text (R-203).
        const rest=args.slice(3), evidenceAt=rest.indexOf('--evidence');
        if(!['branch','draft'].includes(action)||evidenceAt<0||!option('--evidence')||option('--evidence').startsWith('--')||
           rest.some((a,i)=>i!==evidenceAt&&i!==evidenceAt+1&&a!=='--json')||rest.filter(a=>a==='--json').length>1) throw new Error(usage);
        const reply=await request('/publication/observe','POST',{op_id:opId,kind:'provider_nonapplication',stage:action,evidence:option('--evidence')},headers);
        if(reply.ok!==true) throw Object.assign(new Error('evidence not recorded: '+reply.code),{local_code:reply.code});
        // The evidence is stored once the bridge says ok; a reply without the operation must not make a retry record it again (R-204).
        if(!publicationOpShape(reply.op)) throw new Error(`the evidence was recorded, but the bridge returned no operation to show; do not record it again, run: ${cli} publication show ${opId}`);
        result=reply.op;
      } else {
        const rest=args.slice(3), reasonAt=rest.indexOf('--reason'), reason=rest[reasonAt+1];
        if(!PUBLICATION_RESOLUTIONS.includes(action)||reasonAt<0||!reason||reason.startsWith('--')||
           rest.some((a,i)=>i!==reasonAt&&i!==reasonAt+1&&a!=='--json')||rest.filter(a=>a==='--json').length>1) throw new Error(usage);
        const reply=await request('/publication/resolve','POST',{op_id:opId,action,reason},headers);
        if(reply.ok!==true) throw Object.assign(new Error('publication not resolved: '+reply.code),{local_code:reply.code});
        if(!publicationOpShape(reply.op)) throw new Error(`the resolution was recorded, but the bridge returned no operation to show; do not resolve it again, run: ${cli} publication show ${opId}`);
        result=reply.op;
      }
      if(!json) { plainOutput=true; result=[result.op_id+'  '+(result.terminal??result.stage)+(result.tombstone?'  (ref fenced)':''),'  branch '+result.branch_ref+' at '+result.commit_oid,
        ...(result.resolution?['  resolved: '+result.resolution.action+' ('+result.resolution.reason+')']:[]),
        ...result.observations.map(o=>'  #'+o.revision+' '+o.kind+' '+JSON.stringify(o.data)+(o.kind==='provider_nonapplication'?'  [owner-stated: Dalan did not read this from GitHub]':'')+(o.notice?' notice:'+o.notice:''))].join('\n'); }
      break;
    }
    case 'forge': {
      const words=args.filter(word=>word!=='--json'), action=words.shift();
      if(action==='status'&&words.length===0) {
        if(!forgeEnabled())throw new Error('forge observation is not enabled');
        result=await request('/publication/forge-status','GET',null,{'x-operator-key':operator()},2000,true);
        break;
      }
      const [id,rerun]=words;
      if(action!=='record'||!/^[-\w]{8,128}$/.test(id??'')||words.length>2||rerun!==undefined&&rerun!=='--rerun')
        throw new Error('usage: dalan forge record ID [--rerun] [--json] | dalan forge status [--json]');
      if(!forgeEnabled())throw new Error('forge observation is not enabled');
      const headers={'x-owner-capability':receipt(id).token};
      const job=await request('/get?id='+encodeURIComponent(id)+'&peek=1','GET',null,headers);
      result=await ownerForge(job,headers).record({rerun:rerun==='--rerun'});
      break;
    }
    case 'materialize': {
      const id=args[0], flags=args.slice(1), parsed=new Map();
      const usage='usage: dalan materialize ID [--dir PATH] [--base BRANCH] [--approve | --standing-only] [--require-draft | --branch-only] [--new-operation] [--record-forge] [--dry-run] [--json]';
      for(let i=0;i<flags.length;i++) {
        const flag=flags[i];
        if(!['--dir','--base','--approve','--standing-only','--require-draft','--branch-only','--new-operation','--record-forge','--dry-run','--json'].includes(flag) || parsed.has(flag)) throw new Error(usage);
        const value=['--dir','--base'].includes(flag) ? flags[++i] : true;
        if(!value || (['--dir','--base'].includes(flag) && value.startsWith('--'))) throw new Error(usage);
        parsed.set(flag,value);
      }
      // A dry run publishes nothing, so it never starts the new operation this flag asks for (R-205).
      if(parsed.has('--new-operation')&&parsed.has('--dry-run')) throw Object.assign(new Error('--new-operation cannot be combined with --dry-run: a dry run publishes nothing, so it cannot start a new operation'),{fix:['run the dry run without --new-operation to preview, then run the real command with --new-operation']});
      if(!/^[-\w]{8,128}$/.test(id??'') || (parsed.has('--dry-run') || parsed.has('--standing-only')) && parsed.has('--approve') ||
         parsed.has('--require-draft') && parsed.has('--branch-only') ||
         parsed.has('--record-forge')&&(parsed.has('--branch-only')||parsed.has('--dry-run'))) throw new Error(usage);
      readMaterializeGrant(defaultPath(home,'.config/dot-bridge/materialize.json'));
      const headers={'x-owner-capability':receipt(id).token};
      const got=await request('/get?id='+encodeURIComponent(id)+'&peek=1','GET',null,headers);
      const workflow=parsed.has('--record-forge')?ownerForge(got,headers):null;
      let sealedPatchBinding=false;
      if(workflow) {try {await workflow.read();sealedPatchBinding=true;} catch {/* Older bridges still materialize with the previous ledger. */}}
      // The proof is asked again with every read of the job. A bridge without this route gives none, and then nothing is published.
      let proof=null;
      const askProof=async job=>{
        const effect=job?.report?.delegated_result?.requirements?.publication;
        proof=null;
        if(effect!=='branch'&&effect!=='draft') return;
        const asked=parsed.has('--branch-only')?'branch':effect;
        const answer=await request('/publication/proof','POST',{id,effect:asked},headers).catch(()=>null);
        proof=answer?.proof?.effect===asked?answer.proof:answer?.code?{refusal:answer.code}:null;
      };
      await askProof(got);
      result=await materialize({id, got, grantFile:defaultPath(home,'.config/dot-bridge/materialize.json'),
        dir:path.resolve(parsed.get('--dir')||process.cwd()), dryRun:parsed.has('--dry-run'), approve:parsed.has('--approve'),
        standingOnly:parsed.has('--standing-only'), prBase:parsed.get('--base')??null,
        ledger:publicationLedgerOver((route,payload)=>request(route,'POST',payload,headers),{sealedPatchBinding}), requireDraft:parsed.has('--require-draft'), branchOnly:parsed.has('--branch-only'), newOperation:parsed.has('--new-operation'),
        recheck:async()=>{const job=await request('/get?id='+encodeURIComponent(id)+'&peek=1','GET',null,headers);await askProof(job);return job;},
        download:async art=>{
          const temp=fs.mkdtempSync(path.join(os.tmpdir(),'dalan-download-')), file=path.join(temp,'patch.diff');
          try { await download(art.artifact_id,file,headers); return fs.readFileSync(file); }
          finally { fs.rmSync(temp,{recursive:true,force:true}); }
        }},{verifyW4:()=>proof});
      // Keep the typed receipt, but make an explicit publication refusal fail for scripts.
      if(!parsed.has('--dry-run')&&result.outcome===REFUSED_BEFORE_WRITE) process.exitCode=1;
      if(parsed.has('--record-forge')&&result.pr_url&&result.published)
        result.forge_observation=sealedPatchBinding?await workflow.recordDraft(result):{observation_not_recorded:true};
      // A refusal names its own reason (for example check_failed); a publication without a draft still names its branch.
      const newOperationNoEffect=newOperationNote(parsed.has('--new-operation'),result);
      const published=result.published, refused=!published&&result.reason&&result.reason!==result.decision.reason?result.reason:null;
      if(parsed.has('--dry-run')) { result.dry_run=true; result.published=false; }
      else delete result.published;
      if(!result.pr_url&&!published) delete result.branch; if(!refused) delete result.reason;
      if(newOperationNoEffect) result.new_operation=newOperationNoEffect;
      if(!json) {
        const reason=refused??result.decision.reason;
        const help=publicationReasonHelp(reason,id,parsed.get('--dir')||'DIR');
        const message=result.pr_url ? 'Draft pull request: '+result.pr_url
          : published ? 'Branch published, no pull request: '+result.branch+(result.draft_refused||result.decision.draft_refused?' ('+(result.draft_refused??result.decision.draft_refused)+')':'')+(result.stale?' (stale: base advanced, archive only)':'')+(result.owner_narrowing?' ('+result.owner_narrowing+')':'')
          : (parsed.has('--dry-run')?'Dry run only: ':'Not published: ')+reason+(result.decision.branch ? '; branch '+result.decision.branch : '')+(help?' ('+help+')':'')+(result.worker_pull_request?' '+result.worker_pull_request:'');
        result=[result.repo+' at '+result.base_sha, message+(result.forge_observation?.observation_not_recorded?' (forge observation not recorded)':'')+(newOperationNoEffect?' ('+newOperationNoEffect+')':''), ...result.files.map(file=>'  '+file)].join('\n');
        plainOutput=true;
      }
      break;
    }
    case 'messages': {
      const {messagesCommand,messagesText}=await import('../src/agent-start-cli.mjs');
      result=await messagesCommand(parsedArgs,{request:(route,method,body)=>request(route,method,body??null,{'x-operator-key':operator()}),
        place:async()=>(await import('../src/agent-doors.mjs')).currentPlace(process.env)});
      if(!json) { result=messagesText(result); plainOutput=true; }
      break;
    }
    case 'wake': {
      const action=parsedArgs.tokens.find(token=>token!=='--json');
      const {wakeCommand}=await import('../src/wake-cli.mjs');
      result=await wakeCommand(args,{dataDir:root,
        request:(route,method,body)=>request(route,method,body,{'x-operator-key':operator()})});
      if(action==='status') { try { result={...result,effects:(await request('/status')).effects}; } catch { /* the bridge may be stopped */ } }
      if(!json&&typeof result.note==='string'&&result.starts!==undefined) { result=result.note+(result.enabled?'\nThe older way for Claude Code is on, too: dalan wake off --harness claude':''); plainOutput=true; }
      else if(!json&&['on','off','status'].includes(action)) { result=result.enabled?'wake on result: on. A finished job resumes the Claude Code session that asked for it.':'wake on result: off.'; plainOutput=true; }
      break;
    }
    case 'resume-run': {
      const {resumeRun}=await import('../src/wake-cli.mjs');
      result=await resumeRun(args.filter(a=>a!=='--json'),{dataDir:root});
      // The installation runner reads the last output line that parses as JSON, so the answer must be one line.
      oneLine=true;
      break;
    }
    case 'steward': {
      const {stewardCommand,submitFailure}=await import('../src/steward-cli.mjs');
      const outcome=await stewardCommand(args,{home,root,receipts,request,receiptFor:receipt,operatorHeaders:()=>({'x-operator-key':operator()}),
        downloadBytes:async(artifactId,ownerHeaders)=>{
          const temp=fs.mkdtempSync(path.join(os.tmpdir(),'dalan-download-')), file=path.join(temp,'patch.diff');
          try { await download(artifactId,file,ownerHeaders); return fs.readFileSync(file); }
          finally { fs.rmSync(temp,{recursive:true,force:true}); }
        },
        // The steward submits through this same command, so a job it sends has the receipt any other job has.
        submitFile:async(payload,worker,execution)=>{
          const temp=fs.mkdtempSync(path.join(os.tmpdir(),'dalan-steward-')), file=path.join(temp,'job.json');
          try {
            fs.writeFileSync(file,payload,{mode:0o600});
            const {spawn}=await import('node:child_process');
            await new Promise((resolve,reject)=>{
              const child=spawn(process.execPath,[process.argv[1],'submit','--file',file,'--worker',worker,'--execution',execution,'--deliver','none','--json'],{stdio:['ignore','ignore','pipe']});
              let stderr=''; child.stderr.on('data',chunk=>{ if(stderr.length<64_000) stderr+=chunk; });
              child.on('error',reject);
              child.on('close',code=>code===0?resolve():reject(submitFailure(code,stderr)));
            });
          } finally { fs.rmSync(temp,{recursive:true,force:true}); }
        }});
      result=outcome.result; plainOutput=outcome.plain; process.exitCode=outcome.exitCode;
      break;
    }
    case 'apply': {
      // A trial's advice must point at this bridge. Keep the existing non-trial and JSON wording.
      const applyCli=json||!isTrialHome(home)?'dalan':dalanCommand();
      const id=refuseUnknownOptions('apply',{helpCommand:applyCli,flags:['--json','--release','--dry-run'],values:['--dir'],requestId:true,strictPositionals:true,validateValue:(_flag,value)=>{
        if(!value||value.startsWith('--')) throw new Error('--dir requires a path');
      }});
      if(!id) throw new Error('apply requires request id (optional --dir PATH, default the current directory; --dry-run writes nothing; --release gives up an uncertain apply)');
      const dryRun=args.includes('--dry-run');
      if(dryRun&&args.includes('--release')) throw new Error('--dry-run and --release cannot go together');
      const headers={'x-owner-capability':receipt(id).token};
      // A dry run only peeks: a normal read would mark the result as read.
      const got=await request('/get?id='+encodeURIComponent(id)+(dryRun?'&peek=1':''),'GET',null,headers);
      const open=got.apply?.state==='applying';
      if(args.includes('--release')) {
        // Gives up an uncertain apply on purpose, without writing or restoring any file. The job stays not applied.
        if(!open) throw new Error(`no apply in progress for ${id}; nothing to release`);
        await request('/decide','POST',{id,decision:'applied',phase:'release',force:true,reason:'released by the owner (dalan apply --release)',via:'apply'},headers);
        result={request_id:id,released:true};
        if(!json) { result=`released the apply in progress for ${id}; it is not applied and no file was changed`; plainOutput=true; }
        break;
      }
      assertPatchToApply(got.report,id);
      indexArtifacts(id,got);
      const dir=path.resolve(option('--dir')??process.cwd());
      const place=json?null:applyPlace(dir,got);
      if(place?.note) process.stderr.write(`${place.note}\n`); // before anything is written
      // Says which files an apply would write, and which of them can run later, while nothing is written or recorded.
      const preview=(top,files,artifact)=>{
        result={request_id:id,applied:false,dry_run:true,dir:top,files,...(artifact?{artifact_id:artifact}:{})};
        const warning=warnLater(result);
        if(!json) { result=`would apply ${files.length} file${files.length===1?'':'s'} in ${top}${place.where}; nothing was written or recorded\n${files.map(f=>'  '+f).join('\n')}${warning}`
          +(artifact?`\nTo read the patch first: ${applyCli} artifact ${artifact} --output NEW_FILE`:''); plainOutput=true; }
      };
      if(got.report?.workspace_evidence?.local_attachment) {
        // A job that used sent local changes applies only onto a checkout that still holds exactly those changes.
        result=await applyLocalAttachmentResult({id,dir,dryRun,request:(route,method,payload)=>request(route,method,payload,headers)});
        if(dryRun) { preview(result.dir,result.files,got.report.workspace_evidence.patch_artifact?.artifact_id); break; }
        const warning=warnLater(result);
        if(!json) { result=`applied ${result.files.length} file${result.files.length===1?'':'s'} in ${result.dir}${place.where}; recorded decision applied for ${id}\n${result.files.map(f=>'  '+f).join('\n')}${warning}`; plainOutput=true; }
        break;
      }
      // A job revised before any reservation is refused here, and again by the bridge when the apply is reserved. An open
      // reservation is not trusted from this read: it may have been released or taken over since, so every run reserves.
      if(got.revised_by&&!open) throw Object.assign(new Error(`${id} was revised by ${got.revised_by.request_id}; its patch is not applied. Apply the patch of ${got.revised_by.request_id} instead (${applyCli} get ${got.revised_by.request_id}).`),{local_code:'stale_revision'});
      const ev=got.report?.workspace_evidence;
      let art=ev?.patch_artifact;
      const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'dot-apply-')), file=path.join(tmp,'patch.diff');
      const phase=(name,extra={})=>request('/decide','POST',{id,decision:'applied',phase:name,via:'apply',...extra},headers);
      const reserve=async()=>{ try { return await phase('reserve'); } catch(e) { if(e.local_code==='patch_artifact_mismatch'||(e.http_status===400&&/^stale_revision/.test(e.message))) throw e; throw new Error(`not applied: the bridge did not reserve the apply (${e.message}), so ${dir} is unchanged`); } };
      const confirm=async attempt=>{ try { return await phase('confirm',{attempt}); } catch(e) { throw new Error(`the patch is in ${dir}, but the bridge did not confirm it (${e.message}). ${id} still shows an apply in progress. Run ${applyCli} apply ${id} again: if the tree still holds the patch it confirms without writing.`); } };
      try {
        let patch;
        if(art?.artifact_id&&art.size) {
          await download(art.artifact_id,file,headers);
          patch=fs.readFileSync(file);
        } else {
          const selected=await resolveUploadedApplyPatch(got,tmp,async candidate=>{
            const target=path.join(tmp,`${candidate.artifact_id}.diff`);
            await download(candidate.artifact_id,target,headers);
            return fs.readFileSync(target);
          },dir);
          if(!selected) throw new Error(got.report?'this result has no patch artifact (nothing to apply)'
            :`not applied: ${id} has no result yet${got.status==='checking'?'; its checks still run':''}. Wait for it with ${applyCli} wait ${id}, then apply it.`);
          ({artifact:art,patch}=selected);
        }
        const patchArgs={dir,patch,sha256:art.sha256,baseSha:ev?.base_sha??got.assignment?.inputs?.[0]?.base_sha};
        const recorded=open?null:got.decision?(got.decision.decision==='applied'?got.decision:null):got.apply?.state==='applied'?got.apply:null;
        const refusal=(e,otherwise)=>recorded?appliedBefore(e,{id,at:recorded.at,dir,patch}):otherwise(e);
        if(dryRun) {
          let files; try { files=applyPatch({...patchArgs,checkOnly:true}); } catch(e) { throw refusal(e,same=>same); }
          preview(dir,files,art.artifact_id); break;
        }
        // Two phases, so the bridge never records an effect before it happens, and a fencing token so that only the run that
        // reserved last can write or confirm. Every run reserves, fresh or resumed: the bridge's stale check and the new token
        // share one transaction, so a correction that landed since any earlier read makes it refuse and nothing is written. The
        // patch is written only with a token from this run (every touched file is restored if the write fails), then confirmed.
        // If the tree already holds the patch (a run died after the write), only the confirm is missing.
        let files=[], written=false;
        // The files are partly changed: which ones, and how to get them back.
        const recover=()=>{
          let names; try { names=listPatchFiles(worktreeRoot(dir)??dir,patch); } catch { names=[]; }
          const top=worktreeRoot(dir)??dir;
          const list=names.map(n=>/^[\w@%+=:,./-]+$/.test(n)?n:`'${n.replace(/'/g,"'\\''")}'`).join(' ');
          return `Files the patch touches: ${names.join(', ')||'(not listed)'}.\n`
            +`To recover: (1) inspect them: git -C ${quotePath(top)} diff -- ${list}\n`
            +`  (2) restore them: git -C ${quotePath(top)} checkout -- ${list}  (this discards edits to those files only; delete any of them that the patch created, and keep unrelated edits)\n`
            +`  (3) run: ${applyCli} apply ${id} --dir ${quotePath(dir)}\n`
            +`To give up without applying: ${applyCli} apply ${id} --release (it changes no file).`;
        };
        // Ctrl-C during the write waits for its end; the command then says what it did and ends as a stopped command does.
        const writeFiles=async()=>{
          const {value,stopped}=await holdStops(()=>applyPatch(patchArgs));
          if(stopped) process.exitCode=128+STOP_SIGNALS[stopped];
          return value;
        };
        if(open&&patchMatchesWorktree(dir,patch)) {
          // The tree already holds the patch. The bridge still checks for a correction: a revised job's result is never recorded.
          // An already-present tree is confirmed without applyPatch, so verify the digest and the base here first: a patch whose bytes
          // do not match the recorded digest, or whose base is not in this checkout, is never confirmed. This runs only on this path,
          // and not for a job already known to be revised, which gets the bridge's stale_revision refusal and its undo steps below; every
          // other open apply still reaches applyPatch's own checks and the partly-changed recovery steps (R-202). With no recorded digest
          // there is nothing to compare.
          let recheckedCorrection;
          if(!got.revised_by) {
            const stuck=`The reservation is still open; to give up without applying run: ${applyCli} apply ${id} --release (it changes no file).`;
            if(art.sha256&&createHash('sha256').update(patch).digest('hex')!==art.sha256) throw new Error(`not applied: patch sha256 does not match the recorded digest\n${stuck}`);
            const {baseProblem}=await import('../src/patch-apply.mjs');
            const problem=patchArgs.baseSha?baseProblem(dir,patchArgs.baseSha):'no base commit is recorded for this result';
            if(problem) {
              // The download may have raced a correction. The tree already holds the patch, so ask the bridge read-only (peek, no reservation)
              // whether the job is now revised, and only then choose the message. A failed read keeps the base refusal and writes nothing.
              try {
                const current=await request('/get?id='+encodeURIComponent(id)+'&peek=1','GET',null,headers);
                recheckedCorrection=current?.revised_by?.request_id;
              } catch { /* keep the proven local refusal */ }
              if(!recheckedCorrection) throw new Error(`not applied: ${problem}\n${stuck}`);
            }
          }
          let reserved;
          try {
            if(recheckedCorrection) throw new Error(`stale_revision: ${id} was revised by ${recheckedCorrection}; no apply was reserved`);
            reserved=await reserve();
          }
          catch(e) {
            if(!/^stale_revision/.test(e.message)) throw e;
            const correction=recheckedCorrection??got.revised_by?.request_id??/revised by (\S+?);/.exec(e.message)?.[1]??'(see '+applyCli+' get '+id+')';
            const keepDir=fs.mkdtempSync(path.join(os.tmpdir(),'dalan-revised-')), keep=path.join(keepDir,`${id}.diff`); fs.writeFileSync(keep,patch,{mode:0o600,flag:'wx'});
            throw Object.assign(new Error(`${e.message}\nThe working tree contains the superseded patch from request ${id}; the correction is ${correction}. Nothing was recorded and the reservation is still open.\n`
              +`To undo it: git -C ${quotePath(worktreeRoot(dir)??dir)} apply -R ${quotePath(keep)}\n`
              +`Or run ${applyCli} apply ${id} --release (it changes no file), then revert the files by hand.`),{local_code:'stale_revision'});
          }
          try { files=listPatchFiles(worktreeRoot(dir)??dir,patch); } catch { files=[]; } // for the warning below only
          if(reserved.state!=='applied') { const decided=await confirm(reserved.attempt); result={request_id:id,applied:true,dir,files,already_present:true,decision:decided.decision}; }
          else result={request_id:id,applied:true,dir,files,already_present:true,decision:'applied'};
        } else {
          try { applyPatch({...patchArgs,checkOnly:true}); }
          catch(e) {
            // An open reservation and a tree that fits neither the base nor the patch: a run may have died mid-write.
            const own=json?cli:dalanCommand(); // in a trial it names the trial's home
            if(!open||!/git apply --check failed/.test(e.message)) throw open?e:refusal(e,same=>applyConflict(same,{dir,patch,again:`${own} apply ${id}${args.includes('--dir')?` --dir ${shellQuote(dir)}`:''}`,
              aside:{base:patchArgs.baseSha,apply:`${own} apply ${id}`,name:`dalan-${id.replace(/[^A-Za-z0-9]/g,'').slice(-8)}`}}));
            throw new Error(`${id} has an apply in progress from an earlier run, and ${dir} matches neither the patch nor the base it applies to: the checkout may be partly changed (${e.message.replace(/^not applied: /,'')}).\n${recover()}`);
          }
          const reserved=await reserve();
          if(reserved.state==='applied') { files=await writeFiles(); written=true; result={request_id:id,applied:true,dir,files,decision:'applied'}; }
          else {
            try { files=await writeFiles(); written=true; }
            catch(e) {
              // The reservation stays, so the next run knows that this one stopped halfway.
              if(e.partly_changed) throw Object.assign(new Error(`apply_failed: ${e.message}. ${id} still shows an apply in progress.\n${recover()}`),{local_code:'apply_failed',stopped:e.stopped});
              let released=true; try { await phase('release',{attempt:reserved.attempt,reason:`apply_failed: ${e.message}`.slice(0,500)}); } catch { released=false; }
              throw Object.assign(new Error(`apply_failed: ${e.message}${released?`. ${id} is not applied and can be applied again.`:`. The bridge could not be told; ${id} still shows an apply in progress: run ${applyCli} apply ${id} --release, or run it again.`}`),{local_code:'apply_failed',stopped:e.stopped});
            }
            const decided=await confirm(reserved.attempt);
            result={request_id:id,applied:true,dir,files,already_present:false,decision:decided.decision};
          }
        }
      } finally { fs.rmSync(tmp,{recursive:true,force:true}); }
      const warning=warnLater(result);
      if(!json&&result.already_present) { result=`the patch was already in ${dir}${place.where}; recorded decision applied for ${id} without writing${warning}`; plainOutput=true; }
      else if(!json) { const {files}=result; result=`applied ${files.length} file${files.length===1?'':'s'} in ${dir}${place.where}; recorded decision applied for ${id}\n${files.map(f=>'  '+f).join('\n')}${warning}`; plainOutput=true; }
      break;
    }
    case 'integrate': { const id=args[0]; if(!positionalRequestId(id)) throw new Error('integrate requires request id'); const revision=option('--revision'), receipt=option('--receipt');
      if(!revision||!receipt) throw new Error(`usage: ${cli} integrate ID --revision SHA --receipt REF [--reason TEXT] (SHA: the commit on your branch that holds the result; REF: a PR URL or repo@ref where the use can be seen)`);
      result=await request('/lifecycle','POST',{id,type:'integrated',revision,receipt,...(option('--report-receipt')?{report_receipt_id:option('--report-receipt')}:{}),...(option('--result-digest')?{result_digest:option('--result-digest')}:{}),...(option('--reason')?{reason:option('--reason')}:{})},{'x-operator-key':operator()}); break; }
    case 'metrics': {
      if(args.some((a,i)=>a.startsWith('--')&&!['--json','--since'].includes(a)&&args[i-1]!=='--since')) throw new Error('metrics accepts only --since RFC3339 and --json');
      if(args.includes('--since')&&!option('--since')) throw new Error('--since requires an RFC 3339 time');
      // A large bridge computes the report on its own thread for minutes; wait for it.
      result=await request('/metrics'+(option('--since')?'?since='+encodeURIComponent(option('--since')):''),'GET',undefined,{},metricsClientTimeoutMs);
      if(!json) { result=explainMetrics(result).replace(/ (?=[\w/]+=)/g,'\n  '); plainOutput=true; }
      break;
    }
    case 'backfill-objectives': {
      if(args.some(a=>!['--json','--dry-run'].includes(a))) throw new Error('backfill-objectives accepts only --dry-run and --json');
      const key=operator(), readJson=file=>{ try { return JSON.parse(fs.readFileSync(file,'utf8')); } catch { return null; } };
      const list=dir=>fs.existsSync(dir)?fs.readdirSync(dir).filter(n=>n.endsWith('.json')).map(n=>path.join(dir,n)):[];
      const ledgerFile=path.join(home,legacyFixLedgerPath);
      const ledger=fs.existsSync(ledgerFile)?fs.readFileSync(ledgerFile,'utf8').split('\n').filter(Boolean).flatMap(line=>{ try { return [JSON.parse(line)]; } catch { return []; } }):[];
      const derived=deriveObjectives({receipts:list(receipts).map(readJson).filter(r=>r&&typeof r.body==='string'&&r.body),manifests:list(path.join(root,'manifests')).map(readJson),ledger});
      const server={received:0,updated:0,already_set:0,conflict:0,not_found:0,rejected:0,by_source:{},rejected_examples:[]};
      let last=null;
      for(let i=0;i<derived.tuples.length||last===null;i+=200) {
        last=await request('/backfill-objectives','POST',{tuples:derived.tuples.slice(i,i+200),dry_run:args.includes('--dry-run')},{'x-operator-key':key});
        for(const k of ['received','updated','already_set','conflict','not_found','rejected']) server[k]+=last[k];
        for(const [src,n] of Object.entries(last.by_source)) server.by_source[src]=(server.by_source[src]??0)+n;
        server.rejected_examples.push(...last.rejected_examples.slice(0,20-server.rejected_examples.length));
      }
      const dry=args.includes('--dry-run');
      // In a dry run each batch reports nulls minus its own would-be updates, so subtract the earlier batches' too.
      result={dry_run:dry,derived:derived.counts,server,without_objective:dry?last.without_objective+last.updated-server.updated:last.without_objective,total:last.total};
      break;
    }
    case 'rejections': {
      // Refused submits by reason class, against submits the bridge accepted in the same window.
      args.forEach((a,i)=>{ if(!['--since','--log','--json'].includes(a)&&!['--since','--log'].includes(args[i-1])) throw new Error('rejections accepts only --since RFC3339, --log PATH and --json'); });
      const since=option('--since')??new Date(Date.now()-86400000).toISOString(), sinceMs=Date.parse(since);
      if(!Number.isFinite(sinceMs)) throw new Error('--since requires an RFC 3339 time');
      const summary=summarizeRejections(readLines(option('--log')??defaultPath(home,'.local/state/dot-bridge/requests.jsonl'),{missingOk:true}),sinceMs);
      const { DatabaseSync }=await import('node:sqlite'), db=new DatabaseSync(defaultPath(home,'.local/share/dot-bridge/bridge.db'),{readOnly:true});
      const accepted=db.prepare('SELECT count(*) n FROM assignments WHERE created_at>=?').get(new Date(sinceMs).toISOString()).n; db.close();
      result={since:new Date(sinceMs).toISOString(),accepted,refused:summary.refused,refused_fraction:summary.refused+accepted?Math.round(summary.refused/(summary.refused+accepted)*1000)/1000:null,classes:summary.classes,by_kind:summary.by_kind};
      if(!args.includes('--json')) { result=formatRejections(summary,{since:result.since,accepted}); plainOutput=true; }
      break;
    }
    // Built-in authorization server. init writes local files only (no running bridge needed); connect talks to the owner socket.
    case 'init': case 'as-init': {
      const publicUrl=option('--public-url'), legacy=args.includes('--legacy'), name=option('--worker'), profiled=command==='init';
      const flagged=['--json','--public-url','--worker','--legacy','--enable-workspace'];
      const usage='usage: dalan init --public-url https://HOST (--worker NAME [--enable-workspace] | --legacy)';
      if(!publicUrl||args.some((a,i)=>!flagged.includes(a)&&!['--public-url','--worker'].includes(args[i-1]))||(!profiled&&(legacy||name))) throw new Error(profiled?usage:'usage: dalan as-init --public-url https://HOST');
      if(args.includes('--enable-workspace')&&(!profiled||legacy)) throw new Error('--enable-workspace requires init --worker NAME');
      if(profiled&&legacy&&name) throw new Error('init takes --worker NAME or --legacy, not both');
      if(profiled&&!legacy&&(!name||name.startsWith('--'))) throw new Error(`init needs --worker NAME to create the first worker profile (or --legacy for an older single-worker host); ${usage}`);
      const config=defaultPath(home,'.config/dot-bridge'), workersFile=path.join(config,'workers.json');
      if(profiled&&!legacy) { parseWorkers({workers:{[name]:{}}},{builtin:true}); if(fs.existsSync(workersFile)) throw new Error(`${workersFile} already exists; init does not overwrite a worker profile`); }
      assertBridgeDatabaseOpen(path.join(root,'bridge.db'),{allowPristine:true});
      result=initAsFiles(config,{publicUrl,loopback:readEnv('DALAN_LOOPBACK')==='1',allowHttp:fixtureOAuthHttpAllowed()});
      provisionEmptyBridgeDatabase(path.join(root,'bridge.db'));
      if(profiled&&!legacy) forgetLenderName(config,name); // a worker file that was lost: a click may have made this name once
      if(profiled&&!legacy) result={...result,workers_profile:{file:writeGenericProfile(workersFile,name,{workspaceAllowed:args.includes('--enable-workspace')}),worker:name,default_execution:'none'}};
      else if(profiled) { writeLegacyMarker(config); result={...result,workers_profile:null,legacy_profile:path.join(config,'legacy-profile')}; console.error('dalan: --legacy wrote no workers.json; it wrote a legacy-profile marker so the server starts in legacy mode. Legacy mode (implicit default worker, t3 capability, host execution) is for older single-worker hosts; new hosts should use --worker NAME.'); }
      break;
    }
    case 'as-rotate-keys': {
      const only=args.filter(a=>a!=='--json');
      if(only.some(a=>!['--jwks-only','--cookies-only'].includes(a))||only.length>1) throw new Error('usage: dalan as-rotate-keys [--jwks-only|--cookies-only]; stop the bridge, rotate, start');
      result={...rotateKeys(defaultPath(home,'.config/dot-bridge'),{jwks:!only.includes('--cookies-only'),cookies:!only.includes('--jwks-only')}),restart_required:true};
      break;
    }
    case 'connect': {
      const approves=['approve','complete'].includes(args[0])&&!args.includes('--preview'); // before connectCommand takes the words
      const out=await connectCommand(args,{request,operator,option,json});
      result=out.result; plainOutput=out.plain===true;
      if(approves) afterOutput=async()=>(await import('../src/agent-start-cli.mjs')).askOnce({request:(route,method,body)=>request(route,method,body??null,{'x-operator-key':operator()})});
      break;
    }
    case 'reconcile': { const id=args[0]; if(!id) throw new Error('reconcile requires id'); const adopt=args.includes('--adopt'); let ownerToken; if(adopt) ownerToken=writeReceipt(id,randomBytes(32).toString('hex'),'', '').token; result=await request('/reconcile','POST',{id,adopt,owner_token:ownerToken},{'x-operator-key':operator()}); break; }
    case 'verify-stops': { const id=args.find(a=>a!=='--json'); result=await request('/verify-stops','POST',id?{id}:{},{'x-operator-key':operator()}); break; }
    case 'prepare-deps': {
      const usage='usage: dalan prepare-deps SOURCE_DIRECTORY [--go|--pnpm] [--json] [--replace-invalid] | dalan prepare-deps --companion OWNER/REPO --base SHA [--check ID] [--dir CHECKOUT] [--json] | dalan prepare-deps --prune [--keep N] [--json]';
      if(args.includes('--prune')) {
        const at=args.indexOf('--keep'),keep=at<0?4:Number(args[at+1]);
        if(args.some((a,i)=>!['--prune','--json','--keep'].includes(a)&&!(at>=0&&i===at+1))||!Number.isInteger(keep)||keep<1) throw new Error(usage);
        result={...pruneNodeStore({keep}),go:pruneGoStore({keep}),env:prunePreparedEnvStore({keep})};
        break;
      }
      if(args.includes('--companion')) {
        // Freeze the owner-approved companion declaration from the same verified bytes a check mounts: the blob at BASE:PATH, checked against the owner's approved digest.
        const cusage='usage: dalan prepare-deps --companion OWNER/REPO --base SHA [--check ID] [--dir CHECKOUT] [--json]';
        const crepo=option('--companion'),cbase=option('--base'),cdir=option('--dir')??undefined,ccheck=option('--check')??'default';
        const known=['--companion','--base','--check','--dir','--json'];
        if(!crepo||crepo.startsWith('-')||!cbase||!/^[0-9a-f]{40}$/.test(cbase)||args.some((a,i)=>a.startsWith('-')&&!known.includes(a)&&!(i>0&&known.includes(args[i-1])))) throw new Error(cusage);
        const {prepareCompanionForCheck}=await import('../src/check-companions-prepare.mjs');
        result=prepareCompanionForCheck({repo:crepo,checkId:ccheck,baseSha:cbase,dir:cdir});
        break;
      }
      const positional=args.filter(a=>!['--json','--replace-invalid','--go','--pnpm'].includes(a));
      if(positional.length!==1||positional[0].startsWith('-')) throw new Error(usage);
      const replaceInvalid=args.includes('--replace-invalid');
      // --go prepares the Go module cache (and the toolchain go.mod asks for); --pnpm (or a pnpm-lock.yaml without a package-lock.json) the pnpm trees; otherwise the npm tree.
      const source=positional[0],has=name=>fs.existsSync(path.join(source,name));
      if(args.includes('--go')) result=prepareGoModules(source,{replaceInvalid});
      else if(args.includes('--pnpm')||(has('pnpm-lock.yaml')&&!has('package-lock.json'))) result=preparePnpm(source,{replaceInvalid});
      else result=prepareNodeModules(source,{replaceInvalid});
      // A bridge-managed child leaves pruning to its parent, which knows the live checks.
      if(process.env.DALAN_INTERNAL_BRIDGE_PREPARE!=='1') {
        // The prepare already succeeded; a failed prune pass is reported on stderr and does not fail it.
        try {
          const pruned=args.includes('--go')?pruneGoStore({}):pruneNodeStore({});
          for(const item of pruned.failed) process.stderr.write(`prepare-deps: could not delete ${item.path}: ${item.error}\n`);
        } catch(error) { process.stderr.write(`prepare-deps: prune pass failed: ${String(error?.message??error).slice(0,300)}\n`); }
      }
      break;
    }
    case 'doctor': {
      if(args.includes('--auth')) {
        // A real OAuth client walk against this home's public MCP URL; the owner approval goes through the admin socket and is revoked after.
        if(args.includes('--checks')) throw new Error('doctor: --auth and --checks cannot be combined');
        if(args.includes('--worker')&&(!option('--worker')||option('--worker').startsWith('--'))) throw new Error('--worker requires a name');
        const lines=[];
        const workersFile=readEnv('DALAN_WORKERS_FILE')||defaultPath(home,'.config/dot-bridge/workers.json');
        const profile=fs.existsSync(workersFile)?loadOwnerWorkers(workersFile):null;
        if(profile) profile.lenders=lenderRecord(defaultPath(home,'.config/dot-bridge'));
        // Without --worker the check takes the owner's own worker: a lender's name (app-approval.mjs) is not one to choose.
        const names=!profile?[]:option('--worker')?[...profile.workers.keys()]:ownWorkers(profile);
        const outcome=await runAuthCheck({home,workers:names,worker:option('--worker')??undefined,request,operator,say:line=>lines.push(line)});
        if(!outcome.ok) process.exitCode=outcome.partial?2:1;
        result=json?{ok:outcome.ok,results:outcome.results}:lines.join('\n');plainOutput=!json;
        break;
      }
      if(args.includes('--checks')) {
        // Local only: the owner's checks.json against each repo's default-branch tree (mirror). Warnings never fail the command; errors do.
        const repos=lintChecksFile();
        result=json?{checks:repos}:formatChecksReport(repos);plainOutput=!json;
        if(repos.some(r=>r.checks.some(c=>c.errors.length))) process.exitCode=1;
        break;
      }
      // Observe local host configuration and a bounded, authenticated service snapshot.
      // The host executor's sandbox backends are Linux-only, so on macOS doctor names none of them instead of listing backends that can never run.
      const macHost=process.platform==='darwin',macReason='unavailable on macOS: host checks are not available; jobs can still be delegated with --execution none (no host checks)';
      // The same start a check makes; a test that models a host without an executor gets that answer from hostReadiness.
      const sandbox=process.platform==='linux'&&!readEnv('DALAN_TEST_HIDE_BWRAP')?sandboxRefusal():null;
      const {folderWarning}=await import('../src/checks-enable.mjs');
      const {workspaceRoot}=await import('../src/paths.mjs');
      const folders=macHost?null:folderWarning(path.join(workspaceRoot(home),'materialized-candidates'));
      let readiness=macHost?{ready:false,reason:macReason}:sandbox?{ready:false,reason:sandbox}:hostReadiness(), backend=macHost?null:hostBackend(), pasta=macHost?null:['/usr/bin/pasta','/usr/local/bin/pasta'].find(f=>fs.existsSync(f))??null;
      // Doctor diagnoses a broken setup, so it runs with no bridge home selected and reports that as one finding. A home
      // directory with bridge files is a bridge home (an older single-worker host), so that counts as selected.
      const trialHome=path.join(home,'.local/share/dalan-trial');
      // A home with no bridge configuration has no worker profile: the legacy default worker it would imply is not shown.
      const hasProfile=!!readEnv('DALAN_WORKERS_FILE')||fs.existsSync(defaultPath(home,'.config/dot-bridge'));
      const homeSelected=!!process.env.DALAN_HOME||hasProfile;
      const noHomeYet='no bridge home here yet. To try Dalan, run: npx @tnunamak/dalan try';
      const bridgeHome=homeSelected?{selected:true}:{selected:false,warning:'no bridge home selected: DALAN_HOME is not set, so this checked the host and your home directory, not a bridge home',
        fix:fs.existsSync(path.join(trialHome,'.dalan-trial'))?`to check the trial bridge, run: export DALAN_HOME=${shellQuote(trialHome)}`:`${noHomeYet} (or export DALAN_HOME=DIR for a bridge home made with dalan init)`};
      const running=homeSelected?await socketListening(socket):false;
      const homeLine=!homeSelected?(fs.existsSync(path.join(trialHome,'.dalan-trial'))?`WARNING: ${bridgeHome.warning}. Fix: ${bridgeHome.fix}`:'No bridge home here yet. To try Dalan, run: npx @tnunamak/dalan try. For a bridge home made with dalan init, export DALAN_HOME=DIR first.')
        :hasProfile?`bridge home: ${home} (${fs.existsSync(path.join(home,'.dalan-trial'))?'trial bridge':'bridge'}, ${running?'running':'not running'})`:`bridge home: ${home}: ${noHomeYet}`;
      // A trial bridge lives only while `dalan try` runs, so a stopped one is the usual state after the terminal closed.
      if(homeSelected&&hasProfile&&!running&&fs.existsSync(path.join(home,'.dalan-trial'))) bridgeHome.fix=stoppedTrialFix(cli,home,os.userInfo().homedir);
      const workersFile=readEnv('DALAN_WORKERS_FILE')||defaultPath(home,'.config/dot-bridge/workers.json');
      const doctorWorkers=loadOwnerWorkers(workersFile);
      const repoPolicies=[...doctorWorkers.workers.keys()].map(worker=>({worker,...doctorWorkers.repoPolicy(worker)}));
      // A worker entry that lists `"repos": []` has no grants yet, which is normal for a new worker. The text output shows it
      // as a plain line, not a WARNING; --json keeps it in repository_access.warnings, because queued repository jobs wait on it.
      const rawWorkers=(()=>{try{return JSON.parse(fs.readFileSync(workersFile,'utf8')).workers??{};}catch{return {};}})();
      const noGrantsYet=policy=>policy.repos.length===0&&Array.isArray(rawWorkers[policy.worker]?.repos)&&rawWorkers[policy.worker].repos.length===0;
      const repoNotes=repoPolicies.filter(noGrantsYet).map(policy=>`worker "${policy.worker}" has no repository grants yet, which is normal for a new worker; repository jobs are denied until you run: dalan worker allow ${policy.worker} OWNER/REPO`);
      const repoWarnings=repoPolicies.filter(policy=>!noGrantsYet(policy)).flatMap(policy=>policy.repos.length===0
        ? [!fs.existsSync(workersFile)&&policy.source!=='admitted-history'?missingProfileWarning(policy.worker,policy):`worker "${policy.worker}" has an empty exact repository list; repository jobs are denied. Use dalan worker allow ${policy.worker} OWNER/REPO; see docs/operations.md#legacy-repository-policy-migration`]
        : !fs.existsSync(workersFile)?[missingProfileWarning(policy.worker,policy)]:[]);
      const repoHistory=readWorkerRepoHistory(path.join(path.dirname(workersFile),'workers-audit.jsonl'),{workersFile});
      const grantAudit=fs.existsSync(workersFile)?inspectGrantAudit(workersFile):{unaudited:[],recorded:[],history_error:null,integrity_error:null};
      if(grantAudit.integrity_error) repoWarnings.push(`${grantAudit.integrity_error}. ${AUDIT_INTEGRITY_HINT}`);
      repoWarnings.push(...grantAudit.unaudited.map(({worker,repos})=>`worker "${worker}" has repository grants with no audit record (${repos.join(', ')}), probably from editing workers.json by hand. The bridge records them when it next loads the file and applies them only if that record is written. Use dalan worker allow/deny to change grants.`),
        ...grantAudit.recorded.map(({worker,repos,at})=>`worker "${worker}": the bridge recorded ${repos.join(', ')} at ${at} because the grant had no audit record (workers.json edited by hand, or a list that predates the audit). Confirm you intended it.`));
      let snapshot=null, snapshotReason=running?'snapshot_unavailable':'service_not_running';
      // The snapshot's answer budget. DALAN_DOCTOR_SNAPSHOT_TIMEOUT_MS overrides the default 1500 ms, so a test can make a hang
      // quick and a healthy answer on a loaded machine is not mistaken for one.
      const snapshotMs=(value=>Number.isSafeInteger(value)&&value>0?value:1500)(Number(readEnv('DALAN_DOCTOR_SNAPSHOT_TIMEOUT_MS')));
      if(running) try {
        const reply=await request('/doctor/snapshot','GET',undefined,{'x-operator-key':operator()},snapshotMs,true);
        const age=Date.now()-reply?.captured_at_ms;
        if(reply?.schema_version===1&&Number.isSafeInteger(reply.captured_at_ms)&&age>=0&&age<=30000) snapshot=reply;
        else snapshotReason='snapshot_stale_or_unsupported';
      } catch(error) {
        // Older or unavailable service: do not fall back to Store. A refusal inside an update or restart window is named as such.
        // A running service that does not answer within the budget is busy or stuck, not an older release: it is named so.
        if(error?.http_status===503) snapshotReason=error.message==='service_updating'?'update_in_progress':'sealing';
        else if(error?.[Symbol.for('dalan.admin_timed_out')]===true) snapshotReason='snapshot_timed_out';
      }
      // Owner-alert state is 'unknown' unless a valid snapshot reported it. Item bodies are never sent, so items is null, not [].
      const alert=snapshot?.owner_attention, alertReported=alert!==null&&typeof alert==='object';
      const alertReason=snapshot?(alertReported?alert.reason:'not_reported'):snapshotReason;
      const ownerAlerts={channel:alertReported&&['none','t3'].includes(alert.channel)?alert.channel:'unknown',
        state:alertReported&&['ready','logged','unresolved','accepted','written'].includes(alert.state)?alert.state:'unknown',
        reason:alertReason===null?null:typeof alertReason==='string'&&/^[a-z_]{1,50}$/.test(alertReason)?alertReason:'not_reported',items:null};
      let diskFree=null, resourceOrigin=null;
      if(homeSelected) try {
        const stat=fs.statfsSync(home), bytes=stat.bsize*stat.bavail;
        if(Number.isSafeInteger(bytes)&&bytes>=0) diskFree=bytes;
      } catch { /* Disk data was not observed. */ }
      try {
        const origin=new URL(snapshot?.resource_origin);
        if(['http:','https:'].includes(origin.protocol)&&origin.origin===snapshot.resource_origin)resourceOrigin=origin.origin;
      } catch { /* Unknown origin is not a failed sign-in. */ }
      const workersObserved=Array.isArray(snapshot?.workers)?snapshot.workers.filter(row=>/^[a-z][a-z0-9_-]{0,31}$/.test(row?.name??''))
        .map(({name,last_activity_age_ms:age,unmediated_effects:declared})=>({name,last_activity_age_ms:Number.isSafeInteger(age)&&age>=0?age:null,
          ...(typeof declared==='boolean'?{unmediated_effects:declared}:{})})):null;
      let homeStorage=null, homeStorageReason=null;
      if(homeSelected) try {
        const {observeServiceHome,storageObservationRecord}=await import('../src/home-storage.mjs');
        const observed=observeServiceHome(home);
        homeStorage=storageObservationRecord(observed);homeStorageReason=observed.reason;
      } catch { homeStorage={fstype:'unknown',sync_markers:[],supported:'unknown'}; /* Storage was not observed: never reported as fine. */ }
      // Consume one authenticated snapshot. A plain doctor never starts a synthetic MCP probe.
      const serviceSchema=Number.isSafeInteger(snapshot?.serving_schema)?snapshot.serving_schema:null;
      let supportedSchema=null;
      try { supportedSchema=(await import('../src/store.mjs')).SUPPORTED_SCHEMA_VERSION; } catch { /* Not observed. */ }
      // Whether host checks are on is a setting of the running service, not of this shell: take its answer when it gave one.
      const served=snapshot?.host_checks;
      if(!macHost&&!sandbox&&typeof served?.ready==='boolean') { readiness={ready:served.ready,reason:served.ready?null:String(served.reason)}; backend=hostBackend(readiness); }
      const installObservation=homeSelected?readServiceReadiness(home):null;
      const diskFloor=workspaceDiskFloor();
      const {layers,first_blocking:firstBlocking,setup_readiness:setupReadiness}=buildDoctorLayers({homeSelected,running,snapshot,snapshotReason,diskFree,diskFloor,resourceOrigin,
        hostReady:readiness.ready,hostReason:readiness.reason,workers:workersObserved,platform:process.platform,
        serviceInstall:installObservation?.reason??null,artifactPin:installObservation?.artifact_pin??null,homeStorage,homeStorageReason,serviceSchema,supportedSchema,cli,homeArg:shellQuote(home),
        hostRemedy:macHost?macReason:`to turn host checks on, see ${docsUrl('docs/operations.md','execution-capability-and-check-evidence')}`});
      const t3Warnings=readEnv('DALAN_ENABLE_T3_TOOLS')==='1'?[]:[...doctorWorkers.workers].filter(([,worker])=>worker.capabilities.has('t3')).map(([worker])=>`worker "${worker}" has the t3 capability, but reverse-control tools are off; set DALAN_ENABLE_T3_TOOLS=1 (legacy: DOT_BRIDGE_ENABLE_T3_TOOLS=1) to retain them`);
      result={bridge_home:bridgeHome,snapshot_schema_version:snapshot?.schema_version??null,layers,first_blocking:firstBlocking,setup_readiness:setupReadiness,owner_alert_channel:ownerAlerts.channel,owner_attention:ownerAlerts,host_executor:{ready:readiness.ready,reason:readiness.reason,sandbox,pasta,checks_disabled:readiness.reason===RESOURCE_LIMITS_UNAVAILABLE},backend,repository_access:{workers:repoPolicies,warnings:[...repoNotes,...repoWarnings],unaudited_grants:grantAudit.unaudited,audit_integrity_error:grantAudit.integrity_error,changes:repoHistory.events},t3:{enabled:readEnv('DALAN_ENABLE_T3_TOOLS')==='1',warnings:t3Warnings,stop_fence:T3_STOP_FENCE_LINE},
        ...(folders?{warning:folders}:{}),note:macHost?null:`Historical backend values come from ${backend.measured_by.script} (which measured v1). Live capabilities are unknown while the executor is disabled; execution probes report SKIP.`};
      if(!json&&!args.includes('--all')) { const hostChecks=macHost?'Checks on this computer: not available on macOS. Jobs do not need them.'
          :sandbox?`Host checks cannot run here: ${sandbox}`:readiness.ready?'Host checks are on.':`Host checks are off. The first job does not need them; to turn them on, see ${docsUrl('docs/operations.md', 'execution-capability-and-check-evidence')}`;
        result=[homeLine,...(bridgeHome.fix&&homeSelected?[`fix: ${bridgeHome.fix}`]:[]),...(bridgeHome.fix||!hasProfile?[]:formatDoctorSummary({layers,cli})),
        // Only a test run by Dalan itself on this computer needs these folders; a patch arrives without them.
        ...(folders&&readiness.ready?[`WARNING: ${folders}`]:[]),...(ownerAlerts.channel==='t3'?[ownerAttentionLine(ownerAlerts)]:[]),
        ...(hasProfile?[...repoNotes,...[...repoWarnings,...t3Warnings].map(warning=>`WARNING: ${warning}`)]:[]),hostChecks,`Every single reading, for a report: ${cli} doctor --all`].join('\n'); plainOutput=true; }
      else if(!json) { result=[homeLine,...(folders?[`WARNING: ${folders}`]:[]),...(bridgeHome.fix&&homeSelected?[`fix: ${bridgeHome.fix}`]:[]),ownerAttentionLine(ownerAlerts),...formatDoctorLayers({layers,first_blocking:firstBlocking,setup_readiness:setupReadiness}),T3_STOP_FENCE_LINE,macHost?`host executor: ${macReason}`:`host executor: ${backend.name} v${backend.version}: ${readiness.ready?'ready':readiness.reason===RESOURCE_LIMITS_UNAVAILABLE?'off (optional: only jobs that run checks on this computer need it; a first job does not)':`not ready (${readiness.reason})`}`,...(macHost?[]:[`pasta (install phase network): ${pasta??'not found; the install phase fails closed'}`,...(readiness.ready?['declared capabilities:',...Object.entries(backend.capabilities).map(([name,state])=>`  ${name}: ${state}`)]:['declared capabilities: not checked while host checks are off'])]),...(hasProfile?['repository access:',...repoPolicies.map(policy=>`  ${policy.worker}: ${policy.mode}${policy.repos?.length?` (${policy.repos.join(', ')})`:''}${policy.denied?.length?` except ${policy.denied.join(', ')}`:''}`),...repoNotes,...[...repoWarnings,...t3Warnings].map(warning=>`WARNING: ${warning}`)]:[]),
        ...(macHost?[]:[sandbox?`Host checks cannot run here: ${sandbox}`:readiness.ready?'Host checks are on.':`Host checks are off. The first job does not need them; to turn them on, see ${docsUrl('docs/operations.md', 'execution-capability-and-check-evidence')}`])].join('\n'); plainOutput=true; }
      break;
    }
    case 'checks': {
      const sub=args[0];
      const {planEnable,describePlan,applyEnable,applyDisable,hostChecksStep,folderWarning,listChecks,defaultFiles,NEEDS_LINUX}=await import('../src/checks-enable.mjs');
      const files=defaultFiles(), platform=process.platform;
      const parseJson=(flag,text)=>{ try { return JSON.parse(text); } catch { throw new Error(`checks: ${flag} must be valid JSON`); } };
      const need=flag=>{ const v=option(flag); if(args.includes(flag)&&(v==null||v.startsWith('--'))) throw new Error(`checks: ${flag} requires a value`); return v; };
      if(sub==='list') {
        refuseUnknownOptions('checks list',{flags:['list','--json']});
        const rows=listChecks(files);
        result=json?{checks:rows}:rows.length?rows.map(r=>`${r.repo}  ${r.check_id}  ${r.enabled?'allowed':'not allowed'}${r.command?`  ${r.command}`:''}${r.setup?`  [setup: ${r.setup}]`:''}${r.enabled&&r.runs_by_default===false?`\n  not run by itself: enabled by an earlier version. To have jobs run it, run dalan checks enable ${r.repo} again (with the same options)`:''}`).join('\n'):'no owner checks configured';
        plainOutput=!json; break;
      }
      if(sub==='disable') {
        const [repo,id,...extra]=args.slice(1).filter(a=>a!=='--json');
        if(!repo||extra.length||repo.startsWith('-')||(id&&id.startsWith('-'))) throw new Error('checks disable requires OWNER/REPO [ID]');
        const done=applyDisable({repo,checkId:id},files);
        result=json?done:done.removed_pairs.length?`disabled ${repo}: ${done.removed_pairs.join(', ')}${done.removed_entries.length?`; removed check entries: ${done.removed_entries.join(', ')}`:''}`:`nothing to disable for ${repo}`;
        plainOutput=!json; break;
      }
      if(sub!=='enable') throw new Error('checks requires enable OWNER/REPO, list, or disable OWNER/REPO [ID]');
      let repo;
      for(let i=1;i<args.length;i++) {
        const a=args[i];
        if(['--dir','--check','--argv','--setup','--inputs','--companion'].includes(a)) { i++; continue; }
        if(['--yes','--json'].includes(a)) continue;
        if(a.startsWith('-')) throw new Error(`checks enable: unknown option ${JSON.stringify(a)}. See the options with: dalan checks --help`);
        if(repo) throw new Error(`checks enable: unexpected argument ${JSON.stringify(a)}`);
        repo=a;
      }
      if(!repo) throw new Error('checks enable requires OWNER/REPO');
      // Host checks are Linux only: say so before asking for anything, and write nothing.
      if(platform!=='linux') { const step=hostChecksStep({platform}); result=json?{written:false,host_checks:step}:`${repo}: ${step.message}`; plainOutput=!json; break; }
      const argvText=need('--argv'), setupText=need('--setup'), inputsText=need('--inputs'), companionText=need('--companion');
      const plan=planEnable({repo,companion:companionText?parseJson('--companion',companionText):undefined,dir:need('--dir')??undefined,checkId:need('--check')??'default',argv:argvText?parseJson('--argv',argvText):undefined,setup:setupText?parseJson('--setup',setupText):undefined,inputs:inputsText?inputsText.split(',').map(x=>x.trim()).filter(Boolean):undefined});
      if(!json) console.log(describePlan(plan,files));
      if(!args.includes('--yes')) {
        if(!process.stdin.isTTY||!process.stdout.isTTY) throw Object.assign(new Error('confirmation_required: rerun with --yes'),{local_code:'confirmation_required'});
        const {createInterface}=await import('node:readline/promises');
        const rl=createInterface({input:process.stdin,output:process.stdout});
        let answer; try { answer=await rl.question('Write these now? [y/N] '); } finally { rl.close(); }
        if(!/^y(es)?$/i.test(answer.trim())) { result=json?{written:false,declined:true}:'nothing written'; plainOutput=!json; break; }
      }
      const written=applyEnable(plan,files);
      const step=hostChecksStep({platform,home,restart:args.includes('--yes')});
      const warning=folderWarning();
      const {tryCheck,describeTrial}=await import('../src/checks-trial.mjs');
      let trial=null;
      if(!['unsupported','prerequisites_missing'].includes(step.state)) {
        console.error(`Written. Now running the tests of ${repo} once on its unchanged code, for at most ten minutes. You may stop this with Ctrl-C: the check stays on.`);
        trial=await tryCheck({repo,dir:need('--dir')??null,spec:plan.spec});
        if(trial.outcome==='stopped') process.exitCode=130;
      }
      result=json?{written:true,repo,check_id:plan.check_id,...written,host_checks:step,...(trial?{trial}:{}),...(warning?{warning}:{})}
        :[...(warning?[`WARNING: ${warning}`]:[]),written.already_enabled?`already enabled: ${repo} ${plan.check_id} (nothing changed)`:`enabled ${repo} ${plan.check_id}${[written.checks.backup,written.allowlist.backup].filter(Boolean).map(b=>`\n  backup: ${b}`).join('')}`,
          `host checks: ${step.message}`,...(step.restart?[`restart the service to apply: ${step.restart}`]:[]),...(step.restarted?['service restarted']:[]),...(step.restarted||(step.state==='on'&&!(args.includes('--yes')&&step.restart))?[]:[`jobs on this repository return untested patches until host checks are on`]),...(trial?[describeTrial(trial,repo)]:[])].join('\n');
      plainOutput=!json; break;
    }
    default: throw new Error(`unknown command "${command}"`);
  }
  // An agent in a long turn hears here of what waits, and so does one without a hook. Before the result: many read only its last line.
  if(['get','wait','status','jobs','recent-jobs','submit','questions','answer','decide','cancel'].includes(command)) { const waits=await waitingLine({reply:true}); if(waits) console.error(waits); }
  // JSON and piped output keep a worker's words as sent, so stderr says what they are, before them. A terminal's own views mark them.
  if(['get','wait','questions','inbox','submit'].includes(command)&&(!plainOutput||!process.stdout.isTTY)&&(workerWords||holdsWorkerWords(result))) console.error(REPORT_NOTICE_LINE);
  const shown=plainOutput ? terminalSafe(result) : jsonTerminalSafe(waitOutput||json||oneLine ? JSON.stringify(result) : JSON.stringify(result, null, 2));
  // What follows from the output needs to know that it went out: a full disk or a closed pipe is no output.
  if(afterOutput) await new Promise((done,failed)=>{ process.stdout.once('error',failed); process.stdout.write(shown+'\n',error=>error?failed(error):done()); })
    .catch(error=>{ afterOutput=null; process.exitCode=1; console.error(`dalan: the output could not be written (${error.code??error.message}); nothing is marked as read`); });
  else console.log(shown);
  if(endNote) console.error(endNote);
  if(afterOutput) await afterOutput().catch(error=>console.error(`dalan: the message stays unread (${error.message})`));
}
// Human error text. A refused assignment that only failed the schema check reads like any other error: the cause, one
// fix with the example, and "nothing was queued". Byte counts are shown only when the bridge measured the brief.
function humanError(e) {
  if(e.ownerActionRefusal) return `dalan: ${e.message}\ndalan: fix: ${e.fix[0]}`;
  if(e.kind==='http'&&e.request_certainty==='unconfirmed'&&e.unconfirmedSubmit) {
    const {id,recovery}=e.unconfirmedSubmit;
    const httpStatus=Number.isInteger(e.http_status)?` (HTTP ${e.http_status})`:'';
    return `dalan: admission unknown for request ${id}${httpStatus}\ndalan: fix: ${recovery}`;
  }
  const fixFor=r=>r.code==='invalid_schema'&&r.field==='assignment'?{...r,fix:`add the missing fields; a valid example: ${JOB_EXAMPLE_URL}`}:r;
  let fix=e.fix, verdict=e.verdict&&Array.isArray(e.reasons)?e:null;
  let message=e.message;
  if(verdict&&!fix&&e.reasons.length===1&&e.reasons[0].code==='invalid_schema'&&e.reasons[0].message===e.message) {
    fix=[fixFor(e.reasons[0]).fix]; verdict=null;
    // The bridge lists the fields it found missing or wrong as "brief, expected_output (a string)". Name each one.
    const wrong=/; missing or wrong: (.+)$/.exec(e.message)?.[1].split(', ').map(item=>{ const [,field,need]=/^(\S+)(?: \((?:must be |an? )?(.+)\))?$/.exec(item)??[null,item,null];
      return need?`${field} must be ${/^\d/.test(need)?need:`${/^[aeiou]/.test(need)?'an':'a'} ${need}`}`:`${field} is missing or invalid`; });
    if(wrong?.length) message=`the job is not a valid assignment: ${wrong.join('; ')}`;
  }
  const bytes=e.bytes?.limits&&(e.bytes.limits.brief||e.bytes.limits.instructions)?e.bytes:undefined;
  if(e.request_certainty) {
    const action=e.action&&e.request_id?` (${e.action}, request ${e.request_id})`:'';
    if(e.kind==='transport')return `dalan: ${message} [${e.local_code}, ${e.request_certainty}]${action}${(fix??[]).map(line=>'\ndalan: fix: '+line).join('')}`;
  }
  return `dalan: ${message}${e.reason?` (${e.code??'no code'}: ${e.reason.split('\n')[0]})`:''}${fix?`\n${fix.map(l=>`dalan: fix: ${l}`).join('\n')}${e.arrived===true||e.request_certainty==='unconfirmed'?'':'\ndalan: nothing was queued or changed'}`:''}${verdict?`\n${formatVerdict({verdict:e.verdict,reasons:e.reasons.map(fixFor),bytes,retry_after_seconds:e.retry_after_seconds}).split('\n').map(l=>`dalan: ${l}`).join('\n')}`:''}`;
}
main().catch(e => { if(isDiskFull(e?.message)) e.message=plainDiskFull(e.message); console.error(json ? JSON.stringify({ error:e.message,kind:e.kind??'local',...(e.code==='consumer_unreachable'?{code:e.code}:{}),...(e.suggested_scope_paths?{suggested_scope_paths:e.suggested_scope_paths}:{}),...(e.verdict?{verdict:e.verdict,reasons:e.reasons,bytes:e.bytes,...(e.retry_after_seconds?{retry_after_seconds:e.retry_after_seconds}:{})}:{}),...(e.fix?{fix:e.fix}:{}),...(e.version_refusal??{}),...(Number.isInteger(e.http_status)?{http_status:e.http_status}:{}),...(e.local_code?{code:e.local_code}:{}),...(e.code==='deleted'?{code:e.code}:{}),...(e.successor_refusal?{code:e.code,successor_refusal:e.successor_refusal}:{}),...(e.code==='settlement_capacity_full'?{code:e.code,...(e.subreason?{subreason:e.subreason}:{}),...(e.scope?{scope:e.scope}:{})}:{}),...(e.reason?{cause_code:e.code??null,reason:e.reason}:{}),...(e.requester_advice?.length?{requester_advice:e.requester_advice}:{}),...(e.request_certainty?{request_certainty:e.request_certainty}:{}),...(e.held?{held:e.held}:{}),...(e.action?{action:e.action}:{}),...(e.request_id?{request_id:e.request_id}:{}) }) : ownCommands(humanError(e))); process.exitCode = e.verdict&&e.verdict in VERDICT_EXIT ? VERDICT_EXIT[e.verdict] : e.stopped ? 128+STOP_SIGNALS[e.stopped] : 1; });
