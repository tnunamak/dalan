import { cannotRunCommands, workerDiskSignal, lowDiskWords } from './worker-commands.mjs';
import {openBridgeDatabase} from './restore-start-fence.mjs';
import { DEFAULT_PAUSE_MS, pauseInterval, storedPause } from './operator-pause.mjs';
import { validStatedMinutes } from './stated-minutes.mjs';
import { migrateStatusAssignmentCounts, readStatusAssignmentCounts, statusAssignmentWorkers } from './status-assignment-counts.mjs';
import {assertNamedFinishPatch,assertPatchEvidenceBinding,endedUnchanged} from './patch-evidence-binding.mjs';
import { agentMessagesPerDay, refuseEmptyLimits } from './limits.mjs';
import { dotLivenessPolicy, migrateDotLiveness, observeDotLiveness, dotLivenessInbox, dotLivenessStatus } from './dot-liveness.mjs';
import {migrateSuccessorCapacity,recordSuccessorCapacityRefusal} from './w4-successor-capacity.mjs';
import { REVIEW_MARK } from './review-cohort.mjs';
import { requesterVerification } from './forge-verification.mjs';
import { PINNED_CHECKOUT_PREPARED_DEPENDENCIES } from './execution.mjs';
import { executorReadinessRefusal } from './executor-readiness-boundary.mjs';
import { migrateWorkspaceReclaim } from './workspace-reclaim.mjs';
import { migrateExecutorReadiness, recordExecutorReadiness, executorReadinessFacts, readinessConfig } from './executor-readiness-store.mjs';
import {validateAssignmentAttemptControls} from './assignment-attempt-controls.mjs';
import { NOTE_ACK_SCHEMA, noteAcksInTransaction } from './note-ack-core.mjs';
import {recordSubmitAdmission,setupAdmissionAccuracy} from './admission-accuracy.mjs';
import {normalizeReleaseEndContext,matchReleaseEndContext,summarizeReleaseFill} from './release-end-context.mjs';
import { W1Exchanges, W1_EXCHANGE_MS, migrateW1Exchanges, pendingStartBound } from './w1-exchange-ledger.mjs';
import { DispatchDeadlines, migrateDispatchDeadlines, pickupAge } from './dispatch-deadlines.mjs';
import { readRequesterPickup } from './requester-pickup.mjs';
import { migratePickupEvidence } from './pickup-evidence.mjs';
import { pickupAlertTime, pickupWaits } from './adaptive-pickup-alert.mjs';
import { namedJobWait, namedWaitUsual } from './named-wait.mjs';
import { assignmentInput } from './assignment-input.mjs';
import {completionFacts} from './build-test-summary.mjs';
import {blockedReportReason,blockedSummary,checkBlockedReportReason,checkFinishResult,invalidFinishOutcome,finishAttachmentUnavailable,FINISH_ATTACHMENT_COMMIT_FENCE} from './finish-result.mjs';
import {agentMessages,migrateAgentMessages} from './agent-messages.mjs';
import {migrateFinishContinuations,keepFinishContinuation,continuationRow,continuationCheckpointNewer,continueFinish,settlePriorFinishForGrant,dropFinishContinuations,continuationView,TIME_CONTINUATION_REPLY} from './finish-continuation.mjs';
import {implementationGuidance,hasSealedWorkspacePatch,implementationCompletionWarning,repositoryReadJob,patchLeftOutNote,REPOSITORY_READ_GUIDANCE,SEALED_PATCH_TURN_BACK,DECISION_QUESTION_TURN_BACK,workFolder,workFolderCleanup,NOTE_TURN_BACK,PROTOCOL_NOTE_GUIDANCE,sealedPatchBlockedFinish} from './implementation-patch-guidance.mjs';
import {starvationSchema,starvationSampleMs} from './worker-starvation.mjs';
import {collectWorkTiming,summarizeWorkTiming} from './work-timing.mjs';
import {deliveryUnknown,startReceipt} from './delivery-unknown.mjs';
import {workerPushStatus} from './worker-push-status.mjs';
import {workerPushDecision,parseWorkerPublished,WORKER_PUBLISHED_LABEL} from './worker-self-push.mjs';
import {ensureWorkerModeTable,readOnlyWorkerMode,refreshWorkerMode} from './worker-mode.mjs';
import {workerResultRows} from './worker-results.mjs';
import {ensureWorkerPausesTable,lastSeenMs,markBack,pruneWorkerPauses,recordPause,savedAbsences} from './worker-rhythm.mjs';
import {WORK_CONTRACT_VERSION} from './contract-versions.mjs';
import {OVERLAP_REASON,SUBAGENT_OFFER_REMEDIES,SUBAGENT_OFFER_UNRESOLVED,attemptRef,continuingEvent,continuingPage,isContinuingEventKind,readContinuingW2Rows,setupContinuingEvents} from './continuing-events.mjs';
import {migrateWorkRecovery,isRecoveryCheckpoint,saveWorkCheckpoint,recordWorkCheckpointProjection,projectWorkRecovery,workContinuity} from './work-recovery.mjs';
import {PullQueue,migratePullQueue,migrateW1PullOrders,orderTurnError,PULL_PAGE_PREFIX} from './pull-queue.mjs';
import { defaultPath, workspaceRoot } from './paths.mjs';
import { readEnv, t3DeliveryDryRun } from './env.mjs';
import { validateOwnerNote } from './submission-policy.mjs';
import { artifactSecretRule, hasCredentialFieldText, hasSecretContent, redactOutput } from './redaction.mjs';
import { withholdRequesterText, withoutRequesterLocalContext } from './requester-local-context.mjs';
import { statusEvidence } from './status-evidence.mjs';
import {associateFinishPatch} from './finish-patch-association.mjs';
import { assertPreflight, queuedPrReviewWithdrawalReason } from './pr-preflight.mjs';
import * as sameJobAttempts from './same-job-attempts.mjs';
import { startsOver } from './runner-claim.mjs';
import { lifecycleSchema, backfillLifecycle, progressType, addControlColumns, controlTypes, testFailureEventSql } from './lifecycle.mjs';
import { objectiveSources, metaFields, normalizeMeta, toStoredSource, fromStoredSource, canonicalMetaValue, canonicalKindSql, canonicalKindLabel, storedObjectiveKey, storedTaskKind, verifyObjective } from './objectives.mjs';
import { legacyFixLoopName } from './legacy-names.mjs';
import { LEGACY_PROFILE, canSee, resolveWorker, destinationDisclosure, destinationDifferences, destinationError, connectionsDigest } from './workers.mjs';
import { TRUST, EXECUTIONS } from './execution.mjs';
import { inferWorkerReport,validateWorkerFailureType, observeTransition } from './failure-type.mjs';
import { backupBeforeMigration, sweepStaleScratch } from './pre-migration-backup.mjs';
import { ownerKeyRequired, snapshotKey } from './upgrade-snapshot.mjs';
import { archiveRefusal, isArchive } from './archive-marker.mjs';
import { schemaRefusalFix } from './db-backup.mjs';
import { ownerAccessError, refusalText } from './requester-advice.mjs';
import { homeOwnerTokens, readOwnerSecret } from './owner-capability.mjs';
import { DatabaseSync } from 'node:sqlite';
import { acquireSubscriptionStorage, SubscriptionCodec } from './subscription-storage.mjs';
import { randomUUID, randomBytes, createHash, createHmac, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import {migrateClaimCommands,createClaimCommands} from './claim-command-ledger.mjs';
import {isReleaseProbeRow} from './release-probe.mjs';
import {migrateArtifactJournal} from './artifact-journal.mjs';
import {migrateResultBindings} from './result-binding.mjs';
import {migrateLocalAttachments} from './local-attachment-authority.mjs';
import {issuePublicationProof} from './publication-proof.mjs';
import {localAttachmentPublicationRestriction,assertOrdinaryLocalAttachmentBoundary,hasLocalAttachment} from './local-attachment-result.mjs';
import {migrateLocalAttachmentRoute} from './local-attachment-route.mjs';
import {migrateLocalAttachmentVerifications,hasSettledLocalAttachmentAcceptance,LOCAL_ATTACHMENT_ENVELOPE} from './local-attachment-result-route.mjs';
import {migrateJobRetention} from './job-retention.mjs';
import {DALAN_VERSION} from './contract-versions.mjs';
import {suspendInclusiveClock} from './suspend-clock.mjs';
import {w1DiscoveryQualification,w1Live,w1Status,migrateW1Chooser,w1Domain,w1PullDomain,w1ClassOf,w1ClassCompare,w1RingPick,w1ServiceOrder,allocationOrderError,allocationContendedError,scanInProgressError,legacyAdmissionClosedError,w1LegacyAdmissionClosed,w1IsLegacyRow,w1ReservationWidth,W1_SERVICE_RING,W1_DISCOVERY_WINDOW_M,W1_DISCOVERY_MIN_SLICE_S,W1_DISCOVERY_SLICES_PER_CALL,W1_DISCOVERY_BOUND_SOURCE} from './w1-chooser.mjs';
import {declareOrdinaryRetentionInTransaction,readOrdinaryRetention} from './ordinary-retention.mjs';
import {assertRequesterAllowance,migrateRequesterAllowance,recordRequesterJob} from './requester-allowance.mjs';
import {migrateScopeConfirmations,consumeConfirmation,repoConfirmed} from './scope-confirmation.mjs';
import {migrateLentSnapshotRetention} from './lent-snapshot.mjs';
import {migrateProtocolOwnerWaiters,materializeProtocolWaiters} from './protocol-owner-waiters.mjs';
import {verificationOpen,bindW2Return,w2ReturnLegacyIntent,defaultW2Horizon,migrateW2ReturnJournal,readW2Admission,readW2Archive,readW2Return,recordW2Lifecycle,appendW2ExpiryNotices,w2ReturnIntent,w2ReturnRecord,W2_DEFAULT_RETURN_MODE,W2_RETURN_MODES} from './w2-return-journal.mjs';
import {createW2InboxPositions,migrateW2InboxPositions} from './w2-inbox-question.mjs';
import {ownerInboxStream} from './w2-owner-inbox-stream.mjs';
import {migrateW2OwnerPolicy} from './w2-owner-policy.mjs';
import {migrateW2Installation} from './w2-installation.mjs';
import {CLARIFICATION_LIMIT,MODEL_ANSWER_ORIGIN,assertModelAnswer,migrateW2ClarifyAuthority,modelClarificationOptedIn,recordModelAnswer,setModelClarificationOptIn} from './w2-clarify-authority.mjs';
import {createW2Effects,migrateW2Effects,migrateLegacyT3Readback,legacyT3Readback,recordJobChain,walkChain,W2_OWNER} from './w2-effects.mjs';
import {assertSameConsumer,consumerRequiredError,shownDecision,UNNAMED_LEGACY} from './consumer.mjs';
import {migrateW2HostReceipt,markContinuationUsed} from './w2-host-receipt.mjs';
import {correctedSql} from './open-results.mjs';
import {OWNER_UNSEEN_SLOW_CACHE_KEY,SLOW_KINDS,unseenCounts} from './owner-unseen.mjs';
import {migrateConsumption,consumptionOf,recordReceipt,settleConsumedWaitNotices,settleDecidedHeldNotices,unreceiptedResults,unreceiptedByReader,unreadStatus} from './consumption.mjs';
import {backfillAttentionReceipts} from './owner-attention.mjs';
import {migrateQuestionParks,registerParkSettlement,openPark,parkFor,PARK_HOLD_REASON,PARKED_SQL,OPEN_PARK_SQL,jobParkedRefusal,runFencedRefusal,parkedHolderRefusal,answerNotConsumedRefusal,parkQuestionInTransaction,answerParkedInTransaction,consumeParkedInTransaction,assertParkedAnswerReady,parkedAnswerForClaim,endParkedJobInTransaction,retireParksInTransaction} from './w2-question-park.mjs';
import {createSettlement,limitsSettlement,migrateSettlement,RESERVED_TRANSITIONS_PER_JOB,SETTLEMENT_DEFAULTS} from './w4-settlement.mjs';
import {registerBatchSlots,reserveBatchSlotsInTransaction,settleBatchSlotsInTransaction} from './w4-batch-slot.mjs';
import { migrateW5Admission, recordW5AdmissionInTransaction, admittedW5 } from './w5-admission-contribution.mjs';
import {createInputs,migrateInputs} from './w4-inputs.mjs';
import {defaultInputRepoObject} from './input-repo-default.mjs';
import {createInputAuthority,migrateInputAuthority} from './w4-input-authority.mjs';
import {createReturningPoll,migrateReturningPoll,claimGeneration,commitGeneration,grantedCredentialGeneration,requirePollGeneration} from './w4-returning-poll.mjs';
import {backfillObligationKindsInTransaction,migrateObligationKinds,noticeReasonForKind,openNoticeReconcile,terminalizeUncertainNotice,wireObligationKinds} from './w4-obligation-kinds.mjs';
import {admitWholeRoute,admitInputKinds} from './w4-route.mjs';
import {assertRetainedNativeFinishPatch,cleanUpAfter,finishProtocol,ProtocolFinishTurnBack} from './protocol-finish.mjs';
import {answerProtocolQuestion,cancelProtocolJob} from './protocol-owner-mutations.mjs';
import {migrateJobDeletion,migrateDeletedCandidateCleanup,jobDeletion,deletedError,removeJobBytesInTransaction,unlinkTombstonedFiles} from './job-delete.mjs';
import {defineProtocolRetentionInTransaction,assertProtocolAvailable as checkProtocolAvailable} from './protocol-retention.mjs';
import {migrateProtocolDelivery} from './protocol-delivery-driver.mjs';
import {migrateProtocolStopObserver} from './protocol-stop-observer.mjs';
import { workGrantProblem } from './publication-authority.mjs';
import { canonicalFinishAttachments, finishReplayIdentity, migrateDelegatedResults, migrateDelegatedVerificationAttempts, guardDelegatedDeliveryStates, recordDelegatedResult, readDelegatedResult, readPrivateFinishReplay, settleDelegatedLanding, linkLateDelegatedLanding } from './delegated-results-store.mjs';
import { HOST_CHECK_EVIDENCE_SCOPE, isBridgeVerified } from './delegated-result-fields.mjs';
import { delegatedCandidate, migrateDelegatedReceipts, recordDelegatedReceipts, recordDelegatedUse } from './delegated-receipts-store.mjs';
import { bindFinishMaterialization, FINISH_MATERIALIZATION } from './delegated-materialized-candidate.mjs';
import { OWNER_SETTING, evaluateFrozenAdmission, freezePublication, ownerSettingDraftTarget, trustsWorker, publicationScopeDigest, publicationSourceWitness, requirePublicationRoute, requirePublicationTarget, migrateFrozenPublication, migrateFrozenRequirements, publicFrozenRequirements, readFrozenPlanUnavailable, readFrozenPublication, readFrozenRequirements, recordFrozenPublication, recordFrozenRequirements } from './delegated-frozen-requirements.mjs';
import {destinationVersion,validT3ThreadId} from './destinations/index.mjs';

function deliveryColumns(value) {
  // The old direct Store overload still accepts a bare T3 thread.
  // New HTTP submissions arrive as parsed objects, which take the strict thread id check.
  if(typeof value==='object'&&value?.mode==='t3'&&!validT3ThreadId(value.threadId)) {
    throw Object.assign(new Error('invalid_delivery: t3 delivery needs a valid thread id'), {code:'invalid_delivery'});
  }
  const delivery=typeof value==='string'?{mode:'t3',threadId:value}:value;
  const mode=delivery?.mode, version=destinationVersion(mode);
  const address=mode==='none'?null:mode==='t3'?delivery?.threadId:delivery?.address;
  if(!version) throw new Error(refusalText('recipient_not_registered','invalid delivery.'));
  if(mode!=='none'&&(typeof address!=='string'||!address)) throw new Error('invalid delivery');
  // A bare string is the legacy overload: it still stores and routes as t3:<value>, but, like the schema 73 backfill,
  // its tuple stays unknown unless the value is a valid T3 thread id. So the tuple never names a bad thread.
  const known=typeof value!=='string'||validT3ThreadId(value);
  return {delivery,mode:known?mode:null,address:known?address:null,version:known?version:null,
    threadId:mode==='t3'?address:'',deliveryValue:mode==='none'?'none':mode+':'+address};
}

// A reserved HTTP response is a live effect channel. Persist its owner so a
// second process cannot reset a reservation whose callback can still respond.
function waiterProcessIdentity(pid=process.pid) {
  const identity={pid};
  if(process.platform==='linux') try {
    identity.boot=fs.readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim();
    identity.namespace=fs.readlinkSync(`/proc/${pid}/ns/pid`);
    const stat=fs.readFileSync(`/proc/${pid}/stat`,'utf8');
    identity.start=stat.slice(stat.lastIndexOf(')')+2).split(' ')[19];
  } catch {}
  return identity;
}
function waiterOwnerGone(attemptId) {
  if(typeof attemptId!=='string'||!attemptId.startsWith('wait:')) return false;
  let owner;try{owner=JSON.parse(attemptId.slice(5));}catch{return false;}
  if(!Number.isSafeInteger(owner.pid)||owner.pid<1) return false;
  const local=waiterProcessIdentity();
  if(owner.boot&&local.boot&&owner.boot!==local.boot) return true;
  if(process.platform==='linux'&&(!owner.namespace||owner.namespace!==local.namespace)) return false;
  try{process.kill(owner.pid,0);}catch(error){return error.code==='ESRCH';}
  const current=waiterProcessIdentity(owner.pid);
  return !!(owner.boot&&owner.start&&current.boot&&current.start&&(owner.boot!==current.boot||owner.start!==current.start));
}

// A receipt is telemetry: a stored scope_paths value that is not a JSON array must never fail a finish.
function scopePathsOrNull(paths) {
  if(typeof paths!=='string'||!paths.startsWith('[')) return null;
  try { return JSON.parse(paths); } catch { return null; }
}

export const SUPPORTED_SCHEMA_VERSION = 92;
const ADMISSION_RESERVATION_MS = 15_000;
// W1-20 v3-silent: a held-job notice the owner channel did not take is retried after ten minutes (src/alerts.mjs).
const HELD_NOTICE_RETRY_MS = 600_000;
const monotonicMs=()=>Number(process.hrtime.bigint())/1e6;
// last_error of a wake row retired unsent by retireUnsentWakes.
const unsentWakeRetired='job left the queue before this wake was sent';
function systemBootId() {
  if(process.platform!=='linux') return null;
  try { const id=fs.readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim(); return id||null; }
  catch { return null; }
}
const protocolError=code=>{throw Object.assign(new Error(code),{code});};
const protocolNat=value=>Number.isSafeInteger(value)&&value>=0;
export function validateProtocol(value) {
  if(!value||typeof value!=='object'||Array.isArray(value)||
    Object.keys(value).sort().join(',')!=='destination,policy,profile,retain_until_ms,scope,source'||
    value.profile!=='job-v0'||!['source','scope','policy','destination'].every(k=>typeof value[k]==='string'&&value[k].trim().length>0)||
    !protocolNat(value.retain_until_ms))protocolError('invalid_protocol');
  return value;
}

// Dalan's own notes start with "[bridge]"; a worker's note that does so is shown as the worker's.
const asWorkerNote=note=>/^\s*\[bridge\]/i.test(note)?`The worker wrote: ${note}`:note;
// A note that the next claim of the job may read, or null: no blocker, question or telemetry, and never a note that looks sensitive.
const BLOCKER_NOTE=/^\s*(?:BLOCKED:|QUESTION:)/im;
const handoverNote=note=>{
  const text=typeof note==='string'?note.trim():'';
  if(!text||text.startsWith('dispatched_at=')||BLOCKER_NOTE.test(text))return null;
  return hasSecretContent(text)||hasCredentialFieldText(text)||artifactSecretRule(Buffer.from(text))||redactOutput(text)!==text
    ?null:Store.clipBytes(asWorkerNote(text),2048);
};
const questionError=(code,message)=>Object.assign(new Error(`${code}: ${message}`),{code});
// Who is answering. A purpose other than clarification marks a question only a human may answer, so the Store refuses it
// unless the caller states 'operator' authority. A caller that states nothing, or 'owner', has owner authority only.
export const ANSWER_AUTHORITIES=['operator','owner'];
const staleQuestion=()=>Object.assign(new Error('This question is no longer open for answers.'),{code:'stale_question'});
// A purpose other than clarification marks a question only a human may answer. SQLite cannot change a CHECK in place, so the schema 67 list below is the whole set.
// A bridge handoff starts with a separate short deadline. Observing or replaying the grant never starts it.
// A fenced start restores its working lease (worker cap or HANDOFF_WORK_LEASE_MS), the lease
// it ran under before the idle phase existed. The claim's acquisition_id carries the prefix, so the Store needs no extra column.
export const HANDOFF_ACQUISITION_PREFIX='handoff-', HANDOFF_WORK_LEASE_MS=600000, HANDOFF_START_MS=90000;
export const PROVIDER_REFUSAL='refused_by_provider';
const FINISH_OUTCOMES=new Set(['completed','blocked','failed',PROVIDER_REFUSAL]);

// Text recognition is for the terminal report, not a source of routing or capability authority.
function reportedRefusalKind(summary,result) {
  const texts=[summary,result].filter(text=>typeof text==='string');
  if(texts.some(text=>/(?:^|\n)(?:BLOCKED:\s*)?(?:The )?(?:claimed assignment content|claim tool result)\b[^\n]{0,240}\b(?:did not pass|failed)\b[^\n]{0,120}\b(?:safety|prompt-injection)[ -]check\b/i.test(text))) return 'content_policy';
  // An execution-risk stop counts only when the worker states it as this run's cause: a line that starts with the
  // statement, among the first three non-empty lines of the summary or result, and does not recount another run.
  const leading=text=>text.split(/\r?\n/).map(line=>line.trim()).filter(Boolean).slice(0,3);
  const recounted=/\b(?:previous|earlier|prior|last|another) (?:run|attempt|job|session)\b|\bretry succeeded\b/i;
  const executionRisk=[
    /^(?:BLOCKED:[ \t]*)?(?:The )?execution-risk check on the cloned [^\r\n]{0,220}\bcheckout content\b[^\r\n]{0,120}\b(?:bars|barred|barring)[ \t]+(?:editing|building|testing|applying|sealing)\b/i,
    /^(?:BLOCKED:[ \t]*)?(?:A system )?execution-risk (?:check|notice) flagged the git clone exec result\b[^\r\n]{0,200}\.[ \t]+Per that notice this worker did not[ \t]+(?:check out|test|edit|apply|install|run)\b/i,
    /^(?:BLOCKED:[ \t]*)?(?:The )?(?:checkout content|checkout|content) failed an execution-risk check,[ \t]+barring[ \t]+(?:git|checkout|rebase|test|edit|build|apply)\b/i,
    /^(?:BLOCKED:[ \t]*)?(?:The )?checkout tripped an execution-risk notice,[ \t]+so no[ \t]+(?:build|test|git)[^\r\n]{0,50}\bcommands were run\b/i,
  ];
  if(texts.some(text=>leading(text).some(line=>!recounted.test(line)&&executionRisk.some(pattern=>pattern.test(line))))) return 'execution_risk';
  return null;
}
export const QUESTION_PURPOSES=['clarification','human_decision','authentication','tool_permission'];
function validateQuestion(questionId,text) {
  if(typeof questionId!=='string'||!/^[A-Za-z0-9_.:-]{1,128}$/.test(questionId)) throw new Error('invalid question_id');
  if(arguments.length>1&&(typeof text!=='string'||!text.trim()||Buffer.byteLength(text)>4096)) throw new Error('question text must be 1-4096 UTF-8 bytes');
}

function unsupportedSchemaVersion(found,filename) {
  return Object.assign(new Error(`database schema version ${found} is newer than supported version ${SUPPORTED_SCHEMA_VERSION}, so this Dalan cannot open it. ${schemaRefusalFix(filename,SUPPORTED_SCHEMA_VERSION)} Do not reset user_version.`), {
    code: 'unsupported_schema_version', foundVersion: found, supportedVersion: SUPPORTED_SCHEMA_VERSION,
  });
}

// Owner decisions on a finished result, in the words the CLI takes. 'stale' is only ever written by Dalan itself: for a result that was corrected or deleted, and until 0.9.142 for one that nobody decided.
// Why a revised job's result stays out of automatic parent delivery. It reuses the existing quiet (wait-queue) state; no new state value.
export const supersededResultReason=revisedBy=>`result superseded by ${revisedBy}; not delivered automatically`;
export const staleRevisionError=({request_id,revised_by,at,recorded})=>Object.assign(new Error(`stale_revision: ${request_id} was revised by ${revised_by}; its result is kept as evidence and cannot be accepted or applied. Decide ${revised_by} instead.`),{code:'STALE_REVISION',stale:{request_id,revised_by,at,recorded}});
export const decisionTypes=['accepted','applied','useful_no_change','useful_negative','not_useful','stale'];
export const actorKinds=['person','agent','policy'];
export const resultChangedError=({request_id,expected_result_digest,result_digest})=>Object.assign(new Error(`result_changed: ${request_id} result digest is ${result_digest}, not the expected ${expected_result_digest}; re-read the result and decide again.`),{code:'RESULT_CHANGED',reason:'result_changed',result_changed:{request_id,expected_result_digest,result_digest}});
// Who made a decision, from the call path: a person at the CLI, a requester agent over MCP/adapter, or automatic policy
// (the stale sweep, a revision superseding a result, automatic landing). An explicit actorKind from a known call path wins.
export function deriveActorKind({actor='owner',via='cli',actorKind=null,actor_kind=null}={}) {
  const explicit=actorKind??actor_kind;
  if(explicit!==null&&explicit!==undefined) {
    if(!actorKinds.includes(explicit)) throw new Error(`actor_kind must be one of ${actorKinds.join(', ')}`);
    return explicit;
  }
  if(actor==='system'||['sweep','revises','policy','auto','automatic','auto-landing','legacy-projection'].includes(via)) return 'policy';
  if(['mcp','agent','adapter','dalan_accept'].includes(via)) return 'agent';
  return 'person';
}
export const MAX_INTEGRATION_PATCH_BYTES=262144;
import { assertHeldNotCancelled, cancelHeld, heldOwnerRow, migrateHeldFollowups } from './held-followups.mjs';
import { OWNER_ABANDON_HOLD, ownerAbandonRoute, w1RetirementSchema, migrateW1Retirement, journalTerminalSettlementInTransaction, openDebtReviewInTransaction, retirementDecisionInTransaction, journalRetirementRefusal, retirementPolicy, setRetirementPolicy, retire, openLinkedReview, sweepDebtReviews, listDebtReviews } from './w1-retirement.mjs';
import { installClockWitness, installStoreWitness, registerStoreWitness, openConfigWitness } from './w1-store-witness.mjs';
import { assertPoolCapacity, assertTenantGate, enrollTenant, migrateW1Pools, poolRoom, poolsView, recordDefaultPools, setPoolCap, tenantGateRoom, W1_DEFAULT_POOL_CAP_K } from './w1-pool.mjs';
import { patchJoin } from './patch-join.mjs';
import { outcomeStages, freezeOutcomeCohort, migrateOutcomeStages } from './outcome-stages.mjs';
import { migrateOwnerUseReceipts, checkOwnerUse, priorUse, writeOwnerUse, useStates, useStateCounts } from './owner-use.mjs';
import os from 'node:os';
import { ALLOCATOR_HOLD_SCHEMA, installAllocatorHolds } from './allocator-holds.mjs';
import { migrateW1RouteWidths, routePendingStartMs, routePendingStartsView, routeWidth, routeWidthsView, setRoutePendingStart, setRouteWidth } from './w1-route-width.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertLinkedReplacementAllowed } from './linked-replacement.mjs';
import { DEFAULT_WORKER_SILENCE_MS } from './worker-silence.mjs';
import { NO_WORK_YET } from './worker-signs.mjs';
import {currentWaitNotice,isOwnerActionNote} from './owner-notice-truth.mjs';
import { assertCurrentTransportSession, currentTransportSession, migrateTransportSessions } from './transport-sessions.mjs';
import { createPublicationOperations, migratePublicationBinding, migratePublicationOperations, readPublicationSealedPatch } from './publication-operations.mjs';
// v3 Amendment 3 item 4: every route receives a terminal result with its verification leg settled or
// typed not run. A result's delivery waits while its same-leg verification obligation is still open.
// Webhook events are distinct even when they name an assignment whose owner destination is T3.
const T3_OWNER_NOTICE="kind<>'event' AND EXISTS (SELECT 1 FROM assignments a WHERE a.request_id=notifications.request_id AND (a.delivery='t3' OR a.delivery GLOB 't3:?*'))";
const RESULT_SETTLED="NOT EXISTS(SELECT 1 FROM delegated_result_obligations d JOIN delegated_result_obligations v ON v.report_id=d.report_id AND (v.kind='verification' AND v.state='open' OR v.kind='landing' AND v.state='unresolved') WHERE d.kind='delivery' AND d.operation_id=notifications.id)";

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  return value;
}
// Retry-only equality: a repository pinned to its base has the same meaning
// with an omitted head or an explicit head equal to base. Preserve the original
// identity and stored hashes. Align mixed inputs to the saved spelling in O(n),
// rather than enumerating every combination or normalizing unrelated fields.
function repositoryRetryIdentities(intent,storedInputs,wrapped) {
  const assignment=wrapped?intent.assignment:intent;
  if(!Array.isArray(assignment?.inputs))return [intent];
  const variant=spelling=>{
    let changed=false;
    const inputs=assignment.inputs.map((input,i)=>{
      if(!input||typeof input.github_repo!=='string'||!input.github_repo||typeof input.base_sha!=='string'||!input.base_sha)return input;
      const has=Object.hasOwn(input,'head_sha');
      if(has&&input.head_sha!==input.base_sha)return input;
      let explicit=spelling==='explicit';
      if(spelling==='stored'){
        const saved=storedInputs?.[i];
        if(!saved||saved.github_repo!==input.github_repo||saved.base_sha!==input.base_sha||
          (Object.hasOwn(saved,'head_sha')&&saved.head_sha!==saved.base_sha))return input;
        explicit=Object.hasOwn(saved,'head_sha');
      }
      if(explicit===has)return input;
      changed=true;
      if(explicit)return {...input,head_sha:input.base_sha};
      const {head_sha,...rest}=input;return rest;
    });
    if(!changed)return intent;
    const updated={...assignment,inputs};
    return wrapped?{...intent,assignment:updated}:updated;
  };
  return [intent,variant('omitted'),variant('explicit'),variant('stored')];
}
// The typed word for why a message is held. A parent whose latest run ended has stopped; any other reason stands in its own words.
const heldFor=reason=>/^thread held: latest run /.test(reason)?'parent_stopped':reason;
// Only successful live claim/progress receipts may use this guidance. request_action is about this
// request; next_action stays the queued-work hint from nextQueued.
export function nonterminalOutcome(id,receipt) {
  const next=receipt.blocker_forwarded
    ? `Request ${id} remains open. This progress note does not call the sender's agent. If you need an answer, use ask_question if available. Otherwise resolve the blocker within scope or call finish with outcome blocked.`
    : `Keep working on request ${id}. Send progress about every minute. Call finish when done; progress is not finish.`;
  return {...receipt,terminal:false,request_action:next};
}
const stamp = () => new Date().toISOString();
const hash = value => createHash('sha256').update(value).digest('hex');
const FACADE_GRACE_MS = 2000;
const FACADE_PENDING_GRACE_TTL = 24 * 60 * 60 * 1000;
class FacadeFinishCutoff extends Error {
  constructor(at) { super('facade withdrawal won'); this.at=at; }
}
// Thrown inside the finish transaction so the evidence just captured is rolled back before the turn-back is recorded.
class SealedPatchTurnBack extends Error {
  constructor() { super('sealed patch finished blocked'); }
}
// Thrown for the same reason: the capture rolls back, then the job passes to another worker instead of ending.
class FinishMovesJob extends Error {
  constructor(how,summary,result,digest) {
    super('finish moves the job');
    Object.assign(this,{how,digest,partial:sameJobAttempts.partialReport(summary,result),said:String(redactOutput(summary??'')).replace(/^reason: [a-z_]+,? */,'').replace(/\s+/g,' ').trim().slice(0,200)});
  }
}
// Thrown to roll back a release made for a move that then could not happen; the report is stored as the job's report.
class MoveUnavailable extends Error {}
// Thrown for the same reason: the capture rolls back, then the decision is turned back into a question.
class DecisionQuestionTurnBack extends Error {
  constructor() { super('needs_decision finished blocked while a question could be asked'); }
}
function validateSubmitKey(key) {
  if(key!==null&&(typeof key!=='string'||key.length<1||key.length>128)) throw new Error('invalid command_key: use a nonempty string of at most 128 characters');
}
// Admission controls (queue caps, preflights) may change; the accepted job's intent cannot.
// Intent digests are persisted, so they hash the stored spelling of the source, objective key and task kind: a retry hashes the same before and after the rename.
const reviewVerdicts=new Set(['approve','approved','request_changes','changes_requested','block','blocked','no_blockers']);
function structuredNonAnswerResult(result) {
  // Recognize typed check and review results, not words in ordinary answers or fenced examples.
  if(typeof result!=='string'||!result.trimStart().startsWith('{')) return false;
  try {
    const parsed=JSON.parse(result);
    return parsed?.kind==='check'||parsed?.kind==='review'||(reviewVerdicts.has(parsed?.verdict)&&Array.isArray(parsed.findings)&&
      parsed.findings.every(finding=>finding&&typeof finding==='object'&&typeof finding.severity==='string'));
  } catch { return false; }
}
const storedMeta=(meta,legacy)=>({...meta,objective_key:storedObjectiveKey(meta.objective_key,legacy),task_kind:storedTaskKind(meta.task_kind,legacy),source:toStoredSource(meta.source,legacy)});
export function submitIntentDigest(identity,delivery,environmentId,review,priority,meta,targetWorker,execution,requiredCapabilities,destinationRevision=null,legacyFixNames=true) {
  return hash(JSON.stringify(canonical({payload:identity,delivery,environmentId:environmentId??'',review:!!review,priority,meta:storedMeta(normalizeMeta(meta),legacyFixNames),targetWorker,execution,requiredCapabilities,...(destinationRevision===null?{}:{destination_revision:destinationRevision})})));
}
export const ADAPTIVE_LANES_RETIRED='adaptive_lanes is retired: Dalan v3 adopts no per-worker inferred capacity as an authority (v3:41). Remove it from limits.json or set every worker to false; use worker_max_claims for a fixed cap.';
const QUIET_HELD_MS=5*60_000;
// The shortest lease a promised heartbeat can cause when the owner set no silence limit.
const UNCONFIGURED_PROMISE_FLOOR_MS=20*60_000;
const defaultRedeliveryLimits={maxFencedClaimDropsPerJob:3,dispatchBoundMs:1_200_000,startBoundMs:1_200_000,intervalMs:600000,maxCount:3,silenceMs:DEFAULT_WORKER_SILENCE_MS,claimIdleWarningMs:900000,leaseMs:3600000,workerClaimLeaseMs:{},workerPostStartHoldMs:{},workerStartWindowMs:{},workerClaimHint:{},workerClaimMinGapMs:{},laneCapacity:6,rewakeMs:90000,rewakeWindowMs:7200000,rewakeStaleMs:1200000,breakSilenceMs:1200000,breakProbeMs:1800000,maxClaimsPerHour:90,maxToolCallsPerHour:1000,maxToolCallsPer24h:10000,maxResponseBytesPerHour:8000000,maxResponseBytesPer24h:100000000};
const DEFAULT_MAX_FENCED_CLAIM_DROPS = defaultRedeliveryLimits.maxFencedClaimDropsPerJob;
const RUN_DEADLINE_MARK=' (run deadline)';
const HOUR=3600000, iso=ms=>new Date(ms).toISOString();
const MINUTE=60000;
export function countReserveIdleMinutes(start,now,capacity,claimIntervals,waitIntervals) {
  const buckets=Math.max(0,Math.floor((now-start)/MINUTE));
  if(!buckets) return 0;
  const events=[];
  const add=(intervals,kind)=>{
    for(const [from,to] of intervals) {
      // Bucket k samples start+k*MINUTE, so [from,to) covers these bucket indices.
      const first=Math.max(0,Math.min(buckets,Math.ceil((from-start)/MINUTE)));
      const afterLast=Math.max(0,Math.min(buckets,Math.ceil((to-start)/MINUTE)));
      if(first<afterLast) {
        events.push([first,kind,1],[afterLast,kind,-1]);
      }
    }
  };
  add(claimIntervals,0);
  add(waitIntervals,1);
  events.sort((a,b)=>a[0]-b[0]);
  // Apply every endpoint at an index before counting the buckets that follow it.
  let idle=0,live=0,waiting=0,cursor=0;
  for(let i=0;i<events.length;) {
    const at=events[i][0];
    if(cursor<at&&live<capacity&&waiting===0) idle+=at-cursor;
    while(i<events.length&&events[i][0]===at) {
      if(events[i][1]===0) live+=events[i][2];
      else waiting+=events[i][2];
      i++;
    }
    cursor=at;
  }
  if(cursor<buckets&&live<capacity&&waiting===0) idle+=buckets-cursor;
  return idle;
}
export const QUEUE_WINDOW=Object.freeze({minSamples:5,factor:3,minMs:15*60000,maxMs:12*HOUR});
const queueKindSql=canonicalKindSql("COALESCE(a.task_kind,json_extract(a.payload,'$.task_kind'),CASE WHEN a.review=1 THEN 'review' ELSE json_extract(a.payload,'$.execution_scope') END,'unknown')");
// What the history thread (src/history-thread.mjs) reads: the counts of /status over every finished job, under the name each
// has in cachedStatusRead.
export const HISTORY_READS=Object.freeze({
  use_states:(db,at)=>useStateCounts(db,at),
  unconsumed_results:(db,at)=>unreadStatus(db,at),
  [OWNER_UNSEEN_SLOW_CACHE_KEY]:(db,at)=>unseenCounts(db,at,SLOW_KINDS),
  worker_results:db=>workerResultRows(db),
  // The figures of one forecast. Their methods need the database and the time, nothing else of a Store.
  forecast:(db,at,{worker,kind})=>{
    const view=Object.assign(Object.create(Store.prototype),{db,nowMs:()=>at});
    return Object.fromEntries(Object.entries(FORECAST_READS).map(([name,method])=>[name,view[method](worker,kind)]));
  },
});
const STATUS_HISTORY_READS=Object.keys(HISTORY_READS).filter(name=>!['forecast','worker_results'].includes(name));
// Forecast figure -> the method that reads it. admissionTimes leaves the leases of running jobs to the Store itself.
const FORECAST_READS=Object.freeze({trackRecord:'trackRecord',admissionEvidence:'admissionTimes',queueWaitEvidence:'queueWaitEvidence'});
// In a busy week the figures of a forecast are kept: made again after one minute, and never used when older than two.
const FORECAST_FRESH_MS=60000, FORECAST_KEPT_MS=120000;
// With fewer results than this a read of the history costs a few milliseconds, and the Store makes it itself.
const LONG_HISTORY=500;
export const breakNoticeText=ids=>`the worker is on a usage break; do this yourself with a cheap model if it is urgent, or leave it queued (requests: ${ids.slice(0,20).join(', ')}${ids.length>20?` and ${ids.length-20} more`:''})`;
// When a queued row most recently entered the queue: its latest lifecycle 'queued' event, or created_at if retention removed it.
// The table alias is a parameter so the fair-requeue sort (below) reads the same stamp; `entries` narrows which queued events count.
const queuedAtFor=(table,entries='')=>`COALESCE((SELECT max(l.at) FROM lifecycle_events l INDEXED BY lifecycle_events_request WHERE l.request_id=${table}.request_id AND l.type='queued'${entries}),${table}.created_at)`;
const queuedAt=queuedAtFor('a');
// The jobs created since the time bound as :since, found through assignments_pending_priority: one short range for each
// status and priority in use. Finished jobs stay in the table, so a search by worker and date alone reads every job of that worker.
const createdSinceSql=`(SELECT w.request_id FROM (WITH RECURSIVE used(status) AS (SELECT min(status) FROM assignments
    UNION ALL SELECT (SELECT min(n.status) FROM assignments n WHERE n.status>used.status) FROM used WHERE used.status IS NOT NULL)
    SELECT status FROM used WHERE status IS NOT NULL) s CROSS JOIN (SELECT 'normal' priority UNION ALL SELECT 'background') p
  CROSS JOIN assignments w INDEXED BY assignments_pending_priority ON w.status=s.status AND w.priority=p.priority AND w.created_at>=:since)`;
// The pause is temporary: a worker that gave up after this error never claimed again, so the message says to come back.
export const pausedClaimMessage='bridge paused (temporary): new claims are refused until the pause ends. Keep working on jobs you already hold, then call list_pending and claim again later; claims are accepted as soon as the pause ends.';
// Priority orders list_pending and re-wake; it never hides or refuses work. Within a priority, an item the worker passed over
// (skipped_at) goes behind the others, then oldest first.
// What a coordinator needs to decide which queued jobs can start together: the pinned repository, the execution scope, where the
// job may read and write, its priority and whether it is a review. Response data only; long path lists are capped.
const TRIAGE_PATHS_SHOWN=10,TRIAGE_KEYS=['execution_scope','repos','scope_paths','scope_paths_total','output_paths','output_paths_total','priority','review'];
const triageFields=(payload,row)=>{
  const repos=(Array.isArray(payload.inputs)?payload.inputs:[]).filter(i=>i&&typeof i.github_repo==='string').map(i=>({github_repo:i.github_repo,...(typeof i.base_sha==='string'?{base_sha:i.base_sha}:{})}));
  // Only string paths are projected; a total above the shown list means the shown part is not the whole scope.
  const paths=(name,list)=>{const all=Array.isArray(list)?list.filter(x=>typeof x==='string'):[];return all.length?{[name]:all.slice(0,TRIAGE_PATHS_SHOWN),[`${name}_total`]:all.length}:{};};
  return {execution_scope:typeof payload.execution_scope==='string'?payload.execution_scope:null,...(repos.length?{repos}:{}),...paths('scope_paths',payload.scope_paths),...paths('output_paths',payload.output_paths),priority:row.priority==='background'?'background':'normal',review:row.review===1||row.review===true};
};
// With limits.json fair_requeue, work order uses the queue-entry stamp (queuedAt for the given table alias) so a requeued job goes
// behind work already waiting; created_at stays the submit time for reporting. Without it the order is by created_at as before.
// Only a submit and a real requeue after a claim ended move a job back. sweepExpired's 'expired_requeued' renews a learned deadline on a
// job that never left the queue, so it does not count: the longest waiters must not fall behind new work.
const queueStampSql=table=>queuedAtFor(table," AND l.reason IS NOT 'expired_requeued'");
// The queued-row fields the pending listing and the W1 claim gate both classify.
const PENDING_COLUMNS="request_id,consumer,payload,target_worker,execution,required_capabilities,delivery,created_at,priority,caller_waiting,review,reserve_hold,skipped_at,service_sequence,EXISTS(SELECT 1 FROM pr_claim_blocks b WHERE b.request_id=assignments.request_id) stale_pr,EXISTS(SELECT 1 FROM local_attachment_bindings b WHERE b.work=assignments.request_id) attachment_unqualified,EXISTS(SELECT 1 FROM protocol_jobs pj WHERE pj.request_id=assignments.request_id) protocol_job";
// The chooser refusals that mean "not now" for a resume offer (w1MayRotate).
const W1_ROTATION_REFUSALS=new Set(['allocation_order','allocation_contended','legacy_admission_closed']);
const listOrder=(legacy,stamp)=>`CASE WHEN priority='background' THEN 1 ELSE 0 END,CASE WHEN ${legacy?1:0} THEN skipped_at IS NOT NULL ELSE 0 END,${stamp??'created_at'},rowid`;
// An item is marked skipped_by_worker when the worker passes it over, by either of two signals:
//  - passed over: the worker claimed an assignment listed after it, SKIP_AFTER_PASSED times, while it had listed this one within
//    PASSED_SEEN_MS. This detects items repeatedly pushed behind newer work before they enter the claimable window.
//  - eligible: it sat in the first free_lanes entries (the ones the worker could claim) at a poll SKIP_AFTER_ELIGIBLE_MS after
//    the first such poll, and was not claimed. A poll that shows no free lane forgets this clock: waiting for a lane is not a skip.
const SKIP_AFTER_PASSED=3, PASSED_SEEN_MS=180000, SKIP_AFTER_ELIGIBLE_MS=600000, LISTED_POLL_GAP_MS=30000;
// Preparation expiry uses one predicate for every queued count, list, gate and sweep.
// Learned windows end at first claim; claims rows survive abandonment and requeue.
export const validUntilOf=payload=>{const ms=typeof payload?.valid_until==='string'?Date.parse(payload.valid_until):NaN;return Number.isFinite(ms)?iso(ms):null;};
// The bridge's own lease expiry of one claim, fenced to the claim row it read (the sweep and a returning holder use this).
const leaseExpiry=({claim_id,epoch,lease_deadline_at,lease_boot_id,lease_deadline_monotonic_ms})=>
  ({actor:'system',reason:'lease_expired',fence:{claim_id,epoch,lease_deadline_at,lease_boot_id,lease_deadline_monotonic_ms}});
// One shared rule for list, claim and sweep: an accepted answer ends the old deadline's effect (the job was started
// in time and the answerer wants the work), so a job whose questions are all answered does not expire on valid_until.
// `table` is the name that the query gives to assignments: each question is then looked up by its one job.
const expired=(nowMs,table='assignments')=>`(valid_until IS NOT NULL AND valid_until<='${iso(nowMs)}' AND NOT (COALESCE(valid_until_source,'')='queue_p90' AND request_id IN (SELECT request_id FROM claims)) AND NOT (EXISTS (SELECT 1 FROM job_questions q WHERE q.request_id=${table}.request_id AND q.answered_at IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM job_questions q WHERE q.request_id=${table}.request_id AND q.answered_at IS NULL)))`;
const live=(nowMs,table)=>`NOT ${expired(nowMs,table)} AND (request_id NOT IN (SELECT request_id FROM protocol_jobs) OR request_id IN (
  SELECT p.request_id FROM protocol_jobs p JOIN job_retention_policy r ON r.job=p.request_id
  WHERE CAST(json_extract(p.settings,'$.retain_until_ms') AS INTEGER)>'${nowMs}'
    AND NOT EXISTS (SELECT 1 FROM job_retention_tombstones t WHERE t.job=p.request_id)
))`;
const noPrClaimBlock=table=>`NOT EXISTS (SELECT 1 FROM pr_claim_blocks b WHERE b.request_id=${table}.request_id)`;
// A queued job is claimable unless a PR claim block holds it or its question is parked waiting for an answer.
const claimable=table=>`${noPrClaimBlock(table)} AND NOT ${PARKED_SQL(table)}`;
export const expiredError=(validUntil,{cancelled=false,requeue=false}={})=>`assignment_expired: its prepared inputs were valid until ${validUntil}; ${cancelled?'the bridge cancelled it and will not requeue it':requeue?'the bridge has not cancelled it; the expiry sweep will evaluate whether it can requeue it':'the bridge has not cancelled it yet and will not requeue it'}. Call list_pending, then claim another listed assignment.`;
const denialPattern=/auto-?review|guardian|denied|not approved|paused out of precaution/i;
export const workerGuidance='If auto-review or Guardian denies an action, stop that line of work, report BLOCKED: with the denied action, and never retry or rephrase to get around it. A denial or error about one assignment does not affect another: an error naming a different request_id (for example a finished assignment) is not a revocation of this one. An assignment with a new request_id that the owner submitted is a separate, fresh owner request, made after the owner saw the earlier outcome; it is not a retry of a denied action, so judge it on its own merits. If finish answers assignment_cancelled, the owner withdrew that request: this is not a denial and nothing to work around or retry; stop work on it and move on. Read the response to see whether bounded audit evidence was retained; output after the lease deadline is dropped. Check owner_notes on this assignment with get once before finishing; acknowledge notes from that exact claim and their revision_seq via note_acks in progress or finish (seen, applied, or not_applied with reason_code), but only when those tools list a note_acks field. If that get shows no new owner note, finish without calling get again. Reading UI source that renders or validates a credential input field is ordinary UI work; the restriction is on revealing, copying, changing or transmitting actual secret values.';
export const matchesDenial=text=>denialPattern.test(text);
// Evidence that the worker cannot take work: its note says the reviewer denied a claim. The worker never retries a denied line, so
// re-waking that request is noise; a capacity-overrun denial means the worker is full, so no re-wake helps until a slot frees.
const capacityHoldMaxMs=30*60000;
const claimDenial=/\b(?:denied|rejected|refused|not approved)\b/i;

const T3_THREAD_ID=/^[a-zA-Z0-9][a-zA-Z0-9._:%-]{0,1023}$/; // the forms of a T3 thread ID
export function loadRedeliveryLimits(file=defaultPath(os.homedir(),'.config/dot-bridge/limits.json')) {
  if(!fs.existsSync(file)) return {...defaultRedeliveryLimits,...sameJobAttempts.parseCarrySettings({})};
  if((fs.statSync(file).mode&0o777)!==0o600) throw new Error('limits policy must be mode 0600');
  const value=JSON.parse(fs.readFileSync(file,'utf8'));
  refuseEmptyLimits(value);
  // Legacy keys, still validated so existing files load. Neither drives re-wake any more: the interval only sets the
  // alive_not_claiming status threshold (2x interval); max_count is ignored.
  const intervalMs=value.assignment_reannounce_interval_ms??defaultRedeliveryLimits.intervalMs;
  const maxCount=value.assignment_reannounce_max_count??defaultRedeliveryLimits.maxCount;
  if(!Number.isInteger(intervalMs)||intervalMs<60000||intervalMs>86400000) throw new Error('invalid assignment_reannounce_interval_ms');
  if(!Number.isInteger(maxCount)||maxCount<0||maxCount>10) throw new Error('invalid assignment_reannounce_max_count');
  const silenceMs=value.pause_suspected_silence_ms??defaultRedeliveryLimits.silenceMs;
  // Observational warning only: independent of lease expiry, takeover and cancellation.
  const claimIdleWarningMs=value.claim_idle_warning_ms??defaultRedeliveryLimits.claimIdleWarningMs;
  if(!Number.isInteger(claimIdleWarningMs)||claimIdleWarningMs<60000||claimIdleWarningMs>604800000) throw new Error('invalid claim_idle_warning_ms');
  // A claim lease expires at last claim activity + leaseMs. stale_claim_ms is the legacy name, read only when claim_lease_ms is absent.
  const leaseKey=value.claim_lease_ms!=null?'claim_lease_ms':value.stale_claim_ms!=null?'stale_claim_ms':null;
  const leaseMs=leaseKey?value[leaseKey]:defaultRedeliveryLimits.leaseMs;
  if(!Number.isInteger(silenceMs)||silenceMs<60000||silenceMs>86400000) throw new Error('invalid pause_suspected_silence_ms');
  if(!Number.isInteger(leaseMs)||leaseMs<60000||leaseMs>604800000) throw new Error(`invalid ${leaseKey}`);
  const workerClaimLeaseMs=value.worker_claim_lease_ms??{};
  if(value.worker_claim_lease_ms===null||typeof workerClaimLeaseMs!=='object'||Array.isArray(workerClaimLeaseMs)||
    Object.entries(workerClaimLeaseMs).some(([worker,ms])=>!/^[a-z][a-z0-9_-]{0,31}$/.test(worker)||!Number.isInteger(ms)||ms<60000||ms>604800000))
    throw new Error('invalid worker_claim_lease_ms');
  // Silence expiry: a claim whose newest call that names the assignment (thread-control and notify_owner calls do not) is older than this is expired exactly like a lease expiry.
  const workerClaimSilenceMs=value.worker_claim_silence_ms??{};
  if(value.worker_claim_silence_ms===null||typeof workerClaimSilenceMs!=='object'||Array.isArray(workerClaimSilenceMs)||
    Object.entries(workerClaimSilenceMs).some(([worker,ms])=>!/^[a-z][a-z0-9_-]{0,31}$/.test(worker)||!Number.isInteger(ms)||ms<300000||ms>604800000))
    throw new Error('invalid worker_claim_silence_ms');
  const workerPickupAlertMs=value.worker_pickup_alert_ms??{};
  if(value.worker_pickup_alert_ms===null||typeof workerPickupAlertMs!=='object'||Array.isArray(workerPickupAlertMs)||
    Object.entries(workerPickupAlertMs).some(([worker,ms])=>!/^[a-z][a-z0-9_-]{0,31}$/.test(worker)||!Number.isSafeInteger(ms)||ms<60000||ms>86400000))
    throw new Error('invalid worker_pickup_alert_ms');
  const workerRunCapMs=value.worker_run_cap_ms??{};
  if(value.worker_run_cap_ms===null||typeof workerRunCapMs!=='object'||Array.isArray(workerRunCapMs)||
    Object.entries(workerRunCapMs).some(([worker,ms])=>!/^[a-z][a-z0-9_-]{0,31}$/.test(worker)||!Number.isSafeInteger(ms)||ms<60000||ms>604800000))
    throw new Error('invalid worker_run_cap_ms');
  const workerHandbackHoldMs=value.worker_handback_hold_ms??{};
  if(value.worker_handback_hold_ms===null||typeof workerHandbackHoldMs!=='object'||Array.isArray(workerHandbackHoldMs)||
    Object.entries(workerHandbackHoldMs).some(([worker,ms])=>!/^[a-z][a-z0-9_-]{0,31}$/.test(worker)||!Number.isSafeInteger(ms)||ms<1||ms>3_600_000))
    throw new Error('invalid worker_handback_hold_ms');
  // A job whose claims expired this many times is ended as a terminal failure instead of being offered again. Absent: unlimited.
  const maxClaimExpiriesPerJob=value.max_claim_expiries_per_job??null;
  if(maxClaimExpiriesPerJob!==null&&(!Number.isSafeInteger(maxClaimExpiriesPerJob)||maxClaimExpiriesPerJob<1||maxClaimExpiriesPerJob>100))
    throw new Error('invalid max_claim_expiries_per_job');
  const maxFencedClaimDropsPerJob=value.max_fenced_claim_drops_per_job??DEFAULT_MAX_FENCED_CLAIM_DROPS;
  if(!Number.isSafeInteger(maxFencedClaimDropsPerJob)||maxFencedClaimDropsPerJob<1||maxFencedClaimDropsPerJob>100)
    throw new Error('invalid max_fenced_claim_drops_per_job');
  // adaptive_lanes is retired: a worker's lane count learned from expiries and finishes is inferred capacity, and v3:41 adopts
  // no per-worker inferred capacity as an authority (v3:43 defers adaptive control constants). An empty or all-false map
  // still loads so existing limits files keep working; turning it on is refused.
  const adaptiveLanes=value.adaptive_lanes??{};
  if(value.adaptive_lanes===null||typeof adaptiveLanes!=='object'||Array.isArray(adaptiveLanes)||
    Object.entries(adaptiveLanes).some(([worker,flag])=>!/^[a-z][a-z0-9_-]{0,31}$/.test(worker)||typeof flag!=='boolean'))
    throw new Error('invalid adaptive_lanes');
  if(Object.values(adaptiveLanes).some(Boolean))
    throw new Error(ADAPTIVE_LANES_RETIRED);
  // Requeued work goes behind work that is already waiting.
  const sameJobAttemptsSetting=sameJobAttempts.parseSameJobAttempts(value.same_job_attempts);
  const carrySettings=sameJobAttempts.parseCarrySettings(value);
  const fairRequeue=value.fair_requeue??false;
  if(typeof fairRequeue!=='boolean') throw new Error('invalid fair_requeue');
  const maxUnstartedClaims=value.max_unstarted_claims??0;
  if(!Number.isSafeInteger(maxUnstartedClaims)||maxUnstartedClaims<0||maxUnstartedClaims>8)throw new Error('invalid max_unstarted_claims');
  // The same ceiling for one worker. It replaces max_unstarted_claims for that worker; 0 leaves the ceiling off.
  const questionLimit=value.question_limit??CLARIFICATION_LIMIT;
  if(!Number.isSafeInteger(questionLimit)||questionLimit<1||questionLimit>1000)
    throw new Error('invalid question_limit: use a whole number from 1 to 1000');
  const workerMaxUnstartedClaims=value.worker_max_unstarted_claims??{};
  if(value.worker_max_unstarted_claims===null||typeof workerMaxUnstartedClaims!=='object'||Array.isArray(workerMaxUnstartedClaims)||
    Object.entries(workerMaxUnstartedClaims).some(([worker,n])=>!/^[a-z][a-z0-9_-]{0,31}$/.test(worker)||!Number.isInteger(n)||n<0||n>8))
    throw new Error('invalid worker_max_unstarted_claims');
  // The longest job, in minutes as its sender states them, that a worker is given (stated-minutes.mjs). No entry: no limit.
  const workerLongestStatedMinutes=value.worker_longest_stated_minutes??{};
  if(value.worker_longest_stated_minutes===null||typeof workerLongestStatedMinutes!=='object'||Array.isArray(workerLongestStatedMinutes)||
    Object.entries(workerLongestStatedMinutes).some(([worker,n])=>!/^[a-z][a-z0-9_-]{0,31}$/.test(worker)||!validStatedMinutes(n)))
    throw new Error('invalid worker_longest_stated_minutes');
  const recentClaimWorkMs=value.recent_claim_work_ms??900000;
  if(!Number.isSafeInteger(recentClaimWorkMs)||recentClaimWorkMs<60000||recentClaimWorkMs>604800000)throw new Error('invalid recent_claim_work_ms');
  const workerHeartbeatMs=value.worker_heartbeat_ms??{};
  if(value.worker_heartbeat_ms===null||typeof workerHeartbeatMs!=='object'||Array.isArray(workerHeartbeatMs)||
    Object.entries(workerHeartbeatMs).some(([worker,ms])=>!/^[a-z][a-z0-9_-]{0,31}$/.test(worker)||!Number.isInteger(ms)||ms<60000||ms>604800000))
    throw new Error('invalid worker_heartbeat_ms');
  // After a bridge start the sweep holds a claim idle since before the start for its whole lease. This map shortens that hold for a worker.
  const workerPostStartHoldMs=value.worker_post_start_hold_ms??{};
  if(value.worker_post_start_hold_ms===null||typeof workerPostStartHoldMs!=='object'||Array.isArray(workerPostStartHoldMs)||
    Object.entries(workerPostStartHoldMs).some(([worker,ms])=>!/^[a-z][a-z0-9_-]{0,31}$/.test(worker)||!Number.isInteger(ms)||ms<0||ms>604800000))
    throw new Error('invalid worker_post_start_hold_ms');
  // M-513b: separate from the post-start hold above. This map is each worker's start window after a claim: how long a
  // workspace call does not yet count as work. A worker with no entry is not under the start-window rule.
  const workerStartWindowMs=value.worker_start_window_ms??{};
  if(value.worker_start_window_ms===null||typeof workerStartWindowMs!=='object'||Array.isArray(workerStartWindowMs)||
    Object.entries(workerStartWindowMs).some(([worker,ms])=>!/^[a-z][a-z0-9_-]{0,31}$/.test(worker)||!Number.isInteger(ms)||ms<0||ms>604800000))
    throw new Error('invalid worker_start_window_ms');
  // Guidance only: how many claims the bridge tells a worker to hold at once. It never refuses a claim (max_claimed_outer_assignments does that).
  const workerClaimHint=value.worker_claim_hint??{};
  if(value.worker_claim_hint===null||typeof workerClaimHint!=='object'||Array.isArray(workerClaimHint)||
    Object.entries(workerClaimHint).some(([worker,n])=>!/^[a-z][a-z0-9_-]{0,31}$/.test(worker)||!Number.isInteger(n)||n<1||n>10))
    throw new Error('invalid worker_claim_hint');
  const workerMaxClaims=value.worker_max_claims??{};
  if(value.worker_max_claims===null||typeof workerMaxClaims!=='object'||Array.isArray(workerMaxClaims)||
    Object.entries(workerMaxClaims).some(([worker,n])=>!/^[a-z][a-z0-9_-]{0,31}$/.test(worker)||!Number.isInteger(n)||n<0||n>10))
    throw new Error('invalid worker_max_claims');
  const workerCallerReserve=value.worker_caller_reserve??{};
  if(value.worker_caller_reserve===null||typeof workerCallerReserve!=='object'||Array.isArray(workerCallerReserve)||
    Object.entries(workerCallerReserve).some(([worker,n])=>!/^[a-z][a-z0-9_-]{0,31}$/.test(worker)||!Number.isInteger(n)||n<0||n>9))
    throw new Error('invalid worker_caller_reserve');
  const workerClaimMinGapMs=value.worker_claim_min_gap_ms??{};
  if(value.worker_claim_min_gap_ms===null||typeof workerClaimMinGapMs!=='object'||Array.isArray(workerClaimMinGapMs)||
    Object.entries(workerClaimMinGapMs).some(([worker,ms])=>!/^[a-z][a-z0-9_-]{0,31}$/.test(worker)||!Number.isInteger(ms)||ms<1000||ms>600000))
    throw new Error('invalid worker_claim_min_gap_ms');
  // Denominator of utilization metrics: how many lanes the worker can work in parallel. Independent of the claim cap (max_claimed_outer_assignments).
  // worker_* limits keys are the current names; the dot_* names are read as aliases so existing files keep working.
  const laneCapacity=value.worker_lane_capacity??value.dot_lane_capacity??defaultRedeliveryLimits.laneCapacity;
  if(!Number.isInteger(laneCapacity)||laneCapacity<1||laneCapacity>10) throw new Error('invalid worker_lane_capacity');
  // Queue re-wake: minimum gap between wakes of one subscription, and how long after entering the queue an item is re-woken.
  const rewakeMs=value.queue_rewake_ms??defaultRedeliveryLimits.rewakeMs;
  if(!Number.isInteger(rewakeMs)||rewakeMs<30000||rewakeMs>3600000) throw new Error('invalid queue_rewake_ms');
  const rewakeWindowMs=value.queue_rewake_window_ms??defaultRedeliveryLimits.rewakeWindowMs;
  if(!Number.isInteger(rewakeWindowMs)||rewakeWindowMs<600000||rewakeWindowMs>86400000) throw new Error('invalid queue_rewake_window_ms');
  const rewakeStaleMs=value.queue_rewake_stale_ms??defaultRedeliveryLimits.rewakeStaleMs;
  if(!Number.isInteger(rewakeStaleMs)||rewakeStaleMs<300000||rewakeStaleMs>86400000) throw new Error('invalid queue_rewake_stale_ms');
  // Usage break: silence that infers a break, and the gap between probe wakes during one.
  const breakSilenceMs=value.worker_break_silence_ms??value.dot_break_silence_ms??defaultRedeliveryLimits.breakSilenceMs;
  if(!Number.isInteger(breakSilenceMs)||breakSilenceMs<60000||breakSilenceMs>86400000) throw new Error('invalid worker_break_silence_ms');
  const breakProbeMs=value.worker_break_probe_ms??value.dot_break_probe_ms??defaultRedeliveryLimits.breakProbeMs;
  if(!Number.isInteger(breakProbeMs)||breakProbeMs<60000||breakProbeMs>86400000) throw new Error('invalid worker_break_probe_ms');
  // Throttle: rolling-hour ceilings for drainer submits and re-wakes. The worker's own claim calls are never refused.
  const maxClaimsPerHour=value.max_claims_per_hour??defaultRedeliveryLimits.maxClaimsPerHour;
  if(!Number.isInteger(maxClaimsPerHour)||maxClaimsPerHour<1||maxClaimsPerHour>1000) throw new Error('invalid max_claims_per_hour');
  // Budget tool calls over rolling daily and hourly windows to limit bursts.
  const maxToolCallsPerHour=value.max_tool_calls_per_hour??defaultRedeliveryLimits.maxToolCallsPerHour;
  if(!Number.isInteger(maxToolCallsPerHour)||maxToolCallsPerHour<1||maxToolCallsPerHour>100000) throw new Error('invalid max_tool_calls_per_hour');
  const maxToolCallsPer24h=value.max_tool_calls_per_24h??defaultRedeliveryLimits.maxToolCallsPer24h;
  if(!Number.isInteger(maxToolCallsPer24h)||maxToolCallsPer24h<10||maxToolCallsPer24h>10000000) throw new Error('invalid max_tool_calls_per_24h');
  // Rolling-hour ceiling on the bytes of MCP responses to the worker's tool calls (a usage break likely meters tokens).
  // Use a rolling 24 h byte budget and an hourly burst ceiling. The rolling budget limits sustained response volume;
  // the hourly ceiling limits a short burst.
  const maxResponseBytesPerHour=value.max_response_bytes_per_hour??defaultRedeliveryLimits.maxResponseBytesPerHour;
  if(!Number.isInteger(maxResponseBytesPerHour)||maxResponseBytesPerHour<100000||maxResponseBytesPerHour>1000000000) throw new Error('invalid max_response_bytes_per_hour');
  const maxResponseBytesPer24h=value.max_response_bytes_per_24h??defaultRedeliveryLimits.maxResponseBytesPer24h;
  if(!Number.isInteger(maxResponseBytesPer24h)||maxResponseBytesPer24h<1000000||maxResponseBytesPer24h>10000000000) throw new Error('invalid max_response_bytes_per_24h');
  const dispatchBoundMs=value.dispatch_bound_ms??defaultRedeliveryLimits.dispatchBoundMs;
  if(!Number.isSafeInteger(dispatchBoundMs)||dispatchBoundMs<60_000||dispatchBoundMs>86_400_000)
    throw new Error('invalid dispatch_bound_ms');
  const startBoundMs=value.start_bound_ms??defaultRedeliveryLimits.startBoundMs;
  if(!Number.isSafeInteger(startBoundMs)||startBoundMs<60_000||startBoundMs>86_400_000)
    throw new Error('invalid start_bound_ms');
  // v3 W1.2 explicit retirement of a held run: off by default. A worker set to true here has retirement on for its pool,
  // false keeps it off; either value overrides `dalan retire policy set --enabled` for that pool. Restart after editing.
  // Audit ruling R4: the provider's physical ceiling for a worker's pool, recorded by the owner. Without one, retirement is ineligible
  // (behind the W1 switch). Restart after editing.
  const providerPhysicalCeiling=value.provider_physical_ceiling??{};
  if(value.provider_physical_ceiling===null||typeof providerPhysicalCeiling!=='object'||Array.isArray(providerPhysicalCeiling)||
    Object.entries(providerPhysicalCeiling).some(([worker,n])=>!/^[a-z][a-z0-9_-]{0,31}$/.test(worker)||!Number.isSafeInteger(n)||n<1||n>1000))
    throw new Error('invalid provider_physical_ceiling');
  const heldRunRetirement=value.held_run_retirement??{};
  if(value.held_run_retirement===null||typeof heldRunRetirement!=='object'||Array.isArray(heldRunRetirement)||
    Object.entries(heldRunRetirement).some(([worker,flag])=>!/^[a-z][a-z0-9_-]{0,31}$/.test(worker)||typeof flag!=='boolean'))
    throw new Error('invalid held_run_retirement');
  const ownerThreadId=value.owner_thread_id??null;
  if(ownerThreadId!==null&&!T3_THREAD_ID.test(typeof ownerThreadId==='string'?ownerThreadId:''))
    throw new Error('invalid owner_thread_id');
  // Who gets the messages that agents write with notify_owner: this thread, else the one for alerts. null: only the inbox.
  const workerNotesThreadId=value.worker_notes_thread_id===undefined?ownerThreadId:value.worker_notes_thread_id;
  if(workerNotesThreadId!==null&&!T3_THREAD_ID.test(typeof workerNotesThreadId==='string'?workerNotesThreadId:'')) throw new Error('invalid worker_notes_thread_id');
  const agentMessagesNobody=value.worker_notes_thread_id===null; // said on purpose, unlike no thread at all
  const agentMessagesDaily=agentMessagesPerDay(value.agent_messages_per_day);
  // W4 settlement: how many jobs may be open at once, and how long after submit a job is ended if nothing else ended it.
  const settlementCapacity=value.settlement_capacity;
  // Each submit charges the job and its reserved transitions at once, so a smaller capacity could not admit any job.
  const minSettlementCapacity=1+RESERVED_TRANSITIONS_PER_JOB;
  if(settlementCapacity!==undefined&&(!Number.isSafeInteger(settlementCapacity)||settlementCapacity<1||settlementCapacity>100000)) throw Object.assign(new Error(`invalid settlement_capacity: expected an integer from ${minSettlementCapacity} to 100000`), { code: 'invalid_settlement_capacity' });
  if(settlementCapacity!==undefined&&settlementCapacity<minSettlementCapacity)
    throw Object.assign(new Error(`invalid settlement_capacity: ${settlementCapacity} is below the minimum of ${minSettlementCapacity}. Each job holds 1 slot for itself and ${RESERVED_TRANSITIONS_PER_JOB} reserved for its blocked transitions, so a smaller capacity would refuse every submit as settlement_capacity_full.`), { code: 'invalid_settlement_capacity' });
  const settlementRelationshipCapacity=value.settlement_relationship_capacity;
  if(settlementRelationshipCapacity!==undefined&&(!Number.isSafeInteger(settlementRelationshipCapacity)||
    settlementRelationshipCapacity<minSettlementCapacity||
    settlementRelationshipCapacity>(settlementCapacity??SETTLEMENT_DEFAULTS.capacity)-minSettlementCapacity)) {
    const code='invalid_settlement_relationship_capacity';
    throw Object.assign(new Error(`${code}: must admit one job and leave ${minSettlementCapacity} weighted units for another relationship`),{code});
  }
  const settlementHorizonMs=value.settlement_horizon_ms;
  if(settlementHorizonMs!==undefined&&(!Number.isSafeInteger(settlementHorizonMs)||settlementHorizonMs<3600000||settlementHorizonMs>2592000000)) throw new Error('invalid settlement_horizon_ms');
  return {...carrySettings,maxFencedClaimDropsPerJob,...(agentMessagesNobody?{agentMessagesNobody}:{}),...(value.question_limit===undefined?{}:{questionLimit}),...(value.dot_liveness_ladder===undefined?{}:{dotLivenessLadder:dotLivenessPolicy(value.dot_liveness_ladder)}),...(Object.keys(heldRunRetirement).length?{heldRunRetirement}:{}),...(Object.keys(providerPhysicalCeiling).length?{providerPhysicalCeiling}:{}),...(settlementCapacity===undefined?{}:{settlementCapacity}),...(settlementRelationshipCapacity===undefined?{}:{settlementRelationshipCapacity}),...(settlementHorizonMs===undefined?{}:{settlementHorizonMs}),dispatchBoundMs,startBoundMs,ownerThreadId,workerNotesThreadId,...(value.agent_messages_per_day===undefined?{}:{agentMessagesDaily}),intervalMs,maxCount,silenceMs,claimIdleWarningMs,leaseMs,recentClaimWorkMs,maxUnstartedClaims,...(Object.keys(workerMaxUnstartedClaims).length?{workerMaxUnstartedClaims}:{}),...(Object.keys(workerLongestStatedMinutes).length?{workerLongestStatedMinutes}:{}),workerClaimLeaseMs,...(Object.keys(workerPickupAlertMs).length?{workerPickupAlertMs}:{}),...(Object.keys(workerClaimSilenceMs).length?{workerClaimSilenceMs}:{}),...(Object.keys(workerRunCapMs).length?{workerRunCapMs}:{}),...(Object.keys(workerHandbackHoldMs).length?{workerHandbackHoldMs}:{}),...(maxClaimExpiriesPerJob===null?{}:{maxClaimExpiriesPerJob}),...(fairRequeue?{fairRequeue}:{}),...(sameJobAttemptsSetting?{sameJobAttempts:sameJobAttemptsSetting}:{}),...(Object.keys(workerHeartbeatMs).length?{workerHeartbeatMs}:{}),workerPostStartHoldMs,workerStartWindowMs,workerClaimHint,...(Object.keys(workerMaxClaims).length?{workerMaxClaims}:{}),...(Object.keys(workerCallerReserve).length?{workerCallerReserve}:{}),workerClaimMinGapMs,laneCapacity,rewakeMs,rewakeWindowMs,rewakeStaleMs,breakSilenceMs,breakProbeMs,maxClaimsPerHour,maxToolCallsPerHour,maxToolCallsPer24h,maxResponseBytesPer24h,maxResponseBytesPerHour};
}

// Gates that cap one rolling hour. They hold background work before agent-requested work (see rollingUsage).
// A learned limit never cuts below this share of the configured one. This prevents a quiet period from reducing the limit
// below a useful fraction of the operator's configured value.
export const learnedFloorFraction=0.25;

// Configured resume workers and the legacy worker receive acquisition guidance. This does not enable idle rotation.
const defaultResumeIdleMs=120000;
// With a trusted OS clock across restarts, thirty minutes allows passive recovery but bounds the delivery hold.
export const UNCERTAIN_DELIVERY_MAX_AGE_MS=30*60_000;
export function resumeNudge(threshold=defaultResumeIdleMs) {
  const seconds=Math.max(30,Math.floor(threshold/2/30000)*30);
  const interval=seconds%60===0?`${seconds/60} minute${seconds===60?'':'s'}`:`${seconds} seconds`;
  return `Generate one random acquisition_id per run and pass it on every claim call, including retries. Keep that acquisition_id, claimant and returned claim_id in your own saved run state across QUESTION/answer pauses and reconnects: an answered question continues the same acquisition. A separate run must use its own acquisition_id; do not copy another run's grant from get. Post progress at least every ${interval} with what is done and what remains, so a resumed run can continue; if your run may end, post progress first.`;
}

function databasePath(file) {
  try {
    if(file instanceof URL) {
      const url=new URL(file);
      if(url.protocol!=='file:'||url.host) return null;
      url.search=''; url.hash='';
      return fileURLToPath(url);
    }
    if(typeof file!=='string'||file===':memory:') return null;
    if(file.startsWith('file:')) {
      const url=new URL(file);
      if(url.protocol!=='file:'||url.host) return null;
      url.search=''; url.hash='';
      return fileURLToPath(url);
    }
    return path.resolve(file);
  } catch { return null; }
}

// Resolve through the nearest existing ancestor before SQLite creates the filename.
function databaseLocation(file) {
  let existing=path.resolve(file);const missing=[];
  for(;;) {
    try { return path.join(fs.realpathSync(existing),...missing); }
    catch(error) {
      if(error.code!=='ENOENT'&&error.code!=='ENOTDIR') throw error;
      const parent=path.dirname(existing);if(parent===existing) throw error;
      missing.unshift(path.basename(existing));existing=parent;
    }
  }
}

function isDefaultHomeDatabase(file) {
  const requested=databasePath(file);
  if(!requested) return false;
  const homes=new Set([os.homedir()]);
  try { homes.add(os.userInfo().homedir); } catch {}
  const defaults=[];
  for(const home of homes) for(const name of ['dot-bridge','dalan']) defaults.push(path.join(home,'.local/share',name,'bridge.db'));
  for(const target of defaults) {
    if(path.resolve(requested)===path.resolve(target)) return true;
    // Canonical paths catch symlinks; device/inode also catches hard links.
    try {
      const canonicalTarget=databaseLocation(target);
      const canonicalRequested=databaseLocation(requested);
      if(canonicalRequested===canonicalTarget) return true;
      const targetStat=fs.statSync(target),requestedStat=fs.statSync(requested);
      if(targetStat.dev===requestedStat.dev&&targetStat.ino===requestedStat.ino) return true;
    } catch {}
  }
  return false;
}

function refuseDefaultHomeMigration(file, authorized) {
  // This prevents accidental imports/tools from migrating the service DB; it cannot constrain same-UID code.
  if(authorized||!isDefaultHomeDatabase(file)) return;
  const filename=databasePath(file);
  if(!filename) return;
  let exists;
  try { exists=fs.statSync(filename).isFile(); }
  catch(error) { if(error.code!=='ENOENT') throw error; }
  let version=0,db;
  try {
    if(exists) {
      db=new DatabaseSync(file,{readOnly:true});
      version=db.prepare('PRAGMA user_version').get().user_version;
    }
  } finally { db?.close(); }
  if(version<SUPPORTED_SCHEMA_VERSION) {
    throw new Error(`refusing to migrate default-home Dalan database at ${file} (schema ${version} < ${SUPPORTED_SCHEMA_VERSION}); service startup must pass allowDefaultHomeMigration: true. This is an accidental-migration guard, not a security boundary against same-UID code.`);
  }
}

// A claim refused for lack of lanes: the typed JSON refusal every capacity throw shares, with the fix in it.
// The fix names the limit that is really in the way: the lower of the two, both when they are equal, neither once it cannot go higher.
const laneFix=(limit,lane,outer)=>limit>=10?'wait for a running job to finish':`wait for a running job to finish, or raise ${lane<outer?'worker_lane_capacity':lane>outer?'max_claimed_outer_assignments':'worker_lane_capacity and max_claimed_outer_assignments'} (up to 10) in limits.json`;
const capacityFull=(worker,message,fix)=>Object.assign(new Error(JSON.stringify({error:'capacity_full',worker,message,fix})),{code:'capacity_full'});

// Delivered named wakes for still-queued jobs inside the cadence window. It runs on every drain tick (500 ms) while the
// queue is non-empty, so it must read only the window. The repeated wake_kind term is not redundant for SQLite: a partial
// index is usable only when the query repeats its WHERE terms, and notifications_wake_time (the index with the time
// column) is partial on IN ('submit','rewake','owner_note'). Without it the planner walks every delivered wake of the
// subscription (100k rows on the live store, about 80 ms per tick). scripts/wake-test.mjs holds the plan.
export const RECENT_NAMED_WAKES_SQL=`SELECT count(DISTINCT n.request_id) n FROM notifications n JOIN assignments a USING(request_id)
  WHERE n.subscription_id=? AND n.state='delivered' AND n.wake_kind IN ('submit','rewake')
    AND n.wake_kind IN ('submit','rewake','owner_note')
    AND a.status='queued' AND COALESCE(n.attempt_started_at,n.created_at)>?`;
// Over three days a worker that runs took a job within 70 s of a wake in 99 of 100 cases, and after at most 21 wakes. Ten minutes
// without any call is outside that. Fifteen minutes is the longest that a worker waits which comes back by a wake alone.
export const QUIET_AFTER_MS=600_000, QUIET_REWAKE_MAX_MS=900_000;
const UNANSWERED_WAKES=`subscription_id=? AND state='delivered' AND wake_kind IN ('submit','rewake')
  AND wake_kind IN ('submit','rewake','owner_note') AND COALESCE(attempt_started_at,created_at)>?`;
const STOP_UNPROVED_PLACE='until the stop of its run is proved', HOST_CHECK_PLACE='until its host check is stopped';
// Every claim row with the facts that sort it (Store.chargeBucket). ?1: one worker, or null for all.
const CHARGE_ROWS=`SELECT c.*,a.status job_status,h.resolution hold_resolution,h.resolved_at hold_resolved_at,h.request_id hold_id
  FROM claims c JOIN assignments a USING(request_id) LEFT JOIN stop_unproved_holds h ON h.request_id=c.request_id AND h.claim_id=c.claim_id
  WHERE (?1 IS NULL OR c.worker=?1)`;

export class Store {
  // Workers whose questions stay inside their claim instead of parking the job (v3 W2.3): a relay adapter bound to a remote
  // task registers itself here, because the remote task, not a new claim, continues after the answer.
  inClaimQuestionWorkers=new Set();
  // The claim that asked an open parked question: its own replayed ask is answered from the park.
  parkedClaim(id,claimId) { return !!this.db.prepare("SELECT 1 FROM question_parks WHERE request_id=? AND claim_id=? AND state IN ('parked','input_ready')").get(id,claimId); }
  // Whether this worker's run ended with a question of its own, whatever became of the question or the job since.
  parkedByRun(id,claimId,subject,worker) { return !!this.db.prepare(`SELECT 1 FROM question_parks p JOIN job_questions q USING(request_id,question_id)
    WHERE p.request_id=? AND p.claim_id=? AND q.subject=? AND q.worker=?`).get(id,claimId,subject,worker); }
  constructor(file, options={}) {
    // Private embedding seam only; no worker payload can configure it.
    this.executorReadinessGate=options.executorReadinessGate??null;
    this.executorReadinessConfig=readinessConfig(this.executorReadinessGate);
    this.workspaceReclaimGate=options.workspaceReclaimGate??null; // opt-in for exact directory reclaim; no route or timer calls it
    this.resumeIdleOption=options.resumeIdleMs;
    this.workers=options.workers??LEGACY_PROFILE;
    this.admitClaimCapabilities=options.admitClaimCapabilities??null;
    // W1-08: the policy work admission check list and get use (server admitPolicyWorker); a takeover of a pull child needs it to read the queued orders it must wait behind.
    this.policyAdmit=options.admitPolicyWorker??null;
    this.destinationProfile=options.destinationProfile??null;
    this.readDelegatedLandingProof=options.readDelegatedLandingProof??null;
    this.readOwnerVerificationConfig=options.readOwnerVerificationConfig??(()=>({}));
    // The owner's base_advance choice for one repository, read once at admission and frozen with the job (W3-37). undefined: no choice.
    this.readBaseAdvance=options.readBaseAdvance??(()=>undefined);
    // The owner's enrolled target branch (steward pr_base) for one repository, read at admission (M-509). undefined: none bound.
    this.readPrBase=options.readPrBase??(()=>undefined);
    // Why this repository and effect cannot be published now, or null (publicationBar). undefined: this Store admits no publication.
    this.publicationBar=options.publicationBar;
    // The owner's auto_draft setting for one repository and job, read now (steward.json); null when it is off. And whether the steward,
    // which opens those drafts, runs on this installation: without it none is promised.
    this.readAutoDraft=options.readAutoDraft??(()=>null);
    this.stewardOn=options.stewardOn??(()=>false);
    this.onVerificationConfigWarning=options.onVerificationConfigWarning??(()=>{});
    this.admissionOpen=options.admissionOpen??(()=>true);
    // Server-side diagnostic only: receives the raw configuration error that destinationConfigurationError hides from callers.
    this.onConfigError=options.onConfigError??null;
    this.allowedDotSubjects=options.allowedDotSubjects??null;
    // The bridge home's owner secret file, when the server knows it: lanes of
    // the same owner derive different tokens from it (see homeOwnerTokens).
    this.ownerSecretFile=options.ownerSecretFile??null;
    // M-347: the owner issuer of a W1 retirement decision for this bridge's current operator key (ownerIssuerFingerprint).
    // Null: no decision can be made (src/w1-retirement.mjs retire refuses issuer_unverified).
    this.ownerIssuer=options.ownerIssuer??null;
    const wallNow=options.now??Date.now;
    this.monotonicNow=options.elapsedNow??monotonicMs;
    this.exchangeIncarnation=randomUUID();
    this.leaseBootId=options.bootId??(options.now?null:systemBootId());
    // M-500: the suspend-inclusive elapsed clock (Linux CLOCK_BOOTTIME) that tells a suspend from a forward wall step.
    // A test that injects any clock has no real one unless it passes suspendNow; null means the platform falls back.
    this.suspendNow=options.suspendNow!==undefined?options.suspendNow:(options.now||options.elapsedNow||options.wallNow?null:suspendInclusiveClock());
    // The raw wall clock for the trusted-time high-water. Injected clocks stay deterministic in tests.
    this.wallClockNow=options.wallNow??(options.now?options.now:options.elapsedNow?()=>this.nowMs():Date.now);
    if(options.elapsedNow) {
      const epoch=wallNow(),elapsed=options.elapsedNow();
      this.nowMs=()=>Math.floor(epoch+(options.elapsedNow()-elapsed));
      this.monotonicForWallDeadline=deadline=>elapsed+(deadline-epoch);
    } else if(options.now) this.nowMs=options.now;
    else {
      const epoch=Date.now(),elapsed=process.hrtime.bigint();
      this.nowMs=()=>Math.floor(epoch+Number(process.hrtime.bigint()-elapsed)/1e6);
      // The wall clock advertises whole milliseconds; retain sub-millisecond elapsed precision.
      this.monotonicForWallDeadline=deadline=>Number(elapsed+BigInt(deadline-epoch)*1000000n)/1e6;
    }
    this.capacity=options.capacity??6;
    // Status-only counts over every finished job: computed at most once per window, on this Store's clock (see cachedStatusRead).
    this.statusCacheMs=options.statusCacheMs??60000; this.statusReads=new Map(); this.elapsedMs=options.elapsedMs??(()=>performance.now());
    this.forecastReads=new Map();
    this.historyThread=null; // the server sets it (src/history-thread.mjs); without it the Store makes every count itself
    this.onRepeatedExpiry=null;
    this.callsInFlight=new Map();
    this.reserveIdleMinutesCache=new Map();
    this.batchSettlements=new Map();
    this.unpreparedJobs=new Map(); // request ID -> {worker,until}: batch claims pass over a job that could not be prepared (listPending)
    this.limits=options.limits??{...defaultRedeliveryLimits};
    this.observeOwnerLimit=options.observeOwnerLimit??null;
    this.w1Discovery=options.w1Discovery??null; // test-only override of the W1 discovery window and slices per call
    this.w1QualifiedReservationWidth=options.w1QualifiedReservationWidth??null; // fixtures modelling a qualified route (W1-03); never set by config
    this.w1PlanMemo=null; this.w1BatchMemos=new Map(); // W1.1 per-batch visibility answers (see claimBatch)
    this.w1Release=options.release??DALAN_VERSION; // the running release; a test may name another to cross the W1-19 cutover
    this.skipExpireMs=options.skipExpireMs??6*3600000;
    this.connectionIsLive=options.connectionIsLive??null;
    this.repositoryReady=options.repositoryReady??(()=>true);
    this.repositoryOfferReady=options.repositoryOfferReady??this.repositoryReady;
    this.copyRepositoryPin=options.copyRepositoryPin??null;
    this.unclaimedPassAt=-Infinity;
    this.repeatedLooks=new Map(); // notification id -> time of a look at a given-up delivery that found nothing new
    this.copyRests=new Map();
    this.batchWorkerWakes=options.batchWorkerWakes===true;
    this.stamp=()=>new Date(this.nowMs()).toISOString();
    this.startedMs=this.nowMs();
    this.absences=[];
    this.dbPath=databasePath(file);
    this.db=this.dbPath?openBridgeDatabase(this.dbPath,{
      managedHome:options.managedHome,
      allowPristine:options.existingDatabaseOnly!==true&&(options.allowDefaultHomeMigration===true||!isDefaultHomeDatabase(file)),
      beforeOpen:()=>refuseDefaultHomeMigration(file,options.allowDefaultHomeMigration===true),
    }):new DatabaseSync(file);
    let storage;
    try {
      // v3 W1.3: the connection-local witness the protected-write triggers call (src/w1-store-witness.mjs).
      registerStoreWitness(this.db,{stamp:()=>this.stamp()});
      // Wait for a concurrent first open's schema write before reading sqlite_master, as every later read does.
      this.db.exec('PRAGMA busy_timeout=30000');
      if(isArchive(this.db)) throw archiveRefusal();
      const version = this.db.prepare('PRAGMA user_version').get().user_version;
      if (version > SUPPORTED_SCHEMA_VERSION) throw unsupportedSchemaVersion(version,this.dbPath);
      // An upgrade of an existing database keeps a consistent pre-upgrade copy first, encrypted to the owner's storage key; a new or in-memory one has nothing to keep.
      // The storage lock comes first so the key is read (or, for a database old enough to have none, created) before the copy is made.
      const filename=databasePath(file);
      storage = acquireSubscriptionStorage(file);
      // M-055: plain scratch copies that a stopped backup or pre-upgrade copy left beside the database are removed.
      if (filename) sweepStaleScratch(filename);
      const current = this.db.prepare('PRAGMA user_version').get().user_version;
      if (current > SUPPORTED_SCHEMA_VERSION) throw unsupportedSchemaVersion(current,this.dbPath);
      const hasStorage = !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='subscription_storage_meta'").get();
      const upgrading = current > 0 && current < SUPPORTED_SCHEMA_VERSION && !!filename;
      let storageKey;
      try { storageKey = storage.key ?? storage.loadKey(current >= 52 || hasStorage); }
      catch (error) { if (upgrading) throw ownerKeyRequired(`${error.message}, so the database was not upgraded.`); throw error; }
      if (upgrading) {
        const { configDir, witnessDir, managedUpdate, backupMigration } = options.upgradeSnapshot ?? {};
        backupBeforeMigration(this.db,filename,current,{key:snapshotKey(storageKey),witnessRoot:witnessDir,configRoot:configDir,managedUpdate,
          updateBackupId:backupMigration?.schema_from===current&&backupMigration.schema_to>current?backupMigration.update_id:null});
      }
      this.subscriptionCodec = new SubscriptionCodec(storageKey);
      this.db.exec(`PRAGMA secure_delete=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA recursive_triggers=ON; PRAGMA busy_timeout=5000;
        CREATE TABLE IF NOT EXISTS assignments (request_id TEXT PRIMARY KEY, payload TEXT NOT NULL, payload_hash TEXT NOT NULL, thread_id TEXT NOT NULL, environment_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued', created_at TEXT NOT NULL, cancelled_at TEXT);
        CREATE TABLE IF NOT EXISTS claims (request_id TEXT PRIMARY KEY REFERENCES assignments(request_id), claimant TEXT NOT NULL, claim_id TEXT NOT NULL UNIQUE, claimed_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS patch_attempts (
          request_id TEXT NOT NULL REFERENCES assignments(request_id) ON DELETE CASCADE,
          claim_id TEXT NOT NULL, applied INTEGER NOT NULL DEFAULT 0, rejected INTEGER NOT NULL DEFAULT 0,
          last_rejection TEXT, updated_at TEXT NOT NULL, PRIMARY KEY(request_id,claim_id));
        CREATE TABLE IF NOT EXISTS checked_patch_reapplications (
          request_id TEXT NOT NULL REFERENCES assignments(request_id) ON DELETE CASCADE,
          claim_id TEXT NOT NULL, base_sha TEXT NOT NULL, diff_sha256 TEXT NOT NULL, check_run_id TEXT NOT NULL,
          artifact_id TEXT NOT NULL, PRIMARY KEY(request_id,claim_id));
        CREATE TABLE IF NOT EXISTS progress (id INTEGER PRIMARY KEY, request_id TEXT NOT NULL REFERENCES assignments(request_id), note TEXT NOT NULL, created_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS reports (request_id TEXT PRIMARY KEY REFERENCES assignments(request_id), claim_id TEXT NOT NULL, outcome TEXT NOT NULL, summary TEXT NOT NULL, result TEXT NOT NULL, receipt_id TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL, late INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE IF NOT EXISTS subscriptions (id TEXT PRIMARY KEY, principal TEXT NOT NULL, url TEXT NOT NULL, args TEXT NOT NULL, secret TEXT NOT NULL, expires_at TEXT NOT NULL, verified_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS notifications (id TEXT PRIMARY KEY, kind TEXT NOT NULL, request_id TEXT NOT NULL REFERENCES assignments(request_id), subscription_id TEXT, body TEXT, state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL DEFAULT 0, last_error TEXT, argv TEXT, created_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS messages (message_id TEXT PRIMARY KEY, text TEXT NOT NULL, text_sha256 TEXT NOT NULL, preview TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL, acknowledged_at TEXT);
        CREATE TABLE IF NOT EXISTS bridge_state (key TEXT PRIMARY KEY,value TEXT NOT NULL) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS workspace_artifact_retirements (
          artifact_id TEXT NOT NULL, path TEXT NOT NULL, file_identity TEXT NOT NULL,
          PRIMARY KEY(artifact_id,path,file_identity)
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS workspace_artifact_retirements_path ON workspace_artifact_retirements(path);
        CREATE TABLE IF NOT EXISTS workspace_upload_retirement_charges (
          artifact_id TEXT NOT NULL, path TEXT NOT NULL, file_identity TEXT NOT NULL,
          request_id TEXT NOT NULL, principal TEXT, byte_charge INTEGER NOT NULL CHECK(byte_charge>=0),
          PRIMARY KEY(artifact_id,path,file_identity),
          FOREIGN KEY(artifact_id,path,file_identity)
            REFERENCES workspace_artifact_retirements(artifact_id,path,file_identity) ON DELETE CASCADE
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS workspace_upload_retirement_request ON workspace_upload_retirement_charges(request_id);
        CREATE INDEX IF NOT EXISTS workspace_upload_retirement_principal ON workspace_upload_retirement_charges(principal);
        CREATE TABLE IF NOT EXISTS workspace_orphan_retirement_charges (
          artifact_id TEXT NOT NULL, path TEXT NOT NULL, file_identity TEXT NOT NULL,
          byte_charge INTEGER NOT NULL CHECK(byte_charge>=0),
          PRIMARY KEY(artifact_id,path,file_identity),
          FOREIGN KEY(artifact_id,path,file_identity)
            REFERENCES workspace_artifact_retirements(artifact_id,path,file_identity) ON DELETE CASCADE
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS note_deliveries (note_id TEXT PRIMARY KEY, request_id TEXT NOT NULL, delivered_at TEXT NOT NULL, claim_id TEXT, epoch INTEGER) WITHOUT ROWID;
        ${NOTE_ACK_SCHEMA}
        CREATE INDEX IF NOT EXISTS notifications_due ON notifications(state,next_at);`);
      this.migrate();
      this.w1ConfigWitness=openConfigWitness(this.db,{stamp:this.stamp,digest:value=>
        createHmac('sha256',storageKey).update('dalan-w1-config-v1\0').update(JSON.stringify(value)).digest('hex')});
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS workspace_upload_stage_owners (
          artifact_id TEXT PRIMARY KEY REFERENCES artifacts(id) ON DELETE CASCADE,
          principal TEXT NOT NULL
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS workspace_upload_stage_files (
          artifact_id TEXT PRIMARY KEY REFERENCES artifacts(id) ON DELETE CASCADE,
          file_identity TEXT NOT NULL, prefix_sha256 TEXT NOT NULL
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS artifacts_upload_stage_request ON artifacts(request_id)
          WHERE kind='upload' AND sealed=0;`);
      this.deadlines=new DispatchDeadlines(this.db,{observeSettlements:options.observeDispatchDeadlineSettlements===true});
      this.w1Exchanges=new W1Exchanges(this.db,()=>this.nowMs());
      this.ensureReadIndexes();
      this.ensureMessageRepeatColumns();
      this.pullQueue=new PullQueue(this);
      this.initializeSubscriptionStorage();
      // An injected wall clock with no injected elapsed clock has no elapsed witness for the W4 authority clock.
      this.settlement=createSettlement(this,{...limitsSettlement(this.limits),elapsedWitness:!(options.now&&!options.elapsedNow),...options.settlement});
      installClockWitness(this.db);
      this.initializeLeaseClock();
      this.inputs=createInputs(this,{repoObject:options.inputRepoObject??defaultInputRepoObject()});
      this.inputAuthority=createInputAuthority(this);
      this.transaction(()=>this.settlement.backfillInTransaction());
      // Old held notices for already decided jobs are retired once on open, not marked read.
      this.transaction(()=>settleDecidedHeldNotices(this.db));
      // A parked question ends its job its own way (question_unanswered or input_ready_deadline); register it first.
      registerParkSettlement(this);
      this.settlement.onJobDeadline(envelope=>this.heldJobDeadline(envelope));
      registerBatchSlots(this);
      this.returningPoll=createReturningPoll(this,options.returningPoll);
      wireObligationKinds(this,{noticeWindowMs:UNCERTAIN_DELIVERY_MAX_AGE_MS});
      this.transaction(()=>backfillObligationKindsInTransaction(this));
    } catch(error) { this.db.close(); throw error; } finally { storage?.release(); }
    if(options.markProfileModeSeen===true) this.markProfileModeSeen();
    if(options.deferSubscriptionRetirement!==true) this.retireUnknownSubscriptions();
  }
  // The W3 publication ledger: every call is one short transaction under the Store clock.
  get publication() {
    return this.publicationLedger??=createPublicationOperations({db:this.db,clock:()=>this.nowMs(),transaction:fn=>this.inTransaction(fn),readSealedPatch:id=>readPublicationSealedPatch(this.db,id),verifyOwner:(id,capability)=>this.owner(id,capability),
      // Amendment 15: the Store issues the proof itself, in the same transaction as the reserve or the check. A request's owner
      // token grants inspection and reconciliation, not this proof. Never accept a caller-supplied replacement.
      writeRefusal:({automatic,...write})=>this.publicationProof(write.request_id,write.effect,{write,automatic}).code??null});
  }
  // May this job be published now, and with what proof? {proof} or {code}. A Store without the owner's rule never issues one.
  publicationProof(id,effect,{write=null,automatic=false}={}) {
    if(typeof this.publicationBar!=='function') return {code:'w4_class_missing'};
    try { return this.inTransaction(()=>issuePublicationProof({db:this.db,got:this.get(id),effect,bar:this.publicationBar,write,autoDraft:this.readAutoDraft,decision:this.latestDecision(id)?.decision,automatic})); }
    catch { return {code:'w4_class_missing'}; }
  }
  // The one W2 action ledger (v3:347). The root of a chain and the readiness of an event are read here, never taken from a caller.
  get w2Effects() {
    return this.w2EffectsLedger??=createW2Effects({db:this.db,clock:()=>this.nowMs(),wallClock:Date.now,
      rootOf:requestId=>this.w2ChainRoot(requestId),readyOf:(requestId,eventId)=>this.w2EventReadyMs(requestId,eventId),
      notesPerDay:()=>this.limits.agentMessagesDaily});
  }
  /** The root of a job's chain: the root recorded when it was admitted, else the link walk (jobs admitted before the record). */
  w2ChainRoot(requestId) {
    return this.db.prepare('SELECT root_id FROM w2_job_chain WHERE request_id=?').get(requestId)?.root_id??walkChain(this.db,requestId).root;
  }
  /** The immutable depth recorded at admission (0 for a first job); the link walk for jobs admitted before the record. */
  w2ChainDepth(requestId) {
    return this.db.prepare('SELECT depth FROM w2_job_chain WHERE request_id=?').get(requestId)?.depth??walkChain(this.db,requestId).depth;
  }
  /** Durable readiness (ms): the continuing-event row for an event id, or the notification row for a notification id. Null when unknown. */
  w2EventReadyMs(requestId,eventId) {
    let at=null;
    if(/^event_[0-9a-f]{64}$/.test(eventId)) {
      for(const {seq,at:when} of this.db.prepare('SELECT seq,at FROM continuing_events WHERE request_id=? ORDER BY seq').iterate(requestId))
        if('event_'+hash(JSON.stringify([requestId,seq]))===eventId) { at=when; break; }
    } else at=this.db.prepare('SELECT created_at at FROM notifications WHERE id=? AND request_id=?').get(eventId,requestId)?.at??null;
    const ms=at===null?NaN:Date.parse(at);
    return Number.isFinite(ms)?ms:null;
  }
  /** v3:475: retire expired reserved effects; unknown outcomes only get their expiry noted. Called from the bridge maintenance tick. */
  sweepW2Effects() { return this.w2Effects.retireExpired(); }
  // W3-44: the bridge's own periodic sweep ends an unresolved publication at its bound, by the Store clock, with no caller.
  sweepPublications() { return this.publication.sweepDue(); }
  // Join the caller's transaction (touch runs inside claim admission) or open one, so check and write share one snapshot.
  inTransaction(fn) { return this.db.isTransaction?fn():this.transaction(fn); }
  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    this.afterCommitQueue=[];
    this.afterRollbackQueue=[];
    this.beforeCommitQueue=[];
    this.artifactTransactionEnd=[];
    let result;
    try { result=fn(); for(const check of this.beforeCommitQueue.splice(0)) check(); this.beforeCommitQueue=null; this.db.exec('COMMIT'); } catch(error) {
      this.afterCommitQueue=[];this.beforeCommitQueue=null;
      const rolledBack=this.afterRollbackQueue; this.afterRollbackQueue=[];
      // A failed COMMIT may already have ended the SQLite transaction. In
      // that case we can close descriptors, but cannot remove a file safely.
      this.completeArtifactTransaction(this.db.isTransaction?'rolling_back':'unknown');
      if(this.db.isTransaction) this.db.exec('ROLLBACK');
      // Facts observed on a refusal path are written after the refused change is undone. A failed write never replaces the refusal.
      if(!this.db.isTransaction) for(const effect of rolledBack) { try { effect(); } catch {} }
      throw error;
    }
    this.afterRollbackQueue=[];
    this.completeArtifactTransaction('committed');
    const queue=this.afterCommitQueue; this.afterCommitQueue=[];
    for(const effect of queue) { try { effect(); } catch(error) { this.afterCommitFailed?.(error); } }
    return result;
  }
  // Runs fn on the database as it would be, then takes back all it wrote. Outside a transaction it takes the write lock at the
  // start: SQLite never waits for the lock when a transaction that has already read wants to write, it answers "database is locked".
  takenBack(fn) {
    const inner=this.db.isTransaction;
    this.db.exec(inner?'SAVEPOINT taken_back':'BEGIN IMMEDIATE');
    try { return fn(); }
    finally { if(inner) this.db.exec('ROLLBACK TO taken_back; RELEASE taken_back'); else if(this.db.isTransaction) this.db.exec('ROLLBACK'); }
  }
  onArtifactTransactionEnd(effect) {
    if(!this.db.isTransaction||!Array.isArray(this.artifactTransactionEnd)||typeof effect!=='function')
      throw new Error('artifact cleanup requires a Store-owned transaction');
    this.artifactTransactionEnd.push(effect);
  }
  completeArtifactTransaction(state) {
    const callbacks=this.artifactTransactionEnd; this.artifactTransactionEnd=null;
    for(const effect of callbacks.reverse()) {
      try { effect(state); } catch { /* Do not obscure the result; leave uncertain bytes for the fenced sweep. */ }
    }
  }
  // Runs `check` just before the outermost Store transaction commits; a throw rolls the whole transaction back.
  beforeCommit(check) { if(!this.db.isTransaction||!Array.isArray(this.beforeCommitQueue)) throw new Error('transaction_required'); this.beforeCommitQueue.push(check); }
  // Runs `effect` once the open transaction commits (never on rollback); at once when none is open. For in-memory state that must not outlive a rolled-back write.
  // Run effect once the current transaction has rolled back, or at once outside a transaction. Not run on commit.
  afterRollback(effect) { if(this.db.isTransaction) (this.afterRollbackQueue??=[]).push(effect); else try { effect(); } catch {} }
  afterCommit(effect) { if(this.db.isTransaction) this.afterCommitQueue.push(effect); else effect(); }
  profileModeSeen() { return this.db.prepare("SELECT 1 FROM bridge_state WHERE key='workers_profile_seen'").get()!==undefined; }
  markProfileModeSeen() { this.db.prepare("INSERT INTO bridge_state(key,value) VALUES('workers_profile_seen','1') ON CONFLICT(key) DO NOTHING").run(); }
  // Record one lifecycle event; callers run it inside the transaction of the state change it describes.
  // claim defaults to the claim in force (the active row); an explicit claim_id without epoch resolves its epoch from history.
  // Control events (controlTypes) also carry the scope they acted on and an outcome: extra={scope,outcome}.
  lifecycle(id,type,actor='system',reason=null,claim=this.db.prepare("SELECT claim_id,epoch FROM claims WHERE request_id=? AND state='active'").get(id),extra={}) {
    const epoch=claim?.claim_id&&claim.epoch==null?this.db.prepare('SELECT epoch FROM claims WHERE claim_id=?').get(claim.claim_id)?.epoch??this.db.prepare('SELECT epoch FROM lifecycle_events WHERE claim_id=? AND epoch IS NOT NULL LIMIT 1').get(claim.claim_id)?.epoch??null:claim?.epoch??null;
    const worker=claim?.worker??(claim?.claim_id?this.db.prepare('SELECT worker FROM claims WHERE claim_id=?').get(claim.claim_id)?.worker??this.db.prepare('SELECT worker FROM lifecycle_events WHERE claim_id=? LIMIT 1').get(claim.claim_id)?.worker:null)??'unknown';
    this.db.prepare("INSERT INTO lifecycle_events(request_id,claim_id,epoch,type,at,actor,source,reason,worker,scope,outcome) VALUES(?,?,?,?,?,?,'live',?,?,?,?)").run(id,claim?.claim_id??null,epoch,type,this.stamp(),actor,reason,worker,extra.scope??null,extra.outcome??null);
    if(type==='completed'||type==='cancelled')recordW2Lifecycle(this.db,id,type);
  }
  // Record a control request (detach, interrupt_foreground, withdraw_work, revoke_grant) with the scope it named.
  // The outcome is 'unknown' unless the caller holds an observation (confirmed). A denial is a request that did not take
  // effect as asked, and says nothing about what already stopped, so it is unknown too: never success.
  recordControl(id,type,{scope,confirmed=false,denied=null,actor='owner',reason=null}={}) {
    if(!controlTypes.includes(type)) throw new Error(`not a control type: ${type}`);
    if(typeof scope!=='string'||!scope.trim()) throw new Error('a control event needs a scope');
    if(confirmed&&denied) throw new Error('a control request cannot be both denied and confirmed');
    return this.inTransaction(()=>this.lifecycle(id,type,actor,[reason,denied].filter(Boolean).join('; ')||null,undefined,{scope:scope.trim(),outcome:confirmed?'confirmed':'unknown'}));
  }
  // Indexes for the queries that run on a timer or on every owner read. Without them each call scans a table whose rows carry
  // large payloads: on the live database (428 MB) that was 2.7 GB read per minute, and under memory pressure every read is a disk read
  // that blocks the event loop. Idempotent and outside the schema version, so older code can still open the database.
  ensureReadIndexes() {
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS notifications_due_live ON notifications(state,next_at) WHERE kind IN ('event','t3','blocker','watch','break');
      CREATE INDEX IF NOT EXISTS notifications_held ON notifications(state) WHERE held_kind IS NOT NULL;
      CREATE INDEX IF NOT EXISTS progress_request ON progress(request_id,id);
      CREATE INDEX IF NOT EXISTS assignments_worker_status ON assignments(target_worker,status,valid_until,valid_until_source,request_id);
      CREATE INDEX IF NOT EXISTS claims_claimed_at ON claims(claimed_at);
      CREATE INDEX IF NOT EXISTS claims_acquisition ON claims(acquisition_id);
      CREATE INDEX IF NOT EXISTS check_jobs_pending_stop ON check_jobs(request_id,claim_id) WHERE status='running' OR stop_verified IS NOT 1;
      -- History reads use the expression explicitly, so live lane joins keep their existing access path.
      CREATE INDEX IF NOT EXISTS claims_worker_time ON claims(CAST(worker AS TEXT), claimed_at);
      CREATE INDEX IF NOT EXISTS assignments_stranded_legacy ON assignments(status,consumer,created_at,request_id) WHERE cancelled_at IS NULL;
      -- Counts and start passes over every finished job: these two hold all they need, so no job text and no report text is read.
      CREATE INDEX IF NOT EXISTS assignments_status_consumer ON assignments(status,consumer,request_id);
      CREATE INDEX IF NOT EXISTS reports_when ON reports(request_id,created_at,outcome);
      CREATE INDEX IF NOT EXISTS messages_unread_inbox ON messages(target_worker,status,created_at,message_id,preview);`);
  }
  migrate() {
    this.transaction(() => {
      const version = this.db.prepare('PRAGMA user_version').get().user_version;
      if (version > SUPPORTED_SCHEMA_VERSION) throw unsupportedSchemaVersion(version,this.dbPath);
      if(version>=35&&(!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='schema_migrations'").get()||!this.db.prepare("SELECT 1 FROM schema_migrations WHERE identity='s1v2-worker-facts-20261022'").get()))
        throw new Error('abandoned worker-isolation schema: missing s1v2-worker-facts-20261022; restore the pre-isolation backup');
      if (version < 2) {
        this.db.exec(`ALTER TABLE assignments ADD COLUMN owner_hash TEXT;
          ALTER TABLE subscriptions ADD COLUMN state TEXT NOT NULL DEFAULT 'active';
          ALTER TABLE subscriptions ADD COLUMN last_event_2xx_at TEXT;
          ALTER TABLE subscriptions ADD COLUMN auth_failures INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE subscriptions ADD COLUMN rotation_blocked INTEGER NOT NULL DEFAULT 0;
          ALTER TABLE notifications ADD COLUMN attempt_started_at TEXT;
          ALTER TABLE notifications ADD COLUMN attempt_id TEXT;
          ALTER TABLE notifications ADD COLUMN last_reconciled_at TEXT;
          ALTER TABLE notifications ADD COLUMN uncertain_reason TEXT;
          CREATE TABLE watches (request_id TEXT PRIMARY KEY REFERENCES assignments(request_id), deadline TEXT NOT NULL, state TEXT NOT NULL, updated_at TEXT NOT NULL, notification_id TEXT);
          CREATE TABLE operator_state (id INTEGER PRIMARY KEY CHECK(id=1), paused_at TEXT, reason TEXT);
          INSERT INTO operator_state(id) VALUES(1);
          CREATE TABLE alert_episodes (condition TEXT PRIMARY KEY, active INTEGER NOT NULL, started_at TEXT, last_change_at TEXT NOT NULL);
          PRAGMA user_version=2;`);
      }
      if (version < 3) {
        this.db.exec(`CREATE TABLE IF NOT EXISTS workspaces (request_id TEXT PRIMARY KEY REFERENCES assignments(request_id), claim_id TEXT NOT NULL, base_sha TEXT NOT NULL, path TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS check_runs (id TEXT PRIMARY KEY, request_id TEXT NOT NULL REFERENCES assignments(request_id), claim_id TEXT NOT NULL, check_id TEXT NOT NULL, exit_code INTEGER, timed_out INTEGER NOT NULL, output_artifact_id TEXT NOT NULL, output_sha256 TEXT NOT NULL, duration_ms INTEGER NOT NULL, created_at TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS artifacts (id TEXT PRIMARY KEY, request_id TEXT NOT NULL REFERENCES assignments(request_id), claim_id TEXT NOT NULL, kind TEXT NOT NULL, path TEXT NOT NULL UNIQUE, size INTEGER NOT NULL, sha256 TEXT, sealed INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
          ALTER TABLE claims ADD COLUMN subject TEXT NOT NULL DEFAULT 'local-principal';
          ALTER TABLE reports ADD COLUMN workspace_evidence TEXT;
          PRAGMA user_version=3;`);
      }
      if (version < 4) {
        this.db.exec(`ALTER TABLE artifacts ADD COLUMN retention_until TEXT;
          PRAGMA user_version=4;`);
      }
      if (version < 5) {
        this.db.exec(`ALTER TABLE check_runs ADD COLUMN diff_sha256 TEXT;
          PRAGMA user_version=5;`);
      }
      if (version < 6) {
        this.db.exec(`ALTER TABLE workspaces ADD COLUMN initial_patch_applied INTEGER NOT NULL DEFAULT 0;
          PRAGMA user_version=6;`);
      }
      if (version < 7) {
        this.db.exec(`CREATE TABLE IF NOT EXISTS assignment_reannouncements (request_id TEXT NOT NULL REFERENCES assignments(request_id), subscription_id TEXT NOT NULL REFERENCES subscriptions(id), count INTEGER NOT NULL DEFAULT 0, last_announced_at TEXT NOT NULL, PRIMARY KEY(request_id, subscription_id));
          PRAGMA user_version=7;`);
      }
      if (version < 8) {
        this.db.exec(`ALTER TABLE check_runs ADD COLUMN phase TEXT NOT NULL DEFAULT 'check';
          PRAGMA user_version=8;`);
      }
      if (version < 9) {
        this.db.exec(`CREATE TABLE IF NOT EXISTS messages (message_id TEXT PRIMARY KEY, text TEXT NOT NULL, text_sha256 TEXT NOT NULL, preview TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL, acknowledged_at TEXT);
          CREATE INDEX IF NOT EXISTS messages_pending ON messages(status,created_at);
          PRAGMA user_version=9;`);
      }
      if (version < 10) {
        this.db.exec(`CREATE TABLE IF NOT EXISTS t3_audit (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, call_id TEXT NOT NULL, subject TEXT NOT NULL, tool TEXT NOT NULL, args_summary TEXT NOT NULL, text_sha256 TEXT, text_preview TEXT, result_status TEXT NOT NULL, t3_ids TEXT NOT NULL DEFAULT '{}');
          CREATE INDEX IF NOT EXISTS t3_audit_at ON t3_audit(at);
          CREATE TRIGGER IF NOT EXISTS t3_audit_no_update BEFORE UPDATE ON t3_audit BEGIN SELECT RAISE(ABORT, 't3 audit is append-only'); END;
          CREATE TRIGGER IF NOT EXISTS t3_audit_no_delete BEFORE DELETE ON t3_audit BEGIN SELECT RAISE(ABORT, 't3 audit is append-only'); END;
          PRAGMA user_version=10;`);
      }
      if (version < 11) {
        this.db.exec(`CREATE TABLE notifications_new (id TEXT PRIMARY KEY, kind TEXT NOT NULL, request_id TEXT REFERENCES assignments(request_id), subscription_id TEXT, body TEXT, state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL DEFAULT 0, last_error TEXT, argv TEXT, created_at TEXT NOT NULL, attempt_started_at TEXT, attempt_id TEXT, last_reconciled_at TEXT, uncertain_reason TEXT, message_id TEXT REFERENCES messages(message_id));
          INSERT INTO notifications_new(id,kind,request_id,subscription_id,body,state,attempts,next_at,last_error,argv,created_at,attempt_started_at,attempt_id,last_reconciled_at,uncertain_reason)
            SELECT id,kind,request_id,subscription_id,body,state,attempts,next_at,last_error,argv,created_at,attempt_started_at,attempt_id,last_reconciled_at,uncertain_reason FROM notifications;
          DROP TABLE notifications;
          ALTER TABLE notifications_new RENAME TO notifications;
          CREATE INDEX notifications_due ON notifications(state,next_at);
          CREATE TABLE check_jobs (id TEXT PRIMARY KEY, request_id TEXT NOT NULL REFERENCES assignments(request_id), claim_id TEXT NOT NULL, check_id TEXT NOT NULL, diff_sha256 TEXT NOT NULL, status TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT, error TEXT, output_preview TEXT);
          CREATE INDEX check_jobs_request ON check_jobs(request_id,started_at);
          INSERT INTO check_jobs(id,request_id,claim_id,check_id,diff_sha256,status,started_at,finished_at)
            SELECT id,request_id,claim_id,check_id,COALESCE(diff_sha256,''),'completed',created_at,created_at FROM check_runs;
          PRAGMA user_version=11;`);
      }
      if (version < 12) {
        this.db.exec(`CREATE TABLE owner_notes (sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, request_id TEXT NOT NULL REFERENCES assignments(request_id), at TEXT NOT NULL, text TEXT NOT NULL);
          CREATE INDEX owner_notes_request ON owner_notes(request_id,sequence);
          CREATE TRIGGER owner_notes_no_update BEFORE UPDATE ON owner_notes BEGIN SELECT RAISE(ABORT, 'owner notes are append-only'); END;
          CREATE TRIGGER owner_notes_no_delete BEFORE DELETE ON owner_notes BEGIN SELECT RAISE(ABORT, 'owner notes are append-only'); END;
          PRAGMA user_version=12;`);
      }
      if (version < 13) {
        this.db.exec(`ALTER TABLE assignments ADD COLUMN review INTEGER NOT NULL DEFAULT 0;
          PRAGMA user_version=13;`);
      }
      if (version < 14) {
        this.db.exec(`CREATE TABLE worker_activity (subject TEXT PRIMARY KEY, last_call_at TEXT NOT NULL, last_list_pending_at TEXT);
          ALTER TABLE claims ADD COLUMN last_progress_at TEXT;
          ALTER TABLE claims ADD COLUMN last_claim_activity_at TEXT;
          ALTER TABLE claims ADD COLUMN last_seen_note_seq INTEGER NOT NULL DEFAULT 0;
          UPDATE claims SET last_claim_activity_at=claimed_at, last_seen_note_seq=COALESCE((SELECT max(sequence) FROM owner_notes n WHERE n.request_id=claims.request_id),0);
          ALTER TABLE assignment_reannouncements ADD COLUMN next_due_at INTEGER;
          CREATE TABLE alert_cursors (name TEXT PRIMARY KEY, value INTEGER NOT NULL);
          INSERT INTO alert_cursors(name,value) VALUES('denial_progress',COALESCE((SELECT max(id) FROM progress),0)),('denial_report',COALESCE((SELECT max(rowid) FROM reports),0));
          PRAGMA user_version=14;`);
      }
      if (version < 15) {
        // `waiting` is a durable reservation for one live owner long-poll.  It is
        // deliberately not a new delivery channel: a dropped connection releases
        // the row back to the ordinary T3 queue.
        this.db.exec(`PRAGMA user_version=15;`);
      }
      if (version < 16) {
        this.db.exec(`ALTER TABLE assignments ADD COLUMN delivery TEXT;
          UPDATE assignments SET delivery='t3:' || thread_id WHERE delivery IS NULL;
          PRAGMA user_version=16;`);
      }
      if (version < 17) {
        this.db.exec(`CREATE TABLE IF NOT EXISTS assignment_delivery_mutes (request_id TEXT PRIMARY KEY REFERENCES assignments(request_id), muted_at TEXT NOT NULL);
          PRAGMA user_version=17;`);
      }
      if (version < 18) {
        this.db.exec(`CREATE TABLE pr_preflights (request_id TEXT NOT NULL REFERENCES assignments(request_id), phase TEXT NOT NULL CHECK(phase IN ('submit','claim')), evidence TEXT NOT NULL, PRIMARY KEY(request_id,phase));
          PRAGMA user_version=18;`);
      }
      if (version < 19) {
        const hasPriority=this.db.prepare("SELECT 1 FROM pragma_table_info('assignments') WHERE name='priority'").get();
        if(!hasPriority) this.db.exec("ALTER TABLE assignments ADD COLUMN priority TEXT NOT NULL DEFAULT 'normal' CHECK(priority IN ('normal','background'))");
        this.db.exec(`CREATE INDEX IF NOT EXISTS assignments_pending_priority ON assignments(status,priority,created_at);
          PRAGMA user_version=19;`);
      }
      if (version < 20) {
        // Existing claims keep their claim_id at epoch 1 and stay active; the migration abandons nothing.
        const columns=new Set(this.db.prepare("SELECT name FROM pragma_table_info('claims')").all().map(x=>x.name));
        for(const [name,type] of [['epoch','INTEGER NOT NULL DEFAULT 1'],['state',"TEXT NOT NULL DEFAULT 'active' CHECK(state IN ('active','abandoned'))"],['abandoned_at','TEXT'],['abandon_reason','TEXT']])
          if(!columns.has(name)) this.db.exec(`ALTER TABLE claims ADD COLUMN ${name} ${type}`);
        this.db.exec('PRAGMA user_version=20;');
      }
      if (version < 21) {
        // Backfill runs once, inside this startup transaction, so a serving process never sees a half-filled table.
        this.db.exec(lifecycleSchema);
        backfillLifecycle(this.db);
        this.db.exec('PRAGMA user_version=21;');
      }
      if (version < 22) {
        // Who submitted a row and for which objective/revision; nullable, outside the payload and its hash. Old rows stay null
        // until `dalan backfill-objectives` posts a tuple the server can verify.
        const columns=new Set(this.db.prepare("SELECT name FROM pragma_table_info('assignments')").all().map(x=>x.name));
        for(const [name,type] of [['objective_key','TEXT'],['revision','TEXT'],['task_kind','TEXT'],['source',`TEXT CHECK(source IN (${objectiveSources.map(x=>`'${x}'`).join(',')}))`]])
          if(!columns.has(name)) this.db.exec(`ALTER TABLE assignments ADD COLUMN ${name} ${type}`);
        this.db.exec(`CREATE INDEX IF NOT EXISTS assignments_objective ON assignments(objective_key,created_at);
          PRAGMA user_version=22;`);
      }
      if (version < 23) {
        // covers: once the JSON list of items a per-item re-announce event charged, for refunds. Unused since the flat queue
        // re-wake (nothing is charged); kept so existing databases need no new migration. Always NULL on new rows.
        if(!this.db.prepare("SELECT 1 FROM pragma_table_info('notifications') WHERE name='covers'").get()) this.db.exec('ALTER TABLE notifications ADD COLUMN covers TEXT');
        this.db.exec('PRAGMA user_version=23;');
      }
      if (version < 24) {
        // wake_kind classifies availability event rows so re-wake reads assignment wake traffic without parsing bodies:
        // submit (an assignment's own event, also the old per-item re-announces), rewake, owner_note, message. NULL on
        // non-event rows. Partial indexes keep the per-tick re-wake queries independent of notification history.
        if(!this.db.prepare("SELECT 1 FROM pragma_table_info('notifications') WHERE name='wake_kind'").get()) this.db.exec("ALTER TABLE notifications ADD COLUMN wake_kind TEXT CHECK(wake_kind IN ('submit','rewake','owner_note','message'))");
        this.db.exec(`UPDATE notifications SET wake_kind=CASE WHEN message_id IS NOT NULL THEN 'message' WHEN body LIKE '%"title":"Owner note note\\_%' ESCAPE '\\' THEN 'owner_note' ELSE 'submit' END WHERE kind='event' AND wake_kind IS NULL;
          CREATE INDEX IF NOT EXISTS notifications_request_state ON notifications(request_id,state);
          CREATE INDEX IF NOT EXISTS notifications_wake_gate ON notifications(subscription_id,state) WHERE wake_kind IN ('submit','rewake');
          CREATE INDEX IF NOT EXISTS notifications_wake_time ON notifications(subscription_id,state,COALESCE(attempt_started_at,created_at)) WHERE wake_kind IN ('submit','rewake','owner_note');
          CREATE INDEX IF NOT EXISTS notifications_wake_latest ON notifications(request_id,subscription_id,created_at) WHERE wake_kind IN ('submit','rewake');
          PRAGMA user_version=24;`);
      }
      if (version < 25) {
        // Usage breaks (the worker stops calling tools, e.g. a platform usage limit): one row per break, the open row (until NULL)
        // is the current one; usage is the JSON snapshot of the 1h/6h/24h before since. worker_calls counts tool calls per
        // subject per minute (kept 48 h) for that snapshot and the throttle. break_notices makes the owner notice once per
        // break per target (a t3 thread, or one delivery=none request). Nothing existing changes: claims stay valid.
        this.db.exec(`CREATE TABLE IF NOT EXISTS dot_breaks (id INTEGER PRIMARY KEY AUTOINCREMENT, since TEXT NOT NULL, until TEXT, reason TEXT NOT NULL, source TEXT NOT NULL CHECK(source IN ('owner','inferred')), end_source TEXT CHECK(end_source IN ('tool_call','owner')), usage TEXT NOT NULL, last_probe_at TEXT, start_alerted_at TEXT, end_alerted_at TEXT, created_at TEXT NOT NULL);
          CREATE UNIQUE INDEX IF NOT EXISTS dot_breaks_one_active ON dot_breaks(COALESCE(until,'')) WHERE until IS NULL;
          CREATE TABLE IF NOT EXISTS worker_calls (subject TEXT NOT NULL, minute INTEGER NOT NULL, count INTEGER NOT NULL, PRIMARY KEY(subject,minute));
          CREATE INDEX IF NOT EXISTS worker_calls_minute ON worker_calls(minute);
          CREATE TABLE IF NOT EXISTS break_notices (break_id INTEGER NOT NULL REFERENCES dot_breaks(id), target TEXT NOT NULL, request_ids TEXT NOT NULL, notification_id TEXT, created_at TEXT NOT NULL, PRIMARY KEY(break_id,target));
          PRAGMA user_version=25;`);
      }
      if (version < 26) {
        // Response-byte accounting: worker_calls gains a tool dimension and the serialized MCP response bytes per subject,
        // tool and minute (kept 48 h). Rows from before keep their counts under tool 'unrecorded' with bytes NULL (never
        // measured); bytes is never NULL on a newer row. Nothing else changes: claims stay valid.
        this.db.exec(`CREATE TABLE worker_calls_v26 (subject TEXT NOT NULL, minute INTEGER NOT NULL, tool TEXT NOT NULL, count INTEGER NOT NULL DEFAULT 0, bytes INTEGER, PRIMARY KEY(subject,minute,tool));
          INSERT INTO worker_calls_v26(subject,minute,tool,count,bytes) SELECT subject,minute,'unrecorded',count,NULL FROM worker_calls;
          DROP TABLE worker_calls;
          ALTER TABLE worker_calls_v26 RENAME TO worker_calls;
          CREATE INDEX IF NOT EXISTS worker_calls_minute ON worker_calls(minute);
          PRAGMA user_version=26;`);
      }
      if (version < 27) {
        // Preparation expiry: valid_until mirrors the payload's (normalized ISO, NULL when absent or unparsable) so the sweep
        // reads an index; cancelled_reason says why a row was cancelled ('expired' by the sweep, NULL for an owner cancel).
        // Only open rows are backfilled; claims stay valid and nothing is cancelled here.
        const columns=new Set(this.db.prepare("SELECT name FROM pragma_table_info('assignments')").all().map(x=>x.name));
        for(const name of ['valid_until','cancelled_reason']) if(!columns.has(name)) this.db.exec(`ALTER TABLE assignments ADD COLUMN ${name} TEXT`);
        const set=this.db.prepare('UPDATE assignments SET valid_until=? WHERE request_id=?');
        for(const row of this.db.prepare("SELECT request_id,payload FROM assignments WHERE status IN ('queued','claimed') AND valid_until IS NULL").all()) { let v=null; try { v=validUntilOf(JSON.parse(row.payload)); } catch {} if(v) set.run(v,row.request_id); }
        this.db.exec(`CREATE INDEX IF NOT EXISTS assignments_expiry ON assignments(status,valid_until);
          PRAGMA user_version=27;`);
      }
      if (version < 28) {
        // Byte limits learned from a usage break: 70% of the bytes its ledger shows (1 h and 24 h before since). Only ever lower.
        this.db.exec(`CREATE TABLE IF NOT EXISTS learned_limits (name TEXT PRIMARY KEY CHECK(name IN ('response_bytes_per_hour','response_bytes_per_24h')), value INTEGER NOT NULL, break_id INTEGER, ledger_bytes INTEGER NOT NULL, at TEXT NOT NULL);
          PRAGMA user_version=28;`);
      }
      if (version < 29) {
        // learned_limits covers tool calls too (1 h and 24 h); the CHECK list cannot be altered in place, so rebuild.
        this.db.exec(`CREATE TABLE learned_limits_v29 (name TEXT PRIMARY KEY CHECK(name IN ('response_bytes_per_hour','response_bytes_per_24h','tool_calls_per_hour','tool_calls_per_24h')), value INTEGER NOT NULL, break_id INTEGER, ledger_bytes INTEGER NOT NULL, at TEXT NOT NULL);
          INSERT INTO learned_limits_v29 SELECT name,value,break_id,ledger_bytes,at FROM learned_limits;
          DROP TABLE learned_limits; ALTER TABLE learned_limits_v29 RENAME TO learned_limits;
          PRAGMA user_version=29;`);
      }
      if (version < 30) {
        // learned_limits covers claims too: 70% of the busiest rolling hour of claims in the 24 h before a break.
        this.db.exec(`CREATE TABLE learned_limits_v30 (name TEXT PRIMARY KEY CHECK(name IN ('response_bytes_per_hour','response_bytes_per_24h','tool_calls_per_hour','tool_calls_per_24h','claims_per_hour')), value INTEGER NOT NULL, break_id INTEGER, ledger_bytes INTEGER NOT NULL, at TEXT NOT NULL);
          INSERT INTO learned_limits_v30 SELECT name,value,break_id,ledger_bytes,at FROM learned_limits;
          DROP TABLE learned_limits; ALTER TABLE learned_limits_v30 RENAME TO learned_limits;
          PRAGMA user_version=30;`);
      }
      if (version < 31) {
        // The owner read a terminal row (any /get or /wait, peek included). Separate from the 'consumed' lifecycle event, which
        // consumers that count owner reads and peek reads must not create; only workspace eviction reads this column.
        const wcols=new Set(this.db.prepare("SELECT name FROM pragma_table_info('workspaces')").all().map(x=>x.name));
        if(!wcols.has('fetched_at')) this.db.exec('ALTER TABLE workspaces ADD COLUMN fetched_at TEXT');
        this.db.exec('PRAGMA user_version=31;');
      }
      if (version < 32) {
        // A queued request whose claim the worker's reviewer denied, as a worker note reported it (the denial never reaches the bridge).
        this.db.exec(`CREATE TABLE IF NOT EXISTS claim_denials (request_id TEXT PRIMARY KEY REFERENCES assignments(request_id), at TEXT NOT NULL, reported_in TEXT NOT NULL, capacity INTEGER NOT NULL, note TEXT NOT NULL);
          PRAGMA user_version=32;`);
      }
      if (version < 33) {
        // How often list_pending offered a claimable item without a claim, and when that made it skipped_by_worker.
        const cols=new Set(this.db.prepare("SELECT name FROM pragma_table_info('assignments')").all().map(x=>x.name));
        for(const [name,type] of [['listed_count','INTEGER NOT NULL DEFAULT 0'],['last_listed_at','TEXT'],['skipped_by_dot_at','TEXT']]) if(!cols.has(name)) this.db.exec(`ALTER TABLE assignments ADD COLUMN ${name} ${type}`);
        this.db.exec('PRAGMA user_version=33;');
      }
      if (version < 34) {
        // The signals behind skipped_by_worker: when an item last appeared in a list_pending answer, when it first sat in the
        // claimable window, and how many claims of items listed after it the worker made meanwhile.
        const cols=new Set(this.db.prepare("SELECT name FROM pragma_table_info('assignments')").all().map(x=>x.name));
        for(const [name,type] of [['last_seen_listed_at','TEXT'],['eligible_since','TEXT'],['passed_over','INTEGER NOT NULL DEFAULT 0']]) if(!cols.has(name)) this.db.exec(`ALTER TABLE assignments ADD COLUMN ${name} ${type}`);
        this.db.exec('PRAGMA user_version=34;');
      }
      if(version<35) {
        // The base build supported exactly one worker, 'dot'. Owner-created targets therefore are 'dot'. A subject-bearing
        // fact is 'dot' only when its persisted subject is allowed for this deployment; all other attribution is unknown.
        // Never infer identity from the new connection map, or from whoever holds the claim today.
        // The two target_worker columns are added with an empty default, then every row that exists at this point is set
        // to worker. A fresh database has no rows here, so its schema text and its rows never name worker; only a database that
        // held pre-35 rows gets 'dot', and only on those rows. Every insert names target_worker, so the default is never used.
        // Databases that already reached version 35 under the older step keep DEFAULT 'dot' in their stored schema text:
        // SQLite cannot change a column default without rebuilding the table. That is the only schema difference between
        // a fresh and an upgraded database.
        this.db.exec(`CREATE TABLE schema_migrations (identity TEXT PRIMARY KEY);
          INSERT INTO schema_migrations VALUES('s1v2-worker-facts-20261022');
          ALTER TABLE assignments ADD COLUMN target_worker TEXT NOT NULL DEFAULT '';
          ALTER TABLE messages ADD COLUMN target_worker TEXT NOT NULL DEFAULT '';
          UPDATE assignments SET target_worker='dot';
          UPDATE messages SET target_worker='dot';
          ALTER TABLE claims ADD COLUMN worker TEXT NOT NULL DEFAULT 'unknown';
          ALTER TABLE claims ADD COLUMN lane_key TEXT NOT NULL DEFAULT 'unknown';
          ALTER TABLE claims ADD COLUMN lane_scope TEXT NOT NULL DEFAULT 'subject';
          ALTER TABLE subscriptions ADD COLUMN worker TEXT NOT NULL DEFAULT 'unknown';
          ALTER TABLE subscriptions ADD COLUMN connection TEXT;
          ALTER TABLE reports ADD COLUMN worker TEXT NOT NULL DEFAULT 'unknown';
          ALTER TABLE progress ADD COLUMN worker TEXT NOT NULL DEFAULT 'unknown';
          ALTER TABLE claim_denials ADD COLUMN worker TEXT NOT NULL DEFAULT 'unknown';
          ALTER TABLE lifecycle_events ADD COLUMN worker TEXT NOT NULL DEFAULT 'unknown';
          ALTER TABLE artifacts ADD COLUMN client_artifact_id TEXT;
          UPDATE artifacts SET client_artifact_id=id WHERE kind='upload';
          CREATE UNIQUE INDEX artifacts_alias ON artifacts(request_id,client_artifact_id);
          DROP TRIGGER lifecycle_events_no_update;`);
        const subjects=this.allowedDotSubjects??this.db.prepare('SELECT subject FROM claims UNION SELECT principal FROM subscriptions UNION SELECT subject FROM worker_activity UNION SELECT subject FROM worker_calls').all().map(r=>r.subject);
        for(const subject of subjects) {
          this.db.prepare("UPDATE claims SET worker='dot',lane_key=subject WHERE subject=?").run(subject);
          this.db.prepare("UPDATE subscriptions SET worker='dot' WHERE principal=?").run(subject);
          this.db.prepare("UPDATE lifecycle_events SET worker='dot' WHERE actor=? OR actor='system' AND claim_id IN (SELECT claim_id FROM claims WHERE worker='dot')").run(`dot:${subject}`);
        }
        this.db.exec(`UPDATE reports SET worker=COALESCE((SELECT worker FROM claims c WHERE c.claim_id=reports.claim_id),'unknown');
          UPDATE progress SET worker=COALESCE((SELECT worker FROM claims c WHERE c.request_id=progress.request_id AND progress.created_at>=c.claimed_at),'unknown');
          UPDATE claim_denials SET worker=COALESCE((SELECT worker FROM claims c WHERE c.request_id=claim_denials.reported_in AND claim_denials.at>=c.claimed_at),'unknown');
          CREATE TRIGGER lifecycle_events_no_update BEFORE UPDATE ON lifecycle_events BEGIN SELECT RAISE(ABORT,'lifecycle events are append-only'); END;
          CREATE TABLE worker_activity_v35 (worker TEXT NOT NULL DEFAULT 'unknown',subject TEXT NOT NULL,last_call_at TEXT NOT NULL,last_list_pending_at TEXT,PRIMARY KEY(worker,subject));
          CREATE TABLE worker_calls_v35 (worker TEXT NOT NULL DEFAULT 'unknown',subject TEXT NOT NULL,minute INTEGER NOT NULL,tool TEXT NOT NULL,count INTEGER NOT NULL DEFAULT 0,bytes INTEGER,PRIMARY KEY(worker,subject,minute,tool));`);
        const known=new Set(subjects);
        for(const r of this.db.prepare('SELECT * FROM worker_activity').all()) this.db.prepare('INSERT INTO worker_activity_v35 VALUES(?,?,?,?)').run(known.has(r.subject)?'dot':'unknown',r.subject,r.last_call_at,r.last_list_pending_at);
        for(const r of this.db.prepare('SELECT * FROM worker_calls').all()) this.db.prepare('INSERT INTO worker_calls_v35 VALUES(?,?,?,?,?,?)').run(known.has(r.subject)?'dot':'unknown',r.subject,r.minute,r.tool,r.count,r.bytes);
        this.db.exec(`DROP TABLE worker_activity; ALTER TABLE worker_activity_v35 RENAME TO worker_activity;
          DROP TABLE worker_calls; ALTER TABLE worker_calls_v35 RENAME TO worker_calls;
          CREATE INDEX worker_calls_minute ON worker_calls(minute); PRAGMA user_version=35;`);
        for(const [table,column] of [['assignments','target_worker'],['messages','target_worker'],['claims','worker'],['claims','lane_scope'],['subscriptions','worker'],['subscriptions','connection'],['reports','worker'],['progress','worker'],['claim_denials','worker'],['worker_calls','worker'],['worker_activity','worker']])
          this.db.exec(`CREATE TRIGGER ${table}_${column}_immutable BEFORE UPDATE OF ${column} ON ${table} BEGIN SELECT RAISE(ABORT,'${table}.${column} is immutable'); END;`);
        this.db.exec("CREATE TRIGGER claims_lane_key_epoch BEFORE UPDATE OF lane_key ON claims WHEN NEW.epoch<=OLD.epoch OR NEW.lane_key<>CASE NEW.lane_scope WHEN 'subject' THEN NEW.subject ELSE NEW.worker END BEGIN SELECT RAISE(ABORT,'claim lane key is recorded per epoch'); END;");
      }
      // Earlier review builds of this same, unreleased migration stored a subscription lane. It is derived state,
      // not an attribution fact. Remove it on reopen too; the identity check above still rejects abandoned schemas.
      if(this.db.prepare("SELECT 1 FROM pragma_table_info('subscriptions') WHERE name='lane_key'").get())
        this.db.exec('DROP TRIGGER IF EXISTS subscriptions_lane_key_immutable; ALTER TABLE subscriptions DROP COLUMN lane_key;');
      if (version < 37) {
        // Per-job execution capability. Like target_worker it is a column, never payload, so payload hashes and retry identity do
        // not change. Every older row ran checks on the host, so the default is 'host'; a rollback to older code ignores the columns.
        // required_capabilities is a JSON list of capability names the host backend must declare verified, or NULL.
        // check_runs.evidence is the bridge-observed record of one host check (workspace.mjs buildEvidence); older rows have none.
        const has=(table,name)=>this.db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name=?`).get(name);
        if(!has('assignments','execution')) this.db.exec("ALTER TABLE assignments ADD COLUMN execution TEXT NOT NULL DEFAULT 'host'");
        if(!has('assignments','required_capabilities')) this.db.exec('ALTER TABLE assignments ADD COLUMN required_capabilities TEXT');
        if(!has('check_runs','evidence')) this.db.exec('ALTER TABLE check_runs ADD COLUMN evidence TEXT');
        this.db.exec('PRAGMA user_version=37;');
      }
      if (version < 38) {
        // Supervisor-verified stop: after each sandbox phase the bridge scans for what is left of it and records the answer here.
        // stop_verified is NULL until a phase ends, 1 while every ended phase was verified empty, 0 once any phase was not.
        const has=(table,name)=>this.db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name=?`).get(name);
        if(!has('check_jobs','stop_verified')) this.db.exec('ALTER TABLE check_jobs ADD COLUMN stop_verified INTEGER');
        if(!has('check_jobs','stop_evidence')) this.db.exec('ALTER TABLE check_jobs ADD COLUMN stop_evidence TEXT');
        this.db.exec('PRAGMA user_version=38;');
      }
      if (version < 39) {
        // Per-claim record of what the worker did on this assignment, so a silent drop can be read from the claim.
        const has=(table,name)=>this.db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name=?`).get(name);
        for(const [name,type] of [['tool_calls','INTEGER NOT NULL DEFAULT 0'],['last_tool','TEXT'],['last_tool_at','TEXT'],['last_tool_error','TEXT'],['first_workspace_tool_at','TEXT']])
          if(!has('claims',name)) this.db.exec(`ALTER TABLE claims ADD COLUMN ${name} ${type}`);
        this.db.exec('PRAGMA user_version=39;');
      }
      if (version < 40) {
        // When the owner read a cancelled row (get or wait, not a peek), so `dalan inbox` can list cancellations nobody has
        // seen. Finished rows use the 'consumed' lifecycle event. Rows cancelled before this column existed count as read.
        const has=(table,name)=>this.db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name=?`).get(name);
        if(!has('assignments','owner_read_at')) this.db.exec('ALTER TABLE assignments ADD COLUMN owner_read_at TEXT');
        this.db.exec("UPDATE assignments SET owner_read_at=cancelled_at WHERE status='cancelled' AND owner_read_at IS NULL; PRAGMA user_version=40;");
      }
      if (version < 41) {
        // Where an upload first came from. rebindClaim moves claim_id on every new epoch; origin_* never moves, so the owner can see
        // that a finish cites bytes an earlier epoch sealed. NULL on rows made before this column existed (origin unknown).
        const has=(table,name)=>this.db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name=?`).get(name);
        if(!has('artifacts','origin_claim_id')) this.db.exec('ALTER TABLE artifacts ADD COLUMN origin_claim_id TEXT');
        if(!has('artifacts','origin_epoch')) this.db.exec('ALTER TABLE artifacts ADD COLUMN origin_epoch INTEGER');
        this.db.exec('PRAGMA user_version=41;');
      }
      if (version < 42) {
        // Output a worker files after cancel. Audit only: apart from reports (results), one row per claim, size-bounded.
        // Reports with late=1 written before this table existed stay where they are.
        this.db.exec(`CREATE TABLE IF NOT EXISTS late_evidence (request_id TEXT NOT NULL REFERENCES assignments(request_id), claim_id TEXT NOT NULL, epoch INTEGER, worker TEXT NOT NULL, outcome TEXT NOT NULL, summary TEXT NOT NULL, result TEXT NOT NULL, full_sha256 TEXT NOT NULL, truncated INTEGER NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(request_id,claim_id));
          PRAGMA user_version=42;`);
      }
      if (version < 43) {
        // A stable claimant can have overlapping runs. Only one acquisition may retry an active claim.
        if(!this.db.prepare("SELECT 1 FROM pragma_table_info('claims') WHERE name='acquisition_id'").get()) this.db.exec('ALTER TABLE claims ADD COLUMN acquisition_id TEXT');
        this.db.exec('PRAGMA user_version=43;');
      }
      if (version < 44) {
        // What the owner decided about a finished result (accepted, applied, useful_no_change, useful_negative, not_useful) or the
        // stale sweep decided for them ('stale', actor system). Append-only: the latest row is the decision, the rest stay as history.
        this.db.exec(`CREATE TABLE IF NOT EXISTS decisions (id INTEGER PRIMARY KEY AUTOINCREMENT, request_id TEXT NOT NULL REFERENCES assignments(request_id), decision TEXT NOT NULL CHECK(decision IN ('accepted','applied','useful_no_change','useful_negative','not_useful','stale')), note TEXT, actor TEXT NOT NULL CHECK(actor IN ('owner','system')), via TEXT NOT NULL, at TEXT NOT NULL);
          CREATE INDEX IF NOT EXISTS decisions_request ON decisions(request_id,id);
          CREATE TRIGGER IF NOT EXISTS decisions_no_update BEFORE UPDATE ON decisions BEGIN SELECT RAISE(ABORT,'decisions are append-only'); END;
          CREATE TRIGGER IF NOT EXISTS decisions_no_delete BEFORE DELETE ON decisions BEGIN SELECT RAISE(ABORT,'decisions are append-only'); END;
          `);
        // Persist the existing read projection, not newly verified owner authority.
        // In particular, LIKE and actor='owner' deliberately match latestDecision;
        // an accepted reason saying 'applied' is still only an accepted projection.
        const explicit = new Set(this.db.prepare('SELECT DISTINCT request_id FROM decisions').all().map(r => r.request_id));
        // Lifecycle history may outlive its assignment; leave such rows untouched.
        // Only existing assignments can own durable decisions under the existing FK.
        const legacy = this.db.prepare("SELECT e.request_id,e.type,e.at,e.reason FROM lifecycle_events e JOIN assignments a ON a.request_id=e.request_id WHERE e.type='accepted' OR e.type='consumed' AND e.reason LIKE 'rejected%' ORDER BY e.id").all();
        const insert = this.db.prepare("INSERT INTO decisions(request_id,decision,note,actor,via,at) VALUES(?,?,?,'owner','legacy-projection',?)");
        for (const row of legacy) {
          if (!explicit.has(row.request_id)) insert.run(row.request_id, row.type === 'accepted' ? 'accepted' : 'not_useful', row.reason, row.at);
        }
        this.db.exec('PRAGMA user_version=44;');
      }
      if (version < 45) {
        // Add nullable validity-window provenance. Historical rows stay NULL because their origin is unknown.
        if(!this.db.prepare("SELECT 1 FROM pragma_table_info('assignments') WHERE name='valid_until_source'").get()) this.db.exec('ALTER TABLE assignments ADD COLUMN valid_until_source TEXT');
        this.db.exec('PRAGMA user_version=45;');
      }
      if(version<46) {
        const columns=new Set(this.db.prepare("SELECT name FROM pragma_table_info('notifications')").all().map(x=>x.name));
        for(const [name,type] of [['terminal_at','TEXT'],['terminal_reason','TEXT']]) if(!columns.has(name)) this.db.exec(`ALTER TABLE notifications ADD COLUMN ${name} ${type}`);
        this.db.exec(`CREATE TABLE IF NOT EXISTS uncertain_delivery_alerts(notification_id TEXT PRIMARY KEY,request_id TEXT,created_at TEXT NOT NULL,logged_at TEXT,published_at TEXT,reason TEXT NOT NULL);
          PRAGMA user_version=46;`);
      }
      if(version<47) {
        this.db.exec(`CREATE TABLE IF NOT EXISTS integration_candidates (
            candidate_id TEXT PRIMARY KEY,
            request_id TEXT NOT NULL,
            kind TEXT NOT NULL CHECK(kind IN ('patch','other')),
            linked_from TEXT REFERENCES integration_candidates(candidate_id),
            patch BLOB NOT NULL,
            patch_digest TEXT NOT NULL,
            patch_base_sha TEXT NOT NULL,
            target_sha TEXT NOT NULL,
            github_repo TEXT,
            created_at TEXT NOT NULL,
            CHECK(linked_from IS NULL OR linked_from<>candidate_id)
          );
          CREATE INDEX IF NOT EXISTS integration_candidates_request ON integration_candidates(request_id,created_at);
          CREATE TABLE IF NOT EXISTS integration_verifications (
            verification_id TEXT PRIMARY KEY,
            candidate_id TEXT NOT NULL REFERENCES integration_candidates(candidate_id),
            patch_digest TEXT NOT NULL,
            patch_base_sha TEXT NOT NULL,
            target_sha TEXT NOT NULL,
            target_ref TEXT NOT NULL,
            status TEXT NOT NULL CHECK(status IN ('verified','failed','conflict')),
            checks_json TEXT NOT NULL,
            error TEXT,
            recorded_at TEXT NOT NULL
          );
          CREATE INDEX IF NOT EXISTS integration_verifications_candidate ON integration_verifications(candidate_id,recorded_at);
          CREATE TRIGGER IF NOT EXISTS integration_candidates_no_update BEFORE UPDATE ON integration_candidates BEGIN SELECT RAISE(ABORT,'integration candidates are immutable'); END;
          CREATE TRIGGER IF NOT EXISTS integration_candidates_no_delete BEFORE DELETE ON integration_candidates BEGIN SELECT RAISE(ABORT,'integration candidates are immutable'); END;
          CREATE TRIGGER IF NOT EXISTS integration_verifications_no_update BEFORE UPDATE ON integration_verifications BEGIN SELECT RAISE(ABORT,'integration verifications are append-only'); END;
          CREATE TRIGGER IF NOT EXISTS integration_verifications_no_delete BEFORE DELETE ON integration_verifications BEGIN SELECT RAISE(ABORT,'integration verifications are append-only'); END;
          PRAGMA user_version=47;`);
      }
      if(version<48) {
        this.db.exec(`DROP TRIGGER IF EXISTS integration_verifications_no_update;
          DROP TRIGGER IF EXISTS integration_verifications_no_delete;
          ALTER TABLE integration_verifications RENAME TO integration_verifications_old;
          CREATE TABLE integration_verifications (
            verification_id TEXT PRIMARY KEY,
            candidate_id TEXT NOT NULL REFERENCES integration_candidates(candidate_id),
            patch_digest TEXT NOT NULL, patch_base_sha TEXT NOT NULL, target_sha TEXT NOT NULL,
            target_ref TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('verified','failed','conflict','skipped')),
            checks_json TEXT NOT NULL, error TEXT, recorded_at TEXT NOT NULL
          );
          INSERT INTO integration_verifications SELECT * FROM integration_verifications_old;
          DROP TABLE integration_verifications_old;
          CREATE INDEX integration_verifications_candidate ON integration_verifications(candidate_id,recorded_at);
          CREATE TRIGGER integration_verifications_no_update BEFORE UPDATE ON integration_verifications BEGIN SELECT RAISE(ABORT,'integration verifications are append-only'); END;
          CREATE TRIGGER integration_verifications_no_delete BEFORE DELETE ON integration_verifications BEGIN SELECT RAISE(ABORT,'integration verifications are append-only'); END;
          PRAGMA user_version=48;`);
      }
      if(version<49) {
        this.db.exec(`DROP TRIGGER IF EXISTS integration_verifications_no_update;
          DROP TRIGGER IF EXISTS integration_verifications_no_delete;
          ALTER TABLE integration_verifications RENAME TO integration_verifications_old;
          CREATE TABLE integration_verifications (
            verification_id TEXT PRIMARY KEY,
            candidate_id TEXT NOT NULL REFERENCES integration_candidates(candidate_id),
            patch_digest TEXT NOT NULL, patch_base_sha TEXT NOT NULL, target_sha TEXT NOT NULL,
            target_ref TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('verified','failed','conflict','skipped','owner_approval_required')),
            checks_json TEXT NOT NULL, error TEXT, recorded_at TEXT NOT NULL
          );
          INSERT INTO integration_verifications SELECT * FROM integration_verifications_old;
          DROP TABLE integration_verifications_old;
          CREATE INDEX integration_verifications_candidate ON integration_verifications(candidate_id,recorded_at);
          CREATE TRIGGER integration_verifications_no_update BEFORE UPDATE ON integration_verifications BEGIN SELECT RAISE(ABORT,'integration verifications are append-only'); END;
          CREATE TRIGGER integration_verifications_no_delete BEFORE DELETE ON integration_verifications BEGIN SELECT RAISE(ABORT,'integration verifications are append-only'); END;
          PRAGMA user_version=49;`);
      }
      if(version<50) {
        // Legacy alert timestamps do not prove that a configured publisher accepted a notice.
        for(const [table,column] of [['alert_episodes','attention_sent_at'],['dot_breaks','alert_first_observed_at'],['dot_breaks','attention_published_at']]) {
          if(!this.db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name=?`).get(column))this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`);
        }
        this.db.exec('PRAGMA user_version=50;');
      }
      // Version 51 fences older servers before they can write plaintext to encrypted AS state.
      if(version<51) this.db.exec('PRAGMA user_version=51;');
      if(version<52 && !this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='subscription_storage_meta'").get()) {
        this.db.exec('CREATE TABLE subscription_storage_meta (id INTEGER PRIMARY KEY CHECK(id=1), state TEXT NOT NULL, verifier TEXT NOT NULL); DROP TRIGGER subscriptions_connection_immutable');
        for (const sub of this.db.prepare('SELECT id,secret,connection FROM subscriptions').all()) {
          if (sub.connection !== null) { try { JSON.parse(sub.connection); } catch { throw new Error('legacy subscription connection is invalid'); } }
          this.db.prepare('UPDATE subscriptions SET secret=?,connection=? WHERE id=?').run(this.sealSubscription(sub.id, 'secret', sub.secret), sub.connection === null ? null : this.sealSubscription(sub.id, 'connection', sub.connection), sub.id);
        }
        this.db.exec("CREATE TRIGGER subscriptions_connection_immutable BEFORE UPDATE OF connection ON subscriptions BEGIN SELECT RAISE(ABORT,'subscriptions.connection is immutable'); END");
        this.db.prepare("INSERT INTO subscription_storage_meta VALUES(1,'cleanup',?)").run(this.subscriptionCodec.seal('dot-bridge subscriptions v1', 'verifier'));
      }
      if(version<52) {
        this.validateSubscriptionStorage();
        this.db.exec('PRAGMA user_version=52;');
      }
      if(version<53) {
        // Pre-migration grants inherit the configured duration once.
        const columns=new Set(this.db.prepare("SELECT name FROM pragma_table_info('claims')").all().map(row=>row.name));
        if(!columns.has('lease_ms')) this.db.exec('ALTER TABLE claims ADD COLUMN lease_ms INTEGER');
        this.db.prepare('UPDATE claims SET lease_ms=? WHERE lease_ms IS NULL').run(this.limits.leaseMs);
        this.db.exec('PRAGMA user_version=53;');
      }
      if(version<54) this.db.exec(`CREATE TABLE IF NOT EXISTS owner_submit_commands(request_id TEXT PRIMARY KEY REFERENCES assignments(request_id), key_digest TEXT NOT NULL, intent_digest TEXT NOT NULL, receipt TEXT NOT NULL, owner_hash TEXT NOT NULL);
        PRAGMA user_version=54;`);
      if(version<55) this.db.exec(`CREATE TABLE job_questions (
        request_id TEXT NOT NULL REFERENCES assignments(request_id), question_id TEXT NOT NULL,
        claim_id TEXT NOT NULL, epoch INTEGER NOT NULL, worker TEXT NOT NULL, subject TEXT NOT NULL,
        text TEXT NOT NULL, asked_at TEXT NOT NULL, answer TEXT, answered_at TEXT, consumed_at TEXT,
        PRIMARY KEY(request_id,question_id));
        CREATE TABLE question_answer_wakes (
          notification_id TEXT PRIMARY KEY REFERENCES notifications(id),
          request_id TEXT NOT NULL, question_id TEXT NOT NULL, epoch INTEGER NOT NULL);
        PRAGMA user_version=55;`);
      if(version<56) {
        migrateClaimCommands(this.db);
        this.db.exec(`CREATE TABLE protocol_jobs(request_id TEXT PRIMARY KEY REFERENCES assignments(request_id),settings TEXT NOT NULL);
          CREATE TABLE protocol_events(request_id TEXT NOT NULL REFERENCES assignments(request_id),seq INTEGER NOT NULL,event_type TEXT NOT NULL,at TEXT NOT NULL,epoch INTEGER NOT NULL,revision INTEGER NOT NULL,state TEXT NOT NULL,details TEXT NOT NULL,PRIMARY KEY(request_id,seq));
          ALTER TABLE claims ADD COLUMN lease_deadline_at TEXT;
          PRAGMA user_version=56;`);
        migrateArtifactJournal(this.db);
        migrateResultBindings(this.db);
        migrateJobRetention(this.db);
        migrateProtocolOwnerWaiters(this.db);
      }
      if(version<57) {
        migrateProtocolDelivery(this.db);
        migrateProtocolStopObserver(this.db);
        this.db.exec('PRAGMA user_version=57');
      }
      if(version<58) this.db.exec(`CREATE TABLE submit_supersedes(
        request_id TEXT PRIMARY KEY REFERENCES assignments(request_id),
        target_id TEXT NOT NULL UNIQUE REFERENCES assignments(request_id),
        created_at TEXT NOT NULL,
        CHECK(request_id<>target_id));
        PRAGMA user_version=58;`);
      if(version<59) {
        // Preparation-expiry requeues: how many times a learned deadline was refreshed. Existing rows default to 0, i.e. a
        // full retry budget; no deadline is retimed here and claims stay valid.
        if(!this.db.prepare("SELECT 1 FROM pragma_table_info('assignments') WHERE name='expiry_requeues'").get()) this.db.exec('ALTER TABLE assignments ADD COLUMN expiry_requeues INTEGER NOT NULL DEFAULT 0');
        this.db.exec('PRAGMA user_version=59;');
      }
      if(version<60) {
        this.db.exec(
          "CREATE TABLE IF NOT EXISTS destination_approvals(request_id TEXT PRIMARY KEY REFERENCES assignments(request_id) ON DELETE CASCADE,revision TEXT NOT NULL,snapshot TEXT NOT NULL,actor TEXT NOT NULL,approved_at TEXT NOT NULL);"+
          "CREATE TRIGGER IF NOT EXISTS destination_approvals_immutable BEFORE UPDATE ON destination_approvals BEGIN SELECT RAISE(ABORT,'destination approval is immutable'); END;"+
          "CREATE TRIGGER IF NOT EXISTS destination_approvals_no_delete BEFORE DELETE ON destination_approvals WHEN EXISTS(SELECT 1 FROM assignments WHERE request_id=OLD.request_id) BEGIN SELECT RAISE(ABORT,'destination approval is immutable'); END;"+
          "CREATE TABLE IF NOT EXISTS destination_blocks(request_id TEXT PRIMARY KEY REFERENCES assignments(request_id) ON DELETE CASCADE,body TEXT NOT NULL);");
        if(!this.db.prepare("SELECT 1 FROM pragma_table_info('claims') WHERE name='destination_revision'").get()) this.db.exec('ALTER TABLE claims ADD COLUMN destination_revision TEXT');
        this.db.exec('PRAGMA user_version=60;');
      }
      if(version<61) {
        // The built-in connection a grant was given to. NULL means unknown (older grants) or external OAuth; the
        // column is never inferred from the current live set.
        if(!this.db.prepare("SELECT 1 FROM pragma_table_info('claims') WHERE name='connection_id'").get()) this.db.exec('ALTER TABLE claims ADD COLUMN connection_id TEXT');
        this.db.exec('PRAGMA user_version=61;');
      }
      if(version<62) {
        if(!this.db.prepare("SELECT 1 FROM pragma_table_info('claims') WHERE name='lease_boot_id'").get()) this.db.exec('ALTER TABLE claims ADD COLUMN lease_boot_id TEXT');
        if(!this.db.prepare("SELECT 1 FROM pragma_table_info('claims') WHERE name='lease_deadline_monotonic_ms'").get()) this.db.exec('ALTER TABLE claims ADD COLUMN lease_deadline_monotonic_ms REAL');
        this.db.exec('PRAGMA user_version=62;');
      }
      if(version<63) {
        // The owner-managed tool registry: tools, per-worker grants, an argument-free audit log, and a durable outbox
        // for messages a handler could not deliver yet.
        this.db.exec(`CREATE TABLE IF NOT EXISTS registered_tools (name TEXT PRIMARY KEY, description TEXT NOT NULL, input_schema TEXT NOT NULL, class TEXT NOT NULL CHECK(class IN ('read','write')), handler TEXT NOT NULL, schema_hash TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS tool_grants (tool TEXT NOT NULL REFERENCES registered_tools(name) ON DELETE CASCADE, worker TEXT NOT NULL, granted_at TEXT NOT NULL, PRIMARY KEY(tool,worker));
          CREATE TABLE IF NOT EXISTS tool_registry_log (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, kind TEXT NOT NULL, tool TEXT, worker TEXT, args_digest TEXT, outcome TEXT NOT NULL, schema_hash TEXT);
          CREATE TABLE IF NOT EXISTS tool_outbox (id INTEGER PRIMARY KEY AUTOINCREMENT, tool TEXT NOT NULL, worker TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, created_at TEXT NOT NULL, sent_at TEXT, thread_id TEXT NOT NULL DEFAULT '');
          PRAGMA user_version=63;`);
      }
      // Registry hardening, still schema 63 (unreleased). Idempotent, so a database already at 63 gains the tables.
      // tool_idempotency keeps one outcome per (worker, tool, key) for seven days, and a pending row holds a lease; tool_post_log is the argument-free
      // record of every t3_post attempt (message kind and outcome, never text); tool_registry_meta holds the
      // monotonic registry version.
      this.db.exec(`CREATE TABLE IF NOT EXISTS tool_idempotency (worker TEXT NOT NULL, tool TEXT NOT NULL, key TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('pending','done')), outcome TEXT, created_at TEXT NOT NULL, lease_expires_at TEXT, completed_at TEXT, PRIMARY KEY(worker,tool,key));
        CREATE TABLE IF NOT EXISTS tool_post_log (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, tool TEXT NOT NULL, worker TEXT NOT NULL, message_kind TEXT NOT NULL, outcome TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS tool_post_log_tool_at ON tool_post_log(tool, at);
        CREATE TABLE IF NOT EXISTS tool_registry_meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL);`);
      // lease_expires_at: a pending row holds a lease; a NULL lease (older build) counts as expired.
      if(!this.db.prepare("SELECT 1 FROM pragma_table_info('tool_idempotency') WHERE name='lease_expires_at'").get()) this.db.exec('ALTER TABLE tool_idempotency ADD COLUMN lease_expires_at TEXT');
      // completed_at: when the result was stored; the seven-day retention counts from it (NULL falls back to created_at).
      if(!this.db.prepare("SELECT 1 FROM pragma_table_info('tool_idempotency') WHERE name='completed_at'").get()) this.db.exec('ALTER TABLE tool_idempotency ADD COLUMN completed_at TEXT');
      if(!this.db.prepare("SELECT 1 FROM pragma_table_info('tool_outbox') WHERE name='idempotency_key'").get()) this.db.exec('ALTER TABLE tool_outbox ADD COLUMN idempotency_key TEXT');
      // args_digest: sha256 of kind+text, so a reused idempotency key with other content is refused (NULL on older rows).
      if(!this.db.prepare("SELECT 1 FROM pragma_table_info('tool_outbox') WHERE name='args_digest'").get()) this.db.exec('ALTER TABLE tool_outbox ADD COLUMN args_digest TEXT');
      // uncertain_at: a post failed in a way that may still have delivered it; the timer never retries such a row.
      if(!this.db.prepare("SELECT 1 FROM pragma_table_info('tool_outbox') WHERE name='uncertain_at'").get()) this.db.exec('ALTER TABLE tool_outbox ADD COLUMN uncertain_at TEXT');
      if(version<65) {
        // Neutral names for the break table and the skip marker. They were named after the first worker. RENAME keeps the
        // data, the index, and the break_notices foreign key (SQLite rewrites the reference in the child table).
        // Roll back only from the backup taken before this upgrade: older code looks for the old names.
        // Steps 63 and 64 are reserved for migrations that are merged before this one.
        if(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='dot_breaks'").get()) this.db.exec('ALTER TABLE dot_breaks RENAME TO worker_breaks;');
        if(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='dot_breaks_one_active'").get()) this.db.exec('DROP INDEX dot_breaks_one_active; CREATE UNIQUE INDEX IF NOT EXISTS worker_breaks_one_active ON worker_breaks(COALESCE(until,\'\')) WHERE until IS NULL;');
        if(this.db.prepare("SELECT 1 FROM pragma_table_info('assignments') WHERE name='skipped_by_dot_at'").get()) this.db.exec('ALTER TABLE assignments RENAME COLUMN skipped_by_dot_at TO skipped_at;');
        this.db.exec('PRAGMA user_version=65;');
      }
      if(version<66) { migratePullQueue(this.db); this.db.exec('PRAGMA user_version=66;'); }
      if(version<67) {
        // What a question asks for. Every row that exists now is a clarification, the only kind before this step.
        // A historical fixture that dropped the post-54 tables has no job_questions to alter; every real database has one.
        if(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='job_questions'").get()&&!this.db.prepare("SELECT 1 FROM pragma_table_info('job_questions') WHERE name='purpose'").get()) this.db.exec("ALTER TABLE job_questions ADD COLUMN purpose TEXT NOT NULL DEFAULT 'clarification' CHECK(purpose IN ('clarification','human_decision','authentication','tool_permission'))");
        this.db.exec('PRAGMA user_version=67;');
      }
      if(version<68) {
        // The parent generation a destination recorded when the job was submitted. One opaque string: the destination
        // module writes it (capture) and reads it (readGeneration); the Store never parses it. NULL means none was recorded
        // (older rows, delivery none, policy-queue jobs).
        if(!this.db.prepare("SELECT 1 FROM pragma_table_info('assignments') WHERE name='parent_generation'").get()) this.db.exec('ALTER TABLE assignments ADD COLUMN parent_generation TEXT');
        // The kind a notification had before a held parent moved it into the wait queue. Set only by holdDelivery.
        if(!this.db.prepare("SELECT 1 FROM pragma_table_info('notifications') WHERE name='held_kind'").get()) this.db.exec('ALTER TABLE notifications ADD COLUMN held_kind TEXT');
        this.db.exec('PRAGMA user_version=68;');
      }
      if(version<69) {
        if(!this.db.prepare("SELECT 1 FROM pragma_table_info('tool_grants') WHERE name='scope'").get()) this.db.exec('ALTER TABLE tool_grants ADD COLUMN scope TEXT');
        this.db.exec('PRAGMA user_version=69;');
      }
      if(version<70) {
        this.db.exec(`CREATE TABLE IF NOT EXISTS relationships (relationship_id TEXT PRIMARY KEY, my_roles TEXT NOT NULL, counterpart_ref TEXT NOT NULL, pattern TEXT NOT NULL CHECK(pattern IN ('outbound_only','service_native','controllable')), continuity TEXT NOT NULL CHECK(continuity IN ('retained_native','checkpoint_replay','reconstructed_explicit_context','new_work','inbox_only','unknown')), onward TEXT NOT NULL CHECK(onward IN ('none','attenuated')), inbound_grant_ref TEXT, created_at TEXT NOT NULL, ended_at TEXT);`);
        if(!this.db.prepare("SELECT 1 FROM pragma_table_info('assignments') WHERE name='relationship_id'").get()) this.db.exec('ALTER TABLE assignments ADD COLUMN relationship_id TEXT REFERENCES relationships(relationship_id)');
        this.db.exec('PRAGMA user_version=70;');
      }
      if(version<71) {
        // A correction links to the job it revises (C1). The link cancels nothing: the prior job runs to its own terminal state,
        // and its result is judged against this table when the owner decides. input_revision copies meta.revision of the
        // correction when it sent one. 71 follows C3 (69) and C2 (70) on main; renumbering at merge changes this
        // line, the user_version below and SUPPORTED_SCHEMA_VERSION.
        this.db.exec(`CREATE TABLE IF NOT EXISTS job_revisions(
          request_id TEXT PRIMARY KEY REFERENCES assignments(request_id),
          prior_id TEXT NOT NULL REFERENCES assignments(request_id),
          input_revision TEXT,
          at TEXT NOT NULL,
          CHECK(request_id<>prior_id));
          CREATE INDEX IF NOT EXISTS job_revisions_prior ON job_revisions(prior_id);
          -- A patch is applied in two phases so that no decision is recorded before the effect: 'applying' reserves it (the
          -- stale check is made here), the CLI writes the patch, then 'confirmed' records the decision or 'released' gives it up.
          -- A row left in 'applying' is an apply that may or may not have happened. attempt is the fencing token of the run that
          -- holds the reservation: every reserve mints a new one, and a confirm or release must present the current one.
          CREATE TABLE IF NOT EXISTS apply_reservations(
            request_id TEXT PRIMARY KEY REFERENCES assignments(request_id),
            state TEXT NOT NULL CHECK(state IN ('applying','confirmed','released')),
            reserved_at TEXT NOT NULL,
            resolved_at TEXT,
            reason TEXT,
            attempt TEXT);
          PRAGMA user_version=71;`);
      }
      if(version<72) {
        // Typed control events: wake_held and the control vocabulary join the lifecycle types, and each event may carry the
        // scope it acted on and an outcome. See addControlColumns for the table rebuild.
        addControlColumns(this.db);
        this.db.exec('PRAGMA user_version=72;');
      }
      if(version<73) {
        const columns=new Set(this.db.prepare('PRAGMA table_info(assignments)').all().map(row=>row.name));
        for(const name of ['delivery_adapter','delivery_address','delivery_adapter_version'])
          if(!columns.has(name))this.db.exec('ALTER TABLE assignments ADD COLUMN '+name+' TEXT');
        // Older custom/invalid rows have no historical version evidence. Keep their tuple unknown. A t3: row is filled only
        // when its address is a valid T3 thread id (destinations/index.mjs validT3ThreadId), so the tuple never names a bad thread.
        this.db.exec("UPDATE assignments SET delivery_adapter=CASE WHEN delivery='none' THEN 'none' ELSE 't3' END, delivery_address=CASE WHEN delivery='none' THEN NULL ELSE substr(delivery,4) END, delivery_adapter_version='1' WHERE delivery_adapter IS NULL AND (delivery='none' OR (substr(delivery,1,3)='t3:' AND length(substr(delivery,4)) BETWEEN 8 AND 1024 AND substr(delivery,4) NOT GLOB '*[^A-Za-z0-9._:%-]*')); PRAGMA user_version=73;");
      }
      if(version<74) {
        if(!this.db.prepare("SELECT 1 FROM pragma_table_info('assignments') WHERE name='caller_waiting'").get())
          this.db.exec('ALTER TABLE assignments ADD COLUMN caller_waiting INTEGER CHECK(caller_waiting IN (0,1))');
        this.db.exec('PRAGMA user_version=74;');
      }
      // Schema 74 already shipped with a different change, so the follow-link table takes the next number.
      if(version<75) this.db.exec(`CREATE TABLE IF NOT EXISTS job_follows(
        request_id TEXT PRIMARY KEY REFERENCES assignments(request_id),
        prior_id TEXT NOT NULL REFERENCES assignments(request_id),
        at TEXT NOT NULL
      ); PRAGMA user_version=75;`);
      if(version<76) { migrateLocalAttachments(this.db); this.db.exec('PRAGMA user_version=76;'); }
      if(version<77) {
        if(!this.db.prepare("SELECT 1 FROM pragma_table_info('claims') WHERE name='last_successful_work_at'").get())
          this.db.exec('ALTER TABLE claims ADD COLUMN last_successful_work_at TEXT');
        this.db.exec('PRAGMA user_version=77;');
      }
      if(version<78) {
        if(!this.db.prepare("SELECT 1 FROM pragma_table_info('assignments') WHERE name='reserve_hold'").get())
          this.db.exec(`
            ALTER TABLE assignments ADD COLUMN reserve_hold INTEGER NOT NULL DEFAULT 0 CHECK(reserve_hold IN (0,1));
            UPDATE assignments SET reserve_hold=1 WHERE status='queued' AND caller_waiting=1;`);
        this.db.exec('PRAGMA user_version=78;');
      }
      if(version<79) { migrateDelegatedResults(this.db); this.db.exec('PRAGMA user_version=79;'); }
      if(version<80) { migrateDelegatedReceipts(this.db); this.db.exec('PRAGMA user_version=80;'); }
      if(version<81) { migrateFrozenRequirements(this.db); this.db.exec('PRAGMA user_version=81;'); }
      if(version<82) { migrateDispatchDeadlines(this.db); this.db.exec('PRAGMA user_version=82;'); }
      // An added index for each worker's newest pickups, also for databases already past schema 82. An older binary ignores it.
      this.db.exec("CREATE INDEX IF NOT EXISTS pickup_taken_worker ON pickup_deadlines(worker,closed_at) WHERE closed_reason='claimed'");
      // Decision attribution, additive on schema 82 like the registry rules below: who made each decision
      // (person/agent/policy) and the digest of the exact result it judged. Rows from before keep NULL for both.
      if(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='decisions'").get()) {
        const has=(name)=>this.db.prepare("SELECT 1 FROM pragma_table_info('decisions') WHERE name=?").get(name);
        if(!has('actor_kind')) this.db.exec("ALTER TABLE decisions ADD COLUMN actor_kind TEXT CHECK(actor_kind IN ('person','agent','policy'))");
        if(!has('result_digest')) this.db.exec('ALTER TABLE decisions ADD COLUMN result_digest TEXT');
      }
      // An added table: an older binary opens it and ignores it.
      if(version<83) { migrateHeldFollowups(this.db); this.db.exec('PRAGMA user_version=83;'); }
      if(version<84) {
        if(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='job_questions'").get()) {
          if(!this.db.prepare("SELECT 1 FROM pragma_table_info('job_questions') WHERE name='answer_digest'").get())
            this.db.exec('ALTER TABLE job_questions ADD COLUMN answer_digest TEXT');
          // Bounded pages in rowid order, so each read holds at most 500 answers and the walk always moves forward.
          const pending=this.db.prepare('SELECT rowid AS id,answer FROM job_questions WHERE rowid>? AND answer IS NOT NULL AND answer_digest IS NULL ORDER BY rowid LIMIT 500');
          const save=this.db.prepare('UPDATE job_questions SET answer_digest=? WHERE rowid=?');
          for(let after=0,batch;(batch=pending.all(after)).length;after=batch.at(-1).id) for(const row of batch) save.run(hash(row.answer),row.id);
          this.db.exec(`CREATE TRIGGER IF NOT EXISTS job_question_answer_set_once
            BEFORE UPDATE OF answer,answered_at,answer_digest ON job_questions
            WHEN (OLD.answer IS NOT NULL AND NEW.answer IS NOT OLD.answer)
              OR (OLD.answered_at IS NOT NULL AND NEW.answered_at IS NOT OLD.answered_at)
              OR (OLD.answer_digest IS NOT NULL AND NEW.answer_digest IS NOT OLD.answer_digest)
              OR (NEW.answer IS NOT NULL AND NEW.answered_at IS NOT NULL AND NEW.answer_digest IS NULL)
            BEGIN SELECT RAISE(ABORT, 'question answers are set once'); END;`);
        }
        this.db.exec('PRAGMA user_version=84;');
      }
      // v3 T10: the MCP transport session each claim was granted on (NULL when not observed). Additive.
      if(version<85) { migrateTransportSessions(this.db); this.db.exec('PRAGMA user_version=85;'); }
      // An added table: the owner's receipt that a result was used on a commit of theirs. An older binary ignores it.
      if(version<86) { migrateOwnerUseReceipts(this.db); this.db.exec('PRAGMA user_version=86;'); }
      // v3 W3: one durable record per publication (intent, stages, claim, deadlines, observations). Additive.
      if(version<87) { migratePublicationOperations(this.db); this.db.exec('PRAGMA user_version=87;'); }
      // v3 W1.3: the protected-write triggers on claims and the W1 charge tables call a function only this Store registers.
      // An older binary does not register it and would fail every claim write, so the schema number refuses it (the triggers
      // themselves are installed on every open, below, after every table they name exists).
      if(version<88) this.db.exec('PRAGMA user_version=88;');
      // This wave rebuilds tables on a database that was already at 88 (w1_pools, settlement_incidents, the w2_return_binding trigger, new
      // w1_debt_reviews columns). The number refuses an older binary, and makes the open take the sealed pre-upgrade copy and witness checkpoint first.
      if(version<89) this.db.exec('PRAGMA user_version=89;');
      // r091-b6: the durable candidate-cleanup record a job delete writes in its own transaction (src/job-delete.mjs). The number
      // refuses an older binary, whose delete would blank the result without writing the record, and makes the open take the
      // sealed pre-upgrade copy and witness checkpoint first.
      migrateDeletedCandidateCleanup(this.db); // Includes the additive path index for existing schema 90.
      if(version<90) this.db.exec('PRAGMA user_version=90;');
      // No query uses this index any more, and every call of a worker had to keep it up to date. An older binary makes it again.
      this.db.exec('DROP INDEX IF EXISTS claims_active_sweep_order');
      // Additive columns are ignored by an older binary. The typed predecessor
      // still classifies structured reports; binaries before it fall back to the stored prose.
      if(!this.db.prepare("SELECT 1 FROM pragma_table_info('reports') WHERE name='failure_type'").get())
        this.db.exec('ALTER TABLE reports ADD COLUMN failure_type TEXT');
      if(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='late_evidence'").get()) {
        if(!this.db.prepare("SELECT 1 FROM pragma_table_info('late_evidence') WHERE name='failure_type'").get())
          this.db.exec('ALTER TABLE late_evidence ADD COLUMN failure_type TEXT');
        if(!this.db.prepare("SELECT 1 FROM pragma_table_info('late_evidence') WHERE name='full_fields_v2_sha256'").get())
          this.db.exec('ALTER TABLE late_evidence ADD COLUMN full_fields_v2_sha256 TEXT');
      }
      // Additive response ledger. An intent commits before the tool dispatch;
      // byte aggregation and recording the exact receipt commit together.
      this.db.exec(`CREATE TABLE IF NOT EXISTS worker_response_meters (
        call_id TEXT PRIMARY KEY,worker TEXT NOT NULL,subject TEXT NOT NULL,tool TEXT NOT NULL,
        minute INTEGER NOT NULL, bytes INTEGER CHECK(bytes IS NULL OR bytes>=0)
      );
      CREATE INDEX IF NOT EXISTS worker_response_meters_incomplete ON worker_response_meters(worker,minute) WHERE bytes IS NULL;
      CREATE INDEX IF NOT EXISTS worker_response_meters_minute ON worker_response_meters(minute);`);
      // Additive registry retention rules also apply to databases already at schema 82.
      // Optional per-grant expiry: NULL keeps a grant open-ended, so existing grants never end.
      if(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='tool_grants'").get()&&!this.db.prepare("SELECT 1 FROM pragma_table_info('tool_grants') WHERE name='expires_at'").get()) this.db.exec('ALTER TABLE tool_grants ADD COLUMN expires_at TEXT');
      this.db.exec(`CREATE TABLE IF NOT EXISTS worker_authority_fences(
        request_id TEXT PRIMARY KEY REFERENCES assignments(request_id) ON DELETE CASCADE,
        worker TEXT NOT NULL, revoked_at TEXT NOT NULL
      );
      CREATE TRIGGER IF NOT EXISTS worker_authority_fence_immutable BEFORE UPDATE ON worker_authority_fences
      BEGIN SELECT RAISE(ABORT,'worker authority fence is immutable'); END;`);
      // A grant row carries the id of its issuance audit row; a revoke retains it after the grant is gone.
      // NULL is deliberately not backfilled: old records cannot identify the grant that was revoked.
      for(const [table,column,type] of [['tool_grants','grant_id','INTEGER'],['tool_registry_log','grant_id','INTEGER'],['tool_registry_log','request_id','TEXT']]) {
        if(!this.db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name=?`).get(column))
          this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
      }
      migrateOutcomeStages(this.db);
      migrateDelegatedVerificationAttempts(this.db);
      migrateFrozenPublication(this.db);
      migrateSuccessorCapacity(this.db);
      migratePublicationBinding(this.db);
      migrateLentSnapshotRetention(this.db);
      migrateLocalAttachmentRoute(this.db);
      migrateLocalAttachmentVerifications(this.db);
      migrateW2ReturnJournal(this.db);
      migrateJobDeletion(this.db);
      migrateW1Exchanges(this.db);
      migrateW2InboxPositions(this.db);
      migrateW2OwnerPolicy(this.db);
      migrateW2Installation(this.db);
      migrateW2Effects(this.db);
      migrateW2ClarifyAuthority(this.db);
      backfillAttentionReceipts(this.db,Date.now());
      migrateW2HostReceipt(this.db);
      migrateQuestionParks(this.db);
      migrateRequesterAllowance(this.db);
      // Additive pickup evidence columns and notice episodes; an older binary ignores them.
      migratePickupEvidence(this.db);
      migrateDotLiveness(this.db);
      // The backfill of notices left pending by earlier versions runs once, when the consumer column is first added.
      if(migrateConsumption(this.db)) settleConsumedWaitNotices(this.db,new Date().toISOString());
      // Which entry point admitted the job (src/requester-route.mjs). Nullable: rows from before it are reported as unrecorded.
      if(!this.db.prepare("SELECT 1 FROM pragma_table_info('assignments') WHERE name='requester_route'").get())this.db.exec('ALTER TABLE assignments ADD COLUMN requester_route TEXT');
      // R-19 work-renewed lease: stamped only by changed substantive progress; an older binary ignores it.
      if(!this.db.prepare("SELECT 1 FROM pragma_table_info('claims') WHERE name='last_substantive_progress_at'").get())this.db.exec('ALTER TABLE claims ADD COLUMN last_substantive_progress_at TEXT');
      if(!this.db.prepare("SELECT 1 FROM pragma_table_info('claims') WHERE name='declared_expected_end_at'").get())this.db.exec('ALTER TABLE claims ADD COLUMN declared_expected_end_at TEXT');
      migrateScopeConfirmations(this.db);
      // W4 settlement envelopes: additive, after assignments, claims and reports exist (its triggers read them).
      migrateSettlement(this.db);
      migrateW5Admission(this.db);
      migrateInputs(this.db);
      migrateInputAuthority(this.db);
      migrateReturningPoll(this.db);
      migrateExecutorReadiness(this.db); // additive table: an older binary ignores it
      migrateWorkspaceReclaim(this.db);  // additive tables, same rule
      // Same-job attempts (Amendment 13): additive and unused unless limits.json same_job_attempts is enabled.
      sameJobAttempts.migrateSameJobAttempts(this.db);
      migrateObligationKinds(this.db);
      guardDelegatedDeliveryStates(this.db);
      // The lifecycle type list grows without a schema step of its own (work_started joined after 72). A table built
      // before a type was added rejects every write of it, so widen it on every open; a current table is left as it is.
      addControlColumns(this.db);
      setupContinuingEvents(this.db);
      this.db.exec(`CREATE TABLE IF NOT EXISTS voluntary_release_receipts(
        request_id TEXT NOT NULL REFERENCES assignments(request_id) ON DELETE CASCADE,
        claim_id TEXT NOT NULL, epoch INTEGER NOT NULL, subject TEXT NOT NULL, worker TEXT NOT NULL,
        connection_key TEXT NOT NULL, release_kind TEXT, released_at TEXT, generation_key TEXT, hold_until TEXT,
        checkpoint_note TEXT, PRIMARY KEY(request_id,claim_id,epoch));`);
      for(const [column,type] of [['release_kind','TEXT'],['released_at','TEXT'],['generation_key','TEXT'],['hold_until','TEXT'],['checkpoint_note','TEXT'],['finished_receipt_id','TEXT']]) {
        if(!this.db.prepare("SELECT 1 FROM pragma_table_info('voluntary_release_receipts') WHERE name=?").get(column))
          this.db.exec(`ALTER TABLE voluntary_release_receipts ADD COLUMN ${column} ${type}`);
      }
      this.db.exec(`CREATE INDEX IF NOT EXISTS release_receipts_at ON voluntary_release_receipts(released_at);
        CREATE INDEX IF NOT EXISTS release_receipts_hold ON voluntary_release_receipts(worker,hold_until) WHERE hold_until IS NOT NULL;
        CREATE TABLE IF NOT EXISTS handback_progress (
          request_id TEXT PRIMARY KEY REFERENCES assignments(request_id) ON DELETE CASCADE,
          claim_id TEXT NOT NULL, epoch INTEGER NOT NULL, note TEXT
        );
        CREATE TRIGGER IF NOT EXISTS handback_progress_claim_ended AFTER UPDATE OF claim_id,state ON claims
          WHEN OLD.claim_id IS NOT NEW.claim_id OR (OLD.state='active' AND NEW.state IS NOT 'active')
          BEGIN DELETE FROM handback_progress WHERE request_id=OLD.request_id; END;
        CREATE TRIGGER IF NOT EXISTS handback_progress_job_closed AFTER UPDATE OF status ON assignments
          WHEN NEW.status IN ('finished','cancelled') AND OLD.status IS NOT NEW.status
          BEGIN DELETE FROM handback_progress WHERE request_id=OLD.request_id; END;`);
      if(!this.db.prepare("SELECT 1 FROM pragma_table_info('voluntary_release_receipts') WHERE name='end_context_json'").get())
        this.db.exec('ALTER TABLE voluntary_release_receipts ADD COLUMN end_context_json TEXT');
      if(!this.db.prepare("SELECT 1 FROM pragma_table_info('voluntary_release_receipts') WHERE name='work_observation_json'").get())
        this.db.exec('ALTER TABLE voluntary_release_receipts ADD COLUMN work_observation_json TEXT');
      // Separate the release-fill observation from the deadline's narrower start signal.
      if(!this.db.prepare("SELECT 1 FROM pragma_table_info('start_deadlines') WHERE name='qualified_work_at'").get())
        this.db.exec('ALTER TABLE start_deadlines ADD COLUMN qualified_work_at TEXT');
      this.db.exec("CREATE INDEX IF NOT EXISTS release_fill_batch_window ON settlement_envelopes(admitted_at) WHERE kind='batch_slot' AND due_source='admission'");
      // One row per expired epoch that had no stop proof. An open row (resolved_at NULL) holds the claim and its lane.
      this.db.exec(`CREATE TABLE IF NOT EXISTS stop_unproved_holds(
        request_id TEXT NOT NULL REFERENCES assignments(request_id) ON DELETE CASCADE,
        claim_id TEXT NOT NULL, epoch INTEGER NOT NULL, worker TEXT NOT NULL, subject TEXT NOT NULL,
        reason TEXT NOT NULL, fence_refused TEXT, held_at TEXT NOT NULL, resolved_at TEXT,
        resolution TEXT CHECK(resolution IN ('worker_released','holder_returned','owner_released','epoch_fenced_no_outside_effect','stop_proved')),
        resolved_by TEXT, successor_claim_id TEXT, residual TEXT, PRIMARY KEY(request_id,claim_id));`);
      // The stop observer asks for the open holds twice a second; the partial index holds only those few rows, however many resolved ones the table keeps.
      this.db.exec('CREATE INDEX IF NOT EXISTS stop_unproved_holds_open ON stop_unproved_holds(held_at) WHERE resolved_at IS NULL');
      // residual: what a release on the fence cannot rule out (worker_unmediated_effects_possible). Added after the table.
      if(!this.db.prepare("SELECT 1 FROM pragma_table_info('stop_unproved_holds') WHERE name='residual'").get()) this.db.exec('ALTER TABLE stop_unproved_holds ADD COLUMN residual TEXT');
      // alerted_at: when the owner notice for this hold episode was delivered (src/alerts.mjs held_stop_unproved). Cleared on reopen.
      if(!this.db.prepare("SELECT 1 FROM pragma_table_info('stop_unproved_holds') WHERE name='alerted_at'").get()) this.db.exec('ALTER TABLE stop_unproved_holds ADD COLUMN alerted_at TEXT');
      // alert_retry_after: a notice the owner channel did not take is retried after this time, so undeliverable rows never
      // hold the per-pass limit against later holds.
      if(!this.db.prepare("SELECT 1 FROM pragma_table_info('stop_unproved_holds') WHERE name='alert_retry_after'").get()) this.db.exec('ALTER TABLE stop_unproved_holds ADD COLUMN alert_retry_after TEXT');
      // v3 Amendment 12: the jobs whose worker was told to push, with the last such worker and its branch. asked_by, asked_at and alerted_at
      // are from when each job had to ask; they decide nothing. The same holds for the column worker_push_grant of relationships.
      this.db.exec(`CREATE TABLE IF NOT EXISTS worker_push_jobs(request_id TEXT PRIMARY KEY, asked_by TEXT NOT NULL CHECK(asked_by IN ('owner','requester')),
        asked_at TEXT NOT NULL, guided_at TEXT, guided_worker TEXT, guided_branch TEXT, alerted_at TEXT);`);
      // v3 Amendment 12 item 2: what a worker says it published (a branch or a pull request) under its own access. Its own table:
      // nothing here is read by the publication ledger, route qualification or any W3 row, and Dalan never merges these.
      this.db.exec(`CREATE TABLE IF NOT EXISTS worker_published(request_id TEXT NOT NULL, claim_id TEXT NOT NULL, seq INTEGER NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('branch','pull_request')), ref TEXT, url TEXT, reported_at TEXT NOT NULL, PRIMARY KEY(request_id,claim_id,seq));`);
      // W1-20 (v3 W1.2): the disclosure mark, written in the claim transaction before any reply carries the grant.
      // exposed_at: every grant is exposed_unproven from its grant transaction (Amendment 1 item 3). effect_exposed_at/basis: the
      // refinement that holds a lapsed epoch: effect-capable authority (a write or command tool) was disclosed at that edge.
      // Per epoch: every new epoch of the row resets and re-stamps them. Additive; an older binary ignores the columns.
      for(const column of ['exposed_at TEXT','exposed_edge TEXT','effect_exposed_at TEXT','effect_exposed_basis TEXT'])
        if(!this.db.prepare("SELECT 1 FROM pragma_table_info('claims') WHERE name=?").get(column.split(' ')[0])) this.db.exec(`ALTER TABLE claims ADD COLUMN ${column}`);
      // A call refused because its epoch was fenced (superseded or expired): one row per claim, error and tool, with a count.
      this.db.exec(`CREATE TABLE IF NOT EXISTS fenced_call_refusals(
        request_id TEXT NOT NULL REFERENCES assignments(request_id) ON DELETE CASCADE,
        claim_id TEXT NOT NULL, epoch INTEGER, worker TEXT NOT NULL, tool TEXT NOT NULL, error TEXT NOT NULL,
        first_at TEXT NOT NULL, last_at TEXT NOT NULL, count INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY(request_id,claim_id,error,tool));`);
      // v3 W1.2 explicit retirement: one debt review per hold and the per-pool retirement policy (off by default).
      this.db.exec(w1RetirementSchema);
      migrateW1Retirement(this.db);
      this.db.exec(starvationSchema);
      this.db.exec(`CREATE TABLE IF NOT EXISTS legacy_result_acks(
        request_id TEXT PRIMARY KEY REFERENCES assignments(request_id) ON DELETE CASCADE,
        event_id TEXT NOT NULL, report_receipt_id TEXT NOT NULL,
        thread_id TEXT NOT NULL, environment_id TEXT NOT NULL, acknowledged_at TEXT NOT NULL
      );`);
      migrateLegacyT3Readback(this.db);
      this.db.exec(`CREATE TABLE IF NOT EXISTS ordinary_rewake_capacity(
        worker TEXT NOT NULL,subject TEXT NOT NULL,connection_id TEXT NOT NULL,
        observed_at INTEGER NOT NULL,free_lanes INTEGER NOT NULL,
        PRIMARY KEY(worker,subject,connection_id)
      );`);
      // These owner-only projections need no backfill and leave existing job receipts intact.
      this.db.exec(`CREATE TABLE IF NOT EXISTS continuing_subagents(
        subagent_id TEXT PRIMARY KEY, owner_hash TEXT NOT NULL,
        target_worker TEXT NOT NULL, relationship_id TEXT
      );
      CREATE TABLE IF NOT EXISTS continuing_subagent_jobs(
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        subagent_id TEXT NOT NULL REFERENCES continuing_subagents(subagent_id),
        request_id TEXT NOT NULL UNIQUE REFERENCES assignments(request_id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS continuing_subagent_history ON continuing_subagent_jobs(subagent_id,seq);`);
      if(!this.db.prepare("SELECT 1 FROM pragma_table_info('claims') WHERE name='run_timeout_ms'").get())
        this.db.exec('ALTER TABLE claims ADD COLUMN run_timeout_ms INTEGER');
      // Optional hosted-worker limits. Additive, so an older bridge can still open the database.
      for(const [column,type] of [['run_cap_deadline_at','TEXT'],['run_cap_boot_id','TEXT'],['run_cap_monotonic_ms','INTEGER'],['run_cap_exchange','TEXT']])
        if(!this.db.prepare("SELECT 1 FROM pragma_table_info('claims') WHERE name=?").get(column))
          this.db.exec('ALTER TABLE claims ADD COLUMN '+column+' '+type);
      this.db.exec(`CREATE TABLE IF NOT EXISTS hosted_run_caps(
        acquisition_key TEXT PRIMARY KEY, run_cap_deadline_at TEXT NOT NULL,
        run_cap_boot_id TEXT, run_cap_monotonic_ms INTEGER
      )`);
      this.db.exec(`CREATE TABLE IF NOT EXISTS w1_exchange_run_starts(
        acquisition_key TEXT PRIMARY KEY REFERENCES hosted_run_caps(acquisition_key) ON DELETE CASCADE,
        run_cap_exchange TEXT NOT NULL
      )`);
      // Older bridges read every open row of worker_breaks as a primary-worker hold.
      // Keep secondary-worker holds out of that table so a rollback can still read current data.
      this.db.exec(`CREATE TABLE IF NOT EXISTS scoped_worker_breaks(
        id INTEGER PRIMARY KEY, worker TEXT NOT NULL CHECK(length(worker)>0),
        since TEXT NOT NULL, reason TEXT NOT NULL, until TEXT, expected_end TEXT,
        end_source TEXT, last_probe_at TEXT
      ); CREATE UNIQUE INDEX IF NOT EXISTS scoped_worker_breaks_one_open
        ON scoped_worker_breaks(worker) WHERE until IS NULL;`);
      this.db.exec(ALLOCATOR_HOLD_SCHEMA);
      this.db.exec(`CREATE TABLE IF NOT EXISTS pr_claim_blocks(
        request_id TEXT PRIMARY KEY REFERENCES assignments(request_id) ON DELETE CASCADE,
        pinned TEXT NOT NULL, observed TEXT NOT NULL, checked_at TEXT NOT NULL
      );`);
      this.db.exec(`CREATE TABLE IF NOT EXISTS work_messages(
        message_id TEXT PRIMARY KEY REFERENCES messages(message_id) ON DELETE CASCADE,
        request_id TEXT NOT NULL REFERENCES assignments(request_id) ON DELETE CASCADE,
        progress_id INTEGER UNIQUE REFERENCES progress(id) ON DELETE SET NULL
      );`);
      // Additive evidence; legacy projections and ordinary unkeyed withdraw replies remain unchanged.
      // The requester's recorded use of a result: one receipt per recorded use, kept apart from the consumption receipt
      // (the consumer read it) and from verification. The decision row it wraps stays the owner decision of record.
      this.db.exec(`CREATE TABLE IF NOT EXISTS requester_use_receipts(
        seq INTEGER PRIMARY KEY AUTOINCREMENT, request_id TEXT NOT NULL REFERENCES assignments(request_id) ON DELETE CASCADE,
        subagent_id TEXT NOT NULL, use TEXT NOT NULL, reason TEXT, recorded_at TEXT NOT NULL, contract_version INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS requester_use_by_request ON requester_use_receipts(request_id,seq);`);
      this.db.exec(`CREATE TABLE IF NOT EXISTS offer_withdraw_receipts(
        request_id TEXT PRIMARY KEY REFERENCES assignments(request_id) ON DELETE CASCADE,
        key_digest TEXT NOT NULL, owner_digest TEXT NOT NULL, receipt TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS offer_start_evidence(
        request_id TEXT PRIMARY KEY REFERENCES assignments(request_id) ON DELETE CASCADE,
        epoch INTEGER NOT NULL, at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pending_handoff_starts(
        request_id TEXT PRIMARY KEY REFERENCES assignments(request_id) ON DELETE CASCADE,
        claim_id TEXT NOT NULL, epoch INTEGER NOT NULL
      );`);
      this.db.exec(`CREATE TABLE IF NOT EXISTS admission_reservations(
        worker TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE REFERENCES assignments(request_id) ON DELETE CASCADE,
        subscription_id TEXT NOT NULL, issued_at TEXT NOT NULL, expires_at TEXT NOT NULL,
        boot_id TEXT, monotonic_deadline_ms REAL
      );`);
      this.db.exec(`CREATE TABLE IF NOT EXISTS facade_withdrawals(
        request_id TEXT PRIMARY KEY REFERENCES assignments(request_id) ON DELETE CASCADE,
        intent TEXT NOT NULL, due_ms INTEGER NOT NULL
      ); CREATE INDEX IF NOT EXISTS facade_withdrawals_due ON facade_withdrawals(due_ms);
      CREATE TABLE IF NOT EXISTS facade_withdrawal_keeps(
        request_id TEXT REFERENCES assignments(request_id) ON DELETE CASCADE,
        intent TEXT NOT NULL, due_ms INTEGER NOT NULL, PRIMARY KEY(request_id,intent)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS facade_withdrawal_admissions(
        request_id TEXT NOT NULL, owner_hash TEXT NOT NULL, intent TEXT NOT NULL,
        due_ms INTEGER NOT NULL, expires_ms INTEGER NOT NULL, kept INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(request_id,owner_hash)
      ) WITHOUT ROWID;`);
      setupAdmissionAccuracy(this.db);
      migrateWorkRecovery(this.db);
      // A worker may write exactly the same words as a receipt. Old notes keep their unknown origin.
      if(!this.db.prepare("SELECT 1 FROM pragma_table_info('progress') WHERE name='source'").get())
        this.db.exec('ALTER TABLE progress ADD COLUMN source TEXT');
      // W1 pool cap K, tenants C_t and seats. Additive tables; an older binary ignores them.
      migrateW1Pools(this.db,()=>this.poolWitnessDepth>0);
      recordDefaultPools(this);
      // W1-03 owner route-width records (src/w1-route-width.mjs). Additive; an older binary ignores them.
      migrateW1RouteWidths(this.db);
      // Worker run receipts (D9), hosted-session lifetimes (D14), the worker's reported cost of a job (worker_usage)
      // and the publication grant on a relationship (D10).
      // Additive and idempotent, so it needs no schema number: older code ignores these tables and column.
      {
        this.db.exec(`CREATE TABLE IF NOT EXISTS worker_runs(
          request_id TEXT NOT NULL REFERENCES assignments(request_id), claim_id TEXT NOT NULL, seq INTEGER NOT NULL,
          command TEXT NOT NULL, exit_code INTEGER NOT NULL, output_tail TEXT NOT NULL, created_at TEXT NOT NULL,
          kind TEXT CHECK(kind IN ('check','source_validation')), PRIMARY KEY(request_id,claim_id,seq));
          CREATE TABLE IF NOT EXISTS worker_run_limits(request_id TEXT NOT NULL REFERENCES assignments(request_id), claim_id TEXT NOT NULL, limit_text TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(request_id,claim_id));
          CREATE TABLE IF NOT EXISTS worker_sessions(
            id INTEGER PRIMARY KEY AUTOINCREMENT, worker TEXT NOT NULL, subject TEXT NOT NULL,
            started_at TEXT NOT NULL, ended_at TEXT NOT NULL, duration_ms INTEGER NOT NULL CHECK(duration_ms>=0), recorded_at TEXT NOT NULL,
            UNIQUE(worker,subject,started_at));
          CREATE TABLE IF NOT EXISTS worker_usage(request_id TEXT NOT NULL REFERENCES assignments(request_id), claim_id TEXT NOT NULL,
            model TEXT, input_tokens INTEGER CHECK(input_tokens>=0), output_tokens INTEGER CHECK(output_tokens>=0),
            cost_usd REAL CHECK(cost_usd>=0), wall_ms INTEGER CHECK(wall_ms>=0), created_at TEXT NOT NULL,
            PRIMARY KEY(request_id,claim_id));`);
        // Existing receipts have no typed intent. Keep the rows but do not backfill intent from their command text.
        if(!this.db.prepare("SELECT 1 FROM pragma_table_info('worker_runs') WHERE name='kind'").get())
          this.db.exec("ALTER TABLE worker_runs ADD COLUMN kind TEXT CHECK(kind IN ('check','source_validation'))");
        if(!this.db.prepare("SELECT 1 FROM pragma_table_info('relationships') WHERE name='publish_grant'").get()) this.db.exec('ALTER TABLE relationships ADD COLUMN publish_grant TEXT');
        // v3 Amendment 12 item 2: the owner's grant that lets a requester's jobs ask a worker to push under its own access.
        // Separate from publish_grant, which governs owner-mediated W3 publication.
        if(!this.db.prepare("SELECT 1 FROM pragma_table_info('relationships') WHERE name='worker_push_grant'").get()) this.db.exec('ALTER TABLE relationships ADD COLUMN worker_push_grant TEXT');
      }
      // The owner's declared and the evidenced wake mode per worker. Additive: older readers ignore it.
      ensureWorkerModeTable(this.db);
      // The pauses between a worker's calls, from which its usual silence is learned. Additive: older readers ignore it.
      ensureWorkerPausesTable(this.db);
      this.absences=savedAbsences(this.db);
      // Ordinary owner answer receipts carry digests only and have no delivery obligation.
      // Older readers ignore this additive table; no schema-version bump is needed.
      this.db.exec(`CREATE TABLE IF NOT EXISTS ordinary_question_answer_receipts(
        request_id TEXT NOT NULL REFERENCES assignments(request_id) ON DELETE CASCADE,
        question_id TEXT NOT NULL, key_digest TEXT NOT NULL, body_digest TEXT NOT NULL,
        disposition TEXT NOT NULL CHECK(disposition IN ('answered','stale','conflict')), at TEXT NOT NULL,
        PRIMARY KEY(request_id,question_id,key_digest,body_digest)
      );`);
      this.db.exec(`CREATE TABLE IF NOT EXISTS scoped_input_receipts(
        request_id TEXT NOT NULL REFERENCES assignments(request_id) ON DELETE CASCADE,
        epoch INTEGER NOT NULL, sha256 TEXT NOT NULL, worker TEXT NOT NULL, metadata TEXT NOT NULL,
        served_chunks INTEGER NOT NULL, all_chunks INTEGER NOT NULL,
        PRIMARY KEY(request_id,epoch,sha256)
      ) WITHOUT ROWID;`);
      migrateW1Chooser(this.db);
      migrateW1PullOrders(this.db);
      // Which spelling of the fix-loop source this database stores. Schemas created before the rename list the earlier
      // spelling in the CHECK constraint on assignments.source; newer schemas list only the neutral one.
      this.legacyFixNames=!!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='assignments' AND instr(sql,?)>0").get(`'${legacyFixLoopName}'`);
      // An older Store already open before migration must not write plaintext afterward.
      for (const [operation, columns] of [['INSERT', ''], ['UPDATE', ' OF secret,connection']]) {
        this.db.exec(`CREATE TRIGGER IF NOT EXISTS subscriptions_encrypted_${operation.toLowerCase()} BEFORE ${operation}${columns} ON subscriptions
          WHEN substr(NEW.secret,1,3) <> 'v1.' OR (NEW.connection IS NOT NULL AND substr(NEW.connection,1,3) <> 'v1.')
          BEGIN SELECT RAISE(ABORT,'subscription storage requires encryption'); END`);
      }
      installStoreWitness(this.db);
      if(version<91) this.db.exec('PRAGMA user_version=91;');
    });
    // Status is a separate forward-only step, after the enforcement fence.
    // No competing schema-91 status layout was released.
    this.transaction(()=> {
      const version=this.db.prepare('PRAGMA user_version').get().user_version;
      if(version>SUPPORTED_SCHEMA_VERSION) throw unsupportedSchemaVersion(version,this.dbPath);
      if(version<92) {
        migrateStatusAssignmentCounts(this.db);
        this.db.exec('PRAGMA user_version=92;');
      }
      // Additions that a release before them never reads and never has to fill, so the format keeps its number: a change of number
      // makes a sealed copy of the whole database first, and going back would drop later work. Each looks before it adds.
      // The last real renewal of a lease, not a look at it or time given back after a restart.
      if(!this.db.prepare("SELECT 1 FROM pragma_table_info('claims') WHERE name='lease_renewed_at'").get())
        this.db.exec('ALTER TABLE claims ADD COLUMN lease_renewed_at TEXT');
      migrateFinishContinuations(this.db);
      migrateAgentMessages(this.db);
    });
  }
  sealSubscription(id, field, value) { return this.subscriptionCodec.seal(value, `subscriptions:${id}:${field}`); }
  openSubscription(id, field, value) { return this.subscriptionCodec.open(value, `subscriptions:${id}:${field}`); }
  subscriptionConnection(sub) { return sub.connection === null ? null : JSON.parse(this.openSubscription(sub.id, 'connection', sub.connection)); }
  subscriptionSecret(sub) { return this.openSubscription(sub.id, 'secret', sub.secret); }
  validateSubscriptionStorage() {
    try {
      const marker = this.db.prepare('SELECT state,verifier FROM subscription_storage_meta WHERE id=1').get();
      if (!marker || !['cleanup', 'ready'].includes(marker.state) || this.subscriptionCodec.open(marker.verifier, 'verifier') !== 'dot-bridge subscriptions v1') throw new Error();
      for (const sub of this.db.prepare('SELECT id,secret,connection FROM subscriptions').all()) {
        this.subscriptionSecret(sub);
        this.subscriptionConnection(sub);
      }
      return marker;
    } catch { throw new Error('subscription encrypted storage could not be opened'); }
  }
  initializeLeaseClock() {
    this.startedUnsure=this.settlement.readClock().status==='unverified';
    // A claim in flight across the upgrade has no persisted deadline. Write the one its activity and lease imply, so a
    // break extends it and every reader judges it by the same deadline.
    // Only claims whose assignment is still claimed are in flight. A claim row keeps state 'active' after its job
    // finishes or is cancelled, so a long-lived queue holds thousands of them; touching each one at startup, one commit
    // per row, held the service before it listened. One transaction keeps the work proportional to the live claims.
    const inFlight="state='active' AND request_id IN (SELECT request_id FROM assignments WHERE status='claimed')";
    this.inTransaction(()=>{
      for(const claim of this.db.prepare(`SELECT * FROM claims WHERE ${inFlight} AND lease_deadline_at IS NULL`).all()) {
        const deadline=Date.parse(this.normalLeaseExpiresAt(claim));
        if(Number.isFinite(deadline)) this.db.prepare('UPDATE claims SET lease_deadline_at=? WHERE request_id=? AND lease_deadline_at IS NULL').run(iso(deadline),claim.request_id);
      }
      // After a computer restart the elapsed clock starts again and the wall clock can be wrong. While the time is not
      // confirmed, no wall reading shows that a lease ended: the job stays reserved for its own lease from this start (or
      // the shorter worker_post_start_hold_ms, as in the sweep). With a confirmed time the written deadline stands.
      // Neither is longer than the lease itself, so a deadline written under a wrong clock cannot hold a job.
      // Without a boot id a restart does not show, so every start looks at every open lease.
      const now=this.nowMs(), holds=this.limits.workerPostStartHoldMs??{}, caps=this.limits.workerRunCapMs??{};
      const redate=(deadline,full,floor=full)=>Math.min(now+full,this.startedUnsure?Math.max(deadline,now+floor):deadline);
      const monotonic=deadline=>this.leaseBootId?this.monotonicNow()+Math.max(0,deadline-now):null;
      for(const claim of this.db.prepare(`SELECT * FROM claims WHERE ${inFlight} AND (? IS NULL OR lease_boot_id IS NULL OR lease_boot_id<>?)`).all(this.leaseBootId,this.leaseBootId)) {
        const written=Date.parse(this.normalLeaseExpiresAt(claim)), pending=this.handoffAwaitingStart(claim);
        // A malformed deadline carries no authority; an open hold already keeps the job from a second worker.
        const kept=!Number.isFinite(written)||!!this.stopUnprovedHold(claim.request_id,claim.claim_id);
        const full=pending?HANDOFF_START_MS:Math.min(this.claimLeaseMs(claim),claim.run_timeout_ms??Infinity);
        const deadline=kept?written:redate(written,full,Math.min(full,holds[claim.worker]??Infinity));
        if(this.leaseBootId) this.db.prepare('UPDATE claims SET lease_boot_id=?,lease_deadline_monotonic_ms=? WHERE request_id=?')
          .run(this.leaseBootId,monotonic(deadline||0),claim.request_id);
        // The sweep reads the start window of a pending handoff from its written deadline, so that text stays.
        if(!kept&&!pending&&deadline!==written) this.db.prepare('UPDATE claims SET lease_deadline_at=? WHERE request_id=?').run(iso(deadline),claim.request_id);
        if(kept||!claim.run_cap_deadline_at) continue;
        const capEnd=Date.parse(claim.run_cap_deadline_at), newCapEnd=redate(capEnd,caps[claim.worker]??this.claimLeaseMs(claim));
        if(newCapEnd!==capEnd&&Number.isFinite(newCapEnd)) this.db.prepare('UPDATE claims SET run_cap_deadline_at=?,run_cap_boot_id=?,run_cap_monotonic_ms=? WHERE request_id=?')
          .run(iso(newCapEnd),this.leaseBootId,monotonic(newCapEnd),claim.request_id);
      }
    });
  }
  // While Dalan is away for a restart or an update no worker can reach it, so the clocks of the jobs under way stand still: the
  // lease, the worker's own run limit, its run cap and its start window all end later by the time away. Only the server calls this
  // (at its start, when an update is confirmed, when a sealed restart is called off); other programs open the store too and were
  // never away. A second call for the same time finds nothing to add, because the first one moves the mark.
  // After a crash the time since the last saved look counts as away, also the part in which Dalan ran. So that a Dalan that keeps
  // crashing cannot hold a claim forever, a claim gets one absence whole, and after that only up to one full lease in all.
  creditAbsence() {
    const now=this.nowMs(), seen=lastSeenMs(this.db), away=seen===null?0:now-seen;
    // Without a confirmed time the start already gave each open lease its full length (initializeLeaseClock).
    if(this.startedUnsure||!(away>0)) return {away_ms:0,claims:0};
    const runCaps=Object.values(this.limits.workerRunCapMs??{}), capMs=runCaps.length?Math.max(...runCaps):0;
    // One clock's move, or 0: nothing for a clock that had run out before Dalan went away, and never more than its full length from now.
    const shiftOf=(deadline,bootId,monotonic,full)=>{
      const own=this.leaseBootId&&bootId===this.leaseBootId&&Number.isFinite(monotonic);
      const left=own?monotonic-this.monotonicNow():Date.parse(deadline)-now;
      return Number.isFinite(left)&&left+away>0?Math.max(0,Math.floor(Math.min(away,full-left))):0;
    };
    const later=(deadline,shift)=>iso(Date.parse(deadline)+shift);
    const claims=this.inTransaction(()=>{
      let moved=0;
      for(const c of this.db.prepare(`SELECT * FROM claims WHERE state='active' AND lease_deadline_at IS NOT NULL
        AND request_id IN (SELECT request_id FROM assignments WHERE status='claimed')`).all()) {
        if(this.stopUnprovedHold(c.request_id,c.claim_id)) continue;
        const full=this.handoffAwaitingStart(c)?HANDOFF_START_MS:this.claimLeaseMs(c);
        const claimed=Date.parse(c.claimed_at), renewed=Date.parse(c.lease_renewed_at);
        const observedRenewal=Number.isFinite(renewed)&&renewed>=claimed&&renewed<=now;
        const before=this.absentSince(observedRenewal?renewed:claimed);
        // The last persisted look can predate a real worker renewal. Credit
        // only the part of this absence after it, retaining the old formula
        // for claims from a writer that never recorded a renewal.
        const elapsed=observedRenewal?Math.max(0,now-Math.max(seen,renewed)):away;
        const credit=before?Math.min(elapsed,Math.max(0,full-before)):elapsed;
        const shift=Math.min(credit,shiftOf(c.lease_deadline_at,c.lease_boot_id,c.lease_deadline_monotonic_ms,full));
        if(!shift) continue;
        moved++;
        this.db.prepare(`UPDATE claims SET lease_deadline_at=?,lease_deadline_monotonic_ms=lease_deadline_monotonic_ms+?,
          run_timeout_ms=run_timeout_ms+? WHERE request_id=? AND claim_id=?`).run(later(c.lease_deadline_at,shift),shift,credit,c.request_id,c.claim_id);
      }
      // A claim's run cap is a copy of its acquisition's, and the two are compared (exactExchangeRun), so both move alike.
      for(const [table,key] of [['claims','request_id'],['hosted_run_caps','acquisition_key']])
        for(const cap of this.db.prepare(`SELECT ${key} id,run_cap_deadline_at at,run_cap_boot_id boot,run_cap_monotonic_ms ms FROM ${table}
          WHERE run_cap_deadline_at>?`).all(iso(seen))) {
          const shift=shiftOf(cap.at,cap.boot,cap.ms,capMs);
          if(shift) this.db.prepare(`UPDATE ${table} SET run_cap_deadline_at=?,run_cap_monotonic_ms=run_cap_monotonic_ms+? WHERE ${key}=?`).run(later(cap.at,shift),shift,cap.id);
        }
      const oldest=this.db.prepare("SELECT min(claimed_at) at FROM claims WHERE state='active'").get().at;
      const absences=[...this.absences,{from:seen,to:now}].filter(({to})=>to>Date.parse(oldest));
      markBack(this.db,now,absences);
      this.absences=absences;
      return moved;
    });
    return {away_ms:away,claims};
  }
  // How much of the time since this claim was made Dalan was away, over all restarts.
  absentSince(claimedMs) { return this.absences.reduce((sum,{from,to})=>sum+Math.max(0,to-Math.max(from,claimedMs)),0); }
  initializeSubscriptionStorage() {
    const marker = this.validateSubscriptionStorage();
    if (marker.state !== 'cleanup') return;
    try {
      const checkpoint = () => { const result = this.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get(); if (result.busy) throw new Error(); };
      checkpoint(); this.db.exec('VACUUM'); checkpoint();
      this.db.prepare("UPDATE subscription_storage_meta SET state='ready' WHERE id=1").run(); checkpoint();
    } catch { throw new Error('subscription encrypted storage could not be opened'); }
  }
  putIntegrationCandidate(candidate) {
    return this.transaction(()=>this.putIntegrationCandidateInTransaction(candidate));
  }
  putIntegrationCandidateInTransaction(candidate) {
    const patch=Buffer.from(candidate.patch);
    if(patch.length>MAX_INTEGRATION_PATCH_BYTES) throw new Error(`integration candidate patch too large (maximum ${MAX_INTEGRATION_PATCH_BYTES} bytes)`);
    if(hash(patch)!==candidate.patch_digest) throw new Error('integration candidate patch digest does not match its bytes');
    this.db.prepare('INSERT INTO integration_candidates(candidate_id,request_id,kind,linked_from,patch,patch_digest,patch_base_sha,target_sha,github_repo,created_at) VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(candidate_id) DO NOTHING')
      .run(candidate.candidate_id,candidate.request_id,candidate.kind,candidate.linked_from??null,patch,candidate.patch_digest,candidate.patch_base_sha,
        candidate.target_sha,candidate.github_repo??null,this.stamp());
    const existing=this.db.prepare('SELECT * FROM integration_candidates WHERE candidate_id=?').get(candidate.candidate_id);
    if(!existing) throw new Error('integration candidate insert did not persist');
    const same=existing.request_id===candidate.request_id&&existing.kind===candidate.kind&&(existing.linked_from??null)===(candidate.linked_from??null)
      &&Buffer.from(existing.patch).equals(patch)&&existing.patch_digest===candidate.patch_digest&&existing.patch_base_sha===candidate.patch_base_sha
      &&existing.target_sha===candidate.target_sha&&(existing.github_repo??null)===(candidate.github_repo??null);
    if(!same) throw new Error('integration candidate identity is immutable');
    return {...existing,patch:Buffer.from(existing.patch)};
  }
  beginIntegrationVerification(candidates,verification) {
    if(!Array.isArray(candidates)||candidates.length<1) throw new Error('verification attempt needs at least one candidate');
    return this.transaction(()=>{
      const rows=candidates.map(candidate=>this.putIntegrationCandidateInTransaction(candidate));
      const attempt=this.recordIntegrationVerificationInTransaction(verification);
      return {candidates:rows,verification:attempt};
    });
  }
  getIntegrationCandidate(candidateId) {
    const row=this.db.prepare('SELECT * FROM integration_candidates WHERE candidate_id=?').get(candidateId);
    return row?{...row,patch:Buffer.from(row.patch)}:null;
  }
  recordIntegrationVerification(verification) {
    return this.transaction(()=>this.recordIntegrationVerificationInTransaction(verification));
  }
  recordIntegrationVerificationInTransaction(verification) {
    const verificationId=`iver_${randomUUID()}`;
    const candidate=this.db.prepare('SELECT patch_digest,patch_base_sha,target_sha FROM integration_candidates WHERE candidate_id=?').get(verification.candidate_id);
    if(!candidate) throw new Error('integration candidate not found');
    if(verification.patch_digest!==candidate.patch_digest||verification.patch_base_sha!==candidate.patch_base_sha||verification.target_sha!==candidate.target_sha)
      throw new Error('integration verification does not match candidate');
    this.db.prepare('INSERT INTO integration_verifications(verification_id,candidate_id,patch_digest,patch_base_sha,target_sha,target_ref,status,checks_json,error,recorded_at) VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run(verificationId,verification.candidate_id,candidate.patch_digest,candidate.patch_base_sha,candidate.target_sha,verification.target_ref,verification.status,JSON.stringify(redactOutput(verification.checks)),redactOutput(verification.error??null),this.stamp());
    const {checks_json,...row}=this.db.prepare('SELECT * FROM integration_verifications WHERE verification_id=?').get(verificationId);
    return {...row,checks:JSON.parse(checks_json)};
  }
  integrationVerifications(candidateId) {
    return this.db.prepare('SELECT * FROM integration_verifications WHERE candidate_id=? ORDER BY rowid').all(candidateId)
      .map(({checks_json,...row})=>({...row,checks:JSON.parse(checks_json)}));
  }
  recordSandboxStop(checkRunId,phase,stop) {
    const row=this.db.prepare('SELECT stop_verified,stop_evidence FROM check_jobs WHERE id=?').get(checkRunId);
    const phases={...(row?.stop_evidence?JSON.parse(row.stop_evidence):{}),[phase]:stop};
    // stop_evidence also carries non-phase timing facts (admission, timeout, supervised start and progress completion) from
    // the check path; only phase objects decide verification, or a
    // verified host stop would read unverified and reconcileHostStops would overwrite host.reason
    // with its durable-receipt reason.
    const phaseStops=Object.values(phases).filter(x=>x&&typeof x==='object'&&'verified' in x);
    this.db.prepare('UPDATE check_jobs SET stop_verified=?,stop_evidence=? WHERE id=?').run(phaseStops.length&&phaseStops.every(x=>x.verified)?1:0,JSON.stringify(phases),checkRunId);
  }
  // "Cancel requested" and "compute stopped" are separate facts. compute_stopped is true only when the assignment is cancelled, a host
  // sandbox ran for it, no check is still running, and the bridge verified after every phase that nothing of that sandbox remained.
  // Anything else stays false and says why. The bridge cannot see a remote worker's own compute, so this speaks of the bridge host only.
  sandboxStop(id,cancelled) {
    const jobs=this.db.prepare('SELECT id,status,stop_verified,stop_evidence FROM check_jobs WHERE request_id=? ORDER BY started_at').all(id);
    const unverified=jobs.filter(j=>j.status==='running'||j.stop_verified!==1).map(j=>({check_run_id:j.id,status:j.status,reason:j.status==='running'?'check_still_running':j.stop_evidence?Object.values(JSON.parse(j.stop_evidence)).find(x=>x&&typeof x==='object'&&!x.verified)?.reason:'stop_not_verified'}));
    const reason=!cancelled?'not_cancelled':!jobs.length?'no_host_sandbox_ran':unverified.length?'stop_not_verified':'verified';
    const sandbox_stop={reason,host_sandboxes:jobs.length,unverified};
    const a=cancelled?this.db.prepare('SELECT cancelled_at FROM assignments WHERE request_id=?').get(id):null;
    const ran=!!(a&&this.db.prepare("SELECT 1 FROM claims WHERE request_id=?").get(id));
    const shape=a?(reason==='verified'
      ?{state:'stopped_verified',adapter:'bridge_host',evidence:'host_sandbox_verified',reason_code:'host_sandbox_verified'}
      :jobs.length?{state:'stop_unknown',adapter:'bridge_host',evidence:null,reason_code:'host_sandbox_unverified'}
      :ran?{state:'not_stoppable',adapter:'pull_worker',evidence:null,reason_code:'worker_pull_no_interrupt'}
      :{state:'not_started',adapter:null,evidence:null,reason_code:'never_claimed'}):null;
    return {compute_stopped:reason==='verified',sandbox_stop,...(shape?{compute_stop:{...shape,attempted_at:a.cancelled_at??null}}:{})};
  }
  // First owner read of a terminal assignment; a no-op while it is live or has no workspace.
  recordFetched(id) { this.db.prepare("UPDATE workspaces SET fetched_at=? WHERE request_id=? AND fetched_at IS NULL AND EXISTS(SELECT 1 FROM assignments a WHERE a.request_id=workspaces.request_id AND a.status IN ('finished','cancelled'))").run(this.stamp(),id); }
  insertConfinedCheckAssignment(requestId,payload) {
    const body=JSON.stringify(payload);
    // "unknown" is a reserved name that no configured worker can have, so only the integrator ever touches this row.
    this.db.prepare('INSERT INTO assignments(request_id,payload,payload_hash,thread_id,environment_id,status,created_at,target_worker,delivery_adapter,delivery_adapter_version) VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run(requestId,body,hash(body),'integrator','integrator','running',this.stamp(),'unknown','none',destinationVersion('none'));
    return this.db.prepare('SELECT * FROM assignments WHERE request_id=?').get(requestId);
  }
  // Queue waits are scoped to the selected worker and task kind, one sample per job. The first persisted claim is the
  // endpoint; a later reclaim or resume must not make an old wait appear longer. A row never claimed is a censored lower
  // bound: its wait runs to the latest learned-deadline requeue or system expiry. A claimed row's earlier requeues add
  // nothing, because its exact wait already exceeds them.
  queueWaitEvidence(worker, kind, days=7) {
    kind=canonicalKindLabel(kind);
    const since=iso(this.nowMs()-days*86400000);
    const rows=this.db.prepare(`SELECT a.created_at created,a.cancelled_at cancelled,a.cancelled_reason reason,
        EXISTS(SELECT 1 FROM lifecycle_events e INDEXED BY lifecycle_events_request WHERE e.request_id=a.request_id AND e.type='cancelled' AND e.actor='system' AND e.reason='expired') system_expiry,
        (SELECT min(e.at) FROM lifecycle_events e INDEXED BY lifecycle_events_request WHERE e.request_id=a.request_id AND e.type='claimed' AND e.worker=a.target_worker) claimed,
        (SELECT group_concat(e.at) FROM lifecycle_events e INDEXED BY lifecycle_events_request WHERE e.request_id=a.request_id AND e.type='queued' AND e.actor='system' AND e.reason='expired_requeued') requeued
      FROM ${createdSinceSql} recent CROSS JOIN assignments a USING(request_id)
      WHERE a.target_worker=:worker AND ${queueKindSql}=:kind`).all({since,worker,kind});
    const observed=[]; let expiredLowerBounds=0;
    for(const row of rows) {
      const created=Date.parse(row.created);
      let ms=NaN, censored=false;
      if(row.claimed) ms=Date.parse(row.claimed)-created;
      else {
        const bounds=(row.requeued?.split(',')??[]).map(Date.parse);
        if(row.reason==='expired'&&row.system_expiry) bounds.push(Date.parse(row.cancelled));
        const finite=bounds.filter(Number.isFinite);
        if(finite.length) { ms=Math.max(...finite)-created; censored=true; }
      }
      if(!Number.isFinite(ms)||ms<0) continue;
      observed.push(ms);
      if(censored) expiredLowerBounds++;
    }
    observed.sort((a,b)=>a-b);
    return {waits_ms:observed,expired_lower_bounds:expiredLowerBounds,samples:observed.length,window_days:days,worker,kind};
  }
  // Only an explicit work_started event from a live attempt proves a start. Coordination
  // notes and claim activity alone do not. The journal survives reclaim.
  // Order by journal ID within timestamp ties so a late event cannot reopen a closed attempt.
  admissionEvidence(worker,kind,days=7) { return this.judgeAdmissionTimes(this.admissionTimes(worker,kind,days)); }
  // The part that reads the history. `running` holds the leases of jobs that are taken and did not start: judging a lease needs a
  // whole Store, so judgeAdmissionTimes does that.
  admissionTimes(worker,kind,days=7) {
    kind=canonicalKindLabel(kind);
    const since=iso(this.nowMs()-days*86400000);
    const rows=this.db.prepare(`WITH selected AS MATERIALIZED (
        SELECT a.request_id,a.target_worker,a.created_at,a.status,a.cancelled_reason
        FROM ${createdSinceSql} recent CROSS JOIN assignments a USING(request_id)
        WHERE a.target_worker=:worker AND ${queueKindSql}=:kind
      ), lifecycle AS (
        SELECT a.request_id,
          min(CASE WHEN e.type='claimed' AND e.worker=a.target_worker THEN e.at END) claimed,
          max(CASE WHEN e.type='cancelled' AND e.actor='system' AND e.reason='expired' THEN 1 ELSE 0 END) system_expiry
        FROM selected a LEFT JOIN lifecycle_events e INDEXED BY lifecycle_events_request ON e.request_id=a.request_id
        GROUP BY a.request_id
      ) SELECT a.created_at,a.status,a.cancelled_reason,l.claimed,l.system_expiry,
        c.lease_deadline_at,c.lease_deadline_monotonic_ms,c.lease_boot_id,c.request_id has_claim,
        (SELECT min(e.at) FROM lifecycle_events e INDEXED BY lifecycle_events_request
          WHERE e.request_id=a.request_id AND e.source='live' AND e.worker=a.target_worker
          AND e.type='work_started'
          AND EXISTS (SELECT 1 FROM lifecycle_events g INDEXED BY lifecycle_events_request
            WHERE g.request_id=e.request_id AND g.type='claimed' AND g.source='live'
            AND g.worker=e.worker AND g.claim_id=e.claim_id AND g.epoch=e.epoch
            AND g.id<e.id AND g.at<=e.at
            AND NOT EXISTS (SELECT 1 FROM lifecycle_events boundary INDEXED BY lifecycle_events_request
              WHERE boundary.request_id=e.request_id AND boundary.source='live'
              AND boundary.id>g.id AND boundary.id<e.id
              AND (boundary.type IN ('completed','cancelled')
                OR (boundary.type='withdraw_work' AND boundary.outcome IN ('done','confirmed'))
                OR (boundary.type='abandoned' AND boundary.claim_id=g.claim_id AND boundary.epoch=g.epoch)
                OR (boundary.type='claimed' AND boundary.worker=g.worker AND boundary.epoch>g.epoch))))
          ) started
      FROM selected a JOIN lifecycle l ON l.request_id=a.request_id
      LEFT JOIN claims c ON c.request_id=a.request_id`).all({since,worker,kind});
    const claimed=[], started=[], running=[], censored={expired_unclaimed:0,cancelled_unclaimed:0,claimed_not_started:0,finished_unobserved_start:0};
    for (const row of rows) {
      if (!row.claimed) {
        if (row.status==='cancelled') {
          if (row.cancelled_reason==='expired' && row.system_expiry) censored.expired_unclaimed++;
          else censored.cancelled_unclaimed++;
        }
        continue;
      }
      const created=Date.parse(row.created_at), claimMs=Date.parse(row.claimed)-created;
      if (!Number.isFinite(claimMs) || claimMs<0) continue;
      claimed.push(claimMs);
      const startMs=Date.parse(row.started)-created;
      if (Number.isFinite(startMs) && startMs>=claimMs) started.push(startMs);
      else if (row.status==='finished') censored.finished_unobserved_start++;
      else if (row.status==='cancelled') censored.claimed_not_started++;
      else if (row.has_claim) running.push(row);
    }
    return {worker,kind,window_days:days,claimed,started,censored,running};
  }
  judgeAdmissionTimes({worker,kind,window_days,claimed,started,censored,running}) {
    censored.claimed_not_started+=running.filter(row=>this.leaseExpired(row)).length;
    const summary=times=>{
      const n=times.length, insufficient_history=n<QUEUE_WINDOW.minSamples;
      if (insufficient_history) return {n,p50_ms:null,p90_ms:null,insufficient_history};
      times.sort((a,b)=>a-b);
      return {n,p50_ms:times[Math.ceil(n*0.5)-1],p90_ms:times[Math.ceil(n*0.9)-1],insufficient_history};
    };
    return {worker,kind,window_days,min_samples:QUEUE_WINDOW.minSamples,claimed:summary(claimed),started:summary(started),censored};
  }
  queuedForecastSubject(requestId) {
    return this.db.prepare(`SELECT a.target_worker,a.priority,${queueKindSql} AS kind
      FROM assignments a WHERE a.request_id=? AND a.status='queued'`).get(requestId);
  }
  admissionForQueuedRequest(requestId) {
    const row=this.queuedForecastSubject(requestId);
    if(!row) return null;
    const admission=this.admissionAnswer(row.target_worker,row.kind,row.priority,{excludeIds:[requestId]});
    const reservation=this.admissionReservation(row.target_worker);
    if(!this.admissionOpen()||reservation?.request_id!==requestId||admission.worker_state!=='live'||
        this.capacityHoldUntil(row.target_worker)||
        this.db.prepare('SELECT 1 FROM facade_withdrawals WHERE request_id=?').get(requestId)) return admission;
    const sub=this.db.prepare('SELECT * FROM subscriptions WHERE id=?').get(reservation.subscription_id);
    if(!sub||this.subscriptionFreeLanes(sub,undefined,undefined,requestId)<=0) return admission;
    return {...admission,start:this.workers.legacy?'now':'queued',ahead:{count:0,oldest_age_ms:null},reserved_until:reservation.expires_at};
  }
  // Reuse the worker's list tuple. A prospective row is unskipped and comes last among rows at its timestamp.
  admissionAnswer(worker,kind,priority,{excludeIds=[],createdBefore=null,execution=null,requiredCapabilities=null,protocol=false}={}) {
    const now=this.nowMs(), at=iso(now), [first=null,second=null]=excludeIds;
    const anchor=first===null?null:this.db.prepare(
      `SELECT request_id,priority,skipped_at,created_at,execution,required_capabilities,service_sequence,${this.orderStamp('assignments')??'created_at'} queue_stamp,CAST(rowid AS TEXT) queue_rowid FROM assignments WHERE request_id=? AND target_worker=?`
    ).get(first,worker);
    const rankPriority=(anchor?.priority??priority)==='background'?1:0;
    const rankSkipped=this.workers.legacy&&anchor?.skipped_at!=null?1:0;
    const rankCreated=anchor?.queue_stamp??createdBefore??at;
    const rankRow=anchor?.queue_rowid??'9223372036854775807';
    // W1.1 (Amendment 6 W1-10): inside the job's fairness domain the chooser grants by service sequence and the
    // H,H,H,L ring, so a job ahead there is one the chooser serves first; caller_waiting orders nothing. Jobs of
    // other domains, and pull-queue jobs, keep their list position.
    const subject=anchor??{request_id:'\uffff',priority,target_worker:worker,execution:execution??this.workers.defaultExecution??'host',
      required_capabilities:requiredCapabilities,protocol_job:protocol?1:0,service_sequence:Number.MAX_SAFE_INTEGER};
    const domainKey=this.w1DomainOf({...subject,target_worker:worker}).key;
    const queuedRows=this.db.prepare(`SELECT request_id,created_at,priority,target_worker,execution,required_capabilities,service_sequence,
      EXISTS(SELECT 1 FROM destination_blocks b WHERE b.request_id=assignments.request_id) blocked,
      (${listOrder(this.workers.legacy,this.orderStamp('assignments'))}) < (?, ?, ?, CAST(? AS INTEGER)) list_ahead FROM assignments
      WHERE status='queued' AND target_worker=? AND request_id IS NOT ? AND request_id IS NOT ? AND ${live(now)}
      AND ${claimable('assignments')}
      AND NOT EXISTS(SELECT 1 FROM facade_withdrawals f WHERE f.request_id=assignments.request_id)`)
      .all(rankPriority,rankSkipped,rankCreated,rankRow,worker,first,second);
    const blocked=this.destinationBlockRecheck();
    const aheadRows=[], sameDomain=[];
    for(const row of queuedRows) {
      if(row.blocked&&blocked(row.request_id)) continue;
      if(this.w1Chooses(row)&&this.w1DomainOf(row).key===domainKey) sameDomain.push(row);
      else if(row.list_ahead) aheadRows.push(row);
    }
    const reservedId=this.admissionReservation(worker)?.request_id??null;
    for(const {row} of w1ServiceOrder([...sameDomain,subject],this.w1Pointer(domainKey),reservedId)) {
      if(row===subject) break;
      aheadRows.push(row);
    }
    let count=0, oldest=null;
    for(const row of aheadRows) {
      count++;
      if(oldest===null||row.created_at<oldest) oldest=row.created_at;
    }
    const workerBreak=this.holdingBreak(worker);
    const worker_state=this.paused()?'paused':workerBreak?'break':
      this.activeSubscriptions().some(sub=>sub.worker===worker)?'live':
      this.signalPollSubject?.(worker)?'signal_poll':'no_live_subscription';
    const track_record=this.forecastFigure('trackRecord',worker,kind);
    // A forecast is always advisory. Only an owned, current reservation can upgrade it.
    return {start:'queued',ahead:{count,oldest_age_ms:oldest===null?null:Math.max(0,now-Date.parse(oldest))},
      latency:this.forecastFigure('admissionEvidence',worker,kind),track_record,claim_to_report:track_record.claim_to_report,session_length:track_record.session_length,worker_state,...(worker_state==='break'?this.breakForecast(workerBreak.id,now):{}),at};
  }
  admissionSubscriptionReady(sub) {
    return this.subscriptionActive(sub)&&sub.auth_failures<3&&!sub.rotation_blocked;
  }
  admissionReservation(worker) {
    const now=this.stamp();
    const row=this.db.prepare(`SELECT r.*,a.payload FROM admission_reservations r JOIN assignments a USING(request_id)
      WHERE r.worker=? AND a.target_worker=r.worker AND a.status='queued'
        AND r.issued_at<=? AND r.expires_at>? AND ${live(this.nowMs(),'a')}
        AND ${claimable('a')}
        AND NOT EXISTS(SELECT 1 FROM facade_withdrawals f WHERE f.request_id=a.request_id)
        AND NOT EXISTS(SELECT 1 FROM local_attachment_bindings b WHERE b.work=a.request_id)`).get(worker,now,now);
    if(!row||row.boot_id!==this.leaseBootId) return null;
    if(row.boot_id!==null&&!(row.monotonic_deadline_ms>this.monotonicNow())) return null;
    const {payload,...reservation}=row;
    const sub=this.db.prepare('SELECT * FROM subscriptions WHERE id=?').get(reservation.subscription_id);
    if(!this.admissionSubscriptionReady(sub)||this.diskBuildHold(worker,JSON.parse(payload))||!this.repositoryReady(JSON.parse(payload),worker)) return null;
    return this.destinationBlockRecheck()(reservation.request_id)?null:reservation;
  }
  reserveAdmissionLane(id,worker) {
    if(!this.db.isTransaction)protocolError('transaction_required');
    if(!this.admissionOpen()||this.workers.laneScope!=='worker'||this.paused()||this.holdingBreak(worker)||this.capacityHoldUntil(worker)||
        this.admissionReservation(worker)) return;
    const hint=this.workers.legacy?this.claimHint(worker):null;
    if(hint!==null&&this.recentClaimCount(worker)>=hint) return;
    const sub=this.activeSubscriptions().find(candidate=>candidate.worker===worker&&this.admissionSubscriptionReady(candidate)&&
      this.subscriptionFreeLanes(candidate)>0);
    if(!sub) return;
    // assignmentsOnly: pending inbox messages must not hide the queue from the reservation (a full inbox filled the plain page).
    const first=this.listPending(worker,{assignmentsOnly:true}).find(item=>!item.blocked);
    if(first?.request_id!==id||this.destinationAdmissionInTransaction(id)) return;
    try { this.assertClaimGap(id,sub.principal,worker); }
    catch(error) { if(error.message.startsWith('claim_throttled:')) return; throw error; }
    const now=this.nowMs(), expires=Math.min(now+ADMISSION_RESERVATION_MS,Date.parse(sub.expires_at));
    if(expires<=now) return;
    this.db.prepare(`INSERT INTO admission_reservations
      (worker,request_id,subscription_id,issued_at,expires_at,boot_id,monotonic_deadline_ms) VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(worker) DO UPDATE SET
      request_id=excluded.request_id,subscription_id=excluded.subscription_id,issued_at=excluded.issued_at,
      expires_at=excluded.expires_at,boot_id=excluded.boot_id,monotonic_deadline_ms=excluded.monotonic_deadline_ms`)
      .run(worker,id,sub.id,iso(now),iso(expires),this.leaseBootId,this.monotonicDeadlineFor(expires));
    continuingEvent(this.db,id,'reserved',iso(now),null);
  }
  // D14: a hosted worker's own account of one session. A later job in the same session only extends it.
  recordWorkerSession(worker,subject,session) {
    if(!session) return;
    this.db.prepare(`INSERT INTO worker_sessions(worker,subject,started_at,ended_at,duration_ms,recorded_at) VALUES(?,?,?,?,?,?)
      ON CONFLICT(worker,subject,started_at) DO UPDATE SET ended_at=excluded.ended_at,duration_ms=excluded.duration_ms,recorded_at=excluded.recorded_at
      WHERE excluded.duration_ms>worker_sessions.duration_ms`).run(worker,subject,session.started_at,session.ended_at,session.duration_ms,this.stamp());
  }
  sessionLength(worker,days=7) {
    const since=iso(this.nowMs()-days*86400000), min_samples=QUEUE_WINDOW.minSamples;
    const reported=this.db.prepare('SELECT duration_ms FROM worker_sessions WHERE worker=? AND ended_at>=? ORDER BY duration_ms').all(worker,since).map(row=>row.duration_ms);
    // A worker supplies one acquisition ID per run. These are observed work spans,
    // not provider start/end receipts: omit runs with an active or missing report.
    // Only a run with a report in the window can count, so the runs are found from those reports.
    const spans=reported.length ? [] : this.db.prepare(`SELECT MIN(c.claimed_at) started_at,MAX(r.created_at) ended_at
      FROM (SELECT DISTINCT k.acquisition_id FROM reports e CROSS JOIN claims k ON k.request_id=e.request_id AND k.claim_id=e.claim_id
        WHERE e.created_at>=:since AND k.worker=:worker AND k.acquisition_id IS NOT NULL) runs
      CROSS JOIN claims c ON c.acquisition_id=runs.acquisition_id
      LEFT JOIN reports r ON r.request_id=c.request_id AND r.claim_id=c.claim_id
      WHERE c.worker=:worker AND c.acquisition_id IS NOT NULL AND c.acquisition_id NOT LIKE 'handoff-%'
      GROUP BY c.subject,c.acquisition_id
      HAVING MAX(r.created_at)>=:since AND SUM(r.claim_id IS NULL)=0`).all({worker,since})
      .map(row=>Date.parse(row.ended_at)-Date.parse(row.started_at)).filter(ms=>Number.isFinite(ms)&&ms>=0).sort((a,b)=>a-b);
    const lengths=reported.length?reported:spans;
    return {source:reported.length?'worker_reported_sessions':'bridge_observed_acquisition_runs',n:lengths.length,min_samples,window_days:days,
      p50_ms:lengths.length<min_samples?null:lengths[Math.ceil(lengths.length/2)-1]};
  }
  trackRecord(worker,kind,days=7) {
    kind=canonicalKindLabel(kind);
    const since=iso(this.nowMs()-days*86400000);
    // `recent` names every job for which one of the dates in the COALESCE below is in the window; the COALESCE then decides.
    // UNION ALL: a plain UNION made SQLite walk both tables in the order of their ids.
    const rows=this.db.prepare(`WITH recent AS MATERIALIZED (
        SELECT request_id FROM reports WHERE created_at>=:since
        UNION ALL SELECT request_id FROM assignments WHERE cancelled_at>=:since
        UNION ALL SELECT request_id FROM lifecycle_events WHERE type IN ('cancelled','completed') AND at>=:since
        UNION ALL SELECT request_id FROM ${createdSinceSql}
      ) SELECT a.request_id,a.status,r.outcome,r.created_at reported_at,
      CASE WHEN r.claim_id=c.claim_id AND c.state='active' AND r.late=0 THEN c.claimed_at END claimed_at,
      EXISTS(SELECT 1 FROM decisions d WHERE d.request_id=a.request_id AND d.decision='accepted' AND d.actor='owner' AND COALESCE(d.actor_kind,'')<>'policy') accepted,
      EXISTS(SELECT 1 FROM lifecycle_events e WHERE e.request_id=a.request_id AND e.type='integrated') integrated,
      EXISTS(SELECT 1 FROM decisions d WHERE d.request_id=a.request_id AND d.decision='applied' AND d.actor='owner') applied,
      (SELECT d.decision FROM decisions d WHERE d.request_id=a.request_id ORDER BY d.id DESC LIMIT 1) latest_decision,
      (SELECT d.actor_kind FROM decisions d WHERE d.request_id=a.request_id ORDER BY d.id DESC LIMIT 1) latest_actor_kind,
      (SELECT d.actor_kind FROM decisions d WHERE d.request_id=a.request_id AND d.decision='accepted' AND d.actor='owner' AND COALESCE(d.actor_kind,'')<>'policy' ORDER BY d.id DESC LIMIT 1) accepted_actor_kind,
      EXISTS(SELECT 1 FROM lifecycle_events e WHERE e.request_id=a.request_id AND e.type='check_passed' AND (e.claim_id IS NULL OR e.claim_id=c.claim_id)) check_passed,
      EXISTS(SELECT 1 FROM lifecycle_events e WHERE e.request_id=a.request_id AND e.type='check_failed' AND ${testFailureEventSql('e')} AND (e.claim_id IS NULL OR e.claim_id=c.claim_id)) check_failed,
      dr.report_id IS NOT NULL has_delegated_result,json_extract(dr.fields,'$.verification.state') verification_state
      FROM (SELECT DISTINCT request_id FROM recent) CROSS JOIN assignments a USING(request_id) LEFT JOIN reports r USING(request_id) LEFT JOIN claims c USING(request_id)
      LEFT JOIN delegated_results dr ON dr.report_id=r.receipt_id
      WHERE COALESCE(
        CASE a.status WHEN 'cancelled' THEN a.cancelled_at ELSE r.created_at END,
        (SELECT MAX(e.at) FROM lifecycle_events e INDEXED BY lifecycle_events_request WHERE e.request_id=a.request_id
          AND e.type=CASE a.status WHEN 'cancelled' THEN 'cancelled' ELSE 'completed' END),
        a.created_at
      )>=:since AND a.target_worker=:worker AND ${queueKindSql}=:kind AND a.status IN ('finished','cancelled')`).all({since,worker,kind});
    const outcomes={landed:0,check_passed:0,checks_failed:0,refused_by_provider:0,unable_to_run:0,owner_cancelled:0,finished_unchecked:0};
    const unable_to_run_reasons={};
    let accepted=0,check_passed=0;
    const blankKinds=()=>({person:0,agent:0,policy:0,unknown:0});
    const accepted_by_actor_kind=blankKinds();
    const decisions_by_actor_kind={person:{},agent:{},policy:{},unknown:{}};
    const durations=[];
    // Check events from an earlier claim of a re-queued job describe a run that did not produce the result, so only the
    // final claim's events (or owner-side events with no claim) count.
    for(const row of rows) {
      accepted+=row.accepted;
      if(row.accepted) accepted_by_actor_kind[actorKinds.includes(row.accepted_actor_kind)?row.accepted_actor_kind:'unknown']++;
      if(row.latest_decision) { const bucket=decisions_by_actor_kind[actorKinds.includes(row.latest_actor_kind)?row.latest_actor_kind:'unknown']; bucket[row.latest_decision]=(bucket[row.latest_decision]??0)+1; }
      const verified=isBridgeVerified(row.has_delegated_result,row.verification_state,row.check_passed);
      check_passed+=Number(verified);
      const checkFailed=row.has_delegated_result?row.verification_state==='failed':Boolean(row.check_failed);
      const duration=Date.parse(row.reported_at)-Date.parse(row.claimed_at);
      if(row.status==='finished'&&Number.isFinite(duration)&&duration>=0) durations.push(duration);
      // A plain acceptance is a disposition on a report, not evidence that anything landed.
      if(row.status==='finished'&&row.outcome===PROVIDER_REFUSAL) outcomes.refused_by_provider++;
      else if(row.integrated||row.applied) outcomes.landed++;
      else if(verified) outcomes.check_passed++;
      else if(checkFailed) outcomes.checks_failed++;
      else if(row.status==='finished'&&row.outcome==='completed') outcomes.finished_unchecked++;
      else {
        const {failure_type}=this.failureFields(row.request_id);
        if(failure_type==='owner_cancelled') outcomes.owner_cancelled++;
        else {
          outcomes.unable_to_run++;
          const reason=failure_type??'unknown';
          unable_to_run_reasons[reason]=(unable_to_run_reasons[reason]??0)+1;
        }
      }
    }
    // The provider session is opaque. The final claim and its report delimit an observed span on this job.
    durations.sort((a,b)=>a-b);
    const min_samples=QUEUE_WINDOW.minSamples;
    const claim_to_report={source:'final_claim_to_report',n:durations.length,min_samples,
      p50_ms:durations.length<min_samples?null:durations[Math.ceil(durations.length/2)-1]};
    const couldNotCheck=this.couldNotCheckRecord(worker,kind,days);
    const cost=this.costPerAccepted(rows);
    return {worker,kind,window_days:days,n:rows.length,accepted,accepted_by_actor_kind,decisions_by_actor_kind,check_passed,outcomes,unable_to_run_reasons,claim_to_report,session_length:this.sessionLength(worker,days),
      ...(kind==='implementation'||couldNotCheck.n ? {could_not_check:couldNotCheck} : {}),
      ...(cost ? {cost_per_accepted:cost} : {})};
  }
  // Cost per accepted result, from what workers reported at finish (worker_usage). Each figure is the workers' own statement.
  // A result nobody accepted still counts toward the spend, since it was spent getting the accepted ones; a job that did not
  // report a figure counts toward neither side of that figure. null when no finished job in the window reported usage, so a
  // track record without reports keeps its old shape.
  costPerAccepted(rows) {
    const read=this.db.prepare(`SELECT u.model,u.input_tokens,u.output_tokens,u.cost_usd,u.wall_ms FROM worker_usage u
      JOIN reports r ON r.request_id=u.request_id AND r.claim_id=u.claim_id WHERE u.request_id=?`);
    const keys=['tokens','cost_usd','wall_ms'],sum={},n={},acceptedWith={},outliers={},modelCounts=new Map(),seen=new Set();
    // Conservative summary ceilings, not provider-meter validation. Raw telemetry stays in the originating result.
    const aggregateCeilings={tokens:250_000_000,cost_usd:1000,wall_ms:6*3600_000};
    const figureLabels={tokens:'tokens',cost_usd:'cost (USD)',wall_ms:'wall time (ms)'};
    const acceptedOutliers={tokens:0,cost_usd:0,wall_ms:0};
    for(const key of keys){sum[key]=0;n[key]=0;acceptedWith[key]=0;outliers[key]=0;}
    let acceptedFinished=0,finished=0,reported=0,accepted_reported=0;
    for(const row of rows) {
      if(row.status!=='finished'||seen.has(row.request_id)) continue;
      seen.add(row.request_id);finished++; if(row.accepted) acceptedFinished++;
      const usage=read.get(row.request_id);
      if(!usage) continue;
      reported++;
      if(row.accepted) accepted_reported++;
      const values={tokens:usage.input_tokens===null&&usage.output_tokens===null?null:(usage.input_tokens??0)+(usage.output_tokens??0),
        cost_usd:usage.cost_usd,wall_ms:usage.wall_ms};
      for(const key of keys) {
        if(values[key]===null||(key==='tokens'&&(usage.input_tokens===null||usage.output_tokens===null))) continue;
        if(values[key]>aggregateCeilings[key]) {
          outliers[key]++; if(row.accepted) acceptedOutliers[key]++;
          continue;
        }
        sum[key]+=values[key];n[key]++;
        if(row.accepted) acceptedWith[key]++;
      }
      if(usage.model) modelCounts.set(usage.model,(modelCounts.get(usage.model)??0)+1);
    }
    if(!reported) return null;
    const round=(key,value)=>key==='cost_usd'?Math.round(value*1e6)/1e6:Math.round(value);
    const totals=Object.fromEntries(keys.map(key=>[key,n[key]?round(key,sum[key]):null]));
    const per_accepted=Object.fromEntries(keys.map(key=>[key,acceptedWith[key]?round(key,sum[key]/acceptedWith[key]):null]));
    const coverage=Object.fromEntries(keys.map(key=>[key,{
      reported:n[key], finished, accepted_reported:acceptedWith[key], accepted_finished:acceptedFinished,
      per_accepted_label:'Reported '+figureLabels[key]+' across eligible finished results per accepted result reporting that metric',
      outliers_excluded:outliers[key], incomplete_excluded:finished-n[key]-outliers[key],
      accepted_outliers_excluded:acceptedOutliers[key],
      accepted_incomplete_excluded:acceptedFinished-acceptedWith[key]-acceptedOutliers[key],
      state:outliers[key]>0?'outliers_excluded':n[key]===0?'absent':n[key]===finished?'complete':'partial',
    }]));
    const ordered=[...modelCounts].sort(([a,an],[b,bn])=>bn-an||(a<b?-1:a>b?1:0));
    const models=Object.fromEntries(ordered.slice(0,5));
    const other_model_reports=ordered.slice(5).reduce((sum,[,count])=>sum+count,0);
    return {source:'worker_reported',finished,reported,accepted_reported,totals,per_accepted,coverage,models,other_model_reports};
  }
  // One authoritative finished report per request. Exists checks avoid multiplying a job by retries, runs, or duplicate events.
  couldNotCheckRecord(worker,kind,days=7) {
    const since=iso(this.nowMs()-days*86400000);
    const rows=this.db.prepare(`SELECT
      EXISTS(SELECT 1 FROM lifecycle_events e WHERE e.request_id=a.request_id
        AND (e.claim_id=r.claim_id OR e.claim_id IS NULL) AND e.type='check_passed') bridge_pass,
      EXISTS(SELECT 1 FROM lifecycle_events e WHERE e.request_id=a.request_id
        AND (e.claim_id=r.claim_id OR e.claim_id IS NULL) AND e.type='check_failed' AND ${testFailureEventSql('e')}) bridge_fail,
      EXISTS(SELECT 1 FROM lifecycle_events e WHERE e.request_id=a.request_id
        AND (e.claim_id=r.claim_id OR e.claim_id IS NULL)
        AND ((e.type='check_failed' AND (e.reason LIKE '%;blocker=%' OR e.reason LIKE '%;error%'
          OR e.reason LIKE '%;interrupted%' OR e.reason LIKE '%;timed_out%' OR e.reason LIKE '%;cancelled%'
          OR (e.reason LIKE '%;phase=%' AND e.reason NOT LIKE '%;phase=check;%')))
        OR (e.type='check_skipped' AND e.reason NOT IN ('no_changes','auto_check_already_attempted')))) bridge_unavailable,
      EXISTS(SELECT 1 FROM worker_runs w WHERE w.request_id=a.request_id AND w.claim_id=r.claim_id AND w.kind='check' AND w.exit_code=0) worker_pass,
      EXISTS(SELECT 1 FROM worker_runs w WHERE w.request_id=a.request_id AND w.claim_id=r.claim_id AND w.kind='check' AND w.exit_code NOT IN (0,77)) worker_fail,
      (EXISTS(SELECT 1 FROM worker_run_limits w WHERE w.request_id=a.request_id AND w.claim_id=r.claim_id) OR
       EXISTS(SELECT 1 FROM worker_runs w WHERE w.request_id=a.request_id AND w.claim_id=r.claim_id AND w.kind='check' AND w.exit_code=77)) worker_unavailable,
      EXISTS(SELECT 1 FROM worker_runs w WHERE w.request_id=a.request_id AND w.claim_id=r.claim_id AND w.kind IS NULL) worker_unclassified,
      dr.report_id IS NOT NULL has_delegated_result,json_extract(dr.fields,'$.verification.state') verification_state
      FROM reports r CROSS JOIN assignments a USING(request_id) LEFT JOIN delegated_results dr ON dr.report_id=r.receipt_id
      WHERE a.status='finished' AND r.late=0 AND r.created_at>=? AND a.target_worker=? AND ${queueKindSql}=?
        AND json_extract(a.payload,'$.execution_scope')='implementation'`).all(since,worker,kind);
    const outcomes={no_check_run:0,check_failed:0,check_unavailable:0};
    const passing={bridge_verified_only:0,worker_attested_only:0,both:0};
    const evidence={[TRUST.bridge]:0,[TRUST.worker]:0};
    let count=0,unclassified_worker_runs=0;
    for(const row of rows) {
      if(row.worker_unclassified) unclassified_worker_runs++;
      const verified=isBridgeVerified(row.has_delegated_result,row.verification_state,row.bridge_pass);
      // Keep historical evidence counts, but a new typed result must not be
      const bridgeFailed=row.has_delegated_result?row.verification_state==='failed':Boolean(row.bridge_fail);
      const bridgeUnavailable=!row.has_delegated_result&&row.bridge_unavailable;
      // advertised as bridge-verified merely because an old check ran.
      if(verified||(!row.has_delegated_result&&(row.bridge_fail||row.bridge_unavailable))) evidence[TRUST.bridge]++;
      if(row.worker_pass||row.worker_fail||row.worker_unavailable) evidence[TRUST.worker]++;
      if(verified||row.worker_pass) {
        passing[verified?(row.worker_pass?'both':'bridge_verified_only'):'worker_attested_only']++;
      } else {
        count++;
        if(bridgeFailed||row.worker_fail) outcomes.check_failed++;
        else if(bridgeUnavailable||row.worker_unavailable) outcomes.check_unavailable++;
        else outcomes.no_check_run++;
      }
    }
    return {n:rows.length,window_days:days,count,outcomes,passing,evidence,unclassified_worker_runs};
  }
  queueWaitsMs(worker,kind) { return this.forecastFigure('queueWaitEvidence',worker,kind).waits_ms; }
  defaultValidUntil(worker,kind) {
    const evidence=this.forecastFigure('queueWaitEvidence',worker,kind), days=evidence.window_days, waits=evidence.waits_ms;
    if(waits.length<QUEUE_WINDOW.minSamples) return {valid_until:null,source:'insufficient_history',p90_ms:null,samples:waits.length,
      expired_lower_bounds:evidence.expired_lower_bounds,window_days:days,factor:QUEUE_WINDOW.factor,floor_ms:QUEUE_WINDOW.minMs,cap_ms:QUEUE_WINDOW.maxMs,
      min_samples:QUEUE_WINDOW.minSamples,worker,kind};
    const p90=waits[Math.min(waits.length-1,Math.ceil(waits.length*0.9)-1)];
    const windowMs=Math.min(QUEUE_WINDOW.maxMs,Math.max(QUEUE_WINDOW.minMs,p90*QUEUE_WINDOW.factor));
    return {valid_until:iso(this.nowMs()+windowMs),source:'queue_p90',window_ms:Math.round(windowMs),p90_ms:p90,samples:waits.length,min_samples:QUEUE_WINDOW.minSamples,
      expired_lower_bounds:evidence.expired_lower_bounds,window_days:days,factor:QUEUE_WINDOW.factor,floor_ms:QUEUE_WINDOW.minMs,cap_ms:QUEUE_WINDOW.maxMs,worker,kind};
  }
  // Lanes of one owner derive different tokens from the same bridge-home
  // secret, so the exact stored token is not the only proof of that owner: a
  // presented home derivation also proves it when the stored hash is itself a
  // home derivation for this job. A different owner's secret derives neither.
  homeOwnerProof(id, token, ownerHash) {
    const secret = readOwnerSecret(this.ownerSecretFile);
    if (!secret || typeof token !== 'string') return { presented: false, stored: false };
    let handle;
    try { handle = this.db.prepare('SELECT subagent_id FROM continuing_subagent_jobs WHERE request_id=?').get(id)?.subagent_id; }
    catch { handle = undefined; }
    const candidates = homeOwnerTokens(secret, id, handle);
    const presented = candidates.some(candidate => candidate.length === token.length &&
      timingSafeEqual(Buffer.from(candidate), Buffer.from(token)));
    const stored = candidates.some(candidate => hash(candidate) === ownerHash);
    return { presented, stored };
  }
  // True when token is one of this home's owner derivations bound to this
  // exact request id. It proves the owner without any stored row. An explicit
  // continuing handle is deliberately not a candidate here: its derivation
  // (ordinary-stdio-work:<handle>) is the same for every id, so accepting it
  // would let any handle-token holder probe whether an arbitrary id exists
  // (unknown_request for absent, assignment-not-found for present). Only the
  // id-bound derivations (HMAC(secret, id) and the default handle derived
  // from the id) prove this exact ID; handle ownership of a stored job is
  // checked against its row by homeOwnerProof/owner instead.
  homeOwnerPresented(id, token) {
    return this.homeOwnerTokenMatches(id, token, undefined);
  }
  // A submit has no stored row to probe: the owner's own session derives its token from its explicit handle, so the submit path accepts the handle derivation that the existence peek above refuses.
  homeOwnerSubmitting(id, token, handle) {
    return this.homeOwnerTokenMatches(id, token, handle);
  }
  homeOwnerTokenMatches(id, token, handle) {
    const secret = readOwnerSecret(this.ownerSecretFile);
    if (!secret || typeof token !== 'string' || !token) return false;
    return homeOwnerTokens(secret, id, handle).some(candidate => candidate.length === token.length &&
      timingSafeEqual(Buffer.from(candidate), Buffer.from(token)));
  }
  // The claims whose work is still the job's; null while every claim counts.
  requesterRelationshipEnded(id) {
    return !!this.db.prepare(`SELECT 1 FROM assignments a LEFT JOIN same_job_attempt_ledgers l ON l.job=a.request_id
      JOIN relationships r ON r.relationship_id=${sameJobAttempts.governing('l','a.relationship_id')}
      WHERE a.request_id=? AND r.ended_at IS NOT NULL`).get(id);
  }
  owner(id, token, {deleted=false,w2Readback=false}={}) {
    const row = this.db.prepare('SELECT owner_hash FROM assignments WHERE request_id=?').get(id)??this.pullQueue.ownerRow(id)??heldOwnerRow(this.db,id);
    if (!row) throw ownerAccessError('assignment not found');
    if (!row.owner_hash) throw ownerAccessError('legacy request requires operator adoption');
    const got = Buffer.from(hash(token || ''), 'hex'), expected = Buffer.from(row.owner_hash, 'hex');
    if(this.requesterRelationshipEnded(id)) {
      // This is the existing exact W2 readback only, not recovery via an operator role or the old bearer.
      // Even a home-derived token used as the revoked request's own credential is not independent proof.
      if(!w2Readback||got.equals(expected)||!this.homeOwnerPresented(id,token)||
        this.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(id)?.status!=='finished')
        throw ownerAccessError('assignment not found');
      if(!deleted)this.assertProtocolAvailable(id);
      return;
    }
    if (got.length !== expected.length || !timingSafeEqual(got, expected)) {
      const proof = this.homeOwnerProof(id, token, row.owner_hash);
      if (!(proof.presented && proof.stored)) {
        const error = ownerAccessError('invalid owner capability');
        // The caller proved this home's owner credentials, but the job was
        // stored under a token this home cannot derive (for example a receipt
        // token from another home), so the bridge cannot attribute it here.
        if (proof.presented) error.owner_unattributable = true;
        throw error;
      }
    }
    if(!deleted)this.assertProtocolAvailable(id);
  }
  ackLegacyResult(id,ownerToken,{eventId,receiptId,threadId,environmentId}) {
    return this.transaction(()=>{
      this.owner(id,ownerToken);
      const row=this.get(id), delivery=row.result_delivery;
      if(row.status!=='finished'||!validT3ThreadId(threadId)||row.delivery_mode!==`t3:${threadId}`||row.revised_by||
        !delivery||delivery.event_id!==eventId||delivery.report_receipt_id!==receiptId||
        row.thread_id!==threadId||row.environment_id!==environmentId||
        delivery.attempt_state!=='attempt_observed'||!['delivered','uncertain'].includes(delivery.delivery_state))
        throw new Error('result delivery not available');
      this.db.prepare(`INSERT INTO legacy_result_acks (request_id,event_id,report_receipt_id,thread_id,environment_id,acknowledged_at)
        VALUES (?,?,?,?,?,?) ON CONFLICT(request_id) DO NOTHING`).run(id,eventId,receiptId,threadId,environmentId,this.stamp());
      const saved=this.db.prepare(`SELECT acknowledged_at FROM legacy_result_acks
        WHERE request_id=? AND event_id=? AND report_receipt_id=? AND thread_id=? AND environment_id=?`)
        .get(id,eventId,receiptId,threadId,environmentId);
      if(!saved)throw new Error('result delivery not available');
      return {request_id:id,event_id:eventId,report_receipt_id:receiptId,acknowledgment:'acknowledged',...saved};
    });
  }
  destinationConfigurationError(id,error) {
    // The hook must never change the public failure, whatever it throws.
    try { this.onConfigError?.(error); } catch { /* diagnostic only */ }
    // Never return parser fragments, filesystem paths or resolver exception text.
    const cause=error instanceof SyntaxError?'invalid JSON configuration':'configuration could not be loaded';
    return destinationError({error:'destination_configuration_invalid',request_id:id,
      message:'Current destination configuration is unavailable or invalid; restore it before a new admission. Cause: '+cause});
  }
  destinationSnapshot(worker,execution,payload,{required=false,resolve=()=>this.destinationProfile(),confirmedRepository=null}={}) {
    try {
      if(!required&&this.destinationProfile===null&&this.workers.workers.get(worker)?.destination===undefined)return null;
      if(typeof this.destinationProfile!=='function')throw new Error('destination resolver required');
      const profile=resolve();
      if(profile&&typeof profile.then==='function')throw new Error('destination resolver must be synchronous');
      return destinationDisclosure(profile,worker,execution,payload,{repoConfirmed:repo=>repo===confirmedRepository||repoConfirmed(this.db,payload.request_id,worker,repo)});
    } catch(error) {
      throw this.destinationConfigurationError(payload.request_id,error);
    }
  }
  destinationApproval(id) {
    const row=this.db.prepare('SELECT * FROM destination_approvals WHERE request_id=?').get(id);
    return row?{revision:row.revision,snapshot:JSON.parse(row.snapshot),actor:JSON.parse(row.actor),approved_at:row.approved_at}:null;
  }
  destinationFields(id) {
    const approval=this.destinationApproval(id),block=this.db.prepare('SELECT body FROM destination_blocks WHERE request_id=?').get(id);
    return {...(approval?{destination_approval:approval}:{}),...(block?{destination_changed:JSON.parse(block.body)}:{})};
  }
  destinationClaimFields(id) {
    const revision=this.db.prepare('SELECT destination_revision FROM claims WHERE request_id=?').get(id)?.destination_revision;
    return revision?{destination_revision:revision}:{};
  }
  destinationGeneration(id) {
    const row=this.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(id);
    if(!row)return null;
    const claim=this.db.prepare('SELECT claim_id,epoch FROM claims WHERE request_id=?').get(id);
    return {status:row.status,claim_id:claim?.claim_id??null,epoch:claim?.epoch??0,
      approved_revision:this.destinationApproval(id)?.revision??null,protocol_revision:this.isProtocolJob(id)?this.protocolRevision(id):null};
  }
  recordDestinationRefusalInTransaction(id,observed,details) {
    if(!this.db.isTransaction)throw new Error('destination refusal requires transaction');
    const current=this.destinationGeneration(id);
    if(!observed||!current||!['queued','claimed'].includes(current.status)||
      JSON.stringify(current)!==JSON.stringify(observed))return false;
    const body=JSON.stringify(details),old=this.db.prepare('SELECT body FROM destination_blocks WHERE request_id=?').get(id);
    if(old?.body===body)return true;
    this.db.prepare('INSERT INTO destination_blocks(request_id,body) VALUES(?,?) ON CONFLICT(request_id) DO UPDATE SET body=excluded.body').run(id,body);
    const comparison=(details.differences??[]).map(d=>d.field+': '+JSON.stringify(d.approved)+' -> '+JSON.stringify(d.current)).join('; ');
    const note='BLOCKED: '+details.error+'. '+details.message+(comparison?' '+comparison:'');
    this.db.prepare('INSERT INTO notifications(id,kind,request_id,body,created_at) VALUES(?,?,?,?,?)').run(
      'evt_'+randomUUID(),this.deliveryKind(id,'blocker'),id,
      JSON.stringify({note,destination_change:true,destination_generation:observed}),this.stamp());
    return true;
  }
  destinationClaimable(approval,current) {
    return approval?current?.revision===approval.revision&&current.policy.allowed:!current;
  }
  destinationAdmissionInTransaction(id) {
    if(!this.db.isTransaction)throw new Error('destination admission requires transaction');
    const approval=this.destinationApproval(id);
    // No migration invents approval; unbound jobs must check the current declaration.
    const observed=this.destinationGeneration(id);
    const row=this.db.prepare('SELECT payload,target_worker,execution FROM assignments WHERE request_id=?').get(id);
    let current=null,details;
    // This synchronous read is the destination snapshot linearization point. No await
    // or external publication lock is claimed; later file edits apply to later admissions.
    try {
      current=this.destinationSnapshot(row.target_worker,row.execution,JSON.parse(row.payload),{required:!!approval});
    }
    catch(error){details=error.destination;}
    if(!details&&this.destinationClaimable(approval,current))return null;
    const error=details?.error??(!approval?'destination_approval_required':current?.revision!==approval.revision?'destination_changed':'destination_policy_denied');
    details={error,request_id:id,approved_revision:approval?.revision??null,current_revision:current?.revision??null,
      approved:approval?.snapshot??null,current,differences:destinationDifferences(approval?.snapshot,current),
      message:error==='destination_approval_required'?'The current worker declares a destination but this job has no approval. Ask the owner to cancel and resubmit a new request ID after approving its current revision.':
        error==='destination_changed'?'The declared destination changed. Cancel and resubmit a new request ID after approving its current revision.':
        error==='destination_policy_denied'?'Current repository policy refuses this destination; approval does not override policy.':
        'Current destination configuration is unavailable or invalid. Restore it; this job cannot fall back to legacy admission.'};
    this.recordDestinationRefusalInTransaction(id,observed,details);
    return {destination_refusal:details};
  }
  destinationGrantedInTransaction(id) {
    const approval=this.destinationApproval(id);
    if(approval)this.db.prepare('UPDATE claims SET destination_revision=? WHERE request_id=?').run(approval.revision,id);
    this.db.prepare('DELETE FROM destination_blocks WHERE request_id=?').run(id);
    this.db.prepare("UPDATE notifications SET state='suppressed',last_error='destination admission superseded refusal' WHERE request_id=? AND kind IN ('wait','blocker') AND state IN ('pending','failed') AND json_valid(body) AND json_extract(body,'$.destination_change')=1").run(id);
    return this.destinationClaimFields(id);
  }
  destinationOutcome(result) {
    // Throw only after the owning transaction committed its durable refusal.
    if(result?.destination_refusal)throw destinationError(result.destination_refusal);
    return result;
  }
  // A job that ended with nothing to apply: cancelled (other than withdrawn by a live correction), or finished with no patch.
  // The patch fact is the stored result outcome (delegated_results.fields.result_outcome: completed/partial carry a result or
  // candidate); a report with no delegated result row falls back to reports.outcome.
  terminalNoPatch(id) {
    const a=this.db.prepare('SELECT status,cancelled_reason FROM assignments WHERE request_id=?').get(id);
    if(a?.status==='cancelled') return a.cancelled_reason!=='revised';
    if(a?.status!=='finished') return false;
    const r=this.db.prepare("SELECT r.outcome,json_extract(dr.fields,'$.result_outcome') result_outcome FROM reports r LEFT JOIN delegated_results dr ON dr.report_id=r.receipt_id WHERE r.request_id=?").get(id);
    if(!r) return true;
    return r.result_outcome!==null?!['completed','partial'].includes(r.result_outcome):r.outcome!=='completed';
  }
  // H-13: a terminal no-patch job gets one linked replacement per lineage, and only after its effects are settled.
  // Checked inside the submit transaction, so two racing corrections cannot both pass. No trigger: that would need a migration.
  assertReplacementAllowed(priorId) {
    if(!this.terminalNoPatch(priorId)) return;
    // A second replacement of the same job is refused earlier by assertLinkedReplacementAllowed (replacement_already_linked).
    // This adds the lineage cap: the one replacement may not itself be replaced when it also ends with no patch.
    const parent=this.db.prepare('SELECT prior_id FROM job_revisions WHERE request_id=?').get(priorId);
    if(parent&&this.terminalNoPatch(parent.prior_id)) throw new Error(`replacement_limit: ${priorId} is itself the one replacement of ${parent.prior_id}; send a new job instead of a second correction`);
    const unsettled=[];
    if(this.uncertainDeliveries(priorId)) unsettled.push('a result delivery may have reached its destination');
    const stop=this.sandboxStop(priorId,true).sandbox_stop.unverified;
    if(stop.length) unsettled.push(`${stop.length} check sandbox(es) not proven stopped`);
    if(unsettled.length) throw new Error(`replacement_prior_effects_unknown: ${priorId} has unsettled effects (${unsettled.join('; ')}). Reconcile first, then send the correction again.`);
  }
  checkRetry(payload, deliveryOrThreadId, environmentId, ownerToken, review=false, priority='normal', meta=null, identity=payload, targetWorker=undefined, execution=null, requiredCapabilities=null, commandKey=null, supersedes=null, destinationRevision=null, revises=null, follows=null, callerWaiting=undefined,w2Horizon=null,returnRequest=null) {
    // R-071: a request admitted before the identity carried server defaults hashed `{assignment,w2_return:horizon}`. An exact retry of
    // it is still the same request, so the legacy encoding is also accepted against the stored hash; the receipt stays the original.
    let legacyIdentity=w2Horizon?w2ReturnLegacyIntent(identity,w2Horizon):null;
    identity=w2ReturnIntent(identity,w2Horizon);
    const wantMode=this.returnModeOf(returnRequest,w2Horizon);
    validateSubmitKey(commandKey);
    const m=normalizeMeta(meta);
    const {deliveryValue}=deliveryColumns(deliveryOrThreadId);
    if(!['normal','background'].includes(priority)) throw new Error('invalid priority');
    const old=this.db.prepare('SELECT * FROM assignments WHERE request_id=?').get(payload.request_id);
    if(old&&this.requesterRelationshipEnded(payload.request_id))this.owner(payload.request_id,ownerToken);
    if(supersedes!==null&&(!supersedes||typeof supersedes!=='object'||Array.isArray(supersedes)||
      Object.keys(supersedes).some(k=>!['target_id','target_token'].includes(k))||
      typeof supersedes.target_id!=='string'||!/^[-\w]{8,128}$/.test(supersedes.target_id))) throw new Error('invalid supersedes');
    const targetId=supersedes?.target_id??null;
    const previous=this.db.prepare('SELECT target_id FROM submit_supersedes WHERE request_id=?').get(payload.request_id);
    if(targetId===payload.request_id) throw new Error('supersede_cycle');
    // A correction proves the prior owner's capability. Withdrawal is a separate, keyed opt-in.
    if(revises!==null) {
      if(!revises||typeof revises!=='object'||Array.isArray(revises)||Object.keys(revises).some(k=>!['prior_id','prior_token','withdraw_prior','require_active_prior'].includes(k))||
        typeof revises.prior_id!=='string'||!/^[-\w]{8,128}$/.test(revises.prior_id)||typeof revises.prior_token!=='string') throw new Error('invalid revises: use {prior_id, prior_token, withdraw_prior?, require_active_prior?}');
      if(Object.hasOwn(revises,'withdraw_prior')&&revises.withdraw_prior!==true) throw new Error('withdraw_prior must be true when supplied');
      if(Object.hasOwn(revises,'require_active_prior')&&(revises.require_active_prior!==true||!revises.withdraw_prior)) throw new Error('require_active_prior requires withdraw_prior and must be true when supplied');
      if(revises.withdraw_prior&&commandKey===null) throw new Error('withdraw_prior requires command_key');
      if(supersedes) throw new Error('revises_and_supersedes: a correction does not cancel its prior job; send one of them');
      if(revises.prior_id===payload.request_id) throw new Error('revises_cycle');
      const prior=this.db.prepare('SELECT revision,status FROM assignments WHERE request_id=?').get(revises.prior_id);
      if(!prior) throw new Error('revises_prior_not_found');
      this.owner(revises.prior_id,revises.prior_token);
      if(!old&&revises.require_active_prior) {
        const active=this.db.prepare(`SELECT 1 FROM assignments WHERE request_id=? AND target_worker=? AND status IN ('queued','claimed')
          AND ${live(this.nowMs())} AND NOT EXISTS(SELECT 1 FROM facade_withdrawals f WHERE f.request_id=assignments.request_id)`)
          .get(revises.prior_id,targetWorker??'dot');
        if(!active) throw new Error('revises_prior_not_active: the prior job no longer waits for this worker');
      }
      // Plain revisions promise not to withdraw the earlier grant. Don't create two
      // branches of authority over a live question; leave the original untouched.
      // A keyed withdrawal retires the exact question in the cancellation
      // transaction without treating cancellation as proof that its run stopped.
      if(!old&&!revises.withdraw_prior&&this.correctionWaitingForQuestion(revises.prior_id,prior.status))
        throw new Error('revises_prior_question_open: resolve the question on the original job before correcting it, or explicitly withdraw the original through its authorized route.');
      if(!old) assertLinkedReplacementAllowed(this.db,revises.prior_id,prior.status,payload.request_id);
      if(!old&&revises.withdraw_prior&&['queued','claimed'].includes(prior.status)&&this.isProtocolJob(revises.prior_id))
        throw new Error('withdraw_prior requires the protocol cancellation path for this prior job');
      // The same revision under another request_id is a duplicate in the metrics, not a correction.
      if(m.revision!==null&&prior.revision!==null&&canonicalMetaValue('revision',prior.revision)===canonicalMetaValue('revision',m.revision)) throw new Error('revises_same_revision: a correction must carry a different --revision (meta.revision) from the job it revises');
    }
    if(revises&&!old) this.assertReplacementAllowed(revises.prior_id);
    const priorId=revises?.prior_id??null;
    if(follows!==null) {
      if(!follows||typeof follows!=='object'||Array.isArray(follows)||Object.keys(follows).some(k=>!['prior_id','prior_token'].includes(k))||
        typeof follows.prior_id!=='string'||!/^[-\w]{8,128}$/.test(follows.prior_id)||typeof follows.prior_token!=='string') throw new Error('invalid follows: use {prior_id, prior_token}');
      if(revises||supersedes) throw new Error('follows cannot be combined with revises or supersedes');
      if(follows.prior_id===payload.request_id) throw new Error('follows cycle');
      this.owner(follows.prior_id,follows.prior_token);
      const prior=this.db.prepare('SELECT status,cancelled_reason FROM assignments WHERE request_id=?').get(follows.prior_id);
      // "Stop, then go on from here": a cancelled job may be continued. Not one that its worker refused: the owner decides first,
      // and a refusal is not to be sent on as if it were ordinary work (same-job-attempts.mjs ASK_THE_USER). A finished job can be
      // continued after any report: its sender has read it. A job that is stored already is not judged again.
      if(!['finished','cancelled'].includes(prior?.status)) throw new Error('follows predecessor must be finished or cancelled');
      if(!old&&prior.status==='cancelled'&&(/^(?:safety_)?refusal:/.test(prior.cancelled_reason??'')||sameJobAttempts.wasRefused(this.db,follows.prior_id)))
        throw new Error('follows predecessor was refused by its worker: read the reason with dalan get, and decide with your user what to do');
    }
    const followsId=follows?.prior_id??null;
    const previousFollow=this.db.prepare('SELECT prior_id FROM job_follows WHERE request_id=?').get(payload.request_id);
    const previousRevision=this.db.prepare('SELECT prior_id FROM job_revisions WHERE request_id=?').get(payload.request_id);
    // Both capabilities are required even when returning an already-committed receipt.
    if(old&&(supersedes||previous||revises||previousRevision||follows||previousFollow)) this.owner(payload.request_id,ownerToken);
    let target;
    if(supersedes) {
      target=this.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(targetId);
      if(!target) throw new Error('supersede_target_not_found');
      if(typeof supersedes.target_token!=='string') throw new Error('invalid owner capability');
      this.owner(targetId,supersedes.target_token);
      if(Object.hasOwn(payload,'protocol')||this.isProtocolJob(payload.request_id)||this.isProtocolJob(targetId))
        throw new Error('supersede_native_unsupported');
    }
    if(!old) {
      // A requeued claim is not proof that its remote compute stopped: refuse all claim history.
      if(supersedes&&(target.status!=='queued'||this.db.prepare('SELECT 1 FROM claims WHERE request_id=?').get(targetId)))
        throw new Error('supersede_target_not_queued');
      return null;
    }
    if(this.isProtocolJob(payload.request_id)) {
      this.owner(payload.request_id,ownerToken);
      this.assertProtocolAvailable(payload.request_id);
      identity={...identity,protocol:validateProtocol(payload.protocol)};
      if(legacyIdentity) legacyIdentity={...legacyIdentity,protocol:identity.protocol};
    }
    let storedInputs;
    try {storedInputs=JSON.parse(old.payload)?.inputs;} catch {} // Exact hashes still decide a historical unreadable payload.
    const variants=[...repositoryRetryIdentities(identity,storedInputs,!!w2Horizon),
      ...(legacyIdentity?repositoryRetryIdentities(legacyIdentity,storedInputs,true):[])];
    const payloadHashes=new Set(variants.map(value=>hash(JSON.stringify(canonical(value))))),ownerHash=hash(ownerToken);
    const sameHash=stored=>payloadHashes.has(stored);
    const approval=this.destinationApproval(payload.request_id);
    // A retry is compared with the worker the job was admitted to, not one it has since been handed to.
    const admitted=sameJobAttempts.admittedWorker(this.db,payload.request_id)??old.target_worker;
    // Authenticate before revealing or comparing the approval binding.
    if(approval)this.owner(payload.request_id,ownerToken);
    if((approval?.revision??null)!==destinationRevision)throw new Error('destination approval conflict: retry the original revision; cancel and resubmit to approve a change');
    if(callerWaiting!==undefined&&!!old.caller_waiting!==callerWaiting) throw new Error('request_id conflict: caller_waiting changed');
    const command=this.db.prepare('SELECT * FROM owner_submit_commands WHERE request_id=?').get(payload.request_id);
    // Authenticate before revealing key existence or replaying its receipt.
    if(commandKey!==null||command) this.owner(payload.request_id,ownerToken);
    if(commandKey!==null) {
      if(!command||command.key_digest!==hash(commandKey)) throw new Error('EXISTS: assignment already submitted under another command');
      const intentOf=id=>submitIntentDigest(id,deliveryValue,environmentId,review,priority,m,targetWorker??admitted,execution??old.execution,requiredCapabilities,destinationRevision,this.legacyFixNames);
      const intents=new Set(variants.map(intentOf)),sameIntent=stored=>intents.has(stored);
      const receipt=JSON.parse(command.receipt);
      delete receipt.offer_fingerprint; // Private recovery evidence, not part of the submit reply.
      if((previous?.target_id??null)!==targetId||(previousRevision?.prior_id??null)!==priorId||(previousFollow?.prior_id??null)!==followsId||!!receipt.withdraw_prior!==!!revises?.withdraw_prior||!!receipt.require_active_prior!==!!revises?.require_active_prior||command.owner_hash!==ownerHash||!sameIntent(command.intent_digest)) throw new Error('KEY_CONFLICT: command intent changed');
      return {...receipt,duplicate:true,...this.replayReturnRecord(payload.request_id,wantMode,returnRequest?.route),...(approval?{destination_approval:approval}:{})};
    }
    if(command) throw new Error('EXISTS: command_key required to retry this assignment');
    if ((previous?.target_id??null)!==targetId || (previousRevision?.prior_id??null)!==priorId || (previousFollow?.prior_id??null)!==followsId || (targetWorker!==undefined&&admitted!==targetWorker) || (execution!==null&&old.execution!==execution) || (requiredCapabilities!==null&&old.required_capabilities!==JSON.stringify(requiredCapabilities)) || !sameHash(old.payload_hash) || old.delivery!==deliveryValue || old.environment_id!==(environmentId??'') || old.owner_hash!==ownerHash || !!old.review!==!!review || old.priority!==priority || metaFields.some(k=>old[k]!=null&&m[k]!=null&&canonicalMetaValue(k,old[k])!==canonicalMetaValue(k,m[k]))) throw new Error('request_id conflict');
    return {request_id:payload.request_id,status:old.status,duplicate:true,...this.replayReturnRecord(payload.request_id,wantMode,returnRequest?.route),...(approval?{destination_approval:approval}:{})};
  }
  // v3 W2.1: the return record is sealed in the admission transaction. A request names a mode only to refuse a different one:
  // a script that names nothing gets the safe default (or, on a replay, the one already sealed). v1 has no receiver_actuated
  // record, and native_followed is exclusive compatibility, never a second automatic wake.
  returnModeOf(request,w2Horizon=null) {
    const mode=request?.mode;
    if(mode===undefined||mode===null)return null;
    const refuse=(code,message)=>Object.assign(new Error(`${code}: ${message}`),{code});
    if(mode==='receiver_actuated')throw refuse('return_mode_unsupported','receiver_actuated has no v1 return record; this job returns to the inbox (inbox_only)');
    if(!W2_RETURN_MODES.includes(mode))throw refuse('return_mode_invalid',`return mode must be one of ${W2_RETURN_MODES.join(', ')}`);
    if(mode==='native_followed'&&!['mcp-tasks','claude-transcript'].includes(request.route))
      throw refuse('return_mode_requires_native_tasks','native_followed requires a recognized exclusive native route');
    if(mode==='native_followed'&&w2Horizon)throw refuse('return_mode_conflict','the opt-in W2 return is inbox_only');
    return mode;
  }
  // What a submit tells the requester: where the result waits and for how long. Absent for a job admitted before this existed.
  returnRecordFields(id) {
    const record=w2ReturnRecord(this.db,id);
    return record?{return_record:record}:{};
  }
  // A replay returns the same job and mode and never downgrades it (or upgrades a job that never had one).
  replayReturnRecord(id,wantMode,wantRoute=null) {
    const record=w2ReturnRecord(this.db,id);
    const sealedRoute=record?.mode==='native_followed'&&wantMode==='native_followed'?this.db.prepare(
      "SELECT json_extract(admission_seal,'$.delivery.native_route') AS route FROM w2_return_binding WHERE request_id=?").get(id)?.route:null;
    if(sealedRoute&&sealedRoute!==wantRoute)
      throw Object.assign(new Error('return_mode_conflict: a replay cannot change the original native following route'),{code:'return_mode_conflict'});
    if(wantMode!==null&&record?.mode!==wantMode)
      throw Object.assign(new Error(`return_mode_conflict: this job's return record is ${record?.mode??'absent'}; a replay cannot change it`),{code:'return_mode_conflict'});
    return record?{return_record:record}:{};
  }

  workerEnrollmentState(worker) {
    if(typeof this.workerEnrollmentLive!=='function')return 'enrolled'; // Offline Store callers retain their existing checks.
    try {
      const observed=this.workerEnrollmentLive(worker);
      return observed===true?'enrolled':observed===false?'revoked':'unknown';
    } catch {return 'unknown';}
  }
  assertWorkerEnrollment(worker) {
    const state=this.workerEnrollmentState(worker);
    if(state==='enrolled')return;
    const code=state==='revoked'?'worker_authority_revoked':'worker_authority_unconfirmed';
    const message=state==='revoked'?refusalText(code):'Current worker enrollment could not be verified. No new work or effect was authorized.';
    throw Object.assign(new Error(message),{code});
  }

  // identity: the assignment as the submitter sent it, when the stored payload differs (scope narrowing); a retry then still matches.
  relationshipForSubmission(worker,relationshipId=null) {
    this.assertWorkerEnrollment(worker??'dot');
    // The latest relationship is the last one inserted (rowid), never the newest wall-clock stamp: a clock that stepped back must not
    // make a re-paired worker's new relationship sort older than the ended one.
    const relationship=this.db.prepare('SELECT * FROM relationships WHERE counterpart_ref=? ORDER BY rowid DESC LIMIT 1').get(worker??'dot');
    if(relationshipId!==null&&relationshipId!==relationship?.relationship_id) throw new Error('relationship_mismatch');
    if(relationship?.ended_at) throw new Error(refusalText('relationship_ended',`The relationship for this worker ended at ${relationship.ended_at}.`));
    return relationship;
  }
  // The first job's owner receipt controls this handle, independently of the shared worker relationship.
  // Per-job operations still require each job's original owner receipt.
  subagentOwner(subagentId, credential) {
    if(typeof subagentId!=='string'||!/^sg_[A-Za-z0-9_-]{22,80}$/.test(subagentId)||
       typeof credential!=='string'||!credential||credential.length>128) throw ownerAccessError('subagent_unavailable');
    const row=this.db.prepare('SELECT * FROM continuing_subagents WHERE subagent_id=?').get(subagentId);
    const expected=Buffer.from(row?.owner_hash??'00'.repeat(32),'hex');
    const permitted=timingSafeEqual(expected,Buffer.from(hash(credential),'hex'));
    if(!row||!permitted) throw ownerAccessError('subagent_unavailable');
    return row;
  }
  checkSubagentSubmission(requestId, ownerToken, options, links=[]) {
    const known=this.db.prepare('SELECT subagent_id FROM continuing_subagent_jobs WHERE request_id=?').get(requestId);
    const subagentId=options?.id;
    if(subagentId===undefined) {
      if(known||options?.credential!==undefined) throw ownerAccessError('subagent_unavailable');
      return null;
    }
    if(typeof subagentId!=='string'||!/^sg_[A-Za-z0-9_-]{22,80}$/.test(subagentId)||
       (options.credential!==undefined&&(typeof options.credential!=='string'||!options.credential||options.credential.length>128)))
      throw ownerAccessError('subagent_unavailable');
    if(known?.subagent_id!==subagentId&&(known||this.hasAssignment(requestId))) throw ownerAccessError('subagent_unavailable');
    const exists=this.db.prepare('SELECT 1 FROM continuing_subagents WHERE subagent_id=?').get(subagentId);
    // An explicit prior receipt must never create a replacement for a missing handle.
    const binding=exists||options.credential!==undefined?this.subagentOwner(subagentId,options.credential??ownerToken):null;
    for(const linked of links.filter(Boolean)) {
      if(this.db.prepare('SELECT subagent_id FROM continuing_subagent_jobs WHERE request_id=?').get(linked)?.subagent_id!==subagentId)
        throw ownerAccessError('subagent_unavailable');
    }
    // v3 Rv3-A: new logical work after an unresolved offer needs a named choice: wait, stop, or explicit overlap.
    let overlap=false;
    if(!known&&exists) {
      if(options.overlap!==undefined&&typeof options.overlap!=='boolean') throw new Error('invalid overlap');
      // Only the linked prior is exempt; another open sibling still needs the wait/stop/overlap choice.
      const linked=links.filter(Boolean);
      const exempt=linked.length?` AND j.request_id NOT IN (${linked.map(()=>'?').join(',')})`:'';
      const open=this.db.prepare(`SELECT j.request_id FROM continuing_subagent_jobs j JOIN assignments a ON a.request_id=j.request_id
        WHERE j.subagent_id=? AND a.status IN ('queued','claimed')${exempt} ORDER BY j.seq LIMIT 1`).get(subagentId,...linked);
      if(open&&options.overlap===true) overlap=true;
      else if(open) throw Object.assign(new Error(`subagent_offer_unresolved: ${open.request_id} is still open on this handle. `+
        'Wait for it (dalan_work_recover), stop it (dalan_work_withdraw while queued, otherwise cancel), or resend with overlap:true.'),
        {code:SUBAGENT_OFFER_UNRESOLVED,unresolved_request_id:open.request_id,remedies:SUBAGENT_OFFER_REMEDIES});
    }
    return {id:subagentId,binding,overlap};
  }
  /** Whether this result's admission promised an owner-report archive (the owner command receipt is the witness). */
  w2ArchivePromised(id) { return readW2Admission(this.db,id).state==='admitted'; }
  readW2Admission(id,ownerToken) {
    this.owner(id,ownerToken);
    return readW2Admission(this.db,id);
  }
  // Maintenance tick: the 7-day and 24-hour owner notices before a stored result's kept-until time (once each).
  sweepW2ExpiryNotices() { return this.inTransaction(()=>appendW2ExpiryNotices(this.db,this.nowMs())); }
  // The journal's projection plus the sealed mode, so the owner sees where this job's result waits.
  w2Projection(id) {
    const projected=readW2Return(this.db,id,{at:this.nowMs(),now:()=>this.nowMs()});
    return projected?{...projected,mode:w2ReturnRecord(this.db,id)?.mode??W2_DEFAULT_RETURN_MODE}:null;
  }
  readW2Inbox(id,ownerToken) {
    this.owner(id,ownerToken,{deleted:true,w2Readback:true});
    const gone=jobDeletion(this.db,id);
    if(gone)return {state:'deleted',deleted_at:gone.deleted_at};
    return this.w2Projection(id);
  }
  readW2Report(id,ownerToken,reference) {
    return this.inTransaction(()=>{
      this.owner(id,ownerToken,{w2Readback:true});
      return readW2Archive(this.db,id,reference,{at:this.nowMs(),now:()=>this.nowMs()});
    });
  }

  // Internal exact delivery scope, not a general-purpose reader and not an HTTP surface.
  // Resolve the original sealed owner return; no alternate path or artifact ID can substitute.
  w2WakeArtifactRead(item,started,expected,reference) {
    return this.inTransaction(()=>{
      const id=item?.request_id;
      const n=this.db.prepare(`SELECT request_id,kind,body FROM notifications WHERE id=? AND state='sending' AND attempt_id=?`)
        .get(item?.id,started?.attempt_id??null);
      if(n?.request_id!==id||n.kind!=='t3'||n.body!==null||this.paused()||jobDeletion(this.db,id))return null;
      const row=this.get(id);
      if(row.status!=='finished'||row.authority_revoked||row.cancellation_requested||row.revised_by||row.t3_muted||
        row.report?.result_authority===false||row.report?.late===true||
        !['delivery_mode','target_worker','thread_id','environment_id','parent_generation'].every(key=>row[key]===expected[key]))return null;
      return readW2Archive(this.db,id,reference,{at:this.nowMs(),now:()=>this.nowMs()});
    });
  }
  w2LegacyThreadEvidence(item,started,row) {
    if(!this.deliveryAttemptIsCurrent(item.id,started?.attempt_id??null))return null;
    return legacyT3Readback(this.db,item.id,row);
  }

  // These are internal Store seams only. A future transport must authenticate the installation and harness,
  // not pass through requester-chosen labels. No call here changes execution, delivery, or a waiter.
  #w2InboxPosition(id,ownerToken,binding={}) {
    this.owner(id,ownerToken);
    const owner=this.db.prepare(`SELECT a.owner_hash FROM assignments a
      JOIN w2_return_binding b USING(request_id) WHERE a.request_id=?`).get(id)?.owner_hash;
    if(!owner)throw ownerAccessError('w2_inbox_unavailable');
    if(!binding||typeof binding!=='object'||Array.isArray(binding)||
      Object.keys(binding).some(key=>!['installation','harness','kind'].includes(key)))
      throw new Error('w2_inbox_invalid_binding');
    const {installation,harness,kind=null}=binding;
    const label=value=>typeof value==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(value);
    if(!label(installation)||!label(harness)||(kind!==null&&!isContinuingEventKind(kind)))
      throw new Error('w2_inbox_invalid_binding');
    const scope={owner,installation,stream:hash(JSON.stringify(['w2-owner-recovery-v1',id,harness])),
      filter:kind??'*',requestId:id};
    // recheck turns on the disposition ledger, so a parked row keeps its reason for this installation after an ack.
    const positions=createW2InboxPositions({db:this.db,authorize:bound=>bound===scope,
      readRows:(_,{after,limit})=>readContinuingW2Rows(this.db,id,{after,limit}),
      recheck:(_,{sequence})=>readContinuingW2Rows(this.db,id,{after:sequence-1,limit:1})[0]??null});
    return {positions,scope};
  }

  readW2InboxPage(id,ownerToken,binding,options={}) {
    const {positions,scope}=this.#w2InboxPosition(id,ownerToken,binding);
    if(!options||typeof options!=='object'||Array.isArray(options)||
      Object.keys(options).some(key=>key!=='limit'))
      throw new Error('w2_inbox_invalid_options');
    return positions.read(scope,options);
  }

  // Operator-authenticated callers only: the bridge-wide owner inbox stream and its one server-stored position.
  readOwnerInboxPage(options={}) { return ownerInboxStream(this).read(options); }
  acknowledgeOwnerInboxPage(receipt) { return ownerInboxStream(this).acknowledge(receipt); }

  acknowledgeW2InboxPage(id,ownerToken,binding,receipt) {
    return this.inTransaction(()=>{
      const {positions,scope}=this.#w2InboxPosition(id,ownerToken,binding);
      return positions.acknowledge(scope,receipt);
    });
  }

  continuingEvents(id,ownerToken,options) {
    // One read transaction so the page, return projection, attempt and offer are a single snapshot.
    return this.inTransaction(()=>{
      this.owner(id,ownerToken);
      this.assertProtocolAvailable(id);
      const page=continuingPage(this.db,id,options);
      const w2=this.w2Projection(id);
      const current=this.db.prepare('SELECT claim_id,epoch FROM claims WHERE request_id=?').get(id);
      return {...page,current_attempt_id:attemptRef(id,current?.epoch,current?.claim_id),
        offer:this.ownerOfferView(id),history_retention:'retained_lifecycle_at_migration_and_new_events',...(w2?{w2_return:w2}:{})};
    });
  }
  // Only authenticated owner projections may call this, after owner/job fencing.
  continuingAttribution(id) {
    const row=this.db.prepare(`SELECT a.target_worker FROM assignments a
      JOIN continuing_subagent_jobs j ON j.request_id=a.request_id WHERE a.request_id=?`).get(id);
    return row?{selected_worker:row.target_worker}:{};
  }
  subagentHistory(subagentId, credential, after=0, limit=30) {
    this.subagentOwner(subagentId,credential);
    if(!Number.isSafeInteger(after)||after<0||!Number.isSafeInteger(limit)||limit<1||limit>30)
      throw new Error('invalid_subagent_page');
    const rows=this.db.prepare(`SELECT j.seq,j.request_id FROM continuing_subagent_jobs j JOIN assignments a USING(request_id)
      LEFT JOIN same_job_attempt_ledgers l ON l.job=a.request_id
      LEFT JOIN relationships r ON r.relationship_id=${sameJobAttempts.governing('l','a.relationship_id')}
      WHERE j.subagent_id=? AND j.seq>? AND r.ended_at IS NULL ORDER BY j.seq LIMIT ?`)
      .all(subagentId,after,limit+1);
    const work=rows.slice(0,limit).map(({request_id})=>{
      const item=this.get(request_id), status=this.requesterResultStatus(request_id,item.status);
      const report=status==='finished'?item.report:null, verified=report?.delegated_result?.verification;
      return {request_id,selected_worker:item.target_worker,status,...this.ownerQuestionFields(request_id),created_at:item.created_at,delivery_mode:item.delivery_mode,return_mode:w2ReturnRecord(this.db,request_id)?.mode??null,follows:item.follows??null,
        revises:item.revises??null,report:report?{receipt_id:report.receipt_id,outcome:report.outcome,
          summary:report.summary,result:report.result,created_at:report.created_at,
          ...(verified?{delegated_result:{verification:{state:verified.state,evidence:verified.evidence,reason:verified.reason}}}:{})}:null};
    });
    return {subagent_id:subagentId,work,next_after:rows.length>limit?rows[limit-1].seq:null};
  }
  requireRepositoryReady(assignment,worker) {
    if(!this.repositoryReady(assignment,worker))
      throw Object.assign(new Error('pinned_source_unavailable: the exact revision is not materialized for this worker'),{code:'DOT_BRIDGE_INFRASTRUCTURE',pinnedSourceUnavailable:true});
  }
  baseAdvanceAtAdmission(payload) {
    const repo=(payload.inputs??[]).find(input=>typeof input?.github_repo==='string')?.github_repo;
    if(repo===undefined) return undefined;
    // An owner file that cannot be read is not "no choice": the job takes the conservative value, never the wider default.
    try { return this.readBaseAdvance(repo); } catch { return 'refuse'; }
  }
  // The owner's enrolled target branch for the job's repository. A file that cannot be read binds nothing: the job is refused
  // rather than published to a branch nobody selected.
  ownerPrBaseAtAdmission(payload) {
    const repo=(payload.inputs??[]).find(input=>typeof input?.github_repo==='string')?.github_repo;
    if(repo===undefined) return undefined;
    try { return this.readPrBase(repo); } catch { return undefined; }
  }
  // The branch a job's draft will target because the owner's setting asks for it, or null. Any doubt is null: the job is admitted
  // as the patch it would have been without the setting.
  ownerSettingDraft(payload,{relationship,...job}) {
    try {
      const repo=payload.inputs?.[0]?.github_repo;
      if(typeof repo!=='string') return null;
      const setting=this.readAutoDraft(repo,payload.request_id);
      const target=setting?ownerSettingDraftTarget(payload,{...job,setting,bar:this.publicationBar}):null;
      if(!target||!this.stewardOn()) return null;
      const row=relationship&&this.db.prepare('SELECT relationship_id,ended_at,publish_grant FROM relationships WHERE relationship_id=?').get(relationship.relationship_id);
      const authority=row&&{relationship_id:row.relationship_id,ended:row.ended_at!=null,publish_grant:row.publish_grant==null?null:JSON.parse(row.publish_grant)};
      return workGrantProblem(authority,repo)?null:target;
    } catch { return null; }
  }
  // The target branch of the draft that the owner's setting asks for, frozen at admission, or null.
  ownerSettingTarget(requestId) {
    const frozen=readFrozenPublication(this.db,requestId);
    return frozen?.publication_by===OWNER_SETTING?frozen.base_ref:null;
  }
  // What the hand-over answer says about it, or null: which branch, what the draft shows, and how to refuse it.
  automaticDraft(requestId) {
    const target=this.ownerSettingTarget(requestId);
    if(target===null) return null;
    const row=this.db.prepare('SELECT target_worker,payload FROM assignments WHERE request_id=?').get(requestId);
    let trusted=false;
    try { trusted=trustsWorker(this.readAutoDraft(JSON.parse(row.payload).inputs[0].github_repo,requestId),row.target_worker); } catch { /* an unreadable setting trusts nobody */ }
    const opens=trusted?`By the owner's setting, the worker opens a public draft pull request against ${target}. If it opens none, Dalan opens it when this job finishes, unless the owner's check fails. The draft of Dalan`
      :`By the owner's setting, Dalan opens a public draft pull request against ${target} when this job finishes and passes the owner's check. It`;
    return {target_branch:target,note:`${opens} shows the changed files${trusted?', the commands the worker says it ran':''} and nothing from this request. To keep a job a patch, send it with publication patch_only (CLI: --publication patch_only).`};
  }
  // The target branch the requester selected for this job, frozen at admission (pr_base), or null when it named none.
  publicationTarget(requestId) {
    return readFrozenPublication(this.db,requestId)?.base_ref??null;
  }
  requirePublicationAdmission(payload,{continues=false}={}) {
    requirePublicationTarget(payload,{ownerPrBase:this.ownerPrBaseAtAdmission(payload)});
    requirePublicationRoute(payload,this.publicationBar,{continues});
  }
  verificationRequirements(payload,execution,{warn=true}={}) {
    // M-509: a job that must be published and has no selected target is refused here, at admission and in its preview alike.
    this.requirePublicationAdmission(payload);
    return evaluateFrozenAdmission(payload,{execution,readConfig:this.readOwnerVerificationConfig,
      onWarning:code=>{if(warn) {try {this.onVerificationConfigWarning(payload.request_id,code);}catch{}}}});
  }
  submit(...args) { return this.transaction(()=>this.submitInTransaction(...args)); }
  // The same live allowance object gates admission and is witnessed with the
  // new request in one commit. Dry runs and exact retries add no evidence.
  submitWithRequesterAllowance(allowance,...args) {
    const id=args[0].request_id;
    return this.transaction(()=>{
      if(this.hasAssignment(id))return this.submitInTransaction(...args);
      if(!this.ownerIssuer)throw Object.assign(new Error('requester allowance configuration is unverified'),{code:'w1_configuration_unverified'});
      const now=this.nowMs();
      assertRequesterAllowance(this.db,allowance,now);
      const result=this.submitInTransaction(...args);
      if(result.duplicate||!this.hasAssignment(id))return result;
      recordRequesterJob(this.db,id,now);
      const config=this.w1ConfigWitness.observe('requester_allowance','bridge',this.ownerIssuer,allowance);
      // Admission predates any claim; the empty claim_id is reserved here
      // for the typed request-level edge, not a fabricated grant.
      this.w1ConfigWitness.bind(config,id,'','requester_admission');
      return result;
    });
  }

  submitInTransaction(payload, deliveryOrThreadId, environmentId, ownerToken, review=false, preflight=null, priority='normal', meta=null, identity=payload, maxQueued=null, targetWorker=undefined, execution=null, defaultExecution='host', requiredCapabilities=null, defaultValidUntil=null, commandKey=null, supersedes=null, destinationRevision=null, inheritedOwnerHash=null, parentGeneration=null, relationshipId=null, revises=null, follows=null, callerWaiting=undefined, subagentOptions=undefined, captureAdmission=false,acceptedFrozenRequirements=undefined,w2Horizon=null,consumer=null,action=null,requesterRoute=null,returnRequest=null,scopeApproval=null,checkPreparationEvidence=null,admissionDraft=null,placement=null) {
    if(!this.db.isTransaction) throw new Error('transaction_required');
    if(!this.hasAssignment(payload.request_id)) assertHeldNotCancelled(this.db,payload.request_id);
    if(callerWaiting!==undefined&&typeof callerWaiting!=='boolean') throw new Error('invalid caller_waiting');
    if(payload.request_id.startsWith(PULL_PAGE_PREFIX)||!inheritedOwnerHash&&this.pullQueue.row(payload.request_id)) throw new Error('request_id reserved for policy work');
    if(subagentOptions?.id!==undefined&&(inheritedOwnerHash||Object.hasOwn(payload,'protocol')))
      throw ownerAccessError('subagent_unavailable');
    const subagent=this.checkSubagentSubmission(payload.request_id,ownerToken,subagentOptions,
      [follows?.prior_id,revises?.prior_id,supersedes?.target_id]);
    const protocol=!this.hasAssignment(payload.request_id)&&Object.hasOwn(payload,'protocol')?validateProtocol(payload.protocol):null;
    if(protocol)identity={...identity,protocol};
    if(targetWorker==='pool') throw new Error('worker \"pool\" is not supported');
    const {delivery,mode:deliveryAdapter,address:deliveryAddress,version:deliveryAdapterVersion,threadId,deliveryValue}=deliveryColumns(deliveryOrThreadId);
    const m=normalizeMeta(meta);
    if(!['normal','background'].includes(priority)) throw new Error('invalid priority');
    if(w2Horizon&&(!commandKey||payload.execution_scope!=='read-only'||payload.paged_read_scope||protocol||
       inheritedOwnerHash||subagentOptions?.id!==undefined||deliveryAdapter!=='none'))
      throw new Error('w2_inbox_only_requires_keyed_ordinary_read_only');
    const retry=this.checkRetry(payload,deliveryOrThreadId,environmentId,ownerToken,review,priority,meta,identity,targetWorker,execution,requiredCapabilities,commandKey,supersedes,destinationRevision,revises,follows,callerWaiting,w2Horizon,returnRequest);
    if(retry) {
      // A changed action under the same request ID is changed intent, as a changed payload is. An omitted action keeps the admitted one.
      const was=this.db.prepare('SELECT action,consumer FROM assignments WHERE request_id=?').get(payload.request_id);
      if(was) assertSameConsumer(was.consumer,consumer);
      if(was&&action!=null&&(was.action??null)!==action) throw Object.assign(new Error('action_changed: this request ID was admitted with a different action; send a new request ID for changed intent'),{code:'action_changed'});
      return subagent?{...retry,subagent_id:subagent.id}:retry;
    }
    validateAssignmentAttemptControls(payload);
    // W1-19 (Amendment 5, v3 lines 35 and 178) + R-13 backstop: from the legacy cutover a new job must name its consumer.
    // Any NEW row whose final consumer would be null or unnamed-legacy is refused here, whoever the caller is: a pull child
    // (inheritedOwnerHash) must carry its order's consumer, with no exemption, so no path creates a row no claim can grant.
    // A retry under an existing request_id returned above and keeps its admitted consumer.
    if((consumer==null||consumer===UNNAMED_LEGACY)&&w1LegacyAdmissionClosed(this.w1Release)) throw consumerRequiredError();
    admitInputKinds(payload); // W4: only typed inputs; an exact retry returned above (w4-route.mjs)
    const continues=!!(follows||revises||supersedes);
    if(continues||acceptedFrozenRequirements!==undefined) this.requirePublicationAdmission(payload,{continues}); // Precomputed verification must not skip admission.
    identity=w2ReturnIntent(identity,w2Horizon);
    let relationship;
    if(inheritedOwnerHash) {
      const order=this.pullQueue.row(payload.request_id);
      if(!order||order.owner_hash!==inheritedOwnerHash) throw new Error('invalid policy work owner');
      const relationships=JSON.parse(order.options).relationships;
      if(relationships&&!Object.hasOwn(relationships,targetWorker)) throw new Error('invalid policy relationship binding');
      const bound=relationships?.[targetWorker]??null;
      if(bound&&!this.db.prepare('SELECT 1 FROM relationships WHERE relationship_id=? AND counterpart_ref=? AND ended_at IS NULL').get(bound,targetWorker))
        throw new Error('assignment not found');
      relationship=bound?{relationship_id:bound}:null;
    } else relationship=this.relationshipForSubmission(targetWorker,relationshipId);
    const id=payload.request_id, body=JSON.stringify(payload),payloadHash=hash(JSON.stringify(canonical(identity))),ownerHash=inheritedOwnerHash??hash(ownerToken);
    // checkRetry validated this target in the same transaction; only counts containing it gain room.
    const supersededId=supersedes?.target_id??(revises?.withdraw_prior?revises.prior_id:null);
    if(destinationRevision!==null&&(typeof destinationRevision!=='string'||!/^sha256:[a-f0-9]{64}$/.test(destinationRevision)))throw new Error('invalid destination_revision');
    let confirmedRepository=null;
    if(scopeApproval) {
      const { snapshot,binding }=scopeApproval;
      if(snapshot.operation_id!==id||snapshot.worker!==(targetWorker??'dot')||snapshot.scopes.execution!==(execution??defaultExecution)||
         snapshot.relationship!==(relationship?.relationship_id??null)||!snapshot.exceeds.includes('repo')||
         snapshot.scopes.repositories.length!==1||payload.inputs.length!==1||payload.inputs[0]?.github_repo!==snapshot.scopes.repositories[0])
        throw Object.assign(new Error('The confirmed scope is no longer current.'),{code:'confirmation_stale',confirmation:null});
      consumeConfirmation(this.db,{snapshot,ownerHash,binding,nowMs:this.nowMs(),stamp:this.stamp});
      confirmedRepository=snapshot.scopes.repositories[0];
    }
    const disclosure=this.destinationSnapshot(targetWorker??'dot',execution??defaultExecution,payload,{required:destinationRevision!==null,confirmedRepository});
    if(scopeApproval&&(scopeApproval.snapshot.disclosure?.revision??null)!==(disclosure?.revision??null))
      throw Object.assign(new Error('The confirmed destination scope changed.'),{code:'confirmation_stale',confirmation:null});
    if(disclosure&&destinationRevision===null)throw destinationError({error:'destination_approval_required',request_id:id,current:disclosure,message:'Review the destination disclosure and submit its exact destination_revision.'});
    if((disclosure?.revision??null)!==destinationRevision)throw destinationError({error:'destination_changed',request_id:id,approved_revision:destinationRevision,current_revision:disclosure?.revision??null,current:disclosure,message:'The preview revision is stale; review the current disclosure before submission.'});
    if(disclosure&&!disclosure.policy.allowed)throw destinationError({error:'destination_policy_denied',request_id:id,current:disclosure,message:'Current repository policy refuses this destination.'});
    if(disclosure) {
      // Check the snapshot being approved, even if the live set changes before the next read.
      if(disclosure.connections_digest==='sha256:'+hash('[]'))throw destinationError({error:'destination_connection_required',request_id:id,current:disclosure,
        message:'Built-in mode requires a live connection before an approval can be recorded for this worker.'});
      // Built-in mode only: never record an approval that binds the empty
      // live-connection set. Such an approval would match again the next time
      // the set empties (pair, then revoke or expire), admitting claims from
      // a dead connection. External-OAuth profiles carry no live-set callback,
      // so this check does not apply to them.
      let profile=null;
      try {
        profile=typeof this.destinationProfile==='function'?this.destinationProfile():null;
        if(profile&&typeof profile.then==='function')throw new Error('destination resolver must be synchronous');
      } catch(error) {
        throw this.destinationConfigurationError(id,error);
      }
      const live=profile?.builtinConnectionIds;
      if(typeof live==='function') {
        let ids;
        try { ids=live(targetWorker??'dot'); }
        catch(error) { throw this.destinationConfigurationError(id,error); }
        if(!Array.isArray(ids)||ids.length===0)throw destinationError({error:'destination_connection_required',request_id:id,current:disclosure,
          message:'Built-in mode requires a live connection before an approval can be recorded for this worker.'});
      }
    }
    if(maxQueued!==null) {
      if(!Number.isSafeInteger(maxQueued)||maxQueued<1) throw new Error('invalid max_queued');
      // Waiting callers count only waiting peers of the same priority; backlog cannot refuse them.
      // Other callers keep the same-priority cap.
      const queued=this.admissionQueueCounts(targetWorker??'dot',priority,callerWaiting,supersededId).queued_same_priority;
      if(queued>=maxQueued) throw Object.assign(new Error(`worker queue is full (${queued} queued, in-flight cap ${maxQueued})`),{code:"worker_queue_full"});
    }
    this.requireRepositoryReady(payload,targetWorker??'dot');
    // Retry matching has already happened. Preview uses the same pure gate.
    const requirements=acceptedFrozenRequirements===undefined
      ? this.verificationRequirements(payload,execution??defaultExecution) : acceptedFrozenRequirements;
    admitWholeRoute(payload,{execution:execution??defaultExecution,requirements}); // W4: one whole-route predicate (w4-route.mjs)
    // The target is a column, not payload: an omitted worker means 'dot'.
    this.db.prepare('INSERT INTO assignments(request_id,payload,payload_hash,thread_id,environment_id,status,created_at,owner_hash,review,delivery,priority,objective_key,revision,task_kind,source,target_worker,execution,required_capabilities,delivery_adapter,delivery_address,delivery_adapter_version,caller_waiting,reserve_hold,consumer) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(id,body,payloadHash,threadId,environmentId??'','queued',this.stamp(),ownerHash,review?1:0,deliveryValue,priority,...metaFields.map(k=>k==='source'?toStoredSource(m[k],this.legacyFixNames):m[k]),targetWorker??'dot',execution??defaultExecution,requiredCapabilities?JSON.stringify(requiredCapabilities):null,deliveryAdapter,deliveryAddress,deliveryAdapterVersion,callerWaiting?1:0,callerWaiting?1:0,consumer??UNNAMED_LEGACY);
    recordFrozenRequirements(this.db,id,requirements);
    // What publication needs from this job is frozen here whether or not it has an owner plan: the requester's declared intent,
    // the branch the work was made on, and the owner's base_advance choice as it stands now (W3-09, W3-11, W3-37).
    const originalSource=payload.inputs?.length===1?payload.inputs[0]:null;
    const publication=freezePublication(payload,{baseAdvance:this.baseAdvanceAtAdmission(payload),ownerPrBase:this.ownerPrBaseAtAdmission(payload)});
    const ownerDraft=this.ownerSettingDraft(payload,{continues,target:publication.base_ref,worker:targetWorker??'dot',execution:execution??defaultExecution,requirements,relationship});
    recordFrozenPublication(this.db,id,{...publication,...(ownerDraft?{owner_setting_draft:{base_ref:ownerDraft}}:{}),source:{version:1,work_id:id,owner_hash:ownerHash,
      relationship_id:relationship?.relationship_id??null,request_digest:payloadHash,revision:m.revision,
      repository:originalSource?{name:originalSource.github_repo,oid:originalSource.base_sha}:null,
      scope_sha256:publicationScopeDigest(payload),
      execution:execution??defaultExecution,delivery_mode:deliveryAdapter,disclosure:'not_qualified'}});

    // W5's part of the admission receipt (v3 line 612), from this same frozen snapshot.
    recordW5AdmissionInTransaction(this.db,id,admittedW5(requirements,payload,execution??defaultExecution,checkPreparationEvidence?.observation,checkPreparationEvidence?.definitions));
    // consumer is written in the INSERT above (explicit legacy stamp pre-cutover), so the column default never applies.
    // Every admitted job gets a return record in this same transaction: inbox_only unless the MCP Tasks route marked it native.
    // The opt-in W2 submit keeps its own declared horizon. protocol-v0 jobs declare their own retention and terminal events.
    // The request relationship validated above is sealed into the record in this same transaction (R-072).
    const returnRelationship=relationship?.relationship_id??null;
    const intent=submitIntentDigest(identity,deliveryValue,environmentId,review,priority,m,targetWorker??'dot',
      execution??defaultExecution,requiredCapabilities,destinationRevision,this.legacyFixNames);
    if(!protocol) {
      const mode=this.returnModeOf(returnRequest,w2Horizon)??W2_DEFAULT_RETURN_MODE;
      bindW2Return(this.db,id,w2Horizon??defaultW2Horizon(),{mode,explicit:!!w2Horizon,relationship:returnRelationship,
        admission:{revision:m.revision,ownerHash,consumer:consumer??UNNAMED_LEGACY,intent,
          commandKeyDigest:commandKey===null?null:hash(commandKey),nativeRoute:returnRequest?.route??null}});
    }
    if(action) this.db.prepare('UPDATE assignments SET action=? WHERE request_id=?').run(action,id);
    if(requesterRoute)this.db.prepare('UPDATE assignments SET requester_route=? WHERE request_id=?').run(requesterRoute,id);
    if(typeof parentGeneration==='string')this.db.prepare('UPDATE assignments SET parent_generation=? WHERE request_id=?').run(parentGeneration,id);
    if(relationship) this.db.prepare('UPDATE assignments SET relationship_id=? WHERE request_id=?').run(relationship.relationship_id,id);
    // W4.3: typed inputs are checked and their manifest recorded before the envelope; a refused input leaves no job.
    this.inputs.admitInTransaction({id,payload,ownerHash});
    // A queued supersede is the existing atomic replacement command (no prior claim or result).
    // A distinct linked revision or follow-up may never use the predecessor's reservation:
    // its own slot must be reserved before the separately authorized withdrawing revision can cancel the prior.
    if(supersedes) this.cancelInTransaction(supersedes.target_id,'superseded');
    try { this.settlement.reserveInTransaction(id); }
    catch(error) {
      const prior=revises??follows;
      if(error.code!=='settlement_capacity_full'||!prior)throw error;
      const link=revises?(revises.withdraw_prior?'withdrawing_revision':'revision'):'followup';
      const intent=hash(JSON.stringify([
        submitIntentDigest(identity,deliveryValue,environmentId,review,priority,m,targetWorker??'dot',execution??defaultExecution,
          requiredCapabilities,destinationRevision,this.legacyFixNames),commandKey,callerWaiting,returnRequest,
        relationshipId,consumer,action,subagent?.id??null,!!revises?.require_active_prior,
      ]));
      throw recordSuccessorCapacityRefusal(this,error,{id,priorId:prior.prior_id,priorToken:prior.prior_token,link,ownerHash,intent});
    }
    // W4.3: pin named inputs through the deadline plus the readback horizon and bind their authority into the plan.
    this.inputAuthority.admittedInTransaction(id);
    if(subagent) {
      const worker=targetWorker??'dot', relation=relationship?.relationship_id??null;
      if(subagent.binding) {
        if(subagent.binding.target_worker!==worker||subagent.binding.relationship_id!==relation)
          throw ownerAccessError('subagent_unavailable');
      } else this.db.prepare('INSERT INTO continuing_subagents VALUES(?,?,?,?)')
        .run(subagent.id,ownerHash,worker,relation);
      this.db.prepare('INSERT INTO continuing_subagent_jobs(subagent_id,request_id) VALUES(?,?)').run(subagent.id,id);
    }

    if(disclosure)this.db.prepare('INSERT INTO destination_approvals(request_id,revision,snapshot,actor,approved_at) VALUES(?,?,?,?,?)').run(id,disclosure.revision,JSON.stringify(disclosure),JSON.stringify({kind:'owner_capability',id:ownerHash}),this.stamp());
    const requestedValidUntil=validUntilOf(payload);
    const mayUseDefault=this.workers.legacy&&priority==='normal'&&!this.paused()&&!this.holdingBreak(targetWorker??'dot');
    const effectiveValidUntil=requestedValidUntil??(mayUseDefault&&typeof defaultValidUntil==='string'?defaultValidUntil:null);
    this.db.prepare('UPDATE assignments SET valid_until=?,valid_until_source=? WHERE request_id=?').run(effectiveValidUntil,requestedValidUntil?'requester':effectiveValidUntil?'queue_p90':null,id);
    this.recordPrPreflight(id,'submit',payload,preflight);
    this.lifecycle(id,'queued','owner',null,null);
    if(subagent?.overlap) this.db.prepare("UPDATE continuing_events SET reason=? WHERE request_id=? AND kind='queued'").run(OVERLAP_REASON,id);
    if(protocol) {
      this.db.prepare('INSERT INTO protocol_jobs VALUES(?,?)').run(id,JSON.stringify(canonical(protocol)));
      defineProtocolRetentionInTransaction(this,id);
      this.protocolCommands().initialize(id,1);
      this.protocolEventInTransaction(id,'submitted',{},0);
    }
    if(supersedes) {
      // Source, immutable reference, cancellation facts and command receipt share this write transaction.
      this.db.prepare('INSERT INTO submit_supersedes(request_id,target_id,created_at) VALUES(?,?,?)').run(id,supersedes.target_id,this.stamp());
      // The target was already cancelled above, before the settlement charge (M-220).
    }
    if(revises) {
      // The link and withdrawal or legacy note commit with the correction. Exact retries already returned.
      this.db.prepare('INSERT INTO job_revisions(request_id,prior_id,input_revision,at) VALUES(?,?,?,?)').run(id,revises.prior_id,m.revision,this.stamp());
      if(revises.withdraw_prior) {
        const prior=this.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(revises.prior_id);
        if(prior.status==='queued'||prior.status==='claimed') this.cancelInTransaction(revises.prior_id,'revised');
      } else {
        this.announceRevisionInTransaction(revises.prior_id,id,m.revision);
      }
    }
    if(follows) this.db.prepare('INSERT INTO job_follows(request_id,prior_id,at) VALUES(?,?,?)').run(id,follows.prior_id,this.stamp());
    recordJobChain(this.db,{requestId:id,parentId:(follows??revises)?.prior_id??null,consumer,now:this.nowMs()});
    const waitingWithdrawal=this.db.prepare(`DELETE FROM facade_withdrawal_admissions WHERE request_id=? AND owner_hash=?
      RETURNING intent,due_ms,expires_ms,kept`).get(id,ownerHash);
    let status='queued';
    if(waitingWithdrawal && waitingWithdrawal.expires_ms>this.nowMs()) {
      if(waitingWithdrawal.kept) this.db.prepare('INSERT INTO facade_withdrawal_keeps(request_id,intent,due_ms) VALUES(?,?,?)').run(id,waitingWithdrawal.intent,waitingWithdrawal.due_ms);
      else {
        this.db.prepare('INSERT INTO facade_withdrawals(request_id,intent,due_ms) VALUES(?,?,?)').run(id,waitingWithdrawal.intent,waitingWithdrawal.due_ms);
        if(this.applyFacadeWithdrawalInTransaction(id)) status='cancelled';
      }
    }
    if(status==='queued') {
      if(placement&&!inheritedOwnerHash) sameJobAttempts.openAtAdmission(this,id,maxQueued===null?placement:{...placement,maxQueued});
      if(callerWaiting===true&&priority==='normal'&&!protocol&&!inheritedOwnerHash) this.reserveAdmissionLane(id,targetWorker??'dot');
      for (const sub of this.activeSubscriptions()) this.submitWake(id,sub);
    }
    const receipt={request_id:id,status,duplicate:false,...(subagent?{subagent_id:subagent.id}:{}),...(revises?.withdraw_prior?{withdraw_prior:true}:{}),...(revises?.require_active_prior?{require_active_prior:true}:{}),...(protocol?{revision:this.protocolRevision(id)}:{}),...(w2Horizon?{w2_return:{state:'pending',horizon:w2Horizon}}:{}),...this.returnRecordFields(id),...this.destinationFields(id)};
    if(commandKey!==null) {
      const storedReceipt=subagent&&subagentOptions.offerFingerprint?
        {...receipt,offer_fingerprint:subagentOptions.offerFingerprint}:receipt;
      this.db.prepare('INSERT INTO owner_submit_commands(request_id,key_digest,intent_digest,receipt,owner_hash) VALUES(?,?,?,?,?)').run(id,hash(commandKey),intent,JSON.stringify(storedReceipt),ownerHash);
    }
    // Only submissions that return an admission answer participate. Persist the exact first
    // decision in this transaction, never the current forecast calculated for a replay.
    if(captureAdmission) {
      const admission=this.admissionForQueuedRequest(id)??this.admissionAnswer(targetWorker??'dot',
        m.task_kind??(review?'review':payload.execution_scope??'unknown'),priority,{excludeIds:[id]});
      recordSubmitAdmission(this.db,id,admission,admissionDraft?{...admissionDraft,disposition:'stored'}:null);
      return {...receipt,admission};
    }
    return receipt;
  }
  // Fills objective columns of rows that have none, only with tuples verifyObjective proves against the stored payload.
  // Idempotent: a row that already carries any objective column is never rewritten.
  backfillObjectives(tuples, {dryRun=false}={}) { return this.transaction(() => {
    if(!Array.isArray(tuples)||tuples.length>1000) throw new Error('tuples must be an array of at most 1000');
    const out={dry_run:dryRun,received:tuples.length,updated:0,already_set:0,conflict:0,not_found:0,rejected:0,by_source:{},rejected_examples:[]};
    const select=this.db.prepare('SELECT request_id,payload,objective_key,revision,task_kind,source FROM assignments WHERE request_id=?');
    const update=this.db.prepare('UPDATE assignments SET objective_key=?,revision=?,task_kind=?,source=? WHERE request_id=? AND objective_key IS NULL AND revision IS NULL AND task_kind IS NULL AND source IS NULL');
    for(const t of tuples) {
      const row=typeof t?.request_id==='string'?select.get(t.request_id):null;
      if(!row) { out.not_found++; continue; }
      const {request_id,...given}=t, why=verifyObjective(row,given);
      if(why) { out.rejected++; if(out.rejected_examples.length<20) out.rejected_examples.push({request_id,reason:why}); continue; }
      const tuple=normalizeMeta(given);
      if(metaFields.some(k=>row[k]!==null)) { out[metaFields.every(k=>canonicalMetaValue(k,row[k])===canonicalMetaValue(k,tuple[k]))?'already_set':'conflict']++; continue; }
      if(!dryRun) update.run(...metaFields.map(k=>k==='source'?toStoredSource(tuple[k],this.legacyFixNames):tuple[k]),request_id);
      out.updated++; out.by_source[tuple.source]=(out.by_source[tuple.source]??0)+1;
    }
    out.without_objective=this.db.prepare('SELECT count(*) n FROM assignments WHERE objective_key IS NULL').get().n-(dryRun?out.updated:0);
    out.total=this.db.prepare('SELECT count(*) n FROM assignments').get().n;
    return out;
  }); }
  isProtocolJob(id) { return !!this.db.prepare('SELECT 1 FROM protocol_jobs WHERE request_id=?').get(id); }
  assertProtocolAvailable(id) {
    if(jobDeletion(this.db,id))throw deletedError(id);
    return checkProtocolAvailable(this,id);
  }
  // v3 Amendment 5 item 2 (W2a-61): the owner deletes a finished or cancelled job. Access ends at once, whatever the retention.
  // Owner revocation must call removeJobBytesInTransaction/unlinkJobBytes (src/job-delete.mjs) too: one place takes the bytes.
  deleteJob(id,ownerToken,{root=path.join(workspaceRoot(),'artifacts')}={}) {
    this.owner(id,ownerToken,{deleted:true});
    const row=this.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(id);
    if(!row)throw Object.assign(new Error('only a stored job can be deleted'),{code:'delete_not_stored'});
    const prior=jobDeletion(this.db,id);
    if(prior)return {request_id:id,deleted:true,deleted_at:prior.deleted_at,replayed:true};
    if(!['finished','cancelled'].includes(row.status))
      throw Object.assign(new Error(`job ${id} is ${row.status}; cancel it first, then delete it`),{code:'delete_not_terminal'});
    const at=this.stamp();
    const ids=this.transaction(()=>{
      this.db.prepare('INSERT INTO job_deletions(request_id,deleted_at,status_before) VALUES(?,?,?)').run(id,at,row.status);
      const removed=removeJobBytesInTransaction(this.db,id,{root});
      // Taken out of the owner's unread and undecided work: the inbox reads these two records, so it drops the job on its own.
      this.consumeOnce(id,'deleted'); this.workOwner?.forget(id);
      // A real decision (accepted, applied, rejected) stays the job's decision; only an undecided job is marked stale.
      if(!this.db.prepare('SELECT 1 FROM decisions WHERE request_id=? LIMIT 1').get(id))
        this.db.prepare("INSERT INTO decisions(request_id,decision,note,actor,via,at,actor_kind,result_digest) VALUES(?,'stale','deleted by owner','system','delete',?,'policy',NULL)").run(id,at);
      settleDecidedHeldNotices(this.db,id);
      return removed;
    });
    const cleanup=unlinkTombstonedFiles(this.db,{root,ids});
    const pending=cleanup.failed.length+cleanup.refused.length;
    return {request_id:id,deleted:true,deleted_at:at,replayed:false,...(pending?{files_not_removed:pending}:{})};
  }
  // Retry the unlink of tombstoned files a crash left behind. Only files inside `root` (the artifact directory) are removed.
  retryDeletedFileUnlinks(root) { return unlinkTombstonedFiles(this.db,{root}); }
  protocolListingLive(id) {
    const protocol=this.getProtocol(id);
    return !protocol||protocol.retain_until_ms>this.nowMs()&&!!this.db.prepare('SELECT 1 FROM job_retention_policy WHERE job=?').get(id)&&!this.db.prepare('SELECT 1 FROM job_retention_tombstones WHERE job=?').get(id);
  }
  getProtocol(id) { const r=this.db.prepare('SELECT settings FROM protocol_jobs WHERE request_id=?').get(id);return r?JSON.parse(r.settings):null; }
  // This is a read-only identity of the immutable admitted material, not a retry key,
  // effect grant, protocol mutation revision, lease epoch, or claim that inputs remain readable.
  ownerMaterialRevision(id, ownerToken) {
    this.owner(id,ownerToken);
    const row=this.db.prepare("SELECT payload FROM assignments WHERE request_id=?").get(id);
    if(!row)return null; // Held or not yet admitted.
    const assignment=JSON.parse(row.payload);
    const fields=['brief','objective','stop_rule','expected_output','execution_scope','inputs','input_files',
      'scope_text','scope_paths','read_paths','read_list','output_paths','deny_path_terms','checks','paged_read_scope','filtered_host_read'];
    const material=Object.fromEntries(fields.filter(k=>Object.hasOwn(assignment,k)).map(k=>[k,assignment[k]]));
    // Exclusions are a set of admitted records. Keep all facts in each record,
    // but don't let the policy walk's order or duplicate records change identity.
    const exclusions=assignment.scope_excluded;
    if(Array.isArray(exclusions)&&exclusions.length)
      material.scope_excluded=[...new Set(exclusions.map(entry=>JSON.stringify(canonical(entry))))].sort().map(entry=>JSON.parse(entry));
    // The admission plan removes duplicate check IDs, preserving first-seen
    // order; that order can decide which check runs before a deadline.
    const required=assignment.required_acceptance_checks;
    if(Array.isArray(required)&&required.length)material.required_acceptance_checks=[...new Set(required)];
    // Native source and scope name material; its policy, delivery, retention and mutable revision do not.
    if(assignment.protocol) material.native_input={source:assignment.protocol.source,scope:assignment.protocol.scope};
    return 'sha256:'+hash(JSON.stringify(canonical(['dalan-material-input-v1',material])));
  }
  // /get selects the owner projection explicitly. An operator peek, a held
  // proposal, or a non-admission read does not get a material identifier.
  ownerMaterialRevisionProjection(id,ownerToken,{operatorPeek}={}) {
    if(operatorPeek!==false||!this.hasAssignment(id))return {};
    return {material_revision:this.ownerMaterialRevision(id,ownerToken)};
  }
  protocolRevision(id) { return this.db.prepare('SELECT revision FROM claim_command_revisions WHERE job=?').get(id)?.revision??null; }
  protocolFacts(id) { return this.db.prepare('SELECT seq,event_type AS type,at,epoch,revision,state,details FROM protocol_events WHERE request_id=? ORDER BY seq').all(id).map(r=>({...r,details:JSON.parse(r.details)})); }
  protocolState(id) {
    const status=this.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(id)?.status;
    if(status!=='claimed') return status;
    const claim=this.db.prepare('SELECT * FROM claims WHERE request_id=?').get(id);
    if(this.db.prepare('SELECT 1 FROM job_questions WHERE request_id=? AND claim_id=? AND epoch=? AND consumed_at IS NULL').get(id,claim.claim_id,claim.epoch)) return 'awaiting_input';
    if(this.db.prepare("SELECT 1 FROM artifacts WHERE request_id=? AND claim_id=? AND kind='upload' AND sealed=1 AND origin_claim_id=? AND origin_epoch=?").get(id,claim.claim_id,claim.claim_id,claim.epoch)) return 'result_staged';
    return claim.last_progress_at?'running':'leased';
  }
  protocolEventInTransaction(id,type,details={},epoch=null) {
    if(!this.db.isTransaction)protocolError('transaction_required');
    if(!this.isProtocolJob(id)||typeof type!=='string'||!type||epoch!==null&&!protocolNat(epoch))protocolError('invalid_protocol_event');
    const seq=this.db.prepare('SELECT COALESCE(max(seq),0)+1 AS seq FROM protocol_events WHERE request_id=?').get(id).seq;
    epoch??=this.db.prepare('SELECT epoch FROM claims WHERE request_id=?').get(id)?.epoch??0;
    this.db.prepare('INSERT INTO protocol_events VALUES(?,?,?,?,?,?,?,?)').run(id,seq,type,this.stamp(),epoch,this.protocolRevision(id),this.protocolState(id),JSON.stringify(canonical(details)));
    materializeProtocolWaiters(this,id);
    return seq;
  }
  advanceProtocolRevisionInTransaction(id) {
    if(!this.db.isTransaction)protocolError('transaction_required');
    return this.protocolCommands().advance(id,this.protocolRevision(id));
  }
  protocolCommands() {
    return createClaimCommands({db:this.db,clock:()=>this.nowMs(),maxLeaseMs:this.limits.leaseMs,
      authorize:c=>{
        const row=this.assertClaim(c.job,c.claim,c.subject,c.worker);
        const status=this.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(c.job)?.status;
        return {job:row.request_id,subject:row.subject,worker:row.worker,claim:row.claim_id,epoch:row.epoch,
          active:row.state==='active'&&status==='claimed',leaseUntil:this.leaseDeadlineClockMs(row)};
      }});
  }
  // The one place a native worker command checks the connection. It runs after the claim lookup and before the command
  // ledger replays or runs anything, in the transaction that commits the effect. A caller that omits connectionId is refused
  // in built-in mode (fail closed); external OAuth passes null and is unchanged.
  protocolMutationInTransaction(id,claimId,subject,worker,ctx,mutate,connectionId=null) {
    if(!this.db.isTransaction)protocolError('transaction_required');
    if(!this.isProtocolJob(id))protocolError('protocol_required');
    const claim=this.assertClaim(id,claimId,subject,worker);
    this.assertMutationConnection(id,claim,connectionId);
    const status=this.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(id)?.status;
    if(['finished','cancelled'].includes(status)) throw questionError('TERMINAL','assignment is terminal');
    if(!ctx||typeof ctx.key!=='string'||!ctx.key||!protocolNat(ctx.revision)||typeof mutate!=='function')protocolError('command_context_required');
    if(ctx.epoch!==undefined&&ctx.epoch!==claim.epoch)protocolError('stale_authority');
    return this.protocolCommands().execute({job:id,subject,worker,claim:claimId,epoch:claim.epoch,
      key:ctx.key,expectedRevision:ctx.revision,operation:ctx.operation,args:ctx.args},mutate,
      {leaseCapMs:this.workerClaimLeaseCap(worker)});
  }
  // Timers are bridge-observed, not a provider attestation. In particular a batch shares
  // its outer acquisition's clock instead of giving each hashed slot its own run.
  acquireWorkerRunCap(worker,subject,acquisitionId) {
    const caps=this.limits.workerRunCapMs;
    if(!caps||!Object.hasOwn(caps,worker))return null;
    const key=acquisitionId===null?null:createHash('sha256').update(JSON.stringify([worker,subject,acquisitionId])).digest('hex');
    const prior=key===null?null:this.db.prepare('SELECT h.*,s.run_cap_exchange FROM hosted_run_caps h LEFT JOIN w1_exchange_run_starts s USING(acquisition_key) WHERE h.acquisition_key=?').get(key);
    if(prior)return this.workerRunCap(prior);
    const deadline=this.nowMs()+caps[worker];
    const row={run_cap_deadline_at:iso(deadline),run_cap_boot_id:this.leaseBootId,run_cap_monotonic_ms:this.monotonicDeadlineFor(deadline)};
    const session=currentTransportSession(),elapsed=this.suspendNow?.();
    // Bound the bridge's configured acquisition run, not the model or the age of a persistent MCP session.
    const transport=session?this.db.prepare('SELECT connection_id FROM transport_sessions WHERE session_id=? AND worker=? AND subject=? AND ended_at IS NULL')
      .get(session,worker,subject):null;
    if(key!==null&&transport?.connection_id&&this.leaseBootId&&Number.isFinite(elapsed)&&elapsed>=0)
      row.run_cap_exchange=JSON.stringify({key,worker,subject,session,connection:transport.connection_id,elapsed,incarnation:this.exchangeIncarnation});
    if(key!==null)this.db.prepare('INSERT INTO hosted_run_caps VALUES(?,?,?,?)').run(key,row.run_cap_deadline_at,row.run_cap_boot_id,row.run_cap_monotonic_ms);
    if(row.run_cap_exchange)this.db.prepare('INSERT INTO w1_exchange_run_starts VALUES(?,?)').run(key,row.run_cap_exchange);
    return row;
  }
  workerRunCap(row) {
    if(!row?.run_cap_deadline_at)return null;
    const {run_cap_deadline_at,run_cap_boot_id,run_cap_monotonic_ms,run_cap_exchange}=row;
    return {run_cap_deadline_at,run_cap_boot_id,run_cap_monotonic_ms,run_cap_exchange};
  }
  workerRunCapClockMs(row) {
    if(!row?.run_cap_deadline_at)return Infinity;
    if(this.leaseBootId&&this.leaseBootId===row.run_cap_boot_id&&Number.isFinite(row.run_cap_monotonic_ms))
      return this.nowMs()+row.run_cap_monotonic_ms-this.monotonicNow();
    return Date.parse(row.run_cap_deadline_at);
  }
  workerRunCapEnded(row) {
    if(!row?.run_cap_deadline_at)return false;
    if(this.leaseBootId&&this.leaseBootId===row.run_cap_boot_id&&Number.isFinite(row.run_cap_monotonic_ms))
      return this.monotonicNow()>=row.run_cap_monotonic_ms;
    return !(this.nowMs()<Date.parse(row.run_cap_deadline_at));
  }
  pollHandoffRunCap(worker,subject) {
    // Shared worker capacity does not give this subject another subject's clock.
    const held=this.db.prepare(`SELECT c.* FROM assignments a CROSS JOIN claims c USING(request_id)
      WHERE c.worker=? AND c.subject=? AND c.state='active' AND c.run_cap_deadline_at IS NOT NULL
        AND a.status='claimed' AND a.cancelled_at IS NULL`).all(worker,subject);
    let earliest=null,deadline=Infinity;
    for(const claim of held) {
      if(this.leaseExpired(claim))continue;
      const candidate=this.workerRunCapClockMs(claim);
      if(candidate<deadline) {earliest=claim;deadline=candidate;}
    }
    return this.workerRunCap(earliest);
  }
  requireOpenWorkerRunCap(cap) {
    if(this.workerRunCapEnded(cap))
      throw Object.assign(new Error('run_cap_ended: this acquisition has ended; use a fresh acquisition_id in a new run'),{code:'run_cap_ended'});
  }
  setClaimDeadlineInTransaction(id,leaseMs,runTimeoutMs=null,handoffStartMs=null,runCap=null) {
    const claim=this.db.prepare('SELECT claim_id,epoch,last_claim_activity_at,claimed_at FROM claims WHERE request_id=?').get(id);
    const activity=Date.parse(claim?.last_claim_activity_at??this.stamp());
    const deadline=Math.min(activity+leaseMs,handoffStartMs===null?Infinity:activity+handoffStartMs,
      runTimeoutMs===null?Infinity:Date.parse(claim.claimed_at)+runTimeoutMs);
    this.db.prepare('DELETE FROM pending_handoff_starts WHERE request_id=?').run(id);
    if(handoffStartMs!==null)this.db.prepare('INSERT INTO pending_handoff_starts VALUES(?,?,?)').run(id,claim.claim_id,claim.epoch);
    if(!protocolNat(deadline))protocolError('invalid_lease');
    this.db.prepare(`UPDATE claims SET lease_deadline_at=?,lease_boot_id=?,lease_deadline_monotonic_ms=?,run_timeout_ms=?,
      lease_renewed_at=?,run_cap_deadline_at=?,run_cap_boot_id=?,run_cap_monotonic_ms=?,run_cap_exchange=? WHERE request_id=?`)
      .run(iso(deadline),this.leaseBootId,this.monotonicDeadlineFor(deadline),runTimeoutMs,iso(activity),
        runCap?.run_cap_deadline_at??null,runCap?.run_cap_boot_id??null,runCap?.run_cap_monotonic_ms??null,runCap?.run_cap_exchange??null,id);
  }
  workerClaimLeaseCap(worker) {
    const caps=this.limits.workerClaimLeaseMs;
    return caps&&Object.hasOwn(caps,worker)?caps[worker]:Infinity;
  }
  // The owner's silence limit for this worker, or 0 when none is set.
  configuredSilenceMs(worker) {
    const limits=this.limits?.workerClaimSilenceMs??{};
    const configured=Object.hasOwn(limits,worker)?limits[worker]:this.limits?.claimSilenceMs;
    return configured>0?configured:0;
  }
  // A worker's promise to report every heartbeatMs may shorten its lease, but never below the owner's silence limit:
  // a model that works quietly past its own promise is still at work.
  promisedHeartbeatLeaseMs(worker,heartbeatMs,leaseMs=this.limits.leaseMs) {
    return Math.min(Math.max(heartbeatMs*3,this.configuredSilenceMs(worker)||UNCONFIGURED_PROMISE_FLOOR_MS),leaseMs);
  }
  cappedClaimLeaseMs(leaseMs,worker) {
    if(!Number.isInteger(leaseMs)||leaseMs<1||leaseMs>this.limits.leaseMs) throw new Error(`invalid lease_ms: must be an integer from 1 to ${this.limits.leaseMs}`);
    return Math.min(leaseMs,this.workerClaimLeaseCap(worker));
  }
  renewClaim(id,claimId,leaseMs,ctx,subject='local-principal',worker='dot',connectionId=null) {
    if(!Number.isInteger(leaseMs)||leaseMs<1||leaseMs>this.limits.leaseMs)protocolError('invalid_lease');
    const requestedLeaseMs=leaseMs;
    leaseMs=Math.min(leaseMs,this.workerClaimLeaseCap(worker));
    return this.transaction(()=>{
      const receipt=this.protocolMutationInTransaction(id,claimId,subject,worker,
      {...ctx,operation:'renew',args:{leaseMs:requestedLeaseMs}},({leaseUntil})=>{
        this.db.prepare('UPDATE claims SET lease_ms=?,lease_deadline_at=?,lease_boot_id=?,lease_deadline_monotonic_ms=?,lease_renewed_at=? WHERE request_id=? AND claim_id=?')
          .run(leaseMs,iso(leaseUntil),this.leaseBootId,this.monotonicDeadlineFor(leaseUntil),this.stamp(),id,claimId);
        const claim=this.assertClaim(id,claimId,subject,worker);
        const expiresAt=this.leaseExpiresAt(claim);
        this.protocolEventInTransaction(id,'renewed',{lease_ms:leaseMs,lease_deadline_at:expiresAt},claim.epoch);
        return {request_id:id,claim_id:claimId,epoch:claim.epoch,lease_expires_at:expiresAt};
      },connectionId);
      return {...receipt.value,revision:receipt.revision,leaseUntil:receipt.leaseUntil};
    });
  }
  protocolClaimInTransaction(id,claimant,subject,capacity,preflight,worker,acquisitionId,leaseMs,ctx,connectionId=null,runCap=null) {
    if(!this.db.isTransaction)protocolError('transaction_required');
    // HTTP authenticates the subject; native admission checks visibility before any receipt lookup.
    if(!this.mayAct(worker,id)||typeof subject!=='string'||!subject)throw new Error('assignment not found');
    if(this.db.prepare("SELECT 1 FROM facade_withdrawals WHERE request_id=? AND EXISTS (SELECT 1 FROM assignments WHERE request_id=? AND status='queued')").get(id,id))
      throw new Error('assignment withdrawal pending');
    this.assertProtocolAvailable(id);
    if(!ctx||typeof ctx.key!=='string'||!ctx.key||ctx.key.length>512||!protocolNat(ctx.revision))protocolError('command_context_required');
    const command={job:id,subject,worker,operation:'claim',key:ctx.key,expectedRevision:ctx.revision,
      args:{claimant,acquisitionId,leaseMs:Object.hasOwn(ctx,'requestedLeaseMs')?ctx.requestedLeaseMs:leaseMs}};
    const identity=JSON.stringify(canonical(command));
    const old=this.db.prepare('SELECT identity,result FROM claim_command_receipts WHERE job=? AND command_key=?').get(id,ctx.key);
    if(old) {
      const receipt=JSON.parse(old.result);
      const current=this.db.prepare("SELECT * FROM claims WHERE request_id=? AND state='active'").get(id);
      if(!current||current.subject!==subject||current.worker!==worker)protocolError('stale_authority');
      const priorCommand=JSON.parse(old.identity);
      if(priorCommand.operation==='claim'&&(current.claim_id!==receipt.claim_id||current.epoch!==receipt.epoch))protocolError('stale_authority');
      this.assertClaim(id,current.claim_id,subject,worker);
      if(this.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(id)?.status!=='claimed')protocolError('stale_authority');
      if(old.identity!==identity)protocolError('command_conflict');
      this.assertRetryConnection(id,current,worker,connectionId);
      return receipt;
    }
    if(this.protocolRevision(id)!==ctx.revision)protocolError('revision_conflict');
    const previous=this.db.prepare('SELECT * FROM claims WHERE request_id=?').get(id);
    if(previous?.state==='active'&&!this.leaseExpired(previous))protocolError('claim_busy');
    const value=this.claimInTransaction(id,claimant,subject,capacity,preflight,worker,acquisitionId,leaseMs,connectionId,null,null,null,runCap);
    if(value?.destination_refusal)return value;
    // W1-08 / W1-11: a discovery slice that did not finish is not a grant. Keep no receipt, so the same command key retries the pass.
    if(value?.w1_scan_in_progress)return value;
    // Same acquisition with a fresh key cannot renew or invent a native claimed fact.
    const revision=previous?.claim_id===value.claim_id?this.protocolRevision(id):this.advanceProtocolRevisionInTransaction(id);
    if(previous?.claim_id!==value.claim_id)this.protocolEventInTransaction(id,'claimed',{claim_id:value.claim_id},value.epoch);
    const receipt={...value,revision,lease_expires_at:this.leaseExpiresAt(this.db.prepare('SELECT * FROM claims WHERE request_id=?').get(id))};
    this.db.prepare('INSERT INTO claim_command_receipts VALUES(?,?,?,?)').run(id,ctx.key,identity,JSON.stringify(canonical(receipt)));
    return receipt;
  }
  mayAct(worker,id) {
    const row=this.db.prepare(`SELECT a.target_worker FROM assignments a LEFT JOIN same_job_attempt_ledgers l ON l.job=a.request_id
      LEFT JOIN relationships r ON r.relationship_id=${sameJobAttempts.governing('l','a.relationship_id')}
      LEFT JOIN worker_authority_fences f USING(request_id) WHERE a.request_id=? AND f.request_id IS NULL
        AND (r.ended_at IS NULL OR a.status IN ('finished','cancelled'))
      UNION ALL SELECT target_worker FROM messages WHERE message_id=?`).get(id,id);
    return !!row&&canSee(this.workers,worker,row.target_worker);
  }
  subscriptionVisible(sub) {
    if(!canSee(this.workers,sub.worker,sub.worker)) return false;
    try {
      // A pre-profile row cannot prove which OAuth client created it. Keep it only in legacy mode.
      if(sub.connection===null) return this.workers.legacy===true;
      const connection=this.subscriptionConnection(sub);
      if(connection.builtin&&(!this.connectionIsLive||!this.connectionIsLive(connection.connection_id))) return false;
      return resolveWorker(this.workers,connection)===sub.worker;
    } catch {return false;}
  }
  subscriptionActive(sub) { return !!sub&&sub.state==='active'&&sub.expires_at>this.stamp()&&this.subscriptionVisible(sub); }
  suppressSubscriptionRows(ids,reason) {
    for(const id of ids) {
      this.releaseSubscriptionReservation(id);
      this.db.prepare("UPDATE subscriptions SET state='revoked' WHERE id=?").run(id);
      this.db.prepare("UPDATE notifications SET state='suppressed',last_error=? WHERE subscription_id=? AND state IN ('pending','failed')").run(reason,id);
    }
    return ids;
  }
  retireSubscription(id,reason='subscription inactive') { return this.transaction(()=>this.suppressSubscriptionRows([id],reason)); }
  retireConnectionSubscriptions(connectionId,reason='connection inactive') {
    if(!connectionId) return [];
    const ids=this.db.prepare('SELECT * FROM subscriptions').all().filter(sub=>{
      try { const connection=this.subscriptionConnection(sub); return connection?.builtin&&connection.connection_id===connectionId; } catch { return false; }
    }).map(sub=>sub.id);
    if(!ids.length) return [];
    return this.transaction(()=>this.suppressSubscriptionRows(ids,reason));
  }
  retireUnusableSubscription(sub,reason='subscription inactive') {
    if(!sub) return [];
    let connection;
    try { connection=this.subscriptionConnection(sub); }
    catch { /* An undecodable subscription has only its own row identity. */ }
    if(connection?.builtin&&this.connectionIsLive&&!this.connectionIsLive(connection.connection_id))
      return this.retireConnectionSubscriptions(connection.connection_id,reason);
    return this.retireSubscription(sub.id,reason);
  }
  retireUnknownSubscriptions() {
    const retired=this.db.prepare("SELECT * FROM subscriptions WHERE state='active'").all().filter(sub=>!this.subscriptionActive(sub));
    if(!retired.length) return [];
    return this.transaction(()=>this.suppressSubscriptionRows(retired.map(sub=>sub.id),'subscription inactive'));
  }
  // Admission and wakes count shared worker lanes plus this subject's historical lanes, using recorded scope/key.
  // A takeover excludes the claim being replaced; changing or removing the profile cannot hide other active work.
  activeClaims(subject,worker,exceptId=null) {
    return this.db.prepare("SELECT c.* FROM assignments a CROSS JOIN claims c ON c.request_id=a.request_id WHERE a.status='claimed' AND c.state='active' AND c.worker=? AND (c.lane_scope='worker' OR c.lane_key=?) AND c.request_id IS NOT ?").all(worker,subject,exceptId);
  }
  ordinaryLaneOccupancy(subject,worker,exceptId=null,active=this.activeClaims(subject,worker,exceptId),stops=this.chargesWithoutStopProof(worker)) {
    return stops.length?this.laneCharges(subject,worker,exceptId,active,stops).size:active.length;
  }
  // The jobs that charge this subject's lanes for this worker: active claims, plus held jobs whose stop is unproved.
  laneCharges(subject,worker,exceptId=null,active=this.activeClaims(subject,worker,exceptId),stops=this.chargesWithoutStopProof(worker)) {
    const charged=new Set(active.map(row=>row.request_id));
    // Use the recorded lane binding, just as activeClaims does. In particular,
    // reconfiguration must not turn an old subject charge into a shared worker charge.
    for(const row of stops)if(row.lane_scope==='worker'||row.lane_key===subject)charged.add(row.request_id);
    return charged;
  }
  subscriptionFreeLanes(sub,laneCapacity=this.limits.laneCapacity??6,claimCapacity=this.capacity,requestId=null,stops=null) {
    const reserved=this.admissionReservation(sub.worker);
    const own=reserved&&reserved.subscription_id===sub.id&&reserved.request_id===requestId?requestId:null;
    return this.freeLanes(sub.principal,sub.worker,laneCapacity,claimCapacity,own,stops);
  }
  releaseSubscriptionReservation(id) {
    if(this.db.prepare('DELETE FROM admission_reservations WHERE subscription_id=?').run(id).changes>0) this.laneFreed();
  }
  activeSubscriptions() { return this.db.prepare("SELECT * FROM subscriptions WHERE state='active' AND expires_at>?").all(this.stamp()).filter(sub=>this.subscriptionActive(sub)); }
  // Text of a wake that names the queue head when several items wait: the worker claims oldest first via list_pending.
  queueHeadTitle(eligible,free) { return eligible.length>1?`${eligible.length} assignments queued (${free} free ${free===1?'lane':'lanes'}); claim oldest first via list_pending: ${JSON.parse(eligible[0].payload).brief}`:null; }
  // An ordinary named route can start one run for the exact assignment named.
  // New submissions on that route each get their own wake, but when older
  // eligible work waits the wake still says to claim oldest first via
  // list_pending, so exact-job routing does not weaken queue-head fairness.
  // Other routes still name the queue head as the routed job.
  submitWake(id,sub) {
    const named=this.namedWakeSubscription(sub)&&this.ordinaryRewake(sub,id);
    const eligible=this.rewakeCandidates(sub.id);
    if(eligible.length>1&&eligible[0].request_id!==id&&eligible.some(x=>x.request_id===id))
      return this.queueEvent(id,sub,false,this.queueHeadTitle(eligible,this.subscriptionFreeLanes(sub,this.limits.laneCapacity??6,undefined,named?id:eligible[0].request_id)),'submit',named?id:eligible[0].request_id);
    return this.queueEvent(id,sub);
  }
  isReleaseProbeId(id) {
    if(typeof id!=='string'||!/^release_probe_[a-f0-9]{44}$/.test(id))return false;
    return isReleaseProbeRow(this.db.prepare('SELECT request_id,payload,target_worker,execution,delivery FROM assignments WHERE request_id=?').get(id));
  }
  queueEvent(id, sub, force=false, title=null, wakeKind='submit', names=id) {
    if(this.isReleaseProbeId(id)||names!==id&&this.isReleaseProbeId(names))return null;
    sub=this.db.prepare('SELECT * FROM subscriptions WHERE id=?').get(sub.id);
    if(!this.subscriptionActive(sub)||!this.mayAct(sub.worker,id)) return null;
    // Only assignment wakes (submit, rewake) dedupe: an owner-note event for the item never stands in for one.
    const existing=this.db.prepare("SELECT id,state FROM notifications WHERE request_id=? AND subscription_id=? AND wake_kind IN ('submit','rewake') AND state IN ('pending','sending','failed','delivered') ORDER BY created_at DESC, rowid DESC LIMIT 1").get(id,sub.id);
    if (existing && (!force || !['delivered','failed'].includes(existing.state))) return existing.id;
    // A forced wake (requeue, re-announce) supersedes a failed earlier wake:
    // deduping to it left no deliverable intent and, because re-wake
    // eligibility required a prior delivered wake, deadlocked the job.
    if(existing?.state==='failed') this.db.prepare("UPDATE notifications SET state='suppressed',last_error='superseded by a fresh wake' WHERE id=?").run(existing.id);
    const payload=JSON.parse(this.db.prepare('SELECT payload FROM assignments WHERE request_id=?').get(id).payload);
    if(!this.repositoryReady(payload,sub.worker)) return null;
    // Keep an exact request ID for wake routing while giving a batch worker the action to take first.
    // A named route also carries the lanes the bridge counts free for this worker when the wake is queued, so a
    // worker that keeps its own count can see the bridge's. A lane this wake reserved for the named job counts as free.
    const named=this.namedWakeSubscription(sub), freeLanes=named?this.subscriptionFreeLanes(sub,undefined,undefined,typeof names==='string'?names:id):null;
    const wakeTitle=this.batchWorkerWakes&&named
      ? `Call list_pending first; you have ${freeLanes} free ${freeLanes===1?'lane':'lanes'}. Use claim_command once to claim oldest work first in one batch. Request ID routes this wake; not a claim.`
      : title??withoutRequesterLocalContext(payload.brief);
    const eventId=`evt_${randomUUID()}`, body=JSON.stringify({eventId,name:'assignment.available',timestamp:this.stamp(),
      data:{request_id:names,title:wakeTitle.slice(0,160),...(named?{free_lanes:freeLanes}:{})},cursor:null});
    this.db.prepare('INSERT INTO notifications(id,kind,request_id,subscription_id,body,created_at,wake_kind) VALUES(?,?,?,?,?,?,?)').run(eventId,'event',id,sub.id,body,this.stamp(),wakeKind);
    return eventId;
  }
  admissionQueueCounts(worker,priority,callerWaiting,excludeId=null) {
    const rows=this.db.prepare(`SELECT a.request_id,a.payload,a.priority,a.caller_waiting,a.execution,a.target_worker,a.delivery
      FROM assignments a WHERE a.status='queued' AND a.target_worker=? AND a.request_id IS NOT ? AND ${live(this.nowMs(),'a')}
      AND ${claimable('a')}${this.legacyClosedSql('a')}
      AND NOT EXISTS(SELECT 1 FROM facade_withdrawals f WHERE f.request_id=a.request_id)
      AND NOT EXISTS(SELECT 1 FROM local_attachment_bindings b WHERE b.work=a.request_id)`).all(worker,excludeId);
    const blocked=this.destinationBlockRecheck();
    let queued=0,queued_same_priority=0;
    for(const row of rows) {
      if(isReleaseProbeRow(row)||blocked(row.request_id,row)||this.diskBuildHold(worker,JSON.parse(row.payload))||!this.repositoryReady(JSON.parse(row.payload),worker)) continue;
      queued++;
      if(row.priority===priority&&(!callerWaiting||row.caller_waiting===1)) queued_same_priority++;
    }
    return {queued,queued_same_priority};
  }
  // Queued assignments in list_pending order (normal before background, oldest first within each priority) with queued_at (see queuedAt).
  queuedRows(blocked=this.destinationBlockRecheck()) {
    // W1.1: re-wakes name work in the chooser's service order, the order claim() grants.
    return this.w1Arrange(this.db.prepare(`SELECT a.request_id,a.payload,a.priority,a.caller_waiting,a.target_worker,a.execution,a.required_capabilities,a.service_sequence,a.reserve_hold,a.delivery,${queuedAt} queued_at FROM assignments a WHERE a.status='queued' AND a.cancelled_at IS NULL AND ${live(this.nowMs(),'a')} AND ${claimable('a')}${this.legacyClosedSql('a')} ORDER BY ${listOrder(this.workers.legacy,this.orderStamp('a'))}`).all()
      .filter(row=>!isReleaseProbeRow(row)&&!blocked(row.request_id,row)&&!this.diskBuildHold(row.target_worker,JSON.parse(row.payload))&&this.repositoryOfferReady(JSON.parse(row.payload),row.target_worker)),{fillerOpen:true});
  }
  // Break intervals [since, until or open] in ms. Owner since never reaches back before the previous break's end, so they are disjoint.
  breakIntervals(worker='dot') {
    const rows=worker==='dot'?this.db.prepare('SELECT since,until FROM worker_breaks ORDER BY since').all():
      this.db.prepare('SELECT since,until FROM scoped_worker_breaks WHERE worker=? ORDER BY since').all(worker);
    return rows.map(b=>[Date.parse(b.since),b.until?Date.parse(b.until):Infinity]);
  }
  // How long a row has been queued, minus usage-break time: the re-wake window and the unclaimed clock stand still during a break.
  queuedAgeMs(queuedAtText,now=this.nowMs(),breaks=this.breakIntervals()) {
    const from=Date.parse(queuedAtText);
    return breaks.reduce((age,[since,until])=>age-Math.max(0,Math.min(until,now)-Math.max(since,from)),now-from);
  }
  // Queued assignments that waited longer than the re-wake window, so re-wake no longer names them. Items with an uncertain or
  // sending owner delivery are left out: they wait for reconcile, not for the worker. Derived only: a requeue restarts the clock.
  unclaimedAfterReannounce(limits=this.limits,worker='dot') {
    const now=this.nowMs(), windowMs=limits.rewakeWindowMs??defaultRedeliveryLimits.rewakeWindowMs, breaks=this.breakIntervals(worker);
    const rows=this.db.prepare(`SELECT a.request_id,${queuedAt} queued_at FROM assignments a WHERE a.target_worker=? AND a.status='queued' AND ${live(now,'a')} AND ${claimable('a')}${this.legacyClosedSql('a')} ORDER BY queued_at`).all(worker).filter(r=>this.queuedAgeMs(r.queued_at,now,breaks)>=windowMs&&!this.uncertainDeliveries(r.request_id));
    return {count:rows.length,oldest_age_ms:rows.length?now-Date.parse(rows[0].queued_at):null,request_ids:rows.slice(0,10).map(r=>r.request_id)};
  }
  // Honest classification of queued work after its first event 2xx. Observations only: nothing here reclaims or cancels a claim.
  liveness(limits=this.limits, capacity=this.capacity, worker='dot') {
    const now=this.nowMs(), age=text=>now-Date.parse(text);
    const calls=this.db.prepare('SELECT max(last_call_at) call, max(last_list_pending_at) list FROM worker_activity WHERE worker=?').get(worker);
    const lastCall=calls.call??null, lastList=calls.list??null;
    const silence=lastCall?age(lastCall):Infinity;
    const claims=this.db.prepare("SELECT c.request_id,c.subject,c.worker,c.lane_key,c.lane_scope,c.lease_ms,c.lease_deadline_at,c.lease_boot_id,c.lease_deadline_monotonic_ms,c.claimed_at,c.last_claim_activity_at,c.last_progress_at,c.last_tool_at,COALESCE(c.last_claim_activity_at,c.claimed_at) activity FROM assignments a CROSS JOIN claims c ON c.request_id=a.request_id WHERE a.status='claimed' AND c.state='active' AND c.worker=?").all(worker);
    // Activity warnings are not lease expiry. Renewals and post-start holds must
    // not hide a silent claim; only progress or assignment-specific tool activity
    // refreshes this observation. claimed_at is the fallback for a new grant.
    const idleThresholdMs=limits.claimIdleWarningMs??defaultRedeliveryLimits.claimIdleWarningMs;
    const staleClaims=claims.map(c=>{
      const times=[c.claimed_at,c.last_progress_at,c.last_tool_at].map(t=>Date.parse(t)).filter(Number.isFinite);
      const last=times.length?Math.max(...times):now;
      return {request_id:c.request_id,idle_ms:Math.max(0,now-last),last_progress_at:c.last_progress_at??null,last_tool_at:c.last_tool_at??null};
    }).filter(c=>c.idle_ms>=idleThresholdMs).sort((a,b)=>b.idle_ms-a.idle_ms||a.request_id.localeCompare(b.request_id));
    const liveSubs=this.activeSubscriptions().filter(sub=>sub.worker===worker);
    const liveClaims=liveSubs.flatMap(sub=>this.activeClaims(sub.principal,sub.worker));
    const hasLiveClaim=liveClaims.some(c=>!this.leaseExpired(c));
    const atCapacity=liveSubs.length>0&&liveSubs.every(sub=>this.subscriptionFreeLanes(sub,limits.laneCapacity??6,capacity)===0);
    const hasSubscription=liveSubs.length>0;
    // Project each queued row and its first successful event in one SQLite statement.
    const items=this.db.prepare(`SELECT q.*,CASE WHEN q.expired OR (? AND q.skipped_at IS NOT NULL) THEN NULL ELSE (
        SELECT min(COALESCE(n.attempt_started_at,n.created_at)) FROM notifications n
        WHERE n.kind='event' AND n.request_id=q.request_id AND n.state='delivered'
      ) END first_delivered_at
      FROM (SELECT request_id,created_at,skipped_at,NOT (${live(now)}) expired FROM assignments
        WHERE target_worker=? AND status='queued' AND cancelled_at IS NULL AND ${claimable('assignments')}${this.legacyClosedSql('assignments')}) q
      ORDER BY q.created_at`).all(Number(!!this.workers.legacy),worker).map(row=>{
      // A queued row past its preparation's valid_until, or a protocol row past its retention, is 'expired', never alive_not_claiming: the worker cannot claim it.
      if(row.expired) return {request_id:row.request_id,class:'expired',event_2xx_age_ms:null};
      if(this.workers.legacy&&row.skipped_at!==null) return {request_id:row.request_id,class:null,event_2xx_age_ms:null};
      const first=row.first_delivered_at;
      const eventAge=first?age(first):null;
      let cls=null;
      if(!hasSubscription) cls=null;
      else if(first===null) cls=age(row.created_at)>=limits.silenceMs?'transport_failing':null;
      else if(atCapacity&&hasLiveClaim) cls='at_capacity_healthy';
      else if(silence>=limits.silenceMs&&eventAge>=limits.silenceMs) cls='pause_suspected';
      else if(!atCapacity&&silence<limits.silenceMs&&eventAge>=2*limits.intervalMs) cls='alive_not_claiming';
      return {request_id:row.request_id,class:cls,event_2xx_age_ms:eventAge};
    });
    const queueClasses=Object.fromEntries(['pause_suspected','at_capacity_healthy','alive_not_claiming','transport_failing','expired'].map(name=>[name,items.filter(i=>i.class===name).length]));
    const ages=items.map(i=>i.event_2xx_age_ms).filter(x=>x!==null);
    return {
      claimed_outer_count:claims.length,max_claimed_outer_assignments:capacity,
      oldest_claim_age_ms:claims.length?Math.max(...claims.map(c=>age(c.claimed_at))):null,
      oldest_claim_progress_age_ms:claims.length?Math.max(...claims.map(c=>age(c.last_progress_at??c.claimed_at))):null,
      last_worker_call_at:lastCall,last_list_pending_at:lastList,
      oldest_unclaimed_event_2xx_age_ms:ages.length?Math.max(...ages):null,
      queue_classes:queueClasses,stale_claims:{count:staleClaims.length,max_idle_ms:staleClaims[0]?.idle_ms??null,threshold_ms:idleThresholdMs,items:staleClaims.slice(0,20)},
      worker_silence_ms:Number.isFinite(silence)?silence:null,unclaimed_after_reannounce:this.unclaimedAfterReannounce(limits,worker),items
    };
  }
  recordWorkerCall(subject,tool,worker='dot',{completedPoll=true}={}) { return this.transaction(() => {
    const at=this.stamp();
    recordPause(this.db,worker,tool,this.nowMs());
    this.db.prepare(`INSERT INTO worker_activity(worker,subject,last_call_at,last_list_pending_at) VALUES(?,?,?,?)
      ON CONFLICT(worker,subject) DO UPDATE SET last_call_at=excluded.last_call_at,last_list_pending_at=COALESCE(excluded.last_list_pending_at,last_list_pending_at)`).run(worker,subject,at,tool==='list_pending'&&completedPoll?at:null);
    this.db.prepare('INSERT INTO worker_calls(worker,subject,minute,tool,count,bytes) VALUES(?,?,?,?,1,0) ON CONFLICT(worker,subject,minute,tool) DO UPDATE SET count=count+1').run(worker,subject,Math.floor(this.nowMs()/60000),tool);
    if(tool==='list_pending'&&completedPoll&&!['push','manual'].includes(this.db.prepare('SELECT evidenced_mode m FROM worker_modes WHERE worker=?').get(worker)?.m)) refreshWorkerMode(this.db,worker,this.nowMs());
    // The worker's next authenticated tool call ends an active usage break.
    const active=this.activeBreak(worker); if(active) this.endBreak(active,'tool_call');
  }); }
  // How this worker is woken now. The server sets runnerState (worker-mode.mjs), which knows whether its "dalan worker run" runs.
  workerMode(worker,{record=false}={}) {
    return (record?refreshWorkerMode:readOnlyWorkerMode)(this.db,worker,this.nowMs(),this.runnerState?.(worker)??null);
  }
  // The newest wake-up channel of a worker that Dalan could wake before and cannot now: {principal, runner}, else null. A worker that
  // comes by itself, by the owner's choice or through its own signal or running runner, has lost nothing. A stopped runner brings nobody.
  lostWakeChannel(worker) {
    if(this.signalPollSubject?.(worker)) return null;
    const mode=this.workerMode(worker);
    if(mode.runner==='running'||['poll','manual'].includes(mode.declared_mode)) return null;
    if(this.activeSubscriptions().some(sub=>sub.worker===worker&&sub.verified_at&&this.admissionSubscriptionReady(sub))) return null;
    const last=this.db.prepare('SELECT principal FROM subscriptions WHERE worker=? AND verified_at IS NOT NULL ORDER BY verified_at DESC,id DESC LIMIT 1').get(worker);
    return last?{principal:last.principal,runner:mode.runner??null}:null;
  }
  // Advice only: a verified pickup route, recent call, or an active held
  // claim suppresses the warning. Do not mutate claims; the mode's record
  // option retains the existing real-send versus preview behavior.
  // {at, reason} while this worker's own computer has no room to run a command, else null.
  cannotRunCommands(worker) { return cannotRunCommands(this.db,worker,this.nowMs()); }
  diskBuildHold(worker,payload) {
    if(payload?.execution_scope!=='implementation')return null;
    const now=this.nowMs();
    if(!Number.isFinite(now))return null;
    // Never cache an observation from an uncommitted transaction: a rollback cannot create a disk hold.
    if(this.db.isTransaction){const signal=workerDiskSignal(this.db,worker,now);return signal&&signal.free_gb<3?signal:null;}
    const change=this.changeStamp();
    this.diskSignals??=new Map();
    let saved=this.diskSignals.get(worker);
    if(!saved||saved.change!==change||now<saved.now||saved.signal&&now-Date.parse(saved.signal.at)>=60*60_000) {
      saved={change,now,signal:workerDiskSignal(this.db,worker,now)};this.diskSignals.set(worker,saved);
    }
    return saved.signal&&saved.signal.free_gb<3?saved.signal:null;
  }

  workerPickupEvidence(worker,{mode=null,record=false}={}) {
    mode??=this.workerMode(worker,{record});
    if(['push','poll'].includes(mode.evidenced_mode))return {mode,recent:false,holding:false,last_seen_at:null};
    const at=this.db.prepare('SELECT max(last_call_at) AS at FROM worker_activity WHERE worker=?').get(worker).at??null;
    const seen=at===null?null:Date.parse(at);
    if(seen!==null&&!Number.isFinite(seen))throw new Error('worker pickup time unreadable');
    const recent=seen!==null&&this.nowMs()-seen<(this.limits.silenceMs??defaultRedeliveryLimits.silenceMs);
    const holding=!recent&&Boolean(this.db.prepare("SELECT 1 FROM assignments a CROSS JOIN claims c ON c.request_id=a.request_id WHERE a.status='claimed' AND a.cancelled_at IS NULL AND c.state='active' AND c.worker=? LIMIT 1").get(worker));
    return {mode,recent,holding,last_seen_at:seen===null?null:new Date(seen).toISOString()};
  }
  recordCompletedPoll(subject,worker='dot') {
    this.db.prepare('UPDATE worker_activity SET last_list_pending_at=? WHERE worker=? AND subject=?')
      .run(this.stamp(),worker,subject);
    if(!['push','manual'].includes(this.db.prepare('SELECT evidenced_mode m FROM worker_modes WHERE worker=?').get(worker)?.m))
      refreshWorkerMode(this.db,worker,this.nowMs());
  }
  // Legacy direct accounting used for historical fixtures and administrative imports.
  recordResponseBytes(subject,tool,bytes,worker='dot',minute=Math.floor(this.nowMs()/60000)) {
    if(!Number.isSafeInteger(bytes)||bytes<0)throw new Error('invalid response bytes');
    this.db.prepare('INSERT INTO worker_calls(worker,subject,minute,tool,count,bytes) VALUES(?,?,?,?,0,?) ON CONFLICT(worker,subject,minute,tool) DO UPDATE SET bytes=COALESCE(bytes,0)+excluded.bytes').run(worker,subject,minute,tool,bytes);
  }
  beginResponseBytes(callId,subject,tool,worker='dot') {
    if(typeof callId!=='string'||!/^[A-Za-z0-9_-]{8,128}$/.test(callId))throw new Error('invalid response meter id');
    return this.inTransaction(()=>{
      const old=this.db.prepare('SELECT worker,subject,tool FROM worker_response_meters WHERE call_id=?').get(callId);
      if(old) {
        if(old.worker!==worker||old.subject!==subject||old.tool!==tool)throw new Error('response meter binding conflict');
        return;
      }
      this.db.prepare('INSERT INTO worker_response_meters(call_id,worker,subject,tool,minute) VALUES(?,?,?,?,?)')
        .run(callId,worker,subject,tool,Math.floor(this.nowMs()/60000));
    });
  }
  finishResponseBytes(callId,bytes) {
    if(!Number.isSafeInteger(bytes)||bytes<0)throw new Error('invalid response bytes');
    return this.inTransaction(()=>{
      const old=this.db.prepare('SELECT * FROM worker_response_meters WHERE call_id=?').get(callId);
      if(!old)throw new Error('response meter intent missing');
      if(old.bytes!==null) {
        if(old.bytes!==bytes)throw new Error('response meter bytes conflict');
        return;
      }
      this.recordResponseBytes(old.subject,old.tool,bytes,old.worker,old.minute);
      this.db.prepare('UPDATE worker_response_meters SET bytes=? WHERE call_id=?').run(bytes,callId);
    });
  }
  pruneWorkerCalls() {return this.inTransaction(()=>{
    const before=Math.floor((this.nowMs()-48*HOUR)/60000);
    this.db.prepare('DELETE FROM worker_response_meters WHERE minute<?').run(before);
    pruneWorkerPauses(this.db,this.nowMs());
    return this.db.prepare('DELETE FROM worker_calls WHERE minute<?').run(before).changes;
  });}
  // Rolling-hour usage and the throttle verdicts. Claims are new claim epochs (lifecycle 'claimed', not 'resume').
  // Effective byte limits: the configured value, lowered by anything learned from a break ledger.
  byteLimits(limits=this.limits) {
    const learned=Object.fromEntries(this.db.prepare('SELECT name,value,break_id FROM learned_limits').all().map(r=>[r.name,r]));
    const lower=(configured,name)=>Math.min(configured,Math.max(learned[name]?.value??Infinity,Math.ceil(configured*learnedFloorFraction)));
    const hour=limits.maxResponseBytesPerHour??defaultRedeliveryLimits.maxResponseBytesPerHour, day=limits.maxResponseBytesPer24h??defaultRedeliveryLimits.maxResponseBytesPer24h;
    const callsHour=limits.maxToolCallsPerHour??defaultRedeliveryLimits.maxToolCallsPerHour, callsDay=limits.maxToolCallsPer24h??defaultRedeliveryLimits.maxToolCallsPer24h, claimsHour=limits.maxClaimsPerHour??defaultRedeliveryLimits.maxClaimsPerHour;
    return {hour:lower(hour,'response_bytes_per_hour'),day:lower(day,'response_bytes_per_24h'),callsHour:lower(callsHour,'tool_calls_per_hour'),callsDay:lower(callsDay,'tool_calls_per_24h'),claimsHour:lower(claimsHour,'claims_per_hour'),configuredClaims:claimsHour,
      configured:{hour,day},configuredCalls:{hour:callsHour,day:callsDay},learned};
  }

  rollingUsage(limits=this.limits) {
    const now=this.nowMs(), bl=this.byteLimits(limits), maxClaims=bl.claimsHour, maxCalls=bl.callsHour, maxCallsDay=bl.callsDay;
    const claims=this.db.prepare("SELECT count(*) n FROM lifecycle_events WHERE worker='dot' AND type='claimed' AND at>? AND COALESCE(reason,'')<>'resume'").get(iso(now-HOUR)).n;
    const minute=Math.floor(now/60000), {calls,bytes}=this.db.prepare("SELECT COALESCE(sum(count),0) calls,COALESCE(sum(bytes),0) bytes FROM worker_calls WHERE worker='dot' AND minute>?").get(minute-60);
    const {bytesDay,callsDay}=this.db.prepare("SELECT COALESCE(sum(bytes),0) bytesDay,COALESCE(sum(count),0) callsDay FROM worker_calls WHERE worker='dot' AND minute>?").get(minute-1440);
    const incomplete=this.db.prepare("SELECT count(*) n FROM worker_response_meters WHERE worker='dot' AND bytes IS NULL AND minute>?");
    const response_bytes_incomplete={hour:incomplete.get(minute-60).n,day:incomplete.get(minute-1440).n};
    const queued=this.db.prepare(`SELECT count(*) n FROM assignments WHERE status='queued' AND ${live(now)}`).get().n;
    // Estimates, not gates: the bridge holds work only on evidence (an owner-confirmed break, or a pause). Configured and
    // learned limits estimate usage; over_estimate names the limits reached for status and the usage_over_estimate alert.
    const overEstimate=[...(claims>=maxClaims?['claims_per_hour']:[]),...(calls>=maxCalls?['tool_calls_per_hour']:[]),...(callsDay>=maxCallsDay?['tool_calls_per_24h']:[]),...(bytes>=bl.hour?['response_bytes_per_hour']:[]),...(bytesDay>=bl.day?['response_bytes_per_24h']:[])];
    return {claims_last_hour:claims,tool_calls_last_hour:calls,tool_calls_last_24h:callsDay,response_bytes_last_hour:bytes,response_bytes_last_24h:bytesDay,response_bytes_incomplete,queued,max_claims_per_hour:maxClaims,max_tool_calls_per_hour:maxCalls,max_tool_calls_per_24h:maxCallsDay,configured_tool_calls:bl.configuredCalls,configured_claims_per_hour:bl.configuredClaims,
      max_response_bytes_per_hour:bl.hour,max_response_bytes_per_24h:bl.day,configured_response_bytes:bl.configured,
      learned_response_bytes:Object.fromEntries(Object.entries(bl.learned).filter(([k])=>k.startsWith('response_bytes')).map(([k,r])=>[k,{value:r.value,break_id:r.break_id}])),
      learned_tool_calls:Object.fromEntries(Object.entries(bl.learned).filter(([k])=>k.startsWith('tool_calls')).map(([k,r])=>[k,{value:r.value,break_id:r.break_id}])),
      learned_claims_per_hour:bl.learned.claims_per_hour?{value:bl.learned.claims_per_hour.value,break_id:bl.learned.claims_per_hour.break_id}:null,
      over_estimate:overEstimate,
      // Kept for older readers: nothing is throttled by an estimate any more.
      rewake_throttled:false,submit_throttled:false,normal_rewake_throttled:false,holding:{rewake:[],submit:[]}};
  }
  // After a break is recorded, cut each byte and tool-call limit to 70% of what its ledger shows (DB-sourced, complete windows only).
  learnFromBreak(id,usage) {
    const put=this.db.prepare(`INSERT INTO learned_limits(name,value,break_id,ledger_bytes,at) VALUES(?,?,?,?,?)
      ON CONFLICT(name) DO UPDATE SET value=excluded.value,break_id=excluded.break_id,ledger_bytes=excluded.ledger_bytes,at=excluded.at WHERE excluded.value<learned_limits.value`);
    for(const [name,window,field,partial] of [['response_bytes_per_hour','1h','response_bytes','response_bytes_partial'],['response_bytes_per_24h','24h','response_bytes','response_bytes_partial'],
      ['tool_calls_per_hour','1h','tool_calls','tool_calls_partial'],['tool_calls_per_24h','24h','tool_calls','tool_calls_partial']]) {
      const w=usage?.[window];
      if(!w||!Number.isInteger(w[field])||w[field]<=0||w[partial]) continue;
      put.run(name,Math.max(1,Math.floor(0.7*w[field])),id,w[field],this.stamp());
    }
    // Claims: the hour right before a break can be quiet, so learn from the busiest rolling hour of the 24 h.
    const peak=usage?.['24h']?.peak_claims_per_hour;
    if(Number.isInteger(peak)&&peak>0) put.run('claims_per_hour',Math.max(1,Math.floor(0.7*peak)),id,peak,this.stamp());
  }

  // Usage in the 1h/6h/24h before a break's since. tool_calls is null when worker_calls holds nothing older than since (the
  // counter did not exist yet), and tool_calls_partial marks a window that starts before the counter's first minute.
  // response_bytes (total and by tool) follows the same rule for byte accounting (migration 26). request_log holds what
  // break-usage-backfill merged from the request log; nothing here overwrites it except a new since (setBreak).
  usageBefore(sinceMs) {
    const first=this.db.prepare("SELECT min(minute) m FROM worker_calls WHERE worker='dot'").get().m, toMinute=Math.floor(sinceMs/60000);
    const firstBytes=this.db.prepare("SELECT min(minute) m FROM worker_calls WHERE worker='dot' AND bytes IS NOT NULL").get().m;
    return Object.fromEntries([['1h',HOUR],['6h',6*HOUR],['24h',24*HOUR]].map(([name,ms])=>{
      const from=iso(sinceMs-ms), to=iso(sinceMs), fromMinute=Math.floor((sinceMs-ms)/60000);
      const count=(type,extra='')=>this.db.prepare(`SELECT count(*) n FROM lifecycle_events WHERE worker='dot' AND type=? AND at>=? AND at<? ${extra}`).get(type,from,to).n;
      const calls=first===null||first>=toMinute?null:this.db.prepare("SELECT COALESCE(sum(count),0) n FROM worker_calls WHERE worker='dot' AND minute>=? AND minute<?").get(fromMinute,toMinute).n;
      const incomplete=this.db.prepare("SELECT count(*) n FROM worker_response_meters WHERE worker='dot' AND bytes IS NULL AND minute>=? AND minute<?").get(fromMinute,toMinute).n;
      const byTool=firstBytes===null||firstBytes>=toMinute?null:Object.fromEntries(this.db.prepare("SELECT tool,sum(bytes) bytes FROM worker_calls WHERE worker='dot' AND bytes>0 AND minute>=? AND minute<? GROUP BY tool ORDER BY sum(bytes) DESC,tool").all(fromMinute,toMinute).map(r=>[r.tool,r.bytes]));
      const peak=name==='24h'?(()=>{const t=this.db.prepare("SELECT at FROM lifecycle_events WHERE worker='dot' AND type='claimed' AND at>=? AND at<? AND COALESCE(reason,'')<>'resume' ORDER BY at").all(from,to).map(r=>Date.parse(r.at));let best=0,j=0;for(let i=0;i<t.length;i++){while(t[i]-t[j]>=HOUR)j++;best=Math.max(best,i-j+1);}return best;})():undefined;
      return [name,{claims:count('claimed',"AND COALESCE(reason,'')<>'resume'"),...(peak!==undefined?{peak_claims_per_hour:peak}:{}),finishes:count('completed'),tool_calls:calls,...(calls!==null&&first>fromMinute?{tool_calls_partial:true}:{}),
        checks_over_60s:this.db.prepare("SELECT count(*) n FROM check_runs r WHERE EXISTS(SELECT 1 FROM lifecycle_events e WHERE e.claim_id=r.claim_id AND e.worker='dot') AND duration_ms>60000 AND created_at>=? AND created_at<?").get(from,to).n,
        response_bytes:byTool&&Object.values(byTool).reduce((n,b)=>n+b,0),...(byTool?{response_bytes_by_tool:byTool}:{}),...((incomplete||byTool&&firstBytes>fromMinute)?{response_bytes_partial:true}:{}),...(incomplete?{response_bytes_incomplete:incomplete}:{})}];
    }));
  }
  // Operator backfill from the request log for a break whose snapshot predates byte accounting (or to add the log's view).
  // Each window gets a request_log entry (source 'request_log'); DB-sourced claims, finishes, checks, tool calls and bytes
  // are never touched. since must match the break's since, so a moved break is not filled with another window's numbers.
  mergeBreakUsage(id,since,windows) { return this.transaction(() => {
    const row=Number.isInteger(id)&&id>0?this.db.prepare('SELECT * FROM worker_breaks WHERE id=?').get(id):null;
    if(!row) throw new Error('break not found');
    if(since!==row.since) throw new Error(`since mismatch: break ${id} since is ${row.since}`);
    const count=v=>Number.isInteger(v)&&v>=0, names=['1h','6h','24h'];
    if(!windows||typeof windows!=='object'||Array.isArray(windows)||Object.keys(windows).sort().join()!==[...names].sort().join()) throw new Error('windows must have exactly 1h, 6h and 24h');
    const usage=JSON.parse(row.usage);
    for(const name of names) {
      const w=windows[name], tools=w?.by_tool&&typeof w.by_tool==='object'&&!Array.isArray(w.by_tool)?Object.entries(w.by_tool):null;
      if(!w||typeof w!=='object'||Object.keys(w).some(k=>!['response_bytes','calls','by_tool','partial'].includes(k))||!count(w.response_bytes)||!count(w.calls)||!tools||tools.length>64||
        w.partial!==undefined&&typeof w.partial!=='boolean'||tools.some(([tool,v])=>!/^[a-z0-9_]{1,64}$/.test(tool)||!v||typeof v!=='object'||Object.keys(v).sort().join()!=='bytes,calls'||!count(v.bytes)||!count(v.calls))||
        tools.reduce((n,[,v])=>n+v.bytes,0)!==w.response_bytes||tools.reduce((n,[,v])=>n+v.calls,0)!==w.calls) throw new Error(`invalid ${name} window`);
      const byTool=Object.fromEntries(tools.sort((a,b)=>b[1].bytes-a[1].bytes||a[0].localeCompare(b[0])).map(([tool,v])=>[tool,{calls:v.calls,bytes:v.bytes}]));
      usage[name]={...usage[name],request_log:{source:'request_log',response_bytes:w.response_bytes,calls:w.calls,by_tool:byTool,...(w.partial?{partial:true}:{})}};
    }
    const next=JSON.stringify(usage), updated=next!==row.usage;
    if(updated) this.db.prepare('UPDATE worker_breaks SET usage=? WHERE id=?').run(next,id);
    return {id,since:row.since,updated,usage_before:usage};
  }); }
  activeBreak(worker='dot') {
    if(worker==='dot') return this.db.prepare('SELECT * FROM worker_breaks WHERE until IS NULL').get()??null;
    return this.db.prepare("SELECT -id id,worker,since,reason,last_probe_at,'owner' source FROM scoped_worker_breaks WHERE worker=? AND until IS NULL").get(worker)??null;
  }
  // The break that holds work: only an owner-confirmed one. An inferred break (silence) is reported and alerted, not held on.
  holdingBreak(worker='dot') { const b=this.activeBreak(worker); return b?.source==='owner'?b:null; }
  // The forecast is an operator observation tied to one break. The break row's
  // until remains the time that a worker call or owner clear actually ended it.
  breakForecast(id,now=this.nowMs()) {
    const forecast=id<0?this.db.prepare('SELECT expected_end FROM scoped_worker_breaks WHERE id=?').get(-id)?.expected_end:
      this.db.prepare('SELECT value FROM bridge_state WHERE key=?').get(`break_expected_end:${id}`)?.value;
    const until=Date.parse(forecast)>now?forecast:null;
    return {until,until_source:until===null?null:'owner_reported'};
  }
  breakState(worker='dot') {
    const b=this.activeBreak(worker);
    if(!b) return {active:false,since:null,reason:null,source:null,duration_ms:null};
    const now=this.nowMs(),forecast=b.source==='owner'?this.breakForecast(b.id,now):null;
    return {active:true,id:b.id,since:b.since,reason:b.reason,source:b.source,duration_ms:now-Date.parse(b.since),...(b.worker?{worker:b.worker}:{}),
      last_probe_at:b.last_probe_at,...(forecast?.until?forecast:{})};
  }
  // The whole bridge's word in the status: only the owner's break of the default worker, with that worker's name. A break inferred
  // from one worker's silence says nothing about the others, so it stands at that worker only (workerBreakView).
  bridgeBreakState() {
    const state=this.breakState();
    return state.source==='owner'?{...state,worker:'dot'}:{active:false,since:null,reason:null,source:null,duration_ms:null};
  }
  // One worker's break in the status, or null. An inferred one is a guess and holds no job back; holds_jobs:false says so to a reader.
  workerBreakView(worker) {
    const b=this.activeBreak(worker);
    if(!b) return null;
    return b.source==='owner'?{active:true,source:b.source,since:b.since,...this.breakForecast(b.id)}:
      {active:true,source:b.source,since:b.since,reason:b.reason,holds_jobs:false};
  }
  breaks() {
    return this.db.prepare('SELECT * FROM worker_breaks ORDER BY id').all().map(b=>({id:b.id,since:b.since,until:b.until,reason:b.reason,source:b.source,end_source:b.end_source,
      duration_ms:(b.until?Date.parse(b.until):this.nowMs())-Date.parse(b.since),usage_before:JSON.parse(b.usage),last_probe_at:b.last_probe_at}));
  }
  scopedBreaks(worker) {
    return this.db.prepare("SELECT -id id,worker,since,until,reason,'owner' source,end_source,last_probe_at FROM scoped_worker_breaks WHERE worker=? ORDER BY scoped_worker_breaks.id")
      .all(worker).map(b=>({...b,duration_ms:(b.until?Date.parse(b.until):this.nowMs())-Date.parse(b.since)}));
  }
  startBreak({since,reason,source}) {
    const usage=this.usageBefore(Date.parse(since));
    const {lastInsertRowid}=this.db.prepare('INSERT INTO worker_breaks(since,reason,source,usage,created_at) VALUES(?,?,?,?,?)').run(since,reason,source,JSON.stringify(usage),this.stamp());
    // Only an owner-confirmed break teaches limits. An inferred break starts at the worker's last call, so the hour before it
    // is quiet by construction and 70% of it is no limit at all. An owner mark over an inferred break learns then.
    if(source==='owner') this.learnFromBreak(Number(lastInsertRowid),usage);
    return this.breakState();
  }
  learnedLimits() { return this.db.prepare('SELECT name,value,break_id,ledger_bytes ledger_value,at FROM learned_limits ORDER BY name').all(); }
  clearLearnedLimits() { return this.transaction(()=>{ const removed=this.learnedLimits(); this.db.prepare('DELETE FROM learned_limits').run(); return {cleared:removed.length,removed}; }); }
  // Estimated limits that usage has reached, with the configured value and, where a break lowered it, the learned one.
  overEstimate(limits=this.limits) {
    const u=this.rollingUsage(limits), learned=Object.fromEntries(this.learnedLimits().map(r=>[r.name,r]));
    const configured={response_bytes_per_hour:u.configured_response_bytes.hour,response_bytes_per_24h:u.configured_response_bytes.day,
      tool_calls_per_hour:u.configured_tool_calls.hour,tool_calls_per_24h:u.configured_tool_calls.day,claims_per_hour:u.configured_claims_per_hour};
    const effective={response_bytes_per_hour:u.max_response_bytes_per_hour,response_bytes_per_24h:u.max_response_bytes_per_24h,
      tool_calls_per_hour:u.max_tool_calls_per_hour,tool_calls_per_24h:u.max_tool_calls_per_24h,claims_per_hour:u.max_claims_per_hour};
    const used={response_bytes_per_hour:u.response_bytes_last_hour,response_bytes_per_24h:u.response_bytes_last_24h,
      tool_calls_per_hour:u.tool_calls_last_hour,tool_calls_per_24h:u.tool_calls_last_24h,claims_per_hour:u.claims_last_hour};
    return u.over_estimate.map(name=>({name,used:used[name],limit:effective[name],configured:configured[name],
      ...(learned[name]&&effective[name]<configured[name]?{learned:learned[name].value,break_id:learned[name].break_id}:{})}));
  }
  // Owner mark. Over an active break (e.g. an inferred one) it takes over: source owner, new reason, since if given, fresh snapshot.
  setBreak(reason,since=null,until=undefined,worker='dot') { return this.transaction(() => {
    if(typeof reason!=='string'||!reason.trim()||reason.length>512) throw new Error('invalid reason');
    const active=this.activeBreak(worker), now=this.nowMs(), at=since??active?.since??iso(now);
    if(until!==undefined&&until!==null&&(typeof until!=='string'||!(Date.parse(until)>now)))
      throw new Error('until must be in the future');
    if(!Number.isFinite(Date.parse(at))||Date.parse(at)>now) throw new Error('since must not be in the future');
    const ended=worker==='dot'?this.db.prepare('SELECT max(until) u FROM worker_breaks WHERE until IS NOT NULL').get().u:
      this.db.prepare('SELECT max(until) u FROM scoped_worker_breaks WHERE worker=? AND until IS NOT NULL').get(worker).u;
    if(ended&&Date.parse(at)<Date.parse(ended)) throw new Error(`since must not be before the end of the previous break (${ended})`);
    if(worker!=='dot') {
      if(active) this.db.prepare('UPDATE scoped_worker_breaks SET since=?,reason=?,expected_end=CASE WHEN ? THEN ? ELSE expected_end END WHERE id=?')
        .run(at,reason,until!==undefined?1:0,until?iso(Date.parse(until)):null,-active.id);
      else this.db.prepare('INSERT INTO scoped_worker_breaks(worker,since,reason,expected_end) VALUES(?,?,?,?)')
        .run(worker,at,reason,until?iso(Date.parse(until)):null);
      return this.breakState(worker);
    }
    const id=active?.id??this.startBreak({since:at,reason,source:'owner'}).id;
    if(active) {
      const usage=this.usageBefore(Date.parse(at));
      this.db.prepare("UPDATE worker_breaks SET reason=?,source='owner',since=?,usage=? WHERE id=?").run(reason,at,JSON.stringify(usage),active.id);
      // An inferred break keeps the quiet last hour unless the owner supplies since.
      this.learnFromBreak(active.id,active.source==='inferred'&&!since?{...usage,'1h':undefined}:usage);
    }
    const key=`break_expected_end:${id}`;
    if(until===null) this.db.prepare('DELETE FROM bridge_state WHERE key=?').run(key);
    else if(until!==undefined) this.db.prepare('INSERT INTO bridge_state(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key,iso(Date.parse(until)));
    return this.breakState();
  }); }
  clearBreak(worker='dot') { return this.transaction(() => {
    const active=this.activeBreak(worker);
    if(active) this.endBreak(active,'owner');
    return {cleared:!!active,...(active?{id:active.id,since:active.since}:{}),worker_break:this.breakState(worker)};
  }); }
  // End a usage break, by owner clear or by the worker's next tool call. A break never moves a claim's lease deadline: only the
  // claimant's own progress extends a lease, so a claim with no progress for one lease period is released even across a break.
  // Call inside a transaction.
  endBreak(active,endSource) {
    if(active.id<0) {
      this.db.prepare('UPDATE scoped_worker_breaks SET until=?,end_source=?,expected_end=NULL WHERE id=?')
        .run(this.stamp(),endSource,-active.id);
      return;
    }
    this.db.prepare('UPDATE worker_breaks SET until=?,end_source=? WHERE id=?').run(this.stamp(),endSource,active.id);
    this.db.prepare('DELETE FROM bridge_state WHERE key=?').run(`break_expected_end:${active.id}`);
  }
  // Inferred start: no worker tool call (any subject) for breakSilenceMs, an availability event got a 2xx after the last call,
  // and work is queued. since is the last call. A worker that never called is not inferred (no known silence start), and a break
  // that ended after the last call (an owner clear) is not re-inferred until the worker calls again.
  inferBreak(limits=this.limits) { return this.transaction(() => {
    if(this.activeBreak()) return null;
    const now=this.nowMs(), silenceMs=limits.breakSilenceMs??defaultRedeliveryLimits.breakSilenceMs;
    const last=this.db.prepare("SELECT max(last_call_at) at FROM worker_activity WHERE worker='dot'").get().at;
    if(!last||now-Date.parse(last)<silenceMs) return null;
    const event=this.db.prepare("SELECT max(last_event_2xx_at) at FROM subscriptions WHERE worker='dot'").get().at;
    if(!event||Date.parse(event)<=Date.parse(last)) return null;
    if(!this.db.prepare("SELECT 1 FROM assignments WHERE status='queued' AND target_worker='dot'").get()) return null;
    if(this.db.prepare('SELECT 1 FROM worker_breaks WHERE until>=?').get(last)) return null;
    return this.startBreak({since:last,reason:`inferred: no worker tool call for ${Math.round(silenceMs/60000)} min after an availability event was delivered, with work queued`,source:'inferred'});
  }); }
  // Breaks whose start or end alert has not gone out yet; the caller marks each after it publishes.
  breakAlertsDue() {
    const legacy=this.workers.workers.has('dot')?this.db.prepare("SELECT *, 'dot' worker FROM worker_breaks WHERE (until IS NULL AND attention_published_at IS NULL) OR (until IS NOT NULL AND attention_published_at IS NOT NULL AND end_alerted_at IS NULL) ORDER BY id").all():[];
    // Named breaks already use negative public IDs. Keep their alert state in the durable episode ledger, separate from historical usage.
    const scoped=this.db.prepare(`SELECT -b.id id,b.worker,b.since,b.until,b.reason,'owner' source,b.end_source,
      a.started_at alert_first_observed_at,a.attention_sent_at attention_published_at
      FROM scoped_worker_breaks b LEFT JOIN alert_episodes a ON a.condition=('scoped_worker_break:'||b.id)
      WHERE (b.until IS NULL AND a.attention_sent_at IS NULL) OR (b.until IS NOT NULL AND a.active=1 AND a.attention_sent_at IS NOT NULL)
      ORDER BY b.id`).all().filter(b=>this.workers.workers.has(b.worker));
    return [...legacy,...scoped];
  }
  observeBreakAlert(id,at) {
    if(id>=0) { this.db.prepare('UPDATE worker_breaks SET alert_first_observed_at=? WHERE id=? AND attention_published_at IS NULL').run(at,id);return; }
    const key=`scoped_worker_break:${-id}`;
    if(at===null) this.db.prepare('DELETE FROM alert_episodes WHERE condition=? AND attention_sent_at IS NULL').run(key);
    else this.db.prepare('INSERT INTO alert_episodes(condition,active,started_at,last_change_at) VALUES(?,1,?,?) ON CONFLICT(condition) DO NOTHING').run(key,at,at);
  }
  markBreakAlert(id,edge) {
    const now=this.stamp();
    if(id<0) {
      const key=`scoped_worker_break:${-id}`;
      if(edge==='start') this.db.prepare('UPDATE alert_episodes SET attention_sent_at=?,last_change_at=? WHERE condition=? AND active=1 AND attention_sent_at IS NULL').run(now,now,key);
      else this.db.prepare('UPDATE alert_episodes SET active=0,last_change_at=? WHERE condition=? AND active=1 AND attention_sent_at IS NOT NULL').run(now,key);
      return;
    }
    if(edge==='start')this.db.prepare('UPDATE worker_breaks SET start_alerted_at=?,attention_published_at=? WHERE id=?').run(now,now,id);
    else this.db.prepare('UPDATE worker_breaks SET end_alerted_at=? WHERE id=?').run(now,id);
  }
  // A break notice is moot once its break ended or none of its requests is still queued.
  breakNoticeMoot(item) {
    const {break_id,request_ids=[]}=JSON.parse(item.body??'{}');
    if(this.db.prepare('SELECT until FROM worker_breaks WHERE id=?').get(break_id)?.until!==null) return true;
    return !request_ids.some(id=>this.db.prepare("SELECT 1 FROM assignments WHERE request_id=? AND status='queued'").get(id));
  }
  breakNotices(id) { return this.db.prepare('SELECT b.break_id,b.created_at at,b.request_ids FROM break_notices b, json_each(b.request_ids) j WHERE j.value=? ORDER BY b.created_at').all(id).map(r=>({break_id:r.break_id,at:r.at,text:breakNoticeText(JSON.parse(r.request_ids))})); }
  // Lease expiry only makes a claim eligible for takeover; it does not revoke the current holder. A takeover changes the active claim_id.
  // Only the active holder's claim_id extends the lease, so a stale holder cannot keep a new holder's claim alive.
  // A claim past its deadline is never refreshed (Store.assertClaim refuses it); only the sweep or a new claim moves it on.
  touchClaim(id,claimId,subject,worker='dot',connectionId=null) { return this.inTransaction(()=>
    this.touchHeldClaim(id,claimId,subject,worker,c=>this.assertMutationConnection(id,c,connectionId))); }
  // `authorize` runs on the live claim row before the write. An exact claim retry passes none: assertRetryConnection already proved the holder.
  touchHeldClaim(id,claimId,subject,worker,authorize=null) {
    const c=this.liveHeldClaim(id,claimId,subject,worker);
    if(!c)return false;
    authorize?.(c);
    // Reads and exact retries are observations, even before a handoff starts.
    this.observeClaimActivity(id,claimId);
    return false;
  }
  observeClaimActivity(id,claimId) {
    this.db.prepare('UPDATE claims SET last_claim_activity_at=? WHERE request_id=? AND claim_id=?').run(this.stamp(),id,claimId);
  }
  hasRecentClaimWork(claim) {
    const age=this.nowMs()-Date.parse(claim.last_successful_work_at);
    return age>=0&&age<=(this.limits.recentClaimWorkMs??900000);
  }
  // The Store stamps admitted_at only when the registered check actually
  // begins. Queue rows and preparation/refusal timestamps are not work.
  workSinceSubstantiveProgress(id,claimId) {
    const row=this.db.prepare('SELECT last_substantive_progress_at s,last_successful_work_at w FROM claims WHERE request_id=? AND claim_id=?').get(id,claimId);
    const since=Date.parse(row?.s);
    if(!Number.isFinite(since)) return false;
    if(Date.parse(row.w)>since) return true;
    return this.db.prepare("SELECT status,stop_evidence FROM check_jobs WHERE request_id=? AND claim_id=? AND status NOT IN ('queued','busy')").all(id,claimId)
      .some(job=>{
        let evidence;
        try { evidence=JSON.parse(job.stop_evidence??'null'); } catch { return false; }
        const admitted=Date.parse(evidence?.admitted_at);
        if(!Number.isFinite(admitted)||evidence?.host?.reason==='durable_host_admission_pending'||
          ['host_supervisor_not_started','host_not_started','durable_host_admission_sealed'].includes(evidence?.host?.reason)) return false;
        // Legacy rows without Store-domain completion can prove admission only.
        // Host finished_at is audit evidence, not comparable to Store progress.
        const completed=evidence.progress_finished_ms;
        return admitted>since||(['completed','failed'].includes(job.status)&&Number.isSafeInteger(completed)&&
          completed>=admitted&&completed>since);
      });
  }
  recordSuccessfulClaimWork(id,claimId,subject,worker,connectionId=null) { return this.inTransaction(()=>{
    const claim=this.liveHeldClaim(id,claimId,subject,worker);
    if(!claim||this.isProtocolJob(id))return false;
    this.assertMutationConnection(id,claim,connectionId);
    if(!this.db.prepare("SELECT 1 FROM assignments WHERE request_id=? AND status='claimed' AND cancelled_at IS NULL").get(id))return false;
    const at=this.stamp();
    this.db.prepare('UPDATE claims SET last_successful_work_at=? WHERE request_id=? AND claim_id=?').run(at,id,claimId);
    this.recordGrantWorkObservation(claim,at);
    this.refreshClaimActivity(id,claimId);
    return true;
  }); }
  recordGrantWorkObservation(claim,at) {
    // Keep the first exact observation; neither a repeat nor a new epoch rewrites it.
    this.db.prepare(`UPDATE start_deadlines SET qualified_work_at=?
      WHERE request_id=? AND claim_id=? AND worker=? AND qualified_work_at IS NULL`)
      .run(at,claim.request_id,claim.claim_id,claim.worker);
  }
  // Internal observation of the exact epoch that started a lent command. A replay, successor or expired grant
  // must not inherit its activity. Use the same lease deadline and connection fences as real workspace work.
  recordLentRunClaimWork(id,claimId,epoch,worker) { return this.inTransaction(()=>{
    const claim=this.db.prepare("SELECT * FROM claims WHERE request_id=? AND claim_id=? AND epoch=? AND worker=? AND state='active'")
      .get(id,claimId,epoch,worker);
    if(!claim)return false;
    this.startHeldHandoff(id,claimId,claim.subject,worker,claim.connection_id);
    return this.recordSuccessfulClaimWork(id,claimId,claim.subject,worker,claim.connection_id);
  }); }
  // M-513 (v3:147: service bounds and holds stay independent of capacity; Amendment 6: recovery is decided per job).
  // A worker whose owner configured limits.json worker_start_window_ms gets that long after a claim to show work on it.
  // Work evidence names the claim: a progress note, a question, a checkpoint, a running check or lent command, or a
  // workspace call made after that window. A workspace call inside the window is not evidence: the first one is what marks
  // work_started, and a worker can open a job with one read and leave it (a hosted worker on the live bridge, 12-17). A worker with no
  // configured window is not under this rule, as worker_claim_silence_ms works.
  startWindowMs(worker) {
    const holds=this.limits?.workerStartWindowMs;
    return holds&&Object.hasOwn(holds,worker)?holds[worker]:null;
  }
  claimWorkEvidence(c,windowMs=this.startWindowMs(c.worker)??0) {
    if(c.last_substantive_progress_at!=null)return true;
    if(Date.parse(c.last_successful_work_at)>=Date.parse(c.claimed_at)+windowMs)return true;
    if(this.db.prepare('SELECT 1 FROM job_questions WHERE request_id=? AND claim_id=? AND epoch=? LIMIT 1').get(c.request_id,c.claim_id,c.epoch))return true;
    if(this.db.prepare('SELECT 1 FROM work_checkpoints WHERE request_id=? AND epoch=? AND worker=? LIMIT 1').get(c.request_id,c.epoch,c.worker))return true;
    return this.hasSupervisedCheck(c)||this.hasWorkingLentClaim(c);
  }
  // A claim past its start window with no work evidence. Exempt as the silence rule is: a pending handoff start (its own
  // window), a protocol job, a claim with its own run timeout, a call still running and a declared expected end.
  claimUnworked(c) {
    const windowMs=this.startWindowMs(c.worker);
    if(windowMs===null||c.state!=='active'||!c.claim_id||c.run_timeout_ms!=null||this.isProtocolJob(c.request_id)||this.handoffAwaitingStart(c))return false;
    // A start that could not confirm the time counts the window from that start (see initializeLeaseClock).
    const claimedMs=Date.parse(c.claimed_at), since=this.startedUnsure?Math.max(claimedMs,this.startedMs):claimedMs;
    if(this.nowMs()<since+windowMs+this.absentSince(since)||this.callsInFlight.get(c.claim_id)>0||Date.parse(c.declared_expected_end_at)>this.nowMs())return false;
    return !this.claimWorkEvidence(c,windowMs);
  }
  // Cheap hand-back: an unworked claim goes back to the queue (reason unworked:, which spends no max_claim_expiries_per_job and
  // waits for no silence limit) once the same worker is busy on another claim: that claim shows work, or had workspace work
  // after this claim's window ended. A worker holding one quiet job is left to the silence rule; it may be thinking.
  unworkedExpired(c) {
    const windowMs=this.startWindowMs(c.worker);
    if(windowMs===null) return false;
    const row=c.claimed_at&&c.state?c:this.db.prepare('SELECT * FROM claims WHERE request_id=?').get(c.request_id);
    if(!row||(c.claim_id&&row.claim_id!==c.claim_id)||!this.claimUnworked(row)) return false;
    if(this.priorBootUnstarted(row))return true;
    const claimedMs=Date.parse(row.claimed_at), windowEnd=claimedMs+windowMs+this.absentSince(claimedMs);
    return this.db.prepare(`SELECT c.* FROM assignments a CROSS JOIN claims c USING(request_id) WHERE c.worker=? AND c.subject=? AND c.request_id<>?
      AND c.state='active' AND a.status='claimed' AND a.cancelled_at IS NULL`).all(row.worker,row.subject,row.request_id)
      .some(o=>Date.parse(o.last_successful_work_at)>windowEnd||this.claimWorkEvidence(o));
  }
  maxUnstartedClaims(worker) {
    const own=this.limits.workerMaxUnstartedClaims??{};
    return Object.hasOwn(own,worker)?own[worker]:this.limits.maxUnstartedClaims??0;
  }
  // M-513: this worker holds a claim past its start window with no work evidence (claimUnworked).
  holdsUnworkedClaim(subject,worker,excludeId=null) {
    return this.startWindowMs(worker)!==null&&this.db.prepare(`SELECT c.* FROM assignments a CROSS JOIN claims c USING(request_id)
      WHERE c.subject=? AND c.worker=? AND (? IS NULL OR c.request_id<>?) AND c.state='active' AND a.status='claimed' AND a.cancelled_at IS NULL`)
      .all(subject,worker,excludeId,excludeId).some(c=>this.claimUnworked(c)&&!this.deadlineExpired(c)&&!this.silenceExpired(c)&&!this.workerRunCapEnded(c));
  }
  // Jobs this worker holds over the same connection that nobody has touched for QUIET_HELD_MS. A worker that lost sight of a job
  // reads them when it opens another one. A job whose check still runs, or that waits for an answer, is not forgotten.
  quietHeldJobs(subject,worker,connectionId,excludeId) {
    const before=this.nowMs()-QUIET_HELD_MS;
    return this.db.prepare(`SELECT c.* FROM assignments a CROSS JOIN claims c USING(request_id)
      WHERE c.subject=? AND c.worker=? AND c.connection_id IS ? AND c.request_id<>? AND c.state='active' AND a.status='claimed'
      AND a.cancelled_at IS NULL ORDER BY c.claimed_at`).all(subject,worker,connectionId??null,excludeId)
      .filter(c=>Math.max(...[c.claimed_at,c.last_claim_activity_at,c.last_progress_at,c.last_tool_at,c.last_successful_work_at].map(at=>Date.parse(at)||0))<before&&
        !this.isProtocolJob(c.request_id)&&!(this.callsInFlight.get(c.claim_id)>0)&&!this.hasSupervisedCheck(c)&&!this.hasWorkingLentClaim(c)&&
        !this.parkedClaim(c.request_id,c.claim_id)&&!(Date.parse(c.declared_expected_end_at)>this.nowMs())&&!this.leaseExpired(c))
      .map(c=>c.request_id);
  }
  ordinaryUnstartedClaimRoom(subject,worker,excludeId=null) {
    if(this.holdsUnworkedClaim(subject,worker,excludeId))return 0;
    const max=this.maxUnstartedClaims(worker);
    if(max===0)return null; // disabled, not exhausted
    const held=this.db.prepare(`SELECT c.* FROM assignments a CROSS JOIN claims c USING(request_id)
      WHERE c.subject=? AND c.worker=? AND (? IS NULL OR c.request_id<>?) AND c.state='active'
      AND a.status='claimed' AND a.cancelled_at IS NULL AND c.last_successful_work_at IS NULL`)
      .all(subject,worker,excludeId,excludeId);
    // The same evidence as the start window: a worker that reports real progress, asks or saves a checkpoint has started.
    const used=held.filter(c=>!this.isProtocolJob(c.request_id)&&!this.claimWorkEvidence(c)&&!this.leaseExpired(c)).length;
    return Math.max(0,max-used);
  }
  // Both rules accept the same proof of a start, so one sentence is true for both.
  unstartedClaimAdvice(subject,worker,excludeId=null) {
    return this.holdsUnworkedClaim(subject,worker,excludeId)
      ?'you hold a job with no work on it yet; post progress on it, finish it or release it before claiming another'
      :'you hold as many jobs with no work on them yet as you may; post progress on one, finish it or release it before claiming another';
  }
  assertUnstartedClaimRoom(subject,worker,id) {
    if(this.maxUnstartedClaims(worker)===0&&this.startWindowMs(worker)===null)return;
    if(!this.db.isTransaction)throw new Error('unstarted claim check requires a caller-owned transaction');
    if(this.ordinaryUnstartedClaimRoom(subject,worker,id)===0) {
      const error=Object.assign(new Error(`unstarted_claim_limit: ${this.unstartedClaimAdvice(subject,worker,id)}`),{code:'unstarted_claim_limit'});
      try { error.observedOwnerLimit=this.holdsUnworkedClaim(subject,worker,id)?'worker_start_window_ms':
          Object.hasOwn(this.limits.workerMaxUnstartedClaims??{},worker)?'worker_max_unstarted_claims':'max_unstarted_claims'; } catch {}
      throw error;
    }
  }
  refreshClaimActivity(id,claimId) {
    const at=this.stamp(), claim=this.db.prepare('SELECT * FROM claims WHERE request_id=? AND claim_id=?').get(id,claimId);
    if(this.db.prepare('SELECT 1 FROM pending_handoff_starts WHERE request_id=? AND claim_id=?').get(id,claimId)) {
      this.observeClaimActivity(id,claimId);
      return null;
    }
    const leaseMs=Math.min(claim?.lease_ms??this.limits.leaseMs,this.workerClaimLeaseCap(claim?.worker));
    // A restart with an unconfirmed time can have moved the run's end past claimed_at plus its limit; it stays where it was put.
    const deadline=Math.min(Date.parse(at)+leaseMs,claim.run_timeout_ms==null?Infinity:
      Math.max(Date.parse(claim.claimed_at)+claim.run_timeout_ms,this.leaseDeadlineClockMs(claim)||0));
    if(this.isProtocolJob(id)) {
      this.db.prepare('UPDATE claims SET last_claim_activity_at=? WHERE request_id=? AND claim_id=?').run(at,id,claimId);
      return null;
    }
    const expiresAt=iso(deadline), monotonic=this.monotonicDeadlineFor(deadline);
    const previousMono=this.leaseMonotonicDeadline(claim);
    // A hard cap can make an otherwise successful call write the same lease
    // deadline. That is no renewal of the hold and buys no more restart credit.
    const extended=previousMono===null?deadline>Date.parse(this.normalLeaseExpiresAt(claim)):
      Number.isFinite(monotonic)&&monotonic>previousMono;
    this.db.prepare('UPDATE claims SET last_claim_activity_at=?,lease_ms=?,lease_deadline_at=?,lease_boot_id=?,lease_deadline_monotonic_ms=?,lease_renewed_at=? WHERE request_id=? AND claim_id=?')
      .run(at,leaseMs,expiresAt,this.leaseBootId,monotonic,extended?at:claim.lease_renewed_at??null,id,claimId);
    return this.leaseExpiresAt({...claim,lease_deadline_at:expiresAt});
  }
  handoffWorkingLeaseMs(worker) {
    const cap=this.workerClaimLeaseCap(worker);
    return Math.min(this.limits.leaseMs,Number.isFinite(cap)?cap:HANDOFF_WORK_LEASE_MS);
  }
  handoffAwaitingStart(claim) {
    return !!this.db.prepare('SELECT 1 FROM pending_handoff_starts WHERE request_id=? AND claim_id=? AND epoch=?')
      .get(claim.request_id,claim.claim_id,claim.epoch);
  }
  startHandoff(claim) {
    if(this.leaseExpired(claim))return false;
    const started=this.db.prepare('DELETE FROM pending_handoff_starts WHERE request_id=? AND claim_id=? AND epoch=?')
      .run(claim.request_id,claim.claim_id,claim.epoch).changes>0;
    if(started) {
      this.refreshClaimActivity(claim.request_id,claim.claim_id);
      this.lifecycle(claim.request_id,'working','system','handoff_started',claim);
      this.recordOfferStart(claim);
    }
    return started;
  }
  recordOfferStart(claim,at=this.stamp()) {
    const id=claim.request_id;
    const first=this.db.prepare(`INSERT INTO offer_start_evidence VALUES(?,?,?)
      ON CONFLICT(request_id) DO UPDATE SET epoch=excluded.epoch,at=excluded.at
      WHERE excluded.epoch>offer_start_evidence.epoch`).run(id,claim.epoch,at);
    if(first.changes){
      this.lifecycle(id,'work_started','system',null,claim);
      continuingEvent(this.db,id,'started',at,claim);
    }
  }
  // Only an admitted operation for the exact live holder can start a pending handoff.
  startHeldHandoff(id,claimId,subject,worker,connectionId=null) { return this.inTransaction(()=>{
    const claim=this.liveHeldClaim(id,claimId,subject,worker);
    if(!claim||!this.handoffAwaitingStart(claim))return false;
    this.assertMutationConnection(id,claim,connectionId);
    if(!this.db.prepare("SELECT 1 FROM assignments WHERE request_id=? AND status='claimed' AND cancelled_at IS NULL").get(id))return false;
    return this.startHandoff(claim);
  }); }
  // The active, unexpired claim this worker holds under claimId, or null. A missing or expired claim is left to the caller's own error.
  liveHeldClaim(id,claimId,subject,worker) {
    if(!this.mayAct(worker,id))return null;
    const c=this.db.prepare("SELECT * FROM claims WHERE request_id=? AND claim_id=? AND state='active'").get(id,claimId);
    return !c||c.subject!==subject||c.worker!==worker||this.leaseExpired(c)?null:c;
  }
  // Queue visibility and a matching content hash are not grants to selected
  // requester text. Authorize on the exact live work, recipient and pairing.
  requesterTextForWorker(row,{worker,subject,connection,claim_id}) {
    const withheld=withholdRequesterText(row);
    if(withheld===row)return row;
    if(row.status==='claimed'&&!row.cancellation_requested&&row.target_worker===worker&&claim_id) {
      const active=this.liveHeldClaim(row.request_id,claim_id,subject,worker);
      if(active&&!this.workerRunCapEnded(active)&&openPark(this.db,row.request_id)?.claim_id!==claim_id) {
        try { this.assertRetryConnection(row.request_id,active,worker,connection); return row; }
        catch { /* Content stays withheld, even if the pairing changed under the same worker. */ }
      }
    }
    return withheld;
  }
  // Read-only connection check for a workspace tool, run synchronously right before the tool body (after its last await).
  // It writes nothing, so a refusal leaves the worktree, the workspace rows and the activity counters as they were.
  assertWorkerConnection(id,claimId,subject,worker='dot',connectionId=null) {
    if(!this.mayAct(worker,id))throw new Error('invalid claim');
    this.assertWorkerEnrollment(worker);
    const c=this.liveHeldClaim(id,claimId,subject,worker);
    if(c)this.assertMutationConnection(id,c,connectionId);
  }
  workerStatusRow(id) {
    this.assertProtocolAvailable(id);
    const row=this.db.prepare(`SELECT request_id,status,target_worker,execution,review,created_at,valid_until,cancelled_at,
      CASE WHEN status='queued' THEN payload ELSE NULL END payload,
      EXISTS (SELECT 1 FROM reports r WHERE r.request_id=a.request_id) report_exists
      FROM assignments a WHERE request_id=?`).get(id);
    if(!row)throw new Error('assignment not found');
    const {payload,report_exists,review,...status}=row;
    const claim=row.status==='claimed'?this.db.prepare("SELECT claim_id,epoch FROM claims WHERE request_id=? AND state='active'").get(id):null;
    return {...status,review:!!review,report_exists:!!report_exists,cancellation_requested:!!row.cancelled_at,
      authority_revoked:!!row.cancelled_at||this.isProtocolJob(id)&&row.status==='finished',
      ...(payload===null?{}:{assignment:JSON.parse(payload)}),claim};
  }
  // Bound private get to the exact live grant and its intended worker.
  // Legacy first-epoch request-only get may identify that same grant through
  // its verified principal; after rotation a request id alone is ambiguous.
  workerGetPrivateGrant(row,{claimId,subject,worker,connectionId=null}) {
    if(row.status!=='claimed'||row.cancellation_requested||row.cancelled_at||row.authority_revoked||row.target_worker!==worker)return null;
    const id=row.request_id, requested=claimId??(row.claim?.epoch===1?row.claim.claim_id:null);
    if(!requested)return null;
    try {
      const grant=this.liveHeldClaim(id,requested,subject,worker);
      if(!grant||this.workerRunCapEnded(grant)||claimGeneration(grant)!==commitGeneration(subject,connectionId)||
        openPark(this.db,id)?.claim_id===requested)return null;
      this.assertWorkerEnrollment(worker);
      this.assertRetryConnection(id,grant,worker,connectionId);
      return grant;
    } catch {return null;}
  }
  // The get cursor uses the same exact authority inside its write transaction.
  markNotesSeenByHolder(id,subject,worker='dot',connectionId=null,claimId=null) { return this.inTransaction(()=>{
    // The status row carries the live claim, so a legacy request-only first-epoch get resolves to the same exact grant.
    let row; try { row=this.workerStatusRow(id); } catch { return false; }
    // Direct store callers that name no claim keep the historical rule: the subject's active claim. The HTTP get always names its grant.
    const named=claimId??this.db.prepare("SELECT claim_id FROM claims WHERE request_id=? AND subject=? AND worker=? AND state='active'").get(id,subject,worker)?.claim_id;
    const claim=this.workerGetPrivateGrant(row,{claimId:named,subject,worker,connectionId});
    if(!claim)return false;
    this.markNotesSeen(id,subject,worker);
    // The initial holder's get proves activity on this claim. After reclaim, a request ID alone cannot
    // distinguish a delayed get from the previous epoch. Those reads need the current claim ID.
    if(claim.epoch===1&&!this.leaseExpired(claim)) this.observeClaimActivity(id,claim.claim_id);
    return true;
  }); }
  // Unfenced: for callers that already proved the holder inside their own claim transaction (exact retry, resume). `get` uses markNotesSeenByHolder.
  markNotesSeen(id,subject,worker='dot') { if(!this.mayAct(worker,id)) return; const held=this.db.prepare("SELECT claim_id,epoch FROM claims WHERE request_id=? AND subject=? AND worker=? AND state='active'").get(id,subject,worker); if(held) this.recordNoteDeliveries(id,held.claim_id,held.epoch); this.db.prepare("UPDATE claims SET last_seen_note_seq=COALESCE((SELECT max(sequence) FROM owner_notes n WHERE n.request_id=claims.request_id),0) WHERE request_id=? AND subject=? AND worker=? AND state='active'").run(id,subject,worker); }
  // A note is delivered when a worker response that carries it is built for the live claim: claim, resume, reclaim or get.
  // The first such response writes the receipt row; later ones change nothing (INSERT OR IGNORE on the note id).
  recordNoteDeliveries(id,claimId,epoch) {
    this.db.prepare('INSERT OR IGNORE INTO note_deliveries(note_id,request_id,delivered_at,claim_id,epoch) SELECT id,request_id,?,?,? FROM owner_notes WHERE request_id=?').run(this.stamp(),claimId,epoch,id);
    this.db.prepare('INSERT OR IGNORE INTO note_ack_carriers(note_id,claim_id,epoch) SELECT id,?,? FROM owner_notes WHERE request_id=?').run(claimId,epoch,id);
  }
  // One UPDATE per tool call that names an assignment; it matches only that worker's active claim, so a denied or foreign call counts nowhere.
  recordToolActivity(id,subject,worker,tool,{workspace=false,startedWork=false,error=null,connectionId=null,claimId=null}={}) { return this.inTransaction(()=>{
    if(!this.mayAct(worker,id))return;
    const claim=this.db.prepare("SELECT * FROM claims WHERE request_id=? AND subject=? AND worker=? AND state='active'").get(id,subject,worker);
    if(!claim)return;
    this.assertMutationConnection(id,claim,connectionId);
    // A call refused because the claim already went silent must not bring it back.
    if(this.silenceExpired(claim)&&!this.deadlineExpired(claim))return;
    const at=this.stamp();
    this.db.prepare("UPDATE claims SET tool_calls=tool_calls+1,last_tool=?,last_tool_at=?,last_tool_error=?,first_workspace_tool_at=CASE WHEN ? THEN COALESCE(first_workspace_tool_at,?) ELSE first_workspace_tool_at END WHERE request_id=? AND subject=? AND worker=? AND state='active'").run(tool,at,error===null?null:String(error).slice(0,200),workspace?1:0,at,id,subject,worker);
    if(startedWork&&workspace&&error===null&&claimId===claim.claim_id&&!this.leaseExpired(claim)&&
       this.deadlineClaimActive({claim_id:claimId,request_id:id})) {
      this.deadlines.started(claimId,at,'workspace_work');
      this.updatePickupClock(worker,at);
    }
    if(workspace&&error===null&&claimId===claim.claim_id&&!this.leaseExpired(claim)&&
       ['read_file','apply_patch','run_check','workspace_result'].includes(tool)) {
      this.startHandoff(claim);
      if(tool!=='workspace_result')this.recordOfferStart(claim,at);
    }

  }); }
  // A check ended without a test: no place in the queue, or a restart while it waited. That is no work, but the worker was not
  // silent either: its lease and its silence limit start anew. Call it while the row is still open, or the claim counts as ended.
  endCheckWait(requestId,claimId,checkRunId) {
    if(!this.deadlineClaimActive({request_id:requestId,claim_id:claimId})) return;
    this.refreshClaimActivity(requestId,claimId);
    this.db.prepare("UPDATE check_jobs SET stop_evidence=json_set(stop_evidence,'$.waited_until_ms',?) WHERE id=? AND json_valid(stop_evidence)").run(this.nowMs(),checkRunId);
  }
  restartCheckClock(checkRunId) {
    this.db.prepare("UPDATE check_jobs SET stop_evidence=json_set(stop_evidence,'$.supervised_started_ms',?) WHERE id=? AND status='running' AND json_valid(stop_evidence)").run(this.nowMs(),checkRunId);
  }
  recordCheckLaunchForDeadline(requestId,claimId,worker,checkRunId=null) { return this.inTransaction(()=>{
    if(!this.deadlineClaimActive({request_id:requestId,claim_id:claimId}))return;
    const at=this.stamp();
    if(checkRunId){const r=this.db.prepare('SELECT stop_evidence FROM check_jobs WHERE id=? AND request_id=? AND claim_id=? AND status=?').get(checkRunId,requestId,claimId,'running');if(r){let e;try{e=JSON.parse(r.stop_evidence??'{}')}catch{e={}}e.admitted_at=at;e.supervised_started_ms=this.nowMs();if(e.host)e.host={...e.host,reason:'admitted'};this.db.prepare('UPDATE check_jobs SET stop_evidence=? WHERE id=?').run(JSON.stringify(e),checkRunId);}}
    this.deadlines.started(claimId,at,'registered_check_launch');
    this.updatePickupClock(worker,at);
  }); }
  static toolActivity(c) { return {acquisition_id:c.acquisition_id??null,tool_calls:c.tool_calls??0,last_tool:c.last_tool??null,last_tool_at:c.last_tool_at??null,last_tool_error:c.last_tool_error??null,first_workspace_tool_at:c.first_workspace_tool_at??null}; }
  // For example: "lease_expired: <calls>, last <tool> at <time>, no workspace tool". kind is "silent" for a silence expiry.
  static expirySummary(c,kind='lease_expired') {
    const a=Store.toolActivity(c), t=x=>x.slice(11,19)+'Z';
    return `${kind}: ${a.tool_calls} call${a.tool_calls===1?'':'s'}${a.last_tool?`, last ${a.last_tool} at ${t(a.last_tool_at)}`:''}${a.first_workspace_tool_at?`, first workspace tool at ${t(a.first_workspace_tool_at)}`:', no workspace tool'}${a.last_tool_error?`, last error: ${a.last_tool_error.slice(0,80)}`:''}`;
  }
  // Do not automatically offer an unstarted handoff again; an ordinary claim from the queue clears this evidence.
  /** The entry route the bridge stamped at admission and the job's target worker, for the successor gate. Read-only. */
  jobRoute(id) { return this.db.prepare('SELECT requester_route, target_worker FROM assignments WHERE request_id=?').get(id); }
  handoffLapsed(id,worker) {
    return !!this.db.prepare(`SELECT 1 FROM claims c
      WHERE c.request_id=? AND c.worker=? AND c.state='abandoned' AND c.abandon_reason='handoff_start_expired'
      AND EXISTS(SELECT 1 FROM lifecycle_events e WHERE e.request_id=c.request_id AND e.worker=c.worker
        AND e.claim_id=c.claim_id AND e.epoch=c.epoch AND e.actor='system'
        AND e.type='abandoned' AND e.reason='handoff_start_expired')`).get(id,worker);
  }
  failureFields(id) {
    const a=this.db.prepare(`SELECT a.status,a.cancelled_reason,r.outcome,r.summary,r.result,r.failure_type,
      EXISTS(SELECT 1 FROM lifecycle_events e WHERE e.request_id=a.request_id AND e.type='check_failed' AND ${testFailureEventSql('e')}) check_failed,
      CASE WHEN a.status='cancelled' THEN (SELECT e.actor FROM lifecycle_events e WHERE e.request_id=a.request_id AND e.type='cancelled' ORDER BY e.id DESC LIMIT 1) END cancel_actor,
      (a.status='cancelled' AND EXISTS(SELECT 1 FROM lifecycle_events e WHERE e.request_id=a.request_id AND e.type='abandoned' AND e.actor='system' AND (e.reason LIKE 'lease_expired%' OR e.reason LIKE 'silent:%' OR e.reason='handoff_start_expired'))) lease_expired,
      (a.status='finished' AND r.outcome='failed' AND (r.summary LIKE 'lease_expired_repeatedly:%' OR r.summary LIKE 'worker_session_lost:%') AND EXISTS(SELECT 1 FROM lifecycle_events e WHERE e.request_id=a.request_id AND e.type='abandoned' AND e.actor='system' AND (e.reason LIKE 'lease_expired:%' OR e.reason LIKE 'silent:%'))) lease_expired_repeatedly
      FROM assignments a LEFT JOIN reports r USING(request_id) WHERE a.request_id=?`).get(id);
    if(!a) {const policy=this.pullQueue.inbox(id);return policy?{failure_type:policy.failure_type,failure_type_source:policy.failure_type_source}:{failure_type:'unknown',failure_type_source:'unknown'};}
    if(a.status==='finished'&&a.outcome===PROVIDER_REFUSAL)
      return {failure_type:'provider_refusal',failure_type_source:'worker_reported_outcome',check_failed_observed:!!a.check_failed};
    const failedReport=a.outcome!==null&&a.outcome!=='completed';
    const checkFailedObserved=!!a.check_failed;
    if(a.status!=='cancelled'&&!failedReport) return {failure_type:null,failure_type_source:null,check_failed_observed:checkFailedObserved};
    const observed=observeTransition({status:a.status,reason:a.cancelled_reason,cancelActor:a.cancel_actor,leaseExpired:!!a.lease_expired||!!a.lease_expired_repeatedly});
    const inferred=a.outcome===null?null:inferWorkerReport(a);
    const result=observed??inferred;
    return result?{failure_type:result.type,failure_type_source:result.source,check_failed_observed:checkFailedObserved}:{failure_type:'unknown',failure_type_source:'unknown',check_failed_observed:checkFailedObserved};
  }
  claimLeaseMs(claim) { return claim.lease_ms??this.limits.leaseMs; }
  // Invert the logical wall clock's origin without taking another clock sample.
  // A caller supplying only a wall clock has no shared origin; retain its existing fallback.
  monotonicDeadlineFor(wallDeadlineMs) {
    if(!this.leaseBootId) return null;
    return this.monotonicForWallDeadline
      ? this.monotonicForWallDeadline(wallDeadlineMs)
      : this.monotonicNow()+(wallDeadlineMs-this.nowMs());
  }
  leaseMonotonicDeadline(claim) {
    const deadline=Number(claim.lease_deadline_monotonic_ms);
    return this.leaseBootId&&claim.lease_boot_id===this.leaseBootId&&Number.isFinite(deadline)?deadline:null;
  }
  leaseDeadlineClockMs(claim) {
    const deadline=this.leaseMonotonicDeadline(claim);
    const ordinary=deadline===null?Date.parse(this.normalLeaseExpiresAt(claim)):Math.floor(this.nowMs()+deadline-this.monotonicNow());
    return Math.min(ordinary,this.workerRunCapClockMs(claim));
  }
  normalLeaseExpiresAt(claim) { return claim.lease_deadline_at??new Date(Date.parse(claim.last_claim_activity_at??claim.claimed_at)+this.claimLeaseMs(claim)).toISOString(); }
  // What a second run of the same worker is told. It states times, not that the other run is active: a chat that was closed
  // looks the same as one at work until its lease ends, and abandon does not end the lease sooner (assertRegrantReady).
  heldByAnotherRun(claim) {
    const id=claim.request_id, ends=this.leaseExpiresAt(claim);
    return `Request ${id}: another run of this worker holds it. That run last called at ${claim.last_claim_activity_at??claim.claimed_at}. Its lease ends at ${ends}, or later if that run extends it. Pick other work, or retry after the lease ends: the job is free then if Dalan can prove that the run stopped. If that run is gone, the owner can run \`dalan abandon ${id}\` so that it cannot extend the lease, or \`dalan cancel ${id}\` and send the job again to have it done now. This affects only ${id}.`;
  }
  leaseExpiresAt(claim) {
    const lease=this.normalLeaseExpiresAt(claim);
    return claim.run_cap_deadline_at&&claim.run_cap_deadline_at<lease?claim.run_cap_deadline_at:lease;
  }
  // True while a claim idle since before this process started is inside its post-start window: its own lease, or the shorter
  // limits.json worker_post_start_hold_ms for its worker.
  priorBootUnstarted(claim) {
    // A drained restart does not turn a never-started, fence-releasable
    // claim into a working claim. The ordinary configured start window
    // must have elapsed; never infer a stop for external-effect runs.
    return claim.last_successful_work_at===null&&
      Date.parse(claim.last_claim_activity_at??claim.claimed_at)<this.startedMs&&
      this.claimUnworked(claim)&&this.fenceReleases(claim);
  }
  heldAfterStart(claim,handoffPending=false) {
    if(this.workerRunCapEnded(claim)||(!handoffPending&&this.priorBootUnstarted(claim)))return false;
    const activity=Date.parse(claim.activity??claim.last_claim_activity_at??claim.claimed_at);
    const holds=this.limits.workerPostStartHoldMs??{};
    // A pending handoff gets only its original start window after restart, not a working lease.
    const lease=handoffPending?Date.parse(claim.lease_deadline_at)-Date.parse(claim.claimed_at):this.claimLeaseMs(claim);
    const hold=Math.min(lease,Object.hasOwn(holds,claim.worker)?holds[claim.worker]:Infinity);
    return activity<this.startedMs&&this.nowMs()<this.startedMs+hold;
  }
  // A supervised check or verified lent command can carry its own renewable claim while it works.
  // A malformed deadline, explicit run deadline, pending start, or protocol grant never inherits that exception.
  leaseExpired(claim) {
    if(this.workerRunCapEnded(claim))return true;
    if(!this.deadlineExpired(claim))return this.silenceExpired(claim)||this.unworkedExpired(claim);
    if(claim.run_timeout_ms!=null||!Number.isFinite(Date.parse(claim.lease_deadline_at)))return true;
    return !(this.hasSupervisedCheck(claim)||this.hasWorkingLentClaim(claim));
  }
  hasSupervisedCheck(claim) {
    if(!claim.claim_id||claim.state!=='active'||this.handoffAwaitingStart(claim)||this.isProtocolJob(claim.request_id))return false;
    if(this.stopUnprovedHold(claim.request_id,claim.claim_id)?.reason?.startsWith(`${OWNER_ABANDON_HOLD}:`))return false;
    // An old-epoch or recovered/interrupted row is not a running check.
    // Workspace marks potentially orphaned checks interrupted at bridge restart.
    const rows=this.db.prepare(`SELECT j.started_at,j.stop_evidence FROM check_jobs j JOIN assignments a USING(request_id)
      WHERE j.request_id=? AND j.claim_id=? AND j.status='running' AND a.status='claimed' AND a.cancelled_at IS NULL`)
      .all(claim.request_id,claim.claim_id);
    return rows.some(r=>{let e;try{e=JSON.parse(r.stop_evidence??'null')}catch{return false}
      const timeout=Number.isFinite(e?.timeout_ms)&&e.timeout_ms>0?e.timeout_ms:1800000;
      // Legacy rows have no Store-domain start. New rows keep this distinct
      // from started_at, which workspace cleanup compares with filesystem mtime.
      const started=e&&Object.hasOwn(e,'supervised_started_ms')?e.supervised_started_ms:Date.parse(r.started_at);
      if(!Number.isSafeInteger(started)) return false;
      // One rule: a check holds its job until its row closes, whatever it is doing. Its own test runs: its time limit, and a minute
      // to stop it and save the result. Before that (a place in the queue, setup, install, build): as long as the queue may take.
      const holdMs=Number.isFinite(Date.parse(e?.admitted_at))?timeout+60_000:e?.queue_wait_ms;
      return Number.isSafeInteger(holdMs)&&this.nowMs()<=started+holdMs;});
  }
  hasWorkingLentClaim(claim) {
    if(!this.lentRunHoldingClaim?.(claim)||this.handoffAwaitingStart(claim)||this.isProtocolJob(claim.request_id))return false;
    // W1-46: the owner abandoned this epoch, so its grant has ended even while its lent command still runs (the host observer proves its stop).
    if(this.stopUnprovedHold(claim.request_id,claim.claim_id)?.reason?.startsWith(`${OWNER_ABANDON_HOLD}:`))return false;
    // Losing effect authority is not evidence that a supervised run stopped.
    try { this.assertGrantConnectionLiveness(claim.request_id,claim,claim.connection_id); }
    catch { return false; }
    return true;
  }
  deadlineExpired(claim) {
    // Missing or malformed persisted deadlines carry no authority, even with a same-boot clock.
    const persistedDeadline=Date.parse(claim.lease_deadline_at);
    if(!Number.isFinite(persistedDeadline)) return true;
    const deadline=this.leaseMonotonicDeadline(claim);
    return deadline===null?this.nowMs()>=persistedDeadline:this.monotonicNow()>=deadline;
  }
  // The sort stamp for queued work: null (created_at) unless limits.json fair_requeue is set.
  orderStamp(table) { return this.limits?.fairRequeue?queueStampSql(table):null; }
  // Lease and silence expiries of one job, including the takeover path. Handoff-start expiry is not a lost session.
  // A run_timeout_ms hard deadline is the worker's own stated time limit, not a lost session: its reason ends with RUN_DEADLINE_MARK.
  // v3 T10: a client DELETE observed on the claim's transport session. Absent while the session is open or unknown.
  transportSessionEnd(sessionId) {
    const ended=sessionId?this.db.prepare('SELECT ended_at FROM transport_sessions WHERE session_id=?').get(sessionId)?.ended_at:null;
    return ended?{transport_session_ended_at:ended}:{};
  }
  // A run that asked a question ended its own lease (v3 W2.3), so its sweep is not an expiry of the job.
  claimExpiries(id) {
    return this.db.prepare("SELECT count(*) n FROM lifecycle_events WHERE request_id=? AND type='abandoned' AND actor='system' AND (reason LIKE 'lease_expired:%' OR reason LIKE 'silent:%') AND reason NOT LIKE ? AND NOT EXISTS(SELECT 1 FROM question_parks qp WHERE qp.request_id=lifecycle_events.request_id AND qp.claim_id=lifecycle_events.claim_id)").get(id,`%${RUN_DEADLINE_MARK}`).n;
  }
  hardDeadlineReached(claim) {
    return claim.run_timeout_ms!=null&&Date.parse(claim.lease_deadline_at)>=Date.parse(claim.claimed_at)+claim.run_timeout_ms;
  }
  // Pure attribution from the same owner configuration and exact expired claim;
  // caller deadlines, handoff protocol windows and unconfigured silence are not
  // owner-limit observations. The actual takeback/finish refusal is unchanged.
  expiredOwnerLimit(claim) {
    if(this.workerRunCapEnded(claim))return Object.hasOwn(this.limits.workerRunCapMs??{},claim.worker)?'worker_run_cap_ms':null;
    if(this.handoffAwaitingStart(claim))return null;
    if(!this.deadlineExpired(claim)) {
      if(this.unworkedExpired(claim)&&this.startWindowMs(claim.worker)!==null)return 'worker_start_window_ms';
      if(this.silence(claim)) {
        if(Object.hasOwn(this.limits.workerClaimSilenceMs??{},claim.worker))return 'worker_claim_silence_ms';
        if(this.limits.claimSilenceMs&&!this.limits.claimSilenceDefault)return 'claim_silence_ms';
      }
      return null;
    }
    if(this.hardDeadlineReached(claim))return null;
    if(Object.hasOwn(this.limits.workerClaimLeaseMs??{},claim.worker)&&claim.lease_ms===this.workerClaimLeaseCap(claim.worker))return 'worker_claim_lease_ms';
    return claim.lease_ms===this.limits.leaseMs?'claim_lease_ms':null;
  }
  ownerLimitForJob(claim,setting,kind,{committed=false}={}) {
    if(!this.observeOwnerLimit||!setting)return;
    try {
      const event={worker:claim.worker,kind,setting,requestId:claim.request_id};
      // The assignment's already-authenticated owner digest is not exposed by the status projection.
      const owner=this.db.prepare('SELECT owner_hash FROM assignments WHERE request_id=?').get(claim.request_id);
      event.sender=owner?.owner_hash??'unattributed';
      const write=()=>{try{this.observeOwnerLimit(event);}catch{}};
      if(committed)this.afterCommit(write); else write();
    } catch { /* never affect an existing refusal or transaction */ }
  }
  ownerLimitForExpiredClaim(claim,kind,options) {
    if(this.observeOwnerLimit)try {this.ownerLimitForJob(claim,this.expiredOwnerLimit(claim),kind,options);} catch {}
  }
  // The reason text of a lease or silence expiry (handoff-start expiry is separate).
  expiryReason(old,silent) {
    if(silent&&this.unworkedExpired(old)) return Store.expirySummary(old,'unworked');
    return Store.expirySummary(old,silent?'silent':'lease_expired')+(!silent&&this.hardDeadlineReached(old)?RUN_DEADLINE_MARK:'');
  }
  // limits.json max_claim_expiries_per_job: the expiry just recorded is the job's last. Protocol jobs and work orders have their own
  // retention and are not ended here; a job that already has a report is never touched.
  repeatedExpiry(id) {
    const max=this.limits?.maxClaimExpiriesPerJob;
    if(!max||this.isProtocolJob(id)||this.pullQueue.row(id)||this.db.prepare('SELECT 1 FROM reports WHERE request_id=?').get(id)) return null;
    const count=this.claimExpiries(id);
    return count>=max?{count,max}:null;
  }
  maxFencedClaimDrops() { return this.limits.maxFencedClaimDropsPerJob??DEFAULT_MAX_FENCED_CLAIM_DROPS; }
  // Only ordinary assignments use this terminal-report route. Protocol and
  // pull-queue jobs remain governed by their own terminal-state contracts.
  // An answered park must stay eligible for the successor that consumes its answer.
  queuedFencedCapSql() { return `NOT ${OPEN_PARK_SQL('assignments')}
      AND NOT EXISTS(SELECT 1 FROM protocol_jobs pj WHERE pj.request_id=assignments.request_id)
      AND NOT EXISTS(SELECT 1 FROM policy_work_orders wo WHERE wo.child_request_id=assignments.request_id)
      AND EXISTS(SELECT 1 FROM claims c WHERE c.request_id=assignments.request_id AND c.state='abandoned')
      AND (SELECT count(*) FROM stop_unproved_holds h WHERE h.request_id=assignments.request_id
        AND h.resolution='epoch_fenced_no_outside_effect')>=?`; }
  sweepQueuedFencedCap(limit) {
    const rows=this.db.prepare(`SELECT c.* FROM assignments JOIN claims c USING(request_id)
      WHERE assignments.status='queued' AND (${this.queuedFencedCapSql()})
      ORDER BY assignments.created_at,assignments.request_id LIMIT ?`).all(this.maxFencedClaimDrops(),limit);
    if(!rows.length) return;
    this.transaction(()=>{
      for(const old of rows) {
        const current=this.db.prepare("SELECT c.* FROM claims c JOIN assignments a USING(request_id) WHERE c.request_id=? AND c.claim_id=? AND c.state='abandoned' AND a.status='queued'").get(old.request_id,old.claim_id);
        if(current)this.fencedClaimDropLimit(current.request_id,current);
      }
    });
  }
  fencedClaimDropLimit(id,old) {
    if(this.isProtocolJob(id)||this.pullQueue.row(id)||this.db.prepare('SELECT 1 FROM reports WHERE request_id=?').get(id)) return null;
    const park=openPark(this.db,id);
    // The owner question survives release of its asking epoch. The answer may
    // still be waiting for a successor; drops of that successor count normally.
    if(park?.state==='parked'||(park?.state==='input_ready'&&old.epoch<=park.epoch)) return null;
    const max=this.maxFencedClaimDrops();
    const rows=this.db.prepare(`SELECT epoch,reason,residual FROM stop_unproved_holds WHERE request_id=?
      AND resolution='epoch_fenced_no_outside_effect' ORDER BY epoch,claim_id`).all(id);
    if(rows.length<max)return null;
    const summary=`fenced_claim_drop_limit: Dalan closed this job after ${rows.length} fenced claim drops (configured limit ${max})`;
    const details=rows.map(r=>`- Epoch ${r.epoch}: ${Store.clipBytes(redactOutput(String(r.reason)),400).replace(/\s+/g,' ')}${r.residual?' (the earlier worker may still have acted outside Dalan; stop and external effects were not proved)':''}`);
    const at=this.stamp();
    this.db.prepare("UPDATE claims SET state='abandoned',abandoned_at=?,abandon_reason='fenced_claim_drop_limit' WHERE request_id=? AND state='active'").run(at,id);
    this.db.prepare('DELETE FROM pending_handoff_starts WHERE request_id=? AND claim_id=? AND epoch=?').run(id,old.claim_id,old.epoch);
    const receipt_id=this.systemTerminalReportInTransaction(id,old,'failed',summary,[summary,'','Recorded reasons:',...details].join('\n'),'fenced_claim_drop_limit');
    this.ownerLimitForJob(old,'max_fenced_claim_drops_per_job','job_ended',{committed:true});
    return {request_id:id,count:rows.length,max,receipt_id};
  }
  fencedClaimDropError(id,info) {
    return Object.assign(new Error(JSON.stringify({error:'fenced_claim_drop_limit',message:`Dalan stopped offering ${id} after ${info.count} fenced claim drops. Read its terminal report for each reason.`,...info})),{code:'fenced_claim_drop_limit'});
  }
  // Ends the job as a failed report from the bridge, through the same tables and delivery as a worker's finish: a report row, a
  // completed lifecycle event, the result notification and the delegated result. What the worker left behind stays in the report:
  // its last progress notes and the artifacts it uploaded or sealed.
  // The bridge infers nothing about the worker's session here: it counts lease and silence expiries, so the report says that.
  // Reports written before this name start with `worker_session_lost:`; readers match both prefixes.
  failRepeatedExpiry(id,old,{count}) {
    const summary=`lease_expired_repeatedly: this job's claim lease expired ${count} time${count===1?'':'s'} without a finish; split it into smaller jobs or resubmit`;
    const earlier=sameJobAttempts.earlierWorkers(this.db,id), work=this.attemptWork(id);
    const notes=this.db.prepare('SELECT note,worker FROM progress WHERE request_id=? ORDER BY id DESC').all(id).filter(r=>!earlier.has(r.worker)).slice(0,5).reverse()
      .map(r=>`- ${Store.clipBytes(redactOutput(String(r.note)),400).replace(/\s+/g,' ')}`);
    const artifacts=work.rows(this.db.prepare('SELECT id,claim_id,kind,size,sealed FROM artifacts WHERE request_id=? ORDER BY created_at').all(id)).slice(0,8)
      .map(r=>`- ${r.id} (${r.kind}, ${r.size} bytes${r.sealed?', sealed':''})`);
    const result=[summary+'.',
      notes.length?`Last progress notes from the worker:\n${notes.join('\n')}`:'The worker sent no progress notes.',
      artifacts.length?`Artifacts the worker uploaded before its last lease expired (still stored):\n${artifacts.join('\n')}`:'The worker uploaded no artifacts.'].join('\n\n');
    const receipt=this.systemTerminalReportInTransaction(id,old,'failed',summary,result);
    this.ownerLimitForJob(old,'max_claim_expiries_per_job','job_ended',{committed:true});
    return receipt;
  }
  // Ends the job as a report from the bridge, through the same tables and delivery as a worker's finish: a report row, a
  // completed lifecycle event, the result notification and the delegated result.
  systemTerminalReportInTransaction(id,old,outcome,summary,result,reason='lease_expired_repeatedly') {
    if(!this.db.isTransaction) throw new Error('a bridge report requires a transaction');
    if(['question_unanswered','question_declined','input_ready_deadline'].includes(reason)) {
      const saved=continuationRow(this.db,id,old.claim_id), claim=this.db.prepare('SELECT * FROM claims WHERE request_id=? AND claim_id=? AND epoch=?').get(id,old.claim_id,old.epoch);
      if(saved?.state==='pending'&&claim&&!this.stopUnprovedHold(id,claim.claim_id)&&this.mayAct(claim.worker,id)) {
        const filed=this.fileSavedFinish(id,claim,saved);
        if(filed){this.afterCommit(()=>this.onSystemTerminal?.(id,filed.receipt_id,reason));return filed.receipt_id;}
      }
      if(saved?.state==='pending') {
        const body=JSON.parse(saved.report_json);
        // Context only: this is still the bridge's report, not a worker finish.
        result += '\n\nFirst saved worker reason (quoted worker output): '+JSON.stringify(redactOutput({summary:body.summary,result:body.result}));
      }
    }
    dropFinishContinuations(this.db,id);
    const worker=old.worker??this.db.prepare('SELECT worker FROM claims WHERE request_id=?').get(id)?.worker??'unknown';
    const a=this.db.prepare("SELECT json_extract(payload,'$.execution_scope') execution_scope FROM assignments WHERE request_id=?").get(id);
    const receipt=`report_${randomUUID()}`, at=this.stamp(), notificationId=`evt_${randomUUID()}`;
    this.db.prepare('INSERT INTO reports(request_id,claim_id,outcome,summary,result,receipt_id,created_at,late,workspace_evidence,worker) VALUES(?,?,?,?,?,?,?,?,?,?)').run(id,old.claim_id,outcome,summary,result,receipt,at,0,null,worker);
    sameJobAttempts.settleTerminal(this,id);
    this.lifecycle(id,'completed','system',`outcome=${outcome}`,old);
    this.db.prepare("UPDATE assignments SET status='finished',reserve_hold=0 WHERE request_id=?").run(id);
    this.db.prepare("UPDATE watches SET state='suppressed',updated_at=? WHERE request_id=? AND state IN ('armed','fired')").run(at,id);
    this.db.prepare("UPDATE notifications SET state='suppressed',last_error='result superseded watch' WHERE request_id=? AND kind='watch' AND state IN ('pending','failed')").run(id);
    this.suppressFinishedQuestions(id);
    this.db.prepare('INSERT INTO notifications(id,kind,request_id,created_at) VALUES(?,?,?,?)').run(notificationId,this.deliveryKind(id,'t3'),id,at);
    recordDelegatedResult(this.db,{requestId:id,receipt,notificationId,at,outcome,reason:null,implementation:a?.execution_scope==='implementation',evidence:null,sealedCandidate:null,materializedCandidate:null});
    recordDelegatedReceipts(this.db,{reportId:receipt,requestId:id,claimId:old.claim_id,epoch:old.epoch,notificationId,at,candidate:null});
    // The server finishes what a worker's own finish would: wake a waiter, settle the verification obligation, remove the checkout.
    this.afterCommit(()=>{ if(this.onSystemTerminal) this.onSystemTerminal(id,receipt,reason); else this.onRepeatedExpiry?.(id,receipt,reason); });
    return receipt;
  }
  // Work-only lease renewal (R-19): the newest WORK on the claim (claim time, last successful work call, or changed substantive
  // progress, which stamps last_substantive_progress_at) is older than the limit. Reads, heartbeats and blank/repeated progress do
  // not renew. Applies only to a worker with a configured limits.json worker_claim_silence_ms entry; no entry means no
  // work-silence expiry (no default), so a deployment sets the limit per worker deliberately.
  // A repeated note holds the claim for one more limit at a time, up to one lease after the newest work (see silence()).
  // Exempt, as the lease path is: a pending handoff start (its own start window), protocol jobs (renew_claim), a claim with its own
  // run timeout, and a running check (one long call). A bridge start counts as activity, so a restart never expires a claim by itself.
  // Also exempt: a call still running (callsInFlight, kept by the server), and a claim whose current epoch has a question the
  // owner has not answered, or the worker has not consumed: it waits on a person, so only the lease governs it.
  silenceExpired(claim) { return this.silence(claim)!==null; }
  // {at, limitMs}: when the claim went silent and the worker's limit, or null while the claim is not silence-expired.
  silence(claim) {
    if(!claim?.worker) return null;
    const configured=this.configuredSilenceMs(claim.worker);
    if(!configured) return null;
    const row=this.db.prepare('SELECT * FROM claims WHERE request_id=?').get(claim.request_id);
    if(!row||(claim.claim_id&&row.claim_id!==claim.claim_id)||row.run_timeout_ms!=null||this.handoffAwaitingStart(row)||this.isProtocolJob(row.request_id)) return null;
    if(this.callsInFlight.get(row.claim_id)>0) return null;
    if(Date.parse(row.declared_expected_end_at)>this.nowMs()) return null;
    const configuredRunCap=this.limits?.workerRunCapMs?.[row.worker];
    const work=Number.isFinite(configuredRunCap)?this.handbackProgress(row)||this.handbackCheckpoint(row):null;
    const stated=(sameJobAttempts.statedMinutes(this.db,row.request_id)??0)*60_000;
    const limit=Math.max(configured,stated);
    const limitMs=work?Math.min(limit,configuredRunCap):limit;
    // A recorded resume (a legitimate held return, reviveHeldClaim) is one more baseline time, like claimed_at: it earns
    // one silence interval from the moment it was recorded. A bare poll records no resume, so it never moves the baseline,
    // and last_successful_work_at is not stamped: returning is not work. Same resumed_at query as recordListed.
    const resumed=this.db.prepare("SELECT e.at FROM lifecycle_events e WHERE e.request_id=? AND e.claim_id=? AND e.epoch=? AND e.type='claimed' AND e.reason='resume' ORDER BY e.rowid DESC LIMIT 1").get(row.request_id,row.claim_id,row.epoch);
    const consumed=this.db.prepare('SELECT max(consumed_at) at FROM job_questions WHERE request_id=? AND claim_id=? AND epoch=?').get(row.request_id,row.claim_id,row.epoch);
    const waited=this.db.prepare("SELECT max(json_extract(stop_evidence,'$.waited_until_ms')) at FROM check_jobs WHERE request_id=? AND claim_id=? AND json_valid(stop_evidence)").get(row.request_id,row.claim_id)?.at; // endCheckWait
    const workTimes=[row.claimed_at,resumed?.at,consumed?.at,row.last_successful_work_at,row.last_substantive_progress_at,work?.accepted_at,new Date(this.startedMs).toISOString()].map(t=>Date.parse(t)).concat(waited??NaN).filter(Number.isFinite);
    const newest=workTimes.length?Math.max(...workTimes):this.startedMs;
    const age=this.nowMs()-newest;
    // Preserve the configured limit's existing exact-deadline rule.
    if(age<limitMs) return null;
    // A repeated note is no work, but somebody sent it: it keeps the job one more limit, and never longer than one lease after the
    // last work, so that a script which outlives its agent still loses the job.
    const sign=Date.parse(this.db.prepare(`SELECT max(created_at) at FROM progress WHERE request_id=? AND worker=? AND created_at>=?
      AND source IS NULL AND trim(note)<>'' AND note NOT LIKE 'dispatched_at=%'`).get(row.request_id,row.worker,row.claimed_at).at);
    const cap=Math.min(row.lease_ms??0,Number.isFinite(configuredRunCap)?configuredRunCap:Infinity);
    const until=newest+Math.max(limitMs,Math.min(cap,sign>newest?sign-newest+limitMs:0));
    if(this.nowMs()<until) return null;
    // The limit Dalan chose is there to pass the job on. With nobody to take it now, a quiet worker is left to its lease, as
    // before there was any such limit. A limit the owner set counts in every case.
    if(this.limits.claimSilenceDefault&&!Object.hasOwn(this.limits.workerClaimSilenceMs??{},claim.worker)&&!sameJobAttempts.mayMove(this,row,'worker_dark')) return null;
    if(this.hasSupervisedCheck(row)) return null;
    if(this.hasWorkingLentClaim(row)) return null;
    if(this.db.prepare('SELECT 1 FROM job_questions WHERE request_id=? AND claim_id=? AND epoch=? AND consumed_at IS NULL').get(row.request_id,row.claim_id,row.epoch)) return null;
    return {at:until,limitMs};
  }
  // What a worker reads when its note was the same as the last one: null unless a silence limit governs this claim.
  repeatedNoteAdvice(claim) {
    const limitMs=this.configuredSilenceMs(claim.worker);
    if(!limitMs||!claim.lease_ms||claim.lease_ms<=limitMs||claim.run_timeout_ms!=null) return null;
    return {counts_as_work:false,next_step:`This note says the same as your last one, so it does not count as work. It shows that you are there, but Dalan gives the job to another run at the latest ${Math.round(claim.lease_ms/60_000)} minutes after your last work. Say in the next note what is done and what you do now, or save a checkpoint.`};
  }
  // The server marks a call in flight from its start to its end (a long patch, clone or finish makes no other call meanwhile).
  // Only a claim that is live at the start is marked, so a refused call cannot revive an expired claim.
  beginCall(id,claimId,subject,worker) {
    if(!this.liveHeldClaim(id,claimId,subject,worker)) return false;
    this.callsInFlight.set(claimId,(this.callsInFlight.get(claimId)??0)+1);
    return true;
  }
  endCall(claimId) {
    const n=(this.callsInFlight.get(claimId)??0)-1;
    if(n>0) this.callsInFlight.set(claimId,n); else this.callsInFlight.delete(claimId);
  }
  // A revoked grant cannot authorize a successor until its deadline and all
  // host effect channels have stopped. Unknown stop evidence fails closed.
  assertRegrantReady(claim) {
    if(!this.leaseExpired(claim)) throw new Error('claim_busy: prior lease has not expired');
    if(this.db.prepare("SELECT 1 FROM check_jobs WHERE request_id=? AND (status='running' OR stop_verified IS NOT 1) LIMIT 1").get(claim.request_id)) {
      throw new Error('claim_effects_unverified: prior host work has not verifiably stopped');
    }
  }
  // v3 W1.2: lease, silence, pending-start and run-cap expiry are not stop proof, and neither is the fence. Amendment 6
  // (ruling b): once an expired epoch's claim is abandoned, the bridge refuses that epoch's every later call and finish,
  // and publication runs only from a current finish. So for a job whose grant opens no effect outside those fenced calls,
  // the fence is a release basis (never stop proof): the job requeues, recorded as epoch_fenced_no_outside_effect.
  // Otherwise (a native protocol job, or a worker granted a write tool that acts outside the claim) the epoch is held: the
  // claim stays active and keeps its lane, and no other run gets the job until the held run releases or comes back, stop
  // proof is recorded, or the retirement policy retires it.
  // Write-tool kinds whose effects pass only through fenced bridge calls: questions and refusals act under the current
  // claim, run_cancel only stops a lent run, and T3 control reaches only threads of the worker's live, unexpired claims.
  static FENCED_TOOL_KINDS=['worker_question','worker_refusal','lent_cancel','t3_control'];
  // A job's write tools: the worker's own grants, plus grants scoped to this job ('@worker' rows, for example an attached
  // command tool). A command handler counts as an outside effect whatever class it was registered with.
  outsideEffectTools(c) {
    const now=this.stamp();
    return this.db.prepare(`SELECT DISTINCT t.name FROM tool_grants g JOIN registered_tools t ON t.name=g.tool
      WHERE t.enabled=1 AND (t.class='write' OR CASE WHEN json_valid(t.handler) THEN json_extract(t.handler,'$.kind')='command' END)
      AND CASE WHEN json_valid(t.handler) THEN json_extract(t.handler,'$.kind') END NOT IN (${Store.FENCED_TOOL_KINDS.map(()=>'?').join(',')})
      AND (g.expires_at IS NULL OR g.expires_at>?)
      AND (g.worker=? OR (g.worker=? AND CASE WHEN json_valid(g.scope) THEN json_extract(g.scope,'$.request_id')=? AND json_extract(g.scope,'$.expires_at')>? END)) ORDER BY t.name`)
      .all(...Store.FENCED_TOOL_KINDS,now,c.worker,'@'+c.worker,c.request_id,now).map(row=>row.name);
  }
  // Why the fence is not stop proof for this claim's job, or null when it is.
  // The worker must also still be in workers.json: nothing says what a removed worker can do, so its expired jobs stay held.
  fenceRefusal(c) {
    if(this.isProtocolJob(c.request_id)) return 'native_protocol_job';
    // Amendment 6 W1-19 (v3 line 69): a held legacy claim is never freed by this basis, on any release; it leaves
    // only by stop proof or retirement, since once requeued it is a queued legacy job that gets no fresh grant.
    if(w1IsLegacyRow(this.db.prepare('SELECT consumer FROM assignments WHERE request_id=?').get(c.request_id)??{}))
      return 'legacy_held_claim';
    const tools=this.outsideEffectTools(c);
    if(tools.length) return `outside_effect_tools: ${tools.join(',')}`;
    // W1-20 (v3 W1.2, agreed with the lease owner 12-15): a THIRD reason, added to the two above and never in place of them.
    // Effect-capable authority was disclosed to this epoch, and a grant that has since expired or been revoked does not take that
    // disclosure back. Read from the Store's own mark, never from the live grants.
    const mark=this.exposureMark(c);
    if(mark) return `exposed_unproven: ${mark.basis.edge} at ${mark.at}${mark.basis.tools.length?` (${mark.basis.tools.join(',')})`:''}`;
    return typeof this.workerUnmediatedEffects(c.worker)==='boolean'?null:'worker_unmediated_effects_undeclared';
  }
  // The disclosure mark of this exact epoch, or null. Rows written before the mark existed have none and keep the live check only.
  exposureMark(c) {
    const row=this.db.prepare('SELECT effect_exposed_at,effect_exposed_basis FROM claims WHERE request_id=? AND claim_id=?').get(c.request_id,c.claim_id);
    if(!row?.effect_exposed_at) return null;
    let basis; try { basis=JSON.parse(row.effect_exposed_basis); } catch { basis=null; }
    // kinds: tool name -> the handler kind it had when it was marked (W1-22 review P2-4); absent in a mark from before kinds were recorded.
    const kinds=basis?.kinds&&typeof basis.kinds==='object'&&!Array.isArray(basis.kinds)?Object.fromEntries(Object.entries(basis.kinds).filter(([,kind])=>typeof kind==='string')):{};
    return {at:row.effect_exposed_at,basis:{edge:basis?.edge??'unknown',tools:Array.isArray(basis?.tools)?basis.tools:[],kinds}};
  }
  // Written inside the claim transaction, before the reply that carries the grant: exposed_at marks every grant (the job and its
  // scope leave; Amendment 1 item 3). A new epoch resets the effect-capable mark: the claim reply itself carries no tool, so
  // effect-capable authority is disclosed only at the tool edges below.
  stampExposureInTransaction(id,claimId,edge) {
    if(!this.db.isTransaction) throw new Error('exposure stamp requires a transaction');
    this.db.prepare('UPDATE claims SET exposed_at=?,exposed_edge=?,effect_exposed_at=NULL,effect_exposed_basis=NULL WHERE request_id=? AND claim_id=?')
      .run(this.stamp(),edge,id,claimId);
    // Owner-backed Stores can be used without the server bootstrap (for example, a future adapter).
    // Observe their actual local projection in this transaction rather than silently omitting an edge.
    if(this.ownerIssuer) {
      const config=this.observeW1LocalConfig();
      this.w1ConfigWitness.bind(config,id,claimId,'grant_exposure');
    }
  }
  markT3StandingExposure(claim,tool,attempt) {
    if(!this.db.isTransaction) throw new Error('exposure stamp requires a transaction');
    const previous=this.exposureMark(claim);
    const tools=[...new Set([...(previous?.basis.tools??[]),tool])].sort();
    const kinds={...previous?.basis.kinds};
    kinds[tool]=kinds[tool]===undefined||kinds[tool]==='t3_control'?'t3_control':'mixed';
    const basis=JSON.stringify({edge:previous?.basis.edge??'t3_standing_effect',tools,kinds,attempt});
    const changed=this.db.prepare(`UPDATE claims SET effect_exposed_at=?,effect_exposed_basis=?
      WHERE request_id=? AND claim_id=? AND epoch=? AND state='active'`)
      .run(previous?.at??this.stamp(),basis,claim.request_id,claim.claim_id,claim.epoch).changes;
    if(changed!==1) throw new Error('T3 effect exposure claim changed');
    // Only the first exposure can be removed, and only if its exact record is unchanged.
    // A later standing call rewrites the attempt, even for the same tool.
    return previous===null?basis:null;
  }
  // Tool edges (list_tools, call_tool_*) disclose or use effect-capable authority with no claim write of their own. Before the reply or
  // the dispatch, every claim of the worker that still needs it (claimsNeedingExposureMark) takes the mark, with the tools in force at that moment (a later tool joins the set).
  // The handler kind of a registered tool now, or null when it is not registered or its handler has no kind.
  registeredToolKind(name) {
    const row=this.db.prepare('SELECT handler FROM registered_tools WHERE name=?').get(name);
    let kind=null; try { kind=JSON.parse(row?.handler??'null')?.kind; } catch {}
    return typeof kind==='string'?kind:null;
  }
  claimToolExposureUpdate(claim, tools) {
    const had=this.exposureMark(claim),kinds={...(had?.basis.kinds??{})},prior=new Set(had?.basis.tools??[]);
    const union=[...new Set([...(had?.basis.tools??[]),...tools])].sort();
    let changed=false;
    for(const name of tools) {
      // A tool already in the mark with no recorded kind was exposed with its kind unknown: that stays
      // indeterminate ('unknown', sticky). The kind it has now is not evidence of the kind it had then,
      // so it is never borrowed to fill the gap; only a tool joining the mark now records its live kind.
      if(kinds[name]===undefined&&prior.has(name)) { kinds[name]='unknown'; changed=true; continue; }
      const live=this.registeredToolKind(name); if(live===null) continue;
      if(kinds[name]===undefined) { kinds[name]=live; changed=true; }
      else if(kinds[name]!=='unknown'&&kinds[name]!==live&&kinds[name]!=='mixed') { kinds[name]='mixed'; changed=true; }
    }
    return !tools.length||had&&union.length===had.basis.tools.length&&!changed?null:{claim,had,union,kinds};
  }
  writeClaimToolExposure({claim,had,union,kinds},edge) {
    this.db.prepare(`UPDATE claims SET effect_exposed_at=?,effect_exposed_basis=?
      WHERE request_id=? AND claim_id=? AND epoch=? AND state='active'`)
      .run(had?.at??this.stamp(),JSON.stringify({edge:had?.basis.edge??edge,tools:union,kinds}),claim.request_id,claim.claim_id,claim.epoch);
  }
  // Only use this at an existing, authorized disclosure or dispatch. It
  // records authority for one current epoch and cannot create or renew it.
  markClaimToolExposure({requestId,claimId,epoch,worker,subject,connectionId=null},edge,names) {
    if(!claimId||!Number.isSafeInteger(epoch)||!names.length) return false;
    const pending=()=>{
      const c=this.liveHeldClaim(requestId,claimId,subject,worker);
      if(c?.epoch!==epoch||this.db.prepare("SELECT status FROM assignments WHERE request_id=?").get(requestId)?.status!=='claimed') return null;
      if(c.connection_id!==null||connectionId!==null||typeof this.connectionIsLive==='function') {
        if(!connectionId||c.connection_id!==connectionId||this.connectionIsLive?.(connectionId)!==true) return null;
      }
      const tools=this.outsideEffectTools(c).filter(name=>names.includes(name));
      return this.claimToolExposureUpdate(c,tools);
    };
    if(!pending()) return false;
    return this.inTransaction(()=>{
      const update=pending();
      if(!update) return false;
      this.writeClaimToolExposure(update,edge);
      return true;
    });
  }
  // The claims whose mark something can still read. A finished job keeps its claim row in state 'active', so a walk over the
  // worker's active claims reads every past job. Read the mark: every release decision on a claimed job; the stop observer, the
  // cancelled-hold sweep and the retirement on an open hold, whatever its job's status (a job can be cancelled, or end on an
  // unanswered question, while its run is held); and the finish exchange on the finished job whose place it gives away.
  // A claim that is none of these never becomes one again: its next epoch is a new grant, which resets the mark.
  claimsNeedingExposureMark(worker) {
    return this.db.prepare(`SELECT c.* FROM (SELECT a.request_id FROM assignments a WHERE a.status='claimed'
        UNION SELECT request_id FROM stop_unproved_holds INDEXED BY stop_unproved_holds_open WHERE resolved_at IS NULL
        UNION SELECT request_id FROM w1_exchanges WHERE worker=?1 AND disposition IS NULL) o
      CROSS JOIN claims c ON c.request_id=o.request_id WHERE c.worker=?1 AND c.state='active'`).all(worker);
  }
  markWorkerExposure(worker,edge) {
    // Read first, so a worker with nothing to mark (the usual case) never takes the write lock on a tool call.
    const pending=()=>this.claimsNeedingExposureMark(worker).flatMap(claim=>{
      const tools=this.outsideEffectTools(claim);
      if(!tools.length) return [];
      const update=this.claimToolExposureUpdate(claim,tools);
      const witnessed=this.db.prepare("SELECT 1 FROM w1_config_effect_edges WHERE scope=? AND request_id=? AND claim_id=? AND kind='tool_exposure'").get(worker,claim.request_id,claim.claim_id);
      return update||!witnessed?[{claim,tools,update}]:[];
    });
    if(!pending().length) return 0;
    return this.transaction(()=>{
      const rows=pending();
      if(!this.ownerIssuer)throw Object.assign(new Error('effect-capable tool configuration is unverified'),{code:'w1_configuration_unverified'});
      for(const {claim,tools,update} of rows) {
        const config=this.w1ConfigWitness.observe('tools',worker,this.ownerIssuer,[tools,tools.map(name=>[name,this.registeredToolKind(name)])]);
        this.w1ConfigWitness.bind(config,claim.request_id,claim.claim_id,'tool_exposure');
        if(update) this.writeClaimToolExposure(update,edge);
      }
      return rows.length;
    });
  }
  // The worker record's setting: true (it can act outside Dalan with its own credentials) or false. Undefined only for a
  // worker that is no longer in workers.json.
  workerUnmediatedEffects(worker) { return this.workers.workers.get(worker)?.unmediatedEffects; }
  // Whether cancelling a job held for this reason frees its lane later with nothing else done (sweepCancelledHolds).
  // No refusal is the plainest case: nothing speaks against it.
  static cancelFreesAtLeaseEnd(refusal) { return refusal==null||refusal==='worker_unmediated_effects_undeclared'; }
  // What speaks against it now counts first, then what did when the run was held.
  heldLaneFreesAlone(held) {
    return Store.cancelFreesAtLeaseEnd(this.fenceRefusal(held)??held.fence_refused)&&!this.endedExecutionUnknown(held.request_id);
  }
  static cancelLaneWords(freesAlone) { return freesAlone
    ?'Cancelling the job ends it, and this lane is free again when this claim\'s lease is over.'
    :'Cancelling the job ends it but does not free this lane, because the run may still be working.'; }
  static UNMEDIATED_EFFECTS_TEXT={
    true:'this worker can act outside Dalan with its own credentials; a fenced run may still push to GitHub',
    false:'this worker declares it cannot act outside Dalan; a fenced run can change nothing'};
  // Per worker: the declaration in plain words, open holds, and the fenced releases that carry a residual.
  leaseRecoveryStatus(stopsByWorker=null) {
    const since=new Date(this.nowMs()-7*86_400_000).toISOString();
    const counts=new Map(this.db.prepare(`SELECT worker,count(*) n,max(resolved_at) last FROM stop_unproved_holds
      WHERE resolution='epoch_fenced_no_outside_effect' AND residual IS NOT NULL AND resolved_at>=? GROUP BY worker`).all(since).map(r=>[r.worker,r]));
    const allDrops=new Map(this.db.prepare(`SELECT worker,count(*) n,max(resolved_at) last FROM stop_unproved_holds
      WHERE resolution='epoch_fenced_no_outside_effect' AND resolved_at>=? GROUP BY worker`).all(since).map(r=>[r.worker,r]));
    const held=new Map(this.db.prepare('SELECT worker,count(*) n FROM stop_unproved_holds WHERE resolved_at IS NULL GROUP BY worker').all().map(r=>[r.worker,r.n]));
    const releases=new Map(this.db.prepare(`SELECT worker,release_kind,count(*) n FROM voluntary_release_receipts
      WHERE released_at>=? AND release_kind IS NOT NULL GROUP BY worker,release_kind`).all(since)
      .map(r=>[JSON.stringify([r.worker,r.release_kind]),r.n]));
    return {by_worker:Object.fromEntries([...this.workers.workers.keys()].sort().map(worker=>{
      const declared=String(this.workerUnmediatedEffects(worker));
      const stops=stopsByWorker?.get(worker)??this.chargesWithoutStopProof(worker);
      return [worker,{unmediated_effects:declared,note:Store.UNMEDIATED_EFFECTS_TEXT[declared],held_stop_unproved:held.get(worker)??0,
        // Only a place that waits for stop proof needs its owner. The others come free by themselves.
        cancelled_places:this.cancelledRuns(worker,null,stops).map(claim=>{const taken=this.cancelledPlaceUntil(claim);
          return {request_id:claim.request_id,taken,freed_by:taken===STOP_UNPROVED_PLACE?'dalan retire list':null};}),
        handback_with_progress_7d:releases.get(JSON.stringify([worker,'handback_with_progress']))??0,
        handback_without_progress_7d:releases.get(JSON.stringify([worker,'handback_without_progress']))??0,
        fenced_claim_drops_7d:allDrops.get(worker)?.n??0,last_fenced_claim_drop_at:allDrops.get(worker)?.last??null,
        fenced_releases_with_residual_7d:counts.get(worker)?.n??0,last_fenced_release_with_residual_at:counts.get(worker)?.last??null}];
    }))};
  }
  // W1-42 (v3 W1.4 completeness claim): every claim row is in exactly one state, read together with its job's status (a finished
  // job leaves its claim row 'active', so the row alone says nothing). Read in this order:
  //   unmarked: no exposed_at (a row from before the mark existed; none may appear after it; there is no backfill).
  //   exposed_fenced: an open stop_unproved hold, or an expired lease whose epoch the fence cannot release. The seat stays charged,
  //     whatever the job's status (poolCharges counts every open hold), so a cancelled job with a hold is here.
  //   actively_counted: the job is claimed and the lease is live.
  //   safely_released: a recorded basis freed it (the fence, an observed stop, the owner's retirement).
  //   job_finished: the job ended normally; the seat is not charged and the claim row is not rewritten.
  //   released_by_holder: the worker returned its own seat (worker-reported, never proof).
  //   owner_abandoned: the owner abandoned a live claim and no hold or release basis was recorded. The seat was freed with no stop
  //     proof on record, so it is named here for the owner to see, never filed as unaccounted. Since W1-46 an owner abandon records
  //     the fence basis or holds the lane (abandonInTransaction), so only rows from before that change land here.
  //   unaccounted: none of these, which the claim says cannot occur. Read-only; it releases nothing. worker narrows it to one pool.
  chargeAccounting(worker=null) {
    const buckets=Store.chargeBuckets(()=>[]);
    for(const c of this.db.prepare(`${CHARGE_ROWS} ORDER BY c.request_id`).all(worker)) buckets[this.chargeBucket(c)].push(`${c.request_id}@${c.epoch}`);
    return buckets;
  }
  static chargeBuckets(empty) {
    return Object.fromEntries(['unmarked','actively_counted','exposed_fenced','safely_released','job_finished','released_by_holder','owner_abandoned','unaccounted'].map(name=>[name,empty()]));
  }
  // The one rule that sorts a claim row. Only an active claim of a claimed job without an open hold depends on the time.
  chargeBucket(c) {
    const hold=c.hold_id!==null, open=hold&&!c.hold_resolved_at;
    if(!c.exposed_at) return 'unmarked';
    if(open) return 'exposed_fenced';
    if(c.state==='active'&&c.job_status==='claimed') return !this.leaseExpired(c)?'actively_counted':this.expiredEpochReleasable(c)?'safely_released':'exposed_fenced';
    if(['epoch_fenced_no_outside_effect','stop_proved','owner_released'].includes(c.hold_resolution)) return 'safely_released';
    if(c.job_status==='finished') return 'job_finished';
    if(c.hold_resolution==='worker_released'||c.hold_resolution==='holder_returned'||(!hold&&c.abandon_reason==='worker_released')) return 'released_by_holder';
    if(!hold&&c.state==='abandoned') return 'owner_abandoned';
    return 'unaccounted';
  }
  // The same sorting for a reader that needs only how many there are, and the names of what no rule covers. A finished job keeps
  // its claim row, so the database counts them: one group for each set of facts that chargeBucket reads, and any row of a group
  // stands for it. Rows that depend on the time, or whose name is wanted, are groups of their own.
  chargeAccountingSummary(worker=null) {
    const counts=Store.chargeBuckets(()=>0), unmarked=[];
    for(const c of this.db.prepare(`${CHARGE_ROWS.replace('SELECT ','SELECT count(*) AS alike,')}
      GROUP BY CASE WHEN c.exposed_at IS NULL OR (c.state='active' AND a.status='claimed') THEN c.claim_id END,
        c.state,a.status,h.request_id IS NULL,h.resolved_at IS NULL,h.resolution,c.abandon_reason IS 'worker_released'
      ORDER BY c.request_id`).all(worker)) {
      const bucket=this.chargeBucket(c);
      counts[bucket]+=c.alike;
      if(bucket==='unmarked') unmarked.push(`${c.request_id}@${c.epoch}`);
    }
    return {counts,unmarked,unaccounted:counts.unaccounted?this.chargeAccounting(worker).unaccounted:[]};
  }
  fenceReleases(c) { return this.fenceRefusal(c)===null; }
  // v3 line 120 retirement of a held run: the W1 retirement policy (src/w1-retirement.mjs, v3 W1.2 explicit retirement).
  // Off by default per pool. hold: the open stop_unproved_holds row, or for an expired claim not yet swept, the claim row.
  // by: '<actor>: <reason>'. Returns the basis text it retired the run on (recorded as owner_released), or throws a typed
  // refusal; the refusal rolls back, and abandon() then journals it on the debt review in its own transaction.
  static HELD_RUN_RETIREMENT='w1_debt_review';
  retirementDecisionInTransaction(hold,by) { return retirementDecisionInTransaction(this,hold,by); }
  // The expired epoch may be freed: the fence is a release basis for it, or a qualified observer proved its stop (stop_proved).
  expiredEpochReleasable(c) {
    return this.fenceReleases(c)||!!this.db.prepare("SELECT 1 FROM stop_unproved_holds WHERE request_id=? AND claim_id=? AND resolution='stop_proved'").get(c.request_id,c.claim_id);
  }
  // Records a worker call refused because its claim's epoch is fenced. Runs outside the refused call's transaction.
  recordFencedCallRefusal({request_id,claim_id,worker,tool,error}) {
    if(!['claim_superseded','lease_expired','assignment_cancelled'].includes(error)||typeof request_id!=='string'||typeof claim_id!=='string') return false;
    const claim=this.db.prepare('SELECT epoch FROM lifecycle_events WHERE request_id=? AND claim_id=? AND type=\'claimed\' AND worker=? LIMIT 1').get(request_id,claim_id,worker);
    if(!claim) return false;
    const at=this.stamp();
    this.db.prepare(`INSERT INTO fenced_call_refusals(request_id,claim_id,epoch,worker,tool,error,first_at,last_at) VALUES(?,?,?,?,?,?,?,?)
      ON CONFLICT(request_id,claim_id,error,tool) DO UPDATE SET last_at=excluded.last_at,count=count+1`)
      .run(request_id,claim_id,claim.epoch??null,worker,Store.clipBytes(String(tool),128),error,at,at);
    return true;
  }
  // The grant ends now: every later check sees the same expired lease (as a voluntary release or a silence expiry does).
  endLeaseNowInTransaction(id,claimId) {
    this.db.prepare('UPDATE claims SET lease_deadline_at=?,lease_boot_id=?,lease_deadline_monotonic_ms=? WHERE request_id=? AND claim_id=?')
      .run(this.stamp(),this.leaseBootId??null,this.leaseBootId?Math.floor(this.monotonicNow()):null,id,claimId);
  }
  // W1-46: the reason of the owner's abandon of this epoch (open or resolved hold), or null. An epoch requeued after it is the owner's
  // abandon, never a lease expiry: it is attributed to the owner and does not spend max_claim_expiries_per_job.
  ownerAbandonReason(id,claimId) {
    return this.db.prepare('SELECT reason FROM stop_unproved_holds WHERE request_id=? AND claim_id=? AND substr(reason,1,?)=?')
      .get(id,claimId,OWNER_ABANDON_HOLD.length+1,`${OWNER_ABANDON_HOLD}:`)?.reason??null;
  }
  stopUnprovedHold(id,claimId) {
    return this.db.prepare('SELECT * FROM stop_unproved_holds WHERE request_id=? AND claim_id=? AND resolved_at IS NULL').get(id,claimId)??null;
  }
  // Open holds whose owner notice has not been delivered, each with its debt review id (when one is open). Ids and reasons only.
  unalertedStopUnprovedHolds(limit=20) {
    return this.db.prepare(`SELECT h.request_id,h.claim_id,h.epoch,h.worker,h.reason,h.fence_refused,h.held_at,
        (SELECT r.review_id FROM w1_debt_reviews r WHERE r.request_id=h.request_id AND r.claim_id=h.claim_id AND r.state='open') review_id
      FROM stop_unproved_holds h WHERE h.resolved_at IS NULL AND h.alerted_at IS NULL AND h.reason<>?
        AND (h.alert_retry_after IS NULL OR h.alert_retry_after<=?) ORDER BY h.held_at,h.request_id LIMIT ?`)
      // A parked question is the worker waiting for an answer, not a run whose stop is unproved: it has its own question path.
      .all(PARK_HOLD_REASON,this.stamp(),limit);
  }
  deferStopUnprovedHoldAlert(h) {
    this.db.prepare('UPDATE stop_unproved_holds SET alert_retry_after=? WHERE request_id=? AND claim_id=? AND resolved_at IS NULL AND alerted_at IS NULL')
      .run(new Date(this.nowMs()+HELD_NOTICE_RETRY_MS).toISOString(),h.request_id,h.claim_id);
  }
  // Marks the notified holds, only while still open and not yet marked (a reopened row clears the mark and is notified again).
  markStopUnprovedHoldsAlerted(holds) {
    const mark=this.db.prepare('UPDATE stop_unproved_holds SET alerted_at=? WHERE request_id=? AND claim_id=? AND resolved_at IS NULL AND alerted_at IS NULL');
    this.transaction(()=>{for(const h of holds) mark.run(this.stamp(),h.request_id,h.claim_id);});
  }
  holdStopUnprovedInTransaction(old,reason) {
    if(!this.db.isTransaction) throw new Error('stop_unproved hold requires a transaction');
    // A run that came back (holder_returned) keeps its claim, so its next expiry reopens the same row.
    this.db.prepare(`INSERT INTO stop_unproved_holds(request_id,claim_id,epoch,worker,subject,reason,fence_refused,held_at) VALUES(?,?,?,?,?,?,?,?)
      ON CONFLICT(request_id,claim_id) DO UPDATE SET reason=excluded.reason,fence_refused=excluded.fence_refused,held_at=excluded.held_at,
      resolved_at=NULL,resolution=NULL,resolved_by=NULL,alerted_at=NULL,alert_retry_after=NULL WHERE stop_unproved_holds.resolution='holder_returned'`)
      .run(old.request_id,old.claim_id,old.epoch,old.worker,old.subject,reason,this.fenceRefusal(old),this.stamp());
    this.lifecycle(old.request_id,'revoke_grant','system',`stop_unproved: ${reason}`,old,{scope:`claim:${old.claim_id}@${old.epoch}`,outcome:'done'});
    // The held charge gets its debt review (v3 W1.2): the only non-proof way the owner can free this lane.
    const hold=this.stopUnprovedHold(old.request_id,old.claim_id);
    // M-362: a question-parked run is waiting for an answer, not a debt the owner can retire free of stop proof.
    if(hold&&reason!==PARK_HOLD_REASON) openDebtReviewInTransaction(this,hold);
  }
  // v3 W1.2 explicit retirement (src/w1-retirement.mjs). Owner entry points: dalan retire, and dalan abandon of a held claim.
  retirementPolicy(pool) { return retirementPolicy(this,pool); }
  setRetirementPolicy(pool,options) { return setRetirementPolicy(this,pool,options); }
  retire(reviewId,options) { return retire(this,reviewId,options); }
  openLinkedReview(previousReviewId,options) { return openLinkedReview(this,previousReviewId,options); }
  sweepDebtReviews(limit) { return sweepDebtReviews(this,limit); }
  debtReviews(options) { return listDebtReviews(this,options); }
  resolveStopUnprovedInTransaction(id,claimId,resolution,by) {
    return this.db.prepare('UPDATE stop_unproved_holds SET resolved_at=?,resolution=?,resolved_by=? WHERE request_id=? AND claim_id=? AND resolved_at IS NULL')
      .run(this.stamp(),resolution,Store.clipBytes(String(by),512),id,claimId).changes>0;
  }
  // What a release cannot rule out: a worker that declares unmediated effects, or a run that was told to push (Amendment 12), can still act
  // outside Dalan. A late push reaches only a branch of its own run.
  releaseResidual(claim) {
    return this.workerUnmediatedEffects(claim.worker)===true||this.workerPushGuided(claim.request_id)?'worker_unmediated_effects_possible':null;
  }
  // Records the basis of a recovery from an expired epoch: the fence (see fenceRefusal), never the expiry itself.
  // A stop_proved row already records its basis and is kept.
  recordFencedRecovery(old,reason,by) {
    const residual=this.releaseResidual(old);
    this.db.prepare(`INSERT INTO stop_unproved_holds(request_id,claim_id,epoch,worker,subject,reason,held_at,residual) VALUES(?,?,?,?,?,?,?,?)
      ON CONFLICT(request_id,claim_id) DO UPDATE SET reason=excluded.reason,fence_refused=NULL,held_at=excluded.held_at,resolved_at=NULL,resolution=NULL,resolved_by=NULL,residual=excluded.residual,alerted_at=NULL,alert_retry_after=NULL
      WHERE stop_unproved_holds.resolution IS NULL OR stop_unproved_holds.resolution='holder_returned'`)
      .run(old.request_id,old.claim_id,old.epoch,old.worker,old.subject,reason,this.stamp(),residual);
    this.resolveStopUnprovedInTransaction(old.request_id,old.claim_id,'epoch_fenced_no_outside_effect',by);
  }
  // A takeover of an expired epoch needs stop proof, which no lease, silence or start timer gives.
  assertStopProvedForTakeover(old) {
    if(this.expiredEpochReleasable(old)) return;
    const id=old.request_id;
    if(this.stopUnprovedHold(id,old.claim_id)?.reason?.startsWith(`${OWNER_ABANDON_HOLD}:`)) throw Object.assign(new Error(JSON.stringify({error:'stop_unproved',
      message:`Request ${id}: the owner abandoned its earlier run (epoch ${old.epoch}) and the bridge has no proof that it stopped, so the job is held until that stop is proved or the owner retires the run. Pick other work. This affects only ${id}.`,
      request_id:id,epoch:old.epoch})),{code:'stop_unproved'});
    throw Object.assign(new Error(JSON.stringify({error:'stop_unproved',
      message:`Request ${id}: its earlier run (epoch ${old.epoch}) went quiet and the bridge has no proof that it stopped, so the job stays with that run. If that run is you, continue with your own claim ID. Otherwise pick other work. This affects only ${id}.`,
      request_id:id,epoch:old.epoch})),{code:'stop_unproved'});
  }
  // The first new epoch after an owner released a held epoch learns that the earlier run may still be working.
  takePreviousRunNotice(id,claimId) {
    const row=this.db.prepare(`SELECT * FROM stop_unproved_holds WHERE request_id=? AND resolution='owner_released'
      AND successor_claim_id IS NULL ORDER BY epoch DESC LIMIT 1`).get(id);
    if(!row) return {};
    this.db.prepare('UPDATE stop_unproved_holds SET successor_claim_id=? WHERE request_id=? AND claim_id=?').run(claimId,id,row.claim_id);
    return {previous_run:{epoch:row.epoch,stop:'unproved',ended_by:row.reason,
      note:`Epoch ${row.epoch} of this job ended without proof that its run stopped, so that run may still be working. Before you change anything, read get for its progress notes and look for a branch, commits or pull request it made. Build on what it did; do not make the same change twice.`}};
  }
  // The held run's own call can arrive after its lease expired but before the lease sweep wrote the hold. Apply the
  // sweep's own expiry here, so whether the holder gets back in does not depend on the sweep's timing (v3:193).
  // A native protocol grant is left alone: it never revives (reviveHeldClaim).
  holdExpiredForHolder(c) {
    if(!this.clockAllowsRelease()||!this.leaseExpired(c)||this.isProtocolJob(c.request_id)||this.expiredEpochReleasable(c)||
      this.stopUnprovedHold(c.request_id,c.claim_id)) return;
    this.inTransaction(()=>this.abandonInTransaction(c.request_id,{...leaseExpiry(c),holderReturned:true}));
  }
  // The held run comes back under its own claim: it is the only run of this job, so it continues under the same epoch.
  // A native protocol grant never comes back to continue or renew: its fixed deadline ends its rights (v3:195, v3:412).
  // Its run can still send stop evidence or its terminal finish (finishing), which ends the epoch in the same transaction.
  reviveHeldClaim(c,{finishing=false}={}) {
    // Amendment 13: an epoch the ledger fenced at expiry never continues; only stop proof or a new epoch ends its hold.
    if(sameJobAttempts.isFenced(this,c)) return false;
    const native=this.isProtocolJob(c.request_id);
    if(!(native&&finishing)&&(native||this.requiresPinnedCheckout(this.db.prepare('SELECT required_capabilities FROM assignments WHERE request_id=?').get(c.request_id)))) return false;
    if(this.stopUnprovedHold(c.request_id,c.claim_id)?.reason===PARK_HOLD_REASON) return false; // a run that asked a question is over
    if(this.stopUnprovedHold(c.request_id,c.claim_id)?.reason?.startsWith(`${OWNER_ABANDON_HOLD}:`)) return false; // W1-46: the owner took the job back
    // A native run's late finish: the result keeps grant_ended_before_finish as its reason (delegated-results-store.mjs).
    // It runs only inside the finish transaction (assertClaim), which commits the report or rolls back. So an ended run cap
    // or hard deadline does not refuse it, and the lease set here never outlives that transaction.
    const late=finishing&&this.isProtocolJob(c.request_id);
    if(!late&&(this.workerRunCapEnded(c)||this.hardDeadlineReached(c))) return false;
    return this.inTransaction(()=>{
      const live=this.db.prepare("SELECT c.* FROM claims c JOIN assignments a USING(request_id) WHERE c.request_id=? AND c.claim_id=? AND c.state='active' AND a.status='claimed' AND a.cancelled_at IS NULL").get(c.request_id,c.claim_id);
      if(!live||!this.resolveStopUnprovedInTransaction(c.request_id,c.claim_id,'holder_returned',`${late?'late_finish: ':''}worker:${c.subject}`)) return false;
      // Record the legitimate held return as a resume, so silence() grants one fresh interval from now. Revive only fires
      // from an unresolved hold, so a later bare poll or repeat claim records no new resume and cannot extend the interval.
      if(!late) this.lifecycle(c.request_id,'claimed',`worker:${c.subject}`,'resume',{claim_id:c.claim_id,epoch:c.epoch,worker:c.worker});
      this.observeClaimActivity(c.request_id,c.claim_id);
      this.setClaimDeadlineInTransaction(c.request_id,this.claimLeaseMs(live),late?null:live.run_timeout_ms??null,null,late?null:this.workerRunCap(live));
      this.db.prepare("INSERT INTO progress(request_id,note,created_at,worker,source) VALUES(?,?,?,?,'dalan')")
        .run(c.request_id,late?"[bridge] the run's final report arrived after its deadline; it was kept, but its change was not applied or checked":
          `[bridge] run returned after its lease expired; epoch ${c.epoch} holds this job again`,this.stamp(),c.worker);
      return true;
    });
  }
  // Deliveries that may already have reached a destination. Reclaim and abandon wait while this notice is uncertain or sending.
  // Aging ends automatic retries, not the authority fence: a terminal unknown can still land late.
  // Owner-facing deliveries only: a webhook availability event in flight is not a result that may have reached the owner.
  // A break notice is no result and never holds a claim or a re-wake back.
  uncertainDeliveries(id) {
    const notices=this.db.prepare("SELECT count(*) n FROM notifications WHERE request_id=? AND kind NOT IN ('event','break') AND state IN ('uncertain','sending','uncertain_terminal','waiting')").get(id).n;
    const questions=this.db.prepare(`SELECT count(*) n FROM protocol_delivery_attempts p
      JOIN durable_waiter_deliveries d USING(delivery_id)
      WHERE d.job=? AND d.acknowledged_at IS NULL AND p.state IN ('sending','unknown')
      AND json_extract(d.fact,'$.type')='questioned'`).get(id).n;
    return notices+questions;
  }
  // Jobs that wait for a worker and that no worker can take: an earlier run sent a message whose arrival is still unknown, so a
  // new claim is refused (assertNoUncertainDelivery) until somebody runs `dalan reconcile`. Starts from the few such messages.
  jobsBlockedByUncertainDelivery() {
    return this.db.prepare(`SELECT DISTINCT n.request_id FROM notifications n JOIN assignments a USING(request_id)
      WHERE n.state='uncertain_terminal' AND n.kind NOT IN ('event','break') AND a.status='queued' AND a.cancelled_at IS NULL
      AND EXISTS(SELECT 1 FROM claims c WHERE c.request_id=n.request_id) ORDER BY n.request_id`).all().map(row=>row.request_id);
  }
  assertNoUncertainDelivery(id) { if(this.uncertainDeliveries(id)) throw new Error('uncertain_delivery: reconcile first'); }
  // A new claim_id carries the worktree (unless it starts the work over: runner-claim.mjs) and the SEALED uploads over (artifacts keep origin_claim_id and origin_epoch); check jobs, check runs and their outputs keep the claim_id they ran under.
  // Unsealed staging stays bound to the old claim: it cannot be continued, cited or sealed. Its client alias is released (client_artifact_id NULL)
  // so the new epoch can upload a fresh artifact under the same alias. The old row and its bytes stay as evidence until retention cleanup removes them.
  rebindClaim(id,claimId) {
    // Called only after an actual epoch change, inside the claim transaction.
    // Retire only typed worker questions, not owner wait messages, result receipts,
    // watches or break notices. Generation fields, never timestamps, fence them.
    this.db.prepare(`UPDATE notifications SET state='suppressed',last_error='claim epoch superseded question'
      WHERE request_id=? AND kind IN ('blocker','wait') AND state IN ('pending','failed')
        AND CASE WHEN json_valid(body) THEN
          json_type(body,'$.note')='text' AND json_type(body,'$.epoch')='integer'
          AND json_type(body,'$.owner_note_seq')='integer'
          AND json_extract(body,'$.epoch')>=1
          AND json_extract(body,'$.epoch')<(SELECT epoch FROM claims WHERE request_id=? AND claim_id=?)
        ELSE 0 END`).run(id,id,claimId);
    // Nothing of an ended attempt carries over, however late the claim: only a checkout held by a claim of this attempt and
    // uploads made in it move. The ended attempt's checkout is set aside at the move, and its uploads stay with it as evidence.
    const work=this.attemptWork(id), floor=sameJobAttempts.attemptFloor(this.db,id);
    // The worktree is not an artifact: it is mutable working state. A claim that continues the work takes it along; one that
    // starts over leaves it with the claim that made it, and the Workspace sets it aside.
    const over=startsOver(this.db.prepare('SELECT claimant,worker FROM claims WHERE request_id=? AND claim_id=?').get(id,claimId));
    const held=this.db.prepare('SELECT claim_id FROM workspaces WHERE request_id=?').get(id);
    if(held&&over) this.afterCommit(()=>this.onAttemptEnded?.(id));
    else if(held&&work.has(held.claim_id)) this.db.prepare('UPDATE workspaces SET claim_id=? WHERE request_id=?').run(claimId,id);
    // An ended attempt's upload names are free for the next worker.
    if(floor) this.db.prepare("UPDATE artifacts SET client_artifact_id=NULL WHERE request_id=? AND kind='upload' AND origin_epoch<=?").run(id,floor);
    // Release only mutable alias heads; immutable upload history and old bytes stay.
    this.db.prepare('DELETE FROM artifact_journal_heads WHERE job=? AND sealed=0 AND origin_claim<>?').run(id,claimId);
    this.db.prepare("UPDATE artifacts SET client_artifact_id=NULL WHERE request_id=? AND kind='upload' AND claim_id<>? AND NOT (sealed=1 AND sha256 IS NOT NULL)").run(id,claimId);
    this.db.prepare("UPDATE artifacts SET claim_id=? WHERE request_id=? AND kind='upload' AND sealed=1 AND sha256 IS NOT NULL AND (?=0 OR origin_epoch>?)")
      .run(claimId,id,floor,floor);
  }
  // Sealed uploads of an assignment. inherited is true when an earlier epoch created the upload and a later claim now holds it.
  sealedUploads(id,{clientIds=false}={}) {
    const epoch=this.db.prepare('SELECT epoch FROM claims WHERE request_id=?').get(id)?.epoch??null;
    const floor=sameJobAttempts.attemptFloor(this.db,id);
    return this.db.prepare(`SELECT ${clientIds?'COALESCE(client_artifact_id,id)':'id'} id,size,sha256,origin_claim_id,origin_epoch FROM artifacts WHERE request_id=? AND kind='upload' AND sealed=1`).all(id)
      .filter(r=>!floor||r.origin_epoch>floor)
      .map(r=>({...r,inherited:r.origin_epoch!==null&&epoch!==null&&r.origin_epoch<epoch}));
  }
  // Claimed assignments of this subject with owner notes the claimant has not yet read through get or claim.
  attention(subject,worker,generation,resumable=new Set()) {
    requirePollGeneration(generation);
    return this.db.prepare(`SELECT c.*,count(n.sequence) note_count FROM assignments a CROSS JOIN claims c USING(request_id) JOIN owner_notes n ON n.request_id=c.request_id AND n.sequence>c.last_seen_note_seq
      WHERE c.subject=? AND c.worker=? AND a.status='claimed' AND c.state='active' GROUP BY c.request_id ORDER BY min(n.sequence)`).all(subject,worker)
      // Poll hints cannot name a claim from another credential or an expired
      // claim that this very poll cannot offer for continuation.
      .filter(claim=>claimGeneration(claim)===generation&&
        (!this.leaseExpired(claim)||resumable.has(claim.request_id))&&this.mayAct(worker,claim.request_id))
      .map(({request_id,note_count})=>({request_id,note_count:Number(note_count)}));
  }
  denialNotes() {
    const cursor=name=>this.db.prepare('SELECT value FROM alert_cursors WHERE name=?').get(name).value;
    const progress=this.db.prepare('SELECT id,note text FROM progress WHERE id>? ORDER BY id').all(cursor('denial_progress'));
    const reports=this.db.prepare('SELECT rowid id,summary text FROM reports WHERE rowid>? ORDER BY rowid').all(cursor('denial_report'));
    return {matches:[...progress,...reports].filter(x=>denialPattern.test(x.text)).map(x=>x.text),progressMax:progress.at(-1)?.id,reportMax:reports.at(-1)?.id};
  }
  ackDenialNotes({progressMax,reportMax}) {
    const set=this.db.prepare('UPDATE alert_cursors SET value=? WHERE name=?');
    if(progressMax!==undefined) set.run(progressMax,'denial_progress');
    if(reportMax!==undefined) set.run(reportMax,'denial_report');
  }
  recordOrdinaryRewakeCapacity({worker,subject,connectionId,freeLanes,accepting}) {
    if(worker!=='dot'||typeof connectionId!=='string'||!connectionId||!Number.isInteger(freeLanes)||freeLanes<0)return;
    const now=this.nowMs();
    this.db.prepare(`INSERT INTO ordinary_rewake_capacity VALUES(?,?,?,?,?)
      ON CONFLICT(worker,subject,connection_id) DO UPDATE SET observed_at=excluded.observed_at,free_lanes=excluded.free_lanes`)
      .run(worker,subject,connectionId,now,accepting?freeLanes:0);
    this.db.prepare('DELETE FROM ordinary_rewake_capacity WHERE observed_at<?').run(now-300_000);
  }
  // This built-in callback route may start one run per named assignment.
  namedWakeSubscription(sub) {
    return !this.workers.legacy&&sub?.worker==='dot'&&this.subscriptionConnection(sub)?.builtin===true;
  }
  ordinaryRewake(sub,id) {
    return sub?.worker==='dot'&&!!sub.connection&&!this.isProtocolJob(id)&&
      this.db.prepare("SELECT 1 FROM assignments WHERE request_id=? AND owner_hash IS NOT NULL AND (? OR (caller_waiting=1 AND priority='normal'))")
        .get(id,Number(this.namedWakeSubscription(sub)));
  }
  ordinaryWakeCredit(sub,id,limits) {
    const connection=this.subscriptionConnection(sub);
    const now=this.nowMs(), cadence=Math.max(60_000,limits.rewakeMs??defaultRedeliveryLimits.rewakeMs);
    const observed=this.db.prepare('SELECT observed_at,free_lanes FROM ordinary_rewake_capacity WHERE worker=? AND subject=? AND connection_id=?')
      .get(sub.worker,sub.principal,connection?.connection_id??'');
    if(!connection?.connection_id||observed?.observed_at>now)return 0;
    const recent=observed&&now-observed.observed_at<=Math.min(300_000,cadence+60_000);
    if(this.claimGapRemainingMs(id,sub.principal,sub.worker)>0)return 0;
    const lanes=this.subscriptionFreeLanes(sub,limits.laneCapacity??6,undefined,id);
    const service=this.workerClaimGapMs(sub.worker)>0?Math.min(lanes,1):lanes;
    // A current worker declaration and service allowance are independent ceilings.
    return recent?Math.min(observed.free_lanes,service):service;
  }
  ordinaryRewakeEligible(sub,id,limits=this.limits,options={}) {
    return this.ordinaryRewakeGate(sub,id,limits,options)===null;
  }
  // Why an ordinary re-wake must not be issued now, or null when it may.
  // Status reports this next to eligible_not_woken so a dispatch gap names
  // its gate instead of only counting the symptom.
  ordinaryRewakeGate(sub,id,limits=this.limits,{eventId=null}={}) {
    if(!this.subscriptionActive(sub))return 'subscription_inactive';
    if(this.holdingBreak(sub.worker))return 'worker_break';
    if(this.ordinaryWakeCredit(sub,id,limits)<=0)return 'no_wake_credit';
    const now=this.nowMs(), cadence=Math.max(60_000,limits.rewakeMs??defaultRedeliveryLimits.rewakeMs);
    const assignment=this.db.prepare("SELECT payload,execution FROM assignments WHERE request_id=? AND status='queued' AND cancelled_at IS NULL").get(id);
    if(!assignment)return 'not_queued';
    if(this.diskBuildHold(sub.worker,JSON.parse(assignment.payload)))return 'worker_low_disk';
    if(this.db.prepare('SELECT 1 FROM destination_blocks WHERE request_id=?').get(id))return 'destination_blocked';
    if(this.namedWakeSubscription(sub)&&!this.repositoryOfferReady(JSON.parse(assignment.payload),sub.worker))return 'repository_not_ready';
    const approved=this.destinationApproval(id);
    if(approved){
      let current;
      try {current=this.destinationSnapshot(sub.worker,assignment.execution,JSON.parse(assignment.payload),{required:true});}catch{return 'destination_approval_changed';}
      if(current?.revision!==approved.revision||current.policy?.allowed!==true)return 'destination_approval_changed';
    }
    const earlier=this.db.prepare(`SELECT state,last_error,attempt_id,attempt_started_at,created_at FROM notifications
      WHERE request_id=? AND subscription_id=? AND wake_kind IN ('submit','rewake') AND id IS NOT ?
      ORDER BY rowid DESC LIMIT 1`).get(id,sub.id,eventId);
    // Older submit notifications could name a different job. An unresolved
    // callback still fences that named job after upgrading.
    if(this.namedWakeSubscription(sub)&&this.db.prepare(`SELECT 1 FROM notifications
      WHERE subscription_id=? AND request_id<>? AND wake_kind IN ('submit','rewake')
        AND state IN ('pending','sending','failed','uncertain','uncertain_terminal')
        AND CASE WHEN json_valid(body) THEN json_extract(body,'$.data.request_id') END=? LIMIT 1`).get(sub.id,id,id))return 'unresolved_named_wake';
    // New generations normally require a positive result for the earlier
    // transport. A job requeued after its claim lease expired (or its run
    // cap ended) is the exception: it was claimed, so a worker demonstrably
    // had it, and requiring a prior delivered wake deadlocked it forever
    // when the original submit wake was pending/failed or never sent.
    // A wake dropped before any send attempt is the other exception: retired
    // by retireUnsentWakes, or found stale by startAttempt ('re-wake not
    // sent: ...'). It never reached a worker, so it fences nothing; otherwise
    // a job whose next wake was not queued (released or handed back while the
    // subscription could not take a wake, or a re-wake dropped during a
    // capacity hold) would never be woken again. Cadence still runs from the
    // dropped row, so this cannot churn a new wake every tick; next_due_at
    // and wake credit still apply.
    const requeued=this.db.prepare(`SELECT abandoned_at FROM claims WHERE request_id=? AND state='abandoned'
      AND (abandon_reason LIKE 'lease_expired%' OR abandon_reason LIKE 'silent:%' OR abandon_reason='run_cap_ended')`).get(id);
    const droppedUnsent=earlier?.state==='suppressed'&&earlier.attempt_id==null&&
      (earlier.last_error===unsentWakeRetired||earlier.last_error?.startsWith('re-wake not sent: '));
    if(earlier?.state!=='delivered'&&!requeued&&!droppedUnsent)return 'prior_wake_not_delivered';
    const previous=Date.parse(earlier?.attempt_started_at??earlier?.created_at??requeued?.abandoned_at??'');
    if(!Number.isFinite(previous)||now-previous<cadence)return 'rewake_cadence';
    if(!eventId){
      const prior=this.db.prepare('SELECT next_due_at FROM assignment_reannouncements WHERE request_id=? AND subscription_id=?').get(id,sub.id);
      if((prior?.next_due_at??0)>now)return 'next_due_at';
    }
    return null;
  }
  ordinaryRewakeStatus() {
    const recent=iso(this.nowMs()-24*HOUR);
    // Re-wake rows are sparse; use them as the outer loop rather than reading every job of the default worker.
    const summary=this.db.prepare(`SELECT count(*) subscriptions_with_intent,coalesce(sum(r.count),0) generations_for_retained_jobs,
      max(r.last_announced_at) last_intent_at
      FROM assignment_reannouncements r CROSS JOIN assignments a ON a.request_id=r.request_id WHERE a.target_worker='dot' AND a.caller_waiting=1`).get();
    // The repeated wake_kind term lets SQLite use notifications_wake_latest and read only the last day (see RECENT_NAMED_WAKES_SQL).
    const rows=this.db.prepare(`SELECT n.state,count(*) n FROM assignment_reannouncements r
      CROSS JOIN notifications n ON n.request_id=r.request_id AND n.subscription_id=r.subscription_id
      CROSS JOIN assignments a ON a.request_id=r.request_id
      WHERE a.target_worker='dot' AND a.caller_waiting=1 AND n.wake_kind='rewake' AND n.wake_kind IN ('submit','rewake') AND n.created_at>=? GROUP BY n.state`).all(recent);
    // Delay includes delivered re-wakes for all workers and does not filter caller_waiting.
    // Correlate by request before examining claim rows. Unary + keeps the type/at index out of this lookup.
    const hops=this.db.prepare(`SELECT created_at,claim_at FROM (
      SELECT n.created_at,(SELECT min(l.at) FROM lifecycle_events l
        WHERE l.request_id=n.request_id AND +l.type='claimed' AND l.source='live' AND l.at>=n.created_at) claim_at
      FROM assignment_reannouncements r
      CROSS JOIN notifications n ON n.request_id=r.request_id AND n.subscription_id=r.subscription_id
      WHERE n.wake_kind='rewake' AND n.wake_kind IN ('submit','rewake') AND n.created_at>=? AND n.state='delivered') WHERE claim_at IS NOT NULL`).all(recent);
    const delays=hops.map(r=>Date.parse(r.claim_at)-Date.parse(r.created_at)).sort((a,b)=>a-b);
    return {...summary,wake_states_24h:Object.fromEntries(rows.map(r=>[r.state,r.n])),
      claim_delay_24h:{basis:'same_request_after_callback_intent',causal:false,observed:delays.length,p50_ms:delays.length?delays[Math.ceil(delays.length/2)-1]:null}};
  }
  // A wake whose job left the queue (claimed, finished, cancelled) before it
  // was ever sent offers nothing, and due() may skip it forever. Left pending, it
  // counted as an in-flight wake below and held the wave full, so no re-wake was
  // issued for that subscription again. A submit wake can name the queue head
  // rather than its own job; due() offers the named job, so either job leaving
  // the queue strands the row. Only never-attempted rows are retired: nothing
  // about their delivery is unknown, and ordinaryRewakeGate does not let a
  // retired row fence the job's next wake. Scoped to one subscription so the
  // per-tick scan uses notifications_wake_gate; it runs before the hold checks
  // so a held subscription's stale rows do not fence or dedupe its next wake.
  retireUnsentWakes(subscriptionId) {
    return this.db.prepare(`UPDATE notifications SET state='suppressed',last_error=?
      WHERE subscription_id=? AND wake_kind IN ('submit','rewake') AND state='pending' AND kind='event' AND attempt_id IS NULL AND attempts=0
        AND EXISTS(SELECT 1 FROM assignments a WHERE a.status<>'queued' AND a.request_id IN
          (notifications.request_id,CASE WHEN json_valid(notifications.body) THEN json_extract(notifications.body,'$.data.request_id') END))`).run(unsentWakeRetired,subscriptionId).changes;
  }
  // Delivered wakes since this worker's last call: when the first was sent and how many there were, or null when it answered.
  // "Delivered" only says that the address took the message, never that an agent started.
  unansweredWakes(worker,{count=true}={}) {
    const since=this.db.prepare('SELECT max(last_call_at) at FROM worker_activity WHERE worker=?').get(worker).at??'';
    let first=null,total=0;
    for(const {id} of this.db.prepare('SELECT id FROM subscriptions WHERE worker=?').all(worker)) {
      // One subscription at a time, and the repeated wake_kind term, so that notifications_wake_time serves it on every tick.
      const at=this.db.prepare(`SELECT COALESCE(attempt_started_at,created_at) at FROM notifications WHERE ${UNANSWERED_WAKES} ORDER BY COALESCE(attempt_started_at,created_at) LIMIT 1`).get(id,since)?.at;
      if(!at)continue;
      if(!first||at<first)first=at;
      if(count)total+=this.db.prepare(`SELECT count(*) n FROM notifications WHERE ${UNANSWERED_WAKES}`).get(id,since).n;
    }
    return first?{since:first,...(count?{count:total}:{})}:null;
  }
  // The same, once the first of them is old enough to have been answered.
  quietWorker(worker,now=this.nowMs()) {
    const open=this.unansweredWakes(worker);
    return open&&now-Date.parse(open.since)>=QUIET_AFTER_MS?open:null;
  }
  // How long to wait between two re-wakes of a worker that does not answer. Null: the usual cadence. The gap grows with the
  // silence and stops growing at QUIET_REWAKE_MAX_MS, so that a worker that only a wake can bring back is never left alone.
  // Its next call ends the silence, and a new job still sends its own wake at once.
  quietRewakeGap(worker,now=this.nowMs(),rewakeMs=this.limits.rewakeMs??defaultRedeliveryLimits.rewakeMs) {
    const since=this.unansweredWakes(worker,{count:false})?.since;
    const silence=since?now-Date.parse(since):0;
    return silence<QUIET_AFTER_MS?null:Math.max(rewakeMs,Math.min(QUIET_REWAKE_MAX_MS,silence/4));
  }
  // Each cadence can offer one distinct job per free lane on a named callback
  // route, or one queue-head notification on other routes. In-flight sends
  // count toward the wave. Re-wakes still require each job's prior delivery
  // evidence and startAttempt checks current eligibility again before sending.
  reannounceQueued(limits=this.limits) { return this.transaction(() => {
    for(const {worker} of this.db.prepare('SELECT worker FROM admission_reservations').all()) {
      if(!this.admissionReservation(worker)) {
        this.db.prepare('DELETE FROM admission_reservations WHERE worker=?').run(worker);
        this.laneFreed();
      }
    }
    // A lane freed since the last tick (laneFreed) waives the rewakeMs cadence once; every other gate below still applies.
    const dispatchNow=this.dispatchWake; this.dispatchWake=false;
    if (this.paused()||!this.db.prepare("SELECT 1 FROM assignments WHERE status='queued'").get()) return {announced:0};
    const now=this.nowMs(), rewakeMs=dispatchNow?0:limits.rewakeMs??defaultRedeliveryLimits.rewakeMs;
    // During an owner-confirmed usage break the only re-wake is one probe every breakProbeMs (first one breakProbeMs after
    // since). An inferred break is silence, not evidence, so it does not pace re-wakes.
    const probed=new Set();
    let probe=false,heldBreak=false,heldCapacity=false;
    const outstanding=this.db.prepare("SELECT count(*) n FROM notifications WHERE subscription_id=? AND state IN ('pending','sending','failed') AND wake_kind IN ('submit','rewake')");
    const recentNamedWakes=this.db.prepare(RECENT_NAMED_WAKES_SQL);
    const lastWake=this.db.prepare(`SELECT max(at) at FROM (SELECT max(COALESCE(attempt_started_at,created_at)) at FROM notifications WHERE subscription_id=?1 AND state='delivered' AND wake_kind IN ('submit','rewake','owner_note')
      UNION ALL SELECT max(COALESCE(attempt_started_at,created_at)) FROM notifications WHERE subscription_id=?1 AND state='sending' AND wake_kind IN ('submit','rewake','owner_note'))`);
    let announced=0;
    for (const sub of this.activeSubscriptions()) {
      this.retireUnsentWakes(sub.id);
      if(this.capacityHoldUntil(sub.worker)) {heldCapacity=true;continue;}
      const brk=this.holdingBreak(sub.worker);
      if(brk&&(probed.has(sub.worker)||now-Date.parse(brk.last_probe_at??brk.since)<(limits.breakProbeMs??defaultRedeliveryLimits.breakProbeMs))) {heldBreak=true;continue;}
      const named=this.namedWakeSubscription(sub)&&!brk;
      let issued=outstanding.get(sub.id).n;
      const reservedId=this.admissionReservation(sub.worker)?.request_id??null;
      // A worker that does not answer gets one re-wake for all its jobs, at growing gaps (a freed lane does not waive them).
      const quietGap=brk?null:this.quietRewakeGap(sub.worker,now,limits.rewakeMs);
      if(quietGap){const last=lastWake.get(sub.id).at;if(last&&now-Date.parse(last)<quietGap)continue;}
      const waveCredit=Math.min(quietGap?1:Infinity,named?this.ordinaryWakeCredit(sub,reservedId,limits):1);
      if(named) {
        // A callback for another job must not reset the entire worker's refill window.
        // Already-delivered, still-queued wakes consume one opportunity until their cadence expires.
        const cadence=Math.max(60_000,limits.rewakeMs??defaultRedeliveryLimits.rewakeMs);
        issued+=recentNamedWakes.get(sub.id,iso(now-cadence)).n;
      } else {
        const last=lastWake.get(sub.id).at;
        if(last&&rewakeMs&&now-Date.parse(last)<rewakeMs) continue;
      }
      if(issued>=waveCredit)continue;
      const eligible=this.rewakeCandidates(sub.id,limits);
      for(const selected of eligible) {
        if(issued>=waveCredit)break;
        const id=selected.request_id,strict=this.ordinaryRewake(sub,id);
        const credit=named&&strict?this.ordinaryWakeCredit(sub,id,limits):1;
        if(issued>=credit||this.subscriptionFreeLanes(sub,limits.laneCapacity??6,undefined,id)<=0||
            (strict&&!this.ordinaryRewakeEligible(sub,id,limits)))continue;
        const title=named&&strict?null:this.queueHeadTitle(
          selected===eligible[0]?eligible:[selected,...eligible.filter(row=>row!==selected)],
          this.subscriptionFreeLanes(sub,limits.laneCapacity??6));
        const eventId=this.queueEvent(id,sub,true,title,'rewake');
        if(!eventId)continue;
        if(strict)this.db.prepare(`INSERT INTO assignment_reannouncements(request_id,subscription_id,count,last_announced_at,next_due_at)
          VALUES(?,?,1,?,?) ON CONFLICT(request_id,subscription_id) DO UPDATE SET
          count=count+1,last_announced_at=excluded.last_announced_at,next_due_at=excluded.next_due_at`)
          .run(id,sub.id,this.stamp(),now+Math.max(60_000,limits.rewakeMs??defaultRedeliveryLimits.rewakeMs));
        issued++;
        announced++;
        if(brk) {
          const table=brk.id<0?'scoped_worker_breaks':'worker_breaks';
          this.db.prepare(`UPDATE ${table} SET last_probe_at=? WHERE id=?`).run(this.stamp(),Math.abs(brk.id));
          probed.add(sub.worker); probe=true;
        }
        if(!named||!strict)break;
      }
    }
    return {announced,...(probe?{probe:true}:{}),...(!announced&&heldBreak?{worker_break:true}:{}),...(!announced&&heldCapacity?{capacity_denied:true}:{})};
  }); }
  // Queued items a re-wake may name, in list_pending order: no uncertain or sending owner delivery (never re-wake those),
  // the latest assignment wake (submit or rewake; owner notes and messages do not count) for this subscription not rejected
  // by the callback with HTTP 410 or 413 (terminal), and, once queued rewakeWindowMs or longer, no wake delivered or sending
  // for the item in the last rewakeStaleMs (a backoff: a stale item stays eligible but is re-woken rarely).
  rewakeCandidates(subscriptionId,limits=this.limits) {
    const now=this.nowMs(), windowMs=limits.rewakeWindowMs??defaultRedeliveryLimits.rewakeWindowMs, staleMs=limits.rewakeStaleMs??defaultRedeliveryLimits.rewakeStaleMs;
    const latest=this.db.prepare("SELECT state,last_error FROM notifications WHERE request_id=? AND subscription_id=? AND wake_kind IN ('submit','rewake') ORDER BY created_at DESC, rowid DESC LIMIT 1");
    const lastSent=this.db.prepare("SELECT max(COALESCE(attempt_started_at,created_at)) at FROM notifications WHERE request_id=? AND subscription_id=? AND state IN ('delivered','sending') AND wake_kind IN ('submit','rewake')");
    const sub=this.db.prepare('SELECT * FROM subscriptions WHERE id=?').get(subscriptionId);
    if(!sub||!this.subscriptionVisible(sub)) return [];
    const breaks=this.breakIntervals(sub.worker);
    const denied=new Set(this.workers.legacy?this.deniedQueued(sub.worker).map(d=>d.request_id):[]);
    const reservedId=this.admissionReservation(sub.worker)?.request_id;
    // rel91: a re-wake names only work this worker's claim would grant now (offerRefusals, judged in the chooser's order).
    const rows=this.queuedRows().filter(row=>this.mayAct(sub.worker,row.request_id)&&!denied.has(row.request_id)&&!this.uncertainDeliveries(row.request_id));
    const refused=this.offerRefusals(rows.map(row=>({kind:'assignment',request_id:row.request_id})),sub.worker);
    return rows.filter(row=>{
      if(refused.has(row.request_id)) return false;
      const event=latest.get(row.request_id,subscriptionId);
      if(event?.state==='suppressed'&&/^HTTP 41[03]$/.test(event.last_error??'')) return false;
      // Named, ordinary jobs already have a per-job cadence and prior-delivery check at issuance and send.
      if(this.namedWakeSubscription(sub)&&this.ordinaryRewake(sub,row.request_id)) return true;
      if(this.queuedAgeMs(row.queued_at,now,breaks)<windowMs) return true;
      const sent=lastSent.get(row.request_id,subscriptionId).at;
      return !sent||now-Date.parse(sent)>=staleMs;
    }).sort((a,b)=>Number(b.request_id===reservedId)-Number(a.request_id===reservedId));
  }
  // Why a queued re-wake must not be sent now, or null. Its eligibility was decided when it was queued; drain may send it
  // later, after the head was claimed, a delivery for it turned uncertain or the last free lane filled.
  rewakeStale(row) {
    const sub=this.db.prepare("SELECT * FROM subscriptions WHERE id=? AND state='active' AND expires_at>?").get(row.subscription_id,this.stamp());
    if(!sub||!this.subscriptionVisible(sub)) return 'subscription inactive';
    if(this.subscriptionFreeLanes(sub,undefined,undefined,row.request_id)<=0) return 'no free lane';
    if(this.capacityHoldUntil(sub.worker)) return 'the worker reported a capacity denial; waiting for a slot';
    if(!this.rewakeCandidates(row.subscription_id).some(x=>x.request_id===row.request_id)) return 'head no longer eligible';
    if(this.ordinaryRewake(sub,row.request_id)&&!this.ordinaryRewakeEligible(sub,row.request_id,this.limits,{eventId:row.id}))
      return 'original delivery or current capacity is not verified';
    return null;
  }
  subscribe(id, url, secret, expires, principal='local-principal',worker='dot',connection=null) {
    const old=this.db.prepare('SELECT * FROM subscriptions WHERE id=?').get(id);
    if(old&&old.worker!==worker) throw new Error('subscription worker conflict');
    if(connection&&resolveWorker(this.workers,connection)!==worker) throw new Error('subscription connection conflict');
    if(connection?.builtin&&(!this.connectionIsLive||!this.connectionIsLive(connection.connection_id))) throw new Error('subscription connection inactive');
    const recordedConnection=connection?JSON.stringify(canonical(connection)):null;
    const replacing=old&&(old.connection?JSON.stringify(canonical(this.subscriptionConnection(old))):null)!==recordedConnection;
    if(replacing&&(!connection||old.principal!==principal||old.url!==url)) throw new Error('subscription identity conflict');
    if (old && this.subscriptionSecret(old)!==secret) {
      // A verified connection replacement suppresses pending/failed old-key events in the same
      // transaction below, so they cannot block recovery with a fresh secret. A sending event's
      // receipt is still unknown: rotation stays blocked until that attempt settles.
      const pending=this.db.prepare(`SELECT count(*) n FROM notifications WHERE subscription_id=? AND state IN (${replacing?"'sending'":"'pending','sending','failed'"})`).get(id).n;
      if (pending) {
        this.db.prepare('UPDATE subscriptions SET rotation_blocked=1 WHERE id=?').run(id);
        throw Object.assign(new Error('signing_key_rotation_blocked'), { pending });
      }
    }
    return this.transaction(() => {
    if(old) this.releaseSubscriptionReservation(id);
    if(replacing) {
      // A verified re-subscribe creates a new row for the same worker, never updates an immutable connection.
      // Retire unsent events before replaying the queue for the new connection under the stable subscription ID.
      // A sending event is not retired: its receipt is unknown, queueEvent dedupes against it, and
      // finishAttempt can still record the outcome before any retry is queued.
      this.db.prepare("UPDATE notifications SET state='suppressed',last_error='subscription connection replaced' WHERE subscription_id=? AND state IN ('pending','failed')").run(id);
      this.db.prepare('DELETE FROM assignment_reannouncements WHERE subscription_id=?').run(id);
      this.db.prepare('DELETE FROM subscriptions WHERE id=?').run(id);
    }
    this.db.prepare(`INSERT INTO subscriptions(id,principal,url,args,secret,expires_at,verified_at,state,rotation_blocked,worker,connection) VALUES(?,? ,?,'{}',?,?,?,'active',0,?,?)
      ON CONFLICT(id) DO UPDATE SET secret=excluded.secret,expires_at=excluded.expires_at,verified_at=excluded.verified_at,state='active',auth_failures=0,rotation_blocked=0`).run(id,principal,url,this.sealSubscription(id, 'secret', secret),expires,this.stamp(),worker,recordedConnection === null ? null : this.sealSubscription(id, 'connection', recordedConnection));
    const queued=this.db.prepare(`SELECT request_id FROM assignments WHERE status='queued' AND NOT ${PARKED_SQL('assignments')} ORDER BY created_at`).all();
    for (const row of queued) if(!this.uncertainDeliveries(row.request_id)) this.queueEvent(row.request_id,{id},true);
    for (const row of this.db.prepare("SELECT message_id,preview FROM messages WHERE status='pending' ORDER BY created_at").all()) {
      const existing=this.db.prepare("SELECT 1 FROM notifications WHERE message_id=? AND subscription_id=? AND state IN ('pending','sending','failed','delivered')").get(row.message_id,id);
      if(!existing) this.queueMessageEvent(row.message_id,row.preview,{id});
    }
    refreshWorkerMode(this.db,worker,this.nowMs());
  }); }
  unsubscribe(id) { return this.transaction(() => {
    this.releaseSubscriptionReservation(id);
    this.db.prepare("UPDATE subscriptions SET state='revoked' WHERE id=?").run(id);
    this.db.prepare("UPDATE notifications SET state='suppressed',last_error='subscription revoked' WHERE subscription_id=? AND state IN ('pending','failed')").run(id);
  }); }
  stopUnprovedView(claim) {
    const hold=claim.state==='active'?this.stopUnprovedHold(claim.request_id,claim.claim_id):null;
    const abandoned=hold?.reason?.startsWith(`${OWNER_ABANDON_HOLD}:`);
    return hold&&abandoned?{stop_unproved:{epoch:hold.epoch,held_at:hold.held_at,reason:hold.reason,fence_refused:hold.fence_refused,
      meaning:'The owner abandoned this run and the bridge has no proof it stopped: it may still act outside this bridge (see fence_refused). Its grant has ended and it cannot take the job back. The job and its lane stay held and are not offered to another run.',
      remedy:(this.isProtocolJob(claim.request_id)
        ?'The job is requeued and its lane freed when a stop observer enrolled for this run reports that it stopped (observe_stop). '
        :'The job is requeued and its lane freed when stop proof for the run is recorded (the abandoned run cannot release it), or when the old epoch is fenced with no outside effect (for example, after the write tools in fence_refused are revoked, but only when the epoch was never exposed to those tools; an exposed epoch stays held after revocation, and that release is not stop proof). ')+
        'Retiring this charge ends the job and frees only its lane; it does not prove the old run stopped. Inspect the held charge with dalan retire list (the retirement policy is off by default; see dalan retire policy show). Running dalan abandon again does not retire it (it is refused as generation_required); retire with dalan retire decide REVIEW_ID --generation N. Then submit a new job for any further work.'}}
    :hold?{stop_unproved:{epoch:hold.epoch,held_at:hold.held_at,reason:hold.reason,fence_refused:hold.fence_refused,
      meaning:'This run went quiet and the bridge has no proof it stopped: it may still act outside this bridge (see fence_refused). The job stays with it and is not offered to another run.',
      remedy:'The job is freed when the run comes back or releases it, when stop proof for it is recorded, or when the old epoch is fenced with no outside effect (for example, after the write tools in fence_refused are revoked, but only when the epoch was never exposed to those tools; an exposed epoch stays held after revocation, and that release is not stop proof). Retiring this charge ends the job and frees only its lane; it does not prove the old run stopped. Inspect the held charge with dalan retire list (the retirement policy is off by default; see dalan retire policy show). A plain dalan abandon does not retire it (it is refused as generation_required); retire with dalan retire decide REVIEW_ID --generation N. Then submit a new job for any further work. '+Store.cancelLaneWords(this.heldLaneFreesAlone(hold))}}:{};
  }
  // Authorization stays with the caller's existing owner/claim checks. Workspace
  // and finish need assignment state, not the activity/report projections.
  assignmentMetadata(id) {
    const a=this.db.prepare('SELECT request_id,payload,status,cancelled_at,cancelled_reason,execution,review,target_worker FROM assignments WHERE request_id=?').get(id);
    if(!a) {
      const work=this.pullQueue.row(id);
      if(work)return this.pullQueue.project(work);
      throw new Error('assignment not found');
    }
    this.assertProtocolAvailable(id);
    const {payload,review,...fields}=a;
    return {...fields,cancelled_reason:a.cancelled_reason??null,assignment:JSON.parse(payload),review:!!review};
  }
  attemptWork(id) { return sameJobAttempts.attemptWork(this.db,id); }
  forNextWorker(response) { return sameJobAttempts.forNextWorker(this,response); }
  // nextWorker: the reader is the worker a moved job passed to.
  progressPage(id,before=null,{nextWorker=false}={}) {
    const limit=32,maxNoteBytes=16384;
    const invalid=()=>Object.assign(new Error('Invalid progress history cursor.'),{code:'invalid_progress_cursor'});
    if(before!==null&&(typeof before!=='string'||!/^[1-9][0-9]{0,18}$/.test(before)||
      !this.db.prepare('SELECT 1 FROM progress WHERE request_id=? AND id=?').get(id,before)))throw invalid();
    // Select the latest bounded slice by indexed row id. Preserve the prior
    // chronological order within each page and the prior acknowledgment shape.
    const rows=this.db.prepare(`SELECT CAST(p.id AS TEXT) AS cursor,
      substr(CAST(p.note AS BLOB),1,?) note_bytes,p.created_at,p.worker,p.source,m.message_id
      FROM progress p LEFT JOIN work_messages m ON m.progress_id=p.id
      WHERE p.request_id=? ${before===null?'':'AND p.id<?'} ORDER BY p.id DESC LIMIT ?`)
      .all(maxNoteBytes+1,id,...(before===null?[]:[before]),limit+1);
    const more=rows.length>limit;
    if(more)rows.pop();
    const next_before=more?rows.at(-1).cursor:null;
    let truncated_count=0;
    const earlier=nextWorker?sameJobAttempts.earlierWorkers(this.db,id):null;
    const progress=rows.reverse().map(({note_bytes,created_at,worker,source,message_id})=>{
      const truncated=note_bytes.length>maxNoteBytes;
      let end=note_bytes.length;
      if(truncated) {
        truncated_count++;
        end=maxNoteBytes;
        while(end>0&&(note_bytes[end]&0xC0)===0x80)end--;
      }
      let note=Buffer.from(note_bytes.buffer,note_bytes.byteOffset,end).toString('utf8');
      // Without the command or folder that holds what that worker changed: that is for the sender.
      if(earlier?.has(worker)) note=`From the worker before you: ${note.startsWith('[bridge] Set aside:')?note.replace(/ (?:Read it with: |Its files are in )[\s\S]*$/,''):note}`;
      const event={note,created_at,...(source==='dalan'?{source}:{}),...(truncated?{note_truncated:true}:{})};
      return message_id===null?event:{...event,kind:'ack_message',message_id,acknowledged_by_worker:worker};
    });
    const total_count=this.db.prepare('SELECT count(*) n FROM progress WHERE request_id=?').get(id).n;
    return {progress,progress_history:{total_count,returned_count:progress.length,truncated_count,has_more:more,next_before}};
  }
  ownerProgressHistory(id,token,before=null) {
    this.owner(id,token);
    const a=this.assignmentMetadata(id);
    if(this.requesterResultStatus(id,a.status)==='checking')return {request_id:id,status:'checking'};
    return {request_id:id,...this.progressPage(id,before)};
  }
  get(id) {
    const a=this.db.prepare('SELECT * FROM assignments WHERE request_id=?').get(id); if(!a) { const work=this.pullQueue.row(id);if(work)return this.pullQueue.project(work);throw new Error('assignment not found'); }
    this.assertProtocolAvailable(id);
    const claimRow=this.db.prepare('SELECT * FROM claims WHERE request_id=?').get(id);
    const claim=claimRow&&(({acquisition_id,tool_calls,last_tool,last_tool_at,last_tool_error,first_workspace_tool_at,destination_revision,lease_renewed_at,run_timeout_ms,run_cap_monotonic_ms,run_cap_boot_id,run_cap_deadline_at,run_cap_exchange,...rest})=>({...rest,...(run_timeout_ms==null?{}:{
      run_deadline_at:iso(Date.parse(rest.claimed_at)+run_timeout_ms),heartbeat_interval_ms:Math.max(1,Math.floor(this.claimLeaseMs(rest)/3))
    }),...(run_cap_deadline_at?{run_cap_deadline_at}:{}),...(destination_revision?{destination_revision}:{}),lease_expires_at:this.leaseExpiresAt(claimRow),activity:Store.toolActivity(claimRow),...this.transportSessionEnd(rest.transport_session_id),...this.stopUnprovedView(claimRow)}))(claimRow);
    const report=this.db.prepare('SELECT * FROM reports WHERE request_id=?').get(id);
    if(report?.workspace_evidence) report.workspace_evidence=JSON.parse(report.workspace_evidence);
    if(report?.outcome===PROVIDER_REFUSAL) report.failure_type='provider_refusal';
    else if(report?.failure_type==null&&report) delete report.failure_type;
    if(report?.outcome==='blocked') report.blocked_reason=blockedReportReason(report.summary);
    const notice=report&&(sameJobAttempts.usedUpNotice(this,id,report)??sameJobAttempts.refusalNotice(id,report,
      report.outcome===PROVIDER_REFUSAL&&reportedRefusalKind(report.summary,report.result)==='execution_risk'));
    if(notice) report.refusal_notice=notice;
    const refusedLate=report&&sameJobAttempts.lateRefusalNotice(this.db,id);
    if(refusedLate) report.refusal_notice=[report.refusal_notice,refusedLate].filter(Boolean).join(' ');
    // Existing report prose is the worker's statement; delegated facts below are generated separately by the bridge.
    if(report) { report.trust=TRUST.worker; Object.assign(report,Store.resultAuthority(!!report.late)); }
    if(report) {
      this.settleDelegatedLanding(id);
      const delegated = readDelegatedResult(this.db,report.receipt_id);
      if(delegated) {
        const requirements=publicFrozenRequirements(readFrozenRequirements(this.db,id),readFrozenPublication(this.db,id),readFrozenPlanUnavailable(this.db,id));
        report.delegated_result=requirements?{...delegated,requirements}:delegated;
        // Keep factual timings/exits, but mark their scope where raw evidence is returned.
        report.check_evidence_scope=HOST_CHECK_EVIDENCE_SCOPE;
      }
      const retention=readOrdinaryRetention(this,id);
      if(retention) report.retention=retention;
    }
    const lateRow=this.db.prepare('SELECT summary,truncated,full_sha256,created_at,failure_type FROM late_evidence WHERE request_id=? ORDER BY created_at LIMIT 1').get(id);
    if(lateRow?.failure_type==null&&lateRow) delete lateRow.failure_type;
    const late_evidence=lateRow?{...lateRow,truncated:!!lateRow.truncated}:null;
    const history=this.progressPage(id);
    // rel91: a notice terminalized before its reason was kind-specific carries the generic text; show its own kind's text.
    const delivery=this.db.prepare('SELECT id,kind,state,attempts,last_error,argv,attempt_started_at,attempt_id,last_reconciled_at,uncertain_reason,terminal_at,terminal_reason FROM notifications WHERE request_id=? ORDER BY created_at').all(id).map(n=>({...n,argv:n.argv?JSON.parse(n.argv):null,
      last_error:noticeReasonForKind(n.kind,n.last_error),uncertain_reason:noticeReasonForKind(n.kind,n.uncertain_reason),terminal_reason:noticeReasonForKind(n.kind,n.terminal_reason)}));
    // The durable terminal notification (no blocker/question body) is inserted
    // with the report. Its stable ID is not an attempt ID or consumer ACK.
    const terminalNotice=report&&!this.isProtocolJob(id)?this.db.prepare(`SELECT id,state,attempts,attempt_started_at,uncertain_reason,terminal_reason FROM notifications
      WHERE request_id=? AND kind IN ('t3','wait') AND body IS NULL ORDER BY rowid LIMIT 1`).get(id):null;
    const requesterAck=terminalNotice&&a.delivery_adapter==='t3'?this.db.prepare(`SELECT acknowledged_at FROM legacy_result_acks
      WHERE request_id=? AND event_id=? AND report_receipt_id=? AND thread_id=? AND environment_id=?`)
      .get(id,terminalNotice.id,report.receipt_id,a.thread_id,a.environment_id):null;
    const resultDelivery=terminalNotice?{
      report_receipt_id:report.receipt_id,event_id:terminalNotice.id,accepted_at:report.created_at,
      attempt_state:terminalNotice.attempts>0||terminalNotice.attempt_started_at!==null?'attempt_observed':'not_attempted',
      delivery_state:terminalNotice.state,...deliveryUnknown(terminalNotice.state,terminalNotice.uncertain_reason),acknowledgment:requesterAck?'acknowledged':'not_observed',
      ...(requesterAck?{acknowledged_at:requesterAck.acknowledged_at}:{}),
    }:null;
    const watch=this.db.prepare('SELECT deadline,state,updated_at,notification_id FROM watches WHERE request_id=?').get(id) || null;
    const supersedes=this.db.prepare('SELECT target_id AS request_id,created_at FROM submit_supersedes WHERE request_id=?').get(id)??null;
    const superseded_by=this.db.prepare('SELECT request_id,created_at FROM submit_supersedes WHERE target_id=?').get(id)??null;
    const link=this.db.prepare('SELECT prior_id AS request_id,input_revision,at FROM job_revisions WHERE request_id=?').get(id),revises=link?{...link}:null;
    const follows=this.db.prepare('SELECT prior_id AS request_id,at FROM job_follows WHERE request_id=?').get(id);
    const authorityRevoked=!!a.cancelled_at||this.isProtocolJob(id)&&a.status==='finished';
    const questionDeclined=a.status==='claimed'&&claimRow?.state==='active'&&!this.leaseExpired(claimRow)&&
      !!this.db.prepare(`SELECT 1 FROM continuing_question_declines d JOIN job_questions q USING (request_id,question_id)
        WHERE q.request_id=? AND q.claim_id=? AND q.epoch=? LIMIT 1`).get(id,claimRow.claim_id,claimRow.epoch);
    const events=this.db.prepare(`SELECT e.request_id,e.claim_id,e.epoch,e.worker,e.type,e.at,e.outcome,e.source,e.actor,e.reason,
        r.end_context_json,r.work_observation_json
      FROM lifecycle_events e LEFT JOIN voluntary_release_receipts r
        ON e.type='detach' AND e.reason='worker_released' AND r.request_id=e.request_id AND r.claim_id=e.claim_id AND r.epoch=e.epoch
      WHERE e.request_id=? ORDER BY e.id`).all(id);
    const timingSummary=summarizeWorkTiming(collectWorkTiming(events),id,a.status);
    const timing={...timingSummary,start_receipt:startReceipt(timingSummary.first_substantive_at)};
    const lifecycle_events=events.map(({type,at,actor,reason,end_context_json,work_observation_json})=>({type,at,actor,reason,
      ...(end_context_json?{end_context:JSON.parse(end_context_json),end_context_source:'worker_reported',
        ...(work_observation_json?{work_observation:JSON.parse(work_observation_json)}:{})}:{}),
      ...(report?.delegated_result&&type.startsWith('check_')?{evidence_scope:HOST_CHECK_EVIDENCE_SCOPE}:{})}));

    const attemptsView=sameJobAttempts.attemptsView(this.db,id);
    const runs=sameJobAttempts.runsView(this,id), moved=sameJobAttempts.movedNotice(this.db,id);
    const pendingPark=['queued','claimed'].includes(a.status)?openPark(this.db,id):null;
    const diskHold=a.status==='queued'?this.diskBuildHold(a.target_worker,JSON.parse(a.payload)):null;
    const continuation=['queued','claimed'].includes(a.status)&&!authorityRevoked?continuationView(this.db,id):null;
    const standing=[sameJobAttempts.standingNotice(this.db,id,a),sameJobAttempts.keptNotice(this.db,id,a),diskHold?lowDiskWords(a.target_worker,diskHold):null,continuation?.state==='continued'?'The job goes on in a later turn.':continuation?'A blocked-build reason was saved; Dalan asked once more.':null].filter(Boolean).join(' ');
    return {...(continuation?{continuation_reason:continuation}:{}),...(moved?{moved_notice:moved}:{}),...(standing?{dalan_notice:standing}:{}),...this.destinationFields(id),...(pendingPark?.state==='parked'?{waiting_for_question:{question_id:pendingPark.question_id,expires_at:iso(pendingPark.expires_ms)}}:{}),...(this.pullQueue.row(id)?{work_order_id:this.pullQueue.row(id).work_order_id,child_request_id:id}:{}),request_id:id,timing,supersedes,superseded_by,revises,...(follows?{follows:{...follows}}:{}),revised_by:this.newerRevision(id),apply:this.applyState(id),target_worker:a.target_worker,assignment:JSON.parse(a.payload),delivery_mode:a.delivery,t3_muted:this.deliveryMuted(id),thread_id:a.thread_id||null,environment_id:a.environment_id||null,parent_generation:a.parent_generation??null,status:a.status,...(questionDeclined?{blocked_reason:'question_declined'}:{}),execution:a.execution,required_capabilities:a.required_capabilities?JSON.parse(a.required_capabilities):[],review:!!a.review,created_at:a.created_at,valid_until:a.valid_until??null,valid_until_source:a.valid_until_source??null,expiry_requeues:a.expiry_requeues??0,...this.failureFields(id),cancelled_at:a.cancelled_at,cancelled_reason:a.cancelled_reason??null,cancellation_requested:!!a.cancelled_at,authority_revoked:authorityRevoked,...this.sandboxStop(id,authorityRevoked),claim,...history,...(attemptsView?{attempts:attemptsView}:{}),...(runs.length>1||runs[0]?.partial||moved?{runs}:{}),lifecycle_events,use_states:useStates(this.db,{id,status:a.status,report,events}),...(report?{outcome_stages:outcomeStages(this.db,{id,report,consumer:a.consumer,delivery:resultDelivery,deliveryTerminalReason:terminalNotice?.terminal_reason,digest:this.exactResultDigest(id),readDigest:this.reportDigest(id)})}:{}),report:report??null,late_evidence,delivery,...(resultDelivery?{result_delivery:resultDelivery}:{}),consumer:a.consumer,action:a.action??null,consumption:consumptionOf(this.db,id),watch,owner_notes:this.ownerNoteReceipts(id),...this.workerRunsFor(id),...this.workerPublishedFor(id),...this.workerPushView(id),publication_authority:this.publicationAuthority(id),publication_source:this.publicationSource(id,a),worker_break_notices:this.breakNotices(id),claim_denied:this.claimDenial(id),skipped_by_worker:a.skipped_at?{at:a.skipped_at,listed_count:a.listed_count,passed_over:a.passed_over}:null,decision:this.latestDecision(id),pr_preflights:this.db.prepare("SELECT phase,evidence FROM pr_preflights WHERE request_id=? ORDER BY CASE phase WHEN 'submit' THEN 0 ELSE 1 END").all(id).map(row=>({phase:row.phase,...JSON.parse(row.evidence)}))};
  }
  // D9: store the worker's own run receipts in the report transaction.
  recordWorkerRuns(id,claimId,{runs,run_limit}) {
    if(!runs.length&&run_limit===null) return;
    this.inTransaction(()=>{
      if(this.db.prepare('SELECT 1 FROM reports WHERE request_id=?').get(id)) return;
      const at=this.stamp();
      this.db.prepare('DELETE FROM worker_runs WHERE request_id=? AND claim_id=?').run(id,claimId);
      this.db.prepare('DELETE FROM worker_run_limits WHERE request_id=? AND claim_id=?').run(id,claimId);
      runs.forEach((run,seq)=>this.db.prepare('INSERT INTO worker_runs(request_id,claim_id,seq,command,exit_code,output_tail,created_at,kind) VALUES(?,?,?,?,?,?,?,?)').run(id,claimId,seq,run.command,run.exit_code,run.output_tail,at,run.kind??null));
      if(run_limit!==null) this.db.prepare('INSERT INTO worker_run_limits(request_id,claim_id,limit_text,created_at) VALUES(?,?,?,?)').run(id,claimId,run_limit,at);
    });
  }
  // The worker's reported cost of this job, stored with its report like its run receipts. Never replaced after the report.
  recordWorkerUsage(id,claimId,usage) {
    if(!usage) return;
    this.inTransaction(()=>{
      if(this.db.prepare('SELECT 1 FROM reports WHERE request_id=?').get(id)) return;
      this.db.prepare(`INSERT INTO worker_usage(request_id,claim_id,model,input_tokens,output_tokens,cost_usd,wall_ms,created_at) VALUES(?,?,?,?,?,?,?,?)
        ON CONFLICT(request_id,claim_id) DO UPDATE SET model=excluded.model,input_tokens=excluded.input_tokens,output_tokens=excluded.output_tokens,
        cost_usd=excluded.cost_usd,wall_ms=excluded.wall_ms,created_at=excluded.created_at`)
        .run(id,claimId,usage.model,usage.input_tokens,usage.output_tokens,usage.cost_usd,usage.wall_ms,this.stamp());
    });
  }
  // v3 Amendment 12: store what the worker reported it published, in the same transaction as its report.
  insertWorkerPublished(id,claimId,entries) {
    const at=this.stamp();
    entries.forEach((entry,seq)=>this.db.prepare('INSERT INTO worker_published(request_id,claim_id,seq,kind,ref,url,reported_at) VALUES(?,?,?,?,?,?,?)').run(id,claimId,seq,entry.kind,entry.ref,entry.url,at));
  }
  // Always the worker's statement: never W3-verified, never counted, never merged.
  workerPublishedFor(id) {
    const claim=this.db.prepare('SELECT claim_id FROM reports WHERE request_id=?').get(id)?.claim_id;
    const rows=claim?this.db.prepare('SELECT kind,ref,url,reported_at FROM worker_published WHERE request_id=? AND claim_id=? ORDER BY seq').all(id,claim):[];
    return {worker_published:rows.map(row=>({...row,source:'worker_reported',label:WORKER_PUBLISHED_LABEL,w3_verified:false,counts_toward_w3:false}))};
  }
  // The branch that the worker was told to push, for the job's last run that was told so; the owner's view only.
  workerPushView(id) {
    const branch=this.workerPushRow(id)?.guided_branch;
    return branch?{worker_push:{branch}}:{};
  }
  // Every row is the worker's statement. The final report's claim picks which run receipts count.
  workerRunsFor(id) {
    const claim=this.db.prepare('SELECT claim_id FROM reports WHERE request_id=?').get(id)?.claim_id??this.db.prepare('SELECT claim_id FROM claims WHERE request_id=?').get(id)?.claim_id;
    if(!claim) return {worker_runs:[],worker_run_limit:null};
    const usage=this.db.prepare('SELECT model,input_tokens,output_tokens,cost_usd,wall_ms,created_at FROM worker_usage WHERE request_id=? AND claim_id=?').get(id,claim);
    return {worker_runs:this.db.prepare('SELECT command,exit_code,output_tail,created_at,kind FROM worker_runs WHERE request_id=? AND claim_id=? ORDER BY seq').all(id,claim).map(({kind,...row})=>({...row,source:'worker_reported',...(kind?{kind}:{})})),
      worker_run_limit:this.db.prepare('SELECT limit_text FROM worker_run_limits WHERE request_id=? AND claim_id=?').get(id,claim)?.limit_text??null,
      // Present only when the worker reported it, so a record without one reads as before.
      ...(usage?{worker_usage:{...usage,source:'worker_reported'}}:{})};
  }
  publicationSource(id,a) {
    return publicationSourceWitness(readFrozenPublication(this.db,id),JSON.parse(a.payload),
      a.execution,a.delivery_adapter,a.relationship_id);
  }
  // D10: the work's current publication authority, read fresh at each effect. null when the work has no relationship.
  publicationAuthority(id) {
    const restriction=localAttachmentPublicationRestriction(this.db,id);
    if(restriction) return {publish_restriction:restriction};
    // relationship_id is the admitted one, which the frozen publication names. Ended and grant are those of the worker that has
    // the job; a worker with no relationship of its own has neither.
    const row=this.db.prepare(`SELECT a.relationship_id,r.ended_at,r.publish_grant FROM assignments a
      JOIN relationships was ON was.relationship_id=a.relationship_id LEFT JOIN same_job_attempt_ledgers l ON l.job=a.request_id
      LEFT JOIN relationships r ON r.relationship_id=${sameJobAttempts.governing('l','a.relationship_id')} WHERE a.request_id=?`).get(id);
    return row?{relationship_id:row.relationship_id,ended:row.ended_at!=null,publish_grant:row.publish_grant==null?null:JSON.parse(row.publish_grant)}:null;
  }
  // W6.1 revocation: ending a requester relationship first ends it, in its own transaction, so revoking the requester never
  // depends on settling its work. Then each queued job is cancelled and each claimed job fenced, one transaction per job, all
  // with reason requester_authority_revoked: a fenced job's status becomes cancelled, so the worker's next write or finish is
  // refused and kept only as late evidence. A job that cannot be settled now (an uncertain delivery to reconcile, or a
  // protocol job that needs its keyed cancel) is left as it is and returned in `held` with the reason, for the owner to act
  // on; ending again retries them. Finished results are untouched and stay owner-readable.
  endRelationship(relationshipId) {
    // A job that was handed to another worker is under that worker's relationship now, not the one it was admitted under.
    const governed=`SELECT a.request_id FROM assignments a LEFT JOIN same_job_attempt_ledgers l ON l.job=a.request_id
      WHERE ${sameJobAttempts.governing('l','a.relationship_id')}=?`;
    const relationship=this.transaction(()=>{
      const row=this.db.prepare('SELECT ended_at FROM relationships WHERE relationship_id=?').get(relationshipId);
      if(!row) throw new Error(refusalText('relationship_not_found'));
      if(row.ended_at===null) this.db.prepare('UPDATE relationships SET ended_at=? WHERE relationship_id=?').run(new Date(this.nowMs()).toISOString(),relationshipId);
      this.db.prepare(`UPDATE notifications SET state='suppressed',last_error='requester_authority_revoked'
        WHERE request_id IN (${governed})
          AND kind IN ('t3','blocker','wait','watch','break') AND state IN ('pending','failed','waiting','quiet')`).run(relationshipId);
      return this.db.prepare('SELECT * FROM relationships WHERE relationship_id=?').get(relationshipId);
    });
    const reason='requester_authority_revoked';
    let cancelled=0,fenced=0;const held=[];
    const own=this.db.prepare(`${governed} AND a.status IN ('queued','claimed') ORDER BY a.created_at,a.rowid`).all(relationshipId);
    const handed=sameJobAttempts.movedTo(this.db,relationship.counterpart_ref).filter(id=>!own.some(row=>row.request_id===id));
    for(const {request_id} of [...own,...handed.map(request_id=>({request_id}))]) {
      try {
        const outcome=this.transaction(()=>{
          const status=this.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(request_id)?.status;
          if(status==='queued') {
            if(!this.cancelIfQueuedInTransaction(request_id).cancelled) return null;
            this.db.prepare('UPDATE assignments SET cancelled_reason=? WHERE request_id=?').run(reason,request_id);
            return 'cancelled';
          }
          if(status!=='claimed') return null;
          this.cancelInTransaction(request_id,reason);
          return 'fenced';
        });
        if(outcome==='cancelled') cancelled++; else if(outcome==='fenced') fenced++;
      } catch(error) {
        held.push({request_id,reason:/uncertain_delivery/.test(error.message)?'uncertain_delivery':/protocol jobs require keyed/.test(error.message)?'protocol_keyed_cancel_required':'not_settled',
          detail:String(error.message).slice(0,300)});
      }
    }
    return {relationship,cancelled,fenced,held};
  }
  setPublishGrant(relationshipId,grant) {
    const changed=this.db.prepare('UPDATE relationships SET publish_grant=? WHERE relationship_id=?').run(grant===null?null:JSON.stringify(grant),relationshipId);
    if(!changed.changes) throw new Error(refusalText('relationship_not_found'));
    return this.db.prepare('SELECT * FROM relationships WHERE relationship_id=?').get(relationshipId);
  }
  recordScopedInputChunk(id, {epoch,worker,sha256,metadata,chunk,chunkCount}) {
    // At most 29 chunks fit the scoped source limit. An OR makes repeat and out-of-order reads idempotent.
    this.db.prepare(`INSERT INTO scoped_input_receipts(request_id,epoch,sha256,worker,metadata,served_chunks,all_chunks)
      VALUES(?,?,?,?,?,?,?) ON CONFLICT(request_id,epoch,sha256) DO UPDATE SET served_chunks=served_chunks | excluded.served_chunks
      WHERE (served_chunks & excluded.served_chunks)=0`)
      .run(id,epoch,sha256,worker,JSON.stringify(metadata),1<<chunk,(1<<chunkCount)-1);
  }
  scopedInputManifests(id) {
    return this.db.prepare(`SELECT epoch,worker,sha256,metadata,served_chunks=all_chunks AS complete
      FROM scoped_input_receipts WHERE request_id=? ORDER BY epoch,sha256`).all(id)
      .map(({epoch,worker,sha256,metadata,complete})=>({...JSON.parse(metadata),epoch,worker,sha256,all_chunks_served:!!complete}));
  }
  queuedPrReviews(cursor=null) {
    return this.db.prepare(`SELECT request_id,owner_hash,payload,created_at,
      (SELECT epoch FROM claims c WHERE c.request_id=assignments.request_id) AS claim_epoch
      FROM assignments WHERE status='queued' AND review=1 AND cancelled_at IS NULL AND ${live(this.nowMs())}
      AND ${noPrClaimBlock('assignments')} AND json_type(payload,'$.inputs[0].pr_number')='integer'
      AND (created_at,request_id)>(?,?) ORDER BY created_at,request_id LIMIT 4`)
      .all(cursor?.created_at??'',cursor?.request_id??'');
  }
  withdrawQueuedPrReview(snapshot,evidence) { return this.transaction(()=>{
    const now=this.nowMs();
    const row=this.db.prepare(`SELECT request_id FROM assignments
      WHERE request_id=? AND owner_hash=? AND payload=? AND created_at=? AND status='queued' AND review=1 AND cancelled_at IS NULL
      AND ${live(now)} AND ${noPrClaimBlock('assignments')}
      AND (SELECT epoch FROM claims c WHERE c.request_id=assignments.request_id) IS ?
      AND NOT EXISTS(SELECT 1 FROM claims c WHERE c.request_id=assignments.request_id AND c.state='active')`)
      .get(snapshot.request_id,snapshot.owner_hash,snapshot.payload,snapshot.created_at,snapshot.claim_epoch);
    if(!row||this.uncertainDeliveries(row.request_id)) return false;
    const reason=queuedPrReviewWithdrawalReason(JSON.parse(snapshot.payload),evidence,now);
    if(!reason) return false;
    this.cancelInTransaction(row.request_id,reason,'system');
    if(this.isProtocolJob(row.request_id)) this.protocolEventInTransaction(row.request_id,'cancelled',{reason});
    return true;
  }); }
  recordPrClaimMismatch(id,{pinned,observed}) { return this.transaction(()=>{
    const recorded=this.db.prepare(`INSERT INTO pr_claim_blocks(request_id,pinned,observed,checked_at)
      SELECT request_id,?,?,? FROM assignments WHERE request_id=? AND status='queued' AND json_extract(payload,'$.inputs[0].head_sha')=?
      ON CONFLICT(request_id) DO UPDATE SET observed=excluded.observed,checked_at=excluded.checked_at
      WHERE pr_claim_blocks.pinned=excluded.pinned`).run(pinned,observed,this.stamp(),id,pinned);
    return recorded.changes>0&&this.cancelQueuedPrClaimMismatch(id);
  }); }
  cancelQueuedPrClaimMismatch(id) {
    if(this.uncertainDeliveries(id)) return false;
    const observed=this.db.prepare('SELECT observed FROM pr_claim_blocks WHERE request_id=?').get(id)?.observed;
    const reason=observed==='merged'||observed==='closed'?'pr_closed':'pr_head_mismatch';
    this.cancelInTransaction(id,reason,'system');
    if(this.isProtocolJob(id)) this.protocolEventInTransaction(id,'cancelled',{reason});
    return true;
  }
  sweepPrClaimMismatches(limit=100) { return this.transaction(()=>{
    const rows=this.db.prepare(`SELECT a.request_id FROM pr_claim_blocks b JOIN assignments a USING(request_id)
      WHERE a.status='queued' AND ${live(this.nowMs(),'a')} ORDER BY b.checked_at LIMIT ?`).all(limit);
    return rows.map(row=>row.request_id).filter(id=>this.cancelQueuedPrClaimMismatch(id));
  }); }
  clearPrClaimMismatch(id,{head_sha,checked_at}) {
    this.db.prepare('DELETE FROM pr_claim_blocks WHERE request_id=? AND pinned=? AND checked_at<=?')
      .run(id,head_sha,checked_at);
  }
  recordPrPreflight(id,phase,assignment,evidence,replace=false) {
    assertPreflight(assignment,evidence,this.nowMs());
    if(evidence) this.db.prepare(`INSERT ${replace?'OR REPLACE ':''}INTO pr_preflights(request_id,phase,evidence) VALUES(?,?,?)`).run(id,phase,JSON.stringify(evidence));
  }
  hasAssignment(id) { return !!this.db.prepare('SELECT 1 FROM assignments WHERE request_id=?').get(id); }
  ownerNotes(id) {
    return this.db.prepare(`SELECT n.id,n.at,n.text,n.sequence AS revision_seq,k.revises_request_id,k.corrected_by
      FROM owner_notes n LEFT JOIN note_correction_kind k ON n.id=k.note_id WHERE n.request_id=? ORDER BY n.sequence`).all(id)
      .map(({revises_request_id,corrected_by,...note})=>({...note,kind:revises_request_id?'correction':'note',...(revises_request_id?{revises_request_id,corrected_by}:{})}));
  }
  // What the sender learns about each note: queued (no worker response has carried it yet), delivered (with the time and claim epoch
  // of the first response that did), or superseded (the job ended first, so no worker will read it).
  ownerNoteReceipts(id) {
    const ended=['finished','cancelled'].includes(this.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(id)?.status);
    const delivered=new Map(this.db.prepare('SELECT * FROM note_deliveries WHERE request_id=?').all(id).map(row=>[row.note_id,row]));
    const acked=new Map(this.db.prepare('SELECT * FROM note_acks WHERE request_id=?').all(id).map(row=>[row.note_id,row]));
    return this.ownerNotes(id).map(note=>{
      const delivery=delivered.get(note.id), ack=acked.get(note.id);
      if(!delivery)return {...note,receipt:ended?{state:'superseded',reason:'the job ended before a worker read this note'}:{state:'queued',since:note.at}};
      return {...note,receipt:{state:ack?.disposition??'delivered',at:delivery.delivered_at,claim_id:delivery.claim_id,epoch:delivery.epoch,
        ...(ack?{ack:{contract_version:1,disposition:ack.disposition,revision_seq:ack.revision_seq,at:ack.acked_at,epoch:ack.epoch,claim_id:ack.claim_id,
          ...(ack.reason_code?{reason_code:ack.reason_code}:{})}}:{})}};
    });
  }
  correctionWaitingForQuestion(id,status) {
    if(!['queued','claimed'].includes(status)) return false;
    // A parked question (including accepted-but-unconsumed input) has authority
    // on its original job even if that run already released its claim.
    if(openPark(this.db,id)) return true;
    // Legacy questions may have no park. A released/expired claim is not a
    // disposition for the question; only the exact original's recorded facts count.
    return !!this.db.prepare(`SELECT 1 FROM job_questions q
      LEFT JOIN continuing_question_declines d
        ON d.request_id=q.request_id AND d.question_id=q.question_id AND d.epoch=q.epoch
      LEFT JOIN question_parks p
        ON p.request_id=q.request_id AND p.question_id=q.question_id
        AND p.claim_id=q.claim_id AND p.epoch=q.epoch
        AND p.state IN ('consumed','expired','declined','retired','no_successor')
      WHERE q.request_id=? AND q.answered_at IS NULL AND q.consumed_at IS NULL
        AND d.question_id IS NULL AND p.question_id IS NULL
      LIMIT 1`).get(id);
  }
  // A clarification row keeps the shape it had before purposes existed; a row with another purpose shows it.
  questions(id) { this.assertProtocolAvailable(id);return this.db.prepare('SELECT q.*, d.decided_at AS declined_at FROM job_questions q LEFT JOIN continuing_question_declines d USING(request_id,question_id) WHERE q.request_id=? ORDER BY q.rowid').all(id).map(({purpose,declined_at,...row})=>{
    const park=parkFor(this.db,id,row.question_id);
    return {...row,...(purpose==='clarification'?{}:{purpose}),...(declined_at?{disposition:'declined',decided_at:declined_at}:{}),
      ...(park?{park:{state:park.state,respondent:park.respondent,expires_at:new Date(park.expires_ms).toISOString(),...(park.end_reason?{end_reason:park.end_reason}:{})}}:{})};
  }); }
  ownerQuestions(id) {
    const questions=this.questions(id);
    const assignment=this.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(id);
    const claim=this.db.prepare('SELECT * FROM claims WHERE request_id=?').get(id), ordinary=!this.isProtocolJob(id);
    const latest=this.db.prepare(`SELECT disposition,at FROM ordinary_question_answer_receipts
      WHERE request_id=? AND question_id=? ORDER BY rowid DESC LIMIT 1`);
    return questions.map(question=>{
      const answer_receipt=latest.get(id,question.question_id);
      const stale=ordinary&&!question.park&&question.answer==null&&!question.consumed_at&&
        (assignment?.status!=='claimed'||claim?.state!=='active'||claim.claim_id!==question.claim_id||claim.epoch!==question.epoch||this.leaseExpired(claim));
      return {...question,...(stale?{answerable:false}:{}),...(answer_receipt?{answer_receipt:{...answer_receipt}}:{})};
    });
  }
  continuingModelAnswerReadback(id,ownerToken,handle,questionId) {
    this.owner(id,ownerToken);
    const bound=this.db.prepare('SELECT subagent_id FROM continuing_subagent_jobs WHERE request_id=?').get(id)?.subagent_id;
    // No continuing-subagent binding: the owner capability checked above is
    // the scope the parent route used, so it still suffices to answer. A
    // binding to a different handle remains out of scope for this caller.
    if(bound&&bound!==handle) throw ownerAccessError('continuing question scope unavailable');
    const found=this.continuingQuestions(id,ownerToken).find(q=>q.question_id===questionId);
    if(!found) throw ownerAccessError('continuing question scope unavailable');
    const receipt=this.db.prepare('SELECT epoch,answer_digest FROM w2_clarify_answers WHERE request_id=? AND question_id=?').get(id,questionId);
    return {request_id:id,subagent_id:bound??handle,question_id:questionId,epoch:found.epoch,state:found.state,purpose:found.purpose,
      model_answer_replay:1,...(receipt?{model_receipt:receipt}:{})};
  }
  continuingQuestions(id,ownerToken) {
    this.owner(id,ownerToken);
    const claim=this.db.prepare('SELECT * FROM claims WHERE request_id=?').get(id);
    const job=this.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(id);
    return this.questions(id).map(q=>{
      const declined=this.db.prepare('SELECT 1 FROM continuing_question_declines WHERE request_id=? AND question_id=?').get(id,q.question_id);
      const same=claim&&claim.epoch===q.epoch&&claim.claim_id===q.claim_id;
      // A parked question outlives its asking claim and stays answerable until its own expiry, so the park
      // decides the state before the current claim does (which would read timed_out, then closed).
      const park=parkFor(this.db,id,q.question_id);
      const parkState=!park?null:park.state==='parked'&&this.nowMs()>=park.expires_ms?'expired':park.state;
      return {question_id:q.question_id,epoch:q.epoch,attempt_id:attemptRef(id,q.epoch,q.claim_id),
        purpose:q.purpose??'clarification',state:declined?'declined':parkState&&parkState!=='consumed'?parkState:q.answered_at?'answered':job?.status!=='claimed'?'closed':!same?'superseded':
          this.leaseExpired(claim)?'timed_out':claim.state==='active'?'open':'superseded',
        ...(park&&['parked','input_ready','expired'].includes(parkState)?{expires_at:new Date(park.expires_ms).toISOString()}:{}),
        consumed:!!q.consumed_at};
    });
  }
  declineContinuingQuestion(id,ownerToken,questionId) { return this.inTransaction(()=>{
    this.owner(id,ownerToken);
    if(this.isProtocolJob(id)||this.pullQueue.row(id))throw questionError('UNSUPPORTED','use the negotiated protocol question route');
    validateQuestion(questionId);
    const question=this.db.prepare('SELECT * FROM job_questions WHERE request_id=? AND question_id=?').get(id,questionId);
    if(!question||(question.purpose??'clarification')!=='clarification')throw questionError('NO_QUESTION','no ordinary clarification for this request');
    const old=this.db.prepare('SELECT decided_at FROM continuing_question_declines WHERE request_id=? AND question_id=?').get(id,questionId);
    if(old)return {request_id:id,question_id:questionId,disposition:'declined',at:old.decided_at};
    const park=parkFor(this.db,id,questionId);
    if(park) {
      if(!this.db.prepare("SELECT 1 FROM assignments WHERE request_id=? AND status IN ('queued','claimed')").get(id))throw questionError('TERMINAL','assignment is terminal');
      if(question.answered_at!==null)throw questionError('ALREADY_ANSWERED','question already has an answer');
      if(park.state!=='parked'||this.nowMs()>=park.expires_ms)throw staleQuestion();
      const at=this.stamp(), claim={claim_id:park.claim_id,epoch:park.epoch};
      this.db.prepare('INSERT INTO continuing_question_declines VALUES(?,?,?,?)').run(id,questionId,question.epoch,at);
      continuingEvent(this.db,id,'question_declined',at,claim,'question:decline:'+questionId);
      this.settlement.settleObligationInTransaction('clarification',`${id}:${questionId}`,'cancelled');
      // v3 W2.3: an explicit decline ends the parked job blocked question_declined.
      endParkedJobInTransaction(this,park,'question_declined','declined');
      return {request_id:id,question_id:questionId,disposition:'declined',at};
    }
    if(!this.db.prepare("SELECT 1 FROM assignments WHERE request_id=? AND status='claimed'").get(id))throw questionError('TERMINAL','assignment is terminal');
    const claim=this.assertQuestionGrant(id,question);
    if(question.answered_at!==null)throw questionError('ALREADY_ANSWERED','question already has an answer');
    const at=this.stamp();
    this.db.prepare('INSERT INTO continuing_question_declines VALUES(?,?,?,?)').run(id,questionId,question.epoch,at);
    continuingEvent(this.db,id,'question_declined',at,claim,'question:decline:'+questionId);
    // Claimed work has no nonterminal blocked status. Persist the ordinary block event
    // and leave the exact claimant able to read the decline and file its result.
    continuingEvent(this.db,id,'blocked',at,claim,'question_declined');
    this.notifyQuestionDecision(id,questionId,claim,true);
    return {request_id:id,question_id:questionId,disposition:'declined',at};
  }); }

  questionPurpose(id,questionId) { return this.db.prepare('SELECT purpose FROM job_questions WHERE request_id=? AND question_id=?').get(id,questionId)?.purpose??null; }
  askQuestion(id,claimId,questionId,text,subject='local-principal',worker='dot',ctx=null,connectionId=null,purpose='clarification') {
    validateQuestion(questionId,text);
    if(!QUESTION_PURPOSES.includes(purpose)) throw new Error(`invalid question purpose: use ${QUESTION_PURPOSES.join(' or ')}`);
    // A lost reply to an ask that already parked is answered again from the park: the run's claim can no longer act.
    // The stored question names the run that asked. The claim row does not do for this: the next run replaces it.
    const parked=this.parkedByRun(id,claimId,subject,worker)?parkFor(this.db,id,questionId):null;
    const asked=parked?.claim_id===claimId&&this.db.prepare('SELECT text,purpose FROM job_questions WHERE request_id=? AND question_id=?').get(id,questionId);
    if(asked&&asked.text===text&&asked.purpose===purpose) {
      this.assertProtocolAvailable(id);
      return {recorded:true,question_id:questionId,duplicate:true,parked:{state:parked.state,question_id:questionId,expires_at:new Date(parked.expires_ms).toISOString(),next:'release'}};
    }
    // The purpose joins the stored command only when it is not the default, so a clarification keeps its pre-existing receipt identity.
    return this.progress(id,claimId,`QUESTION: ${text}`,subject,false,worker,{questionId,text,...(purpose==='clarification'?{}:{purpose})},ctx,connectionId);
  }
  assertQuestionGrant(id,question,{minimalAnswerError=false}={}) {
    const claim=this.db.prepare('SELECT * FROM claims WHERE request_id=?').get(id);
    if(!claim||claim.state!=='active'||claim.claim_id!==question.claim_id||claim.epoch!==question.epoch) {
      if(minimalAnswerError) throw staleQuestion();
      throw questionError('STALE_EPOCH','question belongs to an earlier grant. Ask the worker to claim or continue this assignment and ask a new question with a new ID; then answer that new question.');
    }
    try { return this.assertClaim(id,question.claim_id,question.subject,question.worker,{revive:false}); }
    catch(error) {
      let refusal;try{refusal=JSON.parse(error.message);}catch{throw error;}
      if(refusal.error!=='lease_expired') throw error;
      if(minimalAnswerError) throw staleQuestion();
      throw new Error(JSON.stringify({...refusal,message:`The lease for question ${question.question_id} on ${id} expired. Ask the worker to reclaim this assignment and ask a new question with a new ID; then answer that new question. This unanswered question remains an audit fact and grants no authority.`}));
    }
  }
  // A human-only question refuses an answer that does not state operator authority, before any row, receipt, wake or event is written.
  assertAnswerAuthority(id,questionId,authority) {
    if(authority!==undefined&&!ANSWER_AUTHORITIES.includes(authority)) throw new Error(`invalid answer authority: use ${ANSWER_AUTHORITIES.join(' or ')}`);
    const purpose=this.questionPurpose(id,questionId);
    if(purpose==='clarification'&&this.modelAnswer) this.assertModelAnswerAllowed(id,questionId);
    if(purpose===null||purpose==='clarification'||authority==='operator'&&!this.modelAnswer) return;
    throw questionError('FORBIDDEN',`question ${questionId} on ${id} has purpose ${purpose}, reserved for a human; ${this.modelAnswer?'a model cannot answer it':'answering it needs the operator key, not the owner capability alone'}`);
  }
  // v3 W2.3: a model answer to an ordinary clarification needs the owner's opt-in, a budget and exact authority. The requester tool
  // marks its answer `answered_by:'model'` with that authority; an owner or operator answer carries no marker. The gate runs in
  // assertAnswerAuthority (first step of every answer path, before any receipt) and the effect row is written with the stored answer.
  modelAnswerOptIn() { return modelClarificationOptedIn(this.db); }
  setModelClarificationOptIn(enabled) { return setModelClarificationOptIn(this.db,enabled,{now:Date.now()}); }
  assertModelAnswerAllowed(id,questionId) {
    const question=this.db.prepare('SELECT * FROM job_questions WHERE request_id=? AND question_id=?').get(id,questionId);
    if(!question) return;
    assertModelAnswer(this.db,{requestId:id,question,rootId:this.clarificationChain(id).root,digest:this.modelAnswer.digest,authority:this.modelAnswer.authority,limit:this.clarificationLimit()});
  }
  recordModelAnswerEffect(id,question) {
    if(!this.modelAnswer||(question.purpose??'clarification')!=='clarification') return;
    recordModelAnswer(this.db,{requestId:id,questionId:question.question_id,rootId:this.clarificationChain(id).root,epoch:question.epoch,digest:this.modelAnswer.digest});
  }
  answerQuestion(id,questionId,text,ctx=null,ownerToken=null,authority=undefined,model=undefined) {
    if(model===undefined) return this.answerQuestionUnmarked(id,questionId,text,ctx,ownerToken,authority);
    if(model?.answered_by!==MODEL_ANSWER_ORIGIN) throw new Error(`invalid answer origin: use ${MODEL_ANSWER_ORIGIN} or omit it`);
    this.modelAnswer={authority:model.authority,digest:hash(text)};
    try { return this.answerQuestionUnmarked(id,questionId,text,ctx,ownerToken,authority); } finally { this.modelAnswer=null; }
  }
  answerQuestionUnmarked(id,questionId,text,ctx=null,ownerToken=null,authority=undefined) {
    if(this.isProtocolJob(id)) return answerProtocolQuestion(this,id,questionId,text,ownerToken,ctx,authority);
    // The HTTP owner boundary supplies the command envelope (possibly without a key). Retain the
    // unwrapped Store primitive for internal callers that ask for its existing exception behavior.
    if(ctx===null) return this.transaction(()=>this.answerQuestionInTransaction(id,questionId,text,true,authority));
    return this.transaction(()=>this.answerOrdinaryWithReceipt(id,questionId,text,ctx.key,authority));
  }
  answerOrdinaryWithReceipt(id,questionId,text,key,authority) {
    if(!this.db.isTransaction)protocolError('transaction_required');
    // Stale and conflict outcomes commit a receipt, so a human-only question is refused before any of them.
    this.assertAnswerAuthority(id,questionId,authority);
    validateQuestion(questionId,text);
    const keyed=key!==undefined&&key!==null;
    if(keyed&&(typeof key!=='string'||key.length<1||key.length>512))throw new Error('invalid command_key');
    const assignment=this.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(id);
    if(!assignment)throw new Error('assignment not found');
    const question=this.db.prepare('SELECT * FROM job_questions WHERE request_id=? AND question_id=?').get(id,questionId);
    if(!question)throw questionError('NO_QUESTION','question does not exist');
    const bodyDigest=hash(text);
    // Unkeyed old clients can repeat an identical body. They cannot collide with any explicit key.
    const keyDigest=hash(JSON.stringify(keyed?['ordinary-answer-key',key]:['ordinary-answer-unkeyed',bodyDigest]));
    const values=[id,questionId,keyDigest,bodyDigest];
    const reply=disposition=>({request_id:id,question_id:questionId,...(disposition==='answered'?{answered:true}:{disposition})});
    const exact=this.db.prepare(`SELECT disposition FROM ordinary_question_answer_receipts
      WHERE request_id=? AND question_id=? AND key_digest=? AND body_digest=?`).get(...values);
    if(exact)return reply(exact.disposition);
    const record=disposition=>{
      this.db.prepare(`INSERT INTO ordinary_question_answer_receipts
        (request_id,question_id,key_digest,body_digest,disposition,at) VALUES(?,?,?,?,?,?)`).run(...values,disposition,this.stamp());
      return reply(disposition);
    };
    // An altered replay cannot update the prior receipt or become a new answer, even after grant loss.
    if(keyed&&this.db.prepare(`SELECT 1 FROM ordinary_question_answer_receipts
      WHERE request_id=? AND question_id=? AND key_digest=? LIMIT 1`).get(id,questionId,keyDigest))return record('conflict');
    // An unanswered parked question takes an answer only while it waits; after its expiry or the job's end it is stale (v3 W2.3).
    const park=parkFor(this.db,id,questionId);
    if(park&&park.state!=='declined'&&question.answered_at===null) {
      if(park.state!=='parked'||this.nowMs()>=park.expires_ms||!['queued','claimed'].includes(assignment.status))return record('stale');
      this.answerQuestionInTransaction(id,questionId,text,false,authority);
      return record('answered');
    }
    const declined=this.db.prepare('SELECT 1 FROM continuing_question_declines WHERE request_id=? AND question_id=?').get(id,questionId);
    if(declined)throw questionError('ALREADY_ANSWERED','question was declined');
    if(question.answered_at!==null) {
      // Existing no-key callers may confirm an exact legacy answer even when the grant is gone.
      if(!keyed&&question.answer===text)return reply('answered');
      throw questionError('ALREADY_ANSWERED','question already has an answer');
    }
    const claim=this.db.prepare('SELECT * FROM claims WHERE request_id=?').get(id);
    if(assignment.status!=='claimed'||claim?.state!=='active'||claim.claim_id!==question.claim_id||
      claim.epoch!==question.epoch||this.leaseExpired(claim))return record('stale');
    this.answerQuestionInTransaction(id,questionId,text,false,authority);
    return record('answered');
  }
  // History line for the shared expiry rule above: recorded once, when an answer is accepted on a job with a deadline.
  noteAnswerEndsDeadline(id,questionId,claim) {
    if(!this.db.prepare('SELECT valid_until FROM assignments WHERE request_id=?').get(id)?.valid_until) return;
    if(this.db.prepare("SELECT 1 FROM lifecycle_events WHERE request_id=? AND reason LIKE 'deadline_ended_by_answer%'").get(id)) return;
    this.lifecycle(id,'waiting','owner',`deadline_ended_by_answer:${questionId}`,claim);
  }
  answerQuestionInTransaction(id,questionId,text,allowExactReplay=false,authority=undefined) {
    if(!this.db.isTransaction)protocolError('transaction_required');
    this.assertAnswerAuthority(id,questionId,authority);
    validateQuestion(questionId,text);
    const assignment=this.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(id);
    if(!assignment) throw new Error('assignment not found');
    const question=this.db.prepare('SELECT * FROM job_questions WHERE request_id=? AND question_id=?').get(id,questionId);
    const declined=()=>this.db.prepare('SELECT 1 FROM continuing_question_declines WHERE request_id=? AND question_id=?').get(id,questionId);
    // Owner authorization is checked by the caller. A receipt for an exact stored
    // answer does not renew or transfer the worker's consume authority.
    if(allowExactReplay&&question?.answered_at!=null&&question.answer===text&&!declined()) return {request_id:id,question_id:questionId,answered:true,answer_digest:question.answer_digest};
    if(['finished','cancelled'].includes(assignment.status)) throw questionError('TERMINAL','assignment is terminal');
    if(!question) throw questionError('NO_QUESTION','question does not exist');
    const park=parkFor(this.db,id,questionId);
    if(park) {
      if(declined())throw questionError('ALREADY_ANSWERED','question was declined');
      if(question.answered_at!==null) throw questionError('ALREADY_ANSWERED','question already has an answer');
      if(park.state!=='parked'||this.nowMs()>=park.expires_ms) throw staleQuestion();
      const result=answerParkedInTransaction(this,park,text,hash(text));
      this.noteAnswerEndsDeadline(id,questionId,{claim_id:park.claim_id,epoch:park.epoch});
      this.notifyQuestionDecision(id,questionId,{worker:question.worker,epoch:park.epoch},false);
      this.recordModelAnswerEffect(id,question);
      // The answered job is ready again. If it already waits in the queue (the fence freed its asking run), wake the workers.
      if(assignment.status==='queued') for(const sub of this.activeSubscriptions()) this.queueEvent(id,sub,true);
      return result;
    }
    const claim=this.assertQuestionGrant(id,question,{minimalAnswerError:true});
    if(declined())throw questionError('ALREADY_ANSWERED','question was declined');
    if(question.answered_at!==null) throw questionError('ALREADY_ANSWERED','question already has an answer');
    const answerDigest=hash(text);
    this.db.prepare('UPDATE job_questions SET answer=?,answered_at=?,answer_digest=? WHERE request_id=? AND question_id=?').run(text,this.stamp(),answerDigest,id,questionId);
    this.lifecycle(id,'waiting','owner',`question:answer:${questionId}`,claim);
    this.noteAnswerEndsDeadline(id,questionId,claim);
    this.notifyQuestionDecision(id,questionId,claim,false);
    this.recordModelAnswerEffect(id,question);
    return {request_id:id,question_id:questionId,answered:true,answer_digest:answerDigest};
  }
  notifyQuestionDecision(id,questionId,claim,declined) {
    this.db.prepare(`UPDATE notifications SET state='suppressed',last_error='structured question answered'
      WHERE request_id=? AND kind IN ('blocker','wait') AND state IN ('pending','failed','waiting')
      AND CASE WHEN json_valid(body) THEN json_extract(body,'$.question_id') END=?
      AND CASE WHEN json_valid(body) THEN json_extract(body,'$.epoch') END=?`).run(id,questionId,claim.epoch);
    for(const sub of this.activeSubscriptions().filter(sub=>sub.worker===claim.worker&&this.mayAct(sub.worker,id))) {
      const eventId=`evt_${randomUUID()}`;
      const body=JSON.stringify({eventId,name:'assignment.available',timestamp:this.stamp(),data:{request_id:id,title:`${declined?'Decision':'Answer'} available for question ${questionId}`},cursor:null});
      this.db.prepare("INSERT INTO notifications(id,kind,request_id,subscription_id,body,created_at,wake_kind) VALUES(?,'event',?,?,?,?,'owner_note')").run(eventId,id,sub.id,body,this.stamp());
      this.db.prepare('INSERT INTO question_answer_wakes(notification_id,request_id,question_id,epoch) VALUES(?,?,?,?)').run(eventId,id,questionId,claim.epoch);
    }
  }
  consumeAnswer(id,claimId,questionId,subject='local-principal',worker='dot',ctx=null,connectionId=null) { return this.transaction(()=>{
    if(!this.isProtocolJob(id)) {
      this.assertMutationConnection(id,this.assertClaim(id,claimId,subject,worker),connectionId);
      return this.consumeAnswerInTransaction(id,claimId,questionId,subject,worker);
    }
    const receipt=this.protocolMutationInTransaction(id,claimId,subject,worker,{...ctx,operation:'consume',args:{question_id:questionId}},()=>{
      const result=this.consumeAnswerInTransaction(id,claimId,questionId,subject,worker);
      if(result.duplicate) protocolError('answer_already_consumed');
      this.protocolEventInTransaction(id,'consumed',{question_id:questionId},this.assertClaim(id,claimId,subject,worker).epoch);
      return result;
    },connectionId);
    return {...receipt.value,revision:receipt.revision};
  }); }
  consumeAnswerInTransaction(id,claimId,questionId,subject='local-principal',worker='dot') {
    if(!this.db.isTransaction)protocolError('transaction_required');
    validateQuestion(questionId);
    const claim=this.assertClaim(id,claimId,subject,worker);
    const assignment=this.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(id);
    if(['finished','cancelled'].includes(assignment?.status)) throw questionError('TERMINAL','assignment is terminal');
    const question=this.db.prepare('SELECT * FROM job_questions WHERE request_id=? AND question_id=?').get(id,questionId);
    if(!question) throw questionError('NO_QUESTION','question does not exist');
    const park=parkFor(this.db,id,questionId);
    if(park) return consumeParkedInTransaction(this,park,claim);
    if(question.claim_id!==claim.claim_id||question.epoch!==claim.epoch) throw questionError('STALE_EPOCH','question belongs to an earlier grant');
    const declined=this.db.prepare('SELECT 1 FROM continuing_question_declines WHERE request_id=? AND question_id=?').get(id,questionId);
    if(question.answered_at===null&&!declined) throw questionError('NO_ANSWER','question has not been answered');
    const duplicate=question.consumed_at!==null;
    if(!duplicate) {
      this.db.prepare('UPDATE job_questions SET consumed_at=? WHERE request_id=? AND question_id=?').run(this.stamp(),id,questionId);
      this.lifecycle(id,'working',`worker:${subject}`,`question:consume:${questionId}`,claim);
    }
    return {question_id:questionId,answer:question.answer,duplicate,...(declined?{disposition:'declined'}:{})};
  }
  assertQuestionsResolved(id,claimId,outcome='completed') {
    if(['blocked','failed',PROVIDER_REFUSAL].includes(outcome)) return true;
    const assignment=this.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(id);
    if(assignment?.status==='cancelled') return true; // Preserve late evidence after cancellation.
    if(openPark(this.db,id)?.state==='input_ready') throw questionError('QUESTION_OPEN','consume the parked answer with consume_answer before finishing');
    if(this.db.prepare('SELECT 1 FROM job_questions WHERE request_id=? AND claim_id=? AND consumed_at IS NULL').get(id,claimId)) throw questionError('QUESTION_OPEN','consume the current grant\'s outstanding answers before finishing');
    return true;
  }
  // Finish and cancel supersede every open question on the request, whichever grant asked it, once each.
  retireOpenQuestionsInTransaction(id,at,outcome='cancelled') {
    if(this.isProtocolJob(id)) return;
    retireParksInTransaction(this,id,outcome);
    const open=this.db.prepare(`SELECT q.question_id,q.claim_id,q.epoch FROM job_questions q
      LEFT JOIN continuing_question_declines d USING (request_id,question_id)
      WHERE q.request_id=? AND q.answered_at IS NULL AND q.consumed_at IS NULL AND d.question_id IS NULL
        AND NOT EXISTS(SELECT 1 FROM continuing_events e WHERE e.request_id=q.request_id AND e.reason='question:retire:'||q.question_id)
      ORDER BY q.rowid`).all(id);
    for(const {question_id,claim_id,epoch} of open)
      continuingEvent(this.db,id,'question_retired',at,{claim_id,epoch},'question:retire:'+question_id);
  }
  // The rooted chain of a job and the distinct clarifications it has used, counted as (request_id, question_id)
  // pairs. Each accepted correction or follow-up has one durable predecessor, so every issued clarification on
  // that root counts, even across a sibling or regrant. Reusing an id on a later job of the chain is a new
  // clarification, not a replay of the earlier one (two DISTINCT clarifications per rooted chain).
  clarificationChain(id) {
    const roots=this.db.prepare(`WITH RECURSIVE ancestors(id) AS (
        VALUES(?) UNION
        SELECT r.prior_id FROM job_revisions r JOIN ancestors a ON r.request_id=a.id UNION
        SELECT f.prior_id FROM job_follows f JOIN ancestors a ON f.request_id=a.id
      )
      SELECT a.id FROM ancestors a
      WHERE NOT EXISTS (SELECT 1 FROM job_revisions r WHERE r.request_id=a.id)
        AND NOT EXISTS (SELECT 1 FROM job_follows f WHERE f.request_id=a.id)
      LIMIT 2`).all(id);
    if(roots.length!==1) throw questionError('question_chain_unavailable','the clarification chain has no unique root');
    const pairs=this.db.prepare(`WITH RECURSIVE chain(id) AS (
        VALUES(?) UNION
        SELECT r.request_id FROM job_revisions r JOIN chain c ON r.prior_id=c.id UNION
        SELECT f.request_id FROM job_follows f JOIN chain c ON f.prior_id=c.id
      )
      SELECT DISTINCT q.request_id,q.question_id FROM chain c JOIN job_questions q ON q.request_id=c.id
      WHERE q.purpose='clarification' ORDER BY q.request_id,q.question_id`).all(roots[0].id);
    return {root:roots[0].id,ids:pairs.map(pair=>pair.question_id),pairs};
  }
  /** limits.json question_limit, or two: how many clarifications one chain of jobs may ask, and how many of them a model may answer. */
  clarificationLimit() { return this.limits?.questionLimit??CLARIFICATION_LIMIT; }
  /** The one count the refusal and every advertised figure use: {limit,used,remaining} for this job's rooted chain. */
  questionLimit(id) {
    const {pairs}=this.clarificationChain(id);
    const limit=this.clarificationLimit();
    return {limit,used:pairs.length,remaining:Math.max(0,limit-pairs.length)};
  }
  /** True when a question asked by this worker on this job parks it (v3 W2.3). Pull-queue work, protocol jobs and in-claim relay workers keep the question in their claim. */
  questionParksJob(id,worker) { return !this.isProtocolJob(id)&&!this.pullQueue.row(id)&&!this.inClaimQuestionWorkers.has(worker); }
  /** True when this worker can still ask a clarification on this job and nothing is already open. Any failure of the budget probe means it cannot. */
  decisionCanBeAsked(id,worker) {
    if(!this.questionParksJob(id,worker)) return false;
    if(openPark(this.db,id)) return false;
    if(this.db.prepare(`SELECT 1 FROM job_questions q LEFT JOIN continuing_question_declines d USING (request_id,question_id)
      WHERE q.request_id=? AND q.answered_at IS NULL AND d.question_id IS NULL LIMIT 1`).get(id)) return false;
    try { this.assertOrdinaryQuestionBudget(id,`decision-probe-${id}`); } catch { return false; }
    return true;
  }
  assertOrdinaryQuestionBudget(id,questionId,text=null) {
    const {pairs}=this.clarificationChain(id);
    // Only the same (job, question_id) pair with the same text is a replay; the same id on another job of
    // the chain, or with new text, is a fresh clarification and counts against the cap.
    const replay=pairs.some(pair=>pair.request_id===id&&pair.question_id===questionId)&&
      (text===null||this.db.prepare('SELECT text FROM job_questions WHERE request_id=? AND question_id=?').get(id,questionId)?.text===text);
    const limit=this.clarificationLimit();
    if(!replay&&pairs.length>=limit)
      throw Object.assign(questionError('question_limit_reached',`this job chain has already used its ${limit===2?'two':limit} clarification${limit===1?'':'s'} (limit ${limit}, used ${pairs.length}, remaining 0)`),
        {question_limit:{limit,used:pairs.length,remaining:0}});
  }
  /** The advertised figure for an ordinary job; a protocol job has no clarification cap. */
  advertisedQuestionLimit(id) { return this.isProtocolJob(id)?null:this.questionLimit(id); }
  questionWakeCurrent(row) {
    if(row.kind!=='event'||row.wake_kind!=='owner_note') return true;
    const wake=this.db.prepare('SELECT * FROM question_answer_wakes WHERE notification_id=?').get(row.id);
    if(!wake) return true;
    const assignment=this.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(wake.request_id);
    if(assignment?.status!=='claimed') return false;
    const question=this.db.prepare('SELECT * FROM job_questions WHERE request_id=? AND question_id=?').get(wake.request_id,wake.question_id);
    if(!question||question.consumed_at!==null||question.epoch!==wake.epoch) return false;
    if(question.answered_at===null&&!this.db.prepare('SELECT 1 FROM continuing_question_declines WHERE request_id=? AND question_id=?').get(wake.request_id,wake.question_id))return false;
    try { this.assertQuestionGrant(row.request_id,question);return true; } catch { return false; }
  }
  static revisionNoteText(successorId,inputRevision) {
    return `This job was revised by ${successorId}, a corrected revision of the same work${inputRevision?` (input revision ${inputRevision})`:''}. Stop work on it and finish with a short report of where you stopped. The report is kept as evidence and cannot be accepted or applied.`;
  }
  note(id,text) { return this.transaction(() => this.noteInTransaction(id,text)); }
  noteInTransaction(id,text,origin='owner') {
    this.assertProtocolAvailable(id);
    validateOwnerNote(text,this.ownerNotes(id));
    const assignment=this.db.prepare('SELECT payload,status FROM assignments WHERE request_id=?').get(id);
    if(!assignment) throw new Error('assignment not found');
    if(origin==='owner'&&['finished','cancelled'].includes(assignment.status)) throw new Error(`job_ended: this job is ${assignment.status}, so no worker will read a note. Nothing was sent. To change the work, submit a correction with dalan_correct (dalan submit --revises ${id}).`);
    const note={id:`note_${origin}_${randomUUID()}`,at:this.stamp(),text};
    this.db.prepare('INSERT INTO owner_notes(id,request_id,at,text) VALUES(?,?,?,?)').run(note.id,id,note.at,note.text);
    for(const sub of this.activeSubscriptions().filter(sub=>this.mayAct(sub.worker,id))) {
      const eventId=`evt_${randomUUID()}`;
      const body=JSON.stringify({eventId,name:'assignment.available',timestamp:this.stamp(),data:{request_id:id,title:`Owner note ${note.id}: `+withoutRequesterLocalContext(JSON.parse(assignment.payload).brief).slice(0,120)},cursor:null});
      this.db.prepare("INSERT INTO notifications(id,kind,request_id,subscription_id,body,created_at,wake_kind) VALUES(?,?,?,?,?,?,'owner_note')").run(eventId,'event',id,sub.id,body,this.stamp());
    }
    return {request_id:id,...note};
  }
  // Tell a worker that may still be running the prior job. A job that already ended has no worker to tell, and its rows stay
  // as they were. An exhausted note budget skips only the note: the link alone makes the result stale.
  announceRevisionInTransaction(priorId,successorId,inputRevision) {
    if(!['queued','claimed'].includes(this.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(priorId).status)) return;
    const text=Store.revisionNoteText(successorId,inputRevision);
    try { validateOwnerNote(text,this.ownerNotes(priorId)); } catch { return; }
    const note=this.noteInTransaction(priorId,text,'bridge');
    this.db.prepare('INSERT INTO note_correction_kind(note_id,revises_request_id,corrected_by) VALUES(?,?,?)').run(note.id,priorId,successorId);
  }
  /** The owner's answer to a message from an agent. It goes to that agent, and the message counts as read. */
  answerAgentMessage(id,text) { return this.transaction(() => {
    const {worker}=agentMessages(this.db).open(id,this.stamp());
    if(!canSee(this.workers,worker,worker)) throw new Error(`the agent "${worker}" is no longer connected, so it cannot get an answer`);
    return this.tellInTransaction(text,worker,null,id);
  }); }
  tell(text,worker=null,work=null) { return this.transaction(()=>this.tellInTransaction(text,worker,work)); }
  tellInTransaction(text,worker=null,work=null,inReplyTo=null) {
    if(work) {
      this.owner(work.requestId,work.capability);
      const row=this.db.prepare('SELECT status,target_worker FROM assignments WHERE request_id=?').get(work.requestId);
      if(!row||!['queued','claimed'].includes(row.status)) throw new Error('work message requires an open assignment');
      if(worker!==null&&worker!==row.target_worker) throw new Error('work message worker must match the assignment');
      worker=row.target_worker;
    }
    worker??='dot';
    if(worker==='pool') throw new Error('worker \"pool\" is not supported');
    // rel91: an identical unacknowledged notice to the same worker counts again on its pending row instead of adding another.
    // Only unbound notices merge (a work-bound message belongs to its job); a merged repeat queues no second wake event.
    if(!work) {
      const same=this.db.prepare(`SELECT message_id,created_at,told_count FROM messages m WHERE m.status='pending' AND m.target_worker=?
        AND m.text_sha256=? AND m.text=? AND m.in_reply_to IS ? AND NOT EXISTS(SELECT 1 FROM work_messages w WHERE w.message_id=m.message_id)
        ORDER BY m.created_at,m.message_id LIMIT 1`).get(worker,hash(text),text,inReplyTo);
      if(same) {
        const toldAt=this.stamp();
        this.db.prepare('UPDATE messages SET told_count=told_count+1,last_told_at=?,inbox_listings=0 WHERE message_id=?').run(toldAt,same.message_id);
        return {message_id:same.message_id,status:'pending',created_at:same.created_at,text_sha256:hash(text),preview:text.slice(0,200),
          coalesced:true,told_count:same.told_count+1,last_told_at:toldAt};
      }
    }
    const messageId=`msg_${randomUUID()}`, preview=text.slice(0,200), createdAt=this.stamp();
    this.db.prepare('INSERT INTO messages(message_id,text,text_sha256,preview,created_at,target_worker,in_reply_to) VALUES(?,?,?,?,?,?,?)').run(messageId,text,hash(text),preview,createdAt,worker,inReplyTo);
    if(work) this.db.prepare('INSERT INTO work_messages(message_id,request_id) VALUES(?,?)').run(messageId,work.requestId);
    for(const sub of this.activeSubscriptions()) this.queueMessageEvent(messageId,preview,sub);
    return {message_id:messageId,status:'pending',created_at:createdAt,text_sha256:hash(text),preview,...(work?{request_id:work.requestId}:{}),...(inReplyTo?{in_reply_to:inReplyTo}:{})};
  }
  queueMessageEvent(messageId,title,sub) {
    sub=this.db.prepare('SELECT * FROM subscriptions WHERE id=?').get(sub.id);
    if(!this.subscriptionActive(sub)||!this.mayAct(sub.worker,messageId)) return null;
    const eventId=`evt_${randomUUID()}`;
    const body=JSON.stringify({eventId,name:'assignment.available',timestamp:this.stamp(),data:{message_id:messageId,title},cursor:null});
    this.db.prepare("INSERT INTO notifications(id,kind,request_id,message_id,subscription_id,body,created_at,wake_kind) VALUES(?,?,?,?,?,?,?,'message')").run(eventId,'event',null,messageId,sub.id,body,this.stamp());
    return eventId;
  }
  untell(id,worker=null) { return this.transaction(() => {
    const row=this.getMessage(id,worker);
    if(row.status==='acknowledged') throw new Error('message already acknowledged');
    if(row.status!=='withdrawn') {
      this.db.prepare("UPDATE messages SET status='withdrawn' WHERE message_id=?").run(id);
      this.db.prepare("UPDATE notifications SET state='suppressed',last_error='message withdrawn' WHERE message_id=? AND state IN ('pending','failed')").run(id);
    }
    return this.getMessage(id);
  }); }
  messageBindingForWorker(id,worker) {
    const binding=this.db.prepare(`SELECT m.request_id,a.status FROM work_messages m
      JOIN assignments a ON a.request_id=m.request_id WHERE m.message_id=?`).get(id);
    if(!binding||!this.mayAct(worker,binding.request_id)) return {};
    return {bound_request_id:binding.request_id,stale:!['queued','claimed'].includes(binding.status)};
  }
  // A message that concerns one job closes when that job ends: once the bound assignment is no longer
  // queued or claimed (finished or cancelled), the message stops counting as unread and leaves the
  // inbox list, including messages sent before this rule existed. It stays readable by id (getMessage).
  // One indexed projection for the inbox hot path: the worker's pending messages with retained
  // closed rows excluded in SQL, a bounded page, and the full unread total from the same query.
  // Retained closed rows therefore cost no per-row mayAct/messageClosed/binding queries, and the
  // page bound applies after exclusion, so closed rows cannot crowd unread messages off the page.
  // canSee is worker===target_worker for a configured worker, so both checks fold into the query.
  // A completed poll counts only the messages it showed. Show unseen messages first, newest first within each pass.
  // A repeat is new again. Listing is never an acknowledgement. The owner receipt still asks for the oldest.
  unreadInbox(worker='dot',limit=50,{oldest=false}={}) {
    if(!canSee(this.workers,worker,worker)) return {messages:[],total:0};
    const page=(order,count)=>this.db.prepare(`SELECT m.message_id,m.preview,m.created_at,m.told_count,m.last_told_at,m.in_reply_to,w.request_id AS bound_request_id,
        a.target_worker AS bound_target_worker,COUNT(*) OVER() AS total
      FROM messages m
      LEFT JOIN work_messages w ON w.message_id=m.message_id
      LEFT JOIN assignments a ON a.request_id=w.request_id
      WHERE m.status='pending' AND m.target_worker=? AND (a.request_id IS NULL OR a.status IN ('queued','claimed'))
      ORDER BY ${order} LIMIT ?`).all(worker,count);
    const rows=page(oldest?'m.created_at,m.message_id':'m.inbox_listings,COALESCE(m.last_told_at,m.created_at) DESC,m.told_count DESC,m.message_id DESC',limit);
    // While new messages keep coming, the oldest would never be on the page: when not all fit, it has the last place.
    if(!oldest&&limit>1&&rows[0]?.total>limit) {
      const first=page('m.inbox_listings,COALESCE(m.last_told_at,m.created_at),m.rowid',2).find(row=>row.message_id!==rows[0].message_id);
      if(first&&!rows.some(r=>r.message_id===first.message_id))rows[limit-1]=first;
    }
    return {total:rows[0]?.total??0,messages:rows.map(({bound_request_id,bound_target_worker,total,told_count,last_told_at,in_reply_to,...r})=>{const m={...r,...Store.repeatFields(told_count,last_told_at),...(in_reply_to?{in_reply_to}:{})};return bound_request_id&&bound_target_worker===worker?{...m,bound_request_id,stale:false}:m;})};
  }
  // Owner socket only: messages older than thirty minutes that a worker has not read, although it has asked for jobs or
  // taken one since. Reading this writes nothing. Every /status runs it, so it never walks all messages or claims: one row
  // of the claims per worker, and the newest 500 messages still marked pending, which include those of ended jobs.
  ownerUnreadMessageWarnings() {
    const cutoff=new Date(this.nowMs()-30*60_000).toISOString();
    const seen=new Map(this.claimHistoryWorkers().map(worker=>[worker,this.claimHistoryTime(worker,true)??'']));
    for(const {worker,asked_at} of this.db.prepare('SELECT worker,max(last_list_pending_at) asked_at FROM worker_activity GROUP BY worker').all())
      if((asked_at??'')>(seen.get(worker)??'')) seen.set(worker,asked_at);
    const unread=this.db.prepare(`SELECT m.message_id,m.target_worker AS worker,m.created_at,m.text AS preview
      FROM (SELECT message_id FROM messages WHERE target_worker=? AND status='pending' AND created_at<=? AND created_at<?
        ORDER BY created_at DESC,message_id DESC LIMIT 500) recent
      CROSS JOIN messages m ON m.message_id=recent.message_id
      LEFT JOIN work_messages w ON w.message_id=m.message_id
      LEFT JOIN assignments a ON a.request_id=w.request_id
      WHERE m.acknowledged_at IS NULL AND (a.request_id IS NULL OR a.status IN ('queued','claimed'))`);
    const rows=[...seen].flatMap(([worker,at])=>at?unread.all(worker,cutoff,at):[])
      .sort((a,b)=>a.created_at.localeCompare(b.created_at)||a.message_id.localeCompare(b.message_id));
    return rows.map(row=>({...row,preview:Array.from(String(redactOutput(row.preview??''))
      .replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu,' ').replace(/\s+/g,' ').trim()).slice(0,80).join('')}));
  }
  // Add this to the private owner tell receipt, not to the worker's messages.
  ownerTellReceipt(result) {
    const worker=this.db.prepare('SELECT target_worker FROM messages WHERE message_id=?').get(result.message_id)?.target_worker;
    const inbox=worker?this.unreadInbox(worker,1,{oldest:true}):{total:0,messages:[]};
    return {...result,unread:{count:inbox.total,oldest_at:inbox.messages[0]?.created_at??null}};
  }
  // Unread counts by message kind for the inbox (list_pending) reply: every unread message, not just
  // the first page the list shows. Inbox messages are the one kind today.
  unreadByKind(worker='dot') { return {message:this.unreadInbox(worker,1).total}; }
  listMessages(worker='dot') { return this.unreadInbox(worker).messages; }
  getMessage(id,worker=null) {
    if(worker!==null&&!this.mayAct(worker,id)) throw new Error('message not found');
    const found=this.db.prepare('SELECT message_id,text,text_sha256,preview,status,created_at,acknowledged_at,told_count,last_told_at,in_reply_to FROM messages WHERE message_id=?').get(id);
    if(!found) throw new Error('message not found');
    // An agent that comes back has no memory of what it wrote, so its own words stand beside the answer.
    const {told_count,last_told_at,in_reply_to,...rest}=found;
    const row={...rest,...Store.repeatFields(told_count,last_told_at),...(in_reply_to?{in_reply_to,you_wrote:agentMessages(this.db).get(in_reply_to)?.text??null}:{})};
    return worker===null?row:{...row,...this.messageBindingForWorker(id,worker)};
  }
  // rel91: a notice told more than once shows how often and when last; a notice told once reads as before.
  static repeatFields(toldCount,lastToldAt) { return toldCount>1?{told_count:toldCount,last_told_at:lastToldAt}:{}; }
  ackMessage(id,worker='dot') { return this.transaction(() => {
    if(!this.mayAct(worker,id)) throw new Error('message not found');
    const row=this.db.prepare('SELECT status FROM messages WHERE message_id=?').get(id);
    if(!row) throw new Error('message not found');
    if(row.status==='withdrawn') throw new Error('message withdrawn');
    if(row.status!=='acknowledged') {
      const at=this.stamp();
      this.db.prepare("UPDATE messages SET status='acknowledged',acknowledged_at=? WHERE message_id=?").run(at,id);
      const binding=this.db.prepare(`SELECT m.request_id FROM work_messages m JOIN assignments a ON a.request_id=m.request_id
        WHERE m.message_id=? AND a.status IN ('queued','claimed')`).get(id);
      if(binding) {
        // This receipt records worker-inbox acknowledgment while work is open. It does not wake the parent.
        const event=this.db.prepare("INSERT INTO progress(request_id,note,created_at,worker,source) VALUES(?,?,?,?,'dalan')")
          .run(binding.request_id,`Worker inbox ${worker} acknowledged message ${id}.`,at,worker);
        this.db.prepare('UPDATE work_messages SET progress_id=? WHERE message_id=?').run(event.lastInsertRowid,id);
      }
    }
    return this.getMessage(id);
  }); }
  // Resume wake. DALAN_RESUME_IDLE_MS (default 120000; 0 disables everything below). A claim is idle when its holder made no
  // claim-bearing call (progress, workspace tools, finish, a repeated claim) for that long. last_claim_activity_at is the clock, not
  // last_tool_at: a read-only get names no claim_id and must not end the idle state before the resuming run calls claim.
  resumeIdleMs() {
    if(this.resumeIdleOption!==undefined) return this.resumeIdleOption;
    const raw=readEnv('DALAN_RESUME_IDLE_MS');
    if(raw===undefined||raw==='') return defaultResumeIdleMs;
    const n=Number(raw);
    return Number.isInteger(n)&&n>=0?n:defaultResumeIdleMs;
  }
  claimIdleMs(c) { return this.nowMs()-Date.parse(c.last_claim_activity_at??c.claimed_at); }
  // A running check is one long tool call: the claim is busy while it runs, so it is never idle (a resume would fence it).
  isIdleClaim(c) { const limit=this.resumeIdleMs(); return limit>0&&!this.workerRunCapEnded(c)&&!this.handoffAwaitingStart(c)&&this.leaseExpired(c)&&this.claimIdleMs(c)>=limit&&!this.db.prepare("SELECT 1 FROM check_jobs WHERE request_id=? AND status='running' LIMIT 1").get(c.request_id); }
  // This worker's expired claims, eligible only after verified host cessation.
  idleClaims(worker) {
    if(this.resumeIdleMs()<=0) return [];
    return this.db.prepare(`SELECT c.* FROM assignments a CROSS JOIN claims c USING(request_id) WHERE a.status='claimed' AND a.cancelled_at IS NULL AND c.state='active' AND c.worker=? AND NOT ${expired(this.nowMs(),'a')}
      AND NOT EXISTS(SELECT 1 FROM question_parks qp WHERE qp.claim_id=c.claim_id) ORDER BY c.last_claim_activity_at`).all(worker).filter(c=>this.isIdleClaim(c)&&this.fenceReleases(c));
  }
  workerClaimGapMs(worker) {
    const gaps=this.limits.workerClaimMinGapMs??{};
    return Object.hasOwn(gaps,worker)?gaps[worker]:0;
  }
  workerHeartbeatMs(worker) {
    const intervals=this.limits.workerHeartbeatMs??{};
    return Object.hasOwn(intervals,worker)?intervals[worker]:null;
  }
  // The due time is reply guidance only; it never renews or fences a grant.
  workerHeartbeatFields(worker,claim) {
    const ms=this.workerHeartbeatMs(worker);
    if(ms===null||!claim) return {};
    const activity=Date.parse(claim.last_claim_activity_at??claim.claimed_at);
    return {progress_due_at:iso(Math.min(activity+ms,Date.parse(this.leaseExpiresAt(claim))))};
  }
  // Whether the caller's own live claim holds this job, for a worker get. A worker that keeps its own list of
  // running jobs otherwise counts a finished job, or one whose claim ended, as a full slot and stops claiming.
  // Ownership is liveHeldClaim's test: this worker and subject, an active claim, an unexpired lease. Whether the job
  // still uses a lane is laneCharges, the set free_lanes counts, so "slot free" is said only when the lane is free.
  workerSlotFacts(row,worker,subject) {
    const c=row.status==='claimed'?this.db.prepare("SELECT * FROM claims WHERE request_id=? AND state='active' AND worker=? AND subject=?").get(row.request_id,worker,subject):null;
    if(c&&!this.leaseExpired(c)) return {holds_your_slot:true,uses_your_lane:true};
    const charged=this.laneCharges(subject,worker).has(row.request_id);
    const what=row.status==='queued'?'it is queued'
      :row.status==='claimed'?'no live claim of yours holds it'
      :`it is ${row.status}`;
    // rel91: a queued job this worker's claim would refuse now is not offered (offerRefusals); say that refusal, not "claim it".
    const refusal=row.status==='queued'&&!charged?this.offerRefusalFor(row.request_id,worker):null;
    const note=charged
      ? `Not yours: ${what}, so do not work on it. It still uses one of your lanes until the bridge clears it (a lapsed claim is swept; a held run needs stop proof). Do not count that lane as free yet.`
      : row.status==='queued'
        ? refusal?this.offerRefusalNote(refusal):'Not yours; slot free. You hold no live claim on this job; it is queued. Claim it to work on it; otherwise leave it.'
        : `Not yours; slot free. ${what[0].toUpperCase()+what.slice(1)} and it uses none of your lanes. Drop it from your active list and stop calling get on it.`;
    return {holds_your_slot:false,uses_your_lane:charged,slot_note:note,...(refusal?{claim_refusal:refusal}:{})};
  }
  workerGetHeartbeat(row,worker,subject,claimId) {
    const c=row.claim;
    if(row.status!=='claimed'||row.cancellation_requested||c?.state!=='active'||c.worker!==worker||c.subject!==subject||
      (claimId!==undefined&&c.claim_id!==claimId))return {};
    // The public projection omits the boot clock; use the live row for an absolute cap.
    const live=c.run_cap_deadline_at?this.liveHeldClaim(c.request_id,c.claim_id,subject,worker):!this.leaseExpired(c)&&c;
    return live?this.workerHeartbeatFields(worker,live):{};
  }
  workerGetLease(id,worker,subject,claimId,connectionId=null,renewed=false) {
    if(claimId===undefined) return {claim_lease:{mode:'request_only',
      guidance:'Use progress with your current claim ID. After reacquisition, a get without claim_id cannot renew the new claim.'}};
    const c=this.liveHeldClaim(id,claimId,subject,worker);
    if(!c||this.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(id)?.status!=='claimed') return {claim_lease:{mode:'not_current',renewed:false,
      guidance:'This claim is not a current live grant. Stop using it; do not borrow another claim ID from get.'}};
    this.assertMutationConnection(id,c,connectionId);
    const explicit=this.isProtocolJob(id),expires=this.leaseExpiresAt(c);
    // A read is no evidence the run is working (a detached keepalive once renewed stopped runs), so say it plainly.
    return {claim_lease:{mode:explicit?'explicit_renewal':'current',renewed:!explicit&&renewed===true,
      epoch:c.epoch,lease_expires_at:expires,
      guidance:explicit?'Protocol jobs require renew_claim before this deadline; get does not renew them.':
        `get does not renew this claim; it ends at ${expires}. While you work, send progress with this claim before then (a short note is enough), and stop if it expires.`}};
  }
  heartbeatForHeldClaim(id,claimId,worker) {
    if(this.workerHeartbeatMs(worker)===null||!claimId) return {};
    return this.workerHeartbeatFields(worker,this.db.prepare("SELECT * FROM claims WHERE request_id=? AND claim_id=? AND worker=? AND state='active'").get(id,claimId,worker));
  }
  guidanceFor(worker,assignment,claimId=null) {
    const settings=this.workers.workers.get(worker);
    const base=settings?.guidance==='resume'?`${workerGuidance} ${resumeNudge(this.resumeIdleMs()||defaultResumeIdleMs)}`:workerGuidance;
    const gap=this.workerClaimGapMs(worker)?`${base} Work this claim and report it before you claim another.`:base;
    const heartbeat=this.workerHeartbeatMs(worker);
    return implementationGuidance(heartbeat===null?gap:`${gap} Call progress with a short note at least every ${heartbeat/1000} seconds while you work, even when nothing changed.`,assignment,
      {workspaceReads:this.workspaceReadsAvailable(worker,assignment?.request_id),...this.storedMode(assignment?.request_id),...this.publicationGuidanceOptions(worker,assignment,claimId),claimed:!!claimId});
  }
  // The execution and review flag that the job was stored with, for the text that tells the worker what it may do.
  storedMode(id) {
    const row=id?this.db.prepare('SELECT execution,review FROM assignments WHERE request_id=?').get(id):null;
    return row?{execution:row.execution,review:row.review===1}:{};
  }
  // v3 Amendment 12: the runs that were told to push and open the draft. A run is marked before the text leaves, so the mark and the
  // instruction cannot disagree. Every other job is told to return the sealed patch.
  workerPushRow(id) {
    return this.db.prepare('SELECT * FROM worker_push_jobs WHERE request_id=?').get(id)??null;
  }
  workerPushGuided(id) {
    return this.db.prepare('SELECT 1 FROM worker_push_jobs WHERE request_id=? AND guided_at IS NOT NULL').get(id)!==undefined;
  }
  // The draft that this run opens itself, or null: the one answer that every reply about the job to its holder uses.
  // An ephemeral view for the exact current authenticated holder, not a stored
  // assignment or a filesystem operation.
  workerFolderView(assignment,claimId,subject,worker,connectionId) {
    const id=assignment?.request_id, folder=workFolder(id,assignment?.execution_scope);
    if(!folder||!claimId||!subject||!this.mayAct(worker,id))return assignment;
    const grant=this.liveHeldClaim(id,claimId,subject,worker);
    if(!grant)return assignment;
    try { this.assertMutationConnection(id,grant,connectionId); }
    catch { return assignment; }
    return {...assignment,work_folder:folder};
  }
  ownPullRequest(worker,assignment,claimId) {
    const push=this.publicationGuidanceOptions(worker,assignment,claimId).workerPush;
    return push?{opened_by:'you',...push,base_sha:assignment.inputs[0].base_sha,approved_by:'owner'}:null;
  }
  publicationGuidanceOptions(worker,assignment,claimId=null) {
    const id=assignment?.request_id;
    if(assignment?.execution_scope!=='implementation'||!id||!claimId||!this.ownerIssuer) return {};
    try {
      const target=this.ownerSettingTarget(id);
      if(!target||this.storedMode(id).review) return {}; // a review changes nothing, so it has nothing to open
      // The owner's file is read now, so a worker taken off the list gets no push guidance for its next run. A file that cannot be
      // read is caught below and means patch only.
      const repo=assignment.inputs[0].github_repo, setting=this.readAutoDraft(repo,id);
      return this.inTransaction(()=>{
        // Record the setting that was read, also when it lets nobody push. The repository's name stays behind the keyed digest.
        const config=this.w1ConfigWitness.observe('worker_push',worker,this.ownerIssuer,[repo.toLowerCase(),trustsWorker(setting,worker),[...(setting?.branches??[])].sort()]);
        const claim=this.db.prepare("SELECT c.* FROM claims c JOIN assignments a USING(request_id) WHERE request_id=? AND c.claim_id=? AND c.worker=? AND c.state='active' AND a.status='claimed' AND a.cancelled_at IS NULL").get(id,claimId,worker);
        if(!claim||this.leaseExpired(claim)||this.workerRunCapEnded(claim))return {};
        const workerPush=workerPushDecision({worker,assignment,epoch:claim.epoch,target,setting,authority:this.publicationAuthority(id)});
        if(!workerPush)return {};
        this.w1ConfigWitness.bind(config,id,claim.claim_id,'worker_push_guidance');
        const now=this.stamp();
        this.db.prepare(`INSERT INTO worker_push_jobs(request_id,asked_by,asked_at,guided_at,guided_worker,guided_branch) VALUES(?,'owner',?,?,?,?)
          ON CONFLICT(request_id) DO UPDATE SET guided_at=COALESCE(guided_at,excluded.guided_at),guided_worker=excluded.guided_worker,guided_branch=excluded.guided_branch`).run(id,now,now,worker,workerPush.branch);
        return {workerPush};
      });
    } catch { return {}; } // An unreadable fact means patch only.
  }
  // Set by the server, which alone knows whether workspace tools are enabled for a worker. Without it, no guidance
  // or finish check points a worker at tools it may not have.
  workspaceReadsAvailable(worker,id) {
    try { return typeof this.workspaceReads==='function'&&this.workspaceReads(worker,id)===true; } catch { return false; }
  }
  // A read-only repository job that ends blocked without ever reading its workspace has no verdict:
  // the worker most often stopped on its own clone. Once per claim, the bridge turns that finish back with the
  // route that works. The marker is a bridge note, so the turn-back is durable and visible in owner_notes.
  unreadRepositoryFinish(id,claim,outcome,worker,summary) {
    if(outcome!=='blocked') return null;
    // Reading the workspace cannot change a scope denial, an unclear brief or a decision only the owner can make, and a worker
    // that gives its own reason has said that it stops.
    if(outcome==='blocked'&&['scope_denied','brief_unclear','needs_decision','other'].includes(blockedReportReason(summary))) return null;
    if(claim.first_workspace_tool_at!=null||!this.workspaceReadsAvailable(worker,id)) return null;
    const row=this.db.prepare('SELECT payload FROM assignments WHERE request_id=?').get(id);
    if(!row||!repositoryReadJob(JSON.parse(row.payload))) return null;
    const noteId=`note_bridge_unread_${claim.claim_id}`;
    if(this.db.prepare('SELECT 1 FROM owner_notes WHERE id=?').get(noteId)) return null;
    const text=`Finish not stored: this job has no verdict and its workspace was never read. ${REPOSITORY_READ_GUIDANCE} Then finish again. If the workspace tools also fail, finish blocked with their error.`;
    this.db.prepare('INSERT INTO owner_notes(id,request_id,at,text) VALUES(?,?,?,?)').run(noteId,id,this.stamp(),text);
    return {request_id:id,status:'claimed',terminal:false,deferred:true,guidance:text};
  }
  // The marker is a bridge note, so the turn-back happens once per claim and is visible in owner_notes.
  turnBackSealedPatch(id,claimId,subject,worker,connectionId) {
    const claim=this.assertFinishNoteClaim(id,claimId,subject,worker,connectionId);
    this.db.prepare('INSERT OR IGNORE INTO owner_notes(id,request_id,at,text) VALUES(?,?,?,?)').run(`note_bridge_patch_${claim.claim_id}`,id,this.stamp(),SEALED_PATCH_TURN_BACK);
    return {request_id:id,status:'claimed',terminal:false,deferred:true,reason:'sealed_patch_is_completed',guidance:SEALED_PATCH_TURN_BACK};
  }
  // Once per claim, a needs_decision ending is turned back into a question. The note records the turn-back.
  turnBackDecision(id,claimId,subject,worker,connectionId) {
    const claim=this.assertFinishNoteClaim(id,claimId,subject,worker,connectionId);
    this.db.prepare('INSERT OR IGNORE INTO owner_notes(id,request_id,at,text) VALUES(?,?,?,?)').run(`note_bridge_decision_${claim.claim_id}`,id,this.stamp(),DECISION_QUESTION_TURN_BACK);
    return {request_id:id,status:'claimed',terminal:false,deferred:true,reason:'decision_needs_question',guidance:DECISION_QUESTION_TURN_BACK};
  }
  claimGapRemainingMs(id,subject,worker,active) {
    const gap=this.workerClaimGapMs(worker);
    if(!gap)return 0;
    const now=this.nowMs();
    return (active??this.activeClaims(subject,worker,id)).reduce((max,claim)=>{
      if(claim.subject!==subject||this.leaseExpired(claim))return max;
      const age=now-Date.parse(claim.claimed_at);
      return Number.isFinite(age)?Math.max(max,gap-Math.max(0,age)):max;
    },0);
  }
  assertClaimGap(id,subject,worker,active) {
    const remaining=this.claimGapRemainingMs(id,subject,worker,active);
    if(remaining>0)throw Object.assign(new Error(`claim_throttled: Work this claim and report it before you claim another. Retry after ${Math.ceil(remaining/1000)} seconds.`),
      {observedOwnerLimit:'worker_claim_min_gap_ms',observedOwnerKind:'claim_throttled'});
  }
  // One bit for the public wake signal: eligible queued work targets one of these workers.
  hasQueuedFor(workerNames) { return this.waitingFor(workerNames).some(()=>true); }
  // Since when the oldest job that this worker could take waits, or null.
  waitingSince(worker) {
    let oldest=null;
    for(const {created_at} of this.waitingFor([worker])) if(oldest===null||created_at<oldest) oldest=created_at;
    return oldest;
  }
  waitingFor(workerNames) {
    if(!workerNames.length) return [].values();
    const blocked=this.destinationBlockRecheck(), legacyClosed=w1LegacyAdmissionClosed(this.w1Release);
    // W1-19: after the legacy cutover a queued legacy job is never granted, so it never wakes a worker (as listPending).
    return this.db.prepare(`SELECT request_id,consumer,payload,target_worker,execution,delivery,created_at FROM assignments WHERE status='queued' AND cancelled_at IS NULL AND ${live(this.nowMs())} AND ${claimable('assignments')} AND target_worker IN (${workerNames.map(()=>'?').join(',')})`)
      .iterate(...workerNames).filter(row=>!(legacyClosed&&w1IsLegacyRow(row))&&!isReleaseProbeRow(row)&&!blocked(row.request_id,row)&&!this.inputAuthority.isBlocked(row.request_id)&&!this.diskBuildHold(row.target_worker,JSON.parse(row.payload))&&this.repositoryOfferReady(JSON.parse(row.payload),row.target_worker));
  }
  // Wake bit: queued work, or an expired own claim ready for regrant.
  hasWakeFor(worker) {
    if(this.hasQueuedFor([worker]))return true;
    const blocked=this.destinationBlockRecheck();
    const assignment=this.db.prepare('SELECT request_id,payload,target_worker,execution,delivery FROM assignments WHERE request_id=?');
    return this.idleClaims(worker).some(c=>{
      const row=assignment.get(c.request_id);
      return !isReleaseProbeRow(row)&&!blocked(c.request_id,row)&&!this.inputAuthority.isBlocked(c.request_id)&&this.repositoryOfferReady(JSON.parse(row.payload),worker)&&this.w1MayRotate(c,worker);
    });
  }
  signalPendingCount(worker) {
    if(this.paused())return 0;
    return this.listPending(worker,{batch:true,signalCount:true});
  }
  // R-33b: a value that changes when this process writes the database or another connection commits to it.
  changeStamp() {
    this.changeStampReads??={written:this.db.prepare('SELECT total_changes() AS n'),committed:this.db.prepare('PRAGMA data_version')};
    return `${this.changeStampReads.written.get().n}:${Object.values(this.changeStampReads.committed.get())[0]}`;
  }
  // The slot plan is written before preflight. Each grant writes its historical
  // receipt in the claim transaction, and closing the plan fences every later
  // attempt to grant one of its remaining slots.
  async claimBatch({next,available,worker,subject,connectionId,claimant,acquisitionId,leaseMs,heartbeatMs,runTimeoutMs},grant) {
    if(!Number.isInteger(next)||next<1||next>8) throw new Error('invalid next');
    if(typeof acquisitionId!=='string'||!/^[A-Za-z0-9_-]{1,128}$/.test(acquisitionId)) throw new Error('batch claim requires acquisition_id');
    const hash=(...values)=>createHash('sha256').update(JSON.stringify(values)).digest('hex');
    const digest=hash(worker,subject,acquisitionId);
    const key='claim_batch_v1_'+digest;
    const parameters=hash(connectionId,claimant,next,leaseMs??null,...(heartbeatMs===undefined?[]:[heartbeatMs,runTimeoutMs]));
    const planMemo=new Map();
    const {plan,retry,runCap}=this.transaction(()=>{
      this.assertLiveConnection(acquisitionId,worker,connectionId);
      const previous=this.batchPlan(key);
      if(previous) {
        if(previous.parameters!==parameters) throw new Error('batch acquisition parameters changed');
        return {plan:previous,retry:true};
      }
      if(this.paused()) throw new Error(pausedClaimMessage);
      this.assertTrustedClock();
      // W1.3: a typed hold on this worker's realm and capability keeps that job out of the plan; other capabilities proceed.
      // W1.1: the plan's visibility answers are reused by this batch's own chooser checks below, so a
      // costly repository check runs once per row for the whole batch, not again at each grant.
      // W1-03 (Amendment 6): this poll's reservation is at most the route's width; an unqualified route gets one seat.
      const route_reservation=this.routeReservation(worker,subject,connectionId);
      const width=route_reservation.width;
      const free=this.freeLanes(subject,worker);
      const reserved=this.admissionReservation(worker)?.request_id;
      const reservedCredit=reserved&&this.freeLanes(subject,worker,this.limits.laneCapacity??6,this.capacity,reserved)>free?1:0;
      const offered=Math.floor(available);
      const candidates=offered>0?this.w1WithPlanMemo(planMemo,()=>this.ordinaryBatchReady(worker,Math.min(next,offered,width),commitGeneration(subject,connectionId))).map(item=>item.request_id)
        .filter(rid=>!this.allocatorHoldFor(worker,worker,this.db.prepare('SELECT execution FROM assignments WHERE request_id=?').get(rid)?.execution??'none','batch')):[];
      // Reserved credit belongs only to its request, never to a spare batch slot.
      const capacityRoom=Math.min(offered,free+(candidates.includes(reserved)?reservedCredit:0));
      const eligible=candidates.slice(0,capacityRoom);
      // Do not let a later reserved candidate lend its credit to an unrelated earlier one.
      if(eligible.length>free&&!eligible.includes(reserved)) eligible.pop();
      // Advice may predate a competing claim. Do not prepare work for a slot
      // the current allowance already rules out; the grant guard still rechecks after preflight.
      const unstarted=this.ordinaryUnstartedClaimRoom(subject,worker);
      const ids=unstarted===null?eligible:eligible.slice(0,unstarted);
      const slots=Array.from({length:next},(_,slot)=>{
        if(slot<ids.length)return {slot,request_id:ids[slot],status:'pending'};
        if(slot>=width)return {slot,status:'not_granted',reason:'reservation_width'};
        if(unstarted!==null&&slot>=unstarted&&(slot<eligible.length||slot>=offered&&unstarted<=offered)) {
          return {slot,...(eligible[slot]?{request_id:eligible[slot]}:{}),status:'not_granted',reason:'unstarted_claim_limit'};
        }
        // Retain evidence of a concrete queued candidate refused by the refreshed lane cap.
        if(candidates[slot]&&slot>=eligible.length) return {slot,request_id:candidates[slot],status:'not_granted',reason:'capacity_unavailable'};
        return {slot,status:'not_granted',reason:slot>=offered?'capacity_unavailable':'no_eligible_work'};
      });
      // Keep format 2 slot keys on rollback. Older readers see replay-only
      // even if the new plan sealed zero grants.
      const queue_entries=ids.map(id=>this.batchQueueEntry(id));
      const fresh={parameters,ids,queue_entries,...(w1Live()?{route_reservation}:{}),format:2,granted:true,settlement:{sealed:false,slots}};
      this.db.prepare('INSERT INTO bridge_state(key,value) VALUES(?,?)').run(key,JSON.stringify(fresh));
      reserveBatchSlotsInTransaction(this,digest,slots); // W4: all planned slots or none (w4-batch-slot.mjs)
      return {plan:fresh,retry:false,runCap:this.acquireWorkerRunCap(worker,subject,acquisitionId)};
    });

    const firstReplies=new Map();
    const perJob=(id,slot)=>plan.format===2?`batch_${digest}_${slot}`:'batch_'+hash(key,id);
    if(retry) {
      // In-process exact replays share the original settlement. With no
      // operation in flight here (e.g. restart), close the durable prefix.
      await this.batchSettlements.get(key);
    } else {
      const settle=Promise.resolve().then(async()=>{
        const refused=new Map(), observedLimits=new Map();
        const observe=(slot,id,setting,kind)=>{try{if(setting)observedLimits.set(slot,{sender:subject,worker,setting,kind,requestId:id});}catch{}};
        const recordConnectionRevocation=error=>{
          if(!plan.route_reservation||error?.destination?.error!=='connection_not_live')return;
          for(const slot of this.batchPlan(key).settlement.slots)
            if(slot.status==='pending')refused.set(slot.slot,'connection_not_live');
        };
        try {
          for(const [slot,id] of plan.ids.entries()) {
            const livePlan=this.batchPlan(key);
            if(livePlan.settlement.sealed) break;
            // A preceding slot may have waited in preflight. Check the exact
            // connection again before starting any fresh preparation. A revoked
            // caller receives no receipt; finally still seals the issued prefix.
            this.assertLiveConnection(id,worker,connectionId);
            const preparationRefusal=this.paused()?'admission_paused':
              this.workerRunCapEnded(runCap)?'run_cap_ended':
              !this.routeReservationAllows(livePlan.route_reservation,slot,worker,subject,connectionId)?'route_width_changed':
              !this.matchesBatchQueueEntry(livePlan,slot,id)?'queue_entry_changed':
              this.ordinaryUnstartedClaimRoom(subject,worker,id)===0?'unstarted_claim_limit':
              (this.freeLanes(subject,worker,this.limits.laneCapacity??6,this.capacity,id)<=0||
                this.workerClaimSlotRefusal(worker,id))?'capacity_unavailable':
              !this.ordinaryBatchOriginalReady(id)?'claim_refused':null;
            if(preparationRefusal) {
              refused.set(slot,preparationRefusal);
              try {
                if(preparationRefusal==='unstarted_claim_limit')observe(slot,id,this.holdsUnworkedClaim(subject,worker,id)?'worker_start_window_ms':
                  Object.hasOwn(this.limits.workerMaxUnstartedClaims??{},worker)?'worker_max_unstarted_claims':'max_unstarted_claims','unstarted_claim_limit');
                else if(preparationRefusal==='capacity_unavailable')observe(slot,id,this.workerClaimSlotRefusal(worker,id)?.ownerLimit,'capacity_full');
              } catch {}
              continue;
            }
            let unprepared=false;
            try {
              let reply;
              this.w1BatchMemos.set(perJob(id,slot),planMemo);
              try {reply=await grant(id,perJob(id,slot),'queued',runCap);}
              finally {this.w1BatchMemos.delete(perJob(id,slot));}
              if(!reply) break; // The transport stopped asking for more grants.
              if(reply.claim_id&&!reply.error) {
                this.unpreparedJobs.delete(id);
                firstReplies.set(id,reply);
                continue;
              }
            } catch(error) {
              recordConnectionRevocation(error);
              observe(slot,id,error?.observedOwnerLimit,error?.observedOwnerKind??error?.code);
              unprepared=error?.code==='DOT_BRIDGE_INFRASTRUCTURE';
              if(error?.code==='worker_low_disk') {
                // A disk observation may arrive after the batch plan. Keep the very same bounded
                // explanation from the single-claim refusal, not an uninformative claim_refused.
                refused.set(slot,{reason:error.code,message:error.message});
              } else if(['unstarted_claim_limit','queue_entry_changed','run_cap_ended','route_width_changed','worker_disk_full','workspace_unavailable','no_compatible_run_window','pinned_checkout_prepared_dependencies_unavailable'].includes(error?.code))
                refused.set(slot,error.code);
              if(error?.code==='capacity_full'||error?.message==='capacity_full'||error?.code==='capacity_unavailable') refused.set(slot,'capacity_unavailable');
              if(error?.message===pausedClaimMessage) refused.set(slot,'admission_paused');
            }
            // If a grant committed before the reply failed, preserve the issued prefix.
            // A refusal before commit affects only this slot, not the remaining planned jobs.
            if(this.batchPlan(key).settlement.slots[slot]?.status!=='pending') break;
            if(unprepared)this.unpreparedJobs.set(id,{worker,until:this.nowMs()+SKIP_AFTER_ELIGIBLE_MS});
            if(!refused.has(slot))refused.set(slot,'claim_refused');
          }
        } catch(error) {recordConnectionRevocation(error);throw error;}
        finally {
          const sealed=this.sealBatchPlan(key,refused);
          try {for(const [slot,event] of observedLimits) if(sealed.settlement.slots[slot]?.status==='not_granted')this.observeOwnerLimit?.(event);}catch{}
        }
      });
      this.batchSettlements.set(key,settle);
      try {await settle;}
      finally {this.batchSettlements.delete(key);}
    }

    const settled=this.sealBatchPlan(key);
    const candidates=[];
    const currentHeld=(id,slot)=>{
      const recorded=settled.settlement?.slots[slot];
      if(settled.settlement&&recorded?.status!=='granted')return null;
      const held=this.db.prepare("SELECT c.* FROM claims c JOIN assignments a USING(request_id) WHERE c.request_id=? AND a.status='claimed' AND a.cancelled_at IS NULL").get(id);
      if(held?.worker!==worker||!this.isExactClaimRetry(held,claimant,subject,perJob(id,slot)))return null;
      if(recorded&&(recorded.claim_id!==held.claim_id||recorded.epoch!==held.epoch))return null;
      this.assertRetryConnection(id,held,worker,connectionId);
      this.assertAttachmentRecipientQualified(id);
      return held;
    };
    for(const [slot,id] of plan.ids.entries()) {
      try {
        const held=currentHeld(id,slot);
        if(!held)continue;
        const reply=firstReplies.get(id)??await grant(id,perJob(id,slot),'retry');
        if(reply?.claim_id===held.claim_id&&!reply.error)candidates.push({slot,id,reply,epoch:held.epoch});
      } catch { /* Current holder authority can change while the receipt remains sealed. */ }
    }
    // A later reply can have awaited preflight or readback after an earlier one was collected.
    // Use one bounded local snapshot before disclosure; historical slots are not current authority.
    const claims=this.transaction(()=>{
      this.assertLiveConnection(acquisitionId,worker,connectionId);
      return candidates.flatMap(({slot,id,reply,epoch})=>{
        try {
          const held=currentHeld(id,slot);
          return held?.claim_id===reply.claim_id&&held.epoch===epoch?[reply]:[];
        } catch { return []; }
      });
    });
    if(!settled.settlement&&!claims.length) throw new Error('acquisition_id was already used for a batch whose claims have all ended; call claim again with a fresh acquisition_id');
    return {claims,retry,...(settled.settlement?{acquisition_receipt:{
      acquisition_id:acquisitionId,slots:settled.settlement.slots,
      ...(settled.route_reservation?{route_width:this.routeReservationView(settled.route_reservation)}:{})
    }}:{})};
  }

  // Like discovery, this is a read of known local blockers, not a fresh
  // queue scan or a preflight. Neither admission nor expiry settlement runs here.
  ordinaryBatchOriginalReady(id) {
    return !!this.db.prepare(`SELECT 1 FROM assignments WHERE request_id=? AND ${live(this.nowMs())}
      AND ${claimable('assignments')}`).get(id);
  }

  batchPlan(key) {
    const row=this.db.prepare('SELECT value FROM bridge_state WHERE key=?').get(key);
    return row?JSON.parse(row.value):null;
  }

  sealBatchPlan(key,refused) {
    return this.transaction(()=>{
      const plan=this.batchPlan(key);
      if(!plan.settlement||plan.settlement.sealed) return plan;
      plan.settlement.slots=plan.settlement.slots.map(slot=>{
        if(slot.status!=='pending')return slot;
        const refusal=refused?.get(slot.slot)??'interrupted';
        return {...slot,status:'not_granted',...(typeof refusal==='string'?{reason:refusal}:refusal)};
      });
      plan.settlement.sealed=true;
      this.db.prepare('UPDATE bridge_state SET value=? WHERE key=?').run(JSON.stringify(plan),key);
      settleBatchSlotsInTransaction(this,key,plan);
      return plan;
    });
  }

  batchQueueEntry(id) {
    const entry=this.db.prepare(`SELECT a.target_worker,COALESCE(c.epoch,0) preceding_epoch,
      CAST((SELECT max(l.rowid) FROM lifecycle_events l WHERE l.request_id=a.request_id
        AND l.type='queued' AND l.reason IS NOT 'expired_requeued') AS TEXT) queue_event
      FROM assignments a LEFT JOIN claims c USING(request_id)
      WHERE a.request_id=? AND a.status='queued' AND a.cancelled_at IS NULL
      AND NOT EXISTS(SELECT 1 FROM facade_withdrawals f WHERE f.request_id=a.request_id)`).get(id);
    // An epoch and a real queue event distinguish tenures even on the same
    // wall-clock tick. A learned deadline refresh did not leave the queue.
    return entry?[entry.target_worker,entry.preceding_epoch,entry.queue_event]:null;
  }

  matchesBatchQueueEntry(plan,slot,id) {
    // Already-persisted pre-upgrade batches retain their replay behavior.
    if(!Object.hasOwn(plan,'queue_entries'))return true;
    const expected=plan.queue_entries?.[slot];
    return plan.ids[slot]===id&&Array.isArray(expected)&&
      JSON.stringify(expected)===JSON.stringify(this.batchQueueEntry(id));
  }

  assertBatchQueueEntry(id,acquisitionId,worker,subject,connectionId) {
    if(!this.db.isTransaction)throw new Error('batch queue entry check requires a caller-owned transaction');
    const match=typeof acquisitionId==='string'&&/^batch_([a-f0-9]{64})_([0-7])$/.exec(acquisitionId);
    if(!match)return;
    const plan=this.batchPlan('claim_batch_v1_'+match[1]);
    if(plan?.format!==2||!Object.hasOwn(plan,'queue_entries'))return;
    const slot=Number(match[2]), pending=plan.settlement?.slots[slot];
    if(plan.settlement?.sealed||pending?.status!=='pending'||pending.request_id!==id)
      throw new Error('batch slot is no longer open');
    this.assertRouteReservation(plan.route_reservation,slot,worker,subject,connectionId);
    if(!this.matchesBatchQueueEntry(plan,slot,id))
      throw Object.assign(new Error('queue_entry_changed: a fresh batch is required for this queue entry'),{code:'queue_entry_changed'});
    return true;
  }

  // Part of the claim transaction. A late grant rolls back completely if
  // another process already recovered and sealed the operation.
  markBatchGrant(id,acquisitionId,batchMode) {
    const match=typeof acquisitionId==='string'&&/^batch_([0-9a-f]{64})_([0-7])$/.exec(acquisitionId);
    if(!match)return;
    const key='claim_batch_v1_'+match[1], index=Number(match[2]), plan=this.batchPlan(key);
    if(!plan||plan.format!==2) return;
    if(plan.settlement) {
      const slot=plan.settlement.slots[index];
      if(batchMode!=='queued'||plan.settlement.sealed||slot?.request_id!==id||slot.status!=='pending')
        throw new Error('batch slot is no longer open');
      const claim=this.db.prepare('SELECT * FROM claims WHERE request_id=?').get(id);
      plan.settlement.slots[index]={slot:index,request_id:id,status:'granted',claim_id:claim.claim_id,
        epoch:claim.epoch,lease_expires_at:this.leaseExpiresAt(claim),
        ...(claim.run_cap_deadline_at?{run_cap_deadline_at:claim.run_cap_deadline_at}:{}),...(claim.run_timeout_ms===null?{}:{
          run_deadline_at:iso(Date.parse(claim.claimed_at)+claim.run_timeout_ms)
        })};
    } else {
      if(plan.ids[index]!==id||plan.granted) return;
      plan.granted=true;
    }
    this.db.prepare('UPDATE bridge_state SET value=? WHERE key=?').run(JSON.stringify(plan),key);
  }

  destinationBlockRecheck() {
    // Check readiness against one lazy profile snapshot without granting approval.
    let loaded=false,failed=false,profile,loadError;
    const fail=error=>{ failed=true; loadError=error??new Error('destination configuration could not be loaded'); };
    const resolve=()=>{
      if(!loaded) {
        loaded=true;
        try {
          profile=this.destinationProfile();
          // An asynchronous resolver is invalid; its rejection must not surface as an unhandled one.
          if(profile&&typeof profile.then==='function') { Promise.resolve(profile).catch(()=>{}); fail(new Error('destination resolver must be synchronous')); }
        } catch(error) { fail(error); }
      }
      if(failed)throw loadError;
      return profile;
    };
    const approved=this.db.prepare('SELECT revision FROM destination_approvals WHERE request_id=?');
    return (id,row=null)=>{
      if(failed)return true; // a failed load is reported once per listing, whatever it threw or returned
      row??=this.db.prepare('SELECT payload,target_worker,execution FROM assignments WHERE request_id=?').get(id);
      const revision=approved.get(id)?.revision;
      try {
        const current=this.destinationSnapshot(row.target_worker,row.execution,JSON.parse(row.payload),{required:!!revision,resolve});
        return !(!revision&&!current||revision&&current?.revision===revision&&current.policy.allowed);
      } catch { return true; }
    };
  }
  ordinaryBatchReady(worker,limit=50,generation=undefined) {
    if(!Number.isInteger(limit)||limit<0||limit>50)throw new Error('invalid batch ready limit');
    return limit===0?[]:this.listPending(worker,{batch:true,batchReadyLimit:limit,generation});
  }
  // Shared by the pending listing and the W1 claim gate so both judge one selectable set.
  w1WithPlanMemo(memo,run) { this.w1PlanMemo=memo; try { return run(); } finally { this.w1PlanMemo=null; } }
  // pendingVisible through an optional per-batch memo keyed by request ID.
  w1Visible(a,worker,batch,memo=this.w1PlanMemo) {
    if(!memo)return this.pendingVisible(a,worker,batch);
    if(!memo.has(a.request_id))memo.set(a.request_id,this.pendingVisible(a,worker,batch));
    return memo.get(a.request_id);
  }
  // After the contract-v1 cutover a queued unnamed-legacy job gets no fresh grant (w1Selection, w1GateInTransaction), so no queue count,
  // pickup deadline or listing may treat it as work a claim can start. SQL form for the counts; a held legacy claim is not queued.
  legacyClosedSql(table) { return w1LegacyAdmissionClosed(this.w1Release)?` AND ${table}.consumer<>'${UNNAMED_LEGACY}'`:''; }
  // R-13b: queued legacy rows the cutover strands (no fresh grant: claim gate, chooser, pull selectable). Empty before it.
  // Bounded: consumer/deadline filter in SQL (named orders' options are never parsed in JS; an order past its routing
  // deadline is already expired per pull-queue project()/w1OrderSelectable, not stranded) and the scan is capped.
  // json_valid guards keep a malformed row skipped, as the old JS parse-and-continue did, instead of throwing.
  strandedLegacySql() {
    const hasOrders=!!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='policy_work_orders'").get();
    const now=this.stamp();
    const assignments=`SELECT request_id,created_at,'assignment' kind FROM assignments
      WHERE status='queued' AND consumer=? AND cancelled_at IS NULL
        AND (valid_until IS NULL OR valid_until>?)`;
    const orders=`SELECT request_id,created_at,'work_order' kind FROM policy_work_orders
      WHERE state='queued' AND child_request_id IS NULL AND json_valid(options) AND json_valid(routing)
        AND (json_extract(options,'$.consumer') IS NULL OR json_extract(options,'$.consumer')=?)
        AND json_extract(routing,'$.deadline_at')>?`;
    return {sql:hasOrders?`${assignments} UNION ALL ${orders}`:assignments,
      params:hasOrders?[UNNAMED_LEGACY,now,UNNAMED_LEGACY,now]:[UNNAMED_LEGACY,now]};
  }
  strandedLegacyJobs(limit=100,{unalertedOnly=false}={}) {
    if(!w1LegacyAdmissionClosed(this.w1Release)) return [];
    const {sql,params}=this.strandedLegacySql();
    // Deferrals do not use up the send batch: select due rows before LIMIT.
    const unalerted=unalertedOnly?`
      WHERE NOT EXISTS(SELECT 1 FROM alert_episodes WHERE condition='legacy_stranded:'||job.request_id AND attention_sent_at IS NOT NULL)
        AND NOT EXISTS(SELECT 1 FROM bridge_state WHERE key='legacy_stranded_alert_retry:'||job.request_id AND CAST(value AS REAL)>?)`:'';
    if(unalertedOnly) params.push(this.nowMs());
    return this.db.prepare(`SELECT * FROM (${sql}) job${unalerted} ORDER BY created_at,request_id LIMIT ?`).all(...params,limit);
  }
  // Status shape stays {count, request_ids (first 20)} with an exact SQL count; only 20 rows materialise.
  strandedLegacyStatus() {
    if(!w1LegacyAdmissionClosed(this.w1Release)) return {count:0,request_ids:[]};
    const {sql,params}=this.strandedLegacySql();
    const count=this.db.prepare(`SELECT count(*) n FROM (${sql})`).get(...params).n;
    const request_ids=this.db.prepare(`SELECT request_id FROM (${sql}) ORDER BY created_at,request_id LIMIT 20`).all(...params).map(r=>r.request_id);
    return {count,request_ids};
  }
  // Item 4 cleanup without materialising the stranded set: drop retry rows whose job is no longer stranded.
  deleteStaleStrandedRetryRows() {
    if(!w1LegacyAdmissionClosed(this.w1Release)) return;
    const {sql,params}=this.strandedLegacySql();
    this.db.prepare(`DELETE FROM bridge_state WHERE key LIKE 'legacy_stranded_alert_retry:%'
      AND substr(key,length('legacy_stranded_alert_retry:')+1) NOT IN (SELECT request_id FROM (${sql}))`).run(...params);
  }
  pendingVisible(a,worker,batch) {
    return !isReleaseProbeRow(a)&&this.mayAct(worker,a.request_id)&&this.protocolListingLive(a.request_id)&&!this.diskBuildHold(worker,JSON.parse(a.payload))&&this.repositoryOfferReady(JSON.parse(a.payload),worker)&&(!batch||!this.isProtocolJob(a.request_id)&&!this.pullQueue.row(a.request_id));
  }
  // W4.3: a job blocked on a revoked or unavailable input is never a queue head, so it cannot hold up later jobs.
  // A job that has moved to another worker since is not held back for what the worker before could not prepare.
  unprepared(a) { const entry=this.unpreparedJobs.get(a.request_id); return !!entry&&entry.worker===a.target_worker&&entry.until>this.nowMs(); }
  pendingBlocked(a,blocked,batch=false) { return !!a.attachment_unqualified||!!a.stale_pr||blocked(a.request_id,a)||this.inputAuthority.isBlocked(a.request_id)||batch&&this.unprepared(a); }
  // W1 v3-silent: the chooser orders queued assignments. Native protocol jobs pass it in their own profile (w1DomainOf);
  // a pull-queue child is chosen among its orders (w1PullGateInTransaction), not here.
  w1Chooses(a) { return w1Live()&&!this.pullQueue.row(a.request_id); }
  // The fairness domain of an assignment row; protocol_job is read when the row does not carry it.
  w1DomainOf(row) { return w1Domain({...row,protocol_job:row.protocol_job??(row.request_id&&this.isProtocolJob(row.request_id)?1:0)}); }
  w1Pointer(domainKey) { return this.db.prepare('SELECT next_index FROM w1_domain_pointer WHERE domain=?').get(domainKey)?.next_index??0; }
  // Reorder the selectable rows of each domain into the chooser's service order. Each domain keeps
  // the list positions it already had, so only the order inside a domain changes.
  w1Arrange(rows,{fillerOpen,reservedId=null,excluded=null}) {
    const groups=new Map();
    const slots=rows.map(row=>{
      if(row.blocked||!(row.reserve_hold===1||fillerOpen)||excluded?.(row)||!this.w1Chooses(row))return null;
      const key=this.w1DomainOf(row).key;
      if(!groups.has(key))groups.set(key,[]);
      groups.get(key).push(row);
      return key;
    });
    const ordered=new Map([...groups].map(([key,list])=>[key,w1ServiceOrder(list,this.w1Pointer(key),reservedId).map(x=>x.row)]));
    return rows.map((row,i)=>slots[i]===null?row:ordered.get(slots[i]).shift());
  }
  // The same order as w1Arrange over the rows check() keeps, computed on demand: check(row) returns
  // the classified row or null when the row is not visible, and runs at most once per row, only
  // for rows the caller's iteration reaches (a domain's next pick may look ahead in its class).
  *w1ArrangeLazily(rows,check,{fillerOpen,reservedId=null,excluded=null}) {
    const inDomain=row=>!row.blocked&&(row.reserve_hold===1||fillerOpen)&&!excluded?.(row)&&this.w1Chooses(row);
    const domains=new Map();
    for(const row of rows) {
      const key=this.w1DomainOf(row).key;
      if(!domains.has(key))domains.set(key,{rows:[]});
      domains.get(key).rows.push(row);
    }
    const domainOf=key=>{
      const d=domains.get(key);
      if(!d.lists) {
        d.lists={H:[],L:[]};
        for(const row of d.rows)d.lists[w1ClassOf(row)].push(row);
        d.lists.H.sort(w1ClassCompare('H')); d.lists.L.sort(w1ClassCompare('L'));
        d.at={H:0,L:0}; d.next=this.w1Pointer(key); d.taken=new Set();
        d.reserved=reservedId===null?null:d.rows.find(row=>row.request_id===reservedId)??null;
      }
      return d;
    };
    const eligible=row=>{ const c=check(row); return c&&inDomain(c)?c:null; };
    const head=(d,cls)=>{
      const list=d.lists[cls];
      for(;d.at[cls]<list.length;d.at[cls]++) {
        const row=list[d.at[cls]];
        if(!d.taken.has(row.request_id)&&eligible(row))return row;
      }
      return null;
    };
    const pick=d=>{
      if(d.reserved) {
        const r=d.reserved; d.reserved=null;
        const c=eligible(r);
        if(c) { const index=w1RingPick(d.next,cls=>cls===w1ClassOf(r)); d.next=(index+1)%W1_SERVICE_RING.length; d.taken.add(r.request_id); return c; }
      }
      const index=w1RingPick(d.next,cls=>head(d,cls)!==null);
      if(index===null)return null;
      const row=head(d,W1_SERVICE_RING[index]);
      d.next=(index+1)%W1_SERVICE_RING.length; d.taken.add(row.request_id);
      return check(row);
    };
    for(const row of rows) {
      const c=check(row);
      if(!c)continue;
      if(!inDomain(c)) { yield c; continue; }
      const next=pick(domainOf(this.w1DomainOf(c).key));
      if(next)yield next;
    }
  }
  // A previously granted job with an unreconciled owner delivery cannot take a new epoch.
  // Keep the exact claim fence; exclude it here so it cannot spend a chooser turn on other work.
  queuedOfferUncertain(id,hasClaim=this.db.prepare('SELECT 1 FROM claims WHERE request_id=?')) {
    return !!hasClaim.get(id)&&this.uncertainDeliveries(id);
  }
  // The selectable predicate for one claim route; the same rules the listing applies for it.
  w1Selection(worker,{batch=false,handoff=false,memo=null,requeuedId=null}={}) {
    const blocked=this.destinationBlockRecheck();
    const reservedId=this.admissionReservation(worker)?.request_id??null;
    const fillerOpen=!(this.activeCallerReserve(worker)>0)||this.fillerRoom(worker)>0;
    const legacy=this.workers.legacy, legacyClosed=w1LegacyAdmissionClosed(this.w1Release);
    const hasClaim=this.db.prepare('SELECT 1 FROM claims WHERE request_id=?');
    return {reservedId:handoff?null:reservedId,blocked,selectable:row=>this.w1Visible(row,worker,batch,memo)&&!this.pendingBlocked(row,blocked,batch)&&!this.queuedOfferUncertain(row.request_id,hasClaim)&&
      !(legacyClosed&&w1IsLegacyRow(row)&&row.request_id!==requeuedId)&&
      (row.reserve_hold===1||fillerOpen)&&this.w1Chooses(row)&&(!batch||!legacy||row.skipped_at===null)&&
      (!handoff||row.request_id!==reservedId&&!this.handoffLapsed(row.request_id,worker))};
  }
  w1DiscoveryLimits() {
    const m=this.w1Discovery?.window??W1_DISCOVERY_WINDOW_M, slices=this.w1Discovery?.slicesPerCall??W1_DISCOVERY_SLICES_PER_CALL;
    if(!Number.isSafeInteger(m)||m<W1_DISCOVERY_MIN_SLICE_S||!Number.isSafeInteger(slices)||slices<1)throw new Error('invalid W1 discovery window');
    return {m,slices};
  }
  // v3 W1.1 transactional chooser for a fresh grant of queued request a. Runs inside the claim
  // transaction after every per-request refusal, so a refusal never reaches it. Returns
  // {domain,index} for the commit, {w1_scan} when the persisted pass needs another call, or null
  // when the request is outside the chooser's selectable set (its own admission rules decide).
  // Throws allocation_order when another request is the chosen head; that rolls back everything.
  w1GateInTransaction(a,worker,route={}) {
    if(!this.db.isTransaction)protocolError('transaction_required');
    // Amendment 6 W1-19 (Amendment 5, v3 lines 61, 64, 69): after the contract-v1 submit cutover a queued legacy job gets no
    // fresh grant. A held legacy claim keeps its rights: its takeover or rotation (route.requeuedId) is not a queued job.
    if(a.status==='queued'&&a.request_id!==route.requeuedId&&w1IsLegacyRow(a)&&w1LegacyAdmissionClosed(this.w1Release))throw legacyAdmissionClosedError(a.request_id);
    // W1 ruling (2b): a work order's child is chosen among the orders of its pull domain (w1PullGateInTransaction).
    if(a.status==='queued'&&w1Live()&&this.pullQueue.row(a.request_id))return this.w1PullGateInTransaction(a,worker,route);
    if(a.status!=='queued'||!this.w1Chooses(a))return null;
    const domain=this.w1DomainOf(a);
    const {selectable,reservedId,blocked}=this.w1Selection(worker,route);
    const inDomain=`status='queued' AND target_worker=? AND execution=? AND required_capabilities IS ?
      AND EXISTS(SELECT 1 FROM protocol_jobs pj WHERE pj.request_id=assignments.request_id)=?
      AND NOT EXISTS(SELECT 1 FROM facade_withdrawals f WHERE f.request_id=assignments.request_id) AND NOT ${PARKED_SQL('assignments')} AND ${live(this.nowMs())}`;
    const keys=[domain.pool,domain.execution,domain.required_capabilities,domain.protocol?1:0];
    const one=this.db.prepare(`SELECT ${PENDING_COLUMNS} FROM assignments WHERE request_id=? AND ${inDomain}`);
    const requested=one.get(a.request_id,...keys);
    // M-343 (v3:104): an in-domain row the chooser cannot select is refused, not granted by
    // falling through as if there were no chooser. Only rows outside the chooser's domain return
    // null for their own rules to decide: no requested row (parked, withdrawn, expired, another
    // profile); a release probe, never listed yet claimable by exact ID; and a row held by a
    // destination block, whose own refusal (destination_changed, destination_approval_required) must not be masked.
    // A row whose named input is blocked (revoked or changed) is likewise left to its own refusal (input_scope_revoked and kin).
    if(!requested||isReleaseProbeRow(requested)||blocked(requested.request_id,requested)||this.inputAuthority.isBlocked(requested.request_id))return null;
    if(!selectable(requested))throw allocationOrderError(a.request_id);
    const page=this.db.prepare(`SELECT ${PENDING_COLUMNS} FROM assignments WHERE ${inDomain}
      AND service_sequence>? AND service_sequence<=? ORDER BY service_sequence,request_id LIMIT ?`);
    const pointer=this.w1Pointer(domain.key);
    const reserved=reservedId===null?null:one.get(reservedId,...keys);
    if(reserved&&selectable(reserved)) {
      // A live admission reservation keeps the head it was issued for; no discovery is needed.
      if(reserved.request_id!==a.request_id)throw allocationOrderError(a.request_id);
      return {domain:domain.key,index:w1RingPick(pointer,cls=>cls===w1ClassOf(reserved)),service_sequence:a.service_sequence};
    }
    const found=this.w1DiscoverInTransaction(domain.key,pointer,{one:id=>one.get(id,...keys),page:(after,high,limit)=>page.all(...keys,after,high,limit),
      highWater:()=>this.db.prepare(`SELECT max(service_sequence) n FROM assignments WHERE ${inDomain}`).get(...keys).n,selectable,
      routeKey:`${route.batch?'batch':'single'}${route.handoff?'+handoff':''}${route.requeuedId?'+requeued:'+route.requeuedId:''}`});
    if(found.w1_scan)return found;
    const {best}=found;
    const index=w1RingPick(pointer,cls=>!!best[cls]);
    const head=index===null?null:best[W1_SERVICE_RING[index]];
    // The requested row is selectable and in the pass, so a head exists. It may still be newer than a
    // persisted high-water: it queued beyond H and waits for the next pass.
    if(head?.request_id!==a.request_id)throw allocationOrderError(a.request_id);
    return {domain:domain.key,index,service_sequence:a.service_sequence};
  }
  // W1 ruling (2b), v3:191 ("scheduled/manual pull" uses the same chooser). A routed order is chosen in its worker's pull
  // domain (worker, execution, work order): a split profile (v3:191 "if they differ, split profiles"), because an order's
  // route and effect constraints differ from a single-target job (read-only, several allowed workers, deadline). The pool
  // and K stay shared. Candidates are the orders still waiting for this worker with this execution; the child being
  // acquired stands in its own order's place, at the sequence the order reserved at admission. One order offered to two
  // workers sits in both workers' pull domains; the acquisition transaction grants it once.
  w1PullDomain(worker,execution) { return w1PullDomain(worker,execution); }
  // The admission check list and get use (the server's admitPolicyWorker), for the acquisition in progress.
  w1WithOrderAdmit(admit,run) { const before=this.w1OrderAdmit; this.w1OrderAdmit=admit; try { return run(); } finally { this.w1OrderAdmit=before; } }
  w1PullGateInTransaction(a,worker,route={}) {
    const execution=a.execution, key=this.w1PullDomain(worker,execution), takeover=route.requeuedId===a.request_id;
    // M-107 (v3 line 210): a queued child whose order was already acquired (its lease ended and it was
    // requeued at the tail) is a fresh grant, chosen like a takeover; policyAdmit is its admission check.
    const requeued=!takeover&&a.status==='queued'&&this.pullQueue.row(a.request_id)?.child_request_id===a.request_id;
    const admit=this.w1OrderAdmit??(takeover||requeued?this.policyAdmit:null);
    const one=id=>{ const c=this.pullQueue.w1Order(id,worker); return c&&c.execution===execution?c:null; };
    const selectable=c=>this.pullQueue.w1OrderSelectable(c,worker,admit);
    // W1-08 (v3 W1.1 lines 191, 193; Muse f4d3f1e2 P3-3): a takeover or rotation of a child whose order was already acquired is a new
    // authorized attempt. W1 v3-silent ruling: it is chosen in the pull domain its order was acquired through, as a new tail entrant
    // (its row is requeued by w1RequeuedChoice, which gave it the tail sequence), so it never jumps an older queued order.
    const self=(takeover||requeued)&&admit?{request_id:a.request_id,priority:a.priority,service_sequence:a.service_sequence,target_worker:worker,execution,required_capabilities:null,work_order:true}:null;
    // Outside an order acquisition with no admission check in hand, the order's own rules decide, as before.
    const requested=self??(admit&&one(a.request_id));
    if(!requested||(!self&&!selectable(requested)))return null;
    const pointer=this.w1Pointer(key);
    const found=this.w1DiscoverInTransaction(key,pointer,{one,selectable,
      page:(after,high,limit)=>this.pullQueue.w1Orders(worker,execution,after,high,limit),
      highWater:()=>this.pullQueue.w1OrderHighWater(worker,execution)});
    if(found.w1_scan)return found;
    // The takeover stands in its own class at its tail sequence: an older queued order of that class is served first.
    const best=self?{...found.best,[w1ClassOf(self)]:found.best[w1ClassOf(self)]??self}:found.best;
    const index=w1RingPick(pointer,cls=>!!best[cls]);
    const head=index===null?null:best[W1_SERVICE_RING[index]];
    if(head?.request_id!==a.request_id)throw head?orderTurnError(a.request_id,head.request_id):allocationOrderError(a.request_id);
    return {domain:key,index,service_sequence:a.service_sequence};
  }
  // M-501 (v3 line 210, Amendment 6 item 2): for each of this worker's pull domains, the order an order acquisition is granted next,
  // found by the discovery w1PullGateInTransaction runs (same pointer, sources and selectable check), so the work-order page can
  // show it even when it lies beyond the orders one page scans. Runs inside a savepoint that is always rolled back (discovery may
  // resume or end a persisted pass). When the pass is still in progress no head is known yet; the domain's oldest selectable order
  // (within one discovery window) stands in for it, because any of its orders' claims continues the pass.
  w1PullHeads(worker,admit) {
    const heads=[], {m}=this.w1DiscoveryLimits();
    // A worker without an order of its own has no head: most pages end here, without asking for the write lock.
    const waiting=EXECUTIONS.filter(execution=>this.pullQueue.w1OrderHighWater(worker,execution)>0);
    if(!waiting.length)return heads;
    this.takenBack(()=>{
      for(const execution of waiting) {
        const key=this.w1PullDomain(worker,execution), pointer=this.w1Pointer(key);
        const one=id=>{ const c=this.pullQueue.w1Order(id,worker); return c&&c.execution===execution?c:null; };
        const selectable=c=>this.pullQueue.w1OrderSelectable(c,worker,admit);
        const page=(after,high,limit)=>this.pullQueue.w1Orders(worker,execution,after,high,limit);
        const highWater=()=>this.pullQueue.w1OrderHighWater(worker,execution);
        const found=this.w1DiscoverInTransaction(key,pointer,{one,selectable,page,highWater});
        let head=null;
        if(found.w1_scan)head=page(0,highWater(),m).find(selectable)??null;
        else { const index=w1RingPick(pointer,cls=>!!found.best[cls]); head=index===null?null:found.best[W1_SERVICE_RING[index]]; }
        if(head)heads.push(head);
      }
    });
    return heads;
  }
  // v3 W1.1 persisted discovery pass for one domain (high-water H, strict forward cursor, at most `slices` windows of m
  // positions per call). Sources: one(id) rereads a candidate, page(after,high,m) reads the next window in service order,
  // highWater() captures H. Returns {best:{H,L}} (each class's head, as far as the pass needs) or {w1_scan} to call again.
  w1DiscoverInTransaction(key,pointer,{one,page,highWater,selectable,routeKey=''}) {
    // Rows are read in service order, so the first selectable row of a class is that class's head.
    // Discovery stops once the class at the stored pointer has its head; only when that class has
    // none does the pass continue to its end to find the next class's head.
    const first=W1_SERVICE_RING[pointer], {m,slices}=this.w1DiscoveryLimits();
    const better=(cls,row,best)=>!best||w1ClassCompare(cls)(row,best)<0;
    let scan=this.db.prepare('SELECT * FROM w1_scan WHERE domain=?').get(key)??null, persisted=!!scan;
    let best={H:null,L:null};
    if(scan) {
      // M-167: the persisted candidates were judged under one route's selectable rules, so the pass
      // records that route (in pass_started_at, the only free text column) and a call on another
      // route restarts the scan inside the same high-water instead of trusting them. A row written
      // before routes were recorded has no mark and is likewise not trusted.
      const mark=scan.pass_started_at.lastIndexOf('#route:');
      if(mark<0||scan.pass_started_at.slice(mark+7)!==routeKey) {
        scan={...scan,cursor:0,best_h:null,best_l:null,
          pass_started_at:`${mark<0?scan.pass_started_at:scan.pass_started_at.slice(0,mark)}#route:${routeKey}`};
      } else {
        // M-166: revalidate what the earlier slices found. A candidate that left or became
        // ineligible clears only its own class; the pass keeps its high-water (arrivals beyond it
        // do not join) and rescans from the start in the usual bounded slices, keeping any class
        // head that is still selectable. Only a stale head of the pointer's class needs the rescan:
        // a still-valid one is already that class's earliest selectable row in the scanned prefix.
        let stale=false;
        for(const [cls,id] of [['H',scan.best_h],['L',scan.best_l]]) if(id!==null) {
          const row=one(id);
          // An ID can safely requeue at a new tail sequence. It no longer represents a
          // position in this cohort even when the same worker can still select it.
          if(row&&row.service_sequence!=null&&row.service_sequence<=scan.high_water&&selectable(row))best[cls]=row;
          else stale=true;
        }
        if(stale&&!best[first])scan={...scan,cursor:0};
      }
    }
    for(let slice=0,passes=0;!best[first];slice++) {
      if(scan&&scan.cursor>=scan.high_water&&!best.H&&!best.L&&passes++===0) {
        // An exhausted pass with no candidate captures the next high-water, never reports no work.
        scan=null;
      }
      if(!scan) {
        const high=highWater();
        scan={domain:key,high_water:high??0,cursor:0,best_h:null,best_l:null,slices:0,pass_started_at:`${this.stamp()}#route:${routeKey}`};
      }
      if(scan.cursor>=scan.high_water)break;
      if(slice>=slices) {
        // A progressing nonfinal slice is durable: the next call resumes this cursor and high-water.
        this.db.prepare(`INSERT INTO w1_scan(domain,high_water,cursor,best_h,best_l,slices,pass_started_at) VALUES(?,?,?,?,?,?,?)
          ON CONFLICT(domain) DO UPDATE SET high_water=excluded.high_water,cursor=excluded.cursor,best_h=excluded.best_h,best_l=excluded.best_l,slices=excluded.slices,pass_started_at=excluded.pass_started_at`)
          .run(scan.domain,scan.high_water,scan.cursor,best.H?.request_id??null,best.L?.request_id??null,scan.slices,scan.pass_started_at);
        return {w1_scan:{high_water:scan.high_water,cursor:scan.cursor}};
      }
      const rows=page(scan.cursor,scan.high_water,m);
      let examined=rows.length<m?scan.high_water:rows.at(-1)?.service_sequence;
      for(const row of rows) {
        const cls=w1ClassOf(row);
        // Only a row that could beat the known head of its class needs the (possibly costly)
        // selectable check; on a rescan an earlier row may replace a kept head.
        if((best[cls]&&row.service_sequence>=best[cls].service_sequence)||!selectable(row))continue;
        if(better(cls,row,best[cls]))best[cls]=row;
        if(best[first]) { examined=row.service_sequence; break; }
      }
      scan.cursor=examined;
      scan.slices++;
    }
    if(persisted)this.db.prepare('DELETE FROM w1_scan WHERE domain=?').run(key);
    return {best};
  }
  // v3 W1.1 (line 193): a takeover after a releasable expiry, or a returning holder's idle rotation, is a new authorized
  // attempt. It "takes a new service sequence and passes the ordinary chooser", so it never jumps older queued work of its
  // domain. The chooser's answer for it is the gate run on the job as if it were requeued (a new tail sequence), inside a
  // savepoint that is always rolled back. This one predicate decides both the grant (w1TakeoverGateInTransaction) and the
  // returning poll's resume offer (w1MayRotate), so a poll never offers what the claim then refuses (audit ruling, W1-08).
  // With the W1 switch off there is no chooser, so nothing is opened: the returning poll calls this for each idle claim, and a
  // savepoint with an UPDATE would take the write lock on every poll. A held legacy claim's new epoch keeps its rights
  // (requeuedId), with the switch on or off (Amendment 6 W1-19).
  w1RequeuedChoice(a,worker,route={}) {
    if(!w1Live())return {choice:null,scan:null};
    route={...route,requeuedId:a.request_id};
    let choice, scan=null;
    this.takenBack(()=>{
      this.db.prepare("UPDATE assignments SET status='queued' WHERE request_id=?").run(a.request_id);
      const row=this.db.prepare('SELECT * FROM assignments WHERE request_id=?').get(a.request_id);
      choice=this.w1GateInTransaction(row,worker,route);
      if(choice?.w1_scan)scan=this.db.prepare('SELECT * FROM w1_scan WHERE domain=?').get(this.w1DomainOf(row).key)??null;
    });
    return {choice,scan};
  }
  w1TakeoverGateInTransaction(a,worker,route) {
    if(!this.db.isTransaction)protocolError('transaction_required');
    const {choice,scan}=this.w1RequeuedChoice(a,worker,route);
    // A scan in progress keeps its cursor, so the next attempt continues the pass instead of starting it again.
    if(scan)this.db.prepare(`INSERT INTO w1_scan(domain,high_water,cursor,best_h,best_l,slices,pass_started_at) VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(domain) DO UPDATE SET high_water=excluded.high_water,cursor=excluded.cursor,best_h=excluded.best_h,best_l=excluded.best_l,
        slices=excluded.slices,pass_started_at=excluded.pass_started_at`).run(scan.domain,scan.high_water,scan.cursor,scan.best_h,scan.best_l,scan.slices,scan.pass_started_at);
    if(!choice?.domain)return choice;
    const tail=this.db.prepare('UPDATE w1_service_counter SET last=last+1 WHERE singleton=1 RETURNING last').get().last;
    this.db.prepare('UPDATE assignments SET service_sequence=? WHERE request_id=?').run(tail,a.request_id);
    return {...choice,service_sequence:tail};
  }
  // Read only: whether the chooser would grant this idle claim's new epoch now. A refusal or a scan still in progress
  // means no; the claim would answer the same.
  w1MayRotate(c,worker) {
    const a=this.db.prepare('SELECT * FROM assignments WHERE request_id=?').get(c.request_id);
    if(!a)return false;
    try { return !this.w1RequeuedChoice(a,worker).choice?.w1_scan; }
    catch(error) { if(W1_ROTATION_REFUSALS.has(error?.code))return false; throw error; }
  }
  // On a committed grant at ring position j, store (j + 1) mod 4 in the same transaction.
  w1CommitInTransaction(choice,id) {
    if(!choice?.domain)return;
    this.db.prepare(`INSERT INTO w1_domain_pointer(domain,next_index,generation,last_request_id,last_service_sequence,updated_at) VALUES(?,?,1,?,?,?)
      ON CONFLICT(domain) DO UPDATE SET next_index=excluded.next_index,generation=generation+1,last_request_id=excluded.last_request_id,
        last_service_sequence=excluded.last_service_sequence,updated_at=excluded.updated_at`)
      .run(choice.domain,(choice.index+1)%W1_SERVICE_RING.length,id,choice.service_sequence??null,this.stamp());
  }
  // Read-only view for dalan status: per domain, the pointer, the discovery pass and the head.
  w1AllocationStatus({settlement=null}={}) {
    const domains=new Map();
    const add=key=>{
      if(!domains.has(key)) {
        const [pool,profile]=JSON.parse(key);
        domains.set(key,{pool,profile,execution:null,pointer_index:0,next_class:W1_SERVICE_RING[0],grants:0,queued:0,head_service_sequence:null,
          scan:null,discovery:null});
      }
      return domains.get(key);
    };
    // M-237 (Amendment 6 item 2): protocol jobs count in their own domain; a pull child is chosen among
    // its orders, so it is not queued work of the ordinary domain.
    for(const row of this.db.prepare("SELECT target_worker,execution,required_capabilities,EXISTS(SELECT 1 FROM protocol_jobs pj WHERE pj.request_id=assignments.request_id) protocol_job,count(*) n,min(service_sequence) head FROM assignments WHERE status='queued' AND cancelled_at IS NULL AND NOT EXISTS(SELECT 1 FROM policy_work_orders o WHERE o.child_request_id=assignments.request_id) GROUP BY target_worker,execution,required_capabilities,protocol_job").all()) {
      const d=this.w1DomainOf(row), entry=add(d.key);
      entry.execution=d.execution; entry.queued+=row.n;
      entry.head_service_sequence=entry.head_service_sequence===null?row.head:Math.min(entry.head_service_sequence,row.head);
    }
    for(const row of this.db.prepare('SELECT * FROM w1_domain_pointer').all()) {
      const entry=add(row.domain);
      entry.pointer_index=row.next_index; entry.next_class=W1_SERVICE_RING[row.next_index]; entry.grants=row.generation;
    }
    for(const row of this.db.prepare('SELECT * FROM w1_scan').all())
      add(row.domain).scan={state:'scan_in_progress',high_water:row.high_water,cursor:row.cursor,slices:row.slices,pass_started_at:row.pass_started_at};
    // R2 (refined): N is the W4 settlement capacity; a profile that cannot read one is discovery_unqualified. `settlement` is the
    // snapshot /status already read, so one status call serves both.
    let capacity=null;
    try { capacity=(settlement??this.settlement.status()).capacity; } catch { capacity=null; }
    const {m}=this.w1DiscoveryLimits();
    // A pull (work-order) domain is keyed (worker, execution, work_order); its key is a hash, so recognise it by recomputing each pool's pull keys.
    const pullKeys=new Set();
    for(const entry of domains.values())for(const execution of EXECUTIONS)pullKeys.add(this.w1PullDomain(entry.pool,execution));
    const live=w1Live();
    for(const [key,entry] of domains)entry.discovery=w1DiscoveryQualification({capacity,queued:entry.queued,pull:pullKeys.has(key),live,m,s:W1_DISCOVERY_MIN_SLICE_S});
    return {ring:[...W1_SERVICE_RING],domains:[...domains.values()]};
  }
  // generation: the credential generation of the poll this listing answers (W4 returning poll); undefined for internal callers.
  // assignmentsOnly: every queued assignment in listing order, with no resume offers or inbox messages and no 50-entry cap. The
  // plain listing reserves room for unread messages and cuts at 50, so it can omit claimable jobs;
  // a reader that needs the queue's order (the pass-over count) must not read that page.
  // withMessages:false: the plain page as it is with an empty inbox (resume offers and the 50-entry cut kept, no messages), for a reader
  // that counts or suggests jobs and must not have its answer changed by how many messages are waiting. list_pending keeps the default.
  // A batch claim takes the first jobs in order. One that could not be prepared, such as a review whose pull request GitHub
  // cannot read, would be first again each time, so the others go ahead of it for a while. With no other job left it is tried again.
  listPending(worker='dot',options={}) {
    const rows=this.readPending(worker,options);
    if(!options.batch||!this.unpreparedJobs.size||options.batchReadyLimit===0||(options.signalCount?rows:rows.some(row=>!row.blocked))) return rows;
    let dropped=false;
    for(const [id,entry] of this.unpreparedJobs) if(entry.worker===worker) dropped=this.unpreparedJobs.delete(id);
    return dropped?this.readPending(worker,options):rows;
  }
  readPending(worker,{batch=false,handoffExclusions=null,signalCount=false,includeDeferred=false,pickupIds=null,batchReadyLimit=null,generation=undefined,assignmentsOnly=false,withMessages=true,workerPoll=false,inbox=null}={}) {
    const blocked=this.destinationBlockRecheck();
    const reservedId=this.admissionReservation(worker)?.request_id;
    const reserveOrder=(a,b)=>Number(b.request_id===reservedId)-Number(a.request_id===reservedId);
    let filler=!includeDeferred&&this.activeCallerReserve(worker)>0?this.fillerRoom(worker):Infinity;
    const stream=batchReadyLimit!==null;
    const query=this.db.prepare(`SELECT ${PENDING_COLUMNS} FROM assignments WHERE status='queued' AND NOT (${this.queuedFencedCapSql()}) AND NOT EXISTS(SELECT 1 FROM facade_withdrawals f WHERE f.request_id=assignments.request_id) AND NOT ${PARKED_SQL('assignments')} AND ${live(this.nowMs())}${batch&&this.workers.legacy?' AND skipped_at IS NULL':''}${signalCount||stream?' AND target_worker=?':''} ORDER BY ${stream?'CASE WHEN request_id=? THEN 0 ELSE 1 END,':''}${listOrder(this.workers.legacy,this.orderStamp('assignments'))}`);
    const bindings=[this.maxFencedClaimDrops(),...(signalCount||stream?[worker]:[]),...(stream?[reservedId??null]:[])];
    // W1-19: after the legacy cutover a queued legacy job gets no fresh grant in either W1 mode, so it is not offered either
    // (with the switch off nothing else filtered it: it was listed, then refused with legacy_admission_closed on every poll).
    const legacyClosed=w1LegacyAdmissionClosed(this.w1Release);
    const hasPriorClaim=this.db.prepare('SELECT 1 FROM claims WHERE request_id=?');
    const holdKey=generation===undefined||w1Live()?undefined:this.handbackGenerationKey(generation);
    const otherHandbacks=holdKey===undefined?null:new Set(this.db.prepare(`SELECT r.request_id FROM voluntary_release_receipts r
      JOIN claims c USING(request_id,claim_id,epoch) WHERE r.worker=? AND r.hold_until>? AND c.state='abandoned'
      AND r.generation_key IS NOT ?`).all(worker,this.stamp(),holdKey).map(r=>r.request_id));
    const visible=a=>!(legacyClosed&&w1IsLegacyRow(a))&&!otherHandbacks?.has(a.request_id)&&this.w1Visible(a,worker,batch)&&!this.queuedOfferUncertain(a.request_id,hasPriorClaim);
    const classify=a=>({...a,blocked:this.pendingBlocked(a,blocked,batch)});
    const display=a=>({kind:'assignment',request_id:a.request_id,title:withoutRequesterLocalContext(JSON.parse(a.payload).brief).slice(0,160),created_at:a.created_at,...(a.blocked?{blocked:true,...(a.attachment_unqualified?{block_reason:'attachment_recipient_unavailable'}:a.stale_pr?{block_reason:'pr_head_mismatch'}:{})}:triageFields(JSON.parse(a.payload),a))});
    // W1.1: within each fairness domain the listing follows the chooser's service order, so the
    // first listed job of a domain is the one claim() will grant. A finish handoff never takes the
    // reserved job or a lapsed one, so its order is computed without them.
    const handoffExcluded=handoffExclusions===null?null:a=>a.request_id===reservedId||this.handoffLapsed(a.request_id,worker);
    // rel91: with W1 live the signal count judges its rows in the chooser's order too, the order claims are granted in.
    const arrange=rows=>signalCount&&!w1Live()?rows:this.w1Arrange(rows,{fillerOpen:filler>0,reservedId:handoffExcluded?null:reservedId??null,excluded:handoffExcluded});
    if(stream) {
      const taken=[];
      let refused=new Map(), checkedCount=0, recheckAt=Math.max(1,batchReadyLimit);
      // Rows have reservation and chooser order. Continue through
      // filtered or blocked rows, retaining at most the requested ready prefix. The chooser order is
      // produced lazily, so the visibility check (which can read a repository) runs only on the rows
      // this scan reaches, and the scan stops at the requested ready count.
      const checked=new Map();
      const check=row=>{ if(!checked.has(row.request_id))checked.set(row.request_id,visible(row)?classify(row):null); return checked.get(row.request_id); };
      // rel91: the ready prefix (status ready_queued, batch claims) holds only rows a batch claim in this order grants
      // (offerRefusals). A row's refusal depends only on the rows before it, so when one is refused the scan reads on and
      // judges the longer prefix again.
      for(const candidate of this.w1ArrangeLazily(query.all(...bindings),check,{fillerOpen:filler>0,reservedId:handoffExcluded?null:reservedId??null,excluded:handoffExcluded})) {
        if(candidate.blocked||candidate.reserve_hold!==1&&!(filler-- > 0))continue;
        taken.push(display(candidate));
        if(taken.length>=recheckAt) {
          refused=this.offerRefusals(taken,worker,{batch:true},blocked); checkedCount=taken.length;
          if(taken.length-refused.size>=batchReadyLimit) break;
          // Decisions on a prefix do not depend on later simulated claims. Grow geometrically
          // so repeated refusal runs do not repeatedly classify each one-row extension.
          recheckAt=Math.max(taken.length+1,taken.length*2);
        }
      }
      if(checkedCount!==taken.length)refused=this.offerRefusals(taken,worker,{batch:true},blocked);
      return taken.filter(item=>!refused.has(item.request_id)).slice(0,batchReadyLimit);
    }
    const scoped=generation!==undefined||workerPoll;
    // Worker-facing polls and hints never disclose blocked metadata. The
    // internal listing keeps its detailed rows for diagnosis and owner views.
    const assignments=arrange(query.all(...bindings).filter(visible).map(classify))
      .sort((a,b)=>Number(a.blocked)-Number(b.blocked)||reserveOrder(a,b))
      .filter(a=>!scoped||!a.blocked)
      .filter(a=>handoffExclusions===null||!a.blocked&&a.request_id!==reservedId&&!handoffExclusions.has(a.request_id)&&!this.handoffLapsed(a.request_id,worker))
      .filter(a=>a.reserve_hold===1||filler-- > 0);
    if(signalCount) {
      // rel91: the count is of the jobs a claim would grant now (offerRefusals), not of every unblocked row.
      const ready=assignments.filter(item=>!item.blocked).map(item=>({kind:'assignment',request_id:item.request_id}));
      return ready.length-this.offerRefusals(ready,worker,batch?{batch:true}:{},blocked).size;
    }
    const offerItems=assignments.map(row=>({kind:'assignment',request_id:row.request_id,blocked:row.blocked}));
    // M-492, rel91: offer only what a claim on this route grants when claimed in listing order (offerRefusals: an unknown
    // owner delivery on a requeued job, then the W1 chooser). The batch listing is judged on the batch route.
    const offer=(handoff,route={})=>{
      const refused=this.offerRefusals(offerItems,worker,{...route,handoff},blocked);
      const kept=assignments.filter(row=>!refused.has(row.request_id));
      return (assignmentsOnly?kept:kept.slice(0,50)).map(display);
    };
    if(batch) return offer(false,{batch:true});
    if(assignmentsOnly) return offer(false);
    const resumes=this.pendingResumeOffers(worker,generation,blocked).filter(row=>!workerPoll||!row.blocked);
    if(handoffExclusions!==null) {
      const eligible=resumes.filter(row=>!row.blocked&&row.request_id!==reservedId&&
        !handoffExclusions.has(row.request_id)&&!this.handoffLapsed(row.request_id,worker));
      return [...eligible,...offer(true)].slice(0,50);
    }
    // Keep the job order, with blocked rows last. Size the inbox query for the places that will actually
    // be shown, so its oldest unseen message survives the page cut even when new instructions never stop.
    const jobs=[...(scoped?resumes.filter(row=>!row.blocked):resumes),...offer(false)].sort((a,b)=>
      Number(!!a.blocked)-Number(!!b.blocked)||reserveOrder(a,b)||
      (pickupIds?Number(pickupIds.has(b.request_id))-Number(pickupIds.has(a.request_id)):0));
    if(!withMessages)return jobs.slice(0,50);
    const ready=jobs.filter(row=>!row.blocked).length;
    const inboxPage=this.unreadInbox(worker,Math.max(2,50-ready));
    if(inbox)inbox.unread=inboxPage.total;
    const messages=inboxPage.messages.map(({preview,...m})=>({kind:'message',request_id:m.message_id,title:preview,...m}));
    jobs.splice(Math.min(ready,50-messages.length),0,...messages);
    return jobs.slice(0,50);
  }
  pendingResumeOffers(worker,generation,blocked=this.destinationBlockRecheck()) {
    // A poll's scan is bounded by its indexed query, so the held population is loaded only for an
    // internal (generation undefined) listing, never to answer a returning worker's poll.
    const resumeAssignment=this.db.prepare('SELECT request_id,payload,target_worker,execution,delivery FROM assignments WHERE request_id=?');
    return this.returningPoll.scan(generation===undefined?this.idleClaims(worker):null,{worker,generation}).offered.filter(c=>!(continuationRow(this.db,c.request_id,c.claim_id)?.state==='pending'&&!openPark(this.db,c.request_id))&&
      this.protocolListingLive(c.request_id)&&this.w1MayRotate(c,worker)&&
      !isReleaseProbeRow(resumeAssignment.get(c.request_id))&&this.repositoryOfferReady(JSON.parse(resumeAssignment.get(c.request_id).payload),worker)).map(c=>({kind:'assignment',request_id:c.request_id,resume:true,idle_seconds:Math.floor(this.claimIdleMs(c)/1000),previous_epoch:c.epoch,
      ...(hasLocalAttachment(this.db,c.request_id)?{blocked:true,block_reason:'attachment_recipient_unavailable'}:
        blocked(c.request_id)||this.inputAuthority.isBlocked(c.request_id)?{blocked:true}:{}),
      note:'The prior lease expired. Call claim(request_id, claimant, acquisition_id) to request a new epoch after old host work has verifiably stopped. Read progress and owner notes with get first.'}));
  }
  // rel91 (0.9.91 row 1): the one offer check. A queued job is offered (list_pending in every form, the batch ready prefix
  // that status and progress report as ready_queued, the wake signal count, pickup obligations and re-wakes) only when this
  // worker's claim would grant it now, and a worker `get` names the same refusal. Returns request_id -> refusal code for the
  // listed queued assignments that claims made in listing order would refuse:
  //  - 'uncertain_delivery': a requeued job (it has a claims row) with an owner-facing delivery still unknown. claim()
  //    refuses every new epoch of an existing claim until it is reconciled (assertNoUncertainDelivery, before the W1 gate).
  //    A wake 'event' or a 'break' notice never counts (uncertainDeliveries), so it never hides a job.
  //  - 'allocation_order': a W1 chooser refusal (w1OfferRefused), judged on the rows not already refused, since a refused
  //    claim grants nothing and moves no pointer.
  // Blocked rows and resumes keep their own rules (a resume's rotation is checked by w1MayRotate).
  offerRefusals(items,worker,route={},blocked=this.destinationBlockRecheck()) {
    const refused=new Map();
    const hasClaim=this.db.prepare('SELECT 1 FROM claims WHERE request_id=?');
    for(const item of items) {
      if(item.kind!=='assignment'||item.blocked||item.resume)continue;
      if(this.queuedOfferUncertain(item.request_id,hasClaim))refused.set(item.request_id,'uncertain_delivery');
    }
    for(const id of this.w1OfferRefused(items.filter(item=>!refused.has(item.request_id)),worker,route,blocked))refused.set(id,'allocation_order');
    return refused;
  }
  // offerRefusals for rows read from the queue in no particular order (pickup obligations): judged in list_pending's queue
  // order, the chooser's service order inside each fairness domain, so a W1 refusal is the one a claim in that order meets.
  offerRefusalsInQueueOrder(rows,worker,blocked=this.destinationBlockRecheck()) {
    if(!rows.length)return new Map();
    const ids=new Set(rows.map(row=>row.request_id));
    const queued=this.db.prepare(`SELECT ${PENDING_COLUMNS} FROM assignments WHERE status='queued' ORDER BY ${listOrder(this.workers.legacy,this.orderStamp('assignments'))}`).all().filter(a=>ids.has(a.request_id));
    const ordered=w1Live()?this.w1Arrange(queued,{fillerOpen:true}):queued;
    return this.offerRefusals(ordered.map(a=>({kind:'assignment',request_id:a.request_id})),worker,{},blocked);
  }
  // The refusal an exact-id claim of this one queued job would meet now, for the worker `get` text; null when it would be granted.
  offerRefusalFor(id,worker) {
    try { return this.offerRefusals([{kind:'assignment',request_id:id}],worker).get(id)??null; }
    catch { return null; } // advisory text only: a get never fails on it, and the claim itself still decides.
  }
  offerRefusalNote(reason) {
    return reason==='uncertain_delivery'
      ? 'Not yours; slot free. It is queued, but a claim would be refused now (uncertain_delivery): an earlier owner-facing delivery for it is still unknown, and a new claim waits until the bridge reconciles it. It is not offered until then; leave it.'
      : 'Not yours; slot free. It is queued, but a claim would be refused now (allocation_order): fair claim order grants an earlier job of its kind first. It is not offered until its turn; claim what list_pending offers instead.';
  }
  // M-492 (v3 line 210, Amendment 6 item 2): the request_ids of listed queued assignments that a claim on this route, made in
  // listing order, would have refused with a W1 chooser refusal (allocation_order, ...). The claim's own gate decides each row
  // after the grants of the rows listed before it, inside a savepoint that is always rolled back: the gate may write a
  // discovery slice, and each simulated grant moves the pointer and takes its row out of the queue. With W1 off nothing is
  // opened (w1RequeuedChoice). A row whose claim would answer scan in progress stays listed (its claim continues the pass); the
  // later rows of its domain wait for the pass to end, so they are refused here. The gate judges every row against the
  // listing's own destination snapshot and one visibility memo, so a listing still reads the destination profile once.
  w1OfferRefused(items,worker,route={},blocked=this.destinationBlockRecheck()) {
    if(!w1Live())return new Set();
    const queued=this.db.prepare("SELECT * FROM assignments WHERE request_id=? AND status='queued'");
    const own=Object.hasOwn(this,'destinationBlockRecheck'), recheck=this.destinationBlockRecheck;
    route={...route,memo:new Map()};
    this.destinationBlockRecheck=()=>blocked;
    try {
      return this.w1SimulatedRefusals(items.map(item=>item.kind==='assignment'&&!item.blocked&&!item.resume?queued.get(item.request_id):null).filter(Boolean),{
        domainOf:a=>this.w1Chooses(a)?this.w1DomainOf(a).key:null,
        gate:a=>this.w1GateInTransaction(a,worker,route),
        grant:a=>this.db.prepare("UPDATE assignments SET status='claimed' WHERE request_id=?").run(a.request_id)});
    } finally { if(own)this.destinationBlockRecheck=recheck; else delete this.destinationBlockRecheck; }
  }
  // M-492, M-496: the claims of candidates in listing order, simulated inside a savepoint that is always rolled back. gate(c) is the
  // claim's own chooser decision, made after the grants of the candidates before it; grant(c) takes a granted candidate out of the
  // queue (the pointer move is w1CommitInTransaction's, as on a real grant). Returns the request_ids a claim would have refused with
  // a W1 chooser refusal. A candidate whose claim would answer scan in progress is not refused (its claim continues the pass); the
  // later candidates of its domain wait for the pass to end, so they are. Used by the job list and the work-order page.
  w1SimulatedRefusals(candidates,{domainOf,gate,grant}) {
    const refused=new Set(), scanning=new Set();
    if(!candidates.length)return refused;
    this.takenBack(()=>{
      for(const c of candidates) {
        const domain=domainOf(c);
        if(scanning.has(domain)) { refused.add(c.request_id); continue; }
        let choice;
        try { choice=gate(c); }
        catch(error) { if(!W1_ROTATION_REFUSALS.has(error?.code))throw error; refused.add(c.request_id); continue; }
        if(choice?.w1_scan) { scanning.add(domain); continue; }
        this.w1CommitInTransaction(choice,c.request_id);
        grant(c);
      }
    });
    return refused;
  }
  // Called for each list_pending answer to the worker: the first freeLanes assignments are the ones it could claim now. One that
  // is still there SKIP_AFTER_ELIGIBLE_MS after it first was, with no claim, is marked skipped_by_worker (and goes behind its
  // peers in queue order). Every eligible listing is stamped as seen, which claim() uses to tell a pass-over from news.
  recordListed(listed,freeLanes,worker='dot',claimsAccepted=true) { return this.transaction(() => {
    this.settlePause(); // a pause that ended since the last maintenance tick is not time the worker passed a job over
    const now=this.nowMs(), at=iso(now), cutoff=iso(now-LISTED_POLL_GAP_MS), due=iso(now-SKIP_AFTER_ELIGIBLE_MS);
    const messages=listed.filter(x=>x.kind==='message');
    if(messages.length) {
      const shown=this.db.prepare("UPDATE messages SET inbox_listings=inbox_listings+1 WHERE message_id=? AND target_worker=? AND status='pending' AND told_count=?");
      for(const item of messages)shown.run(item.message_id,worker,item.told_count??1);
    }
    const assignments=listed.filter(x=>x.kind==='assignment'&&!x.blocked);
    if(freeLanes<=0||this.paused()||!claimsAccepted) { for(const item of assignments) this.db.prepare("UPDATE assignments SET eligible_since=NULL WHERE request_id=?").run(item.request_id); return; }
    const seen=this.db.prepare("UPDATE assignments SET last_seen_listed_at=? WHERE request_id=? AND status='queued'");
    for(const item of assignments) seen.run(at,item.request_id);
    // A claim engaged in workspace work remains busy while live. A heartbeat by
    // itself earns only one lease after acquisition or a recorded resume.
    const busy=this.db.prepare(`SELECT c.*,(SELECT e.at FROM lifecycle_events e
      WHERE e.request_id=c.request_id AND e.claim_id=c.claim_id AND e.type='claimed' AND e.reason='resume'
      ORDER BY e.rowid DESC LIMIT 1) AS resumed_at
      FROM assignments a CROSS JOIN claims c USING(request_id)
      WHERE a.status='claimed' AND c.state='active' AND c.worker=?`).all(worker)
      .some(claim=>!this.leaseExpired(claim)&&(claim.first_workspace_tool_at!=null||
        now<Date.parse(claim.resumed_at??claim.claimed_at)+this.claimLeaseMs(claim)));
    if(busy) {
      const reset=this.db.prepare("UPDATE assignments SET eligible_since=NULL WHERE request_id=? AND status='queued'");
      for(const item of assignments) reset.run(item.request_id);
    }
    const touch=this.db.prepare("UPDATE assignments SET eligible_since=CASE WHEN ?5 THEN NULL ELSE COALESCE(eligible_since,?1) END,listed_count=listed_count+(last_listed_at IS NULL OR last_listed_at<=?3),last_listed_at=CASE WHEN last_listed_at IS NULL OR last_listed_at<=?3 THEN ?1 ELSE last_listed_at END,skipped_at=CASE WHEN NOT ?5 AND skipped_at IS NULL AND eligible_since IS NOT NULL AND eligible_since<=?4 THEN ?1 ELSE skipped_at END WHERE request_id=?2 AND status='queued'");
    for(const item of assignments.slice(0,freeLanes)) touch.run(at,item.request_id,cutoff,due,Number(busy));
  }); }
  // A claim passes over recently seen queued peers ahead of it only in the same execution class.
  recordPassedOver(claimedId,worker='dot') {
    const now=this.nowMs(), at=iso(now), seenAfter=iso(now-PASSED_SEEN_MS);
    const order=this.listPending(worker,{assignmentsOnly:true}).filter(x=>!x.blocked).map(x=>x.request_id);
    const ahead=order.slice(0,Math.max(0,order.indexOf(claimedId)));
    const pass=this.db.prepare("UPDATE assignments SET passed_over=passed_over+1,skipped_at=CASE WHEN skipped_at IS NULL AND passed_over+1>=?3 THEN ?1 ELSE skipped_at END WHERE request_id=?2 AND status='queued' AND last_seen_listed_at>=?4 AND execution=(SELECT execution FROM assignments WHERE request_id=?5)");
    for(const id of ahead) pass.run(at,id,SKIP_AFTER_PASSED,seenAfter,claimedId);
  }
  skippedByDot() { return this.db.prepare("SELECT request_id,skipped_at at,listed_count,passed_over FROM assignments WHERE status='queued' AND skipped_at IS NOT NULL ORDER BY skipped_at").all(); }
  // Built-in mode only: a fresh epoch is admitted only while the claimant's own
  // connection is in the worker's live set. The check runs synchronously inside
  // the admission transaction, after the server's awaited preflight/quiesce, so
  // a revoke that lands between token verification and admission is caught
  // here. Only stores without built-in liveness permit an omitted connection.
  // A legacy worker profile has no live-set callback; its authoritative
  // connectionIsLive callback still fences revoked built-in connections.
  assertLiveConnection(id,worker,connectionId) {
    if((connectionId===null||connectionId===undefined)&&typeof this.connectionIsLive!=='function')return;
    if(typeof connectionId!=='string'||!connectionId.trim())throw destinationError({error:'connection_not_live',request_id:id,
      message:'Claim refused: the claimant connection is not live.'});
    let profile=null;
    try {
      profile=typeof this.destinationProfile==='function'?this.destinationProfile():null;
      if(profile&&typeof profile.then==='function')throw new Error('destination resolver must be synchronous');
    } catch(error) {
      throw this.destinationConfigurationError(id,error);
    }
    if(typeof this.connectionIsLive==='function') {
      let active;
      try { active=this.connectionIsLive(connectionId); }
      catch(error) { throw this.destinationConfigurationError(id,error); }
      if(active!==true)throw destinationError({error:'connection_not_live',request_id:id,
        message:'Claim refused: the claimant connection is not live.'});
      if(profile?.legacy===true)return;
    }
    const live=profile?.builtinConnectionIds;
    if(typeof live!=='function')throw destinationError({error:'connection_not_live',request_id:id,
      message:'Claim refused: the worker live-connection set is unavailable.'});
    let ids;
    try { ids=live(worker); }
    catch(error) { throw this.destinationConfigurationError(id,error); }
    if(!Array.isArray(ids)||!ids.includes(connectionId))throw destinationError({error:'connection_not_live',request_id:id,
      message:'Claim refused: the claimant connection is not live.'});
  }
  // The live holder asking again with the claimant, subject and acquisition of its own grant.
  isExactClaimRetry(claim,claimant,subject,acquisitionId=null) {
    return claim?.state==='active'&&claim.claimant===claimant&&claim.subject===subject&&
      !this.leaseExpired(claim)&&claim.acquisition_id===acquisitionId;
  }
  // An exact retry (duplicate or native receipt replay) returns the grant the connection already holds. It is not a
  // new admission, so it does not re-run destination or repository policy; an owner edit between a lost reply and
  // its retry must not strand the holder. It needs the connection the grant was given to and, when the owner
  // approved a destination, the connection set that approval covered. Both checks use fixed text and write nothing:
  // a refusal here is not a destination-policy event. External OAuth presents no connection and records none.
  assertRetryConnection(id,claim,worker,connectionId) {
    this.assertLiveConnection(id,worker,connectionId);
    const refuse=message=>destinationError({error:'destination_changed',request_id:id,message});
    if(connectionId===null||connectionId===undefined) {
      if(claim.connection_id)throw refuse('Claim retry refused: this grant belongs to a built-in connection.');
      return;
    }
    // NULL is a grant made before the connection was recorded: it cannot be proved, so it is not recovered.
    if(claim.connection_id!==connectionId)throw refuse('Claim retry refused: this grant belongs to a different connection.');
    const approval=this.destinationApproval(id);
    if(!approval)return;
    let digest;
    try {
      if(typeof this.destinationProfile!=='function')throw new Error('destination resolver required');
      const profile=this.destinationProfile();
      if(profile&&typeof profile.then==='function')throw new Error('destination resolver must be synchronous');
      digest=connectionsDigest(profile,worker);
    } catch(error) { throw this.destinationConfigurationError(id,error); }
    if(digest!==approval.snapshot.connections_digest)throw refuse('Claim retry refused: the approved connection set changed.');
  }
  claim(id,claimant,subject='local-principal',capacity=1,preflight=null,worker='dot',acquisitionId=null,leaseMs=this.limits.leaseMs,ctx=null,connectionId=null,batchMode=null,runTimeoutMs=null,handoffStartMs=null,runCap=null,exchange=null,handoffReservation=null) {
    const requestedLeaseMs=arguments[7]??null;
    const claim=this.destinationOutcome(this.w1Contended(id,()=>this.transaction(()=>{
      if(batchMode==='queued') {
        const selected=this.db.prepare('SELECT status,skipped_at FROM assignments WHERE request_id=?').get(id);
        if(selected?.status!=='queued'||(this.workers.legacy&&selected.skipped_at!==null)) throw new Error('batch assignment no longer eligible');
        // The plan and each preflight are separated by asynchronous work. Enforce the lane
        // bound again in the grant transaction; standalone claims retain their existing policy.
        if(this.assertBatchQueueEntry(id,acquisitionId,worker,subject,connectionId)&&this.freeLanes(subject,worker,this.limits.laneCapacity??6,capacity,id)<=0)
          throw capacityFull(worker,`Worker ${worker} has no free batch lanes.`,'wait for a running job to finish');
      }
      let currentExchange;
      if(exchange) {
        const gate=this.checkFinishExchange(exchange,{id,worker,subject,connectionId});
        if(!gate.ok) {
          if(gate.disposition)this.afterRollback(()=>this.inTransaction(()=>this.w1Exchanges.dispose(exchange.key,gate.disposition,null,gate.reason)));
          throw Object.assign(new Error('finish_exchange_unavailable: '+gate.reason),{code:'finish_exchange_unavailable'});
        }
        currentExchange=gate.row;
        runCap=gate.runCap;
      }
      if(handoffReservation&&!this.isExactClaimRetry(this.db.prepare('SELECT * FROM claims WHERE request_id=?').get(id),claimant,subject,acquisitionId))
        this.assertRouteReservation(handoffReservation.ticket,handoffReservation.slot,worker,subject,connectionId);
      this.assertPoolCapacity(id,worker,subject,capacity);
      if(batchMode==='retry'&&!this.isExactClaimRetry(this.db.prepare('SELECT * FROM claims WHERE request_id=?').get(id),claimant,subject,acquisitionId)) throw new Error('batch grant no longer live');
      const granted=this.isProtocolJob(id)
        ?this.protocolClaimInTransaction(id,claimant,subject,capacity,preflight,worker,acquisitionId,leaseMs,ctx?{requestedLeaseMs,...ctx}:ctx,connectionId,runCap)
        :this.claimInTransaction(id,claimant,subject,capacity,preflight,worker,acquisitionId,leaseMs,connectionId,runTimeoutMs,batchMode,handoffStartMs,runCap);
      if(currentExchange&&granted?.claim_id) {
        if(granted.duplicate)throw new Error('finish_exchange_unavailable: not_a_fresh_grant');
        // Revalidate after all grant gates, in the same transaction as the new charge and chooser pointer.
        const final=this.checkFinishExchange(exchange,{id,worker,subject,connectionId});
        if(!final.ok) {
          if(final.disposition)this.afterRollback(()=>this.inTransaction(()=>this.w1Exchanges.dispose(exchange.key,final.disposition,null,final.reason)));
          throw Object.assign(new Error('finish_exchange_unavailable: '+final.reason),{code:'finish_exchange_unavailable'});
        }
        if(!this.w1Exchanges.dispose(currentExchange.finish_key,'granted',id))
          throw new Error('finish_exchange_unavailable: already_disposed');
      }
      return granted;
    })));
    // The scan cursor committed above; the caller sees scan-in-progress, not "no work".
    if(claim?.w1_scan_in_progress) throw scanInProgressError(id,claim.w1_scan_in_progress);
    if(claim?.kept_finish_pending) throw Object.assign(new Error('assignment state changed; refresh the queue'),{code:'claim_unavailable'});
    if(claim?.kept_finish) throw Object.assign(new Error('assignment finished: the saved blocked report was filed'),{code:'assignment_finished'});
    if(claim?.fenced_claim_drop_limit) throw this.fencedClaimDropError(id,claim.fenced_claim_drop_limit);
    if(claim?.lease_expired_repeatedly) throw new Error(JSON.stringify({error:'lease_expired_repeatedly',message:`Assignment ${id} ended: its claim lease expired ${claim.lease_expired_repeatedly.count} times without a finish, so the bridge closed it as failed and kept what the worker left behind. Nothing more is needed for ${id}; your other assignments are unaffected.`,request_id:id}));
    const parkedAnswer=claim?.claim_id&&Number.isSafeInteger(claim.epoch)?parkedAnswerForClaim(this.db,id,claim.epoch):null;
    return nonterminalOutcome(id,{...claim,...(parkedAnswer?{parked_answer:parkedAnswer}:{}),...this.heartbeatForHeldClaim(id,claim.claim_id,worker)});
  }
  // v3 W1.1 and W1.4 (214, 256). Exact process, run cap, transport and installation;
  // fail closed for pre-upgrade, unobserved or restarted runs. This is not a provider-run clock.
  exactExchangeRun(held,session,connectionId) {
    const no=(reason,disposition='held')=>({ok:false,reason,disposition});
    if(!held||!session||!connectionId||held.transport_session_id!==session||held.connection_id!==connectionId)
      return no('run_binding_unverified');
    const transport=this.db.prepare('SELECT * FROM transport_sessions WHERE session_id=?').get(session);
    if(!transport||transport.connection_id!==connectionId||transport.worker!==held.worker||transport.subject!==held.subject)
      return no('transport_unverified');
    if(transport.ended_at||this.connectionIsLive?.(connectionId)!==true)return no('worker_departed','departed');
    let witness;
    try { witness=JSON.parse(held.run_cap_exchange); } catch {}
    const elapsed=this.suspendNow?.();
    if(typeof witness?.key!=='string'||witness.incarnation!==this.exchangeIncarnation||witness.worker!==held.worker||witness.subject!==held.subject||
      witness.session!==session||witness.connection!==connectionId||!this.leaseBootId||held.run_cap_boot_id!==this.leaseBootId||
      !Number.isFinite(held.run_cap_monotonic_ms)||!Number.isFinite(witness.elapsed)||!Number.isFinite(elapsed)||elapsed<witness.elapsed)
      return no('run_age_unverified');
    const origin=this.db.prepare(`SELECT 1 FROM hosted_run_caps h JOIN w1_exchange_run_starts s USING(acquisition_key)
      WHERE h.acquisition_key=? AND s.run_cap_exchange=? AND h.run_cap_boot_id=? AND h.run_cap_monotonic_ms=?`)
      .get(witness.key,held.run_cap_exchange,held.run_cap_boot_id,held.run_cap_monotonic_ms);
    if(!origin)return no('run_age_unverified');
    if(elapsed-witness.elapsed>=W1_EXCHANGE_MS||this.workerRunCapEnded(held))return no('run_window_ended','expired');
    return {ok:true,runCap:this.workerRunCap(held)};
  }
  checkFinishExchange(exchange,{id,worker,subject,connectionId}) {
    const row=this.w1Exchanges.get(exchange.key),session=currentTransportSession();
    const no=(reason,disposition=null)=>({ok:false,reason,disposition});
    if(!row||row.disposition!==null)return no('exchange_closed');
    if(row.worker!==worker||row.subject!==subject||row.connection_id!==connectionId||row.transport_session_id!==session||
      !connectionId||!session)return no('exchange_scope_mismatch');
    if(exchange.signal?.aborted)return no('worker_departed','departed');
    if(this.w1Exchanges.beforeReady(row))return no('retry_window_not_open');
    if(!this.w1Exchanges.mayGrant(row))return no('exchange_window_ended','expired');
    const held=this.db.prepare(`SELECT c.* FROM claims c JOIN assignments a USING(request_id)
      JOIN reports r ON r.request_id=c.request_id AND r.claim_id=c.claim_id
      WHERE c.request_id=? AND a.status='finished' AND a.cancelled_at IS NULL AND r.late=0`).get(row.request_id);
    if(!held||row.finish_key!==`${held.request_id}\0${held.claim_id}\0${held.epoch}`)return no('released_seat_unverified','held');
    const exact=this.exactExchangeRun(held,session,connectionId);
    if(!exact.ok)return exact;
    if(this.w1Exchanges.domainOf(row.request_id)!==row.profile||!row.profile||this.w1Exchanges.domainOf(id)!==row.profile)
      return no('exchange_domain_mismatch');
    if(this.stopUnprovedHold(held.request_id,held.claim_id)||!this.expiredEpochReleasable(held)||
      this.db.prepare("SELECT 1 FROM check_jobs WHERE request_id=? AND claim_id=? AND (status='running' OR stop_verified IS NOT 1) LIMIT 1").get(held.request_id,held.claim_id))
      return no('released_seat_unverified','held');
    try { this.assertTrustedClock(); } catch { return no('clock_unverified','held'); }
    return {...exact,row};
  }
  // A racing loser that cannot take the write lock gets allocation_contended: nothing was
  // granted, charged or aged out, and its queue position is unchanged (v3 W1.1).
  w1Contended(id,run) {
    try { return run(); }
    catch(error) {
      if(error?.errcode===5||error?.errcode===6||/database is (locked|busy)|SQLITE_BUSY/.test(String(error?.message)))throw allocationContendedError(id);
      throw error;
    }
  }
  // Amendment 14: with the opt-in on, every fresh grant (claim, batch slot, pull acquire, handoff, expired resume) passes here
  // in its own writer transaction. An observation is not a reservation; a refusal commits nothing and keeps queue position.
  requiresPinnedCheckout(row) {
    return JSON.parse(row?.required_capabilities??'[]').includes(PINNED_CHECKOUT_PREPARED_DEPENDENCIES);
  }
  assertExecutorReady(context,{pinnedCheckout=false}={}) {
    const gate=this.executorReadinessGate;
    const unavailable='pinned_checkout_prepared_dependencies_unavailable';
    if(pinnedCheckout&&(gate?.enabled!==true||typeof gate.verifyPinnedCheckoutPreparedDependencies!=='function'||
      typeof context.connectionId!=='string'||!context.connectionId))protocolError(unavailable);
    if(gate?.enabled!==true) return;
    if(!this.db.isTransaction) protocolError('transaction_required');
    const read=c=>executorReadinessFacts(this.db,{...c,now:this.nowMs(),config:this.executorReadinessConfig});
    const facts=(pinnedCheckout?read:gate.read??read)(context);
    if(pinnedCheckout&&facts?.pinnedCheckoutPreparedDependencies!==true)protocolError(unavailable);
    const reason=facts?.binding?.worker===context.worker&&facts?.binding?.connection===context.connectionId
      ?executorReadinessRefusal({...facts,enabled:true}):'workspace_unavailable';
    if(reason) protocolError(reason);
  }
  // The worker's own readiness report. Off: nothing is stored. Needs a built-in connection to bind to.
  recordExecutorReadiness(worker,connectionId,report) {
    if(this.executorReadinessGate?.enabled!==true) return null;
    if(typeof connectionId!=='string'||!connectionId) protocolError('readiness_requires_connection');
    return this.transaction(()=>recordExecutorReadiness(this.db,{worker,connectionId,report,now:this.nowMs(),config:this.executorReadinessConfig,
      verifyPinnedCheckoutPreparedDependencies:this.executorReadinessGate.verifyPinnedCheckoutPreparedDependencies}));
  }
  claimInTransaction(id,claimant,subject='local-principal',capacity=1,preflight=null,worker='dot',acquisitionId=null,leaseMs=this.limits.leaseMs,connectionId=null,runTimeoutMs=null,batchMode=null,handoffStartMs=null,runCap=null) {
    if(!this.db.isTransaction)protocolError('transaction_required');
    // A job whose sender stated how long it runs gets a lease at least that long (a day at most).
    leaseMs=Math.max(this.cappedClaimLeaseMs(leaseMs,worker),Math.min((sameJobAttempts.statedMinutes(this.db,id)??0)*60_000,86_400_000));
    if(runTimeoutMs!==null&&(!Number.isSafeInteger(runTimeoutMs)||runTimeoutMs<1||runTimeoutMs>this.limits.leaseMs)) throw new Error('invalid run_timeout_ms');
    if(acquisitionId!==null&&(typeof acquisitionId!=='string'||!/^[A-Za-z0-9_-]{1,128}$/.test(acquisitionId))) throw new Error('invalid acquisition_id: use 1-128 letters, digits, underscores or hyphens');
    if(!this.mayAct(worker,id)) throw new Error('assignment not found');
    this.assertWorkerEnrollment(worker);
    if(this.db.prepare("SELECT 1 FROM facade_withdrawals WHERE request_id=? AND EXISTS (SELECT 1 FROM assignments WHERE request_id=? AND status='queued')").get(id,id))
      throw new Error('assignment withdrawal pending');
    const a=this.db.prepare('SELECT * FROM assignments WHERE request_id=?').get(id); if(!a) throw new Error('assignment not found');
    if(a.cancelled_at) throw new Error(a.cancelled_reason==='expired'?expiredError(a.valid_until,{cancelled:true}):'assignment cancelled'); if(a.status==='finished') throw new Error('assignment finished');
    if(a.status==='queued'&&!Number.isFinite(this.nowMs())) {
      this.settlement.readClock(); // Record an unreadable armed authority clock even on this earlier refusal.
      throw Object.assign(new Error('clock_unverified: the Store cannot date a fresh grant'),{code:'clock_unverified'});
    }
    if(a.status==='queued'&&!openPark(this.db,id)&&this.db.prepare(`SELECT 1 FROM assignments WHERE request_id=? AND ${expired(this.nowMs())}`).get(id)) throw new Error(expiredError(a.valid_until,{requeue:a.valid_until_source==='queue_p90'&&(a.expiry_requeues??0)<2}));
    const old=this.db.prepare('SELECT * FROM claims WHERE request_id=?').get(id);
    if(old&&old.worker!==worker) throw new Error('invalid claim');
    this.assertLiveConnection(id,worker,connectionId);
    if(a.status==='queued'&&old?.state==='abandoned') {
      const fenced=this.fencedClaimDropLimit(id,old);
      if(fenced)return {fenced_claim_drop_limit:fenced};
    }
    if(a.status==='queued'&&this.handbackReserved(id,commitGeneration(subject,connectionId),subject))
      throw Object.assign(new Error('handback_held: this job is briefly reserved for its prior authorized holder'),{code:'handback_held'});
    this.assertAttachmentRecipientQualified(id);
    const laneScope=old?.lane_scope??this.workers.laneScope;
    const laneKey=laneScope==='subject'?subject:worker;
    const takeover=old?.state==='active';
    // v3 W2.3: a parked job is not eligible; an answered one waits for the run that asked to stop (W1 stop proof).
    const park=openPark(this.db,id);
    if(park?.state==='parked') throw jobParkedRefusal(id);
    if(park&&takeover&&this.stopUnprovedHold(id,old.claim_id)?.reason===PARK_HOLD_REASON&&!this.expiredEpochReleasable(old)) throw parkedHolderRefusal(id,park);
    assertParkedAnswerReady(this.db,id);
    // The held run repeats its own claim (same claimant, subject and acquisition): it continues under the same epoch.
    const holderReturns=takeover&&acquisitionId!==null&&old.claimant===claimant&&old.subject===subject&&old.acquisition_id===acquisitionId;
    const pinnedCheckout=this.requiresPinnedCheckout(a);
    const readinessOptedIn=pinnedCheckout||this.executorReadinessGate?.enabled===true;
    if(holderReturns&&!readinessOptedIn) this.holdExpiredForHolder(old);
    if(holderReturns&&!readinessOptedIn&&this.leaseExpired(old)&&this.stopUnprovedHold(id,old.claim_id)) {
      this.assertRetryConnection(id,old,worker,connectionId);
      this.reviveHeldClaim(old);
    }
    if(this.isExactClaimRetry(this.db.prepare('SELECT * FROM claims WHERE request_id=?').get(id)??old,claimant,subject,acquisitionId)) {
      this.assertRetryConnection(id,old,worker,connectionId);
      if(batchMode!=='retry'&&!readinessOptedIn) {this.touchHeldClaim(id,old.claim_id,subject,worker);this.markNotesSeen(id,subject,worker);}
      return {request_id:id,claim_id:old.claim_id,epoch:old.epoch,assignment:JSON.parse(a.payload),owner_notes:this.ownerNotes(id),duplicate:true,guidance:this.guidanceFor(worker,JSON.parse(a.payload),old.claim_id),...this.destinationClaimFields(id)};
    }
    if (this.paused()&&batchMode!=='retry') throw new Error(pausedClaimMessage);
    assertCurrentTransportSession(this.db);
    if(readinessOptedIn&&old&&acquisitionId!==null&&old.acquisition_id===acquisitionId) throw new Error('stale_authority: this acquisition cannot grant a new epoch');
    if(takeover&&this.leaseExpired(old)&&this.db.prepare(`SELECT 1 FROM assignments WHERE request_id=? AND ${expired(this.nowMs())}`).get(id)) throw new Error(expiredError(a.valid_until));
    if(a.status==='queued'){const hold=this.diskBuildHold(worker,JSON.parse(a.payload));if(hold)throw Object.assign(new Error(lowDiskWords(worker,hold)),{code:'worker_low_disk'});}
    // W4: every new grant (claim, finish refill, policy acquire, handoff launch) checks drain health and this job's envelope.
    this.settlement.assertClaimableInTransaction(id);
    this.requireRepositoryReady(JSON.parse(a.payload),worker);
    runCap??=this.acquireWorkerRunCap(worker,subject,acquisitionId);
    this.requireOpenWorkerRunCap(runCap);
    // Exact retries return above. Re-evaluate the required capabilities before granting a new epoch.
    if(a.required_capabilities) this.admitClaimCapabilities?.(worker,a.execution,JSON.parse(a.required_capabilities));
    this.assertAllocatorGrant(worker,a.execution,handoffStartMs===null?'claim':'handoff');
    // Observe within this same writer, ahead of chooser commits and capacity mutations.
    // Actual seat checks remain the existing allocator checks below/inside rotation.
    if(readinessOptedIn) this.assertExecutorReady({id,worker,subject,connectionId,runCap,leaseMs,runTimeoutMs},{pinnedCheckout});
    if(old && (old.state!=='active' || this.leaseExpired(old))) this.assertRegrantReady(old);
    if(takeover&&this.leaseExpired(old)) this.assertStopProvedForTakeover(old);
    if(takeover&&this.leaseExpired(old)&&continuationRow(this.db,id,old.claim_id)?.state==='pending'&&!park) {
      const finished=this.abandonInTransaction(id,{actor:'system',reason:'lease_expired'});
      if(finished?.receipt_id)return {kept_finish:finished.receipt_id};
      return {kept_finish_pending:true};
    }
    // W4 returning poll: a resume continues the held run's tuple, so only the credential it was granted under may resume it.
    // Any other credential is not a resume; it meets the ordinary takeover rules below.
    const w1Route={batch:batchMode==='queued',handoff:handoffStartMs!==null,memo:batchMode==='queued'?this.w1BatchMemos.get(acquisitionId)??null:null};
    if(takeover&&old.subject===subject&&this.isIdleClaim(old)&&this.returningPoll.continuesTuple(old,{worker,subject,connectionId})) {
      this.assertClaimGap(id,subject,worker);
      // v3 W1.1 (lines 191, 193; audit ruling): the idle claim's lease expired, so its grant position is used up. The
      // rotation is a new epoch: it takes a new tail sequence and passes the ordinary chooser like any takeover. The
      // chooser runs after the rotation's own refusals (capacity, gap): a rotation is first tried in a savepoint that is
      // always rolled back, so its refusals come first and leave the old grant as it was; a scan-in-progress answer
      // then commits only the scan cursor.
      const rotate=()=>this.rotateIdleClaim(old,a,claimant,subject,worker,acquisitionId,leaseMs,connectionId,runTimeoutMs,batchMode,handoffStartMs,runCap);
      this.db.exec('SAVEPOINT w1_rotation');
      let tried;
      try { tried=rotate(); } finally { this.db.exec('ROLLBACK TO w1_rotation; RELEASE w1_rotation'); }
      // It would give no claim: its destination is refused, or the job ends after too many dropped claims. That is the answer, for real
      // this time, and the queue is not asked, so nobody's turn is used up.
      if(!tried.claim_id) return rotate();
      const w1Rotation=this.w1TakeoverGateInTransaction(a,worker,w1Route);
      if(w1Rotation?.w1_scan) return {w1_scan_in_progress:{request_id:id,...w1Rotation.w1_scan}};
      const rotated=rotate();
      this.w1CommitInTransaction(w1Rotation,id);
      return rotated;
    }
    if(takeover) {
      if(!this.leaseExpired(old)&&old.subject===subject&&this.resumeIdleMs()>0) throw new Error(JSON.stringify({error:'claim_busy',message:this.heldByAnotherRun(old),request_id:id}));
      if(!this.leaseExpired(old)) throw new Error('already claimed by another claimant');
    }
    const destinationRefusal=this.destinationAdmissionInTransaction(id);
    if(destinationRefusal)return destinationRefusal;
    // Every new epoch of an existing claim (takeover, claim after abandon) waits for reconcile.
    if(old) this.assertNoUncertainDelivery(id);
    const active=this.activeClaims(subject,worker,id);
    this.assertWorkerClaimSlot(worker,id);
    const claimLimit=this.laneClaimRefusal(subject,worker,id,capacity,active);
    if(claimLimit!==null) throw Object.assign(capacityFull(worker,`Worker ${worker} already holds ${claimLimit} live claims for this principal.${this.cancelledPlaces(worker,subject)}`,
      laneFix(claimLimit,this.admissionReservation(worker)?this.limits.laneCapacity??6:Infinity,capacity)),
      {observedOwnerLimit:claimLimit<capacity?'worker_lane_capacity':'max_claimed_outer_assignments'});
    this.assertUnstartedClaimRoom(subject,worker,id);
    this.assertClaimGap(id,subject,worker,active);
    this.recordPrPreflight(id,'claim',JSON.parse(a.payload),preflight,!!old);
    if(preflight) this.clearPrClaimMismatch(id,preflight);
    // v3 W1.1: a fresh grant of queued work passes the one transactional chooser, after every
    // refusal above, so a refusal or preview never moves the pointer or consumes a position.
    const w1Choice=takeover?this.w1TakeoverGateInTransaction(a,worker,w1Route):this.w1GateInTransaction(a,worker,w1Route);
    if(w1Choice?.w1_scan) return {w1_scan_in_progress:{request_id:id,...w1Choice.w1_scan}};
    if(takeover) {
      const capped=this.workerRunCapEnded(old),unstarted=this.handoffAwaitingStart(old),silent=!this.deadlineExpired(old);
      const ownerHeld=this.ownerAbandonReason(id,old.claim_id);
      const why=ownerHeld??(capped?'run_cap_ended':unstarted?'handoff_start_expired':this.expiryReason(old,silent));
      this.db.prepare("UPDATE claims SET state='abandoned',abandoned_at=?,abandon_reason=? WHERE request_id=?").run(this.stamp(),why,id);
      this.lifecycle(id,'abandoned','system',why,old);
      if(!ownerHeld)this.ownerLimitForExpiredClaim(old,'takeback',{committed:true});
      this.recordFencedRecovery(old,why,`worker:${subject}`);
      this.laneFreed();
      const fenced=this.fencedClaimDropLimit(id,old);
      if(fenced)return {fenced_claim_drop_limit:fenced};
      // The job's last allowed lease expiry was this one: end it as a failure instead of granting it again.
      const lost=!unstarted&&!capped&&!ownerHeld&&!why.startsWith('unworked:')&&!this.hardDeadlineReached(old)?this.repeatedExpiry(id):null;
      if(lost) {
        this.failRepeatedExpiry(id,old,lost);
        return {lease_expired_repeatedly:{request_id:id,count:lost.count}};
      }
    }
    this.requireOpenWorkerRunCap(runCap);
    const claimId=`claim_${randomUUID()}`;
    const claimedAt=this.stamp(), seen=this.db.prepare('SELECT COALESCE(max(sequence),0) n FROM owner_notes WHERE request_id=?').get(id).n;
    if(old) {
      this.db.prepare("UPDATE claims SET claimant=?,claim_id=?,claimed_at=?,subject=?,last_claim_activity_at=?,last_seen_note_seq=?,last_progress_at=NULL,epoch=epoch+1,state='active',abandoned_at=NULL,abandon_reason=NULL,tool_calls=0,last_tool=NULL,last_tool_at=NULL,last_tool_error=NULL,first_workspace_tool_at=NULL,last_successful_work_at=NULL,declared_expected_end_at=NULL,last_substantive_progress_at=NULL,lane_key=?,acquisition_id=?,lease_ms=?,connection_id=?,transport_session_id=?,credential_generation=?,worker=? WHERE request_id=?").run(claimant,claimId,claimedAt,subject,claimedAt,seen,laneKey,acquisitionId,leaseMs,connectionId??null,currentTransportSession(),grantedCredentialGeneration(connectionId),worker,id);
      this.rebindClaim(id,claimId);
      settlePriorFinishForGrant(this.db,old);
    } else this.db.prepare('INSERT INTO claims(request_id,claimant,claim_id,claimed_at,subject,last_claim_activity_at,last_seen_note_seq,worker,lane_key,lane_scope,acquisition_id,lease_ms,connection_id,transport_session_id,credential_generation) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(id,claimant,claimId,claimedAt,subject,claimedAt,seen,worker,laneKey,laneScope,acquisitionId,leaseMs,connectionId??null,currentTransportSession(),grantedCredentialGeneration(connectionId));
    this.recordNoteDeliveries(id,claimId,old?old.epoch+1:1);
    this.stampExposureInTransaction(id,claimId,'claim_grant');
    this.setClaimDeadlineInTransaction(id,leaseMs,runTimeoutMs,handoffStartMs,runCap);
    if(a.status==='queued') {
      // A bridge-selected batch or handoff is not a worker jumping the line.
      // Earlier work may have been refused or not available on this route.
      if(batchMode!=='queued'&&handoffStartMs===null)this.recordPassedOver(id,worker);
      this.db.prepare("UPDATE assignments SET eligible_since=NULL WHERE target_worker=? AND status='queued' AND request_id<>? AND eligible_since IS NOT NULL").run(worker,id);
    }
    this.db.prepare("UPDATE assignments SET status='claimed',listed_count=0,last_listed_at=NULL,skipped_at=NULL,eligible_since=NULL,passed_over=0 WHERE request_id=?").run(id);
    this.db.prepare('DELETE FROM admission_reservations WHERE request_id=?').run(id);
    this.openStartDeadline(a,worker,claimId,claimedAt);
    this.markBatchGrant(id,acquisitionId,batchMode);
    this.w1CommitInTransaction(w1Choice,id);
    this.lifecycle(id,'claimed',`worker:${subject}`,takeover?'takeover':old?'reclaim':'new',{claim_id:claimId,epoch:old?old.epoch+1:1,worker});
    sameJobAttempts.recordGrant(this,id,{claim_id:claimId,epoch:old?old.epoch+1:1,worker});
    this.db.prepare('DELETE FROM claim_denials WHERE request_id=?').run(id);
    return {...(old?this.takePreviousRunNotice(id,claimId):{}),...sameJobAttempts.movedClaimFields(this.db,id,old?old.epoch+1:1),request_id:id,claim_id:claimId,epoch:old?old.epoch+1:1,assignment:JSON.parse(a.payload),owner_notes:this.ownerNotes(id),duplicate:false,guidance:this.guidanceFor(worker,JSON.parse(a.payload),claimId),...this.destinationGrantedInTransaction(id)};
  }
  // Resume wake: the same worker and subject claims its own idle claim. The claim moves to a new claim_id and the next epoch in one
  // transaction, so a run still alive under the old claim_id is refused on its next call (claim_superseded). Worktree and sealed
  // uploads move with it (rebindClaim). Lifecycle: a 'claimed' event with reason 'resume' (not counted as a new admission; the
  // event type list is closed, so no 'resumed' type). The previous epoch and the idle time go to the progress history.
  rotateIdleClaim(old,a,claimant,subject,worker,acquisitionId,leaseMs=this.limits.leaseMs,connectionId=null,runTimeoutMs=null,batchMode=null,handoffStartMs=null,runCap=null) {
    this.assertRegrantReady(old);
    this.assertLiveConnection(old.request_id,worker,connectionId);
    const id=old.request_id, idleS=Math.floor(this.claimIdleMs(old)/1000);
    this.assertWorkerClaimSlot(worker,id);
    this.assertReservationLane(subject,worker,id);
    const destinationRefusal=this.destinationAdmissionInTransaction(id);
    if(destinationRefusal)return destinationRefusal;
    this.assertNoUncertainDelivery(id);
    this.recordFencedRecovery(old,this.expiryReason(old,!this.deadlineExpired(old)),`worker:${subject}`);
    const fenced=this.fencedClaimDropLimit(id,old);
    if(fenced){this.laneFreed();return {fenced_claim_drop_limit:fenced};}
    const {claimId,at,epoch}=this.startNextEpoch(old,claimant,acquisitionId,leaseMs,connectionId,runTimeoutMs,handoffStartMs,runCap);
    this.db.prepare("INSERT INTO progress(request_id,note,created_at,worker,source) VALUES(?,?,?,?,'dalan')").run(id,`[bridge] run resumed: epoch ${old.epoch} lease expired after ${idleS}s without activity; epoch ${epoch} continues under a new claim`,at,worker);
    this.markBatchGrant(id,acquisitionId,batchMode);
    this.lifecycle(id,'claimed',`worker:${subject}`,'resume',{claim_id:claimId,epoch,worker});
    return {...this.takePreviousRunNotice(id,claimId),request_id:id,claim_id:claimId,epoch,previous_epoch:old.epoch,resumed:true,idle_seconds:idleS,assignment:JSON.parse(a.payload),owner_notes:this.ownerNotes(id),duplicate:false,guidance:this.guidanceFor(worker,JSON.parse(a.payload),claimId),...this.destinationGrantedInTransaction(id)};
  }
  // The one re-grant of an existing claim row: new claim_id and epoch, and every old-epoch field (progress, tool counters, acquisition, lease) reset.
  // rotateIdleClaim (claim wake) and resume both call it, so the two paths cannot drift.
  // Hosted claims attest holder and registered connection, but not an independent
  // worker destination address, relationship side or attachment materialization.
  // No runtime adapter qualifies yet, so a reserved/queued ordinary offer must
  // never be upgraded to a grant for a job bound to a local attachment.
  assertAttachmentRecipientQualified(id) {
    if(hasLocalAttachment(this.db,id))throw Object.assign(new Error('attachment_recipient_unavailable'),{code:'attachment_recipient_unavailable'});
    // W4.3: every grant, retry, resume and batch start rechecks the named inputs' exact bytes and current authority.
    this.inputAuthority.assertUsableInTransaction(id);
  }
  startNextEpoch(old,claimant,acquisitionId,leaseMs,connectionId,runTimeoutMs=null,handoffStartMs=null,runCap=null) {
    assertCurrentTransportSession(this.db);
    runCap??=(acquisitionId===old.acquisition_id?this.workerRunCap(old):null)??this.acquireWorkerRunCap(old.worker,old.subject,acquisitionId);
    this.requireOpenWorkerRunCap(runCap);
    this.assertAttachmentRecipientQualified(old.request_id);
    const id=old.request_id, claimId=`claim_${randomUUID()}`, at=this.stamp(), epoch=old.epoch+1;
    if(!this.isProtocolJob(id))this.assertUnstartedClaimRoom(old.subject,old.worker,id);
    const seen=this.db.prepare('SELECT COALESCE(max(sequence),0) n FROM owner_notes WHERE request_id=?').get(id).n;
    // Preserve an observation made by a still-live pre-upgrade grant before replacing its claim row.
    if(old.last_successful_work_at)this.recordGrantWorkObservation(old,old.last_successful_work_at);
    this.db.prepare("UPDATE claims SET claimant=?,claim_id=?,claimed_at=?,last_claim_activity_at=?,last_seen_note_seq=?,last_progress_at=NULL,epoch=?,tool_calls=0,last_tool=NULL,last_tool_at=NULL,last_tool_error=NULL,first_workspace_tool_at=NULL,last_successful_work_at=NULL,declared_expected_end_at=NULL,last_substantive_progress_at=NULL,acquisition_id=?,lease_ms=?,connection_id=?,transport_session_id=? WHERE request_id=?").run(claimant,claimId,at,at,seen,epoch,acquisitionId,leaseMs,connectionId??null,currentTransportSession(),id);
    this.recordNoteDeliveries(id,claimId,epoch);
    this.stampExposureInTransaction(id,claimId,'claim_next_epoch');
    this.setClaimDeadlineInTransaction(id,leaseMs,runTimeoutMs,handoffStartMs,runCap);
    this.rebindClaim(id,claimId);
    settlePriorFinishForGrant(this.db,old);
    this.openStartDeadline(this.db.prepare('SELECT * FROM assignments WHERE request_id=?').get(id),old.worker,claimId,at);
    sameJobAttempts.recordGrant(this,id,{claim_id:claimId,epoch,worker:old.worker});
    return {claimId,at,epoch};
  }
  // The same subject continues under a fresh claim_id and the next epoch, so a lost process holding the old claim_id is fenced off.
  resume(id,subject='local-principal',connectionId=null) {
    const outcome=this.resumeOutcome(id,subject,connectionId);
    if(outcome?.w1_scan_in_progress) throw scanInProgressError(id,outcome.w1_scan_in_progress);
    if(outcome?.kept_finish_pending) throw Object.assign(new Error('assignment state changed; refresh the queue'),{code:'claim_unavailable'});
    if(outcome?.kept_finish) throw Object.assign(new Error('assignment finished: the saved blocked report was filed'),{code:'assignment_finished'});
    if(outcome?.fenced_claim_drop_limit) throw this.fencedClaimDropError(id,outcome.fenced_claim_drop_limit);
    return outcome;
  }
  resumeOutcome(id,subject,connectionId) { return this.destinationOutcome(this.transaction(() => {
    const a=this.db.prepare('SELECT * FROM assignments WHERE request_id=?').get(id); if(!a) throw new Error('assignment not found');
    if(a.cancelled_at) throw new Error('assignment cancelled'); if(a.status==='finished') throw new Error('assignment finished');
    const old=this.db.prepare("SELECT * FROM claims WHERE request_id=? AND state='active'").get(id);
    if(!old||old.subject!==subject||a.status!=='claimed') throw new Error('no active claim for this subject');
    this.assertLiveConnection(id,old.worker,connectionId);
    if(!this.returningPoll.continuesTuple(old,{worker:old.worker,subject,connectionId})) throw new Error('no active claim for this subject');
    if(this.stopUnprovedHold(id,old.claim_id)?.reason===PARK_HOLD_REASON) throw runFencedRefusal(id,old.claim_id,parkFor(this.db,id,this.db.prepare('SELECT question_id FROM question_parks WHERE request_id=? AND claim_id=? ORDER BY rowid DESC LIMIT 1').get(id,old.claim_id)?.question_id)??{question_id:null});
    const expiredWithoutProof=this.leaseExpired(old);
    if(expiredWithoutProof) this.assertStopProvedForTakeover(old);
    if(expiredWithoutProof&&continuationRow(this.db,id,old.claim_id)?.state==='pending'&&!openPark(this.db,id)) {
      const finished=this.abandonInTransaction(id,{actor:'system',reason:'lease_expired'});
      if(finished?.receipt_id)return {kept_finish:finished.receipt_id};
      return {kept_finish_pending:true};
    }
    // M-239: an expired resume grants a new epoch, so it passes the same gates as a claim
    // takeover (pool K, W4 drain, allocator hold and trusted clock) before the chooser.
    // A live-lease resume continues held work and is not a new admission.
    if(expiredWithoutProof) {
      if(this.paused()) throw new Error(pausedClaimMessage);
      this.assertPoolCapacity(id,old.worker,subject,1);
      this.settlement.assertClaimableInTransaction(id);
      this.assertAllocatorGrant(old.worker,a.execution,'claim');
      this.assertExecutorReady({id,worker:old.worker,subject,connectionId:connectionId??old.connection_id,runCap:null,leaseMs:this.claimLeaseMs(old),runTimeoutMs:old.run_timeout_ms??null},{pinnedCheckout:this.requiresPinnedCheckout(a)});
    }
    this.assertAttachmentRecipientQualified(id);
    this.assertRegrantReady(old);
    this.assertWorkerClaimSlot(old.worker,id);
    this.assertReservationLane(subject,old.worker,id);
    const destinationRefusal=this.destinationAdmissionInTransaction(id);
    if(destinationRefusal)return destinationRefusal;
    this.assertNoUncertainDelivery(id);
    // W1-08 (v3 W1.1 line 193): after a lease expiry the old grant position is used up, so the new epoch is a new authorized attempt: a
    // new tail sequence through the ordinary chooser, like the same case on the claim route. A live lease is held work, not a fresh grant.
    const w1Resume=expiredWithoutProof?this.w1TakeoverGateInTransaction(a,old.worker,{}):null;
    if(w1Resume?.w1_scan) return {w1_scan_in_progress:{request_id:id,...w1Resume.w1_scan}};
    if(expiredWithoutProof) {
      this.recordFencedRecovery(old,this.ownerAbandonReason(id,old.claim_id)??this.expiryReason(old,!this.deadlineExpired(old)),`worker:${subject}`);
      const fenced=this.fencedClaimDropLimit(id,old);
      if(fenced){this.laneFreed();return {fenced_claim_drop_limit:fenced};}
    }
    const {claimId}=this.startNextEpoch(old,old.claimant,old.acquisition_id,this.claimLeaseMs(old),connectionId??old.connection_id,old.run_timeout_ms??null);
    this.w1CommitInTransaction(w1Resume,id); // resume cannot ask for a lease or an acquisition, so the epoch keeps the ones the worker was granted (its exact retry of a lost reply still matches)
    this.lifecycle(id,'claimed',`worker:${subject}`,'resume',{claim_id:claimId,epoch:old.epoch+1});
    if(this.isProtocolJob(id)) {
      this.advanceProtocolRevisionInTransaction(id);
      this.protocolEventInTransaction(id,'claimed',{claim_id:claimId,resumed:true},old.epoch+1);
    }
    const assignment=JSON.parse(a.payload);
    return {request_id:id,claim_id:claimId,epoch:old.epoch+1,previous_epoch:old.epoch,assignment,owner_notes:this.ownerNotes(id),guidance:implementationGuidance(workerGuidance,assignment,{workspaceReads:this.workspaceReadsAvailable(old.worker,id),...this.storedMode(id),...this.publicationGuidanceOptions(old.worker,assignment,claimId)}),...this.destinationGrantedInTransaction(id)};
  })); }
  // Withdraw the active claim and requeue the assignment, never while a delivery for it may be in flight or already delivered.
  // A refused retirement (an owner abandon of a held run) rolls back; its typed disposition is then journaled on the review.
  abandon(id,options={}) {
    try { return this.transaction(()=>this.abandonInTransaction(id,options)); }
    catch(error) { journalRetirementRefusal(this,error); throw error; }
  }
  // requeued: what a worker's own release or finish does with the job once it is queued again (hand it on, or end it).
  // stopped: the exact run {claim_id,epoch} whose command the owner's own program on this computer has proved ended (`dalan worker
  // run`, after a cut). Its deadline then protects nothing, so it ends with the claim, as at a voluntary release. A job that has
  // passed to another run is refused.
  // holderReturned: the holder itself calls. The time that a restart gives it to come back is over then, as it is back.
  abandonInTransaction(id,{actor='operator',reason='abandoned',fence=null,requeued=null,stopped=null,holderReturned=false,releaseRefused=false}={}) {
    if(!this.db.isTransaction) throw new Error('claim abandonment requires a transaction');
    const a=this.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(id); if(!a) throw new Error('assignment not found');
    const old=this.db.prepare("SELECT * FROM claims WHERE request_id=? AND state='active'").get(id);
    if(a.status==='finished'||a.status==='cancelled') throw new Error('assignment is terminal');
    if(!old||a.status!=='claimed') throw new Error('no active claim');
    if(stopped&&(old.claim_id!==stopped.claim_id||old.epoch!==stopped.epoch)) throw new Error('claim_superseded: another run holds this job now');
    if(fence && (a.status!=='claimed'||!old||old.claim_id!==fence.claim_id||old.epoch!==fence.epoch||
      old.lease_deadline_at!==fence.lease_deadline_at||old.lease_boot_id!==fence.lease_boot_id||
      old.lease_deadline_monotonic_ms!==fence.lease_deadline_monotonic_ms||
      !this.leaseExpired(old)||!holderReturned&&this.heldAfterStart(old,this.handoffAwaitingStart(old)))) return null;
    const at=this.stamp();
    // Only the bridge's own expiry path (actor system) is an expiry; an operator abandon is an owner action whatever its reason.
    const expired=actor==='system'&&reason==='lease_expired'&&this.leaseExpired(old);
    const capped=expired&&this.workerRunCapEnded(old);
    const unstarted=expired&&!capped&&this.handoffAwaitingStart(old);
    const silent=expired&&!capped&&!unstarted&&!this.deadlineExpired(old);
    if(reason==='lease_expired') reason=capped?'run_cap_ended':unstarted?'handoff_start_expired':this.expiryReason(old,silent);
    // W1-46: an epoch the owner abandoned (its lease was ended then) is requeued under the owner's reason, never as a lease expiry.
    const ownerHeld=expired?this.ownerAbandonReason(id,old.claim_id):null;
    if(ownerHeld) reason=ownerHeld;
    // Amendment 13: the ledger is fenced for exactly this epoch at the writer's own decision, before any hold or requeue below.
    // Fencing records that the grant is no longer authoritative; it proves no stop and frees no lane.
    if(expired&&!ownerHeld) sameJobAttempts.recordExpiry(this,old,silent&&this.silence(old)!==null?'claim_work_silence':'lease_or_run_end');
    if(expired&&!this.expiredEpochReleasable(old)) {
      // Expiry is not stop proof and the fence is not either: keep the claim (and its lane) for the expired run.
      if(this.stopUnprovedHold(id,old.claim_id)) return null;
      if(silent) this.db.prepare('UPDATE claims SET lease_deadline_at=?,lease_boot_id=?,lease_deadline_monotonic_ms=? WHERE request_id=? AND claim_id=?')
        .run(at,this.leaseBootId??null,this.leaseBootId?Math.floor(this.monotonicNow()):null,id,old.claim_id);
      this.holdStopUnprovedInTransaction(old,reason);
      if(!ownerHeld) sameJobAttempts.afterHold(this,old,capped);
      return {request_id:id,status:'claimed',stop_unproved:{claim_id:old.claim_id,epoch:old.epoch,reason,held_at:at}};
    }
    // W1-46 (v3 Amendment 1 item 3): the owner abandoning a live claim is a stop request, never stop proof. With no release basis
    // (the fence, or recorded stop proof) the grant ends now and the lane is held exactly as at a lease expiry (above): the run's
    // calls are refused and cannot revive it, and only stop proof (the lease sweep then requeues the job) or the owner's explicit
    // retirement (v3 line 120: dalan retire decide; M-348: a plain abandon never retires) frees the lane. With a basis, the basis is recorded below and the job requeues.
    // W1-46b: a native protocol job is covered too. Its grant ends now (its fixed deadline no longer gates the successor; the hold does,
    // until stop proof or retirement; the run's own release is refused, M-027), and its fence is never a release basis (fenceRefusal native_protocol_job).
    const ownerAbandon=!expired&&actor!=='system'&&!actor.startsWith('worker:')&&!this.leaseExpired(old)&&!this.stopUnprovedHold(id,old.claim_id);
    if(ownerAbandon&&!this.expiredEpochReleasable(old)) {
      const why=`${OWNER_ABANDON_HOLD}: ${actor}: ${reason}`;
      this.endLeaseNowInTransaction(id,old.claim_id);
      this.holdStopUnprovedInTransaction(old,why);
      if(!this.leaseExpired(this.db.prepare('SELECT * FROM claims WHERE request_id=?').get(id))) throw new Error(`abandon of ${id} could not end its grant`);
      this.db.prepare("INSERT INTO progress(request_id,note,created_at,worker,source) VALUES(?,?,?,?,'dalan')").run(id,
        `[bridge] the owner abandoned epoch ${old.epoch}: its grant has ended and its calls are refused. There is no proof that its run stopped, so its lane stays held; the job is requeued when stop proof arrives. If the owner retires the held run instead, the job ends and is not run again.`,at,old.worker);
      return {request_id:id,status:'claimed',lane:'held',
        abandoned:{claim_id:old.claim_id,epoch:old.epoch,claimant:old.claimant,subject:old.subject,abandoned_at:at,reason,actor},
        stop_unproved:{claim_id:old.claim_id,epoch:old.epoch,reason:why,held_at:this.stopUnprovedHold(id,old.claim_id)?.held_at??at},
        note:`Abandoned epoch ${old.epoch}: its grant has ended and its calls are refused. ${ownerAbandonRoute(this,this.stopUnprovedHold(id,old.claim_id))}`};
    }
    // The worker's own release ends its run whatever happened to a message about it. Every later grant checks the message again.
    if(!(actor.startsWith('worker:')&&reason==='worker_released')) this.assertNoUncertainDelivery(id);
    const hold=this.stopUnprovedHold(id,old.claim_id);
    // Amendment 1 item 3: only stop evidence or the held-run retirement policy frees an expired run without stop proof.
    // M-511: a plain abandon never retires (M-348: it names no policy generation or owner issuer), so the retirement
    // decision always throws its typed refusal here and abandon() journals it; the only retirement entry point is
    // retire() (dalan retire decide), which ends the job instead of requeueing it. There is no requeue-after-retirement
    // path in abandon: if the decision ever returned, the abandon is still refused rather than freeing the lane.
    const unproved=!expired&&!actor.startsWith('worker:')&&(hold||this.leaseExpired(old)&&!this.expiredEpochReleasable(old));
    if(unproved) {
      this.retirementDecisionInTransaction(hold??old,`${actor}: ${reason}`);
      throw Object.assign(new Error(JSON.stringify({error:'stop_unproved',
        message:`Request ${id}: its run (epoch ${old.epoch}) went quiet without proof that it stopped, and abandoning it does not retire it, so the job stays with that run. It is freed when the run comes back or releases it, or when stop proof is recorded. ${Store.cancelLaneWords(this.heldLaneFreesAlone(hold??old))}`,
        request_id:id,epoch:old.epoch,retirement_policy:Store.HELD_RUN_RETIREMENT})),{code:'stop_unproved'});
    }
    if(expired) this.recordFencedRecovery(old,reason,actor);
    else if(ownerAbandon) this.recordFencedRecovery(old,`${OWNER_ABANDON_HOLD}: ${actor}: ${reason}`,actor);
    // M-097 (v3 line 69: every recovery records its basis): an expired, fence-releasable epoch requeued by any actor
    // (an owner abandon before the sweep, say) records the fence basis, not just the system expiry path above.
    else if(this.leaseExpired(old)&&this.expiredEpochReleasable(old)) this.recordFencedRecovery(old,`${actor}: ${reason}`,actor);
    else if(hold) this.resolveStopUnprovedInTransaction(id,old.claim_id,'worker_released',`${actor}: ${reason}`);
    const savedFinish=continuationRow(this.db,id,old.claim_id);
    // The owner may answer before the run that asked lets go: that question is still open until the next run reads the answer.
    const askedPark=openPark(this.db,id);
    const answeredBeforeRelease=askedPark?.state==='input_ready'&&askedPark.claim_id===old.claim_id;
    const parkAfterAnswer=askedPark?.state==='parked'||answeredBeforeRelease;
    // A known safety refusal must keep its existing terminal path even if
    // it follows an earlier ordinary time-continuation answer.
    // While a question is open the reason stays open: the question can still end the job.
    const continueSaved=!!savedFinish&&savedFinish.state==='pending'&&!releaseRefused&&!parkAfterAnswer&&actor.startsWith('worker:')&&reason==='worker_released'&&
      continuationCheckpointNewer(this.db,savedFinish);
    if(savedFinish?.state==='pending'&&!releaseRefused&&!parkAfterAnswer&&!continueSaved&&!this.endedExecutionUnknown(id)&&
      reason!=='worker_declined'&&this.mayAct(old.worker,id)) {
      const filed=this.fileSavedFinish(id,old,savedFinish);
      if(filed) {
        this.afterCommit(()=>this.onSystemTerminal?.(id,filed.receipt_id,'kept_blocked_finish'));
        return {request_id:id,status:'finished',receipt_id:filed.receipt_id,abandoned:{claim_id:old.claim_id,
          epoch:old.epoch,claimant:old.claimant,subject:old.subject,abandoned_at:at,reason,actor}};
      }
    }
    if(continueSaved)continueFinish(this.db,savedFinish,true);
    if(releaseRefused&&savedFinish?.state==='pending')dropFinishContinuations(this.db,id);
    this.db.prepare("UPDATE claims SET state='abandoned',abandoned_at=?,abandon_reason=? WHERE request_id=?").run(at,reason,id);
    // A silence expiry ends the grant now, so every later check sees the same expired lease (as a voluntary release does).
    if(silent) this.db.prepare('UPDATE claims SET lease_deadline_at=?,lease_boot_id=?,lease_deadline_monotonic_ms=? WHERE request_id=? AND claim_id=?')
      .run(at,this.leaseBootId??null,this.leaseBootId?Math.floor(this.monotonicNow()):null,id,old.claim_id);
    if(stopped) this.endLeaseNowInTransaction(id,old.claim_id);
    this.db.prepare("UPDATE assignments SET status='queued',reserve_hold=0 WHERE request_id=?").run(id);
    this.lifecycle(id,'detach',actor,reason,old,{scope:`claim:${old.claim_id}@${old.epoch}`,outcome:'done'});
    this.lifecycle(id,'abandoned',actor,reason,old);
    if(expired&&!ownerHeld)this.ownerLimitForExpiredClaim(old,'takeback',{committed:true});
    this.db.prepare('DELETE FROM pending_handoff_starts WHERE request_id=? AND claim_id=? AND epoch=?').run(id,old.claim_id,old.epoch);
    const park=openPark(this.db,id);
    // The lease and job have independent lifetimes. Free this exact stopped
    // lane, but keep the unanswered park authoritative for eligibility and
    // owner delivery; it is not a new queued lifecycle or expiry strike.
    if(park?.state==='parked') {
      // Only a safety refusal ends a job that waits for an answer.
      const ended=requeued?.(old,{parked:true})?.ended;
      this.updatePickupClock(old.worker);
      this.laneFreed();
      if(ended) return {request_id:id,status:'finished',receipt_id:ended.receipt_id,failed:ended.failed,
        abandoned:{claim_id:old.claim_id,epoch:old.epoch,claimant:old.claimant,subject:old.subject,abandoned_at:at,reason,actor}};
      return {request_id:id,status:'queued',waiting_for_question:{question_id:park.question_id,expires_at:iso(park.expires_ms)},
        abandoned:{claim_id:old.claim_id,epoch:old.epoch,claimant:old.claimant,subject:old.subject,abandoned_at:at,reason,actor}};
    }
    const fenced=this.fencedClaimDropLimit(id,old);
    if(fenced){this.laneFreed();return {...fenced,status:'finished',failed:'fenced_claim_drop_limit',
      abandoned:{claim_id:old.claim_id,epoch:old.epoch,claimant:old.claimant,subject:old.subject,abandoned_at:at,reason,actor}};}
    if(expired&&!unstarted&&!capped&&!ownerHeld&&!reason.startsWith('unworked:')) {
      const lost=this.hardDeadlineReached(old)?null:this.repeatedExpiry(id);
      if(lost) {
        this.failRepeatedExpiry(id,old,lost);
        this.laneFreed();
        return {request_id:id,status:'finished',failed:'lease_expired_repeatedly',abandoned:{claim_id:old.claim_id,epoch:old.epoch,claimant:old.claimant,subject:old.subject,abandoned_at:at,reason,actor}};
      }
    }
    this.lifecycle(id,'queued',actor,'requeued',null);
    // Amendment 13: in this same transaction the job may pass to another allowed worker, or end.
    const after=expired&&!ownerHeld&&!capped?sameJobAttempts.afterExpiry(this,old):requeued?.(old,{parked:answeredBeforeRelease,continuedWithCheckpoint:continueSaved});
    if(after?.ended) {
      this.updatePickupClock(old.worker);
      this.laneFreed();
      return {request_id:id,status:'finished',receipt_id:after.ended.receipt_id,failed:after.ended.failed,abandoned:{claim_id:old.claim_id,epoch:old.epoch,claimant:old.claimant,subject:old.subject,abandoned_at:at,reason,actor}};
    }
    const handedOver=after?.moved??null;
    if(this.isProtocolJob(id)) {
      this.advanceProtocolRevisionInTransaction(id);
      // W1-46b: an epoch the owner abandoned is reported as abandoned when it is finally requeued, not as expired.
      this.protocolEventInTransaction(id,expired&&!ownerHeld?'expired':'abandoned',{reason},old.epoch);
    }
    if(openPark(this.db,id)?.state!=='parked') for(const sub of this.activeSubscriptions()) this.queueEvent(id,sub,true);
    this.updatePickupClock(old.worker);
    this.laneFreed();
    return {request_id:id,status:'queued',...(handedOver?{handed_over:handedOver}:{}),abandoned:{claim_id:old.claim_id,epoch:old.epoch,claimant:old.claimant,subject:old.subject,abandoned_at:at,reason,actor}};
  }

  handbackProgress(claim) {
    return this.db.prepare('SELECT note FROM handback_progress WHERE request_id=? AND claim_id=? AND epoch=?')
      .get(claim.request_id,claim.claim_id,claim.epoch);
  }
  handbackCheckpoint(claim) {
    return this.db.prepare('SELECT accepted_at FROM work_checkpoints WHERE request_id=? AND worker=? AND epoch=? ORDER BY seq DESC LIMIT 1')
      .get(claim.request_id,claim.worker,claim.epoch);
  }
  handbackGenerationKey(generation) {
    // false is hintGeneration's unattributed caller: it holds no handback, like a null generation.
    return generation==null||generation===false?null:createHash('sha256').update(generation).digest('hex');
  }
  hasOwnRelease(id,claimId,subject,worker) {
    return !!this.db.prepare('SELECT 1 FROM voluntary_release_receipts WHERE request_id=? AND claim_id=? AND subject=? AND worker=?')
      .get(id,claimId,subject,worker);
  }
  handbackReserved(id,generation,subject=null) {
    // W1's live chooser owns queue eligibility and its durable domain scan. Don't introduce a caller-specific
    // reservation on that path without its own qualification. This fallback never reserves a physical seat.
    if(w1Live())return false;
    const r=this.db.prepare(`SELECT r.subject,r.generation_key FROM voluntary_release_receipts r
      JOIN claims c USING(request_id,claim_id,epoch)
      WHERE r.request_id=? AND c.state='abandoned' AND r.hold_until>?`).get(id,this.stamp());
    return !!r&&(r.generation_key!==this.handbackGenerationKey(generation)||subject!==null&&r.subject!==subject);
  }
  handbackNote(grant) {
    const generationKey=this.handbackGenerationKey(claimGeneration(grant));
    if(generationKey===null)return undefined;
    const r=this.db.prepare(`SELECT epoch,released_at,checkpoint_note FROM voluntary_release_receipts
      WHERE request_id=? AND epoch=? AND worker=? AND subject=? AND generation_key=? AND checkpoint_note IS NOT NULL`)
      .get(grant.request_id,grant.epoch-1,grant.worker,grant.subject,generationKey);
    return r?{summary:r.checkpoint_note,epoch:r.epoch,accepted_at:r.released_at,evidence:'worker_progress_before_handback'}:undefined;
  }
  releaseWorkObservation(claim) {
    const deadline=this.db.prepare('SELECT observable,started_at FROM start_deadlines WHERE request_id=? AND claim_id=? AND worker=?')
      .get(claim.request_id,claim.claim_id,claim.worker);
    const sequence=this.db.prepare(`SELECT 1 FROM lifecycle_events WHERE request_id=? AND claim_id=? AND epoch=?
      AND worker=? AND source='live' AND type='work_started' LIMIT 1`).get(claim.request_id,claim.claim_id,claim.epoch,claim.worker);
    const qualified=!!(claim.last_successful_work_at||deadline?.started_at);
    const classification=qualified?'after_observed_work':deadline?.observable===1&&!sequence?'before_observed_work':'unknown';
    return {classification,source:claim.last_successful_work_at?'successful_scoped_work':deadline?.started_at?'qualified_start_deadline':
      deadline?.observable===1?'instrumented_workspace':'incomplete_telemetry',
      ...(!!sequence!==qualified?{sequence_disagreement:sequence?'start_event_without_qualified_observation':'qualified_observation_without_start_event'}:{})};
  }
  // A read-only owner diagnostic, not an allocator, lease, or stop receipt. The grant and returned cohorts have separate
  // time anchors; a return can belong to a grant outside this window. A positive result is never inferred from a start.
  // The unary plus on type and at keeps the planner on lifecycle_events_request for the per-claim earlier-grant check; the type and time
  // index would walk every earlier claim in history for each candidate.
  releaseFillEvidence(at=this.stamp()) {
    const start=iso(Date.parse(at)-24*3600000);
    const retainedLimit=5000;
    const grants=this.db.prepare(`WITH chosen AS MATERIALIZED (
        SELECT request_id, claim_id, epoch, worker, min(at) AS granted_at
        FROM lifecycle_events e WHERE type='claimed' AND source='live' AND claim_id IS NOT NULL AND epoch IS NOT NULL
          AND at>=? AND at<=? AND NOT EXISTS (SELECT 1 FROM lifecycle_events earlier
            WHERE earlier.request_id=e.request_id AND earlier.claim_id=e.claim_id AND earlier.epoch=e.epoch
              AND earlier.worker=e.worker AND +earlier.type='claimed' AND earlier.source='live' AND +earlier.at<?)
          GROUP BY request_id,claim_id,epoch,worker ORDER BY granted_at,request_id,epoch LIMIT ?
      ) SELECT g.*,
        COALESCE(s.qualified_work_at,c.last_successful_work_at) AS last_successful_work_at, s.started_at,
        r.work_observation_json,
        EXISTS(SELECT 1 FROM worker_runs w WHERE w.request_id=g.request_id AND w.claim_id=g.claim_id
          AND (w.kind IS NULL OR w.kind='check')) AS attested,
        EXISTS(SELECT 1 FROM reports x WHERE x.request_id=g.request_id AND x.claim_id=g.claim_id AND x.late=0) AS settled
      FROM chosen g
      LEFT JOIN claims c ON c.request_id=g.request_id AND c.claim_id=g.claim_id AND c.epoch=g.epoch AND c.worker=g.worker
      LEFT JOIN start_deadlines s ON s.request_id=g.request_id AND s.claim_id=g.claim_id AND s.worker=g.worker
      LEFT JOIN voluntary_release_receipts r ON r.request_id=g.request_id AND r.claim_id=g.claim_id AND r.epoch=g.epoch AND r.worker=g.worker`)
      .all(start,at,start,retainedLimit+1);
    const returns=this.db.prepare(`WITH chosen AS MATERIALIZED (
        SELECT request_id,claim_id,epoch,worker,min(at) AS returned_at
        FROM lifecycle_events WHERE type='detach' AND source='live' AND reason='worker_released' AND at>=? AND at<=?
          GROUP BY request_id,claim_id,epoch,worker ORDER BY returned_at,request_id,epoch LIMIT ?
      ) SELECT g.*,r.end_context_json,r.work_observation_json FROM chosen g
      LEFT JOIN voluntary_release_receipts r ON r.request_id=g.request_id AND r.claim_id=g.claim_id AND r.epoch=g.epoch AND r.worker=g.worker`)
      .all(start,at,retainedLimit+1);
    const slots=this.db.prepare(`SELECT count(*) n FROM settlement_envelopes WHERE kind='batch_slot' AND due_source='admission'
      AND admitted_at>=? AND admitted_at<=?`).get(start,at).n;
    return summarizeReleaseFill(grants.slice(0,retainedLimit),returns.slice(0,retainedLimit),{
      start,at,slots,complete:grants.length<=retainedLimit&&returns.length<=retainedLimit});
  }
  // Worker release is affirmative, authenticated and epoch-bound. A
  // progress message, safety refusal, or idle budget observation is not a release.
  // A late refusal can end the job (Amendment 13). True for a refusal, 'kept' when an earlier report won at expiry.
  // What the report says about passing the job on is written first, whether the run is live or not.
  lateSafetyRefusal(id,claimId,actor,why='safety',options={}) {
    return this.transaction(()=>{
      sameJobAttempts.noteReport(this,id,claimId,why,actor,options.words);
      return sameJobAttempts.lateSafetyRefusal(this,id,claimId,actor,why,options);
    });
  }
  // Whether this claim's own finish or release is still handled the ordinary way: it is live, or the call is a release and
  // the run is held, when that release is its stop proof. A run waiting for an answer has not ended either for an ending that
  // does not clearly say the worker cannot; a refusal for safety or a used-up allowance is taken as from a run that has.
  takesOrdinaryCall(claim,{release=false,why='safety'}={}) {
    if((why==='unclear'||why==='denied')&&this.parkedClaim(claim.request_id,claim.claim_id)) return true;
    const hold=this.stopUnprovedHold(claim.request_id,claim.claim_id);
    return hold?release&&!hold.reason?.startsWith(`${OWNER_ABANDON_HOLD}:`):!this.leaseExpired(claim);
  }
  // For a request that may move the job: resolves when the next worker's copy of the repository is made or has failed, so
  // that the server can answer other calls meanwhile.
  readyMove(id,claimId,worker) {
    const held=this.db.prepare("SELECT 1 FROM claims WHERE request_id=? AND claim_id=? AND worker=? AND state='active'").get(id,claimId,worker);
    return Promise.resolve(held?sameJobAttempts.copyForMove(this,id):undefined);
  }
  // Read before every finish, by the codes it reports and by the text older worker runtimes send. A reply means the run had
  // ended and the job is settled. A null reply leaves the call to finish.
  lateRefusedFinish(id,claimId,sent,actor) {
    if(this.isProtocolJob(id)) return null;
    const {outcome,summary,result,failureType}=sent;
    const why=sameJobAttempts.keepsJob({outcome,summary,failureType},!!reportedRefusalKind(summary,result));
    if(why&&why!=='used_up') {
      const late=this.lateSafetyRefusal(id,claimId,actor,why,{words:summary,sent});
      return late?sameJobAttempts.lateRefusalReply(id,claimId,why,late==='kept'):null;
    }
    const late=this.transaction(()=>{
      if(why) sameJobAttempts.noteReport(this,id,claimId,why,actor);
      if(!why&&outcome==='blocked') sameJobAttempts.noteLateEnding(this,id,claimId,actor,summary);
      return why&&sameJobAttempts.lateUsedUp(this,id,claimId,actor,{words:summary,failureType});
    });
    return late?sameJobAttempts.lateUsedUpReply(id,claimId,late.ends):null;
  }
  // Asking ended this worker's run, and the bridge took the job back before the worker's own release came: nothing is left to
  // release, and whatever a later claim holds stays.
  takenBackForQuestion(id,claimId,epoch,subject,worker,connectionId) {
    if(!this.db.prepare(`SELECT 1 FROM question_parks p JOIN job_questions q USING(request_id,question_id)
      WHERE p.request_id=? AND p.claim_id=? AND p.epoch=? AND q.worker=? AND q.subject=?`).get(id,claimId,epoch,worker,subject)) return false;
    const row=this.db.prepare('SELECT * FROM claims WHERE request_id=? AND claim_id=?').get(id,claimId);
    if(row?.state==='active'||this.stopUnprovedHold(id,claimId)) return false;
    if(row) this.assertMutationConnection(id,row,connectionId);
    else this.assertLiveConnection(id,worker,connectionId);
    return true;
  }
  // The answer to a release that says no for safety after its run had ended. Its place can still be taken then, until Dalan's own
  // next check or longer; the answer says so for this run's place only, and frees nothing.
  lateReleaseReply(id,claimId,epoch) {
    const claim=this.db.prepare('SELECT * FROM claims WHERE request_id=? AND claim_id=? AND epoch=?').get(id,claimId,epoch);
    return sameJobAttempts.lateReleaseReply(id,claimId,epoch,claim?this.cancelledPlaceUntil(claim):null);
  }
  // The run ended before its worker gave the job back, so nothing is released. While the job is open, what the worker said last
  // (what is done, what is missing) still helps whoever takes it next, so it is kept once, as the note of an earlier run.
  keepLateReleaseNote(id,claimId,epoch,text,{subject,worker,connectionId}) {
    if(!text?.trim()||this.isProtocolJob(id)) return;
    // The job may have moved on, so only the worker itself is checked: still enrolled, and on a live connection.
    try { this.assertWorkerEnrollment(worker);this.assertLiveConnection(id,worker,connectionId); } catch { return; }
    const run=this.db.prepare(`SELECT 1 FROM lifecycle_events WHERE request_id=? AND claim_id=? AND epoch=? AND type='claimed' AND actor=? AND COALESCE(worker,?)=?`)
      .get(id,claimId,epoch,'worker:'+subject,worker,worker);
    const current=this.db.prepare("SELECT * FROM claims WHERE request_id=? AND claim_id=? AND state='active'").get(id,claimId);
    if(!run||current&&!this.leaseExpired(current)) return;
    if(!this.db.prepare("SELECT 1 FROM assignments WHERE request_id=? AND status IN ('queued','claimed')").get(id)) return;
    const kept=Store.clipBytes(`From ${worker}'s earlier run, which had already ended: ${text}`,4096);
    if(this.db.prepare('SELECT 1 FROM progress WHERE request_id=? AND worker=? AND note=?').get(id,worker,kept)) return;
    this.db.prepare('INSERT INTO progress(request_id,note,created_at,worker) VALUES(?,?,?,?)').run(id,kept,this.stamp(),worker);
  }
  releaseWorkerClaim(id,claimId,epoch,note,{subject='local-principal',worker='dot',connectionId=null,endContext=undefined}={}) {
    const disposition=normalizeReleaseEndContext(endContext);
    if(!Number.isSafeInteger(epoch)||epoch<1) throw new Error('invalid claim epoch');
    if(note!==undefined&&typeof note!=='string') throw new Error('release note must be text');
    const continuity=note===undefined?undefined:Store.clipBytes(redactOutput(note),4096);
    const actor='worker:'+subject;
    const connectionKey=createHash('sha256').update(JSON.stringify([id,claimId,epoch,connectionId])).digest('hex');
    if(disposition?.detail!=='refused') sameJobAttempts.copyForMove(this,id);
    if(disposition?.detail==='refused'&&this.lateSafetyRefusal(id,claimId,{subject,worker},'safety',{release:true,words:note}))
      return {...this.lateReleaseReply(id,claimId,epoch),end_context:disposition};
    const release=()=>this.transaction(()=>{
      const prior=this.db.prepare(`SELECT subject,worker,connection_key,release_kind,end_context_json,finished_receipt_id FROM voluntary_release_receipts
        WHERE request_id=? AND claim_id=? AND epoch=?`).get(id,claimId,epoch);
      if(prior) {
        if(prior.subject!==subject||prior.worker!==worker||prior.connection_key!==connectionKey)
          throw new Error('invalid release receipt authority');
        this.assertLiveConnection(id,worker,connectionId);
        matchReleaseEndContext(prior.end_context_json,disposition);
        return {request_id:id,claim_id:claimId,epoch,released:true,duplicate:true,...(prior.finished_receipt_id?{status:'finished',receipt_id:prior.finished_receipt_id}:{}),...(prior.release_kind?{handback:prior.release_kind}:{}),...(disposition?{end_context:disposition}:{})};
      }
      // A pre-upgrade release can only replay while its own abandoned claim
      // still proves the original connection. Do not infer it from a successor.
      const legacy=this.db.prepare(`SELECT c.* FROM claims c JOIN lifecycle_events e
        ON e.request_id=c.request_id AND e.claim_id=c.claim_id AND e.epoch=c.epoch
        WHERE c.request_id=? AND c.claim_id=? AND c.epoch=? AND c.state='abandoned'
          AND c.subject=? AND c.worker=? AND e.type='detach' AND e.reason='worker_released' AND e.actor=?`)
        .get(id,claimId,epoch,subject,worker,actor);
      if(legacy) {
        this.assertMutationConnection(id,legacy,connectionId);
        matchReleaseEndContext(null,disposition);
        return {request_id:id,claim_id:claimId,epoch,released:true,duplicate:true};
      }
      // After a cancel the job has ended. The release is still the word of the worker that its run is over, so it frees the place,
      // except where only stop proof does: the owner took the run back, or the job ended execution_unknown.
      const cancelled=this.db.prepare(`SELECT c.* FROM assignments a JOIN claims c USING(request_id)
        WHERE a.request_id=? AND a.status='cancelled' AND c.claim_id=? AND c.epoch=? AND c.subject=? AND c.worker=?`).get(id,claimId,epoch,subject,worker);
      if(cancelled&&this.mayAct(worker,id)) {
        this.assertMutationConnection(id,cancelled,connectionId);
        if(!this.ownerAbandonReason(id,claimId)&&!this.endedExecutionUnknown(id)&&
          this.resolveStopUnprovedInTransaction(id,claimId,'worker_released',`${actor}: gave back a cancelled job`)) this.laneFreed();
        return {cancelledPlace:this.cancelledPlaceUntil(cancelled)};
      }
      // The question ended the job (declined, ran out, or its deadline with the answer unread) before the asking
      // run's release arrived. That release is still the holder's word that it stopped, so it frees the place,
      // except where only stop proof does, as after a cancel. Only the run that holds the place can do this.
      const parkEnded=this.db.prepare(`SELECT c.* FROM assignments a JOIN claims c USING(request_id)
        JOIN question_parks p ON p.request_id=c.request_id AND p.claim_id=c.claim_id AND p.epoch=c.epoch
        WHERE a.request_id=? AND a.status='finished' AND p.state IN ('declined','expired','no_successor')
        AND c.claim_id=? AND c.epoch=? AND c.subject=? AND c.worker=?`).get(id,claimId,epoch,subject,worker);
      if(parkEnded&&this.mayAct(worker,id)) {
        this.assertMutationConnection(id,parkEnded,connectionId);
        const onlyStopProof=!!this.ownerAbandonReason(id,claimId)||this.endedExecutionUnknown(id);
        if(!onlyStopProof&&
          this.resolveStopUnprovedInTransaction(id,claimId,'worker_released',`${actor}: gave back a job ended by its question`)) this.laneFreed();
        return {endedPlace:this.stopUnprovedHold(id,claimId)?onlyStopProof?STOP_UNPROVED_PLACE:this.cancelledPlaceUntil(parkEnded):null};
      }
      // The reason of such a release is not kept, so the answer does not repeat it.
      if(this.takenBackForQuestion(id,claimId,epoch,subject,worker,connectionId))
        return {request_id:id,claim_id:claimId,epoch,released:true,duplicate:true};
      const claim=this.assertClaim(id,claimId,subject,worker,{release:true});
      if(claim.epoch!==epoch) throw new Error('claim epoch is not current');
      this.assertMutationConnection(id,claim,connectionId);
      if(this.db.prepare(`SELECT 1 FROM check_jobs WHERE request_id=? AND
        (status='running' OR stop_verified IS NOT 1) LIMIT 1`).get(id))
        throw new Error('release requires the confined check to be stopped first');
      if(continuity?.trim()) this.db.prepare('INSERT INTO progress(request_id,note,created_at,worker) VALUES(?,?,?,?)')
        .run(id,asWorkerNote(continuity),this.stamp(),worker);
      const work=this.handbackProgress(claim);
      const checkpoint=this.handbackCheckpoint(claim);
      const handback=work||checkpoint?'handback_with_progress':'handback_without_progress';
      // The words of the release say what is saved and what comes next, so they go before the last progress note.
      const nextNote=work||checkpoint?(this.isProtocolJob(id)?null:handoverNote(note))??work?.note??null:null;
      const generationKey=this.handbackGenerationKey(claimGeneration(claim));
      const holdUntil=handback==='handback_with_progress'&&generationKey!==null&&!w1Live()&&!this.pullQueue.row(id)?
        iso(this.nowMs()+(this.limits.workerHandbackHoldMs?.[worker]??600_000)):null;
      const workObservation=disposition===null?null:this.releaseWorkObservation(claim);
      const released=this.abandonInTransaction(id,{actor,reason:'worker_released',releaseRefused:disposition?.detail==='refused',
        requeued:(old,state)=>sameJobAttempts.afterRelease(this,old,{disposition,said:continuity,...state})});
      const ended=released.status==='finished'?released.receipt_id??null:null;
      this.db.prepare(`INSERT INTO voluntary_release_receipts
        (request_id,claim_id,epoch,subject,worker,connection_key,release_kind,released_at,generation_key,hold_until,checkpoint_note,end_context_json,work_observation_json,finished_receipt_id)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(id,claimId,epoch,subject,worker,connectionKey,handback,this.stamp(),generationKey,released.handed_over?null:holdUntil,nextNote,
          disposition===null?null:JSON.stringify(disposition),workObservation===null?null:JSON.stringify(workObservation),ended);
      if(/^\s*(?:BLOCKED:|QUESTION:)/im.test(continuity??''))
        this.enqueueProgressBlocker(id,claimId,claim,continuity,null);
      // An authenticated voluntary release ends the grant now. Keep the
      // ordinary successor check intact, including its host-effect fence.
      this.db.prepare(`UPDATE claims SET lease_deadline_at=?,lease_boot_id=?,lease_deadline_monotonic_ms=?
        WHERE request_id=? AND claim_id=? AND epoch=? AND state='abandoned'`)
        .run(this.stamp(),this.leaseBootId??null,this.leaseBootId?Math.floor(this.monotonicNow()):null,id,claimId,epoch);
      return {request_id:id,claim_id:claimId,epoch,released:true,duplicate:false,handback,...(ended?{status:'finished',receipt_id:ended}:{}),...(disposition?{end_context:disposition}:{})};
    });
    let done;
    try { done=release(); }
    catch(error) { this.keepLateReleaseNote(id,claimId,epoch,continuity,{subject,worker,connectionId}); throw error; }
    // Said only now, because an error inside the transaction would take the freed place back.
    if('cancelledPlace' in done) throw new Error(`This job was cancelled. Nothing more to do; its place is ${done.cancelledPlace?`taken ${done.cancelledPlace}`:'free'}.`);
    if('endedPlace' in done) throw new Error(`This job has ended. Nothing more to do; its place is ${done.endedPlace?`taken ${done.endedPlace}`:'free'}.`);
    return done;
  }
  // Result hints for list_pending and claim. Free lanes are bounded by both the lane capacity and the claim cap, so the
  // count never invites a claim that capacity_full would refuse.
  // generation: the verified credential generation of the claimant this view answers; undefined is the
  // unscoped global count, which includes jobs held for another generation (gross, not claimable by one caller).
  laneState(subject,worker='dot',laneCapacity=this.limits.laneCapacity??6,claimCapacity=this.capacity,generation=undefined) {
    const max=this.workerMaxClaims(worker);
    const ready=this.listPending(worker,{withMessages:false,generation,workerPoll:true}).filter(x=>x.kind==='assignment'&&!x.resume&&!x.blocked);
    const free_lanes=this.freeLanes(subject,worker,laneCapacity,claimCapacity);
    const reserved_request_id=this.readyReservedLane(subject,worker,ready,laneCapacity,claimCapacity);
    return {...(max===null?{}:{worker_max_claims:max}),free_lanes,queued:ready.length,...(reserved_request_id?{reserved_request_id}:{})};
  }
  readyReservedLane(subject,worker,ready,laneCapacity,claimCapacity) {
    const reserved=this.admissionReservation(worker);
    if(reserved&&reserved.request_id===ready[0]?.request_id&&
        this.freeLanes(subject,worker,laneCapacity,claimCapacity,reserved.request_id)>0) return reserved.request_id;
    return null;
  }
  batchClaimRoom(subject,worker,laneCapacity,claimCapacity,generation=undefined) {
    const ready=this.ordinaryBatchReady(worker,50,generation);
    const free_lanes=this.freeLanes(subject,worker,laneCapacity,claimCapacity);
    const reservedId=this.readyReservedLane(subject,worker,ready,laneCapacity,claimCapacity);
    const laneCredit=free_lanes+Number(!!reservedId);
    const {available,gap_wait_ms}=this.claimRoomWithinGap(subject,worker,laneCredit);
    const unstarted=this.ordinaryUnstartedClaimRoom(subject,worker);
    return {ready,ready_queued:ready.length,free_lanes,reservedId,gap_wait_ms,
      available:Math.min(available,unstarted??Infinity),unstarted_claim_limited:available>0&&unstarted===0};
  }
  claimRoomWithinGap(subject,worker,laneCredit) {
    const gap_wait_ms=this.claimGapRemainingMs(null,subject,worker);
    const available=gap_wait_ms>0?0:this.workerClaimGapMs(worker)>0?Math.min(laneCredit,1):laneCredit;
    return {available,gap_wait_ms};
  }
  // A claimed assignment left its lane: the next reannounceQueued tick may wake the worker at once instead of waiting out rewakeMs.
  laneFreed() {
    this.dispatchWake=true;
    // A caller can free a lane before its final assignment write. Observe
    // the committed state, never a transient or rolled-back capacity change.
    const refresh=()=>this.inTransaction(()=>{
      if(this.paused())return;
      const at=this.stamp();
      for(const {worker} of this.db.prepare("SELECT DISTINCT worker FROM pickup_deadlines WHERE closed_at IS NULL AND paused_since IS NOT NULL").all()) {
        const capacity=this.deadlineCapacity(worker);
        if(capacity.state==='known'&&capacity.free_lanes>0)this.updatePickupClock(worker,at);
      }
    });
    // Observation failure must not undo a lane release. The sweep remains
    // the conservative fallback (a later clock resume, not a fabricated one).
    if(this.db.isTransaction&&Array.isArray(this.afterCommitQueue))this.afterCommit(refresh);
    else if(!this.db.isTransaction)try{refresh();}catch(error){this.afterCommitFailed?.(error);}
  }
  // Up to `free` live queued assignments in list_pending order (oldest, normal work first), never `exceptId`, with the one-line prompt to claim them.
  // The claim count the bridge suggests to a worker (limits.json worker_claim_hint), or null. A suggestion only: free_lanes and every claim check stay as they are.
  claimHint(worker) { const hints=this.limits.workerClaimHint??{}; return Object.hasOwn(hints,worker)?hints[worker]:null; }
  // Claims the worker touched within the last 3 minutes. An older one is likely a dead run's and is listed to resume, so it does not count against the hint.
  recentClaimCount(worker) {
    const since=this.nowMs()-180000;
    return this.db.prepare("SELECT c.* FROM assignments a CROSS JOIN claims c USING(request_id) WHERE a.status='claimed' AND c.state='active' AND c.worker=?").all(worker)
      .filter(c=>Date.parse(c.last_claim_activity_at??c.claimed_at)>=since).length;
  }
  // `applyHint:false` is for the bridge's own picks (a finish handoff), which must see every eligible row: the hint only shapes what a worker is told.
  nextQueued(free,exceptId=null,worker='dot',{applyHint=true,handoffExclusions=null,reservedId=null,generation=undefined}={}) {
    const hint=applyHint?this.claimHint(worker):null,lanesFree=free;
    if(!reservedId&&free<=0) return {};
    const all=this.listPending(worker,{handoffExclusions,generation,withMessages:false,workerPoll:true}).filter(x=>x.kind==='assignment'&&!x.blocked&&x.request_id!==exceptId);
    const reserved=reservedId!==null&&all[0]?.request_id===reservedId;
    free+=Number(reserved);
    if(hint!==null) free=Math.min(free,Math.max(Number(reserved),hint-this.recentClaimCount(worker)));
    if(free<=0||!all.length) return {};
    // An interrupted job of this worker says so, with the note that list_pending gives it: it is not new work.
    const next=all.slice(0,free).map(x=>Object.fromEntries(['request_id','title',...TRIAGE_KEYS,...(x.resume?['resume','previous_epoch','idle_seconds','note']:[])].filter(k=>x[k]!==undefined).map(k=>[k,x[k]])));
    const interrupted=all.filter(x=>x.resume).length, waiting=[all.length>interrupted?`${all.length-interrupted} queued`:'',interrupted?`${interrupted} interrupted`:''].filter(Boolean).join(', ');
    const lanes=reserved?`1 reserved lane and ${lanesFree} free`:
      free<lanesFree?`${lanesFree} ${lanesFree===1?'lane':'lanes'} free, ${next.length} suggested`:`${free} ${free===1?'lane':'lanes'} free`;
    return {next_queued:next,next_action:`${waiting} and ${lanes}: claim ${next.map(x=>x.resume?`${x.request_id} (your interrupted job: read its progress and notes with get first)`:x.request_id).join(', ')} now (oldest first)`};
  }
  // Advisory preparation and authoritative admission use the same worker/filler limits.
  workerClaimSlotRefusal(worker,id) {
    const max=this.workerMaxClaims(worker);
    if(max!==null) {
      const reserved=this.admissionReservation(worker);
      const held=reserved&&reserved.request_id!==id?1:0;
      const occupied=this.workerOccupiedClaims(worker,id);
      if(occupied+held>=max) return Object.defineProperty({error:'capacity_full',worker,
        message:(occupied>=max?`Worker ${worker} has no free claim slots; live claims and unverified local host stops count.`:`Worker ${worker} has a lane reserved for another request.`)+this.cancelledPlaces(worker),
        fix:`wait for a running job to finish, or raise worker_max_claims for ${worker} in limits.json`},'ownerLimit',{value:'worker_max_claims'});
    }
    if((this.limits?.workerCallerReserve?.[worker]??0)>0&&this.activeCallerReserve(worker)>0&&
      this.db.prepare("SELECT reserve_hold FROM assignments WHERE request_id=? AND status='queued'").get(id)?.reserve_hold!==1&&this.fillerRoom(worker,id)<=0)
      return Object.defineProperty({error:'capacity_full',message:'No background lane is available because of the caller reserve.',worker},'ownerLimit',{value:'worker_caller_reserve'});
    return null;
  }
  // Every inactive-to-live transition must enforce the same worker cap.
  // An exact retry of an already live grant never reaches this gate.
  assertWorkerClaimSlot(worker,id) {
    if(!this.db.isTransaction)protocolError('transaction_required');
    const refusal=this.workerClaimSlotRefusal(worker,id);
    if(refusal)throw Object.assign(new Error(JSON.stringify(refusal)),{code:'capacity_full',observedOwnerLimit:refusal.ownerLimit});
  }
  callerCapacity(worker,limits=this.limits,capacity=this.capacity) {
    return Math.min(limits.laneCapacity??6,capacity,this.workerMaxClaims(worker,limits)??Infinity);
  }
  callerReserve(worker,limits=this.limits,capacity=this.capacity) {
    const reserve=limits.workerCallerReserve??{};
    const requested=Object.hasOwn(reserve,worker)?reserve[worker]:0;
    return Math.min(requested,Math.max(0,this.callerCapacity(worker,limits,capacity)-1));
  }
  // The reserve is work-conserving: a lane is held back only for a caller that is waiting now. With no waiting caller queued every
  // lane is open to normal jobs; with n waiting callers queued, up to n lanes (never more than the reserve) are held for them. A
  // running job is never stopped for this: the held lane is the next one that frees.
  activeCallerReserve(worker) {
    const reserve=this.callerReserve(worker);
    if(!(reserve>0)) return 0;
    const rows=this.db.prepare(`SELECT a.request_id,a.payload,a.execution,a.target_worker
      FROM assignments a WHERE a.status='queued' AND a.target_worker=? AND a.reserve_hold=1 AND ${live(this.nowMs(),'a')}
        AND ${claimable('a')}
        AND NOT EXISTS(SELECT 1 FROM facade_withdrawals f WHERE f.request_id=a.request_id)
        AND NOT EXISTS(SELECT 1 FROM local_attachment_bindings b WHERE b.work=a.request_id)`).all(worker);
    const blocked=this.destinationBlockRecheck();
    let waiting=0;
    for(const row of rows) {
      if(blocked(row.request_id,row)||this.diskBuildHold(worker,JSON.parse(row.payload))||!this.repositoryReady(JSON.parse(row.payload),worker)) continue;
      if(++waiting===reserve) return reserve;
    }
    return waiting;
  }
  fillerRoom(worker,exceptId=null) {
    // For capped workers a confirmed live lease and an unresolved host check on the same grant occupy one slot.
    const occupied=this.workerMaxClaims(worker)===null?this.liveWorkerClaims(worker,exceptId):this.workerOccupiedClaims(worker,exceptId);
    const reserved=this.admissionReservation(worker);
    // The reserved request is already a waiting caller. Do not set aside its lane twice.
    const held=Math.max(this.activeCallerReserve(worker),reserved&&reserved.request_id!==exceptId?1:0);
    return this.callerCapacity(worker)-held-occupied;
  }
  // The claim cap for a worker: only the owner's configured value. Nothing learned from expiries or finishes replaces it (v3:41).
  workerMaxClaims(worker,limits=this.limits) {
    const caps=limits.workerMaxClaims??{};
    return Object.hasOwn(caps,worker)?caps[worker]:null;
  }
  // A worker's live job limit, as freeLanes and the claim caps apply it: the owner's worker_max_claims for this worker,
  // otherwise the lane and outer claim caps. The default W1 pool cap K of the worker is this value.
  // W1 v3-silent: with per-principal lanes (the legacy profile) the lane caps bound each principal, not the worker, so
  // only worker_max_claims bounds the worker and K falls back to W1_DEFAULT_POOL_CAP_K.
  // The limit a claim is actually refused at: the worker's own cap, else the claim capacity (max_claimed_outer_assignments).
  // worker_lane_capacity only bounds claims while an admission reservation is open (laneClaimRefusal), so it is not used
  // here: a K from it would cut a worker that runs more jobs than its lane advice today.
  workerClaimLimit(worker,limits=this.limits,capacity=this.capacity) {
    const lanes=this.workers.laneScope==='subject'?null:capacity;
    const limit=this.workerMaxClaims(worker,limits)??lanes;
    return Number.isSafeInteger(limit)&&limit>=0?limit:W1_DEFAULT_POOL_CAP_K;
  }
  liveWorkerClaimRows(worker,exceptId=null) {
    return this.db.prepare("SELECT c.* FROM assignments a CROSS JOIN claims c ON c.request_id=a.request_id WHERE a.status='claimed' AND c.state='active' AND c.worker=? AND c.request_id IS NOT ?").all(worker,exceptId)
      // M-398: every open stop_unproved hold stays charged, even once the fence would release the epoch.
      .filter(claim=>!this.leaseExpired(claim)||!this.expiredEpochReleasable(claim)||!!this.stopUnprovedHold(claim.request_id,claim.claim_id));
  }
  // W1-03: the worker-wide owner record is a ceiling only. This release has
  // no authoritative join from the authenticated connection to its exact
  // enrolled worker route and serving installation qualification. Never use
  // liveness, a transport session or another route's evidence as that join.
  routeReservation(worker,subject,connectionId) {
    if(!w1Live())return {width:Infinity,source:'disabled'};
    if(this.w1QualifiedReservationWidth!==null) return {width:w1ReservationWidth(worker,this.w1QualifiedReservationWidth),source:'fixture'};
    const {width,generation,source}=routeWidth(this,worker);
    if(!connectionId)return {width:1,generation,source:width>1?'unqualified_connection':'default'};
    const transport=currentTransportSession();
    if(transport&&!this.db.prepare(`SELECT 1 FROM transport_sessions WHERE session_id=? AND worker=? AND subject=?
      AND connection_id=? AND ended_at IS NULL`).get(transport,worker,subject,connectionId)) return {width:1,generation,source:'unqualified_session'};
    try { this.assertLiveConnection(null,worker,connectionId); }
    catch { return {width:1,generation,source:'unqualified_connection'}; }
    const binding=createHash('sha256').update(JSON.stringify([worker,subject,connectionId,transport,grantedCredentialGeneration(connectionId)])).digest('hex');
    return {width:1,generation,source:width>1?'unqualified_installation':source,binding,transport_observed:transport!==null};
  }
  routeReservationView(ticket) {
    return {width:ticket.width,source:ticket.source,...(ticket.generation===undefined?{}:{generation:ticket.generation}),...(ticket.binding?{binding:'live_connection',transport_session:ticket.transport_observed?'observed':'unknown'}:{})};
  }
  reservationWidth(worker,subject,connectionId) {
    return this.routeReservation(worker,subject,connectionId).width;
  }
  routeReservationAllows(ticket,slot,worker,subject,connectionId) {
    if(!w1Live())return true;
    if(slot===0)return !ticket?.binding||ticket.binding===this.routeReservation(worker,subject,connectionId).binding;
    if(!ticket||!Number.isInteger(slot)||slot<0||slot>=ticket.width)return false;
    const current=this.routeReservation(worker,subject,connectionId);
    return slot<current.width&&ticket.source===current.source&&ticket.generation===current.generation&&ticket.binding===current.binding;
  }
  assertRouteReservation(ticket,slot,worker,subject,connectionId) {
    if(!this.routeReservationAllows(ticket,slot,worker,subject,connectionId))
      throw Object.assign(new Error('route_width_changed: no extra seat was reserved for this live session at the current width generation; poll again'),{code:'route_width_changed'});
  }
  routeWidths() { return routeWidthsView(this); }
  setRouteWidth(worker,width,options) { return this.withPoolWitness(()=>setRouteWidth(this,worker,width,options)); }
  routePendingStarts() { return routePendingStartsView(this); }
  // The pending-start record lives on w1_route_widths, whose writes the owner-configuration witness guards (W1-36).
  setRoutePendingStart(worker,ms,options) { return this.withPoolWitness(()=>setRoutePendingStart(this,worker,ms,options)); }
  liveWorkerClaims(worker,exceptId=null) { return this.liveWorkerClaimRows(worker,exceptId).length; }
  // W1 pool cap (src/w1-pool.mjs). Every grant of a new charge calls assertPoolCapacity in its admission transaction.
  assertPoolCapacity(id,worker,subject,capacity) { if(!w1Live()){ assertTenantGate(this,id,worker); return; } assertPoolCapacity(this,id,worker,subject,capacity); } // M-410: tenant gate regardless of switch; K stays switch-gated
  // This witnesses only the Store's local configuration. It is NOT proof of
  // independently reloaded requester allowance, route or repository policy.
  observeW1LocalConfig() {
    return this.w1ConfigWitness.observe('startup','bridge',this.ownerIssuer,{
      scope:'store_local_only',capacity:this.capacity,laneScope:this.workers.laneScope,limits:this.limits,
      workers:[...this.workers.workers].sort(([a],[b])=>a.localeCompare(b)).map(([worker,item])=>
        [worker,this.workerClaimLimit(worker),item.unmediatedEffects,[...(item.capabilities??[])].sort()]),
    });
  }
  // The server calls this after startup registrations. Legacy/offline Stores
  // with no issuer can retain ordinary operations but cannot attest or disclose
  // effect-capable tool/worker-push authority.
  bindW1StartupConfig() {
    if(!this.ownerIssuer)return null;
    const snapshot=this.inTransaction(()=>this.observeW1LocalConfig());
    this.w1StartupPoolLimits=new Map([...this.workers.workers.keys()].map(worker=>[worker,this.workerClaimLimit(worker)]));
    return this.w1StartupConfig=snapshot;
  }
  withPoolWitness(write) { this.poolWitnessDepth=(this.poolWitnessDepth??0)+1; try { return write(); } finally { this.poolWitnessDepth--; } }
  pools() { return poolsView(this); }
  setPoolCap(pool,capK,expectedGeneration,actor) { return setPoolCap(this,pool,capK,expectedGeneration,actor); }
  enrollTenant(pool,tenant,capC,expectedGeneration,actor) { return enrollTenant(this,pool,tenant,capC,expectedGeneration,actor); }
  // Lanes still charged after their job left 'claimed', because a stop is unproved: a host check with no verified stop, and a
  // held epoch whose job was cancelled (an owner cancel, or the W4 deadline ending it as execution_unknown, heldJobDeadline).
  // A cancel is a stop request, never stop proof (v3 Amendment 6 item 3). Each keeps its lane until stop proof or retirement.
  chargesWithoutStopProof(worker) {
    // The same sparse persisted stop evidence applies to both existing caps.
    // CROSS JOIN keeps SQLite's join order (it is still an inner join): start from the few open holds, not from every cancelled job,
    // and read the claims of a job from its own key, not through the worker index (the open claims of one worker).
    return this.db.prepare(`SELECT DISTINCT c.request_id,c.lane_scope,c.lane_key FROM check_jobs j CROSS JOIN claims c
      ON c.request_id=j.request_id AND c.claim_id=j.claim_id
      WHERE (j.status='running' OR j.stop_verified IS NOT 1) AND c.worker=?
      UNION SELECT c.request_id,c.lane_scope,c.lane_key FROM stop_unproved_holds h CROSS JOIN claims c
      ON c.request_id=h.request_id AND c.claim_id=h.claim_id CROSS JOIN assignments a ON a.request_id=h.request_id
      WHERE h.resolved_at IS NULL AND a.status='cancelled' AND c.worker=?`).all(worker,worker);
  }
  // A cancelled job never runs again, so its held charge protects only the worker's capacity. It ends with the claim's lease
  // when nothing speaks against releasing it (a run that asked a question is held without such a reason), or when the one thing
  // is, or was when it was held, that nothing said whether the worker can act outside Dalan; every other fence refusal
  // keeps it. Releases before 0.9.115 held a workers.json entry without
  // unmediated_effects for that reason, so the reason stored on the hold is read too. The record says the run may have acted,
  // unless the worker is set to false. A job ended execution_unknown keeps its charge (v3 W1.2).
  sweepCancelledHolds(limit) {
    // Open holds are few, and ones that never qualify must not hide the rest, so the limit counts releases.
    const held=this.db.prepare(`SELECT c.*,h.fence_refused FROM stop_unproved_holds h CROSS JOIN claims c ON c.request_id=h.request_id AND c.claim_id=h.claim_id
      CROSS JOIN assignments a ON a.request_id=h.request_id WHERE h.resolved_at IS NULL AND a.status='cancelled'
      AND a.cancelled_reason IS NOT 'execution_unknown'`).all();
    let left=limit;
    for(const c of held) {
      if(left<=0) break;
      if(this.heldAfterStart(c)||!this.leaseExpired(c)) continue;
      if(!this.heldLaneFreesAlone(c)) continue;
      this.transaction(()=>{
        if(!this.stopUnprovedHold(c.request_id,c.claim_id)) return;
        this.db.prepare('UPDATE stop_unproved_holds SET residual=? WHERE request_id=? AND claim_id=? AND resolved_at IS NULL')
          .run(this.workerUnmediatedEffects(c.worker)===false?null:'worker_unmediated_effects_possible',c.request_id,c.claim_id);
        this.resolveStopUnprovedInTransaction(c.request_id,c.claim_id,'epoch_fenced_no_outside_effect',"bridge: the cancelled job's lease is over");
        this.laneFreed();
      });
      left--;
    }
  }
  // A job the W4 deadline ended while its epoch was held (heldJobDeadline). Its claim row stays active and fenced.
  static EXECUTION_UNKNOWN_JOB="a.status='cancelled' AND a.cancelled_reason='execution_unknown'";
  endedExecutionUnknown(id) { return !!this.db.prepare(`SELECT 1 FROM assignments a WHERE a.request_id=? AND ${Store.EXECUTION_UNKNOWN_JOB}`).get(id); }
  // v3 W1.2 exposed-fenced (W1-23): at the W4 deadline a job whose current epoch is held without stop proof settles as terminal
  // execution_unknown. The hold stays open, so the lane stays charged (chargesWithoutStopProof) and the epoch stays fenced: its
  // only remaining calls are a late finish, kept as late evidence, and readback. A later stop_proved frees the lane; the job is
  // never reissued. Returns null for any other job, which keeps the settlement default.
  heldJobDeadline(envelope) {
    const id=envelope.request_id;
    const held=this.db.prepare(`SELECT h.* FROM stop_unproved_holds h JOIN claims c ON c.request_id=h.request_id AND c.claim_id=h.claim_id
      AND c.epoch=h.epoch AND c.state='active' JOIN assignments a ON a.request_id=h.request_id
      WHERE h.request_id=? AND h.resolved_at IS NULL AND a.status='claimed'`).get(id);
    if(!held) return null;
    const deadline=new Date(envelope.due_ms).toISOString();
    return {outcome:'execution_unknown',end:()=>{
      this.db.prepare("INSERT INTO progress(request_id,note,created_at,worker,source) VALUES(?,?,?,?,'dalan')").run(id,
        `[bridge] execution_unknown: the W4 deadline ${deadline} passed while epoch ${held.epoch} was held with no proof that its run stopped. `+
        'The job has ended and will not run again. Its lane stays charged until stop proof is recorded; output it sends later is kept as late evidence.',
        this.stamp(),held.worker);
      this.cancelInTransaction(id,'execution_unknown','system');
      // v3 W1.2: the terminal settlement journals the W1 debt review, in this same transaction.
      journalTerminalSettlementInTransaction(this,this.stopUnprovedHold(id,held.claim_id));
    }};
  }
  workerOccupiedClaims(worker,exceptId=null,stops=this.chargesWithoutStopProof(worker)) {
    const charged=new Set(this.liveWorkerClaimRows(worker,exceptId).map(row=>row.request_id));
    // Even when this grant is the candidate, expiry or cancellation is not local stop proof.
    for(const {request_id} of stops)charged.add(request_id);
    return charged.size;
  }
  // What a worker still has to do after the finish of a cancelled job: a release, when only its place is left (releaseWorkerClaim).
  afterCancelledFinish(id,claimId) {
    const claim=this.db.prepare('SELECT * FROM claims WHERE request_id=? AND claim_id=?').get(id,claimId);
    const place=claim&&this.stopUnprovedHold(id,claimId)?this.cancelledPlaceUntil(claim):null;
    const freedByRelease=place&&place!==HOST_CHECK_PLACE&&!this.ownerAbandonReason(id,claimId)&&!this.endedExecutionUnknown(id);
    return freedByRelease?`${id} still takes one of your places, so call release for it once your run is over`:`nothing more is needed for ${id}`;
  }
  // How long a cancelled job's run still takes a place, or null when it takes none. Nobody has confirmed that it stopped.
  cancelledPlaceUntil(claim) {
    if(this.db.prepare("SELECT 1 FROM check_jobs WHERE request_id=? AND claim_id=? AND (status='running' OR stop_verified IS NOT 1) LIMIT 1").get(claim.request_id,claim.claim_id))
      return HOST_CHECK_PLACE;
    const hold=this.stopUnprovedHold(claim.request_id,claim.claim_id);
    if(!hold) return null;
    if(!this.heldLaneFreesAlone(hold)) return STOP_UNPROVED_PLACE;
    return this.leaseExpired(claim)?'until Dalan next checks its expired lease':`until ${this.leaseExpiresAt(claim)}`;
  }
  // The runs of cancelled jobs among the places in use, one row per job. subject: one lane's only.
  cancelledRuns(worker,subject=null,stops=this.chargesWithoutStopProof(worker)) {
    return [...new Set(stops.filter(row=>subject===null||row.lane_scope==='worker'||row.lane_key===subject).map(row=>row.request_id))]
      .map(id=>this.db.prepare("SELECT c.* FROM assignments a JOIN claims c USING(request_id) WHERE a.request_id=? AND a.status='cancelled'").get(id)).filter(Boolean);
  }
  // For a refusal that would otherwise blame running jobs.
  cancelledPlaces(worker,subject=null) {
    return this.cancelledRuns(worker,subject)
      .map(claim=>` Job ${claim.request_id} was cancelled, nobody has confirmed that its run stopped, and it keeps a place ${this.cancelledPlaceUntil(claim)}.`).join('');
  }
  // The per-lane claim limit a new claim would exceed, or null when the lane has room.
  laneClaimRefusal(subject,worker,id,capacity,active=this.activeClaims(subject,worker,id)) {
    const reserved=this.admissionReservation(worker);
    const claimLimit=reserved?Math.min(capacity,this.limits.laneCapacity??6):capacity;
    return this.ordinaryLaneOccupancy(subject,worker,id,active)+(reserved&&reserved.request_id!==id?1:0)>=claimLimit?claimLimit:null;
  }
  assertReservationLane(subject,worker,id) {
    const reserved=this.admissionReservation(worker);
    if(!reserved||reserved.request_id===id) return;
    const limit=Math.min(this.limits.laneCapacity??6,this.capacity);
    if(this.ordinaryLaneOccupancy(subject,worker,id)+1>=limit) throw Object.assign(capacityFull(worker,`Worker ${worker} has a lane reserved for another request.${this.cancelledPlaces(worker,subject)}`,
      laneFix(limit,this.limits.laneCapacity??6,this.capacity)),{observedOwnerLimit:limit<this.capacity?'worker_lane_capacity':'max_claimed_outer_assignments'});
  }
  freeLanes(subject,worker='dot',laneCapacity=this.limits.laneCapacity??6,claimCapacity=this.capacity,requestId=null,stops=null) {
    stops??=this.chargesWithoutStopProof(worker);
    const legacy=Math.min(laneCapacity,claimCapacity)-this.ordinaryLaneOccupancy(subject,worker,null,undefined,stops);
    const max=this.workerMaxClaims(worker);
    const reserved=this.admissionReservation(worker);
    const held=reserved&&reserved.request_id!==requestId?1:0;
    // Advice never invites a claim the pool cap K would refuse.
    return Math.max(0,Math.min(w1Live()?poolRoom(this,worker,stops):tenantGateRoom(this),(max===null?legacy:Math.min(legacy,max-this.workerOccupiedClaims(worker,null,stops))))-held);
  }
  quiesceCounts() {
    const live=this.db.prepare("SELECT c.* FROM assignments a CROSS JOIN claims c USING(request_id) WHERE a.status='claimed' AND c.state='active'").all();
    const hostChecks=this.db.prepare("SELECT count(*) AS n FROM check_jobs WHERE status='running' OR stop_verified IS NOT 1").get().n;
    return {host_checks_unverified:hostChecks,live_leases:live.filter(claim=>!this.leaseExpired(claim)).length};
  }
  // Active claims for the operator, with the lease state that decides whether another claimant may take one over.
  claims() {
    return this.db.prepare("SELECT c.*,a.priority FROM assignments a CROSS JOIN claims c USING(request_id) WHERE a.status='claimed' AND c.state='active' ORDER BY +c.claimed_at,c.rowid").all().map(c=>({
      request_id:c.request_id,claimant:c.claimant,subject:c.subject,claim_id:c.claim_id,epoch:c.epoch,claimed_at:c.claimed_at,last_activity_at:c.last_claim_activity_at??c.claimed_at,
      lease_expires_at:this.leaseExpiresAt(c),expired:this.leaseExpired(c),priority:c.priority,uncertain_deliveries:this.uncertainDeliveries(c.request_id),...this.stopUnprovedView(c)}));
  }
  // The same work, owner and admitted generation must still be current at
  // the capture boundary. No owner token or private payload leaves the Store.
  finishAttachmentAuthority(id,claimId) {
    return this.db.prepare(`SELECT a.owner_hash,a.payload_hash,c.subject,c.worker,c.epoch,
      (SELECT revision FROM claim_command_revisions WHERE job=a.request_id) revision,
      (SELECT input_revision FROM job_revisions WHERE request_id=a.request_id) input_revision
      FROM assignments a JOIN claims c USING(request_id)
      WHERE a.request_id=? AND c.claim_id=? AND a.status='claimed' AND c.state='active'`).get(id,claimId)??null;
  }
  // Uploads are rebound to each new claim_id. Bridge-written check output and patches keep the claim_id they ran under and stay citable.
  assertSealedArtifacts(id,claimId,artifactIds) {
    const ids=[...new Set(artifactIds)];
    if(!ids.length)return [];
    const read=this.db.prepare("SELECT * FROM artifacts WHERE COALESCE(client_artifact_id,id)=? AND request_id=? AND (claim_id=? OR kind<>'upload') AND sealed=1");
    const work=this.attemptWork(id);
    return ids.map(artifactId=>{
      const row=read.get(artifactId,id,claimId);
      if(!row||!work.has(row.claim_id))throw new Error('invalid sealed artifact');
      return row;
    });
  }
  // A worker mutation is refused at the lease deadline (now >= leaseExpiresAt) without refreshing the lease and without writing anything.
  // The sweep (sweepStaleLeases) or a takeover is what moves the claim to abandoned; until then the row stays active but cannot act.
  // A claim_id that an earlier epoch of this assignment held (rotation, takeover, reclaim) is superseded, not unknown. Only its own worker and subject learn that.
  refuseClaim(id,claimId,subject,worker) {
    const cur=this.mayAct(worker,id)?this.db.prepare("SELECT * FROM claims WHERE request_id=? AND state='active'").get(id):null;
    if(cur&&cur.claim_id!==claimId&&cur.subject===subject&&cur.worker===worker&&this.db.prepare("SELECT 1 FROM lifecycle_events WHERE request_id=? AND claim_id=? AND type='claimed'").get(id,claimId))
      return new Error(JSON.stringify({error:'claim_superseded',message:`invalid claim: claim ${claimId} for ${id} was superseded by epoch ${cur.epoch}; stop using this claim. This affects only ${id}.`,request_id:id}));
    if(cur&&cur.claim_id!==claimId&&cur.subject===subject&&cur.worker===worker&&!this.leaseExpired(cur)&&
        this.db.prepare("SELECT 1 FROM lifecycle_events WHERE request_id<>? AND claim_id=? AND type='claimed' AND worker=? AND actor=?")
          .get(id,claimId,worker,`worker:${subject}`))
      return new Error(JSON.stringify({error:'claim_mismatch',
        message:`the supplied claim belongs to another job; call get for ${id} and check it against this run's grant.`,
        request_id:id}));
    return new Error('invalid claim');
  }
  // Commit-time authority only: never re-admit the grant against destination/repository policy.
  assertMutationConnection(id,claim,connectionId=null,options) {
    this.assertGrantConnectionLiveness(id,claim,connectionId,options);
    this.assertWorkerEnrollment(claim.worker);
  }
  assertGrantConnectionLiveness(id,claim,connectionId=null,{observeRevocation=true}={}) {
    if(connectionId==null&&claim.connection_id==null&&typeof this.connectionIsLive!=='function')return;
    const refuse=()=>destinationError({error:'connection_not_live',request_id:id,
      message:'Claim mutation refused: the granting connection is not live or does not match.'});
    if(typeof connectionId!=='string'||!connectionId.trim()||claim.connection_id!==connectionId||
      typeof this.connectionIsLive!=='function')throw refuse();
    let live=false;
    try { live=this.connectionIsLive(connectionId)===true; } catch { /* Fail closed without disclosing auth internals. */ }
    if(!live) {
      // The claim holder's own connection was revoked or closed while it holds the claim: record that as its own fact.
      if(observeRevocation&&claim.connection_id===connectionId&&claim.claim_id)this.afterRollback(()=>this.recordClaimFact(id,claim,'credential_revoked','connection_not_live'));
      throw refuse();
    }
  }
  // One continuing event of a claim-bound fact, at most once per claim and kind. Observation only: no state changes.
  recordClaimFact(id,claim,kind,detail=null) {
    if(this.db.prepare('SELECT 1 FROM continuing_events WHERE request_id=? AND claim_id=? AND kind=?').get(id,claim.claim_id,kind))return false;
    continuingEvent(this.db,id,kind,this.stamp(),{claim_id:claim.claim_id,epoch:claim.epoch??null},detail);
    return true;
  }
  // The run asked a question and is over: every call but its release meets this refusal.
  parkFenceRefusal(id,claimId) {
    return runFencedRefusal(id,claimId,this.db.prepare('SELECT question_id,state FROM question_parks WHERE request_id=? AND claim_id=? ORDER BY rowid DESC LIMIT 1').get(id,claimId)??{question_id:null});
  }
  // revive:false is for owner-side checks (answering a question): only the worker's own call shows its run came back.
  assertClaim(id,claimId,subject='local-principal',worker='dot',{release=false,revive=true,finishing=false,preterminal=false}={}) {
    const c=this.db.prepare("SELECT * FROM claims WHERE request_id=? AND claim_id=? AND state='active'").get(id,claimId);
    if(!c||c.subject!==subject||c.worker!==worker||!this.mayAct(worker,id)) throw this.refuseClaim(id,claimId,subject,worker);
    this.assertProtocolAvailable(id);
    if(this.isProtocolJob(id)&&this.db.prepare("SELECT 1 FROM assignments WHERE request_id=? AND status='finished'").get(id)) throw questionError('TERMINAL','assignment is terminal');
    const parkHold=this.stopUnprovedHold(id,claimId);
    if(parkHold?.reason===PARK_HOLD_REASON&&!release) throw this.parkFenceRefusal(id,claimId);
    if(revive||release) this.holdExpiredForHolder(c);
    if(this.leaseExpired(c)&&this.stopUnprovedHold(id,claimId)) {
      // M-027: under an owner-abandon hold the run's own release is not stop evidence (v3 line 70): the owner took
      // the job back, so only qualified stop proof or the owner's retirement frees the lane, never the worker's word.
      if(release&&this.stopUnprovedHold(id,claimId)?.reason?.startsWith(`${OWNER_ABANDON_HOLD}:`))
        throw Object.assign(new Error(JSON.stringify({error:'stop_unproved',
          message:`Request ${id}: the owner abandoned this run (epoch ${c.epoch}) and its release cannot free the held lane; the job is requeued when stop proof arrives or the owner retires the held run. This affects only ${id}.`,
          request_id:id,epoch:c.epoch})),{code:'stop_unproved'});
      // A held epoch is still the job's only run: its release is stop evidence, and any other call brings it back.
      if(release) return c;
      // A finish precheck outside the finish transaction changes nothing; the finish transaction ends the epoch.
      if(finishing&&this.isProtocolJob(id)&&(preterminal||!this.db.isTransaction)&&
        !this.stopUnprovedHold(id,claimId)?.reason?.startsWith(`${OWNER_ABANDON_HOLD}:`)) return c;
      if(revive&&this.reviveHeldClaim(c,{finishing})) return this.db.prepare("SELECT * FROM claims WHERE request_id=? AND claim_id=? AND state='active'").get(id,claimId);
    }
    if(this.leaseExpired(c)) {
      const silence=this.workerRunCapEnded(c)||this.deadlineExpired(c)?null:this.silence(c);
      const deadline=silence?iso(silence.at):this.leaseExpiresAt(c);
      const cancelled=this.db.prepare("SELECT 1 FROM assignments WHERE request_id=? AND status='cancelled'").get(id);
      if(finishing&&!cancelled)try { if(!this.ownerAbandonReason(id,claimId))this.ownerLimitForExpiredClaim(c,'result_refused'); } catch {}
      throw new Error(JSON.stringify({error:cancelled?'assignment_cancelled':'lease_expired',
        message:cancelled?`Assignment ${id} was cancelled. This expired claim cannot submit a result or late output.`:
          silence?`claim ${claimId} on assignment ${id} made no call for ${Math.round(silence.limitMs/1000)} s and ended at ${deadline}; it can no longer act. This affects only ${id}. Claim it again to continue; the sweep may already have requeued it.`:
          `the lease on assignment ${id} ended at ${deadline}; claim ${claimId} can no longer act. This affects only ${id}. Claim it again to continue; the sweep may already have requeued it.`,
        request_id:id,lease_expires_at:deadline}));
    }
    return c;
  }
  // A worker note that reports a denied claim and names queued requests: stop re-waking them (rewakeCandidates) until claimed.
  // The ID, a claim and a denial must share one sentence: a note about a denied read that mentions another request is not one.
  recordClaimDenials(reportedIn,text,worker='dot') {
    if(!claimDenial.test(text)) return [];
    const queued=this.db.prepare("SELECT request_id FROM assignments WHERE status='queued' AND request_id<>? AND target_worker=?").all(reportedIn,worker).map(r=>r.request_id);
    const put=this.db.prepare(`INSERT INTO claim_denials(request_id,at,reported_in,capacity,note,worker) VALUES(?,?,?,?,?,?)
      ON CONFLICT(request_id) DO UPDATE SET at=excluded.at,reported_in=excluded.reported_in,capacity=max(capacity,excluded.capacity),note=excluded.note`);
    const named=new Set();
    for(const sentence of text.split(/(?<=[.!?;])\s+|\n+/)) {
      const clauses=[];
      let start=0;
      for(const separator of sentence.matchAll(/(?:,\s*|\s+)(?:but|and|yet|while|whereas)\s+/gi)) {
        const end=separator.index+separator[0].length;
        // Keep coordinated request IDs together; split only between two denial predicates.
        if(!claimDenial.test(sentence.slice(start,separator.index))||!claimDenial.test(sentence.slice(end)))continue;
        clauses.push(sentence.slice(start,separator.index));start=end;
      }
      clauses.push(sentence.slice(start));
      for(const clause of clauses) {
        if(!/\bclaim(?:s|ed|ing)?\b/i.test(clause))continue;
        const affirmed=[...clause.matchAll(/\b(?:denied|rejected|refused|not approved)\b/gi)].some(m=>
          !/(?:\b(?:not|never)|n['’]t)\s+(?:(?:been|being|be|yet|ever|[a-z]+ly)\s+){0,3}$/i.test(clause.slice(0,m.index)));
        if(!affirmed)continue;
        for(const rid of queued) if(new RegExp(`(?<![-\\w])${rid}(?![-\\w])`).test(clause)) { put.run(rid,this.stamp(),reportedIn,Number(/\bcapacity\b/i.test(clause)),text.slice(0,500),worker); named.add(rid); }
      }
    }
    return [...named];
  }
  claimDenial(id) { const r=this.db.prepare('SELECT at,reported_in,capacity,note FROM claim_denials WHERE request_id=?').get(id); return r?{...r,capacity:!!r.capacity}:null; }
  deniedQueued(worker='dot') { return this.db.prepare("SELECT d.request_id,d.at,d.reported_in,d.capacity FROM claim_denials d JOIN assignments a USING(request_id) WHERE a.status='queued' AND d.worker=? AND a.target_worker=d.worker ORDER BY d.at").all(worker); }
  // Until when a capacity-overrun denial holds every re-wake: until a claimed assignment completes, is abandoned or cancelled
  // (a slot frees), at most capacityHoldMaxMs. null when no such hold applies.
  capacityHoldUntil(worker='dot') {
    if(!this.workers.legacy) return null;
    const at=this.db.prepare('SELECT max(at) at FROM claim_denials WHERE capacity=1 AND worker=?').get(worker).at;
    if(!at||this.nowMs()>=Date.parse(at)+capacityHoldMaxMs) return null;
    // Only a claimed assignment ending frees a slot; cancelling or expiring queued work does not.
    if(this.db.prepare("SELECT 1 FROM lifecycle_events e WHERE e.type IN ('completed','abandoned','cancelled') AND e.at>? AND e.worker=? AND EXISTS(SELECT 1 FROM claims c WHERE c.request_id=e.request_id) LIMIT 1").get(at,worker)) return null;
    return iso(Date.parse(at)+capacityHoldMaxMs);
  }
  workerRecovery(id,claimId,subject,worker,connectionId=null) {
    if(!this.mayAct(worker,id)||this.isProtocolJob(id))return null;
    const status=this.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(id)?.status;
    if(status==='finished')return projectWorkRecovery(this,id);
    const currentGrant=()=>{
      const grant=claimId?this.liveHeldClaim(id,claimId,subject,worker):null;
      if(!grant)return null;
      try {this.assertMutationConnection(id,grant,connectionId);return grant;}
      catch {return null;}
    };
    const grant=status==='claimed'?currentGrant():null;
    if(!grant)return null;
    // New note disclosure is limited to the exact granting credential, including external generations.
    const withHandback=(view,held)=>{
      const handback=view&&claimGeneration(held)===commitGeneration(subject,connectionId)?this.handbackNote(held):undefined;
      return handback?{...view,handback_note:handback}:view;
    };
    const view=projectWorkRecovery(this,id,grant);
    if(!view?.checkpoint||view.checkpoint.epoch>=grant.epoch||workContinuity(this,id)==='checkpoint_replay')return withHandback(view,grant);
    // One durable observation per epoch, only on the first authorized projection.
    return this.inTransaction(()=>{
      const current=currentGrant();
      if(!current)return null;
      const projected=projectWorkRecovery(this,id,current);
      recordWorkCheckpointProjection(this,id,current,projected?.checkpoint);
      return withHandback(projected,current);
    });
  }
  liveForNoteAck(id,claimId) {
    const claim=this.db.prepare("SELECT * FROM claims WHERE request_id=? AND claim_id=? AND state='active'").get(id,claimId);
    return !!claim&&!this.leaseExpired(claim)&&!this.stopUnprovedHold(id,claimId);
  }
  progress(id,claimId,note,subject='local-principal',blocker=false,worker='dot',question=null,ctx=null,connectionId=null,noteAcks=[]) {
    const result=this.transaction(()=>{
      const ackWasLive=!noteAcks.length||this.liveForNoteAck(id,claimId);
      if(!this.isProtocolJob(id)) {
        if(!question&&!noteAcks.length&&isRecoveryCheckpoint(note)) {
          if(blocker)throw new Error('checkpoint must not be a blocker message');
          return saveWorkCheckpoint(this,{work:id,claimId,subject,worker,connectionId},note);
        }
        this.assertMutationConnection(id,this.assertClaim(id,claimId,subject,worker),connectionId);
        return this.progressInTransaction(id,claimId,note,subject,blocker,worker,question,{expectedEnd:ctx?.expected_end,noteAcks,ackWasLive});
      }
      const receipt=this.protocolMutationInTransaction(id,claimId,subject,worker,
        {...ctx,operation:question?'ask':'progress',args:{note,blocker,question,...(noteAcks.length?{note_acks:noteAcks}:{})}},()=>{
          const value=this.progressInTransaction(id,claimId,note,subject,blocker,worker,question,{expectedEnd:ctx?.expected_end,noteAcks,ackWasLive});
          if(value.duplicate===true)protocolError('question_exists');
          this.protocolEventInTransaction(id,question?'questioned':'progressed',
            question?{question_id:question.questionId}:{note,blocker},this.assertClaim(id,claimId,subject,worker).epoch);
          return value;
        },connectionId);
      return {...receipt.value,revision:receipt.revision};
    });
    // Decorate after replay validation too, including receipts stored before this field existed.
    return question?result:nonterminalOutcome(id,{...result,...this.heartbeatForHeldClaim(id,claimId,worker)});
  }
  progressInTransaction(id,claimId,note,subject='local-principal',blocker=false,worker='dot',question=null,{acceptedCheckpoint=false,expectedEnd=null,noteAcks=[],ackWasLive=false}={}) {
    if(!this.db.isTransaction) throw new Error('progress requires a caller-owned transaction');
    const claim=this.assertClaim(id,claimId,subject,worker);
    const a=this.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(id);
    if(a.status==='finished'||a.status==='cancelled') throw new Error('assignment is terminal: this job is already finished or cancelled; stop work on it and call list_pending for your next job');
    if(question) {
      validateQuestion(question.questionId,question.text);
      const old=this.db.prepare('SELECT * FROM job_questions WHERE request_id=? AND question_id=?').get(id,question.questionId);
      if(old) {
        if(old.claim_id!==claimId||old.epoch!==claim.epoch) throw questionError('STALE_EPOCH','question identity belongs to an earlier grant');
        if(old.text!==question.text) throw questionError('KEY_CONFLICT','question identity has different text');
        if(old.purpose!==(question.purpose??'clarification')) throw questionError('KEY_CONFLICT','question identity has a different purpose');
        return {recorded:true,question_id:question.questionId,duplicate:true};
      }
      if(!this.isProtocolJob(id)&&(question.purpose??'clarification')==='clarification')
        this.assertOrdinaryQuestionBudget(id,question.questionId,question.text);
      if(!this.isProtocolJob(id)&&(question.purpose??'clarification')==='clarification'&&
        this.db.prepare(`SELECT 1 FROM job_questions q
          LEFT JOIN continuing_question_declines d USING (request_id,question_id)
          WHERE q.request_id=? AND q.claim_id=? AND q.epoch=? AND q.purpose='clarification'
          AND q.answered_at IS NULL AND d.question_id IS NULL LIMIT 1`).get(id,claimId,claim.epoch))
        throw questionError('QUESTION_OPEN','a clarification is already awaiting an answer');
      this.db.prepare('INSERT INTO job_questions(request_id,question_id,claim_id,epoch,worker,subject,text,asked_at,purpose) VALUES(?,?,?,?,?,?,?,?,?)').run(id,question.questionId,claimId,claim.epoch,worker,subject,question.text,this.stamp(),question.purpose??'clarification');
    }
    // v3 W2.3: an ordinary job parks its question and ends this run's grant (after the progress and lifecycle rows below).
    // A relay worker (the outbound A2A adapter) keeps the remote task's question in its claim, as a protocol job does.
    const parks=!!question&&this.questionParksJob(id,worker);
    const unread=parks?openPark(this.db,id):null;
    if(unread?.state==='input_ready') throw answerNotConsumedRefusal(id,unread);
    const protocol=this.isProtocolJob(id),handoff=claim.acquisition_id?.startsWith(HANDOFF_ACQUISITION_PREFIX)===true;
    const text=typeof note==='string'?note.trim():'';
    const substantive=!protocol&&!handoff&&!question&&!acceptedCheckpoint&&text!==''&&!text.startsWith('dispatched_at=');
    // Only ordinary substantive progress replaces its repeat marker. The
    // marker survives non-work notes and restarts, but belongs to one claim.
    const fingerprint=substantive?createHash('sha256').update(text).digest('hex'):null;
    const prior=fingerprint===null?null:this.db.prepare(
      'SELECT note_digest FROM claim_progress_dedup WHERE request_id=? AND claim_id=?'
    ).get(id,claimId)?.note_digest;
    // R-19-P2c: the same note again is substantive only when work happened on the claim since the last substantive note.
    const changed=fingerprint!==null&&(prior!==fingerprint||this.workSinceSubstantiveProgress(id,claimId));
    if(changed)this.db.prepare(`INSERT INTO claim_progress_dedup(request_id,claim_id,note_digest) VALUES(?,?,?)
      ON CONFLICT(request_id) DO UPDATE SET claim_id=excluded.claim_id,note_digest=excluded.note_digest`).run(id,claimId,fingerprint);
    const at=this.stamp();
    this.db.prepare('INSERT INTO progress(request_id,note,created_at,worker,source) VALUES(?,?,?,?,?)').run(id,asWorkerNote(note),at,worker,acceptedCheckpoint?'dalan':null);
    this.recordClaimDenials(id,note,worker);
    this.db.prepare('UPDATE claims SET last_progress_at=? WHERE request_id=? AND claim_id=? AND epoch=?').run(at,id,claim.claim_id,claim.epoch);
    if(changed)this.db.prepare('UPDATE claims SET last_substantive_progress_at=? WHERE request_id=? AND claim_id=? AND epoch=?').run(at,id,claim.claim_id,claim.epoch);
    // A worker on its own machine may not touch Dalan's workspace for a long time. A second note that says something else shows that it has begun;
    // the first one often says only that the job was taken.
    if(prior!==null&&prior!==undefined&&fingerprint!==null&&prior!==fingerprint&&!blocker&&!BLOCKER_NOTE.test(text)&&this.db.prepare('SELECT execution FROM assignments WHERE request_id=?').get(id).execution!=='host') {
      this.deadlines.started(claimId,at,'worker_notes');
      this.updatePickupClock(worker,at);
    }
    if(changed&&!blocker&&!BLOCKER_NOTE.test(text)) {
      // A sensitive note can count as work without being copied into a successor's recovery context.
      const safe=handoverNote(text);
      this.db.prepare(`INSERT INTO handback_progress(request_id,claim_id,epoch,note) VALUES(?,?,?,?)
        ON CONFLICT(request_id) DO UPDATE SET claim_id=excluded.claim_id,epoch=excluded.epoch,note=excluded.note`)
        .run(id,claimId,claim.epoch,safe);
    }
    if(expectedEnd!=null&&changed) {
      const declared=Date.parse(expectedEnd);
      if(!Number.isFinite(declared)) throw new Error('expected_end must be an ISO timestamp');
      const capRow=this.db.prepare('SELECT claimed_at,run_timeout_ms,run_cap_deadline_at,lease_ms FROM claims WHERE request_id=? AND claim_id=?').get(id,claim.claim_id);
      const caps=[Date.parse(capRow?.run_cap_deadline_at),capRow?.run_timeout_ms!=null?Date.parse(capRow.claimed_at)+capRow.run_timeout_ms:NaN,Number.isFinite(capRow?.lease_ms)?Date.parse(capRow.claimed_at)+capRow.lease_ms:NaN].filter(Number.isFinite);
      const capped=caps.length?Math.min(declared,...caps):declared;
      this.db.prepare('UPDATE claims SET declared_expected_end_at=? WHERE request_id=? AND claim_id=? AND epoch=?').run(new Date(capped).toISOString(),id,claim.claim_id,claim.epoch);
    }
    if(question&&!protocol)this.db.prepare('UPDATE claims SET last_successful_work_at=? WHERE request_id=? AND claim_id=?').run(at,id,claim.claim_id);
    // An explicit start/progress report is meaningful; dispatcher telemetry is not.
    const started=(!note.startsWith('dispatched_at=')||question)&&this.startHandoff(claim);
    if(!started) {
      if(question||protocol||acceptedCheckpoint||(handoff?this.hasRecentClaimWork(claim):changed))this.refreshClaimActivity(id,claim.claim_id);
      else this.observeClaimActivity(id,claim.claim_id);
    }
    const isBlocker=blocker||/^\s*(?:BLOCKED:|QUESTION:)/im.test(note);
    this.lifecycle(id,question?'waiting':progressType(note,blocker),`worker:${subject}`,question?`question:ask:${question.questionId}`:null,claim);
    if(isBlocker) this.enqueueProgressBlocker(id,claimId,claim,note,question);
    const ackResults=noteAcks.length?noteAcksInTransaction(this.db,{requestId:id,claimId,epoch:claim.epoch,status:a.status,live:ackWasLive,at},noteAcks):null;
    const parked=parks?parkQuestionInTransaction(this,claim,question):null;
    const repeated=fingerprint!==null&&!changed?this.repeatedNoteAdvice(claim):null;
    return {recorded:true,blocker_forwarded:isBlocker,...(repeated?{repeated_note:repeated}:{}),...(question?{question_id:question.questionId,duplicate:false}:{}),...(parked?{parked}:{}),...(ackResults?{ack_results:ackResults}:{})};
  }
  // Owner-only projection. An unanswered park is independent of the old lease and the queued wire state.
  waitingOnOwnerAnswers(id,questionId=null) {
    const job = this.db.prepare(`SELECT status FROM assignments a WHERE a.request_id=?
      AND NOT EXISTS (SELECT 1 FROM facade_withdrawals f WHERE f.request_id=a.request_id)`).get(id);
    if (!['queued','claimed'].includes(job?.status)) return [];
    const questions = this.db.prepare(`SELECT q.*,p.state AS park_state,p.parked_at,p.expires_ms
      FROM job_questions q LEFT JOIN question_parks p USING(request_id,question_id)
      WHERE q.request_id=?1 AND (?2 IS NULL OR q.question_id=?2) AND q.answered_at IS NULL AND NOT EXISTS
        (SELECT 1 FROM continuing_question_declines d WHERE d.request_id=q.request_id AND d.question_id=q.question_id)
      ORDER BY q.rowid`).all(id,questionId);
    const waiting=[];
    for (const q of questions) {
      if (q.park_state !== null) {
        if (q.park_state !== 'parked' || q.expires_ms <= this.nowMs()) continue;
      } else {
        if (job.status !== 'claimed') continue;
        try { this.assertQuestionGrant(id,q); } catch { continue; }
      }
      const since=q.parked_at??q.asked_at;
      const humanOnly=q.purpose!=='clarification';
      waiting.push({question_id:q.question_id,since,...(humanOnly?{human_only:true}:{}),
        message:`waiting on ${humanOnly?'a human operator':'your answer'} since ${since} (question ${q.question_id})`});
    }
    return waiting;
  }
  waitingOnOwnerAnswer(id,questionId=null) { return this.waitingOnOwnerAnswers(id,questionId)[0]??null; }
  ownerQuestionFields(id,{includeEmpty=false}={}) {
    const waiting=this.waitingOnOwnerAnswers(id);
    return waiting.length||includeEmpty?{waiting_on_answer:waiting[0]??null,waiting_on_answers:waiting}:{};
  }
  questionReminderCurrent(id,qid) {
    const waiting=this.waitingOnOwnerAnswer(id,qid);
    return !!waiting&&!waiting.human_only;
  }
  sweepQuestionReminders(intervalMs) {
    return this.inTransaction(() => {
      const now=this.nowMs(), at=iso(now);
      const due=this.db.prepare(`SELECT p.* FROM question_parks p JOIN job_questions q USING(request_id,question_id)
        JOIN assignments a USING(request_id) WHERE p.state='parked' AND p.respondent='parent_agent'
        AND p.expires_ms>? AND p.reminder_next_ms<=? AND p.parked_at<=? AND q.answered_at IS NULL
        AND q.purpose='clarification' AND a.status IN ('queued','claimed')
        AND NOT EXISTS (SELECT 1 FROM facade_withdrawals f WHERE f.request_id=p.request_id)
        AND NOT EXISTS (SELECT 1 FROM continuing_question_declines d WHERE d.request_id=q.request_id AND d.question_id=q.question_id)
        ORDER BY p.reminder_next_ms,p.parked_at,p.request_id LIMIT 32`).all(now,now,iso(now-intervalMs));
      for (const park of due) {
        const {request_id:id,question_id:qid}=park;
        const wait=intervalMs*2**Math.min(park.reminder_count,3);
        this.db.prepare(`UPDATE question_parks SET reminder_count=reminder_count+1,reminder_next_ms=?
          WHERE request_id=? AND question_id=?`).run(now+wait,id,qid);
        // Pending / held / uncertain notices retain their existing retry policy. Do not stack new wakes behind them.
        const pending=this.db.prepare(`SELECT 1 FROM notifications WHERE request_id=? AND state IN ('pending','failed','waiting','sending','quiet','uncertain','uncertain_terminal')
          AND CASE WHEN json_valid(body) THEN json_extract(body,'$.question_reminder')=1 AND json_extract(body,'$.question_id')=? END`).get(id,qid);
        if (!pending) {
          this.enqueueProgressBlocker(id,park.claim_id,park,`Question ${qid} on job ${id} has been waiting since ${park.parked_at}. Read it with dalan questions ${id} --json.`,{questionId:qid,reminder:true});
          continuingEvent(this.db,id,'question_open',at,park,`question:reminder:${qid}`);
        }
      }
      return due.length;
    });
  }
  enqueueProgressBlocker(id,claimId,claim,note,question) {
    if(!this.db.isTransaction) throw new Error('blocker notification requires a transaction');
    const ownerNoteSeq=this.db.prepare('SELECT COALESCE(max(sequence),0) sequence FROM owner_notes WHERE request_id=?').get(id).sequence;
    const body=JSON.stringify({note,epoch:claim.epoch,owner_note_seq:ownerNoteSeq,...(question?{question_id:question.questionId,...(question.reminder?{question_reminder:true}:{}),...(question.purpose&&question.purpose!=='clarification'?{purpose:question.purpose}:{})}:{})});
    // Legacy bodies have no generation fields. Preserve them only before any later answer/claim boundary;
    // equal timestamps at a boundary cannot prove the original generation, so do not suppress a fresh question.
    // Owner notes have no shared sequence with notifications; table-local rowids or a delivered-ID set cannot
    // distinguish answer-before-question from question-before-answer. See docs/operations.md#legacy-question-ties.
    const old=question?null:this.db.prepare(`SELECT n.id FROM notifications n WHERE n.kind IN ('blocker','wait') AND n.request_id=? AND
      (n.body=? OR n.body=? AND NOT EXISTS(SELECT 1 FROM owner_notes o WHERE o.request_id=n.request_id AND o.at>=n.created_at)
      AND (?=1 OR EXISTS(SELECT 1 FROM lifecycle_events e WHERE e.request_id=n.request_id AND e.type='claimed' AND e.claim_id=? AND e.at<n.created_at)))`).get(id,body,JSON.stringify({note}),claim.epoch,claimId);
    // The runner's notice that no work is visible yet asks nothing: it ends a wait, and starts no turn that the result may need.
    if(!old) this.db.prepare('INSERT INTO notifications(id,kind,request_id,body,created_at) VALUES(?,?,?,?,?)').run(`evt_${randomUUID()}`,note===NO_WORK_YET?'wait':this.deliveryKind(id,'blocker'),id,body,this.stamp());
  }
  // Output filed after cancel is audit evidence in late_evidence: never a result, never delivered, never a lane freed. Cancellation wins.
  static resultAuthority(late) { return {result_authority:!late,status:late?'cancelled':'finished',terminal:true}; }
  static clipBytes(text,max) { const buf=Buffer.from(text); if(buf.length<=max) return text; let end=max; while(end>0&&(buf[end]&0xC0)===0x80) end--; return buf.subarray(0,end).toString(); }
  static lateEvidenceLimits={summary:4096,result:64*1024};
  // Dalan may put a reason or a refused patch in front of the worker's summary. Those words count towards the limit too.
  static summaryWithin(summary,sent) { return summary===sent||typeof summary!=='string'?summary:Store.clipBytes(summary,4096); }
  finish(id,claimId,outcome,summary,result,subject='local-principal',evidence=null,worker='dot',ctx=null,captureEvidence=null,connectionId=null,replayArtifactIds=[],noteAcks=[],failureType=undefined,{move=true}={}) {
    validateWorkerFailureType(failureType,outcome);
    // Never let a finish under a revoked worker enter withdrawal, check, or late-output handling.
    this.assertWorkerFinishNotRevoked(id,claimId,subject,worker,connectionId);
    const sent={outcome,summary,result,failureType,artifactIds:replayArtifactIds};
    const movedAlready=sameJobAttempts.movedFinishReplay(this.db,id,claimId,subject,worker,sent);
    if(movedAlready) return movedAlready;
    const refusedLate=this.lateRefusedFinish(id,claimId,sent,{subject,worker});
    if(refusedLate) return refusedLate;
    // Unsupported outcomes may recover only an exact, already-accepted ordinary receipt.
    // Do not apply a withdrawal or capture evidence on that readback path.
    if(!FINISH_OUTCOMES.has(outcome)) {
      if(typeof outcome!=='string'||this.isProtocolJob(id))throw invalidFinishOutcome();
      return this.transaction(()=>this.finishOnce(id,claimId,outcome,summary,result,subject,null,worker,null,connectionId,replayArtifactIds));
    }
    // The same deadline that closes keep also closes result authority, even before the sweep runs.
    this.applyFacadeWithdrawal(id);
    const protocol=this.isProtocolJob(id)&&this.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(id)?.status!=='cancelled';
    // Older worker runtimes report their safety rejection through ordinary finish.
    // Preserve the worker's text; only the explicit runtime cause changes classification.
    if (!protocol && outcome==='blocked' && reportedRefusalKind(summary,result)) outcome=PROVIDER_REFUSAL;
    const rollback=[];
    const moveWith=move?sameJobAttempts.finishDigest(sent):null;
    const writeReport=capture=>this.finishOnce(id,claimId,outcome,summary,result,subject,evidence,worker,capture,connectionId,replayArtifactIds,noteAcks,undefined,null,failureType,moveWith);
    let done;
    try {
      if(protocol) return finishProtocol(this,id,claimId,outcome,summary,result,subject,evidence,worker,ctx,captureEvidence,connectionId,noteAcks,failureType);
      done=this.transaction(()=>writeReport(captureEvidence?()=>captureEvidence(cleanup=>rollback.push(cleanup)):null));
    } catch(error) {
      cleanUpAfter(rollback);
      if(error instanceof FinishMovesJob) {
        let moved=null;
        sameJobAttempts.copyForMove(this,id);
        try { moved=this.transaction(()=>this.moveOnFinishInTransaction(id,claimId,subject,worker,connectionId,error)); }
        catch(failed) { if(!(failed instanceof MoveUnavailable)) throw failed; }
        if(moved) return moved;
        // No worker can take it after all (no longer allowed, or its copy of the repository failed): this is the job's report.
        return this.finish(id,claimId,sent.outcome,sent.summary,sent.result,subject,evidence,worker,ctx,captureEvidence,connectionId,replayArtifactIds,noteAcks,failureType,{move:false});
      }
      if(error instanceof DecisionQuestionTurnBack) return this.transaction(()=>this.turnBackDecision(id,claimId,subject,worker,connectionId));
      if(error instanceof SealedPatchTurnBack) return this.transaction(()=>this.turnBackSealedPatch(id,claimId,subject,worker,connectionId));
      if(error instanceof ProtocolFinishTurnBack) return this.transaction(()=>{
        const claim=this.assertFinishNoteClaim(id,claimId,subject,worker,connectionId);
        if(error.reply.owner_notes) {
          this.db.prepare('INSERT OR IGNORE INTO owner_notes(id,request_id,at,text) VALUES(?,?,?,?)').run(Store.noteTurnBackId(claimId,error.reply.owner_notes),id,this.stamp(),NOTE_TURN_BACK);
          return error.reply;
        }
        const note=this.unreadRepositoryFinish(id,claim,outcome,worker,summary);
        if(note)return note;
        if(this.db.prepare('SELECT 1 FROM owner_notes WHERE id=? AND request_id=?').get(`note_bridge_unread_${claimId}`,id))return error.reply;
        throw error;
      });
      if(!(error instanceof FacadeFinishCutoff)) throw error;
      // Discard the attempted result and its artifacts before recording audit-only output.
      done=this.transaction(()=>{
        // The cutoff retry commits only the withdrawal and late evidence, never a running revive.
        const claim=this.assertFinishClaim(id,claimId,subject,worker,{finishing:protocol});
        this.assertMutationConnection(id,claim,connectionId);
        if(!this.applyFacadeWithdrawalInTransaction(id,error.at)) throw error;
        return writeReport(null);
      });
    }
    // Thrown after the transaction commits so the evidence row stays. TERMINAL: the worker has nothing more to do for this request.
    // The stored outcome counts, not the submitted one: finishPatchOutcome turns an implementation whose every patch was refused into a failure.
    if(done.cancelled) throw new Error(JSON.stringify({error:'assignment_cancelled',message:`${id} was cancelled${done.reason?` (reason: ${done.reason})`:''} before this finish. Your output was kept as audit evidence only (not a result); ${this.afterCancelledFinish(id,claimId)}; your other assignments are unaffected.${done.contradiction?' A different output was already kept for this request; this one was not stored.':''}`,request_id:id}));
    return done;
  }
  // A committed report retry reads its receipt; the original grant still binds worker and subject, but needs no live lease.
  // A native protocol epoch past its fixed deadline and held: its only remaining act is its terminal finish (or stop evidence).
  heldNativeEpoch(id,claimId) {
    if(!this.isProtocolJob(id)) return false;
    const c=this.db.prepare("SELECT * FROM claims WHERE request_id=? AND claim_id=? AND state='active'").get(id,claimId);
    return !!c&&this.leaseExpired(c)&&!!this.stopUnprovedHold(id,claimId);
  }
  // The marker of a protocol finish turned back for owner notes: one per claim and newest note, so a later note counts again.
  static noteTurnBackId(claimId,notes) { return `note_bridge_unseen_${claimId}_${notes.at(-1).id}`; }
  // Guidance is not a finish. Check the same holder without restoring an expired lease or resolving its stop hold.
  assertFinishNoteClaim(id,claimId,subject,worker,connectionId) {
    if(!this.db.prepare("SELECT 1 FROM assignments WHERE request_id=? AND status='claimed'").get(id)||
      this.db.prepare('SELECT 1 FROM reports WHERE request_id=?').get(id))throw this.refuseClaim(id,claimId,subject,worker);
    const held=this.heldNativeEpoch(id,claimId);
    const claim=held
      ? this.db.prepare("SELECT * FROM claims WHERE request_id=? AND claim_id=? AND state='active'").get(id,claimId)
      : this.assertFinishClaim(id,claimId,subject,worker);
    if(!claim||claim.subject!==subject||claim.worker!==worker||!this.mayAct(worker,id))throw this.refuseClaim(id,claimId,subject,worker);
    // A held epoch is read directly (assertClaim would revive it), so assertClaim's park fence is applied here, after the
    // same holder check, as in assertClaim.
    if(held&&this.stopUnprovedHold(id,claimId)?.reason===PARK_HOLD_REASON)throw this.parkFenceRefusal(id,claimId);
    this.assertProtocolAvailable(id);
    this.assertMutationConnection(id,claim,connectionId);
    return claim;
  }
  // finishing: this call is the terminal finish (or its precheck). Only a finish may end a held native epoch.
  assertFinishClaim(id,claimId,subject='local-principal',worker='dot',{finishing=false,preterminal=false}={}) {
    const report=this.db.prepare('SELECT claim_id,worker FROM reports WHERE request_id=?').get(id);
    if(!report&&this.db.prepare(`SELECT 1 FROM assignments a WHERE a.request_id=? AND ${Store.EXECUTION_UNKNOWN_JOB}`).get(id)) {
      // v3:108 (W1-23): the held epoch of an execution_unknown job may still finish. finishOnce keeps it as late evidence only.
      const c=this.db.prepare("SELECT * FROM claims WHERE request_id=? AND claim_id=? AND state='active'").get(id,claimId);
      if(c&&c.subject===subject&&c.worker===worker&&this.stopUnprovedHold(id,claimId)&&this.mayAct(worker,id)) return c;
    }
    if(!report) return this.assertClaim(id,claimId,subject,worker,{finishing,preterminal});
    const claim=this.db.prepare("SELECT * FROM claims WHERE request_id=? AND claim_id=? AND state='active'").get(id,claimId);
    if(!claim||claim.subject!==subject||claim.worker!==worker||report.claim_id!==claimId||report.worker!==worker||!this.mayAct(worker,id)) throw this.refuseClaim(id,claimId,subject,worker);
    this.assertProtocolAvailable(id);
    return claim;
  }
  assertFinishConnection(id,claimId,subject,worker,connectionId,options={}) {
    const claim=this.assertFinishClaim(id,claimId,subject,worker,options);
    this.assertMutationConnection(id,claim,connectionId);
    return claim;
  }
  recordPatchAttempt(id,claimId,attempt,reason,subject,worker,connectionId=null) {
    if(attempt!=='applied'&&attempt!=='rejected')throw new TypeError('invalid patch attempt outcome');
    return this.transaction(()=>{
      const claim=this.assertClaim(id,claimId,subject,worker);
      this.assertMutationConnection(id,claim,connectionId);
      if(!this.db.prepare("SELECT 1 FROM assignments WHERE request_id=? AND status='claimed'").get(id))
        throw new Error('patch attempt requires a current claim');
      const rejected=attempt==='rejected';
      const safe=rejected?String(redactOutput(String(reason||'patch refused'))).replace(/[\u0000-\u001f\u007f]/g,' ').trim().slice(0,200):null;
      this.db.prepare(`INSERT INTO patch_attempts(request_id,claim_id,applied,rejected,last_rejection,updated_at)
        VALUES(?,?,?,?,?,?) ON CONFLICT(request_id,claim_id) DO UPDATE SET
        applied=patch_attempts.applied+excluded.applied,rejected=patch_attempts.rejected+excluded.rejected,
        last_rejection=COALESCE(excluded.last_rejection,patch_attempts.last_rejection),updated_at=excluded.updated_at`)
        .run(id,claimId,rejected?0:1,rejected?1:0,safe,this.stamp());
    });
  }
  patchAttemptSummary(id,claimId) {
    return this.db.prepare('SELECT applied,rejected,last_rejection FROM patch_attempts WHERE request_id=? AND claim_id=?')
      .get(id,claimId)??{applied:0,rejected:0,last_rejection:null};
  }
  finishPatchOutcome(id,claimId,outcome,summary) {
    if(outcome!=='completed'||!this.db.prepare("SELECT 1 FROM assignments WHERE request_id=? AND status<>'cancelled' AND json_extract(payload,'$.execution_scope')='implementation'").get(id))
      return {outcome,summary};
    const attempts=this.patchAttemptSummary(id,claimId);
    if(attempts.applied||!attempts.rejected)return {outcome,summary};
    // Preserve submitted text as an exact replay binding; the stored result remains untouched.
    return {outcome:'failed',summary:`every apply_patch was rejected; last: ${attempts.last_rejection||'patch refused'}\n${summary}`};
  }
  assertWorkerFinishNotRevoked(id,claimId,subject,worker,connectionId=null) {
    const fenced=!!this.db.prepare('SELECT 1 FROM worker_authority_fences WHERE request_id=?').get(id);
    if(!fenced&&this.workerEnrollmentState(worker)==='enrolled')return;
    const c=this.db.prepare('SELECT subject,worker,connection_id FROM claims WHERE request_id=? AND claim_id=?').get(id,claimId);
    if(c?.subject===subject&&c.worker===worker&&(c.connection_id??null)===connectionId) {
      let live=false;
      try {live=connectionId===null?typeof this.connectionIsLive!=='function':this.connectionIsLive?.(connectionId)===true;} catch {}
      if(live) {
        if(fenced)throw Object.assign(new Error('worker_authority_revoked: this worker no longer has authority to finish this claim.'),{code:'worker_authority_revoked'});
        this.assertWorkerEnrollment(worker);
        return;
      }
    }
    throw new Error('invalid claim');
  }
  // The finish that ends an attempt instead of the job: the claim is released as the worker's own release is, and the job passes
  // on. Null when it can no longer move.
  moveOnFinishInTransaction(id,claimId,subject,worker,connectionId,{how,said,partial,digest}) {
    const claim=this.assertFinishConnection(id,claimId,subject,worker,connectionId);
    if(!sameJobAttempts.mayMove(this,claim,how)) return null;
    const actor='worker:'+subject;
    const released=this.abandonInTransaction(id,{actor,reason:'worker_declined',
      requeued:old=>{const moved=sameJobAttempts.tryMove(this,old,how,{said,partial,finish:digest});return moved&&{moved};}});
    if(!released.handed_over) throw new MoveUnavailable();
    this.db.prepare(`UPDATE claims SET lease_deadline_at=?,lease_boot_id=?,lease_deadline_monotonic_ms=?
      WHERE request_id=? AND claim_id=?`).run(this.stamp(),this.leaseBootId??null,this.leaseBootId?Math.floor(this.monotonicNow()):null,id,claimId);
    for(const sub of this.activeSubscriptions()) this.queueEvent(id,sub,true);
    return sameJobAttempts.movedReply(id,claimId);
  }
  finishOnce(id,claimId,outcome,summary,result,subject,evidence,worker,captureEvidence=null,connectionId=null,replayArtifactIds=[],noteAcks=[],ackWasLive=undefined,namedFinishPatchDigests=null,failureType=undefined,moveWith=null) {
    const label=validateWorkerFailureType(failureType,outcome);
    const canAck=(!noteAcks.length||this.liveForNoteAck(id,claimId))&&ackWasLive!==false;
    this.assertWorkerFinishNotRevoked(id,claimId,subject,worker,connectionId);
    const invalidOutcome=!FINISH_OUTCOMES.has(outcome);
    // A fresh claim check can revive a lease or record a hold. An unsupported
    // outcome cannot reach it; only an already-accepted receipt is eligible.
    if(invalidOutcome&&(typeof outcome!=='string'||!this.db.prepare('SELECT 1 FROM reports WHERE request_id=? AND claim_id=?').get(id,claimId)))
      throw invalidFinishOutcome();
    // Amendment 13: a report re-reads the exact current grant before anything else can revive or accept it.
    if(!invalidOutcome) sameJobAttempts.assertReportAuthority(this,id,claimId);
    const claim=this.assertFinishConnection(id,claimId,subject,worker,connectionId);
    // A bound job finishes only through the bridge-built envelope below. Nothing wires
    // localAttachmentResults in production yet, so bound jobs are refused here until it is wired.
    if(!this.localAttachmentResults)assertOrdinaryLocalAttachmentBoundary(this.db,id);
    const submittedOutcome=outcome,submittedSummary=summary;
    ({outcome,summary}=this.finishPatchOutcome(id,claimId,outcome,summary));
    const old=this.db.prepare('SELECT * FROM reports WHERE request_id=?').get(id);
    if(old) {
      // A changed display summary replays; the first accepted summary stays. A report stored
      // before its attachment set was kept compares its stored outcome and exact result only.
      const replay=readPrivateFinishReplay(this.db,id,old.receipt_id), attachmentSet=canonicalFinishAttachments(replayArtifactIds);
      // The result that the worker sent, without the line that Dalan added to it.
      const added=old.workspace_evidence?JSON.parse(old.workspace_evidence)?.patch_left_out_note:null;
      const sent=added&&old.result.endsWith(`\n\n${added}`)?old.result.slice(0,-added.length-2):old.result;
      const stored=replay===undefined?finishReplayIdentity({outcome:old.outcome,summary:old.summary,result:sent,attachmentSet}):
        replay?.version===1?finishReplayIdentity({outcome:replay.outcome??old.outcome,summary:old.summary,result:sent,attachmentSet:replay.attachment_set}):null;
      const submitted=finishReplayIdentity({outcome:replay===undefined?outcome:submittedOutcome,summary:replay===undefined?summary:submittedSummary,result,attachmentSet});
      if(submitted===null||stored!==submitted||old.failure_type!==label) {
        if(invalidOutcome)throw invalidFinishOutcome();
        throw new Error(JSON.stringify({error:'already_accepted',
            message:'This request already has a different accepted outcome, result, failure type or attachment set, which is kept. Do not call finish again with other text; call list_pending for your next job.',
          request_id:id,receipt_id:old.receipt_id}));
      }
      const completionWarning=old.workspace_evidence?JSON.parse(old.workspace_evidence)?.implementation_completion_warning:null; const savedAcks=this.db.prepare('SELECT ack_results FROM note_finish_ack_results WHERE receipt_id=?').get(old.receipt_id); return {...(savedAcks?{ack_results:JSON.parse(savedAcks.ack_results)}:{}),...(completionWarning?{completion_warning:completionWarning}:{}),receipt_id:old.receipt_id,request_id:id,duplicate:true,late:!!old.late,...Store.resultAuthority(!!old.late),...(!old.late&&old.outcome==='completed'&&!completionWarning?workFolderCleanup(id,this.db.prepare("SELECT json_extract(payload,'$.execution_scope') scope FROM assignments WHERE request_id=?").get(id)?.scope):{})};
    }
    checkFinishResult(result,summary,{allowExplicitEmpty:outcome!=='completed'});
    const a=this.db.prepare('SELECT status,cancelled_reason,payload,json_extract(payload,\'$.execution_scope\') execution_scope FROM assignments WHERE request_id=?').get(id);
    // v3 Amendment 12: a branch or pull request the worker reports. Only a job whose guidance let the worker push is read for one;
    // any other result is ordinary text, never refused or labelled. A ref in the reserved publisher namespace refuses the finish
    // before anything is stored, so the worker reports again without it. A cancelled job's finish is late evidence and is kept as is.
    const workerPublished=a.status!=='cancelled'&&a.execution_scope==='implementation'&&this.workerPushGuided(id)
      ?parseWorkerPublished(result,JSON.parse(a.payload).inputs?.find?.(input=>typeof input?.github_repo==='string')?.github_repo??null):[];
    if(a.status==='cancelled') {
      if(a.cancelled_reason!=='requester_authority_revoked')this.recordClaimDenials(id,`${summary}\n${result}`,worker);
      const limits=Store.lateEvidenceLimits, full=createHash('sha256').update(summary+result).digest('hex');
      // Keep the legacy projection for an older reader. For new receipts the typed, versioned
      // tuple binds field boundaries and untrimmed content, independently of the display cap.
      const fullFieldsV2=createHash('sha256').update(JSON.stringify(['dalan.late-evidence.v2',summary,result])).digest('hex');
      const kept=this.db.prepare('SELECT outcome,full_sha256,failure_type,full_fields_v2_sha256 FROM late_evidence WHERE request_id=? AND claim_id=?').get(id,claimId);
      if(!kept&&!jobDeletion(this.db,id)) {
        const s=Store.clipBytes(summary,limits.summary), r=Store.clipBytes(result,limits.result);
        this.db.prepare('INSERT INTO late_evidence(request_id,claim_id,epoch,worker,outcome,summary,result,full_sha256,truncated,created_at,failure_type,full_fields_v2_sha256) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(id,claimId,claim.epoch,worker,outcome,s,r,full,s!==summary||r!==result?1:0,this.stamp(),label,fullFieldsV2);
      }
      const unchanged=kept?.full_fields_v2_sha256==null ? kept?.full_sha256===full : kept.full_fields_v2_sha256===fullFieldsV2;
      return {cancelled:true,reason:a.cancelled_reason,contradiction:!!kept&&(kept.outcome!==outcome||!unchanged||kept.failure_type!==label)};
    }
    this.assertQuestionsResolved(id,claimId,submittedOutcome);
    // A safety refusal or a used-up allowance ends the job at once. Asking this worker to finish again could end in silence,
    // and the job would move.
    const refused=sameJobAttempts.safetyRefusal(outcome,failureType)||sameJobAttempts.usedUp(failureType)&&outcome!=='completed';
    // A blocked ending that does not clearly say the worker cannot is turned back once like any other: what it says about
    // passing the job on is already written, so a worker that then goes quiet keeps the job.
    const unclear=outcome==='blocked'&&!this.isProtocolJob(id)&&sameJobAttempts.keepsJob({outcome,summary,failureType})==='unclear';
    if(!refused) {
      const protocol=this.isProtocolJob(id);
      let unseenNotes=this.db.prepare("SELECT id,at,text FROM owner_notes WHERE request_id=? AND sequence>? AND id NOT GLOB 'note_bridge_*' ORDER BY sequence")
        .all(id,claim.last_seen_note_seq??0);
      if(unseenNotes.some(note=>!note.id.startsWith('note_owner_'))) {
        // Older notes have no recorded origin. Match the exact generated text against the corresponding correction.
        const revisions=this.db.prepare('SELECT request_id,input_revision,at FROM job_revisions WHERE prior_id=?').all(id);
        const legacyCorrections=new Map(revisions.map(row=>[Store.revisionNoteText(row.request_id,row.input_revision),row.at]));
        unseenNotes=unseenNotes.filter(note=>{
          const correctedAt=legacyCorrections.get(note.text);
          return note.id.startsWith('note_owner_')||!correctedAt||note.at<correctedAt;
        });
      }
      // Leave the note watermark alone until the authenticated holder reads the job.
      // A protocol job is turned back once for its newest note: past its fixed deadline, or after a second claim, its worker has
      // no get that records the reading, so waiting for one could hold the job for ever.
      if(unseenNotes.length&&!(protocol&&this.db.prepare('SELECT 1 FROM owner_notes WHERE id=?').get(Store.noteTurnBackId(claimId,unseenNotes)))) {
        return {request_id:id,status:'claimed',terminal:false,deferred:true,owner_notes:unseenNotes,
          guidance:protocol?PROTOCOL_NOTE_GUIDANCE:'New owner notes arrived. Call get with this exact claim_id if your get tool lists that field; otherwise call get for the assignment. This records the current note carrier and supplies revision_seq and kind. Consider the notes, send note_acks if your finish tool lists that field, and finish again.'};
      }
    }
    if(outcome==='blocked'&&!refused) summary=blockedSummary(summary,result);
    if(!refused) summary=Store.summaryWithin(summary,submittedSummary);
    const unread=refused?null:this.unreadRepositoryFinish(id,claim,outcome,worker,summary);
    if(unread) return unread;
    if(!refused) checkBlockedReportReason(outcome,summary);
    // The caller's earlier validation is advisory. The exact attachment must still bind this fresh finish
    // at the transaction cut, including after capture. An already accepted replay never reopens its bytes.
    const attachmentFacts=rows=>rows.map(a=>[a.id,a.request_id,a.claim_id,a.origin_claim_id,a.origin_epoch,
      a.kind,a.path,a.size,a.sha256,a.client_artifact_id??null]);
    let declared;
    try { declared=this.assertSealedArtifacts(id,claimId,replayArtifactIds); }
    catch(error) {
      // An id that names no stored upload at all is an unavailable attachment; a stored one that is not sealed keeps its refusal.
      if(/invalid sealed artifact/.test(error?.message??'')&&replayArtifactIds.some(artifactId=>
        !this.db.prepare('SELECT 1 FROM artifacts WHERE COALESCE(client_artifact_id,id)=? AND request_id=?').get(artifactId,id))) throw finishAttachmentUnavailable();
      throw error;
    }
    const pinned=declared.length ? JSON.stringify(attachmentFacts(declared)) : null;
    if(captureEvidence) {
      const original=replayArtifactIds.length?JSON.stringify(this.finishAttachmentAuthority(id,claimId)):null;
      evidence=captureEvidence();
      if(pinned!==null) {
        let current;
        try { current=JSON.stringify(attachmentFacts(this.assertSealedArtifacts(id,claimId,replayArtifactIds))); }
        catch { throw finishAttachmentUnavailable(); }
        if(current!==pinned)throw finishAttachmentUnavailable();
      }
      if(original!==null) {
        const current=this.assertFinishClaim(id,claimId,subject,worker);
        this.assertMutationConnection(id,current,connectionId);
        if(JSON.stringify(this.finishAttachmentAuthority(id,claimId))!==original) throw finishAttachmentUnavailable();
      }
    }
    // A changed file that the sealed patch leaves out is named where the sender reads the result.
    // A protocol job's result is typed JSON and stays as sent; its evidence names the files.
    const leftOut=this.isProtocolJob(id)?null:patchLeftOutNote(evidence);
    if(leftOut) { result=`${result}\n\n${leftOut}`; evidence={...evidence,patch_left_out_note:leftOut}; }
    // Completion here files the already-tested bytes; it is not adoption,
    // independent verification, or acceptance. Failed worker reports stay failed.
    const replay=evidence?.checked_patch_reapplication;
    if(captureEvidence&&submittedOutcome==='completed'&&outcome==='failed'&&replay?.state==='verified_patch_reapplication_rejected'&&
      replay.base_sha===evidence.base_sha&&replay.diff_sha256===evidence.diff_sha256&&
      evidence.patch_artifact?.artifact_id===replay.artifact_id&&evidence.patch_artifact?.sha256===replay.diff_sha256&&
      this.db.prepare(`SELECT 1 FROM checked_patch_reapplications WHERE request_id=? AND claim_id=? AND
        base_sha=? AND diff_sha256=? AND check_run_id=? AND artifact_id=?`)
        .get(id,claimId,replay.base_sha,replay.diff_sha256,replay.check_run_id,replay.artifact_id)) {
      outcome=submittedOutcome;summary=submittedSummary;
      checkFinishResult(result,summary,{allowExplicitEmpty:false});
    }
    const preparedMaterialization=evidence?.[FINISH_MATERIALIZATION];
    if(preparedMaterialization) {
      evidence={...evidence};
      delete evidence[FINISH_MATERIALIZATION];
    }
    if(hasLocalAttachment(this.db,id)) {
      // The workspace snapshot built the envelope from the bridge's own checkout; a finish without one is refused.
      const envelope=evidence?.[LOCAL_ATTACHMENT_ENVELOPE];
      if(!envelope) assertOrdinaryLocalAttachmentBoundary(this.db,id);
      evidence={...evidence};
      delete evidence[LOCAL_ATTACHMENT_ENVELOPE];
      evidence.local_attachment=this.localAttachmentResults.finish({work:id,claim_id:claim.claim_id,epoch:claim.epoch,
        recipient:this.localAttachmentResults.recipientFor({work:id,claim_id:claim.claim_id,epoch:claim.epoch})},envelope);
    }
    // Once per claim, a decision only the owner can make is a question, not a blocked ending. It comes before the patch check so a patch plus a decision is asked about.
    if(!refused&&outcome==='blocked'&&blockedReportReason(summary)==='needs_decision'&&this.decisionCanBeAsked(id,worker)&&
      !this.db.prepare('SELECT 1 FROM owner_notes WHERE id=?').get(`note_bridge_decision_${claim.claim_id}`)) throw new DecisionQuestionTurnBack();
    // Once per claim, a patch finished as blocked for a caveat is turned back to be filed as completed.
    if(!refused&&sealedPatchBlockedFinish(a.execution_scope,outcome,blockedReportReason(summary),evidence)&&
      !this.db.prepare('SELECT 1 FROM owner_notes WHERE id=?').get(`note_bridge_patch_${claim.claim_id}`)) throw new SealedPatchTurnBack();
    const how=moveWith&&!continuationRow(this.db,id,claimId)&&sameJobAttempts.finishEnds(this.db,id,{outcome,reason:blockedReportReason(summary),failureType,patched:hasSealedWorkspacePatch(evidence)});
    if(how&&sameJobAttempts.mayMove(this,claim,how)) throw new FinishMovesJob(how,summary,result,moveWith);
    const completionWarning=implementationCompletionWarning(a.execution_scope,outcome,evidence);
    if(completionWarning)evidence={...evidence,implementation_completion_warning:completionWarning};
    this.recordClaimDenials(id,`${summary}\n${result}`,worker);
    evidence=associateFinishPatch(evidence,this.db,id,claimId,claim.epoch);
    if(namedFinishPatchDigests!==null) {
      assertNamedFinishPatch(evidence,namedFinishPatchDigests);
      if(evidence) evidence={...evidence,named_finish_patch_digests:namedFinishPatchDigests};
    }
    const paths=this.db.prepare("SELECT json_extract(payload,'$.scope_paths') paths FROM assignments WHERE request_id=?").get(id)?.paths;
    const sealedCandidate=delegatedCandidate(this.db,{requestId:id,claimId,epoch:claim.epoch,evidence,
      scopePaths:scopePathsOrNull(paths)});
    const materialization=a.execution_scope==='implementation' ? bindFinishMaterialization(preparedMaterialization,{
      requestId:id,claimId,epoch:claim.epoch,sealedPatch:sealedCandidate,baseSha:evidence?.base_sha
    }) : null;
    const receipt=materialization?.report_id??`report_${randomUUID()}`, encodedEvidence=evidence?JSON.stringify(evidence):null;
    // Hashes were verified through pinned descriptors during capture. Check
    // those generations again at the report boundary.
    evidence?.[FINISH_ATTACHMENT_COMMIT_FENCE]?.();
    // Authorize and timestamp the report at the insert, after evidence capture.
    const recordedAt=this.nowMs();
    if(this.facadeWithdrawalDue(id,recordedAt)) throw new FacadeFinishCutoff(recordedAt);
    // Preserve the existing typed provider refusal/decision/scope checks above, and the
    // prior safety-language fence. The answer is not permission to try a denied action.
    const safetyWords=/\b(?:safety|policy|prompt.injection|execution.risk|authori[sz]ation|permission denied|not permitted|not authorized|refus(?:e|ed|al))\b/i;
    const ordinaryReason=blockedReportReason(summary);
    if(!refused&&!this.isProtocolJob(id)&&a.execution_scope==='implementation'&&outcome==='blocked'&&
      ordinaryReason==='other'&&!hasSealedWorkspacePatch(evidence)&&!sealedCandidate&&!materialization&&
      !hasLocalAttachment(this.db,id)&&!workerPublished.length&&!safetyWords.test(`${summary}\n${result}`)&&
      keepFinishContinuation(this.db,{id,claim,at:iso(recordedAt),report:{outcome,summary,result,receipt,encodedEvidence,
        label,submittedOutcome,replayArtifactIds,completionWarning}})) {
      const ackResults=noteAcks.length?noteAcksInTransaction(this.db,{requestId:id,claimId,epoch:claim.epoch,status:a.status,live:canAck&&this.liveForNoteAck(id,claimId),at:iso(recordedAt)},noteAcks):null;
      if(ackResults) {
        const kept=continuationRow(this.db,id,claimId);
        this.db.prepare('UPDATE finish_continuations SET report_json=? WHERE request_id=? AND claim_id=?')
          .run(JSON.stringify({...JSON.parse(kept.report_json),ackResults}),id,claimId);
      }
      return {request_id:id,status:'claimed',terminal:false,deferred:true,reason:'unfinished_implementation',guidance:TIME_CONTINUATION_REPLY};
    }
    return this.fileOrdinaryFinish({id,claimId,claim,a,outcome,summary,result,receipt,encodedEvidence,worker,label,recordedAt,
      noteAcks,canAck,workerPublished,subject,evidence,sealedCandidate,materialization,submittedOutcome,replayArtifactIds,completionWarning,unclear});
  }

  // A later turn can replace the claim row without making a report. Its predecessor's release receipt
  // still identifies the exact worker, subject and epoch that supplied the saved explanation.
  fileExpiredContinuation(id) {
    const saved=continuationRow(this.db,id);
    if(saved?.state!=='continued'||this.stopUnprovedHold(id,saved.claim_id)||openPark(this.db,id))return false;
    const claim=this.db.prepare('SELECT * FROM claims WHERE request_id=? AND claim_id=?').get(id,saved.claim_id)??
      this.db.prepare(`SELECT request_id,claim_id,epoch,subject,worker FROM voluntary_release_receipts
        WHERE request_id=? AND claim_id=? AND epoch=? AND worker=?`).get(id,saved.claim_id,saved.epoch,saved.worker);
    const filed=claim&&this.fileSavedFinish(id,claim,saved);
    if(!filed)return false;
    this.afterCommit(()=>this.onSystemTerminal?.(id,filed.receipt_id,'kept_blocked_finish'));
    return true;
  }
  fileSavedFinish(id,claim,saved) {
    if(!this.db.isTransaction)throw new Error('saved finish requires a transaction');
    const a=this.db.prepare("SELECT status,cancelled_reason,payload,json_extract(payload,'$.execution_scope') execution_scope FROM assignments WHERE request_id=?").get(id);
    if(!a||!['claimed','queued'].includes(a.status)||this.facadeWithdrawalDue(id,this.nowMs())||jobDeletion(this.db,id)||
      !this.mayAct(claim.worker,id)||saved.claim_id!==claim.claim_id||saved.epoch!==claim.epoch||
      this.db.prepare('SELECT 1 FROM reports WHERE request_id=?').get(id))return null;
    const body=JSON.parse(saved.report_json);
    const evidence=body.encodedEvidence?JSON.parse(body.encodedEvidence):null;
    if(body.outcome!=='blocked'||hasSealedWorkspacePatch(evidence))throw new Error('invalid saved blocked finish');
    return this.fileOrdinaryFinish({...body,id,claimId:claim.claim_id,claim,a,worker:claim.worker,subject:claim.subject,evidence,
      recordedAt:this.nowMs(),workerPublished:[],sealedCandidate:null,materialization:null,unclear:false});
  }
  fileOrdinaryFinish({id,claimId,claim,a,outcome,summary,result,receipt,encodedEvidence,worker,label,recordedAt,
    ackResults=null,noteAcks=[],canAck=false,workerPublished,subject,evidence,sealedCandidate,materialization,submittedOutcome,replayArtifactIds,completionWarning,unclear}) {
    if(!this.db.isTransaction)throw new Error('ordinary finish requires a transaction');
    this.db.prepare('INSERT INTO reports(request_id,claim_id,outcome,summary,result,receipt_id,created_at,late,workspace_evidence,worker,failure_type) VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(id,claimId,outcome,summary,result,receipt,iso(recordedAt),0,encodedEvidence,worker,label);
    dropFinishContinuations(this.db,id);
    sameJobAttempts.settleTerminal(this,id);
    if(noteAcks.length)ackResults=noteAcksInTransaction(this.db,{requestId:id,claimId,epoch:claim.epoch,status:a.status,live:canAck&&this.liveForNoteAck(id,claimId),at:iso(recordedAt)},noteAcks);
    if(ackResults)this.db.prepare('INSERT INTO note_finish_ack_results(receipt_id,ack_results) VALUES(?,?)').run(receipt,JSON.stringify(ackResults));
    this.insertWorkerPublished(id,claimId,workerPublished);
    // completed means the worker filed its terminal report; acceptance is only ever the owner's accept event.
    this.lifecycle(id,'completed',`worker:${subject}`,`outcome=${outcome}`,claim);
    if(outcome==='blocked') this.lifecycle(id,'blocked',`worker:${subject}`,null,claim);
    this.retireOpenQuestionsInTransaction(id,iso(recordedAt),'finished');
    this.db.prepare("UPDATE assignments SET status='finished' WHERE request_id=?").run(id);
    declareOrdinaryRetentionInTransaction(this,id,recordedAt);
    this.db.prepare("UPDATE watches SET state='suppressed',updated_at=? WHERE request_id=? AND state IN ('armed','fired')").run(this.stamp(),id);
    this.db.prepare("UPDATE notifications SET state='suppressed',last_error='result superseded watch' WHERE request_id=? AND kind='watch' AND state IN ('pending','failed')").run(id);
    this.suppressFinishedQuestions(id);
    const notificationId=`evt_${randomUUID()}`;
    this.db.prepare('INSERT INTO notifications(id,kind,request_id,created_at) VALUES(?,?,?,?)').run(notificationId,this.deliveryKind(id,'t3'),id,this.stamp());
    recordDelegatedResult(this.db,{requestId:id,receipt,notificationId,at:iso(recordedAt),outcome,
      reason:blockedReportReason(summary),implementation:a.execution_scope==='implementation',evidence,sealedCandidate,
      materializedCandidate:materialization?.candidate,authority:sealedCandidate?this.delegatedLandingAuthority(id):null,
      readLandingProof:this.readDelegatedLandingProof,replay:{outcome:submittedOutcome,attachmentSet:canonicalFinishAttachments(replayArtifactIds)}});
    recordDelegatedReceipts(this.db,{reportId:receipt,requestId:id,claimId,epoch:claim.epoch,
      notificationId,at:iso(recordedAt),candidate:sealedCandidate});
    this.updatePickupClock(claim.worker);
    this.laneFreed();
    return {...(ackResults?{ack_results:ackResults}:{}),...(completionWarning?{completion_warning:completionWarning}:{}),
      ...(unclear&&!hasSealedWorkspacePatch(evidence)?{next_time:sameJobAttempts.MISSING_TOOL_RELEASE}:{}),receipt_id:receipt,request_id:id,duplicate:false,late:false,...Store.resultAuthority(false),...(outcome==='completed'&&!completionWarning?workFolderCleanup(id,a.execution_scope):{}),...this.nextQueued(this.freeLanes(claim.subject,claim.worker),id,worker,{generation:claimGeneration(claim)})};
  }
  armFacadeWithdrawal(id, intent) {
    return this.transaction(() => {
      this.assertProtocolAvailable(id);
      const assignment = this.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(id);
      if (!assignment) throw new Error('assignment not found');
      const priorKeep=this.facadeKeepReceipt(id,intent);
      if(priorKeep) return {not_before:priorKeep.due_ms,kept:true};
      const due = this.nowMs()+FACADE_GRACE_MS;
      this.db.prepare(`INSERT INTO facade_withdrawals(request_id,intent,due_ms)
        VALUES(?,?,?) ON CONFLICT(request_id) DO NOTHING`).run(id,intent,due);
      const record = this.db.prepare('SELECT intent,due_ms FROM facade_withdrawals WHERE request_id=?').get(id);
      if (record.intent!==intent) throw new Error('another withdrawal is already pending');
      if(this.db.prepare('DELETE FROM admission_reservations WHERE request_id=?').run(id).changes>0) this.laneFreed();
      return {not_before:record.due_ms};
    });
  }
  facadeKeepReceipt(id, intent) {
    return this.db.prepare('SELECT due_ms FROM facade_withdrawal_keeps WHERE request_id=? AND intent=?').get(id,intent);
  }
  facadeWithdrawalBeforeAdmission(id,intent,action,token) {
    // This can affect only an eventual admission carrying the same owner capability.
    const ownerHash=hash(token),now=this.nowMs();
    return this.transaction(()=>{
      if(action==='arm') {
        this.db.prepare('DELETE FROM facade_withdrawal_admissions WHERE expires_ms<=?').run(now);
        const exists=this.db.prepare('SELECT 1 FROM facade_withdrawal_admissions WHERE request_id=? AND owner_hash=?').get(id,ownerHash);
        if(!exists && this.db.prepare('SELECT count(*) AS n FROM facade_withdrawal_admissions').get().n>=1024)
          throw new Error('too many cancellations awaiting admission');
        this.db.prepare(`INSERT INTO facade_withdrawal_admissions(request_id,owner_hash,intent,due_ms,expires_ms)
          VALUES(?,?,?,?,?) ON CONFLICT(request_id,owner_hash) DO NOTHING`).run(id,ownerHash,intent,now+FACADE_GRACE_MS,now+FACADE_PENDING_GRACE_TTL);
      }
      const row=this.db.prepare(`SELECT intent,due_ms,kept FROM facade_withdrawal_admissions
        WHERE request_id=? AND owner_hash=? AND expires_ms>?`).get(id,ownerHash,now);
      if(action==='arm') {
        if(row.intent!==intent) throw new Error('another withdrawal is already pending');
        return {not_before:row.due_ms,...(row.kept?{kept:true}:{})};
      }
      if(!row || row.intent!==intent) return {kept:false};
      if(row.kept || action!=='keep' || row.due_ms<=now) return {kept:!!row.kept};
      this.db.prepare('UPDATE facade_withdrawal_admissions SET kept=1 WHERE request_id=? AND owner_hash=?').run(id,ownerHash);
      return {kept:true};
    });
  }
  keepFacadeWork(id, intent) {
    return this.transaction(() => {
      if(this.facadeKeepReceipt(id,intent)) return {kept:true};
      const removed = this.db.prepare('DELETE FROM facade_withdrawals WHERE request_id=? AND intent=? AND due_ms>? RETURNING due_ms')
        .get(id,intent,this.nowMs());
      if(!removed) return {kept:false};
      this.db.prepare('INSERT INTO facade_withdrawal_keeps(request_id,intent,due_ms) VALUES(?,?,?)')
        .run(id,intent,removed.due_ms);
      return {kept:true};
    });
  }
  dueFacadeWithdrawals() {
    return this.db.prepare('SELECT request_id FROM facade_withdrawals WHERE due_ms<=? ORDER BY due_ms,request_id LIMIT 100')
      .all(this.nowMs()).map(row=>row.request_id);
  }
  applyFacadeWithdrawal(id) {
    if(!this.facadeWithdrawalDue(id,this.nowMs())) return false;
    return this.transaction(()=>this.applyFacadeWithdrawalInTransaction(id));
  }
  facadeWithdrawalDue(id, at) {
    return !!this.db.prepare('SELECT 1 FROM facade_withdrawals WHERE request_id=? AND due_ms<=?').get(id,at);
  }
  applyFacadeWithdrawalInTransaction(id,at=this.nowMs()) {
    if(!this.facadeWithdrawalDue(id,at)) return false;
    const row = this.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(id);
    const withdrew = row && ['queued','claimed'].includes(row.status);
    if (withdrew) {
      this.assertProtocolAvailable(id);
      const reason = 'facade_cancelled';
      this.cancelInTransaction(id,reason);
      if (this.isProtocolJob(id)) this.protocolEventInTransaction(id,'cancelled',{reason});
    }
    this.db.prepare('DELETE FROM facade_withdrawals WHERE request_id=?').run(id);
    return !!withdrew;
  }
  // Whether the sender cancelled this job while it was with this worker, from the recorded actor of the cancellation and
  // never from the words of its reason. A job that Dalan stopped, that another job replaced, whose relationship ended or that
  // had passed on answers false: a runner deletes a job's folder only on a true.
  cancelledBySender(id,subject,worker) {
    return !!this.db.prepare(`SELECT 1 FROM assignments a JOIN claims c USING(request_id)
      WHERE a.request_id=? AND a.status='cancelled' AND a.target_worker=? AND c.worker=? AND c.subject=?
      AND COALESCE(a.cancelled_reason,'') NOT IN ('revised','superseded','requester_authority_revoked')
      AND EXISTS(SELECT 1 FROM lifecycle_events e WHERE e.request_id=a.request_id AND e.type='cancelled' AND e.actor='owner')`).get(id,worker,worker,subject);
  }
  cancel(id,reason=null,ctx=null,ownerToken=null) {
    const workCancelled=this.pullQueue.cancel(id,reason)??cancelHeld(this,id,reason);if(workCancelled)return workCancelled;
    return this.isProtocolJob(id)?cancelProtocolJob(this,id,reason,ownerToken,ctx):this.transaction(()=>this.cancelInTransaction(id,reason));
  }
  cancelInTransaction(id,reason=null,actor='owner',{evenWhileSending=false}={}) {
    if(!this.db.isTransaction)protocolError('transaction_required');
    const a=this.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(id); if(!a) throw new Error('assignment not found'); if(a.status==='finished') throw new Error('already finished');
    if(a.status!=='cancelled') {
      if(!evenWhileSending) this.assertNoUncertainDelivery(id);
      const released=this.db.prepare('DELETE FROM admission_reservations WHERE request_id=?').run(id).changes>0;
      const at=this.stamp();
      this.retireOpenQuestionsInTransaction(id,at);
      dropFinishContinuations(this.db,id);
      // v3 Amendment 6 item 3: a cancel is a stop request, which never frees a lane by itself. It fences the run's epoch, so the
      // lane is freed on that basis when the job has no outside effect (recorded with its residual); otherwise the run is
      // held, and the open hold keeps charging the lane (chargesWithoutStopProof) until stop proof or retirement.
      let charged=false;
      if(a.status==='claimed') {
        const run=this.db.prepare("SELECT * FROM claims WHERE request_id=? AND state='active'").get(id), why=`cancelled: ${reason??'no reason'}`;
        if(run&&this.stopUnprovedHold(id,run.claim_id)) charged=true;
        else if(run&&this.expiredEpochReleasable(run)) this.recordFencedRecovery(run,why,actor);
        else if(run) { this.holdStopUnprovedInTransaction(run,why); charged=true; }
      }
      // Wake waiting workers only for a lane this cancel really frees.
      if((a.status==='claimed'&&!charged)||released) this.laneFreed();
      this.db.prepare("UPDATE assignments SET status='cancelled',cancelled_at=?,cancelled_reason=? WHERE request_id=?").run(at,reason,id);
      this.deadlines.closePickup(id,'cancelled',at);
      if(a.status==='claimed') {
        const worker=this.db.prepare('SELECT worker FROM claims WHERE request_id=?').get(id)?.worker;
        if(worker)this.updatePickupClock(worker);
      }
      this.lifecycle(id,'withdraw_work',actor,reason,undefined,{scope:`job:${id}`,outcome:'done'});
      this.lifecycle(id,'cancelled',actor,reason);
      sameJobAttempts.settleTerminal(this,id);
      this.db.prepare("UPDATE notifications SET state='suppressed' WHERE request_id=? AND state IN ('pending','failed','waiting')").run(id);
      this.db.prepare("UPDATE watches SET state='suppressed',updated_at=? WHERE request_id=? AND state IN ('armed','fired')").run(this.stamp(),id);
    }
    return {request_id:id,status:'cancelled',cancellation_requested:true,authority_revoked:true,
      ...this.sandboxStop(id,true),stop_report:this.stopReport(id,a.status)};
  }
  // Plain words for what a cancel did and did not stop, from the state the job was in when it was cancelled.
  stopReport(id,was) {
    if(was==='cancelled') return 'Already cancelled earlier; this call changed nothing.';
    if(was==='queued'&&!this.db.prepare('SELECT 1 FROM claims WHERE request_id=?').get(id)) return 'Stopped: the job was still queued and no worker had started it, so nothing was running. It will not be picked up.';
    const box=this.sandboxStop(id,true).sandbox_stop;
    const bridge=box.reason==='verified'?`Bridge side: ${box.host_sandboxes} host sandbox check${box.host_sandboxes===1?'':'s'} stopped and verified.`
      :box.reason==='no_host_sandbox_ran'?'Bridge side: no host sandbox ran for this job, so there was nothing to stop here.'
      :`Bridge side: ${box.unverified.length} host sandbox check${box.unverified.length===1?'':'s'} not verified stopped.`;
    const held=this.db.prepare('SELECT * FROM stop_unproved_holds WHERE request_id=? AND resolved_at IS NULL').all(id);
    const capacity=!held.length?'':held.every(h=>this.heldLaneFreesAlone(h))?" The lane remains charged until that claim's lease is over.":' The lane remains charged while the stop is unverified.';
    return `Withdrawn: the job no longer has authority. ${bridge} Not stopped: the worker's own compute. A hosted agent may keep thinking until its next call; that call is refused. Only a bounded report from the still-authorized original holder can be kept as audit evidence, not a result.${capacity}`;
  }
  // Cancel only while the row is still queued, in one transaction, so a claim cannot slip in between a check and the cancel.
  // Returns the resulting state either way: cancelled:true when this call cancelled it, false when it was already claimed,
  // finished or cancelled (the status then says which). A claimed row keeps running; nothing is revoked.
  offerView(id) {
    const row=this.db.prepare('SELECT status,target_worker FROM assignments WHERE request_id=?').get(id);
    if(!row||this.isProtocolJob(id)||this.pullQueue.row(id))return null;
    if(row.status==='queued') {
      const prior=this.db.prepare('SELECT claimed_at FROM claims WHERE request_id=?').get(id);
      if(prior)return {state:'queued',started_at:null,previous_acceptance_at:prior.claimed_at};
      const reservation=this.admissionReservation(row.target_worker);
      if(reservation?.request_id===id&&this.admissionOpen()&&!this.paused()&&!this.holdingBreak(row.target_worker)&&
         !this.capacityHoldUntil(row.target_worker)&&!this.db.prepare('SELECT 1 FROM facade_withdrawals WHERE request_id=?').get(id))
        return {state:'reserved',reserved_until:reservation.expires_at,started_at:null};
      return {state:'queued',started_at:null};
    }
    if(row.status!=='claimed')return {state:'terminal',status:row.status};
    const claim=this.db.prepare("SELECT * FROM claims WHERE request_id=? AND state='active'").get(id);
    if(!claim||this.leaseExpired(claim)) return {state:'unresolved',status:'claimed',started_at:null};
    const start=this.db.prepare('SELECT at FROM offer_start_evidence WHERE request_id=? AND epoch=?').get(id,claim.epoch);
    return {state:start?'started':'accepted',claim_epoch:claim.epoch,accepted_at:claim.claimed_at,
      started_at:start?.at??null,...(start?{start_source:'successful_fenced_workspace_operation'}:{})};
  }
  // Only an authenticated owner read projects this durable disposition.
  // A generic cancelled row or an unsuccessful keyed withdrawal is not proof.
  ownerOfferView(id) {
    const offer=this.offerView(id);
    if(offer?.state!=='terminal'||offer.status!=='cancelled') return offer;
    const row=this.db.prepare(`SELECT r.receipt FROM offer_withdraw_receipts r
      JOIN assignments a ON a.request_id=r.request_id AND a.owner_hash=r.owner_digest
      WHERE r.request_id=?`).get(id);
    const receipt=row?JSON.parse(row.receipt):null;
    return receipt?.request_id===id&&receipt.status==='cancelled'&&receipt.cancelled===true&&
      receipt.disposition==='withdrawn_while_queued'
      ?{...offer,withdrawal_disposition:'withdrawn_while_queued'}:offer;
  }
  cancelIfQueued(id,{key,owner}={}) { return this.transaction(() => {
    if(key===undefined)return this.cancelIfQueuedInTransaction(id);
    this.owner(id,owner);
    if(typeof key!=='string'||!key||key.length>128)throw new Error('invalid withdrawal command key');
    if(this.isProtocolJob(id)||this.pullQueue.row(id))throw new Error('keyed offer withdrawal requires an ordinary assignment');
    const prior=this.db.prepare('SELECT * FROM offer_withdraw_receipts WHERE request_id=?').get(id);
    // Bind the receipt to the stored owner, not the presented derivation, so a
    // replay from another lane of the same owner returns the same receipt.
    const keyDigest=hash(key), ownerDigest=this.db.prepare('SELECT owner_hash FROM assignments WHERE request_id=?').get(id).owner_hash;
    if(prior) {
      if(prior.key_digest!==keyDigest||prior.owner_digest!==ownerDigest)
        throw Object.assign(new Error('KEY_CONFLICT: withdrawal key changed'),{code:'withdrawal_key_conflict'});
      return JSON.parse(prior.receipt);
    }
    const view=this.offerView(id);
    // A claim can end and release its lane without proving the worker stopped.
    const requeuedAfterAcceptance=view?.previous_acceptance_at!=null;
    const result=requeuedAfterAcceptance
      ?{request_id:id,status:'queued',cancelled:false}
      :this.cancelIfQueuedInTransaction(id);
    const disposition=result.cancelled?'withdrawn_while_queued':
      view?.state==='accepted'||view?.state==='started'||requeuedAfterAcceptance?'already_accepted':
      view?.state==='unresolved'?'acceptance_unresolved':'already_terminal';
    const receipt={...result,disposition,offer_at_decision:view};
    this.db.prepare('INSERT INTO offer_withdraw_receipts VALUES(?,?,?,?)')
      .run(id,keyDigest,ownerDigest,JSON.stringify(receipt));
    return receipt;
  }); }
  // Owner removed a worker (v3 W6.1 revocation): every job still queued for it settles `worker_authority_revoked`, through the
  // same cancel path as an owner cancel but with actor system, so the requester reads the reason. Pass `worker` for one removed
  // name, or `keep` (the loaded worker names) to settle queued jobs bound to any name not in it. A job that name has already
  // claimed is fenced the same way (W6.1: in-flight revoke fences the claim's mediated rights): its status becomes cancelled, so every
  // later call on that claim is refused as assignment_cancelled. cancelInTransaction decides the lane, per Amendment 6: the fence
  // is never stop evidence, so a job with outside effects is held and keeps charging its lane until stop proof or retirement.
  // Finished jobs are not touched, so a result committed before the removal stays the original result.
  // Returns the settled (queued) request ids; settleRevokedWorkerJobsReport also returns the fenced (claimed) ids and the held jobs.
  settleRevokedWorkerJobs(scope) { return this.settleRevokedWorkerJobsReport(scope).settled; }
  // Each job settles in its own transaction. A job whose cancel throws stays as it was (a queued job cannot be claimed, since its
  // worker is gone; a claimed job's claim is still the only run) and is returned in `held` with its status and the error, so one
  // bad row can neither undo the others nor stop a boot. Ending again, or the next boot, retries a held job.
  settleRevokedWorkerJobsReport({worker,keep}) {
    const gone=name=>worker!==undefined?name===worker:!keep.includes(name);
    this.transaction(()=>{
      const selected=worker!==undefined?'target_worker=?':
        keep.length?`target_worker NOT IN (${keep.map(()=>'?').join(',')})`:'1';
      this.db.prepare(`INSERT OR IGNORE INTO worker_authority_fences(request_id,worker,revoked_at)
        SELECT request_id,target_worker,? FROM assignments WHERE target_worker IS NOT NULL AND ${selected}`)
        .run(this.stamp(),...(worker!==undefined?[worker]:keep));
    });
    const queued=this.db.prepare("SELECT request_id,target_worker AS worker FROM assignments WHERE status='queued' AND target_worker IS NOT NULL").all()
      .filter(row=>gone(row.worker));
    const claimed=this.db.prepare("SELECT a.request_id,c.worker FROM assignments a JOIN claims c USING(request_id) WHERE a.status='claimed' AND c.worker IS NOT NULL").all()
      .filter(row=>gone(row.worker));
    const settled=[], fenced=[], held=[];
    for(const [status,rows,done] of [['queued',queued,settled],['claimed',claimed,fenced]]) for(const {request_id,worker:name} of rows) {
      try {
        // A job that finished or was cancelled since the scan is not this sweep's to settle. A protocol job also records its
        // cancelled event, as every other system cancel does, so a requester waiting on that job is told it ended.
        const moved=this.transaction(()=>{
          if(this.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(request_id)?.status!==status) return true;
          const reason='worker_authority_revoked';
          this.cancelInTransaction(request_id,reason,'system');
          if(this.isProtocolJob(request_id)) this.protocolEventInTransaction(request_id,'cancelled',{reason});
          return false;
        });
        if(!moved) done.push(request_id);
      }
      catch(error) { held.push({request_id,worker:name,status,error:String(error?.message??error).slice(0,300)}); }
    }
    return {settled,fenced,held};
  }
  cancelIfQueuedInTransaction(id) {
    if(!this.db.isTransaction)throw new Error('transaction_required');
    const pendingWork=this.pullQueue.row(id);
    if(pendingWork&&!pendingWork.child_request_id) {const status=this.pullQueue.project(pendingWork).status;if(status!=='queued')return {request_id:id,status,cancelled:false};return {...this.pullQueue.cancel(id),cancelled:true};}
    this.assertProtocolAvailable(id);
    if(this.isProtocolJob(id)) throw new Error('protocol jobs require keyed /cancel with command_key and expected_revision');
    const a=this.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(id); if(!a) throw new Error('assignment not found');
    if(a.status!=='queued') return {request_id:id,status:a.status,cancelled:false};
    if(this.db.prepare('DELETE FROM admission_reservations WHERE request_id=?').run(id).changes>0) this.laneFreed();
    this.db.prepare("UPDATE assignments SET status='cancelled',cancelled_at=? WHERE request_id=? AND status='queued'").run(this.stamp(),id);
    dropFinishContinuations(this.db,id);
    this.retireOpenQuestionsInTransaction(id,this.stamp());
    this.lifecycle(id,'withdraw_work','owner',null,undefined,{scope:`job:${id}`,outcome:'done'});
    this.lifecycle(id,'cancelled','owner');
    sameJobAttempts.settleTerminal(this,id);
    this.db.prepare("UPDATE notifications SET state='suppressed' WHERE request_id=? AND state IN ('pending','failed','waiting')").run(id);
    this.db.prepare("UPDATE watches SET state='suppressed',updated_at=? WHERE request_id=? AND state IN ('armed','fired')").run(this.stamp(),id);
    return {request_id:id,status:'cancelled',cancelled:true};
  }
  // Lease sweep: a claim whose lease ran out with no claim activity is abandoned (actor system, reason lease_expired) through the
  // same path as `dalan abandon`, so the row is requeued and its lane is free at once. Before this, an expired lease only
  // let another claimant take the item over, and a dead claim held its lane for as long as nobody did. A usage break neither holds
  // the sweep nor moves a deadline: only the claimant's own activity extends a lease. After a bridge start, a claim whose last activity came before the start is not swept
  // before the start plus that claim's own lease (lease_ms), the full lease a restart would have given it (or the shorter worker_post_start_hold_ms of its worker), so a deadline that
  // passed while the bridge was down or draining does not requeue work the worker may still be running. A claim touched since
  // the start has no grace. A claim with an uncertain delivery waits for reconcile.
  // Returns the abandoned request ids.
  sweepStaleLeases(limit=20,{handoffsOnly=false,worker=null}={}) {
    const done=[];
    // v3 W1.3: an untrusted clock freezes release; nothing expires early and nothing is resurrected.
    if(!this.clockAllowsRelease()) return done;
    if(!handoffsOnly){this.sweepQueuedFencedCap(limit);this.sweepCancelledHolds(limit);sameJobAttempts.retryAfterChecks(this,limit);sameJobAttempts.noticeUnclaimed(this,limit);}
    const eligible=c=>!this.heldAfterStart(c,c.handoff_pending)
      &&(this.fenceReleases(c)||!this.stopUnprovedHold(c.request_id,c.claim_id))&&this.leaseExpired(c);
    let stale;
    if(handoffsOnly) {
      // The worker-scoped path keeps its exact existing search and is never moved
      // ahead or behind by the ordinary maintenance cursor.
      stale=this.db.prepare(`SELECT c.*,COALESCE(c.last_claim_activity_at,c.claimed_at) activity,
        p.request_id IS NOT NULL AS handoff_pending FROM assignments a CROSS JOIN claims c USING(request_id)
        LEFT JOIN pending_handoff_starts p ON p.request_id=c.request_id AND p.claim_id=c.claim_id AND p.epoch=c.epoch
        WHERE a.status='claimed' AND c.state='active' AND (p.request_id IS NOT NULL OR c.run_cap_deadline_at IS NOT NULL) AND c.worker=?`)
        .all(worker).filter(c=>c.handoff_pending||this.workerRunCapEnded(c))
        .filter(eligible).sort((a,b)=>a.activity<b.activity?-1:1).slice(0,limit);
    } else {
      if(limit<=0)return done;
      // Start from the open jobs: a finished job keeps its claim row in state 'active', and a walk over those rows reached a
      // worker that had gone silent only after minutes on an installation with a long history.
      const size=64;
      const state=this.staleLeaseScan;
      const through=state?.through??this.db.prepare(`SELECT COALESCE(c.last_claim_activity_at,c.claimed_at) AS activity,c.claim_id
        FROM assignments a CROSS JOIN claims c USING(request_id) WHERE a.status='claimed' AND c.state='active'
        ORDER BY COALESCE(c.last_claim_activity_at,c.claimed_at) DESC,c.claim_id DESC LIMIT 1`).get();
      const after=state?.after??{activity:'',claim_id:''};
      const rows=through?this.db.prepare(`SELECT c.*,COALESCE(c.last_claim_activity_at,c.claimed_at) AS activity
        FROM assignments a CROSS JOIN claims c USING(request_id) WHERE a.status='claimed' AND c.state='active'
          AND (COALESCE(c.last_claim_activity_at,c.claimed_at),c.claim_id)>(?,?) AND COALESCE(c.last_claim_activity_at,c.claimed_at)<=?
        ORDER BY COALESCE(c.last_claim_activity_at,c.claimed_at),c.claim_id LIMIT ?`).all(after.activity,after.claim_id,through.activity,size):[];
      const handoff=this.db.prepare("SELECT 1 FROM pending_handoff_starts WHERE request_id=? AND claim_id=? AND epoch=?");
      stale=[];
      let last=null, wrapped=rows.length<size;
      for(const c of rows) {
        if(c.activity===through.activity&&c.claim_id>through.claim_id) { wrapped=true; break; }
        last={activity:c.activity,claim_id:c.claim_id};
        c.handoff_pending=Boolean(handoff.get(c.request_id,c.claim_id,c.epoch));
        if(eligible(c)) stale.push(c);
        if(stale.length>=limit) {wrapped=false;break;}
      }
      // This is intentionally a process hint, never a claim or persisted result.
      // A pass wraps at its original high-water; new rows cannot extend the pass.
      // Reopening can only restart discovery from the oldest candidate.
      this.staleLeaseScan=last&&!wrapped&&!(last.activity===through.activity&&last.claim_id===through.claim_id)?
        {after:last,through}:null;
    }
    // Held ids ride along unenumerated, so callers comparing the abandoned ids are unchanged.
    Object.defineProperty(done,'held',{value:[]});
    for(const c of stale) {
      const {request_id}=c;
      try {
        sameJobAttempts.copyForMove(this,request_id);
        const result=this.abandon(request_id,leaseExpiry(c));
        if(result?.stop_unproved) done.held.push(request_id);
        else if(result) done.push(request_id);
      }
      catch(e) { if(!/uncertain_delivery|no active claim|terminal/.test(e.message)) throw e; }
    }
    return done;
  }
  // Expiry sweep: queued rows whose preparation expired (valid_until <= now). A learned (queue_p90) row with requeue
  // budget left and a computable fresh deadline is requeued, not cancelled: it stays queued with a freshly computed
  // defaultValidUntil for its worker/kind, expiry_requeues incremented, and a lifecycle 'queued' event (actor system, reason
  // expired_requeued). The fresh deadline never passes created_at + QUEUE_WINDOW.maxMs (12 h): it is clamped to that cap,
  // and a row with less than QUEUE_WINDOW.minMs left before the cap is cancelled instead. Rows with no computable fresh deadline (insufficient history), with
  // expiry_requeues >= 2, and every requester-deadline row are cancelled as before: cancelled_reason 'expired', a lifecycle
  // 'cancelled' event (reason 'expired'), and pending events and watches suppressed as cancel does. Claimed rows are never
  // touched; rows without valid_until never match. Bounded and indexed, so the maintenance tick can run it while delivery is
  // paused. Returns the cancelled request ids, with the requeued ids on the returned array's `requeued` property for the
  // request log.
  sweepExpired(limit=100) { return this.transaction(() => {
    const at=this.stamp(), nowMs=this.nowMs(), rows=this.db.prepare(`SELECT a.request_id,a.valid_until_source,a.expiry_requeues,a.created_at,a.target_worker,${queueKindSql} kind FROM assignments a WHERE status='queued' AND NOT ${OPEN_PARK_SQL('a')} AND ${expired(nowMs,'a')} ORDER BY valid_until LIMIT ?`).all(limit);
    const cancelled=[], requeued=[];
    for(const row of rows) {
      this.deadlines.closePickup(row.request_id,'expired',at);
      if(row.valid_until_source==='queue_p90'&&(row.expiry_requeues??0)<2) {
        const fresh=this.defaultValidUntil(row.target_worker,row.kind), capMs=Date.parse(row.created_at)+QUEUE_WINDOW.maxMs;
        if(fresh.valid_until&&capMs-nowMs>=QUEUE_WINDOW.minMs) {
          const next=iso(Math.min(Date.parse(fresh.valid_until),capMs));
          this.db.prepare("UPDATE assignments SET valid_until=?,expiry_requeues=COALESCE(expiry_requeues,0)+1,skipped_at=NULL,passed_over=0,eligible_since=NULL,listed_count=0,last_listed_at=NULL WHERE request_id=? AND status='queued'").run(next,row.request_id);
          this.lifecycle(row.request_id,'queued','system','expired_requeued',null);
          requeued.push(row.request_id);
          continue;
        }
      }
      if(this.fileExpiredContinuation(row.request_id))continue;
      this.db.prepare("UPDATE assignments SET status='cancelled',cancelled_at=?,cancelled_reason='expired' WHERE request_id=? AND status='queued'").run(at,row.request_id);
      dropFinishContinuations(this.db,row.request_id);
      this.lifecycle(row.request_id,'cancelled','system','expired',null);
      sameJobAttempts.settleTerminal(this,row.request_id);
      this.db.prepare("UPDATE notifications SET state='suppressed',last_error='assignment expired' WHERE request_id=? AND state IN ('pending','failed','waiting')").run(row.request_id);
      this.db.prepare("UPDATE watches SET state='suppressed',updated_at=? WHERE request_id=? AND state IN ('armed','fired')").run(at,row.request_id);
      cancelled.push(row.request_id);
    }
    cancelled.push(...this.pullQueue.sweepExpired(Math.max(0,limit-rows.length)));
    cancelled.requeued=requeued;
    return cancelled;
  }); }
  // Skip expiry sweep: a queued worker assignment that the worker has passed over for skipExpireMs (skipped_at old enough) and
  // at least SKIP_AFTER_PASSED times is cancelled with cancelled_reason 'skipped_by_worker', so its sender sees the cancellation.
  // Queued rows for target_worker 'dot' only; claimed rows are never touched. This maintenance runs while delivery is paused.
  // Returns the ids.
  sweepSkipped(limit=100) {
    if(!this.workers.legacy) return [];
    return this.transaction(() => {
    const at=this.stamp(), due=iso(this.nowMs()-this.skipExpireMs);
    const ids=this.db.prepare(`SELECT request_id FROM assignments WHERE status='queued' AND target_worker='dot' AND skipped_at IS NOT NULL AND skipped_at<=? AND passed_over>=? AND NOT ${OPEN_PARK_SQL('assignments')} ORDER BY skipped_at LIMIT ?`).all(due,SKIP_AFTER_PASSED,limit).map(r=>r.request_id);
    for(const id of ids) {
      this.db.prepare("UPDATE assignments SET status='cancelled',cancelled_at=?,cancelled_reason='skipped_by_worker' WHERE request_id=? AND status='queued'").run(at,id);
      dropFinishContinuations(this.db,id);
      this.lifecycle(id,'cancelled','system','skipped_by_worker',null);
      sameJobAttempts.settleTerminal(this,id);
      this.db.prepare("UPDATE notifications SET state='suppressed',last_error='skipped by worker' WHERE request_id=? AND state IN ('pending','failed','waiting')").run(id);
      this.db.prepare("UPDATE watches SET state='suppressed',updated_at=? WHERE request_id=? AND state IN ('armed','fired')").run(at,id);
    }
    return ids;
  }); }
  // Refresh or cancel an expired preparation before PR preflight; a bounded sweep may leave it expired and queued.
  refuseExpired(id) {
    const read=()=>this.db.prepare(`SELECT status,valid_until,valid_until_source,expiry_requeues,cancelled_at,cancelled_reason,${expired(this.nowMs())} expired FROM assignments WHERE request_id=?`).get(id);
    let a=read();
    if(a?.status==='queued'&&a.expired) { this.sweepExpired(); a=read(); }
    if(!a) return;
    if(a.cancelled_at&&a.cancelled_reason==='expired') throw new Error(expiredError(a.valid_until,{cancelled:true}));
    if(a.status==='queued'&&a.expired) throw new Error(expiredError(a.valid_until,{requeue:a.valid_until_source==='queue_p90'&&(a.expiry_requeues??0)<2}));
  }
  // Queued rows past valid_until, or protocol rows past their retention, that a bounded sweep has not reached yet.
  queuedExpired(worker=null) {
    const row=this.db.prepare(`SELECT count(*) n,min(valid_until) oldest FROM assignments WHERE status='queued' AND NOT (${live(this.nowMs())}) AND (? IS NULL OR target_worker=?)`).get(worker,worker);
    return {count:row.n,oldest_expired_at:row.oldest??null};
  }
  // Queued rows previously requeued after a preparation expiry (expiry_requeues > 0) that are still queued, with the oldest
  // current deadline among them. Reported as queued_expired_requeued next to queued_expired in status --json.
  queuedExpiredRequeued(worker=null) {
    const row=this.db.prepare(`SELECT count(*) n,min(valid_until) oldest FROM assignments WHERE status='queued' AND COALESCE(expiry_requeues,0)>0 AND (? IS NULL OR target_worker=?)`).get(worker,worker);
    return {count:row.n,oldest_valid_until:row.oldest??null};
  }
  deliveryMuted(id) { return !!this.db.prepare('SELECT 1 FROM assignment_delivery_mutes WHERE request_id=?').get(id); }
  suppressFinishedQuestions(requestId=null) {
    // One job, or every finished job. The two statements are not merged with `? IS NULL OR`: that form defeats the request_id index
    // and scanned every pending row on each finish. For every job it starts at the notices that can still go out, not at the jobs.
    const supersede=(index='')=>`UPDATE notifications${index} SET state='suppressed',last_error='result superseded question' WHERE (kind='blocker' OR kind='wait' AND body IS NOT NULL) AND state IN ('pending','failed') AND id NOT GLOB 'evt_refused_*'`;
    if(requestId===null) this.db.prepare(`${supersede(' INDEXED BY notifications_due')} AND EXISTS(SELECT 1 FROM assignments a WHERE a.request_id=notifications.request_id AND a.status='finished')`).run();
    else this.db.prepare(`${supersede()} AND request_id=? AND request_id IN (SELECT request_id FROM assignments WHERE status='finished' AND request_id=?)`).run(requestId,requestId);
  }
  quietDelivery(id,reason) {
    // Keep results/questions in the existing wait queue. Watches stay visible to
    // get without masquerading as a worker blocker or an outbound retry.
    this.db.prepare("UPDATE notifications SET kind=CASE WHEN kind='watch' THEN kind ELSE 'wait' END,state=CASE WHEN kind='watch' THEN 'quiet' ELSE 'pending' END,next_at=0,last_error=? WHERE id=? AND kind IN ('t3','blocker','watch','break') AND state IN ('pending','failed','sending')").run(reason,id);
    this.suppressFinishedQuestions(this.db.prepare('SELECT request_id FROM notifications WHERE id=?').get(id)?.request_id??null);
  }
  // A parent that is not running (T3 reports its latest run as interrupted) holds the wake. The wake stays in the durable
  // queue like any quieted one, and held_kind remembers what it was so releaseHeld can put it back once the parent runs again.
  // One transaction: held_kind and the quiet state land together or not at all. A crash between two separate writes would
  // leave a sending row that recoverSends turns into uncertain, which heldDeliveries skips.
  // The same transaction writes the typed wake_held event, once per hold: a row that is already held no longer matches the
  // UPDATE (quietDelivery moved its kind to 'wait'), so a repeat hold changes nothing and writes nothing.
  holdDelivery(id,reason) {
    this.inTransaction(() => {
      const held=this.db.prepare("UPDATE notifications SET held_kind=kind WHERE id=? AND kind IN ('t3','blocker','watch','break') AND state IN ('pending','failed','sending')").run(id).changes===1;
      this.quietDelivery(id,reason);
      const request=held&&this.db.prepare('SELECT request_id FROM notifications WHERE id=?').get(id)?.request_id;
      if(request) this.lifecycle(request,'wake_held','system',heldFor(reason),undefined,{scope:`wake:${id}`,outcome:'unknown'});
    });
  }
  // Oldest first. `after` is the {created_at,id} of the last row a caller saw, so a caller can page past rows it has already
  // inspected instead of reading the same oldest rows on every call.
  heldDeliveries(limit=20,after=null) {
    const base="SELECT * FROM notifications WHERE held_kind IS NOT NULL AND state IN ('pending','quiet')";
    return after
      ? this.db.prepare(`${base} AND (created_at,id)>(?,?) ORDER BY created_at,id LIMIT ?`).all(after.created_at,after.id,limit)
      : this.db.prepare(`${base} ORDER BY created_at,id LIMIT ?`).all(limit);
  }
  /** Held messages that can still matter. A result that somebody decided, or that was filed as old, waits for nobody. */
  heldWakes() {
    return this.db.prepare(`SELECT count(*) n FROM notifications WHERE held_kind IS NOT NULL AND state IN ('pending','quiet')
      AND NOT EXISTS(SELECT 1 FROM decisions d WHERE d.request_id=notifications.request_id)`).get().n;
  }
  // Back to the original kind, pending and due now. A waiter that already took the row (state 'waiting') is not touched.
  releaseHeld(id) {
    return this.db.prepare("UPDATE notifications SET kind=held_kind,held_kind=NULL,state='pending',next_at=0,last_error='' WHERE id=? AND held_kind IS NOT NULL AND state IN ('pending','quiet')").run(id).changes===1;
  }
  retireHeld(id,reason,{keepWait=false}={}) {
    return this.db.prepare("UPDATE notifications SET held_kind=NULL,state=CASE WHEN ? AND kind='wait' THEN 'pending' ELSE 'suppressed' END,last_error=? WHERE id=? AND held_kind IS NOT NULL AND state IN ('pending','quiet')")
      .run(keepWait?1:0,reason,id).changes===1;
  }
  // The reason a still-held wake is waiting now, without unholding it. The t3 sweep keeps here since when the T3 of
  // the chat is away, so a restart does not start the day again.
  noteHeld(id,reason) {
    return this.db.prepare("UPDATE notifications SET last_error=? WHERE id=? AND held_kind IS NOT NULL AND state IN ('pending','quiet')")
      .run(reason,id).changes===1;
  }
  quarantineDelivery(id,reason) {
    return this.db.prepare("UPDATE notifications SET state='suppressed',last_error=?,uncertain_reason=NULL WHERE id=? AND state IN ('pending','failed')").run(String(reason).slice(0,500),id).changes===1;
  }
  retryDelivery(id,reason,delayMs=1000) {
    return this.db.prepare("UPDATE notifications SET state='pending',next_at=?,last_error=?,uncertain_reason=NULL WHERE id=? AND state IN ('pending','failed')").run(this.nowMs()+delayMs,String(reason).slice(0,500),id).changes===1;
  }
  // The pause in force now ({reason, until}), or null. It ends at its end time by itself: every reader comes through here.
  // Either clock can end it. The wall clock counts a sleep of the computer; the elapsed clock counts on when the wall clock
  // is put back. So a pause never lasts longer than was asked for while this process runs.
  pause() {
    const stored=storedPause(this.db.prepare('SELECT paused_at,reason FROM operator_state WHERE id=1').get());
    if(!stored||stored.until===null) return stored;
    const wall=this.wallClockNow(), elapsed=this.monotonicNow();
    if(this.pauseRun?.value!==stored.value) this.pauseRun={value:stored.value,endsAt:elapsed+Math.min(stored.until-wall,stored.until-stored.since)};
    return wall<stored.until&&elapsed<this.pauseRun.endsAt?stored:null;
  }
  paused() { return this.pause()!==null; }
  // The bookkeeping of a pause, for the maintenance timer. A pause whose time is over is cleared as `resume` does. One without
  // an end was set by an older version: it gets the default length from the moment this version first sees it. If the wall
  // clock was put back to before the start, the times are written again, so that a restart does not wait for the old end.
  settlePause() {
    if(this.db.prepare('SELECT paused_at FROM operator_state WHERE id=1').get().paused_at===null) return null;
    return this.inTransaction(()=>{
      const stored=storedPause(this.db.prepare('SELECT paused_at,reason FROM operator_state WHERE id=1').get());
      if(!stored) return null;
      if(!this.paused()) { this.setPause(null); return {state:'ended',reason:stored.reason}; }
      const wall=this.wallClockNow();
      if(stored.until!==null&&wall>=stored.since) return null;
      const left=stored.until===null?DEFAULT_PAUSE_MS:Math.max(1,Math.ceil(this.pauseRun.endsAt-this.monotonicNow()));
      this.db.prepare('UPDATE operator_state SET paused_at=? WHERE id=1').run(pauseInterval(wall,wall+left));
      return {state:stored.until===null?'given_an_end':'clock_put_back',reason:stored.reason,until:iso(wall+left)};
    });
  }
  // Claims reopening restarts the skip clock: time claims were refused is not time the worker passed a job over.
  restartSkipClock({releaseReservations=false}={}) {
    return this.inTransaction(()=>{
      this.db.prepare("UPDATE assignments SET eligible_since=NULL WHERE status='queued'").run();
      if(releaseReservations&&this.db.prepare('DELETE FROM admission_reservations').run().changes>0) this.laneFreed();
    });
  }
  setPause(reason,lengthMs=DEFAULT_PAUSE_MS,since=this.wallClockNow()) { return this.inTransaction(() => {
    const until=since+lengthMs;
    this.db.prepare('UPDATE operator_state SET paused_at=?,reason=? WHERE id=1').run(reason?pauseInterval(since,until):null,reason||null);
    if(!reason) this.restartSkipClock();
    for(const worker of this.workers.workers.keys()) this.updatePickupClock(worker);
    return {paused:!!reason,reason:reason||null,until:reason?iso(until):null};
  }); }
  w2CancellationActor(id) {
    return this.db.prepare("SELECT actor FROM lifecycle_events WHERE request_id=? AND type='cancelled' ORDER BY id DESC LIMIT 1").get(id)?.actor??null;
  }
  w2QuestionCurrent(id,questionId,epoch,claimId=null) {
    const state=this.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(id)?.status;
    if(!['queued','claimed'].includes(state)||this.newerRevision(id))return false;
    const q=this.db.prepare(`SELECT q.* FROM job_questions q LEFT JOIN continuing_question_declines d USING(request_id,question_id)
      WHERE q.request_id=? AND q.question_id=? AND q.epoch=? AND q.answered_at IS NULL AND d.question_id IS NULL`).get(id,questionId??null,epoch??null);
    if(!q||claimId!==null&&q.claim_id!==claimId)return false;
    const park=parkFor(this.db,id,questionId);
    if(park)return park.epoch===q.epoch&&park.claim_id===q.claim_id&&park.state==='parked'&&park.expires_ms>this.nowMs();
    if(state!=='claimed')return false;
    try {this.assertQuestionGrant(id,q);return true;}catch{return false;}
  }
  // Re-use the job's exact archived notice in the last dispatch transaction,
  // not the stale body or the result of a prior asynchronous route check.
  w2OccurrenceCurrent(id,eventId) {
    const n=this.db.prepare('SELECT kind,body,state FROM notifications WHERE id=? AND request_id=?').get(eventId,id);
    const a=this.db.prepare('SELECT status,delivery_adapter FROM assignments WHERE request_id=?').get(id);
    const notice=sameJobAttempts.bridgeNotice(eventId);
    if(!n||!a||!['sending','pending','failed'].includes(n.state)||a.status==='cancelled'&&notice!=='refused'||this.newerRevision(id)||
      this.db.prepare('SELECT 1 FROM job_deletions WHERE request_id=?').get(id)) return false;
    if(notice) return notice==='refused'||['queued','claimed'].includes(a.status);
    if(n.kind==='blocker'||n.kind==='wait'&&n.body!==null) {
      if(!['queued','claimed'].includes(a.status))return false;
      let body;try {body=JSON.parse(n.body);}catch{return false;}
      if(typeof body?.note!=='string'||!Number.isSafeInteger(body.epoch))return false;
      if(body.question_id!==undefined)return this.w2QuestionCurrent(id,body.question_id,body.epoch);
      const c=this.db.prepare("SELECT epoch FROM claims WHERE request_id=? AND state='active'").get(id);
      if(c?.epoch!==body.epoch||!Number.isSafeInteger(body.owner_note_seq))return false;
      return !this.db.prepare('SELECT 1 FROM owner_notes WHERE request_id=? AND sequence>?').get(id,body.owner_note_seq);
    }
    return n.body===null&&['t3','wait'].includes(n.kind)&&a.status==='finished'&&!this.verificationSettling(id);
  }
  suppressStaleQuestion(row) {
    if(!row||!['blocker','wait'].includes(row.kind)||!row.body) return false;
    let body;try{body=JSON.parse(row.body);}catch{return false;}
    if(typeof body.note!=='string'||!Number.isInteger(body.epoch)||!Number.isInteger(body.owner_note_seq)) return false;
    if(body.question_id!==undefined) {
      const question=this.db.prepare('SELECT * FROM job_questions WHERE request_id=? AND question_id=?').get(row.request_id,body.question_id);
      let current=false;
      // A parked question (v3 W2.3) stays current while its park waits for the answer, though the asking run's claim is over.
      const park=question?parkFor(this.db,row.request_id,body.question_id):null;
      if(park) current=question.answered_at===null&&park.state==='parked'&&park.epoch===body.epoch&&park.expires_ms>this.nowMs()
        &&(!body.question_reminder||this.questionReminderCurrent(row.request_id,body.question_id));
      else if(question&&question.answered_at===null&&question.epoch===body.epoch) try{this.assertQuestionGrant(row.request_id,question);current=true;}catch{}
      if(!current) return this.db.prepare("UPDATE notifications SET state='suppressed',last_error='structured question no longer current' WHERE id=? AND state IN ('pending','failed','waiting','quiet')").run(row.id).changes===1;
      return false;
    }
    const claim=this.db.prepare('SELECT epoch FROM claims WHERE request_id=?').get(row.request_id);
    if(!claim||body.epoch>=claim.epoch) return false;
    return this.db.prepare("UPDATE notifications SET state='suppressed',last_error='claim epoch superseded question' WHERE id=? AND state IN ('pending','failed','waiting','quiet')").run(row.id).changes===1;
  }
  startAttempt(id,argv) { return this.transaction(() => {
    const row=this.db.prepare('SELECT * FROM notifications WHERE id=?').get(id);
    if (!row || !['pending','failed'].includes(row.state) || this.paused()) return null;
    if(t3DeliveryDryRun()&&this.db.prepare(`SELECT 1 FROM notifications WHERE id=? AND ${T3_OWNER_NOTICE}`).get(id)) return null;
    if(row.request_id&&row.kind!=='event'&&this.requesterRelationshipEnded(row.request_id)) {
      this.db.prepare("UPDATE notifications SET state='suppressed',last_error='requester_authority_revoked' WHERE id=?").run(id);
      return null;
    }
    if(!this.db.prepare(`SELECT 1 FROM notifications WHERE id=? AND ${RESULT_SETTLED}`).get(id))return null;
    if(this.suppressStaleQuestion(row)) return null;
    if(!this.questionWakeCurrent(row)) { this.db.prepare("UPDATE notifications SET state='suppressed',last_error='question answer wake no longer current' WHERE id=?").run(id);return null; }
    const a=row.request_id?this.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(row.request_id):null;
    const message=row.message_id?this.db.prepare('SELECT status FROM messages WHERE message_id=?').get(row.message_id):null;
    const ended=sameJobAttempts.bridgeNotice(id)!=='refused'&&(a?.status==='cancelled'||a?.status==='finished'&&(row.kind==='blocker'||row.kind==='wait'&&row.body!==null));
    if (ended || message && message.status!=='pending' || row.kind==='watch' && (a.status==='finished'||this.db.prepare('SELECT state,notification_id FROM watches WHERE request_id=?').get(row.request_id)?.notification_id!==id)) {
      this.db.prepare("UPDATE notifications SET state='suppressed' WHERE id=?").run(id); return null;
    }
    // v3 T6: a result whose job has a newer revision is not sent to the parent. It moves to the wait queue (quietDelivery), so
    // `dalan get`/`inbox` still read it, with the reason below and revised_by naming the correction. Every send starts here.
    if(['t3','wait'].includes(row.kind)&&row.body===null&&a?.status==='finished') {
      const newer=this.newerRevision(row.request_id);
      if(newer) { this.quietDelivery(id,supersededResultReason(newer.request_id)); return null; }
    }
    if(row.kind==='event'&&row.request_id&&this.isProtocolJob(row.request_id)&&!this.protocolListingLive(row.request_id)) {
      this.db.prepare("UPDATE notifications SET state='suppressed',last_error='protocol retention expired' WHERE id=?").run(id);return null;
    }
    if(row.kind==='event'&&(row.wake_kind==='submit'||row.wake_kind==='rewake')) {
      let named; try { named=JSON.parse(row.body)?.data?.request_id; } catch { /* not an assignment event body */ }
      if(this.isReleaseProbeId(row.request_id)||named!==row.request_id&&this.isReleaseProbeId(named)){
        this.db.prepare("UPDATE notifications SET state='suppressed',last_error='explicit release diagnostic' WHERE id=?").run(id);
        return null;
      }
      if(row.wake_kind==='submit'&&row.state==='pending'&&row.attempt_id===null&&row.attempts===0&&
          this.db.prepare("SELECT 1 FROM assignments WHERE status<>'queued' AND request_id IN (?,?)").get(row.request_id,named??null)) {
        this.db.prepare("UPDATE notifications SET state='suppressed',last_error=? WHERE id=?").run(unsentWakeRetired,id);
        return null;
      }
      if(!this.workerWakeSourceReady(row)) return null;
      const blocked=this.db.prepare(`SELECT 1 FROM pr_claim_blocks
        WHERE request_id IN (?1,CASE WHEN json_valid(?2) THEN json_extract(?2,'$.data.request_id') END)`).get(row.request_id,row.body);
      if(blocked) {
        this.db.prepare("UPDATE notifications SET state='suppressed',last_error='queued PR is blocked' WHERE id=?").run(id);
        return null;
      }
    }
    // A re-wake no longer valid is suppressed unsent: it is no last wake, so the next tick recomputes the head. A still
    // valid retry keeps its id and body.
    const stale=row.wake_kind==='rewake'&&this.rewakeStale(row);
    if (stale) { this.db.prepare("UPDATE notifications SET state='suppressed',last_error=? WHERE id=?").run(`re-wake not sent: ${stale}`,id); return null; }
    if(row.kind==='event') {
      const sub=this.db.prepare('SELECT * FROM subscriptions WHERE id=?').get(row.subscription_id);
      if(sub&&this.workerEnrollmentState(sub.worker)!=='enrolled')return null;
      if(!this.subscriptionActive(sub)||!this.mayAct(sub.worker,row.request_id??row.message_id)) {this.db.prepare("UPDATE notifications SET state='suppressed',last_error='worker cannot see event' WHERE id=?").run(id);return null;}
    }
    const attemptId=`attempt_${randomUUID()}`;
    this.db.prepare("UPDATE notifications SET state='sending',attempts=attempts+1,attempt_started_at=?,attempt_id=?,argv=? WHERE id=?").run(this.stamp(),attemptId,argv?JSON.stringify(argv):null,id);
    return {...row,attempt_id:attemptId};
  }); }
  deliveryAttemptIsCurrent(id,attemptId) { return !!this.db.prepare("SELECT 1 FROM notifications WHERE id=? AND state='sending' AND attempt_id=?").get(id,attemptId); }
  // Reserve a durable owner-attention delivery for a currently attached long-poll.
  // The caller must release it on socket close; only a completed response settles it.
  // A finished job whose same-leg owner check is still running has no terminal result yet (v3 Amendment 3 item 4).
  requesterVerificationFor(requestId) {
    // Compact owner-facing projection: no report bytes, workspace reads or forge calls.
    const row=this.db.prepare(`SELECT a.status, json_extract(a.payload,'$.inputs[0].github_repo') repo,
      r.receipt_id, r.claim_id, json_extract(r.workspace_evidence,'$.patch_artifact.sha256') patch
      FROM assignments a LEFT JOIN reports r USING(request_id) WHERE a.request_id=?`).get(requestId);
    if(row?.status!=='finished') return null;
    const checking=this.verificationSettling(requestId);
    const facts=row.receipt_id?readDelegatedResult(this.db,row.receipt_id):null;
    const requirements=publicFrozenRequirements(readFrozenRequirements(this.db,requestId),null,readFrozenPlanUnavailable(this.db,requestId));
    const worker_runs=!checking&&row.claim_id?this.db.prepare(`SELECT command,exit_code,kind FROM worker_runs
      WHERE request_id=? AND claim_id=? ORDER BY seq LIMIT 8`).all(requestId,row.claim_id):[];
    return requesterVerification({request_id:requestId,status:checking?'checking':'finished',assignment:{inputs:[{github_repo:row.repo}]},
      report:{workspace_evidence:{patch_artifact:{sha256:row.patch}},delegated_result:{...facts,requirements}},worker_runs});
  }
  // Read only owner-side standing policy. Evidence, candidate and approval
  // still have to match on the protected landing path.
  delegatedLandingAuthority(requestId) {
    try {return this.publicationAuthority(requestId);}
    catch {return null;} // malformed standing policy can refuse landing, never the report
  }
  settleDelegatedLanding(requestId=null) {
    const pending=requestId===null?this.db.prepare("SELECT 1 FROM delegated_result_obligations WHERE kind='landing' AND state='unresolved' LIMIT 1").get()
      :this.db.prepare("SELECT 1 FROM delegated_result_obligations WHERE request_id=? AND kind='landing' AND state='unresolved' LIMIT 1").get(requestId);
    if(pending||requestId!==null&&this.readDelegatedLandingProof)this.inTransaction(()=>{
      const at=this.stamp();
      const readProof=this.readDelegatedLandingProof?(exact=>{
        if(workGrantProblem(this.delegatedLandingAuthority(exact.request_id),exact.repo))return null;
        return this.readDelegatedLandingProof(exact);
      }):null;
      if(pending)settleDelegatedLanding(this.db,{requestId,at,readProof});
      if(requestId!==null&&readProof)linkLateDelegatedLanding(this.db,{requestId,at,readProof});
    });
  }
  verificationSettling(requestId) {
    this.settleDelegatedLanding(requestId);
    return verificationOpen(this.db,requestId);
  }
  requesterResultStatus(requestId,status) {
    return status==='finished'&&this.verificationSettling(requestId)?'checking':status;
  }
  deliveryKind(requestId, t3Kind) { return this.db.prepare('SELECT delivery FROM assignments WHERE request_id=?').get(requestId).delivery==='none'?'wait':t3Kind; }
  deliveryCursor(requestId) { return this.db.prepare('SELECT COALESCE(max(rowid),0) cursor FROM notifications WHERE request_id=?').get(requestId).cursor; }
  // Only a completed response settles the attached waiter's delivery.
  claimWaiterDelivery(requestId, cursor) { return this.transaction(() => {
    this.settleDelegatedLanding(requestId);
    // An obsolete informational notice remains in the event history. Skip it
    // on this read and keep scanning, even for a reader with an old cursor.
    const current=()=>this.db.prepare(`SELECT a.status,c.epoch,c.claimed_at,c.last_successful_work_at
      FROM assignments a LEFT JOIN claims c ON c.request_id=a.request_id WHERE a.request_id=?`).get(requestId);
    // Read a page completely before suppression can update notifications.
    // A private scan position advances over every skipped row without changing
    // the caller's delivery cursor (including old pending wait-only notices).
    const pageSize=64;
    const nextPage=this.db.prepare(`SELECT rowid AS scan_rowid,* FROM notifications
      WHERE request_id=? AND kind IN ('t3','blocker','wait') AND state='pending'
        AND (rowid>? OR kind='wait') AND rowid>? AND ${RESULT_SETTLED}
      ORDER BY rowid LIMIT ?`);
    let row,after=0;
    while(!row) {
      const page=nextPage.all(requestId,cursor,after,pageSize);
      for(const {scan_rowid,...candidate} of page) {
        after=scan_rowid;
        if(!currentWaitNotice(candidate,current)||this.suppressStaleQuestion(candidate))continue;
        row=candidate;break;
      }
      if(page.length<pageSize)break;
    }
    if(!row) return null;
    const attemptId='wait:'+JSON.stringify({...waiterProcessIdentity(),nonce:randomUUID()});
    const changed=this.db.prepare("UPDATE notifications SET state='waiting',attempt_started_at=?,attempt_id=? WHERE id=? AND state='pending'").run(this.stamp(),attemptId,row.id);
    return changed.changes===1?{...row,state:'waiting',attempt_id:attemptId}:null;
  }); }
  settleWaiterDelivery(id, consume=true, readers=[]) { return this.transaction(() => {
    const row=this.db.prepare('SELECT kind,request_id,body FROM notifications WHERE id=?').get(id);
    const changed=this.db.prepare("UPDATE notifications SET state='delivered',last_error='',uncertain_reason=NULL WHERE id=? AND state='waiting'").run(id).changes;
    // A result notification has no body; blocker attention carries the note.
    if(consume&&changed&&row?.request_id&&row.body===null) { this.consumeOnce(row.request_id,'wait'); this.receiveInTransaction(row.request_id,readers,'wait'); }
  }); }
  // The owner received a finished report (wait delivery or admin get). Only the first receipt per request counts.
  consumeOnce(id,via) {
    const status=this.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(id)?.status;
    if(this.requesterResultStatus(id,status)==='checking') return false;
    this.pullQueue.consume(id);
    this.db.prepare("UPDATE assignments SET owner_read_at=? WHERE request_id=? AND status='cancelled' AND owner_read_at IS NULL").run(this.stamp(),id);
    if(status!=='finished') return false;
    if(this.db.prepare("SELECT 1 FROM lifecycle_events WHERE request_id=? AND type='consumed' LIMIT 1").get(id)) return false;
    this.lifecycle(id,'consumed','owner',via);
    settleConsumedWaitNotices(this.db,this.stamp(),id);
    return true;
  }
  // Exact owner projections call this after authorization; worker reads never use it.
  requesterPickup(id) { return readRequesterPickup(this,id); }
  // Read-only view of one request for the owner's inbox: what the owner has and has not seen. Writes nothing.
  ownerInbox(id) {
    const stall=dotLivenessInbox(this.db,id);
    // An alternate observed earlier can disappear on policy reload. Never render it as a current offer without current admission.
    if(stall?.alternate_offer!==null&&stall?.alternate_offer!==undefined)
      stall.alternate_offer=this.dotLivenessRecheck(id,false)?.alternate===stall.alternate_offer?stall.alternate_offer:null;
    const liveness=stall?{dot_pickup_stall:stall}:{};
    const policyInbox=this.pullQueue.inbox(id);if(policyInbox)return {...policyInbox,...liveness};
    const a=this.db.prepare('SELECT status,payload,target_worker,created_at,cancelled_at,cancelled_reason,owner_read_at FROM assignments WHERE request_id=?').get(id);
    const one=(sql,...p)=>this.db.prepare(sql).get(...p);
    const pending=this.requesterResultStatus(id,a.status)==='checking';
    const report=pending?null:one('SELECT outcome,created_at,receipt_id,summary,workspace_evidence FROM reports WHERE request_id=?',id);
    let delegated=null;
    if(report?.receipt_id) try { delegated=readDelegatedResult(this.db,report.receipt_id); }
    catch { /* Unreadable evidence must not manufacture a label or break the inbox listing. */ }
    const verified=delegated?.verification??null;
    let completion=null;
    if(a.status==='finished'&&report) try {
      const facts=completionFacts({status:a.status,request_id:id,assignment:JSON.parse(a.payload),report:{outcome:report.outcome,summary:report.summary,
        receipt_id:report.receipt_id,delegated_result:delegated,workspace_evidence:report.workspace_evidence?JSON.parse(report.workspace_evidence):undefined}});
      if(facts.tests||facts.partial) completion=facts;
    } catch { /* As above: a listing never fails on unreadable evidence. */ }
    const cancelActor=a.status==='cancelled'?this.w2CancellationActor(id):null;
    const lastAnswer=one('SELECT max(at) at FROM owner_notes WHERE request_id=?',id)?.at??null;
    // A structured question is no longer open just because its progress
    // text is newer than a free-form owner note. Preserve free-form blockers.
    const structured=this.db.prepare('SELECT question_id,epoch,text FROM job_questions WHERE request_id=?').all(id);
    const structuredNotes=new Set(structured.map(q=>'QUESTION: '+q.text));
    const openNotes=new Set(structured.filter(q=>this.w2QuestionCurrent(id,q.question_id,q.epoch)).map(q=>'QUESTION: '+q.text));
    let lastBlocker=null;
    if(!pending)for(const p of this.db.prepare('SELECT note,created_at FROM progress WHERE request_id=? ORDER BY id DESC').iterate(id)) {
      if(isOwnerActionNote(p.note)&&(!structuredNotes.has(p.note)||openNotes.has(p.note))) {lastBlocker=p;break;}
    }
    const requesterPickup=a.status==='finished'?this.requesterPickup(id):null;
    const moved=sameJobAttempts.movedNotice(this.db,id), failedCommand=sameJobAttempts.commandFailure(this.db,id,a);
    // Each run starts with a claim, so a job claimed fewer than three times cannot have three.
    const attempts=!['finished','cancelled'].includes(a.status)&&one("SELECT count(*) n FROM lifecycle_events WHERE request_id=? AND type='claimed'",id).n>=3
      ?sameJobAttempts.runsView(this,id).length:0;
    return {
      ...(attempts>=3?{attempts_so_far:attempts}:{}),...(completion?{completion}:{}),...(moved?{moved_notice:moved}:{}),
      target_worker:a.target_worker,brief:String(JSON.parse(a.payload).brief??''),created_at:a.created_at,
      finished_at:report?.created_at??null,outcome:report?.outcome??null,
      ...(verified?{verification:{state:verified.state,evidence:verified.evidence,reason:verified.reason}}:{}),
      consumed:!!one("SELECT 1 FROM lifecycle_events WHERE request_id=? AND type='consumed' LIMIT 1",id),
      decision:shownDecision(this.latestDecision(id)),
      // The finished result reached the owner's T3 thread: a 't3' notification the bridge sent ('delivered' via finishAttempt) or
      // that the transcript check confirmed ('delivered' via reconciled). A sent-but-uncertain, failed or pending one does not count.
      delivered_t3:!!one("SELECT 1 FROM notifications WHERE request_id=? AND kind='t3' AND state='delivered' LIMIT 1",id),
      // delivered_t3 false is "not confirmed", not "not delivered": an uncertain notice stays an unknown with its reason.
      delivery_unknown:(n=>n?deliveryUnknown(n.state,n.uncertain_reason):null)(one("SELECT state,uncertain_reason FROM notifications WHERE request_id=? AND kind='t3' AND state IN ('uncertain','uncertain_terminal') ORDER BY created_at DESC LIMIT 1",id)),
      cancelled_at:a.cancelled_at,cancelled_reason:a.cancelled_reason??null,cancelled_by_owner:cancelActor==='owner',read:a.owner_read_at!==null,
      ...(pending?{failure_type:null,failure_type_source:null,check_failed_observed:false}:this.failureFields(id)),
      ...this.ownerQuestionFields(id,{includeEmpty:true}),
      unanswered_blocker:!pending&&lastBlocker&&(lastAnswer===null||lastBlocker.created_at>lastAnswer)?{text:lastBlocker.note,at:lastBlocker.created_at}:null,
      // A job with a newer revision keeps its result for reading; the bridge does not send it to the parent (v3 T6).
      superseded_by:this.newerRevision(id)?.request_id??null,
      held_wake:this.heldWake(id),
      wake_retired:this.retiredWake(id),
      ...(failedCommand?{command_failed:failedCommand}:{}),
      ...liveness,
      ...(requesterPickup?{requester_pickup:requesterPickup}:{}),
    };
  }
  // Combines typed facts already recorded; a missing ledger is not evidence of zero spend or never held.
  ownerWakeAccounting(id) {
    const ledger=this.w2Effects.jobAccounting(W2_OWNER,id);
    const wake=this.db.prepare("SELECT reason,at FROM lifecycle_events INDEXED BY lifecycle_events_request WHERE request_id=? AND type='wake_held' AND reason IS NOT NULL ORDER BY at DESC,id DESC LIMIT 1").get(id);
    const time=Date.parse(wake?.at), last=ledger?.last_held??null;
    const latest=Number.isSafeInteger(time)&&(!last||time>last.recorded_at_ms)
      ?{kind:'wake',state:'held',reason:wake.reason,recorded_at_ms:time}:last;
    return {last_held:latest,charged_cap:ledger?.charged_cap??null};
  }
  // The oldest wake still held for this request, with the typed reason its wake_held event recorded. Reads only.
  heldWake(id) {
    const row=this.db.prepare("SELECT id,held_kind,last_error FROM notifications WHERE request_id=? AND held_kind IS NOT NULL AND state IN ('pending','quiet') ORDER BY created_at,id LIMIT 1").get(id);
    if(!row) return null;
    const event=this.db.prepare("SELECT at,reason FROM lifecycle_events WHERE request_id=? AND type='wake_held' AND scope=? ORDER BY id DESC LIMIT 1").get(id,`wake:${row.id}`);
    return {kind:row.held_kind,reason:row.last_error?heldFor(row.last_error):event?.reason??'parent_stopped',detail:row.last_error||null,since:event?.at??null,notification_id:row.id};
  }
  // A wake that was held and then given up on: retireHeld kept its wait row, with the reason in
  // last_error, so the result stays unread and a waiter can still take it. The wake_held event is
  // what tells such a row from an ordinary wait row. Reads only.
  retiredWake(id) {
    const row=this.db.prepare(`SELECT n.id,n.last_error FROM notifications n WHERE n.request_id=? AND n.kind='wait'
      AND n.held_kind IS NULL AND n.state='pending' AND n.last_error IS NOT NULL AND n.last_error<>''
      AND EXISTS(SELECT 1 FROM lifecycle_events e WHERE e.request_id=n.request_id AND e.type='wake_held' AND e.scope='wake:'||n.id)
      ORDER BY n.created_at DESC,n.id DESC LIMIT 1`).get(id);
    return row?{reason:row.last_error,notification_id:row.id}:null;
  }
  // Owner action for `dalan inbox --mark-read`: the same read marker as get, without fetching the result. True when it was unread.
  markInboxRead(id,via) { return this.transaction(() => {
    const status=this.requesterResultStatus(id,this.assignmentMetadata(id).status), v=this.ownerInbox(id);
    const unread=status==='finished'?!v.consumed:status==='cancelled'?!v.read:false;
    // Marking read moves the inbox marker only. It fetches no result, so it is not a consumption receipt.
    // A job that still works has nothing to mark: its result comes later and is told then.
    this.consumeOnce(id,via); if(['finished','cancelled'].includes(status)) this.workOwner?.mark(id); return unread;
  }); }
  recordConsumed(id,via,readers=[]) { return this.transaction(() => { const first=this.consumeOnce(id,via); this.receiveInTransaction(id,readers,via); return first; }); }
  // The named consumer of a job takes in its result by one of the read paths. Only a caller that speaks as the stored
  // consumer counts; a listing, a notice or another caller's read records nothing. A read-only result the consumer has taken in
  // is accepted by rule (DD5) unless someone already decided it. Reviews and patches are not decided here.
  receiveResult(id,readers,path) { return this.transaction(() => this.receiveInTransaction(id,readers,path)); }
  unreceiptedResults(now=Date.now()) { return unreceiptedResults(this.db,now); }
  unreceiptedByReader(now=Date.now()) { return unreceiptedByReader(this.db,now); }
  unreadStatus(now=Date.now()) { return unreadStatus(this.db,now); }
  // /status reads both unread views through the window; unreceiptedResults and unreceiptedByReader above stay exact for every
  // caller that decides something.
  statusUnreadStatus() {
    const read=this.cachedStatusRead('unconsumed_results',at=>unreadStatus(this.db,at));
    return {...read.value,unconsumed_results_computed_at:read.computed_at};
  }
  // Every client polls /status, and the owner-facing counts over all finished jobs (use states, unreceipted results) cost about a
  // second per read on a large home. They never feed a grant or a claim, so status computes each at most once per statusCacheMs
  // (this Store's clock) and says when: computed_at. A clock that steps back reads afresh. An expensive count is kept longer, in
  // proportion: 500 times what it took, at most 15 minutes. A count of 1.2 s over 49,000 finished jobs then runs every 10
  // minutes and not every minute; up to 120 ms nothing changes. On a server refreshStatusReads makes the slow ones first, on
  // another thread, so that nothing waits for a count here.
  // `history:false` is for counts that a person acts on: they are never kept longer than the window.
  cachedStatusRead(key,compute,{history=true}={}) {
    const kept=this.keptStatusRead(key);
    if(kept) return kept;
    const at=this.nowMs(),started=this.elapsedMs(),value=compute(at);
    return this.keepStatusRead(key,{at,value,cost:this.elapsedMs()-started},history);
  }
  keptStatusRead(key) {
    const at=this.nowMs(),kept=this.statusReads.get(key);
    return kept&&at>=kept.at&&at-kept.at<kept.keepMs?kept:null;
  }
  keepStatusRead(key,{at,value,cost},history=true) {
    const keepMs=this.statusCacheMs>0?Math.max(this.statusCacheMs,history?Math.min(cost*500,15*60000):0):0;
    const read={at,keepMs,value,computed_at:new Date(at).toISOString()};
    this.statusReads.set(key,read);
    return read;
  }
  // Call before status(): the counts that ran out are made on the history thread, and only this caller waits. A count that could
  // not be made there is made by cachedStatusRead.
  async refreshStatusReads() {
    if(!this.historyThread||!(this.statusCacheMs>0)||!this.hasLongHistory()) return;
    await Promise.all(STATUS_HISTORY_READS.filter(key=>!this.keptStatusRead(key)).map(key=>
      this.historyThread.read(key,this.nowMs(),{})
        .then(read=>this.keepStatusRead(key,read),()=>{})));
  }
  // The same for a forecast of each worker that a send may ask about. `workers` is a function: a quiet week needs no list.
  async refreshForecasts(workers,kind) {
    if(!this.historyThread||!this.busyWeek()) return;
    kind=canonicalKindLabel(kind);
    await Promise.all(workers().filter(worker=>!this.keptForecast('trackRecord',worker,kind,FORECAST_FRESH_MS)).map(worker=>
      this.historyThread.read('forecast',this.nowMs(),{worker,kind}).then(({at,value})=>{
        for(const name of Object.keys(FORECAST_READS))
          this.keepForecast(name,worker,kind,at,name==='admissionEvidence'?this.judgeAdmissionTimes(value[name]):value[name]);
      },()=>{})));
  }
  async refreshQueuedForecast(requestId) {
    const row=this.queuedForecastSubject(requestId);
    if(row) await this.refreshForecasts(()=>[row.target_worker],row.kind);
  }
  keptForecast(name,worker,kind,maxAgeMs) {
    const now=this.nowMs(),kept=this.forecastReads.get(JSON.stringify([name,worker,kind]));
    return kept&&now>=kept.at&&now-kept.at<=maxAgeMs?kept:null;
  }
  keepForecast(name,worker,kind,at,value) {
    // A sender names the kind, so old entries must go.
    for(const [key,kept] of this.forecastReads) if(at-kept.at>FORECAST_KEPT_MS) this.forecastReads.delete(key);
    this.forecastReads.set(JSON.stringify([name,worker,kind]),{at,value});
  }
  // One figure of a forecast. In a week with few results it is read afresh each time, so it always counts the job that just ended.
  forecastFigure(name,worker,kind) {
    kind=canonicalKindLabel(kind);
    if(!this.busyWeek()) return this[name](worker,kind);
    const kept=this.keptForecast(name,worker,kind,FORECAST_KEPT_MS);
    if(kept) return structuredClone(kept.value);
    const at=this.nowMs(),value=this[name](worker,kind);
    this.keepForecast(name,worker,kind,at,value);
    return structuredClone(value);
  }
  busyWeek() { return !!this.db.prepare('SELECT 1 FROM reports WHERE created_at>=? LIMIT 1 OFFSET ?').get(iso(this.nowMs()-7*24*HOUR),LONG_HISTORY); }
  hasLongHistory() { return this.db.prepare('SELECT max(rowid) n FROM reports').get().n>LONG_HISTORY; }
  consumptionFor(id) { return consumptionOf(this.db,id); }
  receiveInTransaction(id,readers,path) {
    if(this.verificationSettling(id)) return null;
    this.workOwner?.took(id,readers??[]);
    if(!readers?.length) return null;
    // A report that names no patch, although its job left one, has no exact digest. It was read all the same, so the words of the report count.
    const receipt=recordReceipt(this.db,{id,readers,path,at:this.stamp(),digest:()=>this.exactResultDigest(id)??this.reportDigest(id)});
    if(receipt) settleConsumedWaitNotices(this.db,this.stamp(),id);
    if(receipt&&this.acceptedOnReading(id)) this.recordDecision(id,'accepted',{actor:'system',via:'consumed',actorKind:'policy'});
    return receipt;
  }
  // DD5 and v3 Amendment 5, line 61: only an ordinary completed answer that nobody decided defaults to kept when its consumer
  // takes it in. A review still receives its read receipt, not a decision.
  acceptedOnReading(id) {
    if(!this.readOnlyAnswerForPolicy(id)||this.producesPatch(id)||this.latestDecision(id)||this.newerRevision(id)||
      this.db.prepare(REVIEW_MARK).get(id)) return false;
    const report=this.db.prepare(`SELECT r.outcome,r.result,json_extract(a.payload,'$.execution_scope') scope,
      a.task_kind,json_extract(a.payload,'$.task_kind') payload_kind
      FROM reports r JOIN assignments a USING(request_id) WHERE r.request_id=?`).get(id);
    // Untyped legacy read-only tasks keep the answer default. Neither kind field can
    // override an explicit non-answer in the other.
    return report?.outcome==='completed'&&report.scope==='read-only'&&
      [report.task_kind,report.payload_kind].every(kind=>kind===null||kind==='answer')&&
      !structuredNonAnswerResult(report.result);
  }
  readOnlyAnswerForPolicy(id) {
    const row=this.db.prepare('SELECT payload,review,task_kind FROM assignments WHERE request_id=?').get(id);
    try {
      const payload=JSON.parse(row.payload);
      const nonAnswer=kind=>typeof kind==='string'&&/(?:^|[-_.])(?:review|build|implementation|fix|patch)(?:$|[-_.])/.test(kind);
      return row.review===0&&payload.execution_scope==='read-only'&&
        !nonAnswer(row.task_kind)&&!nonAnswer(payload.task_kind);
    } catch { return false; }
  }
  producesPatch(id) {
    if(this.attemptWork(id).rows(this.db.prepare("SELECT claim_id FROM artifacts WHERE request_id=? AND kind='patch' AND sealed=1").all(id)).length) return true;
    const a=this.db.prepare('SELECT payload FROM assignments WHERE request_id=?').get(id), report=this.db.prepare('SELECT workspace_evidence FROM reports WHERE request_id=?').get(id);
    try { if(JSON.parse(report?.workspace_evidence??'null')?.patch_artifact) return true; } catch {}
    try { return JSON.parse(a.payload).execution_scope==='implementation'; } catch { return true; }
  }
  // Latest decision on a request: the decisions table, else the legacy accept/reject events from before it existed.
  latestDecision(id) {
    const row=this.db.prepare('SELECT decision,note,actor,actor_kind,result_digest,via,at FROM decisions WHERE request_id=? ORDER BY id DESC LIMIT 1').get(id);
    if(row) return {...row};
    const legacy=this.db.prepare("SELECT type,at FROM lifecycle_events WHERE request_id=? AND (type='accepted' OR type='consumed' AND reason LIKE 'rejected%') ORDER BY id DESC LIMIT 1").get(id);
    return legacy?{decision:legacy.type==='accepted'?'accepted':'not_useful',note:null,actor:'owner',actor_kind:null,result_digest:null,via:null,at:legacy.at}:null;
  }
  reportDigest(id) {
    const report=this.db.prepare('SELECT outcome,summary,result FROM reports WHERE request_id=? AND late=0').get(id);
    return report?hash(JSON.stringify(canonical({...report}))):null;
  }
  // The digest a decision judges: the sealed patch artifact's sha256 when one exists, else a sha256 over the
  // canonical report text (outcome, summary, result with sorted keys). Null when there is no report yet.
  resultDigest(id) {
    const report=this.db.prepare(`SELECT r.outcome,r.summary,r.result,r.workspace_evidence,
      b.report_id AS bound_report_id FROM reports r
      LEFT JOIN delegated_result_receipts b ON b.report_id=r.receipt_id
      WHERE r.request_id=?`).get(id);
    if(report) {
      let evidence;
      try {
        evidence=JSON.parse(report.workspace_evidence??'null');
        if(!endedUnchanged(evidence)) assertPatchEvidenceBinding({workspace_evidence:evidence});
      } catch { return null; }
      // A bound report (including a receipt declaring no patch) must not
      // borrow the digest of a later file carrying the same request id.
      if(report.bound_report_id!=null||evidence?.patch_artifact!=null||evidence?.diff_sha256!=null)
        return this.exactResultDigest(id);
    }
    const patch=this.attemptWork(id).rows(this.db.prepare("SELECT sha256,claim_id FROM artifacts WHERE request_id=? AND kind='patch' AND sealed=1 AND sha256 IS NOT NULL ORDER BY created_at DESC,rowid DESC").all(id))[0];
    if(patch&&/^[a-f0-9]{64}$/.test(patch.sha256)) return patch.sha256;
    if(!report) return null;
    return hash(JSON.stringify(canonical({outcome:report.outcome,summary:report.summary,result:report.result})));
  }
  // Strict outcome stages bind to the original report, not a later file
  // under the same assignment. The finish receipt remains evidence after
  // the sealed artifact expires; an unbound descriptor never substitutes.
  exactResultDigest(id) {
    const report=this.db.prepare(`SELECT r.receipt_id,r.claim_id,r.outcome,r.summary,r.result,r.workspace_evidence,b.body,b.request_id AS bound_request_id
      FROM reports r JOIN assignments a USING(request_id)
      LEFT JOIN delegated_result_receipts b ON b.report_id=r.receipt_id
      WHERE r.request_id=? AND a.status='finished' AND r.late=0`).get(id);
    if(!report||report.body!==null&&report.bound_request_id!==id)return null;
    let evidence, bound;
    try {
      evidence=JSON.parse(report.workspace_evidence??'null');
      bound=report.body===null?null:JSON.parse(report.body)?.candidate;
    }catch{return null;}
    // Without this, reading such a result left no receipt, and its reader was told about it again.
    const patch=endedUnchanged(evidence)?null:evidence?.patch_artifact;
    if(evidence?.patch_association_note?.code==='ambiguous_sealed_patches')return null;
    if(patch==null) {
      if(report.body!==null&&bound!=='none')return null;
      return hash(JSON.stringify(canonical({outcome:report.outcome,summary:report.summary,result:report.result})));
    }
    if(typeof patch.artifact_id!=='string'||!patch.artifact_id||
      !Number.isSafeInteger(patch.size)||patch.size<=0||!/^[a-f0-9]{64}$/.test(patch.sha256??''))return null;
    if(report.body!==null)
      return bound?.artifact_id===patch.artifact_id&&bound.size===patch.size&&bound.sha256===patch.sha256?patch.sha256:null;
    // Legacy reports can prove a named original patch while its exact
    // sealed row is retained. Do not guess from unrelated artifacts or rows
    // without original grant provenance.
    const old=this.db.prepare(`SELECT 1 FROM artifacts x JOIN claims c USING(request_id)
      WHERE x.id=? AND x.request_id=? AND x.kind='patch' AND x.sealed=1 AND x.size=? AND x.sha256=?
        AND x.claim_id=? AND x.origin_claim_id=c.claim_id AND x.origin_epoch=c.epoch AND c.claim_id=?`)
      .get(patch.artifact_id,id,patch.size,patch.sha256,report.claim_id,report.claim_id);
    return old?patch.sha256:null;
  }
  // Record a decision on a finished report. Append-only: a different decision is added and the latest wins; the same decision
  // again is a no-op. accepted and applied also write the 'accepted' event, not_useful the legacy reject event, so readers of
  // those events keep working; an owner decision also counts as the owner read.
  // The refusal is thrown after the transaction committed, so the stale row it wrote stays.
  // The owner's verified accept (or apply record) of a job bound to a local attachment: the attachment authority settles
  // the acceptance, then the ordinary decision is recorded in the same transaction. A same-key retry returns the settled receipt.
  acceptLocalAttachment(id,{capability,key,decision='accepted',note=null,via='cli',actor_kind}={}) {
    if(!['accepted','applied'].includes(decision)||!this.localAttachmentResults) assertOrdinaryLocalAttachmentBoundary(this.db,id);
    const result=this.transaction(()=>{
      const local_attachment=this.localAttachmentResults.accept({work:id,capability,key});
      return {...this.recordDecision(id,decision,{note,via,actor_kind,verifiedAttachment:true}),local_attachment};
    });
    if(result.stale_refusal) throw staleRevisionError(result.stale_refusal);
    return result;
  }
  decide(id,decision,opts={}) {
    const result=this.transaction(() => this.recordDecision(id,decision,opts));
    if(result.stale_refusal) throw staleRevisionError(result.stale_refusal);
    return result;
  }
  // The first correction of a job that was not withdrawn. A cancelled correction never carried the work, so it supersedes nothing.
  newerRevision(id) {
    const row=this.db.prepare("SELECT r.request_id,r.input_revision,r.at FROM job_revisions r JOIN assignments a ON a.request_id=r.request_id WHERE r.prior_id=? AND a.status<>'cancelled' ORDER BY r.rowid LIMIT 1").get(id);
    return row?{...row}:null;
  }
  // Run inside a transaction. A correction supersedes an undecided result or a policy decision, not an owner decision.
  staleRefusal(id,{record=true}={}) {
    const newer=this.newerRevision(id); if(!newer) return null;
    const latest=record?this.latestDecision(id):null;
    const recorded=record&&(!latest||(latest.actor_kind==='policy'&&latest.decision!=='stale'));
    if(recorded) this.db.prepare("INSERT INTO decisions(request_id,decision,note,actor,via,at,actor_kind,result_digest) VALUES(?,'stale',?,'system','revises',?,'policy',?)").run(id,`revised by ${newer.request_id}`,this.stamp(),this.resultDigest(id));
    if(recorded) settleDecidedHeldNotices(this.db,id);
    return {request_id:id,revised_by:newer.request_id,at:newer.at,recorded};
  }
  // Applying a patch is two phases, so that no decision is recorded before the patch is written. reserveApply is the fence: it
  // refuses when a newer revision exists. The caller then writes the patch, and calls confirmApply (records applied) or
  // releaseApply (the write failed; nothing is recorded). A reservation with neither is an apply that may or may not have
  // happened; it shows as uncertain in get, and a re-run resumes it. A correction after the reservation is new work.
  applyState(id) {
    const r=this.db.prepare('SELECT state,reserved_at,resolved_at,reason FROM apply_reservations WHERE request_id=?').get(id);
    if(!r) return null;
    if(r.state==='applying') return {state:'applying',uncertain:true,since:r.reserved_at};
    return r.state==='confirmed'?{state:'applied',at:r.resolved_at}:{state:'released',reason:r.reason,at:r.resolved_at};
  }
  // Every attempt, a first one or a resumed one, calls this and gets a new attempt token in the same transaction as the stale
  // check. An open reservation is taken over: the previous token is superseded and its confirm or release is refused. The stale
  // check always runs, before the already-applied shortcut and even when the caller found the patch already in its tree: a
  // revised job's result is never recorded accepted or applied. A refused takeover of an open reservation records nothing.
  reserveApply(id) {
    const result=this.transaction(() => {
      assertOrdinaryLocalAttachmentBoundary(this.db,id);
      const a=this.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(id); if(!a) throw new Error('assignment not found');
      if(a.status!=='finished') throw new Error('only a finished assignment can be decided');
      const report=this.db.prepare('SELECT receipt_id,claim_id,workspace_evidence FROM reports WHERE request_id=? AND late=0').get(id);
      if(report) {
        const workspace_evidence=JSON.parse(report.workspace_evidence??'null');
        const delegated_result=readDelegatedResult(this.db,report.receipt_id);
        assertPatchEvidenceBinding({workspace_evidence,delegated_result});
        const heldFinish=this.db.prepare(`SELECT 1 FROM stop_unproved_holds
          WHERE request_id=? AND claim_id=? AND resolution='holder_returned' AND substr(resolved_by,1,12)='late_finish:'`).get(id,report.claim_id);
        if(heldFinish||delegated_result?.verification?.reason==='grant_ended_before_finish')
          assertRetainedNativeFinishPatch(this,id,report,workspace_evidence);
      }
      const open=this.db.prepare("SELECT reserved_at FROM apply_reservations WHERE request_id=? AND state='applying'").get(id);
      const refusal=this.staleRefusal(id,{record:!open}); if(refusal) return {request_id:id,stale_refusal:refusal};
      if(!open&&this.latestDecision(id)?.decision==='applied') return {request_id:id,state:'applied',resumed:false};
      const at=this.stamp(), attempt=randomBytes(16).toString('hex');
      this.db.prepare("INSERT INTO apply_reservations(request_id,state,reserved_at,attempt) VALUES(?,'applying',?,?) ON CONFLICT(request_id) DO UPDATE SET state='applying',reserved_at=excluded.reserved_at,resolved_at=NULL,reason=NULL,attempt=excluded.attempt").run(id,at,attempt);
      return {request_id:id,state:'applying',resumed:!!open,since:at,attempt};
    });
    if(result.stale_refusal) throw staleRevisionError(result.stale_refusal);
    return result;
  }
  // The row the caller's token is checked against. A token that is not the current one is superseded: a later attempt took over,
  // the owner released the reservation, or the apply already finished.
  currentAttempt(id,attempt) {
    if(typeof attempt!=='string'||!attempt) throw new Error(`apply attempt token required for ${id}: reserve first`);
    const row=this.db.prepare('SELECT state,attempt FROM apply_reservations WHERE request_id=?').get(id);
    if(!row) throw new Error(`no open apply reservation for ${id}`);
    return {row,current:row.attempt===attempt};
  }
  confirmApply(id,{attempt,note=null,via='apply',actorKind=null,actor_kind=null,expectedResultDigest=null,expected_result_digest=null}={}) { return this.transaction(() => {
    const {row,current}=this.currentAttempt(id,attempt);
    if(row.state==='confirmed'&&current) return {request_id:id,decision:'applied',duplicate:true,at:this.stamp()};
    if(row.state!=='applying') throw new Error(`no open apply reservation for ${id}`);
    if(!current) throw new Error(`superseded apply attempt for ${id}: not the current attempt; reserve again`);
    return this.recordDecision(id,'applied',{note,via,fenced:true,actorKind,actor_kind,expectedResultDigest,expected_result_digest});
  }); }
  // force is the owner giving up an uncertain reservation on purpose (the token may be lost); otherwise the current token is required.
  releaseApply(id,{attempt,reason=null,force=false}={}) { return this.transaction(() => {
    const row=this.db.prepare('SELECT state,attempt FROM apply_reservations WHERE request_id=?').get(id);
    if(!row) throw new Error(`no apply reservation for ${id}`);
    if(row.state==='confirmed') throw new Error(`${id} is already applied; a confirmed apply is not released`);
    if(row.state==='applying') {
      if(!force) { const {current}=this.currentAttempt(id,attempt); if(!current) throw new Error(`superseded apply attempt for ${id}: not the current attempt`); }
      this.db.prepare("UPDATE apply_reservations SET state='released',resolved_at=?,reason=? WHERE request_id=?").run(this.stamp(),reason===null?null:String(reason).slice(0,512),id);
    } else if(!force&&row.attempt!==attempt) throw new Error(`superseded apply attempt for ${id}: not the current attempt`);
    return {request_id:id,state:'released'};
  }); }
  recordDecision(id,decision,{note=null,actor='owner',via='cli',fenced=false,actorKind=null,actor_kind=null,expectedResultDigest=null,expected_result_digest=null,verifiedAttachment=false}={}) {
    // A bound job's accept or apply is recorded only by the verified path, after a settled attachment acceptance.
    if(actor==='owner'&&(decision==='accepted'||decision==='applied')&&!(verifiedAttachment&&hasSettledLocalAttachmentAcceptance(this.db,id)))
      assertOrdinaryLocalAttachmentBoundary(this.db,id);
    if(!decisionTypes.includes(decision)) throw new Error(`decision must be one of ${decisionTypes.join(', ')}`);
    const a=this.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(id); if(!a) throw new Error('assignment not found');
    if(a.status!=='finished') throw new Error('only a finished assignment can be decided');
    const kind=deriveActorKind({actor,via,actorKind,actor_kind});
    const result_digest=this.resultDigest(id);
    const expected=expectedResultDigest??expected_result_digest;
    if(expected!==null&&expected!==undefined&&String(expected).toLowerCase()!==result_digest)
      throw resultChangedError({request_id:id,expected_result_digest:String(expected).toLowerCase(),result_digest});
    const latest=this.db.prepare('SELECT decision,actor,actor_kind,result_digest FROM decisions WHERE request_id=? ORDER BY id DESC LIMIT 1').get(id);
    if(decision==='stale'&&(actor!=='system'||this.latestDecision(id))) return {request_id:id,decision:latest?.decision??null,duplicate:true};
    // An owner cannot accept or apply a result whose job has a newer revision. The check and the write share this transaction,
    // so a correction that commits first is always seen. It runs before the duplicate shortcut: accepting or applying again after a
    // correction is refused too. An undecided result is recorded stale; a decided one is left alone. A confirmed apply (fenced) was
    // checked when it was reserved, so a correction after the reservation is new work and does not block it.
    if(actor==='owner'&&!fenced&&(decision==='accepted'||decision==='applied')) {
      const refusal=this.staleRefusal(id); if(refusal) return {request_id:id,stale_refusal:refusal};
    }
    if(latest&&latest.decision===decision&&latest.actor===actor&&latest.actor_kind===kind&&latest.result_digest===result_digest) return {request_id:id,decision,actor_kind:kind,result_digest,duplicate:true,at:this.stamp()};
    const at=this.stamp();
    this.db.prepare('INSERT INTO decisions(request_id,decision,note,actor,via,at,actor_kind,result_digest) VALUES(?,?,?,?,?,?,?,?)').run(id,decision,note,actor,via,at,kind,result_digest);
    settleDecidedHeldNotices(this.db,id);
    if(actor==='owner'&&decision==='applied') this.db.prepare("UPDATE apply_reservations SET state='confirmed',resolved_at=? WHERE request_id=? AND state='applying'").run(at,id);
    if(actor==='owner') {
      this.consumeOnce(id,'decide');
      if(decision==='accepted'||decision==='applied') {
        recordDelegatedUse(this.db,id,decision,at);
        this.lifecycle(id,'accepted','owner',decision==='applied'?(note?`applied: ${note}`:'applied'):note);
      } else if(decision==='not_useful') this.lifecycle(id,'consumed','owner',note?`rejected: ${note}`:'rejected');
    }
    return {request_id:id,decision,note,actor,actor_kind:kind,result_digest,via,at};
  }
  // Read-only join of each job's request, sealed artifact, host selector, run, verification, push and use (src/patch-join.mjs).
  patchJoin(opts) { return patchJoin(this.db,opts); }
  freezeOutcomeCohort(requestIds) {
    return this.transaction(()=>freezeOutcomeCohort(requestIds,id=>{
      const job=this.hasAssignment(id)?this.get(id):null;
      return { status:job?.status??'not_observed', stale:!!job?.revised_by||job?.use_states?.stale?.value===true,
        request:job?{submitted_at:job.created_at,scope:job.assignment?.execution_scope??null,execution:job.execution}:null,
        requested_worker:job?.target_worker??null,
        worker_claim:job?.claim?{worker:job.claim.worker??null,claimed_at:job.claim.claimed_at??null}:null,
        outcome_stages:job?.outcome_stages??null };
    }));
  }
  // The requester records what it did with a result. It goes through the one decision path (recordDecision), so the closed
  // decision set, the stale fence and the delegated-use receipt apply unchanged; this adds a typed receipt and a distinct
  // requester_use event. Replay is keyed on the operation (subagent, use, reason) for this request: the same operation
  // again, whenever it was first recorded, returns the original receipt and records nothing (no new decision, no second
  // consumption) -- so use A, use B, use A is a replay of A, not a third receipt. A different use or reason is a new
  // operation. Recording a use is an owner decision, so the decision path also marks the result consumed (consumeOnce's
  // 'consumed' lifecycle event); the receipt returned here is the evidence of that use, kept apart from consumption.
  recordUse(id,subagentId,use,reason=null) {
    if(!decisionTypes.includes(use)||use==='stale')throw new Error(`use must be one of ${decisionTypes.filter(d=>d!=='stale').join(', ')}`);
    if(typeof reason!=='string'&&reason!==null&&reason!==undefined)throw new Error('invalid reason');
    const note=reason??null;
    return this.transaction(() => {
      const membership=this.db.prepare('SELECT subagent_id FROM continuing_subagent_jobs WHERE request_id=?').get(id);
      if(!membership||membership.subagent_id!==subagentId)throw Object.assign(new Error('subagent_unavailable'),{owner_access_unavailable:true});
      const assignment=this.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(id);
      if(!assignment)throw new Error('assignment not found');
      if(assignment.status!=='finished')throw new Error(`only a finished assignment can record use (status: ${assignment.status})`);
      // The stale fence runs before the replay shortcut, as in recordDecision: accepting or applying again after a
      // correction is refused result_revised, not answered with the pre-revision receipt.
      if(use==='accepted'||use==='applied') {
        const refusal=this.staleRefusal(id);
        if(refusal)return {request_id:id,subagent_id:subagentId,refused:'result_revised',revised_by:refusal.revised_by};
      }
      const shape=row=>({request_id:row.request_id,subagent_id:row.subagent_id,use:row.use,...(row.reason===null?{}:{reason:row.reason}),recorded_at:row.recorded_at,contract_version:row.contract_version});
      const prior=this.db.prepare('SELECT * FROM requester_use_receipts WHERE request_id=? AND subagent_id=? AND use=? AND reason IS ? ORDER BY seq LIMIT 1').get(id,subagentId,use,note);
      if(prior)return {...shape(prior),duplicate:true};
      const decided=this.recordDecision(id,use,{note,actor:'owner',via:'mcp',actorKind:'agent'});
      if(decided.stale_refusal)return {request_id:id,subagent_id:subagentId,refused:'result_revised',revised_by:decided.stale_refusal.revised_by};
      const at=this.stamp();
      const inserted=this.db.prepare('INSERT INTO requester_use_receipts(request_id,subagent_id,use,reason,recorded_at,contract_version) VALUES(?,?,?,?,?,?)').run(id,subagentId,use,note,at,WORK_CONTRACT_VERSION);
      continuingEvent(this.db,id,'requester_use',at,null,'use:'+use);
      return {...shape(this.db.prepare('SELECT * FROM requester_use_receipts WHERE seq=?').get(inserted.lastInsertRowid)),duplicate:false};
    });
  }
  // Owner verdicts on a finished report (accept and reject, kept as aliases of decide accepted and not_useful).
  verdict(id,accepted,note=null,opts={}) {
    const r=this.decide(id,accepted?'accepted':'not_useful',{note,...opts});
    return {request_id:id,verdict:accepted?'accepted':'rejected',decision:r.decision,note,actor_kind:r.actor_kind??null,result_digest:r.result_digest??null,at:r.at??this.stamp()};
  }
  // The owner reports where a result was used: the commit on their branch (`revision`) and where to see it (`receipt`).
  // Idempotent per request: the same revision again returns the first record, another revision is refused. A caller with
  // neither (the fix loop, older callers) records the event with no revision, shown as "used, revision unknown".
  integrated(id,reason=null,use={}) { return this.transaction(() => {
    if(!this.hasAssignment(id)) throw new Error('assignment not found');
    const given=checkOwnerUse(use);
    const exact=use.reportReceiptId!==undefined||use.resultDigest!==undefined;
    if(exact) {
      const report=this.db.prepare('SELECT r.receipt_id,a.status FROM reports r JOIN assignments a USING(request_id) WHERE r.request_id=?').get(id);
      if(!report||report.status!=='finished'||report.receipt_id!==use.reportReceiptId||
         typeof use.resultDigest!=='string'||this.exactResultDigest(id)!==use.resultDigest||!given.revision||this.newerRevision(id))
        throw new Error('outcome_receipt_mismatch');
      const prior=this.db.prepare('SELECT result_digest,revision,use_reference FROM outcome_owner_use WHERE report_receipt_id=?').get(report.receipt_id);
      if(prior&&(prior.result_digest!==use.resultDigest||prior.revision!==given.revision||prior.use_reference!==given.receipt))
        throw new Error('outcome_use_conflict');
      // Do not backfill by inference. A fresh explicit observation may name an exact old result,
      // but cannot change a conflicting earlier owner use.
      const legacy=priorUse(this.db,id);
      if(legacy?.revision&&(legacy.revision!==given.revision||legacy.receipt!==given.receipt))
        throw new Error(`integrated_revision_conflict: ${id} was already integrated at ${legacy.revision}`);
      if(!prior) this.db.prepare('INSERT INTO outcome_owner_use VALUES(?,?,?,?,?,?)')
        .run(report.receipt_id,id,use.resultDigest,given.revision,given.receipt,this.stamp());
    }
    const old=priorUse(this.db,id);
    if(old) {
      if(given.revision!==null&&old.revision!==null&&given.revision!==old.revision)
        throw new Error(`integrated_revision_conflict: ${id} was already integrated at ${old.revision}`);
      return {request_id:id,integrated_at:old.at,duplicate:true,revision:old.revision,receipt:old.receipt};
    }
    this.lifecycle(id,'integrated','fix-loop',reason);
    const at=priorUse(this.db,id).at;
    writeOwnerUse(this.db,id,{...given,actor:'fix-loop',at});
    // v3:476 "result fetched / decision used": a woken turn's continuation becomes used from this owner use receipt, the same
    // fact use_states.used counts. A read (get, wait, a consumer's receipt) or a workspace fetch never marks it used.
    markContinuationUsed(this.db,this.w2Effects,{requestId:id});
    return {request_id:id,integrated_at:at,duplicate:false,revision:given.revision,receipt:given.receipt};
  }); }
  releaseWaiterDelivery(id, reason='waiter disconnected') { return this.transaction(()=>{
    const row=this.db.prepare('SELECT * FROM notifications WHERE id=?').get(id);
    if(this.suppressStaleQuestion(row)) return;
    this.db.prepare("UPDATE notifications SET state='pending',next_at=0,last_error=? WHERE id=? AND state='waiting'").run(reason,id);
    this.suppressFinishedQuestions(row?.request_id??null);
  }); }
  // `retryInMs`: a destination's own earliest next try (the W2 ledger's backoff for a T3 start); the row waits at least that long.
  finishAttempt(id,attemptId,state,reason='',{retryInMs=0}={}) { return this.transaction(() => {
    // A simulated adapter outcome is never a durable delivery state.
    if(state==='preview') return;
    const row=this.db.prepare('SELECT kind,request_id,attempts,subscription_id,wake_kind,attempt_started_at FROM notifications WHERE id=?').get(id);
    const wait=Math.max(Math.min(60000,1000*2**Math.min(row.attempts,6)),Number.isSafeInteger(retryInMs)&&retryInMs>0?retryInMs:0);
    const changed=this.db.prepare('UPDATE notifications SET state=?,last_error=?,uncertain_reason=?,next_at=? WHERE id=? AND attempt_id=? AND state=\'sending\'').run(state,reason,state==='uncertain'?reason:null,Date.now()+wait,id,attemptId).changes;
    if(changed&&state==='delivered'&&row.kind==='event'&&['submit','rewake'].includes(row.wake_kind)) {
      const worker=this.db.prepare('SELECT worker FROM subscriptions WHERE id=?').get(row.subscription_id)?.worker;
      if(worker) this.openPickupDeadlines(worker,id);
    }
    if(changed&&state==='uncertain') openNoticeReconcile(this,id);
    // Webhook events are not a destination and write no lifecycle event.
    if(changed&&row.request_id&&['t3','blocker','watch'].includes(row.kind)&&(state==='delivered'||state==='uncertain')) this.lifecycle(row.request_id,state==='delivered'?'delivery_sent':'delivery_uncertain','system',row.kind);
  }); }
  recoverSends() { return this.transaction(() => {
    const liveOnly=t3DeliveryDryRun()?` AND NOT (${T3_OWNER_NOTICE})`: '';
    const rows=this.db.prepare(`SELECT id,kind,request_id,subscription_id,wake_kind FROM notifications WHERE state='sending'${liveOnly}`).all();
    for (const row of rows) {
      const ordinary=row.kind==='event'&&['submit','rewake'].includes(row.wake_kind)&&this.ordinaryRewake(
        this.db.prepare('SELECT * FROM subscriptions WHERE id=?').get(row.subscription_id),row.request_id);
      this.db.prepare("UPDATE notifications SET state=?,uncertain_reason='interrupted send' WHERE id=?")
        .run(row.kind==='event'&&!ordinary?'failed':'uncertain',row.id);
      openNoticeReconcile(this,row.id);
      if(row.request_id&&['t3','blocker','watch'].includes(row.kind)) this.lifecycle(row.request_id,'delivery_uncertain','system',`${row.kind}: interrupted send`);
    }
    for(const row of this.db.prepare(`SELECT * FROM notifications WHERE state='waiting'${liveOnly}`).all()) {
      // Absence of a local waiter Map is not evidence that another process died.
      if(!waiterOwnerGone(row.attempt_id)) continue;
      if(!this.suppressStaleQuestion(row)) this.db.prepare("UPDATE notifications SET state='pending',next_at=0,last_error='waiter owner exited' WHERE id=? AND state='waiting'").run(row.id);
    }
    this.suppressFinishedQuestions();
    return rows;
  }); }
  workerWakeSourceReady(row,blocked=this.destinationBlockRecheck()) {
    if(row.kind!=='event'||!['submit','rewake'].includes(row.wake_kind))return true;
    const offered=this.db.prepare(`SELECT request_id,payload,target_worker,execution,status FROM assignments WHERE request_id=COALESCE(
      CASE WHEN json_valid(?1) THEN json_extract(?1,'$.data.request_id') END,?2)`).get(row.body,row.request_id);
    if(!offered)return true;
    // The wake of a build waits here until the worker has room, and is then sent. Without a wake row the job would never be woken for.
    if(offered.status==='queued'&&this.diskBuildHold(offered.target_worker,JSON.parse(offered.payload)))return false;
    if(row.wake_kind==='submit'){
      const sub=this.db.prepare('SELECT * FROM subscriptions WHERE id=?').get(row.subscription_id);
      if(this.subscriptionActive(sub)&&this.namedWakeSubscription(sub)&&this.ordinaryWakeCredit(sub,offered.request_id,this.limits)<=0)return false;
    }
    return !blocked(offered.request_id,offered)&&this.repositoryOfferReady(JSON.parse(offered.payload),offered.target_worker);
  }
  due({t3DryRun=false}={}) {
    this.settleDelegatedLanding();
    const blocked=this.destinationBlockRecheck();
    const liveOnly=t3DryRun||t3DeliveryDryRun()?` AND NOT (${T3_OWNER_NOTICE})`: '';
    return this.db.prepare(`SELECT * FROM notifications WHERE kind IN ('event','t3','blocker','watch','break') AND state IN ('pending','failed') AND next_at<=? AND ${RESULT_SETTLED} AND NOT EXISTS(SELECT 1 FROM job_deletions WHERE request_id=notifications.request_id)${liveOnly} ORDER BY next_at,created_at,id`)
      .iterate(Date.now()).filter(row=>this.workerWakeSourceReady(row,blocked)).take(10).toArray();
  }
  uncertain(id) { return this.db.prepare("SELECT * FROM notifications WHERE state IN ('uncertain','uncertain_terminal') AND kind IN ('t3','watch','blocker','break') AND (? IS NULL OR request_id=?) ORDER BY COALESCE(last_reconciled_at,'') ASC,created_at ASC").all(id??null,id??null); }
  uncertainOne(id) {
    const row=this.db.prepare("SELECT * FROM notifications WHERE state IN ('uncertain','uncertain_terminal') AND kind IN ('t3','watch','blocker','break') AND request_id=? ORDER BY COALESCE(last_reconciled_at,'') ASC,created_at ASC LIMIT 1").get(id)??null;
    return row&&this.repeatedLooks.has(row.id)?{...row,last_reconciled_at:this.repeatedLooks.get(row.id)}:row;
  }
  uncertainDue(now=this.nowMs()) { return this.uncertainBatch(now,1)[0]??null; }
  uncertainBatch(now=this.nowMs(),limit=25,{excludeFixtureT3=false}={}) {
    if(!Number.isFinite(now)||!Number.isInteger(now)||!Number.isFinite(new Date(now-60000).getTime())) return [];
    if(!Number.isInteger(limit)||limit<1||limit>25) throw new Error('invalid reconciliation batch limit');
    const liveOnly=excludeFixtureT3?` AND NOT (${T3_OWNER_NOTICE})`: '';
    const due=this.db.prepare(`SELECT id,last_reconciled_at FROM notifications WHERE state IN ('uncertain','uncertain_terminal') AND kind IN ('t3','watch','blocker','event') AND next_at<=? AND (last_reconciled_at IS NULL OR last_reconciled_at<=?) AND NOT EXISTS(SELECT 1 FROM job_deletions WHERE request_id=notifications.request_id)${liveOnly} ORDER BY created_at ASC,id ASC`).all(now,iso(now-60000));
    const lookedAt=row=>this.repeatedLooks.get(row.id)??row.last_reconciled_at??'';
    const one=this.db.prepare('SELECT * FROM notifications WHERE id=?');
    return due.filter(row=>lookedAt(row)<=iso(now-60000)).sort((a,b)=>lookedAt(a)<lookedAt(b)?-1:lookedAt(a)>lookedAt(b)?1:0).slice(0,limit).map(row=>one.get(row.id));
  }
  fixtureT3AckBatch(after=null,now=this.nowMs()) {
    if(!Number.isFinite(now)||!Number.isInteger(now)||!Number.isFinite(new Date(now-60000).getTime())) return [];
    return this.db.prepare(`SELECT * FROM notifications WHERE state IN ('uncertain','uncertain_terminal')
      AND kind IN ('t3','watch','blocker','break') AND ${T3_OWNER_NOTICE}
      AND next_at<=? AND (last_reconciled_at IS NULL OR last_reconciled_at<=?) AND (? IS NULL OR id>?)
      ORDER BY id LIMIT 25`).all(now,iso(now-60000),after,after);
  }
  reconciled(id,state,reason,{attemptId,threadId,environmentId,targetWorker,attemptStartedAt,body,argv,assignmentStatus,deliveryMode,reportSnapshot}={}) { return this.transaction(() => {
    const row=this.db.prepare('SELECT n.*,a.thread_id,a.environment_id,a.target_worker FROM notifications n LEFT JOIN assignments a USING(request_id) WHERE n.id=?').get(id);
    // get() projects legacy empty thread/environment strings as null in the captured snapshot.
    if(!row||!['uncertain','uncertain_terminal'].includes(row.state)||row.attempt_id!==attemptId||row.attempt_started_at!==attemptStartedAt||row.body!==body||row.argv!==argv||(row.thread_id||null)!==threadId||(row.environment_id||null)!==environmentId||row.target_worker!==targetWorker) return false;
    const assignment=this.db.prepare('SELECT status,delivery delivery_mode FROM assignments WHERE request_id=?').get(row.request_id);
    if((assignment?.status??null)!==assignmentStatus||(assignment?.delivery_mode??null)!==deliveryMode) return false;
    const report=this.db.prepare('SELECT outcome,summary,result FROM reports WHERE request_id=?').get(row.request_id)??null;
    if(JSON.stringify(report)!==reportSnapshot) return false;
    // Missing proof cannot turn an aged unknown into a fresh retry cycle.
    if(row.state==='uncertain_terminal'&&state==='uncertain') state='uncertain_terminal';
    // The same answer again for a delivery that is already given up: only the time of the look is new. It stays in memory and
    // orders the next looks; after a restart these rows are looked at once more.
    if(state==='uncertain_terminal'&&row.last_reconciled_at&&row.uncertain_reason===reason&&row.last_error===reason) {
      this.repeatedLooks.set(id,this.stamp());
      return true;
    }
    this.repeatedLooks.delete(id);
    const changed=this.db.prepare("UPDATE notifications SET state=?,last_reconciled_at=?,uncertain_reason=?,last_error=?,next_at=? WHERE id=? AND state IN ('uncertain','uncertain_terminal') AND attempt_id IS ? AND attempt_started_at IS ? AND body IS ? AND argv IS ?").run(state,this.stamp(),['uncertain','uncertain_terminal'].includes(state)?reason:null,reason,this.nowMs()+60000,id,attemptId,attemptStartedAt,body,argv).changes;
    if(changed&&state==='delivered'&&row.request_id&&!['break','event'].includes(row.kind)) this.lifecycle(row.request_id,'reconciled','system',row.kind);
    return changed===1;
  }); }
  releaseAgedUncertain(observedIds=null) { return this.transaction(()=>{
    const now=this.nowMs(); if(!Number.isFinite(now)||!Number.isInteger(now)||!Number.isFinite(new Date(now).getTime())) return [];
    if(observedIds!==null&&(!Array.isArray(observedIds)||observedIds.length>25||observedIds.some(id=>typeof id!=='string'))) throw new Error('invalid observed reconciliation IDs');
    if(observedIds?.length===0) return [];
    const filter=observedIds===null?'':` AND id IN (${observedIds.map(()=>'?').join(',')})`;
    const candidates=this.db.prepare("SELECT * FROM notifications WHERE state='uncertain' AND kind IN ('t3','watch','blocker','event')"+filter+" ORDER BY COALESCE(attempt_started_at,created_at) ASC,COALESCE(last_reconciled_at,'') ASC,created_at ASC LIMIT 100").all(...(observedIds??[]));
    const released=[];
    for(const row of candidates) {
      const started=Date.parse(row.attempt_started_at||row.created_at);
      if(!Number.isFinite(started)||now<started||now-started<UNCERTAIN_DELIVERY_MAX_AGE_MS) continue;
      // The same terminal transition and owner alert as the W4 deadline handler (w4-obligation-kinds).
      const done=terminalizeUncertainNotice(this.db,row,this.stamp());
      if(!done) continue;
      released.push(done);
      if(released.length===25) break;
    }
    return released;
  }); }
  unloggedUncertainDeliveries() { return this.db.prepare('SELECT notification_id FROM uncertain_delivery_alerts WHERE logged_at IS NULL ORDER BY created_at,notification_id LIMIT 25').all(); }
  uncertainDeliveryLogged(id) { this.db.prepare('UPDATE uncertain_delivery_alerts SET logged_at=? WHERE notification_id=? AND logged_at IS NULL').run(this.stamp(),id); }
  // Use the live queue and delivery eligibility, not the IDs mentioned in a grouped wake.
  deadlineEligibleJobs(worker,blocked=this.destinationBlockRecheck()) {
    const rows=this.db.prepare(`SELECT a.request_id,a.payload,a.target_worker,a.execution,a.delivery,a.created_at FROM assignments a
      WHERE a.target_worker=? AND a.status='queued' AND a.cancelled_at IS NULL AND ${live(this.nowMs(),'a')} AND ${claimable('a')}${this.legacyClosedSql('a')}
      AND NOT EXISTS(SELECT 1 FROM facade_withdrawals f WHERE f.request_id=a.request_id)
      AND NOT EXISTS(SELECT 1 FROM local_attachment_bindings b WHERE b.work=a.request_id)`).all(worker)
      .filter(row=>!isReleaseProbeRow(row)&&!blocked(row.request_id,row)&&!this.diskBuildHold(worker,JSON.parse(row.payload))&&this.repositoryOfferReady(JSON.parse(row.payload),worker));
    // rel91: a pickup obligation opens only for work this worker's claim would grant now (offerRefusals, in queue order).
    const refused=this.offerRefusalsInQueueOrder(rows,worker,blocked);
    return rows.filter(row=>!refused.has(row.request_id));
  }
  deadlineCapacity(worker) {
    const subscriptions=this.activeSubscriptions().filter(sub=>sub.worker===worker);
    // Without a channel its places are still counted for the one who held it, or nobody would be told that its jobs wait.
    return this.workerCapacityEvidence(worker,subscriptions,this.limits,this.capacity,null,subscriptions.length?null:this.lostWakeChannel(worker)?.principal);
  }
  // Eligible jobs for this worker that have no open pickup row yet (read-only).
  unopenedPickupJobs(worker) {
    const open=this.db.prepare('SELECT 1 FROM pickup_deadlines WHERE request_id=? AND worker=? AND closed_at IS NULL');
    return this.deadlineEligibleJobs(worker).filter(row=>!open.get(row.request_id,worker));
  }
  openPickupDeadlines(worker,wakeId,{unopenedOnly=false}={}) {
    if(!this.db.isTransaction) throw new Error('pickup deadlines must be recorded with wake acceptance');
    const capacity=this.deadlineCapacity(worker);
    if(capacity.state!=='known'||!(capacity.free_lanes>0))return;
    const jobs=unopenedOnly?this.unopenedPickupJobs(worker):this.deadlineEligibleJobs(worker),at=this.stamp();
    // When a route changes, a fresh wake must not collide with the old route's ledger row.
    const current=this.db.prepare('SELECT worker FROM pickup_deadlines WHERE request_id=? AND closed_at IS NULL');
    for(const row of jobs) {
      const previous=current.get(row.request_id);
      if(previous&&previous.worker!==worker)this.deadlines.closePickup(row.request_id,'rerouted',at);
    }
    this.deadlines.wake({worker,jobs,capacity,wakeId,at,bound:this.limits.dispatchBoundMs??defaultRedeliveryLimits.dispatchBoundMs});
    // A worker's explicitly declared width may already be full, despite configured free lanes.
    if(this.allDeadlineLanesStarted(worker,capacity)) this.deadlines.clock(worker,at,true);
  }
  // Whether the sender's deadline ends this job now, by the one rule that the list, the claim and the sweep use.
  deadlinePassed(id) { return !!this.db.prepare(`SELECT 1 FROM assignments WHERE request_id=? AND ${expired(this.nowMs())}`).get(id); }
  openStartDeadline(a,worker,claimId,at) {
    // A start is seen only through workspace reads, and a workspace exists only for a job with one pinned input.
    let workspace=false;
    try { assignmentInput(JSON.parse(a.payload)); workspace=true; } catch { /* no workspace: the start cannot be observed */ }
    // W1: the start bound is a per-route policy clamped to the earlier job, grant-lease and run-cap bound.
    const held=this.db.prepare('SELECT lease_deadline_at,run_cap_deadline_at FROM claims WHERE request_id=? AND claim_id=?').get(a.request_id,claimId);
    const ms=value=>value?Date.parse(value):null,atMs=Date.parse(at);
    // A deadline in the past, on a job that was just claimed, is one that an answer lifted.
    const due=ms(this.db.prepare('SELECT valid_until FROM assignments WHERE request_id=?').get(a.request_id)?.valid_until);
    // R3 (audit ruling 12-15): a route-width record's pending_start_ms qualifies the route; with the go-live switch off the record is ignored.
    const {bound_ms,policy}=pendingStartBound({worker,legacyBoundMs:this.limits.startBoundMs??defaultRedeliveryLimits.startBoundMs,atMs,
      routePendingStartMs:w1Live()?routePendingStartMs(this,worker):null,
      jobDeadlineMs:due>atMs?due:null,
      leaseDeadlineMs:ms(held?.lease_deadline_at),runCapMs:ms(held?.run_cap_deadline_at)});
    this.deadlines.claim({requestId:a.request_id,claimId,worker,at,bound:bound_ms,policy,
      observable:workspace&&this.workspaceReadsAvailable(worker,a.request_id)});
    this.updatePickupClock(worker,at);
  }
  deadlineClaimActive(row) {
    const claim=this.db.prepare(`SELECT c.* FROM claims c JOIN assignments a USING(request_id)
      WHERE c.request_id=? AND c.claim_id=? AND c.state='active' AND a.status='claimed' AND a.cancelled_at IS NULL`).get(row.request_id,row.claim_id);
    return !!claim&&!this.leaseExpired(claim);
  }
  pickupDeadlineClosure(row,eligible=null) {
    const a=this.db.prepare(`SELECT target_worker,status,cancelled_at,cancelled_reason,
      EXISTS(SELECT 1 FROM facade_withdrawals f WHERE f.request_id=a.request_id) withdrawn,
      ${expired(this.nowMs(),'a')} expired FROM assignments a WHERE request_id=?`).get(row.request_id);
    if(!a||a.withdrawn)return 'withdrawn';
    if(a.target_worker!==row.worker)return 'rerouted';
    if(a.expired||a.cancelled_reason==='expired')return 'expired';
    if(a.cancelled_at||a.status==='cancelled')return 'cancelled';
    if(a.status!=='queued')return a.status==='claimed'?'claimed_elsewhere':'no_longer_queued';
    if(eligible&&!eligible(row.worker).has(row.request_id))return 'not_eligible';
    return null;
  }
  // One eligibility read per worker for a sweep or a status view.
  deadlineEligibility() {
    const sets=new Map(),blocked=this.destinationBlockRecheck();
    return worker=>{ if(!sets.has(worker))sets.set(worker,new Set(this.deadlineEligibleJobs(worker,blocked).map(row=>row.request_id))); return sets.get(worker); };
  }
  // The historical method name refers to pickup only: a held place prevents another pickup even before its start is observed.
  // Pending starts have their own independent deadline and still warn there.
  allDeadlineLanesStarted(worker,capacity=this.deadlineCapacity(worker)) {
    if(capacity.state!=='known'||!Number.isSafeInteger(capacity.lane_capacity)||capacity.lane_capacity<=0)return false;
    // Explicit max_jobs is the worker's stated width; the implicit finish-handoff
    // default of one is not a declaration (see workers.mjs). This is pickup evidence only.
    const declared=this.workers?.workers?.get(worker)?.finishHandoff?.declaredMaxJobs;
    const narrower=Number.isSafeInteger(declared)&&declared>0&&declared<capacity.lane_capacity;
    if(capacity.free_lanes!==0&&!narrower)return false;
    const width=narrower?declared:capacity.lane_capacity;
    const active=this.db.prepare(`SELECT c.* FROM assignments a CROSS JOIN claims c USING(request_id)
      WHERE c.worker=? AND c.state='active' AND a.status='claimed' AND a.cancelled_at IS NULL`).all(worker)
      .filter(claim=>!this.leaseExpired(claim)&&(capacity.scope!=='principal'||claim.lane_scope==='worker'||claim.lane_key===capacity.principal));
    return active.length>=width;
  }
  updatePickupClock(worker,at=this.stamp()) {
    if(!this.db.prepare('SELECT 1 FROM pickup_deadlines WHERE worker=? AND closed_at IS NULL LIMIT 1').get(worker))return;
    this.deadlines.clock(worker,at,this.pickupClockStopped(worker));
  }
  // Nobody can take a job while the owner has paused handing them out, so that time is no wait for the worker.
  pickupClockStopped(worker) { return this.paused()||this.allDeadlineLanesStarted(worker); }
  dotLivenessSnapshot(eligible,policy) {
    const worker='dot',empty={state:'unknown'};
    if(!policy||this.paused()||!this.workers.workers.has(worker)||this.holdingBreak(worker)||
        this.capacityHoldUntil(worker))return {ready:new Set(),capacity:empty};
    const capacity=this.deadlineCapacity(worker), ready=new Set(eligible(worker));
    // Pull work is a separately sealed route. Its existing queue is not copied, rerouted or acquired.
    if(this.policyAdmit&&capacity.free_lanes>0) {
      const rows=this.db.prepare(`SELECT request_id FROM policy_work_orders WHERE state='queued' AND child_request_id IS NULL
        AND EXISTS(SELECT 1 FROM json_each(routing,'$.allowed_workers') WHERE value='dot') ORDER BY service_sequence,request_id LIMIT 50`).all();
      for(const row of rows)if(this.dotLivenessRecheck(row.request_id,false)?.ready)ready.add(row.request_id);
    }
    return {ready,capacity};
  }
  dotLivenessRecheck(id,ordinary) {
    if(ordinary) {
      // Fresh transaction guard even when the deadline sweep already supplied this id.
      return {ready:!this.pickupDeadlineClosure({request_id:id,worker:'dot'})&&
        !this.destinationBlockRecheck()(id)};
    }
    if(!this.policyAdmit)return null;
    const candidate=this.pullQueue.w1Order(id,'dot');
    if(!candidate||!this.pullQueue.w1OrderSelectable(candidate,'dot',this.policyAdmit))return null;
    const workers=JSON.parse(candidate.order.routing).allowed_workers;
    const alternate=workers.find(worker=>worker!=='dot'&&this.workers.workers.has(worker)&&!this.holdingBreak(worker)&&
      !this.capacityHoldUntil(worker)&&this.pullQueue.w1OrderSelectable(candidate,worker,this.policyAdmit));
    return {ready:true,alternate};
  }
  // No wake can start the clock of a job whose worker has lost its channel, so it starts here.
  openLostChannelDeadlines(worker) { this.inTransaction(()=>{
    if(this.lostWakeChannel(worker)) this.openPickupDeadlines(worker,`lost:${worker}:${this.stamp()}`,{unopenedOnly:true});
  }); }
  // A fault in one worker's records undoes only that worker's part: its rows stay open and its wait counts as unknown. `onFault` hears of it once.
  sweepDispatchDeadlines(policy=this.limits.dotLivenessLadder,onFault=()=>{}) { return this.inTransaction(()=>{
    const eligible=this.deadlineEligibility(),faulty=new Set();
    const fault=worker=>{if(!faulty.has(worker)){faulty.add(worker);onFault(worker);}};
    const of=(worker,read,otherwise)=>{
      if(faulty.has(worker))return otherwise;
      try {return read();} catch {fault(worker);return otherwise;}
    };
    this.deadlines.sweep(this.stamp(),{pickupClosure:row=>this.pickupDeadlineClosure(row,eligible),
      claimStillActive:row=>this.deadlineClaimActive(row),allLanesStarted:worker=>this.pickupClockStopped(worker),onFault:fault});
    this.scanPickupNotices((worker,read)=>of(worker,read,'unknown'));
    const snapshot=of('dot',()=>this.dotLivenessSnapshot(eligible,policy),null);
    if(!snapshot)return null;
    const {ready,capacity}=snapshot;
    return observeDotLiveness(this,{policy,ready,capacity,recheck:id=>this.dotLivenessRecheck(id,eligible('dot').has(id))});
  }); }
  // Why a waiting job's pickup clock is or is not running now. Only 'eligible' can count toward a pickup notice.
  pickupStageState(row,capacityOf) {
    if(this.paused()) return 'held';
    const capacity=capacityOf(row.worker);
    if(capacity.state!=='known') return 'unknown';
    if(this.allDeadlineLanesStarted(row.worker,capacity)) return 'held';
    // On a break or a capacity hold nobody is asked to take the job. That is no wait; the deadlines themselves run on as before.
    if(this.holdingBreak(row.worker)||this.capacityHoldUntil(row.worker)) return 'blocked';
    if(!(capacity.free_lanes>0)) return 'full';
    return 'eligible';
  }
  // Bounded due scan for the 180 s / 360 s pickup notices. It records notice intents only; it never moves work.
  scanPickupNotices(of=(_worker,read)=>read()) {
    if(!this.db.prepare('SELECT 1 FROM pickup_deadlines WHERE closed_at IS NULL LIMIT 1').get())return;
    this.inTransaction(()=>{
      // The stage is worker-wide: check occupancy just once per worker per scan.
      const stages=new Map();
      const result=this.deadlines.evidence.scan(this.stamp(),row=>{
        if(!stages.has(row.worker)) stages.set(row.worker,of(row.worker,()=>this.pickupStageState(row,worker=>this.deadlineCapacity(worker))));
        return stages.get(row.worker);
      });
      this.db.prepare(`INSERT INTO bridge_state(key,value) VALUES('pickup_scan',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(JSON.stringify(result));
    });
  }
  // An authenticated worker poll: records the poll stage and fresh capacity. It must never fail the poll.
  // Poll-only is a qualified authenticated pull (v3 W1.3), so a poll that lists queued work with
  // known free lanes opens the pickup rows a delivered push wake would have opened; otherwise a
  // worker with no subscription could list forever without claiming and the owner is never told.
  // Opening rows only records evidence: the due scan raises notices and never moves work.
  recordPickupPoll({worker,freeSlots}) {
    try {
      // Read first: a poll with nothing to record takes no write transaction (the poll path stays read-only).
      // Rows open only for eligible jobs that lack one, so a job queued while another row is open still
      // gets its own row, and an idle poll (no such job) never takes the writer lock.
      const openRow=()=>this.db.prepare('SELECT 1 FROM pickup_deadlines WHERE worker=? AND closed_at IS NULL LIMIT 1').get(worker);
      const roomReported=!(Number.isInteger(freeSlots)&&freeSlots<=0);
      const needsRows=()=>{
        if(!roomReported)return false;
        const capacity=this.deadlineCapacity(worker);
        return capacity.state==='known'&&capacity.free_lanes>0&&this.unopenedPickupJobs(worker).length>0;
      };
      // The queue scan runs here, before the write lock; inside it, openPickupDeadlines re-reads only when rows may open.
      const hadRow=!!openRow(),missing=needsRows();
      if(!hadRow&&!missing)return;
      this.inTransaction(()=>{
        if(missing) this.openPickupDeadlines(worker,`poll:${worker}:${this.stamp()}`,{unopenedOnly:true});
        if(openRow()) this.deadlines.evidence.poll(worker,freeSlots,this.stamp());
      });
    } catch { /* evidence is observation, never admission */ }
  }
  dispatchDeadlineSettlementEvidence() { return this.deadlines.settlementEvidence(); }
  dispatchDeadlineRoundCandidates({worker,limit,cutoff}={}) {
    if(!this.deadlines.observeSettlements) return {status:'disabled'};
    if(this.db.isTransaction) return {status:'unverified_transaction'};
    if(!this.workers.workers.has(worker)) return {status:'unverified_scope'};
    return this.deadlines.selectLapsedRound({worker,limit,cutoff,observedAt:this.stamp()});
  }
  recheckDispatchDeadlineRound({worker,limit,cutoff,snapshot}={}) {
    const current=this.dispatchDeadlineRoundCandidates({worker,limit,cutoff});
    return this.deadlines.compareLapsedRound(current,snapshot);
  }
  dispatchDeadlineRoundObservation(worker) {
    if(!this.deadlines.observeSettlements) return {status:'disabled'};
    if(this.db.isTransaction) return {status:'unverified_transaction'};
    if(!this.workers.workers.has(worker)) return {status:'unverified_scope'};
    return this.deadlines.localRoundObservation(worker);
  }
  assessDispatchDeadlineRoundDepartures({worker,limit,cutoff,snapshot}={}) {
    if(!this.deadlines.observeSettlements) return {status:'disabled'};
    if(this.db.isTransaction) return {status:'unverified_transaction'};
    if(!this.workers.workers.has(worker)) return {status:'unverified_scope'};
    try {
      return this.transaction(()=>this.deadlines.assessLocalRoundDepartures(
        {worker,limit,cutoff,observedAt:this.stamp()},snapshot));
    } catch { return {status:'unverified_storage'}; }
  }
  dispatchDeadlineRoundDepartureObservation(worker,digest) {
    if(!this.deadlines.observeSettlements) return {status:'disabled'};
    if(this.db.isTransaction) return {status:'unverified_transaction'};
    if(!this.workers.workers.has(worker)) return {status:'unverified_scope'};
    return this.deadlines.localRoundDepartureObservation(worker,digest);
  }
  recordDispatchDeadlineRoundDepartures({worker,limit,cutoff,snapshot}={}) {
    if(!this.deadlines.observeSettlements) return {status:'disabled'};
    if(this.db.isTransaction) return {status:'unverified_transaction'};
    if(!this.workers.workers.has(worker)) return {status:'unverified_scope'};
    try {
      return this.transaction(()=>this.deadlines.recordLocalRoundDepartures(
        {worker,limit,cutoff,observedAt:this.stamp()},snapshot));
    } catch { return {status:'unverified_storage'}; }
  }
  dispatchDeadlineEmptyRoundObservation(worker,digest) {
    if(!this.deadlines.observeSettlements) return {status:'disabled'};
    if(this.db.isTransaction) return {status:'unverified_transaction'};
    if(!this.workers.workers.has(worker)) return {status:'unverified_scope'};
    return this.deadlines.localEmptyRoundObservation(worker,digest);
  }
  recordDispatchDeadlineEmptyRound({worker,limit,cutoff,snapshot}={}) {
    if(!this.deadlines.observeSettlements) return {status:'disabled'};
    if(this.db.isTransaction) return {status:'unverified_transaction'};
    if(!this.workers.workers.has(worker)) return {status:'unverified_scope'};
    try {
      return this.transaction(()=>this.deadlines.recordLocalEmptyRound(
        {worker,limit,cutoff,observedAt:this.stamp()},snapshot));
    } catch { return {status:'unverified_storage'}; }
  }
  recordDispatchDeadlineRoundObservation({worker,limit,cutoff,snapshot}={}) {
    if(!this.deadlines.observeSettlements) return {status:'disabled'};
    if(this.db.isTransaction) return {status:'unverified_transaction'};
    if(!this.workers.workers.has(worker)) return {status:'unverified_scope'};
    try {
      // Only the outer Store writer returns a receipt, after SQLite commits it.
      return this.transaction(()=>this.deadlines.recordLocalRoundObservation(
        {worker,limit,cutoff,observedAt:this.stamp()},snapshot,this.workers.workers));
    } catch { return {status:'unverified_storage'}; }
  }
  dispatchObligations() {
    // Keep the old status key; project the new open deadlines rather than the old per-worker row.
    const eligible=this.deadlineEligibility(),rows=[];
    // Show at most 100 live obligations; rows that are over do not count, and one status reads at most 1000 of them.
    for(const {paused_ms,paused_since,...row} of this.db.prepare(`SELECT wake_id id,request_id,worker,opened_at,bound_ms,paused_ms,paused_since,
      CASE WHEN lapsed_at IS NULL THEN 'open' ELSE 'overdue' END state
      FROM pickup_deadlines WHERE closed_at IS NULL ORDER BY opened_at,id LIMIT 1000`).iterate()) {
      if(this.pickupDeadlineClosure(row,eligible))continue;
      rows.push({...row,age_ms:pickupAge({opened_at:row.opened_at,paused_ms,paused_since},this.nowMs())});
      if(rows.length===100)break;
    }
    return rows;
  }
  eventResult(subscriptionId,status) { this.db.prepare('UPDATE subscriptions SET last_event_2xx_at=CASE WHEN ? BETWEEN 200 AND 299 THEN ? ELSE last_event_2xx_at END,auth_failures=CASE WHEN ? IN (401,403) THEN auth_failures+1 ELSE 0 END WHERE id=?').run(status,this.stamp(),status,subscriptionId); }
  adopt(id,ownerToken) { return this.transaction(() => { const row=this.db.prepare('SELECT owner_hash FROM assignments WHERE request_id=?').get(id); if(!row) throw new Error('assignment not found'); if(row.owner_hash) throw new Error('request already owned'); this.db.prepare('UPDATE assignments SET owner_hash=? WHERE request_id=?').run(hash(ownerToken),id); return {request_id:id,adopted:true}; }); }
  claimHistoryTime(worker,latest=false) {
    return this.db.prepare(`SELECT claimed_at FROM claims WHERE CAST(worker AS TEXT)=? ORDER BY claimed_at ${latest?'DESC':'ASC'} LIMIT 1`).get(worker)?.claimed_at??null;
  }
  // rel91: a repeated identical notice raises told_count and last_told_at on its pending row (tell).
  ensureMessageRepeatColumns() {
    const columns=new Set(this.db.prepare("SELECT name FROM pragma_table_info('messages')").all().map(c=>c.name));
    if(!columns.has('inbox_listings')) this.db.exec('ALTER TABLE messages ADD COLUMN inbox_listings INTEGER NOT NULL DEFAULT 0');
    if(!columns.has('told_count')) this.db.exec('ALTER TABLE messages ADD COLUMN told_count INTEGER NOT NULL DEFAULT 1');
    if(!columns.has('last_told_at')) this.db.exec('ALTER TABLE messages ADD COLUMN last_told_at TEXT');
  }
  // rel91: how long a worker may leave claimable work unclaimed before status calls it stalled. limits.workerStallMs, then
  // DALAN_WORKER_STALL_MINUTES, then 30 minutes.
  workerStallMs(limits=this.limits) {
    if(Number.isFinite(limits?.workerStallMs)&&limits.workerStallMs>0) return limits.workerStallMs;
    const minutes=Number(readEnv('DALAN_WORKER_STALL_MINUTES'));
    return Number.isFinite(minutes)&&minutes>0?minutes*60_000:30*60_000;
  }
  // A current free-lane snapshot cannot tell how long a worker had ready work and room together.
  static workerStall({eligible,lastClaimAt,lastPollAt,freeLanes,paused,onBreak,now,thresholdMs,coverage}) {
    const facts={threshold_ms:thresholdMs,claimable_queued:eligible?.count??0,last_claim_at:lastClaimAt??null,last_list_pending_at:lastPollAt??null};
    if(!eligible?.count||paused||onBreak||freeLanes===0) return {state:'ok',...facts};
    const eligibleSince=Math.max(Date.parse(eligible.oldest),lastClaimAt?Date.parse(lastClaimAt):-Infinity);
    if(!Number.isFinite(eligibleSince)||now-eligibleSince<thresholdMs) return {state:'ok',...facts};
    const observedSince=Math.max(eligibleSince,coverage?.start_ms??Infinity);
    const observedFor=(coverage?.end_ms??0)-observedSince;
    if(!(freeLanes>0)||coverage?.state!=='starved'||coverage.end_ms>now||now-coverage.end_ms>2*starvationSampleMs||observedFor<thresholdMs)
      return {state:'unknown',reason:'insufficient_continuous_observation',...facts};
    const polled=!!lastPollAt&&Date.parse(lastPollAt)>=observedSince;
    return {state:'stalled',reason:polled?'polls_with_free_lanes_without_claiming':'no_claims',since:new Date(observedSince).toISOString(),
      stalled_for_ms:observedFor,...facts};
  }
  claimHistoryWorkers() {
    // Seek past the previous binary-sorted worker rather than scan its claim rows.
    const first=this.db.prepare('SELECT CAST(worker AS TEXT) worker FROM claims WHERE CAST(worker AS TEXT)>=? ORDER BY CAST(worker AS TEXT) LIMIT 1');
    const next=this.db.prepare('SELECT CAST(worker AS TEXT) worker FROM claims WHERE CAST(worker AS TEXT)>? ORDER BY CAST(worker AS TEXT) LIMIT 1');
    const workers=[];
    for(let row=first.get('');row;row=next.get(row.worker)) workers.push(row.worker);
    return workers;
  }
  status({limits=this.limits,capacity=this.capacity}={}) {
    // Queued counts are live: rows past valid_until are reported as queued_expired, and protocol jobs past retention are
    // left out, never counted as queue, cap or throttle room.
    const queuedExpired=this.queuedExpired(), queuedExpiredRequeued=this.queuedExpiredRequeued();
    // One rule for every count of queued jobs here: only those that a worker can still take. status names the others in stranded_legacy.
    const canBeTaken=`${live(this.nowMs())} AND ${claimable('assignments')}${this.legacyClosedSql('assignments')}`;
    const counts=readStatusAssignmentCounts(this.db,canBeTaken);
    const sub=this.db.prepare("SELECT * FROM subscriptions WHERE worker='dot' ORDER BY verified_at DESC LIMIT 1").get();
    const allActive=this.activeSubscriptions();
    const active=allActive.filter(sub=>sub.worker==='dot');
    // Status ages and names the job with the oldest submit time; the fair_requeue stamp only orders the queue.
    const oldest=this.db.prepare(`SELECT min(created_at) oldest FROM assignments WHERE target_worker='dot' AND status='queued' AND ${live(this.nowMs())} AND ${claimable('assignments')}${this.legacyClosedSql('assignments')}`).get().oldest;
    const lastClaim=this.claimHistoryTime('dot',true);
    const uncertain=this.db.prepare("SELECT count(*) n FROM notifications WHERE state='uncertain' AND kind IN ('t3','watch','blocker','break','event')").get().n;
    const pause=this.pause();
    const queuedByWorker=new Map(this.db.prepare(`WITH live_queue AS (
      SELECT target_worker worker,request_id,min(created_at) OVER (PARTITION BY target_worker) oldest,
        count(*) OVER (PARTITION BY target_worker) n,
        row_number() OVER (PARTITION BY target_worker ORDER BY created_at,request_id) rank
      FROM assignments WHERE status='queued' AND cancelled_at IS NULL ${this.workers.legacy?'AND skipped_at IS NULL':''} AND ${live(this.nowMs())} AND ${claimable('assignments')}${this.legacyClosedSql('assignments')})
      SELECT worker,n,oldest,request_id FROM live_queue WHERE rank=1`).all().map(r=>[r.worker,r]));
    const dotQueuedWithoutSubscription=active.length===0&&!!this.db.prepare(`SELECT 1 FROM assignments WHERE target_worker='dot' AND status='queued' AND ${live(this.nowMs())} AND ${claimable('assignments')}${this.legacyClosedSql('assignments')} LIMIT 1`).get();
    const subscription={state:!sub?'absent':sub.state==='revoked'?'revoked':sub.rotation_blocked?'rotation_blocked':sub.auth_failures>=3?'callback_blocked':sub.expires_at<=this.stamp()?'expired':'active',expires_at:sub?.expires_at||null,last_verified_at:sub?.verified_at||null,last_event_2xx_at:sub?.last_event_2xx_at||null,last_claim_at:lastClaim,principal:sub?.principal||null,auth_failures:sub?.auth_failures||0};
    const priority_counts=Object.fromEntries(['normal','background'].map(priority=>[priority,Object.fromEntries(['queued','claimed'].map(status=>[status,this.db.prepare(`SELECT count(*) n FROM assignments WHERE priority=? AND status=? AND (status<>'queued' OR (${canBeTaken}))`).get(priority,status).n]))]));
    const throttle=this.rollingUsage(limits);
    const budget={window:'rolling_24h',calls_used:throttle.tool_calls_last_24h,calls_cap:throttle.max_tool_calls_per_24h,
      bytes_used:throttle.response_bytes_last_24h,bytes_cap:throttle.max_response_bytes_per_24h};
    budget.remaining_fraction=Math.round(Math.max(0,Math.min(1,1-budget.calls_used/budget.calls_cap,1-budget.bytes_used/budget.bytes_cap))*1000)/1000;
    const denied=this.deniedQueued();
    // One lane-charges read per worker for this request, shared by capacity evidence and lease recovery (R-20).
    const stopsByWorker=new Map(), stopsFor=worker=>{
      if(!stopsByWorker.has(worker)) stopsByWorker.set(worker,this.chargesWithoutStopProof(worker));
      return stopsByWorker.get(worker);
    };
    const dotCapacity=this.workerCapacityEvidence('dot',active,limits,capacity,
      active.length||this.signalPollSubject?.('dot')?stopsFor('dot'):null);
    const freeLanes=dotCapacity.free_lanes;
    const legacyScope=this.workers.legacy===true||this.workers.workers.has('dot')?'dot':'none';
    const dispatchState=(free,first)=>({
      state:pause?'paused':free===null?'unknown':free<=0?'full':(first?.n??0)>0?'dispatch_gap':'supply_gap',
      free_lanes:free,queued_live:first?.n??0,oldest_unclaimed_age_ms:first?.oldest?this.nowMs()-Date.parse(first.oldest):null,
      oldest_unclaimed_request_id:first?.request_id??null
    });
    const dispatch={scope:legacyScope,...dispatchState(freeLanes,queuedByWorker.get('dot'))};
    // Use the canonical abandonment only, not its companion detach or requeue events.
    // One index range for the whole status projection; include workers known only through a hand-back.
    const statusNow=this.nowMs();
    const handbacks=new Map(this.db.prepare(`SELECT worker,sum(at>=?) last_hour,count(*) last_24h
      FROM lifecycle_events WHERE type='abandoned' AND at>=? AND at<=?
        AND source='live' AND actor='system' AND reason GLOB 'unworked:*' GROUP BY worker`)
      .all(iso(statusNow-HOUR),iso(statusNow-24*HOUR),iso(statusNow))
      .map(({worker,...counts})=>[worker,counts]));
    const workerNames=new Set([...this.workers.workers.keys(),...statusAssignmentWorkers(this.db),...this.claimHistoryWorkers(),...handbacks.keys()]);
    // Work remains eligible while waiting for a lane. Use the same snapshot for worker queue and push status.
    const blocked=this.destinationBlockRecheck(), eligibleByWorker=new Map();
    const liveQueuedRows=this.queuedRows(blocked);
    for(const row of this.db.prepare(`SELECT a.request_id,a.target_worker,a.execution,a.payload,a.created_at
        FROM assignments a WHERE a.status='queued' AND a.cancelled_at IS NULL
          AND ${live(statusNow,'a')} AND ${claimable('a')}${this.legacyClosedSql('a')}
          AND NOT EXISTS(SELECT 1 FROM facade_withdrawals f WHERE f.request_id=a.request_id)
          AND NOT EXISTS(SELECT 1 FROM local_attachment_bindings x WHERE x.work=a.request_id)`).all()){
      if(blocked(row.request_id,row)||this.diskBuildHold(row.target_worker,JSON.parse(row.payload))||!this.repositoryOfferReady(JSON.parse(row.payload),row.target_worker))continue;
      const eligible=eligibleByWorker.get(row.target_worker);
      eligibleByWorker.set(row.target_worker,{
        count:(eligible?.count??0)+1,
        oldest:eligible&&eligible.oldest<row.created_at?eligible.oldest:row.created_at,
      });
    }
    const history=this.db.prepare('SELECT verified_at,expires_at,state,rotation_blocked,auth_failures,last_event_2xx_at FROM subscriptions WHERE worker=? ORDER BY verified_at DESC,id DESC LIMIT 1');
    const expiry=this.db.prepare("SELECT max(expires_at) at FROM subscriptions WHERE worker=? AND state='active' AND expires_at<=?");
    const stallEligibleByWorker=new Map();
    // An open episode of the alert for a worker that asked for jobs regularly and stopped (alerts.mjs).
    const stoppedAsking=this.db.prepare('SELECT 1 FROM alert_episodes WHERE condition=? AND active=1');
    // One read of the pickup history for all workers, kept for the status window. The alert itself reads it afresh.
    // The same read tells what is usual for a worker whose jobs stay with it (src/named-wait.mjs).
    const pickupReads=this.cachedStatusRead('pickup_alert',at=>Object.fromEntries([...workerNames].map(worker=>{
      const waits=pickupWaits(this.db,worker,at);
      return [worker,{alert:pickupAlertTime(this.db,worker,limits,at,waits),usual:namedWaitUsual(this.db,worker,at,waits)}];
    }))).value;
    const pickupAlerts=Object.fromEntries(Object.entries(pickupReads).map(([worker,read])=>[worker,read.alert]));
    const namedJobWaits=[];
    const by_worker=Object.fromEntries([...workerNames].sort().map(worker=>{
      const workerSubscriptions=allActive.filter(row=>row.worker===worker);
      const liveness=this.liveness(limits,capacity,worker),expired=this.queuedExpired(worker);
      const requeued=this.queuedExpiredRequeued(worker);
      const workerCounts=readStatusAssignmentCounts(this.db,canBeTaken,worker);
      const liveQueued=liveQueuedRows.filter(row=>row.target_worker===worker);
      const queuedNormal=liveQueued.filter(row=>row.priority==='normal').length;
      const breakView=this.workerBreakView(worker), hold=breakView?.source==='owner';
      const workerCapacity=this.workerCapacityEvidence(worker,workerSubscriptions,limits,capacity,
        workerSubscriptions.length||this.signalPollSubject?.(worker)?stopsFor(worker):null);
      // Say what is wrong, not only that its free places are unknown.
      if(workerCapacity.unknown_reason==='no_active_subscription') {
        // This is only a better word, so a fault in it must not cost the whole status.
        try {if(this.lostWakeChannel(worker)) workerCapacity.unknown_reason='connection_lost';} catch {}
      }
      const eligibleJobs=this.deadlineEligibleJobs(worker,blocked),eligibleIds=new Set(eligibleJobs.map(row=>row.request_id));
      const oldestEligible=eligibleJobs.reduce((oldest,row)=>!oldest||row.created_at<oldest?row.created_at:oldest,null);
      stallEligibleByWorker.set(worker,{count:eligibleJobs.length,oldest:oldestEligible});
      // Not while Dalan or this worker is paused: then no worker takes a job, and the wait says nothing about this one. The rest is
      // the rule of the pickup alert (late() in src/adaptive-pickup-alert.mjs): a worker is late only with a free place.
      if(!pause&&!hold&&eligibleJobs.length) {
        // A damaged record of one worker's connection must not cost the status: then nothing is called late.
        let canTake=false;
        try {
          const seen=this.deadlineCapacity(worker);
          canTake=seen.state==='known'&&seen.free_lanes>0&&!this.allDeadlineLanesStarted(worker,seen)&&!this.capacityHoldUntil(worker);
        } catch {}
        const named=namedJobWait(this.db,worker,eligibleJobs,pickupReads[worker]?.usual??null,statusNow,canTake);
        if(named) namedJobWaits.push(named);
      }
      const deadlines=this.deadlines.view(worker,eligibleJobs,workerCapacity,statusNow,
        row=>this.pickupDeadlineClosure(row,()=>eligibleIds),row=>this.deadlineClaimActive(row));
      // A background job can be waiting its turn without a missed pickup; this is status only, not a wake or a page.
      if(!pause&&this.allDeadlineLanesStarted(worker,workerCapacity)) {
        deadlines.pickup.capacity_full=true;
        deadlines.pickup.waiting_turn=liveQueued.filter(row=>row.priority==='background').length;
      }
      if(deadlines.pickup.eligible_not_woken>0){
        // Name the gate holding each not-woken job, not just the count.
        const woken=new Set(this.db.prepare('SELECT request_id FROM pickup_deadlines WHERE worker=? AND closed_at IS NULL').all(worker).map(row=>row.request_id));
        const reasons={};
        for(const job of eligibleJobs){
          if(woken.has(job.request_id))continue;
          const sub=workerSubscriptions.find(row=>this.ordinaryRewake(row,job.request_id));
          const reason=!workerSubscriptions.length?'no_subscription':!sub?'not_ordinary_rewake':
            this.ordinaryRewakeGate(sub,job.request_id,limits)??'rewake_due';
          reasons[reason]=(reasons[reason]??0)+1;
        }
        deadlines.pickup.eligible_not_woken_reasons=reasons;
      }
      const eligible=eligibleByWorker.get(worker);
      const push=workerPushStatus({eligible:eligible?.count??0,oldestEligibleAt:eligible?.oldest??null,
        liveCount:workerSubscriptions.filter(sub=>this.admissionSubscriptionReady(sub)&&sub.verified_at).length,
        last:history.get(worker),lastExpiry:expiry.get(worker,iso(statusNow)).at,
        lastPoll:liveness.last_list_pending_at,now:statusNow,routeManaged:this.workers.workers.has(worker),
        signalPoll:!!this.signalPollSubject?.(worker)});
      const noCommands=this.cannotRunCommands(worker);
      const quiet=liveQueued.length?this.quietWorker(worker,statusNow):null;
      return [worker,{scope:'worker',...deadlines,pickup_alert:pickupAlerts[worker]??null,unworked_handbacks:handbacks.get(worker)??{last_hour:0,last_24h:0},wake_mode:this.workerMode(worker),...(stoppedAsking.get('worker_silent:'+worker)?{stopped_asking:true}:{}),...(quiet?{unanswered_wakes:quiet}:{}),...(noCommands?{cannot_run_commands:noCommands}:{}),event_subscription:push,queued_without_active_subscription:push.queued_without_verified_subscription,...(breakView?{worker_break:breakView}:{}),...(Object.hasOwn(limits.workerHeartbeatMs??{},worker)?{heartbeat_ms:limits.workerHeartbeatMs[worker]}:{}),counts:workerCounts,queued_expired:expired,queued_expired_requeued:requeued,active_claims:liveness.claimed_outer_count,queued_live:liveQueued.length,queued_normal:queuedNormal,queued_waiting:liveQueued.filter(row=>row.priority==='normal'&&row.caller_waiting===1).length,queued_waiting_background:liveQueued.filter(row=>row.priority==='background'&&row.caller_waiting===1).length,subscriptions_active:workerSubscriptions.length,capacity:workerCapacity,last_call_at:liveness.last_worker_call_at,last_list_pending_at:liveness.last_list_pending_at,stale_claims:liveness.stale_claims,queue_classes:liveness.queue_classes,unclaimed_after_reannounce:liveness.unclaimed_after_reannounce,oldest_claim_age_ms:liveness.oldest_claim_age_ms,oldest_claim_progress_age_ms:liveness.oldest_claim_progress_age_ms,oldest_unclaimed_event_2xx_age_ms:liveness.oldest_unclaimed_event_2xx_age_ms,silence_ms:liveness.worker_silence_ms}];
    }));
    // rel91: name a worker that leaves claimable work unclaimed past the threshold with lanes free.
    const stallMs=this.workerStallMs(limits);
    const stallCoverage=this.db.prepare('SELECT state,start_ms,end_ms FROM worker_starvation_intervals WHERE worker=? ORDER BY start_ms DESC LIMIT 1');
    for(const [worker,view] of Object.entries(by_worker)) view.stall=Store.workerStall({eligible:stallEligibleByWorker.get(worker),coverage:stallCoverage.get(worker),
      lastClaimAt:this.claimHistoryTime(worker,true),lastPollAt:view.last_list_pending_at,freeLanes:view.capacity?.free_lanes,
      paused:!!pause,onBreak:view.worker_break?.source==='owner',now:statusNow,thresholdMs:stallMs});
    dispatch.by_worker=Object.fromEntries([...this.workers.workers.keys()].sort().map(worker=>{
      const evidence=by_worker[worker].capacity;
      return [worker,{...dispatchState(evidence.free_lanes,queuedByWorker.get(worker)),free_lanes_for_callers:evidence.free_lanes_for_callers,...(evidence.worker_max_claims===undefined?{}:{worker_max_claims:evidence.worker_max_claims})}];
    }));
    const released=this.db.prepare("SELECT id,id notice_id,request_id,message_id,subscription_id,attempt_id,attempt_started_at,terminal_at,terminal_reason FROM notifications WHERE state='uncertain_terminal' ORDER BY terminal_at DESC LIMIT 20").all();
    return {release_fill:this.releaseFillEvidence(iso(statusNow)),...(limits.dotLivenessLadder?{dot_liveness:dotLivenessStatus(this.db)}:{}),lease_recovery:this.leaseRecoveryStatus(stopsByWorker),...(legacyScope==='dot'?{ordinary_dot_rewake:this.ordinaryRewakeStatus()}:{}),held_wakes:this.heldWakes(),dispatch,dispatch_obligations:this.dispatchObligations(),liveness_scope:legacyScope,counts,counts_scope:'global',by_worker,named_job_waits:namedJobWaits,priority_counts,priority_counts_scope:'global',skipped_by_worker:(skipped=>({count:skipped.length,request_ids:skipped.slice(0,20).map(x=>x.request_id)}))(this.skippedByDot()),claim_denied:{count:denied.length,request_ids:denied.map(d=>d.request_id).slice(0,20),capacity_hold_until:this.capacityHoldUntil()},stranded_legacy:this.strandedLegacyStatus(),subscriptions_active:active.length,last_verified:sub?.verified_at||null,oldest_pending:oldest,last_claim:lastClaim,last_claim_at:lastClaim,subscription,queued_without_active_subscription:dotQueuedWithoutSubscription,oldest_queue_age_ms:oldest?this.nowMs()-Date.parse(oldest):null,uncertain_deliveries:uncertain,uncertain_terminal_deliveries:released,queued_expired:queuedExpired,queued_expired_requeued:queuedExpiredRequeued,paused:!!pause,pause_reason:pause?.reason??null,paused_until:pause?.until?iso(pause.until):null,...(({items,...rest})=>rest)(this.liveness(limits,capacity)),worker_break:this.bridgeBreakState(),throttle,budget,settlement:this.settlement.status(),use_states:(read=>({...read.value,computed_at:read.computed_at}))(this.cachedStatusRead('use_states',at=>useStateCounts(this.db,at))),...this.allocatorStatus(),route_widths:this.routeWidths(),w1:w1Status(),...statusEvidence(this)};
  }
  // Where the reserved-lane count starts: at `windowStart`, or at the worker's first recorded event when that is later
  // (a claim it held, an event, or the first job ever queued for it); null when nothing is recorded. One record before
  // the window settles it, so the cheapest read comes first: the first claim has its own index, the jobs are read by
  // worker, and lifecycle_events has no index by worker. That last read is one pass over the table; asking by type
  // through the (type,at) index takes about ten times as long for a worker without events.
  reserveHistoryStart(worker,windowStart) {
    const read=sql=>this.db.prepare(sql).get(worker)?.first??null, edge=iso(windowStart), firsts=[];
    for(const first of [()=>this.claimHistoryTime(worker),
      ()=>read('SELECT min(created_at) first FROM assignments WHERE target_worker=?'),
      ()=>read('SELECT min(at) first FROM lifecycle_events WHERE worker=?')]) {
      const at=first();
      if(at===null) continue;
      if(at<=edge) return windowStart;
      if(Number.isFinite(Date.parse(at))) firsts.push(Date.parse(at));
    }
    return firsts.length?Math.min(...firsts):null;
  }
  // Minutes in the last 24 hours when a reserved lane sat free with no caller job waiting for this worker.
  // A reserved lane is free exactly when the worker holds fewer live claims than its caller capacity: filler
  // jobs may hold at most capacity minus reserve lanes, so a lane free while claims are below capacity is a
  // free reserved lane. The count is an approximation by 1-minute buckets: a minute counts when a reserved
  // lane is free and no caller job is waiting at the start of that minute. History comes from the append-only
  // lifecycle events, never from the claims table, whose row is rewritten when a claim resumes: a claim runs
  // from its 'claimed' event to the next terminal event for that claim ('completed', 'abandoned', 'detach',
  // 'cancelled') or to a later 'claimed' event for the same job under a new claim, and a caller job waits from
  // its 'queued' event to its 'claimed' or 'cancelled' event. Claim starts are read back 7 days, the longest
  // a lease can run, so a start older than that cannot still hold a lane. Time before the worker's first
  // recorded event is unknown and is not counted, so a fresh worker reports only the minutes since its first
  // activity.
  reserveIdleMinutes24h(worker,limits=this.limits,capacity=this.capacity) {
    const reserve=this.callerReserve(worker,limits,capacity);
    if(!(reserve>0)) return null;
    const cap=this.callerCapacity(worker,limits,capacity);
    const now=this.nowMs(), windowStart=now-24*HOUR;
    const cached=this.reserveIdleMinutesCache.get(worker);
    if(cached&&now>=cached.at&&now-cached.at<MINUTE) return cached.value;
    const remember=value=>{this.reserveIdleMinutesCache.set(worker,{at:now,value});return value;};
    const start=this.reserveHistoryStart(worker,windowStart);
    if(start===null) return remember(0);
    const buckets=Math.max(0,Math.floor((now-start)/60000));
    if(!buckets) return remember(0);
    const lookback=iso(now-7*24*HOUR), startText=iso(start), nowText=iso(now);
    const starts=this.db.prepare(`SELECT s.id,s.request_id,s.claim_id,s.at FROM lifecycle_events s
      WHERE s.worker=? AND s.type='claimed' AND s.at>=? AND
        (s.at>=? OR NOT EXISTS (
          SELECT 1 FROM lifecycle_events e WHERE e.request_id=s.request_id
            AND (e.at>s.at OR (e.at=s.at AND e.id>s.id))
            AND (e.type IN ('completed','abandoned','detach','cancelled') OR
              (e.type='claimed' AND e.claim_id IS NOT NULL AND e.claim_id IS NOT s.claim_id))
            AND e.at<=?
        )) ORDER BY s.at,s.id`).all(worker,lookback,startText,nowText);
    const seen=new Set(), claimStarts=[];
    for(const s of starts) {
      const key=s.claim_id??`event:${s.id}`;
      if(seen.has(key)) continue;
      seen.add(key);
      claimStarts.push(s);
    }
    const requestIds=[...new Set(claimStarts.map(s=>s.request_id))];
    const events=[];
    for(let i=0;i<requestIds.length;i+=400) {
      const chunk=requestIds.slice(i,i+400);
      events.push(...this.db.prepare(`SELECT request_id,claim_id,type,at,id FROM lifecycle_events WHERE request_id IN (${chunk.map(()=>'?').join(',')}) AND type IN ('claimed','completed','abandoned','detach','cancelled') AND at>=? ORDER BY at,id`).all(...chunk,lookback));
    }
    const byRequest=new Map();
    for(const e of events) {
      if(!byRequest.has(e.request_id)) byRequest.set(e.request_id,[]);
      byRequest.get(e.request_id).push(e);
    }
    const claimIntervals=claimStarts.map(s=>{
      const later=(byRequest.get(s.request_id)??[]).find(e=>(e.at>s.at||(e.at===s.at&&e.id>s.id))&&
        (e.type!=='claimed'||(e.claim_id!=null&&e.claim_id!==s.claim_id)));
      return [Date.parse(s.at),later?Date.parse(later.at):now];
    });
    const waitingRows=this.db.prepare('SELECT request_id,created_at FROM assignments WHERE caller_waiting=1 AND target_worker=?').all(worker);
    const waitIntervals=[];
    if(waitingRows.length) {
      const waitingIds=waitingRows.map(r=>r.request_id), waitEvents=[];
      for(let i=0;i<waitingIds.length;i+=400) {
        const chunk=waitingIds.slice(i,i+400);
        waitEvents.push(...this.db.prepare(`SELECT request_id,type,at,id FROM lifecycle_events WHERE request_id IN (${chunk.map(()=>'?').join(',')}) AND type IN ('queued','claimed','cancelled') AND at>=? ORDER BY at,id`).all(...chunk,lookback));
      }
      const waitByRequest=new Map();
      for(const e of waitEvents) {
        if(!waitByRequest.has(e.request_id)) waitByRequest.set(e.request_id,[]);
        waitByRequest.get(e.request_id).push(e);
      }
      for(const row of waitingRows) {
        const evs=waitByRequest.get(row.request_id)??[], created=Date.parse(row.created_at);
        let open=null;
        for(const e of evs) {
          if(e.type==='queued') { if(open===null) open=Date.parse(e.at); }
          else {
            if(open===null) open=created;
            waitIntervals.push([open,Date.parse(e.at)]);
            open=null;
          }
        }
        if(open!==null) waitIntervals.push([open,now]);
        else if(!evs.length) {
          const a=this.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(row.request_id);
          if(a?.status==='queued') waitIntervals.push([created,now]);
        }
      }
    }
    return remember(countReserveIdleMinutes(start,now,cap,claimIntervals,waitIntervals));
  }
  workerCapacityEvidence(worker,subscriptions,limits,capacity,stops=null,earlierPrincipal=null) {
    const byPrincipal=[...new Map(subscriptions.map(sub=>[sub.principal,sub])).values()];
    const scope=this.workers.laneScope==='worker'?'worker':'principal';
    const max=this.workerMaxClaims(worker,limits);
    const liveClaims=this.liveWorkerClaims(worker);
    const reserveIdle=this.reserveIdleMinutes24h(worker,limits,capacity);
    const callerRoom=Math.max(0,this.callerCapacity(worker,limits,capacity)-liveClaims);
    const workerCap={caller_reserve:this.callerReserve(worker,limits,capacity),
      ...(reserveIdle===null?{}:{reserve_idle_minutes_24h:reserveIdle}),
      free_lanes_for_callers:callerRoom===0?0:null,
      ...(max===null?{}:{worker_max_claims:max,worker_free_claims:Math.max(0,max-liveClaims)})};
    const unknown=reason=>({...workerCap,state:'unknown',scope,source:null,free_lanes:null,unknown_reason:reason});
    const signalSubject=byPrincipal.length?null:this.signalPollSubject?.(worker)??earlierPrincipal;
    if(!byPrincipal.length&&!signalSubject) return unknown('no_active_subscription');
    const subject=byPrincipal[0]?.principal??signalSubject;
    const subjectKeys=this.db.prepare("SELECT DISTINCT c.lane_key FROM assignments a CROSS JOIN claims c USING(request_id) WHERE c.worker=? AND c.state='active' AND c.lane_scope='subject' AND a.status='claimed'").all(worker).map(row=>row.lane_key);
    const principals=[...new Set([...byPrincipal.map(sub=>sub.principal),subject,...subjectKeys])];
    if((scope==='principal'||subjectKeys.length>0)&&principals.length>1) {
      return {...unknown('ambiguous_principal_scope'),by_principal:Object.fromEntries(principals.map(principal=>{
        const sub=byPrincipal.find(row=>row.principal===principal);
        return [principal,sub?{free_lanes:this.subscriptionFreeLanes(sub,limits.laneCapacity??6,capacity,null,stops),lane_scope:'subject',lane_key:principal}:{free_lanes:null,lane_scope:'subject',lane_key:principal,unknown_reason:'no_active_subscription'}];
      }))};
    }
    const sub=byPrincipal[0];
    const laneCapacity=limits.laneCapacity??6;
    const lanes=sub?this.subscriptionFreeLanes(sub,laneCapacity,capacity,null,stops):this.freeLanes(subject,worker,laneCapacity,capacity,null,stops);
    const callerLanes=this.claimRoomWithinGap(subject,worker,Math.min(lanes,callerRoom)).available;
    const laneEvidence=this.db.prepare("SELECT DISTINCT c.lane_scope,c.lane_key FROM assignments a CROSS JOIN claims c USING(request_id) WHERE c.worker=? AND c.state='active' AND a.status='claimed' ORDER BY c.lane_scope,c.lane_key").all(worker).map(row=>({lane_scope:row.lane_scope,lane_key:row.lane_key}));
    return {...workerCap,state:'known',scope,source:sub?'subscription_policy':earlierPrincipal?'earlier_subscription':'signal_policy',free_lanes:lanes,free_lanes_for_callers:callerLanes,lane_capacity:Math.min(laneCapacity,capacity,max??Infinity),principal:scope==='principal'?subject:undefined,lane_evidence:laneEvidence};
  }
}
installAllocatorHolds(Store);
