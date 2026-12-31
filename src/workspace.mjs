import {descriptorPath,openAnchoredDirectory,openAnchoredChild,openAnchoredEntry,readExactAt,fileIdentity,sameFileAt,readSealedArtifact} from './confined-descriptor.mjs';
import {patchEvidenceMismatch} from './patch-evidence-binding.mjs';
import { FINISH_ATTACHMENT_LIMITS, FINISH_ATTACHMENT_COMMIT_FENCE, finishAttachmentUnavailable } from './finish-result.mjs';
import { artifactReadyEvent } from './continuing-events.mjs';
import {attemptFloor,attemptWork} from './same-job-attempts.mjs';
import { workspaceRoot } from './paths.mjs';
import { readEnv } from './env.mjs';
import {OUTSIDE_SUBMODULES,SKIP_FOLDERS,binaryAttribute,gitEnv,skipInput,submoduleFolders,unreadableParts} from './git-env.mjs';
import { CREDENTIAL_ISOLATION_UNAVAILABLE } from './host-credential-isolation.mjs';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {isUtf8} from 'node:buffer';
import { spawnSync, spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { checkOutcome, withCheckBusy, withCheckOutcome, checkRunOutcome } from './lifecycle.mjs';
import { CHECK_RESPONSE_MS, checkResponse } from './check-response.mjs';
import { refusalText } from './requester-advice.mjs';
import { workspaceDiskFloor } from './disk-floor.mjs';
import { secretContent, isSensitiveRepoPath, matchesCredentialPathTerm, withheldRepoPath, isSourceExemptionPath, sensitivePolicyPaths } from './submission-policy.mjs';
import { argvTestFiles, assignmentInput, assignmentNamedCheck, isNamedCheck, prepareGithubRepo, detectCheck, detectCheckWithOrigin, availableChecks, workspaceCheck, mirrorPath, withCheckMetadata, checkSpecsAt, checkSummary, selectCheckTestFiles, isCheckTestPath } from './projects.mjs';
import { hostBackend, hostReadiness, capabilityNotAvailable, TRUST, withEvidence } from './execution.mjs';
import { artifactSecretRule, artifactSecretRuleEpoch, hasSecretContent, redactSecrets, redactOutput, privateKeyHeader } from './redaction.mjs';
import { hostCheckRefusal, hostCheckAuthorization, isFilteredHostRead, readScopeNarrowed } from './host-execution-policy.mjs';
import {leftOutFiles} from './implementation-patch-guidance.mjs';
import { fullWorkspacePass, OWNER_VERIFICATION_SENSITIVE_PATHS_PRESENT } from './delegated-result-fields.mjs';
import { resolvePreparedNodeModules, prepareNodeModulesInChild, unsupportedDependencies, classifyNpmDependencies, preparedNodeStore } from './prepared-node-modules.mjs';
import { sweepStoreTombstones } from './prepared-store-prune.mjs';
import { afterBridgePreparation, bridgePreparedRetentionOptions, rememberBridgePreparation } from './bridge-prepared-retention.mjs';
import { resolvePreparedGoModules, prepareGoModulesInChild, goModulesUnsupported, preparedGoStore } from './prepared-go-modules.mjs';
import { resolvePreparedPnpm, preparePnpmInChild, pnpmUnsupported, pnpmInputFiles } from './prepared-pnpm.mjs';
import { verifyCompanionBinding, prepareCompanionFile, companionReceipt, ownerCheckReceipt, publicOwnerCheckReceipt } from './check-companions.mjs';
import { normalizeSetup, resolveToolchain, toolchainMissingError, toolchainLayoutError, preparePreparedEnv, preparedEnvStore } from './prepared-env.mjs';
import { ownerReportArtifactBytes } from './owner-report-artifact.mjs';
import { bindFinishMaterialization, materializeDelegatedCandidateInWorker, SEALED_PATCH_MAX_BYTES, recheckDelegatedCandidate, removeDelegatedCandidate, sweepDelegatedCandidateOrphans } from './delegated-materialized-candidate.mjs';
import { readFrozenRequirements, isCheckStillPermitted, matchesFrozenDefinition, verificationLaunchRefusal } from './delegated-frozen-requirements.mjs';
import { scheduleCommittedVerification } from './delegated-verification-followup.mjs';
import { canAcceptBusyFinish, readPrivateMaterializedCandidate, settleVerificationWithoutRun } from './delegated-results-store.mjs';
import { withCheckCoverage } from './check-coverage.mjs';
import { runHostBudget, parseHostBudget } from './host-budget.mjs';
import { CHECKER_QUEUE_LIMITS, NO_SEAT, runInCheckerLane } from './checker-lane.mjs';
import { readVerifiedHostStop, sealHostNotStarted } from './host-budget-receipts.mjs';
import { uploadedArtifactId, decodeUploadedPatch, uploadedChange, UPLOADED_PATCH_MAX_BYTES } from './uploaded-apply-patch.mjs';
import { listPatchFiles, stackPatches, UNPACKED_MOST, unpackedSize, statIfPresent, switchFiles } from './patch-files.mjs';
import { writeArtifactDurably, ARTIFACT_STAGING_HORIZON_MS, isArtifactStagingName } from './artifact-durable-write.mjs';
import { reverifyHostStop } from './host-stop-reverify.mjs';
import { startsOver } from './runner-claim.mjs';
import { WorkspaceReclaimer, registerWorkspaceDirectory } from './workspace-reclaim.mjs';
import { LOCAL_ATTACHMENT_ENVELOPE } from './local-attachment-result-route.mjs';
import { completeDeletedCandidates as completeCandidateRecords, observeArtifactCleanup, pendingArtifactDeletion, retireAgedArtifactStage, retireArtifactGeneration } from './job-delete.mjs';
import { EXPIRED_ARTIFACT_CONDITION, expiredArtifactParams } from './artifact-expiry.mjs';

const sha=b=>createHash('sha256').update(b).digest('hex');
const root=workspaceRoot();
// How long the bridge keeps a workspace artifact; a finished patch stays longer (artifact-expiry.mjs). Also the longest a local attachment may stay readable.
export const ARTIFACT_RETENTION_MS=14*86400000;
const materializedCandidates=path.join(root,'materialized-candidates');
const NO_CHANGE_TO_CHECK=Symbol('no change to check');
function syncArtifactDirectories() {
  for(const directory of [artifacts,root]) {
    const fd=fs.openSync(directory,fs.constants.O_RDONLY|fs.constants.O_DIRECTORY);
    try {fs.fsyncSync(fd);} finally {fs.closeSync(fd);}
  }
}
function workspaceArtifactIdentity(id,file) {
  return workspaceArtifactSnapshot(id,file)?.identity??null;
}
function workspaceArtifactSnapshot(id,file) {
  if(!/^art_[a-zA-Z0-9_-]{8,128}$/.test(id)||file!==path.join(artifacts,id)||
    !fs.lstatSync(root,{throwIfNoEntry:false})?.isDirectory()||
    !fs.lstatSync(artifacts,{throwIfNoEntry:false})?.isDirectory())
    throw new Error('artifact retirement path is not in the workspace artifact directory');
  const info=fs.lstatSync(file,{bigint:true,throwIfNoEntry:false});
  if(!info) return null;
  return {identity:regularArtifactIdentity(info),size:info.size,modifiedNs:info.mtimeNs};
}
function regularArtifactIdentity(info) {
  const identity=[info.dev,info.ino,info.size,info.mtimeNs,info.ctimeNs];
  if(!info.isFile()||identity.some(value=>typeof value!=='bigint'))
    throw new Error('artifact retirement requires a regular file with an exact identity');
  return identity.join(':');
}
// Verify one bounded byte stream and keep that descriptor pinned through
// the optional durability barriers and final pathname-generation comparison.
function inspectWorkspaceUpload(row,{sync=false,expectedIdentity=null}={}) {
  if(!Number.isSafeInteger(row.size)||row.size<0||row.size>8*1024*1024) throw new Error('artifact integrity failure');
  const named=workspaceArtifactIdentity(row.id,row.path);
  if(named===null) throw new Error('artifact integrity failure');
  if(expectedIdentity!==null&&named!==expectedIdentity) throw new Error('artifact generation changed');
  const fd=fs.openSync(row.path,(sync?fs.constants.O_RDWR:fs.constants.O_RDONLY)|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
  try {
    const observed=fs.fstatSync(fd,{bigint:true});
    if(observed.size!==BigInt(row.size)||regularArtifactIdentity(observed)!==named)
      throw new Error('artifact generation changed');
    const contents=Buffer.alloc(row.size);
    let offset=0;
    while(offset<contents.length) {
      const n=fs.readSync(fd,contents,offset,contents.length-offset,offset);
      if(n===0) throw new Error('artifact integrity failure');
      offset+=n;
    }
    if(sha(contents)!==row.sha256) throw new Error(sync?'artifact digest mismatch':'artifact integrity failure');
    if(sync) {
      fs.fsyncSync(fd);
      syncArtifactDirectories();
    }
    if(regularArtifactIdentity(fs.fstatSync(fd,{bigint:true}))!==named||workspaceArtifactIdentity(row.id,row.path)!==named)
      throw new Error('artifact generation changed');
    return contents;
  } finally {fs.closeSync(fd);}
}

// Keep internal finish proof off the public pending reply, including its
// historical serialized shape. Only this bridge-created object can name it.
const busyFinishAttempts=new WeakMap();
const adoptedPatches=new WeakMap();
const WORKSPACE_RETENTION_MS=6*3600000;
// Logical, unsealed upload staging. Sealed artifact retention and per-file
// limits are separate, as is cleanup of unindexed physical leftovers.
const UPLOAD_STAGE_JOB={count:64,bytes:64*1024*1024};
const UPLOAD_STAGE_OWNER={count:256,bytes:256*1024*1024};
// Opaque orphan names have no trustworthy request or owner attribution.
const ORPHAN_RETIREMENT_RESERVE={count:64,bytes:256*1024*1024};

function requireUploadStageCapacity(db,requestId,principal,addedCount,addedBytes) {
  if(!addedCount&&!addedBytes) return;
  const job=db.prepare(`SELECT count(*) count,total(bytes) bytes FROM (
    SELECT max(size,0) bytes FROM artifacts WHERE request_id=? AND kind='upload' AND sealed=0
    UNION ALL SELECT byte_charge FROM workspace_upload_retirement_charges WHERE request_id=?
  )`).get(requestId,requestId);
  if(job.count+addedCount>UPLOAD_STAGE_JOB.count||job.bytes+addedBytes>UPLOAD_STAGE_JOB.bytes)
    throw coded('upload_stage_limit','This job has reached its unsealed upload staging limit.');
  const owner=db.prepare(`SELECT count(*) count,total(bytes) bytes FROM (
    SELECT max(a.size,0) bytes
    FROM artifacts a LEFT JOIN workspace_upload_stage_owners o ON o.artifact_id=a.id
    LEFT JOIN claims c ON c.request_id=a.request_id AND c.claim_id=a.claim_id
    WHERE a.kind='upload' AND a.sealed=0 AND coalesce(o.principal,c.subject)=?
    UNION ALL SELECT byte_charge FROM workspace_upload_retirement_charges WHERE principal=?
  )`).get(principal,principal);
  if(owner.count+addedCount>UPLOAD_STAGE_OWNER.count||owner.bytes+addedBytes>UPLOAD_STAGE_OWNER.bytes)
    throw coded('upload_stage_limit','This owner has reached its unsealed upload staging limit.');
}
// Cleanup runs inside the live server, so every step is an awaited child process or fs.promises call:
// Synchronous cleanup can block restarts and periodic work; use asynchronous operations.
// What a check ran: its declared test_paths, else the test files its argv names.
const declaredOrNamedTestPaths=spec=>spec.test_paths??argvTestFiles(spec.argv);
// First declared (not detected) test path absent from the checkout, or null. A path that resolves outside the checkout counts as absent.
function missingDeclaredTestPath(dir,spec,origin) {
  if(origin?.from==='requester_declared') return missingNamedTarget(dir,spec);
  if(origin?.from!=='owner_config'&&origin?.from!=='workspace_file') return null;
  let root;try{root=fs.realpathSync(dir);}catch{return null;}
  for(const p of spec.test_paths??[]) {
    if(p==='./...') continue;
    try{const real=fs.realpathSync(path.join(root,p));if(real===root||real.startsWith(root+path.sep)) continue;}catch{}
    return p;
  }
  return null;
}
// A named command promises a regular tracked or declared output file. Do not
// follow file or directory symlinks at execution time, even inside the tree.
function missingNamedTarget(dir,spec) {
  const name=spec?.test_paths?.[0];
  if (!name) return 'missing named entry';
  try {
    const root=fs.realpathSync(dir), target=path.join(root,name);
    if (fs.lstatSync(target).isFile() && fs.realpathSync(target)===target) return null;
  } catch {}
  return name;
}
const yieldLoop=()=>new Promise(resolve=>setImmediate(resolve));
// Gives way at the first call, then after every 40 ms of work. Each cleanup step can end in a write that waits for the disk, so a
// number of steps says nothing about the time that a request has to wait.
const givesWay=()=>{ let since=-Infinity;return async()=>{ if(performance.now()-since<40) return;await yieldLoop();since=performance.now(); }; };
function pathExistsOrThrow(file) {
  try { fs.lstatSync(file); return true; }
  catch(error) { if(error.code==='ENOENT'||error.code==='ENOTDIR') return false; throw error; }
}
function spawnAsync(cmd,args,timeout=60000,env=process.env) { return new Promise(resolve=>{ let stderr='';const child=spawn(cmd,args,{stdio:['ignore','ignore','pipe'],timeout,env});child.stderr.on('data',b=>{if(stderr.length<300)stderr+=b;});child.on('error',error=>resolve({status:null,stderr:error.message}));child.on('close',status=>resolve({status,stderr})); }); }
// The same for a command that starts others (git repack starts pack-objects, which outlives it): a stop reaches the whole group. The
// group is that of a child which has not ended yet, so its number cannot belong to anyone else.
function spawnGroup(cmd,args,timeout,env) {
  let stderr='';const child=spawn(cmd,args,{stdio:['ignore','ignore','pipe'],env,detached:true});
  const signal=name=>{ if(child.pid&&child.exitCode===null&&child.signalCode===null) try{process.kill(-child.pid,name);}catch{} };
  // After ten seconds nobody waits any longer, also not for the output of a process that outlived the first one.
  let last;const stop=()=>{ signal('SIGTERM');last??=setTimeout(()=>{signal('SIGKILL');child.stderr.destroy();},10000); };
  const timer=setTimeout(stop,timeout);
  child.stderr.on('data',b=>{if(stderr.length<300)stderr+=b;});
  const done=new Promise(resolve=>{
    child.on('error',error=>{clearTimeout(timer);resolve({status:null,stderr:error.message});});
    child.on('close',status=>{clearTimeout(timer);clearTimeout(last);resolve({status,stderr:stderr||(status===null?'it was stopped':'')});});
  });
  return {done,stop};
}
async function gitAsync(args) { const r=await spawnAsync('git',args,10000,gitEnv()); if(r.status!==0) throw new Error(`git failed: ${r.stderr.slice(0,300)}`); }
// Go and uv write their module caches read-only, so make the tree writable before removing it.
// A cache left behind costs disk space only, so a failure must not stop the rest of the cleanup.
async function removeCache(dir) {
  if(!fs.existsSync(dir)) return;
  await spawnAsync('chmod',['-R','u+w',dir]);
  try{await fs.promises.rm(dir,{recursive:true,force:true});}catch(error){console.error(`cache cleanup failed for ${dir}: ${error.message}`);}
}
// A check of a finished result that never got an answer is not tried again (only an open one is), so its folder is kept a week for the owner.
const UNANSWERED_CHECK_MS=7*86400000;
// Each fetch leaves a pack or loose files. Past these counts a mirror is packed into one: 447 MB became 53, with every object kept.
// A copy that takes longer than PACK_ONE_MS is left alone for a day, so that it cannot take the turn of the others each hour.
const CUT_OFF_FETCH_MS=86400000, mirrorLockFile=path.join(import.meta.dirname,'mirror-fetch-lock.py');
const MIRROR_PACKS=20, MIRROR_LOOSE=2000, PACK_SWEEP_MS=60000, PACK_ONE_MS=3*60000, PACK_AGAIN_MS=86400000;
const IDLE_CACHE_MS=7*86400000, MIRROR_IDLE_MS=7*86400000, mirrors=path.join(root,'mirrors');
export const MIRROR_MAX_BYTES=8*1024**3;
const MIRROR_SIZE_REFRESH_MS=6*3600000, MIRROR_SIZE_MIN_IDLE_MS=10*60000;
const mirrorSizes=new Map(), execFileAsync=promisify(execFile);
async function mirrorSize(dir) {
  const cached=mirrorSizes.get(dir);
  if(cached&&Date.now()-cached.at<MIRROR_SIZE_REFRESH_MS) return cached.bytes;
  const {stdout}=await execFileAsync('nice',['-n','19','du','-sk',dir],{timeout:60000,maxBuffer:4096});
  const match=/^(\d+)\s/.exec(stdout);
  if(!match||!Number.isSafeInteger(Number(match[1])*1024)) throw new Error('could not measure repository copy');
  const bytes=Number(match[1])*1024;
  mirrorSizes.set(dir,{bytes,at:Date.now()});
  return bytes;
}
// The commit a job's checkout starts at: a review and a read-only job look at the head, any other job starts from the base.
const checkoutShaOf=(a,input)=>(a.assignment.execution_scope==='read-only'||a.review)&&input.head_sha?input.head_sha:input.base_sha;
export function savedWorkspaceMirror(workspaceDir,requestId) {
  try {
    const pointer=fs.readFileSync(path.join(workspaceDir,'.git'),'utf8').trim();
    if(!pointer.startsWith('gitdir: ')) return null;
    const gitdir=path.resolve(workspaceDir,pointer.slice(8));
    // Git adds a number to the name while an earlier checkout of the job is still kept aside.
    const name=path.basename(gitdir);
    if(!name.startsWith(requestId)||!/^\d*$/.test(name.slice(requestId.length))||path.basename(path.dirname(gitdir))!=='worktrees') return null;
    const common=path.dirname(path.dirname(gitdir));
    if(!fs.statSync(common).isDirectory()) return null;
    const actual=fs.realpathSync(common),allowed=fs.realpathSync(mirrors);
    return actual.startsWith(allowed+path.sep)?actual:null;
  } catch { return null; }
}
// True only when the folder certainly has no .git: then it depends on no mirror. An inspection that fails for another reason says nothing.
export function hasNoGitPointer(workspaceDir) {
  try { fs.lstatSync(path.join(workspaceDir,'.git'));return false; } catch(error) { return error.code==='ENOENT'; }
}
// The same for a folder kept in set-aside, whose name is not that of its checkout.
const keptFolderMirror=dir=>{ try { return savedWorkspaceMirror(dir,path.basename(fs.readFileSync(path.join(dir,'.git'),'utf8').trim())); } catch { return null; } };
// Last-use clocks are file mtimes (no schema); touched at most once a minute.
function touch(file) { try { const t=new Date();if(t-fs.statSync(file).mtime<60000) return;fs.utimesSync(file,t,t); } catch { try{fs.closeSync(fs.openSync(file,'a'));}catch{} } }
// A run that borrows from a mirror without a job of its own keeps it in use this way.
export const noteMirrorUse=dir=>{ if(dir.startsWith(mirrors+path.sep)) touch(path.join(dir,'dot-last-used')); };
// Remove a directory that a concurrent check or submit may want next: the rename is atomic and sync, so no one can start using it after
// the caller decided it was idle, and the slow delete runs on the tombstone.
async function evictDir(dir) { const tomb=`${dir}.evicting-${randomUUID().slice(0,8)}`;fs.renameSync(dir,tomb);await removeCache(tomb); }
// A check's /cache is private to that check. Older versions kept one npm store per worker and repository in caches/shared/npm;
// nothing writes there now, and these keys only let cleanup find the folders they left.
const repoCacheKey=repo=>typeof repo!=='string'||!repo?null:`r-${sha(repo)}`;
const workerCacheKey=worker=>`w-${sha(String(worker))}`;
const npmCacheKey=(worker,repo)=>{const repoKey=repoCacheKey(repo);return repoKey?`${workerCacheKey(worker)}-${repoKey}`:null;};
const payloadRepo=payload=>{try{return JSON.parse(payload).inputs?.[0]?.github_repo;}catch{return undefined;}};
const worktrees=path.join(root,'worktrees'), artifacts=path.join(root,'artifacts'), caches=path.join(root,'caches'), sharedNpm=path.join(caches,'shared','npm');
// Scoped, calm errors for a workspace that is closed to this claim. Each names the request and says only that request is affected.
// Callers match `error`, not the prose. Same JSON-in-message shape as review_mode_read_only.
const coded=(error,message)=>new Error(JSON.stringify({error,message}));
// A check that Dalan stopped for a restart or an update (Workspace.stopChecksForRestart). It did not fail.
// Every sandbox of this bridge, a check or the setup of its environment, takes its place in the one queue.
const checkOwner=(store,requestId)=>store.db.prepare('SELECT owner_hash FROM assignments WHERE request_id=?').get(requestId)?.owner_hash;
// The queue asks for the stop only after the run has settled. At once and then once a minute: a run that never started leaves no
// receipt, and the seal proves that it can not start any more; of a run that did start, the unit is looked at again until it is gone.
const seatStop=checkRunId=>{
  const receipt={receiptDir:path.join(root,'host-receipts'),checkRunId}; let lookAgainAt=0;
  return ()=>{
    const stop=readVerifiedHostStop(receipt); if(stop) return stop;
    if(performance.now()<lookAgainAt) return null;
    lookAgainAt=performance.now()+60_000;
    return sealHostNotStarted(receipt)??reverifyHostStop(receipt);
  };
};
const inHostSeat=({owner,memory,cancelled,checkRunId,run})=>runInCheckerLane({owner:owner??'legacy-owner',memory,cancelled,run,
  verifyStop:seatStop(checkRunId),
}).catch(error=>{
  if(!NO_SEAT.has(error?.code)) throw error;
  return {check_busy:true,notStarted:true,busy_retries:0,error:error.code,phases:[],stop:{verified:true,reason:'host_not_started'},dependencies:null,timedOut:false,cancelled:false};
});
const RESTART_INTERRUPTED='interrupted_by_update';
const RESUME_GIVE_UP_MS=10*60000;
const resumeOf=({subject,worker,connectionId,testFiles})=>({subject,worker,...(connectionId===undefined?{}:{connection_id:connectionId}),...(testFiles===undefined?{}:{test_files:testFiles})});
const restartPending=()=>Object.assign(new Error('bridge_quiescing: bridge paused for a restart; retry after it reopens.'),{code:'bridge_quiescing'});
// A skip reason stored as evidence and shown to the caller is a stable code, never a raw error: git and fs errors carry absolute
// paths, and coded errors carry a JSON body. Short plain messages without path or JSON characters pass through.
export const checkSkipReason=error=>{
  const message=String(error?.message??'');
  if(error?.code==='owner_check_invalid')return message;
  if(!message) return 'check_before_finish_error';
  try { const parsed=JSON.parse(message); if(typeof parsed?.error==='string'&&/^[a-z][a-z0-9_]*$/.test(parsed.error)) return parsed.error; } catch {}
  const prefix=/^([a-z][a-z0-9_]+):/.exec(message);
  if(prefix) return prefix[1];
  if(message.length<=200&&!/[/{}\\]/.test(message)) return message;
  return 'check_before_finish_error';
};
function closedWorkspace(a,requestId,claimId,claimEpoch,currentEpoch) {
  if(a.status==='finished') return coded('assignment_finished',`assignment ${requestId} is finished; its workspace closed when it finished. This affects only ${requestId}; your other assignments are unchanged.`);
  if(a.cancelled_at||a.status==='cancelled') return coded('assignment_cancelled',`assignment ${requestId} was cancelled${a.cancelled_reason?` (cancelled_reason: ${a.cancelled_reason})`:''}; its workspace is closed. This affects only ${requestId}; your other assignments are unchanged.`);
  if(a.status==='claimed'&&claimEpoch!==undefined&&currentEpoch!==undefined&&claimEpoch!==currentEpoch) return coded('claim_superseded',`claim ${claimId} for ${requestId} was superseded by epoch ${currentEpoch}; stop using this claim. This affects only ${requestId}.`);
  return coded('assignment_not_claimed',`assignment ${requestId} is not claimed (status ${a.status}); its workspace is not open. This affects only ${requestId}.`);
}
const CHECK_GUIDANCE='run_check runs a listed check in the bridge sandbox on this claim\'s workspace, with your applied patches. It does not run on your machine. Call run_check with check_id (not check or name) after apply_patch and before finish. If run_check or workspace_result shows check_busy, no test ran; wait briefly and retry the same check. Its receipt is bridge-observed evidence about this workspace and counts over a test you ran yourself, but it is not independent verification: the owner plan checks your sealed result separately after finish. available_check_details says what each id runs. For a patch without a matching check, finish starts the configured check and waits briefly. Finish never waits on a busy host: it stores your report once, and a check still running then is recorded as not run. An earlier check whose stop is not verified (stop_verified null or false, host_stop_unverified) is not a reason to withhold finish or run_check: the bridge starts only a check it can safely start, records any check it does not run as not run, and holds the slot until every stop is verified. Finish with your patch and name the unverified stop in the report. To have a slow check in your report, run it with run_check and wait in workspace_result before finish. Do not edit package manifests, lockfiles, pnpm-workspace.yaml, go.mod, or go.sum in a job; checks prepare dependencies from the base commit only. If a test you would run yourself cannot run because it imports or needs files you were not given, run it with run_check instead: it runs in a bridge copy that has every file except those the owner withheld as sensitive or as links. If files were held back, report the exit code and the missing inputs. Even exit 0 does not prove a full pass. If you have a usable patch, finish completed even if no allowed check can run. Give the implementation result and name the reason the test could not run, for example no_tests_selected. Do not replace the implementation report with a blocked analysis.';
function git(args,opts={}) { const r=spawnSync('git',args,{encoding:'utf8',timeout:10000,maxBuffer:12*1024*1024,...opts,env:gitEnv(opts.env)}); if(r.error||r.status!==0) throw new Error(`git failed: ${(r.stderr||r.error?.message||'').slice(0,300)}`); return r.stdout; }
function relative(p,allowDot=false) { if (allowDot && (p===undefined||p==='')) return ''; if(typeof p!=='string'||!p||Buffer.byteLength(p)>1024||p.includes('\0')||path.isAbsolute(p)||p.split('/').some(x=>!x||x==='.'||x==='..'||x.toLowerCase()==='.git'||x.includes('\\'))) throw new Error('invalid project-relative path'); return p; }
function safePath(dir,p,existing=false) { p=relative(p); let cursor=dir; for(const part of p.split('/')) { cursor=path.join(cursor,part); try { if(fs.lstatSync(cursor).isSymbolicLink()) throw new Error('symlink traversal denied'); } catch(e) { if(e.code!=='ENOENT') throw e; if(existing) throw new Error('file not found'); } } return cursor; }
// Dependency inputs are compared without asking Git to clean a worktree file. diff and hash-object --path can invoke filter drivers.
const TEXT_DEPENDENCY_NAMES=new Set(['package.json','package-lock.json','pnpm-lock.yaml','pnpm-workspace.yaml','go.mod','go.sum']);
const DEPENDENCY_ATTRIBUTES=['text','eol','filter','working-tree-encoding','ident'];
function dependencyAttributes(dir,file,baseSha) {
  const fields=git(['-C',dir,'check-attr',...(baseSha?['--source='+baseSha]:[]),'-z',...DEPENDENCY_ATTRIBUTES,'--',file]).split('\0');
  if(fields.length!==DEPENDENCY_ATTRIBUTES.length*3+1||fields.at(-1)!=='') return null;
  const values={};
  for(const [i,key] of DEPENDENCY_ATTRIBUTES.entries()) {
    if(fields[i*3]!==file||fields[i*3+1]!==key) return null;
    values[key]=fields[i*3+2];
  }
  return values;
}
// The bytes of a file at the base commit, or null only when the path is absent there. Any other failure (timeout, oversize
// blob, missing base object, a directory) throws base_blob_unavailable so callers never record it as absent. cat-file blob
// runs no filter drivers.
function baseBlob(dir,baseSha,name) {
  const run=spawnSync('git',['-C',dir,'cat-file','blob',`${baseSha}:${relative(name)}`],{env:gitEnv(),maxBuffer:64*1024*1024,timeout:10000});
  if(run.status===0)return run.stdout;
  const detail=String(run.stderr??'');
  if(!run.error&&/does not exist|path .* not in|exists on disk, but not in/.test(detail))return null;
  throw Object.assign(new Error(`base_blob_unavailable: could not read ${name} at ${baseSha} (${run.error?.message??detail.trim().slice(0,300)??'exit '+run.status})`),{code:'base_blob_unavailable'});
}
// Version managers (mise, rustup) read tool config from the directory they run in, and mise can run code from a trusted config.
// Resolve in a private directory that holds only the base commit's tool config files, so a job's edits cannot pick or run the tool.
const TOOL_CONFIG_FILES=['.tool-versions','mise.toml','.mise.toml','.config/mise.toml','mise.local.toml','rust-toolchain','rust-toolchain.toml','.python-version','.node-version','.nvmrc','.go-version','.java-version','.ruby-version'];
function resolveBaseToolchain(dir,baseSha,commands,preparedSetup) {
  const scratch=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'dalan-toolcfg-'));
  try {
    for(const name of TOOL_CONFIG_FILES) {
      const bytes=baseBlob(dir,baseSha,name);
      if(!bytes) continue;
      fs.mkdirSync(path.dirname(path.join(scratch,name)),{recursive:true,mode:0o700});
      fs.writeFileSync(path.join(scratch,name),bytes,{mode:0o600});
    }
    return resolveToolchain(commands,{cwd:scratch,preparedSetup,env:{...process.env,MISE_TRUSTED_CONFIG_PATHS:scratch}});
  } finally { fs.rmSync(scratch,{recursive:true,force:true}); }
}
const gitCrlfToLf=bytes=>Buffer.from(bytes.toString('latin1').replace(/\r\n/g,'\n'),'latin1');
const missingDependencyEntry=error=>['ENOENT','ENOTDIR','EISDIR','ELOOP'].includes(error.code);
export function comparePinnedDependencyInput(dir,baseSha,file,{optional=false,exactBytes=false}={}) {
  let fd;
  try {
    const name=relative(file);
    const tree=git(['-C',dir,'--literal-pathspecs','ls-tree','--full-tree','-z',baseSha,'--',name]);
    const index=git(['-C',dir,'--literal-pathspecs','ls-files','--stage','-z','--',name]);
    const target=path.resolve(dir,name);
    if(!tree) {
      if(!optional||index) return 'changed';
      try{fs.lstatSync(target);return 'changed';}
      catch(error){return error.code==='ENOENT'?'unchanged':missingDependencyEntry(error)?'changed':'unverified';}
    }
    const pinned=/^(100644|100755) blob ([0-9a-f]{40}|[0-9a-f]{64})\t([^\0]+)\0$/.exec(tree);
    if(!pinned||pinned[3]!==name||index!==pinned[1]+' '+pinned[2]+' 0\t'+name+'\0') return 'changed';
    // Inspect each path component before opening; an input may not resolve through a link at any level.
    try{safePath(dir,name,true);}catch(error){
      return ['symlink traversal denied','file not found'].includes(error.message)||missingDependencyEntry(error)?'changed':'unverified';
    }
    if(fs.realpathSync(target)!==target) return 'changed';
    fd=fs.openSync(target,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
    const stat=fs.fstatSync(fd);
    if(!stat.isFile()||((stat.mode&0o100)!==0)!==(pinned[1]==='100755')) return 'changed';
    const current=fs.readFileSync(fd);
    const base=git(['-C',dir,'cat-file','blob',pinned[2]],{encoding:'buffer'});
    const identical=current.equals(base);
    if(!TEXT_DEPENDENCY_NAMES.has(path.basename(name))) return identical?'unchanged':'changed';
    const pinnedAttrs=dependencyAttributes(dir,name,baseSha), currentAttrs=dependencyAttributes(dir,name);
    if(!pinnedAttrs||!currentAttrs) return 'unverified';
    if(DEPENDENCY_ATTRIBUTES.some(key=>pinnedAttrs[key]!==currentAttrs[key])) return 'changed';
    if(identical) return 'unchanged';
    if(exactBytes) return 'changed';
    // An external filter, recoding or ident expansion cannot be verified here by a bounded byte comparison.
    if(['filter','working-tree-encoding','ident'].some(key=>!['unspecified','unset'].includes(pinnedAttrs[key]))) return 'unverified';
    const {text,eol}=pinnedAttrs;
    const explicitText=text==='set'||text==='unspecified'&&['crlf','lf'].includes(eol);
    // With text=auto, permit CRLF normalization only for clearly textual data; Git leaves binary inputs alone.
    const autoCrlfText=text==='auto'&&eol==='crlf'&&!/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]|\r(?!\n)/.test(current.toString('latin1'));
    if((explicitText||autoCrlfText)&&gitCrlfToLf(current).equals(base)) return 'unchanged';
    return 'changed';
  } catch(error) {
    return missingDependencyEntry(error)?'changed':'unverified';
  } finally {if(fd!==undefined) fs.closeSync(fd);}
}
// Verify the original committed cache selectors and their input closure
// before a delegated immutable attempt can look up any prepared tree.
export function verifyOwnerCheckDependencyInputs(dir,baseSha) {
  const fail=(code,file)=>Object.assign(new Error(`${code}: could not prove ${file} matches the original base commit`),{code});
  const check=(file,optional=false)=>{
    const comparison=comparePinnedDependencyInput(dir,baseSha,file,{optional,exactBytes:true});
    if(comparison!=='unchanged')throw fail(comparison==='changed'?'dependencies_changed_by_job':'setup_input_unverified',file);
  };
  for(const file of ['package-lock.json','pnpm-lock.yaml','go.mod'])check(file,true);
  const pinned=file=>{
    try {return baseBlob(dir,baseSha,file);}
    catch {throw fail('setup_input_unverified',file);}
  };
  const npmLock=pinned('package-lock.json');
  if(npmLock) {
    // An absent manifest at both pins is different from a removed tracked one.
    check('package.json',true);
    const dependencies=classifyNpmDependencies(pinned('package.json'),npmLock);
    if(dependencies.kind==='unsupported')
      throw Object.assign(new Error(`dependencies_unsupported: ${dependencies.reason}`),{code:'dependencies_unsupported'});
    for(const file of dependencies.localFiles)check(file);
  }
  const pnpmLock=pinned('pnpm-lock.yaml');
  if(pnpmLock) {
    let files;
    try {files=pnpmInputFiles(pnpmLock,pinned);}
    catch {throw fail('setup_input_unverified','pnpm-lock.yaml');}
    for(const file of files)check(file,file==='pnpm-workspace.yaml');
  }
  if(pinned('go.mod'))for(const file of ['go.sum','go.work'])check(file,true);
  return true;
}
// scope_paths is the assignment's read/write allow-list (submission-policy `within`). No scope_paths, or the repo-wide
// scope ".", means unrestricted, as before. Entries are normalised the same way submission-policy normalises them.
// scope_excluded files (sensitive files a broad --exclude-sensitive scope keeps out) are denied inside any scope.
// Exclusions compare a canonical form: Unicode NFC, then toLowerCase (not full Unicode case folding), for every path component, so a case or normalization
// alias (docs/PRIVATE-NOTE.TXT, a decomposed "é") that a case-insensitive or normalizing filesystem (macOS APFS) opens as
// the excluded file is excluded too. On case-sensitive Linux this over-excludes a differently-cased sibling: that fails closed.
export const canonicalPath=p=>p.split('/').map(part=>part.normalize('NFC').toLowerCase()).join('/');
export const isExcludedPath=(p,excluded)=>{const parts=canonicalPath(p).split('/');return parts.some((_,i)=>excluded.has(parts.slice(0,i+1).join('/')));};
function scopeOf(assignment,tracked=null) {
  const raw=assignment.scope_paths, excluded=new Set((assignment.scope_excluded||[]).map(d=>canonicalPath(d.path)));
  const scope=Array.isArray(raw)&&raw.length?raw.map(p=>String(p).replace(/^\.\//,'').replace(/\/$/,'')):[];
  if(assignment.paged_read_scope===true) {
    const files=new Set(scope),dirs=new Set();
    for(const file of files) {
      for(let i=file.indexOf('/');i>=0;i=file.indexOf('/',i+1)) dirs.add(file.slice(0,i));
    }
    const sensitive=sensitivePolicyPaths();
    if(sensitive.error) throw new Error(refusalText('sensitive_policy_unavailable'));
    // Apply the current owner policy with the same canonical ancestor fence as
    // persisted omissions. Exact file grants must not bypass a policy rotation.
    for(const denied of sensitive.paths) excluded.add(canonicalPath(denied));
    return {files,dirs,excluded,outputs:new Set(),sensitive};
  }
  const paths=!scope.length||scope.includes('.')?null:scope;
  const outputs=outputsOf(assignment);
  const denyTerms=assignment.deny_path_terms;
  const sensitive=(assignment.execution_scope==='implementation'||isFilteredHostRead(assignment))&&(excluded.size||denyTerms)?sensitivePolicyPaths():null;
  if(sensitive?.error) throw new Error(refusalText('sensitive_policy_unavailable'));
  return paths||excluded.size||outputs.size||denyTerms?{paths,excluded,outputs,sensitive,denyTerms,tracked}:null;
}
// output_paths: new files the job may create. They are readable and writable once they exist, and are the only writable
// files of a read-only assignment. Submit proved they are absent at the pinned revision and not sensitive.
const outputsOf=assignment=>new Set(Array.isArray(assignment.output_paths)?assignment.output_paths:[]);
// An output path that already exists at the checkout's HEAD is an existing file, not a new one, whatever the patch does to it.
// A file the job created (absent at HEAD, present in the worktree) stays editable. `ls-tree` lists an entry for a file or
// directory named exactly `file`; any git failure throws rather than reading as "absent".
function existsAtHead(dir,file) {
  // Literal pathspecs: a path like ':/token.js' must name itself, never the root file it would match as pathspec magic.
  const r=spawnSync('git',['-C',dir,'ls-tree','-z','HEAD','--',file],{encoding:'utf8',timeout:10000,maxBuffer:1024*1024,env:{...gitEnv(),GIT_LITERAL_PATHSPECS:'1'}});
  if(r.error||r.status!==0) throw new Error(`git ls-tree failed: ${(r.stderr||r.error?.message||'').slice(0,200)}`);
  return r.stdout.length>0;
}
// Name terms never withhold a path tracked at the checkout's HEAD (the pinned base): only new, untracked paths meet them.
// One lookup per path; a git failure throws, so an unreadable tree withholds rather than exposes.
const trackedAtHead=dir=>{const seen=new Map();return p=>{if(!seen.has(p)) seen.set(p,existsAtHead(dir,p));return seen.get(p);};};
const inScope=(p,scope,{directory=false}={})=>!scope||(scope.files?scope.files.has(p):!scope.paths||scope.outputs.has(p)||scope.paths.some(s=>p===s||p.startsWith(`${s}/`)))&&!isExcludedPath(p,scope.excluded)&&!(matchesCredentialPathTerm(p,scope.denyTerms)&&!scope.tracked?.(p))&&(!scope.sensitive||scope.paths?.includes(p)||!isSensitiveRepoPath(p,scope.sensitive.paths,{directory}));
// A directory that holds a scope entry may be listed so the walk can reach it.
const leadsToScope=(p,scope)=>!scope||!isExcludedPath(p,scope.excluded)&&
  (scope.files?scope.dirs.has(p)||inScope(p,scope):!scope.paths||inScope(p,scope,{directory:true})||scope.paths.some(s=>s.startsWith(`${p}/`))||[...scope.outputs].some(o=>o.startsWith(`${p}/`)));
function outputDirectoryHint(file,outputs) {
  const parent=[...outputs].find(p=>file.startsWith(`${p}/`));
  return parent?` output_paths entry ${parent} names one new file, not a directory. List each new file in output_paths (for example ${file}); ask the owner to resubmit with the exact file paths.`:'';
}
function requireScope(p,scope) { if(!inScope(p,scope)) throw new Error(`path outside scope_paths: ${p}${outputDirectoryHint(p,scope?.outputs??[])}`); }
// Walk from `start` and stop at `max` files. Large repos used to throw 'file tree limit' on every call,
// so the worker could not list anything; now it gets the first `max` files and truncated:true.
export function guardedFiles(dir,start='',max=2000,scope=null,after='',heldRoot=null) {
  const root=heldRoot??openAnchoredDirectory(dir);
  try {
    const first=start?openAnchoredEntry(root,relative(start).split('/')):root;
    try {
      const out=[];let truncated=false,passed=!after;
      const stat=fs.fstatSync(first);
      if(!stat.isDirectory())return {files:stat.isFile()&&inScope(start,scope)?[start]:[],truncated:false};
      function walk(fd,base,depth) {
        if(out.length>=max||depth>16){truncated=true;return;}
        const entries=fs.readdirSync(descriptorPath(fd),{withFileTypes:true}).sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0);
        for(const ent of entries) {
          if(out.length>=max){truncated=true;return;}
          if(ent.name.toLowerCase()==='.git'||ent.isSymbolicLink())continue;
          const rel=base?`${base}/${ent.name}`:ent.name;
          if(!(ent.isDirectory()?leadsToScope(rel,scope):ent.isFile()&&inScope(rel,scope)))continue;
          let child;
          try {child=openAnchoredChild(fd,ent.name,{directory:ent.isDirectory()});}
          catch(error) {if(['ENOENT','ELOOP','ENOTDIR','confined_path_unavailable'].includes(error.code))continue;throw error;}
          try {
            const observed=fs.fstatSync(child);
            if(ent.isDirectory()&&observed.isDirectory())walk(child,rel,depth+1);
            else if(ent.isFile()&&observed.isFile()) {
              if(!passed){if(rel===after)passed=true;}else out.push(rel);
            }
          } finally {fs.closeSync(child);}
        }
      }
      walk(first,start,0);
      if(!passed)throw new Error('cursor not found: list again from the start');
      return {files:out,truncated};
    } finally {if(first!==root)fs.closeSync(first);}
  } finally {if(heldRoot===null)fs.closeSync(root);}
}
// A worker that counts the lines of a hunk wrong gets the right header back, so its next try works.
function hunkCountError(file,hunk,lines,index) {
  let old=hunk[1]===undefined?1:Number(hunk[1]),added=hunk[2]===undefined?1:Number(hunk[2]);
  for(let i=index;i<lines.length&&/^[-+ ]/.test(lines[i]);i++) {if(lines[i][0]!=='+')old++;if(lines[i][0]!=='-')added++;}
  const right=hunk[0].replace(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/,(_,a,b)=>`@@ -${a},${old} +${b},${added} @@`);
  return coded('patch_hunk_count',`${file}: the hunk ${hunk[0]} has more lines than its header says, and git would leave them out without a message, from ${JSON.stringify(lines[index].slice(0,80))} on. Nothing was applied. Send the patch again with the header ${right}`);
}
// A plain diff (---, +++, hunks) without Git's own first line names its files just as clearly: give it that line instead of refusing
// it. Only for a changed or a new file, and only when the whole text is such a diff; anything else goes on unchanged to patchPaths,
// which judges the completed text like any other patch.
export function withGitHeaders(patch) {
  if(typeof patch!=='string'||!patch.trimStart().startsWith('--- ')||/^diff --git /m.test(patch)) return patch;
  const lines=patch.split('\n'),out=[];
  let hunkOld=0,hunkNew=0;
  for(const [index,line] of lines.entries()) {
    if(hunkOld>0||hunkNew>0) {
      out.push(line);
      if(line.startsWith('-')) hunkOld--;
      else if(line.startsWith('+')) hunkNew--;
      else if(line.startsWith(' ')||line==='') {hunkOld--;hunkNew--;}
      continue;
    }
    const hunk=/^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
    if(hunk) {hunkOld=hunk[1]===undefined?1:Number(hunk[1]);hunkNew=hunk[2]===undefined?1:Number(hunk[2]);}
    else if(line.startsWith('--- ')) {
      const file=/^\+\+\+ b\/([^\t]+)\t?$/.exec(lines[index+1]??'')?.[1];
      if(!file||line!=='--- /dev/null'&&!namesPath(line,`--- a/${file}`)) return patch;
      out.push(`diff --git a/${file} b/${file}`,...(line==='--- /dev/null'?['new file mode 100644']:[]));
    }
    out.push(line);
  }
  return out.join('\n');
}
// Git ends a ---/+++ line with a tab when the name has a space in it.
const namesPath=(line,expected)=>line===expected||expected.indexOf(' ',4)>0&&line===`${expected}\t`;
function patchPaths(patch) {
  const found=[];let current=null,inHeader=false,oldHeader=false,newHeader=false,hunkOld=0,hunkNew=0,counted=null;
  const lines=patch.split('\n');
  for(const [index,line] of lines.entries()) {
    // Inside a hunk, ---/+++ are body lines (a removed '-- comment', an added '++ x'), not headers:
    // count body lines from the @@ header and treat them as headers only once the hunk is exhausted.
    if(hunkOld>0||hunkNew>0) {
      if(line.startsWith('-')) {hunkOld--;continue;}
      if(line.startsWith('+')) {hunkNew--;continue;}
      if(line.startsWith(' ')||line==='') {hunkOld--;hunkNew--;continue;}
      if(line.startsWith('\\')) continue;
    }
    if(line.startsWith('diff --git ')) {
      if(current&&oldHeader!==newHeader) throw new Error('incomplete patch headers');
      const match=/^diff --git a\/(.+) b\/(.+)$/.exec(line);
      if(!match||match[1]!==match[2]||match[1].includes('"')||/[\x00-\x1f]/.test(match[1])) throw new Error('renames or quoted paths unsupported');
      current=relative(match[1]);found.push(current);inHeader=true;oldHeader=false;newHeader=false;hunkOld=0;hunkNew=0;counted=null;
      continue;
    }
    if(!current) {if(line.trim()) throw new Error('patch must start with diff --git. Nothing was applied, and this patch is not part of your result. Put the line diff --git a/FILE b/FILE above the --- line of each file and send it again');continue;}
    const hunk=/^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
    // git leaves out body lines beyond the counts of the header, and says nothing. A mail signature ('-- ') is no body line.
    if(!hunk&&counted&&/^[-+ ]/.test(line)&&line.trim()&&!/^(?:-- ?$|--- |\+\+\+ )/.test(line)) throw hunkCountError(current,counted,lines,index);
    // The same for lines under a file that has no @@ header at all: git makes an empty file, or changes nothing.
    if(!hunk&&!counted&&/^[-+ ]/.test(line)&&line.trim()&&!/^(?:-- ?$|--- |\+\+\+ )/.test(line))
      throw coded('patch_hunk_count',`${current}: the lines from ${JSON.stringify(line.slice(0,80))} on have no @@ header above them, and git would leave them out without a message. Nothing was applied. Send the patch again with a header such as "@@ -0,0 +1,N @@" for a new file, where N is the number of its lines.`);
    if(hunk) {counted=hunk;inHeader=false;hunkOld=hunk[1]===undefined?1:Number(hunk[1]);hunkNew=hunk[2]===undefined?1:Number(hunk[2]);}
    else if(line.startsWith('@@')||line==='GIT binary patch') inHeader=false;
    if(!inHeader&&(line.startsWith('--- ')||line.startsWith('+++ '))) throw new Error('unexpected patch header');
    if(inHeader&&line.startsWith('--- ')) {if(line!=='--- /dev/null'&&!namesPath(line,`--- a/${current}`))throw new Error('patch header path mismatch');oldHeader=true;}
    if(inHeader&&line.startsWith('+++ ')) {if(line!=='+++ /dev/null'&&!namesPath(line,`+++ b/${current}`))throw new Error('patch header path mismatch');newHeader=true;}
    if(modeOfNoFile(line)||/^(rename|copy) (from|to) /.test(line)) throw new Error('symlink, submodule or rename denied; the mode of a file is 100644 or 100755');
  }
  if(current&&oldHeader!==newHeader) throw new Error('incomplete patch headers');
  if(!found.length||found.length>200) throw new Error('invalid patch file count');
  return [...new Set(found)];
}
// Git reads a mode as an octal number, with blanks and zeros before it. So the number decides, not its spelling: only an
// ordinary file passes, and what is no plain number does not. A short mode such as 644 is refused too: git would take the
// file for a submodule and lose its text without a word.
function modeOfNoFile(line) {
  const mode=/^(?:new file mode|old mode|new mode) (.*)$/s.exec(line)?.[1];
  if(mode===undefined) return false;
  const octal=/^[0-7]{1,12}(?=\s*$)/.exec(mode)?.[0];
  return octal===undefined||Math.floor(Number.parseInt(octal,8)/0o10000)*0o10000!==0o100000;
}
export function validateIntegrationPatch(dir,patch,assignment) {
  const files=patchPaths(Buffer.from(patch).toString('utf8'));
  const scope=scopeOf(assignment,trackedAtHead(dir));
  for(const file of files) {
    requireScope(file,scope);
    safePath(dir,file);
    if(isGenerated(file)&&!existsAtHead(dir,file)) throw coded('generated_path',`${file} is a new file under a build-output directory`);
  }
  return files;
}
// A file that a check may have left in a job's folder. A link to a device or a pipe would never end, and it would stop
// Dalan for everyone; so would a file without a sensible size.
const ORDINARY_BYTES=64*1024*1024;
export function readOrdinary(file) {
  let fd;
  try {
    fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NONBLOCK);
    const stat=fs.fstatSync(fd);
    if(!stat.isFile()||stat.size>ORDINARY_BYTES) return null;
    // Never more than the size it names: some files of the system say 0 and go on without end.
    const bytes=Buffer.alloc(stat.size);
    return bytes.subarray(0,fs.readSync(fd,bytes,0,stat.size,0));
  } catch { return null; }
  finally { if(fd!==undefined) fs.closeSync(fd); }
}
function newFilePatchHint(file,scope,implementation=false) {
  const creatable = scope?.outputs?.has(file) === true;
  const status=creatable?'creatable (listed in output_paths)':implementation?'within the writable implementation scope; a valid new-file hunk can create its parent directory':'not creatable (not listed in output_paths)';
  return `${file}: ${status}; for an absent file use these headers: diff --git a/${file} b/${file}, new file mode 100644, --- /dev/null, +++ b/${file}`;
}

function normalizeGrantedNewFiles(dir,patch,scope,implementation) {
  return patch.split(/(?=^diff --git )/m).map(section=>{
    const lines=section.split('\n');
    const match=/^diff --git a\/(.+) b\/(.+)$/.exec(lines[0]);
    if(!match||match[1]!==match[2]) return section; // patchPaths already rejected unsafe headers
    const file=match[1],first=lines.findIndex(line=>line.startsWith('@@ '));
    if(first<3) return section;
    // Do not rewrite mode changes, binary data, deletion, context-bearing or mixed hunks.
    const headers=lines.slice(1,first);
    if(headers.at(-2)!==`--- a/${file}`||headers.at(-1)!==`+++ b/${file}`||
       headers.slice(0,-2).some(line=>!/^index [0-9a-f]+\.\.[0-9a-f]+(?: 100644)?$/.test(line))) return section;
    const hunks=lines.slice(first).filter(line=>line.startsWith('@@'));
    if(!hunks.length||!hunks.every(line=>/^@@ -0,0 \+\d+(?:,\d+)? @@(?:.*)$/.test(line))) return section;
    if(lines.slice(first).some(line=>line!==''&&!line.startsWith('@@ ')&&!line.startsWith('+')&&line!=='\\ No newline at end of file')) return section;
    const exists=fs.existsSync(path.join(dir,file))||existsAtHead(dir,file);
    if(exists) {
      if(scope?.outputs?.has(file)) throw new Error(`patch rejected: ${file} already exists; use an ordinary edit hunk for an existing file`);
      return section; // an ordinary zero-context insertion into a tracked file
    }
    if(!scope?.outputs?.has(file)) throw new Error(`patch rejected: ${newFilePatchHint(file,scope,implementation)}`);
    return [lines[0],'new file mode 100644','--- /dev/null',`+++ b/${file}`,...lines.slice(first)].join('\n');
  }).join('');
}

function assertAssignedPatchPaths(requestId,dir,assignment,patch) {
  // A read-only assignment with output_paths may write those files and nothing else: one other file refuses the whole patch.
  if(assignment.execution_scope!=='implementation') {
    const outputs=outputsOf(assignment),outside=patchPaths(patch).filter(file=>!outputs.has(file));
    if(outside.length) throw coded('read_only_assignment',`${requestId} is read-only (execution_scope ${assignment.execution_scope}); apply_patch may only create or edit its output_paths (${[...outputs].join(', ')}). The patch also touches: ${outside.slice(0,10).join(', ')}.${outside.map(file=>outputDirectoryHint(file,outputs)).find(Boolean)||''} Nothing was applied. This affects only this action on ${requestId}.`);
    // Submit proves output_paths are absent at the pinned revision; this proves it again for an assignment that skipped submit.
    const existing=patchPaths(patch).filter(file=>existsAtHead(dir,file));
    if(existing.length) throw coded('output_path_exists',`${existing[0]} already exists at the pinned revision, so it is not a new output file. output_paths declare NEW files only. Nothing was applied. This affects only this action on ${requestId}; choose another path.`);
  }
  // A new file under a generated-name directory is build output to diff(), which leaves it out of workspace_result and the finish
  // patch with no error. Refuse it here instead. A tracked file under such a name is not new and is not refused (see restoreOutsideWritable).
  const generatedNew=patchPaths(patch).filter(file=>isGenerated(file)&&!existsAtHead(dir,file));
  if(generatedNew.length) throw coded('generated_path',`${generatedNew[0]} is a new file under a build-output directory. Files under node_modules/.venv/target/__pycache__ are treated as build output and are not included in the patch; choose another path. Nothing was applied. This affects only this action on ${requestId}.`);
}

function checkPatchToTree(dir,patch,scope,implementation) {
  if(Buffer.byteLength(patch)>262144) throw new Error('patch too large');
  const files=patchPaths(patch);
  for(const p of files) requireScope(p,scope);
  for(const p of files) safePath(dir,p);
  const normalized=normalizeGrantedNewFiles(dir,patch,scope,implementation);
  const check=spawnSync('git',['-C',dir,'apply','--check','-'],{input:normalized,encoding:'utf8',timeout:10000,env:gitEnv()});
  if(check.status!==0) throw new Error(`patch rejected: ${(check.stderr||'').slice(0,200)} ${files.slice(0,3).map(file=>newFilePatchHint(file,scope,implementation)).join('; ')}`);
  return {files,normalized};
}

function applyPatchToTree(dir,patch,scope=null,implementation=false,onAdmit=null) {
  const {files,normalized}=checkPatchToTree(dir,patch,scope,implementation);
  onAdmit?.();
  const applied=spawnSync('git',['-C',dir,'apply','-'],{input:normalized,encoding:'utf8',timeout:10000,env:gitEnv()});
  if(applied.status!==0) throw new Error(`patch apply failed: ${(applied.stderr||'').slice(0,200)}`);
  for(const p of files) {const f=path.join(dir,p);if(fs.existsSync(f))safePath(dir,p,true);}
  return files;
}
// What an uploaded change does to the files of a job whose folder equals `base`. Git reads the patches and applies them to an index of
// its own, so any shape that git knows will do. Every path that git names is judged before anything is applied: the old and the new
// name of a rename, and the source of a copy too, whose text would otherwise be readable under the new name. Afterwards the result is
// judged again: only ordinary files, and no path that was not named. `use` gets the result; the index is gone when it returns.
function withUploadedChange({dir,base,patches,assignment},use) {
  if(patches.reduce((sum,patch)=>sum+unpackedSize(patch),0)>UNPACKED_MOST) throw new Error(`its files unpack to more than ${UNPACKED_MOST/2**20} MiB`);
  const env=gitEnv(),scope=scopeOf(assignment,trackedAtHead(dir));
  const files=new Set(listPatchFiles(dir,Buffer.concat(patches),env));
  for(const file of files) {
    if(/[\x00-\x1f\x7f]/.test(file)) throw new Error(`${JSON.stringify(file)}: a file name with a control character is not accepted`);
    try {relative(file);} catch {throw new Error(`${JSON.stringify(file)} is not a path inside the project that Dalan accepts`);}
    requireScope(file,scope);
    // A file on the way is no link: the change can put a folder in its place.
    try {safePath(dir,file);} catch(error) {if(error.code!=='ENOTDIR') throw error;}
    if(isGenerated(file)&&!existsAtHead(dir,file)) throw new Error(`${file} is a new file under a build-output directory, which no patch of Dalan carries; choose another path`);
  }
  fs.mkdirSync(path.join(root,'run'),{recursive:true,mode:0o700});
  const scratch=fs.mkdtempSync(path.join(root,'run','digest-'));
  try {
    // A new file whose header names it as a changed one is completed as for apply_patch.
    const inputs=patches.length>1?patches:[normalizeGrantedNewFiles(dir,withGitHeaders(patches[0].toString('utf8')),scope,true)];
    const change=stackPatches({dir,base,patches:inputs,scratch,env,timeoutMs:10000}); // the bridge answers nobody meanwhile
    for(const {path:file,from,to} of change.entries) {
      if(!files.has(file)) throw new Error(`the patch changes ${file} without naming it`);
      if([from,to].some(mode=>mode!==null&&mode!=='100644'&&mode!=='100755')) throw new Error(`${file}: symlink or submodule denied; the mode of a file is 100644 or 100755`);
    }
    if(!change.entries.length) throw new Error('it changes no file');
    return use(change);
  } finally {fs.rmSync(scratch,{recursive:true,force:true});}
}
// Failures land at the end of test output; keep both ends within the 8 KiB preview.
// An install step has no network, so a package manager in it ends with a name lookup error that reads like a passing fault or like
// the job's own mistake. Say what it is, first, where the preview shows it.
const NAME_LOOKUP_FAILED=/ENOTFOUND|EAI_AGAIN|Name or service not known|Temporary failure in name resolution|Could not resolve host|dns error/i;
export const installNetworkNote=(install,later)=>!later&&install.exit?.code!==0&&NAME_LOOKUP_FAILED.test(install.bytes.toString('latin1'))
  ?'This check\'s install step has no network. If it failed on a download, the check\'s owner can move that download to its setup command (docs/features/check-setup.md).\n':'';
// The dependency modes an owner-plan verification result names. owner_setup: what the owner's setup command installed at the base
// commit, not pinned and not offline (v3 Amendment 3 item 3). base_lockfile: no setup, but the host mounted dependencies the bridge
// had already prepared from the base commit's lockfile (v3 is silent on this case; the smallest honest label).
export const VERIFICATION_DEPENDENCIES=Object.freeze({none:'none',owner_setup:'owner_setup',base_lockfile:'base_lockfile'});
// The redacted last lines of a verification's output, kept in its receipt so `dalan get` can show why a check failed.
export const VERIFICATION_OUTPUT_TAIL_LINES=40, VERIFICATION_OUTPUT_TAIL_BYTES=4096;
function outputTail(bytes) {
  const text=redactSecrets(Buffer.from(bytes).toString('utf8')).text.replace(/\n$/,'');
  return text.split('\n').slice(-VERIFICATION_OUTPUT_TAIL_LINES).join('\n').slice(-VERIFICATION_OUTPUT_TAIL_BYTES);
}
function previewHeadTail(text,head=2048,tail=6144) {
  if (text.length<=head+tail) return text;
  return `${text.slice(0,head)}\n…[${text.length-head-tail} chars omitted; full output in the check artifact]…\n${text.slice(-tail)}`;
}
function maskedOutputNote(paths,output) {
  if(!paths.length) return '';
  const text=output.toLowerCase();
  const mentioned=paths.filter(file=>text.includes(file.toLowerCase())||text.includes(path.posix.basename(file).toLowerCase()));
  const ordered=[...mentioned,...paths.filter(file=>!mentioned.includes(file))],shown=[];
  let size='masked as empty: '.length;
  for(const file of ordered) {
    const next=Buffer.byteLength(file)+(shown.length?2:0);
    if(size+next>800) break;
    shown.push(file);size+=next;
  }
  const omitted=paths.length-shown.length;
  return `\nmasked as empty: ${shown.join(', ')}${omitted?`, plus ${omitted} masked path(s) listed in check evidence`:''}`;
}

// Entries a check or install leaves behind that no patch carries: dependency and build caches.
const GENERATED_DIRS=new Set(['node_modules','.venv','target','__pycache__']);
const KEPT_FOR=`kept for ${ARTIFACT_RETENTION_MS/86400000} days`;
// Why a file of an ended attempt is in no patch, in words for the job's sender.
const LEFT_OUT_WORDS={secret_in_file:'holds what looks like a password or token',too_many_untracked_files:'too many new files',too_large:'too large',
  diff_total_cap:'too much in all',not_regular_file:'not an ordinary file',unreadable:'could not be read',unsafe_path:'a name Dalan does not accept',
  ignored:'ignored by the repository',link:'a link'};
const isGenerated=file=>file.split('/').some(part=>GENERATED_DIRS.has(part));
// File names are bytes. A name that is not valid UTF-8 cannot be a JS string without loss, so it is carried as `<non-utf8 HEX "shown">`:
// reversible (nameBytes), never equal to a scope path (so never writable), and readable in evidence and errors.
const RAW_NAME=/^<non-utf8 ([0-9a-f]+) /;
const decodeName=buf=>{try{return new TextDecoder('utf-8',{fatal:true}).decode(buf);}catch{return `<non-utf8 ${buf.toString('hex')} ${JSON.stringify(buf.toString('latin1'))}>`;}};
const nameBytes=name=>{const m=RAW_NAME.exec(name);return m?Buffer.from(m[1],'hex'):Buffer.from(name);};
const splitRaw=buf=>{const out=[];let start=0;for(let i=0;i<buf.length;i++) if(buf[i]===0){if(i>start) out.push(buf.subarray(start,i));start=i+1;}if(start<buf.length) out.push(buf.subarray(start));return out;};
const splitNames=buf=>splitRaw(buf).map(decodeName);
// What a diff passes over without a word: a file that the repository ignores, and a new link.
function unseenByDiff(dir) {
  const others=extra=>{
    const run=spawnSync('git',['-C',dir,'ls-files','-z','--others','--exclude-standard',...extra],{timeout:10000,maxBuffer:64*1024*1024,env:gitEnv()});
    return run.status===0?splitNames(run.stdout).filter(file=>!isGenerated(file)):[];
  };
  const isLink=file=>{try{return fs.lstatSync(path.join(dir,file)).isSymbolicLink();}catch{return false;}};
  return [...others(['--ignored']).map(file=>({path:file,reason:'ignored'})),...others([]).filter(isLink).map(file=>({path:file,reason:'link'}))];
}
const absBytes=(dir,name)=>Buffer.concat([Buffer.from(dir+path.sep),nameBytes(name)]);
// An untracked file above the cap, or one that cannot be read, is left out of the diff and named in `omissions` ({path,size,reason}).
// The diff stays bounded: the cap keeps `git diff --binary` output (base85, about 1.25x) well under its 12 MiB buffer.
const UNTRACKED_FILE_CAP=8*2**20, UNTRACKED_FILE_COUNT=200, DIFF_TOTAL_CAP=SEALED_PATCH_MAX_BYTES;
// The check the bridge runs for a patch the worker did not check, and how long finish waits for it (the host wall budget is 180 s).
class FinishCheckPending extends Error { constructor() { super('the default check is still running; call finish again when it ends'); } }
const CHECK_BEFORE_FINISH='default', CHECK_BEFORE_FINISH_WAIT_MS=Number(process.env.DALAN_FINISH_CHECK_WAIT_MS)||330000;
const DIGEST_DEADLINE_MS=120000, CHANGED_PATHS_SHOWN=100, PREVIEW_SHOWN=25, DETAIL_ARTIFACT_CAP=2**20;
// What every receipt says it does not identify. Fixed text: no counts and no walk, so there is no partial number to misread.
export const NOT_IDENTIFIED='Ignored files, generated or dependency directories (node_modules, .venv, target, __pycache__, build output), unreadable or special files, content conversions (eol and ident attributes), nested repositories and submodule paths, and anything outside git\'s view of the workspace are not identified by this receipt. A check can read and execute them.';
// Async git call for the receipt digests (the live server must not block). Always the isolated environment.
function gitAsync2(dir,args,env,timeout=120000) { if(readEnv('DALAN_TEST_GIT_VIEW')==='fail') return Promise.resolve({status:128,stdout:'',buffer:Buffer.alloc(0),stderr:'fatal: simulated git failure'}); if(readEnv('DALAN_TEST_GIT_VIEW')==='timeout') return Promise.resolve({status:null,stdout:'',buffer:Buffer.alloc(0),stderr:'timed out'}); return new Promise(resolve=>{ const out=[];let err='';const child=spawn('git',['-C',dir,...args],{stdio:['ignore','pipe','pipe'],timeout,env});child.stdout.on('data',b=>out.push(b));child.stderr.on('data',b=>{if(err.length<300)err+=b;});child.on('error',e=>resolve({status:null,stdout:'',stderr:e.message}));child.on('close',status=>{const buffer=Buffer.concat(out);resolve({status,stdout:buffer.toString('utf8'),buffer,stderr:err});}); }); }
const resolveFrom=(dir,p)=>path.isAbsolute(p)?p:path.join(dir,p);
// Dependency and build directories git is told to leave out of an `add -A`, the same ones the diff leaves out.
const GENERATED_EXCLUDES=[...GENERATED_DIRS].map(name=>`:(exclude,glob)**/${name}/**`);
// Digest of git's view of the workspace: the tracked files plus the untracked files that are not ignored, as git would commit them.
// Git computes it (a copy of the real index, `add -u` for tracked changes, `add -A` for new files, `write-tree`), with the isolated
// environment, so symlinks are stored as links and never followed, and a path behind a symlinked directory is not read. New objects go to
// `scratch`, a throw-away directory, never into the mirror. Returns the tree id, or null with a reason when git could not read everything
// (an unreadable tracked file, an unreadable untracked directory, a timeout, a skip-worktree or assume-unchanged index entry, a missing
// index, a submodule's folder that holds something): then the receipt says the observation is unavailable instead of hashing a placeholder. Explicitly withheld, absent
// skip-worktree entries are omitted from the private digest index and returned as `omitted`, so a caller compares the digest with a
// base tree that lacks the same paths. The whole call has a 120 s deadline.
export async function treeDigest(dir,scratch,withheldPaths=[]) {
  const deadline=performance.now()+DIGEST_DEADLINE_MS;
  const deadlineExceeded=new Error('git_timeout_or_error');
  const remaining=(limit=DIGEST_DEADLINE_MS)=>{
    const left=Math.floor(deadline-performance.now());
    if(left<=0) throw deadlineExceeded;
    return Math.min(left,limit);
  };
  const run=async (args,env,limit)=>{
    const result=await gitAsync2(dir,args,env,remaining(limit));
    remaining();
    return result;
  };
  let index;
  const own=!scratch;if(own) fs.mkdirSync(path.join(root,'run'),{recursive:true,mode:0o700});scratch??=fs.mkdtempSync(path.join(root,'run','digest-'));
  try {
    const base=gitEnv();
    const common=(await run(['rev-parse','--git-common-dir'],base,30000)).stdout.trim();
    const indexSrc=(await run(['rev-parse','--git-path','index'],base,30000)).stdout.trim();
    if(!common||!indexSrc) return {sha256:null,reason:'git_view_unavailable'};
    const objects=path.join(scratch,'objects');fs.mkdirSync(objects,{recursive:true});
    index=path.join(scratch,`index-${randomUUID()}`);
    // A missing or unreadable index must not become an empty one: every file would then look new.
    // The copy keeps the original index's mtime. Git's racy-stat rule (a file no older than the index may have changed within the same
    // clock second without its size or mtime changing) compares file times with the index time; a copy stamped "now" would hide such a change.
    try{const source=resolveFrom(dir,indexSrc);fs.copyFileSync(source,index);const st=fs.statSync(source);fs.utimesSync(index,st.atime,st.mtime);}catch(error){return {sha256:null,reason:`index_copy_failed: ${error.code||'error'}`};}
    const env={...base,GIT_INDEX_FILE:index,GIT_OBJECT_DIRECTORY:objects,GIT_ALTERNATE_OBJECT_DIRECTORIES:path.join(resolveFrom(dir,common),'objects')};
    // git reads a tracked file it cannot stat (inside a mode-000 directory, say) as deleted. A path that is absent for any reason other
    // than not existing is unreadable, not deleted: no digest is promoted from it.
    // Index flags that tell git not to look at the worktree (skip-worktree, assume-unchanged) would hide changes from `add -u`.
    const flags=await run(['ls-files','-v','-z'],env);
    if(flags.status!==0) return {sha256:null,reason:flags.status===null?'git_timeout_or_error':`git_could_not_read_a_file: ${flags.stderr.split('\n')[0].slice(0,160)}`};
    const withheld=new Set(withheldPaths),omitted=[];
    for(const record of flags.stdout.split('\0').filter(Boolean)) {
      remaining();
      const file=record.slice(2);
      if(record[0]==='S'&&withheld.has(file)&&!pathExistsOrThrow(absBytes(dir,file))) omitted.push(file);
      else if(record[0]==='S'||/[a-z]/.test(record[0])) return {sha256:null,reason:'index_flags_present'};
    }
    // Only this private index drops verified absent exclusions. The workspace
    // index retains its flags so physical withholding is never a worker patch.
    if(omitted.length) {
      const removed=await gitAsyncInput(dir,['update-index','--force-remove','-z','--stdin'],env,Buffer.from(omitted.join('\0')+'\0'),remaining(60000));
      remaining();
      if(removed.status!==0) return {sha256:null,reason:'withheld_index_removal_failed'};
    }
    const listed=await run(['ls-files','--stage','-z'],env);
    if(listed.status!==0) return {sha256:null,reason:'git_view_unavailable'};
    const submodules=submoduleFolders(dir,listed.buffer);
    if(submodules.filled.length) return {sha256:null,reason:'submodule_folder_not_read'};
    if(submodules.folders.length) {
      const marked=await gitAsyncInput(dir,SKIP_FOLDERS,env,skipInput(submodules.folders),remaining(60000));
      remaining();
      if(marked.status!==0) return {sha256:null,reason:'git_view_unavailable'};
    }
    const deleted=await run(['ls-files','--deleted','-z'],env);
    if(deleted.status!==0) return {sha256:null,reason:deleted.status===null?'git_timeout_or_error':`git_could_not_read_a_file: ${deleted.stderr.split('\n')[0].slice(0,160)}`};
    for(const file of deleted.stdout.split('\0').filter(Boolean)) {
      remaining();
      try{fs.lstatSync(path.join(dir,file));}catch(error){if(error.code==='ENOENT'||error.code==='ENOTDIR') continue;return {sha256:null,reason:`unreadable_path: ${error.code||'error'}`};}
    }
    for(const args of [['add','-u','--ignore-errors'],['add','-A','--',':/',...GENERATED_EXCLUDES]]) {
      const r=await run(args,env);
      // git only warns about an untracked directory it cannot open and exits 0: that is a partial view, not a clean one.
      if(r.status===0&&/could not open directory|Permission denied/i.test(r.stderr)) return {sha256:null,reason:'partial_unreadable_untracked'};
      if(r.status!==0) return {sha256:null,reason:r.status===null?`git_timeout_or_error: ${r.stderr.split('\n')[0].slice(0,160)}`:`git_could_not_read_a_file: ${r.stderr.split('\n')[0].slice(0,160)}`};
    }
    const tree=await run(['write-tree'],env);
    return tree.status===0?{sha256:tree.stdout.trim(),reason:null,scratch,omitted}:{sha256:null,reason:'git_write_tree_failed'};
  } catch(error) {
    if(error===deadlineExceeded) return {sha256:null,reason:deadlineExceeded.message};
    throw error;
  } finally {
    if(own) fs.rmSync(scratch,{recursive:true,force:true});
    else if(index) fs.rmSync(index,{force:true});
  }
}
// Paths that differ between two tree ids made by treeDigest in the same scratch directory (or a tree of the mirror). Null when unknown.
async function treePathsChanged(dir,scratch,common,a,b) {
  if(!a||!b) return null;
  if(a===b) return [];
  const env={...gitEnv(),GIT_OBJECT_DIRECTORY:path.join(scratch,'objects'),GIT_ALTERNATE_OBJECT_DIRECTORIES:path.join(common,'objects')};
  const r=await gitAsync2(dir,['diff-tree','-r','--name-only','--no-renames','-z',a,b],env,60000);
  return r.status===0?splitNames(r.buffer).sort():null;
}
// What a job may change, as a yes/no on a repository path. null means everything (an implementation job without a narrower scope_paths).
// Implementation: scope_paths and output_paths (minus scope_excluded). Read-only: output_paths only. This is the set apply_patch enforces.
export function writableScope(assignment) {
  // `existing` (a Set of paths the patch edits in place, so they exist at the base) stands in for the checkout's tree, which a requester-side apply lacks.
  if(assignment.execution_scope==='implementation') {const scope=scopeOf(assignment);return scope?(p,existing)=>inScope(p,{...scope,tracked:q=>existing?.has(q)===true}):null;}
  const outputs=outputsOf(assignment);return p=>outputs.has(p);
}
// The files a patch edits or deletes in place: they exist at the base, since the patch must apply there. New files are not in it.
// Which paths a patch edits in place, as proof they exist at base (the requester-side apply has no tree). Git's own parse
// decides, never ours: `git apply --summary` names every file the patch creates, deletes, renames or copies, wherever it
// sits in the text, and `git apply --numstat` names every file it touches. A rename, a copy, a quoted path or a patch git
// cannot read proves nothing; a path any part of the patch creates or deletes is never "edited in place".
let lastEdited={text:null,files:new Set()};
export function patchEditedFiles(patch) {
  const text=String(patch);
  if(lastEdited.text===text) return new Set(lastEdited.files);
  const run=args=>spawnSync('git',['apply',...args],{input:text,encoding:'utf8',cwd:'/',timeout:10000,maxBuffer:16*1024*1024,env:gitEnv()});
  const summary=run(['--summary','-']),numstat=run(['--numstat','-z','-']);
  let files=new Set();
  if(!summary.error&&summary.status===0&&!numstat.error&&numstat.status===0) {
    const lines=summary.stdout.split('\n').filter(Boolean);
    // Only create, delete and mode-change lines are understood; anything else (rename, copy, quoted paths) proves nothing.
    const known=line=>!line.includes('"')&&/^ (?:(?:create|delete)(?: mode \d+)? |mode change \d+ => \d+ )\S/.test(line);
    if(lines.every(known)) {
      const changed=new Set(lines.map(line=>/^ (?:create|delete)(?: mode \d+)? (.+)$/.exec(line)?.[1]).filter(Boolean));
      const touched=numstat.stdout.split('\0').filter(Boolean).map(record=>record.split('\t').slice(2).join('\t'));
      files=new Set(touched.filter(file=>file&&!changed.has(file)));
    }
  }
  lastEdited={text,files};
  return new Set(files);
}
// git with a write to its stdin (checkout-index --stdin), never blocking the live server.
function gitAsyncInput(dir,args,env,input,timeout=60000) { return new Promise(resolve=>{ let err='';const child=spawn('git',['-C',dir,...args],{stdio:['pipe','ignore','pipe'],timeout,env});child.stderr.on('data',b=>{if(err.length<300)err+=b;});child.on('error',e=>resolve({status:null,stderr:e.message}));child.on('close',status=>resolve({status,stderr:err}));child.stdin.on('error',()=>{});child.stdin.end(input); }); }
// Put every path a command changed OUTSIDE the writable set back to its state in `preTree` (a tree made by treeDigest before the
// first phase ran). Git does it, with the isolated environment and no stash: the tree after the run is read with treeDigest, the paths
// that differ from `preTree` are listed with diff-tree, and
//   - a path the command added is removed (empty directories it leaves behind are pruned, unless writable),
//   - a path it changed or deleted is rewritten from `preTree` by `git checkout-index -f` on a temporary index read from that tree
//     (content, mode and symlink as committed; a symlink that replaced a directory is replaced back).
// Generated directories (node_modules, ...) are never touched. Afterwards the tree is read again and must equal `preTree` outside the
// writable set; the paths that still differ come back in `error`. Returns {paths (restored, sorted), error, before, after}: the tree
// digests just before and after the restore (`after` is the digest of what stays). It does not throw for a git failure; the caller
// records `error` and result/finish refuse with scope_violation if anything out of scope is left.
export async function restoreOutsideWritable({dir,scratch,preTree,writable}) {
  const before=await treeDigest(dir,scratch);
  if(!before.sha256) return {paths:[],error:`post_run_tree_unavailable: ${before.reason}`,before,after:before};
  let common;try{common=resolveFrom(dir,git(['-C',dir,'rev-parse','--git-common-dir']).trim());}catch(error){return {paths:[],error:error.message,before,after:before};}
  const env={...gitEnv(),GIT_OBJECT_DIRECTORY:path.join(scratch,'objects'),GIT_ALTERNATE_OBJECT_DIRECTORIES:path.join(common,'objects')};
  const listed=await gitAsync2(dir,['diff-tree','-r','--raw','--no-renames','-z',preTree,before.sha256],env,60000);
  if(listed.status!==0) return {paths:[],error:`diff_tree_failed: ${listed.stderr.split('\n')[0].slice(0,160)}`,before,after:before};
  // Tracked files under node_modules, target, ... are tracked files: they are in this list and restored like any other. Only untracked
  // generated output is exempt, and treeDigest never adds that to a tree, so it is never listed.
  const tokens=splitRaw(listed.buffer),entries=[];
  for(let i=0;i+1<tokens.length;i+=2) if(tokens[i][0]===0x3a) entries.push({status:tokens[i].toString().split(' ')[4]?.[0],path:decodeName(tokens[i+1])});
  const outside=entries.filter(entry=>!writable(entry.path));
  if(!outside.length) return {paths:[],error:null,before,after:before};
  const errors=[];
  // A path is removed or written only below real directories: a symlinked ancestor is itself a listed change and is handled on its own.
  const parentsOf=name=>{const bytes=nameBytes(name),out=[];for(let i=0;i<bytes.length;i++) if(bytes[i]===0x2f) out.push(bytes.subarray(0,i));return out;};
  const realParents=name=>{for(const parent of parentsOf(name)){try{if(!fs.lstatSync(Buffer.concat([Buffer.from(dir+path.sep),parent])).isDirectory()) return false;}catch{return false;}}return true;};
  for(const entry of outside.filter(e=>e.status==='A')) {
    if(!realParents(entry.path)) continue;
    try{fs.rmSync(absBytes(dir,entry.path),{recursive:true,force:true});}catch(error){errors.push(`${entry.path}: ${error.code||error.message}`);continue;}
    for(const parent of parentsOf(entry.path).reverse()) {if(writable(decodeName(parent))) break;try{fs.rmdirSync(Buffer.concat([Buffer.from(dir+path.sep),parent]));}catch{break;}}
  }
  const rewrite=outside.filter(e=>e.status!=='A').map(e=>e.path);
  if(rewrite.length) {
    const index=path.join(scratch,`restore-index-${randomUUID()}`),withIndex={...env,GIT_INDEX_FILE:index};
    try {
      const read=await gitAsync2(dir,['read-tree',preTree],withIndex,60000);
      if(read.status!==0) errors.push(`read_tree_failed: ${read.stderr.split('\n')[0].slice(0,160)}`);
      else {
        const out=await gitAsyncInput(dir,['checkout-index','-f','-z','--stdin'],withIndex,Buffer.concat(rewrite.flatMap(name=>[nameBytes(name),Buffer.from([0])])));
        if(out.status!==0) errors.push(`checkout_index_failed: ${String(out.stderr).split('\n')[0].slice(0,160)}`);
      }
    } finally { fs.rmSync(index,{force:true}); }
  }
  const after=await treeDigest(dir,scratch);
  let remaining=null;
  if(after.sha256) {
    const left=await treePathsChanged(dir,scratch,common,preTree,after.sha256);
    remaining=left===null?null:left.filter(file=>!writable(file));
  }
  if(remaining===null) errors.push(`restore_unverified: ${after.reason||'diff_tree_failed'}`);
  else if(remaining.length) errors.push(`restore_incomplete: ${remaining.slice(0,10).join(', ')}`);
  return {paths:[...new Set(outside.map(e=>e.path))].sort(),error:errors.length?errors.join('; ').slice(0,500):null,before,after};
}
// v1 owner verification runs with no masks, so a checkout that tracks sensitive paths (hard-sensitive files, or paths in the
// owner's sensitive-paths policy) cannot be verified, and no read grant changes that. Such a refusal has its own reason (v3 Amendment 3 item 4).
// Masked owner verification is an open row after v1.
// A refusal that already names what the owner must fix keeps a typed reason; only an unnamed host limit is
// host_execution_unavailable (v3 W5.4: a typed refusal or not run naming the missing prerequisite).
const OWNER_REFUSAL_REASONS=new Map([['host_check_not_allowlisted','check_not_allowlisted'],['host_check_definition_changed','verification_definition_changed'],
  ['first_party_build_authority_changed','verification_definition_changed'],['sensitive_policy_unavailable','sensitive_policy_unavailable'],
  ['credential_isolation_unavailable','credential_isolation_unavailable']]);
export function ownerVerificationScopeReason(refusal,assignment) {
  if(!refusal.startsWith('scope_paths')) return OWNER_REFUSAL_REASONS.get(refusal.split(':')[0])??'host_execution_unavailable';
  // A scope that is not narrowed was refused for its scope_excluded entries, which the bridge adds only for sensitive paths.
  return readScopeNarrowed(assignment)?'scope_paths_read_isolation_unavailable':OWNER_VERIFICATION_SENSITIVE_PATHS_PRESENT;
}
// sensitiveMasks throws when the policy is unavailable, so only the paths it found matter here.
export function ownerVerificationMaskReason(mask) {
  // A source exemption names a tracked sensitive path too; verification has no masks to apply it with.
  return mask.paths.length||mask.sourceExemptions.length?OWNER_VERIFICATION_SENSITIVE_PATHS_PRESENT:null;
}
// Tracked (and untracked, not ignored) sensitive files in the checkout, including files under a directory named like a key
// (withheldRepoPath, the rule admission withholds by). The check sandbox lays an empty read-only file over each one,
// including symlinks, so a check cannot read their target or print their contents.
function inspectMaskEntry(dir, name) {
  try { return fs.lstatSync(path.join(dir, name)); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw Object.assign(new Error('credential_isolation_unavailable: could not verify the sensitive-path inventory',
      { cause: error }), { code: 'credential_isolation_unavailable' });
  }
}

export function sensitiveMasks(dir,repo,copyDir) {
  const policy=sensitivePolicyPaths();
  if(policy.error) throw new Error('sensitive_policy_unavailable: restore a valid mode-0600 submission policy');
  const listed=git(['-C',dir,'ls-files','-z','--cached','--others','--exclude-standard'],{maxBuffer:64*1024*1024}).split('\0').filter(Boolean);
  const paths=[...new Set(listed)].filter(file=>!isGenerated(file)&&withheldRepoPath(file,policy.paths)).filter(file=>{const st=inspectMaskEntry(dir,file);return st?.isFile()||st?.isSymbolicLink();}).sort();
  const sourceExemptions=[];
  for(const approval of policy.sourceExemptions||[]) {
    if(approval.github_repo!==repo||!isSourceExemptionPath(approval.path)||!paths.includes(approval.path)) continue;
    try {
      const tracked=git(['-C',dir,'ls-files','-z','--error-unmatch','--',approval.path]).split('\0').filter(Boolean);
      if(tracked.length!==1||tracked[0]!==approval.path) continue;
      const full=path.join(dir,approval.path),before=fs.lstatSync(full);
      if(!before.isFile()||before.isSymbolicLink()) continue;
      const fd=fs.openSync(full,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW??0));
      let contents;
      try { const opened=fs.fstatSync(fd);if(!opened.isFile()||opened.ino!==before.ino||opened.dev!==before.dev||opened.size>16*1024*1024) continue;contents=fs.readFileSync(fd); }
      finally { fs.closeSync(fd); }
      const blobSha=createHash('sha1').update(`blob ${contents.length}\0`).update(contents).digest('hex');
      if(blobSha!==approval.blob_sha||secretContent.test(contents.toString('utf8'))) continue;
      const hostPath=path.join(copyDir,`${sourceExemptions.length}.source`);
      fs.writeFileSync(hostPath,contents,{flag:'wx',mode:0o444});
      sourceExemptions.push({path:approval.path,blob_sha:blobSha,hostPath});
    } catch {}
  }
  const exempt=new Set(sourceExemptions.map(entry=>entry.path));
  const maskedPaths=paths.filter(file=>!exempt.has(file));
  return {paths:maskedPaths,sourceExemptions,policyError:policy.error};
}
// A path as git writes it in a diff header, read back: C-quoted names are decoded.
function gitPathRead(text) {
  if(!text.startsWith('"')) return text;
  const named={a:7,b:8,t:9,n:10,v:11,f:12,r:13,'"':0x22,'\\':0x5c},bytes=[];
  for(let i=1;i<text.length-1;i++) {
    if(text[i]!=='\\') {bytes.push(...Buffer.from(text[i],'utf8'));continue;}
    const next=text[++i];
    if(/[0-7]/.test(next)) {bytes.push(parseInt(text.slice(i,i+3),8));i+=2;}
    else bytes.push(named[next]??next.charCodeAt(0));
  }
  return Buffer.from(bytes).toString('utf8');
}
// The bytes of a name as git writes it in quotes, as hex.
const quotedHex=text=>text.slice(1,-1).replace(/\\([0-7]{3})|\\(.)|([^\\]+)/g,(_,octal,sign,plain)=>
  octal?parseInt(octal,8).toString(16).padStart(2,'0'):Buffer.from(plain??({a:'\x07',b:'\b',t:'\t',n:'\n',v:'\v',f:'\f',r:'\r'}[sign]??sign)).toString('hex'));
// A patch without the binary parts of the files with these names (as hex). Such a part shows nothing of what the file holds.
function withoutBinaryParts(bytes,names) {
  const kept=bytes.toString('latin1').split(/^(?=diff --git )/m).filter(part=>{
    const header=/^diff --git ("(?:[^"\\]|\\.)*")/.exec(part);
    return !(header&&part.includes(BINARY_PART)&&names.has(quotedHex(header[1]).slice(4)));
  });
  return Buffer.from(kept.join(''),'latin1');
}
// A patch is kept and sent as text, which would change a file that is not UTF-8. Git writes a file as a binary patch when
// told that it is binary. The repository's own attributes outrank all others but the ones in its git folder, so the lines
// are written there, after a mark, and taken out again. The mirror is Dalan's, and nothing else writes that file.
const BINARY_MARK='# dalan: only while one diff is made';
function ownAttributes(file) {
  let text;
  try { text=fs.readFileSync(file,'utf8'); } catch(error) { if(error.code==='ENOENT') return {text:null,marked:false}; throw error; }
  const at=text.indexOf(BINARY_MARK);
  return at<0?{text,marked:false}:{text:text.slice(0,at)||null,marked:true};
}
function writeAttributes(file,text) { if(text===null) fs.rmSync(file,{force:true}); else fs.writeFileSync(file,text); }
// Lines that a stop in the middle of a diff left behind are taken out before the next one.
function clearBinaryMarks(dir) {
  const common=savedWorkspaceMirror(dir,path.basename(dir));
  if(!common) return;
  const file=path.join(common,'info','attributes'),{text,marked}=ownAttributes(file);
  if(marked) writeAttributes(file,text);
}
function asBinary(dir,files,run) {
  const file=path.join(path.resolve(dir,git(['-C',dir,'rev-parse','--git-common-dir']).trim()),'info','attributes');
  const {text}=ownAttributes(file);
  fs.mkdirSync(path.dirname(file),{recursive:true});
  fs.writeFileSync(file,`${text??''}${text&&!text.endsWith('\n')?'\n':''}${BINARY_MARK}\n${files.map(binaryAttribute).join('')}`);
  try { return run(); } finally { writeAttributes(file,text); }
}
// Every reader of a patch looks for secrets in its text, and a binary patch hides them. So a file is looked at before it
// is written that way. Latin-1 reads each byte as one sign, which is enough to find one. A part that the download guard
// refuses stays text, as a UTF-8 one does: nobody gets it. Any other match leaves the file out, because a part that is
// handed out as text would arrive with other bytes.
const refusedOnDownload=bytes=>Boolean(artifactSecretRule(Buffer.from(bytes.toString('latin1'))));
const BINARY_PART='\nGIT binary patch\n';
// The guard opens zip and gzip files, so it gets the bytes as they are. An archive that it cannot open is no secret found.
const binaryHoldsSecret=bytes=>typeof artifactSecretRule(bytes)==='string';
const holdsSecret=bytes=>refusedOnDownload(bytes)||hasSecretContent(bytes.toString('latin1'));
// The files as they are in the commit, read with one call for the list and one for the contents, which are asked for by
// their ids, so that no name can be misread. A name that the commit does not have is not in the answer.
function contentsAt(dir,base,files) {
  const wanted=new Set(files),ids=[],names=[];
  for(const line of splitNames(git(['-C',dir,'ls-tree','-r','-z',base],{encoding:'buffer'}))) {
    const tab=line.indexOf('\t'),name=line.slice(tab+1),[,type,id]=line.slice(0,tab).split(' ');
    if(type==='blob'&&wanted.has(name)) { names.push(name); ids.push(id); }
  }
  const r=spawnSync('git',['-C',dir,'cat-file','--batch'],{input:ids.map(id=>`${id}\n`).join(''),timeout:30000,maxBuffer:256*1024*1024,env:gitEnv()});
  if(r.error||r.status!==0) throw new Error('cannot read the files of the base commit');
  const found=new Map();
  let at=0;
  for(const name of names) {
    const end=r.stdout.indexOf(10,at),size=Number(r.stdout.subarray(at,end).toString('utf8').split(' ')[2]);
    found.set(name,r.stdout.subarray(end+1,end+1+size));
    at=end+1+size+1;
  }
  return found;
}
// The paths one diff section names: its ---/+++ lines, and its header when both sides spell the same path.
function sectionPaths(lines) {
  const found=new Set(),strip=(side,value)=>{const path=gitPathRead(value);if(path.startsWith(side))found.add(path.slice(side.length));};
  for(const line of lines) {
    if(line.startsWith('--- ')&&line!=='--- /dev/null') strip('a/',line.slice(4));
    if(line.startsWith('+++ ')&&line!=='+++ /dev/null') strip('b/',line.slice(4));
  }
  const rest=lines[0].slice('diff --git '.length);
  const quoted=/^("(?:[^"\\]|\\.)*") ("(?:[^"\\]|\\.)*")$/.exec(rest);
  if(quoted) {strip('a/',quoted[1]);strip('b/',quoted[2]);}
  else if(rest.length%2===1) {
    const half=(rest.length-1)/2,left=rest.slice(0,half),right=rest.slice(half+1);
    if(rest[half]===' '&&left.startsWith('a/')&&right.startsWith('b/')&&left.slice(2)===right.slice(2)) found.add(left.slice(2));
  }
  return found;
}
// Drop each file section that names an excluded path or a file below an excluded directory, naming it in
// omissions. Only the shown text changes; the patch and its digest stay whole for the owner. A changed file under
// an exclusion whose section cannot be found withholds the whole shown diff, so an exclusion never leaks by a spelling.
export function withoutExcludedSections(patch,excluded,omissions,changed=[]) {
  // The same canonical comparison as read_file's exclusion, so a case or NFC alias of an excluded name is caught too.
  const roots=new Set((excluded??[]).map(entry=>entry?.path).filter(file=>typeof file==='string').map(canonicalPath));
  if(!roots.size||!patch) return {text:patch,withheld:false};
  const isExcluded=file=>isExcludedPath(file,roots);
  let text='';const dropped=new Set();
  for(const section of patch.split(/^(?=diff --git )/m)) {
    if(!section.startsWith('diff --git ')) {text+=section;continue;}
    const lines=section.split('\n'),body=lines.findIndex((line,i)=>i>0&&/^(?:@@ |GIT binary patch$|Binary files )/.test(line));
    const paths=[...sectionPaths(lines.slice(0,body<0?lines.length:body))];
    const hit=paths.find(isExcluded);
    if(hit===undefined) {text+=section;continue;}
    for(const path of paths) dropped.add(canonicalPath(path));
    omissions.push({path:hit,size:null,reason:'excluded'});
  }
  return {text,withheld:changed.some(file=>isExcluded(file)&&!dropped.has(canonicalPath(file)))};
}
// Excluded implementation files never enter the runner's source tree. Skip-worktree
// keeps these deliberate omissions out of the worker's patch without reading blobs.
export function withholdExcludedPaths(dir,assignment) {
  if((assignment.execution_scope!=='implementation'&&!isFilteredHostRead(assignment))||!assignment.scope_excluded?.length) return;
  const excluded=assignment.scope_excluded.map(entry=>relative(entry.path));
  for(const file of excluded) {
    const parent=path.posix.dirname(file);
    if(parent!=='.') safePath(dir,parent);
    const target=path.join(dir,file), stat=fs.lstatSync(target,{throwIfNoEntry:false});
    if(stat?.isDirectory()) {
      // Only an empty directory can be omitted without deleting unlisted descendants.
      try { fs.rmdirSync(target); }
      catch(error) {
        if(error.code==='ENOTEMPTY'||error.code==='EEXIST') throw new Error('excluded directory is not empty',{cause:error});
        if(error.code!=='ENOENT') throw error;
      }
    } else if(stat?.isFile()||stat?.isSymbolicLink()) fs.rmSync(target,{force:true});
    else if(stat) throw new Error('excluded path has an unsupported file type');
    // Prune empty ancestors too: a sensitive directory name must not remain in
    // the execution checkout after its last withheld file is removed.
    for(let ancestor=parent;ancestor!=='.';ancestor=path.posix.dirname(ancestor)) {
      try { fs.rmdirSync(path.join(dir,ancestor)); }
      catch(error) { if(error.code==='ENOTEMPTY'||error.code==='EEXIST') break;if(error.code!=='ENOENT') throw error; }
    }
  }
  const tracked=new Set(git(['-C',dir,'ls-files','-z']).split('\0').filter(Boolean));
  const omitted=excluded.filter(file=>tracked.has(file));
  if(omitted.length) git(['-C',dir,'update-index','--skip-worktree','-z','--stdin'],{input:omitted.join('\0')+'\0'});
}
export function excludedPathsAbsent(dir,assignment) {
  if(!assignment.scope_excluded?.length) return false;
  if(!dir) return false;
  try {
    const policy=sensitivePolicyPaths();
    if(policy.error) return false;
    for(const entry of assignment.scope_excluded) {
      const file=relative(entry.path),parent=path.posix.dirname(file);
      if(parent!=='.') safePath(dir,parent);
      try { fs.lstatSync(path.join(dir,file));return false; } catch(error) { if(error.code!=='ENOENT') return false; }
    }
    // Check the current policy too, including ignored and generated files. A new
    // sensitive file or policy change invalidates the proof rather than unmasking it.
    const walk=base=>fs.readdirSync(path.join(dir,base),{withFileTypes:true}).every(entry=>{
      if(entry.name==='.git') return true;
      const file=base?`${base}/${entry.name}`:entry.name;
      const directory=entry.isDirectory();
      if(withheldRepoPath(file,policy.paths,{directory})) return false;
      return !directory||walk(file);
    });
    return walk('');
  } catch {
    // An unreadable path cannot prove that excluded sensitive data is absent.
    return false;
  }
}
// Claim and get use the pinned tree to check that the record covers every tracked
// path the current policy would withhold. Execution checks the prepared checkout
// separately for physical absence, including directories and untracked files.
export function excludedPathsAccountedAtBase(mirror,assignment) {
  if(!assignment.scope_excluded?.length) return false;
  const policy=sensitivePolicyPaths();
  if(policy.error) return false;
  const listed=spawnSync('git',['-C',mirror,'ls-tree','-r','-z','--name-only','--full-tree',assignmentInput(assignment).base_sha],{encoding:'utf8',timeout:10000,maxBuffer:64*1024*1024,env:gitEnv()});
  if(listed.error||listed.status!==0) return false;
  let excluded;
  // A malformed persisted entry is not proof; refuse instead of throwing from claim or get.
  try { excluded=new Set(assignment.scope_excluded.map(entry=>relative(entry.path))); } catch { return false; }
  return listed.stdout.split('\0').filter(file=>file&&!excluded.has(file)).every(file=>!withheldRepoPath(file,policy.paths));
}
// Internal producer only: the caller must supply a persisted, validated assignment
// and its trusted mirror. Do not accept a request-supplied path/ref or reuse checkout files.
export const SCOPED_SOURCE_MAX_BYTES=512*1024;
export function pinnedScopedSource(mirror,assignment,maxBytes=SCOPED_SOURCE_MAX_BYTES,pin=assignmentInput(assignment).base_sha) {
  if(assignment.paged_read_scope===true) throw new Error('paged read scope does not support artifacts');
  if(typeof pin!=='string'||!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(pin)||
    !Array.isArray(assignment.scope_paths)||!assignment.scope_paths.length)
    throw new Error('validated pinned source scope required');
  const scope=scopeOf({...assignment,output_paths:[]},()=>true);
  const policy=sensitivePolicyPaths();
  if(policy.error) throw new Error(refusalText('sensitive_policy_unavailable'));
  const env={...gitEnv(),GIT_NO_REPLACE_OBJECTS:'1',GIT_NO_LAZY_FETCH:'1',GIT_OPTIONAL_LOCKS:'0',GIT_LITERAL_PATHSPECS:'1'};
  const readGit=(args,maxBuffer,input)=>spawnSync('git',['-C',mirror,...args],{env,timeout:3000,maxBuffer,input});
  const anchor=readGit(['cat-file','-t',pin],1024);
  if(anchor.status!==0||anchor.stdout.toString().trim()!=='commit')
    throw new Error('pinned source commit unavailable');
  const paths=scope?.paths?.includes('.')?[]:scope?.paths??[];
  const tree=readGit(['ls-tree','-rlz','--full-tree',pin,'--',...paths],16*1024*1024);
  if(tree.error||tree.status!==0) throw new Error('pinned source tree unavailable');
  const decoder=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true});
  const entries=[],spellings=new Map(),refusedPaths=[];
  let total=0,offset=0;
  while(offset<tree.stdout.length) {
    const end=tree.stdout.indexOf(0,offset);
    if(end<0) throw new Error('invalid pinned source tree');
    const entry=tree.stdout.subarray(offset,end);
    offset=end+1;
    const tab=entry.indexOf(9);
    if(tab<0) throw new Error('invalid pinned source tree');
    const meta=/^100(?:644|755) blob ([a-f0-9]+) +(\d+)$/.exec(entry.subarray(0,tab).toString('ascii'));
    if(!meta||meta[1].length!==pin.length) continue;
    let file;
    try { file=relative(decoder.decode(entry.subarray(tab+1))); } catch { continue; }
    if(file.split('/').some(part=>/[:]|[. ]$/.test(part))||canonicalPath(file).split('/').some(part=>part==='.git'||part==='.gitmodules')||!inScope(file,scope)||
      secretContent.test(file)) continue;
    if(withheldRepoPath(file,policy.paths)) {
      if(scope?.paths?.includes(file)) refusedPaths.push({path:file,reason:'refused by scoped input file policy'});
      continue;
    }
    const parts=file.split('/');
    for(let i=1;i<=parts.length;i++) {
      const spelling=parts.slice(0,i).join('/'),key=canonicalPath(spelling);
      if(spellings.has(key)&&spellings.get(key)!==spelling) throw new Error('pinned source paths collide');
      spellings.set(key,spelling);
    }
    const length=Number(meta[2]);
    total+=length;
    if(entries.length>=256||total>maxBytes) throw Object.assign(new Error('pinned source snapshot exceeds limits'),{
      pinned_input_limit:entries.length>=256?{unit:'files',maximum:256,observed:entries.length+1}:{unit:'bytes',maximum:maxBytes,observed:total},
    });
    entries.push({file,oid:meta[1],length});
  }
  const files=[],blobs=new Map();
  const manifest={schema_version:1,pin,scope_complete:false,files};
  if(!entries.length) return {manifest,blobs,refusedPaths};
  const batch=readGit(['cat-file','--batch'],total+entries.length*96,entries.map(entry=>entry.oid).join('\n')+'\n');
  if(batch.error||batch.status!==0) throw new Error('pinned source blob unavailable');
  let cursor=0;
  for(const {file,oid,length} of entries) {
    const header=Buffer.from(`${oid} blob ${length}\n`);
    if(!batch.stdout.subarray(cursor,cursor+header.length).equals(header)) throw new Error('invalid pinned source batch');
    cursor+=header.length;
    const bytes=batch.stdout.subarray(cursor,cursor+length);
    cursor+=length;
    if(batch.stdout[cursor++]!==10) throw new Error('invalid pinned source batch');
    if(bytes.includes(0)) continue;
    let content;
    try { content=decoder.decode(bytes); } catch { continue; }
    if(secretContent.test(content)||redactSecrets(content).redacted) continue;
    files.push({path:file,length,sha256:sha(bytes)});
    blobs.set(file,bytes);
  }
  if(cursor!==batch.stdout.length) throw new Error('invalid pinned source batch');
  // Claim completeness only for an exact file list. Directory scopes always
  // describe the approved subset without disclosing whether paths were withheld.
  manifest.scope_complete=Boolean(scope?.paths?.length&&!scope.excluded.size&&scope.paths.every(file=>blobs.has(file)));
  return {manifest,blobs,refusedPaths};
}

// A list shown in the receipt: the first `shown` names, the true total, and a flag when the preview is shorter than the total.
const preview=(list,shown)=>list===null?null:({preview:list.slice(0,shown),total:list.length,truncated:list.length>shown});
// The lists go to one bounded artifact; null when every list is empty. The cap counts the serialized JSON, envelope and separators
// included. When a list does not fit, the artifact says "partial" and how much was kept; it never calls a cut list complete.
export function boundedDetail(lists,cap=DETAIL_ARTIFACT_CAP) {
  const names=Object.keys(lists).filter(name=>lists[name]?.length);
  if(!names.length) return null;
  const kept=Object.fromEntries(names.map(name=>[name,lists[name].slice()]));
  const build=()=>{const truncated={};for(const name of names) if(kept[name].length<lists[name].length) truncated[name]={kept:kept[name].length,total:lists[name].length};
    return Buffer.from(JSON.stringify({schema:2,complete:Object.keys(truncated).length===0,note:Object.keys(truncated).length?'PARTIAL: the artifact size cap was reached; see truncated for what was kept':'complete lists',lists:kept,truncated}));};
  let bytes=build();
  while(bytes.length>cap) { const longest=names.reduce((x,y)=>kept[y].length>kept[x].length?y:x);if(!kept[longest].length) break;kept[longest].length=Math.floor(kept[longest].length*0.9)||0;bytes=build(); }
  return bytes;
}

// Versions of what runs the check: the node binary bound into the sandbox, bwrap and pasta. Read once.
let runtimeCache=null;
function runtimeVersions() {
  if(runtimeCache) return runtimeCache;
  const first=(cmd,args)=>{try{const r=spawnSync(cmd,args,{encoding:'utf8',timeout:5000,env:{PATH:'/usr/bin:/bin'}});return (r.stdout||r.stderr||'').split('\n')[0].trim()||null;}catch{return null;}};
  const pasta=['/usr/bin/pasta','/usr/local/bin/pasta'].find(f=>fs.existsSync(f));
  return runtimeCache={node:process.version,bwrap:fs.existsSync('/usr/bin/bwrap')?first('/usr/bin/bwrap',['--version']):null,pasta:pasta?{path:pasta,version:first(pasta,['--version'])}:null};
}

const UNSUPPORTED_MEMO_MAX=256;
export function summarizeCheckAvailability(ownerIds,named,noHost,namedMissing,refusalFor) {
  const refusals=named.map(([id])=>noHost||refusalFor(id));
  const namedDetails=Object.fromEntries(named.map(([id,spec],index)=>[
    id,checkSummary(spec)+(refusals[index]?` (not runnable: ${refusals[index]})`:''),
  ]));
  const runnable=ownerIds.length>0||refusals.some(refusal=>!refusal);
  const reason=runnable?null:noHost||namedMissing||refusals[0]||
    'host_check_not_allowlisted: no permitted owner-configured check is runnable';
  return {namedDetails,runnable,reason};
}

// Preflight the exact authorized objects, never a mutable ref or the other pin.
export function assertWorkspacePins(mirror,input,readGit=git) {
  for(const [role,pin] of [['base',input.base_sha],['head',input.head_sha]]) {
    if(role==='head'&&(!pin||pin===input.base_sha)) continue;
    let actual;
    try { actual=readGit(['-C',mirror,'rev-parse','--verify',`${pin}^{commit}`]).trim(); }
    catch { /* The operator can check the mirror without exporting Git stderr or credentials. */ }
    if(actual!==pin) throw coded('workspace_pin_unavailable',`${role} SHA missing from local mirror; prepare the exact assignment pin on its authorized bridge repository mirror`);
  }
}
// What stopped a host check from being a test result, or null when its check phase ran and its exit is the result.
// A check phase that exits with the owner's declared no_tests_exit_code selected no tests: not run, never a failed test.
export function hostCheckBlocker(hosted,check,spec) {
  if(hosted.error) return redactSecrets(hosted.error).text;
  if(!hosted.stop.verified) return 'host_stop_unverified';
  if(check&&Number.isInteger(spec?.no_tests_exit_code)&&check.exit?.code===spec.no_tests_exit_code&&!check.timedOut&&!check.cancelled&&!hosted.timedOut&&!hosted.cancelled) return 'no_tests_selected';
  return null;
}
// R-098 (v3:163 P7): a completed report must not name an uploaded diff the bridge could not apply. Returns the refusal text for a finish
// whose adoption of the uploaded patch failed (adopted false for a reason other than 'no upload is a diff', or the adoption itself threw),
// else null. A blocked report is always stored. No report is stored for a refused finish; a progress note may already say why.
export function uploadedPatchRefusal(outcome,adoption,adoptionError=null) {
  if(outcome!=='completed') return null;
  const detail=adoptionError?`the uploaded change (${String(adoptionError?.message??adoptionError).slice(0,200)})`:adoption?.adopted===false&&adoption.reason!=='no_unified_diff'?adoption.detail:null;
  if(detail===null) return null;
  return `uploaded_patch_not_adopted: the bridge did not apply ${detail}. No report was stored. Apply the change with apply_patch (each call up to 256 KiB) or upload one patch, or all commits of git format-patch, made against the job's base commit (up to 8 MiB), then finish again; or finish blocked with reason patch_does_not_apply.`;
}
// After a verified stop, why a hosted owner check produced no exit (r091 W5): a timeout or cancel is
// its own typed reason, never host unavailability; an observed exit is the result (null here).
export function verificationHostedReason(hosted,phase,spec=null) {
  if(hosted.timedOut) return 'verification_timed_out';
  if(hosted.cancelled) return 'verification_cancelled';
  if(!phase||hosted.error||!Number.isInteger(phase.exit?.code)) return 'host_execution_unavailable';
  if(Number.isInteger(spec?.no_tests_exit_code)&&phase.exit.code===spec.no_tests_exit_code) return 'no_tests_selected';
  return null;
}
// The repository paths a change adds, edits or deletes, as a JSON list the check reads at DALAN_CHANGED_FILES. The sandbox has no git,
// so this is the only sure way for a check to run just the tests a change touches. Null (unknown) mounts nothing.
export function writeChangedFiles(directory,paths) {
  if(!Array.isArray(paths)) return null;
  const file=path.join(directory,'changed-files.json');
  fs.writeFileSync(file,JSON.stringify([...paths].sort()),{mode:0o400,flag:'wx'});
  return file;
}
// Recheck only the exact running authority; a phase check may never revive or
// credit an expired claim. Undefined connection is reserved for internal paths.
export function assertHostCheckAuthority(store,{requestId,claimId,subject,worker,epoch,connectionId,authorizeOperation}) {
  const row=store.assignmentMetadata(requestId);
  const current=store.assertClaim(requestId,claimId,subject,worker,{revive:false});
  if(row.status!=='claimed'||row.cancelled_at||epoch!==undefined&&current.epoch!==epoch)
    throw closedWorkspace(row,requestId,claimId,epoch,current.epoch);
  if(connectionId!==undefined) store.assertMutationConnection(requestId,current,connectionId,{observeRevocation:false});
  authorizeOperation?.();
  return row;
}

const noHostChecks=execution=>({execution,cause:'job_execution_mode',
  worker_action:'This limits only the checks on the owner\'s computer. If the job asks for a change, you may still edit: return the workspace_result patch and say which tests ran, or that none did.',
  owner_action:'Verify the sealed patch in an authorized checkout, or submit a new job with host execution.'});
/** What an owner read says about the checks of a job that has ended. It reads no repository. */
export const endedCheckAvailability=execution=>execution==='host'?{execution,cause:'job_ended'}:noHostChecks(execution);
const maskedFiles=new Map(),MASKED_FILES_KEPT=16;
/** A worker reads one file in many windows, and masking a large file holds up everyone, so the masked text of the last
 * files is kept. The key is the exact content and the secret rules, so a new known secret masks the file again. */
export function maskedFile(bytes) {
  const key=`${artifactSecretRuleEpoch()}:${createHash('sha256').update(bytes).digest('hex')}`;
  const masked=maskedFiles.get(key)??redactSecrets(bytes.toString('utf8'));
  maskedFiles.delete(key);maskedFiles.set(key,masked);
  if(maskedFiles.size>MASKED_FILES_KEPT) maskedFiles.delete(maskedFiles.keys().next().value);
  return masked;
}
export class Workspace {
  lastAppliedPatch=new Map();
  constructor(store,recover=true,{freeBytes,checkResponseOptions,stopReverify,requirePreparedMirror=false}={}) { this.requirePreparedMirror=requirePreparedMirror;this.checkResponseOptions=checkResponseOptions;this.stopReverify=stopReverify; if(freeBytes) this.freeBytes=freeBytes; this.store=store;this.activeChecks=new Set();this.autoChecked=new Map();this.checkEffects=new Map();this.pendingChecks=new Map();this.activeCheckSelections=new Map();this.cleanupInFlight=new Set();this.restarting=false;this.resuming=new Set();this.resumeDue=true;this.resumeSince=new Map();fs.mkdirSync(worktrees,{recursive:true,mode:0o700});fs.mkdirSync(artifacts,{recursive:true,mode:0o700});fs.mkdirSync(caches,{recursive:true,mode:0o700});if(recover) this.sweepDigestScratch();if(recover) store.transaction(()=>{ for(const job of store.db.prepare("SELECT id,request_id,claim_id,check_id,status FROM check_jobs WHERE status IN ('running','queued') AND NOT (status='queued' AND stop_evidence IS NOT NULL AND json_extract(stop_evidence,'$.resume') IS NOT NULL)").all()) { store.db.prepare("UPDATE check_jobs SET status='interrupted',stop_verified=?,finished_at=? WHERE id=?").run(job.status==='queued'?1:null,new Date().toISOString(),job.id); store.lifecycle(job.request_id,'check_failed','system',checkOutcome({...job,status:'interrupted'})[1],{claim_id:job.claim_id}); } });store.onAttemptEnded=id=>this.setAsideEndedCheckouts(id);if(recover) { this.setAsideEndedCheckouts();this.reconcileHostStops();this.recoverUnmaterializedVerification();void this.sweepMaterializedOrphans().catch(error=>console.error(JSON.stringify({kind:'candidate_cleanup_error',reason:error.message}))); } }
  // A restart cannot carry a running check over: its process belongs to this one. Near the end of the drain every check still at work
  // is stopped through the same host stop, with the same proof, as one whose claim ended. It is recorded as interrupted, never as
  // failed, and Dalan starts it again by itself (resumeInterruptedChecks), after the restart or at once when that is called off.
  stopChecksForRestart() { this.restarting=true;this.packing?.stop(); }
  restartCalledOff() { this.restarting=false;this.resumeDue=true; }
  // Checks of finished reports: they belong to no claim, so the store cannot count them.
  verificationsAtWork() { return new Set([...(this.materializationInFlight??[]),...(this.verificationInFlight??[])]).size; }
  queueForRestart(id,resume) {
    this.store.db.prepare("UPDATE check_jobs SET stop_evidence=? WHERE id=? AND status='queued'").run(JSON.stringify({resume}),id);
    this.resumeDue=true;
  }
  // Start again what a restart stopped or kept waiting. Called every second while Dalan is open; without such work it reads nothing.
  // `settled` gets the request id of each finished report whose check has now ended.
  resumeInterruptedChecks(settled=()=>{}) {
    if(this.restarting) return;
    // An interrupted setup has no queued successor. Watch for its late receipt even after the last resume.
    // Retry the more expensive unit check at most once a minute per unresolved setup.
    for(const [id,watch] of this.pendingSetupStops??[]) {
      if(Date.now()<watch.recheckAt&&!readVerifiedHostStop({receiptDir:path.join(root,'host-receipts'),checkRunId:'setup_'+id}))continue;
      // A failed write leaves this watch for the next tick. Missing proof schedules a fresh watch below.
      this.reconcileHostStops(watch.requestId);
      if(this.pendingSetupStops.get(id)===watch)this.pendingSetupStops.delete(id);
      break;
    }
    if(!this.resumeDue) return;
    const rows=this.store.db.prepare(`SELECT id,request_id,claim_id,check_id,stop_evidence FROM check_jobs
      WHERE status='queued' AND stop_evidence IS NOT NULL AND json_extract(stop_evidence,'$.resume') IS NOT NULL ORDER BY started_at,rowid`).all();
    const close=(row,error)=>{
      this.resumeSince.delete(row.id);
      this.store.transaction(()=>{
        if(this.store.db.prepare("UPDATE check_jobs SET status='interrupted',error=?,finished_at=? WHERE id=? AND status='queued'").run(error,new Date().toISOString(),row.id).changes)
          this.store.lifecycle(row.request_id,'check_failed','system',checkOutcome({...row,status:'interrupted'})[1],{claim_id:row.claim_id});
      });
    };
    for(const row of rows) {
      if(this.resuming.has(row.id)||this.activeChecks.has(row.request_id)) continue;
      const {subject,worker,connection_id:connectionId,test_files:testFiles}=JSON.parse(row.stop_evidence).resume;
      try { assertHostCheckAuthority(this.store,{requestId:row.request_id,claimId:row.claim_id,subject,worker,connectionId}); }
      catch { close(row,`${RESTART_INTERRUPTED}: the job ended or changed hands before this check could start again`);continue; }
      // Never beside a run that may still be alive.
      this.reconcileHostStops(row.request_id);
      if(this.store.db.prepare("SELECT 1 FROM check_jobs WHERE request_id=? AND (status='running' OR stop_verified IS NOT 1) LIMIT 1").get(row.request_id)) {
        const since=this.resumeSince.get(row.id)??Date.now();
        this.resumeSince.set(row.id,since);
        if(Date.now()-since>RESUME_GIVE_UP_MS) close(row,`${RESTART_INTERRUPTED}: Dalan could not prove that the earlier run stopped, so it did not start another`);
        continue;
      }
      this.resumeSince.delete(row.id);this.resuming.add(row.id);
      // Refused before it started: it was not run, which is neither a pass nor a failure.
      const notStarted=error=>{ if(!this.restarting) this.store.db.prepare("UPDATE check_jobs SET status='skipped',error=?,finished_at=? WHERE id=? AND status='queued'").run(error,new Date().toISOString(),row.id); };
      void this.check(row.request_id,row.claim_id,subject,row.check_id,worker,testFiles,connectionId,undefined,false,null,row.id)
        .then(result=>notStarted(result?.error??result?.reason??'queued_check_not_started'),error=>notStarted(error.message))
        .catch(()=>{}).finally(()=>this.resuming.delete(row.id));
    }
    const reports=this.store.db.prepare(`SELECT request_id,report_id FROM delegated_result_obligations
      WHERE kind='verification' AND state='open' AND json_extract(receipt,'$.reason')=?`).all(RESTART_INTERRUPTED);
    for(const {request_id:requestId,report_id:reportId} of reports) {
      if(this.verificationInFlight?.has(requestId)||this.materializationInFlight?.has(requestId)) continue;
      const candidate=readPrivateMaterializedCandidate(this.store.db,requestId);
      const settle=reason=>this.finishVerificationNotRun(requestId,reportId,reason);
      if(candidate?.report_id!==reportId) { settle('verification_materialization_interrupted');settled(requestId);continue; }
      // The mark goes before the start: a crash from here on is an unknown stop, as for every first run. The receipts of the checks
      // that had ended stay, and the run takes them over.
      this.store.db.prepare("UPDATE delegated_result_obligations SET receipt=json_remove(receipt,'$.reason') WHERE report_id=? AND kind='verification' AND state='open'").run(reportId);
      const verifying=this.verificationInFlight??=new Set();
      verifying.add(requestId);
      void Promise.resolve().then(()=>this.verifyCommittedMaterialization(requestId,reportId,candidate))
        .then(result=>{ if(result?.interrupted) this.resumeDue=true; else settle('verification_not_settled'); },()=>settle('verification_interrupted'))
        .catch(()=>{}).finally(()=>{ verifying.delete(requestId);settled(requestId); });
    }
    this.resumeDue=rows.length>0;
  }
  // Only called after expiry/revocation: the host supervisor observes loss of
  // authority and stops the whole unit. Await its receipt and discarded output.
  async quiesce(requestId) {
    await this.checkEffects.get(requestId);
    this.reconcileHostStops(requestId);
  }
  // Restart loses the pipe and in-memory promises. Only the trusted service's
  // immutable start + matching empty-cgroup stop can release that durable guard.
  reconcileHostStops(requestId) {
    const jobs=this.store.db.prepare("SELECT id,request_id,stop_evidence FROM check_jobs WHERE (? IS NULL OR request_id=?) AND status!='running' AND stop_verified IS NOT 1").all(requestId??null,requestId??null);
    const results=[];
    for(const job of jobs) {
      const options={receiptDir:path.join(root,'host-receipts'),checkRunId:job.id};
      // Setup runs in its own unit before the check. Sealing an absent check start says nothing about that unit.
      const evidence=JSON.parse(job.stop_evidence??'null');
      if(evidence?.setup?.verified===false) {
        const setup={...options,checkRunId:'setup_'+job.id};
        const stopped=readVerifiedHostStop(setup)??reverifyHostStop(setup,this.stopReverify)??
          (evidence.setup.receipt_protocol===1?sealHostNotStarted(setup):null);
        if(!stopped) {
          (this.pendingSetupStops??=new Map()).set(job.id,{requestId:job.request_id,recheckAt:Date.now()+60_000});
          results.push({check_run_id:job.id,verified:false});continue;
        }
        this.store.recordSandboxStop(job.id,'setup',{verified:true,reason:stopped.notStarted?'setup_not_started':'setup_stopped',invocation_id:stopped.invocationId});
      }
      // An unverified or missing stop is re-checked against fresh evidence: a changed boot id, or an inactive unit with an empty cgroup.
      let stop=readVerifiedHostStop(options)??reverifyHostStop(options,this.stopReverify);
      // Legacy invocations do not participate in admission sealing; absent
      // evidence for them remains unknown. New ones cannot start after sealing.
      if(!stop&&evidence?.host?.receipt_protocol===1) stop=sealHostNotStarted(options);
      if(!stop) {results.push({check_run_id:job.id,verified:false});continue;}
      results.push({check_run_id:job.id,verified:true,basis:stop.basis??null});
      this.store.transaction(()=>{
        const row=this.store.db.prepare('SELECT status,stop_verified,stop_evidence FROM check_jobs WHERE id=?').get(job.id);
        if(!row||row.status==='running'||row.stop_verified===1) return;
        // Replace partial stop observations, not proven Store-clock work timing
        // for a run that actually stopped. A never-started seal carries none.
        let timing={};
        if(!stop.notStarted) {
          let previous;
          try { previous=JSON.parse(row.stop_evidence??'null'); } catch { /* no provable timing */ }
          if(Number.isSafeInteger(previous?.progress_finished_ms)&&Number.isFinite(Date.parse(previous.admitted_at)))
            timing={admitted_at:previous.admitted_at,progress_finished_ms:previous.progress_finished_ms};
        }
        // Earlier partial-phase evidence cannot stand for this invocation's stop.
        this.store.db.prepare('UPDATE check_jobs SET stop_verified=1,stop_evidence=? WHERE id=?').run(JSON.stringify({...timing,host:{verified:true,reason:stop.notStarted?'durable_host_admission_sealed':stop.reverified?'durable_systemd_control_group_reverified':'durable_systemd_control_group_stopped',invocation_id:stop.invocationId,remaining_pids:[]}}),job.id);
      });
    }
    return results;
  }
  // Scratch directories of receipt digests left by a crash. Only old ones go, so a live check of another process is never touched.
  sweepDigestScratch(maxAgeMs=3600000) {
    const dir=path.join(root,'run');let names;try{names=fs.readdirSync(dir);}catch{return 0;}
    let removed=0;
    for(const name of names) { if(!name.startsWith('digest-')) continue;const full=path.join(dir,name);try{if(Date.now()-fs.statSync(full).mtimeMs>=maxAgeMs){fs.rmSync(full,{recursive:true,force:true});removed++;}}catch{} }
    return removed;
  }
  // The owner deleted the job: its materialized candidate, a copy of the job's source tree, goes with the other bytes. A candidate whose
  // check or build is still running is left for record-scoped retry, not generic orphan removal.
  removeDeletedCandidate(requestId,candidate,candidatesRoot=materializedCandidates) {
    if(this.materializationInFlight?.has(requestId)||this.verificationInFlight?.has(requestId)) return false;
    try { return removeDelegatedCandidate(candidatesRoot,candidate); } catch { return false; }
  }
  // Complete the durable candidate-cleanup records a job delete wrote in its own transaction (src/job-delete.mjs). Each
  // directory is removed only after its recorded identity is verified under the private root; a record whose build or check
  // still runs stays pending. Called right after a delete, at startup and before every orphan sweep, so a crash between a
  // delete's commit and its directory removal is completed at the next start.
  completeDeletedCandidates({requestId=null,candidatesRoot=materializedCandidates}={}) {
    try {
      return completeCandidateRecords(this.store.db,{root:candidatesRoot,requestId,recheck:recheckDelegatedCandidate,remove:removeDelegatedCandidate,
        skip:id=>this.materializationInFlight?.has(id)===true||this.verificationInFlight?.has(id)===true,stamp:()=>this.store.stamp()});
    } catch(error) {
      console.error(JSON.stringify({kind:'candidate_cleanup_error',reason:error.message}));
      return null;
    }
  }
  sweepMaterializedOrphans() {
    // Record cleanup owns named deletes. The generic sweep leaves every recorded name alone.
    this.completeDeletedCandidates();
    const building=this.materializingCandidateNames??=new Set();
    return this.candidateSweep??=sweepDelegatedCandidateOrphans(materializedCandidates,this.store.db,building)
      .finally(()=>{this.candidateSweep=null;});
  }
  // A warm, initialized checkout lets a valid operation start before housekeeping.
  // Without that state, let apply/check do their normal validation and start: a
  // timely arrival alone is not proof and never renews an expired claim.
  assertCleanupAuthority(requestId,claimId,subject,worker,connectionId,operation) {
    const grant=this.store.assertClaim(requestId,claimId,subject,worker,{revive:false});
    this.store.assertMutationConnection(requestId,grant,connectionId);
    const current=this.store.get(requestId);
    if(current.status!=='claimed'||current.cancelled_at) throw closedWorkspace(current,requestId,claimId);
    if(operation==='apply_patch'&&(current.review||current.assignment.execution_scope!=='implementation'&&!outputsOf(current.assignment).size))
      throw coded('read_only_assignment','This assignment does not allow applying patches.');
    if(operation==='run_check'&&current.assignment.execution_scope!=='implementation'&&!isFilteredHostRead(current.assignment))
      throw coded('read_only_assignment','This assignment does not allow running host checks.');
  }
  async prepareMutation(requestId,claimId,subject,worker,connectionId,operation,fence) {
    fence?.();
    const claim=this.store.liveHeldClaim(requestId,claimId,subject,worker);
    if(claim&&this.store.handoffAwaitingStart(claim)) {
      this.store.assertClaim(requestId,claimId,subject,worker);
      this.store.assertMutationConnection(requestId,claim,connectionId);
      const current=this.store.assignmentMetadata(requestId);
      if(current.status==='claimed'&&!current.cancelled_at&&!this.activeChecks.has(requestId)&&
         this.handoffMutationAdmitted(requestId,claimId,current,operation)) {
        this.store.startHeldHandoff(requestId,claimId,subject,worker,connectionId);
      }
    }
    await this.makeRoom(requestId,fence);
  }
  initializedHandoffWorkspace(requestId,claimId,a) {
    const row=this.store.db.prepare('SELECT claim_id,base_sha,path,initial_patch_applied FROM workspaces WHERE request_id=?').get(requestId);
    const dir=path.join(worktrees,requestId),input=assignmentInput(a.assignment);
    if(row?.claim_id!==claimId||row.base_sha!==input.base_sha||row.path!==dir||row.initial_patch_applied!==1||fs.realpathSync(dir)!==dir) return null;
    const mirror=savedWorkspaceMirror(dir,requestId);
    if(!mirror) return null;
    assertWorkspacePins(mirror,input);
    const checkoutSha=checkoutShaOf(a,input);
    if(git(['-C',dir,'rev-parse','HEAD']).trim()!==checkoutSha) return null;
    return {a,dir,input};
  }
  handoffMutationAdmitted(requestId,claimId,current,{patch,checkId,testFiles}) {
    try {
      const {assignment}=current;
      if(patch!==undefined&&(current.review||typeof patch!=='string'||Buffer.byteLength(patch)>262144)) return false;
      const prepared=this.initializedHandoffWorkspace(requestId,claimId,current);
      if(!prepared) return false;
      const {dir,input}=prepared;
      if(patch!==undefined) {
        patch=withGitHeaders(patch);
        assertAssignedPatchPaths(requestId,dir,assignment,patch);
        checkPatchToTree(dir,patch,scopeOf(assignment,trackedAtHead(dir)),assignment.execution_scope==='implementation');
        return true;
      }
      if(typeof checkId!=='string'||current.execution!=='host'||
         (assignment.execution_scope!=='implementation'&&!isFilteredHostRead(assignment))) return false;
      if(hostCheckRefusal(assignment,input.github_repo,checkId,null,excludedPathsAbsent(dir,assignment))||!hostReadiness().ready) return false;
      return this.resolveWorkspaceCheck(prepared,checkId,testFiles).admitted===true;
    } catch {
      // Keep the normal action's refusal and its diagnostic evidence; this attempt did not start the handoff.
      return false;
    }
  }
  context(requestId,claimId,subject,write=false,worker='dot',allowOutputs=false) {
    if(!this.store.mayAct(worker,requestId)) throw new Error('assignment not found');
    const a=this.store.assignmentMetadata(requestId),claim=this.store.assertClaim(requestId,claimId,subject,worker);
    if(a.status!=='claimed'||a.cancelled_at) throw closedWorkspace(a,requestId,claimId);
    if(write&&a.assignment.execution_scope!=='implementation'&&!(allowOutputs&&outputsOf(a.assignment).size)) throw coded('read_only_assignment',`${requestId} is read-only (execution_scope ${a.assignment.execution_scope}); apply_patch is not allowed for it. This affects only this action on ${requestId}; reads and checks still work.`);
    const input=assignmentInput(a.assignment);
    const saved=this.store.db.prepare('SELECT claim_id,path FROM workspaces WHERE request_id=?').get(requestId);
    let mirror=saved?.claim_id===claimId?savedWorkspaceMirror(saved.path,requestId):null;
    if(!mirror||!fs.existsSync(mirror)) mirror=this.mirrorFor(input,worker);
    touch(path.join(mirror,'dot-last-used'));
    assertWorkspacePins(mirror,input);
    return {a,claim,input,mirror};
  }
  ensure(requestId,claimId,subject,allowActive=false,worker='dot') {
    if(this.activeChecks.has(requestId)&&!allowActive) throw new Error('check still running');
    const ctx=this.context(requestId,claimId,subject,false,worker),dir=path.join(worktrees,requestId),checkoutSha=checkoutShaOf(ctx.a,ctx.input);
    let row=this.store.db.prepare('SELECT * FROM workspaces WHERE request_id=?').get(requestId);
    // A job handed to another worker starts from the pinned commit, and so does a claim that starts the work over. Any other
    // claim moves the row along with it (rebindClaim), so another claim on the row, or a tree with no row, is what was left.
    if((attemptFloor(this.store.db,requestId)||row&&startsOver(ctx.claim))&&(row?row.claim_id!==claimId:fs.existsSync(dir))) {
      if(this.activeChecks.has(requestId)) throw new Error('check still running');
      this.dropEndedCheckout(requestId,row,dir,ctx.mirror);
      row=undefined;
    }
    if(!row) {
      if(fs.existsSync(dir)) {
        const pointer=fs.readFileSync(path.join(dir,'.git'),'utf8');
        const common=path.join(ctx.mirror,'worktrees')+path.sep;
        const listed=git(['-C',ctx.mirror,'worktree','list','--porcelain']).split('\n').includes(`worktree ${dir}`);
        if(fs.realpathSync(dir)!==dir||!pointer.startsWith('gitdir: '+common)||!listed||git(['-C',dir,'rev-parse','HEAD']).trim()!==checkoutSha) throw new Error('unrecorded workspace mismatch');
      } else {
        git(['-C',ctx.mirror,'worktree','add','--detach',dir,checkoutSha]);
        fs.chmodSync(dir,0o700);
      }
      this.store.db.prepare('INSERT INTO workspaces(request_id,claim_id,base_sha,path,created_at) VALUES(?,?,?,?,?)')
        .run(requestId,claimId,ctx.input.base_sha,dir,new Date().toISOString());
      row=this.store.db.prepare('SELECT * FROM workspaces WHERE request_id=?').get(requestId);
      // Amendment 14: with the reclaim opt-in on, name this directory's generation so only this exact directory can ever be reclaimed.
      if(this.store.workspaceReclaimGate?.enabled===true) {
        const epoch=this.store.db.prepare('SELECT epoch FROM claims WHERE request_id=? AND claim_id=?').get(requestId,claimId)?.epoch;
        if(Number.isInteger(epoch)) this.store.transaction(()=>registerWorkspaceDirectory(this.store.db,{
          worker,root:worktrees,name:requestId,requestId,claimId,epoch,now:this.store.nowMs(),mirrorRoot:mirrors,mirror:ctx.mirror,
        }));
      }
    }
    if(row.claim_id!==claimId||row.base_sha!==ctx.input.base_sha||row.path!==dir||git(['-C',dir,'rev-parse','HEAD']).trim()!==checkoutSha) throw new Error('workspace binding mismatch');
    withholdExcludedPaths(dir,ctx.a.assignment);
    if(!row.initial_patch_applied) {
      if(ctx.input.input_patch) {
        const reverse=spawnSync('git',['-C',dir,'apply','--reverse','--check','-'],{input:ctx.input.input_patch,encoding:'utf8',timeout:10000,env:gitEnv()});
        if(reverse.status!==0) applyPatchToTree(dir,ctx.input.input_patch,scopeOf(ctx.a.assignment,trackedAtHead(dir)));
      }
      this.store.db.prepare('UPDATE workspaces SET initial_patch_applied=1 WHERE request_id=?').run(requestId);
    }
    return {...ctx,dir};
  }
  // Removed whole, never cleaned in place, so nothing the ended attempt changed or created survives: the tree, its dependency
  // cache, the record of ignored files it wrote, then the row. A crash at any point leaves what the next call finishes.
  discardCheckout(requestId,row,dir,mirror) {
    if(row&&row.path!==dir) throw new Error('workspace binding mismatch');
    if(pathExistsOrThrow(dir)) {
      const saved=savedWorkspaceMirror(dir,requestId);
      if(saved) spawnSync('git',['-C',saved,'worktree','remove','--force',dir],{timeout:60000,env:gitEnv()});
      if(pathExistsOrThrow(dir)) { spawnSync('chmod',['-R','u+w',dir]); fs.rmSync(dir,{recursive:true,force:true}); }
    }
    if(mirror) git(['-C',mirror,'worktree','prune']);
    const cache=path.join(caches,requestId);
    if(fs.existsSync(cache)) void evictDir(cache).catch(error=>console.error(`cache cleanup failed for ${cache}: ${error.message}`));
    this.forgetCheckout(requestId);
  }
  // Removes the checkout that an ended attempt left, or an earlier claim of a job that now starts over, so no later claim and
  // no older release of Dalan can hand it on. What that worker changed is kept for the owner first, outside the job's result.
  dropEndedCheckout(requestId,row,dir,mirror) {
    if(row&&row.path!==dir) throw new Error('workspace binding mismatch');
    if(row&&pathExistsOrThrow(dir)) this.setAsideChanges(requestId,row,dir);
    this.discardCheckout(requestId,row,dir,mirror);
  }
  // A worker's own finish hands its changes in, and a person who cancels gives them up. When Dalan ends a job, nobody did either.
  endedByDalan(requestId) {
    return this.store.db.prepare("SELECT actor FROM lifecycle_events WHERE request_id=? AND type IN ('completed','cancelled') ORDER BY id DESC LIMIT 1").get(requestId)?.actor==='system';
  }
  // Certain only while the event is there: it is kept for 90 days.
  endedByOthers(requestId) {
    const actor=this.store.db.prepare("SELECT actor FROM lifecycle_events WHERE request_id=? AND type IN ('completed','cancelled') ORDER BY id DESC LIMIT 1").get(requestId)?.actor;
    return !!actor&&actor!=='system';
  }
  // What the worker was given: the checked-out commit, and on top of it the change that its sender sent along. Only what differs
  // from that is the worker's own.
  startTree(request,row,dir) {
    const input=assignmentInput(request.assignment),sha=checkoutShaOf(request,input),from=sha===row.base_sha?row.input_commit??sha:sha;
    if(!input.input_patch||!row.initial_patch_applied) return from;
    fs.mkdirSync(path.join(root,'run'),{recursive:true,mode:0o700});
    const scratch=fs.mkdtempSync(path.join(root,'run','start-'));
    try {
      const run=(args,stdin)=>spawnSync('git',['-C',dir,...args],{input:stdin,encoding:'utf8',timeout:10000,env:{...gitEnv(),GIT_INDEX_FILE:path.join(scratch,'index')}});
      if(run(['read-tree',from]).status!==0) throw new Error('the start of the checkout could not be read');
      // The commit holds the change already, as `ensure` tests it too: then the commit is the start.
      if(run(['apply','--cached','--reverse','--check','-'],input.input_patch).status===0||run(['apply','--cached','-'],input.input_patch).status!==0) return from;
      const tree=run(['write-tree']);
      if(tree.status!==0) throw new Error('the start of the checkout could not be read');
      const start=tree.stdout.trim();
      // Git compares a file only when its index names it; without that, each file that the sender added would count as the worker's.
      const added=splitNames(git(['-C',dir,'diff-tree','-r','-z','--no-renames','--name-only','--diff-filter=A',from,start],{encoding:'buffer'})).filter(file=>fs.existsSync(path.join(dir,file)));
      if(added.length) git(['-C',dir,'add','--intent-to-add','--force','--',...added.map(file=>`:(literal)${file}`)]);
      return start;
    } finally { fs.rmSync(scratch,{recursive:true,force:true}); }
  }
  // The changes become a file the owner can read; a tree whose changes cannot all be written that way is kept as it is.
  setAsideChanges(requestId,row,dir) {
    // Saved already, when a stop came before the tree was removed: a second copy would be of a tree half gone.
    if(this.store.db.prepare("SELECT 1 FROM artifacts WHERE request_id=? AND claim_id=? AND kind='set-aside-patch'").get(requestId,row.claim_id)) return;
    let diff=null;
    try {
      const request=this.store.assignmentMetadata(requestId);
      diff=this.diff(dir,this.startTree(request,row,dir),this.diffFilter(request.assignment),this.diffScope(request,dir));
    } catch {}
    // A patch with what looks like a token in it is one that the owner cannot download: then the files are what is kept.
    const withheld=!!diff?.patch&&!!artifactSecretRule(Buffer.from(diff.patch));
    const omitted=diff?[...diff.omissions,...unseenByDiff(dir).filter(one=>!diff.omissions.some(other=>other.path===one.path))]:[];
    const left=leftOutFiles({diff_omissions:omitted},reason=>LEFT_OUT_WORDS[reason]??reason);
    const whole=!!diff&&!omitted.length&&!withheld;
    if(whole&&!diff.patch) return;
    const worker=this.store.db.prepare("SELECT worker FROM lifecycle_events WHERE request_id=? AND claim_id=? AND type='claimed' LIMIT 1").get(requestId,row.claim_id)?.worker??'the worker';
    const id=`art_${randomUUID()}`, kept=path.join(root,'set-aside',`${requestId}-${row.claim_id}`);
    const why=withheld?'. Dalan does not hand out a patch of them, because it holds something that looks like a password or token.'
      :left?`. Dalan made no patch of them, because it would leave out: ${left}.`:'';
    const where=whole?`Read it with: dalan artifact ${id} --output ${requestId}-set-aside.patch (${KEPT_FOR})`:`Its files are in ${kept}${why||'.'} They are ${KEPT_FOR}.`;
    const when=this.endedByDalan(requestId)?'Dalan ended the job':attemptWork(this.store.db,requestId).has(row.claim_id)?'it started this job again':'the job moved';
    const rollback=[];
    try {
      this.store.inTransaction(()=>{
        // Not the 'patch' kind: that is the job's result, which apply and decide read.
        if(whole) this.writeArtifactInTransaction(requestId,row.claim_id,'set-aside-patch',Buffer.from(diff.patch),id,cleanup=>rollback.push(cleanup));
        this.store.db.prepare("INSERT INTO progress(request_id,note,created_at,worker,source) VALUES(?,?,?,?,'dalan')")
          .run(requestId,`[bridge] Set aside: what ${worker} changed before ${when} is not part of it. ${where}`,this.store.stamp(),worker);
      });
    } catch(error) { for(const cleanup of rollback) cleanup(); throw error; }
    if(!whole) {
      fs.mkdirSync(path.dirname(kept),{recursive:true,mode:0o700});
      // Moved by git, the folder stays a checkout that git can read.
      const mirror=savedWorkspaceMirror(dir,requestId);
      if(!mirror||spawnSync('git',['-C',mirror,'worktree','move',dir,kept],{timeout:60000,env:gitEnv()}).status!==0) fs.renameSync(dir,kept);
    }
  }
  // Right after a job moves or a claim starts it over, and at start for one that a crash cut short.
  setAsideEndedCheckouts(requestId=null) {
    const rows=this.store.db.prepare(`SELECT w.*,c.claim_id now_claim,c.claimant,c.worker FROM workspaces w LEFT JOIN claims c ON c.request_id=w.request_id AND c.state='active'
      WHERE (? IS NULL OR w.request_id=?) AND (EXISTS(SELECT 1 FROM same_job_attempt_ledgers l WHERE l.job=w.request_id) OR c.claim_id<>w.claim_id)`).all(requestId,requestId);
    for(const {now_claim,claimant,worker,...row} of rows) {
      const startedOver=!!now_claim&&now_claim!==row.claim_id&&startsOver({claimant,worker});
      if(attemptWork(this.store.db,row.request_id).has(row.claim_id)&&!startedOver||this.activeChecks.has(row.request_id)) continue;
      try {
        const dir=path.join(worktrees,row.request_id);
        this.dropEndedCheckout(row.request_id,row,dir,pathExistsOrThrow(dir)?savedWorkspaceMirror(dir,row.request_id):null);
      } catch(error) { console.error(JSON.stringify({kind:'set_aside_error',request_id:row.request_id,reason:error.message})); }
    }
  }
  // Only a folder that removeTerminalWorkspace renamed has such a name; what it held was saved, or given up, before the rename.
  async sweepUnfinishedRemovals(failed) {
    let names=[];
    try { names=await fs.promises.readdir(worktrees,{withFileTypes:true}); } catch(error) { if(error.code!=='ENOENT') failed({scope:'worktrees'},error); }
    for(const {name} of names.filter(entry=>entry.isDirectory()&&/\.evicting-[0-9a-f]{8}$/.test(entry.name))) {
      const dir=path.join(worktrees,name);
      await removeCache(dir);
      if(fs.existsSync(dir)) failed({scope:'worktrees',path:dir},new Error('the folder of a finished job could not be removed'));
    }
  }
  // A folder that was kept because no patch could carry it goes after the same time as a patch.
  async sweepSetAside(failed) {
    const base=path.join(root,'set-aside');
    let removed=0,names=[];
    try { names=await fs.promises.readdir(base,{withFileTypes:true}); } catch(error) { if(error.code!=='ENOENT') failed({scope:'set_aside'},error); }
    for(const {name} of names.filter(entry=>entry.isDirectory())) {
      const dir=path.join(base,name);
      try {
        // The move into this place set the change time. A removal that did not end goes on at once.
        const unfinished=name.includes('.evicting-');
        if(!unfinished&&fs.lstatSync(dir).ctimeMs+ARTIFACT_RETENTION_MS>this.store.nowMs()) continue;
        const mirror=keptFolderMirror(dir);
        if(unfinished) await removeCache(dir); else await evictDir(dir);
        if(mirror) git(['-C',mirror,'worktree','prune']);
        removed++;
      } catch(error) { failed({scope:'set_aside',path:dir},error); }
    }
    return removed;
  }
  // What the Store remembers about a job's checkout, once its tree is gone.
  forgetCheckout(requestId) {
    this.lastAppliedPatch.delete(requestId);
    fs.rmSync(this.ignoredWrittenFile(requestId),{force:true});
    this.store.db.prepare('DELETE FROM workspaces WHERE request_id=?').run(requestId);
  }
  list(requestId,claimId,subject,p='',limit=200,worker='dot',cursor='') {
    const {dir,a}=this.ensure(requestId,claimId,subject,false,worker),scope=scopeOf(a.assignment,trackedAtHead(dir));
    relative(p,true);
    if(p&&!leadsToScope(p,scope)) throw new Error(`path outside scope_paths: ${p}`);
    const rootFd=openAnchoredDirectory(dir);
    let listed,creatable;
    try {
      const exists=name=>{
        try {const fd=openAnchoredEntry(rootFd,name.split('/'));fs.closeSync(fd);return true;}
        catch(error){if(error.code==='ENOENT')return false;throw error;}
      };
      const missing=p&&!exists(p), outputs=outputsOf(a.assignment);
      creatable=(!cursor||missing)&&outputs.size?[...outputs].filter(output=>{
        if(!inScope(output,scope)||(p&&!output.startsWith(p+'/')))return false;
        try {return !exists(relative(output));} catch {return false;}
      }).sort():undefined;
      if(missing){
        if(!creatable?.length)throw new Error('file not found');
        if(cursor)throw new Error('cursor not found: list again from the start');
        return {files:[],truncated:false,creatable};
      }
      listed=guardedFiles(dir,p,limit,scope,cursor,rootFd);
    } finally {fs.closeSync(rootFd);}
    const reply=listed.truncated?{files:listed.files,truncated:true,next_cursor:listed.files.at(-1)}:{files:listed.files,truncated:false};
    if(creatable) reply.creatable=creatable;
    return reply;
  }
  read(requestId,claimId,subject,p,start=1,max=200,worker='dot') {
    const {dir,a}=this.ensure(requestId,claimId,subject,false,worker);
    relative(p);requireScope(p,scopeOf(a.assignment,trackedAtHead(dir)));
    const rootFd=openAnchoredDirectory(dir);let whole;
    try {
      const fd=openAnchoredEntry(rootFd,p.split('/'));
      try {
        const st=fs.fstatSync(fd);
        if(!st.isFile()||st.size>1024*1024)throw new Error('file not readable');
        whole=readExactAt(fd,st.size);
      } finally {fs.closeSync(fd);}
    } finally {fs.closeSync(rootFd);}
    // Names no longer gate code files (submission-policy codeFile), so content does: every secret value is replaced before the line window and the 32 KiB cut, so no fragment of one reaches the worker. `redacted` tells the worker a value was masked.
    const {text:clean,redacted}=maskedFile(whole);
    const lines=clean.split('\n'),window=lines.slice(start-1,start-1+max);
    let value=window.join('\n'),end=start+window.length-1;
    const truncated=Buffer.byteLength(value)>32768;
    if(truncated) {
      const bytes=Buffer.from(value),newline=bytes.lastIndexOf(10,32768);
      if(newline>=0) {
        // Keep complete lines, without a delimiter that would imply a further line.
        value=bytes.subarray(0,newline).toString('utf8');
      } else {
        // The first line alone exceeds the cap. Back up over a partial UTF-8 character.
        let cut=32768;while((bytes[cut]&0xc0)===0x80) cut--;
        value=bytes.subarray(0,cut).toString('utf8');
      }
      end=start+value.split('\n').length-1;
    }
    // The reply is screened once more on its way out. The worker reads a hidden place as text, so it is told in words too.
    const marks=text=>text.split('[redacted secret]').length,hidden=redacted||marks(redactOutput({text:value}).text)>marks(value);
    return {path:p,start_line:start,end_line:end,total_lines:lines.length,text:value,truncated,...(redacted?{redacted}:{}),
      ...(hidden?{hidden_note:'Something in this file looks like a password or a key, so it is hidden from you. If the job needs what is there, name this file in your result, so that whoever asked knows why.'}:{})}; }
  // `only` (the output_paths of a read-only assignment): the diff is the job's own change against the checkout (HEAD), and its
  // exact changed-file set (both sides of any rename, deletions, mode changes, untracked files) must lie inside `only`. Git
  // pathspecs are not used for this: they also match descendants of a path. Any other change refuses with output_paths_violation
  // instead of riding along in the patch. An output that is a symlink refuses too.
  // A job bound to a local attachment works on a local input commit (published base plus the attachment). Every diff the
  // workspace takes against the published base is then taken against that commit, so the worker's delta never carries the attachment.
  deltaBase(dir,base) {
    const row=this.store.db.prepare('SELECT * FROM workspaces WHERE path=?').get(dir);
    return row?.input_commit&&base===row.base_sha?row.input_commit:base;
  }
  diff(dir,base='HEAD',only=null,scope=null) {
    if(only) {
      base='HEAD';
      const tracked=splitNames(git(['-C',dir,'diff',OUTSIDE_SUBMODULES,'--name-only','-z','--no-renames',base,'--'],{encoding:'buffer'}));
      const untracked=spawnSync('git',['-C',dir,'ls-files','--others','--exclude-standard','-z'],{timeout:10000,maxBuffer:64*1024*1024,env:gitEnv()});
      if(untracked.status!==0) throw new Error('cannot enumerate untracked files');
      const outside=[...new Set([...tracked,...splitNames(untracked.stdout)])].filter(file=>!only.has(file));
      for(const file of only) {try{if(fs.lstatSync(path.join(dir,file)).isSymbolicLink()) outside.push(file);}catch(error){if(error.code!=='ENOENT'&&error.code!=='ENOTDIR') throw error;}}
      if(outside.length) throw Object.assign(new Error(`output_paths_violation: the workspace changed files outside output_paths (${[...only].join(', ')}): ${[...new Set(outside)].sort().slice(0,10).join(', ')}. A read-only job may change only its declared output files, as regular files; remove the others.`),{outputViolation:true});
    }
    clearBinaryMarks(dir);
    base=this.deltaBase(dir,base);
    const changed=new Set(splitNames(git(['-C',dir,'diff',OUTSIDE_SUBMODULES,'--name-only','-z','--no-renames',base,'--'],{encoding:'buffer'})));
    const omissions=[],omit=(file,size,reason)=>{omissions.push({path:file,size,reason});changed.add(file);};
    // Names are written as they are, so apply_patch and a publisher can read them; one that is not UTF-8 stays in git's octal form.
    const names=[...changed].some(file=>RAW_NAME.test(file))?[]:['-c','core.quotePath=false'];
    // `--` ends the revisions: a worktree file named like the base SHA (or HEAD) must not make git read the revision as a path.
    const tracked=(only=[])=>git(['-C',dir,...names,'diff',OUTSIDE_SUBMODULES,'--no-ext-diff','--no-textconv','--binary',base,'--',...only],{encoding:'buffer'});
    let bytes=tracked();
    // A file that git itself calls binary: its part shows nothing of what the file holds.
    // Each line is cut before it is decoded: one name that is not UTF-8 must not hide the two signs in front of it.
    let hidden=bytes.includes(BINARY_PART)?splitRaw(git(['-C',dir,'diff',OUTSIDE_SUBMODULES,'--no-ext-diff','--no-textconv','--no-renames','--numstat','-z',base,'--'],{encoding:'buffer'}))
      .filter(line=>line.subarray(0,4).toString('latin1')==='-\t-\t').map(line=>decodeName(line.subarray(4))):[];
    // A binary file whose name is not UTF-8 cannot be read back by that name, so nobody could look into it: it is left out and named.
    const unread=hidden.filter(file=>RAW_NAME.test(file));
    for(const file of unread) omit(file,null,'non_utf8_name');
    hidden=hidden.filter(file=>!RAW_NAME.test(file));
    if(hidden.length||!isUtf8(bytes)) {
      const listed=[...changed];
      // One diff answers for all files; only when its parts cannot be told apart is each file asked for.
      const parts=unreadableParts(bytes,listed)??new Map(listed.filter(file=>!RAW_NAME.test(file))
        .map(file=>[file,tracked([`:(literal)${file}`])]).filter(([,part])=>!isUtf8(part)));
      const unreadable=[...parts.keys()].filter(file=>!RAW_NAME.test(file));
      const before=contentsAt(dir,base,[...unreadable,...hidden]),binary=new Set(),left=new Set();
      const now=file=>{const at=path.join(dir,file),entry=fs.lstatSync(at,{throwIfNoEntry:false});return entry?.isFile()?fs.readFileSync(at):Buffer.alloc(0);};
      for(const file of hidden) if([before.get(file)??Buffer.alloc(0),now(file)].some(binaryHoldsSecret)) { left.add(file); omit(file,null,'secret_in_file'); }
      for(const file of unreadable) {
        if(refusedOnDownload(parts.get(file))) continue;
        // A secret anywhere else in the file would travel inside a binary patch.
        if([parts.get(file),before.get(file)??Buffer.alloc(0),now(file)].some(holdsSecret)) { left.add(file); omit(file,null,'secret_in_file'); }
        else binary.add(file);
      }
      const rest=()=>tracked([...left].map(file=>`:(exclude,literal)${file}`));
      if(!binary.size) { if(left.size) bytes=rest(); }
      else asBinary(dir,[...binary],()=>{
        bytes=rest();
        const still=[...(unreadableParts(bytes,listed.filter(file=>!left.has(file)))?.keys()??[])].filter(file=>binary.has(file));
        if(!still.length) return;
        for(const file of still) { left.add(file); omit(file,null,'non_utf8_content'); }
        bytes=rest();
      });
    }
    if(unread.length) bytes=withoutBinaryParts(bytes,new Set(unread.map(file=>RAW_NAME.exec(file)[1])));
    let patch=bytes.toString('utf8');
    const others=spawnSync('git',['-C',dir,'ls-files','--others','--exclude-standard','-z'],{timeout:10000,maxBuffer:64*1024*1024,env:gitEnv()});
    if(others.status!==0) throw new Error('cannot enumerate untracked files');
    const files=splitNames(others.stdout).filter(file=>!isGenerated(file));
    for(const file of files.slice(UNTRACKED_FILE_COUNT)) omit(file,null,'too_many_untracked_files');
    for(const file of files.slice(0,UNTRACKED_FILE_COUNT)) {
      // A check runs inside this workspace and may leave or briefly create entries the worker never addresses by path: lock files
      // that are symlinks, scratch dirs, temp files. They are not part of a patch (patchPaths refuses symlink modes), so an untracked
      // symlink is left out of the diff instead of failing every read-only tool. Its parent directories are still checked, and
      // read, list and apply_patch still refuse any symlink on a path they are given. An entry that vanished mid-run is skipped too.
      // Anything else the diff cannot carry (too large, unreadable, not a regular file) is named in `omissions`, never thrown: one
      // such file used to make diff throw, which lost the check result and every later workspace_result.
      // A name that is not UTF-8 cannot be read back by this code as a string: name it as omitted (and, in a scoped job, out of scope), never skip it.
      if(RAW_NAME.test(file)) {omit(file,null,'non_utf8_name');continue;}
      let entry;
      try{entry=fs.lstatSync(path.join(dir,file));}catch(error){if(error.code==='ENOENT') continue;throw error;}
      if(entry.isSymbolicLink()) {if(path.dirname(file)!=='.') safePath(dir,path.dirname(file),true);continue;}
      let source;try{source=safePath(dir,file,true);}catch(error){omit(file,entry.size,'unsafe_path');continue;}
      if(!entry.isFile()) {omit(file,entry.size,'not_regular_file');continue;}
      if(entry.size>UNTRACKED_FILE_CAP) {omit(file,entry.size,'too_large');continue;}
      try{fs.accessSync(source,fs.constants.R_OK);}catch{omit(file,entry.size,'unreadable');continue;}
      const added=(config=[])=>spawnSync('git',['-c','core.quotePath=false',...config,'diff','--no-index','--no-ext-diff','--no-textconv','--binary','--','/dev/null',file],{cwd:dir,timeout:10000,maxBuffer:12*1024*1024,env:gitEnv()});
      let result=added();
      // A new file is all of its part.
      if(result.status===1&&!result.error&&!isUtf8(result.stdout)&&!refusedOnDownload(result.stdout)) {
        if(holdsSecret(result.stdout)) {omit(file,entry.size,'secret_in_file');continue;}
        result=asBinary(dir,[file],added);
        if(result.status===1&&!result.error&&!isUtf8(result.stdout)) {omit(file,entry.size,'non_utf8_content');continue;}
      }
      else if(result.status===1&&!result.error&&result.stdout.includes(BINARY_PART)&&binaryHoldsSecret(fs.readFileSync(source))) {omit(file,entry.size,'secret_in_file');continue;}
      if(result.error||result.status!==1) {if(!fs.existsSync(source)) continue;omit(file,entry.size,result.error?.code==='ENOBUFS'?'too_large':'diff_failed');continue;}
      if(Buffer.byteLength(patch)+result.stdout.length>DIFF_TOTAL_CAP) {omit(file,entry.size,'diff_total_cap');continue;}
      patch+=result.stdout.toString('utf8');changed.add(file);
    }
    // Defense in depth for implementation jobs: apply_patch and the post-check restore keep the diff inside scope_paths and output_paths,
    // and this refuses a diff that still carries anything else. `changed` holds tracked changes (a tracked file under node_modules or target
    // counts) and untracked files other than generated output; omitted files are in it too.
    if(scope) {
      const outside=[...changed].filter(file=>!inScope(file,scope)).sort();
      if(outside.length) throw Object.assign(new Error(JSON.stringify({error:'scope_violation',message:`the workspace changed files outside scope_paths/output_paths: ${outside.slice(0,10).join(', ')}${outside.length>10?`, and ${outside.length-10} more`:''}. An implementation job may change only its scope_paths and output_paths. This job is stuck because of ${outside.length>3?`${outside.length} paths`:'these paths'}: no worker action can fix it (apply_patch cannot touch paths outside scope_paths). Tell the owner to cancel and resubmit the request. This affects only this request.`,paths:outside.slice(0,100),total:outside.length})),{scopeViolation:true,paths:outside});
    }
    return {patch,sha256:sha(patch),bytes:Buffer.byteLength(patch),omissions,paths:[...changed].sort()};
  }
  observedPatchCheck(requestId,claimId,base,digest) {
    const rows=this.store.db.prepare(`SELECT r.id,r.check_id,r.diff_sha256,r.phase,r.exit_code,r.timed_out,r.evidence,
        j.status,j.error,j.stop_verified FROM check_jobs j JOIN check_runs r ON r.id=j.id AND
        r.request_id=j.request_id AND r.claim_id=j.claim_id WHERE j.request_id=? AND j.claim_id=? AND j.diff_sha256=?
        ORDER BY j.started_at DESC,r.rowid DESC`).all(requestId,claimId,digest);
    // A real failed test on these bytes is not overwritten by this recovery.
    if(rows.some(row=>row.phase==='check'&&row.exit_code!==0&&row.exit_code!=null)) return null;
    return rows.find(row=>{
      let e;try{e=JSON.parse(row.evidence);}catch{return false;}
      return fullWorkspacePass({...row,evidence:e})&&row.stop_verified===1&&row.timed_out===0&&
        !row.error&&['bridge_observed',TRUST.bridge].includes(e?.trust)&&e.execution==='host'&&e.base_sha===base&&
        this.store.db.prepare(`SELECT 1 FROM lifecycle_events WHERE request_id=? AND claim_id=? AND type='check_passed'
          AND actor='system' AND source='live' AND reason=?`).get(requestId,claimId,`check_id=${row.check_id};check_run_id=${row.id}`)&&
        row.diff_sha256===digest&&e.input_phase==='check'&&e.input_diff_sha256===digest&&
        !e.blocker&&e.cancelled===false&&!e.input_diff_error&&!e.diff_omissions?.length;
    })??null;
  }

  retainedCheckedPatch(requestId,claimId,digest,artifactId=null) {
    const rows=this.store.db.prepare(`SELECT a.* FROM artifacts a WHERE a.request_id=? AND a.claim_id=? AND
      a.origin_claim_id=? AND a.kind='patch' AND a.sealed=1 AND a.size>0 AND a.sha256=? AND a.retention_until>?
      AND (? IS NULL OR a.id=?) AND NOT EXISTS(SELECT 1 FROM workspace_artifact_retirements w WHERE w.artifact_id=a.id)
      ORDER BY a.created_at DESC,a.id DESC`).all(requestId,claimId,claimId,digest,this.store.stamp(),artifactId,artifactId);
    for(const row of rows) {
      try {
        inspectWorkspaceUpload(row);
        return {artifact_id:row.id,size:row.size,sha256:row.sha256,kind:row.kind};
      } catch { /* An unreadable or changed artifact proves nothing. */ }
    }
    return null;
  }

  checkedPatchReapplication(requestId,claimId,base,patch,dir,assignment) {
    if(assignment.execution_scope!=='implementation'||Buffer.byteLength(patch)>262144) return null;
    const digest=sha(patch);
    const prior=this.store.db.prepare(`SELECT 1 FROM check_jobs WHERE request_id=? AND claim_id=? AND diff_sha256=?
      AND status IN ('completed','failed','interrupted') LIMIT 1`).get(requestId,claimId,digest);
    if(!prior) return null;
    const current=this.diff(dir,base,null,scopeOf(assignment,trackedAtHead(dir)));
    if(current.sha256!==digest||current.omissions.length)
      return {ok:false,error:'checked_patch_input_changed',diff_sha256:current.sha256};
    const check=this.observedPatchCheck(requestId,claimId,base,digest);
    const artifact=check&&this.retainedCheckedPatch(requestId,claimId,digest);
    if(!artifact) return {ok:false,error:'checked_patch_evidence_unavailable',diff_sha256:current.sha256};
    this.store.db.prepare(`INSERT INTO checked_patch_reapplications VALUES(?,?,?,?,?,?)
      ON CONFLICT(request_id,claim_id) DO UPDATE SET base_sha=excluded.base_sha,diff_sha256=excluded.diff_sha256,
      check_run_id=excluded.check_run_id,artifact_id=excluded.artifact_id`)
      .run(requestId,claimId,base,digest,check.id,artifact.artifact_id);
    return {ok:false,error:'verified_patch_reapplication_rejected',diff_sha256:digest,
      checked_patch_reapplication:{state:'verified_patch_reapplication_rejected',base_sha:base,diff_sha256:digest,
        check_run_id:check.id,artifact_id:artifact.artifact_id}};
  }

  apply(requestId,claimId,subject,patch,worker='dot',connectionId=undefined) { this.context(requestId,claimId,subject,true,worker,true);if(this.store.assignmentMetadata(requestId).review) throw new Error(JSON.stringify({error:'review_mode_read_only',message:'apply_patch is disabled for review submissions; read files, run_check, and report findings with finish.'}));const {dir,input,a}=this.ensure(requestId,claimId,subject,false,worker);
    patch=withGitHeaders(patch);
    assertAssignedPatchPaths(requestId,dir,a.assignment,patch);
    const patchSha=Buffer.byteLength(patch)<=262144?sha(patch):null;
    const applied=this.store.transaction(()=>{
      const current=this.store.assignmentMetadata(requestId);
      const claim=this.store.assertClaim(requestId,claimId,subject,worker);
      if(connectionId!==undefined)this.store.assertMutationConnection(requestId,claim,connectionId);
      if(current.status!=='claimed'||current.cancelled_at) throw closedWorkspace(current,requestId,claimId);
      const replay=this.checkedPatchReapplication(requestId,claimId,input.base_sha,patch,dir,a.assignment);
      if(replay) return replay;
      const last=this.lastAppliedPatch?.get(requestId);
      if(patchSha&&last?.patchSha===patchSha&&last.claimId===claimId&&last.base===input.base_sha) {
        const currentDiff=this.diff(dir,input.base_sha);
        if(!currentDiff.omissions.length&&currentDiff.sha256===last.diffSha)
          return {files:last.files,diff_sha256:last.diffSha,already_applied:true,message:'This patch is already applied.'};
      }
      const changed=applyPatchToTree(dir,patch,scopeOf(a.assignment,trackedAtHead(dir)),a.assignment.execution_scope==='implementation',()=>{
        // The validation above may have taken time. Check the lease again before writing.
        this.store.assertClaim(requestId,claimId,subject,worker);
        if(connectionId!==undefined)this.store.startHeldHandoff(requestId,claimId,subject,worker,connectionId);
      });
      this.noteIgnoredWritten(requestId,dir,changed);
      return changed;
    });
    if(!Array.isArray(applied)) return applied;
    const diff=this.diff(dir,input.base_sha), observed=new Set(diff.paths);
    if(!diff.omissions.length&&applied.every(file=>observed.has(file)))
      (this.lastAppliedPatch??=new Map()).set(requestId,{claimId,base:input.base_sha,patchSha,diffSha:diff.sha256,files:applied});
    else this.lastAppliedPatch?.delete(requestId);
    return {files:applied,diff_sha256:diff.sha256};
  }
  // Paths a patch wrote that git ignores are outside the candidate source (a check can still run them). They are listed, not refused,
  // and kept beside the workspace (never inside it) until the next receipt carries them.
  ignoredWrittenFile(requestId) { return path.join(worktrees,`${requestId}.ignored-written.json`); }
  noteIgnoredWritten(requestId,dir,files) {
    const r=spawnSync('git',['-C',dir,'check-ignore','-z','--stdin'],{input:files.join('\0'),encoding:'utf8',timeout:10000,maxBuffer:4*1024*1024,env:gitEnv()});
    // check-ignore exits 0 (some ignored), 1 (none) or 128 (error). An error is recorded, never read as "none ignored".
    const failed=r.status!==0&&r.status!==1;
    const ignored=r.status===0?r.stdout.split('\0').filter(Boolean):[];
    if(!ignored.length&&!failed) return;
    const before=this.readIgnoredWritten(requestId);
    fs.writeFileSync(this.ignoredWrittenFile(requestId),JSON.stringify({paths:[...new Set([...before.paths,...ignored])].sort(),unavailable:failed?`git_check_ignore_failed: ${String(r.stderr||r.error?.message||'').split('\n')[0].slice(0,160)}`:before.unavailable}),{mode:0o600});
  }
  readIgnoredWritten(requestId) { try{const v=JSON.parse(fs.readFileSync(this.ignoredWrittenFile(requestId),'utf8'));return Array.isArray(v)?{paths:v,unavailable:null}:{paths:v.paths??[],unavailable:v.unavailable??null};}catch{return {paths:[],unavailable:null};} }
  retention(requestId) {return new Date(this.store.nowMs()+ARTIFACT_RETENTION_MS).toISOString();}
  // Single-flight: an hourly tick during a long run gets the in-flight promise instead of a second sweep.
  cleanupExpired({log=entry=>console.error(JSON.stringify(entry))}={}) { return this.cleanupRun??=this.sweepExpired(log).finally(()=>{this.cleanupRun=null;}); }
  async freeBytes() { const s=await fs.promises.statfs(root); return Number(s.bavail)*Number(s.bsize); }
  activeNpmCacheKeys() {
    const keys=new Set();
    const assignmentById=this.store.db.prepare('SELECT payload,target_worker FROM assignments WHERE request_id=?');
    for(const id of this.activeChecks) { const row=assignmentById.get(id),key=npmCacheKey(row?.target_worker,payloadRepo(row?.payload)); if(key) keys.add(key); }
    return keys;
  }
  // Shared worker/repo npm stores are regenerable. Drop each one with no running check, always under pressure, otherwise after 7 idle days.
  // The idle test and the rename are one sync step, so a check starting later makes a fresh store instead of using one being deleted.
  async sweepSharedCaches(all) {
    let names,removed=0;try{names=await fs.promises.readdir(sharedNpm);}catch{return 0;}
    for(const name of names) {
      await yieldLoop();
      const dir=path.join(sharedNpm,name);let idleMs;
      try{idleMs=Date.now()-fs.statSync(dir).mtimeMs;}catch{continue;}
      if(this.activeNpmCacheKeys().has(name)||!all&&!name.includes('.evicting-')&&idleMs<IDLE_CACHE_MS) continue;
      try{await evictDir(dir);removed++;}catch(error){console.error(`shared cache cleanup failed for ${dir}: ${error.message}`);}
    }
    return removed;
  }
  // A bare mirror goes when no active assignment or live workspace uses it and it was unused for 7 days, or the disk is low
  // (oldest first, until space is back). A mirror without a marker was last used when it last changed. A mirror that cannot be removed
  // or read stays, is named in the log and in `dalan status`, and stops no other.
  async sweepMirrors(pressure,minFree,failed=()=>{},maxBytes=MIRROR_MAX_BYTES) {
    const db=this.store.db;
    // Git keeps in the mirror itself which checkouts depend on it, so a job folder whose own .git is damaged still protects its mirror.
    const hasCheckout=dir=>{
      const list=path.join(dir,'worktrees');let names;
      try{names=fs.readdirSync(list);}catch(error){return error.code!=='ENOENT';}
      return names.some(name=>{
        try{fs.lstatSync(path.dirname(path.resolve(list,name,fs.readFileSync(path.join(list,name,'gitdir'),'utf8').trim())));return true;}
        catch(error){return error.code!=='ENOENT';}
      });
    };
    const mirrorsInUse=()=>{
      const paths=new Set();
      const jobs=db.prepare(`SELECT payload,target_worker FROM assignments WHERE status IN ('queued','claimed')
        UNION ALL SELECT w.payload,a.value FROM policy_work_orders w,json_each(w.routing,'$.allowed_workers') a WHERE w.state='queued'`).all();
      for(const row of jobs) {
        try { paths.add(mirrorPath(payloadRepo(row.payload),{worker:row.target_worker??'dot'})); } catch {}
      }
      for(const row of db.prepare('SELECT request_id,path FROM workspaces').all()) {
        const common=savedWorkspaceMirror(row.path,row.request_id);
        if(common) paths.add(common);
      }
      // Git shows what changed in a kept folder only with its mirror.
      const kept=path.join(root,'set-aside');
      for(const name of fs.existsSync(kept)?fs.readdirSync(kept):[]) {
        const common=keptFolderMirror(path.join(kept,name));
        if(common) paths.add(common);
      }
      return paths;
    };
    const found=[];
    const visit=async dir=>{
      if(path.basename(dir).includes('.evicting-')) { await removeCache(dir);return; }
      // The private folder of a fetch. Only a stop in the middle leaves one behind. The next fetch of that mirror removes it, but there may
      // be none; it would then keep the copy as well. The locks of a fetch that still runs keep it safe.
      if(path.basename(dir).endsWith('.fetch-lock')) {
        let since;try{since=fs.lstatSync(dir).mtimeMs;}catch{return;}
        if(Date.now()-since<CUT_OFF_FETCH_MS) return;
        const run=await spawnAsync('python3',[mirrorLockFile,'--clean',dir.slice(0,-'.fetch-lock'.length)]);
        if(run.status!==0) failed({scope:'mirrors',path:dir},new Error(`a download that was cut off could not be removed: ${run.stderr.slice(0,200)}`));
        return;
      }
      let entries;
      try{entries=await fs.promises.readdir(dir,{withFileTypes:true});}
      catch(error){if(error.code!=='ENOENT') failed({scope:'mirrors',path:dir},new Error(`a repository copy could not be read: ${error.message}`));return;}
      if(path.basename(dir).endsWith('.git')&&entries.some(entry=>entry.name==='HEAD')) {
        const marker=path.join(dir,'dot-last-used');let used;
        try{used=fs.statSync(marker).mtimeMs;}
        catch {
          used=Math.max(0,...[dir,path.join(dir,'objects'),path.join(dir,'objects','pack')].map(name=>{try{return fs.statSync(name).mtimeMs;}catch{return 0;}}));
          touch(marker);
          try{fs.utimesSync(marker,new Date(used),new Date(used));}catch{return;}
        }
        found.push({dir,used});
        return;
      }
      for(const entry of entries) if(entry.isDirectory()) await visit(path.join(dir,entry.name));
    };
    await visit(mirrors);
    // Size measurements are cached for six hours. Copies in use or used in the last ten minutes can keep the total over the limit.
    let total=0, measured=true;
    for(const item of found) {
      try { item.bytes=await mirrorSize(item.dir);total+=item.bytes; }
      catch(error) { measured=false;failed({scope:'mirrors',path:item.dir},new Error(`a repository copy could not be measured: ${error.message}`)); }
    }
    let removed=0;
    for(const {dir,used,bytes} of found.sort((x,y)=>x.used-y.used)) {
      await yieldLoop();
      const stale=Date.now()-used>=MIRROR_IDLE_MS;
      const sizeCandidate=measured&&total>maxBytes&&Date.now()-used>=MIRROR_SIZE_MIN_IDLE_MS;
      if(!stale&&!sizeCandidate) { if(!pressure) continue; if(!(pressure=await this.freeBytes()<minFree)) continue; }
      // Admission can publish a new queue row during traversal or the free-space probe.
      // The fresh check and rename have no await between them.
      if(mirrorsInUse().has(dir)||hasCheckout(dir)||fs.existsSync(dir+'.fetch-lock')) continue;
      // A run may have borrowed it since the round began.
      try{const current=fs.statSync(path.join(dir,'dot-last-used')).mtimeMs;if(current>used||sizeCandidate&&!stale&&!pressure&&Date.now()-current<MIRROR_SIZE_MIN_IDLE_MS) continue;}catch(error){if(error?.code!=='ENOENT') continue;}
      try{await evictDir(dir);removed++;total-=bytes??0;mirrorSizes.delete(dir);}catch(error){failed({scope:'mirrors',path:dir},new Error(`a repository copy could not be removed: ${error.message}`));}
    }
    return removed;
  }
  // Finished jobs whose folder has no usable .git any more. They stop nothing; `dalan status` names them until they are gone.
  damagedFolders() {
    return this.store.db.prepare(`SELECT w.request_id,w.path FROM workspaces w JOIN assignments a USING(request_id)
      WHERE a.status IN ('finished','cancelled') ORDER BY w.created_at`).all()
      .filter(row=>{try{fs.lstatSync(row.path);}catch{return false;}return !savedWorkspaceMirror(row.path,row.request_id);}).map(row=>row.request_id);
  }
  // Fetches never pack (src/mirror-fetch.mjs turns Git's own clean-up off, which would also drop checkouts and objects that jobs still
  // use), so a mirror grew by a pack or by loose files with each fetch. This writes one new pack and then removes what it holds; objects
  // that no branch names are kept too (-k). Jobs can read and fetch meanwhile. The most scattered go first, for a minute in each sweep.
  async packMirrors(minFree,failed=()=>{},budgetMs=PACK_SWEEP_MS) {
    const found=[],until=performance.now()+budgetMs;
    this.packLater??=new Map();
    const visit=async dir=>{
      if(path.basename(dir).endsWith('.fetch-lock')) return;
      let entries;try{entries=await fs.promises.readdir(dir,{withFileTypes:true});}catch{return;}
      if(!path.basename(dir).endsWith('.git')||!entries.some(entry=>entry.name==='HEAD')) {
        for(const entry of entries) if(entry.isDirectory()) await visit(path.join(dir,entry.name));
        return;
      }
      const packDir=path.join(dir,'objects','pack');let packs=0,bytes=0;
      for(const name of await fs.promises.readdir(packDir).catch(()=>[])) {
        let stat;try{stat=fs.statSync(path.join(packDir,name));}catch{continue;}
        // The unfinished pack of a run that was stopped serves nobody.
        if(/^(?:tmp_|\.tmp-)/.test(name)&&Date.now()-stat.mtimeMs>=86400000) { try{fs.unlinkSync(path.join(packDir,name));}catch{}continue; }
        if(name.endsWith('.pack')) { packs++;bytes+=stat.size; }
      }
      // Object names are spread evenly, so one of the 256 folders tells how many there are (Git counts the same way).
      const loose=(await fs.promises.readdir(path.join(dir,'objects','17')).catch(()=>[])).length*256;
      if((packs>MIRROR_PACKS||loose>MIRROR_LOOSE)&&!(this.packLater.get(dir)>Date.now())) found.push({dir,packs,bytes,weight:packs/MIRROR_PACKS+loose/MIRROR_LOOSE});
    };
    await visit(mirrors);
    let packed=0;
    for(const {dir,bytes} of found.sort((x,y)=>y.weight-x.weight)) {
      if(this.restarting||performance.now()>=until) break;
      // The old packs go only after the new one is complete, so both need room for a while.
      if(fs.existsSync(dir+'.fetch-lock')||await this.freeBytes()<minFree+2*bytes+2**30) continue;
      this.packing=spawnGroup('nice',['-n','19','git','-C',dir,'-c','pack.threads=2','-c','pack.windowMemory=100m','-c','pack.deltaCacheSize=64m',
        'repack','-a','-d','-k','-q'],PACK_ONE_MS,gitEnv());
      if(this.restarting) this.packing.stop();
      const run=await this.packing.done;this.packing=null;
      if(run.status===0) { packed++;continue; }
      if(this.restarting) break;
      this.packLater.set(dir,Date.now()+PACK_AGAIN_MS);
      failed({scope:'mirrors',path:dir},new Error(`a repository copy could not be packed: ${run.stderr.slice(0,200)}`));
    }
    return packed;
  }
  // A per-assignment cache whose assignment is not queued or claimed (terminal, or its workspace row already gone) serves nothing.
  async sweepOrphanCaches() {
    let names;try{names=await fs.promises.readdir(caches);}catch{return 0;}
    const live=this.store.db.prepare("SELECT 1 FROM assignments WHERE request_id=? AND status IN ('queued','claimed')");
    let removed=0;
    for(const name of names) {
      await yieldLoop();
      if(name==='shared'||name.startsWith('check-metadata-')||this.activeChecks.has(name)||live.get(name)) continue;
      const dir=path.join(caches,name);
      // `dalan checks enable` works in here from outside the service, right after it restarted the service. What a stopped one left goes after an hour.
      try{
        if(name.startsWith('checks-')) { const at=fs.lstatSync(dir);if(at.isDirectory()&&Date.now()-at.mtimeMs<3600000) continue; }
        await removeCache(dir);if(!fs.existsSync(dir)) removed++;}catch(error){console.error(`cache cleanup failed for ${dir}: ${error.message}`);}
    }
    return removed;
  }
  // Called before a tool call that may create a workspace: if the disk is below the floor, free space first instead of waiting for the hourly sweep.
  async makeRoom(requestId,fence) {
    fence?.();
    if(this.store.db.prepare('SELECT 1 FROM workspaces WHERE request_id=?').get(requestId)) return;
    if(await this.freeBytes()>=workspaceDiskFloor()) return;
    fence?.();
    await this.cleanupExpired();
  }
  // One terminal row's leftovers, removed the same way for the sweep and the finish path: the dependency cache,
  // the checkout (`git worktree remove --force` from its mirror), the ignored-written record, and the workspaces
  // row. `cacheOnly` is the sweep's rule that a cache serves nothing once its row is terminal, even while the
  // checkout is still retained for its owner. Returns 'cache' or 'removed' for what this call took, or null
  // when there is nothing to do (no row, no mirror, an active check, or another caller already cleaning this
  // request). Idempotent: a row already gone is a no-op. A failure throws and the caller logs it and leaves the
  // row to the hourly sweep; a tampered path is an integrity error (cleanup_integrity) that aborts the sweep.
  // Amendment 14 reclaim of one registered directory generation. Off unless the opt-in is on; nothing calls it on a timer or a route.
  workspaceReclaimer() {
    return new WorkspaceReclaimer(this.store,{enabled:this.store.workspaceReclaimGate?.enabled===true,root:worktrees,mirrorRoot:mirrors,
      inFlight:id=>this.activeChecks.has(id)||this.cleanupInFlight.has(id)||!!this.materializationInFlight?.has(id)||!!this.verificationInFlight?.has(id)});
  }
  async removeTerminalWorkspace(requestId,{cacheOnly=false}={}) {
    if(this.activeChecks.has(requestId)) return null;
    // Only a terminal assignment loses its tree. A late or audit-only finish can be recorded while a replacement grant is live.
    if(!this.store.db.prepare("SELECT 1 FROM assignments WHERE request_id=? AND status IN ('finished','cancelled')").get(requestId)) return null;
    if(!cacheOnly&&this.cleanupInFlight.has(requestId)) return null;
    if(!cacheOnly&&this.materializationInFlight?.has(requestId)) return null;
    if(!cacheOnly&&(this.verificationInFlight?.has(requestId)||this.store.db.prepare(`SELECT 1 FROM delegated_result_obligations WHERE kind='verification' AND (state='open' OR state='unresolved' AND updated_at>?)
      AND report_id=(SELECT receipt_id FROM reports WHERE request_id=?)`).get(this.copiesSwept?new Date(Date.now()-UNANSWERED_CHECK_MS).toISOString():'',requestId))) return null;
    if(!cacheOnly) this.cleanupInFlight.add(requestId);
    try {
      const row=this.store.db.prepare('SELECT * FROM workspaces WHERE request_id=?').get(requestId);
      // Candidate cleanup has its own identity and does not require the worktree or mirror row.
      const candidate=!cacheOnly?readPrivateMaterializedCandidate(this.store.db,requestId):null;
      if(candidate&&!removeDelegatedCandidate(materializedCandidates,candidate))
        throw new Error('materialized candidate cleanup could not be confirmed');
      if(!row) return null;
      const expectedPath=path.join(worktrees,requestId);
      let treeAbsent=false;
      if(!cacheOnly&&row.path===expectedPath&&path.dirname(expectedPath)===worktrees&&path.basename(expectedPath)===requestId) {
        try { fs.lstatSync(expectedPath); }
        catch(error) { treeAbsent=error.code==='ENOENT'&&fs.lstatSync(worktrees,{throwIfNoEntry:false})?.isDirectory()===true; }
      }
      const mirror=treeAbsent?null:savedWorkspaceMirror(row.path,requestId);
      // A checkout that lost its .git has no way back to a mirror. It goes only when somebody else than Dalan surely ended the job:
      // what Dalan itself ended stays, because nobody can tell any more what changed in it. A record of another path is not touched.
      const lostGit=!treeAbsent&&!mirror&&row.path===expectedPath&&this.copiesSwept===true&&hasNoGitPointer(row.path)&&this.endedByOthers(requestId);
      if(!treeAbsent&&!mirror&&!lostGit) return null;
      const cache=path.join(caches,requestId);
      if(fs.existsSync(cache)) { await removeCache(cache); if(!fs.existsSync(cache)&&cacheOnly) return 'cache'; }
      if(cacheOnly) return null;
      if(row.path!==expectedPath) throw Object.assign(new Error('workspace cleanup path mismatch'),{request_id:requestId,cleanup_integrity:true});
      if(treeAbsent&&(pathExistsOrThrow(row.path)||fs.lstatSync(worktrees,{throwIfNoEntry:false})?.isDirectory()!==true)) return null;
      // When this throws, the tree stays, and the hourly sweep tries again.
      if(!treeAbsent&&!lostGit&&pathExistsOrThrow(row.path)&&this.endedByDalan(requestId)) this.setAsideChanges(requestId,row,row.path);
      const movedAside=!treeAbsent&&!pathExistsOrThrow(row.path);
      // Renamed first: a stop during the slow delete then leaves a folder that the hourly sweep finishes by its name, and never a
      // half-removed one in the job's place, which has no way back to its mirror and looks as if the worker had deleted files.
      const tomb=!treeAbsent&&pathExistsOrThrow(row.path)?`${row.path}.evicting-${randomUUID().slice(0,8)}`:null;
      if(tomb) { fs.renameSync(row.path,tomb); if(mirror) await gitAsync(['-C',mirror,'worktree','remove','--force',row.path]); } // now only Git's own record of it
      this.forgetCheckout(requestId);
      if(tomb) await removeCache(tomb);
      return movedAside?'moved_aside':'removed';
    } finally { if(!cacheOnly) this.cleanupInFlight.delete(requestId); }
  }
  async sweepExpired(log) {
    const now=this.store.stamp(),summary={artifacts_removed:0,workspaces_removed:0,caches_removed:0,shared_caches_removed:0,mirrors_removed:0,pressure:false,errors:0},db=this.store.db;
    const failed=(entry,error)=>{summary.errors++;log({kind:'artifact_cleanup_error',...entry,reason:error.message});};
    try { await this.sweepMaterializedOrphans(); }
    catch(error) { failed({kind:'candidate_cleanup_error'},error); }
    const expiredArtifact=db.prepare(`SELECT x.id,x.path,x.request_id,x.kind,x.sealed,x.size,
        coalesce(o.principal,c.subject) staging_principal
      FROM artifacts x LEFT JOIN workspace_upload_stage_owners o ON o.artifact_id=x.id
      LEFT JOIN claims c ON c.request_id=x.request_id AND c.claim_id=x.claim_id
      WHERE x.id=? AND ${EXPIRED_ARTIFACT_CONDITION}`); // the backup check excuses a missing file by this same condition (artifact-expiry.mjs)
    const artifactIds=db.prepare('SELECT id FROM artifacts WHERE retention_until IS NOT NULL AND retention_until<=?').all(this.store.stamp()).map(row=>row.id);
    const indexed=db.prepare('SELECT 1 FROM artifacts WHERE id=? OR path=? LIMIT 1');
    const tombstoned=pendingArtifactDeletion(db);
    const retiring=db.prepare('SELECT 1 FROM workspace_artifact_retirements WHERE artifact_id=? OR path=? LIMIT 1');
    // Both W2 return and W4 input retention can protect a retired pathname.
    const liveArtifactHold=db.prepare(`SELECT 1
      WHERE EXISTS(SELECT 1 FROM w2_return_terminal WHERE artifact_id=? AND expires_ms>?)
         OR EXISTS(SELECT 1 FROM job_input_bindings WHERE input_id=? AND hold_until_ms>?)`);
    const held=(id,nowMs)=>liveArtifactHold.get(id,nowMs,id,nowMs);
    const retire=db.prepare(`INSERT INTO workspace_artifact_retirements(artifact_id,path,file_identity)
      VALUES(?,?,?) ON CONFLICT DO NOTHING`);
    const chargeRetirement=db.prepare(`INSERT INTO workspace_upload_retirement_charges
      (artifact_id,path,file_identity,request_id,principal,byte_charge) VALUES(?,?,?,?,?,?) ON CONFLICT DO NOTHING`);
    const deleteArtifact=db.prepare('DELETE FROM artifacts WHERE id=? AND path=?');
    const giveWay=givesWay();
    for(let i=0;i<artifactIds.length;i++) {
      await giveWay();
      const id=artifactIds[i];
      try {
        this.store.transaction(()=>{
          const at=this.store.nowMs();
          const row=expiredArtifact.get(id,...expiredArtifactParams(at));
          // A historical overlap may have a different generation recorded
          // under this ID or pathname. Do not replace its charge or the current index.
          if(!row||retiring.get(id,row.path)||tombstoned.get(id,row.path)) return;
          const snapshot=observeArtifactCleanup(artifacts,id,row.path);
          if(snapshot?.size==null) return;
          // Move the index and any staging charge to the exact retirement in
          // one commit. A quarantine that may still occupy disk is not free.
          if(retire.run(id,row.path,snapshot.generation).changes!==1) throw new Error('artifact retirement was not reserved');
          if(row.kind==='upload'&&row.sealed===0) {
            // Saturate only beyond the largest admission limit; there is no
            // reason to narrow an abnormally large file into the open budget.
            const maxCharge=UPLOAD_STAGE_OWNER.bytes+1;
            const physical=Number(snapshot.size>BigInt(maxCharge)?BigInt(maxCharge):snapshot.size);
            const bytes=Math.min(maxCharge,Math.max(0,row.size,physical));
            chargeRetirement.run(id,row.path,snapshot.generation,row.request_id,row.staging_principal||null,bytes);
          }
          if(deleteArtifact.run(id,row.path).changes!==1) throw new Error('artifact retirement index changed');
        });
      } catch(error) { failed({artifact_id:id},error); }
    }

    // First commit any aged unindexed generation into its own bounded
    // reserve; send it through the same fenced cleanup as other retirements.
    // Holds and ages use Store time, so a clock that jumps cannot make a held result look expired.
    const orphanReserve=db.prepare('SELECT count(*) count,total(byte_charge) bytes FROM workspace_orphan_retirement_charges');
    const chargeOrphan=db.prepare(`INSERT INTO workspace_orphan_retirement_charges
      (artifact_id,path,file_identity,byte_charge) VALUES(?,?,?,?)`);
    let entries=[];
    try { entries=await fs.promises.readdir(artifacts,{withFileTypes:true}); }
    catch(error) { if(error.code!=='ENOENT') failed({scope:'orphan_artifacts'},error); }
    for(let i=0;i<entries.length;i++) {
      await giveWay();
      const item=entries[i],id=item.name;
      if(item.isFile()&&isArtifactStagingName(id)) {
        // A leftover staging name is never indexed; it is removable only once older than the staging horizon.
        const staged=path.join(artifacts,id);
        try {
          this.store.transaction(()=>{
            if(indexed.get(id,staged)||retiring.get(id,staged)||tombstoned.get(id,staged)) return;
            const cutoffNs=BigInt(Math.trunc(this.store.nowMs())-ARTIFACT_STAGING_HORIZON_MS)*1000000n;
            if(retireAgedArtifactStage(artifacts,id,cutoffNs)) summary.artifacts_removed++;
          });
        } catch(error) { if(error.code!=='ENOENT') failed({artifact_id:id},error); }
        continue;
      }
      if(!item.isFile()||!/^art_[a-zA-Z0-9_-]{8,128}$/.test(id)) continue;
      const file=path.join(artifacts,id);
      try {
        this.store.transaction(()=>{
          const at=this.store.nowMs();
          if(indexed.get(id,file)||retiring.get(id,file)||tombstoned.get(id,file)||held(id,at)) return;
          const orphanCutoff=BigInt(Math.trunc(at)-24*60*60*1000)*1000000n;
          const observed=observeArtifactCleanup(artifacts,id,file);
          if(observed?.size==null||observed.modifiedNs>orphanCutoff) return;
          const reserve=orphanReserve.get(),limit=BigInt(ORPHAN_RETIREMENT_RESERVE.bytes);
          // A single oversized file consumes the entire reserve. Do not
          // count it as a small file or infer ownership from its name.
          const size=Number(observed.size>limit?limit:observed.size);
          if(reserve.count>=ORPHAN_RETIREMENT_RESERVE.count||reserve.bytes+size>ORPHAN_RETIREMENT_RESERVE.bytes) return;
          if(retire.run(id,file,observed.generation).changes!==1) throw new Error('orphan artifact retirement was not reserved');
          chargeOrphan.run(id,file,observed.generation,size);
        });
      } catch(error) { if(error.code!=='ENOENT') failed({artifact_id:id},error); }
    }

    const retirements=db.prepare('SELECT artifact_id,path,file_identity FROM workspace_artifact_retirements').all();
    const stillRetired=db.prepare('SELECT 1 FROM workspace_artifact_retirements WHERE artifact_id=? AND path=? AND file_identity=?');
    const clearRetired=db.prepare('DELETE FROM workspace_artifact_retirements WHERE artifact_id=? AND path=? AND file_identity=?');
    for(let i=0;i<retirements.length;i++) {
      await giveWay();
      const {artifact_id:id,path:file,file_identity:retiredIdentity}=retirements[i];
      try {
        const removed=this.store.transaction(()=>{
          if(!stillRetired.get(id,file,retiredIdentity)||indexed.get(id,file)||tombstoned.get(id,file)||held(id,this.store.nowMs())) return false;
          // Keep legacy/unknown retirement identities and their storage charges.
          // Do not re-observe an unproven name and manufacture a newer proof.
          if(!retireArtifactGeneration(artifacts,id,file,retiredIdentity)) return false;
          return clearRetired.run(id,file,retiredIdentity).changes===1;
        });
        if(removed) summary.artifacts_removed++;
      } catch(error) { failed({artifact_id:id},error); }
    }
    const terminal=`SELECT w.request_id,w.path,a.payload,a.status,a.cancelled_at,r.created_at finished_at,
      w.fetched_at
      FROM workspaces w JOIN assignments a USING(request_id) LEFT JOIN reports r USING(request_id)
      WHERE a.status IN ('finished','cancelled')`;
    const current=db.prepare(`${terminal} AND w.request_id=?`);
    const terminalTime=row=>Date.parse(row.status==='cancelled'?row.cancelled_at:row.finished_at)||0;
    // First what is already given up: its room must not cost another finished job its folder.
    await this.sweepUnfinishedRemovals(failed);
    // Below the free-space floor, retention no longer protects terminal workspaces: drop idle shared caches, then evict oldest first until above it.
    const minFree=workspaceDiskFloor();
    let pressure=await this.freeBytes()<minFree;
    if(pressure) { summary.pressure=true;summary.shared_caches_removed=await this.sweepSharedCaches(true);pressure=await this.freeBytes()<minFree; }
    const rows=db.prepare(terminal).all().sort((x,y)=>terminalTime(x)-terminalTime(y));
    for(const {request_id:requestId} of rows) {
      await yieldLoop();
      // State can change across awaits: re-read the row and the active checks right before acting.
      const idle=()=>{const row=current.get(requestId);return row&&!this.activeChecks.has(requestId)?row:null;};
      let row=idle(); if(!row) continue;
      try {
        // A finished assignment cannot be claimed again; its patch and report remain in artifacts. Retaining each checkout for
        // 14 days can consume disk. Keep it 6 h, or less once the owner fetched the result (any read, peek included) or disk is
        // low. The finish path removes a tree at the moment its finish commits, so a row still here is one that call could not take.
        const terminalAt=terminalTime(row);
        const expired=terminalAt&&terminalAt+WORKSPACE_RETENTION_MS<=this.store.nowMs();
        // The dependency cache serves only a claimed assignment's checks. Remove it as soon as the assignment is terminal,
        // even when the checkout remains available for the owner to fetch its result.
        if((await this.removeTerminalWorkspace(requestId,{cacheOnly:true}))==='cache') summary.caches_removed++;
        if(!expired&&!row.fetched_at) { if(!pressure) continue; if(!(pressure=await this.freeBytes()<minFree)) continue; if(!(row=idle())) continue; }
        if((await this.removeTerminalWorkspace(requestId))==='removed') summary.workspaces_removed++;
      } catch(error) { if(error.cleanup_integrity) throw error;failed({request_id:requestId},error); }
    }
    summary.workspaces_removed+=await this.sweepSetAside(failed);
    summary.caches_removed+=await this.sweepOrphanCaches();
    if(!pressure) summary.shared_caches_removed+=await this.sweepSharedCaches(false);
    const stuck=[];
    summary.mirrors_removed=await this.sweepMirrors(pressure,minFree,(entry,error)=>{stuck.push(path.relative(path.join(mirrors,'workers'),entry.path));failed(entry,error);});
    // One kind of removal at a time: the first sweep after a start removes unused repository copies only. The next ones also pack copies
    // and remove the folders that no earlier version could give up. A copy that cannot be removed or read holds that back for one more
    // sweep, not for ever; `dalan status` names it.
    summary.mirrors_packed=pressure||!this.copiesSwept?0:await this.packMirrors(minFree,failed);
    this.copiesSwept=!stuck.length||this.sweptBefore===true;this.sweptBefore=true;this.stuckCopies=stuck;
    this.damagedJobFolders=this.damagedFolders();
    summary.prepared_tombstones_removed=this.sweepPreparedTombstones(failed);
    return summary;
  }
  // A CLI prune pass renames an old prepared entry to `.pruned-*` and deletes it only on a later pass, which may never come (12-08: the
  // hourly pass stopped and 18 frozen trees, 13 GB, stayed). The bridge finishes that work on this hourly sweep. A tombstone is held
  // while a check that started before its rename may still be live, since that check may have the entry mounted.
  sweepPreparedTombstones(failed,now=Date.now()) {
    const live=this.store.db.prepare(`SELECT min(started_at) started FROM check_jobs WHERE status='running'
      OR (status='interrupted' AND stop_verified IS NOT 1) OR stop_verified=0`).get()?.started;
    const earliestLive=live?Date.parse(live):Infinity;
    const mayDelete=renamedAtMs=>!(earliestLive<=renamedAtMs);
    let removed=0;
    for(const base of new Set([preparedNodeStore({}),preparedGoStore({}),preparedEnvStore({})])) {
      try {
        const swept=sweepStoreTombstones(base,{now,mayDelete});
        removed+=swept.deleted.length;
        for(const item of swept.failed) failed({kind:'prepared_tombstone_error',path:item.path},new Error(item.error));
      } catch(error) { failed({kind:'prepared_tombstone_error',prepared_store:base},error); }
    }
    return removed;
  }
  saveArtifact(requestId,claimId,kind,bytes,id=`art_${randomUUID()}`) {
    const rollback=[];
    try { return this.store.transaction(()=>this.saveArtifactInTransaction(requestId,claimId,kind,bytes,id,cleanup=>rollback.push(cleanup))); }
    catch(error) { for(const cleanup of rollback) cleanup();throw error; }
  }
  saveArtifactInTransaction(requestId,claimId,kind,bytes,id,onRollback) {
    if(!this.store.db.isTransaction||typeof onRollback!=='function') throw new Error('artifact requires caller transaction and rollback cleanup');
    if(kind==='owner-report') bytes=ownerReportArtifactBytes(bytes);
    else if(kind!=='patch') bytes=Buffer.from(redactSecrets(bytes.toString('utf8')).text);
    if(!/^art_[a-zA-Z0-9_-]{8,128}$/.test(id)) throw new Error('invalid artifact id');
    const grant=this.store.db.prepare('SELECT subject,worker,connection_id FROM claims WHERE request_id=? AND claim_id=?').get(requestId,claimId);
    if(!grant) throw new Error('invalid claim');
    this.store.assertClaim(requestId,claimId,grant.subject,grant.worker);
    const current=this.store.assignmentMetadata(requestId);
    if(current.status!=='claimed'||current.cancelled_at) throw closedWorkspace(current,requestId,claimId);
    return this.writeArtifactInTransaction(requestId,claimId,kind,bytes,id,onRollback);
  }
  // Owner-plan verification runs after the finish, so no claim is current. Its output belongs to the finished report's claim.
  saveVerificationOutput(requestId,reportId,bytes) {
    const rollback=[];
    try { return this.store.transaction(()=>{
      const report=this.store.db.prepare('SELECT claim_id FROM reports WHERE request_id=? AND receipt_id=?').get(requestId,reportId);
      if(!report) throw new Error('verification report not found');
      return this.writeArtifactInTransaction(requestId,report.claim_id,'check-output',Buffer.from(redactSecrets(bytes.toString('utf8')).text),
        `art_${randomUUID()}`,cleanup=>rollback.push(cleanup));
    }); }
    catch(error) { for(const cleanup of rollback) cleanup();throw error; }
  }
  writeArtifactInTransaction(requestId,claimId,kind,bytes,id,onRollback) {
    const file=path.join(artifacts,id);
    // Every kind is durable on disk (file and directory entries synced) before the caller's terminal transaction can commit.
    writeArtifactDurably({file,bytes,io:this.artifactIo??fs,alsoSync:[root]});
    onRollback(()=>fs.rmSync(file,{force:true}));
    this.store.db.prepare('INSERT INTO artifacts(id,request_id,claim_id,kind,path,size,sha256,sealed,created_at,retention_until,origin_claim_id,origin_epoch) VALUES(?,?,?,?,?,?,?,?,?,?,?,(SELECT epoch FROM claims WHERE request_id=?))')
      .run(id,requestId,claimId,kind,file,bytes.length,sha(bytes),1,new Date().toISOString(),this.retention(requestId),claimId,requestId);
    return {artifact_id:id,size:bytes.length,sha256:sha(bytes),kind};
  }
  mirrorFor(input,worker='dot') {
    const mirror=mirrorPath(input.github_repo,{worker});
    if(fs.existsSync(mirror)) return mirror;
    // The serving bridge prepares repositories at admission. Standalone workspace clients
    // may still explicitly prepare their local mirror when they have no dispatch path.
    if(this.requirePreparedMirror) throw coded('pinned_source_unavailable','The exact revision is unavailable in this worker mirror.');
    return prepareGithubRepo(input,{worker});
  }
  availableChecksFor(assignment,worker='dot',invalidOwnerChecks) {
    const input=assignmentInput(assignment),mirror=this.mirrorFor(input,worker);
    return withCheckMetadata(mirror,input.base_sha,dir=>availableChecks(input.github_repo,dir,invalidOwnerChecks));
  }
  // Catalog data is response enrichment; keep it from discarding a committed claim or finish snapshot.
  // run_check uses the strict reader, so an invalid host check definition still cannot run.
  availableChecksResponse(assignment,dir=null,execution='host',worker='dot') {
    try {
      const repo=assignment.inputs[0].github_repo;
      const invalidOwnerChecks=new Map();
      const declared=dir?availableChecks(repo,dir,invalidOwnerChecks):this.availableChecksFor(assignment,worker,invalidOwnerChecks);
      const invalidEntries=[...invalidOwnerChecks].map(([id,entry])=>[id,entry.reason]);
      const errors=invalidEntries.length?{available_check_errors:Object.fromEntries(invalidEntries)}:{};
      const unavailable=invalidEntries.map(([id])=>[id,{runnable:false,reason:'owner_check_invalid'}]);
      if(execution!=='host') return {...errors,available_checks:declared,
        available_check_runnable:Object.fromEntries([...declared.map(id=>[id,{runnable:false,reason:'host_execution_unavailable'}]),...unavailable]),
        host_check_availability:noHostChecks(execution)};
      const namedRequested=assignment.execution_scope==='implementation'&&Array.isArray(assignment.checks)&&assignment.checks.length>0;
      const invalidDefault=invalidOwnerChecks.get('default')?.reason;
      const defaultSpec=namedRequested&&!invalidDefault?(dir?detectCheck(repo,dir):this.checkMetadataFor(assignment,worker)?.default):null;
      const named=namedRequested&&defaultSpec?assignment.checks.flatMap((_,index)=>{
        const id=`named/${index+1}`, spec=assignmentNamedCheck(assignment,id,defaultSpec);
        return spec?[[id,spec]]:[];
      }):[];
      // Without a checkout (claim, get) the persisted exclusion record is checked against the pinned tree. A check still
      // proves physical absence in its own checkout before it launches.
      const absent=dir?excludedPathsAbsent(dir,assignment):excludedPathsAccountedAtBase(this.mirrorFor(assignmentInput(assignment),worker),assignment);
      const baseRefusal=hostCheckRefusal(assignment,null,null,null,absent);
      const readiness=hostReadiness();
      // Every host check looks up prepared dependencies for the whole checkout, so a lockfile the host cannot prepare
      // (workspaces, local dependencies) fails them all: say so here instead of offering checks that cannot run.
      const unsupported=baseRefusal||!readiness.ready?null:this.dependenciesUnsupported(assignment,dir,worker);
      const readinessRefusal=!readiness.ready?(readiness.reason||'host execution unavailable'):null;
      const withoutCheck=assignment.execution_scope==='implementation'
        ?'run the tests on your own computer if you have one and the brief allows it, hand in the patch anyway, and say what was not tested'
        :'go on without it, and say in your report what was not tested';
      const noHost=baseRefusal||readinessRefusal||(unsupported?`dependencies_unsupported: ${unsupported}; the owner's computer cannot run run_check in this repository: ${withoutCheck}`:null);
      const refusalCode=refusal=>refusal.match(/^([a-z][a-z0-9_]*)(?::|$)/)?.[1]??'host_execution_unavailable';
      const noHostCode=baseRefusal?refusalCode(baseRefusal):readinessRefusal?'host_execution_unavailable':unsupported?'dependencies_unsupported':null;
      const ownerIds=namedRequested?declared.filter(id=>!isNamedCheck(id)):declared;
      const ownerRefusals=new Map(ownerIds.map(id=>[id,noHost||hostCheckRefusal(assignment,repo,id,null,absent)]));
      const candidates=ownerIds.filter(id=>!ownerRefusals.get(id));
      const namedMissing=namedRequested&&!defaultSpec?(invalidDefault??'named_check_default_missing: configure a default check before declaring checks'):null;
      const available=[...candidates,...named.map(([id])=>id)];
      const namedRefusals=new Map(named.map(([id])=>[id,noHost||hostCheckRefusal(assignment,repo,id,null,absent)]));
      const configurationRefusal=namedMissing??invalidEntries[0]?.[1]??null;
      const {namedDetails,runnable,reason}=summarizeCheckAvailability(candidates,named,noHost,configurationRefusal,id=>namedRefusals.get(id));
      const selectable=[];
      const details={...(candidates.length?this.checkDetails(assignment,repo,candidates,dir,worker,selectable):{}),...namedDetails};
      const guidance=selectable.length?`${CHECK_GUIDANCE} For checks that list permitted test globs, pass optional test_files to choose 1 to 16 existing permitted files. Omit it to select matching changed test files.`:CHECK_GUIDANCE;
      // Report every declared check, even when unavailable on this host; leave the runnable list unchanged.
      const available_check_runnable=Object.fromEntries([...unavailable,...[...ownerRefusals,...namedRefusals].map(([id,refusal])=>[
        id,{runnable:!refusal,reason:refusal?(noHostCode??refusalCode(refusal)):null},
      ])]);
      return {...errors,available_checks:available,available_check_runnable,...(available.length?{available_check_details:details,check_guidance:guidance}:{}),
        host_execution_available:runnable,host_execution_unavailable_reason:reason,
        host_check_availability:{execution,cause:runnable?'ready':noHost&&readinessRefusal&&!baseRefusal?'host_readiness':'check_policy_or_configuration',
          ...(!runnable?{worker_action:'Return the patch and say which checks did not run.',
            owner_action:'Review the reported host readiness or check authorization before retrying; the job already requests host execution.'}:{})}};
    } catch(error) {
      // A prepared checkout is required to use repository tools, not to recover a durable owner row.
      if(checkSkipReason(error)==='pinned_source_unavailable')return {
        available_checks:[],available_check_runnable:{},available_checks_error:'pinned_source_unavailable',
        ...(execution==='host'?{host_execution_available:false,host_execution_unavailable_reason:'pinned_source_unavailable'}:{}),
        host_check_availability:{execution,cause:'pinned_source_unavailable',
          owner_action:'Prepare the exact pinned revision in the assigned worker mirror before running checks.'},
      };
      if(!String(error?.message??'').includes('check metadata')) throw error;
      if(execution==='host'&&assignment.execution_scope!=='implementation') throw error;
      return {available_checks:[],available_check_runnable:{},available_checks_error:'invalid check metadata',...(execution==='host'?{host_execution_available:false,host_execution_unavailable_reason:'invalid check metadata'}:{})};
    }
  }
  // The reason this repository's manifest and lockfile cannot be prepared on the host, or null. A missing or unreadable file is not a reason, but
  // bytes that are not valid JSON are: preparation refuses them with the same code (dependencies_unsupported).
  // claim and get pass no checkout, so this reads the pinned base: a worker's later edit of the lockfile is not seen here, and run_check
  // (which prepares only a lockfile identical to the base) still refuses it with its own error.
  dependenciesUnsupported(assignment,dir,worker='dot') {
    try {
      if(dir) {
        const read=file=>readOrdinary(path.join(dir,file));
        return unsupportedDependencies(read('package.json'),read('package-lock.json'))??goModulesUnsupported(read('go.mod'),read('go.work'))??pnpmUnsupported(read);
      }
      // The pinned base commit never changes, so its verdict is memoised (most recently used 256 kept): claim and get poll often,
      // and reading and parsing a multi-megabyte lockfile each time blocks the bridge's event loop.
      const input=assignmentInput(assignment),key=`${input.github_repo}@${input.base_sha}`,memo=this.unsupportedMemo??=new Map();
      if(memo.has(key)) { const hit=memo.get(key);memo.delete(key);memo.set(key,hit);return hit; }
      const mirror=this.mirrorFor(input,worker);
      git(['-C',mirror,'cat-file','-e',`${input.base_sha}^{commit}`]); // no commit yet: throw, so a missing mirror is never memoised as "supported"
      const show=file=>{try{return git(['-C',mirror,'show',`${input.base_sha}:${file}`],{encoding:'buffer'});}catch{return null;}};
      const verdict=unsupportedDependencies(show('package.json'),show('package-lock.json'))??goModulesUnsupported(show('go.mod'),show('go.work'))??pnpmUnsupported(show);
      memo.set(key,verdict);
      while(memo.size>UNSUPPORTED_MEMO_MAX) memo.delete(memo.keys().next().value);
      return verdict;
    } catch { return null; }
  }
  // id -> what run_check runs. Best effort: a check whose definition cannot be read is listed without a summary, never withheld.
  checkDetails(assignment,repo,ids,dir,worker,selectable=[]) {
    let specs=null;
    try { specs=dir?null:this.checkMetadataFor(assignment,worker); } catch {}
    return Object.fromEntries(ids.map(id=>{
      let spec=null;try { spec=dir?detectCheck(repo,dir,id):specs?.[id]; } catch {}
      if(spec?.test_path_globs) selectable.push(id);
      return [id,spec?checkSummary(spec):'no summary available'];
    }));
  }
  checkMetadataFor(assignment,worker='dot') {
    const input=assignmentInput(assignment),mirror=this.mirrorFor(input,worker);
    return checkSpecsAt(input.github_repo,mirror,input.base_sha);
  }
  // What the bridge itself observed about one host check, and nothing more. The receipt identifies the candidate source: git's view of
  // the workspace (tracked files plus untracked files that are not ignored) for the install input, the check input and the tree after
  // the run, the diff against base, the changed paths and the definition source. `not_identified` states what it does not identify.
  buildEvidence({input,spec,origin,baseSpec,backend,baseTree,installInput,checkInput,candidateInput,inputDiff,inputDiffError,changed,installChanged,mutatedPaths,post,rawPost,postDiff,postDiffError,receipt,phase,output,outputTruncated,stops,detailArtifact,workerIgnored,evidenceMs,detailTruncated,blocker,restoredPaths=[],restoreError=null,writeScope='unrestricted',masked={paths:[],policyError:null},comparedBaseTree=baseTree,trust=TRUST.bridge}) {
    const inputSnap=checkInput||installInput||candidateInput,diffPaths=changed??inputDiff?.paths??[];
    // A withheld file the checkout lacks is not a change: the candidate is compared with the base tree minus those paths.
    const withheldLeftOut=comparedBaseTree!==baseTree?candidateInput?.omitted?.length??0:0;
    const differs=inputSnap.sha256&&comparedBaseTree?inputSnap.sha256!==comparedBaseTree:diffPaths.length>0?true:'unknown';
    const mutated=inputSnap.sha256&&(rawPost??post).sha256?inputSnap.sha256!==(rawPost??post).sha256:null;
    const source=origin.from==='owner_config'?'owner_config':origin.from==='requester_declared'?'requester_declared':baseSpec&&JSON.stringify(baseSpec)===JSON.stringify(spec)?'base':'modified';
    const omissionsIn=inputDiff?.omissions??[],omissionsPost=postDiff?.omissions??[];
    const unverified=Object.entries(stops||{}).filter(([,x])=>!x?.verified).map(([phaseName,x])=>`${phaseName} (${x?.reason??'no stop record'})`);
    const evidence={schema:3,output_redaction_version:1,execution:'host',trust,repo:input.github_repo,base_sha:input.base_sha,base_tree_sha256:baseTree,
      ...(comparedBaseTree!==baseTree?{compared_base_tree_sha256:comparedBaseTree,withheld_paths_left_out:withheldLeftOut}:{}),
      input_patch_sha256:input.input_patch?sha(input.input_patch):null,
      phase,input_phase:checkInput?'check':installInput?'install':'not_started',...(blocker?{blocker}:{}),
      input_tree_sha256:inputSnap.sha256,...(inputSnap.reason?{input_tree_unavailable:inputSnap.reason}:{}),
      install_input_tree_sha256:installInput?.sha256??null,
      ...(installInput&&checkInput?{check_input_differs_from_install_input:installInput.sha256&&checkInput.sha256?installInput.sha256!==checkInput.sha256:'unknown',install_changed_paths:preview(installChanged,PREVIEW_SHOWN)}:{}),
      input_diff_sha256:inputDiff?.sha256??null,...(inputDiffError?{input_diff_error:inputDiffError}:{}),
      candidate_differs_from_base:differs,changed_paths:preview(diffPaths,CHANGED_PATHS_SHOWN),
      diff_omissions:preview(omissionsIn,CHANGED_PATHS_SHOWN),
      definition:{check_id:spec.id,source,sha256:sha(JSON.stringify(spec)),base_sha256:baseSpec?sha(JSON.stringify(baseSpec)):null},
      argv:spec.argv,test_paths:declaredOrNamedTestPaths(spec),install_argv:spec.install_argv,timeout_ms:spec.timeout_ms,backend:{name:backend.name,version:backend.version,capabilities:backend.capabilities},
      exit_code:receipt.exit.code,timed_out:receipt.timedOut,cancelled:receipt.cancelled,
      output_sha256:sha(output),output_bytes:output.length,output_truncated:outputTruncated,sandbox_stop:stops,
      post_run_tree_sha256:post.sha256,...(rawPost&&rawPost.sha256!==post.sha256?{post_run_tree_before_restore_sha256:rawPost.sha256}:{}),write_scope:writeScope,restored_out_of_scope_paths:preview(restoredPaths,PREVIEW_SHOWN),...(restoreError?{scope_restore_error:restoreError}:{}),masked_sensitive_paths:preview(masked.paths,PREVIEW_SHOWN),...(masked.policyError?{masked_sensitive_paths_policy_error:masked.policyError}:{}),sandbox_source_exemptions:(masked.sourceExemptions||[]).map(({path,blob_sha})=>({path,blob_sha})),...(post.reason?{post_run_tree_unavailable:post.reason}:{}),tree_mutated_by_check:mutated,tree_mutated_paths:preview(mutatedPaths,PREVIEW_SHOWN),
      post_run_diff_sha256:postDiff?.sha256??null,...(postDiffError?{post_run_diff_error:postDiffError}:{}),post_run_diff_omissions:preview(omissionsPost,CHANGED_PATHS_SHOWN),
      claims:{trusted_bridge_execution:phase==='not_started'?'No phase launch was observed.':`The bridge observed the command launch, the runtime versions, backend, capabilities, exit code, timeout and output digest. ${unverified.length?`Stop NOT verified: ${unverified.join('; ')}.`:'Stop verified for every phase.'}`,source_observation:'git\'s view of the workspace at phase boundaries. It is not proof of the executed bytes and not an immutable snapshot.'},
      source_observation:inputSnap.sha256&&post.sha256&&(!installInput||checkInput)?'observed':'unavailable',
      evidence_ms:evidenceMs,detail_artifact_id:detailArtifact?.artifact_id??null,...(detailTruncated?{detail_artifact_truncated:detailTruncated}:{}),worker_written_ignored_paths:preview(workerIgnored?.paths??[],PREVIEW_SHOWN),...(workerIgnored?.unavailable?{worker_written_ignored_paths_unavailable:workerIgnored.unavailable}:{}),runtime:runtimeVersions(),not_identified:NOT_IDENTIFIED};
    const short=h=>h?h.slice(0,12):'unavailable';
    // Path names are worker-chosen data: quoted and cut, so a name never reads as part of the bridge's own sentence.
    const names=list=>list.slice(0,10).map(name=>JSON.stringify(String(name).length>120?`${String(name).slice(0,120)}...`:String(name))).join(', ');
    evidence.observed=[
      phase==='not_started'?'No phase was observed to start; the phase was not started or its launch receipt was lost.':`The bridge ran ${JSON.stringify(phase==='build'?spec.first_party_build?.argv:phase==='install'?spec.install_argv:spec.argv)} (phase ${phase}) confined by ${backend.name} v${backend.version}. The candidate source at the start of that phase had git tree ${short(inputSnap.sha256)}${inputSnap.reason?` (unavailable: ${inputSnap.reason})`:''} and a diff against base ${short(input.base_sha)} with digest ${short(inputDiff?.sha256)}.`,
      installInput&&checkInput?(evidence.check_input_differs_from_install_input===true?`The install phase changed the candidate source before the check ran: ${names(installChanged??[])}.`:evidence.check_input_differs_from_install_input===false?'The install phase left the candidate source unchanged.':''):'',
      `The envelope ended with exit code ${receipt.exit.code}${receipt.timedOut?' after the time limit':''}${receipt.cancelled?' after a cancel':''}. The output has sha256 ${short(evidence.output_sha256)}${outputTruncated?' and was cut at the output cap':''}.`,
      `The check definition (sha256 ${short(evidence.definition.sha256)}) came from ${source==='base'?'the base commit and is unchanged':source==='modified'?'the candidate source and differs from the base commit':'the owner configuration'}.`,
      masked.outputNote||'',
      differs===true?`The candidate source differs from base${diffPaths.length?` in ${diffPaths.length} path(s): ${names(diffPaths)}`:''}.`:differs===false?`The candidate source has the same git tree as base${withheldLeftOut?` without its ${withheldLeftOut} withheld file(s)`:''}.`:'Whether the candidate source differs from base is unknown.',
      omissionsIn.length||omissionsPost.length?`${omissionsIn.length+omissionsPost.length} untracked file(s) were left out of the diff${detailArtifact?(detailTruncated?`; artifact ${detailArtifact.artifact_id} holds a partial list`:`; the complete list is in artifact ${detailArtifact.artifact_id}`):''}.`:'',
      mutated?`The command changed the candidate source (git tree after the run ${short((rawPost??post).sha256)}).`:'',
      restoredPaths.length?`The bridge restored ${restoredPaths.length} path(s) outside the job's writable scope (${writeScope==='output_paths'?'output_paths':'scope_paths and output_paths'}) to their pre-run state: ${names(restoredPaths)}.`:'',
      restoreError?`Restoring paths outside the writable scope reported: ${restoreError}. workspace_result and finish refuse (scope_violation) while such paths remain changed; the job is then stuck and the owner must cancel and resubmit it.`:'',
      masked.paths.length?`${masked.paths.length} sensitive path(s) were masked (read as empty, not writable) inside the sandbox: ${names(masked.paths)}. A check that needs one of them fails.`:'',
      `Not identified: ${NOT_IDENTIFIED}`,
      'This record states only what the bridge observed. A command or definition label does not show which program the command ran; owner review of the diff stays necessary.'].filter(Boolean).join(' ');
    return evidence;
  }
  // Resolve a check's actual command, scope, paths and budget without recording a start or running host phases.
  resolveWorkspaceCheck({dir,input,a},checkId,testFiles) {
    const named=isNamedCheck(checkId)&&Array.isArray(a.assignment.checks)&&a.assignment.checks.length>0;
    const namedAuthorization=named?hostCheckAuthorization(input.github_repo,checkId,null,a.assignment):null;
    if(namedAuthorization?.refusal) return {refusal:namedAuthorization.refusal};
    let origin;
    try { origin=named?{spec:namedAuthorization.spec,from:'requester_declared'}:detectCheckWithOrigin(input.github_repo,dir,checkId); }
    catch(error) { if(error?.code==='owner_check_invalid')return {refusal:error.message}; throw error; }
    const template=origin?.spec;
    if(!template) return {unconfigured:true};
    let currentAvailable;
    try { currentAvailable=availableChecks(input.github_repo,dir); }
    catch { return {refusal:'host_check_metadata_unavailable: current check metadata cannot be read'}; }
    if(!named&&!currentAvailable.includes(checkId)) return {refusal:'host_check_not_available: this check is not in the current metadata catalog'};
    const ownerAuthorization=hostCheckAuthorization(input.github_repo,checkId,template,a.assignment);
    if((!named&&origin.from!=='owner_config')||ownerAuthorization.refusal) return {refusal:ownerAuthorization.refusal||'host_check_owner_definition_required: this check has no current owner-configured definition'};
    // A declared test path that is not in this checkout would make the command run a different set than the check promises: refuse before anything runs.
    let preDiff=null,preDiffError=null,spec;
    try{preDiff=this.diff(dir,input.base_sha);}catch(error){preDiffError=error.message;}
    try {
      const policy=template.test_path_globs?sensitivePolicyPaths():null;
      const root=template.test_path_globs?fs.realpathSync(dir):null;
      spec=selectCheckTestFiles(template,testFiles,preDiff?.paths??[],rel=>{
        if(policy.error||isSensitiveRepoPath(rel,policy.paths)||a.assignment.scope_excluded?.some(entry=>rel===entry.path||rel.startsWith(entry.path+'/'))) return false;
        const target=path.join(root,rel);
        try{return fs.lstatSync(target).isFile()&&fs.realpathSync(target)===target;}catch{return false;}
      });
    } catch(error) {return {refusal:error.message};}
    const missingTestPath=missingDeclaredTestPath(dir,spec,origin);
    if(missingTestPath) return {missingTestPath,spec};
    // The owner definition and budget authorize execution. A repository edit
    // may lower that budget, but cannot replace the owner command or raise any limit.
    let authorizedBudget,candidateBudget;
    try {
      authorizedBudget=parseHostBudget(ownerAuthorization.spec.host_budget);
      const candidateSpec=workspaceCheck(input.github_repo,dir,named?'default':checkId);
      candidateBudget=candidateSpec?.host_budget?parseHostBudget(candidateSpec.host_budget):authorizedBudget;
    } catch{return {missingBudget:'host_budget_missing: declare a valid host_budget in owner configuration'};}
    const jobBudget=Object.fromEntries(Object.entries(authorizedBudget).map(([key,value])=>[key,Math.min(value,candidateBudget[key])]));
    return {admitted:true,named,origin,template,ownerAuthorization,preDiff,preDiffError,spec:ownerAuthorization.spec.first_party_build?{...spec,first_party_build:ownerAuthorization.spec.first_party_build}:spec,jobBudget};
  }

  // run_check dedupe: a repeat call for the same claim+check on the same workspace
  // state returns the running check instead of queueing another (a retrying worker
  // once created ~30 checks). If the workspace (or test selection) changed since
  // the running check started, exactly one follow-up is queued per claim+check;
  // repeats return that same queued id. The queued row is visible via
  // workspace_result and transitions queued->running under the same id.
  activeCheckReply(requestId,claimId,subject,worker,checkId,testFiles,currentDiffSha,queueCheck,connectionId) {
    const row=this.store.db.prepare("SELECT * FROM check_jobs WHERE request_id=? AND status='running' ORDER BY started_at DESC LIMIT 1").get(requestId);
    if(!row) return null;
    const guidance='poll workspace_result for this check_run_id instead of calling run_check again';
    if(row.claim_id!==claimId||row.check_id!==checkId)
      throw new Error(`check already running (${row.id}, check_id=${row.check_id}); ${guidance}`);
    const selection=JSON.stringify(testFiles??null);
    const sameSelection=this.activeCheckSelections.has(requestId)
      ? this.activeCheckSelections.get(requestId)===selection
      : testFiles===undefined;
    const workspaceChanged=row.diff_sha256!==currentDiffSha;
    if(!workspaceChanged&&sameSelection)
      return {check_run_id:row.id,check_id:checkId,status:'running',deduplicated:true,workspace_changed:false,guidance};
    const key=[requestId,claimId,checkId].join('\0');
    const existing=this.pendingChecks.get(key)
      ?? this.store.db.prepare("SELECT id FROM check_jobs WHERE request_id=? AND claim_id=? AND check_id=? AND status='queued' ORDER BY started_at LIMIT 1").get(requestId,claimId,checkId);
    if(existing)
      return {check_run_id:existing.id,check_id:checkId,status:'queued',deduplicated:true,workspace_changed:workspaceChanged,selection_changed:!sameSelection,running_check_run_id:row.id,guidance};
    const queuedId=`check_${randomUUID()}`;
    this.store.transaction(()=>{
      this.store.assertClaim(requestId,claimId,subject,worker);
      this.store.db.prepare('INSERT INTO check_jobs(id,request_id,claim_id,check_id,diff_sha256,status,started_at,stop_verified) VALUES(?,?,?,?,?,?,?,1)')
        .run(queuedId,requestId,claimId,checkId,currentDiffSha??'unavailable','queued',new Date().toISOString());
    });
    const pending={id:queuedId,testFiles}, resume=resumeOf({subject,worker,connectionId,testFiles});
    this.pendingChecks.set(key,pending);
    const running=this.checkEffects.get(requestId);
    Promise.resolve(running).catch(()=>{}).finally(async()=>{
      if(this.pendingChecks.get(key)!==pending) return;
      this.pendingChecks.delete(key);
      if(this.restarting) { this.queueForRestart(queuedId,resume);return; }
      try {
        const result=await queueCheck(queuedId);
        // A queued check that was refused/skipped before starting must not orphan.
        this.store.db.prepare("UPDATE check_jobs SET status='failed',error=?,finished_at=? WHERE id=? AND status='queued'")
          .run(result?.error??result?.reason??'queued_check_not_started',new Date().toISOString(),queuedId);
      } catch(error) {
        if(error.code==='bridge_quiescing') { this.queueForRestart(queuedId,resume);return; }
        try{this.store.db.prepare("UPDATE check_jobs SET status='failed',error=?,finished_at=? WHERE id=? AND status='queued'").run(error.message,new Date().toISOString(),queuedId);}catch{}
      }
    });
    return {check_run_id:queuedId,check_id:checkId,status:'queued',deduplicated:false,workspace_changed:workspaceChanged,selection_changed:!sameSelection,running_check_run_id:row.id,guidance};
  }
  // The row of a check that a restart stopped, and the one that takes its place. Host receipts are bound to a run's id, so the new run
  // has its own, and the worker can already ask for it. A hand-in's own check gets none: the hand-in was not taken and starts it again.
  // Nor does a check whose preparation was not proved to have stopped: Dalan starts nothing beside it by itself.
  recordRestartInterruption({requestId,claimId,subject,worker,connectionId,checkId,checkRunId,testFiles,initiatedByFinish,finishFacts,setupStopUnproved}) {
    const waiting=this.pendingChecks.get([requestId,claimId,checkId].join('\0'));
    const sameWaiting=waiting&&JSON.stringify(waiting.testFiles??null)===JSON.stringify(testFiles??null);
    const nextId=initiatedByFinish||setupStopUnproved?null:sameWaiting?waiting.id:`check_${randomUUID()}`;
    const error=`${RESTART_INTERRUPTED}: Dalan stopped this check for a restart. It did not fail. `+
      (setupStopUnproved?'Dalan could not prove that its preparation stopped, so it does not start it again by itself. Verify that the preparation has stopped before retrying the check or hand-in.':
        nextId?`Dalan starts it again by itself as ${nextId}; poll workspace_result for that id.`:'It runs again when the job is handed in again.');
    this.store.transaction(()=>{
      // While it ran, the check held the claim, also past the end of the lease. As at every end of a check, the lease starts anew
      // before the row closes, or the next sweep would take the job.
      if(finishFacts?.host_invoked) this.store.recordSuccessfulClaimWork(requestId,claimId,subject,worker,
        connectionId??this.store.db.prepare('SELECT connection_id FROM claims WHERE request_id=? AND claim_id=?').get(requestId,claimId)?.connection_id);
      else this.store.endCheckWait(requestId,claimId,checkRunId);
      const at=new Date().toISOString();
      this.store.db.prepare("UPDATE check_jobs SET status='interrupted',error=?,finished_at=?,delegated_finish_facts=? WHERE id=?")
        .run(error,at,finishFacts?JSON.stringify(finishFacts):null,checkRunId);
      this.store.lifecycle(requestId,'check_failed','system',checkOutcome({id:checkRunId,check_id:checkId,status:'interrupted'})[1],{claim_id:claimId});
      if(nextId&&!sameWaiting) this.store.db.prepare(`INSERT INTO check_jobs(id,request_id,claim_id,check_id,diff_sha256,status,started_at,stop_verified,stop_evidence)
        SELECT ?,request_id,claim_id,check_id,diff_sha256,'queued',?,1,? FROM check_jobs WHERE id=?`)
        .run(nextId,at,JSON.stringify({resume:resumeOf({subject,worker,connectionId,testFiles})}),checkRunId);
      // The checks that waited for this one do not start by themselves either.
      if(setupStopUnproved) this.store.db.prepare("UPDATE check_jobs SET status='interrupted',error=?,finished_at=? WHERE request_id=? AND status='queued'").run(error,at,requestId);
    });
    this.resumeDue=true;
    this.reconcileHostStops(requestId);
    return {check_run_id:checkRunId,check_id:checkId,status:'interrupted',error,...(nextId?{resumed_as:nextId}:{})};
  }
  workerCheckOperation(requestId,worker,connectionId) {
    if(connectionId===undefined||typeof this.store.workspaceReads!=='function') return undefined;
    return ()=>{
      if(!this.store.workspaceReadsAvailable(worker,requestId))
        throw coded('capability_not_enabled','The current worker profile does not grant workspace access for this job.');
    };
  }
  async check(requestId,claimId,subject,checkId,worker='dot',testFiles,connectionId=undefined,responseMs=undefined,initiatedByFinish=false,finishDiff=null,queuedCheckRunId=null) {
    const authority={requestId,claimId,subject,worker,connectionId,authorizeOperation:this.workerCheckOperation(requestId,worker,connectionId)};
    // Deferred worker checks re-enter here before touching the workspace.
    if(connectionId!==undefined) assertHostCheckAuthority(this.store,authority);
    const context=this.context(requestId,claimId,subject,false,worker);
    const filtered=isFilteredHostRead(context.a.assignment);
    if(!filtered&&context.a.assignment.execution_scope!=='implementation') this.context(requestId,claimId,subject,true,worker);
    // Execution capability (design section 3): only a host job runs repository code on this host, and never without the executor.
    const execution=this.store.db.prepare('SELECT execution FROM assignments WHERE request_id=?').get(requestId).execution;
    const refuse=reason=>{
      const result=capabilityNotAvailable(execution,reason);
      const exact=initiatedByFinish&&/^[a-f0-9]{64}$/.test(finishDiff??'');
      const scope=exact?'check-input:'+finishDiff:null;
      this.store.transaction(()=>this.store.lifecycle(requestId,'check_skipped',`worker:${subject}`,
        `check_id=${checkId};${result.reason}`,{claim_id:claimId},{scope}));
      return result;
    };
    if(execution!=='host') return refuse();
    // Refuse before resolving worker-controlled check metadata or launching either phase.
    const inputForPolicy=assignmentInput(context.a.assignment);
    const prepared=context.a.assignment.scope_excluded?.length?this.ensure(requestId,claimId,subject,true,worker):null;
    const refusal=hostCheckRefusal(context.a.assignment,inputForPolicy.github_repo,checkId,null,excludedPathsAbsent(prepared?.dir,context.a.assignment));
    if(refusal) return refuse(refusal);
    const readiness=hostReadiness();
    if(!readiness.ready) return refuse(`host_execution (${readiness.reason})`);
    if(this.restarting) throw restartPending();
    if(this.activeChecks.has(requestId)) {
      const workspace=this.store.db.prepare('SELECT path,base_sha FROM workspaces WHERE request_id=?').get(requestId);
      let currentDiffSha='unavailable';
      try{ if(workspace) currentDiffSha=this.diff(workspace.path,workspace.base_sha).sha256; }catch{}
      const reply=this.activeCheckReply(requestId,claimId,subject,worker,checkId,testFiles,currentDiffSha,
        queuedId=>this.check(requestId,claimId,subject,checkId,worker,testFiles,connectionId,responseMs,initiatedByFinish,finishDiff,queuedId),connectionId);
      if(reply) return reply;
      throw new Error('check already running; poll workspace_result');
    }
    const pendingSetup=this.store.db.prepare(`SELECT 1 FROM check_jobs WHERE request_id=? AND stop_verified IS NOT 1
      AND json_extract(stop_evidence,'$.setup.verified')=0 LIMIT 1`);
    if(pendingSetup.get(requestId)) {
      this.reconcileHostStops(requestId);
      if(pendingSetup.get(requestId))return refuse('host_stop_unverified: Dalan cannot confirm that the previous preparation stopped. Wait for it to stop before retrying this check or hand-in.');
    }
    const {dir,input,claim,a}=this.ensure(requestId,claimId,subject,false,worker);
    authority.epoch=claim.epoch;
    const resolved=this.resolveWorkspaceCheck({dir,input,a},checkId,testFiles);
    if(Object.hasOwn(resolved,'refusal')) return refuse(resolved.refusal);
    if(resolved.unconfigured) { this.store.transaction(()=>this.store.lifecycle(requestId,'check_skipped',`worker:${subject}`,`check_id=${checkId};no_check_configured`,{claim_id:claimId})); return {check_id:checkId,skipped:true,reason:'no_check_configured',available_checks:availableChecks(input.github_repo,dir)}; }
    const {missingTestPath,missingBudget,spec,template,named,origin,ownerAuthorization,preDiff,preDiffError,jobBudget}=resolved;
    if(missingTestPath) {
      const error=`check_test_path_missing: ${missingTestPath}`;
      this.store.transaction(()=>this.store.lifecycle(requestId,'check_failed','system',`check_id=${checkId};blocker=${error}`,{claim_id:claimId}));
      return {check_id:checkId,status:'failed',blocker:'check_test_path_missing',error,test_paths:spec.test_paths};
    }
    if(missingBudget) return capabilityNotAvailable(execution,missingBudget);
    // The same definition resolved from the base commit alone: equal means the candidate did not change what the check is.
    let baseSpec=null;
    try{baseSpec=named?ownerAuthorization.spec:withCheckMetadata(savedWorkspaceMirror(dir,requestId),input.base_sha,base=>detectCheck(input.github_repo,base,checkId));}catch{}
    // The worker may ask again before a check that a restart stopped is started again: it is the same check, under the promised id.
    queuedCheckRunId??=this.store.db.prepare(`SELECT id,stop_evidence FROM check_jobs WHERE request_id=? AND claim_id=? AND check_id=? AND status='queued'
      AND stop_evidence IS NOT NULL ORDER BY started_at,rowid`).all(requestId,claimId,checkId)
      .find(row=>{const resume=JSON.parse(row.stop_evidence).resume;return resume&&JSON.stringify(resume.test_files??null)===JSON.stringify(testFiles??null);})?.id??null;
    const checkRunId=queuedCheckRunId??`check_${randomUUID()}`;
    // A diff that git cannot produce (an unreadable path) is recorded as unavailable; the check still runs and its row is kept.
    const diffSha=preDiff?.sha256??'unavailable';
    let baseTree=null;try{baseTree=git(['-C',dir,'rev-parse','--verify',`${input.base_sha}^{tree}`]).trim();}catch{}
    const commonDir=resolveFrom(dir,git(['-C',dir,'rev-parse','--git-common-dir']).trim());
    this.store.transaction(()=>{
      // No wait or host work is started until validation and the current-claim fence pass.
      assertHostCheckAuthority(this.store,authority);
      if(connectionId!==undefined)this.store.startHeldHandoff(requestId,claimId,subject,worker,connectionId);
      // started_at is also used with host filesystem rename time. Record a separate
      // Store-clock start for the supervised-lease window, before any host admission.
      if(queuedCheckRunId) {
        const started=this.store.db.prepare("UPDATE check_jobs SET diff_sha256=?,status='running',started_at=?,stop_verified=NULL,stop_evidence=? WHERE id=? AND request_id=? AND claim_id=? AND check_id=? AND status='queued'").run(diffSha,new Date().toISOString(),JSON.stringify({host:{verified:false,receipt_protocol:1,reason:'durable_host_admission_pending'},timeout_ms:spec.timeout_ms??null,supervised_started_ms:this.store.nowMs(),queue_wait_ms:2*CHECKER_QUEUE_LIMITS.waitMs}),checkRunId,requestId,claimId,checkId);
        if(!started.changes) throw new Error('queued check is no longer pending');
      } else this.store.db.prepare('INSERT INTO check_jobs(id,request_id,claim_id,check_id,diff_sha256,status,started_at,stop_evidence) VALUES(?,?,?,?,?,?,?,?)').run(checkRunId,requestId,claimId,checkId,diffSha,'running',new Date().toISOString(),JSON.stringify({host:{verified:false,receipt_protocol:1,reason:'durable_host_admission_pending'},timeout_ms:spec.timeout_ms??null,supervised_started_ms:this.store.nowMs(),queue_wait_ms:2*CHECKER_QUEUE_LIMITS.waitMs}));
      this.store.lifecycle(requestId,'check_started',`worker:${subject}`,`check_id=${checkId};check_run_id=${checkRunId}`,{claim_id:claimId});
    });
    // From here every mutation (apply_patch, a second check) is refused until the check ends, so the digest below is of the tree the command starts on.
    this.activeChecks.add(requestId);this.activeCheckSelections.set(requestId,JSON.stringify(testFiles??null));
    // An ordinary host check can later satisfy finish; keep observed preparation either way.
    const finishFacts={preparation:null,environment:null,host_invoked:false};
    const work=(async()=>{ let scratch=null,hostInvoked=false,hostDone=false,halted=false;
      // Once seen it stays: the host may already be stopping this run when the restart is called off.
      const haltedForRestart=()=>halted||=this.restarting&&!hostDone;
      try {
      const assertCurrentAuthority=()=>assertHostCheckAuthority(this.store,authority);
      const assertPhaseAuthority=()=>{
        if(haltedForRestart()) throw new Error(RESTART_INTERRUPTED);
        const current=assertCurrentAuthority();
        if(current.execution!=='host') throw new Error('host execution authority changed');
        const refusal=hostCheckRefusal(current.assignment,input.github_repo,checkId,template,excludedPathsAbsent(dir,current.assignment));
        if(refusal) throw new Error(refusal);
      };
      const cancelled=()=>{try { assertCurrentAuthority(); return haltedForRestart(); } catch { return true; }};
      // Observe the host candidate once. The execution copy is private and
      // deliberately not exported back into the host worktree.
      const backend=hostBackend();let evidenceMs=0;
      const timed=async fn=>{const t=Date.now();try{return await fn();}finally{evidenceMs+=Date.now()-t;}};
      fs.mkdirSync(path.join(root,'run'),{recursive:true,mode:0o700});scratch=fs.mkdtempSync(path.join(root,'run','digest-'));
      const firstSnap=await timed(()=>treeDigest(dir,scratch,a.assignment.scope_excluded?.map(entry=>entry.path)));
      assertPhaseAuthority();
      const sourceCopyDir=path.join(scratch,'source-exemptions');fs.mkdirSync(sourceCopyDir,{mode:0o700});
      const masked=sensitiveMasks(dir,input.github_repo,sourceCopyDir);
      if(filtered&&(masked.policyError||masked.paths.length||masked.sourceExemptions.length))
        throw new Error('scope_paths_read_isolation_unavailable: a filtered check must not mount any sensitive source');
      // One service reservation and one cumulative envelope cover preparation,
      // install and check. Mutations stay in the private tmpfs execution copy.
      assertPhaseAuthority();
      const preparationStarted=Date.now();
      let environment={state:'none',toolchain:null,preparedEnv:null};
      try {
        // The companion refusal comes before any setup (v3 Amendment 3 item 2), and host dependency preparation is setup too.
        // prepareEnvironment verifies it again and builds the receipt.
        verifyCompanionBinding({approved:ownerAuthorization.spec?.companion??null,baseSha:input.base_sha,readBlob:name=>baseBlob(dir,input.base_sha,name)});
        const state=await this.prepareDependencies(dir,input.base_sha,{repo:input.github_repo,checkRunId,assertAuthority:assertPhaseAuthority});
        assertPhaseAuthority();
        // The owner's setup command (Design 1 of docs/design/any-client-any-repo.md) and the toolchains outside /usr.
        environment=await this.prepareEnvironment(dir,input.base_sha,ownerAuthorization.spec,spec,{checkRunId,owner:checkOwner(this.store,requestId),repo:input.github_repo,budgets:jobBudget,maskPaths:masked.paths,
          cancelled,assertAuthority:assertPhaseAuthority});
        const combined=environment.state!=='none'?environment.state:state;
        if(finishFacts&&combined!=='none') finishFacts.preparation={state:combined,duration_ms:Math.max(0,Date.now()-preparationStarted)};
        if(finishFacts&&environment.companion) finishFacts.companion=environment.companion;
        // A named check is requester-declared (it only inherits the owner's setup/companion),
        // so its plan_digest is not an owner plan receipt and is never stored as one.
        if(!named&&environment.owner_check)finishFacts.owner_check=environment.owner_check;
      } catch(error) {
        if(finishFacts) finishFacts.preparation={state:'failed',duration_ms:Math.max(0,Date.now()-preparationStarted)};
        throw error;
      }
      assertPhaseAuthority();
      // The setup may have taken long. The check's own time in the queue counts from here.
      if(environment.state!=='none') this.store.restartCheckClock(checkRunId);
      const hosted=await this.runConfined(requestId,dir,spec.argv,{...spec,host_budget:jobBudget,maskPaths:masked.paths,sourceExemptions:masked.sourceExemptions,toolchain:environment.toolchain,preparedEnv:environment.preparedEnv,companionMount:environment.companionMount??null,changedFilesFile:writeChangedFiles(scratch,preDiff?.paths)},{checkRunId,repo:input.github_repo,checkId,expectedSpec:template,
        assertAuthority:assertPhaseAuthority,cancelled,
        onStarted:({phase})=>{
          if(phase==='check') try { assertCurrentAuthority(); this.store.recordCheckLaunchForDeadline(requestId,claimId,worker,checkRunId); }
          catch { /* A diagnostics update cannot stop an otherwise allowed check. */ }
        }});
      hostInvoked=!hosted.notStarted;
      if(finishFacts) {
        finishFacts.host_invoked=hostInvoked;
        finishFacts.environment=hosted.dependencies?{lock_sha256:hosted.dependencies.lock_sha256}:null;
      }
      this.store.recordSandboxStop(checkRunId,'host',{...(hosted.notStarted?{verified:true,reason:'host_supervisor_not_started'}:hosted.stop),receipt_protocol:1});
      // A run that ended by itself just before the stop keeps its result.
      halted=halted&&(hosted.cancelled===true||hosted.notStarted===true);
      hostDone=true;
      assertPhaseAuthority(); // Accept stop evidence above even if the operation lost authority.
      const busy=this.recordHostBudgetBusy(hosted,{requestId,claimId,checkId,checkRunId,finishFacts});
      if(busy) {
        this.reconcileHostStops(requestId);
        return busy;
      }
      const install=hosted.phases.find(p=>p.name==='install')??null;
      const build=hosted.phases.find(p=>p.name==='build')??null;
      const check=hosted.phases.find(p=>p.name==='check')??null;
      const installInput=install?firstSnap:null;
      const checkInput=check?(build?{sha256:null,reason:'private_execution_copy_after_build'}:install?{sha256:null,reason:'private_execution_copy_after_install'}:firstSnap):null;
      const inputDiff=install||build?null:preDiff,inputDiffError=build?'private_execution_copy_after_build':install?'private_execution_copy_after_install':preDiffError;
      const withheldCount=a.assignment.execution_scope==='implementation'||isFilteredHostRead(a.assignment)?a.assignment.scope_excluded?.length??0:0;
      const blocker=hostCheckBlocker(hosted,check,spec);
      const incomplete=withheldCount>0&&check&&!blocker&&!check.timedOut&&!check.cancelled&&!hosted.timedOut&&!hosted.cancelled;
      if(install) this.store.recordSandboxStop(checkRunId,'install',hosted.stop);
      if(check) this.store.recordSandboxStop(checkRunId,'check',hosted.stop);
      const receipt={...(check||build||install),exit:hosted.exit,timedOut:hosted.timedOut,cancelled:hosted.cancelled};
      const rawCombined=Buffer.concat([...(install?[Buffer.from(installNetworkNote(install,check||build)+'INSTALL\n'),install.bytes]:[]),...(build?[Buffer.from('\nBUILD\n'),build.bytes]:[]),...(check?[Buffer.from('\nCHECK\n'),check.bytes]:[])]);
      const completedPhase=check||build||install,failed=completedPhase?.exit.code!==0||completedPhase?.timedOut||completedPhase?.cancelled;
      const maskedNote=failed?maskedOutputNote(masked.paths,rawCombined.toString('utf8')):'';
      const diagnostic=Buffer.from(redactSecrets(maskedNote).text);
      const clean=Buffer.from(redactSecrets(rawCombined.toString('utf8')).text);
      const outputCap=Math.min(spec.output_bytes,hosted.budgets.output_bytes);
      const combined=diagnostic.length?Buffer.concat([clean.subarray(0,Math.max(0,outputCap-diagnostic.length)),diagnostic]):clean;
      const output=combined.subarray(0,outputCap);
      assertCurrentAuthority();

      // The host worktree did not receive the execution copy's writes. Do not
      // label host hashes as observations of that copy's phase/post-run tree.
      const post={sha256:null,reason:'private_execution_copy_not_exported'},rawPost=null;
      // No post-run diff either: the post_run_* fields stay empty instead of repeating pre-run data. The check covers the pre-run diff.
      const postDiff=null,postDiffError='private_execution_copy_not_exported';
      const checkedDiff=preDiff?.sha256??null,phase=check?'check':build?'build':install?'install':'not_started',inputSnap=checkInput||installInput||firstSnap;
      let changed=null,installChanged=null,mutatedPaths=null,comparedBaseTree=baseTree;
      await timed(async()=>{
        // The digest left out withheld files the checkout lacks: compare it with the base tree minus the same paths, so they are
        // neither a change nor named in evidence the worker reads. Unknown (null) when git cannot build that tree.
        if(baseTree&&firstSnap.omitted?.length) {
          const env={...gitEnv(),GIT_INDEX_FILE:path.join(scratch,`base-index-${randomUUID()}`),GIT_OBJECT_DIRECTORY:path.join(scratch,'objects'),GIT_ALTERNATE_OBJECT_DIRECTORIES:path.join(commonDir,'objects')};
          const read=await gitAsync2(dir,['read-tree',baseTree],env,60000);
          const removed=read.status===0?await gitAsyncInput(dir,['update-index','--force-remove','-z','--stdin'],env,Buffer.from(firstSnap.omitted.join('\0')+'\0')):read;
          const written=removed.status===0?await gitAsync2(dir,['write-tree'],env,60000):removed;
          comparedBaseTree=written.status===0?written.stdout.trim():null;
        }
        changed=await treePathsChanged(dir,scratch,commonDir,comparedBaseTree,inputSnap.sha256);
        installChanged=installInput&&checkInput?await treePathsChanged(dir,scratch,commonDir,installInput.sha256,checkInput.sha256):null;
        mutatedPaths=await treePathsChanged(dir,scratch,commonDir,inputSnap.sha256,(rawPost??post).sha256);
      });
      assertPhaseAuthority();
      const artifact=this.saveArtifact(requestId,claimId,'check-output',output);
      const workerIgnored=this.readIgnoredWritten(requestId);
      // A worker's own run_check is observed by the bridge on the worker's tree; bridge_verified stays the token of the bridge's finish check.
      const restoredPaths=[],evidenceArgs={comparedBaseTree,trust:initiatedByFinish&&!incomplete?TRUST.bridge:'bridge_observed',rawPost,restoredPaths,restoreError:null,writeScope:'private_execution_copy',masked:{...masked,outputNote:maskedNote},input,spec,workerIgnored,origin,baseSpec,backend,baseTree,installInput,checkInput,candidateInput:firstSnap,inputDiff,inputDiffError,changed,installChanged,mutatedPaths,post,postDiff,postDiffError,receipt,phase,output,stops:{...(install?{install:install.stop}:{}),...(check?{check:check.stop}:{})},outputTruncated:rawCombined.length+diagnostic.length>outputCap||hosted.truncated,evidenceMs,blocker};
      const detail=boundedDetail({changed_paths:changed??inputDiff?.paths??[],input_diff_omissions:inputDiff?.omissions??[],post_run_diff_omissions:postDiff?.omissions??[],install_changed_paths:installChanged??[],tree_mutated_paths:mutatedPaths??[],restored_out_of_scope_paths:restoredPaths,masked_sensitive_paths:masked.paths});
      const detailArtifact=detail?this.saveArtifact(requestId,claimId,'check-evidence-detail',detail):null;
      const detailParsed=detail?JSON.parse(detail.toString('utf8')):null,detailTruncated=detailParsed&&!detailParsed.complete?detailParsed.truncated:null;
      const evidence=redactOutput(this.buildEvidence({...evidenceArgs,detailArtifact,detailTruncated}));
      evidence.host_budget={dependencies:hosted.dependencies,limits:hosted.budgets,usage:hosted.usage,usage_complete:hosted.usage_complete,error:blocker,stop:hosted.stop};
      if(incomplete) evidence.inputs_withheld={count:withheldCount};
      evidence.execution_storage='private_tmpfs_copy_not_exported';
      if(build) evidence.first_party_build={state:build.exit.code===0&&!hosted.error?'rebuilt':'failed',reuse:'not_attempted',stop:build.stop};
      evidence.claims.source_observation='Host candidate observed before copying. Install/check mutations in the private execution copy are not exported or hashed by this receipt.';
      evidence.observed+=' Execution used a private tmpfs copy; phase and post-run hashes of that copy are unavailable.';
      const result={id:checkRunId,check_run_id:checkRunId,status:blocker?'failed':'completed',...(blocker?{blocker,error:blocker}:{}),request_id:requestId,claim_id:claimId,check_id:checkId,test_paths:evidence.test_paths,
        phase,exit_code:receipt.exit.code,timed_out:receipt.timedOut,cancelled:receipt.cancelled,output_artifact_id:artifact.artifact_id,
        output_sha256:artifact.sha256,diff_sha256:checkedDiff??diffSha,output_preview:previewHeadTail(redactSecrets(output.toString('utf8')).text),duration_ms:hosted.duration_ms,evidence_ms:evidenceMs,trust:evidence.trust,evidence};
      const saved=this.recordCheckResult(result,rawCombined,checkedDiff,connectionId,finishFacts,assertCurrentAuthority);
      this.reconcileHostStops(requestId);
      // Keep one byte-exact, owner-only patch for this observed check. A
      // copy/seal failure must not change what the test actually reported.
      if(!a.review&&a.assignment.execution_scope==='implementation'&&inputDiff?.patch&&inputDiff.bytes<=262144&&
        !inputDiff.omissions.length) {
        try {
          if(this.observedPatchCheck(requestId,claimId,input.base_sha,inputDiff.sha256)?.id===checkRunId&&
            !this.retainedCheckedPatch(requestId,claimId,inputDiff.sha256))
            this.saveArtifact(requestId,claimId,'patch',Buffer.from(inputDiff.patch));
        } catch { /* Without the retained exact bytes, recovery is unavailable. */ }
      }
      return saved;
    } catch(error) {
      if(error.hostInvoked) hostInvoked=true;
      if(finishFacts) finishFacts.host_invoked=hostInvoked;
      const noPlace=error.code==='host_busy'&&!error.setupStopUnproved; // the setup got no place in the queue, and its stop is proved
      if(!hostInvoked) this.store.recordSandboxStop(checkRunId,'host',{verified:true,reason:noPlace?'host_supervisor_not_started':'host_not_started',receipt_protocol:1});
      if(halted) {
        let current=true;
        try { assertHostCheckAuthority(this.store,authority); } catch { current=false; }
        if(current) return this.recordRestartInterruption({requestId,claimId,subject,worker,connectionId,checkId,checkRunId,testFiles,initiatedByFinish,finishFacts,setupStopUnproved:error.setupStopUnproved===true});
      }
      // Nothing was tested, so this is busy and not a failed check.
      if(noPlace) {
        const busy=this.recordHostBudgetBusy({check_busy:true,busy_retries:0},{requestId,claimId,checkId,checkRunId,finishFacts});
        this.reconcileHostStops(requestId);
        return busy;
      }
      this.store.transaction(()=>{
        this.store.db.prepare("UPDATE check_jobs SET status='failed',error=?,finished_at=?,delegated_finish_facts=? WHERE id=?")
          .run(error.message,new Date().toISOString(),finishFacts?JSON.stringify(finishFacts):null,checkRunId);
        this.store.lifecycle(requestId,'check_failed','system',checkOutcome({id:checkRunId,check_id:checkId,status:'failed'})[1],{claim_id:claimId});
      });
      this.reconcileHostStops(requestId);
      return {check_run_id:checkRunId,status:'failed',error:error.message,outcome:hostInvoked?'indeterminate':'not_run'};
    } finally {try{if(scratch) fs.rmSync(scratch,{recursive:true,force:true});}finally{this.activeChecks.delete(requestId);this.checkEffects.delete(requestId);this.activeCheckSelections.delete(requestId);}} })();
    this.checkEffects.set(requestId,work);
    const responseOptions=responseMs===undefined?this.checkResponseOptions:{
      ...this.checkResponseOptions,responseMs:Math.min(responseMs,this.checkResponseOptions?.responseMs??CHECK_RESPONSE_MS),
    };
    return checkResponse(work,{check_run_id:checkRunId,status:'running'},responseOptions);
  }
  // True when one of these sealed uploads is a unified diff: the same rule by which a finish finds the patch.
  holdsUploadedPatch(requestId,artifactIds) {
    const find=this.store.db.prepare("SELECT size,sha256,path FROM artifacts WHERE COALESCE(client_artifact_id,id)=? AND request_id=? AND kind='upload' AND sealed=1");
    return (artifactIds??[]).some(id=>{
      const row=find.get(id,requestId);
      if(!row||row.size<=0||row.size>UPLOADED_PATCH_MAX_BYTES) return false;
      try { const bytes=fs.readFileSync(row.path); return bytes.length===row.size&&sha(bytes)===row.sha256&&!!decodeUploadedPatch(bytes).patch; } catch { return false; }
    });
  }
  // A patch must not reach finish unchecked. When the worker finishes an implementation job on a host repository with a diff and
  // no check has run on that exact diff, the bridge runs the owner's `default` check itself and waits for it, so a check_passed or
  // check_failed event exists whether or not the worker remembered run_check. A check that cannot start or that fails leaves the
  // worker's report as it was, with a claim-bound reason when no check ran. A check still running after the bounded wait, or a
  // busy host, returns checks_pending: finish still stores the report once and records that check as not run.
  // A hosted worker often sends its change as an uploaded file instead of
  // applying it here. When the workspace has no change and the finish names
  // exactly one uploaded unified diff from this claim, apply it through the
  // same scope-checked path as apply_patch, so the bridge's checks and the
  // stored patch see the worker's change. Returns null when adoption does not
  // apply (no uploads, not an implementation claim, or the workspace already
  // has a change and names no decoded patch), {adopted:true,artifact_id} when applied, else
  // {adopted:false,reason,detail}; every attempt leaves a progress note.
  adoptUploadedPatch(requestId,claimId,subject,worker='dot',artifactIds=[],attachments=null) {
    if(!artifactIds?.length) return null;
    const a=this.store.assignmentMetadata(requestId);
    if(a.status!=='claimed'||a.review||a.assignment.execution_scope!=='implementation'||a.assignment.paged_read_scope===true) return null;
    const {dir,input}=this.ensure(requestId,claimId,subject,false,worker);
    const named=[...new Set(artifactIds)],uploads=[];
    for(const id of named) {
      const row=this.store.db.prepare("SELECT * FROM artifacts WHERE COALESCE(client_artifact_id,id)=? AND request_id=? AND claim_id=? AND kind='upload' AND sealed=1").get(id,requestId,claimId);
      if(!row||row.size<=0||row.size>UPLOADED_PATCH_MAX_BYTES) continue;
      let bytes;
      if(attachments) {
        const pinned=attachments.items.find(item=>item.row.id===row.id);
        if(!pinned||!pinned.identity)throw finishAttachmentUnavailable();
        try { bytes=inspectWorkspaceUpload(row,{expectedIdentity:pinned.identity}); }
        catch { throw finishAttachmentUnavailable(); }
      } else {
        try { bytes=fs.readFileSync(row.path); } catch { continue; }
        if(bytes.length!==row.size||sha(bytes)!==row.sha256) continue;
      }
      uploads.push({name:id,decoded:decodeUploadedPatch(bytes)});
    }
    const change=uploadedChange(uploads);
    // The reported workspace diff and a named sealed upload are independent
    // evidence. Without proving they describe the same tree, do not let a dirty
    // workspace silently win and reserve a check on the other change.
    const current=this.diff(dir,input.base_sha);
    if(current.paths.length||current.omissions?.length) {
      if(!uploads.some(({decoded})=>!decoded.series&&(decoded.patch||decoded.meant))) return null;
      if(change.patches&&this.holdsUploadedChange(dir,input.base_sha,change.patches,a.assignment,current)) return {adopted:true,artifact_id:change.names[0],already:true};
      throw patchEvidenceMismatch('the workspace already has changes and finish names a sealed patch; retry with only the intended workspace change or provide one patch from a clean workspace');
    }
    // A finish that is sent again says the same again: one note is enough. Another turn of the job gets its own.
    const note=text=>{
      if(this.store.db.prepare(`SELECT 1 FROM progress WHERE request_id=? AND worker=? AND note=? AND created_at>=
        (SELECT min(at) FROM lifecycle_events WHERE request_id=? AND claim_id=? AND type='claimed')`).get(requestId,worker,text,requestId,claimId)) return;
      this.store.db.prepare("INSERT INTO progress(request_id,note,created_at,worker,source) VALUES(?,?,?,?,'dalan')").run(requestId,text,this.store.stamp(),worker);
    };
    const notAdopted=(reason,detail)=>{
      note(`[bridge] did not apply ${detail}; checks see no uploaded change`);
      return {adopted:false,reason,detail};
    };
    if(!change) return notAdopted('no_unified_diff',`an uploaded patch: no sealed upload named at finish (${named.join(', ')}) is a usable unified diff`);
    const ids=change.names.join(', ');
    if(change.many) return notAdopted('more_than_one_patch',`an uploaded patch: more than one upload named at finish is a unified diff (${ids})`);
    const refused=reason=>notAdopted('apply_failed',`the uploaded patch ${ids}: ${redactSecrets(String(reason)).text.slice(0,300)}`);
    if(change.reason) return refused(change.reason);
    if(attachments) this.verifyFinishAttachments(attachments,{bytes:false});
    let undo;
    try { undo=this.applyUploaded(requestId,claimId,subject,change.patches,worker); }
    catch(error) { return refused(error?.message??error); }
    const adoption={adopted:true,artifact_id:change.names[0]};
    adoptedPatches.set(adoption,{requestId,undo});
    note(`[bridge] applied the uploaded patch ${ids} to the workspace before checks${change.aside?.length?`; the commits in ${change.aside.join(', ')} were not used, because one whole diff is attached too`:''}`);
    return adoption;
  }
  // Writes an uploaded change into the clean folder of its job, all of it or nothing. Returns what takes it back out.
  applyUploaded(requestId,claimId,subject,patches,worker) {
    const {dir,input,a}=this.ensure(requestId,claimId,subject,false,worker),ignored=this.ignoredWrittenFile(requestId);
    const ignoredBefore=readOrdinary(ignored);
    let undoFiles=null;
    const undo=()=>{
      if(!undoFiles()) return false;
      if(ignoredBefore===null) fs.rmSync(ignored,{force:true}); else fs.writeFileSync(ignored,ignoredBefore,{mode:0o600});
      return true;
    };
    try {
      withUploadedChange({dir,base:this.deltaBase(dir,input.base_sha),patches,assignment:a.assignment},change=>this.store.transaction(()=>{
        const current=this.store.assignmentMetadata(requestId);
        this.store.assertClaim(requestId,claimId,subject,worker);
        if(current.status!=='claimed'||current.cancelled_at) throw closedWorkspace(current,requestId,claimId);
        undoFiles=switchFiles(dir,change);
        this.noteIgnoredWritten(requestId,dir,change.entries.map(entry=>entry.path));
        const left=this.diff(dir,input.base_sha).omissions.find(item=>['too_many_untracked_files','diff_total_cap','too_large'].includes(item.reason));
        if(left) throw new Error(left.reason==='too_large'?`the result cannot carry ${left.path}: it is larger than ${UNTRACKED_FILE_CAP/2**20} MiB`
          :`the result cannot carry all of it: ${left.path} and more would be left out (${LEFT_OUT_WORDS[left.reason]}; the limit is ${UNTRACKED_FILE_COUNT} new files and ${DIFF_TOTAL_CAP/2**20} MiB)`);
      }));
    } catch(error) {
      if(undoFiles&&!undo()) throw new Error(`${error.message}. Part of it is still in the workspace: undo that before you finish again`,{cause:error});
      throw error;
    }
    return undo;
  }
  // True when the folder holds exactly this change, file for file. So it is after a finish that was cut off behind the adoption.
  holdsUploadedChange(dir,base,patches,assignment,current) {
    if(current.omissions?.length) return false;
    try {
      return withUploadedChange({dir,base:this.deltaBase(dir,base),patches,assignment},({entries})=>{
        if(JSON.stringify(entries.map(entry=>entry.path).sort())!==JSON.stringify(current.paths)) return false;
        const kept=entries.filter(entry=>entry.to),stats=entries.map(entry=>statIfPresent(path.join(dir,entry.path)));
        if(entries.some((entry,at)=>entry.to?!stats[at]?.isFile()||((stats[at].mode&0o100)!==0)!==(entry.to==='100755'):stats[at])) return false;
        const found=git(['-C',dir,'hash-object','--stdin-paths'],{input:kept.map(entry=>entry.path+'\n').join('')}).split('\n').filter(Boolean);
        return found.length===kept.length&&kept.every((entry,at)=>entry.oid===found[at]);
      });
    } catch { return false; }
  }
  // The hand-in that applied this patch was not taken. The workspace was clean before it, and the same call comes again with the same
  // upload, so every file goes back to what it was. A check at work, or a file that was changed since, stops that: then nothing is touched.
  undoAdoptedPatch(adoption) {
    const applied=adoption&&adoptedPatches.get(adoption);
    if(!applied||this.activeChecks.has(applied.requestId)) return false;
    adoptedPatches.delete(adoption);
    return applied.undo();
  }
  // The automatic check runs the job's own tests: an owner-configured test-file
  // check whose globs match a test file the change adds or edits, else 'default'.
  finishCheckChoice(repo,dir,changed,invalidOwnerChecks=new Map()) {
    const ids=availableChecks(repo,dir,invalidOwnerChecks);
    const present=file=>fs.existsSync(path.join(dir,file));
    const matches=globs=>Array.isArray(globs)&&changed.some(file=>globs.some(glob=>path.matchesGlob(file,glob))&&present(file));
    let unknownTestScope=null;
    for(const id of [...ids,...invalidOwnerChecks.keys()].sort()) {
      if(id===CHECK_BEFORE_FINISH) continue;
      const invalid=invalidOwnerChecks.get(id);
      if(invalid) {
        if(matches(invalid.test_path_globs)) return id; // Check the selected id strictly; never substitute another test for an invalid one.
        if(unknownTestScope===null&&invalid.unknown_test_scope&&changed.some(file=>isCheckTestPath(file)&&present(file))) unknownTestScope=id;
        continue;
      }
      const found=detectCheckWithOrigin(repo,dir,id);
      // Only an owner-configured check may replace the default: a check the checkout itself declares would be refused at run time.
      if(found?.from==='owner_config'&&matches(found.spec?.test_path_globs)) return id;
    }
    // Unusable selection metadata cannot justify substituting the default for a changed test.
    return unknownTestScope??(ids.includes(CHECK_BEFORE_FINISH)||invalidOwnerChecks.has(CHECK_BEFORE_FINISH)?CHECK_BEFORE_FINISH:null);
  }
  async checkBeforeFinish(requestId,claimId,subject,worker='dot',{waitMs=CHECK_BEFORE_FINISH_WAIT_MS,outcome='completed',deferPending=false,connectionId}={}) {
    const a=this.store.assignmentMetadata(requestId);
    if(a.status!=='claimed'||a.assignment.execution_scope!=='implementation'||!a.assignment.inputs?.some(input=>input.github_repo)) return null;
    // A blocked report is checked only when the worker left a change in the workspace; it never creates one.
    if(outcome!=='completed'&&!this.store.db.prepare('SELECT 1 FROM workspaces WHERE request_id=?').get(requestId)) return null;
    const authorizeOperation=this.workerCheckOperation(requestId,worker,connectionId);
    const assertWorkerPhase=()=>{
      if(connectionId!==undefined) assertHostCheckAuthority(this.store,{requestId,claimId,subject,worker,connectionId,authorizeOperation});
    };
    assertWorkerPhase();
    let diffSha=null;
    const covered=()=>this.store.db.prepare("SELECT 1 FROM check_jobs j JOIN check_runs r ON r.id=j.id WHERE j.request_id=? AND j.claim_id=? AND j.diff_sha256=? AND j.status='completed' AND r.phase='check' LIMIT 1").get(requestId,claimId,diffSha);
    const skipped=reason=>{
      this.store.transaction(()=>{
        assertWorkerPhase();
        this.store.assertClaim(requestId,claimId,subject,worker);
        const detail=redactOutput(String(reason)).slice(0,200);
        const scope=/^[a-f0-9]{64}$/.test(diffSha??'')?'check-input:'+diffSha:null;
        // A worker refusal already describes a skipped check unless a later check actually started.
        const recent=this.store.db.prepare("SELECT type,reason FROM lifecycle_events WHERE request_id=? AND claim_id=? AND (type='check_started' OR (type='check_skipped' AND substr(reason,1,9)='check_id=' AND reason NOT LIKE '%;check_busy')) ORDER BY id DESC LIMIT 1").get(requestId,claimId);
        if(recent?.type==='check_skipped') return;
        // A retried finish with a different reason must still be recorded.
        const last=this.store.db.prepare("SELECT reason FROM lifecycle_events WHERE request_id=? AND claim_id=? AND type='check_skipped' AND substr(reason,1,9)<>'check_id=' ORDER BY id DESC LIMIT 1").get(requestId,claimId);
        if(last?.reason!==detail) this.store.lifecycle(requestId,'check_skipped',`worker:${subject}`,detail,{claim_id:claimId},{scope});
      });
      return null;
    };
    try {
      // Bound only the reply wait, not the check or its host budgets. A pending reply must never reach the snapshot.
      const began=Date.now(), replyBudget=deferPending?Math.min(waitMs,CHECK_RESPONSE_MS):waitMs;
      const remaining=()=>Math.max(0,replyBudget-(Date.now()-began));
      const start=checkId=>deferPending
        ?this.check(requestId,claimId,subject,checkId,worker,undefined,connectionId,remaining(),true,diffSha)
        :this.check(requestId,claimId,subject,checkId,worker,undefined,connectionId,undefined,true,diffSha);
      const settle=async()=>{
        const work=this.checkEffects.get(requestId);
        if(!work||!this.activeChecks.has(requestId)) return;
        let timer;
        try { await Promise.race([work.catch(()=>{}),new Promise(resolve=>{timer=setTimeout(resolve,remaining());})]); } finally { clearTimeout(timer); }
        if(this.activeChecks.has(requestId)||[...this.pendingChecks.keys()].some(key=>key.startsWith(requestId+'\0'))) throw new FinishCheckPending();
      };
      // A check the worker started (any check id) must end first, whether or not the bridge would start one itself: the snapshot
      // below cannot be taken while any check runs.
      await settle();
      assertWorkerPhase();
      // Only host jobs get a bridge check; say so before materializing a worktree whose errors would hide this reason.
      if(a.execution!=='host') return skipped('execution_not_host');
      const {dir,input}=this.ensure(requestId,claimId,subject,true,worker);
      const diff=this.diff(dir,input.base_sha,this.diffFilter(a.assignment),this.diffScope(a,dir));
      // Covered means a check ran to its check phase on this diff: a job that ended in the install phase, or never completed, shows no test result.
      diffSha=diff.sha256;
      if(covered()) return null;
      if(!diff.paths.length) return skipped('no_changes');
      const invalidOwnerChecks=new Map();
      const checkId=this.finishCheckChoice(input.github_repo,dir,diff.paths,invalidOwnerChecks);
      if(!checkId) return skipped('no_default_check');
      // A busy host never started the command. Reuse the automatic attempt only
      // when its exact run (not any earlier manual or stale busy row) proves that.
      const attempt=`${requestId}:${claimId}:${diff.sha256}`;
      const recordedBusy=id=>id&&this.store.db.prepare("SELECT 1 FROM check_jobs WHERE id=? AND request_id=? AND claim_id=? AND diff_sha256=? AND status='busy' AND error='check_busy'").get(id,requestId,claimId,diff.sha256);
      const prior=this.autoChecked.get(attempt);
      if(prior?.inFlight) return {checks_pending:true,...(prior.checkRunId?{check_run_id:prior.checkRunId}:{})};
      if(prior&&!recordedBusy(prior.checkRunId)) return skipped('auto_check_already_attempted');
      const observed={inFlight:true,checkRunId:null};
      this.autoChecked.set(attempt,observed);
      const unusable=result=>result?.status==='capability_not_available'||result?.skipped;
      const deferBusy=()=>{
        this.autoChecked.delete(attempt);
        const reply={checks_pending:true,reason:'check_busy',retryable:true,
          ...(observed.checkRunId?{check_run_id:observed.checkRunId}:{})};
        if(observed.checkRunId) busyFinishAttempts.set(reply,{
          check_run_id:observed.checkRunId,base_sha:input.base_sha,diff_sha256:diffSha
        });
        return reply;
      };
      const busyAfter=async result=>{
        assertWorkerPhase();
        observed.checkRunId=result?.check_run_id??null;
        if(result?.status==='busy') return deferBusy();
        await settle();
        // The restart stopped the check of this hand-in: take nothing now, and let the worker hand in again.
        if(observed.checkRunId&&this.store.db.prepare("SELECT 1 FROM check_jobs WHERE id=? AND status='interrupted'").get(observed.checkRunId)) throw restartPending();
        assertWorkerPhase();
        // A bounded reply may have returned "running" even though its own row
        // reached busy before this finish could take a snapshot.
        return result?.status==='running'&&recordedBusy(observed.checkRunId)?deferBusy():null;
      };
      let ran=checkId, started;
      try {
        // A test-file check that cannot run falls back to the default once. Busy is not a refusal.
        try { started=await start(checkId); }
        catch(error) { if(checkId===CHECK_BEFORE_FINISH||error.code==='bridge_quiescing') throw error; started={skipped:true,reason:checkSkipReason(error)}; }
        let deferred=await busyAfter(started);
        if(deferred) return deferred;
        // Earlier host refusals can mask the invalid-definition reason. The catalog still forbids replacement.
        if(unusable(started)&&!invalidOwnerChecks.has(checkId)&&!started?.reason?.startsWith('owner_check_invalid:')&&checkId!==CHECK_BEFORE_FINISH&&availableChecks(input.github_repo,dir).includes(CHECK_BEFORE_FINISH)&&!covered()) {
          ran=CHECK_BEFORE_FINISH;
          started=await start(CHECK_BEFORE_FINISH);
          deferred=await busyAfter(started);
          if(deferred) return deferred;
        }
        if(unusable(started)) return skipped(`${ran}: ${started.reason??'refused'}`);
        return {check_id:ran,started:started?.check_run_id??null};
      } catch(error) {
        if(error.code==='bridge_quiescing') this.autoChecked.delete(attempt);
        throw error;
      } finally { observed.inFlight=false; }
    } catch(error) {
      if(error.code==='bridge_quiescing') throw error;
      if(error instanceof FinishCheckPending) {
        if(!deferPending) throw error;
        const pending=this.store.db.prepare("SELECT id FROM check_jobs WHERE request_id=? AND claim_id=? AND status IN ('running','queued') ORDER BY started_at DESC LIMIT 1").get(requestId,claimId);
        return {checks_pending:true,...(pending?{check_run_id:pending.id}:{})};
      }
      // Cleanup may throw after check() has already persisted a completed result.
      if(covered()) return null;
      return skipped(checkSkipReason(error));
    }
  }
  recordHostBudgetBusy(hosted,{requestId,claimId,checkId,checkRunId,finishFacts=null}) {
    if(hosted.check_busy!==true) return null;
    this.store.transaction(()=>{
      this.store.endCheckWait(requestId,claimId,checkRunId);
      const update=this.store.db.prepare("UPDATE check_jobs SET status='busy',error='check_busy',finished_at=?,delegated_finish_facts=? WHERE id=? AND request_id=? AND claim_id=? AND check_id=? AND status='running'")
        .run(new Date().toISOString(),finishFacts?JSON.stringify({...finishFacts,host_invoked:false}):null,checkRunId,requestId,claimId,checkId);
      if(!update.changes) {
        const prior=this.store.db.prepare("SELECT 1 FROM check_jobs WHERE id=? AND request_id=? AND claim_id=? AND check_id=? AND status='busy' AND error='check_busy'").get(checkRunId,requestId,claimId,checkId);
        if(!prior) throw new Error('check_busy_receipt_not_current');
        return;
      }
      const [type,reason]=checkOutcome({id:checkRunId,check_id:checkId,status:'busy'});
      this.store.lifecycle(requestId,type,'system',reason,{claim_id:claimId});
    });
    return withCheckBusy({id:checkRunId,check_run_id:checkRunId,request_id:requestId,claim_id:claimId,check_id:checkId,status:'busy',busy_retries:hosted.busy_retries});
  }
  // Classify original output before redacting metadata and storing the row atomically;
  // preview truncation must not discard skipped-segment metadata.
  recordCheckResult(result,output,checkedDiff=result.diff_sha256,connectionId=undefined,finishFacts=null,assertAuthority) {
    // Full plan/mount provenance exists only when this exact check phase ran, not for an install or busy host.
    // Named checks store no owner plan receipt (see check()); the projection
    // also fails closed when the result cannot name its expected base.
    const ownerCheck=finishFacts?.host_invoked===true&&!result.evidence?.inputs_withheld&&result.phase==='check'&&!isNamedCheck(result.check_id)?
      publicOwnerCheckReceipt(finishFacts.owner_check,{base:result.evidence?.base_sha}):null;
    const observed=ownerCheck?{...result,evidence:{...result.evidence,owner_check:ownerCheck}}:result;
    const saved=redactOutput(withCheckCoverage({...observed,outcome:checkRunOutcome(observed)},output.toString('utf8')));
    this.store.transaction(()=>{
      assertAuthority?.();
      const grant=this.store.db.prepare('SELECT subject,worker,connection_id FROM claims WHERE request_id=? AND claim_id=?').get(saved.request_id,saved.claim_id);if(!grant) throw new Error('invalid claim');this.store.assertClaim(saved.request_id,saved.claim_id,grant.subject,grant.worker);const current=this.store.assignmentMetadata(saved.request_id);if(current.status!=='claimed'||current.cancelled_at) throw closedWorkspace(current,saved.request_id,saved.claim_id);
      this.store.db.prepare('INSERT INTO check_runs(id,request_id,claim_id,check_id,exit_code,timed_out,output_artifact_id,output_sha256,duration_ms,created_at,diff_sha256,phase,evidence) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(saved.id,saved.request_id,saved.claim_id,saved.check_id,saved.exit_code,Number(saved.timed_out),saved.output_artifact_id,saved.output_sha256,saved.duration_ms,new Date().toISOString(),checkedDiff,saved.phase,JSON.stringify(saved.evidence));
      const [type,reason]=saved.blocker?['check_failed',`check_id=${saved.check_id};check_run_id=${saved.id};blocker=${saved.blocker}${saved.check_summary?';'+saved.check_summary:''}`]:checkOutcome(saved,saved);
      const ran=finishFacts?.host_invoked===true&&saved.phase!=='not_started';
      // Record the observed work before closing the running witness, in the same transaction.
      // Any outcome of a check that actually ran is work; refused/not-started checks stay unstamped.
      const observedWork=type==='check_passed'||ran;
      if(observedWork)
        this.store.recordSuccessfulClaimWork(saved.request_id,saved.claim_id,grant.subject,grant.worker,connectionId??grant.connection_id);
      // Keep the host timestamp for display; separately record Store time for
      // an observed completion with admission, in the same result transaction.
      const finishedMs=observedWork?this.store.nowMs():null;
      this.store.db.prepare(`UPDATE check_jobs SET status=?,error=?,output_preview=?,finished_at=?,delegated_finish_facts=?,
        stop_evidence=CASE WHEN ? IS NOT NULL AND json_valid(stop_evidence) THEN
          CASE WHEN json_type(stop_evidence,'$.admitted_at')='text'
            THEN json_set(stop_evidence,'$.progress_finished_ms',?) ELSE stop_evidence END
          ELSE stop_evidence END WHERE id=?`)
        .run(saved.status,saved.blocker??null,saved.output_preview,new Date().toISOString(),finishFacts?JSON.stringify(finishFacts):null,
          finishedMs,finishedMs,saved.id);
      this.store.lifecycle(saved.request_id,type,'system',reason,{claim_id:saved.claim_id});
    });
    return saved.evidence?.inputs_withheld?withCheckOutcome(saved):saved;
  }
  // A check looks dependencies up in the owner's prepared store by lockfile hash. When this workspace still carries the
  // pinned base commit's package.json and lockfile (the owner's trust decision: the repository and check are allowlisted),
  // an absent entry is built once here instead of failing every check with an owner-only recovery command. A changed
  // manifest or lock is the worker's own input, so it is never installed here: the check fails as before.
  async prepareDependencies(dir,baseSha,{repo=null,checkRunId=null,assertAuthority}={}) {
    const changedByJob=file=>{
      const code='dependencies_changed_by_job';
      throw Object.assign(new Error(`${code}: ${file} differs from the base commit; checks use the base commit's manifests, lockfiles, local package archives and patches`),{code});
    };
    const unchangedFromBase=(files,options,requireProof=false)=>{
      let unchanged=true;
      for(const file of files) {
        const comparison=comparePinnedDependencyInput(dir,baseSha,file,options);
        if(comparison==='changed') changedByJob(file);
        if(comparison!=='unchanged') {
          if(requireProof) {
            const code='setup_input_unverified';
            throw Object.assign(new Error(`${code}: could not verify ${file} against the pinned base commit`),{code});
          }
          unchanged=false;
        }
      }
      return unchanged;
    };
    let reused=false, prepared=false;
    const retention=bridgePreparedRetentionOptions();
    const mayEvict=()=>{
      if(!checkRunId) return false;
      // On the single service, no other check may resolve/launch during this
      // synchronous guard and rename. Also respect incomplete stop proof
      // from across a restart. This never takes a lock held by a check.
      return !this.store.db.prepare(`SELECT 1 FROM check_jobs WHERE id<>? AND
        (status='running' OR (status='interrupted' AND stop_verified IS NOT 1) OR stop_verified=0) LIMIT 1`).get(checkRunId);
    };
    const unprepared=resolve=>{
      try {
        const entry=resolve(dir);
        if(entry) {
          reused=true;
          try {rememberBridgePreparation(entry.treePath,repo,{allowInitialize:false});} catch {}
        }
        return false;
      } catch(error) {return error.code==='dependencies_unprepared';}
    };
    const prepare=async fn=>{
      assertAuthority?.();
      const entry=await fn(dir);
      assertAuthority?.();
      prepared=true;
      try {afterBridgePreparation(entry,repo,{...retention,mayEvict});}
      catch { /* a failed best-effort sweep must not fail a prepared check */ }
    };
    // Attribute edits before a resolver can treat missing or invalid inputs as unsupported. An input absent
    // from both the base and workspace isn't an edit. Keep the required-file verification before a cold install.
    const npmInputs=['package.json','package-lock.json'];
    const goInputs=['go.mod'];
    unchangedFromBase(npmInputs,{optional:true});
    unchangedFromBase(goInputs,{optional:true});
    unchangedFromBase(['pnpm-lock.yaml'],{optional:true});
    if(fs.existsSync(path.join(dir,'package-lock.json'))) {
      unchangedFromBase(['package-lock.json'],undefined,true);
      unchangedFromBase(['package.json'],{optional:true},true);
      // Derive local dependencies from the owner's verified lock, not a second working-tree read.
      // Missing proof and proved-but-unsupported bytes are different requester outcomes.
      const hasManifest=fs.existsSync(path.join(dir,'package.json'));
      let lock, manifest;
      try {
        lock=baseBlob(dir,baseSha,'package-lock.json');
        manifest=hasManifest ? baseBlob(dir,baseSha,'package.json') : null;
      } catch { /* A failed pinned read is an evidence failure, not an unsupported lock. */ }
      if(!lock || (hasManifest && !manifest)) {
        const code='setup_input_unverified';
        throw Object.assign(new Error(`${code}: could not verify npm inputs against the pinned base commit`),{code});
      }
      const classified=classifyNpmDependencies(manifest,lock);
      if(classified.kind==='unsupported') {
        const code='dependencies_unsupported';
        throw Object.assign(new Error(`${code}: ${classified.reason}`),{code});
      }
      unchangedFromBase(classified.localFiles,undefined,true);
      if(classified.kind==='npm' && unprepared(resolvePreparedNodeModules)) await prepare(prepareNodeModulesInChild);
    }
    // pnpm inputs include the files named by the lock and any patch paths in the pinned root configuration.
    if(fs.existsSync(path.join(dir,'pnpm-lock.yaml'))) {
      const unverified=name=>{
        const code='setup_input_unverified';
        throw Object.assign(new Error(`${code}: could not verify ${name} against the pinned base commit`),{code});
      };
      const pinned=name=>{ try {return baseBlob(dir,baseSha,name);} catch {unverified(name);} };
      // An edit by the job was refused above. A lock that is still missing here means the base commit could not be read.
      const lock=pinned('pnpm-lock.yaml')??unverified('pnpm-lock.yaml');
      const pnpmFiles=pnpmInputFiles(lock,pinned);
      // A matching cache identity only proves these working-tree inputs
      // match the cache; the job still has to prove agreement with its pin.
      unchangedFromBase(pnpmFiles.filter(name=>name!=='pnpm-workspace.yaml'),undefined,true);
      unchangedFromBase(['pnpm-workspace.yaml'],{optional:true},true);
      if(unprepared(resolvePreparedPnpm)) await prepare(preparePnpmInChild);
    }
    // go.sum is optional, but absence must agree in the base tree, index, and worktree.
    if(fs.existsSync(path.join(dir,'go.mod'))) {
      unchangedFromBase(goInputs,undefined,true);
      unchangedFromBase(['go.work'],{optional:true},true);
      unchangedFromBase(['go.sum'],{optional:true},true);
      if(unprepared(resolvePreparedGoModules)) await prepare(prepareGoModulesInChild);
    }
    return prepared?'prepared':reused?'reused':'none';
  }
  // A check's commands may live outside /usr (uv, cargo, a JDK): resolve them on the bridge and bind them read-only. When the owner's
  // check declares setup, the environment it builds from the base commit is prepared once per key and mounted at /cache.
  // A job that changed a setup input is refused: the environment would not match the files the check runs on.
  prepareOwnerSetup(options) { return preparePreparedEnv(options); }
  runSetupBudget(options) { return runHostBudget(options); }
  async prepareEnvironment(dir,baseSha,ownerSpec,spec,options={}) {
    const {repo=null,budgets,maskPaths=[],cancelled,assertAuthority}=options;
    // Recheck the digest before touching the base or preparing anything.
    // planDigest audit: the only caller passing a frozen digest is owner verification, with
    // frozen.checkDigests[check_id] -- fingerprint(normalizeOwnerCheck(spec) minus
    // first_party_build), exactly planDigest(normalized owner spec) here. The ordinary
    // path passes none and mints planDigest(ownerSpec) from the normalized spec.
    const frozenPlan=ownerCheckReceipt(ownerSpec,baseSha,{frozenDigest:options.planDigest});
    // The owner-approved companion is verified against the pinned base commit's bytes before any setup or toolchain lookup runs.
    const verified=verifyCompanionBinding({approved:ownerSpec?.companion??null,baseSha,readBlob:name=>baseBlob(dir,baseSha,name)});
    const companion=verified?companionReceipt(verified.receipt,ownerSpec,options.planDigest):null;
    const receipt=prepared=>frozenPlan?{owner_check:ownerCheckReceipt(ownerSpec,baseSha,{frozenDigest:options.planDigest,prepared,companion:companion??undefined})}:{};
    const companionMount=verified?prepareCompanionFile({bytes:verified.bytes,digest:verified.receipt.digest,name:verified.receipt.path,cacheDir:options.companionCacheDir}):null;
    const setup=normalizeSetup(ownerSpec?.setup);
    const toolchain=resolveBaseToolchain(dir,baseSha,[...(setup?[setup.argv[0]]:[]),...(spec.install_argv?[spec.install_argv[0]]:[]),spec.argv[0]],Boolean(setup));
    if(toolchain.missing.length) throw toolchainMissingError(toolchain.missing);
    if(toolchain.unsupported.length) throw toolchainLayoutError(toolchain.unsupported);
    const npmMount=Object.hasOwn(toolchain,'guestNpmMount')?{guestNpmMount:toolchain.guestNpmMount}:{};
    const bound=toolchain.binds.length||toolchain.pathDirs.length||Object.hasOwn(npmMount,'guestNpmMount')
      ?{binds:toolchain.binds,pathDirs:toolchain.pathDirs,...npmMount}:null;
    if(!setup) return {state:'none',toolchain:bound,preparedEnv:null,...receipt(),...(companion?{companion,companionMount}:{})};
    for(const file of setup.inputs) {
      const compared=comparePinnedDependencyInput(dir,baseSha,file,{optional:true});
      if(compared==='unchanged') continue;
      const code=compared==='changed'?'dependencies_changed_by_job':'setup_input_unverified';
      throw Object.assign(new Error(compared==='changed'
        ?`${code}: ${file} differs from the base commit; this check's environment is prepared from the base commit's ${setup.inputs.join(', ')}`
        :`${code}: could not confirm that ${file} matches the base commit; restore it to the base commit's bytes and run the check again`),{code});
    }
    const exportBase=destination=>{
      const run=spawnSync('/bin/sh',['-c','git -C "$1" archive --format=tar "$2" | tar -x -C "$3"','sh',dir,baseSha,destination],{env:gitEnv(),stdio:['ignore','ignore','pipe'],timeout:300000});
      if(run.status!==0) throw Object.assign(new Error(`dependencies_install_failed: could not copy the base commit for setup (${String(run.stderr??'').trim().slice(0,300)||run.error?.message||'exit '+run.status})`),{code:'dependencies_install_failed'});
    };
    const run=async args=>{
      assertAuthority?.();
      // The test of a finished change has no check row, but its setup leaves receipts too: they prove the stop and free the seat.
      const {checkRunId}=options, setupRunId='setup_'+(checkRunId??randomUUID());
      // Enrol before admission. Even a crash after spawning but before the reply leaves a durable guard.
      if(checkRunId)this.store.recordSandboxStop(checkRunId,'setup',{verified:false,receipt_protocol:1,reason:'setup_stop_unverified'});
      const result=await inHostSeat({owner:options.owner,memory:args.budgets?.memory_bytes,cancelled:args.cancelled,checkRunId:setupRunId,
        // The wait can be long: ask again whether this check may still run.
        run:seat=>{ try { assertAuthority?.(); } catch(error) { throw Object.assign(error,{firstJobOnly:true}); } return this.runSetupBudget({...args,seat,singleAttempt:true,checkRunId:setupRunId,receiptDir:path.join(root,'host-receipts')}); }}).catch(error=>{
        if(error?.code!=='checker_queued_cancelled') throw error;
        return {cancelled:true,notStarted:true,phases:[],stop:{verified:true,reason:'host_not_started'}};
      });
      if(checkRunId&&(result.notStarted||result.stop?.verified))
        this.store.recordSandboxStop(checkRunId,'setup',result.notStarted?{verified:true,reason:'setup_not_started'}:result.stop);
      return result;
    };
    const prepared=await this.prepareOwnerSetup({dir,setup,toolchain,repo,read:name=>baseBlob(dir,baseSha,name),budgets,exportBase,run,cancelled,masks:maskPaths,companionMount,
      companion:verified?{repo:verified.receipt.repo,path:verified.receipt.path,digest:verified.receipt.digest}:null,
      maskPaths:source=>maskPaths.filter(name=>inspectMaskEntry(source,name)!==null)});
    return {state:prepared.state,toolchain:bound,preparedEnv:{treePath:prepared.treePath},...receipt(prepared),...(companion?{companion,companionMount}:{})};
  }
  async runConfined(requestId,dir,command,spec,options={}) {
    const {checkRunId}=options;
    // Legacy/native administrative callers without a durable check identity
    // retain their existing gate; do not create a weaker proof path for them.
    if(!checkRunId)return this.runAdmittedCheck(requestId,dir,command,spec,options);
    const owner=checkOwner(this.store,requestId);
    const cancelled=options.cancelled??(()=>this.store.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(requestId)?.status!=='claimed');
    return inHostSeat({owner,memory:spec.host_budget?.memory_bytes,cancelled,checkRunId,
      run:seat=>this.runAdmittedCheck(requestId,dir,command,spec,{...options,cancelled,singleAttempt:true,seat})});
  }

  async runAdmittedCheck(requestId,dir,command,spec,{cancelled,checkRunId,repo=null,checkId=null,expectedSpec=null,executionInputSha256=null,verifyDependencyInputs,onStarted,singleAttempt=false,seat=0,assertAuthority}={}) {
    assertAuthority?.();
    // Policy is rechecked at the only launch boundary; repository metadata
    // cannot opt the operator in or bypass the whole-repository read grant.
    const refusal=hostCheckRefusal(this.store.assignmentMetadata(requestId).assignment,repo,checkId,expectedSpec,excludedPathsAbsent(dir,this.store.assignmentMetadata(requestId).assignment));
    if(refusal) throw new Error(refusal);
    if(isNamedCheck(checkId)&&Array.isArray(this.store.assignmentMetadata(requestId).assignment.checks)&&this.store.assignmentMetadata(requestId).assignment.checks.length>0) {
      const missing=missingNamedTarget(dir,expectedSpec);
      if(missing) throw new Error(`check_test_path_missing: ${missing}`);
    }
    if(expectedSpec?.test_path_globs) {
      const checkout=fs.realpathSync(dir), policy=sensitivePolicyPaths();
      const candidate=selectCheckTestFiles(expectedSpec,spec.test_paths,[],rel=>{
        if(policy.error||isSensitiveRepoPath(rel,policy.paths)) return false;
        const target=path.join(checkout,rel);
        try{return fs.lstatSync(target).isFile()&&fs.realpathSync(target)===target;}catch{return false;}
      });
      if(JSON.stringify(candidate.argv)!==JSON.stringify(command)) throw new Error('check_test_files_changed_before_launch');
    }
    const budgets=parseHostBudget(spec.host_budget);
    budgets.wall_ms=Math.min(budgets.wall_ms,spec.timeout_ms??budgets.wall_ms);
    budgets.output_bytes=Math.min(budgets.output_bytes,spec.output_bytes??budgets.output_bytes);
    if(spec.first_party_build) {
      const fresh=hostCheckAuthorization(repo,checkId,expectedSpec,this.store.assignmentMetadata(requestId).assignment);
      if(fresh.refusal||JSON.stringify(fresh.spec?.first_party_build)!==JSON.stringify(spec.first_party_build))
        throw new Error('first_party_build_authority_changed');
    }
    return runHostBudget({dir,budgets,singleAttempt,seat,verifyDependencyInputs,...(executionInputSha256?{executionInputSha256}:{}),...(checkRunId?{checkRunId,receiptDir:path.join(root,'host-receipts')}:{}),firstPartyBuild:spec.first_party_build,maskPaths:spec.maskPaths,sourceExemptions:spec.sourceExemptions,toolchain:spec.toolchain??null,preparedEnv:spec.preparedEnv??null,companionMount:spec.companionMount??null,changedFilesFile:spec.changedFilesFile??null,
      onStarted,phases:[...(spec.install_argv?[{name:'install',argv:spec.install_argv}]:[]),{name:'check',argv:command}],
      cancelled:cancelled??(()=>this.store.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(requestId)?.status!=='claimed')});
  }

  // The files a diff of this assignment may carry: null (all) for implementation, the output_paths for read-only.
  diffFilter(assignment) { return assignment.execution_scope!=='implementation'&&outputsOf(assignment).size?outputsOf(assignment):null; }
  // The scope an implementation diff must stay inside (null: unrestricted, a read-only job, which diffFilter handles, or a review: its worktree is the PR head, so its diff against base is the PR's files).
  diffScope(request,dir) { return request.assignment.execution_scope==='implementation'&&!request.review?scopeOf(request.assignment,trackedAtHead(dir)):null; }
  result(requestId,claimId,subject,worker='dot') {
    if(!this.store.mayAct(worker,requestId)) throw new Error('assignment not found');
    const a=this.store.assignmentMetadata(requestId);this.store.assertClaim(requestId,claimId,subject,worker);
    if(a.status!=='claimed'||a.cancelled_at) throw closedWorkspace(a,requestId,claimId);
    if(a.assignment.paged_read_scope===true) throw new Error('paged read scope only supports listing and reading files');
    const artifacts=this.store.db.prepare("SELECT COALESCE(client_artifact_id,id) id,size,sha256 FROM artifacts WHERE request_id=? AND claim_id=? AND kind='upload' AND sealed=1").all(requestId,claimId);
    if(!a.assignment.inputs?.some(input=>input.github_repo)) return {checks:[],artifacts:artifacts};
    const {dir,input}=this.ensure(requestId,claimId,subject,true,worker);
    // A diff git cannot produce (an unreadable path) is reported as unavailable instead of failing the whole result.
    let diff,diffError=null;try{diff=this.diff(dir,input.base_sha,this.diffFilter(a.assignment),this.diffScope(a,dir));}catch(error){if(error.outputViolation||error.scopeViolation) throw error;diffError=error.message;diff={patch:'',sha256:null,bytes:0,omissions:[],paths:[]};}
    // A check of an ended attempt ran on another worker's tree: it is not this job's evidence.
    const work=this.store.attemptWork(requestId);
    const ran=this.store.db.prepare('SELECT j.claim_id job_claim,j.id check_run_id,j.status,j.check_id,CASE WHEN j.status=\'completed\' THEN COALESCE(r.diff_sha256,j.diff_sha256) ELSE j.diff_sha256 END diff_sha256,j.error,j.output_preview,j.stop_verified,j.stop_evidence,r.phase,r.exit_code,r.timed_out,r.output_artifact_id,r.output_sha256,r.duration_ms,r.evidence FROM check_jobs j LEFT JOIN check_runs r ON r.id=j.id WHERE j.request_id=? ORDER BY j.started_at').all(requestId);
    const checks=work.rows(ran,'job_claim').map(({job_claim,...c})=>c).map(withEvidence).map(withCheckBusy).map(withCheckOutcome).map(check=>{
      // The diff the check started from is the diff_sha256 column, the one finish's covered() reads. A check with an install or build
      // phase has no input_diff_sha256 in its evidence (its check phase began on the private copy), so the evidence only vetoes a match.
      const matches=check.status!=='busy'&&diff.sha256!==null&&check.diff_sha256===diff.sha256&&(check.evidence?.input_diff_sha256??diff.sha256)===diff.sha256;
      return {...check,id:check.check_run_id,applies_to_current_diff:matches,matches_current_diff:matches};
    });
    const checks_skipped=this.store.db.prepare("SELECT reason,at FROM lifecycle_events WHERE request_id=? AND claim_id=? AND type='check_skipped' ORDER BY id").all(requestId,claimId).map(({reason,at})=>({reason:redactOutput(String(reason).replace(/^(?:diff_sha256=[a-f0-9]{64};)?(?:check_id=[^;]*;)?/,'')).slice(0,200),at}));
    // A read-only job's excluded files stay out of the diff it is shown, as read_file keeps them out of reach.
    const shown=a.assignment.execution_scope==='implementation'?{text:diff.patch,withheld:false}:withoutExcludedSections(diff.patch,a.assignment.scope_excluded,diff.omissions,diff.paths);
    // Only the binary parts are hidden; the rest of the change can be read.
    const readable=shown.text.split(/^(?=diff --git )/m).map(part=>part.replace(/^GIT binary patch\n[\s\S]*$/m,'[binary diff withheld; owner patch required]\n')).join('');
    let display=redactSecrets(readable).text;
    if(shown.withheld) display='[diff withheld: an excluded file could not be separated from it; owner patch required]';
    if(diff.patch) {
      // Ordinary hunks may start inside a PEM body. Inspect complete tracked context
      // before displaying any hunk; the owner-only patch and its digest stay intact.
      try {
        const full=git(['-C',dir,'diff',OUTSIDE_SUBMODULES,'--no-ext-diff','--no-textconv','--unified=2147483647',this.diffFilter(a.assignment)?'HEAD':this.deltaBase(dir,input.base_sha),'--']);
        // A read-only job's excluded files are never shown, so only the sections it may see are scanned.
        const scanned=a.assignment.execution_scope==='implementation'?{text:full,withheld:false}:withoutExcludedSections(full,a.assignment.scope_excluded,[],diff.paths);
        if(scanned.withheld) display='[diff withheld: an excluded file could not be separated from it; owner patch required]';
        else if(privateKeyHeader.test(scanned.text)) display='[redacted secret: diff contains private key material; owner patch required]';
      } catch { display='[diff preview unavailable: complete secret scan failed]'; }
    }
    return redactOutput({base_sha:input.base_sha,head_sha:input.head_sha||null,execution:a.execution,...(checks.some(c=>c.evidence)?{not_identified:NOT_IDENTIFIED}:{}),output_redaction_version:1,diff_sha256:diff.sha256,...(diffError?{diff_unavailable:diffError}:{}),diff_bytes:diff.bytes,diff_omissions:diff.omissions.slice(0,CHANGED_PATHS_SHOWN),diff_omissions_total:diff.omissions.length,diff_preview:display.slice(0,32768),diff_preview_applicable:false,...this.availableChecksResponse(a.assignment,dir,a.execution),checks,checks_skipped,artifacts});
  }
  snapshot(requestId,claimId,subject,worker='dot') {
    const rollback=[];
    try {return this.store.transaction(()=>this.snapshotInTransaction(requestId,claimId,subject,worker,cleanup=>rollback.push(cleanup)));}
    catch(error) {for(const cleanup of rollback)cleanup();throw error;}
  }
  verifyCommittedMaterialization(requestId,reportId,candidate) {
    // Typed failures thrown while the environment is prepared; each has its own fix in src/forge-verification.mjs.
    const OWNER_PREPARATION_REFUSALS=new Set(['companion_declaration_missing','companion_digest_mismatch','owner_plan_invalid',
      'owner_verification_config_unavailable','setup_cancelled','host_busy','verification_definition_changed']);
    const frozen=readFrozenRequirements(this.store.db,requestId);
    if(!frozen) return null;
    const canConsumeReceipts=checkIds=>{
      const current=this.store.readOwnerVerificationConfig();
      return checkIds.every(checkId=>isCheckStillPermitted(frozen,current,checkId));
    };
    const stillPermitted=checkId=>canConsumeReceipts([checkId]);
    const readTreeDigest=seal=>{
      if(seal.request_id!==requestId||seal.report_id!==reportId||seal.tree_digest!==candidate.tree_digest||
        seal.materialized_path!==candidate.materialized_path) return null;
      return recheckDelegatedCandidate(materializedCandidates,candidate).tree_digest;
    };
    return scheduleCommittedVerification(this.store,{requestId,reportId,readRequirements:()=>frozen,
      stillPermitted,canConsumeReceipts,readTreeDigest,
      runCheck:async ({check_id,run_id,materialized_path},{stillOpen})=>{
        const facts={};
        const notRun=reason=>({state:'not_run',reason,...facts});
        let halted=false;
        const haltedForRestart=()=>halted||=this.restarting;
        if(haltedForRestart()) return notRun(RESTART_INTERRUPTED);
        if(!stillOpen()) return notRun('verification_no_longer_open');
        if(!recheckDelegatedCandidate(materializedCandidates,candidate).ok) return notRun('candidate_changed');
        const job=this.store.assignmentMetadata(requestId);
        const admissionRefusal=verificationLaunchRefusal(frozen,check_id,job.execution);
        if(admissionRefusal) return notRun(admissionRefusal);
        const assignment=job.assignment;
        let originalBaseSha;
        try {originalBaseSha=assignmentInput(assignment).base_sha;}
        catch {return notRun('candidate_changed');}
        if(originalBaseSha!==candidate.base_sha)return notRun('candidate_changed');
        const authorization=hostCheckAuthorization(frozen.repo,check_id,null,assignment);
        if(authorization.refusal) return notRun('check_not_allowlisted');
        if(!stillPermitted(check_id)) return notRun('check_not_allowlisted');
        // This is an opt-in per-run attestation, not a capability claimed by
        // ordinary mutable checks on the same backend.
        const backend=hostBackend(), input=candidate.execution_input_sha256;
        if(backend.name!=='linux-bwrap-systemd'||backend.capabilities.runner_observed_evidence!=='verified'||
          typeof input!=='string'||!/^[a-f0-9]{64}$/.test(input))
          return notRun('host_immutable_snapshot_unavailable');
        const spec=authorization.spec;
        const executionRefusal=verificationLaunchRefusal(frozen,check_id,job.execution,spec);
        if(executionRefusal) return notRun(executionRefusal);
        const refusal=hostCheckRefusal(assignment,frozen.repo,check_id,spec);
        if(refusal) return notRun(ownerVerificationScopeReason(refusal,assignment));
        // What the result says about its dependencies (v3 Amendment 3 item 3) and where its output is kept.
        Object.assign(facts,{dependencies:spec.setup?VERIFICATION_DEPENDENCIES.owner_setup:VERIFICATION_DEPENDENCIES.none});
        const keepOutput=(phase,bytes,cap)=>{
          const capped=Buffer.from(bytes??[]).subarray(0,cap);
          try {
            const saved=this.saveVerificationOutput(requestId,reportId,capped);
            Object.assign(facts,{phase,output_artifact_id:saved.artifact_id,output_sha256:saved.sha256,output_tail:outputTail(capped)});
          } catch { Object.assign(facts,{phase}); } // Losing the output must not change what the check showed.
        };
        const scratch=fs.mkdtempSync(path.join(root,'candidate-check-'));
        // A refusal thrown at a launch step keeps its typed reason; any other error stays bridge_check_not_run.
        const typedRefusal=error=>{
          if(['dependencies_changed_by_job','setup_input_unverified','dependencies_unsupported'].includes(error?.code))
            return notRun('dependency_preparation_failed');
          const reason=ownerVerificationScopeReason(String(error?.message),assignment);
          if(reason==='host_execution_unavailable') throw error;
          return notRun(reason);
        };
        try {
          let mask;
          try {mask=sensitiveMasks(materialized_path,frozen.repo,scratch);} catch(error) {return typedRefusal(error);}
          const maskReason=ownerVerificationMaskReason(mask);
          if(maskReason) return notRun(maskReason);
          const cancelled=()=>haltedForRestart()||!stillOpen()||!stillPermitted(check_id)||
            readPrivateMaterializedCandidate(this.store.db,requestId)?.tree_digest!==candidate.tree_digest;
          const budgets=parseHostBudget(spec.host_budget);
          // Prepare the environment as the ordinary host check does: the owner's setup command runs on the base commit's
          // files (never the candidate's), and toolchains outside /usr are bound. Nothing from the candidate runs before this.
          let environment;
          try {
            if(!stillOpen()) return notRun('verification_no_longer_open');
            environment=await this.prepareEnvironment(materialized_path,candidate.base_sha,spec,spec,{owner:checkOwner(this.store,requestId),repo:frozen.repo,budgets,cancelled,planDigest:frozen.checkDigests[check_id]});
          } catch(error) {
            // An unproved stop of the setup counts like one of the check itself: no verdict, and no run beside it.
            if(halted&&error?.setupStopUnproved) { facts.host_stop='unverified';return notRun('host_stop_unverified'); }
            if(halted) return notRun(RESTART_INTERRUPTED);
            // Nothing launched: the sandbox could not be shown to hide the publisher credential and the owner home.
            if(String(error?.message).startsWith(CREDENTIAL_ISOLATION_UNAVAILABLE+':')) return notRun(CREDENTIAL_ISOLATION_UNAVAILABLE);
            // A typed refusal names its own cause and fix, so it is not called a setup failure (v3 Amendment 3 items 2 and 5).
            if(OWNER_PREPARATION_REFUSALS.has(error?.code)) return notRun(error.code);
            keepOutput('setup',Buffer.from(String(error?.message??error)),Math.min(spec.output_bytes??budgets.output_bytes,budgets.output_bytes));
            return notRun(/\(budget exceeded: wall\)/.test(String(error?.message))?'dependency_preparation_timed_out':'dependency_preparation_failed');
          }
          if(!recheckDelegatedCandidate(materializedCandidates,candidate).ok) return notRun('candidate_changed');
          // Stage recheck before the check effect (r091 W5): permission or the frozen definition may
          // have changed during setup; never launch on the pre-setup reading alone.
          if(!stillPermitted(check_id)) return notRun('check_not_allowlisted');
          const preLaunch=hostCheckAuthorization(frozen.repo,check_id,spec,assignment);
          if(preLaunch.refusal||!matchesFrozenDefinition(frozen,check_id,preLaunch.spec))
            return notRun('verification_definition_changed');
          let hosted;
          const changedFilesFile=writeChangedFiles(scratch,splitNames(git(['-C',materialized_path,'diff','--name-only','-z','--no-renames',candidate.base_sha,candidate.git_tree,'--'],{encoding:'buffer'})));
          // Keep launch/stop knowledge independent of whether this candidate or policy still qualifies.
          facts.host_stop='unverified';
          try {
            if(!stillOpen()) return notRun('verification_no_longer_open');
            hosted=await this.runConfined(requestId,materialized_path,spec.argv,{...spec,maskPaths:[],sourceExemptions:[],
              toolchain:environment.toolchain,preparedEnv:environment.preparedEnv,companionMount:environment.companionMount??null,changedFilesFile},{
              repo:frozen.repo,checkId:check_id,expectedSpec:spec,checkRunId:'check_'+run_id,executionInputSha256:input,cancelled,
              verifyDependencyInputs:dir=>verifyOwnerCheckDependencyInputs(dir,originalBaseSha)});
          } catch(error) {
            // Stopped in the queue: nothing ran, so the next version runs it after an update.
            if(error?.code==='checker_queued_cancelled') { delete facts.host_stop; return notRun(halted?RESTART_INTERRUPTED:'verification_cancelled'); }
            return typedRefusal(error);
          }
          if(hosted.notStarted===true||hosted.check_busy===true||hosted.error==='check_busy') delete facts.host_stop;
          else if(hosted.stop?.verified===true) facts.host_stop='verified';
          if(halted&&facts.host_stop!=='unverified'&&(hosted.cancelled===true||hosted.notStarted===true)) return notRun(RESTART_INTERRUPTED);
          const checkPhase=hosted.phases?.find(item=>item.name==='check');
          if(!hosted.notStarted&&hosted.check_busy!==true) keepOutput(checkPhase?'check':'not_started',checkPhase?.bytes??hosted.bytes,Math.min(spec.output_bytes??budgets.output_bytes,hosted.budgets?.output_bytes??budgets.output_bytes));
          if(!spec.setup&&checkPhase&&hosted.baseLockfileVerified===true) facts.dependencies=VERIFICATION_DEPENDENCIES.base_lockfile;
          if(environment.companion) facts.companion=environment.companion;
          if(environment.owner_check)facts.owner_check=environment.owner_check;
          if(!recheckDelegatedCandidate(materializedCandidates,candidate).ok) return notRun('candidate_changed');
          if(!stillPermitted(check_id)) return notRun('check_not_allowlisted');
          const current=hostCheckAuthorization(frozen.repo,check_id,spec,assignment);
          if(current.refusal||!matchesFrozenDefinition(frozen,check_id,current.spec))
            return notRun('verification_definition_changed');
          if(hosted.check_busy===true||hosted.error==='check_busy') return notRun('host_busy');
          if(!hosted.stop?.verified) return notRun('host_stop_unverified');
          if(hosted.error==='host_execution_input_mismatch'||(hosted.executionInputSha256&&hosted.executionInputSha256!==input))
            return notRun('host_execution_input_mismatch');
          if(hosted.executionInputSha256!==input) return notRun('host_immutable_snapshot_unavailable');
          const phase=hosted.phases.find(item=>item.name==='check');
          const hostedReason=verificationHostedReason(hosted,phase,spec);
          if(hostedReason) return notRun(hostedReason);
          // The host saw the command exit. That says nothing about whether any test ran (v3 W5: attested exit).
          return {state:'exited',exit_code:phase.exit.code,execution_input_sha256:input,evidence:'attested_exit',
            output:phase.bytes,toolchain:{node:runtimeVersions().node,environment_lock_sha256:hosted.dependencies?.lock_sha256??null},...facts};
        } finally {fs.rmSync(scratch,{recursive:true,force:true});}
      }});
  }


  finishVerificationNotRun(requestId,reportId,reason,disposition='failed') {
    return this.store.transaction(()=>settleVerificationWithoutRun(this.store.db,requestId,reportId,reason,this.store.stamp(),disposition));
  }
  recoverUnmaterializedVerification() {
    // A restarted service never replays a possibly executed check blindly.
    const stranded=this.store.db.prepare(`SELECT o.request_id,o.report_id,
      json_extract(d.fields,'$.candidate.state') AS candidate
      FROM delegated_result_obligations o JOIN delegated_results d USING(report_id)
      WHERE o.kind='verification' AND o.state='open' AND json_extract(o.receipt,'$.reason') IS NOT ?`).all(RESTART_INTERRUPTED);
    for(const row of stranded) {
      if(row.candidate==='materialized')
        this.finishVerificationNotRun(row.request_id,row.report_id,'verification_interrupted_unconfirmed','unresolved');
      else this.finishVerificationNotRun(row.request_id,row.report_id,'verification_materialization_interrupted');
    }
  }

  scheduleCommittedMaterialization(requestId,reportId,run=materializeDelegatedCandidateInWorker) {
    const active=this.materializationInFlight??=new Set();
    if(active.has(requestId)||this.verificationInFlight?.has(requestId)) return null;
    if(active.size>=2||this.cleanupInFlight?.has(requestId)) {
      this.finishVerificationNotRun(requestId,reportId,'verification_materialization_not_scheduled');
      return null;
    }
    active.add(requestId);
    const name='candidate-'+randomUUID().replaceAll('-','');
    const building=this.materializingCandidateNames??=new Set();
    building.add(name);
    let interrupted=false;
    return new Promise(resolve=>setImmediate(resolve)).then(async()=>{
      const row=this.store.db.prepare(`SELECT r.claim_id,r.workspace_evidence,rr.body,c.epoch,w.path
        FROM reports r JOIN assignments a USING(request_id)
        JOIN delegated_result_receipts rr ON rr.report_id=r.receipt_id AND rr.request_id=r.request_id
        JOIN claims c ON c.request_id=r.request_id AND c.claim_id=r.claim_id
        JOIN workspaces w ON w.request_id=r.request_id
        WHERE r.request_id=? AND r.receipt_id=? AND r.late=0 AND a.status='finished'`).get(requestId,reportId);
      if(!row||row.path!==path.join(worktrees,requestId)) return null;
      const sealedPatch=JSON.parse(row.body).candidate;
      // A finish that sealed no patch made no change: there is nothing for
      // the owner plan to check, which is not a materialization failure.
      if(!sealedPatch||sealedPatch==='none') return NO_CHANGE_TO_CHECK;
      const baseSha=JSON.parse(row.workspace_evidence??'null')?.base_sha;
      // One cap: materialization accepts every patch diff() can seal (DIFF_TOTAL_CAP), so no sealed
      // patch is silently left unverified solely because it falls between two different size caps.
      if(!sealedPatch?.artifact_id||!baseSha||sealedPatch.size>DIFF_TOTAL_CAP) return null;
      const mirror=savedWorkspaceMirror(row.path,requestId);
      if(!mirror) return null;
      const stored=this.artifact(sealedPatch.artifact_id,requestId);
      if(stored.row.kind!=='patch'||stored.row.claim_id!==row.claim_id||
        stored.row.origin_claim_id!==row.claim_id||stored.row.origin_epoch!==row.epoch||
        stored.row.sha256!==sealedPatch.sha256||stored.bytes.length!==sealedPatch.size) return null;
      fs.mkdirSync(materializedCandidates,{recursive:true,mode:0o700});
      let areaCoverageRevision;
      try { areaCoverageRevision=readFrozenRequirements(this.store.db,requestId)?.areaCoverage?.revision; }
      catch { /* Unavailable optional area evidence never blocks materialization. */ }
      const result=await run({root:materializedCandidates,mirror,workerWorkspace:row.path,directory_name:name,
        request_id:requestId,report_id:reportId,base_sha:baseSha,patch_sha256:sealedPatch.sha256,patch:stored.bytes,
        ...(areaCoverageRevision?{areaCoverageRevision}:{})});
      const binding=bindFinishMaterialization({request_id:requestId,report_id:reportId,claim_id:row.claim_id,epoch:row.epoch,
        base_sha:baseSha,patch_sha256:sealedPatch.sha256,...result},
        {requestId,claimId:row.claim_id,epoch:row.epoch,sealedPatch,baseSha});
      let updated=false;
      try {
        if(!binding) return null;
        updated=this.store.transaction(()=>this.store.db.prepare(`UPDATE delegated_results
          SET fields=json_set(fields,'$.candidate',json(?))
          WHERE report_id=? AND request_id=? AND json_type(fields,'$.candidate') IS NULL
            AND EXISTS(SELECT 1 FROM reports r JOIN assignments a USING(request_id)
              WHERE r.receipt_id=? AND r.request_id=? AND r.claim_id=? AND r.late=0 AND a.status='finished')`)
          .run(JSON.stringify(binding.candidate),reportId,requestId,reportId,requestId,row.claim_id).changes===1);
        if(updated&&binding.candidate.state==='materialized') {
          // Keep this candidate while proving it, without occupying a
          // materialization slot. The host owns separate check admission.
          const verifying=this.verificationInFlight??=new Set();
          verifying.add(requestId);
          active.delete(requestId);
          try { interrupted=(await this.verifyCommittedMaterialization(requestId,reportId,binding.candidate))?.interrupted===true; }
          finally { verifying.delete(requestId); }
        }
        return updated?binding.candidate:null;
      } finally {
        if(result?.candidate&&(!updated||binding?.candidate?.state!=='materialized'))
          removeDelegatedCandidate(materializedCandidates,result.candidate);
      }
    }).then(candidate=>{
      // Stopped for a restart: the result still waits for its check, which resumeInterruptedChecks starts again.
      if(interrupted) { this.resumeDue=true;return candidate; }
      this.finishVerificationNotRun(requestId,reportId,candidate===NO_CHANGE_TO_CHECK?'no_change_to_check':
        candidate?.state==='materialized'?'verification_not_settled':
          candidate?.reason==='candidate_root_ancestor_untrusted'?candidate.reason:'verification_materialization_unavailable');
      if(candidate===NO_CHANGE_TO_CHECK) return null;
      return candidate;
    }).catch(error=>{
      this.finishVerificationNotRun(requestId,reportId,'verification_interrupted');
      throw error;
    }).finally(()=>{ building.delete(name);active.delete(requestId); });
  }

  busyFinishAttempt(pending) {
    return busyFinishAttempts.get(pending)??null;
  }

  // The selected immutable rows and file generations travel across the
  // request's awaits. Unsealed staging, hidden paths and other work are never
  // eligible. Ordinary inherited seals keep their original provenance.
  pinFinishAttachments(requestId,claimId,artifactIds,{strict=false}={}) {
    const plan={requestId,claimId,artifactIds:[...new Set(artifactIds)],strict};
    try {
      const {authority,items}=this.readFinishAttachments(plan);
      const pinned={...plan,authority,items};
      this.verifyFinishAttachments(pinned);
      return pinned;
    } catch {throw finishAttachmentUnavailable();}
  }

  readFinishAttachments({requestId,claimId,artifactIds,strict}) {
    const authority=this.store.finishAttachmentAuthority(requestId,claimId);
    if(!authority||artifactIds.length>FINISH_ATTACHMENT_LIMITS.count) throw finishAttachmentUnavailable();
    const rows=this.store.assertSealedArtifacts(requestId,claimId,artifactIds);
    const uploads=rows.filter(row=>row.kind==='upload');
    if(uploads.some(row=>!Number.isSafeInteger(row.size)||row.size<0||row.size>FINISH_ATTACHMENT_LIMITS.perFileBytes)||
      uploads.reduce((total,row)=>total+row.size,0)>FINISH_ATTACHMENT_LIMITS.totalBytes) throw finishAttachmentUnavailable();
    const items=rows.map(row=>{
      let identity=null;
      if(row.kind==='upload') {
        const atOrigin=row.origin_claim_id===claimId&&row.origin_epoch===authority.epoch;
        // Inheritance is already granted by rebindClaim; retain the original
        // epoch/claim and require the historical grant still names this job.
        const inherited=!strict&&Number.isSafeInteger(row.origin_epoch)&&row.origin_epoch>0&&row.origin_epoch<authority.epoch&&
          !!this.store.db.prepare(`SELECT 1 FROM lifecycle_events WHERE request_id=? AND claim_id=? AND epoch=? AND type='claimed'`)
            .get(requestId,row.origin_claim_id,row.origin_epoch);
        if((!atOrigin&&!inherited)||!/^[a-f0-9]{64}$/.test(row.sha256??'')) throw finishAttachmentUnavailable();
        identity=workspaceArtifactIdentity(row.id,row.path);
        if(identity===null) throw finishAttachmentUnavailable();
      }
      return {row,identity,binding:JSON.stringify([row.id,row.request_id,row.claim_id,row.kind,row.client_artifact_id,
        row.path,row.size,row.sha256,row.origin_claim_id,row.origin_epoch,row.retention_until])};
    });
    // A protocol job's own finish moves its command revision before the evidence is captured; the transaction that owns that
    // move compares the revision itself, so the pinned authority here keeps every other fact.
    const {revision,...withoutRevision}=authority;
    return {authority:JSON.stringify(strict?withoutRevision:authority),items};
  }

  verifyFinishAttachments(plan,{bytes=true}={}) {
    try {
      const {authority,items}=this.readFinishAttachments(plan);
      if(authority!==plan.authority||items.length!==plan.items.length) throw finishAttachmentUnavailable();
      for(let i=0;i<items.length;i++) {
        const current=items[i], pinned=plan.items[i];
        if(current.binding!==pinned.binding||current.identity!==pinned.identity) throw finishAttachmentUnavailable();
        if(bytes&&current.row.kind==='upload') inspectWorkspaceUpload(current.row,{expectedIdentity:pinned.identity});
      }
      // The first named file may have changed while a later one was being read.
      if(bytes) this.verifyFinishAttachments(plan,{bytes:false});
    } catch {throw finishAttachmentUnavailable();}
  }

  captureFinishAttachments(plan,capture) {
    if(!this.store.db.isTransaction)throw new Error('finish attachment capture requires a caller-owned transaction');
    this.verifyFinishAttachments(plan,{bytes:false});
    const result=capture();
    this.verifyFinishAttachments(plan);
    // Only uploads currently have pinned byte generations; other declared
    // artifacts retain the existing sealed row-binding check.
    return {...result,[FINISH_ATTACHMENT_COMMIT_FENCE]:()=>{
      if(!this.store.db.isTransaction)throw new Error('finish attachment verification requires a caller-owned transaction');
      this.verifyFinishAttachments(plan,{bytes:false});
    }};
  }

  snapshotBusyFinishInTransaction(requestId,claimId,subject,worker,artifactIds,attempt,onRollback,attachments=null) {
    const refuse=()=>Object.assign(coded('busy_finish_intake_fenced','The busy check is not a proved no-start for this exact finish.'),{code:'busy_finish_intake_fenced'});
    if(this.activeChecks.has(requestId)||!canAcceptBusyFinish(this.store.db,{
      requestId,claimId,checkRunId:attempt.check_run_id,diffSha:attempt.diff_sha256
    })) throw refuse();
    const plan=attachments??(artifactIds.length?this.pinFinishAttachments(requestId,claimId,artifactIds):null);
    const capture=()=>this.snapshotInTransaction(requestId,claimId,subject,worker,onRollback);
    const captured=plan?this.captureFinishAttachments(plan,capture):capture();
    if(!captured||captured.base_sha!==attempt.base_sha||captured.diff_sha256!==attempt.diff_sha256||
      captured.patch_artifact?.sha256!==attempt.diff_sha256) throw refuse();
    return captured;
  }

  // Intake never waits on host readiness (v3 W5.3 item 2). A check runs on a
  // private copy and refuses worktree mutations while it runs, so this capture
  // reads the same generation the check started on. The check itself is not
  // evidence here: the result names it not run, and its grant ends at intake.
  snapshotPendingFinishInTransaction(requestId,claimId,subject,worker,onRollback) {
    return this.snapshotInTransaction(requestId,claimId,subject,worker,onRollback,{whileCheckRuns:true});
  }

  snapshotInTransaction(requestId,claimId,subject,worker,onRollback,{whileCheckRuns=false}={}) {
    if(!this.store.db.isTransaction)throw new Error('snapshot requires a caller-owned transaction');
    if(this.activeChecks.has(requestId)&&!whileCheckRuns)throw new Error('check still running');
    const row=this.store.db.prepare('SELECT * FROM workspaces WHERE request_id=?').get(requestId);
    if(!row||!attemptWork(this.store.db,requestId).has(row.claim_id))return null;
    const result=this.result(requestId,claimId,subject,worker),request=this.store.assignmentMetadata(requestId);
    const diff=this.diff(row.path,result.base_sha,this.diffFilter(request.assignment),this.diffScope(request,row.path));
    if(result.diff_sha256!==diff.sha256||result.diff_bytes!==diff.bytes)
      throw patchEvidenceMismatch('the workspace diff changed before the finish snapshot could seal it');
    const replay=this.store.db.prepare('SELECT * FROM checked_patch_reapplications WHERE request_id=? AND claim_id=?').get(requestId,claimId);
    const match=replay&&replay.base_sha===result.base_sha&&replay.base_sha===row.base_sha&&
      replay.diff_sha256===diff.sha256&&!diff.omissions.length&&
      this.observedPatchCheck(requestId,claimId,replay.base_sha,replay.diff_sha256)?.id===replay.check_run_id;
    const retained=match?this.retainedCheckedPatch(requestId,claimId,diff.sha256,replay.artifact_id):null;
    const patch=retained??this.saveArtifactInTransaction(requestId,claimId,'patch',Buffer.from(diff.patch),`art_${randomUUID()}`,onRollback);
    const checked=retained?{checked_patch_reapplication:{state:'verified_patch_reapplication_rejected',base_sha:replay.base_sha,
      diff_sha256:replay.diff_sha256,check_run_id:replay.check_run_id,artifact_id:retained.artifact_id}}:{};
    // For a bound job the bridge, not the worker, builds the result envelope from this sealed delta.
    const envelope=row.input_commit&&this.store.localAttachmentResults
      ?{[LOCAL_ATTACHMENT_ENVELOPE]:this.store.localAttachmentResults.envelope({work:requestId,repoDir:row.path,delta:patch})}:{};
    return {...result,artifacts:this.store.sealedUploads(requestId),patch_artifact:patch,...checked,...envelope};
  }
  chunk(requestId,claimId,subject,id,offset,base64,final=false,expected,worker='dot',onMutation=null,connectionId=undefined) {
    return this.store.transaction(()=>this.chunkInTransaction(requestId,claimId,subject,id,offset,base64,final,expected,worker,onMutation,connectionId));
  }
  chunkInTransaction(requestId,claimId,subject,id,offset,base64,final=false,expected,worker='dot',onMutation=null,connectionId=undefined) {
    if(!this.store.db.isTransaction) throw new Error('chunk requires a caller-owned transaction');
    if(onMutation!==null&&typeof onMutation!=='function') throw new Error('invalid native upload callback');
    if(!this.store.mayAct(worker,requestId)) throw new Error('assignment not found');
    const a=this.store.assignmentMetadata(requestId);const liveClaim=this.store.assertClaim(requestId,claimId,subject,worker);
    if(a.status!=='claimed'||a.cancelled_at) throw closedWorkspace(a,requestId,claimId);
    if(a.assignment.paged_read_scope===true) throw new Error('paged read scope does not support artifacts');
    if(typeof id!=='string'||!/^art_[a-zA-Z0-9_-]{8,128}$/.test(id)) throw new Error('invalid artifact_id: must match art_ followed by 8 to 128 letters, digits, _ or -');
    if(!Number.isInteger(offset)||offset<0) throw new Error('invalid offset: must be a whole number, 0 or more, equal to the bytes stored so far');
    if(typeof base64!=='string') throw new Error('invalid data_base64: must be a string (an empty string is allowed)');
    if(!/^([A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(base64)) throw new Error('invalid data_base64: must be standard padded base64 (A-Z a-z 0-9 + /) without line breaks or white space');
    const bytes=Buffer.from(base64,'base64');
    if(bytes.length>65536) throw new Error('chunk too large');
    const current=this.store.assignmentMetadata(requestId);this.store.assertClaim(requestId,claimId,subject,worker);if(current.status!=='claimed'||current.cancelled_at) throw closedWorkspace(current,requestId,claimId);
    let row=this.store.db.prepare("SELECT * FROM artifacts WHERE request_id=? AND COALESCE(client_artifact_id,id)=? AND kind='upload'").get(requestId,id);
    const previous=row?{...row}:null;
    const publishMutation=(duplicate,verifiedBytes)=>{
      if(!onMutation) return;
      const native=this.store.db.prepare('SELECT * FROM artifacts WHERE id=?').get(row.id);
      const actual=verifiedBytes;
      if(actual.length!==native.size) throw new Error('artifact integrity failure');
      const result=onMutation({row:native,duplicate,offset,chunkSize:bytes.length,chunkSha256:sha(actual.subarray(offset,offset+bytes.length)),size:actual.length,sha256:sha(actual),reference:native.id});
      if(result&&typeof result.then==='function') throw new Error('async native upload callback forbidden');
    };
    if(row&&row.claim_id!==claimId) throw new Error('artifact binding mismatch');
    if(row?.sealed) {
      if(!final||typeof expected!=='string'||expected.toLowerCase()!==row.sha256||offset+bytes.length!==row.size)
        throw new Error('artifact sealed');
      // A matching tail is not proof that the complete sealed artifact survived.
      const actual=readSealedArtifact(artifacts,row,8*1024*1024);
      if(!actual.subarray(offset).equals(bytes)) throw new Error('artifact sealed');
      publishMutation(true,actual);
      return {artifact_id:id,offset:row.size,sealed:true,sha256:row.sha256};
    }
    const retiring=this.store.db.prepare('SELECT 1 FROM workspace_artifact_retirements WHERE artifact_id=? OR path=? LIMIT 1');
    const assertNotRetiring=(artifact,file)=>{
      if(retiring.get(artifact,file)) throw coded('upload_generation_retiring','This upload name is still reserved by artifact retirement.');
    };
    if(!row) {
      if(offset!==0) throw new Error('wrong upload offset');
      requireUploadStageCapacity(this.store.db,requestId,subject,1,bytes.length);
      const globalId=uploadedArtifactId(requestId,claimId,id);
      if(this.store.db.prepare('SELECT 1 FROM artifacts WHERE id=?').get(globalId)) throw new Error('artifact id collision');
      const file=path.join(artifacts,globalId);
      // This write transaction also fences the cleanup writer. Only give a
      // deterministic upload name new authority outside an existing retirement.
      assertNotRetiring(globalId,file);
      this.store.db.prepare('INSERT INTO artifacts(id,request_id,claim_id,kind,path,size,sealed,created_at,retention_until,client_artifact_id,origin_claim_id,origin_epoch) VALUES(?,?,?,?,?,?,0,?,?,?,?,(SELECT epoch FROM claims WHERE request_id=?))')
        .run(globalId,requestId,claimId,'upload',file,0,new Date().toISOString(),this.retention(requestId),id,claimId,requestId);
      row=this.store.db.prepare('SELECT * FROM artifacts WHERE id=?').get(globalId);
    }
    if(!row.sealed) {
      // An interrupted historical overlap must not restart a mutable upload.
      if(previous) assertNotRetiring(row.id,row.path);
      const owner=this.store.db.prepare('SELECT principal FROM workspace_upload_stage_owners WHERE artifact_id=?').get(row.id);
      if(owner&&owner.principal!==subject) throw coded('upload_stage_principal_mismatch','This staged upload belongs to a different principal.');
      if(previous&&offset===row.size) requireUploadStageCapacity(this.store.db,requestId,subject,0,bytes.length);
      // Bind old stages only after the exact current claim check above;
      // once bound, requeue/restart cannot move the existing owner charge.
      if(!owner) this.store.db.prepare('INSERT INTO workspace_upload_stage_owners(artifact_id,principal) VALUES(?,?)').run(row.id,subject);
    }
    if(row.path!==path.join(artifacts,row.id)||!/^art_[A-Za-z0-9_-]{8,128}$/.test(row.id))throw new Error('artifact integrity failure');
    const bound=this.store.db.prepare('SELECT file_identity,prefix_sha256 FROM workspace_upload_stage_files WHERE artifact_id=?').get(row.id);
    const workspaceFd=openAnchoredDirectory(root);
    let rootFd;
    try {rootFd=openAnchoredChild(workspaceFd,'artifacts',{directory:true});}
    catch(error) {fs.closeSync(workspaceFd);throw error;}
    const closeRoot=()=>{try{fs.closeSync(rootFd);}finally{fs.closeSync(workspaceFd);}};
    let fd,created=false,size;
    try {
      const {O_RDWR,O_CREAT,O_EXCL}=fs.constants;
      if(bound)fd=openAnchoredChild(rootFd,row.id,{access:O_RDWR});
      else {
        if(row.size!==0)throw new Error('upload generation is unavailable; restart with a new artifact ID');
        // A legacy or unindexed existing name cannot supply generation proof.
        try {fd=openAnchoredChild(rootFd,row.id,{access:O_RDWR|O_CREAT|O_EXCL});}
        catch(error){if(error.code==='EEXIST')throw new Error('upload generation is unavailable; restart with a new artifact ID');throw error;}
        created=true;
      }
      this.store.onArtifactTransactionEnd(state=>{
        try {
          if(created&&state==='rolling_back'&&sameFileAt(fd,rootFd,row.id)){
            fs.unlinkSync(descriptorPath(rootFd,row.id));
            fs.fsyncSync(rootFd);
          }
        } finally {try{fs.closeSync(fd);}finally{closeRoot();}}
      });
    } catch(error) {try{if(fd!==undefined)fs.closeSync(fd);}finally{closeRoot();}throw error;}
    const before=fs.fstatSync(fd,{bigint:true}), identity=fileIdentity(before);
    if(!sameFileAt(fd,rootFd,row.id)||(bound&&bound.file_identity!==identity))throw new Error('artifact generation changed');
    const limit=8*1024*1024,actual=Number(before.size);
    if(actual>limit)throw new Error('artifact too large');
    if(actual<row.size)throw new Error('upload file truncated');
    if(bound&&sha(readExactAt(fd,row.size))!==bound.prefix_sha256)throw new Error('artifact generation changed');
    const append=(start,skip=0)=>{
      for(let n=skip;n<bytes.length;) {
        const wrote=fs.writeSync(fd,bytes,n,bytes.length-n,start+n);
        if(!wrote)throw new Error('failed to write upload');
        n+=wrote;
      }
      fs.fsyncSync(fd);
    };
    if(actual>row.size) {
      const partial=actual-row.size;
      if(row.size+bytes.length>limit)throw new Error('artifact too large');
      if(offset!==row.size||partial>bytes.length||!readExactAt(fd,partial,offset).equals(bytes.subarray(0,partial)))
        throw new Error('interrupted upload differs; operator repair required');
      if(partial<bytes.length)append(offset,partial);
      // A complete matching suffix may be left by a write whose fsync failed.
      // A nonfinal acknowledgment must not advance the committed prefix until
      // that same, already bound descriptor has proved its durability.
      else if(!final)fs.fsyncSync(fd);
      this.store.db.prepare('UPDATE artifacts SET size=? WHERE id=?').run(row.size+bytes.length,row.id);
    } else if(offset<row.size) {
      if(offset+bytes.length>row.size||!readExactAt(fd,bytes.length,offset).equals(bytes))throw new Error('conflicting chunk retry');
    } else if(offset===row.size) {
      if(row.size+bytes.length>limit)throw new Error('artifact too large');
      append(offset);
      this.store.db.prepare('UPDATE artifacts SET size=? WHERE id=?').run(row.size+bytes.length,row.id);
    } else throw new Error('wrong upload offset');
    const after=fs.fstatSync(fd,{bigint:true});
    size=Number(after.size);
    const storedSize=this.store.db.prepare('SELECT size FROM artifacts WHERE id=?').get(row.id).size;
    if(size!==storedSize||size>limit||!sameFileAt(fd,rootFd,row.id))throw new Error('artifact generation changed');
    const verifiedBytes=readExactAt(fd,size);
    const verified=fs.fstatSync(fd,{bigint:true});
    if(after.size!==verified.size||after.mtimeNs!==verified.mtimeNs||after.ctimeNs!==verified.ctimeNs||!sameFileAt(fd,rootFd,row.id)||
        bound&&sha(verifiedBytes.subarray(0,row.size))!==bound.prefix_sha256)
      throw new Error('artifact generation changed');
    const digest=sha(verifiedBytes);
    if(final) {
      if(typeof expected!=='string'||!expected)throw new Error('final chunk needs sha256: the 64 hex digits of the whole file');
      expected=expected.toLowerCase();
      if(digest!==expected)throw new Error('artifact digest mismatch');
      fs.fsyncSync(fd);fs.fsyncSync(rootFd);fs.fsyncSync(workspaceFd);
      const synced=fs.fstatSync(fd,{bigint:true});
      if(synced.size!==verified.size||synced.mtimeNs!==verified.mtimeNs||synced.ctimeNs!==verified.ctimeNs||
        !sameFileAt(fd,rootFd,row.id))throw new Error('artifact generation changed');
      this.store.db.prepare('UPDATE artifacts SET sha256=?,sealed=1 WHERE id=?').run(expected,row.id);
      this.store.db.prepare('DELETE FROM workspace_upload_stage_owners WHERE artifact_id=?').run(row.id);
      this.store.db.prepare('DELETE FROM workspace_upload_stage_files WHERE artifact_id=?').run(row.id);
      artifactReadyEvent(this.store.db,requestId,liveClaim,{artifact_id:row.id,sha256:expected,size,revision:this.store.protocolRevision(requestId)},this.store.stamp());
    } else this.store.db.prepare(`INSERT INTO workspace_upload_stage_files(artifact_id,file_identity,prefix_sha256) VALUES(?,?,?)
      ON CONFLICT(artifact_id) DO UPDATE SET prefix_sha256=excluded.prefix_sha256`).run(row.id,identity,digest);
    publishMutation(!!previous&&previous.size===size&&!!previous.sealed===final,verifiedBytes);
    if(connectionId!==undefined) {
      // Start only after accepted bytes (or the first nonempty seal), not a repeated or invalid upload.
      if(size>(previous?.size??0)||(final&&size>0))this.store.startHeldHandoff(requestId,claimId,subject,worker,connectionId);
      if(final&&size>0)this.store.recordSuccessfulClaimWork(requestId,claimId,subject,worker,connectionId);
    }
    return {artifact_id:id,offset:size,sealed:final,sha256:final?expected:null};
  }
  artifact(id,requestId) { this.store.assertProtocolAvailable(requestId);const row=this.store.db.prepare('SELECT * FROM artifacts WHERE id=? AND request_id=? AND sealed=1').get(id,requestId);if(!row) throw new Error('artifact not found');const bytes=readSealedArtifact(artifacts,row,['patch','set-aside-patch'].includes(row.kind)?SEALED_PATCH_MAX_BYTES:8*1024*1024);return {row,bytes}; }
}
