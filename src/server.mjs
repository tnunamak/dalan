import { safeGithubFailure } from './github-fetch-failure.mjs';
import {createReadyLookWatch,formatReadyLook} from './ready-look-watch.mjs';
import { keptFromCorrected, keptPathsNote, namesPaths, sentPaths } from './correction-repository.mjs';
import { unknownJobHelp } from './unknown-job-help.mjs';
import { questionReminderInterval } from './w2-question-park.mjs';
import { unreadInRepository } from './unread-in-repository.mjs';
import { STATED_MINUTES_TOO_LONG, statedMinutesRefusal, tooLongFor } from './stated-minutes.mjs';
import {validateAssignmentAttemptControls,INVALID_ATTEMPT_CONTROLS} from './assignment-attempt-controls.mjs';
import {recordNonstoredAdmission,readAdmissionRecord} from './admission-accuracy.mjs';
import {assertManagedRestoreTreeClear,assertBridgeDatabaseOpen,provisionEmptyBridgeDatabase} from './restore-start-fence.mjs';
import { submissionLogLabels, logReasonCodes, logSubmissionBytes, t3AuditFailure, startupHeldLogEvent } from './diagnostic-events.mjs';
import {ownPullRequestReminder,withOwnPullRequest} from './worker-self-push.mjs';
import { withAnswerReceipt } from './answer-owner-receipt.mjs';
import {INVALID_SUBMIT_CONTROLS,validateSubmitControls,validateSubmitWaiting} from './submit-controls.mjs';
import { requesterPluginStatus } from './requester-plugins.mjs';
import {SUCCESSOR_CAPACITY_FULL,safeSuccessorCapacityRefusal} from './w4-successor-capacity.mjs';
import { publicOwnerCheckReceipt } from './check-companions.mjs';
import {blockedReportReason,checkFinishResult,finishAttachmentUnavailable,finishResultWorkerReply,finishUnknownFieldError} from './finish-result.mjs';
import {pendingRequesterGet,requesterWaitDisposition} from './requester-result-view.mjs';
import { createOwnerWaitResponses } from './owner-wait-response.mjs';
import {guardStockHarnessLaunch} from './harness-account-launch.mjs';
import { createOwnerWithdrawal, ownerA2aCancellationView } from './a2a-owner-withdrawal.mjs';
const noteAckList={type:'array',maxItems:16,items:{type:'object'},description:'Optional note acknowledgments: note_id, revision_seq, disposition (seen/applied/not_applied), reason_code when not_applied; see ack_results.'};
import { validateNoteAckBatch } from './note-ack-core.mjs';
import {implementationSubmissionWarnings} from './implementation-patch-guidance.mjs';
import {skippedCheckActivity} from './check-response.mjs';
import {deletedArtifactJob,deletedError} from './job-delete.mjs';
import { answerSettledDeadlineWaiters } from './w4-settlement.mjs';
import { asFreshAcpIntent, workOfferFingerprint, readOwnerSecret } from './owner-capability.mjs';
import { inspectOwnerOffer } from './owner-offer-inspection.mjs';
import { isProblemCandidate, problemDocument, PROBLEM_CONTENT_TYPE } from './http-problems.mjs';
import { resolveRequesterRoute, ROUTE_UNLABELLED } from './requester-route.mjs';
import { publicationRequestOf } from './publication-operations.mjs';
import {readOwnedState, bindOwnerProblemResponse, ownerOperation, projectOwnerStatusAttention, tryWriteOwnerProblem, ownerActionProblem} from './owner-http-problems.mjs';
import { createWorkerListenBoundary, isWorkerListen, writeWorkerListen } from './mcp-worker-listen.mjs';
import { writeOwnerCloudEventsPage, ownerCloudEventsMediaType } from './owner-feed-cloud-events.mjs';
import { ACCOUNT as builtinAccount } from './as.mjs';
import { createWorkerInstructionRelease, releaseMetadataKey, builtinReleaseTargets, compatibleReleaseReply } from './worker-release-instructions.mjs';
import { createA2aOwnerWorker, loadA2aOwnerConfig } from './a2a-owner-worker.mjs';
import { createA2aRequester, configureA2aRequester, permitsA2aRequester, requesterOwnerCredentials } from './a2a-requester.mjs';
import { adminRequest } from './admin-http-client.mjs';
import { describePullOffer, maxBatchPull, ownerBoundPullWorker } from './pull-pacing.mjs';
import { PENDING_WAIT_MAX_MS } from './workers.mjs';
import { pendingWaitGate } from './pending-wait-gate.mjs';
import { handoffSkipMarks } from './handoff-skip.mjs';
import { CONNECTING_METHODS, restartHoldReply } from './restart-hold.mjs';
import { updateWindowOpen, refuseDuringUpdate, pendingUpdate, pendingBackupMigration } from './service-update-gate.mjs';
import { createAcceptedRecoveryReplay, createRecoveryPointGate, MANAGED_RECOVERY_POINT_ENFORCED, RECOVERY_POINT_REQUIRED, stopRecoveryChecks } from './service-recovery-point.mjs';
import {createSubmitTurns} from './submit-turns.mjs';
import {routingPolicy,PULL_PAGE_PREFIX} from './pull-queue.mjs';
import {inspect} from 'node:util';
import {createSuccessorGate} from './successor-gate.mjs';
import {callerRouteOfJob} from '../qualification/caller-route.mjs';
import { loopbackRequestAllowed } from './loopback.mjs';
import { normalizeRequestHost } from './gozar-routes.mjs';
import { watchServicePublication } from './route-publication.mjs';
import { createPhaseTrace } from './phase-trace.mjs';
import { createWorkerCallbackEvidence, webhookAckBinding } from './worker-callback-evidence.mjs';
import { createBridgeTelemetry } from './bridge-telemetry.mjs';
import { createFileTracer } from './telemetry-file-tracer.mjs';
import { defaultPath,workspaceRoot,rootWarnings } from './paths.mjs';
import { createDesktopResultNotice } from './desktop-result-notice.mjs';
import {fixtureClockOptions, fixtureOAuthHttpAllowed, readEnv, readFixtureEnv, t3DeliveryDryRun} from './env.mjs';
import { checkUpdateFence } from './update-fence.mjs';
import { acquirePrivateLock, privateLockHeld } from './service-update-lock.mjs';
import { issuerGeneration } from './restore-witness.mjs';
import { pollGeneration, requirePollGeneration, hintGeneration, grantCredential } from './w4-returning-poll.mjs';
import { archiveReaderQualified, boundedArchiveRead, BOUNDED_ARCHIVE_READ, ARCHIVE_LIMITS } from './w4-archive-read.mjs';
import http from 'node:http';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHeldWakeRelease } from './held-wake-release.mjs';
import { createWakeGate, inspectClaudeSession, readRecords, returnRouteIsQuiet, wakeRouteDecision, RETURN_BINDING_NOT_RESUMABLE, RETURN_BINDING_OPTED_OUT, RETURN_BINDING_REASONS, returnBindingReceipt } from './wake.mjs';
import { recordedClaudeConfigs } from './w2-resume-permissions.mjs';
import { noteResumeFetch, sweepResumeFetch } from './w2-host-receipt.mjs';
import { W2_OWNER } from './w2-effects.mjs';
import { continuationPolicyGate } from './w2-owner-policy.mjs';
import { createW2Wake } from './w2-wake-service.mjs';
import { createThreadMessages, THREAD_MESSAGE_RULES } from './thread-messages.mjs';
import { createUnreadReturn } from './unread-return.mjs';
import {createWorkOwner,recordSender} from './work-owner.mjs';
const visitThread=async(...args)=>(await import('./t3-thread-messages.mjs')).visitThread(...args); // a bridge without T3 never loads its T3 code
import { isThreadId } from './requester-thread.mjs';
import { createBuiltinHttpServer, keepConnection } from './builtin-http.mjs';
import { createProtocolOwnerWaiters, materializeProtocolWaiters } from './protocol-owner-waiters.mjs';
import {createProtocolServices} from './protocol-services.mjs';
import {requesterCancelReason} from './protocol-owner-mutations.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { sweepAnswerJournalRetention } from './answer-journal-retention.mjs';
import os from 'node:os';
import { randomBytes, randomUUID, createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { parseDeclaredMode, declareWorkerMode, runnerState } from './worker-mode.mjs';
import { silentWakesLine, startLine, stoppedLine } from './worker-prompt.mjs';
import { agentOf, agentStartLine, shownAgent, shownEarlierAgent, trialWorkerFor } from './trial-agent.mjs';
import { createWorkerMcpObservations, evaluateInstallReadiness } from './install-readiness-proof.mjs';
import { approvalAccess } from './client-approval.mjs';
import { loadWorkers, workerDestinationDeclarations, workerDestinationWarnings, destinationSubmissionWarnings, loadEffectiveOwnerWorkers, hasInstalledDatabase, legacyMarkerPath, seedWorkerRepos, resolveWorker, canUseWorkerConnection, hasCapability, assertTarget, submitTarget, submitFreshExplicitTarget, ensureWorkerRelationship, startWorkerRelationshipAfterApproval, addWorker, validWorkerName, lenderNames, ownWorkers, lenderRecord } from './workers.mjs'; import { SELFCHECK_REDIRECT } from './try-selfcheck.mjs';
import { ableFirst, cannotRunWarning, needsCommands } from './worker-commands.mjs';
import {resolveContinuingWorker,choosableWorkers,earlierWorkerRefusal,pickupWarningFor} from './workers.mjs';
import {publicTitleWarnings} from './public-text.mjs';
import { parsePublishGrant } from './publication-authority.mjs';
import { parseFinishUsage, parseWorkerRuns, parseWorkerSession } from './worker-runs.mjs';
import { boundWorkerPinChecks, workerCheckReadiness } from './worker-check-pin.mjs';
import {validateWorkerFailureType,workerFailureTypes} from './failure-type.mjs';
import { Store, SUPPORTED_SCHEMA_VERSION, HANDOFF_ACQUISITION_PREFIX, HANDOFF_START_MS, QUESTION_PURPOSES, PROVIDER_REFUSAL, nonterminalOutcome, validateProtocol, loadRedeliveryLimits, resumeNudge, pausedClaimMessage } from './store.mjs';
import {createArtifactDownloadGuard,protocolArtifactChunk} from './protocol-artifact-commands.mjs';
import { sendWebhook, validSecret, WEBHOOK_TRANSPORT_UNSUPPORTED, webhookFailureState, httpsIpLiteral, HTTPS_IP_LITERAL_REASON } from './webhooks.mjs';
import { workerWakeBodyRefusal } from './webhook-events.mjs';
import { pauseLength } from './operator-pause.mjs';
import { stewardHealth, stewardStatus } from './steward-health.mjs';
import { openRecord, stewardDir } from './steward-record.mjs';
import { noPullRequestLine, stewardWord } from './no-pull-request.mjs';
import { autoDraftOf, baseAdvanceOf, loadStewardPolicy, prBaseOf, repoPolicy, trustsWorkerAnywhere } from './steward-policy.mjs';
import { checkAlerts, sanitizeAlertFields, redactNote } from './alerts.mjs';
import { ownerAttention, bindOwnerAttention } from './owner-attention.mjs';
import { agentMessages, agentReceipt, isAgentMessageId } from './agent-messages.mjs';
import { CALL_RULES, createAgentCalls } from './agent-calls.mjs';
import { redactOutput, redactSinkText, redactLogEntry, registerSecret } from './redaction.mjs';
import { isCrash, safeDiagnostic } from './diagnostic.mjs';
import {ClaimRecoveryError,observeClaimFailure,runRecoverableClaim} from './claim-recovery.mjs';
import { NOTE_ACKS_HINT, advertiseToolList, selectWorkerToolList } from './worker-tool-list.mjs';
import { confinedDescriptorCapability, confinedWorkspaceTools } from './confined-descriptor.mjs';
import { Workspace, noteMirrorUse, NOT_IDENTIFIED, endedCheckAvailability, pinnedScopedSource, SCOPED_SOURCE_MAX_BYTES, uploadedPatchRefusal } from './workspace.mjs';
import { captureOwnerReportArtifact } from './owner-report-artifact.mjs';
import { ownerBuildRead, isExactOwnerArtifact, REPORT_NOTICE } from './owner-report-return.mjs';
import {normalizeW2Horizon} from './w2-artifact-retention.mjs';
import {assertW2OrdinarySubmission,assertW2PrivateSubmission} from './w2-submit-consent.mjs';
import {withReusedStatements} from './reused-statements.mjs';
import {listedState} from './inbox.mjs';
import {serveW2InboxProjection,serveW2ReportProjection,recentOwnerRequestIds,settledForInbox,sessionNoticeOwnsRequest,ensureRecentOwnerInboxIndexes} from './w2-owner-inbox.mjs';
import {buildReceiptIndex} from './receipt-index.mjs';
import {workArtifactProjection,bindWorkArtifact,ONWARD_PROJECTION_UNQUALIFIED,NATIVE_HTTP_IDENTITY_MISMATCH,ARTIFACT_INTEGRITY_FAILURE} from './scoped-artifact-projection.mjs';
import {ownerInboxStream} from './w2-owner-inbox-stream.mjs';
import { loadMainThreadIds, t3ReadToolsOff, detachedQuestionRouteStatus, detachedQuestionRouteChange } from './limits.mjs';
import { backfillOrdinaryRetention } from './ordinary-retention.mjs';
import { assertRequesterAllowance, describeRequesterAllowance, isTextJob, loadRequesterAllowance } from './requester-allowance.mjs';
import { createOwnerLimitObservations, limitForSubmitRefusal } from './owner-limit-observations.mjs';
import { currentConfirmation, repoConfirmed, requireConfirmation, reviewConfirmation, scopeConfirmationActor, scopeSnapshot, settleConfirmation } from './scope-confirmation.mjs';
import {openResultsNote} from './open-results.mjs';
import {movedFinishReplay,allowedNow,finishEnds,preferredWorkers,workerRecord as sameJobWorkerRecord,takeWaiting,handOverNote} from './same-job-attempts.mjs';
import { parseDelivery } from './delivery.mjs';
import { createDestinations, maxT3ThreadIdLength, routeQualifications } from './destinations/index.mjs';
import { callerRoutes } from './caller-route-status.mjs';
import { AckLedger, observeDeliveryAcceptance } from './ack-ledger.mjs';
import { NotifyLedger, notifyKey } from './notify-ledger.mjs';
import { createDrainRunner } from './drain-runner.mjs';
import { assertTaskSize, briefSize, renderAssignment, validateSubmissionAsync, canonicalGithubRepo } from './submission-policy.mjs';
import { compileWorkOrder, projectWorkOrderPreview, reasonsFromError, strongest } from './work-order.mjs';
import { requesterLocalContextMaxBytes, withholdRequesterText } from './requester-local-context.mjs';
import { createSendsInPreparation } from './sends-in-preparation.mjs';
import { preparationPause, preparationTry, tellPreparationFailed } from './destinations/preparation-wait.mjs';
import { anyHeld, assertHeldRetryContent, deferHeldFollowup, dueFollowups, endsByItself, followupAlertKey, refusedAssignment, refusalWords, startWaitsFor, followupDeferralLog, followCarry, hasHeldFollowup, heldOwnerState, heldOwnerView, heldView, mayRun, notCompleted, priorOutcome, releaseBody, settle, submitAfter } from './held-followups.mjs';
import { adviceFor, notStoredAdvice, refusalText, adviceFromVerdict, lifecycleAdvice, ownerAccessError, publicOwnerDenial } from './requester-advice.mjs';
import { assertNoDeclaredConsumer, unprovenSource } from './consumers.mjs';
import { preflightPR, createQueuedPrReviewWatch, QUEUED_PR_REVIEW_INTERVAL_MS } from './pr-preflight.mjs';
import { admitImplementation, unfinishedLook, untestedCheckNote } from './check-readiness.mjs';
import { publicationBar, readMaterializeGrant } from './publication-permission.mjs';
import { hostReadiness, admissionExecution, mayFillInWorker, mayObserveImplicitHost, parseRequiredCapabilities, admitHostExecution, admitAdapterCapabilities, ADAPTER_CAPABILITY_NAMES, PINNED_CHECKOUT_PREPARED_DEPENDENCIES, withEvidence } from './execution.mjs';
import { isFilteredHostRead, hostCheckAuthorization } from './host-execution-policy.mjs';
import { admitWholeRoute } from './w4-route.mjs';
import { buildTestSummary } from './build-test-summary.mjs';
import { implementationPatchNote } from './implementation-completion-words.mjs';
import { describeHostCheckObservations } from './delegated-result-fields.mjs';
import { settleVerificationWithoutRun, settleOverdueVerifications, readPrivateMaterializedCandidate } from './delegated-results-store.mjs';
import { admittedW5, checkPreparation, readW5Admission } from './w5-admission-contribution.mjs';
import { assignmentInput, loadCapacity, mirrorPath, ownerChecks, hostGitEnv } from './projects.mjs';
import { createPinCopier } from './pin-copy.mjs';
import { createLentEnvironments, LentError } from './lent-env.mjs';
import { createLentSource, createMirrorProvider } from './lent-source.mjs';
import { createLentRuns } from './lent-run.mjs';
import { createHostLentStopObserver } from './host-lent-stop-observer.mjs';
import { attachedReferenceNames, createLentTools, noteAttachedClaimTools } from './lent-tools.mjs';
import { createSavedTools } from './saved-tools.mjs';
import { createPinOfferReadiness } from './pin-offer-readiness.mjs';
import { authConfig, assertPublicRouteAuth, isLoopbackBindHost, protectedResource, challenge, verifyBearer, needScope } from './auth.mjs';
import { beginMcpOutcome, recordMcpResponse, pathShape, uaToken } from './mcp-outcome.mjs';
import { retainLifecycle, controlScopeText, withCheckBusy, withCheckOutcome } from './lifecycle.mjs';
import { createMetricsThread } from './metrics-thread.mjs';
import { createHomeSize, diskRoom } from './home-size.mjs';
import { createHistoryThread } from './history-thread.mjs';
import { hasLocalAttachment } from './local-attachment-result.mjs';
import { createWorkerIdleReporter } from './worker-declared-idle.mjs';
import { runCapFields } from './worker-claim-projection.mjs';
import { projectWorkerStatus } from './worker-status-read.mjs';
import { createEmptyLookTracker } from './worker-empty-look.mjs';
import {createWorkerStarvation, inspectWorkerStarvation, starvationSampleMs} from './worker-starvation.mjs';
import { normalizeMeta } from './objectives.mjs';
import { createRequestLog } from './request-log.mjs';
import { createLoopbackProbe } from './loopback-probe.mjs';
import { endWithParent, logShutdownSignals } from './shutdown-signal.mjs';
import { canonicalScopes, offeredScopes, legacyScopeNames, wireScope } from './scopes.mjs';
import { acquireAsOwner, loadAsConfig, loadKeys } from './as-files.mjs';
import { takeAppLine, appLineHello, writeAppLine } from './app-approval.mjs';
import { endedSignInResult } from './ended-sign-in.mjs';
import { checkPrivateBridgeDirectory, checkPrivateBridgeDb, readStartupCredential } from './private-startup-files.mjs';
import { inspectManagedServiceStartup, repairInterruptedManagedOwnerPublish, bindManagedServiceOwner, managedServiceDataPath, readServiceOperatorKey, pinManagedServiceOwnerOnStart } from './service-home-binding.mjs';
import { worstObservation, homeStorageRefusal } from './home-storage.mjs';
import { createSignal, forgetWakeAddress, keepWakeAddress } from './signal.mjs';
import { adminSocketPathError, adminSocketPath, ensureAdminSocketDir } from './admin-socket.mjs';
import { recentOwnedJobs } from './recent-requester-jobs.mjs';
import {createRegistryArchiveRead, createToolRegistry, createT3PostHandler, RegistryError, registryMcpErrorResult, projectToolGrants} from './tool-registry.mjs';
import { assertReachableWithDisposition, selectReachabilityDisposition } from './reachability-disposition.mjs';
import {SUPPORTED_ASSIGNMENT_VERSIONS, ASSIGNMENT_VERSION_REFUSAL, requireSupportedAssignmentVersion, workContractDiscovery} from './contract-versions.mjs';
import { admissionConsumer as consumerAtAdmission, admissionAction, assertConsumerReachable, REACHABILITY_ENFORCED, reachabilityEnforcedFor, assertSameConsumer, ACTION_REQUIRED, CONSUMER_REQUIRED, CONSUMER_UNREACHABLE, CONSUMER_CHANGED, isConsumerName, shownDecision, CONSUMER_CONTRACT_VERSION, OFFER_ACTION, SENT_BY_HEADER, readSentBy } from './consumer.mjs';
import { w1LegacyAdmissionClosed, w1Live } from './w1-chooser.mjs';
import { ownerIssuerFingerprint } from './w1-retirement.mjs';
// A contract-version-1 submit with no consumer stays admitted as unnamed-legacy until the W1 cutover release, then is refused.
const admissionConsumer=(sent,version)=>consumerAtAdmission(sent,version,!w1LegacyAdmissionClosed());
// The names a read says it speaks as (comma separated). A caller's claim counts only against the job's stored consumer.
const readersOf=value=>typeof value==='string'?value.split(',').filter(isConsumerName):[];
import { WORKER_QUESTION_GUIDANCE, WORKER_QUESTION_GUIDANCE_DIRECT, CHECKPOINT_GUIDANCE } from './worker-instructions.mjs';
import { acceptsMcpEventStream } from './mcp-sse.mjs';
import { cancelHttpRequest, decodeMcpRequestBody, sdkHttpExchange, writeSdkHttpExchange, workerHttpResult } from './mcp-sdk-http.mjs';
import { claimInternalErrorFrame, recordClaimInternalError, snapshotClaimQueue } from './claim-internal-error.mjs';
import { sdkDiscovery } from './mcp-sdk-discovery.mjs';
import { witnessRootFor } from './restore-witness.mjs';
import { markSeen } from './worker-rhythm.mjs';
import { ISSUE_TRANSPORT_SESSIONS, currentTransportSession, endTransportSession, grantTransportSession, issueTransportSession, observeTransportSession } from './transport-sessions.mjs';
import { workContinuity } from './work-recovery.mjs';
// The warning that a send to this worker would carry, or null. A failed look is no reason to hold up the send.
const silentPickup=(store,worker)=>{ try { return pickupWarningFor(worker,store.workerPickupEvidence(worker)); } catch { return null; } };

export async function main({protocolServiceAdapters,loopbackOnly=false}={}) {
if(typeof loopbackOnly!=='boolean')throw new Error('loopbackOnly must be boolean');
process.umask(0o077);
// First, before anything can start a child process: the line that an app left for approvals (docs/app-approval.md), or null.
const appLine=takeAppLine();
const home = os.homedir();
// New admission only: refuse a consumer with no way to take the result in (src/consumer.mjs READER_REACHABILITY), for each
// kind REACHABILITY_ENFORCED turns on (steward, session, subagent and T3). Steward state is stewardHealth(), the
// same source /status and the alerts use. T3 state is the live route records /status shows as caller_routes (callerRoutes), read
// at each check: qualified only when the records hold at least one T3 route and every T3 route is qualified; an unreadable record
// set counts as not qualified. Reachability uses the bridge-selected disposition, never the raw request's return mode.
const reachabilityEnforced=()=>process.env.NODE_ENV!=='production'&&readEnv('DALAN_TEST_REACHABILITY_ENFORCED')==='1'?true:REACHABILITY_ENFORCED;
const t3RouteQualified=()=>{
  const routes=callerRoutes(readFixtureEnv('DALAN_TEST_ROUTE_RECORDS_DIR')||undefined);
  const t3=routes==='unavailable'?[]:routes.filter(route=>String(route.route_id).startsWith('t3-'));
  return t3.length>0&&t3.every(route=>route.qualified===true);
};
const assertReachable=(consumer,body,delivery,disposition)=>assertReachableWithDisposition(consumer,disposition,{delivery,enforced:reachabilityEnforced(),
  // A session that Dalan knows hears of its result: it is called, or it is told at its next turn or its next use of Dalan (src/agent-calls.mjs).
  callerWaiting:body?.caller_waiting===true||body?.consumer_waits===true||agentCalls.knows(consumer),
  subagentId:body?.subagent_id,stewardEnabled:(()=>{try{return stewardHealth({home}).enabled===true;}catch{return false;}})(),
  t3RouteQualified:reachabilityEnforcedFor(consumer,reachabilityEnforced())&&consumer?.startsWith('t3:')?t3RouteQualified():false});
assertManagedRestoreTreeClear(home); // the managed home is not inferred from a resolved data alias
const configDir = defaultPath(home,'.config/dot-bridge');
const selectedDataDir = defaultPath(home,'.local/share/dot-bridge');
const managedLaunch=path.resolve(process.argv[1]??'')===path.join(home,'current','src','server.mjs');
// Inspect the resolved destination before the existing storage check or any writes.
const {receipt:managedInstall,data:dataDir}=inspectManagedServiceStartup(home,configDir,selectedDataDir,{managedLaunch});
if(managedInstall?.install_store==='pending')
  throw Object.assign(new Error('The first Dalan install has not finished initializing its Store. Rerun the same service install.'),{code:'service_store_initialization_pending'});
let bridgeDb=path.join(dataDir,'bridge.db');
const stateDir = defaultPath(home,'.local/state/dot-bridge');
// Clients derive short socket names from the configured path, not its symlink target.
const socket=adminSocketPath(selectedDataDir);
const socketPathError=adminSocketPathError(socket);
if(socketPathError) throw socketPathError;
const pathWarnings=rootWarnings(home); // Capture before startup creates any files.
const loopback=readEnv('DALAN_LOOPBACK')==='1';
if(loopback && readEnv('DALAN_AUTH_MODE')!=='builtin') throw new Error('DALAN_LOOPBACK=1 requires DALAN_AUTH_MODE=builtin and valid bearer tokens');
const builtinMode=readEnv('DALAN_AUTH_MODE')==='builtin';
// Refuse a second owner before creating or changing env, operator keys, databases, logs or sockets.
const configuredBind=readEnv('DALAN_BIND_HOST');
if((loopback||builtinMode||loopbackOnly) && configuredBind!==undefined && configuredBind!=='127.0.0.1') throw new Error('loopback mode requires DALAN_BIND_HOST=127.0.0.1');
const testHttpAllowed=fixtureOAuthHttpAllowed();
// The effective listener host: loopback modes bind 127.0.0.1, otherwise the configured host or the 0.0.0.0 default.
const effectiveBindHost=(loopback||builtinMode||loopbackOnly)?'127.0.0.1':(configuredBind||'0.0.0.0');
const externalPublicBind=readEnv('DALAN_AUTH_MODE')==='oauth'&&!loopback&&!loopbackOnly&&!isLoopbackBindHost(configuredBind||'0.0.0.0');
const insecureFlags=['DALAN_DEV_ALLOW_UNAUTHENTICATED','DALAN_ALLOW_INSECURE_PUBLIC'].filter(name=>process.env.NODE_ENV!=='production'&&readEnv(name)==='1');
if(externalPublicBind && readEnv('DALAN_TRUST_PROXY')!=='1' && !testHttpAllowed) {
  if(insecureFlags.length) throw new Error(`refusing to start on a non-loopback bind with ${insecureFlags.join(' and ')} set: neither flag bypasses the TLS reverse proxy requirement; unset the flag, bind to loopback (DALAN_BIND_HOST=127.0.0.1, ::1 or localhost), or put a TLS reverse proxy in front and set DALAN_TRUST_PROXY=1`);
  throw new Error('non-loopback HTTP requires a TLS reverse proxy and DALAN_TRUST_PROXY=1; use DALAN_LOOPBACK=1 for local HTTP');
}
{
  // Refuse a synced or network-mounted home before any state is written; an unobservable home starts but is not treated as proof.
  const storage=worstObservation([dataDir,configDir,stateDir]);
  const refusal=homeStorageRefusal(storage);
  if(refusal) throw new Error(refusal);
  if(storage.supported==='unknown') console.error(`dalan: startup: home storage could not be observed (${process.platform}); not treated as isolation evidence`);
}
// An update in flight names the one release allowed to serve; refuse before any lock, database or socket is touched.
try { checkUpdateFence({home,version:JSON.parse(fs.readFileSync(new URL('../package.json',import.meta.url),'utf8')).version}); }
catch(error) { console.error(`dalan: startup: ${error.message}`); process.exit(1); }
const asOwner=builtinMode?acquireAsOwner(configDir):null;
if(managedInstall)managedServiceDataPath(home,selectedDataDir,{...managedInstall,install_data_path:dataDir},{create:true});
for (const dir of [configDir, dataDir, stateDir]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
checkPrivateBridgeDirectory(dataDir);
// v3 W6.1 and Amendment 4: one owner per home. The built-in authorization server's lock above covers only that mode, so every mode takes
// this one on the data directory, where the Store lives. The kernel releases it when this process ends, however it ends. The
// exit handler below holds the only reference to the lock's database handle: without it the garbage collector closes the handle
// and drops the lock while the service still runs. A second service on the same home stops here, before it opens the Store or
// takes over the admin socket.
const homeOwnerLock=(()=>{
  try { return acquirePrivateLock(path.join(dataDir,'home-owner.sqlite'),`another Dalan service already owns this home (${dataDir}); a home has one owner. Stop that service, or give this one its own home`); }
  catch(error) { console.error(`dalan: startup: ${error.message}`); process.exit(1); }
})();
process.on('exit',()=>{try{homeOwnerLock();}catch{}});
const envPath = path.join(configDir, 'env');
const envText=readStartupCredential(envPath,64*1024,()=>`BRIDGE_PATH_SECRET=${randomBytes(32).toString('hex')}\n`);
const secret = /^BRIDGE_PATH_SECRET=(.+)$/m.exec(envText)?.[1];
if (!secret || !/^[a-f0-9]{64}$/.test(secret)) throw new Error('invalid BRIDGE_PATH_SECRET');
const operatorFile=path.join(configDir,'operator.key');
let operatorKey,managedOwner=null;
if(managedInstall) {
  const inspected=inspectManagedServiceStartup(home,configDir,selectedDataDir,{managedLaunch:true});
  if(inspected.data!==dataDir||JSON.stringify(inspected.receipt)!==JSON.stringify(managedInstall))
    throw Object.assign(new Error('The managed Dalan install receipt changed during startup.'),{code:'service_owner_binding_mismatch'});
  // A kill during first owner-record publication leaves a second link on the record; clear it here, under the home lock, before any strict read.
  repairInterruptedManagedOwnerPublish(home,configDir,selectedDataDir,inspected.receipt);
  // A provable legacy receipt gets its owner pin recorded here, under the home lock; otherwise the receipt inspected above is the one used.
  const current=inspected.owner_pin_pending
    ? pinManagedServiceOwnerOnStart(home,configDir,selectedDataDir,inspected.receipt)
    : inspected.receipt;
  operatorKey=readServiceOperatorKey(configDir,{startup:true});
  managedOwner=bindManagedServiceOwner(home,configDir,selectedDataDir,operatorKey,{...current,install_data_path:dataDir});
} else {
  operatorKey=readStartupCredential(operatorFile,256,()=>randomBytes(32).toString('hex')+'\n').trim();
  if(!operatorKey)throw new Error('operator key is empty');
}
// The first message on the line says whether this Dalan can take approvals at all. A "no" ends the start.
const lineRefusal=cannot=>{
  writeAppLine(appLine,appLineHello(JSON.parse(fs.readFileSync(new URL('../package.json',import.meta.url),'utf8')).version,cannot));
  if(!cannot) return false;
  console.error(`dalan: startup: ${cannot.message}`); appLine.ref(); appLine.end(()=>appLine.destroy()); asOwner?.release(); process.exitCode=1;
  return true;
};
// Said before the worker file is read: without built-in sign-in, a file from `init` does not load.
if(appLine&&!builtinMode) { lineRefusal({code:'built_in_sign_in_required',message:'Approvals from an app need DALAN_AUTH_MODE=builtin.'}); return; }
// The path secret and operator key are credentials this process holds: every sink masks them by value.
registerSecret(secret);registerSecret(operatorKey);
const externalOauth=builtinMode?null:authConfig();
const workersFile=readEnv('DALAN_WORKERS_FILE')||path.join(configDir,'workers.json');
const workers=loadWorkers(workersFile,{builtin:builtinMode,auditGrants:true}),legacyProfile=workers.legacy===true;
// Before any data is opened.
if(appLine&&lineRefusal(legacyProfile?{code:'worker_file_required',message:'Approvals from an app need a home with a worker file: set it up with dalan init --worker NAME.'}:null)) return;
const redeliveryLimits=loadRedeliveryLimits();
const asConfig=builtinMode?loadAsConfig(configDir,{loopback,allowHttp:testHttpAllowed}):null;
if(builtinMode) loadKeys(configDir);
const oauth= builtinMode ? {builtin:true,OAUTH_AUDIENCE:new URL(`/${secret}/mcp`,asConfig.public_url).href,OAUTH_CHALLENGE_SCOPE:'dalan.read dalan.work'} : externalOauth;
assertPublicRouteAuth(oauth,undefined,{bindHost:effectiveBindHost});
const oauthMetadata=oauth??authConfig(undefined,false);
if(oauthMetadata&&readEnv('DALAN_CATALOG_PROFILE')==='legacy-v46') oauthMetadata.legacyScopeNames=true;
if(oauthMetadata) oauthMetadata.OAUTH_RESOURCE_METADATA=new URL(`/.well-known/oauth-protected-resource/${secret}/mcp`,oauthMetadata.OAUTH_AUDIENCE).href;
const claimCapacity=loadCapacity();
const catalogProfile=readEnv('DALAN_CATALOG_PROFILE')||'stable';
const batchClaimProfile=catalogProfile==='batch-claim-v1';
const workerToolList=selectWorkerToolList(readEnv('DALAN_WORKER_TOOL_LIST'));
// Amendment 14 opt-in: the one setting that turns on executor readiness (poll-borne observations and the claim-time guard).
const executorReadiness=readEnv('DALAN_EXECUTOR_READINESS')==='1';
const t3ToolsSetting=readEnv('DALAN_ENABLE_T3_TOOLS')??'0';
if(!['0','1'].includes(t3ToolsSetting))throw new Error('DALAN_ENABLE_T3_TOOLS must be 0 or 1');
const t3ToolsEnabled=t3ToolsSetting==='1';
// Scope offers follow the same setting: one read of the env, handed to the AS and the metadata config.
for(const config of [oauth,oauthMetadata]) if(config) config.t3Tools=t3ToolsEnabled;
if(!['stable','questions-v1','protocol-v0','legacy-v46','batch-claim-v1'].includes(catalogProfile)) throw new Error('DALAN_CATALOG_PROFILE must be stable, questions-v1, protocol-v0, legacy-v46 or batch-claim-v1');
if(protocolServiceAdapters&&catalogProfile!=='protocol-v0')throw new Error('protocol dependencies require protocol-v0 profile');
const port=Number(readEnv('DALAN_PORT')||8787);
if(!Number.isInteger(port)||port<0||port>65535) { const error=new RangeError(`options.port should be >= 0 and < 65536. Received ${port}`); error.code='ERR_SOCKET_BAD_PORT'; throw error; }
if(loopback && (new URL(asConfig.public_url).origin!==`http://127.0.0.1:${port}` || port===0)) throw new Error('loopback public_url must be http://127.0.0.1:<DALAN_PORT> with a fixed port');
const envDeferQueued=readEnv('DALAN_DEFER_QUEUED')===undefined?null:Number(readEnv('DALAN_DEFER_QUEUED'));
if(envDeferQueued!==null&&(!Number.isSafeInteger(envDeferQueued)||envDeferQueued<1)) throw new Error('DALAN_DEFER_QUEUED must be a positive integer');
loadMainThreadIds();
t3ReadToolsOff();
loadRequesterAllowance(); // Validate startup input; actual admission re-reads its effective policy.
if(t3ToolsEnabled&&!legacyProfile) {
  const t3Workers=[...workers.workers].filter(([,worker])=>worker.capabilities.has('t3'));
  if(t3Workers.length) {
    const {t3Available}=await import('./t3.mjs');
    for(const [name] of t3Workers) if(!t3Available()) { console.error(`dalan: startup: worker ${name} has capability t3 but the t3 command was not found on PATH; install T3 Code (or set DALAN_T3_COMMAND) or remove the capability`); process.exit(1); }
  }
}
function currentRepoPolicy() {
  if(!legacyProfile&&!fs.existsSync(workersFile)) throw new Error('worker profile disappeared; repository policy is unavailable');
  const profile=loadWorkers(workersFile,{builtin:builtinMode,auditGrants:true,
    builtinConnectionIds:worker=>as.store.liveConnectionIds(worker)});
  profile.lenders=workers.lenders; // so that a refusal lists no lender either
  return profile;
}
// Only the private owner socket returns the config declarations, without
// auditing repository grants, resolving connection identities or changing settings.
function ownerWorkerDestinations() {
  try {
    const profile=loadWorkers(workersFile,{builtin:builtinMode});
    if(!legacyProfile&&profile.legacy) return {worker_destinations_state:'unavailable'};
    // Declarations come from the owner's worker config; the bridge never checks them, so every consumer gets the label.
    const warnings=workerDestinationWarnings(profile);
    return {worker_destinations:workerDestinationDeclarations(profile),worker_destinations_state:'declared_not_verified',
      ...(Object.keys(warnings).length?{worker_data_flow_warnings:warnings}:{})};
  } catch { return {worker_destinations_state:'unavailable'}; }
}
// Owner-only log line: keep nested causes, but bound the size and never run a custom inspect hook from a loaded error.
const CONFIG_ERROR_INSPECT={depth:6,maxStringLength:8192,maxArrayLength:50,breakLength:Infinity,customInspect:false};
const existingInstall=hasInstalledDatabase(checkPrivateBridgeDb(dataDir));
const explicitLegacy=readEnv('DALAN_LEGACY_PROFILE')==='1'||fs.existsSync(legacyMarkerPath(configDir));
// A start with no workers.json used to invent a worker named "dot". Only an install that already has a database keeps
// that behavior; a fresh install must name its worker. `dalan init --legacy` (which writes the legacy-profile marker) or
// DALAN_LEGACY_PROFILE=1 opts back in for hand-run setups. An empty or schema-less bridge.db does not count as an install.
if(legacyProfile&&!existingInstall&&!explicitLegacy) {
  asOwner?.release();
  console.error(`dalan: startup: no worker is configured (${workersFile} is missing); run \`dalan init --worker NAME\` to create one, or \`dalan init --legacy\` (or set DALAN_LEGACY_PROFILE=1) to keep the single-worker legacy profile`);
  process.exit(1);
}
let restartPhase='open';
const quiescing=()=>restartPhase!=='open';
const sealing=()=>restartPhase==='sealing'||restartPhase==='sealed';
const pinOffers=createPinOfferReadiness();
bridgeDb=checkPrivateBridgeDb(dataDir); // no create: provisionEmptyBridgeDatabase owns first-start creation
const bridgeWitness=witnessRootFor(home,{adopt:true});
// Placed after the start-up checks that can refuse (authentication, worker configuration) so a refused start creates nothing.
// A home with no database and no sign of earlier use is a first start and creates its database under the namespace lock;
// a missing database beside other initialized files or restore leftovers refuses. A managed install never creates one here.
if(!managedInstall)provisionEmptyBridgeDatabase(bridgeDb,{managedHome:home});
assertBridgeDatabaseOpen(bridgeDb,{managedHome:home});
const ownerLimitObservations=createOwnerLimitObservations({now:()=>store.nowMs()});
const store = new Store(bridgeDb,{
  observeOwnerLimit: event=>ownerLimitObservations.record(event),
  managedHome:home,
  // The caller sees one fixed configuration error; the real one stays in this server's log.
  onConfigError:error=>log({kind:'destination_configuration_error',reason:inspect(error,CONFIG_ERROR_INSPECT)}),
  ...(executorReadiness?{executorReadinessGate:{enabled:true}}:{}),
  ...(readEnv('DALAN_WORKSPACE_RECLAIM')==='1'?{workspaceReclaimGate:{enabled:true}}:{}),
  workers,destinationProfile:currentRepoPolicy,admitClaimCapabilities:admitWorkerAdapter,admitPolicyWorker,allowedDotSubjects:externalOauth?externalOauth.OAUTH_ALLOWED_SUBJECTS.split(','):['local-principal'],
  limits:redeliveryLimits,admissionOpen:()=>!quiescing(),repositoryReady:pinOffers.verify,repositoryOfferReady:pinOffers.ready,batchWorkerWakes:batchClaimProfile,
  copyRepositoryPin:createPinCopier({ready:pinOffers.ready}),
  readOwnerVerificationConfig:ownerChecks,readBaseAdvance:repo=>baseAdvanceOf(loadStewardPolicy(path.join(configDir,'steward.json')))(repo),readPrBase:repo=>prBaseOf(loadStewardPolicy(path.join(configDir,'steward.json')))(repo),
  readAutoDraft:(repo,requestId)=>autoDraftOf(loadStewardPolicy(path.join(configDir,'steward.json')))(repo,requestId),stewardOn:()=>stewardHealth({home}).enabled===true,
  publicationBar:(repo,effect)=>{try{return publicationBar({grant:readMaterializeGrant(path.join(configDir,'materialize.json')),repo,effect,standing:true});}catch(error){return {code:error.local_code,message:error.message};}},
  upgradeSnapshot:{configDir,witnessDir:witnessRootFor(home,{adopt:true}),managedUpdate:pendingUpdate(home)?.phase==='switched',backupMigration:pendingBackupMigration(home)},
  onVerificationConfigWarning:(request_id,reason)=>log({kind:'optional_verification_plan_unavailable',request_id,reason}),
  ...fixtureClockOptions(),
  skipExpireMs:(h=>Number.isFinite(h)&&h>0?h*3600000:undefined)(Number(readEnv('DALAN_SKIP_EXPIRE_HOURS'))),
  // Intentional service startup opts past Store's accidental-migration footgun guard.
  deferSubscriptionRetirement:true,markProfileModeSeen:!legacyProfile,allowDefaultHomeMigration:true,existingDatabaseOnly:true,
  ownerSecretFile:process.env.DOT_ACP_SECRET_FILE||path.join(configDir,'acp-secret'),
  // M-347: a W1 retirement decision carries the owner issuer derived from the operator key (the one-owner bridge's owner proof).
  ownerIssuer:ownerIssuerFingerprint(operatorKey)
});
ensureRecentOwnerInboxIndexes(store.db);
function ownerLimitStatus(status) {
  let allowance;
  const currentAllowance=()=>{if(allowance===undefined)allowance=loadRequesterAllowance();return allowance;};
  const entries=ownerLimitObservations.status((setting,worker)=>{
    switch(setting) {
      case 'requester_allowance.max_live': return currentAllowance()?.maxLive??'off';
      case 'requester_allowance.max_per_window': return currentAllowance()?.maxPerWindow??'off';
      case 'settlement_capacity': return status.settlement?.capacity;
      case 'settlement_relationship_capacity': return redeliveryLimits.settlementRelationshipCapacity??'automatic';
      case 'max_unstarted_claims': return redeliveryLimits.maxUnstartedClaims;
      case 'claim_lease_ms': return redeliveryLimits.leaseMs;
      case 'claim_silence_ms': return redeliveryLimits.claimSilenceMs;
      case 'question_limit': return redeliveryLimits.questionLimit??2;
      case 'worker_lane_capacity': return redeliveryLimits.laneCapacity;
      case 'max_claimed_outer_assignments': return claimCapacity;
      case 'max_claim_expiries_per_job': return redeliveryLimits.maxClaimExpiriesPerJob;
      case 'max_fenced_claim_drops_per_job': return store.maxFencedClaimDrops();
      default: {
        const names={worker_longest_stated_minutes:'workerLongestStatedMinutes',worker_max_claims:'workerMaxClaims',
          worker_caller_reserve:'workerCallerReserve',worker_max_unstarted_claims:'workerMaxUnstartedClaims',
          worker_run_cap_ms:'workerRunCapMs',worker_start_window_ms:'workerStartWindowMs',
          worker_claim_silence_ms:'workerClaimSilenceMs',worker_claim_lease_ms:'workerClaimLeaseMs',worker_claim_min_gap_ms:'workerClaimMinGapMs'};
        return redeliveryLimits[names[setting]]?.[worker];
      }
    }
  });
  return entries.length?{owner_limit_observation_window:'last 24 hours since the service started',owner_limit_observations:entries}:{};
}

// Start backup observation before either listener. The independent updater
// window still protects rollback, even when backup observation is report-only.
const managedRecoveryPoint=['service-install.json','service-catalog.json'].some(name=>
  fs.existsSync(path.join(configDir,name)))||fs.existsSync(path.join(home,'update-transaction.json'));
const recoveryPointHome={dbFile:bridgeDb,configRoot:configDir,
  witnessRoot:bridgeWitness,supported:SUPPORTED_SCHEMA_VERSION};
const acceptedRecoveryReplay=createAcceptedRecoveryReplay();
const submitTurns=createSubmitTurns();
const recoveryPoint=createRecoveryPointGate(recoveryPointHome,{
  required:managedRecoveryPoint,
  enforced:MANAGED_RECOVERY_POINT_ENFORCED,
  mayStart:()=>{ try { return !privateLockHeld(path.join(home,'update-lock.sqlite')); } catch { return true; /* no update has run in this home */ } },
  canCheck:()=>!updateWindowOpen()&&!quiescing()&&!fs.existsSync(path.join(configDir,'service-catalog.json')),
  onState:state=>log({kind:'managed_recovery_point',...state}),
});

// An installed service has its home for itself. Where the home is the owner's own, only Dalan's folders in it count.
const homeSize=createHomeSize({folders:[...(managedInstall&&home!==os.userInfo().homedir?[home]:[]),dataDir,configDir,stateDir,workspaceRoot(home)],database:bridgeDb,
  parts:[[path.join(workspaceRoot(home),'mirrors'),'repository copies'],[path.join(workspaceRoot(home),'worktrees'),'job folders'],[path.join(home,'.dalan'),'prepared packages']]});
const metricsThread=createMetricsThread({file:bridgeDb,clock:{
  offsetMs:store.nowMs()-Number(process.hrtime.bigint())/1e6,bootId:store.leaseBootId,
}});
store.historyThread=createHistoryThread({file:bridgeDb,log:entry=>log(entry)});
const workerIdle=batchClaimProfile?createWorkerIdleReporter(store):null;
const workerIdleSourceKey=workerIdle?randomBytes(32):null;
// An offline worker allow can precede the database. Reconcile named profiles at startup;
// legacy installations retain their pre-relationship behavior until explicitly enrolled.
if(!legacyProfile) for(const worker of workers.workers.keys()) ensureWorkerRelationship(store.db,worker);
// A queued job for a removed worker settles at boot. A job that cannot settle stays queued and is reported, never a boot failure.
// The request log is created further down, so this block only records the outcome; it is logged once `log` exists.
let bootRevokedSettled=[], bootRevokedFenced=[], bootRevokedHeld=[];
if(!legacyProfile) {
  try { ({settled:bootRevokedSettled,fenced:bootRevokedFenced,held:bootRevokedHeld}=store.settleRevokedWorkerJobsReport({keep:[...workers.workers.keys()]})); }
  catch(error) { bootRevokedHeld=[{request_id:null,worker:null,error:String(error?.message??error).slice(0,300)}]; }
}
const ackLedger=new AckLedger(path.join(dataDir,'delivery-acks.db'));
const callbackEnvironment=()=>readEnv('DALAN_ENVIRONMENT_ID')??os.hostname();
const workerCallbackEvidence=createWorkerCallbackEvidence({store,ackLedger,environment:callbackEnvironment});
const notifyLedger=new NotifyLedger(path.join(dataDir,'notify-sent.db'));
process.on('exit',()=>{try{ackLedger.close();}catch{}try{notifyLedger.close();}catch{}});
if(legacyProfile&&store.profileModeSeen()&&readEnv('DALAN_LEGACY_PROFILE')!=='1') {
  store.db.close();
  asOwner?.release();
  console.error(`dalan: startup: worker profile file ${workersFile} is missing after a profile was loaded; restore it or set DALAN_LEGACY_PROFILE=1 to allow legacy mode`);
  process.exit(1);
}
seedWorkerRepos(workersFile,store.db,{existingInstall});
let t3AuditPromise;
const loadT3Audit=()=>t3AuditPromise??=import('./t3-audit.mjs').then(audit=>{audit.initT3Audit(store.db);return audit;});
if(t3ToolsEnabled) await loadT3Audit();
// A valid but unallocated ID preserves each tool's existing absent-request errors. Never accept it as an owner target.
const absentId=`req_${randomUUID()}`;
if(store.hasAssignment(absentId)) throw new Error('absent gate id collision');
const log = createRequestLog(path.join(stateDir, 'requests.jsonl'));
// The clocks of the jobs under way stand still while Dalan is away (Store.creditAbsence). Time in which this process runs but takes
// no worker call, because its version is not confirmed yet, is added when that ends and before the first call or sweep.
const creditAbsence=()=>{
  try { const credit=store.creditAbsence(); if(credit.claims) log({kind:'absence_credited',...credit}); }
  catch(error) { log({kind:'absence_credit_error',reason:String(error?.message).slice(0,200)}); }
};
// Until an update is confirmed this version writes nothing of its own: a new version that fails its health check is undone only while
// the database still equals the copy saved before it. No call is served and no deadline is judged in that time, so both can wait.
let updateUnconfirmed=updateWindowOpen();
if(!updateUnconfirmed) creditAbsence();
const settleClosedWindow=()=>{ if(updateUnconfirmed&&!updateWindowOpen()) { updateUnconfirmed=false; creditAbsence(); workerRelease.record(); } };
// Test seams, not product configuration: where the route records are read from (default: the shipped records), and the
// caller route of every job. The bridge records a job's caller route at admission (see below), so a successor is
// offered only when a route wave qualifies that pairing.
const routeRecordsDir=readFixtureEnv('DALAN_ROUTE_RECORDS_DIR');
const successorGate=createSuccessorGate({dir:routeRecordsDir?pathToFileURL(path.resolve(routeRecordsDir)+path.sep):undefined,log});
// The caller route is what the bridge recorded at admission (qualification/caller-route.mjs); the test variable only overrides it in fixtures.
const requesterRouteOf=requestId=>readFixtureEnv('DALAN_TEST_REQUESTER_ROUTE')||callerRouteOfJob(id=>store.jobRoute(id),requestId);
successorGate.announce([...workers.workers].filter(([,w])=>w.finishHandoff).map(([name])=>name));
// The finish handoff setting, only when the worker's route is qualified for the finished job's caller route (A-23).
const successorSetting=(worker,requestId)=>successorGate.offered(worker,requesterRouteOf(requestId))?workers.workers.get(worker)?.finishHandoff:undefined;
{ const declared=backfillOrdinaryRetention(store); if(declared)log({kind:'ordinary_retention_backfill',declared}); }
// Load the thread transport only when an owner thread is configured, so a bridge without one never loads it.
let ownerT3=redeliveryLimits.ownerThreadId||redeliveryLimits.workerNotesThreadId?await import('./t3.mjs'):null;
const desktopResultNotice=createDesktopResultNotice({db:store.db,configDir,held:()=>sealing()||quiescing()||updateWindowOpen(),transact:fn=>store.inTransaction(fn),now:()=>store.nowMs(),log});
// Configuring owner_thread_id is the owner's opt-in to attention on that route; with none configured every attention binding is disabled.
store.transaction(()=>bindOwnerAttention(store.db,store.w2Effects,redeliveryLimits.ownerThreadId,undefined,redeliveryLimits.workerNotesThreadId));
const ownerNotices=ownerAttention({db:store.db,threadId:redeliveryLimits.ownerThreadId,notesThreadId:redeliveryLimits.workerNotesThreadId,admit:(...args)=>agentCalls.admit(...args),where:id=>agentCalls.receipt(id),notesShut:thread=>agentCalls.threadShut(thread),lookAt:(thread,fresh)=>threadMessages.look(thread,{shut:agentCalls.threadShut(thread),fresh}),log,stamp:store.stamp,effects:store.w2Effects,transact:fn=>store.inTransaction(fn),
  statusRead:(key,compute,options)=>store.cachedStatusRead(key,compute,options),
  available:()=>ownerT3?.t3Available()===true,sanitize:sanitizeAlertFields,
  paused:()=>store.paused(),
  // callT3 resolves only on the thread command's own ok:true reply (it throws on a non-zero exit or ok:false), so a resolved
  // send is the thread service's acceptance of the message; its data has no state field of its own.
  // One that ended before the hand-over (error.notSent) certainly did not arrive; after any other error nobody knows.
  send:async({threadId,message,mode})=>{
    try { return {accepted:true,data:await ownerT3.callT3(ownerT3.threadSendArgs({thread:threadId,if_busy:mode}),message)}; }
    catch(error) { if(error?.notSent===true) return {state:'not_accepted'}; throw error; }
  }});
if(bootRevokedSettled.length) log({kind:'worker_authority_revoked',count:bootRevokedSettled.length,request_ids:bootRevokedSettled.slice(0,20)});
if(bootRevokedFenced.length) log({kind:'worker_authority_revoked_fenced',count:bootRevokedFenced.length,request_ids:bootRevokedFenced.slice(0,20)});
for(const item of bootRevokedHeld) log(startupHeldLogEvent(item));
if(bootRevokedHeld.length) {
  const lines=bootRevokedHeld.map(h=>`${h.request_id??'(scan)'}${h.worker?` (worker ${h.worker})`:''}${h.status?` [${h.status}]`:''}: ${h.error}`);
  void ownerNotices.alert('Dalan attention',`${bootRevokedHeld.length} job(s) for a removed worker could not be settled at startup and stay as they were. A queued one cannot be claimed; a claimed one is still the removed worker's. Cancel each with \`dalan cancel <id>\`:\n${lines.join('\n')}`,
    `worker_authority_revoked_held:${bootRevokedHeld.map(h=>h.request_id??'scan').join(',')}`).catch(error=>log({kind:'worker_authority_revoked_alert_failed',error_class:'attention_unconfirmed'}));
}
const guardArtifactDownload = createArtifactDownloadGuard({log});
// Hosted claim credentials currently attest claim identity, not an independently
// registered attachment recipient route/address. Do not fall back to a published
// bundle when the work has an explicit unpublished attachment binding.
const hasUnqualifiedLocalAttachment = work => !!store.db.prepare(
  'SELECT 1 FROM local_attachment_bindings WHERE work=?').get(work);

const scopedSourceChunk=18*1024;
function encodePinnedSource(mirror,assignment,requestId,maxBytes=SCOPED_SOURCE_MAX_BYTES,pin) {
  const {manifest,blobs,refusedPaths}=pinnedScopedSource(mirror,assignment,maxBytes,pin);
  if(!manifest.files.length) throw Object.assign(new Error('no approved scoped input files'),{scopeUnavailable:true});
  const files=manifest.files.map(file=>{
    const bytes=blobs.get(file.path);
    guardArtifactDownload({bytes,sha256:file.sha256,id:'scoped-input-file',requestId});
    return {...file,data_base64:bytes.toString('base64')};
  });
  const bytes=Buffer.from(JSON.stringify({...manifest,files}));
  if(bytes.length>maxBytes) throw Object.assign(new Error('scoped input exceeds the download limit; use a smaller scope'),{
    pinned_input_limit:{unit:'bytes',maximum:maxBytes,observed:bytes.length},
  });
  const sha256=createHash('sha256').update(bytes).digest('hex');
  guardArtifactDownload({bytes,sha256,id:'scoped-input',requestId});
  return {manifest,refusedPaths,bytes,sha256};
}

// Inline pinned inputs require the same assignment-scoped grant as the registry artifact.
// This never fetches a missing mirror.
function pinnedSourceReply(row,principal,connectionId,{claim_id:claimId,input_offset:offset=0,input_sha256:expected}) {
  const {worker,subject}=principal;
  const {assignment,request_id:requestId}=row;
  if(!claimId||!workspaceEnabled||row.status!=='claimed'||row.cancelled_at||assignment.execution_scope!=='read-only'||
      assignment.paged_read_scope||!assignment.scope_paths?.length||assignment.scope_paths.includes('.')) return {};
  const binding={request_id:requestId,claim_id:claimId};
  const authorized=()=>{
    try {
      if(oauth) needScope(principal,scopeFor('read_file'));
      const grant=store.liveHeldClaim(requestId,claimId,subject,worker);
      if(!grant||!toolRegistry.hasScopedReadGrant(scopedInputRegistration.name,worker,binding)) return null;
      store.assertMutationConnection(requestId,grant,connectionId);
      return grant;
    } catch { return null; }
  };
  const refuse=(code,fix,detail={})=>authorized()?{pinned_input_error:code,pinned_input_fix:fix,...detail}:{};
  const grant=authorized();
  if(!grant) return {};
  if(offset%scopedSourceChunk!==0||(offset!==0&&!expected)) throw new Error('invalid pinned input offset');
  try {
    if(!workerWorkspaceAllowed(worker,requestId)) return refuse('workspace_unavailable','Ask the owner to enable workspace reads for this worker.');
    try { assertRepoAllowed(worker,assignment); }
    catch(error) {
      if(error.destination) throw error;
      return refuse('repository_policy_denied','Ask the owner to check repository access for this worker.');
    }
    if(hasUnqualifiedLocalAttachment(requestId)) return refuse('attachment_recipient_unavailable','Ask the owner to choose a supported recipient route.');
    const input=assignmentInput(assignment);
    if(input.input_patch) return refuse('scope_not_exact','Ask the owner to use the attachment route for unpublished inputs.');
    if(!store.repositoryReady(assignment,worker))
      return refuse('pinned_source_unavailable','Ask the owner to restore the exact revision in this worker mirror.');
    const mirror=mirrorPath(input.github_repo,{worker});
    const {manifest,refusedPaths,bytes,sha256}=encodePinnedSource(mirror,assignment,requestId,SCOPED_SOURCE_MAX_BYTES,input.head_sha??input.base_sha);
    if(manifest.files.some(file=>!assignment.scope_paths.includes(file.path)))
      return refuse('scope_not_exact','Ask the owner to grant an explicit set of files.');
    if(expected!==undefined&&expected!==sha256) return refuse('bundle_changed','Start again with the first page of the current bundle.');
    if(offset>=bytes.length) return refuse('offset_out_of_range','Use next_offset from the preceding page.');
    const end=Math.min(offset+scopedSourceChunk,bytes.length);
    const bundle={sha256,pin:manifest.pin,encoding:'base64-json',size:bytes.length,offset,
      next_offset:end===bytes.length?null:end,data_base64:bytes.subarray(offset,end).toString('base64')};
    if(JSON.stringify(redactOutput(bundle))!==JSON.stringify(bundle))
      return refuse('pinned_input_unavailable','Ask the owner to review the scoped input.');
    if(!authorized()) return {};
    store.recordScopedInputChunk(requestId,{
      epoch:grant.epoch,worker,sha256,chunk:offset/scopedSourceChunk,chunkCount:Math.ceil(bytes.length/scopedSourceChunk),
      metadata:{...manifest,size:bytes.length,...(refusedPaths.length?{refused_paths:refusedPaths}:{})},
    });
    return {pinned_input_bundle:bundle};
  } catch(error) {
    // A failed snapshot leaves the claim and ordinary status available.
    if(error.pinned_input_limit)
      return refuse('too_large','Ask the owner for a smaller set of files.',{pinned_input_limit:error.pinned_input_limit});
    if(error.scopeUnavailable) return refuse('scope_not_exact','Ask the owner to review the allowed files.');
    if(error.destination) return refuse('repository_policy_unavailable','Ask the owner to restore the worker repository policy.');
    return refuse('pinned_input_unavailable','Ask the owner to check the stored input and its exact revision.');
  }
}
// DALAN_TELEMETRY_FILE (absolute path) turns on a bounded local span file; unset, spans go to whatever tracer provider the host registered (none by default).
const bridgeTelemetry=createBridgeTelemetry((()=>{try{return process.env.DALAN_TELEMETRY_FILE?{tracer:createFileTracer({file:process.env.DALAN_TELEMETRY_FILE})}:{};}catch(error){console.error('telemetry file sink off: '+error.message);return {};}})());
const traceBridge=(event,...args)=>{try{bridgeTelemetry[event](...args);}catch{}};
const phaseTrace=createPhaseTrace({log,telemetry:bridgeTelemetry,subscriptionStillVerified:({subscriptionId,connectionId,verifiedAt},worker)=>{
  const sub=store.db.prepare('SELECT * FROM subscriptions WHERE id=?').get(subscriptionId);
  if(sub?.worker!==worker||typeof verifiedAt!=='string'||sub.verified_at!==verifiedAt||!store.admissionSubscriptionReady(sub))return false;
  const current=store.subscriptionConnection(sub);
  return current?.builtin===true&&current.connection_id===connectionId;
}});
// Only `dalan try` sets this. A trial's bridge ends with the process that started it, and its worker's sign-in ends when the
// bridge starts (a killed trial may have left one) and when it stops. A variable left in somebody's environment must not do
// that to another bridge, so it counts only in a home that `dalan try` made.
const askedTrialWorker=builtinMode?readEnv('DALAN_TRIAL_WORKER'):undefined;
const trialWorker=askedTrialWorker&&fs.existsSync(path.join(home,'.dalan-trial'))?askedTrialWorker:undefined;
if(askedTrialWorker&&!trialWorker) log({kind:'trial_setting_ignored',setting:'DALAN_TRIAL_WORKER',reason:'this home is not a trial home'});
// The agent signed in to a trial's one worker, or null: also on every bridge that is not a trial. An approved agent that never
// fetched its token cannot take a job, so it is not signed in; one with only a renewable sign-in left is.
const agentAt=connection=>agentOf(connection,as.store.clientRows().find(row=>row.client_id===connection.client_id)?.metadata.client_name);
const trialAgent=()=>{
  const connection=trialWorker&&as?.store.activeConnection(trialWorker);
  return connection&&as.store.signedIn(connection)?agentAt(connection):null;
};
// `sent_to` for a job that is already here: the agent that took it, which may have been replaced since. While nobody has it,
// it goes to the one that is signed in now. A job whose taker is not on record names nobody.
const takerOfJob=(requestId,agent)=>{
  const job=store.db.prepare('SELECT a.status,c.claim_id,c.connection_id FROM assignments a LEFT JOIN claims c USING(request_id) WHERE a.request_id=?').get(requestId);
  if(!job?.claim_id||job.status==='queued') return agent&&job?.status==='queued'?shownAgent(agent):null;
  const taker=as.store.connections().find(row=>row.connection_id===job.connection_id);
  return taker?(taker.revoked_at===null?shownAgent:shownEarlierAgent)(agentAt(taker)):null;
};
const workerOfTrial=(asked,agent)=>trialWorkerFor(asked,{worker:trialWorker,agent,configured:name=>workers.workers.has(name)});
const endTrialSignIn=done=>{ if(!as.store.activeConnection(trialWorker)) return; as.ops.revoke({worker:trialWorker}); console.log(done); };
logShutdownSignals(log,{signals:trialWorker?['SIGTERM','SIGINT','SIGHUP']:undefined,beforeExit:()=>{
  stopRecoveryChecks({ownStop:true});
  // Sealed, or not confirmed yet: Dalan had stopped taking calls earlier, and that moment is already on record.
  if(!sealing()&&!updateUnconfirmed) try { markSeen(store.db,store.nowMs()); } catch {}
  if(trialWorker&&as) try { endTrialSignIn('Trial sign-in ended.'); } catch(error) { console.log(`Trial sign-in not ended: ${String(error?.message).slice(0,200)}`); }
}});
if(trialWorker) endWithParent();
// Registry definitions are discovered through list_tools. The native tools/list stays fixed.
// The job owns repository, pin and path policy. A grant pins those stored values without copying them.
const scopedInputIdentity = row => createHash('sha256')
  .update(JSON.stringify([row.assignment, row.claim.epoch])).digest('hex');
const t3PostHandler=createT3PostHandler({store,now:()=>store.nowMs()});
// Lent execution: commands a job's sender attaches run on this computer as durable systemd user units, and the worker follows them.
const lentEnvironments=createLentEnvironments({file:readEnv('DALAN_LENT_EXEC_FILE')||path.join(configDir,'lent-exec.json')});
const lentSource=createLentSource({mirrorFor:createMirrorProvider({root:path.join(dataDir,'lent-mirrors'),env:()=>hostGitEnv(),used:noteMirrorUse,
  candidates:(repo,{worker}={})=>[()=>mirrorPath(repo,{worker}),()=>mirrorPath(repo)].flatMap(f=>{try{return [f()];}catch{return [];}})})});
const lentRuns=createLentRuns({store,root:path.join(dataDir,'runs'),environments:lentEnvironments,source:lentSource,log:entry=>log(entry)});
// Frees a held epoch whose only outside effects are host command runs once the host shows those runs stopped (or none started).
const hostLentStop=createHostLentStopObserver({store,systemd:lentRuns.systemd,log:entry=>log(entry)});
let hostLentStopRunning=false;
// The worker's claimed workspace as a frozen source: its pinned base and its patch, read the same way workspace_result reads them.
const lentClaimSource=({requestId,claimId,worker})=>{
  if(!workspace) throw new LentError('workspace_unavailable','this bridge has no workspace support, so a claimed workspace cannot be a run source');
  const claim=store.get(requestId).claim;
  const ctx=workspace.ensure(requestId,claimId,claim.subject,true,worker);
  const {patch}=workspace.diff(ctx.dir,ctx.input.base_sha);
  return {repo:ctx.input.github_repo,request_id:requestId,claim_id:claimId,epoch:claim.epoch,base_sha:ctx.input.base_sha,patch,mirror:ctx.mirror};
};
const savedTools=createSavedTools({configDir});
// Saving over a name, or unsaving it, withdraws the copies already attached to jobs, so the next call on them is refused at once (every call re-reads the registry).
function revokeAttached(name) {
  const row=toolRegistry.getTool(name);
  const attached=!!row?.handler?.attached_request;
  if(attached) toolRegistry.remove(name);
  return attached?[name]:[];
}
const lentTools=createLentTools({store,lent:lentRuns,environments:lentEnvironments,source:lentSource,claimSource:lentClaimSource,now:()=>Date.now()});
const toolRegistry=createToolRegistry({store,now:()=>store.nowMs(),savedCurrent:savedTools.current,handlers:{
  ...lentTools.handlers,
  t3_post:t3PostHandler,
  // v3 W4.3 bounded_archive_read/v1: the one fixed, pinned reader that looks inside a job's archive input. It reads only
  // the bytes the job's manifest names by alias, under the caller's live current claim, after the input authority
  // recheck; it takes no path and runs no command. Unqualified or unknown scope refuses; nothing falls back.
  bounded_archive_read:{
    ...createRegistryArchiveRead({
      db:store.db,authorize:archiveReadClaim,qualified:archiveReaderQualified,
      // A revoked, regranted or changed input still stops the read, as it stops a start.
      checkInputs:args=>store.transaction(()=>store.inputAuthority.assertUsableInTransaction(id(args.request_id),'read')),
      read:(args,context)=>boundedArchiveRead({store,request_id:id(args.request_id),alias:args.alias,entry:args.entry,offset:args.offset,max_bytes:args.max_bytes,
        scopeHolds:()=>{ try { archiveReadClaim(args,context); return true; } catch { return false; } }}),
    }),
    validateConfig(_config,{name}) {
      if(name!==archiveReadRegistration.name) throw new RegistryError('invalid_tool','unknown archive read tool');
    },
  },
  scoped_input_artifact:{
    effectClass:'read',
    requireCurrentRead:true,
    validateConfig(_config,{name}) {
      if(name!==scopedInputRegistration.name) throw new RegistryError('invalid_tool','unknown scoped input tool');
    },
    prepareGrant({worker,scope}) {
      const keys = Object.keys(scope).sort().join();
      if (keys !== 'claim_id,expires_at,request_id')
        throw new RegistryError('invalid_tool','scoped input grant requires request_id, claim_id and expires_at');
      const requestId=id(scope.request_id),claimId=id(scope.claim_id,'claim_id');
      const row=store.get(requestId);
      const expires=typeof scope.expires_at==='string' ? Date.parse(scope.expires_at) : NaN;
      if (row.status!=='claimed'||row.cancelled_at||!row.claim)
        throw new RegistryError('invalid_tool','scoped input grant requires a live assignment claim');
      const claim=store.assertClaim(requestId,claimId,row.claim.subject,worker);
      store.assertMutationConnection(requestId,claim,claim.connection_id??null);
      if (!Number.isFinite(expires)||expires<=store.nowMs()||expires>store.leaseDeadlineClockMs(claim))
        throw new RegistryError('invalid_tool','scoped input grant expiry must be within the current claim lease');
      const {inputs,scope_paths,execution_scope,paged_read_scope}=row.assignment;
      const input=inputs?.[0];
      if (execution_scope!=='read-only'||paged_read_scope||inputs?.length!==1||!input?.github_repo||
          !/^[a-f0-9]{40}$/.test(input.base_sha??'')||(input.head_sha&&input.head_sha!==input.base_sha)||
          !scope_paths?.length||scope_paths.includes('.'))
        throw new RegistryError('invalid_tool','scoped input grant requires a pinned read-only assignment with explicit paths');
      assertRepoAllowed(worker,row.assignment);
      return {request_id:requestId,claim_id:claimId,expires_at:new Date(expires).toISOString(),assignment_digest:scopedInputIdentity(row)};
    },
    authorizeGrant(scope,args) {
      if (scope.request_id!==args?.request_id||scope.claim_id!==args?.claim_id) return false;
      try {
        const row=store.get(scope.request_id);
        return scope.assignment_digest===scopedInputIdentity(row);
      } catch { return false; }
    },
    authorizeReplay({args,context}) {
      const {worker,subject,builtin,connection_id}=context,connection=builtin?(connection_id??''):null;
      const requestId=id(args.request_id),claimId=id(args.claim_id,'claim_id');
      try {
        if(!store.mayAct(worker,requestId)) throw new Error('assignment not found');
        store.assertProtocolAvailable(requestId);
        const row=store.get(requestId);
        if(row.status!=='claimed'||row.cancelled_at) throw new Error('assignment is not claimed');
        const claim=store.assertClaim(requestId,claimId,subject,worker);
        store.assertMutationConnection(requestId,claim,connection);
        if(hasUnqualifiedLocalAttachment(requestId))throw new Error('attachment_recipient_unavailable');
        if(row.assignment.paged_read_scope===true) throw new Error('paged read scope does not support artifacts');
        if(!workspaceEnabled||!workerWorkspaceAllowed(worker,requestId)) throw new Error(refusalText('capability_not_enabled','Artifact tools (workspace) are not enabled for this worker.'));
        assertRepoAllowed(worker,row.assignment);
        return [requestId,claim.claim_id,claim.epoch,subject,connection];
      } catch(error) { throw assignmentRegistryRefusal(error); }
    },
    run({args,context:{worker,subject,builtin,connection_id},grantScope,recordOnRead}) {
      const requestId=id(args.request_id),claimId=id(args.claim_id,'claim_id');
      const offset=args.offset??0;
      if(offset%scopedSourceChunk!==0||(offset!==0&&!args.sha256)) throw new RegistryError('invalid_arguments','invalid scoped input offset');
      try {
        const {a,claim,input,mirror}=workspace.context(requestId,claimId,subject,false,worker);
        if(input.head_sha&&input.head_sha!==input.base_sha) throw new Error('scoped input requires the reviewed revision to match the base');
        const {manifest,refusedPaths,bytes,sha256:hash}=encodePinnedSource(mirror,a.assignment,requestId);
        if(grantScope && manifest.files.some(file=>!a.assignment.scope_paths.includes(file.path)))
          throw new Error('assignment grant requires exact scoped files');
        if(args.sha256!==undefined&&args.sha256!==hash) throw new Error('scoped input changed');
        if(offset>=bytes.length) throw new Error('invalid scoped input offset');
        const end=Math.min(offset+scopedSourceChunk,bytes.length);
        const result={sha256:hash,size:bytes.length,offset,next_offset:end===bytes.length?null:end,data_base64:bytes.subarray(offset,end).toString('base64')};
        if(JSON.stringify(redactOutput(result))!==JSON.stringify(result)) throw new Error('scoped input encoding refused');
        const metadata={...manifest,size:bytes.length,...(refusedPaths.length?{refused_paths:refusedPaths}:{})};
        recordOnRead(()=>store.inTransaction(()=>{
          store.recordSuccessfulClaimWork(requestId,claimId,subject,worker,builtin?(connection_id??''):null);
          store.recordScopedInputChunk(requestId,{
            epoch:claim.epoch,worker,sha256:hash,metadata,chunk:offset/scopedSourceChunk,
            chunkCount:Math.ceil(bytes.length/scopedSourceChunk),
          });
        }));
        return result;
      } catch(error) { throw assignmentRegistryRefusal(error); }
    },
  },
  worker_refusal:{
    effectClass:'write',
    validateConfig(_config,{name}) {
      if(name!==refusalRegistration.name) throw new RegistryError('invalid_tool','unknown worker refusal tool');
    },
    async run({args,context}) {
      let receipt;
      try { receipt=await tool('finish',{...args,outcome:PROVIDER_REFUSAL},context,undefined,undefined,null,refusalFinish); }
      catch(error) { throw assignmentRegistryRefusal(error); }
      if(receipt?.deferred) throw new RegistryError('owner_notes_pending',receipt.guidance+' Read with get, then retry with the same idempotency_key.');
      return receipt;
    },
    authorizeReplay({args,context}) {
      const {worker,subject,builtin,connection_id}=context, connection=builtin?(connection_id??''):null;
      try {
        if(store.isProtocolJob(args.request_id)) throw new Error('provider refusal is unavailable for protocol jobs');
        const claim=store.assertFinishClaim(args.request_id,args.claim_id,subject,worker);
        store.assertMutationConnection(args.request_id,claim,connection);
      } catch(error) { throw assignmentRegistryRefusal(error); }
      return [subject,connection];
    },
  },
  worker_question:{
    effectClass:'write',
    // The Store deduplicates question creation and answer consumption under the original grant.
    recoverPendingWrite:true,
    validateConfig(_config,{name}) {
      if(!registryWorkerDefinitions.some(definition=>definition.name===name)) throw new RegistryError('invalid_tool','unknown worker question tool');
    },
    async run({tool:name,args,context}) {
      try { return await tool(name,args,context,undefined,undefined,null,registryWorkerDefinitions.find(definition=>definition.name===name)); }
      catch(error) { throw assignmentRegistryRefusal(error); }
    },
    authorizeReplay({tool:name,args,context}) {
      const {worker,subject,builtin,connection_id}=context;
      // v3 W2.3: the run whose question parked can no longer act, but its lost ask reply is still answered from the park.
      if(name==='ask_question'&&typeof args.request_id==='string'&&typeof args.claim_id==='string'&&store.parkedByRun(args.request_id,args.claim_id,subject,worker))
        return [subject,builtin?(connection_id??''):null];
      try {
        const claim=store.assertClaim(args.request_id,args.claim_id,subject,worker);
        store.assertMutationConnection(args.request_id,claim,builtin?(connection_id??''):null);
        if(store.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(args.request_id)?.status!=='claimed')
          throw new Error('assignment is terminal');
      } catch(error) { throw assignmentRegistryRefusal(error); }
      return [subject,builtin?(connection_id??''):null];
    },
  },
},
  audit:entry=>log({kind:'tool_registry',...entry})});
for(const warning of pathWarnings) {
  const entry={kind:'root_passed_over',...warning};
  log(entry);console.error(JSON.stringify(redactLogEntry(entry)));
}
const publicPath = `/${secret}/mcp`;
if(!t3ToolsEnabled)for(const [worker,profile] of workers.workers)if(profile.capabilities.has('t3')) {
  log({kind:'t3_tools_disabled',worker,setting:'DALAN_ENABLE_T3_TOOLS=1'});
  console.error(`dalan: startup WARNING: worker "${worker}" has t3 capability but reverse-control tools are off; set DALAN_ENABLE_T3_TOOLS=1`);
}
if(t3ToolsEnabled)for(const [worker,profile] of workers.workers)if(profile.capabilities.has('t3')) console.error(`dalan: startup NOTICE: worker "${worker}" holds the t3 capability: its T3 authority is limited by live job destinations and tool grants.`);
const startupPolicy=currentRepoPolicy();
for(const worker of workers.workers.keys()) if(startupPolicy.repoPolicy(worker)?.repos.length===0) {
  const blocked=store.db.prepare("SELECT count(*) n FROM assignments WHERE target_worker=? AND status='queued' AND json_type(payload,'$.inputs[0].github_repo')='text'").get(worker).n;
  const entry={kind:'repository_policy_empty',worker,queued_repo_jobs_blocked:blocked};
  log(entry);console.error(JSON.stringify(redactLogEntry(entry)));
}
const workerAccess=worker=>approvalAccess({worker,grants:toolRegistry.listGrants(),kindOf:name=>toolRegistry.getTool(name).handler.kind,
  push:trustsWorkerAnywhere(loadStewardPolicy(path.join(configDir,'steward.json')),worker),
  t3:t3ToolsEnabled&&hasCapability(workers,worker,'t3'),t3ReadTools,t3ReadToolsOff:t3ReadToolsOff(),nowMs:store.nowMs()});
// Built-in authorization server (DALAN_AUTH_MODE=builtin): the bridge issues and checks its own opaque tokens. Without it,
// DALAN_AUTH_MODE=oauth keeps the external-issuer path (Keycloak JWTs) exactly as it was.
let as=null,openOauth=null;
if(builtinMode) {
  const { createAs } = await import('./as.mjs');
  const mcpUrl=oauth.OAUTH_AUDIENCE;
  as=createAs({owner:asOwner,managedOwner,dir:configDir,resource:mcpUrl,allowHttp:testHttpAllowed,loopback,workerNames:()=>[...workers.workers.keys()],
    workerRepos:worker=>loadEffectiveOwnerWorkers(workersFile).repoPolicy(worker)?.repos,workerAccess,log,t3Tools:t3ToolsEnabled,appLine,trial:Boolean(trialWorker),
    onConnectionRevoked:(connectionId,reason)=>store.retireConnectionSubscriptions(connectionId,`connection ${reason}`),
    clockState:()=>store.settlement.readClock()});
  oauth.OAUTH_ISSUER=as.issuer; oauth.OAUTH_AUDIENCE=as.resource;
  // The ordinary address (as.mjs): its own documents, which never name the private one.
  openOauth={...oauth,OAUTH_ISSUER:as.publicUrl.origin,OAUTH_AUDIENCE:as.open.resource,OAUTH_RESOURCE_METADATA:new URL(`/.well-known/oauth-protected-resource${as.open.path}`,as.publicUrl).href};
  store.connectionIsLive=connectionId=>as.store.connectionIsLive(connectionId);
  store.approvalEnded=worker=>as.store.approvalEnded(worker);
}
// Workers made for lenders. A job that names no worker never goes to one, also in a run without the line or without the
// built-in sign-in.
workers.lenders=lenderRecord(configDir,log);
// The old sign-in ends before a trial's Dalan listens (a saved route may already point here); a failure ends the start.
if(trialWorker) endTrialSignIn('Trial sign-in of an earlier run ended.');
// Wake signal for hook-driven workers: built-in mode only, so oauth and legacy modes have no such route.
const signal=as?createSignal({dir:configDir,store,workerNames:()=>ownWorkers(workers),publicUrl:as.publicUrl,log}):null;
// The owner-issued signal identifies pickup by polling. Only the current
// authenticated work connection can supply the subject for claim capacity.
if(signal)store.signalPollSubject=worker=>{
  if(!signal.configured(worker))return null;
  const connection=as.store.activeConnection(worker);
  return as.resources.includes(connection?.resource)&&as.store.connectionIsLive(connection.connection_id)&&
    canonicalScopes(connection.scopes?.split(/\s+/)??[]).has('dalan.work')?builtinAccount:null;
};
if(as)store.runnerState=worker=>{
  const connection=as.store.activeConnection(worker);
  return connection?runnerState(path.join(dataDir,'worker-run',worker),connection.client_id):null;
};
store.retireUnknownSubscriptions();
// Config and auth validation above must finish before Store opens or migrates the database.
store.capacity=claimCapacity; store.limits=redeliveryLimits;
// Enrollment is not repository policy; a repo edit does not cancel a live
// claim. Read the current roster without the repo audit, and do not silently
// fall back to the legacy profile if the named roster disappears.
store.workerEnrollmentLive=worker=>{
  let current;
  try { current=loadWorkers(workersFile,{builtin:builtinMode}); }
  catch(error) {
    // The caller learns only that enrollment could not be verified; the real cause stays in this server's log.
    log({kind:'destination_configuration_error',reason:inspect(error,CONFIG_ERROR_INSPECT)});
    throw error;
  }
  return !legacyProfile&&current.legacy?null:current.workers.has(worker);
};
store.afterCommitFailed=error=>{ try { log({kind:'after_commit_failed',reason:String(error?.message??error).slice(0,200)}); } catch { /* the log itself failed; nothing else to do */ } };
const a2aRouteFile=readEnv('DALAN_A2A_WORKER_CONFIG');
let a2aOwnerWorker=null;
if(a2aRouteFile){
  if(!as)throw Error('A2A worker needs an absolute private config path and built-in authorization');
  const token=readEnv('DALAN_A2A_WORKER_TOKEN');
  const config=loadA2aOwnerConfig({file:a2aRouteFile,token,workers});
  registerSecret(token);
  a2aOwnerWorker=createA2aOwnerWorker({store,config,
    connectionLive:(id,worker)=>canUseWorkerConnection(worker,id,{requesterOnly,requesterConnections})&&as.store.liveConnectionIds(worker).includes(id),
    authenticatedFetch:(url,init)=>{
      const headers=new Headers(init.headers);headers.set('Authorization','Bearer '+token);
      return fetch(url,{...init,headers,redirect:'error'});
    },
  });
}
store.bindW1StartupConfig(); // No claim that this covers independently loaded requester or A2A admission policy.
const workspaceHost=confinedDescriptorCapability();
const workspaceEnabled=workspaceHost.available&&!!oauth&&readEnv('DALAN_ENABLE_WORKSPACE')==='1';
const confinedWorkspaceUnavailable=()=>Object.assign(new Error('Workspace files are unavailable because this host cannot verify confined descriptors.'),{code:'confined_workspace_unavailable'});
const artifactHostProjection=workspaceHost.available?{}:{artifact_bytes_available:false,artifact_bytes_unavailable_reason:workspaceHost.reason};
const withdrawOwnerAssignment=createOwnerWithdrawal({store,getWorker:()=>a2aOwnerWorker,log});
const workspace=workspaceEnabled?new Workspace(store,true,{requirePreparedMirror:true}):null;
const protocolServices=catalogProfile==='protocol-v0'?createProtocolServices(store,{
  operatorKey,receiptDir:path.join(workspaceRoot(home),'host-receipts'),
  transport:protocolServiceAdapters?.transport,resolveStopEvidence:protocolServiceAdapters?.resolveStopEvidence,
}):null;
const iconBytes=fs.readFileSync(new URL('../docs/t3-connector-icon.png',import.meta.url));
const iconSource=`data:image/png;base64,${iconBytes.toString('base64')}`;
if(Buffer.byteLength(iconSource)>10000) throw new Error('server icon exceeds 10 KB');
const packageVersion=JSON.parse(fs.readFileSync(new URL('../package.json',import.meta.url),'utf8')).version;
const firstWorkerMcp=createWorkerMcpObservations();
const serverInfo={name:catalogProfile==='legacy-v46'?'dot-bridge':'dalan',version:catalogProfile==='legacy-v46'?'0.2.0':packageVersion,icons:[{src:iconSource,mimeType:'image/png',sizes:['128x128']}]};
// A quiet-delivery job in profile mode has no T3 thread; its response must not carry the T3 fields. Legacy profile keeps them.
const withoutT3=response=>{ if(legacyProfile||response.delivery_mode!=='none') return response; const {t3_muted,thread_id,...rest}=response; return rest; };
function mayPrepareCheckMetadata(response,worker,subject=null) {
  const target=response.target_worker??worker;
  const repo=response.assignment.inputs?.find(input=>input?.github_repo!==undefined)?.github_repo;
  if(repo===undefined||repoPolicyFor(response.assignment).allowsRepo(target,repo)||repoConfirmed(store.db,response.request_id,target,repo)) return true;
  // Revocation blocks new preparation, but an existing live grant may still finish.
  const claim=store.db.prepare('SELECT * FROM claims WHERE request_id=?').get(response.request_id);
  return response.status==='claimed'&&!response.cancelled_at&&claim?.state==='active'&&claim.worker===target&&
    (subject===null||claim.subject===subject)&&!store.leaseExpired(claim);
}
function workerWorkspaceAllowed(worker,requestId=null) { const policy=repoPolicyFor({request_id:requestId});return policy.legacy||policy.workers.get(worker)?.workspaceAllowed===true; }
// Claim guidance and the unread-repository finish check point a worker at workspace reads only when it has them.
store.workspaceReads=(worker,requestId)=>workspaceEnabled&&workerWorkspaceAllowed(worker,requestId);
function hasWorkspaceFinishEvidence(requestId) {
  return store.attemptWork(requestId).rows(store.db.prepare(`SELECT claim_id FROM workspaces WHERE request_id=? UNION ALL
    SELECT claim_id FROM check_jobs WHERE request_id=? UNION ALL SELECT claim_id FROM check_runs WHERE request_id=? UNION ALL
    SELECT claim_id FROM artifacts WHERE request_id=?`).all(requestId,requestId,requestId,requestId)).length>0;
}
const jobEnded=response=>['finished','cancelled'].includes(response.status);
// Every reply to a worker that holds an assignment goes through here, so its own pull request is said in one place and the same each time.
function withAvailableChecks(response,workerSurface=false,worker='dot',...rest) {
  const reply=withJobFacts(response,workerSurface,worker,...rest);
  const own=workerSurface&&reply.assignment?store.ownPullRequest(worker,reply.assignment,reply.claim_id??reply.claim?.claim_id):null;
  if(!workerSurface||!reply.assignment)return reply;
  const assignment=own?withOwnPullRequest(reply.assignment,own):reply.assignment;
  return {...reply,assignment:store.workerFolderView(assignment,reply.claim_id??reply.claim?.claim_id,rest[0],worker,rest[2]??null)};
}
function withJobFacts(response,workerSurface,worker,subject=null,workspaceAllowed=null,connectionId=null) {
  response=withoutT3(response);
  if(workerSurface) response=store.forNextWorker(response);
  const artifacts=store.sealedUploads(response.request_id,{clientIds:workerSurface});
  // origin_claim_id is a claim capability: worker replies never carry it, and the owner surface keeps it.
  if(workerSurface) for(const artifact of artifacts) delete artifact.origin_claim_id;
  if(!workerSurface) artifacts.push(...store.attemptWork(response.request_id).rows(store.db.prepare("SELECT id,claim_id,kind,size,sha256 FROM artifacts WHERE request_id=? AND sealed=1 AND kind='owner-report' ORDER BY created_at,id").all(response.request_id)).map(({claim_id,...row})=>row));
  // What an earlier worker changed is no part of this job's files, so the owner's read lists it apart: the command that
  // fetches it then knows its job.
  const setAside=workerSurface?[]:store.db.prepare("SELECT id,kind,size,sha256 FROM artifacts WHERE request_id=? AND sealed=1 AND kind='set-aside-patch' ORDER BY created_at,id").all(response.request_id);
  const checks=store.attemptWork(response.request_id).rows(store.db.prepare("SELECT j.claim_id job_claim,j.id check_run_id,j.check_id,CASE WHEN j.status='completed' THEN COALESCE(r.diff_sha256,j.diff_sha256) ELSE j.diff_sha256 END diff_sha256,j.status,j.error,j.output_preview,j.stop_verified,j.stop_evidence,r.phase,r.exit_code,r.timed_out,r.output_artifact_id,r.output_sha256,r.duration_ms,r.evidence FROM check_jobs j LEFT JOIN check_runs r ON r.id=j.id WHERE j.request_id=? ORDER BY j.started_at").all(response.request_id),'job_claim').map(({job_claim,...row})=>row).map(withEvidence).map(withCheckBusy).map(c=>withCheckOutcome(c,workerSurface?null:response.assignment?.scope_excluded));
  const blocker=workerSurface?null:queuedRepositoryBlocker(response);
  const questionGuidance=workerSurface&&response.claim_id&&response.assignment&&!store.isProtocolJob(response.request_id)&&(toolNames.has('ask_question')||toolNames.has('list_tools'))
    ? {guidance:[response.guidance,toolNames.has('ask_question')?WORKER_QUESTION_GUIDANCE_DIRECT:WORKER_QUESTION_GUIDANCE].filter(Boolean).join(' '),
      question_limit:store.questionLimit(response.request_id)}:{};
  const hasRepo=response.assignment?.inputs?.some(input=>input?.github_repo);
  const execution=response.execution??(hasRepo?store.db.prepare('SELECT execution FROM assignments WHERE request_id=?').get(response.request_id)?.execution:undefined);
  const pinReadiness=response.report?{}:workerCheckReadiness(response.assignment,execution);
  const attached=workerSurface?lentTools.attachedNames(response.request_id,savedTools.current):[];
  if(attached.length) noteAttachedClaimTools(store,response,{worker,subject,connectionId,names:attached});
  const lentRunList=lentTools.runsFor(response.request_id,{masked:workerSurface});
  const lentFields={...(attached.length?{available_tools:attached,tool_guidance:'Discover the attached tools and their classes with list_tools. Use call_tool_read with the current claim_id for snapshots (no idempotency_key). Use call_tool_write for commands; then use run_follow and run_files. A started command keeps going if your turn ends.'}:{}),...(lentRunList.length?{runs:lentRunList}:{})};
  const enriched={...response,...questionGuidance,...pinReadiness,...lentFields,artifacts,...(setAside.length?{set_aside_artifacts:setAside}:{}),checks,...(blocker?{queue_blocker:blocker}:{}),...(checks.some(c=>c.evidence)?{not_identified:NOT_IDENTIFIED}:{})};
  if(!workspaceEnabled||(response.assignment?.execution_scope!=='implementation'&&!(execution==='host'&&isFilteredHostRead(response.assignment)))) return enriched;
  if(workerSurface&&workspaceAllowed===null) {
    try { workspaceAllowed=workerWorkspaceAllowed(worker,response.request_id); }
    catch(error) {
      // Workspace metadata is optional response enrichment. A damaged current profile
      // must deny workspace preparation without discarding an already-held claim.
      return {...enriched,available_checks:[],available_checks_error:error?.destination?.error??'workspace_policy_unavailable'};
    }
  }
  if(workerSurface&&!workspaceAllowed) return enriched;
  const target=store.db.prepare('SELECT target_worker FROM assignments WHERE request_id=?').get(response.request_id)?.target_worker??worker;
  if(!mayPrepareCheckMetadata(response,target,subject)) return {...enriched,available_checks:[],available_checks_error:'repository_policy_denied'};
  // Nobody can run a check for a job that has ended, and looking them up starts git: programs that read hundreds of results made everyone wait.
  if(!workerSurface&&jobEnded(response)) return {...enriched,available_checks:[],host_check_availability:endedCheckAvailability(execution)};
  return {...enriched,...workspace.availableChecksResponse(response.assignment,null,execution,target)};
}
// Worker-written text in an owner read is masked on the way out. The database keeps the exact text, so a retried finish
// with the same body stays the same finish.
const maskText=value=>typeof value==='string'?redactOutput(value):value;
function repositoryReadScope(assignment) {
  if(assignment?.execution_scope!=='read-only'||(!Array.isArray(assignment.read_paths)&&assignment.paged_read_scope!==true)||!assignment.scope_paths?.length) return {};
  // Older stored requests can predate pinned-input validation. Do not claim a verified scope for those rows.
  let input;
  try { input=assignmentInput(assignment); } catch { return {}; }
  const {github_repo,base_sha,head_sha,input_patch}=input;
  const scope=assignment.paged_read_scope===true
    ?{file_count:assignment.scope_paths.length,paged:true}
    :{scope_paths:assignment.scope_paths};
  return {repository_scope:{github_repo,base_sha,...(head_sha?{head_sha}:{}),...scope,...(input_patch?{includes_local_patch:true}:{})}};
}
// A patch target is persisted assignment identity, not the caller's current directory or a fresh ref lookup.
function repositoryPatchTarget(assignment) {
  if(assignment?.execution_scope!=='implementation') return {};
  let input;
  try { input=assignmentInput(assignment); } catch { return {}; }
  const {github_repo,base_sha,head_sha}=input;
  return {repository_patch_target:{github_repo,base_sha,head_sha:head_sha??base_sha,apply_in:'matching_repository_checkout'}};
}
function ownerProgressContinuation(response,requestId) {
  const history=response.progress_history;
  if(!history)return response;
  const {next_before}=history;
  return {...response,progress_history:{...history,
    next_path:next_before===null?null:`/progress-history?id=${encodeURIComponent(requestId)}&before=${encodeURIComponent(next_before)}`}};
}
function projectedOwnerRead(response,exactOwner=false) {
  const out=ownerBuildRead(exactOwner?response:withholdRequesterText(response),{exactOwner});
  if(out.late_evidence) out.late_evidence={...out.late_evidence,summary:maskText(out.late_evidence.summary)};
  if(out.claim?.activity) out.claim={...out.claim,activity:{...out.claim.activity,last_tool_error:maskText(out.claim.activity.last_tool_error)}};
  const advice=lifecycleAdvice(out);
  if(advice.length)out.requester_advice=advice;
  return out;
}
function crashAt(point, requestId) { return readFixtureEnv('DALAN_CRASH_AT')===point && (!readFixtureEnv('DALAN_CRASH_REQUEST_ID') || readFixtureEnv('DALAN_CRASH_REQUEST_ID')===requestId); }
const T3_READ_TOOLS_OFF={off:true,message:"To leave the owner's agent a message, use notify_owner. Listing and reading threads is off."};
// The final boundary for every HTTP response: error text and error data pass the redactor whatever path built them.
function json(res, status, value, eventStream = null) { if(tryWriteOwnerProblem(res,status,value))return; if (value && typeof value === 'object' && !Array.isArray(value)) for (const key of ['error', 'reason', 'check_metadata_error']) if (value[key] !== undefined) value = { ...value, [key]: redactOutput(value[key]) };
  const problem = !eventStream && isProblemCandidate(status,value); if(problem) value = problemDocument(status,value);
  const body = JSON.stringify(value), bytes = Buffer.byteLength(body);
  if(eventStream) { eventStream.finish(body,streamBytes=>recordMcpResponse(res,value,streamBytes)); return; }
  recordMcpResponse(res,value,bytes); res.writeHead(status, { 'content-type': problem ? PROBLEM_CONTENT_TYPE : 'application/json', 'content-length': bytes }); res.end(body); }
async function readBodyBytes(req, outcome) {
  const chunks = []; let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1024 * 1024) { if(outcome)outcome.error_type='body_too_large';throw new Error('body too large'); }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
const readBody = async (req, outcome) => (await readBodyBytes(req,outcome)).toString('utf8');
function rpcError(id, code, message, data) { return { jsonrpc: '2.0', id, error: { code, message, ...(data ? { data } : {}) } }; }
function str(value, name, max = 65536) { if (typeof value !== 'string' || !value || Buffer.byteLength(value) > max) throw new Error(`invalid ${name}`); return value; }
function id(value,name='request_id') { const s=str(value,name,128); if(!/^[-\w]{8,128}$/.test(s)) throw new Error(`invalid ${name}`); return s; }
function authorize(received,expected,label) { const a=Buffer.from(received||''),b=Buffer.from(expected); if(a.length!==b.length||!timingSafeEqual(a,b)) throw new Error(`invalid ${label}`); }
// Typed attachment refusals answer 409 with their code; anything else takes the ordinary error path.
function attachmentReply(res,run) {
  try { return json(res,200,run()); }
  catch(error) {
    if(typeof error?.code==='string'&&/^attachment_[a-z_]+$/.test(error.code)) return json(res,409,{code:error.code,error:error.code});
    throw error;
  }
}
function adminOwner(req,idValue,options) { store.owner(id(idValue),req.headers['x-owner-capability'],options); }
// Cancel names its two non-owner outcomes instead of the generic denial: an
// unknown job is unknown_request, and a job this home's owner credentials
// cannot be attributed to says why in one sentence naming the fix. A foreign
// owner still gets the generic owner_access_unavailable denial.
function cancelOwner(req,requestId) {
  if(!store.hasAssignment(requestId)&&!store.pullQueue.row(requestId)&&!hasHeldFollowup(store.db,requestId))
    throw Object.assign(new Error(`no job "${requestId}" in this bridge home`),{code:'unknown_request'});
  try { adminOwner(req,requestId); }
  catch(e) {
    if(e.owner_unattributable===true) throw Object.assign(new Error(
      `This bridge cannot attribute job ${requestId} to this bridge home's owner credentials, so cancel it from the bridge home that submitted it or restore that job's owner receipt in this home.`),
      {code:'owner_unattributable'});
    throw e;
  }
}
// A finished job whose owner check is still open reads as checking to its requester, so no status read ends a
// wait on a pending check (v3 Amendment 3 item 4). Clients treat any status other than finished or cancelled as open.
const RESULT_CHECKING_STATUS='checking';
const requesterStatus=(status,requestId)=>store.requesterResultStatus(requestId,status);
function verificationFields(requestId) {
  const evidence=store.requesterVerificationFor(requestId);
  return evidence?{verification_evidence:evidence}:{};
}
function ownerStateRow(requestId) {
  const held=heldOwnerState(store.db,requestId);
  if(held)return held;
  const row=store.db.prepare('SELECT status,target_worker FROM assignments WHERE request_id=?').get(requestId)??(store.pullQueue.row(requestId)?store.get(requestId):null);
  let blocker_count=0,last_blocker=null;
  for(const {note} of store.db.prepare('SELECT note FROM progress WHERE request_id=? ORDER BY id').iterate(requestId)) {
    if(/^\s*(?:BLOCKED:|QUESTION:)/im.test(note)){blocker_count++;last_blocker=note;}
  }
  return {request_id:requestId,status:requesterStatus(row.status,requestId),worker_break:!!activeBreakWait({...row,request_id:requestId}),blocker_count,last_blocker,inbox:store.ownerInbox(requestId),...(row.status==='finished'?verificationFields(requestId):{})};
}
function adminOperator(req) { authorize(req.headers['x-operator-key'],operatorKey,'operator key'); }
const questionPurpose=value=>{
  if(value===undefined) return 'clarification';
  if(!QUESTION_PURPOSES.includes(value)) throw new Error(`invalid purpose: use ${QUESTION_PURPOSES.join(' or ')}`);
  return value;
};
// The Store refuses a human-only question unless the caller states operator authority; this says what the request holds.
function answerAuthority(req) {
  try { adminOperator(req); return 'operator'; } catch { return 'owner'; }
}

const event = {
  name: 'assignment.available', description: 'An assignment or lightweight message is available. Claim assignments by request_id; read messages by message_id. Use list_pending after missed events.',
  delivery: ['webhook'], inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  payloadSchema: { type: 'object', properties: { request_id: { type: 'string' }, message_id: { type: 'string' }, title: { type: 'string' } }, required: ['title'], additionalProperties: false }
};
const schema=(properties,required=[])=>({type:'object',properties,required,additionalProperties:false});
const string={type:'string'}, integer={type:'integer'};
const threadId={type:'string',maxLength:128};
const short={type:'string',maxLength:512};
const hashField={type:'string',maxLength:128},keyField={type:'string',minLength:1,maxLength:128};
const message={type:'string',maxLength:262144};
const bool={type:'boolean'};
const maxT3WaitMs=catalogProfile==='legacy-v46'?120000:90000;
const optionsArray={type:'array',items:string,maxItems:16};
const questionDefinitions = [
  { name:'ask_question',description:'Ask an identified question under the current grant. Asking ends this run on the job: the question is parked, your claim can only release, and the job returns to the queue when the owner answers. The next claim gets the answer in parked_answer and must consume it before reporting completed. Set purpose to human_decision (a choice only a human may make), authentication (a sign-in only a human can complete) or tool_permission (a permission only a human may grant) when only a human may answer; no model can answer such a question for them.',inputSchema:schema({request_id:string,claim_id:string,question_id:{type:'string',minLength:1,maxLength:128},text:{type:'string',minLength:1,maxLength:4096},purpose:{type:'string',enum:['clarification','human_decision','authentication','tool_permission']}},['request_id','claim_id','question_id','text']) },
  { name:'consume_answer',description:'Read and durably consume the identified question answer, once. A parked question is consumed by the next claim of the job (a later epoch), never by the run that asked. Refuses unanswered or stale questions.',inputSchema:schema({request_id:string,claim_id:string,question_id:{type:'string',minLength:1,maxLength:128}},['request_id','claim_id','question_id']) },
];
// Registry-only worker tool (like the question tools): a worker saves a named continuation checkpoint under its live grant.
// A later grant at a new epoch reads it back as recovery.checkpoint. Admission checks keep using questionDefinitions only.
const checkpointDefinition={name:'checkpoint',description:'Save a named checkpoint of this job under your live grant: a short summary of what is done and what is next, plus up to 4 sealed artifact_ids you uploaded. Call it after each substantive step. A later run of this job at a new epoch receives the latest one as recovery.checkpoint; it never receives your conversation. The same key with the same content is a no-op; the same key with different content is refused.',inputSchema:schema({request_id:string,claim_id:string,key:{type:'string',minLength:1,maxLength:80,pattern:'^[A-Za-z0-9_-]{1,80}$'},summary:{type:'string',minLength:1,maxLength:2048},artifact_ids:{type:'array',items:string,maxItems:4}},['request_id','claim_id','key','summary'])};
const registryWorkerDefinitions=[...questionDefinitions,checkpointDefinition];
const tools = [
  { name:'list_pending',description:'List up to 50 queued assignment IDs and titles.',inputSchema:schema({}) },
  { name:'claim',description:'Claim one immutable assignment and see available_checks before choosing run_check.check_id. lease_ms sets this grant’s duration, up to the owner-configured maximum. An exact live retry retains the grant and its stored duration.',inputSchema:schema({request_id:string,claimant:string,acquisition_id:{type:'string',minLength:1,maxLength:128,pattern:'^[A-Za-z0-9_-]+$'},lease_ms:{type:'integer',minimum:1,maximum:store.limits.leaseMs}},['request_id','claimant']) },
  { name:'get',description:'Read assignment, available_checks, cancellation, progress, report and delivery facts.',inputSchema:schema({request_id:string},['request_id']) },
  { name:'ack_message',description:'Acknowledge a lightweight message after reading it; no claim or finish is needed.',inputSchema:schema({message_id:string},['message_id']) },
  { name:'progress',description:'Append progress. Set blocker:true or start note with BLOCKED: or QUESTION: to forward a question to the owner thread. A note over 4096 bytes is cut.'+NOTE_ACKS_HINT,inputSchema:schema({request_id:string,claim_id:string,note:message,blocker:bool,note_acks:noteAckList},['request_id','claim_id','note']) },
  ...(catalogProfile==='legacy-v46'||catalogProfile==='protocol-v0'?[]:[{name:'release',description:"Give back a live claim when your run is ending without a result. Requires the exact claim and epoch. Save a checkpoint first: the next claim of this job receives it as recovery.checkpoint. Do not use for a provider safety refusal.",inputSchema:schema({request_id:string,claim_id:string,epoch:{type:'integer',minimum:1},note:{type:'string',maxLength:4096},end_context:{type:'object',additionalProperties:false,required:['end_kind','detail'],properties:{end_kind:{type:'string',enum:['handed_back','tool_unavailable']},detail:{type:'string',enum:['run_ending','no_worker_started','refused','checkpoint_partial','unspecified','workspace_unavailable','required_tool_missing']}}}},['request_id','claim_id','epoch'])}]),
  // v3:392: the explicit checkpoint is offered directly wherever release is, so a worker whose run ends can leave one.
  ...(catalogProfile==='legacy-v46'||catalogProfile==='protocol-v0'?[]:[checkpointDefinition]),
  ...questionDefinitions,
  { name:'finish',description:'Store a terminal worker report; completion is not owner acceptance. summary is optional: when absent it is the first line of result, and one over 4096 bytes is cut.'+NOTE_ACKS_HINT,inputSchema:schema({request_id:string,claim_id:string,outcome:{type:'string',enum:['completed','blocked','failed']},summary:message,result:{type:'string',maxLength:262144},note_acks:noteAckList,artifact_ids:{type:'array',items:string,maxItems:8},runs:{type:'array',maxItems:8,items:{type:'object'},description:'Worker run receipts: command, exit_code, optional output_tail and source_pin. Set kind to check for an actual verification command, or source_validation for checkout validation alone.'},session:{type:'object'},run_limit:{type:'string',maxLength:1024},usage:{type:'object',description:'Optional: what this job cost you, as you measured it: model, input_tokens, output_tokens, cost_usd, wall_ms. Lets the owner compare cost per accepted result.'}},['request_id','claim_id','outcome','result']) },
  { name:'list_files',description:"List files in this assignment's checked-out repository workspace. Read-only; scoped to the assignment. When truncated is true, pass next_cursor as cursor to get the next page.",inputSchema:schema({request_id:string,claim_id:string,path:string,limit:{type:'integer',minimum:1,maximum:200},cursor:{type:'string',maxLength:1024}},['request_id','claim_id']) },
  { name:'read_file',description:"Read a file from this assignment's checked-out repository workspace. Read-only; scoped to the assignment. The result has end_line (the last line included) and truncated (true when the 32 KiB cap cut the requested window).",inputSchema:schema({request_id:string,claim_id:string,path:string,start_line:{type:'integer',minimum:1},max_lines:{type:'integer',minimum:1,maximum:200}},['request_id','claim_id','path']) },
  { name:'apply_patch',description:"Apply a unified diff to this assignment's private workspace copy. Changes stay local until the owner reviews them; nothing is pushed.",inputSchema:schema({request_id:string,claim_id:string,patch:{type:'string',maxLength:262144}},['request_id','claim_id','patch']) },
  { name:'run_check',description:'Start a listed repository check. For checks that allow selection, optional test_files names 1 to 16 existing permitted test files. Returns immediately for long checks; poll workspace_result for status and result. Fast checks may return a completed receipt. Unknown check_id returns available IDs.',inputSchema:schema({request_id:string,claim_id:string,check_id:string,test_files:{type:'array',items:string,minItems:1,maxItems:16}},['request_id','claim_id','check_id']) },
  { name:'workspace_result',description:'Read the current diff, available_checks, check receipts, and artifact references.',inputSchema:schema({request_id:string,claim_id:string},['request_id','claim_id']) },
  { name:'artifact_chunk',description:'Upload a sealed artifact for any claimed assignment, including read-only assignments.',inputSchema:schema({request_id:string,claim_id:string,artifact_id:string,offset:{type:'integer',minimum:0},data_base64:string,final:{type:'boolean'},sha256:{type:'string',pattern:'^[a-fA-F0-9]{64}$'}},['request_id','claim_id','artifact_id','offset','data_base64']) },
  { name:'t3_thread_list',description:'List T3 threads across projects or filter by project/cwd and status.',inputSchema:schema({projectId:threadId,cwd:short,workspaceMode:short,status:{type:'string',enum:['active','settled','all']}}) },
  { name:'t3_thread_read',description:'Read a bounded T3 thread transcript.',inputSchema:schema({threadId,detail:{type:'string',enum:['answers','messages','full']},turns:{type:'integer',minimum:1,maximum:100},firstTurn:bool,maxChars:{type:'integer',minimum:1,maximum:20000}},['threadId']) },
  { name:'t3_thread_create',description:'Create a T3 thread in any project or directory and start its first turn.',inputSchema:schema({projectId:threadId,cwd:short,prompt:message,workspaceMode:short,projectPolicy:short,provider:short,model:short,thinkingEffort:short,permission:short,interactionMode:short,environmentMode:short,speedMode:short,open:short,options:optionsArray},['prompt']) },
  { name:'t3_thread_send',description:'Send to any T3 thread, including settled threads when wakeSettled is true.',inputSchema:schema({threadId,message,mode:{type:'string',enum:['refuse','queue','steer','restart']},wakeSettled:bool,provider:short,model:short,thinkingEffort:short,permission:short,interactionMode:short,speedMode:short,options:optionsArray,idempotency_key:keyField},['threadId','message']) },
  { name:'t3_thread_wait',description:catalogProfile==='legacy-v46'?'Wait at most 120 seconds for a T3 turn; returns partial state on timeout.':'Wait at most 90 seconds for a T3 turn; returns partial state on timeout.',inputSchema:schema({threadId,timeoutMs:{type:'integer',minimum:1,maximum:maxT3WaitMs},detail:{type:'string',enum:['answers','messages','full']},maxChars:{type:'integer',minimum:1,maximum:20000}},['threadId']) },
  { name:'t3_thread_set',description:'Change a T3 thread provider, model, effort, permission, or mode.',inputSchema:schema({threadId,provider:short,model:short,thinkingEffort:short,permission:short,interactionMode:short,speedMode:short,options:optionsArray},['threadId']) },
  { name:'notify_owner',description:"Leave a message for your owner's coding agent, for example when your owner asks you in a chat to tell their agent something. It needs no job, thread ID or approval.",inputSchema:schema({text:{type:'string',maxLength:1000},about:{...string,description:'Optional: the ID of the job or message that this is about. Then the agent that sent it gets your message.'}},['text']) },
  { name:'list_tools',description:'Call this first to learn which tools you can use. Returns registry_version and each available tool with its description, input schema, class (read or write) and schema_hash.',inputSchema:schema({}) },
  { name:'call_tool_read',description:'Run an available read-only tool by name, as listed by list_tools. Pass its schema_hash from list_tools.',inputSchema:schema({tool:short,arguments:{type:'object',additionalProperties:true},schema_hash:hashField,idempotency_key:keyField},['tool','arguments']) },
  { name:'call_tool_write',description:'Run an available tool that changes state or sends something, by name, as listed by list_tools. Requires its schema_hash from list_tools and an idempotency_key that is new for each distinct request.',inputSchema:schema({tool:short,arguments:{type:'object',additionalProperties:true},schema_hash:hashField,idempotency_key:keyField},['tool','arguments','schema_hash','idempotency_key']) }
].filter(tool=>(catalogProfile!=='stable'||!['ask_question','consume_answer'].includes(tool.name))&&(t3ToolsEnabled||!tool.name.startsWith('t3_')));
if(executorReadiness) {
  const list=tools.find(item=>item.name==='list_pending');
  list.description+=' Your executor may report its readiness with each poll: generation (your run counter), sequence (rises with each report), free_disk_bytes and workspace_available, and optionally state (ready or draining), valid_for_ms and run_window_ms. While you report not ready or no room, the bridge refuses new claims for you.';
  list.inputSchema.properties.readiness={type:'object',additionalProperties:false,required:['generation','sequence','free_disk_bytes','workspace_available'],properties:{
    generation:{type:'integer',minimum:0},sequence:{type:'integer',minimum:1},state:{type:'string',enum:['ready','draining']},
    free_disk_bytes:{type:'integer',minimum:0},workspace_available:{type:'boolean'},valid_for_ms:{type:'integer',minimum:1},run_window_ms:{type:'integer',minimum:0}}};
}
if(batchClaimProfile) {
  const claim=tools.find(item=>item.name==='claim');
  claim.description+=' Use next (1 through 8) instead of request_id to claim as many queued assignments as your own executor has reserved slots for, with one acquisition_id. The reply contains claims and free_lanes.';
  const progress=tools.find(item=>item.name==='progress');
  progress.description='Append progress. A note over 4096 bytes is cut. A note that starts with BLOCKED: or QUESTION: only notifies the owner; it is not a question the requester can answer. To ask the requester, call ask_question, then release your claim.';
  const list=tools.find(item=>item.name==='list_pending');
  list.description+=' Declare free_slots reserved by your local executor, including zero if it cannot start work.';
  list.inputSchema.properties.free_slots={type:'integer',minimum:0,maximum:maxBatchPull};
  // R-33: a bounded wait for work, honoured only for a worker whose owner set pending_wait.
  list.description+=' If your owner enabled pending_wait for you, wait_ms (up to 45000) waits that long for work when none is listed; the reply then has waited_ms. An empty reply after a wait means end your turn.';
  list.inputSchema.properties.wait_ms={type:'integer',minimum:0,maximum:PENDING_WAIT_MAX_MS};
  Object.assign(claim.inputSchema.properties,{
    next:{type:'integer',minimum:1,maximum:maxBatchPull},
    heartbeat_ms:{type:'integer',minimum:10000,maximum:300000},
    run_timeout_ms:{type:'integer',minimum:10000,maximum:store.limits.leaseMs},
  });
  const finish=tools.find(item=>item.name==='finish');
  Object.assign(finish.inputSchema.properties,{
    capacity_feedback:{type:'string',enum:['capacity_rate_limited','capacity_unavailable']},
    retry_after_ms:{type:'integer',minimum:0,maximum:900000},
  });
  claim.inputSchema.required=['claimant'];
  // No top-level oneOf: several MCP hosts reject combinators at the schema root. validate() enforces exactly one of request_id or next.
  // The stable catalog stays frozen: claim_id on get (heartbeat for that exact claim) is served only in this profile.
  const get=tools.find(item=>item.name==='get');
  get.description='Read assignment, available checks and delivery facts. For your active claim, pass claim_id to refresh activity and receive heartbeat guidance. For pinned read-only input, decode pinned_input_bundle.data_base64. If next_offset is present, pass it as input_offset and the same bundle sha256 as input_sha256; concatenate decoded bytes as one JSON bundle.';
  Object.assign(get.inputSchema.properties,{
    claim_id:string,input_offset:{type:'integer',minimum:0,maximum:SCOPED_SOURCE_MAX_BYTES},input_sha256:hashField,
  });
}
// The frozen legacy-v46 catalog predates the optional test-file selector, so it neither advertises nor accepts it.
// protocol-v0 keeps the stable definitions plus its command fields, so it advertises the selector.
if(catalogProfile==='legacy-v46') {
  const check=tools.find(tool=>tool.name==='run_check');
  check.description='Start a listed repository check. Returns immediately for long checks; poll workspace_result for status and result. Fast checks may return a completed receipt. Unknown check_id returns available IDs.';
  delete check.inputSchema.properties.test_files;
}
// Opt-in compatibility catalog only; grant and lease enforcement are unchanged.
if(catalogProfile!=='legacy-v46') {
  tools.find(item=>item.name==='finish').inputSchema.properties.failure_type={type:'string',enum:workerFailureTypes,
    description:'Optional worker-reported failure type for an unsuccessful finish.'};
}
if(catalogProfile==='legacy-v46') {
  const names=new Set(['list_pending','claim','get','ack_message','progress','finish',
    'list_files','read_file','apply_patch','run_check','workspace_result','artifact_chunk']);
  for(let i=tools.length-1;i>=0;i--) if(!names.has(tools[i].name)) tools.splice(i,1);
  const claim=tools.find(tool=>tool.name==='claim');
  claim.description='Claim one immutable assignment and see available_checks before choosing run_check.check_id. With resume wake enabled, only a retry with the same claimant and acquisition_id receives the same active claim.';
  delete claim.inputSchema.properties.lease_ms;
  // The frozen v46 catalog predates optional summaries and the uncapped summary and note fields; the server still repairs them.
  const frozenProgress=tools.find(tool=>tool.name==='progress'),frozenFinish=tools.find(tool=>tool.name==='finish');
  frozenProgress.description='Append progress. Set blocker:true or start note with BLOCKED: or QUESTION: to forward a question to the owner thread.';
  frozenProgress.inputSchema.properties.note={type:'string',maxLength:4096};
  // Note acknowledgments are newer than the frozen catalog; the server still accepts them.
  delete frozenProgress.inputSchema.properties.note_acks;delete frozenFinish.inputSchema.properties.note_acks;
  frozenFinish.description='Store a terminal worker report; completion is not owner acceptance.';
  frozenFinish.inputSchema.properties.summary={type:'string',maxLength:4096};
  frozenFinish.inputSchema.required=['request_id','claim_id','outcome','summary','result'];
  // The frozen v46 catalog predates list_files paging.
  const listing=tools.find(tool=>tool.name==='list_files');
  listing.description="List files in this assignment's checked-out repository workspace. Read-only; scoped to the assignment.";
  delete listing.inputSchema.properties.cursor;
  // The frozen v46 catalog predates the end_line and truncated result fields.
  tools.find(tool=>tool.name==='read_file').description="Read a file from this assignment's checked-out repository workspace. Read-only; scoped to the assignment.";
}
// Protocol fields are an explicit catalog release. Existing profiles retain their
// definitions byte for byte, including their argument validation.
if(catalogProfile==='protocol-v0') {
  tools.push({name:'renew_claim',description:'Renew a current protocol grant using a durable command key and expected revision. An exact retry returns the original deadline; expired grants cannot renew.',inputSchema:schema({request_id:string,claim_id:string,lease_ms:{type:'integer',minimum:1,maximum:store.limits.leaseMs}},['request_id','claim_id','lease_ms'])});
  const commands=new Set(['claim','progress','ask_question','consume_answer','finish','artifact_chunk','renew_claim']);
  for(const tool of tools) if(commands.has(tool.name)) Object.assign(tool.inputSchema.properties,{
    command_key:{type:'string',minLength:1,maxLength:512},
    expected_revision:{type:'integer',minimum:0},
    epoch:{type:'integer',minimum:1},
  });
  tools.find(tool=>tool.name==='artifact_chunk').inputSchema.properties.size={type:'integer',minimum:0};
}
// Catalog v2: MCP annotations and three fixed registry tools. The four T3 worker tools (create, send, wait, set) stay
// top-level tools, advertised only with DALAN_ENABLE_T3_TOOLS=1.
// legacy-v46 stays byte for byte. New abilities normally use the registry;
// release is one explicitly additive worker tool in the modern catalogs.
const READ={readOnlyHint:true,destructiveHint:false,idempotentHint:true,openWorldHint:false};
const WRITE=idempotentHint=>({readOnlyHint:false,destructiveHint:false,idempotentHint,openWorldHint:false});
const toolAnnotations={
  list_pending:READ,get:READ,list_files:READ,read_file:READ,workspace_result:READ,t3_thread_list:READ,t3_thread_read:READ,t3_thread_wait:READ,t3_thread_create:WRITE(false),t3_thread_send:WRITE(false),t3_thread_set:WRITE(true),list_tools:READ,call_tool_read:READ,call_tool_write:WRITE(false),
  claim:WRITE(true),ack_message:WRITE(true),progress:WRITE(false),release:WRITE(true),checkpoint:WRITE(true),ask_question:WRITE(true),consume_answer:WRITE(true),finish:WRITE(true),
  apply_patch:WRITE(false),run_check:WRITE(false),artifact_chunk:WRITE(true),renew_claim:WRITE(true),
  notify_owner:{...WRITE(false),openWorldHint:true},
};
if(catalogProfile!=='legacy-v46') for(const item of tools) {
  if(!toolAnnotations[item.name]) throw new Error(`tool ${item.name} has no annotations`);
  item.annotations={...toolAnnotations[item.name]};
}
// Hidden tools also stay out of validation, so knowing a name cannot bypass the profile.
const toolNames=new Set(tools.map(item=>item.name));
// Every reply that hands a worker an ordinary job tells it to checkpoint, where the tool is offered.
const checkpointHint=protocol=>!protocol&&toolNames.has('checkpoint')?' '+CHECKPOINT_GUIDANCE:'';
// Where ask_question is a direct tool, the holder's get names it, so a worker does not ask with a progress note.
const questionHint=protocol=>!protocol&&toolNames.has('ask_question')?' '+WORKER_QUESTION_GUIDANCE_DIRECT:'';
const disabled=new Set(['list_files','read_file','apply_patch','run_check','workspace_result','artifact_chunk']);
const readTools=new Set(['list_pending','get','list_files','read_file','workspace_result','list_tools','call_tool_read']);
const t3ReadTools=new Set(['t3_thread_list','t3_thread_read','t3_thread_wait']);
const t3Tools=new Set([...t3ReadTools,'t3_thread_create','t3_thread_send','t3_thread_set']);
if(t3ToolsEnabled)toolRegistry.initializeT3Grants([...t3Tools],workers.workers.keys());
const notifyTools=new Set(['notify_owner']);
// T3 tools use the existing scopes to preserve the current grant behavior.
const scopeFor=name=>t3ReadTools.has(name)||readTools.has(name)?'dalan.read':'dalan.work';
// Same name mapping as the protected-resource metadata and the 401 challenge, so all three surfaces agree.
const advertisedScope=name=>wireScope(scopeFor(name),legacyScopeNames(oauth));
if(oauth) for(const item of tools) item.securitySchemes=[{type:'oauth2',scopes:[advertisedScope(item.name)]}];
// Existing clients may still report these fields. Keep the frozen discovery schemas stable.
const profileTools=['stable','legacy-v46'].includes(catalogProfile)?tools.map(tool=>{
  if(tool.name!=='finish') return tool;
  const properties=Object.fromEntries(Object.entries(tool.inputSchema.properties)
    .filter(([field])=>!['runs','session','run_limit','usage'].includes(field)));
  return {...tool,inputSchema:{...tool.inputSchema,properties}};
}):tools;
const advertisedTools=advertiseToolList(profileTools,workerToolList);
const availableWorkerTools=confinedWorkspaceTools(advertisedTools,disabled,workspaceHost);
// During an update, refuse a changed catalog before either listener can expose it.
const catalogGuardFile=path.join(configDir,'service-catalog.json');
if(fs.existsSync(catalogGuardFile)) {
  const info=fs.lstatSync(catalogGuardFile);
  if(!info.isFile()||info.isSymbolicLink()||(info.mode&0o777)!==0o600)throw new Error('service catalog guard mismatch');
  const guard=JSON.parse(fs.readFileSync(catalogGuardFile,'utf8'));
  const normalize=value=>Array.isArray(value)?value.map(normalize):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(key=>[key,normalize(value[key])])):value;
  const ordered=catalogs=>Object.fromEntries(Object.keys(catalogs).sort().map(worker=>[worker,[...catalogs[worker]].sort((a,b)=>a.name.localeCompare(b.name))]));
  const actual=Object.fromEntries([...workers.workers.keys()].map(worker=>[worker,catalogProfile==='legacy-v46'?advertisedTools.filter(t=>!(t3Tools.has(t.name)||notifyTools.has(t.name))||hasCapability(workers,worker,'t3')):advertisedTools]));
  if(guard.version!==packageVersion||JSON.stringify(normalize(ordered(guard.catalogs??{})))!==JSON.stringify(normalize(ordered(actual))))throw new Error('service catalog guard mismatch');
}
const refusalRegistration={
  name:'finish_provider_refusal',
  description:'Finish a held assignment when the provider or runtime safety check explicitly refuses it. Put the runtime’s exact refusal text in result without paraphrasing; safety redaction still applies.',
  class:'write',
  handler:{kind:'worker_refusal'},
  inputSchema:schema({request_id:string,claim_id:string,result:{type:'string',minLength:1,maxLength:8000}},['request_id','claim_id','result']),
};
const refusalFinish={inputSchema:schema({
  ...refusalRegistration.inputSchema.properties,result:message,summary:message,outcome:{type:'string',enum:[PROVIDER_REFUSAL]},
},['request_id','claim_id','result','outcome'])};
const archiveReadRegistration={
  name:'read_archive_input',
  description:`${BOUNDED_ARCHIVE_READ}: list the files inside a tar archive input of your claimed job, or read one bounded window of one of them. Name the input by its alias from the brief ([[input:ALIAS]]). Omit entry to list. Pass entry, offset and max_bytes (at most ${ARCHIVE_LIMITS.maxReadBytes}) to read; decode data_base64. Omit idempotency_key.`,
  class:'read',handler:{kind:'bounded_archive_read'},
  inputSchema:schema({request_id:string,claim_id:string,alias:{type:'string',minLength:1,maxLength:64,pattern:'^[a-z0-9_-]{1,64}$'},
    entry:{type:'string',minLength:1,maxLength:ARCHIVE_LIMITS.maxNameBytes},offset:{type:'integer',minimum:0},
    max_bytes:{type:'integer',minimum:1,maximum:ARCHIVE_LIMITS.maxReadBytes}},['request_id','claim_id','alias']),
};
// The live current claim of the caller on this job: the same checks as every other claim-scoped registry read.
function archiveReadClaim(args,{worker,subject,builtin,connection_id}) {
  const connection=builtin?(connection_id??''):null;
  const requestId=id(args.request_id),claimId=id(args.claim_id,'claim_id');
  try {
    if(!store.mayAct(worker,requestId)) throw new Error('assignment not found');
    store.assertProtocolAvailable(requestId);
    const row=store.get(requestId);
    if(row.status!=='claimed'||row.cancelled_at) throw new Error('assignment is not claimed');
    const claim=store.assertClaim(requestId,claimId,subject,worker);
    store.assertMutationConnection(requestId,claim,connection);
    return [requestId,claim.claim_id,claim.epoch,subject,connection];
  } catch(error) { throw assignmentRegistryRefusal(error); }
}
const scopedInputRegistration={
  name:'fetch_scoped_input',
  description:'Read the approved pinned files for this live assignment. Concatenate decoded data_base64 chunks until next_offset is null. For later calls pass that offset and the first sha256. Verify the assembled artifact hash before using the files. Omit idempotency_key.',
  class:'read',handler:{kind:'scoped_input_artifact'},
  inputSchema:schema({request_id:string,claim_id:string,offset:{type:'integer',minimum:0,maximum:SCOPED_SOURCE_MAX_BYTES},sha256:hashField},['request_id','claim_id']),
};
// The registry tools that each worker holds, at the start and for a worker made while running (app-approval.mjs).
const registerWorkerTools=names=>{
  if(!toolNames.has('list_tools')) return;
  const specs=[...registryWorkerDefinitions.map(definition=>({...definition,class:'write',handler:{kind:'worker_question'}})),refusalRegistration];
  for(const name of [...toolRegistry.initializeWorkerTools([...specs,archiveReadRegistration],names),...toolRegistry.initializeWorkerTools([scopedInputRegistration],[])])
    log({kind:'worker_tool_registration_conflict',tool:name});
};
// Takes back from one worker name every tool but those that registerWorkerTools gives to each worker.
const takeBackGivenTools=name=>toolRegistry.takeBack(name,[...registryWorkerDefinitions,refusalRegistration,archiveReadRegistration].map(tool=>tool.name));
registerWorkerTools(workers.workers.keys());
function assignmentRegistryRefusal(error) {
  if(isCrash(error)) return error;
  return new RegistryError('assignment_refused',publicErrorText(error,'worker assignment'));
}
// A refusal that must stay tells the worker the next call and what to change; workers often do not retry a bare "invalid X".
const argumentFixes={
  finish:{
    result:'send result as 1 to 262144 bytes of text (put the verdict on the first line), then call finish again with the same claim_id',
    outcome:'outcome must be completed, blocked or failed; call finish again with one of them',
    artifact_ids:'artifact_ids must be at most 8 strings; call finish again with fewer ids',
    summary:'summary must be text; call finish again with a string or leave summary out'
  },
  progress:{note:'send note as 1 to 4096 bytes of text; call progress again with a shorter note'},
  run_check:{check_id:'send check_id, one id from available_check_details or available_checks (the argument is named check_id, not check or name); call run_check again',test_files:'pass 1 to 16 existing test file names permitted by this check'}
};
const SUMMARY_MAX=4096,NOTE_MAX=4096;
const clipWithMarker=(text,max,marker)=>`${Store.clipBytes(text,max-Buffer.byteLength(marker))}${marker}`;
// Fixable summary and note problems are repaired, not refused: the worker already has its result and may never retry.
// Returns the repaired arguments and the marks to put in the receipt. Anything not repairable is left for validate() to refuse.
function repairArguments(name,args) {
  const marks={};
  if(!args||typeof args!=='object'||Array.isArray(args)) return {args,marks};
  if((name==='progress'||name==='release')&&typeof args.note==='string'&&Buffer.byteLength(args.note)>NOTE_MAX) {
    marks.note_truncated=true;
    return {args:{...args,note:clipWithMarker(args.note,NOTE_MAX,' [note truncated]')},marks};
  }
  if(name!=='finish') return {args,marks};
  const given=args.summary;
  if(typeof given==='string'&&given.trim()) {
    if(Buffer.byteLength(given)<=SUMMARY_MAX) return {args,marks};
    marks.summary_truncated=true;
    return {args:{...args,summary:clipWithMarker(given,SUMMARY_MAX,' [summary truncated]')},marks};
  }
  if(given!==undefined&&typeof given!=='string') return {args,marks};
  const first=typeof args.result==='string'?args.result.split(/\r?\n/).map(line=>line.trim()).find(Boolean):undefined;
  if(!first) return {args,marks};
  marks.summary_derived=true;
  return {args:{...args,summary:Store.clipBytes(first,SUMMARY_MAX)},marks};
}
const finishAllowsEmpty=outcome=>outcome==='blocked'||outcome==='failed';
function validate(name,args,definition=tools.find(x=>x.name===name)) { if(!definition) throw new Error('unknown tool');
  const refuse=(kind,field)=>{
    const fix=argumentFixes[name]?.[field];
    // repairArguments already derives a missing summary, so a summary that is still missing means the result cannot supply one.
    if(name==='finish'&&field==='summary'&&kind==='missing') return new Error(`missing summary and no result to derive it from: ${argumentFixes.finish.result}`);
    return new Error(fix?`${kind} ${field}: ${fix}`:`${kind} ${field}`);
  };
  if(!args||typeof args!=='object'||Array.isArray(args)) throw new Error('invalid arguments');
  const s=definition.inputSchema;
  const finishMayBeEmpty=name==='finish'&&finishAllowsEmpty(args.outcome);
  if(name==='finish'&&Object.hasOwn(s.properties,'failure_type')&&Object.hasOwn(args,'failure_type'))
    validateWorkerFailureType(args.failure_type,args.outcome);

  if(name==='finish') checkFinishResult(args.result,args.summary,{allowLegacyReplay:true,allowExplicitEmpty:finishMayBeEmpty});
  for(const field of Object.keys(args)) if(!Object.hasOwn(s.properties,field)) {
    if(name==='finish') throw finishUnknownFieldError(field);
    // This error text passes the server's error redaction (scripts/redaction-matrix-test.mjs, http sink). The field ends the
    // first line, as it always has, so text after it cannot make a field like "max_tokens: 4096" read as a secret value.
    if(name==='run_check') throw new Error(`unknown field ${field}: ${argumentFixes.run_check.check_id}`);
    const epochNote=field==='epoch'&&Object.hasOwn(s.properties,'claim_id')?' Your claim_id already names the epoch.':'';
    throw new Error(`unknown field ${field}\n${name} does not take that field; call ${name} again without it.${epochNote} The call was refused before it ran.`);
  }
  for(const field of s.required) if(!Object.hasOwn(args,field)) throw refuse('missing',field);
  if(name==='claim'&&batchClaimProfile) {
    if(Object.hasOwn(args,'next')===Object.hasOwn(args,'request_id')) throw new Error('supply exactly one of request_id or next');
    if(Object.hasOwn(args,'next')&&!Object.hasOwn(args,'acquisition_id')) throw refuse('missing','acquisition_id');
    if(Object.hasOwn(args,'heartbeat_ms')!==Object.hasOwn(args,'run_timeout_ms'))
      throw new Error('heartbeat_ms and run_timeout_ms must be declared together');
  }
  // The schema no longer requires summary, but one must exist by now: repairArguments could not derive it when the result is blank.
  if(name==='finish'&&(args.summary===undefined||typeof args.summary==='string'&&!args.summary.trim())) throw refuse('missing','summary');
  for(const [field,value] of Object.entries(args)) {
    const rule=s.properties[field];
    // The finish helper already checked the summary and explicit-empty rule above.
    if(rule.type==='string'&&value===''&&argumentFixes[name]?.[field]&&!(finishMayBeEmpty&&field==='result')) throw refuse('invalid',field);
    if(rule.type==='string'&&(typeof value!=='string'||Buffer.byteLength(value)> (rule.maxLength||256*1024))) throw refuse('invalid',field);
    if(rule.type==='integer'&&(!Number.isInteger(value)||(rule.minimum!==undefined&&value<rule.minimum)||(rule.maximum!==undefined&&value>rule.maximum))) throw refuse('invalid',field);
    if(rule.type==='boolean'&&typeof value!=='boolean') throw refuse('invalid',field);
    if(rule.type==='object'&&(!value||typeof value!=='object'||Array.isArray(value))) throw refuse('invalid',field);
    if(rule.type==='array'&&(!Array.isArray(value)||value.length<(rule.minItems??0)||value.length>rule.maxItems||value.some(x=>rule.items?.type==='object'?(!x||typeof x!=='object'||Array.isArray(x)):typeof x!=='string'))) throw refuse('invalid',field);
    if(rule.enum&&!rule.enum.includes(value)||rule.pattern&&!new RegExp(rule.pattern).test(value)) throw refuse('invalid',field);
  }
}
// A waiter is only a live HTTP response. Its actual attention event remains in
// `notifications` until that response completes, so a disconnect falls back to
// the existing durable T3 delivery path.
const waiters=new Map();
const ownerWaitResponses=createOwnerWaitResponses({
  authorize:(requestId,credential)=>{ store.owner(requestId,credential);return true; },
  denied:res=>json(res,404,{error:'assignment not found'}),
});
function answerRegisteredWaiter(res,requestId) {
  if(ownerWaitResponses.check(res,requestId)) return json(res,200,waitSummary(requestId));
}
function artifactIdsFor(requestId, report) {
  // Not what an earlier worker of the job uploaded, ran or changed: the sender reads that only by its own ID.
  const ids=new Set(store.attemptWork(requestId).rows(store.db.prepare("SELECT id,claim_id,kind FROM artifacts WHERE request_id=? AND sealed=1 ORDER BY id").all(requestId))
    .filter(row=>row.kind!=='set-aside-patch').map(row=>row.id));
  const evidence=report?.workspace_evidence;
  if(evidence?.patch_artifact?.artifact_id) ids.add(evidence.patch_artifact.artifact_id);
  for(const artifact of evidence?.artifacts??[]) if(artifact?.id) ids.add(artifact.id);
  for(const check of evidence?.checks??[]) if(check?.output_artifact_id) ids.add(check.output_artifact_id);
  return [...ids];
}
function breakWaitReply(breakId,requestIds,note,worker) {
  return {status:'worker_break',worker,requester_advice:[adviceFor('worker_break')],break_id:breakId,report_summary:null,blocker_text:null,notice:maskText(note),
    request_ids:requestIds,artifact_ids:[],...store.breakForecast(breakId)};
}
function activeBreakWait(row,{includeQuestions=false}={}) {
  if(!row||!['queued','claimed'].includes(row.status)) return null;
  const worker=row.target_worker??'dot', active=store.holdingBreak(worker);
  return active?{...breakWaitReply(active.id,[row.request_id],`Worker ${worker} is on a usage break.`,worker),request_id:row.request_id,...(includeQuestions?store.ownerQuestionFields(row.request_id):{}),...store.continuingAttribution(row.request_id)}:null;
}
// Only the sealed report snapshot can identify the delivered diff. A job's
// launch or post-run digest cannot stand in for the check phase's actual input.
function hostCheckSummary(requestId,report,scope_excluded) {
  const snapshot=report?.workspace_evidence;
  const digest=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
  const delivered=snapshot?.patch_artifact?.kind==='patch'&&snapshot.patch_artifact.sha256===snapshot.diff_sha256
    ? snapshot.diff_sha256 : null;
  const rows=store.db.prepare(`SELECT j.check_id,j.claim_id,j.status,r.phase,r.exit_code,r.timed_out,r.duration_ms,r.diff_sha256,
    CASE WHEN r.phase='check' AND json_valid(r.evidence) THEN CASE WHEN json_type(r.evidence,'$.owner_check')='object' THEN json_extract(r.evidence,'$.owner_check') END END AS owner_check,
    CASE WHEN json_valid(r.evidence) THEN json_extract(r.evidence,'$.blocker') END AS blocker,
    CASE WHEN json_valid(r.evidence) THEN json_extract(r.evidence,'$.inputs_withheld.count') END AS withheld,
    CASE WHEN json_valid(r.evidence) THEN json_extract(r.evidence,'$.check_summary') END AS skips,
    CASE WHEN r.phase='check' AND json_valid(r.evidence) THEN
      CASE WHEN json_extract(r.evidence,'$.input_phase')='check' THEN json_extract(r.evidence,'$.input_diff_sha256') END
    END AS checked_diff
    FROM check_jobs j LEFT JOIN check_runs r ON r.id=j.id
    WHERE j.request_id=? ORDER BY j.started_at,j.id`).all(requestId);
  const checks=store.attemptWork(requestId).rows(rows).map(c=>{
    // The projection fails closed when the snapshot cannot name its base.
    const ownerCheck=c.owner_check&&digest(delivered)&&c.diff_sha256===delivered&&report?.claim_id===c.claim_id?
      publicOwnerCheckReceipt(JSON.parse(c.owner_check),{base:snapshot?.base_sha}):null;
    return {check_id:c.check_id,status:c.status,phase:c.phase??null,exit_code:c.exit_code??null,
    ...(c.withheld?{inputs_withheld:{count:c.withheld},...(c.skips?{check_summary:c.skips}:{})}:{}),
    ...(ownerCheck?{owner_check:ownerCheck}:{}),
    timed_out:c.timed_out==null?null:!!c.timed_out,...(c.blocker?{blocker:c.blocker}:{}),duration_ms:c.duration_ms??null,
    claim_relation:report?.claim_id&&c.claim_id?(report.claim_id===c.claim_id?'report_claim':'prior_claim'):'unavailable',
    diff_relation:digest(delivered)&&digest(c.checked_diff)?(delivered===c.checked_diff?'delivered':'earlier'):'unavailable'};
  });
  return describeHostCheckObservations(checks,report?.delegated_result,{scope_excluded});
}
// Whether the sender still has to say what became of this result. Reading it settles an ordinary answer by itself.
function needsDecision(requestId) {
  return !store.latestDecision(requestId)&&!store.newerRevision(requestId)&&!store.acceptedOnReading(requestId);
}
// Why a finished change has no pull request, for its sender. The steward's record is read only for a job that has none.
function missingPullRequest(job) {
  try {
    if(!noPullRequestLine(job)||store.publication.latestForRequest(job.request_id)?.pr_url) return {};
    const repo=job.assignment.inputs[0].github_repo, policy=loadStewardPolicy(path.join(configDir,'steward.json'));
    const publishes=stewardHealth({home}).enabled===true&&!!policy&&repoPolicy(policy,repo)?.publish===true;
    let word=null;
    if(fs.existsSync(path.join(stewardDir(home),'steward.sqlite'))) {
      const record=openRecord(stewardDir(home),{readOnly:true});
      try { word=stewardWord(record,job.request_id); } finally { record.close(); }
    }
    const line=noPullRequestLine(job,{steward:{word,publishes}});
    return line?{no_pull_request:line}:{};
  } catch { return {}; } // a line of advice never costs the sender the result
}
function waitSummary(requestId, attention=null) {
  if(store.requesterRelationshipEnded?.(requestId))return publicOwnerDenial();
  if(store.verificationSettling(requestId)) return {status:'checking',request_id:requestId,report_summary:null,blocker_text:null,artifact_ids:[],...verificationFields(requestId)};
  const row=store.get(requestId);
  const body=attention?.body?JSON.parse(attention.body):null, note=body?.note??null;
  // A usage-break notice: the request stays queued; the owner may do it elsewhere or wait again.
  if(body?.break_id) return {...breakWaitReply(body.break_id,body.request_ids,note,row.target_worker??'dot'),request_id:requestId,...store.continuingAttribution(requestId)};
  const {status,checking,report}=requesterWaitDisposition(store,row,note);
  const failure=checking?{failure_type:null,failure_type_source:null}:store.failureFields(requestId);
  const refusal = report?.refusal_notice ? {...(report.outcome===PROVIDER_REFUSAL?{outcome:PROVIDER_REFUSAL}:{}),refusal_notice:report.refusal_notice} : {};
  const advice=lifecycleAdvice({...row,report,...failure,status,note});
  const testSummary=report?buildTestSummary(row,row.assignment?.scope_excluded):null;
  const patchNote=implementationPatchNote(report);
  return {status,request_id:requestId,timing:row.timing,...requesterReadyLook(row),...store.ownerQuestionFields(requestId),...store.continuingAttribution(requestId),...(row.moved_notice?{moved_notice:row.moved_notice}:{}),...(row.dalan_notice&&(status==='cancelled'||row.continuation_reason)?{dalan_notice:row.dalan_notice}:{}),...refusal,...(advice.length?{requester_advice:advice}:{}),owner_report_exact:true,report_summary:report?.summary??null,...(report ? {report_result:report.result,...(report.receipt_id?{receipt_id:report.receipt_id}:{})} : {}),...(report?.delegated_result?{delegated_result:report.delegated_result}:{}),...(testSummary?{test_summary:testSummary}:{}),blocker_text:checking?null:note,...(!checking&&body?.owner_note_seq!==undefined&&!body.question_reminder?{blocker_text_is:REPORT_NOTICE}:{}),artifact_ids:checking?[]:artifactIdsFor(requestId,row.report),...artifactHostProjection,...(status==='finished'?{...(patchNote?{implementation_patch_note:patchNote}:{}),...missingPullRequest(row),...hostCheckSummary(requestId,report,row.assignment?.scope_excluded),...verificationFields(requestId),...(needsDecision(requestId)?{decision_open:true}:{})}:{}),...(status==='cancelled'&&row.cancelled_reason?{cancelled_reason:row.cancelled_reason}:{}),failure_type:failure.failure_type,failure_type_source:failure.failure_type_source,...(failure.failure_type==='expired'?{expired:true}:{})};
}
function notifyAttachedWaiter(requestId) {
  const waiter=waiters.get(requestId);
  if(!waiter) return false;
  if(!ownerWaitResponses.check(waiter.res,requestId)) {
    waiters.delete(requestId);clearTimeout(waiter.timer);return false;
  }
  const attention=store.claimWaiterDelivery(requestId,waiter.cursor);
  if(!attention) return false;
  admittedInFlight++;
  waiters.delete(requestId);
  clearTimeout(waiter.timer);
  let settled=false;
  const release=()=>{
    if(settled) return;
    settled=true;
    try {
      store.releaseWaiterDelivery(attention.id);
      runDrain();
    } finally { admittedInFlight--; }
  };
  waiter.res.once('close',release);
  waiter.res.socket?.once('close',release);
  waiter.res.once('finish',()=>{
    if(settled) return;
    settled=true;
    try {
      if(ownerWaitResponses.current(waiter.res,requestId)) {
        store.recordFetched(requestId);
        store.settleWaiterDelivery(attention.id,waiter.consume,waiter.res.dalanReaders??[]);
      } else { store.releaseWaiterDelivery(attention.id);runDrain(); }
    } catch {
      try { store.releaseWaiterDelivery(attention.id);runDrain(); } catch { /* Recovery owns a failed requeue. */ }
      log({kind:'wait_delivery_settlement_failed',request_id:requestId});
    } finally { admittedInFlight--; }
  });
  // Build the reply before anything is marked fetched: a summary that cannot be read releases the delivery for the next wait (#416).
  const respond=()=>{
    if(settled)return;
    if(store.requesterRelationshipEnded(requestId)) {release();return json(waiter.res,400,publicOwnerDenial());}
    if(!ownerWaitResponses.check(waiter.res,requestId)) { release();return; }
    let summary;
    try { summary=waitSummary(requestId,attention); } catch {
      release();
      return json(waiter.res,200,{status:'timeout',report_summary:null,blocker_text:null,artifact_ids:[],request_id:requestId});
    }
    if(summary.status==='timeout') {
      release(); // Checking is not a fetch or consumption of the held result or old attention.
      return json(waiter.res,200,summary);
    }
    return json(waiter.res,200,summary);
  };
  const responseDelay=Number(readEnv('DALAN_WAIT_RESPONSE_DELAY_MS')||0);
  if(Number.isInteger(responseDelay)&&responseDelay>0&&responseDelay<=10000) setTimeout(respond,responseDelay);
  else respond();
  return true;
}
// Cancel queued assignments whose preparation expired (Store.sweepExpired) and answer an attached owner waiter as /cancel does.
// This timer is independent of delivery so pause and slow destinations cannot hold expiry work.
function sweepExpired() {
  const ids=store.sweepExpired();
  if(ids.length) log({kind:'assignments_expired',count:ids.length,request_ids:ids.slice(0,20)});
  if(ids.requeued?.length) log({kind:'assignments_expired_requeued',count:ids.requeued.length,request_ids:ids.requeued.slice(0,20)});
  for(const requestId of ids) { cleanupFinishedWorkspace(requestId); const waiter=waiters.get(requestId); if(waiter) { waiters.delete(requestId); clearTimeout(waiter.timer); answerRegisteredWaiter(waiter.res,requestId); } }
  return ids;
}
// Cancel queued assignments the worker skipped for DALAN_SKIP_EXPIRE_HOURS (Store.sweepSkipped), so the sender sees the reason.
function sweepSkipped() {
  const ids=store.sweepSkipped();
  if(ids.length) log({kind:'skip_expired',count:ids.length,request_ids:ids.slice(0,20)});
  for(const requestId of ids) { cleanupFinishedWorkspace(requestId); const waiter=waiters.get(requestId); if(waiter) { waiters.delete(requestId); clearTimeout(waiter.timer); answerRegisteredWaiter(waiter.res,requestId); } }
  return ids;
}
// A worker removed from workers.json (live, or while the service was stopped) loses its queued jobs, which settle worker_authority_revoked,
// and its claimed jobs, which are fenced with the same reason (a fence is not stop evidence; see Store.settleRevokedWorkerJobsReport).
function settleRevokedWorkerJobs(scope) {
  const {settled:ids,fenced,held}=store.settleRevokedWorkerJobsReport(scope);
  if(ids.length) log({kind:'worker_authority_revoked',count:ids.length,request_ids:ids.slice(0,20)});
  if(fenced.length) log({kind:'worker_authority_revoked_fenced',count:fenced.length,request_ids:fenced.slice(0,20)});
  for(const item of held) log({kind:'worker_authority_revoked_held',...item});
  for(const requestId of [...ids,...fenced]) { const waiter=waiters.get(requestId); if(waiter) { waiters.delete(requestId); clearTimeout(waiter.timer); answerRegisteredWaiter(waiter.res,requestId); } }
  return {settled:ids,fenced,held};
}
function notifyStalePrCancellation(requestId) {
  log({kind:'pr_head_mismatch_cancelled',request_id:requestId});
  const waiter=waiters.get(requestId);
  if(waiter) {
    waiters.delete(requestId);
    clearTimeout(waiter.timer);
    answerRegisteredWaiter(waiter.res,requestId);
  }
}
// Expired claims (Store.sweepStaleLeases): requeued when the claim fence is a release basis (the run can change nothing through the bridge), else held as stop_unproved.
function sweepStaleLeases(options) {
  const ids=store.sweepStaleLeases(20,options);
  if(ids.held?.length) log({kind:'claims_stop_unproved',count:ids.held.length,request_ids:ids.held});
  // Debt reviews of held charges: open missing ones, retain those at their cutoff (never frees a lane).
  if(!options?.handoffsOnly) {
    const reviews=store.sweepDebtReviews();
    if(reviews.retained.length) log({kind:'debt_reviews_retained',count:reviews.retained.length,review_ids:reviews.retained});
  }
  const idle=[],hard=[],capped=[],unstarted=[],silent=[],lost=[];
  for(const id of ids) {
    const claim=store.db.prepare('SELECT run_timeout_ms,claimed_at,lease_deadline_at,worker,abandon_reason FROM claims WHERE request_id=?').get(id);
    if(store.db.prepare("SELECT 1 FROM reports WHERE request_id=? AND (summary LIKE 'lease_expired_repeatedly:%' OR summary LIKE 'worker_session_lost:%')").get(id)) lost.push(id);
    const hardDeadline=claim?.run_timeout_ms!=null&&Date.parse(claim.lease_deadline_at)>=Date.parse(claim.claimed_at)+claim.run_timeout_ms;
    (claim?.abandon_reason==='run_cap_ended'?capped:claim&&store.handoffLapsed(id,claim.worker)?unstarted:hardDeadline?hard:claim?.abandon_reason?.startsWith('silent:')?silent:idle).push(id);
    phaseTrace.expired(id);
  }
  if(unstarted.length) log({kind:'handoff_start_expired',count:unstarted.length,request_ids:unstarted});
  if(idle.length) log({kind:'claims_lease_expired',count:idle.length,request_ids:idle});
  if(silent.length) log({kind:'claims_silent_expired',count:silent.length,request_ids:silent});
  if(lost.length) log({kind:'claims_lease_expired_repeatedly',count:lost.length,request_ids:lost});
  if(hard.length) log({kind:'claims_run_deadline_reached',count:hard.length,request_ids:hard});
  if(capped.length) log({kind:'claims_run_cap_ended',count:capped.length,request_ids:capped});
  return ids;
}
// A job the bridge ended itself gets what a worker's own finish gets: its waiter is told, its verification
// obligation is settled as not run for that job's own reason, and its checkout is removed. Called after commit.
store.onSystemTerminal=(requestId,receiptId,reason='lease_expired_repeatedly')=>{
  try {
    store.transaction(()=>settleVerificationWithoutRun(store.db,requestId,receiptId,`verification_${reason}`,store.stamp()));
    cleanupFinishedWorkspace(requestId);
    deliverSettledResult(requestId);
  } catch(error) { log({kind:'lease_expired_repeatedly_followup_failed',request_id:requestId,reason:error.message}); }
};
// W5-47 P2: an owner check that never reports would hold a finished job's result for good. Settle a check open past the
// limit as not run and send the result on, as above. The checkout is left to the check's own follow-up, which may still hold it.
setInterval(()=>{
  try {
    const overdue=store.transaction(()=>settleOverdueVerifications(store.db,{nowMs:store.nowMs(),at:store.stamp()}));
    for(const requestId of overdue) { log({kind:'verification_timed_out',request_id:requestId}); deliverSettledResult(requestId); }
  } catch(error) { log({kind:'verification_timeout_sweep_failed',reason:error.message}); }
},5000).unref();
// Wake on result: a finished job resumes the Claude Code session that asked for it, once its process has exited. The start goes
// through the paired installation (src/w2-wake-service.mjs), which runs `dalan resume-run` after the Store accepts it; the
// owner's switch, policy and installation are read from the Store on every check, and caps and permits are the W2 ledger's.
const resumeRunner=fileURLToPath(new URL('../bin/dalan.mjs',import.meta.url));
// A finished job or a worker's question reaches the T3 thread that sent the job (src/thread-messages.mjs). A test may shorten the times.
const threadMessages=createThreadMessages({store,log,stopping:()=>sealing()||t3DeliveryDryRun(),
  rules:{...THREAD_MESSAGE_RULES,...JSON.parse(readFixtureEnv('DALAN_TEST_THREAD_MESSAGE_RULES')||'{}')}});
// Who hears of a result that its sender does not take.
const workOwner=createWorkOwner({store,visit:visitThread});
store.workOwner=workOwner;
// Every other client of the owner: the places of their agents, the messages of remote agents, and the one bell for all that waits.
const agentCalls=createAgentCalls({store,workOwner,log,rules:{...CALL_RULES,...JSON.parse(readFixtureEnv('DALAN_TEST_AGENT_CALL_RULES')||'{}')},starts:()=>threadMessages.startsNow(),stopping:()=>sealing()||updateWindowOpen(),
  thread:redeliveryLimits.agentMessagesNobody?null:redeliveryLimits.workerNotesThreadId??undefined,
  threadClosed:threadId=>threadMessages.noteShut(threadId),perWorker:redeliveryLimits.agentMessagesDaily?.value,
  onChoice:thread=>{ ownerNotices.chooseNotesThread(thread); if(thread!==null&&!ownerT3) void import('./t3.mjs').then(module=>{ ownerT3=module; }); },
  openClosed:asked=>import('./agent-doors.mjs').then(doors=>doors.openClosed(asked),()=>({accepted:false,reason:'not_supported'}))});
store.agentCalls=agentCalls;
ownerNotices.chooseNotesThread(agentCalls.chosenThread());
// What nobody has read for a day goes back to its sender once, and then to the person's thread.
const unreadReturn=createUnreadReturn({store,workOwner,may:threadMessages.may,reaches:threadMessages.reaches,log,
  route:{...ownerNotices.unreadRoute,ready:()=>!sealing()&&!updateWindowOpen()&&ownerNotices.unreadRoute.ready()}});
store.unreadReturn=unreadReturn;
const w2Wake=createW2Wake({store,threadTold:threadMessages.owns,
  inspectSession:async sessionId=>inspectClaudeSession({dataDir,sessionId}),
  checkHarnessAccount:args=>guardStockHarnessLaunch({dataDir,...args}),
  runnerFile:fileURLToPath(new URL('./w2-wake-runner.mjs',import.meta.url)),resumeCli:resumeRunner,
  stateDir:path.join(dataDir,'w2-installation'),resumeConfigs:()=>recordedClaudeConfigs(readRecords(dataDir)),
  // The worker release id the server hands to workers (metadata.release_id), read when a check runs: workerRelease is built further down.
  servingReleaseId:()=>workerRelease.metadata.release_id});
const destinations=createDestinations({store,ackLedger,notify:notifyAttachedWaiter,log,crashAt,alertOwner:(...args)=>ownerNotices.alert(...args),exit:code=>process.exit(code),
  resumeBridgeHome:dataDir,
  resumeCommands:{claude:[process.execPath,resumeRunner,'resume-run','claude','{session_id}','{effect_id}','{prompt}']},
  runResume:args=>w2Wake.deliver(args),runnerClaims:true,
  // A T3 result or question starts a turn in the requester's thread, so it takes the same W2 gate (v3:61, 64).
  w2Wake,
  inspectResumeSession:async({harness,sessionId,bridgeHome})=>harness==='claude'?{harness,sessionId,bridgeHome,...inspectClaudeSession({dataDir,sessionId})}:null,
  wakeGate:createWakeGate({wakeOn:w2Wake.isOn,parts:w2Wake.parts})});
w2Wake.reconcile().then(n=>{ if(n) log({kind:'w2_wake_reconciled',accepted_without_receipt:n}); },
  error=>log({kind:'w2_wake_reconcile_failed',reason:error.message}));
// A woken turn that never reads its result: the effect records resume_no_fetch and wakes stop until `dalan wake on`.
setInterval(()=>{ try { const n=store.inTransaction(()=>sweepResumeFetch(store.db,{now:store.nowMs()})); if(n) log({kind:'w2_resume_no_fetch',effects:n}); }
  catch(error) { log({kind:'w2_resume_fetch_sweep_failed',reason:error.message}); } },60000).unref();
// Each worker notification has one durable delivery owner. Extra HTTP waits
// observe the same terminal row without competing to settle that delivery.
const terminalWaiters=new Map();
// A finished job's reply is built first, then marked fetched and consumed: a failed read leaves it for the next wait (#416).
// A finished job is a result for its requester only once its same-leg owner check settled (v3 Amendment 3 item 4).
const resultReady=(row,requestId)=>['cancelled','finished'].includes(requesterStatus(row?.status,requestId));
// The check settled: send the now-terminal result to the pushed route and to a waiter that attached during the check.
function deliverSettledResult(requestId) {
  if(store.verificationSettling(requestId)) return;
  if(store.isProtocolJob(requestId)) store.transaction(()=>materializeProtocolWaiters(store,requestId));
  runDrain();
  if(notifyAttachedWaiter(requestId)) return;
  const waiter=waiters.get(requestId);
  if(!waiter) return;
  waiters.delete(requestId);
  clearTimeout(waiter.timer);
  try { terminalWaitReply(waiter.res,requestId,waiter.consume); }
  catch { json(waiter.res,200,{status:'timeout',report_summary:null,blocker_text:null,artifact_ids:[],request_id:requestId,...store.continuingAttribution(requestId)}); }
}
function terminalWaitReply(res,requestId,consume) {
  if(store.requesterRelationshipEnded(requestId))return json(res,400,publicOwnerDenial());
  if(!ownerWaitResponses.check(res,requestId)) return;
  const summary=waitSummary(requestId);
  if(!['finished','cancelled'].includes(summary.status)) return json(res,200,summary);
  res.once('finish',()=>{
    if(!ownerWaitResponses.current(res,requestId)) return;
    try {
      store.recordFetched(requestId);
      if(consume)store.recordConsumed(requestId,'wait',res.dalanReaders??[]);
    } catch { log({kind:'wait_read_mark_failed',request_id:requestId}); }
  });
  return json(res,200,summary);
}
function waitDeadlineReply(res,requestId,blocker=null) {
  return json(res,200,{status:blocker?'blocker':'timeout',report_summary:null,blocker_text:blocker?.message??null,artifact_ids:[],
    ...(blocker?{queue_blocker:blocker}:{}),request_id:requestId,...requesterReadyLook(store.get(requestId)),...(store.get(requestId)?.continuation_reason?.state==='continued'?{dalan_notice:'The job goes on in a later turn.'}:{}),...store.ownerQuestionFields(requestId),...store.continuingAttribution(requestId),...verificationFields(requestId)});
}
function attachTerminalWaiter(req,res,requestId,timeoutMs,consume) {
  const count=terminalWaiters.get(requestId)??0;
  if(count>=7)return json(res,429,{error:'too many waits for this job'});
  terminalWaiters.set(requestId,count+1);
  const deadline=performance.now()+timeoutMs;
  let timer,closed=false;
  const detach=()=>{
    if(closed)return;
    closed=true;clearTimeout(timer);
    const left=(terminalWaiters.get(requestId)??1)-1;
    if(left)terminalWaiters.set(requestId,left);else terminalWaiters.delete(requestId);
    req.off('aborted',detach);res.off('close',detach);
  };
  const poll=()=>{
    if(closed)return;
    if(store.requesterRelationshipEnded(requestId)){detach();return json(res,400,publicOwnerDenial());}
    if(sealing()){detach();return json(res,503,quiesceProblem());}
    if(!ownerWaitResponses.check(res,requestId)){detach();return;}
    let row=null;
    try { row=store.get(requestId); } catch { /* retry until our own deadline */ }
    if(resultReady(row,requestId)) {
      detach();
      try {
        return terminalWaitReply(res,requestId,consume);
      } catch { /* the finished row may no longer be readable */ }
      return json(res,200,{status:'timeout',report_summary:null,blocker_text:null,artifact_ids:[],request_id:requestId,...store.continuingAttribution(requestId)});
    }
    const left=deadline-performance.now();
    // Whoever waited first has left: take that place, which hears of a question at once.
    if(left>0&&!waiters.has(requestId)&&row) { detach(); attachWaiter(req,res,requestId,left,consume).catch(()=>{ if(!res.headersSent&&!res.destroyed) waitDeadlineReply(res,requestId); }); return; }
    if(left<=0) {
      detach();
      let blocker=null;
      try {
        if(row?.status==='queued'&&row.work_order_id&&!row.target_worker)
          blocker=ownerPolicyQueueBlocker(requestId,req.headers['x-owner-capability']);
        const workerBreak=!blocker&&activeBreakWait(row,{includeQuestions:true});
        if(workerBreak)return json(res,200,workerBreak);
      } catch { /* a failed lookup still completes this wait */ }
      return waitDeadlineReply(res,requestId,blocker);
    }
    timer=setTimeout(poll,Math.min(200,left));timer.unref?.();
  };
  req.once('aborted',detach);res.once('close',detach);
  if(req.aborted||res.destroyed)detach();else poll();
}

// A held follow-up has no assignment to wait on: poll until it is released (then wait on the job), cancelled, or the time is up.
async function waitHeld(req,res,requestId,timeoutMs,consume) {
  const end=Date.now()+timeoutMs;
  for(;;) {
    if(!ownerWaitResponses.check(res,requestId)) return;
    const view=heldOwnerView(store.db,requestId);
    if(!view) return attachWaiter(req,res,requestId,Math.max(1000,end-Date.now()),consume);
    if(view.status==='cancelled') return json(res,200,{status:'cancelled',request_id:requestId,report_summary:null,blocker_text:null,artifact_ids:[],after:view.after,cancelled_reason:view.cancelled_reason});
    if(Date.now()>=end||sealing()) return json(res,200,{status:'timeout',request_id:requestId,report_summary:null,blocker_text:null,artifact_ids:[],held:true,after:view.after});
    await new Promise(resolve=>setTimeout(resolve,Math.min(250,Math.max(1,end-Date.now()))));
    if(req.aborted||res.destroyed) return;
  }
}
async function attachWaiter(req,res,requestId,timeoutMs,consume=true) {
  const immediate=store.get(requestId);
  if(resultReady(immediate,requestId)) return terminalWaitReply(res,requestId,consume);
  if(waiters.has(requestId))return attachTerminalWaiter(req,res,requestId,timeoutMs,consume);
  const queueBlocker=queuedRepositoryBlocker(immediate,req.headers['x-owner-capability']);
  if(queueBlocker) return json(res,200,{status:'blocker',report_summary:null,blocker_text:queueBlocker.message,artifact_ids:[],queue_blocker:queueBlocker,request_id:requestId,...store.continuingAttribution(requestId)});
  // `none` has no fallback delivery channel, so a newly attached waiter must
  // also observe attention recorded before it attached.
  const destination=await destinations.for(immediate.delivery_mode);
  if(req.aborted||res.destroyed)return;
  if(store.requesterRelationshipEnded(requestId))return json(res,400,publicOwnerDenial());
  if(!ownerWaitResponses.check(res,requestId))return;
  const current=store.get(requestId);
  if(resultReady(current,requestId)) {
    return terminalWaitReply(res,requestId,consume);
  }
  if(waiters.has(requestId))return attachTerminalWaiter(req,res,requestId,timeoutMs,consume);
  const waiter={res,timer:null,consume,cursor:immediate.delivery_mode==='none'||destination.quietReason(immediate)?0:store.deliveryCursor(requestId)};
  const detach=()=>{
    if(waiters.get(requestId)!==waiter) return;
    waiters.delete(requestId);
    clearTimeout(waiter.timer);
  };
  req.once('aborted',detach);
  res.once('close',detach);
  waiter.timer=setTimeout(()=>{
    if(waiters.get(requestId)!==waiter) return;
    waiters.delete(requestId);
    if(sealing())return json(res,503,quiesceProblem());
    if(store.requesterRelationshipEnded(requestId))return json(res,400,publicOwnerDenial());
    if(!ownerWaitResponses.check(res,requestId))return;
    let blocker=null;
    try {
      const row=store.get(requestId);
      if(resultReady(row,requestId)) {
        return terminalWaitReply(res,requestId,consume);
      }
      blocker=queuedRepositoryBlocker(row,req.headers['x-owner-capability']);
      const workerBreak=!blocker&&activeBreakWait(row,{includeQuestions:true});
      if(workerBreak) return json(res,200,workerBreak);
    } catch { /* the request may have expired while waiting */ }
    waitDeadlineReply(res,requestId,blocker);
  },timeoutMs);
  waiter.timer.unref();
  waiters.set(requestId,waiter);
  notifyAttachedWaiter(requestId);
}
// Stored only for this process and only for the currently verified grant.
const lastOwnerOffer=new Map();
const emptyLooks=createEmptyLookTracker({knownWorker:worker=>workers.workers.has(worker),now:()=>store.nowMs()});
const readyLookWatch=createReadyLookWatch({knownWorker:worker=>workers.workers.has(worker),now:()=>store.nowMs()});
function requesterReadyLook(row){
  if(!row||row.status!=='queued'||row.waiting_for_question||store.paused()||quiescing())return {};
  const observed=readyLookWatch.forJob(row.target_worker,row.request_id);
  return observed?{worker_unclaimed_ready_look:{...observed,message:formatReadyLook(observed,{job:true})}}:{};
}

const offerKey=({worker,connection_id})=>JSON.stringify([worker,connection_id]);
const ownerBoundOffer=principal=>Boolean(as&&ownerBoundPullWorker(principal,releaseTargets()));
// Measure the same admission intersection we advertise, never learned/hosted
// advice. A verified subscription is required for this historical metric.
const workerStarvation=createWorkerStarvation(store,demand=>inspectWorkerStarvation(store,demand,{
  laneCapacity:redeliveryLimits.laneCapacity,claimCapacity,quiescing,
}));
function recordStarvation(step) {
  try {step();} catch {workerStarvation.reset(); log({kind:'worker_starvation_observation_unavailable'});}
}
function ownerOfferStatus(){
  if(!as||!batchClaimProfile)return {};
  return Object.fromEntries(releaseTargets().map(pin=>{
    // Owner view, no one claimant: these queue counts are gross across generations, so a job held
    // briefly for its prior generation counts here even though another generation cannot claim it yet.
    const {free_lanes,ready_queued:ready_queued_gross,available}=store.batchClaimRoom(pin.subject,pin.worker,redeliveryLimits.laneCapacity,claimCapacity);
    const eligible_queued_gross=store.listPending(pin.worker,{batch:true,signalCount:true,includeDeferred:true});
    return [pin.worker,{free_lanes,claimable_lanes:available,ready_queued_gross,eligible_queued_gross,last_observed_hint:lastOwnerOffer.get(offerKey(pin))??null,last_empty_look:emptyLooks.snapshot(pin.worker)}];
  }));
}
function logPendingReply(reply,{worker,subject},callId,batch={}) {
  log({kind:'list_pending_result',call_id:callId,worker,subject,free_lanes:reply.free_lanes,claims_accepted:reply.claims_accepted,
    total:reply.assignments.length,request_ids:reply.assignments.slice(0,20).map(item=>item.request_id),...batch});
}

// Put the next acquisition before job detail, including after progress and finish.
// Derive it after the call (and any finish handoff) so it describes remaining capacity.
function batchRoom(principal,freeSlots,handoffSlots) {
  const {worker,subject}=principal;
  const {free_lanes,ready,ready_queued,available,gap_wait_ms,unstarted_claim_limited}=store.batchClaimRoom(subject,worker,redeliveryLimits.laneCapacity,claimCapacity,hintGeneration(principal));
  const offer=describePullOffer({declared:freeSlots,advised:available,free:free_lanes,available,ready:ready.length,handoffSlots});
  // W1-03 (Amendment 6): one poll reserves at most the route's width, so the advice never asks for more than a batch grants.
  const route=store.routeReservation(worker,subject,principal.builtin?(principal.connection_id??''):null);
  const next=Math.min(offer.next,route.width), evidence=route.source==='disabled'?offer.evidence:{...offer.evidence,route_width:store.routeReservationView(route)};
  return {free_lanes,ready,ready_queued,available,desired:evidence.effective_worker_slots,next,evidence,gap_wait_ms,unstarted_claim_limited};
}
function compactPickupEntry(row) {
  if(row.kind==='message') {
    const {title,...rest}=row;
    return rest;
  }
  if(row.kind!=='assignment') return row;
  const {repos,scope_paths,scope_paths_total,output_paths,output_paths_total,...rest}=row;
  return typeof rest.title==='string'?{...rest,title:rest.title.slice(0,96)}:rest;
}
// Said once more at the moment it matters: the patch is there and the push comes next.
function withPullRequestReminder(reply,requestId,claimId,worker) {
  const own=store.ownPullRequest(worker,store.get(requestId)?.assignment,claimId);
  return own?{...reply,pull_request:shortPullRequest(own),next:ownPullRequestReminder(own)}:reply;
}
// A grant stays under 600 bytes, so the base commit, the approval and the size of the brief are only in get.
const shortPullRequest=({opened_by,branch,target})=>({opened_by,branch,target});
const BRIEF_SIZE_GUIDANCE='If the brief you see is shorter than brief_bytes, ask before you start.';
function compactClaimGrant(grant) {
  if(!grant.claim_id||grant.error) return grant;
  const fields=['request_id','claim_id','epoch','lease_ms','lease_expires_at','heartbeat_interval_ms','run_deadline_at','run_cap_deadline_at',
    'queued_after_claim','free_lanes','duplicate','resumed','previous_epoch','idle_seconds','status','terminal','parked_answer'];
  return {...Object.fromEntries(fields.filter(field=>Object.hasOwn(grant,field)).map(field=>[field,grant[field]])),
    ...(grant.assignment?{assignment:{request_id:grant.request_id}}:{}),
    ...(grant.recovery?.handback_note?{recovery:{handback_note:grant.recovery.handback_note}}:{}),
    ...(grant.assignment?.pull_request?.opened_by?{pull_request:shortPullRequest(grant.assignment.pull_request)}:{}),
    guidance:'Read the assignment, its scope and notes with get using both IDs.'};
}
function batchCapacityReply(name,reply,principal,callId,onOffer,freeSlots) {
  if(!['list_pending','claim','progress','finish'].includes(name)) return reply;
  const recordListing=name==='list_pending'&&!!callId;
  if(!batchClaimProfile) {
    if(recordListing) logPendingReply(reply,principal,callId);
    return reply;
  }
  if(name==='list_pending'&&Array.isArray(reply.assignments)) {
    const assignments=reply.assignments.map(compactPickupEntry);
    reply={...reply,assignments,...(assignments.some(row=>row.kind==='message')?{
      inbox_action:'Use get with a message request_id to read its contents.',
    }:{})};
  }
  if((name==='claim'&&(reply.claim_id||reply.claims?.some(claim=>claim.claim_id)))||
      (name==='finish'&&(reply.next_job?.claim_id||reply.handoff_claims?.length)))
    workerStarvation.forget(principal.worker);
  if(name==='claim')
    reply=Array.isArray(reply.claims)?{...reply,claims:reply.claims.map(compactClaimGrant)}:compactClaimGrant(reply);
  const {worker,subject}=principal;
  const {next_action:previousAction,free_lanes:previousFree,next_queued:previousQueue,handoff_claims,...rest}=reply;
  const handoffs=handoff_claims??(reply.next_job?.claim_id?[{
    request_id:reply.next_job.request_id,claim_id:reply.next_job.claim_id,lease_expires_at:reply.next_job.lease_expires_at,...runCapFields(reply.next_job),
  }]:[]);
  if(handoffs.some(claim=>claim.claim_id&&!claim.duplicate))readyLookWatch.claimed(worker);
  const reserved=handoffs.length+(name==='list_pending'?(reply.handoff_replays?.length??0):0);
  const {free_lanes,ready,ready_queued,available,desired,next,evidence,gap_wait_ms,unstarted_claim_limited}=batchRoom(principal,freeSlots,reserved);
  const demand_source=freeSlots===undefined?'hosted_advice':'worker_declared';
  const [reason,next_action]=quiescing()?['quiescing',restartQuiesceText]:
    store.paused()?['paused','Claims are paused; call list_pending again later.']:
    next>0?['ready',`claim with next=${next} now`]:
    gap_wait_ms>0&&ready.length>0?['claim_gap',`Continue held work. Retry claiming in ${Math.ceil(gap_wait_ms/1000)} seconds.`]:
    unstarted_claim_limited&&ready.length>0?['unstarted_claim_limit',store.unstartedClaimAdvice(principal.subject,principal.worker).replace(/^y/,'Y')+'.']:
    available===0?['lanes_full','Continue held work and finish one before claiming more.']:
    ready.length>0&&desired===0?['no_worker_slots',freeSlots===0
      ?'You declared zero free slots. Continue held work and poll again when you can start another job.'
      :reserved&&freeSlots!==undefined?'The handed jobs use your declared slots.':
      'The worker capacity advice currently has no free slots. If you actually have room, call list_pending with free_slots.']:
    ['no_ready_work','No ready queued work; call list_pending again later.'];
  const recommended_claims=reason==='ready'?next:0;
  const action=handoffs.length
    ? `Start all jobs already granted in handoff_claims with their matching claim IDs. After starting them, follow this advice for additional slots: ${next_action}`
    : next_action;
  const acquisition_id=callId?`offer_${callId}`:null;
  const claim_command=recommended_claims>0?{tool:'claim',
    arguments:{next:recommended_claims,...(acquisition_id&&worker?{claimant:worker,acquisition_id}:{})},
    guidance:'Use this batch call. Replay the same arguments on an uncertain reply. Use a fresh acquisition_id for a new batch.'}:null;
  const instruction=recommended_claims>0
    ? (handoffs.length?'Start the jobs in handoff_claims, then batch-claim ':'Batch-claim ')+recommended_claims+' now using claim_command.'
    : action;
  const guidance=[`Free slots: ${free_lanes}. Eligible ready jobs: ${ready_queued}.`,instruction,rest.guidance].filter(Boolean).join(' ');
  const response={next_action:action,...(handoffs.length?{handoff_claims:handoffs}:{}),free_lanes,ready_queued,claimable_lanes:available,recommended_claims,dispatch_reason:reason,demand_source,...(claim_command?{claim_command}:{}),...rest,guidance,...(name==='list_pending'?{claim_offer:evidence}:{})};
  // Observe only facts already computed for the reply. Never alter it.
  if(principal.scopes?.has('dalan.work') && workers.workers.has(worker)) {
    try {
      const granted=handoffs.length>0||(name==='claim'&&(reply.claim_id||reply.claims?.some(claim=>claim.claim_id)));
      if(granted) emptyLooks.granted(worker);
      else if(recordListing&&!reserved&&recommended_claims===0)
        emptyLooks.refused(worker,{reason,free_lanes,ready_queued});
      else if(name==='claim'&&!reserved) {
        const notGranted=[...(Array.isArray(reply.claims)?reply.claims:[]),...(Array.isArray(reply.acquisition_receipt?.slots)?reply.acquisition_receipt.slots:[])].find(slot=>slot.status==='not_granted');
        if(notGranted) emptyLooks.refused(worker,{reason:notGranted.reason,free_lanes,ready_queued});
      }
    } catch { /* observation cannot override dispatch */ }
  }
  if(recordListing) {
    const readyIds=ready.slice(0,recommended_claims).map(item=>item.request_id);
    // An agent that holds a job and does not say how many places are free may simply be busy.
    if(principal.scopes?.has('dalan.work') && workers.workers.has(worker) && !reserved && (freeSlots!==undefined||!store.liveWorkerClaims(worker))) {
      try {readyLookWatch.observe({worker,callId,accepted:response.claims_accepted===true,
        recommended:recommended_claims,readyCount:ready_queued,readyIds:ready.map(item=>item.request_id).filter(id=>response.assignments?.some(item=>item.kind==='assignment'&&item.request_id===id&&!item.blocked))});} catch { /* never alter dispatch */ }
    }
    recordStarvation(()=>workerStarvation.observe(principal,freeSlots===undefined?undefined:Math.max(0,freeSlots-reserved)));
    logPendingReply(response,principal,callId,{ready_queued,claimable_lanes:available,dispatch_reason:reason,recommended_claims,demand_source,ready_head_ids:readyIds});
    if(ownerBoundOffer(principal)) {
      // Discard a previous connection's receipt rather than crediting its successor.
      for(const key of lastOwnerOffer.keys())if(JSON.parse(key)[0]===worker&&key!==offerKey(principal))lastOwnerOffer.delete(key);
      lastOwnerOffer.set(offerKey(principal),{recommended_claims,dispatch_reason:reason,demand_source,observed_at:new Date().toISOString()});
    }
    if(readyIds.length) onOffer?.({worker,subject,callId,readyIds});
  }
  return response;
}
// Result guidance only; tool descriptions stay fixed.
const batchGuidance='Follow next_action for any additional acquisition; use a fresh acquisition_id for each new batch.';
// M-513: claim only the job you start now; a held claim with no progress yet refuses the next claim (unstarted_claim_limit).
const startFirstGuidance='Before you claim another job, post progress on this one, finish it or release it.';
const listGuidance=batchClaimProfile?batchGuidance:`Claim one listed assignment you will start now. ${startFirstGuidance} Never exceed free_lanes.`;
const claimMoreGuidance=batchClaimProfile?batchGuidance:`Start this job now. ${startFirstGuidance}`;
function plainClaimGuidance(free, waiting) {
  if(free===0) return 'All your lanes are busy. Finish a job before you claim another.';
  if(waiting>0) return `${free} of your lanes are free and ${waiting} jobs are waiting. Start this job now. ${startFirstGuidance}`;
  return claimMoreGuidance;
}
// The hint counts claims touched in the last three minutes, not every lane occupied by a live lease.
const hintWindow='claims touched in the last 3 minutes';
const hintExplanation=n=>`The worker hint targets ${n} ${hintWindow}; older held jobs still occupy lanes. Send progress at least every 2 minutes.`;
const hintGuidance=n=>batchClaimProfile?`${batchGuidance} ${hintExplanation(n)}`:`Hold at most ${n} ${hintWindow}; claim only from the current list. ${hintExplanation(n)} free_lanes is the bridge's limit, not your target.`;
const hintMoreGuidance=n=>batchClaimProfile?`${batchGuidance} ${hintExplanation(n)}`:`If you hold fewer than ${n} ${hintWindow} and work is queued, claim more now; at ${n}, finish one first. ${hintExplanation(n)}`;
// A finishing lane takes the next queued item itself; an error on any claim means the list changed, so list again.
const finishNextGuidance=next=>batchClaimProfile?batchGuidance:`Claim ${next[0].request_id} yourself and start it before you end this run. After any claim error such as assignment_expired, call list_pending and claim from that list.`;
// A qualified finish_handoff may get one job inside the finish reply, or wait a bounded time for work.
// The claim is the worker's own `claim` call, run by the bridge: same policy, preflight, scope, pause, capacity and
// connection checks, one claim per job. The claim carries acquisition_id handoff-<finished claim_id>, so a repeated
// finish gets the same job back, and a second finish by the same claimant name, which would otherwise count as an
// exact retry of the first claim, is refused that job and takes the next one.
// A grant must record a start by the shorter of the configured idle window and HANDOFF_START_MS.
const HANDOFF_POLL_MS=500,HANDOFF_MAX_ATTEMPTS=5;
const nap=(ms,signal)=>new Promise(resolve=>{
  const done=()=>{clearTimeout(timer);signal?.removeEventListener('abort',done);resolve();};
  const timer=setTimeout(done,ms);
  signal?.addEventListener('abort',done,{once:true});
});
// A request can wait: for its body, which arrives as slowly as its sender likes, for work, or for a program that it started.
// Its sign-in can end meanwhile (`dalan connect revoke`, a new sign-in of the same worker, or the app of a lender). Once
// seen, an end holds for the rest of the request.
const signInEnded=principal=>principal.ended||=principal.builtin===true&&!as.stillStands(principal);
// One handoff per finished claim at a time: a retried finish that arrives while the first is still waiting or
// claiming queues behind it, then finds the first one's grant instead of taking a second job.
const handoffsInFlight=new Map();
// R-33: when a finish's handoff waited for work and found none, the worker's next list_pending on that connection does not
// wait again. R-33c: only for a worker with pending_wait, and the mark lapses after HANDOFF_SKIP_WINDOW_MS.
const HANDOFF_SKIP_WINDOW_MS=60000, handoffSkips=handoffSkipMarks({windowMs:HANDOFF_SKIP_WINDOW_MS,now:()=>performance.now()});
const pendingWaitKey=principal=>JSON.stringify([principal.worker,principal.subject,principal.builtin?(principal.connection_id??''):null]);
async function handOffNextJob(args) {
  const key=`${args.principal.worker}\0${args.principal.subject}\0${args.claimId}`;
  while(handoffsInFlight.has(key)) await handoffsInFlight.get(key);
  const run=runHandoff(args).then(result=>{
    // Only a handoff that held the finish for a wait and found nothing counts as having waited.
    if(result?.empty&&args.waitMs>0&&workers.workers.get(args.principal.worker)?.pendingWait)
      handoffSkips.note(pendingWaitKey(args.principal));
    return result;
  }).finally(()=>handoffsInFlight.delete(key));
  handoffsInFlight.set(key,run);
  return run;
}

// R-33 list_pending wait. Returns null when the caller sent no wait_ms, else the milliseconds waited (0 when not allowed or not
// needed). It holds no claim, lane or slot and writes no ledger row: it only sleeps in abort-aware slices and re-checks for work,
// pause and quiesce. One waiter per (worker, subject, connection); a second concurrent call answers at once.
// R-33b: the per-slice re-check reads one readiness result per worker, shared by all its waiters and rescanned only after a
// store change or PENDING_WAIT_RESCAN_MS. A worker holds at most PENDING_WAITERS_PER_WORKER waits; more answer waited_ms 0.
const pendingWaitsInFlight=new Map();
const PENDING_WAIT_RESCAN_MS=5000, PENDING_WAITERS_PER_WORKER=4;
const pendingGate=pendingWaitGate({scan:worker=>store.signalPendingCount(worker)>0,stamp:()=>store.changeStamp(),
  rescanMs:PENDING_WAIT_RESCAN_MS,maxWaiters:PENDING_WAITERS_PER_WORKER,now:()=>performance.now()});
const tellOwnerGuidance="To leave a message for your owner's agent, call notify_owner; you need no job for it.";
const notifyAdvertised=availableWorkerTools.some(tool=>tool.name==='notify_owner');
const emptyWaitGuidance='Nothing arrived during the wait: end your turn now. On a later turn, poll again after a short random pause, and keep the waiting in one turn within a small budget, such as two waits.';
async function waitForPending(principal,a,signal) {
  if(!Number.isInteger(a.wait_ms)||a.wait_ms<=0) return null;
  const {worker}=principal, setting=workers.workers.get(worker)?.pendingWait, key=pendingWaitKey(principal);
  if(!batchClaimProfile||!setting||!principal.scopes.has('dalan.work')||!(Number.isInteger(a.free_slots)&&a.free_slots>0)||
      pendingWaitsInFlight.has(key)) return 0;
  // A pause ends by itself, so a call that arrives during one waits like a call on an empty queue: work goes out when it ends.
  const stop=()=>signal?.aborted||quiescing();
  const ready=(fresh=false)=>!store.paused()&&(pendingGate.ready(worker,fresh)||store.pendingResumeOffers(worker,pollGeneration(principal)).some(row=>!row.blocked));
  if(stop()||!pendingGate.enter(worker)) return 0;
  // The first check is a fresh scan: work queued before the call is answered at once, as before.
  let queued;
  try { queued=ready(true); } catch(error) { pendingGate.leave(worker); throw error; }
  if(queued) { pendingGate.leave(worker); return 0; }
  // The call would wait now: right after a finish that already waited, it answers at once and uses up the mark.
  if(handoffSkips.take(key)) { pendingGate.leave(worker); return 0; }
  const cap=Math.min(a.wait_ms,setting.maxWaitMs), started=performance.now();
  const run=(async()=>{
    for(let left=cap;left>0;left=started+cap-performance.now()) {
      await nap(Math.min(HANDOFF_POLL_MS,left),signal);
      if(stop()||ready()) break;
    }
    return Math.ceil(performance.now()-started);
  })().finally(()=>{ pendingWaitsInFlight.delete(key); pendingGate.leave(worker); });
  pendingWaitsInFlight.set(key,run);
  return run;
}

const pollHandoffsInFlight=new Map();

const handoffReplay=(row,store)=>({request_id:row.request_id,claim_id:row.claim_id,epoch:row.epoch,lease_expires_at:store.leaseExpiresAt(row),...runCapFields(row),replay:true});
async function handOffOnPollLegacy(principal,connectionId,freeSlots,signal) {
  const {worker,subject}=principal;
  const setting=workers.workers.get(worker)?.finishHandoff;
  if(!batchClaimProfile||!setting?.onPoll||!principal.scopes.has('dalan.work')||
      (!principal.local&&(!principal.builtin||!connectionId||!store.connectionIsLive(connectionId)))||
      signal?.aborted||quiescing()||store.paused()) return null;
  const key=JSON.stringify([worker,subject,connectionId]);
  if(pollHandoffsInFlight.has(key)) {
    const offer=await pollHandoffsInFlight.get(key);
    return offer?.grant?{replay:{...offer.grant,replay:true}}:offer;
  }
  const offer=async()=>{
    // W1: while a failure exchange waits for ready_at, the pull gets no grant. Inside the window the grant is the exchange's.
    const exchange=store.w1Exchanges.openFor(worker,subject,connectionId);
    if(store.w1Exchanges.beforeReady(exchange)) return null;
    if(exchange&&!store.w1Exchanges.mayGrant(exchange)) store.w1Exchanges.dispose(exchange.finish_key,'expired');
    const pending=store.db.prepare(`SELECT c.* FROM assignments a CROSS JOIN claims c USING(request_id)
      JOIN pending_handoff_starts p ON p.request_id=c.request_id AND p.claim_id=c.claim_id AND p.epoch=c.epoch
      WHERE c.worker=? AND c.subject=? AND c.connection_id IS ? AND c.state='active'
        AND a.status='claimed' AND a.cancelled_at IS NULL
      ORDER BY +c.claimed_at,c.rowid`).all(worker,subject,connectionId).find(c=>!store.leaseExpired(c));
    if(pending) return {replay:handoffReplay(pending,store)};
    const pickup=batchRoom(principal,freeSlots);
    if(pickup.next<=0||phaseTrace.handoffBackingOff(worker)) { if(exchange) store.w1Exchanges.dispose(exchange.finish_key,'held'); return null; }
    // M-168 (R-095): the exchange is bound to the finished job's domain here as in runHandoff; only that domain's work is offered under it.
    const inDomain=row=>{ if(!exchange?.profile) return true;
      const a=store.db.prepare('SELECT target_worker,execution,required_capabilities FROM assignments WHERE request_id=?').get(row.request_id);
      return !!a&&store.w1DomainOf(a).key===exchange.profile; };
    const next=pickup.ready.find(row=>!store.handoffLapsed(row.request_id,worker)&&inDomain(row)&&successorGate.offered(worker,requesterRouteOf(row.request_id)));
    if(!next) { if(exchange) store.w1Exchanges.dispose(exchange.finish_key,'no_matching_work'); return null; }
    try {
      const runCap=store.pollHandoffRunCap(worker,subject);
      const grant=await tool('claim',{request_id:next.request_id,claimant:worker,
        acquisition_id:`${HANDOFF_ACQUISITION_PREFIX}poll-${randomUUID()}`,lease_ms:store.handoffWorkingLeaseMs(worker)},
        principal,undefined,signal,null,null,Math.min(HANDOFF_START_MS,setting.idleLeaseMs??Infinity),runCap);
      if(exchange&&store.w1Exchanges.mayGrant(exchange)) store.w1Exchanges.dispose(exchange.finish_key,grant?.claim_id?'granted':'no_matching_work',grant?.claim_id?grant.request_id:null);
      return grant?.claim_id?{grant:{request_id:grant.request_id,claim_id:grant.claim_id,lease_expires_at:grant.lease_expires_at,...runCapFields(grant)}}:null;
    } catch(error) {
      log({kind:'poll_handoff_error',worker,reason:redactNote(String(error?.message??error))});
      return null;
    }
  };
  const run=offer().finally(()=>pollHandoffsInFlight.delete(key));
  pollHandoffsInFlight.set(key,run);
  return run;
}

function handOffOnPoll(principal,connectionId,signal) {
  const {worker,subject}=principal,session=currentTransportSession();
  const setting=workers.workers.get(worker)?.finishHandoff;
  if(!batchClaimProfile||!setting?.onPoll||!principal.scopes.has('dalan.work')||!session||
      !principal.builtin||!connectionId||!store.connectionIsLive(connectionId)||
      signal?.aborted||quiescing()||store.paused()) return null;
  // list_pending identifies a transport, not the exact acquisition run of a finish.
  // It may replay an already-active grant on this transport, but cannot use a released seat.
  // A delayed failure exchange is collected only by retrying that exact finish (see finishReply), never by poll.
  const pending=store.db.prepare(`SELECT c.* FROM assignments a CROSS JOIN claims c USING(request_id)
      JOIN pending_handoff_starts p ON p.request_id=c.request_id AND p.claim_id=c.claim_id AND p.epoch=c.epoch
      WHERE c.worker=? AND c.subject=? AND c.connection_id IS ? AND c.transport_session_id IS ? AND c.state='active'
        AND a.status='claimed' AND a.cancelled_at IS NULL
      ORDER BY +c.claimed_at,c.rowid`).all(worker,subject,connectionId,session)
    .find(c=>!store.leaseExpired(c)&&store.exactExchangeRun(c,session,connectionId).ok);
  return pending?{replay:handoffReplay(pending,store)}:null;
}

// Returns {jobs}, {empty,waited_ms} or {} (no handoff: the caller keeps the old hint). Never throws: the finish is stored.
// A finish hands over up to maxJobs claimed jobs, never more than the free lanes: the first claim is keyed handoff-<claim_id>,
// the others handoff-<claim_id>-n<n>, so a repeated finish gets the same jobs back and takes no more.
// A qualified exchange consumes at most one fresh seat. Extra historical slots are read only for exact old replays.
async function runHandoff({principal,requestId,claimId,waitMs,maxJobs=1,maxNewJobs=maxJobs,widthTicket=null,idleLeaseMs,onlyWhenEmpty=false,recoverOnly=false,signal,exchange=null,verifiedExchange=false}) {
  const jobs=[]; // claimed so far: an error after a claim must still report it, or the job idles until its lease ends
  try {
    const {worker,subject}=principal;
    const held=store.db.prepare('SELECT * FROM claims WHERE request_id=? AND claim_id=?').get(requestId,claimId);
    if(!held) return {};
    const base=`${HANDOFF_ACQUISITION_PREFIX}${claimId}`,lease_ms=store.handoffWorkingLeaseMs(worker);
    const startMs=Math.min(HANDOFF_START_MS,idleLeaseMs??Infinity), runCap=store.workerRunCap(held);
    const connectionId=principal.builtin?(principal.connection_id??''):null;
    const replay=row=>row.state==='active'&&row.status==='claimed'&&row.cancelled_at===null&&
      row.connection_id===connectionId&&store.mayAct(worker,row.request_id)&&!store.leaseExpired(row)&&
      (!verifiedExchange||!signal?.aborted&&store.exactExchangeRun(row,currentTransportSession(),connectionId).ok)?handoffReplay(row,store):null;
    const acquisitionFor=n=>n===0?base:`${base}-n${n}`;
    const claim=async(next,acquisition_id,slot)=>{
      try {
        const job=await tool('claim',{request_id:next,claimant:held.claimant,acquisition_id,lease_ms},principal,undefined,signal,null,null,startMs,runCap,verifiedExchange&&exchange?{key:exchange.finish_key,signal}:null,{ticket:widthTicket,slot});
        return job&&typeof job.error!=='string'&&job.claim_id?{...job,already_claimed:true}:null;
      } catch { return null; }
    };
    // A repeated finish gets back the jobs its first reply carried. A job that is gone (finished, expired) is not replaced:
    // this finish already had its handoff.
    const ids=Array.from({length:maxJobs},(_,n)=>acquisitionFor(n));
    const priors=store.db.prepare(`SELECT c.*,a.status,a.cancelled_at FROM claims c JOIN assignments a USING(request_id) WHERE c.worker=? AND c.subject=? AND c.acquisition_id IN (${ids.map(()=>'?').join(',')}) ORDER BY +c.claimed_at,c.rowid`).all(worker,subject,...ids);
    if(priors.length) return {replays:priors.map(replay).filter(Boolean)};
    if(recoverOnly||verifiedExchange&&!exchange) return {};
    if(maxNewJobs<=0) return {}; // M-086: route width 0 grants no fresh seat from a finish
    const started=Date.now(),tried=new Set();
    let sawQueued=false;
    // only_when_empty: work queued at the finish is the worker's to claim; no handoff, and the finish is not held.
    if(onlyWhenEmpty&&store.hasQueuedFor([worker])) return {};
    // Rows whose last handoff lapsed untouched are left for the worker's own list_pending: the same rows were handed ten times and never started.
    // M-168: under a finish exchange only the released seat's domain is offered.
    const pick=free=>{const rows=store.nextQueued(exchange?.profile?Math.max(free,50):free,null,worker,{applyHint:false,handoffExclusions:tried,generation:hintGeneration(principal)}).next_queued??[];
      if(!exchange?.profile) return rows;
      if(verifiedExchange)return rows.filter(row=>store.w1Exchanges.domainOf(row.request_id)===exchange.profile);
      return rows.filter(row=>{const a=store.db.prepare('SELECT target_worker,execution,required_capabilities FROM assignments WHERE request_id=?').get(row.request_id);
        return a&&store.w1DomainOf(a).key===exchange.profile;});};
    const freshRoom=()=>Math.min(store.laneState(subject,worker,redeliveryLimits.laneCapacity,claimCapacity,hintGeneration(principal)).free_lanes,
      store.ordinaryUnstartedClaimRoom(subject,worker)??Infinity);
    for(;;) {
      if(signal?.aborted||store.paused()||signInEnded(principal)||verifiedExchange&&!store.w1Exchanges.mayGrant(store.w1Exchanges.get(exchange.finish_key))||store.workerRunCapEnded(runCap)||(batchClaimProfile&&phaseTrace.handoffBackingOff(worker))) return jobs.length?{jobs}:{};
      const free_lanes=freshRoom();
      if(free_lanes<=0) return jobs.length?{jobs}:{};
      if(store.hasQueuedFor([worker])||store.idleClaims(worker).length>0) {
        sawQueued=true;
        // A lost race or an unclaimable head moves on to the next job; an unclaimable queue ends in the old hint.
        // After the first job the same loop refills the other freed lanes, up to maxJobs and the free lanes.
        for(let fresh=pick(free_lanes);fresh.length&&tried.size<HANDOFF_MAX_ATTEMPTS+maxNewJobs;) {
          // A claim that errored after it committed leaves a grant under this slot's key. Settle that grant first: take it
          // (an exact retry returns it) or stop. Never claim a different job against an unsettled slot.
          const slot=acquisitionFor(jobs.length),stuck=store.db.prepare('SELECT c.*,a.status,a.cancelled_at FROM claims c JOIN assignments a USING(request_id) WHERE c.worker=? AND c.subject=? AND c.acquisition_id=?').get(worker,subject,slot);
          if(stuck) {
            const prior=replay(stuck);
            return {jobs,...(prior?{replays:[prior]}:{})};
          }
          if(signal?.aborted||signInEnded(principal)||(batchClaimProfile&&phaseTrace.handoffBackingOff(worker))||!store.routeReservationAllows(widthTicket,jobs.length,worker,subject,connectionId)) return jobs.length?{jobs}:{};
          tried.add(fresh[0].request_id);
          const job=await claim(fresh[0].request_id,slot,jobs.length);
          if(job) { jobs.push(job); if(jobs.length>=maxNewJobs) return {jobs}; }
          const left=freshRoom();
          if(left<=0) return jobs.length?{jobs}:{};
          fresh=pick(left);
        }
        // Only rows that lapsed untouched are queued: hand nothing and do not hold the finish; the old hint lists them.
        if(jobs.length||tried.size||!pick(free_lanes).length) return jobs.length?{jobs}:{};
      }
      const left=started+waitMs-Date.now();
      if(left<=0) return sawQueued?{}:{empty:true,waited_ms:Date.now()-started};
      await nap(Math.min(HANDOFF_POLL_MS,left),signal);
    }
  } catch(error) { log({kind:'finish_handoff_error',request_id:requestId,reason:redactNote(String(error?.message??error))}); return jobs.length?{jobs}:{}; }
}
// W1 finish exchange (v3 W1.1). The ledger records one exchange per accepted finish; grants still run through claim().
// W1 v3-silent: "safely resolved job-local failure" is a finish with outcome 'failed'; its exchange opens 30 s later.
function openFinishExchangeLegacy({principal,requestId,claimId,outcome,signal}) {
  try {
    const held=store.db.prepare('SELECT epoch FROM claims WHERE request_id=? AND claim_id=?').get(requestId,claimId);
    if(!held) return null;
    const connectionId=principal.builtin?(principal.connection_id??''):null;
    // M-168: bind the exchange to the finished job's domain (exact released seat profile).
    const profile=store.w1Exchanges.domainOf(requestId)??'';
    const row=store.w1Exchanges.open({requestId,claimId,epoch:held.epoch,worker:principal.worker,subject:principal.subject,connectionId,profile,
      jobLocalFailure:outcome==='failed'});
    if(row.disposition===null&&(signal?.aborted||(connectionId&&!store.connectionIsLive?.(connectionId))))
      store.w1Exchanges.dispose(row.finish_key,'departed');
    return store.w1Exchanges.get(row.finish_key);
  } catch(error) { log({kind:'w1_exchange_error',request_id:requestId,reason:redactNote(String(error?.message??error))}); return null; }
}
function openFinishExchange({principal,requestId,claimId,outcome,signal}) {
  try {
    const held=store.db.prepare(`SELECT c.* FROM claims c JOIN assignments a USING(request_id)
      JOIN reports r ON r.request_id=c.request_id AND r.claim_id=c.claim_id
      WHERE c.request_id=? AND c.claim_id=? AND a.status='finished' AND a.cancelled_at IS NULL AND r.late=0`).get(requestId,claimId);
    if(!held) return null;
    const connectionId=principal.builtin?(principal.connection_id??''):null,sessionId=currentTransportSession();
    const profile=store.w1Exchanges.domainOf(requestId)??'';
    const row=store.w1Exchanges.open({requestId,claimId,epoch:held.epoch,worker:principal.worker,subject:principal.subject,connectionId,sessionId,profile,
      jobLocalFailure:outcome==='failed'});
    const scope=store.exactExchangeRun(held,sessionId,connectionId);
    if(row.disposition===null) {
      if(signal?.aborted)store.w1Exchanges.dispose(row.finish_key,'departed');
      else if(!scope.ok)store.w1Exchanges.dispose(row.finish_key,scope.disposition,null,scope.reason);
    }
    return store.w1Exchanges.get(row.finish_key);
  } catch(error) { log({kind:'w1_exchange_error',request_id:requestId,reason:redactNote(String(error?.message??error))}); return null; }
}
const exchangeField=row=>row?{finish_exchange:store.w1Exchanges.view(store.w1Exchanges.get(row.finish_key))}:{};
// No grant at this point is a typed zero, not another tenant's job or a second exchange. A failure retry before ready_at stays open.
function disposeFinishExchange(row,{job,empty,principal,signal,verifiedExchange}) {
  const key=row.finish_key,x=store.w1Exchanges;
  if(job) return verifiedExchange?undefined:x.dispose(key,'granted',job.request_id); // Verified grants consume the exchange inside Store.claim().
  if(signal?.aborted) return x.dispose(key,'departed');
  if(verifiedExchange&&!x.mayGrant(x.get(key))) {
    if(!x.beforeReady(x.get(key)))return x.dispose(key,'expired');
    return;
  }
  if(store.paused()||quiescing()) return x.dispose(key,'stopped');
  // M-497 (v3 W1.1): an allocator hold that refused this exchange ends it 'held' with the hold reason,
  // not 'no_matching_work' (that typed zero is only for no eligible job). The hold gate keys on the
  // finished job's execution capability, the released seat's domain.
  const execution=store.db.prepare('SELECT execution FROM assignments WHERE request_id=?').get(row.request_id)?.execution??'none';
  const hold=store.allocatorHoldFor(principal.worker,principal.worker,execution,'handoff');
  if(hold) return x.dispose(key,'held',null,
    `allocator_hold: a ${hold.provenance} allocator hold on ${hold.realm}/${hold.capability} is in force until ${hold.until} (hold ${hold.id})`);
  if(empty) return x.dispose(key,'no_matching_work');
  const free=store.laneState(principal.subject,principal.worker,redeliveryLimits.laneCapacity,claimCapacity,hintGeneration(principal)).free_lanes;
  return x.dispose(key,free<=0||(batchClaimProfile&&phaseTrace.handoffBackingOff(principal.worker))?'held':'no_matching_work');
}
async function finishReply(reply,{principal,requestId,claimId,outcome,signal}) {
  const pausedReply = () => {
    if (!store.paused() && !quiescing()) return null;
    const {next_queued,next_action,...rest}=reply;
    return {...rest,guidance:quiescing()?restartQuiesceText:pausedClaimMessage};
  };
  const paused=pausedReply();
  if(paused) return paused;
  const setting=successorSetting(principal.worker,requestId);
  const verifiedExchange=w1Live();
  if(setting&&reply.receipt_id&&(!verifiedExchange||!reply.late)&&!store.isProtocolJob(requestId)) {
    // A batch worker can opt into multiple successors with its normal working lease.
    // Short idle-lease handoffs still award only one fresh job.
    const workingBatch=batchClaimProfile&&setting.maxJobs>1&&setting.lease==='working';
    // W1: one exchange per accepted finish. A replayed finish reads the original row and grants nothing more,
    // except the one authorized continuation below: a failed finish's exchange opens only at ready_at, after the
    // original reply has returned, so retrying that exact finish inside the window is how its seat is collected.
    // Poll cannot do this (it does not identify the exact run); Store.claim still verifies session, domain and run age.
    const oldClaim=verifiedExchange&&reply.duplicate?store.db.prepare('SELECT epoch FROM claims WHERE request_id=? AND claim_id=?').get(requestId,claimId):null;
    const exchange=!verifiedExchange?openFinishExchangeLegacy({principal,requestId,claimId,outcome,signal}):
      reply.duplicate?(oldClaim?store.w1Exchanges.get(`${requestId}\0${claimId}\0${oldClaim.epoch}`):null):
      openFinishExchange({principal,requestId,claimId,outcome,signal});
    const exchangeOpen=!!exchange&&(verifiedExchange||exchange.transport_session_id===null)&&store.w1Exchanges.mayGrant(exchange);
    const delayedExchange=!!exchange&&Date.parse(exchange.ready_at)>Date.parse(exchange.opened_at);
    const continuation=reply.duplicate===true&&outcome==='failed'&&delayedExchange&&exchangeOpen;
    const recoverOnly=(reply.duplicate===true&&!continuation)||!!exchange&&!exchangeOpen||(!continuation&&batchClaimProfile&&setting.maxJobs>1&&!workingBatch);
    // Poll refill can add the next job after a start. Preserve replay of earlier larger cohorts.
    // M-086: a finish grants no more fresh seats than the route's reservation width (1 unqualified).
    const widthTicket=store.routeReservation(principal.worker,principal.subject,principal.builtin?(principal.connection_id??''):null);
    const maxNewJobs=verifiedExchange?Math.min(1,setting.maxJobs,widthTicket.width):
      setting.onPoll?1:Math.min(setting.maxJobs,widthTicket.width);
    const {jobs,replays,empty,waited_ms}=await handOffNextJob({principal,requestId,claimId,waitMs:setting.waitMs,maxJobs:setting.maxJobs,maxNewJobs,widthTicket,idleLeaseMs:setting.idleLeaseMs,onlyWhenEmpty:setting.onlyWhenEmpty,recoverOnly,signal,exchange,verifiedExchange}),job=jobs?.[0];
    if(exchangeOpen) disposeFinishExchange(exchange,{job:job??replays?.[0],empty,principal,signal,verifiedExchange});
    else if(delayedExchange&&exchange.disposition===null&&!store.w1Exchanges.beforeReady(exchange))
      store.w1Exchanges.dispose(exchange.finish_key,'expired'); // continuation arrived after ends_at: typed zero, not left open
    reply={...reply,...exchangeField(exchange),...(widthTicket.source==='disabled'?{}:{route_width:store.routeReservationView(widthTicket)})};
    log({kind:'finish_handoff',request_id:requestId,next_request_id:job?.request_id??null,jobs:jobs?.length??0,result:job?'claimed':empty?'empty':'none',waited_ms:waited_ms??0});
    const {next_queued,next_action,...rest}=reply;
    const recovered=replays?.length?{handoff_replays:replays}:{};
    if(job) {
      const offers=jobs.map(j=>`${j.request_id} (lease ends ${j.lease_expires_at})`).join(', ');
      const guidance=`Already claimed for you: ${offers}. ${batchClaimProfile?'Use next_action only for additional work.':'Do not call claim again.'} Use the supplied claim_id and send progress before its lease expires to renew to the normal working lease. Start the offered work now in this turn and call finish for each job when done.${checkpointHint(jobs.every(j=>store.isProtocolJob(j.request_id)))}`;
      if(setting.maxJobs>1) {
        const handoff_claims=jobs.map(job=>({request_id:job.request_id,claim_id:job.claim_id,lease_expires_at:job.lease_expires_at,...runCapFields(job)}));
        const grants=workingBatch?jobs.map(grant=>({...compactClaimGrant(grant),already_claimed:true})):jobs;
        return {handoff_claims,...recovered,...rest,next_job:grants[0],next_jobs:grants,guidance:
          'Start every handed job that you can work now. Send its own progress before a long check, using the matching request and claim IDs in handoff_claims. '+guidance};
      }
      return {...recovered,...rest,next_job:job,guidance};
    }
    if(replays?.length)return {...recovered,...rest,guidance:'These are replays of existing grants already held, not new handoffs.'};
    if(delayedExchange&&store.w1Exchanges.beforeReady(exchange))
      return {...rest,guidance:`Nothing is claimed for you yet: this failed finish's exchange opens at ${exchange.ready_at}. Retry this exact finish (same request_id, claim_id and outcome) at or after that time and before ${exchange.ends_at} to collect one successor in the same domain; list_pending cannot collect it. Do not claim a successor by hand under this exchange.`};
    const delayedRow=delayedExchange?store.w1Exchanges.get(exchange.finish_key):null;
    if(delayedRow?.disposition&&delayedRow.disposition!=='granted')
      return {...rest,guidance:`This failed finish's delayed exchange is not supported for this run (${delayedRow.disposition}${delayedRow.hold_reason?': '+delayedRow.hold_reason:''}), so retrying this finish will not collect a successor. Claim queued work normally with list_pending/claim.`};
    const pausedAfterWait=pausedReply();
    if(pausedAfterWait) return pausedAfterWait;
    if(empty) return {...rest,queue_empty:true,waited_ms,guidance:batchClaimProfile?`Nothing was handed off. ${batchGuidance}`:waited_ms>=1000?`No job was queued for ${Math.round(waited_ms/1000)} seconds. Nothing is claimed for you. End this run; a new assignment wakes you.`:'No job is queued. Nothing is claimed for you. End this run; a new assignment wakes you.'};
  }
  const hint=batchClaimProfile?null:store.claimHint(principal.worker);
  if (!reply.receipt_id || store.paused()) return reply;
  const { free_lanes, queued } = store.laneState(principal.subject,principal.worker,redeliveryLimits.laneCapacity,claimCapacity,hintGeneration(principal));
  const hintRoom = hint===null ? Infinity : Math.max(0,hint-store.recentClaimCount(principal.worker));
  if (free_lanes<=0 || hintRoom===0) {
    const {next_queued,next_action,...rest}=reply;
    // A free place, but this worker took its suggested number of jobs in the last minutes; it may hold none of them any more.
    const guidance=free_lanes<=0?'Finish one in-flight assignment before claiming more.'
      :`This worker took its suggested number of jobs (${hint}) in the last minutes, perhaps in another run. If you hold one, finish it first; if not, ask again with list_pending in a few minutes.`;
    return {...rest,next_action:guidance,guidance};
  }
  if (!reply.next_queued?.length) return reply;
  const oldest=reply.next_queued[0].request_id;
  if (batchClaimProfile) return {...reply,guidance:batchGuidance};
  return {...reply,...(Object.hasOwn(reply,'free_lanes')?{}:{free_lanes}),...(Object.hasOwn(reply,'queued_after_finish')?{}:{queued_after_finish:queued}),
    guidance:hint!==null
      ? `Claim the oldest listed assignment you can start now (${oldest}). ${hintGuidance(hint)} ${free_lanes} lanes are free and ${queued} jobs are waiting. After a claim error, call list_pending before trying again.`
      : `Claim the oldest listed assignment you can start now (${oldest}), then keep claiming until free_lanes is 0 or no job is waiting: ${free_lanes} lanes are free and ${queued} jobs are waiting. After a claim error, call list_pending before trying again.`};
}
// The finish is committed and its receipt exists: the report, patch and check evidence are already artifacts, and
// no reader touches the tree afterwards (Workspace.result refuses a finished assignment; owner /get, /wait and
// /artifact read the store and the artifacts). Remove the finished checkout now, as a CI runner cleans its
// workspace at job end, instead of holding it for the 6-hour retention sweep. Not awaited: a slow or failed
// removal cannot delay or fail the finish reply; it logs artifact_cleanup_error and leaves the row, which the
// hourly sweep retries. A repeated finish finds no row and does nothing.
function cleanupFinishedWorkspace(requestId) {
  if(!workspace) return;
  const startedAt=Date.now();
  void trackRestartEffect(()=>workspace.removeTerminalWorkspace(requestId))
    .then(changed=>{if(changed)traceBridge('cleanup',{requestId,startedAt,outcome:'cleaned'});})
    .catch(error=>{traceBridge('cleanup',{requestId,startedAt,outcome:'cleanup_failed'});log({kind:'artifact_cleanup_error',request_id:requestId,reason:error.message});});
}
// A loader failure carries host paths or quotes the file. Every caller of this policy gets the Store's fixed error instead.
function repoPolicyFor(assignment) {
  try { return currentRepoPolicy(); }
  catch(error) { throw store.destinationConfigurationError(assignment?.request_id??null,error); }
}
// An exact retry of a live grant is not a new grant. A repository edit after the grant must not strand its holder,
// the same rule that lets a live grant finish after revocation. The Store still checks the holder's connection
// and approved connection set, and refuses anything that is not that exact retry.
function holdsLiveGrant(worker,requestId,claimant,subject,acquisitionId) {
  const held=store.db.prepare("SELECT * FROM claims WHERE request_id=? AND state='active'").get(requestId);
  return held?.worker===worker&&store.isExactClaimRetry(held,claimant,subject,acquisitionId??null);
}
function ownerPolicyQueueBlocker(requestId,capability) {
  return store.pullQueue.ownerQueueBlocker(requestId,capability,admitPolicyWorker);
}
function queuedRepositoryBlocker(row,capability=null) {
  if(row.status!=='queued') return null;
  if(row.work_order_id&&!row.target_worker) return capability?ownerPolicyQueueBlocker(row.request_id,capability):null;
  const repo=row.assignment?.inputs?.find(input=>input?.github_repo!==undefined)?.github_repo;
  if(!repo) return null;
  const worker=row.target_worker??'dot';
  try {
    if(repoPolicyFor(row.assignment).allowsRepo(worker,repo)||repoConfirmed(store.db,row.request_id,worker,repo)) {
      return store.repositoryReady(row.assignment,worker)?null:{code:'pinned_source_unavailable',
        message:'The exact revision is unavailable in this worker mirror. Restore the mirror, or submit a new request to prepare the pin again.'};
    }
  } catch {
    return {code:'repository_policy_unavailable',message:'Repository access policy is unavailable. Check the bridge worker configuration.'};
  }
  return {code:'repository_policy_denied',message:`Repository ${repo} is not allowed for worker "${worker}". Grant it with dalan worker allow ${worker} ${repo}, or cancel the job.`};
}
function assertRepoAllowed(worker,assignment,scopeApproval=null) {
  const inputs=assignment?.inputs;
  if(!Array.isArray(inputs)||!inputs.some(input=>input?.github_repo!==undefined)) return;
  const policy=repoPolicyFor(assignment);
  if(inputs.length!==1) throw new Error('one repository input per job');
  if(typeof inputs[0]?.github_repo!=='string'||!policy.allowsRepo(worker,inputs[0].github_repo)&&!repoConfirmed(store.db,assignment.request_id,worker,inputs[0].github_repo)&&
    !(scopeApproval?.snapshot.worker===worker&&scopeApproval.snapshot.scopes.repositories.includes(inputs[0].github_repo))) {
    const repo=typeof inputs[0]?.github_repo==='string'?inputs[0].github_repo:'(invalid repository)';
    throw new Error(`repository ${repo} is not allowed for worker "${worker}"; update it with dalan worker allow ${worker} OWNER/REPO, or choose another worker${!fs.existsSync(workersFile)?'; no workers.json: see docs/operations.md#legacy-repository-policy-migration':''}`);
  }
}
function admitWorkerAdapter(worker,execution,required) {
  const capabilities=execution==='host'?required?.filter(name=>ADAPTER_CAPABILITY_NAMES.includes(name)):required;
  const adapter=workers.workers.get(worker)?.adapter;
  const registryQuestions=adapter==='registry-questions-v1'&&capabilities?.includes('identified_questions')
    &&toolRegistry.hasWorkerTools(worker,questionDefinitions,{kind:'worker_question'});
  admitAdapterCapabilities(adapter,capabilities,catalogProfile,{registryQuestions});
}
function admitPolicyWorker(worker,assignment,execution,approvedRevision,diagnose=null) {
  let cause='worker_policy_unavailable';
  try {
    assertTarget(repoPolicyFor(assignment),worker);
    cause='repository_unavailable';
    assertRepoAllowed(worker,assignment);
    cause='destination_unavailable';
    const snapshot=store.destinationSnapshot(worker,execution,assignment);
    if((snapshot?.revision??null)!==(approvedRevision??null)||snapshot&&!snapshot.policy.allowed||snapshot?.connections_digest==='sha256:'+createHash('sha256').update('[]').digest('hex')) throw new Error('policy destination approval changed or unavailable');
    cause='repository_not_ready';
    store.requireRepositoryReady(assignment,worker);
  } catch(error) {
    diagnose?.(cause==='repository_not_ready'&&error?.pinnedSourceUnavailable!==true?'unknown':cause);
    throw error;
  }
}
const policyPage=(worker,cursor=null)=>store.pullQueue.list(worker,admitPolicyWorker,cursor);
// stated-minutes.mjs: the workers this job could go to instead are named, so the sender can choose at once. A job already stored is never judged again.
const knownRequest=id=>typeof id==='string'&&(store.hasAssignment(id)||hasHeldFollowup(store.db,id)||!!store.pullQueue.row(id));
const namedWorker=name=>{try{return name===undefined?submitTarget(workers)??'dot':submitFreshExplicitTarget(workers,name);}catch{return null;}}; // no or an unknown name gets its own refusal later
// A follow-up, correction or replacement goes to a worker the sender names. When the sender named none and holds the
// earlier job's token, the refusal says which worker had that job, so the flag can be copied. Never picks it for them.
function linkedSubmitTarget(requested,{follows,revises,supersedes},payload) {
  try { return submitTarget(workers,requested); }
  catch(error) {
    const link=follows??revises??supersedes;
    if(requested!==undefined||link===null) throw error;
    const id=link.prior_id??link.target_id;
    let name;
    try {
      store.owner(id,link.prior_token??link.target_token);
      name=store.get(id).target_worker;
      assertTarget(repoPolicyFor(payload),name); store.relationshipForSubmission(name); assertRepoAllowed(name,payload);
    } catch { throw error; }
    throw earlierWorkerRefusal(workers,name,id);
  }
}
function refuseStatedMinutes(worker,minutes,payload) {
  const longest=redeliveryLimits.workerLongestStatedMinutes;
  if(worker===null||!tooLongFor(longest,worker,minutes)) return;
  throw Object.assign(statedMinutesRefusal(longest,worker,minutes,payload===null?undefined:otherWorkersFor(worker,minutes,payload)),{observedLimitWorker:worker});
}
function otherWorkersFor(worker,minutes,payload) {
  return ownWorkers(workers).filter(name=>{
    if(name===worker||tooLongFor(redeliveryLimits.workerLongestStatedMinutes,name,minutes)) return false;
    try { assertTarget(repoPolicyFor(payload),name); store.relationshipForSubmission(name); if(Array.isArray(payload?.inputs)&&payload.inputs.length) assertRepoAllowed(name,payload); return true; } catch { return false; } });
}
async function submitPolicy(body,req,dryRun,statedMinutes) {
  if(req.method!=='POST')throw new Error('policy submit requires POST');
  const id=body.assignment?.request_id;
  const old=typeof id==='string'&&/^[-\w]{8,128}$/.test(id)&&!id.startsWith(PULL_PAGE_PREFIX)?store.pullQueue.row(id):null;
  // Existing policy receipts still pass the owner + exact stored intent comparison below.
  validateSubmitControls(body,{preview:dryRun,route:'policy',legacyPolicyReplay:!!old});
  if(body.worker!==undefined||body.relationship_id!==undefined||body.command_key!==undefined||body.supersedes!==undefined||body.revises!==undefined||body.follows!==undefined||body.caller_waiting!==undefined||body.required_capabilities!==undefined||body.max_queued!==undefined||body.defer_queued!==undefined||body.destination_revision!==undefined) throw new Error('routing v1 cannot combine single-target, relationship, command, supersede, revise or capacity options');
  if(!body.assignment||typeof body.assignment!=='object'||Array.isArray(body.assignment)||typeof body.assignment.request_id!=='string'||!/^[-\w]{8,128}$/.test(body.assignment.request_id)||body.assignment.request_id.startsWith(PULL_PAGE_PREFIX)) throw new Error('invalid assignment request_id');
  if(!Array.isArray(body.assignment.inputs)) throw new Error('invalid assignment inputs');
  requireSupportedAssignmentVersion(body.assignment);
  const sentConsumer=typeof body.consumer==='string'?body.consumer:undefined;
  if(typeof body.assignment.brief!=='string'||!body.assignment.brief.trim()||typeof body.assignment.expected_output!=='string'||typeof body.assignment.execution_scope!=='string')throw new Error('invalid assignment: needs schema_version 1, brief, inputs, expected_output and execution_scope');
  const identity=renderAssignment(body.assignment),routing=routingPolicy(body.routing,identity),owner=str(body.owner_token,'owner_token',128);
  const oldOptions=old?JSON.parse(old.options):null;
  if(!old)validateAssignmentAttemptControls(body.assignment);
  // A retry that omits the consumer keeps the admitted one, so an exact retry returns its original receipt; a different consumer is changed intent.
  const consumer=old&&sentConsumer===undefined?null:admissionConsumer(sentConsumer,body.assignment.schema_version);
  if(old) assertSameConsumer(oldOptions?.consumer??null,consumer);
  // A retry that omits the action keeps the admitted one, so an exact retry returns its original receipt; a different action is changed intent.
  const action=old&&(body.action===undefined||body.action===null)?null:admissionAction(body.action,body.assignment.schema_version);
  if(old&&action!==null&&(oldOptions?.action??null)!==action) throw Object.assign(new Error('action_changed: this request ID was admitted with a different action; send a new request ID for changed intent'),{code:'action_changed'});
  const {effective:execution}=admissionExecution({requested:body.execution,admitted:oldOptions?.execution,profileDefault:workers.defaultExecution});
  if(execution==='host')throw new Error('routing v1 supports execution none or worker only');
  const delivery=parseDelivery(body.delivery??'none'),destination=await destinations.for(delivery);
  if(!old)assertReachable(consumer,body,delivery,selectReachabilityDisposition('policy'));
  if(body.allow_main===true)adminOperator(req);
  destination.admit(delivery,{allowMain:body.allow_main===true});
  if(delivery.mode==='t3'&&!legacyProfile&&!(await (await import('./t3.mjs')).t3Available()))throw new Error('delivery t3 needs T3 Code on the bridge host');
  const meta=normalizeMeta(body.meta),priority=body.background===true?'background':'normal';
  for(const [value,label] of [[body,'submit request'],[body.meta,'meta'],[body.assignment,'assignment']]) assertNoDeclaredConsumer(value,label,meta.source??'agent');
  if(!old) { const refused=unprovenSource({request_id:identity.request_id,payload:identity,meta},priority);if(refused)throw new Error(refused); }
  const approvals=body.destination_revisions??{};
  if(!approvals||typeof approvals!=='object'||Array.isArray(approvals)||Object.keys(approvals).some(worker=>!routing.allowed_workers.includes(worker)))throw new Error('invalid destination_revisions');
  const options={delivery,environmentId:oldOptions?.environmentId??'',execution,review:body.review===true,priority,meta,...(old?(oldOptions?.consumer?{consumer:oldOptions.consumer}:{}):{consumer}),...(old?(oldOptions?.action?{action:oldOptions.action}:{}):(action?{action}:{}))};
  if(oldOptions&&Object.hasOwn(oldOptions,'relationships')) options.relationships=oldOptions.relationships;
  const policyReceipt=result=>{
    const preparation=checkPreparation({payload:identity,execution});
    const qualification=dryRun&&!result.duplicate?{
      verdict:'defer',
      preview:{status:'conditional',unchecked:['bridge_open','recovery_point_open','destination_approval','repository_readiness']},
      reasons:[{code:'admission_checks_deferred',field:'routing',message:'This preview did not verify the bridge or recovery gate, destination approval, or repository readiness.',fix:'Submit to check those gates before any work can be admitted.'}],
    }:{};
    return {...result,...qualification,execution,...(preparation?{check_preparation:preparation}:{})};
  };
  if(old)return policyReceipt(store.pullQueue.submit(JSON.parse(old.payload),identity,options,routing,approvals,owner,{dryRun}));
  let payload=identity,preflight=null;
  // Validate scope under each candidate's current repository policy. No candidate
  // is allowed to learn the title or brief before its exact approval is bound.
  const disclosures={},warnings=[],tooShort=routing.allowed_workers.filter(worker=>tooLongFor(redeliveryLimits.workerLongestStatedMinutes,worker,statedMinutes));
  const fit=routing.allowed_workers.filter(worker=>!tooShort.includes(worker));
  if(!fit.length)refuseStatedMinutes(tooShort[0],statedMinutes,payload);
  for(const worker of fit) {
    assertTarget(currentRepoPolicy(),worker);assertRepoAllowed(worker,payload);
    payload=await validateSubmissionAsync(identity,{worker,review:body.review===true,warnings,excludeSensitive:body.exclude_sensitive===true,sensitiveScopeOverride:body.sensitive_scope_override??null});
    assertRepoAllowed(worker,payload);
    disclosures[worker]=store.destinationSnapshot(worker,execution,payload);
    if(!dryRun)admitPolicyWorker(worker,payload,execution,approvals[worker]);
  }
  preflight=await preflightPR(payload);
  options.environmentId=(await destination.validate(delivery)).environmentId??'';
  if(!dryRun){assertNewWorkOpen();recoveryPoint.assertOpen();}
  for(const worker of fit)if(!dryRun)admitPolicyWorker(worker,payload,execution,approvals[worker]);
  // Capture each candidate's relationship at the same transaction boundary as admission.
  // Acquisition uses this binding, so ending it later does not revoke accepted work.
  const excludedWorkers=[...tooShort]; let lastEndedRefusal=null;
  const result=store.inTransaction(()=>{
    const existing=store.pullQueue.row(identity.request_id);
    if(existing) {
      const saved=JSON.parse(existing.options);
      if(Object.hasOwn(saved,'relationships')) options.relationships=saved.relationships;
    } else {
      const relationships=[];
      for(const worker of fit) {
        try { relationships.push([worker,store.relationshipForSubmission(worker)?.relationship_id??null]); }
        catch(error) {
          if(!error.message.startsWith('relationship_ended'))throw error;
          lastEndedRefusal=error.message;
          excludedWorkers.push(worker);
        }
      }
      if(!relationships.length)throw new Error(excludedWorkers.length&&lastEndedRefusal?lastEndedRefusal:refusalText('relationship_ended'));
      options.relationships=Object.fromEntries(relationships);
    }
    return store.pullQueue.submit(payload,identity,options,routing,approvals,owner,{dryRun});
  });
  if(dryRun) {
    const submission_warnings=[...new Set(warnings),...Object.entries(disclosures).flatMap(([worker,disclosure])=>
      destinationSubmissionWarnings(disclosure).map(warning=>worker+': '+warning))];
    return policyReceipt({...result,destination_disclosures:disclosures,excluded_workers:excludedWorkers,
      ...(submission_warnings.length?{submission_warnings}: {})});
  }
  log({kind:'policy_work_submitted',request_id:identity.request_id,work_order_id:result.work_order_id});
  return policyReceipt({...result,excluded_workers:excludedWorkers,...(warnings.length?{submission_warnings:[...new Set(warnings)]}:{})});
}

let admittedInFlight=0;
const restartQuiesceText='bridge_quiescing: bridge paused for a restart; retry after it reopens.';
const drainingHeldTools=new Set(['progress','release','finish','ask_question','consume_answer','checkpoint','renew_claim','apply_patch','artifact_chunk']);
// Most workers reach the question tools through call_tool_write. Only those two pass there, and only when they are Dalan's own: the owner
// can add a tool of any name, and that one must not start during the stop.
const drainingWrappedTools=new Set(['ask_question','consume_answer']);
const openWhileDraining=(name,a)=>name==='call_tool_write'
  ?drainingWrappedTools.has(a?.tool)&&toolRegistry.getTool(a.tool)?.handler.kind==='worker_question'
  :drainingHeldTools.has(name);
const quiesceProblem=()=>({code:'bridge_quiescing',error:restartQuiesceText,retryable:true});
const quiesceRpcRefusal=()=>restartHoldReply('bridge_quiescing');
function assertNewWorkOpen() {
  if(quiescing())throw Object.assign(new Error(restartQuiesceText),{code:'bridge_quiescing'});
}
function ownsCommittedSubmission(body) {
  const requestId=body.assignment?.request_id;
  if(body.routing!==undefined||typeof requestId!=='string'||typeof body.owner_token!=='string'||!store.hasAssignment(requestId))return false;
  try { store.owner(requestId,body.owner_token); return true; }
  catch { return false; }
}
function quiesceStatus() {
  const counts={admitted_in_flight:admittedInFlight,delivery_in_flight:delivering?1:0,...store.quiesceCounts()};
  counts.host_checks_unverified+=workspace?.verificationsAtWork()??0;
  if(restartPhase==='sealing'&&!counts.admitted_in_flight&&!counts.delivery_in_flight&&!counts.host_checks_unverified) {
    // Defense in depth for delayed callbacks. The installer still stops this process before copying state.
    store.db.exec('PRAGMA query_only=ON');
    as?.store.db.exec('PRAGMA query_only=ON');
    restartPhase='sealed';
  }
  return {on:quiescing(),phase:restartPhase,...counts,...(workspace?.restarting?{checks_stopping:true}:{})};
}
async function trackRestartEffect(run) {
  admittedInFlight++;
  try { return await run(); }
  finally { admittedInFlight--; }
}

// The three ways a worker says its provider refused for safety. The reply when that run has already ended, else null.
function lateRefusalCall(name,a,{worker,subject}) {
  const through=name==='call_tool_write'&&a?.tool===refusalRegistration.name;
  const call=through?'finish':name;
  // The tool's arguments carry the reason in result, so they get the summary a finish would derive from it.
  const sent=through?repairArguments(call,{...a.arguments,outcome:PROVIDER_REFUSAL}).args
    :call==='finish'||call==='release'?repairArguments(call,a).args:null;
  if(typeof sent?.request_id!=='string'||typeof sent.claim_id!=='string') return null;
  const actor={subject,worker};
  let reply=null;
  if(call==='release'&&sent.end_context?.detail==='refused') {
    if(store.lateSafetyRefusal(sent.request_id,sent.claim_id,actor,'safety',{release:true,words:sent.note}))
      reply=store.lateReleaseReply(sent.request_id,sent.claim_id,sent.epoch);
  } else if(call==='finish') {
    reply=store.lateRefusedFinish(sent.request_id,sent.claim_id,
      {outcome:sent.outcome,summary:sent.summary,result:sent.result,failureType:sent.failure_type,artifactIds:sent.artifact_ids},actor);
  }
  if(reply) notifyAttachedWaiter(sent.request_id);
  return reply;
}
// Record the call on the claim it names (one UPDATE); a thrown error or a structured {error} result is kept as the last tool error.
/** `about` picks only among the agents of the owner: the line of a job that this worker holds, or finished in the last week, or that a
 *  message to this worker belongs to. Only a job that it holds may call somebody. Everything else is a message without a job. */
function aboutOf(about,worker) {
  if(about===undefined) return {};
  const asked=str(about,'about',200), bound=/^msg_/.test(asked)?store.db.prepare('SELECT w.request_id FROM work_messages w JOIN messages m USING(message_id) WHERE m.message_id=? AND m.target_worker=?').get(asked,worker)?.request_id:asked;
  if(!bound) return {};
  const row=store.db.prepare(`SELECT a.status,r.created_at done FROM assignments a LEFT JOIN reports r USING(request_id)
    WHERE a.request_id=? AND EXISTS(SELECT 1 FROM claims c WHERE c.request_id=a.request_id AND c.worker=?)`).get(bound,worker);
  if(!row||row.status==='finished'&&!(Date.parse(row.done)>store.nowMs()-7*24*60*60_000)||!['claimed','finished'].includes(row.status)) return {};
  return {requestId:bound,ring:row.status==='claimed'&&/^msg_/.test(asked)===false};
}
/** What a remote agent wrote itself, where it is now, and the answers. */
function ownMessage(messageId,worker) {
  const row=agentMessages(store.db).get(messageId); if(!row||row.worker!==worker) throw new Error('message not found');
  const answers=agentMessages(store.db).answers(messageId,worker);
  return {...agentReceipt(row,agentCalls.receipt(messageId)),you_wrote:row.text,written_at:row.created_at,answers};
}
async function tool(name,a,principal,notifyMeta,signal,batchMode=null,registryDefinition=null,handoffStartMs=null,runCap=null,exchange=null,handoffReservation=null) {
  if(!registryDefinition&&!toolNames.has(name)) throw new Error('unknown tool');
  if(sealing()||(quiescing()&&toolAnnotations[name]?.readOnlyHint!==true&&
    !(restartPhase==='draining'&&openWhileDraining(name,a)))) {
    throw Object.assign(new Error(restartQuiesceText),{code:'bridge_quiescing'});
  }
  admittedInFlight++;
  let error=null, startedWork=false;
  // A running call counts as claim activity for the silence limit (a long patch, clone or finish makes no other call meanwhile).
  let inFlightClaim=null;
  try {
    store.assertWorkerEnrollment(principal.worker);
    if(typeof a?.request_id==='string'&&typeof a?.claim_id==='string'&&store.hasAssignment(a.request_id)&&
      store.beginCall(a.request_id,a.claim_id,principal.subject,principal.worker)) inFlightClaim=a.claim_id;
    if(name==='claim'&&typeof a?.request_id==='string'&&store.hasAssignment(a.request_id)&&store.mayAct(principal.worker,a.request_id)&&
      !holdsLiveGrant(principal.worker,a.request_id,a.claimant,principal.subject,a.acquisition_id)) {
      assertRepoAllowed(principal.worker,store.get(a.request_id).assignment);
    }
    const result=await dispatchTool(name,a,principal,notifyMeta,signal,batchMode,registryDefinition,handoffStartMs,runCap,exchange,handoffReservation);
    if(typeof result?.error==='string') error=redactNote(result.error);
    else error=skippedCheckActivity(name,result);
    const worked=(name==='read_file'&&typeof result?.text==='string'&&result.text.length>0)||
      (name==='list_files'&&Array.isArray(result?.files)&&result.files.length>0)||
      (name==='apply_patch'&&Array.isArray(result?.files)&&result.files.length>0);
    startedWork=error===null&&worked;
    if(startedWork&&typeof a?.request_id==='string'&&typeof a?.claim_id==='string') {
      try { store.recordSuccessfulClaimWork(a.request_id,a.claim_id,principal.subject,principal.worker,principal.builtin?(principal.connection_id??''):null); }
      catch { /* No work stamp if the grant was replaced, cancelled or expired. */ }
    }
    return result;
  } catch(e) {
    error=redactNote(String(e?.message??e)); if(e.destination&&typeof a?.request_id==='string')notifyAttachedWaiter(a.request_id);
    let help=null; try { help=unknownJobHelp(store.db,{message:e?.message,requestId:a?.request_id,worker:principal.worker,subject:principal.subject}); } catch { /* the plain refusal stands */ }
    if(help) { e.message=help; console.error(JSON.stringify({kind:'unknown_job_id',worker:principal.worker,tool:name})); }
    throw e;
  }
  finally {
    try {
      const rid=a?.request_id;
      if(typeof rid==='string'&&rid!==absentId&&(registryDefinition||toolNames.has(name))&&!t3Tools.has(name)&&!notifyTools.has(name)) {
        try { store.recordToolActivity(rid,principal.subject,principal.worker,name,{workspace:disabled.has(name),startedWork,error,claimId:a?.claim_id??null,connectionId:principal.builtin?(principal.connection_id??''):null}); } catch { /* activity is diagnostic; never fail the call */ }
      }
    } finally { if(inFlightClaim)store.endCall(inFlightClaim); admittedInFlight--; }
  }
}
function claimObservation(args,principal) {
  if(oauth)needScope(principal,scopeFor('claim'));
  const requestId=id(args.request_id),claimant=str(args.claimant,'claimant',128);
  const {worker,subject}=principal,connectionId=principal.builtin?(principal.connection_id??''):null;
  if(!store.hasAssignment(requestId)||store.isProtocolJob(requestId)||store.pullQueue.row(requestId)||
     !store.mayAct(worker,requestId))return null;
  store.assertLiveConnection(requestId,worker,connectionId);
  const observed=store.get(requestId);
  const grant=store.db.prepare('SELECT * FROM claims WHERE request_id=?').get(requestId);
  if(grant?.worker===worker&&store.isExactClaimRetry(grant,claimant,subject,args.acquisition_id??null)){
    store.assertRetryConnection(requestId,grant,worker,connectionId);
    return 'original_grant_observed';
  }
  assertRepoAllowed(worker,observed.assignment);
  if(observed.status==='queued'&&!grant&&!observed.cancellation_requested&&!observed.authority_revoked)return 'queued_no_grant';
  return null;
}

function withClaimErrorAdvice(result,args,principal,recovery) {
  let claim_state=recovery?.claim_state??'unknown',room=null;
  if(!sealing())try {
    if(oauth)needScope(principal,scopeFor('claim'));
    if(!recovery&&args.request_id)claim_state=claimObservation(args,principal)??'unknown';
    store.assertLiveConnection(args.request_id??null,principal.worker,principal.builtin?(principal.connection_id??''):null);
    const {free_lanes,ready}=batchRoom(principal);
    room={free_lanes,ready_queued:ready.length};
  } catch { /* diagnostics cannot override a refusal or claim unknown facts */ }
  if(room&&claim_state==='queued_no_grant'&&principal.scopes?.has('dalan.work')) {
    try {
      const reason=result.structuredContent?.code;
      if(reason) emptyLooks.refused(principal.worker,{reason,...room});
    } catch { /* observation cannot override a refusal */ }
  }
  const detail=recovery??{claim_state,retry:claim_state==='original_grant_observed'?
    'same_claim_arguments':'resolve_refusal_before_retry'};
  const stateText=recovery?'':claim_state==='queued_no_grant'?
    'The job is still queued. Resolve the refusal before retrying.':claim_state==='original_grant_observed'?
    'The original grant was observed. Recover it with the same claim arguments.':
    'Queued state could not be verified. Reconcile the original call before retrying.';
  const guidance=[room?`Free slots: ${room.free_lanes}. Eligible ready jobs: ${room.ready_queued}.`:'',
    stateText,'Resolve this claim before requesting more work.'].filter(Boolean).join(' ');
  return {...result,content:[...result.content,{type:'text',text:guidance}],
    structuredContent:{...result.structuredContent,...detail,...room,guidance}};
}

async function dispatchTool(name,a,principal,notifyMeta,signal,batchMode=null,registryDefinition=null,handoffStartMs=null,runCap=null,exchange=null,handoffReservation=null) {
  const t3Audit=(t3Tools.has(name)||notifyTools.has(name))?await loadT3Audit():null;
  if(t3Audit) t3Audit.admitT3Audit(store.db,principal.worker,principal.subject);
  if(!registryDefinition) store.recordWorkerCall(principal.subject,toolNames.has(name)?name:'unknown',principal.worker,{completedPoll:name!=='list_pending'});
  if(t3Tools.has(name)||notifyTools.has(name)) {
    // Denials carry only verified identity, tool and a fixed reason. Never prepare
    // an argument-bearing audit until capability, scope and schema all pass.
    let denial='worker_capability_denied',notificationKey;
    try {
      // Every agent may write to its owner: joining the bridge is the consent. The threads of the owner need the t3 right.
      if(t3Tools.has(name)&&!hasCapability(workers,principal.worker,'t3')) throw new Error(denial);
      denial='sign_in_not_allowed';
      if(notifyTools.has(name)&&principal.lender) throw new Error(`${name} is not available to this sign-in.`);
      denial='insufficient_scope';
      if(oauth) needScope(principal,scopeFor(name));
      denial='invalid_arguments';
      validate(name,a);
      if(notifyTools.has(name)) notificationKey=notifyKey(notifyMeta);
    } catch(error) {
      t3Audit.appendT3Audit(store.db,t3Audit.prepareT3Audit(name,{},principal.worker),principal.subject,`denied: ${denial}`);
      throw error;
    }
    sweepExpired();
    const audit=t3Audit.prepareT3Audit(name,a,principal.worker);
    t3Audit.appendT3Audit(store.db,audit,principal.subject,'started');
    let blockedByThreadGrant=false;
    try {
      if((name==='t3_thread_list'||name==='t3_thread_read')&&t3ReadToolsOff()) {
        t3Audit.appendT3Audit(store.db,audit,principal.subject,'blocked: t3_read_tools=off');
        log({kind:'t3_read_tool_blocked',tool:name,subject:principal.subject,call_id:audit.call_id});
        return T3_READ_TOOLS_OFF;
      }
      const t3Arguments=name==='t3_thread_wait'?{...a,timeoutMs:Math.min(a.timeoutMs??90_000,90_000)}:a;
      let result;
      if(t3Tools.has(name)) {
        const control=await import('./t3-control.mjs');
        const t3=await import('./t3.mjs');
        // Linearization point: this synchronous live-grant read follows the last await before
        // send/set invokes the CLI. A revoke committed before it refuses the effect. No claim
        // is made about revokes after CLI dispatch cancelling an external effect.
        if(!t3ReadTools.has(name)) {
          result=await toolRegistry.dispatchT3Standing(name,principal,t3Arguments,audience=>
            control.runT3Tool(name,t3Arguments,{worker:principal.worker,subject:principal.subject,
              claimId:audience.requestId,expectedEnvironment:audience.environmentId}));
        } else {
          const transport=await import('./t3-transport.mjs');
          result=await control.runT3ReadGranted(name,t3Arguments,()=>{
            store.assertWorkerEnrollment(principal.worker);
            return toolRegistry.t3Threads(name,principal);
          },{
            environment:async()=> (await transport.runtime(transport.t3Home())).environmentId,
            callT3:t3.callT3,
            deny:()=>{
              blockedByThreadGrant=true;
              log(control.destinationDeniedEvent(name,principal.worker,audit.call_id));
              throw new RegistryError('tool_unavailable','tool unavailable');
            },
          });
          if(name==='t3_thread_list')
            result._audit_ids={threadIds:result.threads.map(t=>t.id),projectIds:result.projects.map(p=>p.id)};
        }
      } else {
        store.assertWorkerEnrollment(principal.worker);
        const about=aboutOf(a.about,principal.worker);
        result=await ownerNotices.notify(principal.worker,str(a.text,'text',1000),notificationKey,about);
        await Promise.race([agentCalls.tick(),new Promise(resolve=>setTimeout(resolve,2000).unref())]); // starting a closed session may take longer; the receipt says what is true now
        result=agentReceipt(result,agentCalls.receipt(result.message_id));
        if(a.about!==undefined&&about.requestId===undefined) result.about='The message went to the agent that gets messages without a job.';
      }
      t3Audit.appendT3Audit(store.db,audit,principal.subject,'success',result);
      if(result && typeof result==='object' && Object.hasOwn(result,'_audit_ids')) { const {_audit_ids,...publicResult}=result; return publicResult; }
      return result;
    } catch(error) {
      t3Audit.appendT3Audit(store.db,audit,principal.subject,blockedByThreadGrant?'blocked: thread not granted':t3AuditFailure(error));
      throw error;
    }
  }
  const worker=principal.worker;
  const policyRow=typeof a?.request_id==='string'?store.pullQueue.row(a.request_id):null;
  const isPolicyPage=name==='get'&&typeof a?.request_id==='string'&&a.request_id.startsWith(PULL_PAGE_PREFIX);
  const isPolicyClaim=policyRow&&name==='claim'&&(!policyRow.child_request_id||a.acquisition_id===policyRow.acquisition_id);
  const isPolicyGet=policyRow&&name==='get'&&!store.hasAssignment(a.request_id);
  if(isPolicyPage||isPolicyClaim||isPolicyGet) {
    validate(name,a);if(oauth)needScope(principal,scopeFor(name));
    sweepExpired();
    if(name==='get')return a.request_id.startsWith(PULL_PAGE_PREFIX)?{policy_work:policyPage(worker,a.request_id)}:store.pullQueue.get(a.request_id,worker,admitPolicyWorker);
    const offered=policyRow.child_request_id?null:store.pullQueue.get(a.request_id,worker,admitPolicyWorker);
    const preflight=offered?await preflightPR(offered.assignment):null;
    const workspaceAllowed=workspaceEnabled&&offered?.assignment?.execution_scope==='implementation'
      ?workerWorkspaceAllowed(worker,a.request_id):false;
    assertNewWorkOpen();
    const claimed=store.pullQueue.acquire(a.request_id,{worker,subject:principal.subject,connectionId:principal.builtin?(principal.connection_id??''):null,
      claimant:str(a.claimant,'claimant',128),acquisitionId:a.acquisition_id,leaseMs:a.lease_ms,capacity:claimCapacity,preflight,admit:admitPolicyWorker});
    const {free_lanes,queued}=store.laneState(principal.subject,worker,redeliveryLimits.laneCapacity,claimCapacity,hintGeneration(principal));
    return withAvailableChecks(nonterminalOutcome(claimed.request_id,{...claimed,...(claimed.guidance?{guidance:claimed.guidance+checkpointHint(store.isProtocolJob(claimed.request_id))}:{}),free_lanes,queued_after_claim:queued}),true,worker,principal.subject,workspaceAllowed,principal.builtin?(principal.connection_id??''):null);
  }
  if(name==='finish'&&typeof a?.request_id==='string'&&typeof a?.claim_id==='string') {
    if(oauth)needScope(principal,scopeFor(name));
    store.assertWorkerFinishNotRevoked(a.request_id,a.claim_id,principal.subject,worker,principal.builtin?(principal.connection_id??''):null);
    // Amendment 13: the exact report that moved a job gets the same answer again, before the job is hidden from its old worker.
    const sent=repairArguments(name,a).args;
    const moved=movedFinishReplay(store.db,a.request_id,a.claim_id,principal.subject,worker,
      {outcome:sent.outcome,summary:sent.summary,result:sent.result,failureType:sent.failure_type,artifactIds:sent.artifact_ids});
    if(moved) return moved;
  }
  const named=a;
  // A release that handed the job on is repeated by a worker the job no longer names; its own receipt still answers it.
  const releasedBefore=name==='release'&&typeof a?.request_id==='string'&&store.hasOwnRelease(a.request_id,a.claim_id,principal.subject,worker);
  if(a&&typeof a==='object') {
    if(typeof a.request_id==='string'&&!releasedBefore&&!(name==='get'&&isAgentMessageId(a.request_id))&&!store.mayAct(worker,a.request_id)) a={...a,request_id:absentId};
    if(typeof a.message_id==='string'&&!store.mayAct(worker,a.message_id)) a={...a,message_id:absentId};
  }
  const repaired=repairArguments(name,a);
  a=repaired.args;
  validate(name,a,registryDefinition??undefined);
  if(oauth) needScope(principal,scopeFor(name));
  // Amendment 13: a safety refusal counts also from a run that has ended. Read by the ID as sent: the job is already hidden
  // above from a worker that no longer has it.
  const refusedLate=lateRefusalCall(name,named,principal);
  if(refusedLate) return refusedLate;
  if(disabled.has(name)&&!workspaceHost.available) throw confinedWorkspaceUnavailable();
  if(disabled.has(name)&&!(workspaceEnabled&&workerWorkspaceAllowed(worker,a?.request_id))) throw new Error(refusalText('capability_not_enabled',`Tool ${name} needs workspace tools, which are not enabled for this worker.`));
  if(a.request_id===absentId&&disabled.has(name)) throw new Error('assignment not found');
  const subject=principal.subject,connectionId=principal.builtin?(principal.connection_id??''):null;
  const strictJob=typeof a.request_id==='string'&&store.isProtocolJob(a.request_id);
  if(strictJob&&catalogProfile!=='protocol-v0') throw new Error('protocol jobs require DALAN_CATALOG_PROFILE=protocol-v0');
  if(strictJob)store.assertProtocolAvailable(a.request_id);
  sweepExpired();
  if(name==='claim'||name==='list_pending')store.sweepStaleLeases(20,{handoffsOnly:true,worker});
  // Strict commands validate authority, replay and revision in their transaction.
  // The legacy implicit touch would mutate activity before a rejected CAS.
  const touchedLease=!strictJob&&name!=='release'&&name!=='get'&&!(name==='ask_question'&&typeof a.request_id==='string'&&typeof a.claim_id==='string'&&store.parkedClaim(a.request_id,a.claim_id))&&typeof a.request_id==='string'&&typeof a.claim_id==='string'&&store.hasAssignment(a.request_id)
    ? store.touchClaim(a.request_id,a.claim_id,subject,worker,connectionId) : false;
  if(typeof a.request_id==='string') phaseTrace.action({requestId:a.request_id,tool:name,subject});
  // Workspace tools (every one, reads included) refuse any caller but the live holding connection. Native jobs skip the implicit
  // touch above, so this is their only check; legacy jobs get a second, post-await check. It runs synchronously right before
  // the tool body, after the tool's last await, so no revoke can land between the check and the write.
  const workspaceFence=()=>{
    if(typeof a.claim_id!=='string'||typeof a.request_id!=='string')return;
    if(name==='finish')store.assertWorkerFinishNotRevoked(a.request_id,a.claim_id,subject,worker,connectionId);
    store.assertWorkerConnection(a.request_id,a.claim_id,subject,worker,connectionId);
  };
  const workspaceScopeFence=requestId=>{
    if(!workspaceEnabled||!workerWorkspaceAllowed(worker,requestId))
      throw new Error(refusalText('capability_not_enabled','The current worker profile does not grant workspace access for this job.'));
  };
  const workspaceCleanupFence=(requestId,claimId)=>()=>{
    workspaceScopeFence(requestId);
    workspace.assertCleanupAuthority(requestId,claimId,subject,worker,connectionId,name);
  };
  const commandContext=(operation,args)=>{
    if(!strictJob) return undefined;
    if(typeof a.command_key!=='string'||!a.command_key.length||a.command_key.length>512) throw new Error('command_key required for protocol job');
    if(!Number.isSafeInteger(a.expected_revision)||a.expected_revision<0) throw new Error('expected_revision required for protocol job');
    return {key:a.command_key,revision:a.expected_revision,operation,args,...(a.epoch===undefined?{}:{epoch:a.epoch})};
  };
  switch(name) {
    case 'list_tools': store.markWorkerExposure(worker,'list_tools'); return toolRegistry.listTools(worker);
    case 'call_tool_read': case 'call_tool_write': {
      // W1-20: the Store commits the disclosure mark before the tool is used (the live grant may expire or be revoked afterwards).
      store.markWorkerExposure(worker,name);
      // The registry owns policy: grants, class match, argument validation, rate limits and audit.
      return (await toolRegistry.callTool({worker,tool:a.tool,class:name==='call_tool_read'?'read':'write',args:a.arguments,schema_hash:a.schema_hash,idempotency_key:a.idempotency_key,context:principal})).result;
    }
    case 'list_pending': {
      const generation=requirePollGeneration(pollGeneration(principal));
      // Record the executor's own report first, so a handoff or batch offer made by this same poll sees it.
      if(a.readiness!==undefined&&executorReadiness) store.recordExecutorReadiness(worker,connectionId,a.readiness);
      const waited_ms=await waitForPending(principal,a,signal);
      // A revoke or a replacement can land while this call waits: nothing queued since may reach the ended sign-in.
      if(signInEnded(principal)) throw new Error('connection inactive');
      // R-33d: a caller whose connection dropped during the wait is gone; it is not credited with a poll.
      const handoff=w1Live()?handOffOnPoll(principal,connectionId,signal):await handOffOnPollLegacy(principal,connectionId,a.free_slots,signal),handed=handoff?.grant;
      const departed=!!signal?.aborted;
      const replayed=handoff?.replay?{handoff_replays:[handoff.replay]}:{};
      // A worker that asks with a free place and nothing of its own to start may take one job that another has left unstarted.
      if(!departed&&!handed&&!handoff?.replay&&a.free_slots!==0&&!quiescing()&&!store.paused()) {
        const idle=()=>{
          const room=store.batchClaimRoom(subject,worker,redeliveryLimits.laneCapacity,claimCapacity,hintGeneration(principal));
          return room.available>0&&!room.ready.length;
        };
        // A job that cannot be passed on must not keep the worker from its own list.
        try { const taken=takeWaiting(store,worker,idle); if(taken) log({kind:'waiting_job_taken',request_id:taken,worker}); }
        catch(error) { log({kind:'waiting_job_take_failed',worker,error:String(error?.message).slice(0,200)}); }
      }
      const {free_lanes,worker_max_claims,reserved_request_id}=store.laneState(subject,worker,redeliveryLimits.laneCapacity,claimCapacity,hintGeneration(principal));
      const pickup=batchClaimProfile?batchRoom(principal,a.free_slots,handed||handoff?.replay?1:0):null;
      const pickupIds=pickup?new Set(pickup.ready.slice(0,maxBatchPull).map(row=>row.request_id)):null;
      const inbox={};
      const assignments=store.listPending(worker,{pickupIds,generation,workerPoll:true,inbox});
      const resumable=new Set(assignments.filter(item=>item.resume).map(item=>item.request_id));
      const policy_work=policyPage(worker);
      if(!departed) {
        store.recordCompletedPoll(subject,worker);
        store.recordListed(assignments,pickup?.next??free_lanes+Number(!!reserved_request_id),worker,!quiescing());
        phaseTrace.listed(assignments.map(x=>x.request_id));
      }
      const hint=store.claimHint(worker),baseGuidance=hint===null?listGuidance:hintGuidance(hint);
      const resumeGuidance=workers.workers.get(worker)?.guidance==='resume'?`${baseGuidance} ${resumeNudge(store.resumeIdleMs()||undefined)}`:baseGuidance;
      // R-33: a long poll that came back empty is the end of a chat worker's turn, not a reason to poll again at once.
      const waitGuidance=waited_ms>0&&!assignments.length?`${resumeGuidance} ${emptyWaitGuidance}`:resumeGuidance;
      // Said when the agent has nothing else to read here, and beside an answer from its owner.
      const guidance=notifyAdvertised&&!principal.lender&&(!assignments.length||assignments.some(item=>item.in_reply_to))?`${waitGuidance} ${tellOwnerGuidance}`:waitGuidance;
      // Say outright whether a claim would be accepted now: a worker that once saw a pause refusal must not keep listing without claiming.
      const claims_accepted=!quiescing()&&!store.paused();
      if(!departed) store.recordPickupPoll({worker,freeSlots:a.free_slots});
      if(!departed&&batchClaimProfile&&a.free_slots!==undefined)
        store.recordOrdinaryRewakeCapacity({worker,subject,connectionId:principal.connection_id,freeLanes:a.free_slots,accepting:claims_accepted});
      // Only reuse the already-computed offer for this worker/subject. Exclude
      // hosted estimates and never change a poll result if reporting fails.
      if(!departed&&workerIdle&&workers.workers.has(worker)&&principal.scopes.has('dalan.work')) {
        try {
          const source=connectionId?createHmac('sha256',workerIdleSourceKey)
            .update(JSON.stringify([subject,connectionId])).digest('hex'):'unbound';
          const known=!!connectionId&&claims_accepted&&Number.isInteger(a.free_slots)&&pickup!==null;
          workerIdle.observe(worker,{at:store.nowMs(),source,state:known?(pickup.next>0?'idle':'not_idle'):null});
        } catch { /* reporting is not an admission or dispatch input */ }
      }
      const next=claims_accepted&&!batchClaimProfile?store.nextQueued(free_lanes,null,worker,{reservedId:reserved_request_id??null,generation}):{};
      const claimsNote=claims_accepted?'':quiescing()?restartQuiesceText:'Claims are paused (temporary): do not claim now; call list_pending again later and claim once claims_accepted is true.';
      const empty=!batchClaimProfile&&claims_accepted&&!handed&&!handoff?.replay&&!policy_work.items.length&&
        !assignments.some(item=>item.kind==='assignment')&&!next.next_queued?.length;
      return {assignments,policy_work,attention:store.attention(subject,worker,generation,resumable),unread_by_kind:inbox.unread===undefined?store.unreadByKind(worker):{message:inbox.unread},free_lanes,...(handed?{handoff_claims:[handed]}:{}),...replayed,...(worker_max_claims===undefined?{}:{worker_max_claims}),claims_accepted,...(claims_accepted&&reserved_request_id?{reserved_request_id}:{}),...(claims_accepted?next:{next_action:claimsNote}),guidance:empty&&!(waited_ms>0)?'No ready queued work; call list_pending again later.':guidance,...(waited_ms===null?{}:{waited_ms})};
    }
    case 'claim': {
      if(Object.hasOwn(a,'next')) {
        const claimant=str(a.claimant,'claimant',128);
        const lanes=()=>store.laneState(subject,worker,redeliveryLimits.laneCapacity,claimCapacity,hintGeneration(principal)).free_lanes;
        const {available}=store.batchClaimRoom(subject,worker,redeliveryLimits.laneCapacity,claimCapacity,hintGeneration(principal));
        const {claims,retry,acquisition_receipt}=await store.claimBatch({next:a.next,available,worker,subject,connectionId,claimant,acquisitionId:a.acquisition_id,leaseMs:a.lease_ms,heartbeatMs:a.heartbeat_ms,runTimeoutMs:a.run_timeout_ms},
          (request_id,acquisition_id,mode,cap)=>signal?.aborted?null:tool('claim',{request_id,claimant,acquisition_id,...(a.lease_ms===undefined?{}:{lease_ms:a.lease_ms}),...(a.heartbeat_ms===undefined?{}:{heartbeat_ms:a.heartbeat_ms,run_timeout_ms:a.run_timeout_ms})},principal,notifyMeta,signal,mode,null,null,cap));
        return {claims,...(retry?{retry:true}:{}),...(acquisition_receipt?{acquisition_receipt}:{}),free_lanes:lanes()};
      }
      const requestId=id(a.request_id),claimant=str(a.claimant,'claimant',128);
      return await runRecoverableClaim(async mark=>{
        const ctx=commandContext('claim',{claimant,acquisition_id:a.acquisition_id??null,lease_ms:a.lease_ms??null}),row=store.get(requestId),held=row.claim?.state==='active'?row.claim:null,retry=holdsLiveGrant(worker,requestId,claimant,subject,a.acquisition_id);
        if(!retry)assertRepoAllowed(worker,row.assignment);
        const needsWorkspace=workspaceEnabled&&(row.assignment.execution_scope==='implementation'||row.assignment.output_paths?.length);
        let workspaceAllowed=null;
        store.refuseExpired(requestId);
        // Retry a successful claim without a new remote dependency, and skip it for a live rival claim that the Store will refuse.
        // A fresh claim, a claim after abandon and an expired-lease takeover are each a new admission. The Store
        // still validates claimant, subject, lease, cancellation and capacity atomically.
        const admission=!store.paused()&&(row.status==='queued'||row.status==='claimed'&&held&&!(held.claimant===claimant&&held.subject===subject)&&store.leaseExpired(held));
        let preflight=null;
        if(admission) {
          if(!retry) store.requireRepositoryReady(row.assignment,worker);
          try {
            preflight=await preflightPR(row.assignment);
            if(preflight) store.clearPrClaimMismatch(requestId,preflight);
          }
          catch(error) {
            if(error.prHeadMismatch&&store.recordPrClaimMismatch(requestId,error.prHeadMismatch)) notifyStalePrCancellation(requestId);
            throw error;
          }
        }
        if(!retry) {
          assertRepoAllowed(worker,row.assignment);
          // Resolve an optional workspace grant after remote preflight but before claim acquisition. A broken
          // profile cannot leave a live claim behind when response enrichment fails, and an exact retry does
          // not depend on the current profile because it adds no workspace authority.
          if(needsWorkspace) workspaceAllowed=workerWorkspaceAllowed(worker,requestId);
        }
        const prior=store.db.prepare('SELECT * FROM claims WHERE request_id=?').get(requestId);
        if(prior&&store.leaseExpired(prior)&&(!strictJob||store.protocolRevision(requestId)===ctx.revision)) await workspace?.quiesce(requestId);
        // Store revalidates after the await: a concurrent claimant may have won.
        // Built-in mode only: re-check inside the claim transaction that the
        // claimant's own connection is still live. The token was verified before
        // the awaited preflight/quiesce above, so a revoke in between must not
        // admit the claim. External-OAuth principals pass null and are unchanged.
        const idleLease=a.heartbeat_ms===undefined?a.lease_ms:store.promisedHeartbeatLeaseMs(worker,a.heartbeat_ms,a.lease_ms);
        // A strict claim's identity holds what the worker asked for, so a repeat matches even after the owner's limit changed.
        const claimContext=ctx&&a.heartbeat_ms!==undefined?{...ctx,requestedLeaseMs:Math.min(a.heartbeat_ms*3,a.lease_ms??store.limits.leaseMs)}:ctx;
        assertNewWorkOpen();
        mark('grant_transaction');
        const claimed=store.claim(requestId,claimant,subject,claimCapacity,preflight,worker,a.acquisition_id,idleLease,claimContext,principal.builtin?(principal.connection_id??''):null,batchMode,a.run_timeout_ms,handoffStartMs,runCap,exchange,handoffReservation);
        mark('prepare_reply');
        const grant=store.db.prepare('SELECT * FROM claims WHERE request_id=?').get(requestId);
        if(!retry) phaseTrace.claimed({requestId,worker,subject,claimId:claimed.claim_id,handoff:String(a.acquisition_id??'').startsWith(HANDOFF_ACQUISITION_PREFIX),
          pickup:principal.builtin&&principal.connection_id&&workerRelease.matchesCurrent(principal,notifyMeta?.[releaseMetadataKey])?
            {releaseId:workerRelease.metadata.release_id,connectionId:principal.connection_id}:null,createdAt:store.db.prepare('SELECT created_at FROM assignments WHERE request_id=?').get(requestId)?.created_at});
        const {free_lanes,queued,reserved_request_id}=store.laneState(subject,worker,redeliveryLimits.laneCapacity,claimCapacity,hintGeneration(principal));
        const recovery=store.workerRecovery(requestId,claimed.claim_id,subject,worker,principal.builtin?(principal.connection_id??''):null);
        return withAvailableChecks({...briefSize(claimed.assignment),...claimed,...(recovery?.checkpoint||recovery?.predecessor||recovery?.handback_note?{recovery}:{}),lease_ms:store.claimLeaseMs(grant),...runCapFields(grant),...(grant.run_timeout_ms==null?{}:{
          heartbeat_interval_ms:Math.max(1,Math.floor(store.claimLeaseMs(grant)/3)),
          run_deadline_at:new Date(Date.parse(grant.claimed_at)+grant.run_timeout_ms).toISOString()
        }),lease_expires_at:claimed.lease_expires_at??store.leaseExpiresAt(grant),queued_after_claim:queued,free_lanes,...store.nextQueued(free_lanes,requestId,worker,{reservedId:reserved_request_id??null,generation:hintGeneration(principal)}),guidance:`${claimed.guidance} ${store.claimHint(worker)===null?(batchClaimProfile?claimMoreGuidance:plainClaimGuidance(free_lanes,queued)):hintMoreGuidance(store.claimHint(worker))}${checkpointHint(strictJob)}`},true,worker,subject,workspaceAllowed,connectionId);
      },{acquisitionId:!batchMode&&!strictJob?a.acquisition_id:null,inspect:()=>claimObservation(a,principal)});
    }
    case 'renew_claim': {
      if(!strictJob) throw new Error('renew_claim requires a protocol job');
      return store.renewClaim(id(a.request_id),id(a.claim_id,'claim_id'),a.lease_ms,commandContext('renew',{leaseMs:a.lease_ms}),subject,worker,connectionId);
    }
    case 'get': {
      const requestId=id(a.request_id);
      if(isAgentMessageId(requestId)) return {kind:'message',message:ownMessage(requestId,worker)};
      if(!store.hasAssignment(requestId)) return {kind:'message',message:store.getMessage(requestId,worker)};
      const status=store.workerStatusRow(requestId);
      if(status.status==='queued') store.requireRepositoryReady(status.assignment,worker);
      // The accepted witness is private to the current exact holder, not to a
      // worker name, a rotated connection or a historical/status-only read.
      const visibleAdmission=(row,grant)=>{
        if(row.cancellation_requested||store.parkedClaim(requestId,grant.claim_id)||store.workerRunCapEnded(grant))return {};
        return {admission_record:readAdmissionRecord(store.db,requestId,{worker:true})};
      };
      // A worker that reads by request ID alone means the live claim it holds itself; without that, it would not see its job's notes or
      // that it opens the pull request. The grant check below still binds subject, worker and connection. Such a read cannot be told from a delayed one, so it records no claim activity.
      const claimId=a.claim_id??(strictJob?undefined:status.claim?.claim_id);
      const projected=projectWorkerStatus(store,status,{claimId,subject,worker,connectionId},grant=>{
        const touched=!strictJob&&a.claim_id?store.touchClaim(requestId,grant.claim_id,subject,worker,connectionId):false;
        const row=store.get(requestId);
        const recovery=store.workerRecovery(requestId,grant.claim_id,subject,worker,connectionId);
        const pendingCheck=store.db.prepare("SELECT id FROM check_jobs WHERE request_id=? AND status='running' AND claim_id=? ORDER BY started_at DESC LIMIT 1").get(requestId,grant.claim_id);
        const inputView=store.requesterTextForWorker(row,{worker,subject,connection:connectionId,claim_id:grant.claim_id});
        const quiet=strictJob?[]:store.quietHeldJobs(subject,worker,connectionId,requestId);
        return {...briefSize(inputView.assignment),...withAvailableChecks(inputView,true,worker,subject,null,connectionId),
          ...visibleAdmission(row,grant),holds_your_slot:true,uses_your_lane:true,...(recovery?{recovery}:{}),
          ...(!store.isProtocolJob(requestId)?{question_limit:store.questionLimit(requestId)}:{}),
          ...store.workerGetHeartbeat(row,worker,subject,grant.claim_id),
          ...store.workerGetLease(requestId,worker,subject,a.claim_id,connectionId,touched),
          checks_pending:!!pendingCheck,...(pendingCheck?{check_run_id:pendingCheck.id,reason:'checks_running'}:{}),
          ...pinnedSourceReply(row,principal,connectionId,a),
          ...(quiet.length?{also_held:quiet}:{}),
          guidance:`${store.guidanceFor(worker,row.assignment,grant.claim_id)} ${BRIEF_SIZE_GUIDANCE}`+checkpointHint(strictJob)+questionHint(strictJob)+(quiet.length?
            ` You also hold ${quiet.length===1?'a job':`${quiet.length} jobs`} with no sign of work for 5 minutes: ${quiet.slice(0,8).join(', ')}. If nobody works on ${quiet.length===1?'it, go on with it':'them, go on with them'} first or call release.`:'')+(pendingCheck?
            ` A bridge check is still running for this claim (check_run_id ${pendingCheck.id}). Poll workspace_result for its result, or call finish now: finish stores your report once and records a check that has not ended as not run. Do not keep polling get.`:'')};
      });
      if(projected.holds_your_slot===true)return projected;
      const slot=store.workerSlotFacts(status,worker,subject);
      // Slot ownership is a status fact about the caller's own live claim; it carries no claim data and no private response.
      return {...projected,...(store.cancelledBySender(requestId,subject,worker)?{cancelled_by_sender:true}:{}),holds_your_slot:slot.holds_your_slot,uses_your_lane:slot.uses_your_lane,
        claim_lease:a.claim_id?{mode:'not_current',renewed:false}:{mode:'request_only'},guidance:slot.holds_your_slot?
          'Status only: this read does not prove a current grant. Do not use another claim ID.':slot.slot_note};
    }
    case 'ack_message': {const message=store.ackMessage(id(a.message_id,'message_id'),worker);log({kind:'message_acknowledged',message_id:message.message_id});return {kind:'message',message};}
    case 'progress': {
      const requestId=id(a.request_id),note=str(a.note,'note',4096),claimId=id(a.claim_id,'claim_id');
      let dispatchClaim;
      if(note.startsWith('dispatched_at=')) {
        try { dispatchClaim=store.db.prepare('SELECT claimed_at,last_progress_at FROM claims WHERE request_id=? AND claim_id=?').get(requestId,claimId); }
        catch { /* Telemetry never changes a tool result. */ }
      }
      const beforeProgress=!strictJob?store.liveHeldClaim(requestId,claimId,subject,worker):null;
      const receipt=store.progress(requestId,claimId,note,subject,a.blocker===true,worker,null,commandContext('progress',{note,blocker:a.blocker===true}),connectionId,validateNoteAckBatch(a.note_acks));
      if(dispatchClaim?.last_progress_at===null) {
        try { phaseTrace.progress({requestId,claimId,claimedAt:dispatchClaim.claimed_at,first:true,note}); }
        catch { /* Telemetry never changes a tool result. */ }
      }
      notifyAttachedWaiter(requestId);
      const lease=!strictJob?store.workerGetLease(requestId,worker,subject,claimId,connectionId,touchedLease):{};
      if(beforeProgress&&lease.claim_lease?.lease_expires_at>store.leaseExpiresAt(beforeProgress))lease.claim_lease.renewed=true;
      return {...receipt,...lease,...repaired.marks};
    }
    case 'checkpoint': {
      if(strictJob) throw new Error('checkpoint is not available for revisioned protocol jobs');
      const requestId=id(a.request_id),claimId=id(a.claim_id,'claim_id');
      const note='CHECKPOINT v1: '+JSON.stringify({key:a.key,summary:a.summary,artifact_ids:a.artifact_ids??[]});
      const receipt=store.progress(requestId,claimId,note,subject,false,worker,null,undefined,connectionId);
      notifyAttachedWaiter(requestId);
      return workspace.holdsUploadedPatch(requestId,a.artifact_ids)?withPullRequestReminder(receipt,requestId,claimId,worker):receipt;
    }
    case 'release': {
      if(strictJob) throw new Error('release is not available for revisioned protocol jobs');
      const requestId=id(a.request_id),claimId=id(a.claim_id,'claim_id');
      // As for a finish: the copy the move needs is made while the server answers other calls.
      if(a.end_context?.detail!=='refused') await store.readyMove(requestId,claimId,worker);
      const receipt=store.releaseWorkerClaim(requestId,claimId,a.epoch,a.note,{subject,worker,connectionId,endContext:a.end_context});
      // The release may carry the worker's own question, or be the point where Dalan has something to say or ends the job.
      if(!receipt.duplicate) notifyAttachedWaiter(requestId);
      return receipt;
    }
    case 'ask_question': {
      const requestId=id(a.request_id),question=str(a.question_id,'question_id',128),text=str(a.text,'text',4096),purpose=questionPurpose(a.purpose),receipt=store.askQuestion(requestId,id(a.claim_id,'claim_id'),question,text,subject,worker,commandContext('ask_question',{question,text,...(purpose==='clarification'?{}:{purpose})}),connectionId,purpose);
      notifyAttachedWaiter(requestId);
      // Human-only input stays in the authorized inbox. Owner-thread alerts also
      // start model turns, so they must not carry this question as a second route.
      // v3 W2.3 / V2-85: the worker is told the limit and what remains, counted exactly as the refusal counts.
      const advertised=receipt&&typeof receipt==='object'?store.advertisedQuestionLimit(requestId):null;
      return advertised?{...receipt,question_limit:advertised}:receipt;
    }
    case 'consume_answer': return store.consumeAnswer(id(a.request_id),id(a.claim_id,'claim_id'),str(a.question_id,'question_id',128),subject,worker,commandContext('consume',{question_id:a.question_id}),connectionId);
    case 'finish':
      { const requestId=id(a.request_id),claimId=id(a.claim_id,'claim_id');
        // An uploaded change that was applied for this call. If the call does not store a report, the change goes back out, so the same call can come again.
        let adoption=null;
        const takeBack=()=>{
          if(!adoption?.adopted||adoption.already) return;
          let undone=false;try { undone=workspace.undoAdoptedPatch(adoption); } catch { /* logged below */ }
          if(!undone) log({kind:'upload_adopt_not_undone',request_id:requestId});
        };
        try {
        const finishClaim=store.assertFinishClaim(requestId,claimId,subject,worker,{finishing:true});
        // A replaced or revoked connection learns connection_not_live before any question or artifact error. Read-only; expired and foreign claims return early.
        workspaceFence();
        const finishFence=()=>store.assertFinishConnection(requestId,claimId,subject,worker,connectionId,{finishing:true});
        finishFence();
        // A finish that may pass the job on waits for the next worker's copy of the repository here, not inside the write.
        if(finishEnds(store.db,requestId,{outcome:a.outcome,reason:blockedReportReason(a.summary),failureType:a.failure_type,patched:false})) {
          await store.readyMove(requestId,claimId,worker);
          finishFence();
        }
        const findExisting=()=>store.db.prepare("SELECT json_extract(workspace_evidence,'$.worker_pin_checks') pins FROM reports WHERE request_id=?").get(requestId);
        const existing=findExisting();
        // Reject no-output envelopes before withdrawal, checks, artifact capture or other mutations.
        // Historical exact repeats still take the stored-result comparator in Store.finish.
        if(!existing) checkFinishResult(a.result,a.summary,{allowExplicitEmpty:finishAllowsEmpty(a.outcome)});
        const workerUsage=parseFinishUsage(a.usage,existing,redactOutput);
        store.applyFacadeWithdrawal(requestId);
        const request=existing?null:store.assignmentMetadata(requestId);
        const ctx=commandContext('finish',{artifact_ids:a.artifact_ids??[]});
        let captureEvidence=null,workerWorkspaceEnabled=false,pendingIntake=null,attachments=null;
        const workerRuns=parseWorkerRuns(a.runs,a.run_limit,redactOutput), workerSession=parseWorkerSession(a.session,store.nowMs());
        const hasWorkerPin=workerRuns.runs.some(run=>run.source_pin);
        const pinsOf=report=>report?JSON.parse(report.pins??'[]'):undefined;
        const priorPins=pinsOf(existing);
        const pinChecks=hasWorkerPin||priorPins?.length?boundWorkerPinChecks(workerRuns.runs,{
          request,requestId,claimId,worker,previous:priorPins,
        }):[];
        if(!existing) {
          store.assertQuestionsResolved(requestId,claimId,a.outcome);
          const pagedRead=request.assignment.paged_read_scope===true;
          if(pagedRead&&a.artifact_ids?.length) throw new Error('paged read scope does not support artifacts');
          const needsWorkspace=workspaceEnabled&&(a.artifact_ids?.length||request.assignment.execution_scope==='implementation'||request.assignment.output_paths?.length);
          const assignmentNeedsWorkspace=request.assignment.execution_scope==='implementation'||request.assignment.output_paths?.length;
          const requiredWorkspaceEvidence=!!(a.artifact_ids?.length||request.assignment.output_paths?.length);
          if(needsWorkspace) {
            try { workerWorkspaceEnabled=workerWorkspaceAllowed(worker,requestId); }
            catch(error) {
              if(error.destination?.error!=='destination_configuration_invalid') throw error;
              if(requiredWorkspaceEvidence||assignmentNeedsWorkspace&&hasWorkspaceFinishEvidence(requestId)) throw error;
              // A failed optional policy read may fall back only when finish has no workspace state, checks,
              // artifacts, output paths, or explicitly requested artifacts. Store.finish still enforces the claim.
            }
          }
          if(a.artifact_ids?.length) {
            if(!workerWorkspaceEnabled) throw new Error(refusalText('capability_not_enabled','Artifacts (workspace tools) are not enabled for this worker.'));
            if(request.status==='claimed') {
              if(ctx?.epoch!==undefined&&ctx.epoch!==finishClaim.epoch) throw new Error('stale_authority');
              if(ctx&&ctx.revision!==store.protocolRevision(requestId)) throw new Error('revision_conflict');
              attachments=workspace.pinFinishAttachments(requestId,claimId,a.artifact_ids,{strict:strictJob});
            } else {
              try { store.assertSealedArtifacts(requestId,claimId,a.artifact_ids); }
              catch { throw finishAttachmentUnavailable(); }
            }
          }
          if(workerWorkspaceEnabled) await workspace.makeRoom(requestId);
          // Recheck after the last await. The evidence capture below runs inside the finish transaction, after finishOnce's own
          // connection check, so a patch artifact is never committed for a holder that lost the connection.
          finishFence();
          if(workerWorkspaceEnabled) workspaceScopeFence(requestId);
          // A held native epoch past its deadline only reports: no check runs and no uploaded patch is applied, since either
          // would act under a grant that ended at the deadline (v3:195). The finish transaction still snapshots the worktree.
          if(workerWorkspaceEnabled&&request.status==='claimed'&&(a.outcome==='completed'||a.outcome==='blocked')&&!store.heldNativeEpoch(requestId,claimId)) {
            // A worker that sent its change as an uploaded file gets it applied here, so checks and the stored patch see it.
            let adoptionError=null;
            if(attachments) workspace.verifyFinishAttachments(attachments,{bytes:false});
            try { adoption=workspace.adoptUploadedPatch(requestId,claimId,subject,worker,a.artifact_ids??[],attachments); }
            catch(error) {
              if(error.code==='finish_attachment_unavailable'||error.code==='patch_artifact_mismatch') throw error;
              adoptionError=error; log({kind:'upload_adopt_failed',request_id:requestId,reason:safeDiagnostic(error?.message,200)});
            }
            // A completed report must not name an uploaded diff the bridge could not apply: checks would run on the base, and owner
            // apply would later write that upload unchecked (v3:163 P7). A blocked report is stored; the progress note says why.
            const notAdopted=uploadedPatchRefusal(a.outcome,adoption,adoptionError);
            if(notAdopted) throw new Error(notAdopted);
            finishFence();
            workspaceScopeFence(requestId);
            // The wait for a check is bounded for every job. Host readiness never holds intake (v3 W5.3 item 2).
            const pending=await workspace.checkBeforeFinish(requestId,claimId,subject,worker,{outcome:a.outcome,deferPending:true,connectionId});
            finishFence();
            workspaceScopeFence(requestId);
            if(pending?.checks_pending&&store.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(requestId)?.status==='claimed') {
              store.assertFinishClaim(requestId,claimId,subject,worker,{finishing:true});
              // A busy host or a check still running is not a failed worker: store the report now, once.
              // A proved busy no-start keeps its exact host_busy label; otherwise the Store's own check
              // facts name the check not run. Slot release still waits for verified stop of every check.
              pendingIntake={busy:workspace.busyFinishAttempt(pending)};
            }
          }
          // A job bound to a local attachment always snapshots: the bridge builds its result envelope from the workspace.
          if(workerWorkspaceEnabled&&request.status==='claimed'&&(request.assignment.execution_scope==='implementation'||request.assignment.output_paths?.length||hasLocalAttachment(store.db,requestId))) {
            captureEvidence=onRollback=>pendingIntake?.busy
              ?workspace.snapshotBusyFinishInTransaction(requestId,claimId,subject,worker,a.artifact_ids??[],pendingIntake.busy,onRollback,attachments)
              :pendingIntake?workspace.snapshotPendingFinishInTransaction(requestId,claimId,subject,worker,onRollback)
                :workspace.snapshotInTransaction(requestId,claimId,subject,worker,onRollback);
          }
          if(!pagedRead&&request.status==='claimed'&&request.assignment.execution_scope==='read-only') {
            const archiveWorkspace=workspace??new Workspace(store,false),snapshot=captureEvidence;
            captureEvidence=onRollback=>{
              const base=snapshot?snapshot(onRollback):null;
              const archive=captureOwnerReportArtifact(store,archiveWorkspace,{requestId,claimId,outcome:a.outcome,summary:a.summary,result:a.result,onRollback});
              return archive?{...(base??{}),owner_report_artifact:archive}:base;
            };
          }
        }
        if(!existing) {
          const capture=captureEvidence;
          captureEvidence=onRollback=>{
            store.recordWorkerRuns(requestId,claimId,workerRuns);store.recordWorkerSession(worker,subject,workerSession);store.recordWorkerUsage(requestId,claimId,workerUsage);
            const snapshot=()=>capture?.(onRollback)??null;
            const evidence=attachments&&!pendingIntake?.busy?workspace.captureFinishAttachments(attachments,snapshot):snapshot();
            return pinChecks.length?{...evidence,worker_pin_checks:pinChecks}:evidence;
          };
        }
        // A concurrent finish may have committed during workspace awaits.
        // Only its original pin evidence is eligible for exact replay.
        if(request?.execution==='worker') {
          const committed=pinsOf(findExisting());
          if(committed&&(committed.length||hasWorkerPin))
            boundWorkerPinChecks(workerRuns.runs,{requestId,claimId,worker,previous:committed});
        }
        const storeFinish=()=>{
          const result=a.result===''&&finishAllowsEmpty(a.outcome)?'':str(a.result,'result',256*1024);
          return store.finish(requestId,claimId,a.outcome,str(a.summary,'summary',4096),result,subject,null,worker,ctx,captureEvidence,connectionId,a.artifact_ids??[],validateNoteAckBatch(a.note_acks),a.failure_type);
        };
        let receipt;
        try { receipt=storeFinish(); }
        catch(error) {
          if(!pendingIntake?.busy||error.code!=='busy_finish_intake_fenced') throw error;
          // The busy result is not a proved no-start for this exact candidate. That fences only the
          // host_busy label, never intake: the rolled-back attempt is retried once as a pending finish.
          pendingIntake.busy=null;
          receipt=storeFinish();
        }
        if(receipt.deferred) takeBack();
        adoption=null;
        traceBridge('finish',{requestId,claimId,receipt,outcome:a.outcome,session:workerSession});
        if(receipt.deferred||receipt.moved) return {...receipt,...repaired.marks};
        if(crashAt('after_report_persistence',a.request_id)) process.exit(73);
        if(!receipt.duplicate&&!receipt.late) desktopResultNotice.nudge();
        notifyAttachedWaiter(requestId);
        if(repaired.marks.summary_derived||repaired.marks.summary_truncated) log({kind:'finish_summary_repaired',request_id:requestId,...repaired.marks});
        // A losing/withdrawn/deferred finish never creates a materialization or
        // retains a preliminary patch. Only the already-committed report qualifies.
        // A bound job's candidate is the input commit plus the delta; the owner verifies it, so no published-base materialization runs.
        const materializing=!receipt.duplicate&&!receipt.late&&workerWorkspaceEnabled&&
          request?.assignment?.execution_scope==='implementation'&&!hasLocalAttachment(store.db,requestId)
          ? workspace.scheduleCommittedMaterialization(requestId,receipt.receipt_id):null;
        if(materializing) void materializing.catch(()=>log({kind:'materialized_candidate_unavailable',request_id:requestId}))
          .finally(()=>{ cleanupFinishedWorkspace(requestId); deliverSettledResult(requestId); });
        else {
          // The workspace is absent when worker workspaces are disabled; the
          // committed obligation is still settled through the store.
          if(!receipt.duplicate&&!receipt.late)
            store.transaction(()=>settleVerificationWithoutRun(store.db,requestId,receipt.receipt_id,
              'verification_materialization_not_scheduled',store.stamp()));
          cleanupFinishedWorkspace(requestId);
          deliverSettledResult(requestId);
        }
        // Say what was recorded for the pending check. A protocol receipt keeps its own shape.
        const recorded=pendingIntake&&!strictJob&&!receipt.duplicate&&!receipt.late?store.db.prepare(`SELECT json_extract(fields,'$.verification.state') state,
          json_extract(fields,'$.verification.reason') reason FROM delegated_results WHERE report_id=?`).get(receipt.receipt_id):null;
        return finishReply({...receipt,...repaired.marks,...(recorded?.state?{verification_state:recorded.state,
          ...(recorded.reason?{verification_reason:recorded.reason}:{})}:{})},{principal,requestId,claimId,outcome:a.outcome,signal});
        } catch(error) { takeBack();throw error; }
      }
    case 'list_files': case 'read_file': {
      const requestId=id(a.request_id),claimId=id(a.claim_id,'claim_id');
      const fence=workspaceCleanupFence(requestId,claimId);
      await workspace.makeRoom(requestId,fence);
      fence();
      return name==='list_files'
        ?workspace.list(requestId,claimId,subject,a.path,a.limit??200,worker,a.cursor)
        :workspace.read(requestId,claimId,subject,a.path,a.start_line??1,a.max_lines??200,worker);
    }
    case 'apply_patch': {
      const requestId=id(a.request_id),claimId=id(a.claim_id,'claim_id');
      const fence=workspaceCleanupFence(requestId,claimId);
      await workspace.prepareMutation(requestId,claimId,subject,worker,connectionId,{patch:a.patch},fence);
      fence();
      let patchResult;
      try {
        patchResult=await workspace.apply(requestId,claimId,subject,a.patch,worker,connectionId);
      } catch(error) {
        // If authority changed during the attempt, do not attach evidence to the successor.
        try {store.recordPatchAttempt(requestId,claimId,'rejected',error?.message,subject,worker,connectionId);}
        catch(recordError) {log({kind:'patch_attempt_not_recorded',request_id:requestId,reason:safeDiagnostic(recordError?.message,120)});}
        throw error;
      }
      const rejected=patchResult?.error||patchResult?.ok===false;
      // The patch is already applied (or refused). If authority changed while it ran, the record is refused; never turn that into an error for a patch that did apply.
      try {
        store.recordPatchAttempt(requestId,claimId,rejected?'rejected':'applied',
          rejected?String(patchResult.error||'patch refused'):null,subject,worker,connectionId);
      } catch(recordError) {log({kind:'patch_attempt_not_recorded',request_id:requestId,reason:safeDiagnostic(recordError?.message,120)});}
      return rejected?patchResult:withPullRequestReminder(patchResult,requestId,claimId,worker);
    }
    case 'run_check': {
      const requestId=id(a.request_id),claimId=id(a.claim_id,'claim_id');
      const fence=workspaceCleanupFence(requestId,claimId);
      await workspace.prepareMutation(requestId,claimId,subject,worker,connectionId,{checkId:a.check_id,testFiles:a.test_files},fence);
      fence();
      return workspace.check(requestId,claimId,subject,a.check_id,worker,a.test_files,connectionId);
    }
    case 'artifact_chunk': workspaceFence();return strictJob?protocolArtifactChunk(store,workspace,{requestId:id(a.request_id),claimId:id(a.claim_id,'claim_id'),subject,worker,artifactId:a.artifact_id,offset:a.offset,base64:a.data_base64,final:a.final,expected:a.sha256,expectedSize:a.size,connectionId},commandContext(a.final?'seal':'upload',{})):workspace.chunk(id(a.request_id),id(a.claim_id,'claim_id'),subject,a.artifact_id,a.offset,a.data_base64,a.final,a.sha256,worker,null,connectionId);
    case 'workspace_result': workspaceFence();return workspace.result(id(a.request_id),id(a.claim_id,'claim_id'),subject,worker);
  }
}
function subId(url,subject,worker) { const identity=worker==='dot'?subject:`${subject}\0${worker}`;return 'sub_' + createHash('sha256').update(`${identity}\0${url}\0assignment.available\0{}`).digest('hex').slice(0, 32); }
function validEventParams(p) { return p.name === 'assignment.available' && JSON.stringify(p.arguments ?? {}) === '{}' && p.delivery?.mode === 'webhook'; }
async function subscribe(p,principal) {
  if (!validEventParams(p)) throw new Error('invalid subscription');
  const url = str(p.delivery.url, 'url', 2048), signingSecret=p.delivery.secret;
  if (!validSecret(signingSecret)) throw new Error('invalid signing secret');
  const sub=subId(url,principal.subject,principal.worker),challenge=randomBytes(24).toString('base64url');
  try {
    const verification=JSON.stringify({type:'verification',challenge}),refused=workerWakeBodyRefusal(verification);
    if(refused) throw new Error(refused);
    const response=await sendWebhook(url,signingSecret,`msg_verification_${randomUUID()}`,sub,verification);
    if(response.status<200||response.status>=300) throw new Error('challenge_failed');
    const received=JSON.parse(response.body).challenge;
    const left=Buffer.from(challenge),right=Buffer.from(received||'');
    if(left.length!==right.length||!timingSafeEqual(left,right)) throw new Error('challenge_failed');
  } catch(error) {
    log({kind:'verification_failed',subscription_id:sub,reason:error.message});
    const e=new Error('CallbackEndpointError'); e.code=-32015; e.data={reason:error.code===WEBHOOK_TRANSPORT_UNSUPPORTED?'unsupported':error.message==='challenge_failed'?'challenge_failed':error.message==='timeout'?'timeout':'callback_error'}; throw e;
  }
  const ttl=Math.min(Number.isFinite(p.ttlMs)?Math.max(60000,p.ttlMs):7*86400000,7*86400000),expires=new Date(store.nowMs()+ttl).toISOString();
  const connection=principal.builtin
    ? {issuer:principal.issuer,connection_id:principal.connection_id,builtin:true,connection:principal.connection}
    : {issuer:principal.issuer,subject:principal.subject,client_id:principal.client_id,connection_id:principal.connection_id,local:principal.local};
  store.subscribe(sub,url,signingSecret,expires,principal.subject,principal.worker,connection);
  return {id:sub,refreshBefore:expires,cursor:null,truncated:p.cursor!=null};
}
// Errors written by Dalan reach the client redacted; a crash returns only what failed and an error id, and the
// redacted detail goes to the request log.
function publicErrorText(error,what) {
  if(!isCrash(error)) return redactSinkText(error.message);
  const errorId=randomUUID().slice(0,8);
  log({kind:'request_error',what,error_id:errorId,detail:safeDiagnostic(error?.stack??error,4000)});
  return `Error executing ${what} (error id ${errorId}; details are in the request log)`;
}
const workerRelease=createWorkerInstructionRelease(store.db,{version:packageVersion,
  activation:readEnv('DALAN_RELEASE_ACTIVATION_ID'),tools:availableWorkerTools,recordNow:!updateUnconfirmed});
const workerListen=createWorkerListenBoundary({identity:serverInfo,workerRelease});
function releaseTargets(){
  if(as)return builtinReleaseTargets(as.store,{issuer:as.issuer,subject:builtinAccount,resources:as.resources,workers:[...workers.workers.keys()]});
  // External grants without a complete connection pin cannot distinguish
  // authenticated rotations; do not credit a previous actor by worker label.
  return [...workers.workers].flatMap(([worker,profile])=>(profile.connections??[]).map(pin=>({...pin,worker})));
}
async function dispatch(message,principal,signal,callId,onOffer,onReleaseSent) {
  const p=message.params??{};
  switch(message.method) {
    case 'server/discover': return sdkDiscovery({identity:serverInfo,capabilities:{tools:oauth&&!principal.local&&!principal.lender&&principal.scopes.has('dalan.read')?{listChanged:true}:{},events:{}},params:p});
    case 'initialize': return {protocolVersion:['2025-11-25','2025-06-18','2025-03-26','2024-11-05'].includes(p.protocolVersion)?p.protocolVersion:'2025-11-25',capabilities:{tools:{},events:{}},serverInfo};
    case 'ping': return {};
    // Modern catalogs are process-wide. A worker's capability controls tools/call authority, not its cached schemas.
    // legacy-v46 keeps its pinned per-worker surface for compatibility.
    case 'tools/list': return {ttlMs:0,cacheScope:'private',...(!principal.local&&catalogProfile!=='legacy-v46'?{_meta:{[releaseMetadataKey]:workerRelease.metadata}}:{}),tools:catalogProfile==='legacy-v46'?availableWorkerTools.filter(t=>!(t3Tools.has(t.name)||notifyTools.has(t.name))||hasCapability(workers,principal.worker,'t3')):availableWorkerTools};
    case 'tools/call': {
      if(sealing()) {
        const result=quiesceRpcRefusal();
        return p.name==='claim'?withClaimErrorAdvice(result,p.arguments??{},principal):result;
      }
      const args=p.arguments??{};
      let claimsReturned=0;
      // Also a claim that Dalan refuses: the agent did try to take a job.
      if(p.name==='claim') readyLookWatch.claimed(principal.worker);
      try {
        const claimed=p._meta?.[releaseMetadataKey];
        const incompatible=workerRelease.refusal(principal,claimed,p.name);
        if(incompatible&&!['list_pending','get'].includes(p.name)){
          const result={content:[{type:'text',text:JSON.stringify(incompatible)}],structuredContent:incompatible,isError:true};
          return p.name==='claim'?withClaimErrorAdvice(result,p.arguments??{},principal):result;
        }
        const response=await tool(p.name,args,principal,(notifyTools.has(p.name)||p.name==='claim')?p._meta:undefined,signal);
        const pollDeparted=p.name==='list_pending'&&signal?.aborted;
        const result=batchCapacityReply(p.name,response,principal,pollDeparted?null:callId,pollDeparted?undefined:onOffer,p.arguments?.free_slots);
        if(p.name==='claim') claimsReturned=Array.isArray(result?.claims)?result.claims.length:typeof result?.claim_id==='string'?1:0;
        if(!sealing()&&compatibleReleaseReply(result,signal?.aborted)){
          const work=['read_file','apply_patch','run_check'].includes(p.name)&&typeof p.arguments?.claim_id==='string'&&
            typeof p.arguments?.request_id==='string'&&result?.isError!==true&&result?.error==null&&result?.ok!==false;
          if(!incompatible)workerRelease.observed(principal,claimed,{worked:work});
          if(['list_pending','claim','get'].includes(p.name)){
            const instructions=workerRelease.pending(principal,{tool:p.name});
            if(instructions&&onReleaseSent){
              onReleaseSent(()=>workerRelease.sent(principal));
              return {content:[{type:'text',text:JSON.stringify(redactOutput({...result,worker_release:instructions}))}],isError:false};
            }
          }
        }
        return {content:[{type:'text',text:JSON.stringify(redactOutput(result))}],isError:false};
      } catch(e) {
        try {
          const setting=p.name==='claim'?e.observedOwnerLimit:
            p.name==='ask_question'&&e.code==='question_limit_reached'?'question_limit':null;
          if(setting&&typeof args.request_id==='string')
            ownerLimitObservations.record({sender:principal.subject,worker:principal.worker,
              setting,kind:e.observedOwnerKind??e.code,requestId:args.request_id});
        } catch { /* the refusal stands */ }
        traceBridge('refuse',p.arguments?.request_id,p.name);
        if(p.name==='call_tool_read'||p.name==='call_tool_write'){
          const registryRefusal=registryMcpErrorResult(e);
          if(registryRefusal) return registryRefusal;
        }
        // Sending into a thread needs an approval for that one message. What an agent mostly wants there needs none.
        if(p.name==='t3_thread_send'&&e instanceof RegistryError&&e.code==='tool_unavailable')
          return {content:[{type:'text',text:"tool_unavailable: To leave the owner's agent a message, use notify_owner. Sending into a thread needs the owner's approval for that one message."}],isError:true};
        // v3 W1.2: a refused call from a fenced epoch is stored, so the fence can be shown from the bridge's own records.
        try { const refusal=JSON.parse(e.message); if(refusal?.request_id===p.arguments?.request_id) store.recordFencedCallRefusal({request_id:refusal.request_id,claim_id:p.arguments?.claim_id,worker:principal.worker,tool:p.name,error:refusal.error}); } catch {}
        // An actionable finish-input refusal is domain data, not a connector error.
        // Keep it distinguishable from a finish receipt (and available on older connectors).
        if(p.name==='finish') {
          const refusal=finishResultWorkerReply(e);
          if(refusal) return refusal;
        }
        if(e instanceof ClaimRecoveryError){
          log({kind:'claim_recovery',call_id:callId,boundary:e.detail.boundary,claim_state:e.detail.claim_state});
          return withClaimErrorAdvice({content:[{type:'text',text:e.message}],isError:true},p.arguments??{},principal,e.detail);
        }
        const error={content:[{type:'text',text:publicErrorText(e,`tool ${toolNames.has(p.name)?p.name:'unknown'}`)}],isError:true};
        if(e.code==='bridge_quiescing') return quiesceRpcRefusal();
        if(['worker_authority_revoked','worker_authority_unconfirmed'].includes(e.code))error.structuredContent={code:e.code};
        if(e.code==='invalid_failure_type')error.structuredContent={code:e.code};
        if(typeof e.code==='string'&&e.code.startsWith('worker_pin_'))error.structuredContent={code:e.code};
        if(e.code==='settlement_capacity_full')error.structuredContent={code:e.code,...(e.subreason!==undefined?{subreason:e.subreason}:{}),...(e.scope?{scope:e.scope}:{})};
        if(oauth&&e.message==='insufficient_scope')error._meta={'mcp/www_authenticate':[[challenge(oauth,scopeFor(p.name)),'error="insufficient_scope"','error_description="Required scope is missing"'].join(', ')]};
        return p.name==='claim'?withClaimErrorAdvice(error,p.arguments??{},principal):error;
      } finally {
        // Log the outer RPC once, not the internal single claims in a batch.
        if(p.name==='claim') {
          const batch=Object.hasOwn(args,'next');
          const next=batch&&Number.isSafeInteger(args.next)&&args.next>=1&&args.next<=8?args.next:undefined;
          try {
            log({kind:'claim_call',call_id:callId,worker:principal.worker,mode:batch?'next':'request_id',
              ...(next===undefined?{}:{next}),claims_returned:claimsReturned});
          } catch { /* Diagnostics must not change the RPC result. */ }
        }
      }
    }
    case 'events/list': return {events:[event]};
    // A lender's pass opens its jobs and nothing else: no address of its choosing that Dalan would then call (docs/app-approval.md).
    case 'events/subscribe': if(principal.lender) throw Object.assign(new Error('Events are not available to this sign-in.'),{code:-32601}); if(sealing()) throw new Error(restartQuiesceText); if(oauth)needScope(principal,'dalan.read');return trackRestartEffect(()=>subscribe(p,principal));
    case 'events/unsubscribe': { if(sealing()) throw new Error(restartQuiesceText); if(oauth)needScope(principal,'dalan.read');if(!validEventParams(p)) throw new Error('invalid subscription'); store.unsubscribe(subId(p.delivery.url,principal.subject,principal.worker)); return {}; }
    default: throw Object.assign(new Error('method not found'),{code:-32601});
  }
}
// Gozar loads only for an install that uses one of its routes; an address the owner serves never loads it.
const verifyService=builtinMode&&readEnv('DALAN_GOZAR_SERVICE')==='1'?(await import('@tnunamak/gozar')).createServiceVerifier():null;
const requesterSettings=Object.fromEntries(Object.entries({
  worker:'WORKER',connection:'CONNECTION',target:'TARGET',origin:'ORIGIN',
  subject:'SUBJECT',clientId:'CLIENT_ID',expiresAt:'APPROVED_UNTIL',
}).map(([key,setting])=>[key,readEnv('DALAN_A2A_REQUESTER_'+setting)]));
const requesterRoute=configureA2aRequester({db:store.db,settings:requesterSettings,
  config:{builtin:!!as,installedOrigin:as?.publicUrl.origin,issuer:as?.issuer,expectedSubject:builtinAccount,workers,now:store.nowMs()},
  build:approval=>{
    const requesterSecret=readOwnerSecret(store.ownerSecretFile);
    if(!requesterSecret)throw Error('requester owner receipt secret unavailable');
    const credentials=requesterOwnerCredentials({profile:approval,secret:requesterSecret,legacySecret:operatorKey,
      ownsTask:(row,token)=>{
        const bound=store.db.prepare(`SELECT 1 FROM assignments a JOIN continuing_subagent_jobs j USING(request_id)
          WHERE a.request_id=? AND a.target_worker=? AND j.subagent_id=?`).get(row.task_id,approval.target,row.context_id);
        if(!bound)return false;
        try {store.owner(row.task_id,token);return true;}catch{return false;}
      },
      ownsContext:(context,token)=>{
        try {return store.subagentOwner(context,token).target_worker===approval.target;}catch{return false;}
      },
    });
    return createA2aRequester({db:store.db,endpoint:new URL('/a2a',approval.origin).href,worker:approval.target,
      authorize:(p,operation)=>permitsA2aRequester(approval,p,{operation,now:store.nowMs(),connectionIsLive:id=>as.store.connectionIsLive(id)}),
      ...credentials,admin:(route,options)=>adminRequest(socket,route,options),redact:redactSinkText,
      continueAccepted:(payload,stillPending,send)=>acceptedRecoveryReplay.send(payload,stillPending,send),
      recoveryRefusal:()=>recoveryPoint.blocked()?recoveryPoint.problem():null});
  },
});
const {requester:a2aRequester,requesterOnly,requesterConnections}=requesterRoute;
if(requesterRoute.code&&requesterRoute.code!=='a2a_requester_not_configured'){
  log({kind:'a2a_requester_startup',state:requesterRoute.state,code:requesterRoute.code});
  console.error('dalan: A2A requester '+requesterRoute.state+' ('+requesterRoute.code+')');
}
const refuseInHold=(res,hold)=>hold==='service_updating'?refuseDuringUpdate(res):json(res,503,quiesceProblem());
// Nothing is stored or changed here. A tool call is answered before its sign-in is looked at: the answer says nothing about any
// job, and a 401 would send the client to a token endpoint that is closed for the same moment.
async function answerInHold(req,res,outcome,hold,door) {
  if(oauth&&!(req.headers.authorization??'').startsWith('Bearer ')) return refuseInHold(res,hold);
  let rpc=null;
  try { rpc=JSON.parse(decodeMcpRequestBody(await readBodyBytes(req,outcome.state))); } catch { /* refused below */ }
  if(!rpc||typeof rpc!=='object'||rpc.jsonrpc!=='2.0'||typeof rpc.method!=='string') return refuseInHold(res,hold);
  outcome.identify(rpc);
  log({kind:'mcp_held',call_id:outcome.state.call_id,rpc_method:outcome.state.rpc_method,tool:outcome.state.tool,reason:hold,ua:uaToken(req)});
  if(!Object.hasOwn(rpc,'id')) { res.writeHead(202); res.end(); return; }
  const answer=result=>json(res,200,{jsonrpc:'2.0',id:rpc.id,result:workerHttpResult(rpc,req.headers,result)});
  if(rpc.method==='tools/call') return answer(restartHoldReply(hold));
  if(!CONNECTING_METHODS.has(rpc.method)) return refuseInHold(res,hold);
  let principal={local:true,subject:'local-principal',scopes:new Set(offeredScopes(t3ToolsEnabled))};
  try {
    if(oauth) principal=as?await door.verifyBearer(req.headers.authorization,outcome.state):await verifyBearer(req.headers.authorization,oauth,outcome.state);
    principal.worker=resolveWorker(workers,principal,{requesterOnly,requesterConnections});
  } catch { return refuseInHold(res,hold); }
  return answer(await dispatch(rpc,principal));
}
const publicServer=(as?createBuiltinHttpServer:http.createServer)(async(req,res)=>{
  const atOpen=!!as&&req.url===as.open.path&&as.open.serves(), atMcp=atOpen||req.url===publicPath;
  const door=atOpen?as.open:as, doorOauth=atOpen?openOauth:oauth; // the address this request came to
  const outcome=atMcp?beginMcpOutcome(req,res,log,toolNames,!!oauth):null;
  if(req.url.includes(`/${secret}/`)) keepConnection(req); // the MCP path, sign-in and discovery
  try {
    // Updater window: no entry may acknowledge a write the rollback snapshot would erase. Clients retry after the commit.
    // A worker's call gets its answer below, after the checks of the route.
    const hold=updateWindowOpen()?'service_updating':sealing()?'bridge_quiescing':null;
    if(!hold) settleClosedWindow();
    if(hold&&(!atMcp||req.method!=='POST')) return refuseInHold(res,hold);
    if(loopback && !loopbackRequestAllowed(req, `http://127.0.0.1:${port}`)) { log({kind:'mcp_inbound',status:403,route:'loopback',ua:uaToken(req)}); res.writeHead(403); res.end(); return; }
    // Both authentication modes serve only the configured public Host, including discovery and verifier routes.
    if(as||oauth) normalizeRequestHost(req,new URL(as?as.publicUrl:oauth.OAUTH_AUDIENCE).origin); // a route may send the default port written out (name:443)
    if(as ? !as.hostOk(req) : oauth&&req.headers.host!==new URL(oauth.OAUTH_AUDIENCE).host) { log({kind:'mcp_inbound',status:421,route:'host',ua:uaToken(req)}); res.writeHead(421); res.end(); return; }
    if(verifyService?.(req,res)) return;
    if(!as && req.url==='/.well-known/oauth-protected-resource' && oauthMetadata && req.method==='GET') return json(res,200,protectedResource(oauthMetadata));
    // RFC 9728 / MCP auth: clients first try metadata suffixed with the MCP path, whose resource is the exact MCP URL.
    if(req.url===`/.well-known/oauth-protected-resource${publicPath}` && oauthMetadata && req.method==='GET') { if(as)res.setHeader('Cache-Control','no-store'); log({kind:'mcp_inbound',status:200,route:'resource_metadata',http_method:req.method,auth_header_present:false,ua:uaToken(req)}); return json(res,200,protectedResource(oauthMetadata,new URL(publicPath,oauthMetadata.OAUTH_AUDIENCE).href)); }
    if(as?.open.serves()&&req.method==='GET'&&['','/mcp'].some(end=>req.url===`/.well-known/oauth-protected-resource${end}`)) { res.setHeader('Cache-Control','no-store'); log({kind:'mcp_inbound',status:200,route:'resource_metadata',http_method:req.method,auth_header_present:false,ua:uaToken(req)}); return json(res,200,protectedResource(openOauth)); }
    if((req.url==='/a2a'||req.url==='/a2a/agent-card')&&requesterRoute.code!=='a2a_requester_not_configured'){
      if(!a2aRequester)return json(res,503,{error:requesterRoute.code});
      let principal;
      try{principal=await as.verifyBearer(req.headers.authorization,{});}
      catch{return res.writeHead(401,{'WWW-Authenticate':'Bearer'}).end();}
      if(!a2aRequester.allowed(principal))return res.writeHead(403).end();
      keepConnection(req);
      principal.worker=principal.connection.worker;
      res.setHeader('Cache-Control','no-store');
      const version=req.headers['a2a-version'];
      if(version!==undefined&&!['0.3','0.3.0','1.0'].includes(version))return res.writeHead(400).end();
      if(req.method==='GET'&&req.url==='/a2a/agent-card')return json(res,200,a2aRequester.card(version));
      if(req.method==='POST'&&req.url==='/a2a'){
        const raw=await readBody(req);
        let message;
        try{message=JSON.parse(raw);}catch{return json(res,400,rpcError(null,-32700,'Parse error'));}
        if(['message/stream','tasks/resubscribe','SendStreamingMessage','SubscribeToTask'].includes(message?.method))
          return json(res,200,rpcError(message.id??null,-32601,'Streaming is not enabled'));
        if(sealing()||(quiescing()&&['message/send','SendMessage'].includes(message?.method)))return json(res,503,quiesceProblem());
        return json(res,200,await trackRestartEffect(()=>a2aRequester.dispatch(message,principal,version)));
      }
      return res.writeHead(405).end();
    }
    if(signal&&signal.handle(req,res)) return;
    if(hold) return await answerInHold(req,res,outcome,hold,door);
    if(as&&!atMcp&&await trackRestartEffect(async()=>await as.handle(req,res)||await as.open.handle(req,res))) return;
    if(!atMcp) { log({kind:'mcp_inbound',status:404,route:'other',http_method:req.method,path_shape:pathShape(req.url),auth_header_present:(req.headers.authorization??'').startsWith('Bearer '),ua:uaToken(req)}); res.writeHead(404); res.end(); return; }
    let principal={local:true,subject:'local-principal',scopes:new Set(offeredScopes(t3ToolsEnabled))};
    if(oauth) { try { principal=as?await door.verifyBearer(req.headers.authorization,outcome.state):await verifyBearer(req.headers.authorization,oauth,outcome.state); } catch { res.writeHead(401,{'WWW-Authenticate':challenge(doorOauth)});res.end();return; } }
    if(atOpen) keepConnection(req); // after the sign-in was checked: anybody can find this address
    try { principal.worker=resolveWorker(workers,principal,{requesterOnly,requesterConnections}); } catch(error) {
      outcome.state.auth_reason=error.code??'unknown_connection';
      log({kind:'connection_denied',reason:error.code??'unknown_connection',client_id:principal.client_id??null});
      json(res,403,{error:error.code??'unknown_connection'});return;
    }
    outcome.state.worker=principal.worker;
    outcome.state.phase='body';
    const bytes=await readBodyBytes(req,outcome.state);
    // The check above can be old by now for a lender, so it is made again before anything is read or done.
    if(principal.lender) { try { await as.verifyBearer(req.headers.authorization,outcome.state); } catch { res.writeHead(401,{'WWW-Authenticate':challenge(oauth)});res.end();return; } }
    // MCP 2025-11-25 Session Management: a client ends its session with DELETE. Only a session this bridge issued to this
    // principal can end; claims granted on it keep their state. Without the header DELETE stays unsupported, as before.
    if(req.method==='DELETE'&&ISSUE_TRANSPORT_SESSIONS&&req.headers['mcp-session-id']) {
      const ended=endTransportSession(store.db,req.headers['mcp-session-id'],principal,new Date(store.nowMs()));
      log({kind:'transport_session_ended',worker:principal.worker,known:!!ended});
      res.writeHead(ended?200:404); res.end(); return;
    }
    if(req.method!=='POST') { res.writeHead(405,{allow:'POST'}); res.end(); return; }
    outcome.state.phase='parse';
    const body=decodeMcpRequestBody(bytes);
    if(body===null) {
      outcome.state.error_type='invalid_utf8';
      return json(res,400,rpcError(null,-32700,'Parse error',{reason:'invalid_utf8'}));
    }
    let rpc; try { rpc=JSON.parse(body); } catch { return json(res,400,rpcError(null,-32700,'Parse error')); }
    if(!rpc||typeof rpc!=='object'||Array.isArray(rpc)||rpc.jsonrpc!=='2.0'||typeof rpc.method!=='string') return json(res,400,rpcError(rpc?.id??null,-32600,'Invalid Request'));
    // v3 T10: observe the transport session. No header, an unknown id, or another principal's id is served as before
    // and recorded as unknown (null). Only an id this bridge issued and its client then ended gets 404: MCP 2025-11-25
    // Session Management says a terminated session's id MUST get 404, and the client then starts a new session.
    const observedSession=ISSUE_TRANSPORT_SESSIONS?observeTransportSession(store.db,req.headers['mcp-session-id'],principal):null;
    if(observedSession?.ended_at) return json(res,404,rpcError(rpc.id??null,-32001,'Session not found'));
    let transportSession=observedSession?.session_id??null;
    // initialize exists only in the revisions that define Mcp-Session-Id; 2026-07-28 workers use server/discover.
    if(ISSUE_TRANSPORT_SESSIONS&&rpc.method==='initialize'&&Object.hasOwn(rpc,'id')) {
      transportSession=issueTransportSession(store.db,principal,new Date(store.nowMs()));
      res.setHeader('mcp-session-id',transportSession);
    }
    outcome.identify(rpc);
    // Metadata only: bodies can carry webhook secrets and worker results.
    log({kind:'mcp_inbound',call_id:outcome.state.call_id,rpc_method:outcome.state.rpc_method,tool:outcome.state.tool,worker:principal.worker,ua:uaToken(req)});
    if(!Object.hasOwn(rpc,'id')) {
      // An explicit cancel reaches the in-flight request's abort signal before the notification is acknowledged.
      if(rpc.method==='notifications/cancelled')cancelHttpRequest({requestId:rpc.params?.requestId,headers:req.headers,session:transportSession});
      res.writeHead(202); res.end(); return;
    }
    if(outcome.state.tool==='claim'&&!quiescing()) phaseTrace.claimAttempt(principal.worker,principal.subject);
    outcome.state.phase='dispatch';
    if(rpc.method==='subscriptions/listen'){
      if(sealing())return json(res,503,quiesceProblem());
      if(!oauth||principal.local||principal.lender||!principal.scopes.has('dalan.read'))return json(res,403,rpcError(rpc.id,-32602,'Listener authority unavailable'));
      if(!isWorkerListen(rpc,req.headers))return json(res,400,rpcError(rpc.id,-32022,'Unsupported listener protocol version'));
      const listenerGone=new AbortController();
      res.once('close',()=>listenerGone.abort());
      const stillAuthorized=async()=>{try{
        if(listenerGone.signal.aborted)return false;
        const fresh=as?await door.verifyBearer(req.headers.authorization):await verifyBearer(req.headers.authorization,oauth);
        return fresh.issuer===principal.issuer&&fresh.subject===principal.subject&&(fresh.client_id??null)===(principal.client_id??null)&&(fresh.connection_id??null)===(principal.connection_id??null)&&
          resolveWorker(workers,fresh,{requesterOnly,requesterConnections})===principal.worker&&fresh.scopes.has('dalan.read');
      }catch{return false;}};
      const exchange=await workerListen({rpc,headers:req.headers,principal,signal:listenerGone.signal,stillAuthorized});
      return await writeWorkerListen(res,exchange,listenerGone.signal);
    }
    const meterCall=outcome.state.tool?outcome.state.call_id:null;
    if(meterCall) {
      if(sealing())return json(res,503,quiesceProblem());
      try {store.beginResponseBytes(meterCall,principal.subject,outcome.state.tool,principal.worker);}
      catch {
        log({kind:'response_meter_intent_unavailable',call_id:meterCall});
        return json(res,503,rpcError(rpc.id,-32003,'Response accounting is unavailable; no tool was dispatched.',
          {code:'response_meter_unavailable',request_certainty:'declined'}));
      }
    }
    const stream=readEnv('DALAN_TRIAL_SSE')==='1'&&acceptsMcpEventStream(req.headers.accept);
    // Finish handoff must stop at disconnect. The SDK handles stream framing;
    // Dalan retains authorization, dispatch, receipt accounting and abort fencing.
    const clientGone=new AbortController();res.once('close',()=>clientGone.abort());if(res.destroyed)clientGone.abort();
    let terminal,serializedBytes=null;
    const tracksClaim=rpc.method==='tools/call'&&rpc.params?.name==='claim';
    if(tracksClaim)outcome.state.claim_boundary='sdk_before_dispatch';
    const claimArgs=rpc.params?.arguments??{};
    // Before every claim: only the named jobs' rows (primary-key reads). The lane/queue scan runs only after a -32603.
    const claimBefore=tracksClaim?snapshotClaimQueue({store,principal,args:claimArgs}):null;
    const claimTraceFrame=(message,error)=>claimInternalErrorFrame(message.id,recordClaimInternalError({log,principal,args:claimArgs,before:claimBefore,after:snapshotClaimQueue({store,principal,args:claimArgs,room:()=>batchRoom(principal)}),error,transport:'http'}));
    // Whatever a call waited for, nothing that it found goes out once its sign-in has ended. Checked where the call's reply is
    // made, so that it holds for a streamed reply too.
    const endedFrame=(id,result)=>principal.lender?rpcError(id,-32602,'connection inactive')
      :rpc.method==='tools/call'?{jsonrpc:'2.0',id,result:workerHttpResult(rpc,req.headers,endedSignInResult(result,{name:rpc.params?.name,writes:toolAnnotations[rpc.params?.name]?.readOnlyHint===false}))}
      :rpcError(id,-32602,'connection_not_live: the sign-in of this worker has ended.');
    const unlessEnded=frame=>signInEnded(principal)?endedFrame(frame.id,frame.result??{isError:true}):frame;
    // A claim, and a call on a claim, go on to the store: it refuses an ended sign-in itself and notes the end on that claim.
    const storeRefuses=rpc.method==='tools/call'&&(rpc.params?.name==='claim'||typeof claimArgs?.claim_id==='string');
    const exchange=await sdkHttpExchange({rpc,headers:req.headers,session:transportSession,stream,signal:clientGone.signal,
      onFrame:frame=>{terminal=frame;},
      internalErrorFrame:tracksClaim?claimTraceFrame:undefined,
      recoverDispatch:tracksClaim?message=>{
        const args=message.params?.arguments??{};
        const e=observeClaimFailure('sdk_dispatch',()=>sealing()?null:claimObservation(args,principal));
        log({kind:'claim_recovery',call_id:outcome.state.call_id,boundary:e.detail.boundary,claim_state:e.detail.claim_state});
        const reply=withClaimErrorAdvice({content:[{type:'text',text:e.message}],isError:true},args,principal,e.detail);
        return {jsonrpc:'2.0',id:message.id,result:workerHttpResult(message,req.headers,reply)};
      }:undefined,
      dispatch:async (message,requestSignal)=>{
        if(tracksClaim)outcome.state.claim_boundary='dispatch';
        try {
          if(!storeRefuses&&signInEnded(principal)) return endedFrame(message.id);
          const result=await grantTransportSession.run(transportSession,()=>grantCredential.run(principal.builtin?null:pollGeneration(principal),()=>dispatch(message,principal,requestSignal,outcome.state.call_id,offer=>res.once('finish',()=>{if(!sealing())phaseTrace.offered(offer);}),mark=>res.once('finish',()=>{try{if(!sealing())mark();}catch{ /* response already committed */ }}))));
          const frame={jsonrpc:'2.0',id:message.id,result:workerHttpResult(message,req.headers,result)};
          if(tracksClaim)outcome.state.claim_boundary='sdk_reply_pending';
          return unlessEnded(frame);
        } catch(error) { if(tracksClaim&&error.code===-32603){try{return unlessEnded(claimTraceFrame(message,error));}catch{/* keep the original frame below */}} const frame=rpcError(message.id,error.code||-32602,publicErrorText(error,'request'),error.data);return unlessEnded({...frame,error:redactOutput(frame.error)}); }
      }});
    if(as&&principal.builtin===true)res.once('finish',()=>{
      if(res.statusCode>=200&&res.statusCode<300&&!sealing()&&!clientGone.signal.aborted)
        firstWorkerMcp.record({principal,method:rpc.method,tool:rpc.params?.name,reply:terminal,httpFinished:true,session:transportSession});
    });
    // A lender's sign-in ended while the call waited: the same answer as any later call with it. In the streaming form the reply
    // has begun by then, so the waiting call gets the tool error "connection inactive", with no job; the next call gets 401.
    if(principal.lender&&principal.ended&&!res.headersSent) {
      await exchange.close();
      if(meterCall) store.finishResponseBytes(meterCall,0);
      res.writeHead(401,{'WWW-Authenticate':challenge(oauth)});res.end();return;
    }
    await writeSdkHttpExchange(res,exchange,{stream,signal:clientGone.signal,beforeEnd:(bytes,sdkErrorCode)=>{
      if(!terminal&&sdkErrorCode!==undefined) {
        outcome.state.error_type='sdk_transport';
        terminal={error:{code:sdkErrorCode}};
      }
      if(tracksClaim&&terminal?.result)outcome.state.claim_boundary='response_serialized';
      recordMcpResponse(res,terminal,bytes);
      serializedBytes=bytes;
    }});
    // The already-committed intent remains incomplete if serialization or
    // accounting failed. Never turn a written result into an error/retry.
    if(meterCall&&serializedBytes!==null&&!clientGone.signal.aborted) {
      try {store.finishResponseBytes(meterCall,serializedBytes);}
      catch {log({kind:'response_meter_incomplete',call_id:meterCall});}
    }
  } catch(e) { const errorType=e.message==='body too large'?'body_too_large':req.aborted?'request_aborted':'request_error';if(outcome)outcome.state.error_type=errorType;log({kind:'inbound_error',call_id:outcome?.state.call_id,error_type:errorType}); if(!res.headersSent&&!res.destroyed) json(res,400,rpcError(null,-32700,publicErrorText(e,'request'))); }
});
const sendsInPreparation=createSendsInPreparation();
const adminServer=http.createServer(async(req,res)=>{
  // A refused submit is logged with its reason so the owner can distinguish rejected requests from stored assignments.
  const requestStartedAt=Date.now();
  let controlRequestId=null, rejected=null, sentId=null, preparing=null, dryRequested=false, admission=null, previewMayReportAdmission=false, mutationMayHaveCommitted=false, tracked=false, ownerActionPath=null, endTurn=null, limitContext=null;
  try {
    const url=new URL(req.url,'http://localhost'), operation=ownerOperation(url.pathname,req.method);
    if(operation){
      bindOwnerProblemResponse(res);
      if(operation.status){
        if(operation.allow)res.setHeader('Allow',operation.allow);
        return json(res,operation.status,{error:'owner routing refusal'});
      }
      url.pathname=operation.legacy;
    }
    ownerActionPath=url.pathname;
    if(req.method==='POST'&&url.pathname==='/submit') preparing=sendsInPreparation.begin();
    const raw=req.method==='POST'?await readBody(req):'',body=raw?JSON.parse(raw):{};
    preparing?.names(body?.assignment?.request_id);
    const continuesRecoveryIntent=!operation&&req.method==='POST'&&url.pathname==='/submit'
      ? acceptedRecoveryReplay.accept(req.headers['x-dalan-accepted-recovery-replay'],raw) : ()=>false;

    // The authenticated read-only snapshot is exempt like /service-check: doctor must see an update or restart in progress.
    const doctorSnapshot=url.pathname==='/doctor/snapshot'&&req.method==='GET';
    if(updateWindowOpen()&&!(req.method==='GET'&&url.pathname==='/service-check')&&!doctorSnapshot) return refuseDuringUpdate(res);
    settleClosedWindow(); // before anything looks at a deadline
    const quiesceControl=url.pathname==='/quiesce'&&['GET','POST'].includes(req.method);
    const serviceCheck=url.pathname==='/service-check'&&req.method==='GET';
    const metricsRead=url.pathname==='/metrics'&&req.method==='GET';
    if(!quiesceControl&&!serviceCheck&&!doctorSnapshot){
      if(sealing()||(quiescing()&&((url.pathname==='/submit'&&!ownsCommittedSubmission(body))||
        (url.pathname==='/a2a-worker/step'&&body.action==='offer'))))
        return json(res,503,{...quiesceProblem(),...(url.pathname==='/submit'?{request_certainty:'declined'}:{})});
      if(!metricsRead){tracked=true;admittedInFlight++;}
    }
    // The owner Unix socket advertises the same cap used by the authoritative decoder.
    if(req.method==='GET'&&url.pathname==='/requester-capabilities') {
      res.setHeader('Cache-Control','no-store');
      return json(res,200,{selected_context_max_bytes:requesterLocalContextMaxBytes});
    }
    if(req.method==='GET'&&url.pathname==='/continuing/events'&&req.headers.accept===ownerCloudEventsMediaType) {
      return writeOwnerCloudEventsPage({
        store, res, requestId:id(url.searchParams.get('id')), owner:req.headers['x-owner-capability'],
        options:{after:Number(url.searchParams.get('after')??0),limit:Number(url.searchParams.get('limit')??50),kind:url.searchParams.get('kind')},
      });
    }
    if(url.pathname==='/a2a-worker/step'&&req.method==='POST'){
      if(!a2aOwnerWorker)return json(res,404,{error:'not found'});
      adminOperator(req);
      return json(res,200,await a2aOwnerWorker({requestId:id(body.request_id),ownerCapability:req.headers['x-owner-capability'],
        action:body.action,operationId:body.operation_id,questionId:body.question_id}));
    }
    if(url.pathname.startsWith('/protocol/service/')) {
      if(!protocolServices||req.method!=='POST')return json(res,404,{error:'not found'});
      return json(res,200,await protocolServices.invoke(url.pathname.slice('/protocol/service/'.length),req.headers['x-protocol-service-capability'],body));
    }
    if(url.pathname==='/service-check'&&req.method==='GET') {
      adminOperator(req);
      const catalogs={};
      for(const worker of workers.workers.keys()) {
        const principal={worker,subject:'service-self-check',local:true};
        const initialized=await dispatch({method:'initialize',params:{protocolVersion:'2025-11-25'}},principal);
        if(!initialized.capabilities?.tools)throw new Error('service self-check: initialize failed');
        await dispatch({method:'ping'},principal);
        catalogs[worker]=(await dispatch({method:'tools/list'},principal)).tools;
      }
      // Identity the updater compares across a switch: the schema this server opened, its signing key, and its workspace gate.
      const schema_version=store.db.prepare('PRAGMA user_version').get().user_version;
      return json(res,200,{version:packageVersion,catalogs,port:publicServer.address()?.port,self_check:true,update_protocol:1,restart_drain:true,recovery_point:recoveryPoint.status(),schema_version,issuer_generation:issuerGeneration(configDir),enable_workspace:workspaceEnabled,workspace_host:workspaceHost,enable_t3:t3ToolsEnabled});
    }
    if(req.method==='GET'&&url.pathname==='/doctor/snapshot') {
      adminOperator(req);
      log({kind:'admin_call',route:url.pathname,method:req.method});
      res.setHeader('Cache-Control','no-store');
      await store.refreshStatusReads();
      const capturedAt=Date.now(), alert=ownerNotices.status();
      let workersSeen=null;
      try {
        const lastCall=store.db.prepare('SELECT max(last_call_at) AS at FROM worker_activity WHERE worker=?');
        workersSeen=[...workers.workers.keys()].sort().map(name=>{
          const at=Date.parse(lastCall.get(name).at??'');
          return {name,last_activity_age_ms:Number.isFinite(at)&&at<=capturedAt?capturedAt-at:null,unmediated_effects:workers.workers.get(name).unmediatedEffects};
        });
      } catch { /* Store busy or closing during a restart: workers were not observed. */ }
      let origin=null, pendingRestore=null, markerModeOk=null, clock=null, expiredGrants=null;
      try {
        const resource=new URL(oauth?.OAUTH_AUDIENCE);
        if(['http:','https:'].includes(resource.protocol))origin=resource.origin;
      } catch { /* The configured resource is not available. */ }
      try {
        // Any entry holds the update window (updateWindowOpen); one the updater did not leave as a 0600 file is reported as such.
        const marker=fs.lstatSync(path.join(home,'update-transaction.json'));
        pendingRestore=true; markerModeOk=marker.isFile()&&(marker.mode&0o777)===0o600;
      } catch(error) {
        if(error.code==='ENOENT')pendingRestore=false;
      }
      // The one W4 clock the sign-in consults before any pairing (as.mjs assertClock): status and a short reason only.
      try { const read=store.settlement.readClock(); clock={status:read.status,reason:read.reason??null}; } catch { /* Clock not observed. */ }
      // Built-in sign-in only: configured workers whose unrevoked connection has an expired or missing grant (as-store connectionIsLive).
      if(as) try {
        expiredGrants=as.store.db.prepare("SELECT DISTINCT c.worker FROM connections c LEFT JOIN oidc o ON o.model='Grant' AND o.id=c.grant_id WHERE c.revoked_at IS NULL AND (o.id IS NULL OR (o.expires_at IS NOT NULL AND o.expires_at<=?)) ORDER BY c.worker")
          .all(as.store.now()).map(row=>row.worker).filter(name=>workers.workers.has(name));
      } catch { /* Sign-in store busy: expiry not observed. */ }
      let servingSchema=null, firstMcp=[];
      try { servingSchema=store.db.prepare('PRAGMA user_version').get().user_version; } catch { /* Store schema was not observed. */ }
      if(as)try {
        firstMcp=firstWorkerMcp.read({live:(id,worker)=>workers.workers.has(worker)&&as.store.connectionIsLive(id)});
      } catch { /* Authentication store is unavailable; keep readiness unqualified. */ }
      const setup=evaluateInstallReadiness({now:capturedAt,worker:{serverObserved:firstMcp.some(row=>row.mcp==='server_observed')}});
      return json(res,200,{schema_version:1,captured_at_ms:capturedAt,
        serving_schema:servingSchema,serving_release:packageVersion,
        setup_readiness:{...setup,first_worker_observations:firstMcp},
        owner_attention:{channel:alert.channel,state:alert.state,reason:alert.reason},
        host_checks:hostReadiness(),workers:workersSeen,resource_origin:origin,port_bound:typeof publicServer.address()?.port==='number',
        update_restore_marker:pendingRestore,update_restore_marker_mode_ok:markerModeOk,clock,expired_grants:expiredGrants});
    }
    dryRequested=url.pathname==='/submit-preview';
    if(url.pathname==='/submit'||dryRequested) {
      const requestId=body.assignment?.request_id;
      // This is just response attribution; authority comes from the existing submit/owner fences.
      controlRequestId=typeof requestId==='string'&&/^[-\w]{8,128}$/.test(requestId)?requestId:null;
      // Before anything reads whether the job is stored. The owner is part of the key: nobody waits for somebody else's send.
      if(!dryRequested&&controlRequestId) endTurn=await submitTurns.take(JSON.stringify([controlRequestId,String(body.owner_token)]));
      // Retain only the minimal diagnostic context; never the submitted payload.
      if(!dryRequested&&controlRequestId) try {
        let sender='unattributed';
        try { adminOperator(req); sender='local-owner'; } catch {}
        limitContext={sender,requestId:controlRequestId,worker:body.routing!==undefined||body.continuing_worker_selection===true&&body.worker===undefined?'unassigned':namedWorker(body.worker)};
      } catch { /* diagnostics must not affect submit */ }

    }
    // The T3 thread that waits for this job's result. It is not part of the job or of the offer's identity, so it leaves the body here. Only
    // a program of this user reaches this socket; the A2A requester writes its own body for another party and names no thread.
    const requesterThread=url.pathname==='/submit'&&isThreadId(body?.requester_thread)?body.requester_thread:null;
    if(body?.requester_thread!==undefined) delete body.requester_thread;
    // The agent that sends the job, whoever is to read it, under the same limits (src/work-owner.mjs). In a header: a bridge that does not know
    // it would count it to the job's identity in the body, and a recovery of that offer would then look like another job.
    const sentBy=url.pathname==='/submit'?readSentBy(req.headers[SENT_BY_HEADER]):{};
    // How long the sender judges the job to be. It chooses a worker for a new job and is taken out here: never stored, no part of the job's identity.
    const submitting=url.pathname==='/submit'||url.pathname==='/submit-preview';
    if(submitting) validateSubmitControls({minutes:body?.minutes},{checkWaiting:false});
    const statedMinutes=submitting?body?.minutes:undefined;
    if(body?.minutes!==undefined&&submitting) delete body.minutes;
    // An offer without a worker is judged for each candidate below, and a routing policy in submitPolicy; every other job has its worker now.
    if(statedMinutes!==undefined&&body.routing===undefined&&(body.worker!==undefined||body.continuing_worker_selection!==true)&&!knownRequest(body.assignment?.request_id)) refuseStatedMinutes(namedWorker(body.worker),statedMinutes,body.assignment);
    if(operation?.w2Consent===true)assertW2PrivateSubmission(body);
    else if(body.w2_return!==undefined&&(url.pathname==='/submit'||url.pathname==='/submit-preview'))assertW2OrdinarySubmission(body); // M-137: legacy path gets same ordinary gate
    log({kind:'admin_call',route:url.pathname,method:req.method});
    if(url.pathname==='/submit'&&url.searchParams.get('dry_run')==='1') throw new Error('dry run requires POST /submit-preview; /submit always submits');
    if(url.pathname==='/submit'&&body.dry_run===true) validateSubmitControls(body);
    if(url.pathname==='/submit-preview'&&body.after!==undefined) validateSubmitControls(body,{preview:true,route:'held'});
    const submitsAfter=url.pathname==='/submit'&&body.after!==undefined;
    if(submitsAfter) {
      const id=body.assignment?.request_id;
      const heldReplayCandidate=typeof id==='string'&&hasHeldFollowup(store.db,id);
      // Existing held offers must reach their owner and exact retained-envelope comparison.
      if(!heldReplayCandidate) validateSubmitControls(body,{route:'held'});
      // A held job is replayed later, so a missing consumer is refused now, not when the predecessor ends.
      const heldConsumer=admissionConsumer(typeof body.consumer==='string'?body.consumer:undefined,body.assignment?.schema_version);
      if(!heldReplayCandidate&&!(typeof id==='string'&&store.hasAssignment(id)))
        assertReachable(heldConsumer,body,parseDelivery(body.delivery===undefined?'none':body.delivery),
          selectReachabilityDisposition('held',store.returnModeOf(body.return_mode===undefined?null:{mode:body.return_mode,route:body.return_route})));
      admissionAction(body.action,body.assignment?.schema_version);
      // The name is kept as it was given: who is connected is checked again when the job is released.
      if(trialWorker&&!heldReplayCandidate) workerOfTrial(body.worker,trialAgent());
      // The sender names the worker of a follow-up. Without this, the job was taken here and cancelled when the earlier one ended.
      if(!heldReplayCandidate&&body.worker===undefined&&typeof body.after?.prior_id==='string') linkedSubmitTarget(undefined,{follows:body.after},body.assignment);
      // A predecessor still open: the submit is held and answered here. One that ended: body is rewritten and submitted below.
      threadMessages.record(id,requesterThread); recordSender(store,id,sentBy);
      const reply=submitAfter(store,body,{admitNew:()=>recoveryPoint.assertOpen()});
      if(reply) return json(res,200,reply);
    } else if(url.pathname==='/submit'&&body.follows===undefined&&typeof body.assignment?.request_id==='string'&&hasHeldFollowup(store.db,body.assignment.request_id)) {
      // A retry of a held submit by its plain ID: same owner, same answer. The release replay carries follows, so it passes through.
      store.owner(body.assignment.request_id,body.owner_token);
      validateSubmitControls(body,{route:'held'}); // A read by ID is not proof of the original submit envelope.
      assertHeldRetryContent(store,body);
      return json(res,200,{...heldView(store.db,body.assignment.request_id),duplicate:true});
    }
    if((url.pathname==='/submit'||url.pathname==='/submit-preview')&&body.routing!==undefined) {
      if(body.w2_return!==undefined)throw new Error('w2_inbox_only_does_not_support_policy_routing');
      // Policy work admits its child job later; v1 gives it the default inbox record only.
      if(body.return_mode!==undefined&&store.returnModeOf({mode:body.return_mode,route:body.return_route})!=='inbox_only')
        throw Object.assign(new Error('return_mode_unsupported: policy work returns to the inbox (inbox_only)'),{code:'return_mode_unsupported'});
      if(body.tools!==undefined||body.tool_names!==undefined) throw new Error('attach_requires_one_worker: a job with attached tools must name its worker (--worker NAME), not a routing policy');
      if(body.subagent_id!==undefined||req.headers['x-subagent-owner-capability']!==undefined) throw new Error('subagent_unavailable');
      return json(res,200,await submitPolicy(body,req,url.pathname==='/submit-preview',statedMinutes));
    }
    if(url.pathname==='/submit'||url.pathname==='/submit-preview') {
      if(typeof body.assignment?.request_id==='string'&&store.pullQueue.row(body.assignment.request_id))throw new Error('request_id reserved for policy work; retry with routing');
      // Set before any check below, so every refusal carries typed reasons, answers a dry run with a verdict and is logged.
      rejected=submissionLogLabels(body);
      if(url.pathname==='/submit'&&typeof body.assignment?.request_id==='string') sentId=body.assignment.request_id;
      if(body.assignment?.request_id===absentId) throw new Error('invalid assignment');
      const commandKey=body.command_key===undefined?null:body.command_key;
      const w2Horizon=normalizeW2Horizon(body.w2_return);
      // A required return mode is caller intent, not a suggestion wake routing may downgrade.
      let returnRequest=body.return_mode===undefined?null:{mode:body.return_mode,route:body.return_route};
      store.returnModeOf(returnRequest,w2Horizon);
      const supersedes=body.supersedes===undefined?null:body.supersedes;
      // The Store checks correction authority before preview, and again in the submit transaction.
      const revises=body.revises===undefined?null:body.revises;
      const follows=body.follows===undefined?null:body.follows;
      const destinationRevision=body.destination_revision??null;
      if(body.destination_revision!==undefined&&(typeof destinationRevision!=='string'||!/^sha256:[a-f0-9]{64}$/.test(destinationRevision)))throw new Error('invalid destination_revision');
      if(body.command_key!==undefined&&(typeof commandKey!=='string'||commandKey.length<1||commandKey.length>128)) throw new Error('invalid command_key: use a nonempty string of at most 128 characters');
      const retry=typeof body.assignment?.request_id==='string'&&store.hasAssignment(body.assignment.request_id);
      if(!retry)validateAssignmentAttemptControls(body.assignment);
      validateSubmitControls(body,{preview:dryRequested,checkWaiting:!retry});
      let delivery=parseDelivery(body.delivery===undefined?'none':body.delivery);
      // W2cont-R8/P2-1/P2-4: a resume route stands only for a terminal session the bridge can inspect, for every harness.
      // Admission applies the same wakeRouteDecision the clients do and seals the same disposition and reason: a positively
      // non-terminal (host-followed) session is native_followed, anything unverifiable (unrecorded, no transcript proof, or
      // a harness with no inspector) is inbox_only/session_not_resumable. A retry of an admitted job is never decided
      // again: it keeps the sealed delivery and return mode, so the same request cannot flip disposition between attempts.
      // Only a retry naming a different resume route than the sealed one is left alone, for the retry conflict to refuse.
      if(retry) {
        const sealed=store.db.prepare('SELECT delivery FROM assignments WHERE request_id=?').get(body.assignment.request_id)?.delivery??'none';
        const requested=body.delivery===undefined?'none':body.delivery;
        if(requested==='none'||sealed==='none'||requested===sealed) {
          if(sealed==='none'&&typeof requested==='string'&&requested.startsWith('resume:')&&body.return_binding_reason===undefined)
            body.return_binding_reason=wakeRouteDecision(requested,{dataDir}).reason??RETURN_BINDING_NOT_RESUMABLE;
          if(sealed!=='none') delete body.return_binding_reason;
          delivery=parseDelivery(sealed); body.delivery=sealed;
        }
      } else if(delivery.mode==='resume') {
        const decision=wakeRouteDecision(body.delivery,{dataDir});
        if(decision.route==='none') {
          delivery=parseDelivery('none'); body.delivery='none'; body.return_binding_reason=decision.reason;
          if(returnRequest===null)
            returnRequest={mode:decision.mode,...(decision.mode==='native_followed'?{route:'claude-transcript'}:{})};
        }
      }
      const destination=await destinations.for(delivery), owner=str(body.owner_token,'owner_token',128);
      if((returnRequest?.route==='claude-transcript'&&delivery.mode!=='none')||
         (returnRequest?.mode==='native_followed'&&delivery.mode==='resume'))
        throw new Error('native-followed results cannot arm a receiver continuation');
      if(body.return_binding_reason!==undefined&&!RETURN_BINDING_REASONS.includes(body.return_binding_reason)) throw new Error('invalid return_binding_reason');
      // Profile mode: T3 delivery needs the t3 command on this host. Refuse before anything is stored, with the recovery in the message.
      if(delivery.mode==='t3'&&!legacyProfile&&!(await (await import('./t3.mjs')).t3Available())) throw new Error('delivery t3:... needs T3 Code, but the t3 command was not found on PATH on the bridge host; submit without --deliver/--thread (quiet delivery) or install T3 Code');
      if(!body.assignment||typeof body.assignment!=='object'||Array.isArray(body.assignment)) throw new Error('invalid assignment: must be a JSON object');
      if(typeof body.assignment.request_id!=='string'||!/^[-\w]{8,128}$/.test(body.assignment.request_id)) throw new Error('invalid assignment: request_id is required and must be 8-128 letters, digits, _ or -');
      if(!Array.isArray(body.assignment.inputs)) throw new Error('invalid assignment: inputs must be an array (use [] when the assignment has no repository input)');
      // Bind the original owner wire offer, not the payload after server normalization.
      const offerFingerprint=body.continuing_worker_selection===true?workOfferFingerprint(body,owner):null;
      let agent=trialAgent();
      const askedAgent=body.worker;
      // A job that is already here goes to nobody new when it is sent again.
      if(trialWorker&&body.worker!==undefined) body.worker=retry?trialWorker:workerOfTrial(body.worker,agent);
      for(const input of body.assignment.inputs) if(typeof input?.github_repo==='string') input.github_repo=canonicalGithubRepo(input.github_repo);
      if(Object.hasOwn(body.assignment,'protocol')&&(!retry||store.isProtocolJob(body.assignment.request_id))) {
        if(catalogProfile!=='protocol-v0')throw new Error('protocol jobs require DALAN_CATALOG_PROFILE=protocol-v0');
        validateProtocol(body.assignment.protocol);
      }
      const subagentOptions={id:body.subagent_id,credential:req.headers['x-subagent-owner-capability'],offerFingerprint,overlap:body.overlap};
      if(body.subagent_id!==undefined&&Object.hasOwn(body.assignment,'protocol')) throw ownerAccessError('subagent_unavailable');
      const subagentGrant=store.checkSubagentSubmission(body.assignment.request_id,owner,subagentOptions,
        [follows?.prior_id,revises?.prior_id,supersedes?.target_id]);
      // A wake only reaches the owner's own session: quiet while wake is off for the harness (nothing can start there) or on with that session recorded.
      const quietRoute=delivery.mode==='none'||(delivery.mode==='resume'&&returnRouteIsQuiet({wakeOn:w2Wake.isOn,dataDir,...delivery}));
      const privateOwnerProse=quietRoute&&subagentGrant!==null&&req.headers['x-owner-capability']===owner;
      requireSupportedAssignmentVersion(body.assignment);
      // A retry that omits the consumer keeps the admitted one, so an exact retry returns its original receipt (the store refuses a changed one).
      const sentConsumer=typeof body.consumer==='string'?body.consumer:undefined;
      const consumer=sentConsumer===undefined&&store.hasAssignment(body.assignment.request_id)?null:admissionConsumer(sentConsumer,body.assignment.schema_version);
      if(!retry) {
        const heldAdmission=submitsAfter||(follows!==null&&hasHeldFollowup(store.db,body.assignment.request_id));
        const selectedMode=store.returnModeOf(returnRequest,w2Horizon);
        assertReachable(consumer,body,delivery,selectReachabilityDisposition(heldAdmission?'held':'direct',selectedMode));
      }
      // A retry that omits the action keeps the admitted one, so an exact retry returns its original receipt (the store refuses a changed one).
      // A continuing offer is read by the agent that makes it, so an offer that names no action says just that.
      const offered=body.subagent_id!==undefined&&body.assignment.schema_version>=CONSUMER_CONTRACT_VERSION?OFFER_ACTION:undefined;
      const action=(body.action===undefined||body.action===null)&&store.hasAssignment(body.assignment.request_id)?null:admissionAction(body.action??offered,body.assignment.schema_version);
      // v3 Amendment 10: a linked follow-up carries its predecessor's result whatever route sent it, decided here once.
      // After the offer fingerprint, which binds the wire offer as sent; a retry keeps what its first admission sealed.
      let priorResultCarried=false;
      if(follows!==null) ({assignment:body.assignment,carried:priorResultCarried}=followCarry(store,body.assignment,follows,
        retry?JSON.parse(store.db.prepare('SELECT payload FROM assignments WHERE request_id=?').get(body.assignment.request_id).payload):undefined));
      // Decided here for every way of sending: a correction that names no paths has those of its first job, without the files kept out of
      // it. Only for the sender of that job; checkRetry below refuses anybody else.
      let kept=null, keptNote=null, inheritedScope=false;
      const ownsPrior=revises&&(()=>{ try { store.owner(revises.prior_id,revises.prior_token); return store.hasAssignment(revises.prior_id); } catch { return false; } })();
      const sent=ownsPrior&&retry&&!namesPaths(body.assignment)?sentPaths(readAdmissionRecord(store.db,body.assignment.request_id).scope_diff):undefined;
      if(sent) { if(sent.length) body.assignment={...body.assignment,scope_paths:sent}; }
      else if(ownsPrior) {
        const prior=store.get(revises.prior_id).assignment;
        kept=keptFromCorrected(prior,readAdmissionRecord(store.db,revises.prior_id).scope_diff,body.assignment);
        if(kept?.scope_paths&&!(revises.require_active_prior===true&&prior.paged_read_scope===true)) {
          body.assignment={...body.assignment,scope_paths:kept.scope_paths};
          inheritedScope=true;
          keptNote=keptPathsNote(revises.prior_id,kept.scope_paths);
        } else if(kept===null&&revises.require_active_prior===true&&body.assignment?.execution_scope==='implementation'&&!namesPaths(body.assignment)&&
          body.assignment.inputs?.some?.(input=>input?.github_repo)) body.assignment={...body.assignment,scope_paths:['.']}; // another repository is new work, and a change job gets it whole
      }
      let payload=renderAssignment(body.assignment);
      if(!payload||!payload.brief||!Array.isArray(payload.inputs)||typeof payload.expected_output!=='string'||typeof payload.execution_scope!=='string') {
        const wrong=payload?[!payload.brief&&'brief',!Array.isArray(payload.inputs)&&'inputs (an array)',typeof payload.expected_output!=='string'&&'expected_output (a string)',typeof payload.execution_scope!=='string'&&'execution_scope (a string)'].filter(Boolean):[];
        throw new Error(`invalid assignment: needs schema_version 1, brief, inputs, expected_output and execution_scope${wrong.length?`; missing or wrong: ${wrong.join(', ')}`:''}`);
      }
      const continuingSelection=body.continuing_worker_selection===true;
      if(w2Horizon&&(!commandKey||delivery.mode!=='none'||continuingSelection||subagentOptions.id!==undefined||
        payload.execution_scope!=='read-only'||Object.hasOwn(payload,'protocol')))
        throw new Error('w2_inbox_only_requires_keyed_ordinary_read_only');
      if(continuingSelection&&!privateOwnerProse)throw ownerAccessError('subagent_unavailable');
      if(continuingSelection&&retry)store.owner(payload.request_id,owner);
      const requiredCapabilities=parseRequiredCapabilities(body.required_capabilities);
      const admittedExecution=retry?store.db.prepare('SELECT execution FROM assignments WHERE request_id=?').get(payload.request_id)?.execution:undefined;
      const fillsInWorker=mayFillInWorker({requested:body.execution,admitted:admittedExecution,
        profileDefault:workers.defaultExecution,assignment:payload,isNew:!retry,review:body.review===true});
      // A worker with a declared destination may run commands only if the sender approved exactly that: the revision names the
      // execution. An approval for `none` stays an approval for `none`.
      const mayRunCommands=name=>{
        if(!fillsInWorker) return false;
        try {
          const scope=store.destinationSnapshot(name,'worker',payload);
          return (scope?.revision??null)===destinationRevision;
        } catch { return false; } // the send meets the same error below, with its own words
      };
      const executionFor=(name,implicitHostReady=false)=>admissionExecution({requested:body.execution,admitted:admittedExecution,
        profileDefault:workers.defaultExecution,implicitHostReady,implicitWorker:mayRunCommands(name)});
      let {explicit:explicitExecution,effective:jobExecution}=admissionExecution({requested:body.execution,
        admitted:admittedExecution,profileDefault:workers.defaultExecution});
      const quietOffer=quietRoute&&body.review!==true&&body.allow_main!==true&&body.sensitive_scope_override===undefined;
      // Implementation work that names no worker goes only to workers the owner marked auto_implementation.
      const autoImplementation=quietOffer&&payload.execution_scope==='implementation';
      const autoAllowed=quietOffer&&(payload.execution_scope==='read-only'&&jobExecution==='none'||autoImplementation);
      const autoCandidates=()=>ownWorkers(workers).filter(w=>!autoImplementation||workers.workers.get(w)?.autoImplementation===true);
      const kind=typeof body.meta?.task_kind==='string'?body.meta.task_kind:payload.execution_scope;
      const priority=body.background===true?'background':'normal';
      const refusals=new Map();
      const candidateModes=new Map();
      let unavailableCandidate=false;
      // For a change that names no worker: the workers this job and repository could go to, so that no other name is offered.
      // Allowed is what the repository rule says. A relationship that ended is its own reason, never an argument to allow another.
      const relationshipEnded=name=>Boolean(store.db.prepare('SELECT ended_at FROM relationships WHERE counterpart_ref=? ORDER BY rowid DESC LIMIT 1').get(name)?.ended_at);
      const namedRepo=()=>payload.inputs.find(input=>typeof input?.github_repo==='string')?.github_repo;
      // A named worker whose relationship ended: said as such, together with the repository rule where that refuses it too.
      const pinnedEnded=name=>{
        if(!workers.workers.has(name)||!relationshipEnded(name)) return undefined;
        try { assertTarget(repoPolicyFor(payload),name); assertRepoAllowed(name,payload); return {}; }
        catch { return {notAllowed:namedRepo()}; }
      };
      const unnamedChange=()=>{
        const configured=ownWorkers(workers), passes=check=>name=>{ try { check(name); return true; } catch { return false; } };
        const ruled=configured.filter(passes(name=>{ assertTarget(repoPolicyFor(payload),name); assertRepoAllowed(name,payload); }));
        const allowed=ruled.filter(passes(name=>store.relationshipForSubmission(name)));
        return {repo:namedRepo(),configured,allowed,ended:allowed.length?[]:ruled,alsoEnded:ruled.length?[]:configured.filter(relationshipEnded)};
      };
      const candidate=(name,rank=false,recordMode=url.pathname!=='/submit-preview')=>{
        try{
          assertTarget(repoPolicyFor(payload),name);
          refuseStatedMinutes(name,statedMinutes,null);
          assertRepoAllowed(name,payload);
          // A worker whose relationship ended is not a candidate: picking it would only end in a relationship_ended refusal.
          store.relationshipForSubmission(name);
          const snapshot=store.destinationSnapshot(name,executionFor(name).effective,payload);
          if(snapshot&&(!snapshot.policy.allowed||snapshot.revision!==destinationRevision)) {
            refusals.set(name,'The worker destination is not approved for this request.');
            unavailableCandidate=true;
            return null;
          }
          const required=jobExecution==='host'?requiredCapabilities?.filter(x=>ADAPTER_CAPABILITY_NAMES.includes(x)):requiredCapabilities;
          const adapter=workers.workers.get(name)?.adapter;
          admitAdapterCapabilities(adapter,required,catalogProfile,{registryQuestions:adapter==='registry-questions-v1'&&
            toolRegistry.hasWorkerTools(name,questionDefinitions,{kind:'worker_question'})});
          if(jobExecution==='host'&&(payload.execution_scope==='implementation'||requiredCapabilities))
            admitHostExecution(requiredCapabilities?.filter(x=>!ADAPTER_CAPABILITY_NAMES.includes(x)&&x!==PINNED_CHECKOUT_PREPARED_DEPENDENCIES));
          const principals=as
            ? releaseTargets().filter(x=>x.worker===name&&canonicalScopes(as.store.activeConnection(name)?.scopes?.split(/\s+/)??[]).has('dalan.work'))
            : store.activeSubscriptions().filter(x=>x.worker===name).map(x=>({subject:x.principal}));
          // A no-OAuth single local worker needs no remote OAuth registration.
          if(!principals.length&&!oauth&&ownWorkers(workers).length===1)principals.push({subject:'local-principal'});
          if(!principals.length) {
            refusals.set(name,'No active worker connection is available.');
            unavailableCandidate=true;
            return null;
          }
          const mode=store.workerMode(name,{record:recordMode});
          candidateModes.set(name,mode);
          const evidenced_mode=mode.evidenced_mode;
          if(!rank)return {worker:name,evidenced_mode};
          const forecast=store.admissionAnswer(name,kind,priority);
          return {worker:name,evidenced_mode,free_lanes:store.holdingBreak(name)?0:Math.max(...principals.map(p=>store.freeLanes(p.subject,name,redeliveryLimits.laneCapacity,claimCapacity))),
            admission_ms:forecast.latency?.claimed?.p50_ms,ahead:forecast.ahead?.count};
        }catch(error){
          // Keep the first check that refused each worker, so the requester can correct that field.
          if(typeof error?.message==='string'&&!refusals.has(name))refusals.set(name,publicErrorText(error,'worker eligibility').slice(0,300));
          return null;
        }
      };
      // Ordinary legacy submissions retain their original selection and wire.
      // Exact continuing replays and successors retain authenticated binding.

      // v3 W6.2: a requester without the operator key that asks for more than the standing scope is held for the owner's
      // confirmation of this exact preview, never admitted silently and never left without a way forward. A home with no
      // workers.json has no standing scope yet, so its deny-by-default repository policy stays a refusal.
      const operatorPresented=(()=>{try{adminOperator(req);return true;}catch{return false;}})();
      const requesterRouteAtSubmit=resolveRequesterRoute({headers:req.headers,body,secret:readOwnerSecret(store.ownerSecretFile)});
      const homeOwnerPresented=requesterRouteAtSubmit!==ROUTE_UNLABELLED||store.homeOwnerSubmitting(body.assignment.request_id,owner,body.subagent_id);
      if(limitContext&&limitContext.sender!=='local-owner')try {
        limitContext.sender=requesterRouteAtSubmit==='work_offer'?'work-offer:'+createHash('sha256').update(body.subagent_id).digest('hex'):requesterRouteAtSubmit;
      } catch {}
      const requesterScope=url.pathname==='/submit'&&!retry&&!operatorPresented&&!Object.hasOwn(payload,'protocol')&&supersedes===null&&revises===null&&follows===null;
      let scopeApproval=null;
      const scopePreview=(payload, worker, exceeds)=>{
        const relationship=store.relationshipForSubmission(worker,body.relationship_id??null)?.relationship_id??null;
        const execution=executionFor(worker).effective;
        const disclosure=store.destinationSnapshot(worker,execution,payload);
        const {assignment:ignored,owner_token:ignoredOwner,...admission}=body;
        return scopeSnapshot({payload,worker,delivery:body.delivery??'none',disclosure,execution,exceeds,relationship,admission});
      };
      if(requesterScope) {
        const scopeWorker=body.worker??(ownWorkers(workers).length===1?ownWorkers(workers)[0]:null);
        const exceeds=[];
        const repo=payload.inputs.find(input=>typeof input?.github_repo==='string')?.github_repo;
        if(repo!==undefined&&!workers.legacy&&scopeWorker!==null&&workers.workers.has(scopeWorker)&&payload.inputs.length===1&&!repoPolicyFor(payload).allowsRepo(scopeWorker,repo)
          // An offer to a worker whose relationship ended is not held for the repository: it is refused below with both causes.
          &&!(continuingSelection&&relationshipEnded(scopeWorker))) exceeds.push('repo');
        if(exceeds.length) {
          assertTaskSize(payload);
          const snapshot=scopePreview(payload,scopeWorker,exceeds);
          const ownerHash=createHash('sha256').update(owner).digest('hex');
          const held=store.transaction(()=>requireConfirmation(store.db,{snapshot,ownerHash,nowMs:store.nowMs(),stamp:store.stamp}));
          if(!held.admitted) throw Object.assign(held.error,{heldRepository:{worker:scopeWorker,repo}});
          scopeApproval={snapshot,binding:held.binding,ownerHash};
        }
      }
      const existingRequest=retry?store.get(payload.request_id):null,storedTarget=existingRequest?.target_worker;
      const routingBinding=storedTarget??subagentGrant?.binding?.target_worker;
      const legacyContinuing=continuingSelection&&workers.legacy&&payload.execution_scope==='read-only';
      const routed=continuingSelection&&!legacyContinuing&&!routingBinding&&body.worker===undefined;
      // This private single-target route already exposes the configured roster.
      // Interpret capitalization only for a new explicit selection, never a caller
      // identity, successor, retained binding, replay, or policy-worker offer.
      const freshExplicit=!continuingSelection&&!retry&&body.worker!==undefined&&
        body.subagent_id===undefined&&subagentGrant===null&&follows===null&&revises===null&&supersedes===null&&
        body.relationship_id===undefined&&commandKey===null&&!Object.hasOwn(payload,'protocol');
      // Amendment 13: a new job that names no worker goes to one Dalan picks among those allowed for it, and can pass on later.
      // A follow-up, correction or replacement keeps the rule that the sender names it.
      const unnamed=!continuingSelection&&redeliveryLimits.carryJobs&&body.worker===undefined&&body.relationship_id===undefined&&
        body.subagent_id===undefined&&subagentGrant===null&&revises===null&&follows===null&&supersedes===null&&
        !Object.hasOwn(payload,'protocol')&&!workers.legacy&&ownWorkers(workers).length>1;
      // A worker that cannot run commands now gets no job that needs them while another one fits.
      const lacksCommands=name=>{const disk=store.diskBuildHold(name,payload);if(disk)return disk;const state=needsCommands(executionFor(name).effective)?store.cannotRunCommands(name):null;return state?.free_gb===undefined?state:null;};
      const pickWorker=()=>{
        const names=choosableWorkers(workers,payload.execution_scope);
        const who={consumer:consumer??null,scope:payload.execution_scope};
        const ranked=preferredWorkers(store,names,who).map(w=>candidate(w,true)).filter(Boolean);
        if(ranked.length) return resolveContinuingWorker({candidates:ableFirst(ranked,c=>lacksCommands(c.worker)),refusals});
        // Nothing is connected yet: queue for a worker that is allowed, as a named submit would.
        const fits=preferredWorkers(store,names,who).filter(w=>!tooLongFor(redeliveryLimits.workerLongestStatedMinutes,w,statedMinutes)&&
          allowedNow(store,w,payload,{execution:executionFor(w).effective,requiredCapabilities}));
        // One whose relationship ended is picked only when no other fits; the send then says why it is refused.
        const allowed=ableFirst(fits.filter(w=>!relationshipEnded(w)),lacksCommands)[0]??fits[0];
        if(allowed) return allowed;
        const why=[...refusals].map(([w,m])=>`${w}: ${m}`).join('; ');
        throw new Error(`no worker is allowed for this job${why?` (${why})`:''}; allow one with dalan worker allow NAME OWNER/REPO, or name a worker with --worker NAME`);
      };
      // A choice among workers compares their forecasts; the history behind them is read first, without holding up anybody.
      // So does a send to a named worker that shows no sign of life: its warning names a better one.
      const namedSilent=!retry&&freshExplicit&&!routingBinding&&!scopeApproval&&Boolean(silentPickup(store,body.worker));
      if(!retry&&(unnamed||routed&&autoAllowed||namedSilent)) await store.refreshForecasts(()=>preferredWorkers(store,
        unnamed?choosableWorkers(workers,payload.execution_scope):namedSilent?ownWorkers(workers).filter(w=>w!==body.worker):autoCandidates(),{consumer:consumer??null,scope:payload.execution_scope}).filter(name=>candidate(name,false,!namedSilent)),kind);
      const target=unnamed
        ? (retry?storedTarget:pickWorker())
        : continuingSelection&&!legacyContinuing
        ? resolveContinuingWorker({pin:body.worker,boundTarget:routingBinding,autoAllowed,refusals,
            candidates:routingBinding?[]:body.worker!==undefined?[candidate(body.worker)].filter(Boolean):
              autoAllowed?ableFirst(preferredWorkers(store,autoCandidates(),{consumer,scope:payload.execution_scope}).map(w=>candidate(w,true)).filter(Boolean),c=>lacksCommands(c.worker)):[],
            unavailableCandidate,
            pinnedEnded:!routingBinding&&body.worker!==undefined?pinnedEnded(body.worker):undefined,
            unnamed:autoImplementation&&!autoCandidates().length?unnamedChange():undefined})
        : retry?(body.worker===undefined?storedTarget:submitTarget(workers,body.worker))
        : freshExplicit?submitFreshExplicitTarget(workers,body.worker):linkedSubmitTarget(body.worker,{follows,revises,supersedes},payload);
      // R-15: a new send without pickup evidence still queues at its chosen
      // worker, whether named or not. Replays and bound successors keep their
      // existing receipt and binding; advice never changes the selected worker.
      let pickupWarning=null,pickupEvidence=null;
      const effectiveTarget=target??'dot';
      if(!retry&&!routingBinding){
        try{
          pickupEvidence=store.workerPickupEvidence(effectiveTarget,{mode:candidateModes.get(effectiveTarget),record:url.pathname!=='/submit-preview'});
          // A person who named the worker knows it: a call a moment ago or a job in its hands is enough. A choice that Dalan made needs a pickup route.
          if(body.worker===undefined) pickupEvidence={...pickupEvidence,recent:false,holding:false};
        }catch{}
        pickupWarning=pickupWarningFor(effectiveTarget,pickupEvidence);
        // Only a fresh choice may be compared with others. Use the same
        // admission candidate checks, and read other modes without writing them.
        if(pickupWarning&&pickupEvidence&&(freshExplicit||unnamed||routed&&autoAllowed)&&!scopeApproval) {
          try {
            const names=(freshExplicit?ownWorkers(workers):unnamed?choosableWorkers(workers,payload.execution_scope):autoCandidates()).filter(w=>w!==effectiveTarget);
            const ready=preferredWorkers(store,names,{consumer:consumer??null,scope:payload.execution_scope}).map(w=>candidate(w,true,false)).filter(c=>c&&['push','poll'].includes(c.evidenced_mode)&&c.free_lanes>0);
            const alternative=ready.length?resolveContinuingWorker({candidates:ready}):null;
            pickupWarning=pickupWarningFor(effectiveTarget,pickupEvidence,alternative);
          }catch{} // advisory failure does not alter the send or its observed warning
        }
      }
      // Every send says how its job starts, with or without a named worker. A worker seen polling or subscribed needs no line.
      let howItStarts=null;
      if(!retry&&!continuingSelection&&!routingBinding&&!['push','poll'].includes(pickupEvidence?.mode.evidenced_mode))
        howItStarts=pickupEvidence?.mode.runner==='stopped'?stoppedLine(effectiveTarget):agent?.worker===effectiveTarget?agentStartLine(agent):startLine(effectiveTarget);
      // A worker that Dalan wakes counts as waiting for jobs until its wakes stay without an answer.
      else if(!retry&&pickupEvidence?.mode.evidenced_mode==='push') {
        try {const quiet=store.quietWorker(effectiveTarget); if(quiet) howItStarts=silentWakesLine(effectiveTarget,quiet,store.nowMs());}catch{} // advice only: it never stops a send
      }
      if(!retry) { for(const name of [target??'dot',...payload.attempts?.allow??[]]) assertTarget(workers,name); refuseStatedMinutes(target??'dot',statedMinutes,payload); }
      if(existingRequest) {
        assertRepoAllowed(storedTarget,existingRequest.assignment);
      }
      assertRepoAllowed(storedTarget??target??'dot',payload,scopeApproval);
      // Attached command tools: only a requester holding the owner key may attach, and every refusal comes before anything is stored.
      let attachPrepared=null,attachSaved=[];
      const savedGenerations=new Map();
      const attachExpiries={};
      if(body.tools!==undefined||body.tool_names!==undefined) {
        // Inline definitions need the owner key. A saved name needs none: the owner saving the tool on this computer was the grant.
        if(body.tools!==undefined) { try { adminOperator(req); } catch { throw new Error('attach_requires_owner: attaching an inline tool definition to a job needs the owner key (run dalan submit from the owner account on this computer, or ask the owner to save the tool with dalan tool save --file PATH and attach it by name with --use-tool NAME)'); } }
        const savedNow=body.tool_names!==undefined?savedTools.resolve(body.tool_names,{worker:storedTarget??target??'dot',repo:payload.inputs?.[0]?.github_repo}):[];
        for(const saved of savedNow) if(saved.expires_at) attachExpiries[saved.tool.name]=saved.expires_at;
        attachSaved=savedNow.map(saved=>saved.tool.name);
        for(const saved of savedNow) savedGenerations.set(saved.tool.name,saved.generation);
        const attachSpecs=[...(body.tools??[]),...savedNow.map(saved=>saved.tool)];
        try { attachPrepared=await lentTools.prepareAttach(toolRegistry,attachSpecs,{requestId:payload.request_id,worker:storedTarget??target??'dot',exists:retry,savedGenerations}); }
        catch(error) { if(error instanceof LentError||error instanceof RegistryError) throw new Error(`${error.code}: ${error.message}`); throw error; }
      }
      const admittedNonRepoNames=attachedReferenceNames(attachPrepared,payload.request_id);
      const dryRun=url.pathname==='/submit-preview';
      if(body.assignment&&Object.hasOwn(body.assignment,'scope_excluded')) throw new Error('assignment declares scope_excluded; only the bridge records what it dropped from a scope');
      if(body.assignment&&Object.hasOwn(body.assignment,'paged_read_scope')) throw new Error('only the bridge can record a paged read scope');
      const declaredSource=body.meta?.source??'agent';
      for(const [value,label] of [[body,'submit request'],[body.meta,'meta'],[body.assignment,'assignment']]) assertNoDeclaredConsumer(value,label,declaredSource);
      const meta=normalizeMeta(body.meta);
      // Advisory only, and not when a required operator authorization has not been checked.
      previewMayReportAdmission=body.allow_main!==true;
      admission=()=>{
        const priority=body.background===true?'background':'normal';
        const kind=meta.task_kind??(body.review===true?'review':payload.execution_scope??'unknown');
        return store.admissionAnswer(storedTarget??target??'dot',kind,priority,
          // The job a supersede replaces leaves the queue when this one is stored, so it is not ahead.
          {excludeIds:[payload.request_id,supersedes?.target_id??null],createdBefore:existingRequest?.created_at??null,
            execution:jobExecution,requiredCapabilities:requiredCapabilities?JSON.stringify(requiredCapabilities):null,
            protocol:Object.hasOwn(payload,'protocol')});
      };
      // A retry of an older row is not judged again; only a new submission has to prove the source it claims.
      if(!store.hasAssignment(payload.request_id)) {const refused=unprovenSource({request_id:payload.request_id,payload,meta},body.background===true?'background':'normal'); if(refused) throw new Error(refused);}
      {const input=payload.inputs[0];if(!store.hasAssignment(payload.request_id)&&payload.execution_scope==='implementation'&&body.review!==true&&input?.head_sha&&input.head_sha!==input.base_sha) throw new Error('head_sha_unsupported: implementation scope checks out base_sha; pin base_sha to the revision to work on, or use --review or read-only scope for head_sha');}
      if(body.allow_main===true) adminOperator(req);
      previewMayReportAdmission=true;
      destination.admit(delivery,{allowMain:body.allow_main===true});
      if(body.sensitive_scope_override!==undefined&&(typeof body.sensitive_scope_override!=='string'||!body.sensitive_scope_override)) throw new Error('invalid sensitive scope override');
      // A retry validates nothing and sends the original assignment, so the identity of a request is the assignment as submitted,
      // even when validation changed the stored brief (scope narrowing, the appended allow-list).
      const submitted=payload;
      const isNew=!store.hasAssignment(payload.request_id);
      if(isNew&&dryRun) store.relationshipForSubmission(target,body.relationship_id??null);
      // Reject immutable retry conflicts using the persisted binding before any external destination inspection.
      // A matching retry still validates the current destination below; this does not accept stale environment evidence.
      // A sender that named no worker is not held to the one the job is with now: it may have passed on since.
      const namedTarget=unnamed||routed?undefined:target;
      const exactRetry=store.checkRetry(submitted,delivery,existingRequest?.environment_id,owner,body.review===true,body.background===true?'background':'normal',meta,submitted,retry?namedTarget:target,explicitExecution,requiredCapabilities,commandKey,supersedes,destinationRevision,revises,follows,body.caller_waiting,w2Horizon,returnRequest);
      validateSubmitWaiting(body,{exactReplay:commandKey!==null&&exactRetry?.duplicate===true});
      const assignedWorker=storedTarget??target??'dot';
      jobExecution=executionFor(assignedWorker).effective;
      const assertWorkerAdapter=()=>admitWorkerAdapter(assignedWorker,jobExecution,requiredCapabilities);
      // Before the checks of the job, which use the queue waits, and again after them: they can take longer than a figure is kept.
      const refreshForecast=()=>store.refreshForecasts(()=>[assignedWorker],meta.task_kind??(body.review===true?'review':payload.execution_scope??'unknown'));
      await refreshForecast();
      let order=null;
      const preparedCheckDefinitions=new Map();
      if(isNew) {
        // checkRetry has already verified the prior owner's capability and the active worker.
        const priorAssignment=revises?.require_active_prior===true?store.get(revises.prior_id).assignment:null;
        const inheritedExclusions=priorAssignment?priorAssignment.scope_excluded:kept?.left_out;
        order=await compileWorkOrder({assignment:payload,inheritedScope,privateOwnerProse,review:body.review===true,priority:body.background===true?'background':'normal',jobExecution,requiredCapabilities,meta,maxQueued:body.max_queued??null,deferQueued:body.defer_queued??null,
          excludeSensitive:body.exclude_sensitive===true,sensitiveScopeOverride:body.sensitive_scope_override??null,target:target??'dot'},{
          render:renderAssignment,
          admitExecution:(p,r)=>{
            assertWorkerAdapter();
            // No usable executor, or a required capability the backend does not declare verified: never degraded to a run without it.
            if(r.jobExecution==='host'&&(p.execution_scope==='implementation'||r.requiredCapabilities)) admitHostExecution(r.requiredCapabilities?.filter(name=>!ADAPTER_CAPABILITY_NAMES.includes(name)&&name!==PINNED_CHECKOUT_PREPARED_DEPENDENCIES));
          },
          validate:(p,{warnings,onPolicy})=>validateSubmissionAsync(p,{onPolicy,sensitiveScopeOverride:body.sensitive_scope_override??null,warnings,excludeSensitive:body.exclude_sensitive===true,review:body.review===true,worker:storedTarget??target??'dot',inheritedExclusions,pagedCorrected:priorAssignment?null:kept?.paged??null,
            privateOwnerProse,
            filteredHostRead:privateOwnerProse&&jobExecution==='host'&&body.exclude_sensitive===true,
            admittedNonRepoNames,
            allowPagedReadScope:workspaceEnabled&&jobExecution==='none'&&!p.protocol,
            pagedReadPrior:priorAssignment?.paged_read_scope===true?priorAssignment:null}),
          admitReadiness:p=>{
            if(p.execution_scope!=='implementation') return null;
            const readiness=admitImplementation(p,{execution:jobExecution,worker:storedTarget??target??'dot',preparedDefinitions:preparedCheckDefinitions});
            if(!dryRun) log({kind:'check_readiness',request_id:p.request_id,...readiness});
            return readiness;
          },
          preflight:p=>preflightPR(p),
          // Advisory only, like Store.submit: a supersede target leaves the queued count unchanged. Store.submit rechecks it in its transaction.
          state:r=>({...(pause=>({paused:!!pause,pause_reason:pause?.reason??null,paused_until:pause?.until?new Date(pause.until).toISOString():null}))(store.pause()),
            worker_break:store.holdingBreak(r.target),
            ...store.admissionQueueCounts(r.target,body.background===true?'background':'normal',body.caller_waiting===true,supersedes?.target_id??null)}),
          kind:(r,p)=>r.meta?.task_kind??(r.review?'review':p.execution_scope??'unknown'),
          defaultValidity:(kind,r)=>legacyProfile?store.defaultValidUntil(r.target,kind):{valid_until:null,source:'requester_deadline_only'},
          retryAfterSeconds:r=>{const w=store.queueWaitsMs(r.target,r.meta?.task_kind??(r.review?'review':'unknown'));return w.length?Math.min(3600,Math.max(60,Math.round(w[Math.floor(w.length/2)]/1000))):300;},
          deferQueued:envDeferQueued});
        // A refusal keeps the message the old path threw; the typed reasons ride along on it. A dry run reports every verdict as a 200.
        if(!dryRun&&(order.verdict==='reject'||order.verdict==='clarify'||order.blocking)) {
          if(operatorPresented||homeOwnerPresented)recordNonstoredAdmission(store.db,submitted.request_id,order.admission);
          throw Object.assign(order.refusal,{verdict:order.verdict,reasons:order.reasons,bytes:order.bytes});
        }
        payload=order.payload;
      }
      const {environmentId,generation}=(dryRun&&order&&order.verdict!=='admissible')?{}:await destination.validate(delivery);
      if(payload) await refreshForecast(); // a preview that refuses the job has none
      // An awaited repository/destination lookup may outlive a host policy edit.
      assertRepoAllowed(storedTarget??target??'dot',existingRequest?.assignment??payload,scopeApproval);
      // Who the requester allowance applies to (v3 W6.2): a continuing offer for a text job from a caller without the owner key.
      const heldToRequesterAllowance=()=>continuingSelection&&!Object.hasOwn(payload,'protocol')&&isTextJob(payload)&&supersedes===null&&revises===null&&follows===null&&
        (()=>{try{adminOperator(req);return false;}catch{return true;}})();
      // A preview never says "admissible" for a submit the real call would refuse; it checks the allowance and records nothing.
      if(dryRun&&payload&&!store.hasAssignment(payload.request_id)&&heldToRequesterAllowance()) assertRequesterAllowance(store.db,loadRequesterAllowance(),store.nowMs());
      if(dryRun) store.checkRetry(submitted,delivery,environmentId,owner,body.review===true,body.background===true?'background':'normal',meta,submitted,target,explicitExecution,requiredCapabilities,commandKey,supersedes,destinationRevision,revises,follows,body.caller_waiting,w2Horizon,returnRequest);
      // Baseline admission has already validated the route without host checks and sealed the
      // requested repository scope. A positive host observation may improve
      // only that ordinary job, never replace a required disclosure or approval.
      let untestedBecause=null,untestedNote=null;
      const chooseImplicitHost=()=>{
        untestedBecause=null;untestedNote=null;
        if(!order||order.blocking||!['admissible','defer'].includes(order.verdict))return null;
        if(!mayObserveImplicitHost({requested:body.execution,admitted:admittedExecution,
          profileDefault:workers.defaultExecution,assignment:payload,isNew:isNew&&!store.hasAssignment(payload.request_id),
          ordinary:!scopeApproval&&!attachPrepared&&!Object.hasOwn(payload,'protocol')&&body.review!==true}))return null;
        try {
          const noneScope=store.destinationSnapshot(assignedWorker,'none',payload);
          const hostScope=store.destinationSnapshot(assignedWorker,'host',payload);
          if((noneScope?.revision??null)!==(hostScope?.revision??null)||
            (hostScope?.revision??null)!==destinationRevision||(hostScope&&!hostScope.policy.allowed))return null;
          admitWorkerAdapter(assignedWorker,'host',requiredCapabilities);
          admitHostExecution(requiredCapabilities?.filter(name=>!ADAPTER_CAPABILITY_NAMES.includes(name)&&name!==PINNED_CHECKOUT_PREPARED_DEPENDENCIES));
          const definitions=new Map();
          const checked=admitImplementation(payload,{execution:'host',worker:assignedWorker,preparedDefinitions:definitions});
          const repo=payload.inputs[0].github_repo;
          const ready=checked?.host_check_observation?.checks?.some(check=>
            check.status==='prerequisites_observed'&&!check.check_id.startsWith('named/')&&
            !hostCheckAuthorization(repo,check.check_id).refusal);
          if(!ready||!definitions.size){untestedBecause=unfinishedLook({observation:checked?.host_check_observation});untestedNote=untestedCheckNote(payload);return null;}
          admitWholeRoute(payload,{execution:'host',requirements:store.verificationRequirements(payload,'host',{warn:false})});
          return {checked,definitions};
        }catch(error){untestedBecause=unfinishedLook({error});untestedNote=untestedCheckNote(payload);return null;}
      };
      const baselineReadiness=order?.check_readiness??null;
      const baselineDefinitions=new Map(preparedCheckDefinitions);
      const applyImplicitHost=proposal=>{
        jobExecution=executionFor(assignedWorker,!!proposal).effective;
        if(order)order.check_readiness=proposal?.checked??baselineReadiness;
        preparedCheckDefinitions.clear();
        for(const [id,spec] of proposal?.definitions??baselineDefinitions)preparedCheckDefinitions.set(id,spec);
      };
      if(dryRun) {
        const proposal=chooseImplicitHost();
        if(proposal)applyImplicitHost(proposal);
      }
      let forecastW5=null;
      if(dryRun&&payload&&(!order||!['reject','clarify'].includes(order.verdict)&&!order.blocking&&
          !(order.verdict==='defer'&&body.refuse_defer===true&&body.queue_anyway!==true))){
        forecastW5=existingRequest?readW5Admission(store.db,payload.request_id):
          admittedW5(store.verificationRequirements(payload,jobExecution,{warn:false}),payload,jobExecution,
            order?.check_readiness?.host_check_observation,preparedCheckDefinitions);
      }
      const disclosure=isNew?store.destinationSnapshot(target??'dot',jobExecution,payload):(existingRequest??store.get(payload.request_id)).destination_approval?.snapshot??null;
      const submissionWarnings=[...(keptNote?[keptNote]:[]),...(order?.warnings??[]),...publicTitleWarnings(payload),...implementationSubmissionWarnings(payload),
        ...(dryRun?destinationSubmissionWarnings(disclosure):[])];
      // Only an owner's plan counts here: it says which checks prove a change of this repository.
      const testedHere=()=>{try{return store.verificationRequirements(payload,'host',{warn:false})?.plan?.checks.length>0;}catch{return false;}};
      const warnUntested=()=>{if(untestedBecause)submissionWarnings.push(`This job is untested although the repository has a check: ${untestedBecause}. For a tested change, send it under a new request ID, or ask for --execution host.`);else if(untestedNote)submissionWarnings.push(untestedNote);
        else if(body.review!==true&&['worker','none'].includes(body.execution)&&testedHere())submissionWarnings.push(`This job comes back untested: --execution ${body.execution} switches off the check that this computer has for the repository. For a tested change, ask for --execution host.`);};
      const warnNoCommands=()=>{
        const disk=!retry?store.diskBuildHold(assignedWorker,payload):null;
        const commandState=!retry&&needsCommands(jobExecution)?store.cannotRunCommands(assignedWorker):null;
        const state=disk??(commandState?.free_gb===undefined?commandState:null);
        if(!state)return;
        let other=null; // a name to offer; a failed look offers none
        try { other=preferredWorkers(store,ownWorkers(workers).filter(w=>w!==assignedWorker&&!lacksCommands(w)),{consumer:consumer??null,scope:payload.execution_scope})
          .map(w=>candidate(w,true,false)).find(c=>c&&['push','poll'].includes(c.evidenced_mode)&&c.free_lanes>0)?.worker??null; } catch {}
        submissionWarnings.push(cannotRunWarning(assignedWorker,state,other));
      };
      if(dryRun){warnUntested();warnNoCommands();}
      if(dryRun) {
        log({kind:'submit_dry_run',...rejected,verdict:order?.verdict??'admissible',reason_codes:logReasonCodes(order?.reasons),attempt_latency_ms:Date.now()-requestStartedAt});
        const scope=!order||order.verdict==='admissible'?repositoryReadScope(existingRequest?.assignment??payload):{};
        return json(res,200,{dry_run:true,request_id:submitted.request_id,stored:false,...(agent?{goes_to:shownAgent(agent)}:{}),...(payload?{execution:jobExecution}:{}),...(disclosure?{destination_disclosure:disclosure}:{}),...projectWorkOrderPreview(order,payload?{...admission(),...(forecastW5?{w5:forecastW5}:{})}:null,operatorPresented||homeOwnerPresented?'owner':'requester'),...scope,...(submissionWarnings.length?{submission_warnings:submissionWarnings}:{}),...(pickupWarning?{pickup_warning:pickupWarning}:{}),...(howItStarts?{how_it_starts:howItStarts}:{})});
      }
      // Defer refuses only for a requester that opts in; both the CLI and HTTP API queue by default.
      if(order?.verdict==='defer'&&body.refuse_defer===true&&body.queue_anyway!==true) {
        if(operatorPresented||homeOwnerPresented)recordNonstoredAdmission(store.db,submitted.request_id,order.admission);
        log({kind:'submit_deferred',...rejected,reason_codes:logReasonCodes(order.reasons),attempt_latency_ms:Date.now()-requestStartedAt});
        return json(res,409,{code:'admission_deferred',error:`deferred: ${order.reasons.map(r=>r.message).join('; ')}`,verdict:'defer',reasons:order.reasons,bytes:order.bytes,retry_after_seconds:order.retry_after_seconds,
          request_certainty:'declined',requester_advice:adviceFromVerdict(order)});
      }
      let readiness=order?.check_readiness??null;
      const preflight=order?.preflight??null;
      const defaultValidity=order?.defaultValidity??null;
      // I/O can outlive a grant or an overlapping submit. During drain, admit only
      // an existing request whose immutable intent Store.submit will check again.
      const committedAtSubmit=store.hasAssignment(payload.request_id);
      if(sealing()||!committedAtSubmit)assertNewWorkOpen();
      if(!committedAtSubmit) {
        if(!continuesRecoveryIntent())recoveryPoint.assertOpen();
        if(body.facade_submit_until!==undefined) {
          const until=body.facade_submit_until;
          if(!Number.isSafeInteger(until)||until>requestStartedAt+600_000) throw new Error('invalid facade submission deadline');
          if(until<=store.nowMs()) throw new Error('facade submission deadline expired');
        }
        assertWorkerAdapter();
        if(continuingSelection&&!legacyContinuing&&!candidate(assignedWorker))
          throw Object.assign(new Error('The selected worker is no longer eligible.'),{continuing_selection_code:'no_eligible_worker'});
      }
      // A concurrent exact submission may have committed while preflight ran.
      // Reuse that owner-authorized row; capacity is not immutable identity.
      let commitTarget=target;
      if(limitContext)limitContext.worker=target??limitContext.worker;
      if((routed||unnamed)&&store.hasAssignment(payload.request_id)){
        store.owner(payload.request_id,owner);
        commitTarget=undefined;
      }
      if(scopeApproval&&!store.hasAssignment(payload.request_id)) {
        const snapshot=scopePreview(submitted,commitTarget??'dot',scopeApproval.snapshot.exceeds);
        const checked=store.transaction(()=>requireConfirmation(store.db,{snapshot,ownerHash:scopeApproval.ownerHash,nowMs:store.nowMs(),stamp:store.stamp}));
        if(!checked.admitted) throw checked.error;
        scopeApproval={...scopeApproval,snapshot,binding:checked.binding};
      }
      // Attached tools are registered, inert, before the job exists (no worker can call one until the job is claimed), and withdrawn if the submit fails.
      const attachedNow=[];
      if(!store.hasAssignment(payload.request_id)) lentTools.dropOrphans(toolRegistry,id=>store.hasAssignment(id),payload.request_id);
      if(attachPrepared) {
        try { for(const name of lentTools.commitAttach(toolRegistry,attachPrepared,{requestId:payload.request_id,worker:storedTarget??target??'dot',exists:store.hasAssignment(payload.request_id),expiries:attachExpiries,savedCurrent:savedTools.current})) attachedNow.push(name); if(attachSaved.length) log({kind:'saved_tool_attach',request_id:payload.request_id,worker:storedTarget??target??'dot',tools:attachSaved}); }
        catch(error) { if(error instanceof LentError||error instanceof RegistryError) throw new Error(`${error.code}: ${error.message}`); throw error; }
      }
      // v3 W6.2: a requester without the owner key gets one live text job and three independently initiated ones per ten minutes.
      // The requester surface is the continuing offer (dalan_work_offer over MCP), which never holds the owner key; the owner's own CLI
      // and scripts submit without continuing_worker_selection. Corrections and follow-ups continue a job already started.
      // Check and record happen in this synchronous step.
      const heldToAllowance=!committedAtSubmit&&heldToRequesterAllowance();
      const submit=heldToAllowance?store.submitWithRequesterAllowance.bind(store,loadRequesterAllowance()):store.submit.bind(store);
      const hostProposal=chooseImplicitHost();
      if(hostProposal){applyImplicitHost(hostProposal);readiness=order?.check_readiness??null;}
      else warnUntested();
      warnNoCommands();
      mutationMayHaveCommitted=true;
      let result;
      try {
            if(!store.hasAssignment(payload.request_id)&&!continuesRecoveryIntent())recoveryPoint.assertOpen();
            // Another agent may have been connected since the name was checked. Nothing waits between this and the storing.
            if(trialWorker&&!store.hasAssignment(payload.request_id)) { agent=trialAgent(); workerOfTrial(askedAgent,agent); }
            threadMessages.record(payload.request_id,requesterThread); recordSender(store,payload.request_id,sentBy);
            const submitOnce=()=>submit(payload,delivery,environmentId,owner,body.review===true,preflight,body.background===true?'background':'normal',meta,(()=>{const r=renderAssignment(submitted);return payload.brief!==r.brief||JSON.stringify(payload.scope_paths)!==JSON.stringify(r.scope_paths);})()?submitted:payload,body.max_queued??null,commitTarget,explicitExecution,jobExecution,requiredCapabilities,defaultValidity?.valid_until??null,commandKey,supersedes,destinationRevision,null,generation??null,body.relationship_id??null,revises,follows,body.caller_waiting,subagentOptions,true,undefined,w2Horizon,consumer,action,resolveRequesterRoute({headers:req.headers,body,secret:readOwnerSecret(store.ownerSecretFile)}),returnRequest,scopeApproval,{observation:order?.check_readiness?.host_check_observation,definitions:preparedCheckDefinitions},order?.admission??null,
              // A job with attached tools stays with its worker: the tools were granted to that one.
              {named:!(unnamed||routed)||body.relationship_id!==undefined||attachPrepared!==null,minutes:statedMinutes});
            try {result=submitOnce();} catch(error) {
              // Local transactional insertion is the only fallback point. An
              // existing/uncertain row is never replaced or submitted again.
              if(!hostProposal||store.hasAssignment(payload.request_id))throw error;
              applyImplicitHost(null);readiness=baselineReadiness;
              result=submitOnce();
            }
      } catch(error) {
        if(!store.hasAssignment(payload.request_id)) for(const spec of attachPrepared??[]) { try { if(toolRegistry.getTool(spec.name)?.handler.attached_request===payload.request_id) toolRegistry.remove(spec.name); } catch {} }
        // store.submit is one transaction: when it threw and this request has no row, nothing was queued, so the refusal is definite.
        try { if(!store.hasAssignment(payload.request_id)) mutationMayHaveCommitted=false; } catch { /* unreadable store: stay unconfirmed */ }
        throw error;
      }
      // Only a committed first replacement wakes the TARGET's already-attached waiter; a correction that
      // withdraws its prior job replaces it the same way, so its waiter wakes too.
      const replacedId=supersedes?.target_id??(revises?.withdraw_prior?revises.prior_id:null);
      if(replacedId&&!result.duplicate) {
        const targetId=replacedId,waiter=waiters.get(targetId);
        if(waiter) { waiters.delete(targetId); clearTimeout(waiter.timer); answerRegisteredWaiter(waiter.res,targetId); }
      }
      if(attachPrepared) log({kind:'tools_attached',request_id:payload.request_id,tools:attachPrepared.map(t=>t.name)});
      log({kind:'submit_admitted',...rejected,duplicate:result.duplicate,attempt_latency_ms:Date.now()-requestStartedAt,bytes:logSubmissionBytes(order?.bytes)});
      // A retry validates nothing, so the narrowing it reports comes from the stored assignment.
      const stored=result.duplicate?JSON.parse(store.db.prepare('SELECT payload FROM assignments WHERE request_id=?').get(payload.request_id).payload):payload;
      if(stored.scope_excluded?.length&&!result.duplicate) log({kind:'scope_excluded',request_id:payload.request_id,excluded_count:stored.scope_excluded.length});
      // The sender wants no call for this job. It is still said at the next turn, and stands on the list.
      const quiet=body.return_binding_reason===RETURN_BINDING_OPTED_OUT;
      if(quiet&&!result.duplicate) agentCalls.elsewhere(payload.request_id);
      const observedAdmission=result.admission??store.admissionForQueuedRequest(payload.request_id)??admission();
      const storedExecution=store.db.prepare('SELECT execution FROM assignments WHERE request_id=?').get(payload.request_id).execution;
      // Two sends of one new job at the same moment: the later one may have looked at the checks before the first was stored
      // with another execution. What it saw then is not about the stored job, so its reply leaves it out.
      if(readiness?.host_check_observation&&readiness.host_check_observation.execution!==storedExecution)readiness=null;
      const stamped=store.db.prepare('SELECT delivery,consumer,required_capabilities FROM assignments WHERE request_id=?').get(payload.request_id);
      const storedCapabilities=JSON.parse(stamped?.required_capabilities??'[]');
      // target_branch: the branch the requester selected for publication, frozen at admission, or null when the job named none (M-509).
      // Information only: nothing is refused or re-routed here.
      const takesIt=store.db.prepare('SELECT target_worker FROM assignments WHERE request_id=?').get(payload.request_id)?.target_worker;
      const workerRecordNote=sameJobWorkerRecord(store,{worker:takesIt,
        consumer:stamped?.consumer??consumer,named:body.worker!==undefined,payload:stored});
      let openResults=null, handOver=null;
      // The job is stored by now: a note that cannot be made must not fail the send.
      if(!result.duplicate) try { openResults=openResultsNote(store,stamped?.consumer??consumer); }
      catch(error) { log({kind:'open_results_note_failed',error:String(error?.message).slice(0,200)}); }
      if(!result.duplicate) try { handOver=handOverNote(store,payload.request_id); }
      catch(error) { log({kind:'hand_over_note_failed',error:String(error?.message).slice(0,200)}); }
            let automaticDraft=null;
            try { automaticDraft=store.automaticDraft(payload.request_id); }
            catch(error) { log({kind:'automatic_draft_note_failed',error:String(error?.message).slice(0,200)}); }
            const sentTo=!trialWorker?null:result.duplicate?takerOfJob(payload.request_id,agent):agent&&shownAgent(agent);
            return json(res,200,{...result,...store.continuingAttribution(payload.request_id),...(sentTo?{sent_to:sentTo}:{}),...(workerRecordNote?{worker_record:workerRecordNote}:{}),...(handOver?{hand_over:handOver}:{}),...(openResults?{open_results:openResults}:{}),...((stamped?.delivery??'none')==='none'&&[stamped?.consumer,sentBy?.session].some(agentCalls.knows)?{your_session:agentCalls.isOn()&&!agentCalls.isQuiet(payload.request_id)&&[stamped?.consumer,sentBy?.session].some(agentCalls.callable)?'Dalan calls this session when the job stops or its worker asks.':'This session hears of the result or a question at its next turn, or with its next answer from Dalan. Dalan starts no turn for it.'}:{}),...(follows!==null?{prior_result_carried:priorResultCarried}:{}),return_binding:returnBindingReceipt({delivery:stamped?.delivery??'none',consumer:stamped?.consumer??consumer,reason:body.return_binding_reason}),admission:{...observedAdmission,w5:readW5Admission(store.db,payload.request_id)},execution:storedExecution,...(!result.duplicate&&(storedExecution==='none'||storedExecution==='worker'&&fillsInWorker)&&stored.execution_scope==='implementation'?{requester_advice:[...(result.requester_advice??[]),adviceFor('implementation_untested')]}:{}),...(storedCapabilities.includes(PINNED_CHECKOUT_PREPARED_DEPENDENCIES)?{required_capabilities:storedCapabilities}:{}),target_branch:store.publicationTarget(payload.request_id),...(automaticDraft?{automatic_draft:automaticDraft}:{}),...repositoryReadScope(stored),...repositoryPatchTarget(stored),...(stored.scope_excluded?.length?{scope_excluded:stored.scope_excluded,scope_paths:stored.scope_paths}:{}),...(readiness?{check_readiness:readiness}:{}),...(submissionWarnings.length?{submission_warnings:submissionWarnings}:{}),...(pickupWarning?{pickup_warning:pickupWarning}:{}),...(howItStarts?{how_it_starts:howItStarts}:{})});
    }
    if(url.pathname==='/admission'&&req.method==='GET') { const requestId=id(url.searchParams.get('id'));const row=store.db.prepare('SELECT cancelled_reason FROM assignments WHERE request_id=?').get(requestId)??store.pullQueue.row(requestId); return json(res,200,{exists:!!row||hasHeldFollowup(store.db,requestId),...(row?.cancelled_reason==='expired'?{cancelled_reason:'expired'}:{})}); }
    if(req.method==='GET'&&(url.pathname==='/continuing/events'||url.pathname==='/continuing/questions')) {
      const requestId=id(url.searchParams.get('id')), owner=req.headers['x-owner-capability'];
      res.setHeader('Cache-Control','no-store');
      if(url.pathname==='/continuing/questions')return json(res,200,{request_id:requestId,questions:store.continuingQuestions(requestId,owner)});
      return json(res,200,store.continuingEvents(requestId,owner,{after:Number(url.searchParams.get('after')??0),
        limit:Number(url.searchParams.get('limit')??50),kind:url.searchParams.get('kind')}));
    }
    // One requester position per installation, over the W2 inbox seam. installation_ref is a caller-chosen opaque key until
    // installation proof binds it; the Store still refuses any binding other than the one the page was read under.
    if((req.method==='GET'&&url.pathname==='/continuing/inbox')||(req.method==='POST'&&url.pathname==='/continuing/inbox/ack')) {
      const source=req.method==='GET'?Object.fromEntries(url.searchParams):body;
      const requestId=id(source.id), owner=req.headers['x-owner-capability'];
      const binding={installation:str(source.installation_ref,'installation_ref',128),harness:str(source.harness,'harness',128),
        ...(source.kind===undefined||source.kind===null?{}:{kind:str(source.kind,'kind',128)})};
      res.setHeader('Cache-Control','no-store');
      if(req.method==='GET') {
        const limit=source.limit===undefined?{}:{limit:Number(source.limit)};
        return json(res,200,{request_id:requestId,installation_ref:binding.installation,harness:binding.harness,
          ...store.readW2InboxPage(requestId,owner,binding,limit)});
      }
      const receipt={position:source.position,through:source.through,limit:source.limit,witness:source.witness};
      return json(res,200,{request_id:requestId,installation_ref:binding.installation,harness:binding.harness,
        ...store.acknowledgeW2InboxPage(requestId,owner,binding,receipt)});
    }
    if(req.method==='POST'&&url.pathname==='/continuing/decline') {
      const requestId=id(body.id), questionId=str(body.question_id,'question_id',128);
      return json(res,200,store.declineContinuingQuestion(requestId,req.headers['x-owner-capability'],questionId));
    }
    if(url.pathname==='/subagent'&&req.method==='GET') {
      res.setHeader('Cache-Control','no-store');
      const history=store.subagentHistory(url.searchParams.get('id'),req.headers['x-owner-capability'],
        Number(url.searchParams.get('after')??0),Number(url.searchParams.get('limit')??30));
      return json(res,200,{...history,work:history.work.map(item=>projectedOwnerRead(item,true))});
    }
    if(req.method==='GET'&&url.pathname==='/owner-offer-inspect') {
      res.setHeader('Cache-Control','no-store');
      const requestId=id(url.searchParams.get('id'));
      const subagentId=url.searchParams.get('subagent_id');
      const status=inspectOwnerOffer(store,{requestId,subagentId,token:req.headers['x-owner-capability']});
      return json(res,200,{...status,status:requesterStatus(status.status,requestId)});
    }
    if(url.pathname==='/progress-history'&&req.method==='GET') {
      res.setHeader('Cache-Control','no-store');
      const requestId=id(url.searchParams.get('id'));
      return json(res,200,ownerProgressContinuation(store.ownerProgressHistory(requestId,req.headers['x-owner-capability'],url.searchParams.get('before')),requestId));
    }
    if(url.pathname==='/get') {
      const requestId=id(url.searchParams.get('id'));
      // An authorized owner read of this request, peek and recover reads included, ends a woken turn's fetch watch
      // (src/w2-host-receipt.mjs). Called only after adminOwner accepted the caller.
      const noteFetch=()=>{ try { noteResumeFetch(store.db,{requestId,now:store.nowMs()}); } catch(error) { log({kind:'w2_resume_fetch_note_failed',reason:error.message}); } };
      const heldRead=heldOwnerView(store.db,requestId);
      if(heldRead) { adminOwner(req,requestId); noteFetch(); return json(res,200,{...heldRead,...refusedAssignment(store,requestId)}); }
      if(serveW2InboxProjection({store,requestId,operation,parameters:url.searchParams,
        owner:req.headers['x-owner-capability'],res,json}))return;
      const offerFingerprint=url.searchParams.get('offer_fingerprint');
      if(offerFingerprint!==null&&(req.method!=='GET'||url.searchParams.get('peek')!=='1'||!/^[a-f0-9]{64}$/.test(offerFingerprint)))
        throw new Error('offer_fingerprint requires a SHA-256 fingerprint and an owner peek');
      if(!store.hasAssignment(requestId)&&!store.pullQueue.row(requestId)) {
        if(operation)throw ownerAccessError('assignment not found');
        if(/^msg_/.test(requestId)&&req.headers['x-owner-capability']===undefined) return json(res,200,{kind:'message',message:store.getMessage(requestId)});
        if(url.searchParams.get('peek')==='1'&&url.searchParams.get('admission')==='1'&&
          asFreshAcpIntent({file:process.env.DOT_ACP_SECRET_FILE||path.join(configDir,'acp-secret'),
            requestId, token:req.headers['x-owner-capability']})) throw new Error('assignment not found');
        // A caller that proves this home's owner credentials for this exact ID (the
        // derivation a lane of this owner would have used to submit it) may learn
        // that no such job exists, so a lost submit reply can be resubmitted safely.
        if(url.searchParams.get('peek')==='1'&&store.homeOwnerPresented(requestId,req.headers['x-owner-capability']))
          throw Object.assign(new Error(`no job "${requestId}" in this bridge home`),{code:'unknown_request'});
        throw ownerAccessError('assignment not found');
      }
      const operatorPeek=!operation&&req.headers['x-operator-key']!==undefined && /^acp-[a-f0-9]{24}(?:_r[2-6])?$/.test(requestId);
      if(operatorPeek) {
        adminOperator(req);
        if(store.requesterRelationshipEnded(requestId))throw ownerAccessError('assignment not found');
      } else adminOwner(req,requestId);
      store.assertProtocolAvailable(requestId);
      // W4 lazy settle: this authorized read closes the exact due original through the normal or fault transition, granting nothing.
      const lazySettle=store.settlement.settleDueOriginal(requestId);
      if(lazySettle?.ended?.length) answerSettled(lazySettle.ended);
      if(offerFingerprint!==null) {
        if(operatorPeek) throw ownerAccessError('offer recovery requires the owner capability');
        const saved=store.db.prepare(`SELECT json_extract(c.receipt,'$.offer_fingerprint') AS fingerprint
          FROM owner_submit_commands c JOIN continuing_subagent_jobs j USING(request_id)
          WHERE c.request_id=? AND j.subagent_id=?`).get(requestId,url.searchParams.get('subagent_id'));
        if(!saved?.fingerprint) return json(res,409,{code:'work_offer_unverified',error:'The bridge cannot verify this offer.'});
        if(saved.fingerprint!==offerFingerprint) return json(res,409,{code:'work_offer_conflict',error:'A different job holds this ID.'});
      }
      const askedAdmission=req.method==='GET'&&url.searchParams.get('admission')==='1';
      if(askedAdmission) await store.refreshQueuedForecast(requestId);
      const row=store.get(requestId);
      const checking=pendingRequesterGet(store,row,{operatorPeek,owner:req.headers['x-owner-capability'],offerFingerprint});
      if(checking) return json(res,200,{...checking,...verificationFields(requestId)});
      if(!operatorPeek) noteFetch();
      store.recordFetched(requestId);
      // Read before recording consumption: the response then matches a peek read, which records no consumption.
      // An operator peek has no job capability. Omit the names before formatting individual checks too.
      const visible=operatorPeek&&row.assignment?.scope_excluded?{...row,assignment:{...row.assignment,scope_excluded:undefined}}:row;
      let got=projectedOwnerRead(withAvailableChecks(visible),!operatorPeek);
      if(!operatorPeek&&row.status==='queued'&&row.work_order_id&&!row.target_worker) {
        const blocker=ownerPolicyQueueBlocker(requestId,req.headers['x-owner-capability']);
        if(blocker)got.queue_blocker=blocker;
      }
      got.admission_record=readAdmissionRecord(store.db,requestId,{worker:operatorPeek});
      if(!operatorPeek)got=ownerA2aCancellationView(got,a2aOwnerWorker,requestId);
      if(!operatorPeek)got.progress_history=ownerProgressContinuation(got,requestId).progress_history;
      else if(got.progress_history)delete got.progress_history.next_before;
      got.status=requesterStatus(got.status,requestId);
      if(got.status==='finished') Object.assign(got,verificationFields(requestId));
      if(got.status==='finished'&&['branch','draft'].includes(got.report?.delegated_result?.requirements?.publication)) {
        // The newest publication record of this job, by its key: where the requester finds the draft that was opened for it.
        const op=store.publication.latestForRequest(requestId);
        if(op?.pr_url&&op.stage==='observed_draft') got.published_draft={url:op.pr_url,target_branch:op.intent_fields?.[6]?.replace('refs/heads/','')??null};
      }
      if(!got.published_draft) Object.assign(got,missingPullRequest(got));
      if(!operatorPeek) {
        Object.assign(got,requesterReadyLook(row));
        Object.assign(got,store.ownerQuestionFields(requestId));
        const recovery=store.readW2Inbox(requestId,req.headers['x-owner-capability']);
        if(recovery) got.w2_return=recovery;
        got.wake_accounting=store.ownerWakeAccounting(requestId);
        if(got.assignment?.execution_scope==='implementation')got.admission_w5=readW5Admission(store.db,requestId);
      }
      if(offerFingerprint!==null)got.offer_identity_verified=true;
      if(lazySettle&&(lazySettle.ended?.length||lazySettle.settlement==='unknown'))got.settlement_read={settlement:lazySettle.settlement,...(lazySettle.outcome?{outcome:lazySettle.outcome}:{}),...(lazySettle.reason?{reason:lazySettle.reason}:{})};
      Object.assign(got,repositoryReadScope(got.assignment));
      if(!operatorPeek) Object.assign(got,store.returningPoll.requesterView(requestId));
      const membership=store.db.prepare('SELECT subagent_id FROM continuing_subagent_jobs WHERE request_id=?').get(requestId);
      if(membership)got.subagent_id=membership.subagent_id;
      if(membership)got.continuity=workContinuity(store,requestId);
      if(!operatorPeek)Object.assign(got,store.continuingAttribution(requestId));
      const offer=operatorPeek?store.offerView(requestId):store.ownerOfferView(requestId);
      if(offer)got.offer=offer;
      const finishExchange=store.w1Exchanges.viewFor(requestId);
      if(finishExchange)got.finish_exchange=finishExchange;
      // W4.3: per input alias only bound or its typed block (input_scope_revoked, input_bytes_unavailable), never the bytes.
      const inputBinding=store.inputAuthority.view(requestId);
      if(inputBinding) got.input_binding=inputBinding;
      const manifests=store.scopedInputManifests(requestId);
      if(manifests.length) got.scoped_input_manifests=manifests;
      if(askedAdmission&&got.status==='queued') {
        const snapshot=store.admissionForQueuedRequest(requestId);
        if(snapshot) got.admission={...snapshot,w5:readW5Admission(store.db,requestId)};
      }
      const readers=readersOf(url.searchParams.get('reader')),receiveVia=url.searchParams.get('receive');
      // A peek is a status read and records nothing, unless the caller says it is taking the result in (an offer recovery or a steward pass).
      // The operator key reads for the service, not for the job's owner, so it records nothing at all.
      const received=operatorPeek?false:url.searchParams.get('peek')!=='1'?(store.recordConsumed(requestId,'get',readers),true)
        :['recover','steward-pass'].includes(receiveVia)&&store.receiveResult(requestId,readers,receiveVia);
      if(received) { got.consumption=store.consumptionFor(requestId); { const latest=store.latestDecision(requestId); got.decision=latest&&{...latest,decision:shownDecision(latest)}; } }
      else if(got.decision) got.decision={...got.decision,decision:shownDecision(got.decision)};
      if(!operatorPeek&&got.status==='finished') {
        const pickup=store.requesterPickup(requestId);
        if(pickup) got.requester_pickup=pickup;
      }
      if(protocolServices&&store.isProtocolJob(requestId))got.protocol_stop=protocolServices.observation(requestId);
      // The owner needs the current revision to build a keyed, revision-checked command such as `dalan answer`. It is null for a job with no protocol revisions.
      got.protocol_revision=store.isProtocolJob(requestId)?store.protocolRevision(requestId):null;
      Object.assign(got,store.ownerMaterialRevisionProjection(requestId,req.headers['x-owner-capability'],{operatorPeek}));
      Object.assign(got,artifactHostProjection);
      // The stored status too: a finished job whose result is still being checked shows `checking`, and nothing can run for it.
      if(!workspaceEnabled||got.assignment?.execution_scope!=='implementation'||got.available_checks_error==='repository_policy_denied'||jobEnded(got)||jobEnded(row)) return json(res,200,got);
      try { return json(res,200,{...got,check_metadata:workspace.checkMetadataFor(got.assignment,got.target_worker)}); }
      catch(error) { return json(res,200,{...got,check_metadata:null,check_metadata_error:publicErrorText(error,'check metadata')}); }
    }
    if(url.pathname==='/artifact') {
      const projection=workArtifactProjection(url.searchParams,req.method);
      if(serveW2ReportProjection({store,method:req.method,parameters:url.searchParams,
        owner:req.headers['x-owner-capability'],res,
        authorizeBytes:()=>{if(!workspaceHost.available)throw confinedWorkspaceUnavailable();}}))return;
      const artifactId=id(url.searchParams.get('id'),'artifact_id');
      const find=ref=>store.db.prepare('SELECT request_id FROM artifacts WHERE id=? AND sealed=1').get(ref);
      const row=projection?bindWorkArtifact({projection,authenticate:work=>adminOwner(req,work),find}):find(artifactId);
      if(!row) { const gone=deletedArtifactJob(store.db,artifactId); if(gone) { adminOwner(req,gone,{deleted:true}); throw deletedError(gone); } throw new Error('artifact not found'); }
      if(!projection)adminOwner(req,row.request_id);
      const ownerRow=store.get(row.request_id);
      if(ownerRow.assignment.paged_read_scope===true) throw new Error('paged read scope does not support artifacts');
      if(!workspaceHost.available)throw confinedWorkspaceUnavailable();
      let artifact;
      try {
        artifact=(workspace||new Workspace(store,false)).artifact(artifactId,row.request_id);
        if(!isExactOwnerArtifact(artifact.row,ownerRow.report,artifact.bytes))
          guardArtifactDownload({id:artifactId,requestId:row.request_id,sha256:artifact.row.sha256,bytes:artifact.bytes});
      } catch(error) {
        if(error.code==='artifact_secret_content') return json(res,422,{code:error.code,error:error.message,...(error.held?{held:error.held}:{})});
        if(error.code===ARTIFACT_INTEGRITY_FAILURE) return json(res,400,{code:error.code,error:error.message});
        throw error;
      }
      res.writeHead(200,{'content-type':'application/octet-stream','content-length':artifact.bytes.length,'x-artifact-sha256':artifact.row.sha256,
        ...(projection?{'cache-control':'no-store','x-dalan-artifact-work':row.request_id,'x-dalan-artifact-id':artifactId}:{})});
      res.end(artifact.bytes);return;
    }
    if(['/protocol/wait','/protocol/inbox','/protocol/ack'].includes(url.pathname)&&req.method==='POST') {
      if(catalogProfile!=='protocol-v0') throw new Error('protocol owner routes require DALAN_CATALOG_PROFILE=protocol-v0');
      const requestId=id(body.id),owner=req.headers['x-owner-capability'];
      const waiters=createProtocolOwnerWaiters(store);
      if(url.pathname==='/protocol/wait') return json(res,200,waiters.register(requestId,owner,{
        key:body.command_key,revision:body.expected_revision,waiter:body.waiter,predicate:body.predicate,afterSeq:body.after_seq,expiresAt:body.expires_at,
      }));
      if(url.pathname==='/protocol/inbox') return json(res,200,waiters.inbox(requestId,owner,body.waiter));
      return json(res,200,waiters.ack(requestId,owner,body.waiter,body.delivery));
    }
    if(url.pathname==='/wait'&&req.method==='GET') {
      const requestId=id(url.searchParams.get('id')); adminOwner(req,requestId);
      const seconds=Number(url.searchParams.get('timeout')??300);
      if(!Number.isInteger(seconds)||seconds<1||seconds>3600) throw new Error('timeout must be an integer from 1 to 3600 seconds');
      res.dalanReaders=readersOf(url.searchParams.get('reader'));
      ownerWaitResponses.bind(res,requestId,req.headers['x-owner-capability']);
      if(heldOwnerView(store.db,requestId)) return await waitHeld(req,res,requestId,seconds*1000,url.searchParams.get('peek')!=='1');
      return await attachWaiter(req,res,requestId,seconds*1000,url.searchParams.get('peek')!=='1');
    }
    // The owner's inbox stream: the bridge keeps one position; a read returns the next page and the states of its jobs.
    // Reading acknowledges nothing and consumes nothing. The operator key is the one-owner bridge's owner proof.
    if(url.pathname==='/owner-inbox'&&req.method==='GET') {
      adminOperator(req); res.setHeader('Cache-Control','no-store');
      const limit=url.searchParams.get('limit');
      const page=ownerInboxStream(store,{installationId:url.searchParams.get('installation')}).read(limit===null?{}:{limit:Number(limit)});
      const ids=[...new Set(page.events.map(e=>e.requestId))];
      return json(res,200,{page,states:ids.map(ownerStateRow)});
    }
    // Which requests changed since a time: the start-of-session inbox reads these, not every receipt on the host. Ids only;
    // each state is still read through /owner-states with the request's own capability.
    if(url.pathname==='/owner-inbox/recent'&&req.method==='GET') {
      adminOperator(req); res.setHeader('Cache-Control','no-store');
      const limit=url.searchParams.get('limit'), offset=url.searchParams.get('offset');
      const options={sinceMs:Number(url.searchParams.get('since')),unfinished:url.searchParams.get('unfinished')==='1',...(limit===null?{}:{limit:Number(limit)}),...(offset===null?{}:{offset:Number(offset)})};
      const consumer=url.searchParams.get('consumer');
      const afterAt=url.searchParams.get('after_at'), afterId=url.searchParams.get('after_id');
      const after=afterAt!==null||afterId!==null?{at:afterAt,id:afterId}:undefined;
      return json(res,200,recentOwnerRequestIds(store.db,consumer===null?options:{...options,consumer,after}));
    }
    if(url.pathname==='/owner-inbox/turn'&&req.method==='GET') { // what the agent whose turn begins has not read
      adminOperator(req); res.setHeader('Cache-Control','no-store');
      const who={consumer:url.searchParams.get('consumer'),thread:url.searchParams.get('thread')};
      const jobs=url.searchParams.get('messages')==='1'||url.searchParams.get('reply')==='1'?workOwner.replyLine(who):workOwner.turnLine(who,{all:url.searchParams.get('all')==='1'});
      const messages=agentCalls.line({address:who.consumer,thread:who.thread});
      return json(res,200,{line:[jobs,messages].filter(Boolean).join('\n')||null});
    }
    if(url.pathname==='/owner-inbox/not-read'&&req.method==='GET') { adminOperator(req); res.setHeader('Cache-Control','no-store'); return json(res,200,url.searchParams.get('all')==='1'?workOwner.forPerson({all:true}):workOwner.forPerson().unread_results); }
    if(url.pathname==='/owner-inbox/unread'&&req.method==='GET') {
      adminOperator(req); res.setHeader('Cache-Control','no-store');
      return json(res,200,unreadInRepository(store.db,{repository:url.searchParams.get('repository'),nowMs:store.nowMs()}));
    }
    if(url.pathname==='/owner-inbox/ack'&&req.method==='POST') {
      adminOperator(req);
      return json(res,200,ownerInboxStream(store,{installationId:url.searchParams.get('installation')}).acknowledge(body.receipt));
    }
    // `dalan inbox --mark-read`: record the owner read (the same marker as /get) for each owned request, returning no results.
    if(url.pathname==='/owner-mark-read'&&req.method==='POST') {
      if(!Array.isArray(body.items)||body.items.length>500) throw new Error('items must be an array of at most 500');
      const results=body.items.map(item=>{
        const requestId=id(item?.id);
        try { store.owner(requestId,item.capability); } catch { return {request_id:requestId,error:'not_owned'}; }
        return {request_id:requestId,marked:store.markInboxRead(requestId,'inbox-mark-read')};
      });
      return json(res,200,{results,marked:results.filter(r=>r.marked).length});
    }
    // Only this private Unix socket and only jobs with exact owner proofs. No read markers or operator fallback.
    if(url.pathname==='/owner-recent-jobs'&&req.method==='POST') {
      res.setHeader('Cache-Control','no-store');
      return json(res,200,recentOwnedJobs(store,body));
    }
    // Batch owner read for `dalan wait --drained`: status and blocker notes for each owned request plus whether a refill
    // would be held. Unlike /get it records no 'consumed' event, so a polling waiter does not fake owner reads.
    if(url.pathname==='/owner-states'&&req.method==='POST') {
      if(!Array.isArray(body.items)||body.items.length>500) throw new Error('items must be an array of at most 500');
      // Each row costs about a millisecond of the one thread that answers everybody, so others get a turn after every 20 rows.
      const states=[], statements=new Map();
      const stateOf=item=>{
        const requestId=id(item?.id);
        return readOwnedState(store,requestId,item.capability,() => {
          if(Object.hasOwn(body,'notice_thread')) return {request_id:requestId,
            ...(workOwner.unreadFromThread(requestId,body.notice_thread)?{notice_thread:body.notice_thread}:{})};
          if(Object.hasOwn(body,'notice_consumer')) {
            if(!sessionNoticeOwnsRequest(store.db,requestId,body.notice_consumer)) return {request_id:requestId,error:'not_owned'};
            return {...ownerStateRow(requestId),notice_consumer:body.notice_consumer};
          }
          if(body.list_only!==true) return ownerStateRow(requestId);
          return settledForInbox(store,requestId)?{request_id:requestId,settled:true}:listedState(ownerStateRow(requestId));
        });
      };
      for(let from=0;from<body.items.length;from+=20) {
        if(from) await new Promise(resolve=>setImmediate(resolve));
        if(res.destroyed) return; // the caller hung up
        states.push(...withReusedStatements(store.db,statements,()=>body.items.slice(from,from+20).map(stateOf)));
        // Only the call-back of an older `dalan mcp` in Codex asks without saying why. It tells its session itself, so no bell rings for that job.
        if(Object.keys(body).every(key=>key==='items')) for(const state of states.slice(-20)) if(!state.error) agentCalls.elsewhere(state.request_id);
      }
      // Only evidence holds refill: a pause or an owner-confirmed break. throttled stays false for older readers.
      // break_active is for the whole bridge too, so a break inferred from one worker's silence is not active here.
      const paused=store.paused(), dotBreak=!!store.holdingBreak();
      const held=paused?'paused':dotBreak?'worker_break':null;
      return json(res,200,{states,refill:{held,paused,worker_break:dotBreak,break_active:dotBreak,throttled:false}});
    }
    // The owner's own view of lent runs (dalan run ...): the same run a worker follows, outside any worker path.
    if(url.pathname==='/runs'||url.pathname.startsWith('/runs/')) {
      adminOperator(req);
      const q=url.searchParams, num=name=>q.get(name)===null?undefined:Number(q.get(name));
      try {
        const action=url.pathname.slice(5);
        if(action===''&&req.method==='GET') return json(res,200,lentTools.owner.list());
        if(action==='/get'&&req.method==='GET') return json(res,200,lentTools.owner.get(q.get('id')));
        if(action==='/tail'&&req.method==='GET') return json(res,200,await lentTools.owner.tail(q.get('id'),{offset:num('offset'),wait_ms:num('wait_ms'),tail_lines:num('tail_lines')}));
        if(action==='/files'&&req.method==='GET') return json(res,200,lentTools.owner.files(q.get('id'),{path:q.get('path')??undefined,offset:num('offset'),length:num('length'),grep:q.get('grep')??undefined,cursor:num('cursor')}));
        if(action==='/cancel'&&req.method==='POST') return json(res,200,await lentTools.owner.cancel(str(body.id,'id',32)));
        if(action==='/purge'&&req.method==='POST') return json(res,200,lentTools.owner.purge());
      } catch(error) { if(error instanceof LentError||error instanceof RegistryError) throw new Error(`${error.code}: ${error.message}`); throw error; }
    }
    if(url.pathname==='/tools'&&req.method==='GET') { adminOperator(req); return json(res,200,{tools:toolRegistry.list()}); }
    if(url.pathname==='/tools/saved'&&req.method==='GET') { adminOperator(req); return json(res,200,savedTools.list()); }
    if(url.pathname==='/tools/save'&&req.method==='POST') {
      adminOperator(req);
      // The same validation a per-job --tool definition gets, before anything is written.
      let saved;
      try { saved=await savedTools.replace(body.spec,{
        validate:definition=>lentTools.prepareAttach(toolRegistry,[definition],{requestId:'saved-tool-validation',worker:'saved',validateOnly:true}),
        withdraw:revokeAttached,
      }); }
      catch(error) { if(error instanceof LentError||error instanceof RegistryError) throw new Error(`${error.code}: ${error.message}`); throw error; }
      log({kind:'saved_tool_save',tool:saved.name});
      return json(res,200,saved);
    }
    if(url.pathname==='/tools/unsave'&&req.method==='POST') {
      adminOperator(req);
      const removed=savedTools.unsave(body.name);
      log({kind:'saved_tool_unsave',tool:removed.name,revoked_attachments:revokeAttached(removed.name)});
      return json(res,200,removed);
    }
    if(url.pathname.startsWith('/tools/')&&req.method==='POST') {
      adminOperator(req);
      try {
        const action=url.pathname.slice(7);
        if(action==='add') return json(res,200,toolRegistry.registerOwner(body.spec));
        if(action==='remove') return json(res,200,toolRegistry.remove(body.name));
        if(action==='grant') { const granted=toolRegistry.grant(body.name,body.worker,body.scope,{for:body.for,expires_at:body.expires_at}); return json(res,200,{name:body.name,worker:body.worker,granted:true,expires_at:granted.expires_at,...(granted.replaced_active_approval?{replaced_active_approval:true}:{})}); }
        if(action==='revoke') { toolRegistry.revoke(body.name,body.worker); return json(res,200,{name:body.name,worker:body.worker,granted:false}); }
      } catch(error) { if(error instanceof RegistryError) throw new Error(`${error.code}: ${error.message}`); throw error; }
    }
    // One attention read per status: it carries the unseen counts (cached, see Store.cachedStatusRead) and the channel.
    if(url.pathname==='/status') { await store.refreshStatusReads(); const attention=ownerNotices.status(), storeStatus=store.status({limits:redeliveryLimits,capacity:claimCapacity}); const agent=trialAgent(); return json(res,200,{...(agent?{trial_agent:shownAgent(agent)}:{}),...(publicAddress()?{public_address:publicAddress()}:{}),waiting_for_person:workOwner.forPerson(),waiting_messages:agentCalls.forPerson(),...store.statusUnreadStatus(),unread_worker_messages:store.ownerUnreadMessageWarnings(),worker_unclaimed_ready_looks:(store.paused()||quiescing()?[]:readyLookWatch.status([...workers.workers.keys()]).filter(row=>(storeStatus.by_worker?.[row.worker]?.queued_live??0)>0)),...ownerWorkerDestinations(),workspace_host:workspaceHost,...artifactHostProjection,configured_workers:[...workers.workers.keys()].sort(),routes:routeQualifications({workers:[...workers.workers.keys()],w2Wake}),worker_pull_offers:ownerOfferStatus(),worker_callback_runs:workerCallbackEvidence(),desktop_result_notice:desktopResultNotice.status(),owner_alert_channel:attention.channel,owner_attention:projectOwnerStatusAttention(attention,operation),owner_features:{continuing_subagents:1,active_correction:1},requester_allowance:describeRequesterAllowance(),requester_plugins:requesterPluginStatus(home,packageVersion),effects:store.w2Effects.status(W2_OWNER,store.nowMs()),worker_instruction_release:workerRelease.status([...workers.workers.keys()],{currentPrincipals:releaseTargets()}),last_registry_change:toolRegistry.lastChange(),default_worker:workers.legacy ? 'dot' : ownWorkers(workers).length === 1 ? ownWorkers(workers)[0] : null,...storeStatus,...ownerLimitStatus(storeStatus),recovery_point:recoveryPoint.status(),folder_size:homeSize.status(),...(workspace?.damagedJobFolders?.length?{damaged_job_folders:workspace.damagedJobFolders}:{}),...(workspace?.stuckCopies?.length?{stuck_repository_copies:workspace.stuckCopies}:{}),disk:diskRoom(workspaceRoot(home)),w1_allocation:store.w1AllocationStatus({settlement:storeStatus.settlement}),max_claimed_outer_assignments:claimCapacity,worker_lane_capacity:redeliveryLimits.laneCapacity,version:packageVersion,...workContractDiscovery(),supported_assignment_versions:[...SUPPORTED_ASSIGNMENT_VERSIONS],owner_waiter_count:waiters.size+[...terminalWaiters.values()].reduce((sum,count)=>sum+count,0),loopback_probe:loopbackProbe?.snapshot()??null,steward:(()=>{try {return stewardStatus();} catch {return {enabled:false};}})()}); }
    if(metricsRead) {
      if(process.env.DALAN_METRICS_DISABLED==='1')return json(res,503,{error:'metrics_disabled',
        reason:'The owner turned metrics off on this bridge because computing them stops it from serving workers. Unset DALAN_METRICS_DISABLED to turn them on again.'});
      const controller=new AbortController(), disconnected=()=>controller.abort();
      res.once('close',disconnected);
      if(res.destroyed) disconnected();
      try {
        const metrics=await metricsThread.metrics({since:url.searchParams.get('since'),laneCapacity:redeliveryLimits.laneCapacity,
          limits:{laneCapacity:store.limits.laneCapacity,workerMaxClaims:store.limits.workerMaxClaims},
          workerNames:[...workers.workers.keys()],includeWorkerIdle:!!workerIdle},{signal:controller.signal});
        if(!controller.signal.aborted) return json(res,200,metrics);
      } catch(error) {
        if(controller.signal.aborted) return;
        if(error.code==='metrics_deadline')return json(res,503,{error:'metrics_deadline',reason:error.message});
        throw error;
      } finally {res.off('close',disconnected);}
      return;
    }
    if(['/accept','/reject'].includes(url.pathname)&&req.method==='POST') {
      const requestId=id(body.id); adminOwner(req,requestId);
      const note=body.note===undefined||body.note===null?null:str(body.note,'note',4096);
      const actor_kind=['person','agent','policy'].includes(body.actor_kind)?body.actor_kind:undefined;
      if(url.pathname==='/accept'&&hasLocalAttachment(store.db,requestId)) return attachmentReply(res,()=>store.acceptLocalAttachment(requestId,{
        capability:store.localAttachmentResults?.ownerCapability(requestId),key:body.key===undefined?undefined:str(body.key,'key',128),note,via:actor_kind==='agent'?'mcp':'cli',actor_kind}));
      const expected=body.expected_result_digest===undefined||body.expected_result_digest===null?undefined:str(body.expected_result_digest,'expected_result_digest',128);
      return json(res,200,store.verdict(requestId,url.pathname==='/accept',note,{via:actor_kind==='agent'?'mcp':'cli',actor_kind,expected_result_digest:expected}));
    }
    // The owner's side of a job bound to a local attachment: verify on the bridge, fetch apply material, record a local apply.
    if(['/local-attachments/verify','/local-attachments/apply-material','/local-attachments/applied'].includes(url.pathname)&&req.method==='POST') {
      const work=id(body.work); adminOwner(req,work);
      const results=store.localAttachmentResults;
      if(!results) return json(res,404,{code:'local_attachment_route_unavailable',error:'local_attachment_route_unavailable'});
      const capability=results.ownerCapability(work);
      const evidence=()=>store.get(work).report?.workspace_evidence;
      if(url.pathname==='/local-attachments/verify') return attachmentReply(res,()=>{
        const proof=results.verify({work,evidence:evidence()});
        return store.transaction(()=>results.recordVerification(proof));
      });
      if(url.pathname==='/local-attachments/apply-material') return attachmentReply(res,()=>results.applyMaterial({work,capability,evidence:evidence()}));
      return attachmentReply(res,()=>store.acceptLocalAttachment(work,{capability,decision:'applied',via:'apply',
        key:body.key===undefined?undefined:str(body.key,'key',128)}));
    }
    // Record the requester's use of a continuing job's result. Same owner fence as /decide; the typed receipt is the reply.
    if(url.pathname==='/use'&&req.method==='POST') {
      const requestId=id(body.id); adminOwner(req,requestId);
      return json(res,200,store.recordUse(requestId,id(body.subagent_id,'subagent_id'),String(body.use),body.reason===undefined||body.reason===null?null:str(body.reason,'reason',4096)));
    }
    if(url.pathname==='/result-ack'&&req.method==='POST') {
      const requestId=id(body.id); adminOwner(req,requestId);
      return json(res,200,store.ackLegacyResult(requestId,req.headers['x-owner-capability'],{
        eventId:str(body.event_id,'event_id',128),receiptId:str(body.report_receipt_id,'report_receipt_id',128),
        threadId:str(body.thread_id,'thread_id',maxT3ThreadIdLength),environmentId:str(body.environment_id,'environment_id',256),
      }));
    }
    if(url.pathname==='/confirmation'&&['GET','POST'].includes(req.method)) {
      adminOperator(req);
      const requestId=id(req.method==='GET'?url.searchParams.get('id'):body.id);
      const secret=readOwnerSecret(store.ownerSecretFile);
      const role=scopeConfirmationActor({operatorAuthenticated:true,headers:req.headers,requestId,secret});
      if(role!=='owner') throw Object.assign(new Error('Held scope is available from the authenticated home owner CLI.'),{code:'human_confirmation_required'});
      res.setHeader('Cache-Control','no-store');
      if(req.method==='GET') return json(res,200,{confirmation:url.searchParams.get('review')==='1'
        ? reviewConfirmation(store.db,{requestId,nowMs:store.nowMs(),operatorAuthenticated:true,headers:req.headers,secret})
        : currentConfirmation(store.db,requestId,store.nowMs())});
      return json(res,200,{confirmation:store.transaction(()=>settleConfirmation(store.db,{requestId,revision:str(body.revision,'revision',128),decision:body.decision,
        nowMs:store.nowMs(),stamp:store.stamp,evidence:{role,secret,proof:req.headers['x-dalan-scope-confirmation']}}))});
    }
    if(url.pathname==='/decide'&&req.method==='POST') {
      const requestId=id(body.id); adminOwner(req,requestId);
      if(body.decision==='stale') throw new Error('stale is recorded by the sweep only');
      const via=['cli','apply','adapter','mcp'].includes(body.via)?body.via:'cli';
      const actor_kind=['person','agent','policy'].includes(body.actor_kind)?body.actor_kind:undefined;
      const expected_result_digest=body.expected_result_digest===undefined||body.expected_result_digest===null?undefined:str(body.expected_result_digest,'expected_result_digest',128);
      // The two-phase apply: reserve (the stale check), then confirm or release once the patch is written or has failed.
      if(body.phase!==undefined) {
        if(body.decision!=='applied'||!['reserve','confirm','release'].includes(body.phase)) throw new Error('phase is reserve, confirm or release, and goes with decision applied');
        // Every attempt reserves and gets a token; confirm and release must present the current one. force releases an
        // uncertain reservation on purpose (the owner's own capability, no token).
        if(body.phase==='reserve') return json(res,200,store.reserveApply(requestId));
        const attempt=body.attempt===undefined||body.attempt===null?undefined:str(body.attempt,'attempt',128);
        if(body.phase==='release') return json(res,200,store.releaseApply(requestId,{attempt,force:body.force===true,reason:body.reason===undefined||body.reason===null?null:str(body.reason,'reason',512)}));
        return json(res,200,store.confirmApply(requestId,{attempt,note:body.note===undefined||body.note===null?null:str(body.note,'note',4096),via,actor_kind,expected_result_digest}));
      }
      return json(res,200,store.decide(requestId,String(body.decision),{note:body.note===undefined||body.note===null?null:str(body.note,'note',4096),via,actor_kind,expected_result_digest}));
    }
    // The publication ledger (v3 W3): the owner's own capability, one short Store transaction per call. A caller sends to the forge only
    // after a positive reply from /publication/reserve.
    // Opt-in on the owner Unix socket only; do not advertise a worker tool
    // or change existing owner/worker result projections.
    if(url.pathname==='/publication/forge-status'&&req.method==='GET') {
      res.setHeader('Cache-Control','no-store');
      if(readEnv('DALAN_ENABLE_FORGE_OBSERVATION_RECORD')!=='1')
        return json(res,404,{error:'forge_observation_route_unavailable',code:'forge_observation_route_unavailable'});
      adminOperator(req);
      return json(res,200,store.publication.forgeFleetStatus());
    }
    if(url.pathname==='/publication/forge-evidence'&&['GET','POST'].includes(req.method)) {
      res.setHeader('Cache-Control','no-store');
      if(readEnv('DALAN_ENABLE_FORGE_OBSERVATION_RECORD')!=='1')
        return json(res,404,{error:'forge_observation_route_unavailable',code:'forge_observation_route_unavailable'});
      const requestId=id(req.method==='GET'?url.searchParams.get('id'):body.id);
      const capability=req.headers['x-owner-capability'];
      try {
        return json(res,200,req.method==='GET'?store.publication.ownerForgeEvidence(requestId,capability)
          :store.publication.recordOwnerForgeObservation(requestId,capability,body.observation,body.expected_binding));
      } catch(error) {
        if(typeof error?.code==='string'&&/^forge_observation_[a-z_]+$/.test(error.code))
          return json(res,409,{error:error.code,code:error.code,...(error.supported_versions?{
            supported_versions:error.supported_versions,sent_version:error.sent_version,fix:error.fix,
          }:{})});
        throw error;
      }
    }
    if(url.pathname==='/publication/show'&&req.method==='GET') {
      if(url.searchParams.has('job')&&!url.searchParams.has('op')) {
        const requestId=id(url.searchParams.get('job')); adminOwner(req,requestId);
        return json(res,200,{ok:true,op:store.publication.latestForRequest(requestId)});
      }
      const opId=str(url.searchParams.get('op'),'op',160), requestId=publicationRequestOf(opId); if(!requestId) throw new Error('invalid op');
      adminOwner(req,requestId);
      if(url.searchParams.get('stored')==='1')return json(res,200,{ok:true,op:store.publication.readStored(opId)});
      const op=store.publication.show(opId);
      if(!op) throw new Error('publication operation not found');
      return json(res,200,{ok:true,op});
    }
    // Amendment 15: the Store's proof for one job, asked before the publisher login is opened. The reserve and the check ask it again.
    if(url.pathname==='/publication/proof'&&req.method==='POST') {
      const requestId=id(body.id); adminOwner(req,requestId);
      if(!['branch','draft'].includes(body.effect)) throw new Error('effect must be branch or draft');
      return json(res,200,store.publicationProof(requestId,body.effect,{automatic:body.automatic===true}));
    }
    if(url.pathname==='/publication/reserve'&&req.method==='POST') {
      const requestId=id(body.id); adminOwner(req,requestId);
      if(body.binding?.sealed_patch_sha256!==undefined) {
        const patch=store.get(requestId)?.report?.workspace_evidence?.patch_artifact?.sha256;
        if(!/^[a-f0-9]{64}$/.test(patch??'')||body.binding.sealed_patch_sha256!==patch)
          return json(res,200,{ok:false,code:'sealed_patch_mismatch'});
      }
      return json(res,200,store.publication.reserve({request_id:requestId,stage:body.stage,repo:body.repo,fields:body.fields,binding:body.binding,link:body.link,sealed_patch_sha256:body.sealed_patch_sha256,automatic:body.automatic===true}));
    }
    if(['/publication/check','/publication/settle','/publication/observe','/publication/complete','/publication/resolve','/publication/peek'].includes(url.pathname)&&req.method==='POST') {
      const opId=str(body.op_id,'op_id',160), requestId=publicationRequestOf(opId); if(!requestId) throw new Error('invalid op_id');
      adminOwner(req,requestId);
      const action=url.pathname.slice('/publication/'.length), ledger=store.publication;
      return json(res,200,ledger[action]({...body,op_id:opId}));
    }
    if(url.pathname==='/lifecycle'&&req.method==='POST') {
      adminOperator(req);
      if(body.type!=='integrated') throw new Error('only type integrated is accepted');
      // New events name the owner's commit and where its use can be seen; neither is optional on this route.
      if(body.revision===undefined||body.revision===null) throw new Error('integrate needs --revision: the 40-hex commit SHA on your branch that holds the result');
      if(body.receipt===undefined||body.receipt===null) throw new Error('integrate needs --receipt: a short reference to where the use can be seen (a PR URL or repo@ref)');
      return json(res,200,store.integrated(id(body.id),body.reason===undefined||body.reason===null?null:str(body.reason,'reason',512),{revision:body.revision,receipt:body.receipt,reportReceiptId:body.report_receipt_id,resultDigest:body.result_digest}));
    }
    if(url.pathname==='/note'&&req.method==='POST') { const requestId=id(body.id); adminOwner(req,requestId); return json(res,200,store.note(requestId,body.text)); }
    if(url.pathname==='/answer'&&req.method==='POST') {
      const requestId=id(body.id); adminOwner(req,requestId);
      const questionId=str(body.question_id,'question_id',128);
      // v3 W2.3: the requester tool marks a model's answer; an unmarked answer is the owner's own.
      if(body.answered_by!==undefined&&body.answered_by!=='model'&&body.answered_by!=='owner') throw new Error('answered_by must be model or owner');
      const answerText=str(body.text,'text',4096);
      const result=store.answerQuestion(requestId,questionId,answerText,
        {key:body.command_key,revision:body.expected_revision},req.headers['x-owner-capability'],answerAuthority(req),
        body.answered_by==='model'?{answered_by:'model',authority:body.authority}:undefined);
      // A conflict is an already committed receipt, not a Store exception that would roll it back.
      const conflict=result.disposition==='conflict';
      return json(res,conflict?409:200,{...withAnswerReceipt(result,{id:requestId,question_id:questionId,
        text:answerText,command_key:body.command_key,expected_revision:body.expected_revision}),...(conflict?{code:'answer_conflict',error:'answer_conflict: the same command key recorded a different answer'}:{}),
        ...store.continuingAttribution(requestId)});
    }
    if(url.pathname==='/detached-question-route'&&(req.method==='GET'||req.method==='POST')) {
      adminOperator(req);
      if(req.method==='GET') return json(res,200,detachedQuestionRouteStatus(defaultPath(home,'.config/dot-bridge/limits.json')));
      const change=detachedQuestionRouteChange(body.enabled);
      return json(res,change.status,change.body);
    }
    // v3 W2.3: the owner's opt-in for a model to answer ordinary clarifications. Default off; the operator key sets it.
    if(url.pathname==='/clarification-optin'&&req.method==='GET') { adminOperator(req); return json(res,200,{model_may_answer_clarifications:store.modelAnswerOptIn()}); }
    if(url.pathname==='/clarification-optin'&&req.method==='POST') {
      adminOperator(req);
      if(typeof body.enabled!=='boolean') throw new Error('enabled must be true or false');
      return json(res,200,{model_may_answer_clarifications:store.setModelClarificationOptIn(body.enabled).enabled});
    }
    if(url.pathname==='/questions'&&req.method==='GET') { const requestId=id(url.searchParams.get('id'));adminOwner(req,requestId);
      if(url.searchParams.get('model_answer_replay')==='1')
        return json(res,200,store.continuingModelAnswerReadback(requestId,req.headers['x-owner-capability'],
          str(url.searchParams.get('subagent_id'),'subagent_id',128),str(url.searchParams.get('question_id'),'question_id',128)));
      return json(res,200,{request_id:requestId,bridge_time:store.stamp(),questions:store.ownerQuestions(requestId),...(store.advertisedQuestionLimit(requestId)?{question_limit:store.advertisedQuestionLimit(requestId)}:{}),...store.continuingAttribution(requestId)}); }
    if(url.pathname==='/tell'&&req.method==='POST') {
      const text=str(body.text,'text',4096);
      if(body.in_reply_to!==undefined) {
        if(body.request_id!==undefined||body.worker!==undefined) throw new Error('an answer goes to the agent that wrote the message; leave out the worker and the job');
        return json(res,200,store.ownerTellReceipt(store.answerAgentMessage(id(body.in_reply_to,'in_reply_to'),text)));
      }
      if(body.request_id!==undefined) {
        const worker=body.worker===undefined?null:assertTarget(workers,body.worker);
        return json(res,200,store.ownerTellReceipt(store.tell(text,worker,{requestId:id(body.request_id),capability:req.headers['x-owner-capability']})));
      }
      return json(res,200,store.ownerTellReceipt(store.tell(text,body.worker===undefined&&workers.workers.has('dot')?'dot':submitTarget(workers,body.worker)??assertTarget(workers,'dot'))));
    }
    // Reading marks nothing here: the text is on its way, and only /handed says that it left the command. So an older command leaves it unread.
    if(url.pathname==='/agent-messages'&&req.method==='GET') {
      adminOperator(req);
      const message=url.searchParams.get('id');
      if(message===null&&url.searchParams.get('page')==='1') {
        const at=url.searchParams.get('before_at'), mid=url.searchParams.get('before_id');
        if((at===null)!==(mid===null)||(at!==null&&(at.length>128||!at||!isAgentMessageId(mid))))
          throw new Error('invalid agent message page cursor');
        return json(res,200,agentMessages(store.db).unreadPage(at===null?null:{created_at:at,message_id:mid}));
      }
      return json(res,200,message===null?agentMessages(store.db).unread():
        store.transaction(()=>{ const opened=agentMessages(store.db).open(id(message,'message_id'),store.stamp(),{peek:true}); return {...opened,state:agentCalls.receipt(opened.message_id).state}; }));
    }
    if(url.pathname==='/owner-agents'&&req.method==='GET') { adminOperator(req); res.setHeader('Cache-Control','no-store'); const state=agentCalls.status(); return json(res,200,{...state,asked:state.asked||threadMessages.isOn(),unanswered:agentCalls.unanswered().map(row=>({message_id:row.message_id,worker:row.worker,since:row.created_at}))}); }
    if(url.pathname.startsWith('/owner-agents/')&&req.method==='POST') {
      adminOperator(req); res.setHeader('Cache-Control','no-store');
      const action=url.pathname.slice('/owner-agents/'.length);
      if(action==='door') { const gone=new AbortController(); res.once('close',()=>gone.abort()); return json(res,200,await agentCalls.door(body,gone.signal)); }
      if(action==='seen') { agentCalls.seen(body); return json(res,200,{ok:true}); }
      if(action==='choice') return json(res,200,agentCalls.choose({to:body.to,place:body.place??null,address:body.address??null}));
      if(action==='wake'&&typeof body.on==='boolean') {
        // One yes for every client: T3 threads too, and the older resuming of Claude Code ends, so that nothing is told in two ways.
        if(body.on) {
          if(['inbox_only:policy_missing','inbox_only:policy_invalid'].includes(store.inTransaction(()=>continuationPolicyGate(store.db,{owner:W2_OWNER,now:store.nowMs()})).reason)) {
            const sealed=w2Wake.policy({timeZone:body.time_zone}); if(sealed.ok!==true) return json(res,400,{error:'time_zone must name the time zone of this computer'});
          }
          if(!threadMessages.isOn()) threadMessages.on({questions:true});
        } else threadMessages.off();
        w2Wake.off();
        const state=agentCalls.wake(body.on); void agentCalls.tick(); return json(res,200,state);
      }
      return json(res,404,{error:'unknown request'});
    }
    { const handed=/^\/agent-messages\/(amsg_[0-9a-f-]{36})\/(handed|close)$/.exec(url.pathname);
      if(handed&&req.method==='POST') { adminOperator(req); store.transaction(()=>handed[2]==='close'?agentCalls.close(handed[1]):agentCalls.handed(handed[1])); return json(res,200,{ok:true}); } }
    if(url.pathname==='/untell'&&req.method==='POST') return json(res,200,store.untell(id(body.message_id,'message_id'),body.worker===undefined?null:assertTarget(workers,body.worker)));
    if(url.pathname==='/workers/modes'&&req.method==='GET') { adminOperator(req); return json(res,200,{modes:Object.fromEntries([...workers.workers.keys()].sort().map(name=>[name,store.workerMode(name)]))}); }
    if(url.pathname==='/relationships'&&req.method==='GET') { adminOperator(req); return json(res,200,{relationships:store.db.prepare('SELECT * FROM relationships ORDER BY created_at, rowid').all()}); }
    if(url.pathname==='/relationships/publish'&&req.method==='POST') {
      adminOperator(req);
      return json(res,200,{relationship:store.setPublishGrant(str(body.relationship_id,'relationship_id',128),parsePublishGrant(body.grant===undefined?null:body.grant))});
    }
    if(url.pathname==='/relationships/end'&&req.method==='POST') {
      adminOperator(req);
      const relationshipId=str(body.relationship_id,'relationship_id',128);
      const ended=store.endRelationship(relationshipId);
      // The requester is already revoked; a job that could not be settled now is the owner's to act on, so tell the owner.
      if(ended.held.length) {
        const lines=ended.held.map(h=>`${h.request_id}: ${h.reason==='uncertain_delivery'?'reconcile its delivery, then run dalan relationships end again':h.reason==='protocol_keyed_cancel_required'?'cancel it with its keyed protocol cancel':'run dalan relationships end again'}`);
        try { await ownerNotices.alert('Relationship ended; '+ended.held.length+' job(s) still pending',`${relationshipId} is ended and its requester can no longer submit. These jobs could not be stopped yet:\n${lines.join('\n')}`,`relationship_end_held:${relationshipId}:${ended.held.map(h=>h.request_id).join(',')}`); }
        catch(error) { log({kind:'relationship_end_alert_failed',relationship_id:relationshipId,error_class:'attention_unconfirmed'}); }
      }
      return json(res,200,ended);
    }
    if(url.pathname==='/grants'&&req.method==='GET') {
      adminOperator(req);
      const currentWorkers=loadEffectiveOwnerWorkers(workersFile);
      const grants=[
        ...store.db.prepare("SELECT c.*,a.relationship_id FROM assignments a CROSS JOIN claims c USING(request_id) WHERE c.state='active' AND a.status='claimed'").all().filter(row=>!store.leaseExpired(row)).map(row=>({request_id:row.request_id,worker:row.worker,relationship_id:row.relationship_id,expires_at:store.leaseExpiresAt(row),enforcer:'claim_lease'})),
        ...projectToolGrants(store.db, store.nowMs(), raw => safeDiagnostic(raw, 300)),
        ...store.db.prepare('SELECT d.request_id,d.revision,d.approved_at,a.relationship_id FROM destination_approvals d JOIN assignments a USING(request_id)').all().map(row=>({...row,enforcer:'destination_approval',expires_at:null})),
        ...store.activeSubscriptions().map(({id,principal,worker,expires_at})=>({id,principal,worker,expires_at,enforcer:'subscription'})),
        ...store.db.prepare('SELECT request_id,relationship_id FROM assignments WHERE owner_hash IS NOT NULL').all().filter(row=>store.protocolListingLive(row.request_id)).map(row=>({...row,enforcer:'owner_capability',expires_at:store.getProtocol(row.request_id)?new Date(store.getProtocol(row.request_id).retain_until_ms).toISOString():null})),
        ...[...currentWorkers.workers.keys()].flatMap(worker=>(currentWorkers.repoPolicy(worker)?.repos??[]).map(repo=>({worker,repo,enforcer:'repository_policy',expires_at:null}))),
        ...(as?as.store.db.prepare("SELECT c.connection_id,c.worker,c.scopes,c.created_at,o.expires_at FROM connections c JOIN oidc o ON o.model='Grant' AND o.id=c.grant_id WHERE c.revoked_at IS NULL AND (o.expires_at IS NULL OR o.expires_at>?)").all(store.nowMs()).map(row=>({connection_id:row.connection_id,worker:row.worker,scopes:row.scopes.split(' '),created_at:new Date(row.created_at).toISOString(),enforcer:'connection',expires_at:row.expires_at===null?null:new Date(row.expires_at).toISOString()})):
          [...workers.workers].flatMap(([worker,profile])=>(profile.connections??[]).map(({issuer,subject,client_id,connection_id})=>({worker,issuer,subject,client_id,connection_id,enforcer:'external_connection',expires_at:null,expiry_status:'unknown'})))),
      ];
      return json(res,200,{relationships:store.db.prepare('SELECT * FROM relationships ORDER BY created_at, rowid').all(),grants});
    }
    if(url.pathname==='/worker/removed'&&req.method==='POST') {
      adminOperator(req);
      if(typeof body.worker!=='string'||!body.worker) throw new Error('worker name required');
      if(loadWorkers(workersFile,{builtin:builtinMode}).workers.has(body.worker)) throw new Error('worker is still in workers.json; remove it with dalan worker remove');
      signal?.forget(body.worker);
      const outcome=settleRevokedWorkerJobs({worker:body.worker});
      // The worker is already removed; a job that cannot be settled now is the owner's to act on, so tell the owner.
      if(outcome.held.length) {
        const lines=outcome.held.map(h=>`${h.request_id} [${h.status}]: ${h.error}`);
        try { await ownerNotices.alert('Worker removed; '+outcome.held.length+' job(s) still pending',`${body.worker} is removed. These jobs could not be settled yet; a service restart retries them, or cancel each with \`dalan cancel <id>\`:\n${lines.join('\n')}`,`worker_removed_held:${body.worker}:${outcome.held.map(h=>h.request_id).join(',')}`); }
        catch(error) { log({kind:'worker_authority_revoked_alert_failed',error_class:'attention_unconfirmed'}); }
      }
      return json(res,200,{worker:body.worker,fence_status:'recorded',...outcome});
    }
    if(url.pathname.startsWith('/connect/')) {
      adminOperator(req);
      if(!as) throw new Error('built-in authorization server is not enabled (DALAN_AUTH_MODE=builtin)');
      const ops=as.ops;
      if(url.pathname==='/connect/add-client'&&req.method==='POST') return json(res,200,ops.addClient({redirectUri:body.redirect_uri,...(body.name!==undefined?{name:body.name}:{})}));
      if(url.pathname==='/connect/clients'&&req.method==='GET') return json(res,200,ops.clients());
      if(url.pathname==='/connect/remove-client'&&req.method==='POST') return json(res,200,ops.removeClient({clientId:body.client_id}));
      if(url.pathname==='/connect/cleanup-self-check'&&req.method==='POST') return json(res,200,ops.cleanupSelfCheckClient(body.client_id));
      if(url.pathname==='/connect/start'&&req.method==='POST') {
        const mode=parseDeclaredMode(body.mode);
        const pairing=ops.start({worker:body.worker,...(body.minutes!==undefined?{minutes:body.minutes}:{})});
        // The owner's statement of how this worker runs. It records a fact; it grants nothing.
        const declared=mode===null?{}:{worker_mode:declareWorkerMode(store.db,body.worker,mode,store.nowMs())};
        return json(res,200,{...pairing,...declared,...ownerWorkerDestinations()});
      }
      // `dalan connect --worker NAME`: a worker of that name is made when there is none, in the running bridge, with no repository.
      if(url.pathname==='/connect/open'&&req.method==='POST') {
        const name=body.worker;
        if(!validWorkerName(name)) throw new Error('a worker name has lowercase letters, digits, - and _, up to 32 characters, and starts with a letter');
        if(legacyProfile) throw new Error('this Dalan has no worker file, so it cannot add a worker. Set it up with dalan init --worker NAME');
        const lent=lenderNames(configDir);
        if(lent===null||lent.has(name)) throw new Error(lent?`the name ${name} belongs to a computer that was approved from an app; choose another name`:'Dalan cannot read which names belong to other people\'s computers. Run dalan doctor');
        // Asked first: a refused window leaves no new worker behind.
        const open=as.store.window();
        if(open&&open.door!=='open') throw new Error(`a pairing window for ${open.worker} is open until ${new Date(open.expires_at).toISOString()}; wait, or close it with dalan connect stop`);
        as.ops.assertMayOpen(body.minutes!==undefined?{minutes:body.minutes}:{});
        // The file decides: a worker may have been added or removed there since this service started.
        // A worker that exists is only connected again, and that must not depend on the record of repository permissions.
        const known=Object.hasOwn(JSON.parse(fs.readFileSync(workersFile,'utf8')).workers??{},name);
        const added=!known&&addWorker(workersFile,name,{},names=>{keepWakeAddress(configDir,names.filter(other=>!lent.has(other)));forgetWakeAddress(configDir,name);});
        if(added||!workers.workers.has(name)) {
          workers.workers.set(name,loadWorkers(workersFile,{builtin:true,auditGrants:true}).workers.get(name));
          registerWorkerTools([name]);
        }
        return json(res,200,{...as.ops.open({worker:name,...(body.minutes!==undefined?{minutes:body.minutes}:{}),replace:body.replace===true}),added});
      }
      if(url.pathname==='/connect/agents'&&req.method==='POST') return json(res,200,ops.agents({on:body.on}));
      if(url.pathname==='/connect/agents'&&req.method==='GET') return json(res,200,ops.agents());
      if(url.pathname==='/connect/pending'&&req.method==='POST') return json(res,200,ops.pending({code:String(body.code??'')}));
      if(url.pathname==='/connect/reset'&&req.method==='POST') return json(res,200,ops.reset());
      if(url.pathname==='/connect/stop'&&req.method==='POST') return json(res,200,ops.stop());
      if(url.pathname==='/connect/pending'&&req.method==='GET') return json(res,200,ops.pending());
      if(url.pathname==='/connect/approved'&&req.method==='POST') return json(res,200,{approved:ops.approvedPairing({code:body.code})});
      if(url.pathname==='/connect/approve'&&req.method==='POST') {
        const approval=await ops.approve({code:body.code,worker:body.worker,plan_digest:body.plan_digest,replace:body.replace===true?true:body.replace===undefined?false:body.replace,confirm_redirect:body.confirm_redirect,expectedClientId:body.expected_client_id,...(body.through!==undefined?{through:body.through}:{})});
        // Only a fresh human approval starts a relationship. A repeated approval of an already used code (a lost reply) commits nothing
        // new, so it never revives a worker the owner removed after that pairing. The doctor self-check approval is synthetic, not a
        // human-confirmed pairing (M-026): its exact registered client (named by expected_client_id, already matched in approve) and
        // exact self-check redirect starts no relationship, so an ended relationship stays ended.
        const selfCheckApproval=body.expected_client_id!==undefined&&approval.client_id===body.expected_client_id&&approval.redirect_uri===SELFCHECK_REDIRECT;
        if(!approval.already_approved&&!selfCheckApproval) try {startWorkerRelationshipAfterApproval(store.db,approval.worker);}
        catch(error) {
          try {log({kind:'connection_relationship_enrollment_failed',worker:approval.worker,connection_id:approval.connection_id,reason:safeDiagnostic(error?.message)});}
          catch { /* The request log must not change the committed outcome. */ }
          return json(res,200,{...approval,relationship_warning:'Connection approved, but relationship enrollment failed. Check the bridge request log.'});
        }
        return json(res,200,approval);
      }
      if(url.pathname==='/connect/list'&&req.method==='GET') return json(res,200,ops.list());
      if(url.pathname==='/connect/revoke'&&req.method==='POST') return json(res,200,ops.revoke({worker:body.worker,expectedClientId:body.expected_client_id}));
      if(url.pathname==='/connect/signal-token'&&req.method==='POST') return json(res,200,signal.tokenUrl({worker:body.worker,rotate:body.rotate===true}));
      if(url.pathname==='/connect/allow-callback'&&req.method==='POST') return json(res,200,ops.allowCallback({pattern:body.pattern}));
      return json(res,404,{error:'not found'});
    }
    if(url.pathname==='/audit') { adminOperator(req); return json(res,200,{entries:(await loadT3Audit()).listT3Audit(store.db,url.searchParams.get('since'))}); }
    if(url.pathname==='/notify-pending'&&req.method==='GET') {
      adminOperator(req);
      return json(res,200,{notifications:notifyLedger.pending()});
    }
    if(url.pathname==='/notify-reconcile'&&req.method==='POST') {
      adminOperator(req);
      const result=notifyLedger.reconcile({key_sha256:body.key_sha256,outcome:body.outcome,evidence:body.evidence});
      log({kind:'notification_reconciled',key_sha256:result.key_sha256,outcome:result.outcome});
      return json(res,200,result);
    }
    if(url.pathname==='/backfill-objectives'&&req.method==='POST') {
      adminOperator(req);
      if(body.dry_run!==undefined&&typeof body.dry_run!=='boolean') throw new Error('invalid dry_run');
      return json(res,200,store.backfillObjectives(body.tuples,{dryRun:body.dry_run===true}));
    }
    if(url.pathname==='/quiesce'&&(req.method==='GET'||req.method==='POST')) {
      adminOperator(req);
      if(req.method==='POST') {
        if(typeof body.on!=='boolean')return json(res,400,{error:'on must be a boolean'});
        if(body.phase!==undefined&&(!body.on||!['draining','sealed'].includes(body.phase)))return json(res,400,{error:'invalid quiesce phase'});
        if(body.stop_checks!==undefined&&(body.stop_checks!==true||!body.on||body.phase!=='draining'))return json(res,400,{error:'stop_checks takes true, with phase draining'});
        if(sealing()&&body.on&&body.phase==='draining')return json(res,409,{error:'restart snapshot barrier is already closing'});
        if(sealing()&&body.on)return json(res,200,quiesceStatus());
        // Clear the old eligibility at entry too: an interrupted quiesce may never receive an off call.
        if(restartPhase==='sealed') {
          store.db.exec('PRAGMA query_only=OFF');
          as?.store.db.exec('PRAGMA query_only=OFF');
        }
        if(body.on!==quiescing())store.restartSkipClock({releaseReservations:body.on});
        const wasSealing=sealing();
        restartPhase=!body.on?'open':body.phase==='sealed'?'sealing':body.phase??'legacy';
        if(sealing()) markSeen(store.db,store.nowMs());
        else if(wasSealing) creditAbsence();
        if(!body.on) workspace?.restartCalledOff();
        else if(body.stop_checks) { workspace?.stopChecksForRestart();log({kind:'checks_stopped_for_restart',count:store.quiesceCounts().host_checks_unverified}); }
      }
      return json(res,200,quiesceStatus());
    }
    if(url.pathname.startsWith('/w2/wake/')) {
      adminOperator(req);
      const action=url.pathname.slice('/w2/wake/'.length);
      if(action==='status'&&req.method==='GET') return json(res,200,w2Wake.status());
      if(action==='threads'&&req.method==='GET') return json(res,200,await threadMessages.overview());
      if(action==='w24'&&req.method==='GET') return json(res,200,w2Wake.w24Status());
      if(req.method!=='POST') return json(res,405,{error:'method not allowed'});
      if(action==='w24') return json(res,200,w2Wake.w24Record({part:body.part,evidenceRef:body.evidence_ref,route:body.route}));
      if(action==='pair') return json(res,200,await w2Wake.pair({isolation:body.isolation}));
      if(action==='depair') return json(res,200,w2Wake.depair());
      if(action==='policy') return json(res,200,w2Wake.policy({timeZone:body.time_zone,quiet:body.quiet,presenceRequired:body.presence_required,
        ...(body.caps===undefined?{}:{caps:body.caps})}));
      if(action==='present') return json(res,200,w2Wake.present({surface:body.surface}));
      if(action==='on'&&agentCalls.isOn()) return json(res,200,{ok:false,reason:'already_on_for_all',fix:'dalan wake on covers every client; dalan wake off ends it'});
      if(action==='on') return json(res,200,w2Wake.on({clarify:body.clarify===true}));
      if(action==='off') return json(res,200,w2Wake.off());
      if(action==='threads'&&(body.rule||body.never)) { // `never` alone is what the 0.9.104 command sends
        const rule=body.rule??{...body.never,list:'never'}, kept=threadMessages.setRule(rule);
        return json(res,200,kept.ok&&rule.add!==false?{...kept,in_t3:await threadMessages.inT3(rule)}:kept);
      }
      if(action==='threads'&&body.limit) return json(res,200,threadMessages.setLimit(body.limit));
      if(action==='threads'&&typeof body.on!=='boolean') return json(res,400,{error:'on must be true or false'}); // never read an unknown request as "off"
      if(action==='threads') return json(res,200,body.on===true?threadMessages.on({questions:body.questions===true,helpers:body.helpers===true}):threadMessages.off());
      return json(res,404,{error:'unknown wake action'});
    }
    if(url.pathname==='/claims'&&req.method==='GET') { adminOperator(req); return json(res,200,{lease_ms:store.limits.leaseMs,claims:store.claims()}); }
    // W1 pool cap K and the enrolled tenant: owner-only reads and generation-witnessed writes (src/w1-pool.mjs).
    if(url.pathname==='/pool'&&req.method==='GET') { adminOperator(req); return json(res,200,{...store.pools(),route_widths:store.routeWidths(),route_pending_starts:store.routePendingStarts(),w1_live:w1Live()}); }
    if(url.pathname==='/pool'&&req.method==='POST') {
      adminOperator(req);
      const pool=str(body.pool,'pool',128), generation=body.generation;
      // W1-03: the owner's route-width record for one worker (width null returns it to width 1). src/w1-route-width.mjs.
      if(body.op==='set_width') {
        const width=store.setRouteWidth(pool,body.width??null,{evidence:body.evidence,expectedGeneration:generation,actor:'operator'});
        log({kind:'route_width_configured',pool,width:width.width,source:width.source,generation:width.generation});
        return json(res,200,width);
      }
      // W1-17 (audit ruling 12-15 R3): the route's pending-start bound, a field of the same route record. ms null returns it to unqualified.
      if(body.op==='set_pending_start') {
        const route=store.setRoutePendingStart(pool,body.pending_start_ms??null,{evidence:body.evidence,expectedGeneration:generation,actor:'operator'});
        log({kind:'route_pending_start_configured',pool,qualified:route.qualified,pending_start_ms:route.pending_start_ms??null,generation:route.generation});
        return json(res,200,route);
      }
      const result=body.op==='set_cap'?store.setPoolCap(pool,body.cap_k??null,generation,'operator'):
        body.op==='enroll_tenant'?store.enrollTenant(pool,str(body.tenant,'tenant',128),body.cap_c??null,generation,'operator'):null;
      if(!result) throw new Error('pool op must be set_cap, enroll_tenant, set_width or set_pending_start');
      log({kind:'pool_configured',op:body.op,pool,generation:result.generation});
      return json(res,200,result);
    }
    if(url.pathname==='/abandon'&&req.method==='POST') {
      adminOperator(req);
      const requestId=id(body.id),result=store.abandon(requestId,{actor:'operator',reason:body.reason===undefined||body.reason===null?'operator_abandon':str(body.reason,'reason',512),
        ...(body.stopped===undefined?{}:{stopped:{claim_id:str(body.stopped?.claim_id,'stopped.claim_id',128),epoch:body.stopped?.epoch}})});
      log({kind:'claim_abandoned',request_id:requestId,epoch:result.abandoned.epoch,actor:'operator'});
      runDrain();
      // W1-46: a held lane is a revoked grant with the job still bound to its run, not a detach.
      return json(res,200,{...result,scope:controlScopeText(result.lane==='held'?'revoke_grant':'detach',{ref:`claim:${result.abandoned.claim_id}@${result.abandoned.epoch}`})});
    }
    // v3 W1.2 explicit retirement of a held charge: owner only (operator key), one named review at a time.
    if(url.pathname==='/retire/reviews'&&req.method==='GET') { adminOperator(req); return json(res,200,store.debtReviews({state:url.searchParams.get('state')||null})); }
    if(url.pathname==='/retire/policy'&&req.method==='GET') { adminOperator(req); return json(res,200,store.retirementPolicy(str(url.searchParams.get('pool'),'pool',32))); }
    if(url.pathname==='/retire/policy'&&req.method==='POST') {
      adminOperator(req);
      const {pool,generation,...changes}=body;
      const policy=store.setRetirementPolicy(str(pool,'pool',32),{...changes,generation,actor:'operator'});
      log({kind:'retirement_policy_set',pool:policy.pool,generation:policy.generation,enabled:policy.enabled});
      return json(res,200,policy);
    }
    if(url.pathname==='/retire/decide'&&req.method==='POST') {
      adminOperator(req);
      const result=store.retire(str(body.review_id,'review_id',64),{actor:'operator',generation:body.generation,issuer:ownerIssuerFingerprint(req.headers['x-operator-key'])});
      log({kind:'charge_retired',review_id:result.review.review_id,request_id:result.review.request_id,replay:result.replay});
      if(!result.replay) runDrain();
      return json(res,200,result);
    }
    if(url.pathname==='/retire/relink'&&req.method==='POST') {
      adminOperator(req);
      return json(res,200,store.openLinkedReview(str(body.review_id,'review_id',64),{actor:'operator',reason:body.reason}));
    }
    if(url.pathname==='/cancel-grace'&&req.method==='POST') {
      const requestId=id(body.id);
      const intent=id(body.intent,'intent');
      if(body.before_admission===true&&!store.hasAssignment(requestId)&&!store.pullQueue.row(requestId)&&['arm','keep','state'].includes(body.action)) {
        const token=str(req.headers['x-owner-capability'],'owner capability',128);
        if(token.length<32) throw new Error('invalid owner capability');
        return json(res,200,store.facadeWithdrawalBeforeAdmission(requestId,intent,body.action,token));
      }
      adminOwner(req,requestId);
      if(body.action==='arm') return json(res,200,store.armFacadeWithdrawal(requestId,intent));
      if(body.action==='keep') return json(res,200,store.keepFacadeWork(requestId,intent));
      if(body.action==='state') return json(res,200,{kept:!!store.facadeKeepReceipt(requestId,intent)});
      if(body.action==='settle') {
        const kept=!!store.facadeKeepReceipt(requestId,intent);
        const pending=!!store.db.prepare('SELECT 1 FROM facade_withdrawals WHERE request_id=? AND intent=?').get(requestId,intent);
        if(pending) store.applyFacadeWithdrawal(requestId);
        const status=store.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(requestId)?.status;
        if(status==='cancelled') notifyAttachedWaiter(requestId);
        return json(res,200,{kept,pending,status});
      }
      throw new Error('invalid cancellation grace action');
    }
    if(url.pathname==='/cancel') {
      const requestId=id(body.id); cancelOwner(req,requestId);
      // Read before the cancel: the scope text depends on whether a worker held the job. A repeated cancel finds the job already
      // cancelled, so it reads the claim that the first cancel recorded.
      const wasClaimed=store.db.prepare(`SELECT 1 FROM assignments a WHERE a.request_id=? AND (a.status='claimed' OR (a.status='cancelled'
        AND EXISTS(SELECT 1 FROM lifecycle_events e WHERE e.request_id=a.request_id AND e.type='withdraw_work' AND e.claim_id IS NOT NULL)))`).get(requestId)!==undefined;
      // The same goes for an open question: it ends with the job, and its job looked like one that nobody had taken.
      const asked=store.waitingOnOwnerAnswer(requestId);
      const result=await withdrawOwnerAssignment(requestId,requesterCancelReason(body.reason),{key:body.command_key,revision:body.expected_revision},req.headers['x-owner-capability'],()=>cancelOwner(req,requestId)); const waiter=waiters.get(requestId); if(waiter) { waiters.delete(requestId); clearTimeout(waiter.timer); answerRegisteredWaiter(waiter.res,requestId); } return json(res,200,{...result,scope:controlScopeText('withdraw_work',{ref:`job:${requestId}`,claimed:wasClaimed}),
        ...(asked?{unanswered_question:{question_id:asked.question_id,since:asked.since,...(asked.human_only?{human_only:true}:{}),
          note:`This job had started: its worker was ${asked.message}. Read the question with dalan questions ${requestId} and put the answer in the brief if you send the work again.`}}:{}),
        ...store.continuingAttribution(requestId)});
    }
    if(url.pathname==='/delete'&&req.method==='POST') {
      const requestId=id(body.id);
      const deleted=store.deleteJob(requestId,req.headers['x-owner-capability'],{root:path.join(workspaceRoot(home),'artifacts')});
      // The delete transaction recorded the candidate directory (job_deleted_candidates). Complete that record now; a crash
      // before this line leaves it pending for startup and the next orphan sweep. A replay completes a record left pending.
      workspace?.completeDeletedCandidates({requestId});
      return json(res,200,deleted);
    }
    if(url.pathname==='/cancel-if-queued'&&req.method==='POST') {
      const requestId=id(body.id); cancelOwner(req,requestId);
      let result;
      try { result=store.cancelIfQueued(requestId,{key:body.command_key,owner:req.headers['x-owner-capability']}); }
      catch(error) {
        if(error?.code!=='withdrawal_key_conflict')throw error;
        return json(res,409,{code:'withdrawal_key_conflict',request_certainty:'declined',
          error:'This offer already has a decision under its original withdrawal key.'});
      }
      if(result.cancelled) { const waiter=waiters.get(requestId); if(waiter) { waiters.delete(requestId); clearTimeout(waiter.timer); answerRegisteredWaiter(waiter.res,requestId); } }
      return json(res,200,{...result,...(result.cancelled?{scope:controlScopeText('withdraw_work',{ref:`job:${requestId}`,claimed:false})}:{}),...store.continuingAttribution(requestId)});
    }
    if(url.pathname==='/break'&&req.method==='POST') {
      adminOperator(req);
      const worker=submitTarget(workers,body.worker,'break')??'dot';
      if(body.clear===true) { const cleared=store.clearBreak(worker); sweepExpired(); return json(res,200,cleared); }
      const time=field=>{
        const value=body[field];
        if(value==null) return value;
        if(typeof value!=='string'||!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value)||!Number.isFinite(Date.parse(value)))
          throw new Error(`${field} must be an RFC 3339 time with offset`);
        return new Date(value).toISOString();
      };
      const result=store.setBreak(str(body.reason,'reason',512),time('since'),time('until'),worker);
      log({kind:'worker_break_set',source:'owner',since:result.since,...(worker==='dot'?{}:{worker})});
      return json(res,200,result);
    }
    if(url.pathname==='/break-usage-backfill'&&req.method==='POST') { adminOperator(req); return json(res,200,store.mergeBreakUsage(body.id,body.since,body.windows)); }
    if(url.pathname==='/learned'&&req.method==='GET') { adminOperator(req); return json(res,200,{learned:store.learnedLimits(),over_estimate:store.overEstimate(redeliveryLimits)}); }
    if(url.pathname==='/learned'&&req.method==='POST') {
      adminOperator(req); if(body.clear!==true) throw new Error('learned accepts only {clear:true}');
      const result=store.clearLearnedLimits(); log({kind:'learned_limits_cleared',source:'owner',removed:result.removed}); return json(res,200,result);
    }
    if(url.pathname==='/breaks'&&req.method==='GET') {
      adminOperator(req);
      const worker=submitTarget(workers,url.searchParams.get('worker')??undefined,'breaks')??'dot';
      return json(res,200,{worker_break:store.breakState(worker),breaks:worker==='dot'?store.breaks():store.scopedBreaks(worker)});
    }
    if(url.pathname==='/allocator-holds'&&req.method==='GET') { adminOperator(req); return json(res,200,store.allocatorStatus()); }
    // W4 operator actions: acknowledge a settlement incident, attest the clock, reconcile a version-skew pause.
    if(url.pathname==='/settlement'&&req.method==='POST') {
      adminOperator(req);
      if(body.action==='ack') return json(res,200,store.settlement.acknowledgeIncident(String(body.incident_id??''),'operator'));
      if(body.action==='attest-clock') return json(res,200,store.settlement.attestClock('operator'));
      if(body.action==='reconcile-version') return json(res,200,store.settlement.reconcileVersion('operator'));
      if(body.action==='reconcile') {
        const requestId=id(body.request_id), result=store.settlement.reconcile(requestId,'operator');
        answerSettled([requestId]);
        return json(res,200,result);
      }
      if(body.action==='attest-unable') return json(res,200,store.settlement.attestUnable(id(body.request_id),'operator'));
      throw new Error('settlement action must be ack, attest-clock, reconcile-version, reconcile or attest-unable');
    }
    // W4 input revocation (v3 W4.3): the operator withdraws a sealed artifact as a job input, or grants it again as a new
    // generation. Every open job bound to a revoked artifact is blocked at once and keeps its original deadline.
    if(url.pathname==='/inputs'&&req.method==='POST') {
      adminOperator(req);
      const artifactId=id(body.artifact_id,'artifact_id');
      if(body.action==='revoke') return json(res,200,store.transaction(()=>store.inputAuthority.revokeArtifactInTransaction(artifactId)));
      if(body.action==='regrant') return json(res,200,store.transaction(()=>store.inputAuthority.regrantArtifactInTransaction(artifactId)));
      throw new Error('inputs action must be revoke or regrant');
    }
    if(url.pathname==='/allocator-holds'&&req.method==='POST') {
      adminOperator(req);
      if(body.clear!==undefined) return json(res,200,store.clearAllocatorHold(body.clear,{issuer:body.issuer,authority:body.authority}));
      return json(res,200,store.recordAllocatorHold({pool:body.pool,realm:body.realm,capability:body.capability,issuer:body.issuer,authority:body.authority,until:body.until,provenance:body.provenance}));
    }
    if(url.pathname==='/verify-stops'&&req.method==='POST') {
      adminOperator(req);
      const requestId=body.id===undefined?undefined:id(body.id);
      return json(res,200,{request_id:requestId??null,stops:workspace?workspace.reconcileHostStops(requestId):[]});
    }
    if(['/pause','/resume','/reconcile'].includes(url.pathname)) {
      adminOperator(req);
      if(url.pathname==='/pause') {
        const reason=str(body.reason,'reason',512);
        const now=store.wallClockNow(); let length; // one reading: a second one would move the end that --until names
        try { length=pauseLength({for:body.for,until:body.until},now); }
        catch(error) { return json(res,400,{code:error.code,error:error.message,request_certainty:'declined'}); }
        return json(res,200,store.setPause(reason,length,now));
      }
      if(url.pathname==='/resume') return json(res,200,store.setPause(null));
      const requestId=id(body.id),adopt=body.adopt===true;
      if(adopt) store.adopt(requestId,str(body.owner_token,'owner_token',128));
      return json(res,200,{request_id:requestId,adopted:adopt,reconciliation:await reconcileRequest(requestId),assignment:(row=>row&&withoutT3(row))(store.get(requestId))});
    }
    json(res,404,{error:'not found'});
  } catch(e) {
    // Observe the final actual refusal only, never a dry-run or a candidate probe.
    try {
      const setting=limitForSubmitRefusal(e);
      if(setting&&limitContext&&!dryRequested&&!mutationMayHaveCommitted) {
        const worker=e.observedLimitWorker??limitContext.worker;
        if(worker)res.once('finish',()=>ownerLimitObservations.record({...limitContext,worker,setting,kind:e.code}));
      }
    } catch { /* the original response is authoritative */ }
    if(e.code==='confined_workspace_unavailable')return json(res,503,{code:e.code,error:e.message});
    if(e.code==='bridge_quiescing')return json(res,503,{...quiesceProblem(),request_certainty:'declined'});
    // The first download of the repository still runs: nothing failed, and the sender asks again (src/first-download.mjs).
    if(e.repositoryDownload) {
      let notStored=false;
      if(sentId!==null&&!mutationMayHaveCommitted&&preparing?.only())
        try { notStored=!store.hasAssignment(sentId)&&!store.pullQueue.row(sentId)&&!hasHeldFollowup(store.db,sentId); } catch { /* unreadable store: stay unconfirmed */ }
      if(rejected) log({kind:'submit_waits_for_repository',...rejected,...e.repositoryDownload,attempt_latency_ms:Date.now()-requestStartedAt});
      return json(res,503,{code:e.code,error:e.message,reason:e.message,repository_download:e.repositoryDownload,...(notStored?{stored:false}:{}),request_certainty:notStored?'declined':'unconfirmed'});
    }
    if(e.code===RECOVERY_POINT_REQUIRED)return json(res,503,recoveryPoint.problem());
    if(e.destinationMetadataTimeout===true) {
      if(rejected) log({kind:'submit_rejected',...rejected,status:503,reason:'t3_metadata_timeout',reason_codes:['t3_metadata_timeout'],attempt_latency_ms:Date.now()-requestStartedAt});
      return json(res,503,{code:e.code,error:mutationMayHaveCommitted?e.message:`${e.message} Nothing was queued; send the same job again when T3 runs.`,
        requester_advice:[adviceFor('t3_metadata_timeout')],request_certainty:mutationMayHaveCommitted?'unconfirmed':'declined'});
    }
    if(e.code===ASSIGNMENT_VERSION_REFUSAL&&e.refusal)return json(res,400,{...e.refusal,request_certainty:'declined'});
    if(e.code==='patch_artifact_mismatch')return json(res,409,{code:e.code,error:e.message,request_certainty:'declined'});
    if(e.code==='human_confirmation_required')return json(res,403,{code:e.code,error:e.message,request_certainty:'declined'});

    if(e.code===CONSUMER_REQUIRED||e.code===CONSUMER_UNREACHABLE||e.code==='invalid_consumer'||e.code===ACTION_REQUIRED||e.code==='invalid_action'||e.code==='action_changed'||e.code===CONSUMER_CHANGED)return json(res,400,{code:e.code,error:e.message,fix:e.fix??[],request_certainty:'declined'});
    if(e.code==='deleted')return json(res,410,{code:'deleted',error:e.message,request_certainty:'not_sent'});
    if(e.code===INVALID_ATTEMPT_CONTROLS) {
      const fields={code:e.code,verdict:e.verdict,reasons:e.reasons};
      if(dryRequested) return json(res,200,{dry_run:true,stored:false,request_id:rejected?.request_id??null,...fields,warnings:[]});
      return json(res,400,{error:e.message,...fields,request_certainty:'declined'});
    }
    if(e.code===INVALID_SUBMIT_CONTROLS) {
      const fields={code:e.code,verdict:e.verdict,reasons:e.reasons};
      if(dryRequested) return json(res,200,{dry_run:true,stored:false,request_id:controlRequestId,...fields,warnings:[]});
      return json(res,400,{error:e.message,...fields,request_certainty:'declined'});
    }
    if(e.code===STATED_MINUTES_TOO_LONG) {
      const fields={code:e.code,verdict:e.verdict,reasons:e.reasons};
      return dryRequested?json(res,200,{dry_run:true,stored:false,request_id:controlRequestId,...fields,warnings:[]}):json(res,400,{error:e.message,...fields,request_certainty:'declined'});
    }
    if(e.code==='unknown_request')return json(res,404,{code:'unknown_request',error:e.message,request_certainty:'not_sent'});
    if(e.code==='invalid_progress_cursor')return json(res,400,{code:e.code,error:e.message});
    if(e.code==='owner_unattributable')return json(res,400,{code:'owner_unattributable',error:e.message,request_certainty:'not_sent'});
    if(e.code===SUCCESSOR_CAPACITY_FULL&&rejected) {
      const successor_refusal=safeSuccessorCapacityRefusal(e.successor_refusal);
      if(!successor_refusal)return json(res,503,{code:'successor_refusal_unconfirmed',error:'Could not confirm the linked job refusal receipt. Check the original job before retrying.',request_certainty:'unconfirmed'});
      return json(res,409,{code:e.code,error:e.message,request_certainty:'declined',successor_refusal});
    }
    if(e.code==='subagent_offer_unresolved')return json(res,409,{code:e.code,error:e.message,unresolved_request_id:e.unresolved_request_id,remedies:e.remedies,request_certainty:'declined'});
    if(e.owner_access_unavailable===true) return json(res,400,publicOwnerDenial());
    if([ONWARD_PROJECTION_UNQUALIFIED,NATIVE_HTTP_IDENTITY_MISMATCH].includes(e.code))return json(res,400,{code:e.code,error:e.message});
    const ownerAction=req.method==='POST'&&ownerActionPath!==null?ownerActionProblem(e.code,{path:ownerActionPath}):null;
    if(ownerAction) {
      const advice=adviceFor(ownerAction.code);
      // Legacy waiter clients also read the stable code in the error text. Both
      // pieces are from the closed owner-action table, never the thrown message.
      const detail=ownerActionPath==='/protocol/wait'?`${ownerAction.code}: ${ownerAction.detail}`:ownerAction.detail;
      return json(res,ownerAction.status,{code:ownerAction.code,error:detail,fix:[ownerAction.fix],
        ...(advice?{requester_advice:[advice]}:{}),
        ...(e.heldRepository?{held_repository:e.heldRepository}:{}),
        // Existing authenticated confirmation previews remain available to legacy callers only.
        ...(ownerAction.code.startsWith('confirmation_')&&e.confirmation!==undefined?{confirmation:e.confirmation}:{}),
        request_certainty:mutationMayHaveCommitted?'unconfirmed':'declined'});
    }

    // A pin the worker mirror cannot materialize is the requester's input to fix: a typed refusal, not a bridge outage.
    const pinRefusal=e.pinnedSourceUnavailable===true&&rejected;
    if(pinRefusal) { e.reasons=[{code:'pinned_source_unavailable',field:'inputs',message:'the exact pinned revision is not available to this worker',fix:'pin a base_sha that exists in the repository and is available to the approved worker'}]; e.verdict='clarify'; }
    const infrastructure=!pinRefusal&&(e.code==='DOT_BRIDGE_INFRASTRUCTURE'||e.code==='ERR_SQLITE_ERROR'||['EIO','ENOSPC','EMFILE','ENFILE','EROFS','ENOENT','EACCES','EPERM'].includes(e.code));
    // Every refusal of a submit carries typed reasons and a verdict, whichever check threw (the compiler or an earlier request check).
    const reasons=!infrastructure&&rejected?(e.reasons??reasonsFromError(e).map(({verdict,retry,blocking,...r})=>r)):null;
    const verdict=reasons?(e.verdict??strongest(reasonsFromError(e))):null;
    // A dry run answers every verdict with a 200 and stores nothing, including a refusal raised before the compiler ran.
    if(dryRequested&&reasons) {
      let advice;
      if(previewMayReportAdmission&&admission) {
        try { advice=admission(); } catch { /* Advice must not hide the original refusal. */ }
      }
      log({kind:'submit_dry_run',...rejected,verdict,reason_codes:logReasonCodes(reasons),attempt_latency_ms:Date.now()-requestStartedAt});
      return json(res,200,{dry_run:true,stored:false,request_id:rejected?.request_id??null,verdict,reasons,bytes:e.bytes??null,warnings:[],...(advice?{admission:advice}:{})});
    }
    if(rejected) log({kind:'submit_rejected',...rejected,status:infrastructure?503:400,reason:infrastructure?'service_unavailable':logReasonCodes(reasons)[0]??'refused',...(reasons?{verdict,reason_codes:logReasonCodes(reasons)}:{}),bytes:logSubmissionBytes(e.bytes),attempt_latency_ms:Date.now()-requestStartedAt,...(e.suggested_scope_paths?{suggested_scope_count:e.suggested_scope_paths.length}:{})});
    if(infrastructure&&!rejected) log({kind:'admin_infrastructure_error',error_class:'service_unavailable'});
    if(e.code==='invalid_cancel_reason') return json(res,400,{code:e.code,error:e.message,request_certainty:'declined'});
    const shown=publicErrorText(e,'admin request');
    // The bridge failed before it stored this job (GitHub did not answer, for example): that is a clear "not sent". It stays
    // unconfirmed when an earlier send stored the job, when another send of it is still at work, or when the store cannot be read.
    let notStored=false;
    if(infrastructure&&sentId!==null&&!mutationMayHaveCommitted&&preparing?.only())
      try { notStored=!store.hasAssignment(sentId)&&!store.pullQueue.row(sentId)&&!hasHeldFollowup(store.db,sentId); } catch { /* unreadable store: stay unconfirmed */ }
    const githubFailure=notStored?safeGithubFailure(e.github_failure):null;
    const advice=e.owner_access_unavailable===true?[adviceFor('owner_access_unavailable')]:notStored?[notStoredAdvice(githubFailure)]:adviceFromVerdict({verdict,reasons});
    json(res,infrastructure?503:400,{...(advice.length?{requester_advice:advice}:{}),...(Number.isFinite(e.retry_after_seconds)&&reasons?{retry_after_seconds:e.retry_after_seconds}:{}),...(e.continuing_selection_code?{code:e.continuing_selection_code,selected_worker:null,...(e.continuing_selection_detail?{detail:e.continuing_selection_detail}:{})}:{}),
      ...(rejected?{request_certainty:(infrastructure&&!notStored)||mutationMayHaveCommitted?'unconfirmed':'declined',...(notStored?{stored:false,...(githubFailure?{github_failure:githubFailure}:{})}:{})}:{}),...(!infrastructure&&rejected&&e.code==='settlement_capacity_full'?{code:e.code,...(e.subreason!==undefined?{subreason:e.subreason}:{}),...(e.scope?{scope:e.scope}:{})}:{}),error:notStored?notStoredAdvice(githubFailure).cause:infrastructure?'admin service unavailable':shown,...(e.destination?{destination:e.destination}:{}),...(e.stale?{stale:e.stale}:{}),...(infrastructure?{code:e.code??null,reason:shown.slice(0,300)}:{}),...(!infrastructure&&e.suggested_scope_paths?{suggested_scope_paths:e.suggested_scope_paths}:{}),...(reasons?{verdict,reasons,...(e.bytes?{bytes:e.bytes}:{})}:{})});
  } finally { preparing?.end(); endTurn?.(); if(tracked)admittedInFlight--; }
});

let reconciliationFlight=null;
async function withReconcileLock(work) {
  while(reconciliationFlight) await reconciliationFlight.catch(()=>{});
  const flight=Promise.resolve().then(work); reconciliationFlight=flight;
  try { return await flight; } finally { if(reconciliationFlight===flight) reconciliationFlight=null; }
}
const reconciliationFence=(item,row)=>({attemptId:item.attempt_id,attemptStartedAt:item.attempt_started_at,body:item.body,argv:item.argv,threadId:row?.thread_id??null,environmentId:row?.environment_id??null,targetWorker:row?.target_worker??null,assignmentStatus:row?.status??null,deliveryMode:row?.delivery_mode??null,reportSnapshot:JSON.stringify(row?.report?{outcome:row.report.outcome,summary:row.report.summary,result:row.report.result}:null)});
async function reconcileRequest(requestId) {
  return withReconcileLock(async()=>{
    const item=store.uncertainOne(requestId); if(!item) return [];
    const now=store.nowMs();
    if(!Number.isFinite(now)||!Number.isInteger(now)||!Number.isFinite(new Date(now).getTime()))
      return [{id:item.id,state:'deferred',reason:'clock is invalid; reconciliation remains conservative'}];
    if(item.last_reconciled_at) {
      const last=Date.parse(item.last_reconciled_at);
      if(!Number.isFinite(last)||!Number.isFinite(now)||!Number.isFinite(new Date(now).getTime())||now<last+60000)
        return [{id:item.id,state:'deferred',reason:'minimum observation interval is 60 seconds; clock or prior observation is invalid'}];
    }
    const row=store.get(item.request_id),fence=reconciliationFence(item,row);
    const destination=await destinations.for(row.delivery_mode);
    const outcome=await destination.reconcile(item,row);
    if(outcome.state==='deferred'||t3DeliveryDryRun()&&destination.name==='t3'&&outcome.state!=='confirmed')
      return [{id:item.id,state:'deferred',reason:'T3 fixture dry run; no confirmed acknowledgment'}];
    if(!store.reconciled(item.id,outcome.state==='confirmed'?'delivered':'uncertain',outcome.reason||'marker found',fence))
      return [{id:item.id,state:'superseded',reason:'delivery changed before the observation was recorded'}];
    return [{id:item.id,state:outcome.state,reason:outcome.reason||null}];
  });
}
let fixtureT3AckCursor=null;
async function reconcileTick() {
  return withReconcileLock(async()=>{
    const unknown=[];
    // These probes read only the local ACK ledger; no transcript/network lookup.
    // Check positive evidence for every candidate before applying its age policy.
    const fixtureMode=t3DeliveryDryRun();
    const live=store.uncertainBatch(undefined,25,{excludeFixtureT3:fixtureMode});
    // Ambiguous fixture reads do not advance durable cadence. A separate in-memory cursor
    // still gives later exact local ACKs a turn without starving webhook reconciliation.
    const local=fixtureMode?store.fixtureT3AckBatch(fixtureT3AckCursor):[];
    fixtureT3AckCursor=local.length===25?local.at(-1).id:null;
    for(const item of [...live,...local]) {
      const row=item.request_id?store.get(item.request_id):null;
      let outcome={state:'ambiguous',reason:'bounded positive observation unsupported'};
      if(item.kind==='event') {
        const sub=store.db.prepare('SELECT * FROM subscriptions WHERE id=?').get(item.subscription_id);
        if(sub&&store.subscriptionActive(sub)&&store.mayAct(sub.worker,item.request_id??item.message_id)) {
          const binding=webhookAckBinding(sub,callbackEnvironment());
          const key=ackLedger.key(item.id,item.body,binding);
          if(observeDeliveryAcceptance(ackLedger,key,{reconciling:true})==='accepted') outcome={state:'confirmed',reason:'recovered from durable webhook acceptance acknowledgment'};
          else outcome={state:'ambiguous',reason:'no durable webhook acceptance acknowledgment'};
        } else outcome={state:'ambiguous',reason:'target webhook subscription is no longer active or authorized'};
      } else {
        const destination=row&&await destinations.for(row.delivery_mode);
        if(typeof destination?.reconcilePositiveAck==='function') outcome=await destination.reconcilePositiveAck(item,row);
        if(t3DeliveryDryRun()&&destination?.name==='t3'&&outcome.state!=='confirmed') continue;
      }
      const changed=store.reconciled(item.id,outcome.state==='confirmed'?'delivered':'uncertain',outcome.reason||'positive acknowledgment found',reconciliationFence(item,row));
      if(changed&&outcome.state!=='confirmed') unknown.push(item.id);
    }
    for(const item of store.releaseAgedUncertain(unknown)) log({kind:'uncertain_delivery_terminal',...item,policy:'uncertain_delivery_age_limit'});
  });
}
let delivering=false;
async function drain() {
  if(delivering||quiescing()||store.paused()) return; delivering=true;
  try {
    store.reannounceQueued(redeliveryLimits);
    for(const item of store.due({t3DryRun:readEnv('DALAN_T3_DRY_RUN')==='1'})) {
      if(quiescing()||store.paused()) break;
      const row=item.kind==='event'?null:store.get(item.request_id);
      let destination=null;
      if(row) {
        try { destination=await destinations.for(row.delivery_mode); }
        catch(error) {
          const reason=`destination unavailable: ${String(error?.message??error).slice(0,300)}`;
          if(error?.code==='INVALID_DELIVERY_MODE') {
            if(store.quarantineDelivery(item.id,reason)) log({kind:'delivery_quarantined',event_id:item.id,request_id:item.request_id,reason});
          } else {
            // Preparation may still succeed: short pauses first, then growing ones (preparation-wait.mjs).
            // No attempt is started on this path, so the try count rides in
            // the stored reason and survives a restart.
            const tries=preparationTry(item), delayMs=preparationPause(tries)??1000*2**tries;
            if(store.retryDelivery(item.id,`${reason} (try ${tries})`,delayMs)) {
              log({kind:'delivery_retry_scheduled',event_id:item.id,request_id:item.request_id,reason,retry_in_ms:delayMs});
              void tellPreparationFailed((...args)=>ownerNotices.alert(...args),item,'destination_unavailable',tries)
                .catch(error=>log({kind:'delivery_alert_error',event_id:item.id,reason:String(error?.message).slice(0,200)}));
            }
          }
          continue;
        }
      }
      if(row) {
        const reason=destination.quietReason(row);
        if(reason) { store.quietDelivery(item.id,reason); notifyAttachedWaiter(item.request_id); continue; }
      }
      const argv=row?destination.argv(item,row):null;
      // Destination selection can await across the admin toggle.
      if(quiescing()||store.paused()) break;
      const started=store.startAttempt(item.id,argv); if(!started) continue;
      if(crashAt('after_attempt_commit',item.request_id)) process.exit(71);
      let state='failed',reason='',retryInMs=0;
      // The adapter settles every failure it can classify. Anything it rethrows (a failed log write inside its
      // own catch) must escape drain and leave the row 'sending' for startup recovery, as before the refactor.
      let positiveAckObserved=false,ackDurablyRecorded=false;
      if(row) ({state,reason,retryInMs=0}=await destination.send(item,{started,argv}));
      else try {
        {
          const sub=store.db.prepare('SELECT * FROM subscriptions WHERE id=?').get(item.subscription_id);
          if(!store.subscriptionActive(sub)) {
            if(sub) store.retireUnusableSubscription(sub);
            state='suppressed'; reason='subscription inactive';
          }
          else if(!store.mayAct(sub.worker,item.request_id??item.message_id)) { state='suppressed'; reason='worker cannot see event'; }
          else if(httpsIpLiteral(sub.url)) {
            // A subscription made before the hostname rule cannot be name-bound. Say so once, then retire it
            // (which also suppresses its other queued events) rather than suppress every event in silence.
            store.retireSubscription(sub.id,HTTPS_IP_LITERAL_REASON);
            state='suppressed'; reason=HTTPS_IP_LITERAL_REASON;
            log({kind:'webhook_subscription_retired',subscription_id:sub.id,reason});
            void trackRestartEffect(()=>ownerNotices.alert('Dalan attention',`A webhook subscription for ${sub.worker} points at an IP address over https, which cannot be checked against a name, so its notices are no longer sent. Re-subscribe with a hostname.`,`webhook-ip-literal:${sub.id}`))
              .catch(error=>log({kind:'webhook_notice_error',subscription_id:sub.id,reason:redactNote(error.message)}));
          }
          else if(workerWakeBodyRefusal(item.body)) { state='suppressed'; reason=workerWakeBodyRefusal(item.body); }
          else {
            const binding=webhookAckBinding(sub,callbackEnvironment());
            const ack=ackLedger.key(item.id,item.body,binding);
            // An earlier ACK is not a new callback and must not clear callback failures.
            if(observeDeliveryAcceptance(ackLedger,ack)==='accepted') { ackDurablyRecorded=true; state='delivered'; reason='recovered from durable webhook acceptance acknowledgment'; }
            else {
              const sentAt=Date.now(),sentMono=performance.now();
              let response;
              try { response=await sendWebhook(sub.url,store.subscriptionSecret(sub),item.id,sub.id,item.body); }
              catch(error) { phaseTrace.wake({item,worker:sub.worker,attemptAt:sentAt,ackMs:null,status:null,state:'failed'}); throw error; }
              const ackMs=performance.now()-sentMono;
              let pickup=null;
              if(response.status>=200&&response.status<300) {
                positiveAckObserved=true; ackLedger.record(ack); ackDurablyRecorded=true;
                // No exact proof without the original verified subscription and built-in connection.
                try {
                  if(sub.verified_at&&store.admissionSubscriptionReady(sub)){
                    const principal=store.subscriptionConnection(sub);
                    if(principal?.builtin===true&&principal.connection_id)pickup={subscriptionId:sub.id,
                      connectionId:principal.connection_id,releaseId:workerRelease.metadata.release_id,verifiedAt:sub.verified_at};
                  }
                }catch {}
              }
              phaseTrace.wake({item,worker:sub.worker,attemptAt:sentAt,ackMs,status:response.status,pickup,
                state:response.status>=200&&response.status<300?'delivered':'failed'});
              store.eventResult(sub.id,response.status);
              state=response.status>=200&&response.status<300?'delivered':response.status===410||response.status===413?'suppressed':'failed';
              reason=state==='delivered'?'':`HTTP ${response.status}`;
              if(item.message_id) log({kind:'message_event',message_id:item.message_id,event_id:item.id,state,http_status:response.status});
            }
          }
        }
      } catch(e) {
        const unsupported=e.code===WEBHOOK_TRANSPORT_UNSUPPORTED;
        reason=unsupported?`unsupported: ${e.message}; inbox only`:e.message;
        const subscription=store.db.prepare('SELECT * FROM subscriptions WHERE id=?').get(item.subscription_id);
        const ordinary=['submit','rewake'].includes(item.wake_kind)&&store.ordinaryRewake(subscription,item.request_id);
        state=ackDurablyRecorded?'delivered':webhookFailureState(e)==='suppressed'?'suppressed':positiveAckObserved||ordinary?'uncertain':'failed';
        log({kind:'delivery_error',event_id:item.id,reason});
      }
      store.finishAttempt(item.id,started.attempt_id,state,reason,{retryInMs});

    }
  } finally { delivering=false; }
}
// W4: one deadline-drain round per maintenance tick (the Store spaces rounds by its interval). It ends jobs whose
// original settlement deadline passed and answers an attached owner waiter, as the expiry sweep does.
// After each attempt a held gate opens one service incident (v3:334, v3:357), notified, acknowledged and escalated like the
// other settlement incidents; a verified round closes it. A writer that cannot record it still refuses at the gate.
function settleDeadlines() {
  const round=store.settlement.drain();
  if(round.status==='unverified') log({kind:'settlement_drain_error',reason:round.reason});
  if(round.ended.length) log({kind:'settlement_deadline',count:round.ended.length,request_ids:round.ended.slice(0,20)});
  answerSettled(round.ended);
  try { store.settlement.noteService(round); } catch(error) { log({kind:'settlement_service_incident_error',reason:String(error?.message).slice(0,200)}); }
}
function answerSettled(ids) {
  let current=null;
  answerSettledDeadlineWaiters({waiters,lookup:requestId=>store.settlement.terminalNotice(requestId),
    summary:requestId=>{current=requestId;return waitSummary(requestId);},clear:clearTimeout,
    send:(waiter,body)=>{if(ownerWaitResponses.check(waiter.res,current))json(waiter.res,200,body);},
    onError:(requestId,error)=>log({kind:'settlement_waiter_error',request_id:requestId,reason:String(error?.message).slice(0,200)})},ids);
}
// v3:495: tombstone expired protocol jobs and prune their answer journals, every 10 minutes (the prune reads one
// directory entry per tombstone).
let retentionSweptAt=-Infinity;
function sweepRetention() {
  if(performance.now()-retentionSweptAt<600000)return;
  retentionSweptAt=performance.now();
  const r=sweepAnswerJournalRetention({store,receiptsDir:path.join(dataDir,'receipts')});
  const kept=r.skipped.filter(s=>s.reason!=='journal_missing'&&s.reason!=='receipts_missing');
  if(r.expired.length||r.failed.length||r.pruned.length||kept.length)
    log({kind:'retention_sweep',expired:r.expired.length,pruned:r.pruned.length,failed:r.failed.slice(0,20),kept:kept.slice(0,20)});
}
const questionReminderMs=questionReminderInterval(process.env.DALAN_QUESTION_REMINDER_MINUTES);
let nextQuestionReminderSweep=-Infinity;
function maintain() {
  // The drain grants no new right, so it keeps running while the bridge seals (v3:333); once sealed the database is
  // read-only for the restart snapshot, and the drain resumes after the restart.
  if(restartPhase!=='sealed') {
    try { settleDeadlines(); } catch(error) { log({kind:'settlement_drain_error',reason:error.message}); }
    // Retry attached waiters from committed row evidence even on a paused round
    // or if a rejected outer receipt never returned the ended prefix.
    answerSettled();
  }
  if(sealing())return;
  try { const settled=store.settlePause(); if(settled) log({kind:'pause_settled',state:settled.state,...(settled.until?{until:settled.until}:{})}); }
  catch(error) { log({kind:'pause_settle_error',reason:String(error?.message).slice(0,200)}); }
  try { store.sweepW2Effects(); } catch(error) { log({kind:'w2_effect_retire_error',reason:String(error?.message).slice(0,200)}); }
  try { const n=store.sweepPublications(); if(n) log({kind:'publication_indeterminate',count:n}); } catch(error) { log({kind:'publication_sweep_error',reason:String(error?.message).slice(0,200)}); }
  try {
    for(const requestId of store.dueFacadeWithdrawals()) {
      try {
        if(!store.applyFacadeWithdrawal(requestId)) continue;
        const waiter=waiters.get(requestId);
        if(waiter) { waiters.delete(requestId); clearTimeout(waiter.timer); answerRegisteredWaiter(waiter.res,requestId); }
      } catch(error) { log({kind:'facade_withdrawal_error',request_id:requestId,reason:error.message}); }
    }
    sweepExpired();
    if (performance.now()>=nextQuestionReminderSweep) {
      nextQuestionReminderSweep=performance.now()+5_000;
      store.sweepQuestionReminders(questionReminderMs);
    }
    for(const requestId of store.sweepPrClaimMismatches()) notifyStalePrCancellation(requestId);
    sweepSkipped();
    sweepStaleLeases();
    if(!hostLentStopRunning) { hostLentStopRunning=true; hostLentStop.sweep().catch(error=>log({kind:'host_lent_stop_observer_failed',reason:String(error?.message).slice(0,200)})).finally(()=>{hostLentStopRunning=false;}); }
    store.expireAllocatorHolds();
    store.w1Exchanges.sweep(id=>!store.connectionIsLive||store.connectionIsLive(id));
    store.retireUnknownSubscriptions();
  } catch(error) { log({kind:'maintenance_error',reason:error.message}); }
  try { sweepRetention(); } catch(error) { log({kind:'retention_sweep_error',reason:String(error?.message).slice(0,200)}); }
}
// Release held follow-ups whose predecessor ended: the stored submit goes back through the owner socket's /submit, so it meets the
// same admission as any submit, under today's policy. A 503 or a socket error is not a verdict: the row stays held and is retried.
let releasingFollowups=false;
const followupDeferrals=followupDeferralLog({now:()=>store.nowMs()});
// A refused start waits with a growing pause and holds up nobody behind it.
// From the third refusal on (after a minute and a half) the owner is told once per job and reason: the alert key is durable, so a
// restart in the middle of the wait does not tell them again. A quiesce or
// recovery-point refusal is the operator's own state and alerts nobody.
const TELL_AFTER_REFUSALS=3;
function deferFollowup(held,code,refusal) {
  const wait=deferHeldFollowup(store,held.request_id,code);
  if(followupDeferrals.shouldLog(held.request_id,code))
    log({kind:'followup_release_deferred',request_id:held.request_id,reason:code,refusals:wait.refusals,retry_at:wait.retryAt});
  if(!endsByItself(code)&&wait.refusals>=TELL_AFTER_REFUSALS)
    void ownerNotices.alert('Dalan attention',
      `followup_start_refused: job ${held.request_id} waits to start after ${held.prior_id}; its start was refused (${refusalWords(code,refusal)}) and Dalan keeps trying with growing pauses. It is not lost; inspect with dalan get ${held.request_id}, or end it with dalan cancel ${held.request_id}.`,
      followupAlertKey(held.request_id,code,refusal),{routine:true,groupKind:'followup_start_refused'})
      .catch(error=>log({kind:'followup_alert_error',request_id:held.request_id,reason:String(error?.message).slice(0,200)}));
}
async function releaseFollowups() {
  if(releasingFollowups||sealing()||updateWindowOpen()) return;
  followupDeferrals.sweep(id=>heldView(store.db,id)?.status==='held');
  if(!anyHeld(store.db)) return;
  releasingFollowups=true;
  try {
    for(const held of dueFollowups(store.db,20,store.nowMs())) {
      if(sealing()||updateWindowOpen()) return;
      const outcome=priorOutcome(store.db,held.prior_id,store.nowMs());
      if(!mayRun(held,outcome)) { settle(store,held.request_id,'cancelled',notCompleted(held.prior_id,outcome)); log({kind:'followup_cancelled',request_id:held.request_id,reason:'predecessor_not_completed'}); continue; }
      // An owner cancel between the read of the due rows and now wins.
      if(heldView(store.db,held.request_id)?.status!=='held') continue;
      let replay;
      try { replay=releaseBody(store,held,outcome); }
      // Its stored text could not be opened or read now (a key or storage fault). Ending the job would erase that text, so it waits.
      catch(error) { deferFollowup(held,'start_not_prepared',String(error?.message)); continue; }
      let reply;
      try { reply=await acceptedRecoveryReplay.send(replay,
        ()=>heldView(store.db,held.request_id)?.status==='held'&&mayRun(held,priorOutcome(store.db,held.prior_id,store.nowMs())),
        permit=>adminRequest(socket,'/submit',{method:'POST',payload:replay,acceptedRecoveryReplay:permit}).then(
          body=>({status:200,body}),error=>{if(error.kind==='http')return {status:error.http_status,body:{error:error.message,code:error.code,diagnostic_code:error.diagnostic_code,verdict:error.verdict,repository_download:error.repository_download}};throw error;})); }
      catch(error) {
        // Only the answer may be lost. A job that is in the queue has started, and must not read as held until the next try.
        if(store.hasAssignment(held.request_id)||store.pullQueue.row(held.request_id)) { followupDeferrals.forget(held.request_id); settle(store,held.request_id,'released'); log({kind:'followup_released',request_id:held.request_id,prior_id:held.prior_id}); }
        else deferFollowup(held,'submit_unreachable');
        continue;
      }
      if(reply.status===200) { followupDeferrals.forget(held.request_id); settle(store,held.request_id,'released'); log({kind:'followup_released',request_id:held.request_id,prior_id:held.prior_id}); }
      else if(startWaitsFor(reply)) deferFollowup(held,startWaitsFor(reply),reply.body?.error);
      else {
        try { settle(store,held.request_id,'cancelled',`release_refused: ${String(reply.body?.error??`HTTP ${reply.status}`).slice(0,500)}`); }
        catch(error) { deferFollowup(held,'start_not_prepared',String(error?.message)); continue; }
        log({kind:'followup_cancelled',request_id:held.request_id,reason:'release_refused'});
      }
    }
  } catch(error) { log({kind:'followup_release_error',reason:String(error?.message).slice(0,200)}); }
  finally { releasingFollowups=false; }
}
const runDrain=createDrainRunner(drain,log);
ensureAdminSocketDir(socket);
try { fs.unlinkSync(socket); } catch(e) { if(e.code!=='ENOENT') throw e; }
const adminListening=new Promise(resolve=>adminServer.listen(socket,()=>{fs.chmodSync(socket,0o600);console.log(`admin socket ${socket}`);resolve();}));
// Built-in mode sits behind a tunnel on this computer: only loopback may reach the listener.
const bindHost=readEnv('DALAN_BIND_HOST')||(as||loopbackOnly||loopback?'127.0.0.1':'0.0.0.0');
const publicListening=new Promise(resolve=>publicServer.listen(port,bindHost,()=>{console.log(`MCP listening on ${bindHost}:${publicServer.address().port}`);resolve();}));
const loopbackProbeMs=Number(readEnv('DALAN_LOOPBACK_PROBE_MS')??30000);
if(!Number.isInteger(loopbackProbeMs)||loopbackProbeMs<0||(loopbackProbeMs>0&&loopbackProbeMs<1000)) throw new Error('DALAN_LOOPBACK_PROBE_MS must be 0 or at least 1000');
let loopbackProbe=null;
// Every background writer starts only when no update window is open, so a candidate restarted inside the window changes no state
// the rollback snapshot would discard. Outside a window this runs at once, in the same order as before.
let publicAddress=()=>null;
function startBackground() {
  if (verifyService && as && readEnv('DALAN_TRIAL_SSE') !== '1') void publicListening.then(() => { publicAddress = watchServicePublication({
    home, configDir, origin: new URL(as.publicUrl).origin, secret, canWrite: () => !sealing()&&!updateWindowOpen(),
  }); });
  store.recoverSends();
  // Runs lent to workers survive this process: adopt the live ones and settle the rest from kept evidence.
  try { lentTools.dropOrphans(toolRegistry,id=>store.hasAssignment(id)); } catch(error) { log({kind:'lent_orphan_sweep_failed',error:String(error?.message).slice(0,200)}); }
  void lentRuns.recover().then(()=>lentRuns.startTimer()).catch(error=>log({kind:'lent_recover_failed',error:String(error?.message).slice(0,200)}));
  // A boot is a reopen: a restart during quiesce ends it with no off call, and time the process was down was not claimable time.
  // Ordinary restarts retain earned eligibility; explicit pause and quiesce own the resets.
  // Off with DALAN_LOOPBACK_PROBE_MS=0. It asks the bridge's own listener a question every 30 s (default) and logs a slow or failed answer.
  if(loopbackProbeMs>0) {
    loopbackProbe=createLoopbackProbe({url:()=>{const {address,port}=publicServer.address();return `http://${['0.0.0.0','::'].includes(address)?'127.0.0.1':address.includes(':')?`[${address}]`:address}:${port}/`;},log,intervalMs:loopbackProbeMs});
    void publicListening.then(()=>loopbackProbe.start());
  }
// A session's inbox opens only its own receipts once they are indexed. An existing installation has no index yet, so the
// service builds it here; no command of an agent has to.
  void Promise.all([adminListening,publicListening])
    .then(()=>buildReceiptIndex(path.join(defaultPath(home,'.local/share/dot-bridge'),'receipts')))
    .catch(error=>log({kind:'receipt_index_failed',error:String(error?.message).slice(0,200)}));
// Cleanup removes worktrees and dependency caches; it starts only after both servers listen, and
// cleanupExpired is async and single-flight, so neither startup nor the hourly tick blocks requests.
if(workspace) {
  const cleanup=()=>{if(!sealing())void trackRestartEffect(()=>workspace.cleanupExpired({log})).then(s=>{if(s.artifacts_removed||s.workspaces_removed||s.prepared_tombstones_removed||s.mirrors_removed||s.mirrors_packed||s.errors)log({kind:'workspace_cleanup',...s});},error=>log({kind:'artifact_cleanup_error',request_id:error.request_id,reason:error.message}));};
  Promise.all([adminListening,publicListening]).then(()=>{setTimeout(cleanup,1000).unref();setInterval(cleanup,3600000).unref();});
}
setInterval(()=>{if(!sealing()&&t3PostHandler.hasHeld())void trackRestartEffect(()=>t3PostHandler.flushDue()).catch(()=>{});},60000).unref();
const watchQueuedPrReviews=createQueuedPrReviewWatch(store,{
  now:()=>store.nowMs(),canCheck:()=>!sealing()&&!store.paused(),onWithdraw:notifyStalePrCancellation
});
setInterval(()=>void watchQueuedPrReviews().catch(error=>log({kind:'queued_pr_review_watch_failed',reason:error.message})),
  QUEUED_PR_REVIEW_INTERVAL_MS).unref();
setInterval(maintain,500).unref(); maintain();
// Periodic recovery also covers a crash after report commit but before nudge.
setInterval(()=>desktopResultNotice.poll(),15_000).unref();
if(workspace) setInterval(()=>{
  if(quiescing()||updateWindowOpen()) return;
  try { workspace.resumeInterruptedChecks(requestId=>{ cleanupFinishedWorkspace(requestId);deliverSettledResult(requestId); }); }
  catch(error) { log({kind:'interrupted_check_resume_error',reason:String(error?.message).slice(0,200)}); }
},1000).unref();
setInterval(runDrain,500).unref(); runDrain();
// The bridge's own finish and cancel paths are many; one cheap indexed check twice a second catches every ending, and a restart.
setInterval(()=>void releaseFollowups(),500).unref();
// Recheck both destinations without changing their admission or send fences.
const releaseHeldWakes=createHeldWakeRelease({store,destinations,
  canCheck:()=>!t3DeliveryDryRun()&&!quiescing()&&!updateWindowOpen()&&!store.paused(),
  trackRestartEffect,runDrain,log});
setInterval(releaseHeldWakes,Number(readEnv('DALAN_T3_HELD_RECHECK_MS'))||15000).unref();
setInterval(()=>{ if(!sealing()) void trackRestartEffect(async()=>{ await threadMessages.tick(); await agentCalls.tick(); await unreadReturn.tick(); try { await workOwner.learnParents(); } catch(error) { log({kind:'thread_parents_error',reason:String(error?.message??error).slice(0,200)}); } }); },Number(readFixtureEnv('DALAN_TEST_THREAD_MESSAGE_LOOK_MS'))||15000).unref();
const reconcile=()=>{if(!sealing())void trackRestartEffect(reconcileTick).catch(e=>log({kind:'reconciliation_error',reason:e.message}));};
reconcile();
setInterval(reconcile,60000).unref();
setInterval(()=>{
  if(sealing()||updateWindowOpen()) {workerStarvation.reset();return;}
  recordStarvation(()=>workerStarvation.sample());
},starvationSampleMs).unref();
const retain=()=>{if(sealing())return;try{store.db.prepare('DELETE FROM worker_starvation_intervals WHERE end_ms<?').run(store.nowMs()-90*86400000);const r=retainLifecycle(store);if(r.rolled_up)log({kind:'lifecycle_rollup',...r});}catch(error){log({kind:'lifecycle_rollup_error',reason:error.message});}};
retain(); setInterval(retain,3600000).unref();
const sweepW2Notices=()=>{if(sealing())return;try{const n=store.sweepW2ExpiryNotices();if(n)log({kind:'w2_expiry_notices',count:n});}catch(error){log({kind:'w2_expiry_notices_error',reason:error.message});}};
sweepW2Notices(); setInterval(sweepW2Notices,3600000).unref();
// A crash between a delete's commit and its unlinks leaves tombstoned files; retry at start and hourly, inside the artifact directory only.
const retryDeletedFiles=()=>{if(sealing())return;try{const r=store.retryDeletedFileUnlinks(path.join(workspaceRoot(home),'artifacts'));if(r.removed||r.refused.length||r.failed.length)log({kind:'deleted_file_retry',removed:r.removed,refused:r.refused.length,failed:r.failed.length});}catch(error){log({kind:'deleted_file_retry_error',reason:error.message});}};
retryDeletedFiles(); setInterval(retryDeletedFiles,3600000).unref();
const deliverAgentMessages=()=>{if(!sealing())void trackRestartEffect(()=>ownerNotices.flushNotes()).catch(error=>log({kind:'agent_message_delivery_error',reason:String(error?.message).slice(0,200)}));};
deliverAgentMessages(); setInterval(deliverAgentMessages,60000).unref();
setInterval(()=>{if(!sealing())void trackRestartEffect(()=>checkAlerts(store,log,ownerNotices,{recoveryPoint:recoveryPoint.status(),publicAddress:publicAddress(),home})).catch(e=>log({kind:'alert_error',error_class:'attention_unconfirmed'}));},60000).unref();
setInterval(()=>{
  if(sealing())return;
  try {
    const due=phaseTrace.dueOfferStalls((worker,subject,ids)=>{
      const queued=store.db.prepare(`SELECT 1 FROM assignments WHERE status='queued'
        AND request_id IN (${ids.map(()=>'?').join(',')}) LIMIT 1`).get(...ids);
      if(!queued) return false;
      if(store.paused()||quiescing()||store.holdingBreak(worker)||store.capacityHoldUntil(worker)) return null;
      const {ready,next}=batchRoom({subject,worker},maxBatchPull);
      return ready.slice(0,next).some(item=>ids.includes(item.request_id))?true:null;
    });
    for(const stall of due) phaseTrace.offerAlertResult(stall,false,{diagnosticOnly:true});
  } catch(error) { log({kind:'claim_offer_alert_error',error_class:'attention_unconfirmed'}); }
},60000).unref();
}
const serveApprovals=()=>as.app.serve({log,
  workers:{file:workersFile,profile:workers,db:store.db,addWorker,
    readEntry:(file,name)=>JSON.parse(fs.readFileSync(file,'utf8')).workers[name],
    loadEntry:(file,name)=>loadWorkers(file,{builtin:true,auditGrants:true}).workers.get(name),
    activeConnection:name=>as.store.activeConnection(name),
    startRelationship:startWorkerRelationshipAfterApproval,registerTools:name=>registerWorkerTools([name]),takeBackTools:takeBackGivenTools}});
const startWhenWindowCloses=()=>{ if(updateWindowOpen()) setTimeout(startWhenWindowCloses,250).unref(); else { settleClosedWindow(); startBackground(); if(appLine) void publicListening.then(serveApprovals); } };
startWhenWindowCloses();
void recoveryPoint.attempt();

}

let directEntry=false;
if(process.argv[1]) {
  try { directEntry=import.meta.url===pathToFileURL(fs.realpathSync(process.argv[1])).href; } catch {}
}
// An error that carries a fix is the operator's to correct: print it as one plain message, not a stack trace.
if(directEntry) await main().catch(error=>{
  if(!Array.isArray(error?.fix)) throw error;
  console.error(`dalan: ${error.message}`); for(const line of error.fix) console.error(`dalan: fix: ${line}`);
  process.exitCode=1;
});
