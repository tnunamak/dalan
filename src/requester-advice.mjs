import {SUCCESSOR_CAPACITY_FULL,safeSuccessorCapacityRefusal} from './w4-successor-capacity.mjs';
import { ownerActionProblem } from './owner-http-problems.mjs';
import { secretContentRule } from './redaction.mjs';
import { STATED_MINUTES_TOO_LONG, otherWorkers } from './stated-minutes.mjs';
import { acceptabilityOf, withAcceptability } from './refusal-acceptability.mjs';
import { safeHiddenLabel, taskHiddenFix, taskHiddenMessage } from './hidden-text.mjs';

export const HOST_CHECK_SCOPE_FIX = 'For a tested change with a narrow scope, ask the owner to set check_read_scope "repository" for this repository in checks.json; its checks then read the whole repository. Or set scope_paths to ["."] and name the allowed edits in the brief. Do not switch to --execution worker or none to get past this: neither runs the owner\'s checks.';
// Safe requester presentation, not a grant or proof that a mutation did not run.
// Reconstruct text from closed codes; never copy upstream strings, paths or payloads.
const facts = new Map(Object.entries({
  note_too_large:['admission','The note is over its size limit.','Shorten the note and send it again.'],
  output_paths_in_review:['admission','A review changes no files, so it takes no output_paths.','Leave out output_paths. If your user wants new files written, ask them whether this should be a change job instead of a review.'],
  output_paths_with_patch:['admission','output_paths cannot be combined with an input patch.','Ask your user which they want: the patch as its own job without output_paths, or their work pushed to the repository and named as head_sha.'],
  output_path_sensitive:['admission','An output path is in a protected location.','Ask your user for another place for the new file, or ask your user whether to go without it.'],
  output_path_taken:['admission','An output path already exists at the pinned revision.','Ask your user whether that existing file may be changed (then name it in scope_paths), or which new file name to use.'],
  symlink_in_scope:['admission','The scope holds a symbolic link.','Ask your user whether the job may name the real files behind the link, or ask your user whether to go without it.'],
  invalid_input_patch:['admission','The input patch is incomplete.','Send a complete `git diff` as input_patch.'],
  unknown_override:['admission','A sensitive scope override names no exception of the owner\'s submission policy.','Use the exception ID your user gave from that policy, or ask your user whether to go without it.'],
  context_too_large:['admission','The selected local text is too large.','Select a smaller Markdown or text file.'],
  refused:['admission','The bridge refused the assignment as written and has no code for the reason.','This send was declined. Compare each field with the tool schema, then look at `dalan status`.'],
  invalid_named_check:['admission','A named check in the job is not written correctly.','Write each named check as the tool schema shows it. If it cannot be written that way, ask your user whether to go without it.'],
  scope_representation_limit:['admission','The repository is too large to send with its sensitive files left out.','Name the files or directories the job needs in scope_paths.'],
  invalid_submit_controls:['admission','A submit option has a value that is not accepted.','Compare execution, worker, priority_class, requirements and minutes with the tool schema.'],
  invalid_attempt_controls:['admission','assignment.attempts is not accepted.','Leave out assignment.attempts, or give only pin (a worker name) and opt_out (true or false).'],
  work_contract_version_unsupported:['admission','This Dalan does not support the work contract version that was sent.','Leave out the work contract version, or update the Dalan plugin and the bridge together.'],
  return_mode_unsupported:['admission','That return mode is not supported for this job.','Ask your user whether the result may go to their inbox instead; then leave the return mode out.'],
  return_mode_invalid:['admission','That return mode is not supported for this job.','Ask your user whether the result may go to their inbox instead; then leave the return mode out.'],
  return_mode_requires_native_tasks:['admission','That return mode needs a client with MCP Tasks.','Ask your user whether the result may go to their inbox instead; then leave the return mode out.'],
  return_mode_conflict:['admission','The return mode does not agree with where the result was asked to go.','Ask your user whether the result may go to their inbox instead; then leave the return mode out.'],
  worker_push_invalid:['admission','worker_push must be true or false.','Set worker_push to true or false, or leave it out.'],
  worker_push_not_requester:['admission','Only the sender of this job may ask for worker push.','Only the sender of the job can ask for it. Tell your user, and ask your user whether to go without it: you then get the patch back.'],
  worker_push_not_owner:['admission','Only the owner may ask for worker push on this job.','Only the owner of this Dalan can ask for it. Tell your user, and ask your user whether to go without it: you then get the patch back.'],
  worker_push_changed:['admission','This request ID was already used with another worker_push value.','Use the value of the first send, or send the job under a new request_id.'],
  worker_push_misplaced:['admission','worker_push is in the wrong place.','Put worker_push at the top level of the tool call.'],
  worker_push_route_unsupported:['admission','Worker push is not available for this kind of job.','Ask your user whether to go without it: you then get the patch back.'],
  work_offer_conflict:['admission','A different job already has this request ID.','Recover the first job by its ID, or send this one under a new request_id.'],
  patch_artifact_mismatch:['admission','The patch that was sent does not match the named stored patch.','Read the stored patch again and send its exact ID and digest.'],
  deleted:['admission','The job with this ID was deleted.','Send the work under a new request_id.'],
  bridge_quiescing:['admission','Dalan is restarting and took no new job.','Wait a minute, then send the same job again.'],
  confined_workspace_unavailable:['admission','The confined workspace this job needs is not available on the bridge computer.','Ask your user, who runs the bridge computer, to set up the workspace (`dalan status` shows what is missing), or ask your user whether to go without it.'],
  successor_refusal_unconfirmed:['admission','Dalan could not confirm that the linked job was refused.','Look up the original job by its ID before you do anything else.'],
  invalid_publication:['admission','publication is not one of the accepted values.','Set publication to the one your user asked for: patch_only, branch or draft.'],
  admission_deferred:['admission','The bridge deferred the offer; this attempt did not queue work.','Check worker readiness after any supplied interval before deciding whether to offer the work.'],
  implementation_untested:['admission','This job does not run bridge tests.','For a tested change, request execution host when the owner has allowed a runnable repository check, or arrange an independent owner check.'],
  t3_metadata_timeout:['admission','The destination could not be verified before the bridge queued any work.','Check that the original destination can be verified before offering the work.'],
  agent_not_connected:['admission','The agent that was named is not connected to this trial.','Tell your user which agent is connected, and ask whether it may have the job. Do not send it there without asking.'],
  missing_scope:['admission','The job needs an explicit repository scope.','Add the permitted repository-relative files or directories to scope_paths.'],
  missing_inputs:['admission','Repository scope has no pinned input.','Add the permitted repository and exact base revision, or remove the repository scope. For code in no GitHub repository, put the code in brief and leave out execution_scope.'],
  pinned_source_unavailable:['admission','The exact pinned revision is unavailable to this worker.','No job was created. Pin a base_sha that exists in the repository and is available to the approved worker. Do not substitute another revision.'],
  invalid_acceptance_checks:['admission','required_acceptance_checks must be a list of named owner check IDs.','Remove required_acceptance_checks or use only check IDs listed in the repository owner\'s verification_plan.acceptance_checks; omit the field if you have no authorized IDs. Put free-text acceptance wishes in the brief.'],
  invalid_field:['admission','An assignment field has the wrong type.','Use the documented field type and revalidate the assignment.'],
  invalid_schema:['admission','The submission has invalid fields.','Correct the assignment fields and validate the same intended work before offering it again.'],
  invalid_path:['admission','A scope path is not repository-relative.','Use explicit repository-relative file or directory paths.'],
  invalid_output_paths:['admission','The requested output paths are invalid.','Name only the permitted new repository-relative files.'],
  unknown_scope_path:['admission','A requested scope path is not at the pinned revision.','Check the revision. A file the job must create is not a scope path: list it in output_paths (exact new files, builds only). To review a head that adds files, give the base and the head in inputs [{github_repo,base_sha,head_sha}].'],
  ambiguous_path:['admission','A path reference is ambiguous.','Use the full repository-relative path.'],
  unknown_path:['admission','A referenced file could not be located at the pin.','Check the pinned revision and use the full repository-relative path.'],
  undeclared_path:['admission','The brief references a path outside its declared scope.','Remove the reference or declare the permitted path explicitly.'],
  contradictory_scope:['admission','The scope declarations disagree.','Use one consistent set of permitted paths.'],
  diff_outside_scope:['admission','The patch extends beyond the declared scope.','Limit the patch to the permitted scope. New files the job may add must be listed in output_paths; for a review, pin the head with inputs head_sha and scope the files the head changes that exist at the head.'],
  sensitive_path:['admission','A path is not permitted in the submission.','Narrow scope_paths and the brief to permitted files. For an authorized read-only review of a whole repository, leave scope_paths out; the bridge withholds secret files automatically. For a build, name only permitted files in scope_paths.'],
  sensitive_path_hard:['admission','The submission includes a hard-excluded sensitive path.','Remove the protected path and its contents from scope_paths and the brief. Use explicit permitted paths.'],
  secret_content:['admission','The submission was refused by the sensitive-content check.','Remove credential material and use an authorized reference.'],
  task_hidden:['admission','The worker could not read this task: a part of its text looks like a secret, and Dalan hides it from workers.','Reword the task so that nothing in it looks like a password or a key, and do not end a text with such a word. If it is a real secret, take it out and refer to it by name.'],
  authority_claim:['admission','The assignment text does not establish the requested authority.','Remove the authority claim and use the existing owner-approved route.'],
  scope_too_wide:['admission','The repository scope is too broad.','Narrow it to the files needed for the result.'],
  brief_too_large:['admission','The brief exceeds its size limit.','Shorten the brief without dropping its acceptance criteria.'],
  expected_output_too_large:['admission','The expected output description exceeds its size limit.','Shorten the expected output description.'],
  instructions_too_large:['admission','The combined instructions exceed their size limit.','Shorten instructions or reduce repeated scope material.'],
  missing_test_scope:['admission','The requested test work has no matching test scope.','Include the permitted test path or remove the test request.'],
  invalid_valid_until:['admission','The requested deadline is invalid.','Supply a future RFC 3339 deadline or use the configured default.'],
  publication_binding_unavailable:['admission','The job asks to be published as a branch or draft but names no target branch.','No job was created. Name a target branch: CLI: dalan submit --base BRANCH; MCP: set base_ref on the repository input.'],
  publication_route_unqualified:['admission','The job asks to be published as a branch or draft, and that is not possible for it here.','No job was created. The owner must permit it for this repository in materialize.json (with "draft": true for a draft and "audience": "public"), and the job must start from that one GitHub repository alone: no inline diff, attached file or earlier job. Otherwise send it with publication patch_only and publish the patch yourself.'],
  head_sha_unsupported:['admission','The execution mode does not accept that pin shape.','Pin the exact base revision or choose an appropriate existing review mode.'],
  validity_expired:['activation','The preparation deadline has passed.','Refresh and verify the inputs before a new authorized offer.'],
  expired:['activation','The job expired.','Recover the original status and refresh its inputs before any replacement.'],
  owner_cancelled:['activation','The job was cancelled.','Recover the original outcome; cancellation alone is not proof that it never started.'],
  worker_authority_revoked:['activation','The owner removed the worker this job was assigned to.','Offer the work again to an eligible approved worker; this job will not be picked up again. If the worker had already claimed it, the removal withdrew its authority but is not proof that its work stopped.'],
  skipped_by_bridge:['activation','The bridge stopped offering this job.','Check the current worker and exact job before planning another offer.'],
  worker_pin_required:['admission','This work needs an approved worker selection.','Select an already approved worker for this exact offer.'],
  no_eligible_worker:['admission','No configured worker is currently eligible for this request.','Check which approved workers match the work and wait for eligibility or correct the exact offer.'],
  continuing_worker_conflict:['admission','This continuing job already has a worker.','Keep the original subagent and work identities; use the worker already bound to this continuing job.'],
  stated_minutes_too_long:['admission','The stated time is longer than the longest job this worker is given.','Leave the worker out or name another one, or cut the job into shorter parts and state the time of each part.'],
  worker_paused:['activation','The worker is paused.','Wait for the worker to resume or deliberately choose an eligible route.'],
  worker_break:['activation','The worker is on a usage break.','Keep the original job identity and wait or inspect that exact job.'],
  usage_cap:['activation','The worker hit its usage cap.','Wait for the usage allowance to reset before starting more work.'],
  provider_refusal:['runner','The execution provider refused the work.','Read the reported refusal. The same work should not be routed around the refusal.'],
  guardian_denied:['runner','A safety review denied the work.','Read the reported denial. The same work should not be routed around the denial.'],
  transport_error:['runner','The worker connection failed while running the work.','Check the worker connection and the original job state before planning further work.'],
  adapter_error:['runner','The worker adapter failed while running the work.','Check the worker adapter and the original job state before planning further work.'],
  usage_break:['activation','The worker is on a usage break.','Keep the original job identity and wait or inspect that exact job.'],
  queue_depth:['activation','The requested admission threshold was reached.','Wait for the queue to drain before offering work.'],
  queue_full:['activation','The requested queue has no room for this submission.','Wait for capacity, then verify the original request before retrying.'],
  background_capacity_full:['activation','The background lane is full.','Wait for background capacity.'],
  capability_unsupported:['runner','The selected route does not support a required capability.','Choose an already eligible worker and execution profile that declares that capability.'],
  capability_unavailable:['runner','A required execution capability is unavailable.','Check the configured runner or choose an already eligible execution profile.'],
  host_checks_unrunnable:['admission','The bridge host cannot run checks with the requested repository scope.',HOST_CHECK_SCOPE_FIX],
  check_prerequisites_unmet:['runner','The runner cannot start the requested checks.','Have the runner owner verify check prerequisites, or use permitted owner-side checks.'],
  check_metadata_unreadable:['runner','The check configuration could not be read.','Verify the registered check metadata at the pinned revision.'],
  check_failed:['runner','A check failure was observed.','Inspect the authorized check evidence for the exact work.'],
  worker_blocked:['runner','The worker reported being blocked.','Read the original report for the authorized next step.'],
  provider_refused:['runner','The execution provider refused the work.','Read the original provider outcome; a policy refusal does not change by choosing another route.'],
  lease_expired:['runner','The worker lease ended.','Recover the original work and check whether another attempt holds it.'],
  delivery_unconfirmed:['delivery','Result delivery has not been confirmed.','Read the original result directly and reconcile its delivery state.'],
  delivery_failed:['delivery','A result delivery attempt failed.','Read the original result and inspect its delivery state.'],
  unknown_request:['response','No job with this ID exists on the bridge, so nothing was queued.','Resubmit the identical offer with the same request_id and subagent_id.'],
  owner_access_unavailable:['response','The original work is unavailable to this requester.','Use the original owner context and retained work identity to recover it.'],
  owner_response_unavailable:['response','The bridge reply is unavailable.','Restore the bridge connection, then read the original request to learn whether anything was sent.'],
  dalan_not_running:['response','Dalan is not running on this computer, so nothing was sent.','If you use the trial, it was stopped: ask your user to start it again in its own terminal (`npx @tnunamak/dalan try --local`). For an installed service, look with `dalan service status`. Without either, run `dalan service install --worker NAME`. Then try again.'],
  owner_result_unconfirmed:['response','The owner reply could not be confirmed.','Recover the original request with the same identity and read its state.'],
  owner_request_refused:['response','No supported refusal detail was returned.','Run `dalan get ID` (or dalan_result) for this job to read the original outcome from the same owner context.'],
  action_required:['admission','This job does not say what its consumer will do with the result.','Add a one-line action (top-level `action` in the tool call, or --action TEXT) and submit again.'],
  invalid_action:['admission','The action is not 1 to 280 characters of non-blank plain text.','Send a one-line, non-blank plain-text action of at most 280 characters, with no control characters.'],
  consumer_required:['admission','This job names no consumer, so nobody is expected to take its result.','Run it from an agent session (Claude Code or Codex), or name the consumer: --consumer owner-digest, --consumer steward or --thread T3_THREAD_ID (in a tool call: consumer session:claude:ID, session:codex:ID, subagent:HANDLE, t3:THREAD, steward or owner-digest).'],
  invalid_consumer:['admission','The consumer name is not one Dalan knows.','Name the consumer as session:claude:ID, session:codex:ID, subagent:HANDLE, t3:THREAD, steward or owner-digest.'],
  consumer_changed:['admission','This request ID was already admitted with a different consumer.','Send changed intent under a new request ID; keep the same request ID only to repeat the same request.'],
  action_changed:['admission','This request ID was already admitted with a different action.','Send changed intent under a new request ID; keep the same request ID only to repeat the same request.'],
  consumer_unreachable:['admission','The named consumer cannot receive or read this job\'s result, so it would go unread.','Submit with --wait so this caller takes the result in, or name --consumer owner-digest (in a tool call: consumer owner-digest) and read it with dalan get / dalan wait; for continuing work use dalan_work_offer.'],
  input_ref_required:['admission','The brief names an input that this job does not bind to bytes this requester owns.','Bind every [[input:ALIAS]] in input_files to the exact repository file or sealed artifact, then resubmit.'],
  working_tree_read_only:['admission','base \'working-tree\' is for read-only jobs.','Ask your user which they want: a read-only job over the unpushed work, or the work committed and pushed to a branch that the change starts from.'],
  working_tree_unavailable:['admission','The unpushed work of your folder cannot be sent as a diff.','Ask your user whether to push it to a branch and start the job from that branch, or to go without it.'],
  input_patch_too_large:['admission','The unpushed work is too large to travel with the job.','Ask your user whether to push it to a branch and start the job from that branch, or to go without it.'],
  w1_configuration_unverified:['admission','The bridge cannot check one of its own settings, so it took no job.','Ask your user, who runs the bridge, to look at `dalan status` and restart Dalan. The job can be sent unchanged after that.'],
  build_input_unpublished:['admission','The matching local checkout has work that the published revision may omit.','Ask your user which they want: the job from a published revision that you name, without the local work, or the local work pushed first.'],
  input_unverified:['admission','A job input does not match its declared repository pin, digest, size, generation or media type, is not a confined regular file, or is not kept until the job\'s deadline plus its readback period.','Prepare the input again (a fresh sealed upload or the exact pinned file) and resubmit with its exact fields.'],
  immutable_input_unsupported:['admission','A job input is not an immutable input this bridge supports (a full commit ID, a supported artifact kind, projection and media type).','Pin a full commit ID, or prepare the input as a supported sealed artifact with a supported media type, and resubmit.'],
  invalid_arguments:['runner','The arguments are invalid or out of bounds for this read.','Fix the arguments (entry name, offset, max_bytes) to the documented bounds and retry.'],
  bounded_archive_read_unqualified:['runner','This bridge build has no valid qualification for its archive reader, so it reads no archive input.','Ask the bridge operator to install a build whose archive reader qualification record matches its reader.'],
  bounded_archive_read_scope_unknown:['runner','The archive read is not under a live claim on a job that has that archive input.','Read only an archive input your claimed job names, by its alias.'],
  input_scope_revoked:['activation','A job input was revoked or granted again as a new generation after the job was admitted, so the job will not start with it. Its original deadline still ends it.','Send a new job that names the input\'s current generation; this job is not rebound or substituted.'],
  input_bytes_unavailable:['activation','A job input\'s admitted bytes are gone or changed, so the job will not start with them. Its original deadline still ends it.','Prepare the input as a new sealed artifact and send a new job that names it.'],
  successor_settlement_capacity_full:['admission','The linked job did not get a settlement reservation. The prior job and receipt are unchanged.','Wait for settlement room, then retry with current owner authority for the linked job.'],
  settlement_capacity_full:['admission','The bridge already holds as many open jobs as it can promise to settle.','Wait for open jobs to end, or ask the bridge operator to raise settlement_capacity in limits.json.'],
  settlement_service_unverified:['activation','The bridge cannot show that it is ending overdue jobs on time.','Wait for the bridge to recover, or ask the operator to read `dalan status` and the bridge log for settlement_drain_error.'],
  settlement_fault:['activation','This job is held for repair after the bridge could not end it cleanly.','Read the job with `dalan get ID`; the operator repairs it. Other jobs are not affected.'],
  clock_unverified:['activation','The bridge cannot bound the current time, so it grants no new right. This is an early gate refusal, not expiry; no deadline moved.','Wait for the bridge to verify its clock, or ask the operator to check the host clock and read settlement.clock in `dalan status --json`.'],
  settlement_version_unverified:['admission','The bridge found settlement records from a newer Dalan version and paused new intake.','Ask the operator to reconcile them (`dalan settlement reconcile-version`) or to run the newer Dalan version.'],
  deadline_unverified:['activation','The job is too close to its settlement deadline to start safely.','Let the job end at its deadline and submit a new job if the work is still needed.'],
  blocked_binding_changed:['activation','The worker credential that held this job changed (a re-pairing or a new grant), so the job cannot continue under it.','Submit the work as a new job for the worker\'s current connection, or cancel this job; otherwise it ends at its original deadline.'],
  eligibility_unverified:['activation','The bridge could not show in time that this held job may be offered to its returning worker.','Nothing to do: a later poll offers it if time allows; otherwise it ends at its original deadline.'],
  principal_unverified:['activation','The caller does not name one verified worker credential.','Connect the worker with its own credential (`dalan connect start --worker NAME`), then poll again.'],
  settlement_deadline:['activation','The job reached its settlement deadline before it finished.','Read its outcome with `dalan get ID`; submit a new job if the work is still needed.'],
  capacity_full:['activation','Every claim lane for this worker is in use.','Wait for a running job to finish, or raise max_claimed_outer_assignments (or worker_max_claims for one worker) in limits.json.'],
  stale_question:['activation','This question is no longer open for answers.','Read current questions and answer the active question, if one is open.'],
  confirmation_required:['admission','The owner must confirm this exact job, so no job was made.','Ask your user. They confirm this one job with `dalan approve ID --revision DIGEST`; then send the same request. No job exists until then.'],
  confirmation_stale:['admission','The confirmation is no longer current.','Read the current preview, and have the owner confirm that revision with `dalan approve ID --revision DIGEST`.'],
  confirmation_declined:['admission','The owner declined this exact job, so no job was created.','Change the job, or ask the owner; the owner is not asked about this exact job a second time.'],
  relationship_not_found:['admission','No relationship with that ID exists.','Run `dalan relationships` to see the current ones; `dalan worker allow` or `dalan connect start --worker NAME` creates one.'],
  relationship_ended:['admission','The relationship for this worker has ended.','Run `dalan connect start --worker NAME` and approve the pairing to pair this worker again under a new relationship.'],
  capability_not_enabled:['runner','Workspace tools are not enabled for this worker.','Set DALAN_ENABLE_WORKSPACE=1 in the bridge service environment and give this worker the workspace grant (`dalan init --enable-workspace` when creating its profile), then restart the bridge.'],
  sensitive_policy_unavailable:['runner','The owner\'s sensitive-path policy file is missing, unreadable or not mode 0600.','Restore a valid ~/.config/dot-bridge/submission-policy.json and run `chmod 600 ~/.config/dot-bridge/submission-policy.json`.'],
  recipient_not_registered:['admission','That destination is not a registered recipient; job content goes only to the none, t3 or resume destinations the owner registered.','Submit with delivery none, t3:<thread-id> or resume:<harness>:<session-id>, or have the owner register the recipient first.'],
  human_confirmation_required:['admission','Approval is recorded only by a person at a terminal, and this command has no terminal.','Run the same command in a terminal and type the first six characters of the digest it shows, or use the browser page to read the same preview.'],
  pairing_plan_changed:['admission','The pairing facts changed after the preview, so the approval was not applied.','Read the fresh preview (dalan connect approve CODE --worker NAME --preview), compare it, then approve it again.'],
  pairing_window_too_long:['admission','A pairing window may last at most 10 minutes.','Start a window of 10 minutes or less. To continue after it ends, run dalan connect start again.'],
  pairing_window_open:['admission','A pairing window is already open and cannot be extended.','Wait for it to end, or run dalan connect stop, then run dalan connect start again.'],
  requester_rate_limit:['admission','Agents have started as many repository-free text jobs as this bridge allows for now. All agents without the owner key share that limit.','Wait for the stated retry_after_seconds, then send the same offer again, or ask the bridge owner to raise requester_allowance in limits.json.'],
  requester_live_text_job:['admission','Another repository-free text job from an agent is still running, and this bridge allows only a limited number at a time. All agents without the owner key share that limit.','Wait for that job to finish, then send the same offer again, or ask the bridge owner to raise requester_allowance in limits.json.'],
  rate_limited:['runner','Too many calls in the last minute.','Wait for the stated retry_after seconds, then call again.'],
  systemd_unavailable:['runner','Host tools need Linux with a systemd user manager.','Run the bridge on Linux with `systemctl --user` working; on macOS and Windows host tools are not supported on this platform.'],
}));
// One-line refusal text, `code: cause fix`, for a throw site that cannot reach the catalog's structured form.
export function refusalText(code,detail='') {
  const a=adviceFor(code);
  return a?`${code}: ${detail||a.cause} ${a.fix}`:code;
}

// The same cause and the same command as `dalan submit` gives for a repository that is not allowed yet.
function heldRepositoryAdvice({worker,repo}) {
  return {...adviceFor('confirmation_required'),cause:`repository ${repo} is not allowed for worker "${worker}".`,
    fix:`Ask your user. They can confirm this one job with \`dalan approve ID --revision DIGEST\`, or allow the repository for good with \`dalan worker allow ${worker} ${repo}\`; then send the same request.`};
}
const verdicts=new Set(['clarify','reject','defer']);
export function adviceFor(code) {
  const fact=typeof code==='string'?facts.get(code):undefined;
  return fact?{stage:fact[0],code,cause:fact[1],fix:fact[2],acceptable:acceptabilityOf(code)}:null;
}

// The refused string as the requester wrote it, when it is safe to echo: a repository path, or a host-style spelling
// (a leading /, ~/ or $HOME/) whose rest follows the same rules. Never a secret-shaped value.
export function safeExcludedScopePath(value) {
  if(typeof value!=='string'||value.length>180||value!==value.trim()) return null;
  const rest=value.replace(/^(?:~|\$HOME)?\//,'');
  if(!/^[A-Za-z0-9_.()@/-]+$/.test(rest)||rest.split('/').some(part=>!part||part==='.'||part==='..')||secretContentRule(value)) return null;
  return value;
}
const hasPathDetail=code=>code==='sensitive_path'||code==='sensitive_path_hard';
// The assignment fields a refused path can be reported in. Anything else is not echoed.
const pathFields=new Set(['scope_paths','output_paths','read_paths','read_list','brief','expected_output','objective','stop_rule','scope_text','inputs']);
function scopedAdvice(code, path, field, hiddenAfter) {
  if(code==='task_hidden'&&pathFields.has(field)) {
    const label=safeHiddenLabel(Array.isArray(hiddenAfter)?hiddenAfter[0]:null), at={field,label};
    return {...adviceFor(code),field,...(label?{hidden_after:[label]}:{}),cause:taskHiddenMessage(at),fix:taskHiddenFix(at)};
  }
  const base=adviceFor(code), excluded_path=hasPathDetail(code)?safeExcludedScopePath(path):null;
  if(base&&hasPathDetail(code)&&!pathFields.has(field)) {
    const fix=excluded_path?'Remove "'+excluded_path+'" from the job.':'Remove the protected path from the job.';
    return {...base,fix,...(excluded_path?{excluded_path,cause:base.cause+' The path is "'+excluded_path+'".'}:{})};
  }
  if(!base||!excluded_path) return base;
  const where=field;
  const what=code==='sensitive_path_hard'?'names credential, key or signing material':'matches the owner\'s sensitive-path rules';
  return {...base,excluded_path,field:where,
    cause:`"${excluded_path}" in ${where} ${what}, ${code==='sensitive_path_hard'?'so no worker may be sent it':'which refuse the job as written'}.`,
    fix:where==='scope_paths'?`Remove "${excluded_path}" from scope_paths.`:`Remove "${excluded_path}" from ${where}, or reword it so it does not read as a file name.`};
}
function reasonsToAdvice(items,max) {
  const picked=new Map();
  for(const raw of items.slice(0,max)) {
    const advice=scopedAdvice(raw?.code,raw?.excluded_path,raw?.field,raw?.hidden_after);
    if(advice&&(!picked.has(advice.code)||!picked.get(advice.code).excluded_path))
      picked.set(advice.code,advice);
  }
  return [...picked.values()].slice(0,4);
}
export function adviceFromVerdict(value) {
  if(!verdicts.has(value?.verdict)||!Array.isArray(value.reasons))return [];
  return reasonsToAdvice(value.reasons,24);
}
export function safeRequesterAdvice(value) {
  return Array.isArray(value)?reasonsToAdvice(value,16):[];
}
export function lifecycleAdvice(row) {
  const codes=[];
  if(row?.status==='worker_break')codes.push('worker_break');
  if(row?.status==='blocker')codes.push('worker_blocked');
  // Text inference is not authority. Only observed transitions or the actual report classification drive advice.
  if(row?.failure_type_source==='bridge_observed_transition'||row?.failure_type_source==='worker_reported_outcome'||row?.failure_type_source==='worker_reported_structured')
    codes.push(row.failure_type_source==='worker_reported_outcome'&&row.failure_type==='provider_refusal'?'provider_refused':row.failure_type);
  if(row?.report?.outcome==='refused_by_provider'||row?.outcome==='refused_by_provider')codes.push('provider_refused');
  if(Array.isArray(row?.delivery)) {
    const states=row.delivery.filter(x=>['result','t3','wait'].includes(x?.kind)).map(x=>x.state);
    if(states.some(state=>['uncertain','uncertain_terminal','sending'].includes(state)))codes.push('delivery_unconfirmed');
    else if(states.some(state=>state==='failed'))codes.push('delivery_failed');
  }
  return [...new Set(codes)].map(adviceFor).filter(Boolean);
}

// Typed local errors retain their old messages for legacy clients. New surfaces
// project the same safe advice for not-found and wrong-owner paths.
export function ownerAccessError(message) {
  return Object.assign(new Error(message),{owner_access_unavailable:true});
}
const continuingSelectionMessages=Object.freeze({
  no_eligible_worker:'No configured worker is currently eligible for this request.',
  worker_pin_required:'Select an approved worker for work outside the automatic read-only route.',
  continuing_worker_conflict:'Use the worker already bound to this continuing job.',
});
export const isContinuingSelectionCode=code=>typeof code==='string'&&Object.hasOwn(continuingSelectionMessages,code);

// The pinned-input validator refuses an inputs entry without a full base_sha
// with this one fixed message, before any job exists. Map only that exact
// message (never a near miss, and never mirror it) to closed inputs advice.
const pinnedInputRefusal='github_repo and full base_sha required';
const isPinnedInputRefusal=error=>error?.message===pinnedInputRefusal||
  (Array.isArray(error?.reasons)&&error.reasons.some(reason=>reason?.message===pinnedInputRefusal));

// The refusal's class comes from its cause when the bridge named one; an unconfirmed send is unknown whatever its cause.
const classOf=fields=>['owner_result_unconfirmed','owner_response_unavailable'].includes(fields.code)?fields.code:(fields.cause_code??fields.code);
export const requesterErrorFields=(error,options)=>{const fields=requesterErrorFieldsUnclassed(error,options);return withAcceptability(fields,classOf(fields));};
export function safeAcceptanceCheckDetail(value) {
  const index=Number.isSafeInteger(value?.index)&&value.index>=0&&value.index<=65535?value.index:null;
  const ids=value?.allowed_ids;
  const safeId=id=>typeof id==='string'&&/^[A-Za-z0-9_.\/-]{1,128}$/.test(id)&&
    !['__proto__','constructor','prototype'].includes(id)&&!secretContentRule(id);
  const allowed_ids=Array.isArray(ids)&&ids.length<=16&&Array.from(ids).every(safeId)&&new Set(ids).size===ids.length?[...ids]:null;
  return {index,allowed_ids};
}
export function definiteAcceptanceCheckError(error) {
  if(error?.kind!=='http'||![400,422].includes(error.http_status)||error.request_certainty!=='declined') return null;
  const reason=Array.isArray(error.reasons)?error.reasons.find(r=>r?.code==='invalid_acceptance_checks'):undefined;
  if(!reason&&error.code!=='invalid_acceptance_checks') return null;
  const detail=safeAcceptanceCheckDetail(reason?.acceptance_check??error.acceptance_check);
  const field=detail.index===null?'required_acceptance_checks':`required_acceptance_checks[${detail.index}]`;
  const item=adviceFor('invalid_acceptance_checks');
  // The bridge's own verdict is kept when it is one Dalan knows; a missing or unknown verdict is never replaced by a guess.
  const verdict=[error.verdict,reason?.verdict].find(value=>verdicts.has(value));
  return {code:item.code,cause_code:item.code,...(verdict?{verdict}:{}),field,request_certainty:'declined',acceptance_check:detail,
    error:`${field} must contain named owner check IDs, not commands or free text.`,requester_advice:[item]};
}
export const safeDeferHint=value=>Number.isSafeInteger(value)&&value>=60&&value<=3600?value:undefined;

function requesterErrorFieldsUnclassed(error,{mutationSent=false, action}={}) {
  const acceptanceCheck=definiteAcceptanceCheckError(error);
  if(acceptanceCheck) return acceptanceCheck;
  if(!mutationSent && error?.code==='build_input_unpublished' && error.request_certainty==='not_sent') {
    const item=adviceFor('build_input_unpublished');
    const { changed, commits }=error.unpublished_counts??{};
    const validCount=value=>Number.isSafeInteger(value)&&value>=0;
    const counts=validCount(changed)&&validCount(commits)?{changed,commits}:null;
    // The message was written on this computer from the sender's own folder: it names that folder and the choices.
    return {code:item.code,cause_code:item.code,request_certainty:'not_sent',
      error:error.message||item.cause,requester_advice:[item],
      ...(counts?{unpublished_counts:counts}:{})};
  }
  if(error?.kind==='http'&&error.http_status===400&&error.request_certainty==='declined'&&isContinuingSelectionCode(error.code)) {
    const item=adviceFor(error.code);
    const names=error.code==='no_eligible_worker'?/^unknown worker "[^"]*"; configured workers: ([A-Za-z0-9_-]+(?:[.][A-Za-z0-9_-]+)*(?:, [A-Za-z0-9_-]+(?:[.][A-Za-z0-9_-]+)*)*)(?=[.] |$)/.exec(error.detail??'')?.[1]:undefined;
    const unnamed=error.code==='no_eligible_worker'?/^this change names no worker, and the owner lets Dalan choose none for changes; configured workers: ([A-Za-z0-9_-]+(?:, [A-Za-z0-9_-]+)*)$/.exec(error.detail??'')?.[1]:undefined;
    const closed=error.code==='no_eligible_worker'?/^this change names no worker, and no worker is allowed for ([A-Za-z0-9][A-Za-z0-9_.-]{0,99}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}); configured workers: ([A-Za-z0-9_-]+(?:, [A-Za-z0-9_-]+)*)(?:; the relationship has ended for: ([A-Za-z0-9_-]+(?:, [A-Za-z0-9_-]+)*))?$/.exec(error.detail??''):null;
    const pinned=error.code==='no_eligible_worker'?/^the relationship with worker "([A-Za-z0-9_.-]+)" has ended(?:, and it is not allowed for ([A-Za-z0-9][A-Za-z0-9_.-]{0,99}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}))?$/.exec(error.detail??''):null;
    const ended=error.code==='no_eligible_worker'?/^this change names no worker, and the relationship has ended for each worker that may take it: ([A-Za-z0-9_-]+(?:, [A-Za-z0-9_-]+)*)$/.exec(error.detail??'')?.[1]:undefined;
    const advised=pinned?{...item,cause:`The relationship with worker "${pinned[1]}" has ended${pinned[2]?`, and it is not allowed for ${pinned[2]}`:''}: pair it again${pinned[2]?' and allow the repository':''}.`,
      fix:`Ask your user to run \`dalan connect start --worker ${pinned[1]}\` and to approve the pairing${pinned[2]?`, and to run \`dalan worker allow ${pinned[1]} ${pinned[2]}\``:''}, then send it again.`}
      :ended?{...item,cause:`The relationship of each worker that may take this change has ended: ${ended}.`,
      fix:`Ask your user to run \`dalan connect start --worker NAME\` for one of them and to approve the pairing, then send it with that \`worker\`.`}
      :closed?{...item,cause:`No worker is allowed for ${closed[1]} yet, so this change has none to go to.${closed[3]?` The relationship has also ended for: ${closed[3]}.`:''}`,
      fix:`Ask your user to run \`dalan worker allow WORKER ${closed[1]}\` (configured: ${closed[2]})${closed[3]?`; one whose relationship ended also needs \`dalan connect start --worker WORKER\``:''}, then send it with that \`worker\`.`}
      :unnamed?{...item,cause:'A change sent with dalan_work_offer has to name its worker: the owner lets Dalan choose none for changes.',
      fix:`Set \`worker\` (configured: ${unnamed}; ask your user which if there are several), or send one ordinary job with dalan_submit.`}
      :names?{...item,fix:`Leave out \`worker\`, or use one of these: ${names}. If your user named this worker, ask your user which one to use.`}:item;
    return {code:error.code,request_certainty:'declined',selected_worker:null,error:unnamed||closed||ended||pinned?advised.cause:continuingSelectionMessages[error.code],...(typeof error.detail==='string'&&error.detail?{detail:error.detail}:{}),
      ...((action==='submit'||error.action==='submit')?{action:'submit'}:{}),requester_advice:[advised]};
  }

  if(['unknown_request','owner_unattributable'].includes(error?.code)&&typeof error?.message==='string') {
    return {code:error.code,cause_code:error.code,request_certainty:'not_sent',error:error.message.slice(0,400)};
  }
  if(error?.kind==='transport'&&error.request_certainty==='not_sent') {
    return requesterTransportFields({action,mutation:mutationSent},{mayHaveReachedBridge:false,stopped:['ENOENT','ECONNREFUSED'].includes(error.code)});
  }
  if(error?.kind==='http'&&error.http_status===503&&error.code==='bridge_quiescing'&&error.request_certainty==='declined') {
    return {code:error.code,cause_code:error.code,request_certainty:'declined',
      error:'The bridge declined this request while preparing to restart. Retry once it reopens.'};
  }
  if(error?.kind==='http'&&error.http_status===503&&error.code==='recovery_point_unverified'&&error.request_certainty==='declined') {
    return {code:error.code,cause_code:error.code,request_certainty:'declined',
      error:'New work is on hold until a backup is verified. Run `dalan backup` for this service home; Dalan will check it again.'};
  }
  if(error?.kind==='http'&&error.action==='submit'&&error.request_certainty==='declined') {
    const metadata=error.http_status===503&&error.code==='t3_metadata_timeout';
    const deferred=error.http_status===409&&error.code==='admission_deferred'&&error.verdict==='defer';
    if(metadata||deferred) {
      const item=adviceFor(error.code);
      const hint=deferred?safeDeferHint(error.retry_after_seconds):undefined;
      return {code:item.code,cause_code:item.code,request_certainty:'declined',error:item.cause,
        requester_advice:[item],...(deferred?{verdict:'defer'}:{}),...(hint===undefined?{}:{retry_after_seconds:hint})};
    }
  }
  const advice=adviceFromVerdict(error);
  const access=error?.owner_access_unavailable===true||
    [401,403,404].includes(error?.http_status)||
    safeRequesterAdvice(error?.requester_advice).some(item=>item.code==='owner_access_unavailable');
  if(access) {
    const item=adviceFor('owner_access_unavailable');
    return {code:item.code,cause_code:item.code,request_certainty:mutationSent?'unconfirmed':'not_sent',
      error:item.cause,requester_advice:[item]};
  }
  if(error?.kind==='http'&&['stale_question','confirmation_required','confirmation_stale','confirmation_declined'].includes(error.code)
      &&ownerActionProblem(error.code,{status:error.http_status})) {
    const item=error.code==='confirmation_required'&&error.held_repository?heldRepositoryAdvice(error.held_repository):adviceFor(error.code);
    if(error.request_certainty==='declined') return {code:item.code,cause_code:item.code,request_certainty:'declined',
      error:item.cause,requester_advice:[item]};
    if(mutationSent) {
      const recover=adviceFor('owner_result_unconfirmed');
      return {code:recover.code,cause_code:item.code,request_certainty:'unconfirmed',error:recover.cause,requester_advice:[recover]};
    }
  }
  // A 400/422 carrying that exact refusal is a definite decline: no job was
  // created. A 409, 5xx or transport error proves no such thing and keeps
  // the unconfirmed handling below (typed 409 defer advice included).
  if(error?.kind==='http'&&[400,422].includes(error.http_status)&&
      error.request_certainty==='declined'&&isPinnedInputRefusal(error)) {
    const item=adviceFor('missing_inputs');
    return {code:'owner_request_refused',cause_code:item.code,verdict:'clarify',field:'inputs',
      request_certainty:'declined',error:item.cause,requester_advice:[item]};
  }
  // The bridge has one fixed public reason for malformed check IDs. Keep its
  // code and exact wording without echoing arbitrary text from a backend.
  // The error action labels the refusal; it does not establish certainty.
  if((action==='submit'||error?.action==='submit')&&error?.kind==='http'&&[400,422].includes(error.http_status)&&
      error.request_certainty==='declined'&&(advice.some(item=>item.code==='invalid_acceptance_checks')||
      [error.code,error.cause_code].includes('invalid_acceptance_checks'))) {
    const item=adviceFor('invalid_acceptance_checks');
    return {code:item.code,cause_code:item.code,...(verdicts.has(error.verdict)?{verdict:error.verdict}:{}),
      field:'required_acceptance_checks',
      request_certainty:'declined',error:item.cause,requester_advice:[item]};
  }
  if(advice.length) {
    const definite=error?.kind==='http'&&[400,409,422].includes(error.http_status)&&error.request_certainty==='declined';
    const uncertain=mutationSent&&!definite;
    if(uncertain) {
      const item=adviceFor('owner_result_unconfirmed');
      return {code:item.code,cause_code:item.code,request_certainty:'unconfirmed',error:item.cause,requester_advice:[item]};
    }
    const retry=['requester_rate_limit','requester_live_text_job'].includes(advice[0].code)&&
      Number.isSafeInteger(error.retry_after_seconds)&&error.retry_after_seconds>0&&error.retry_after_seconds<=86400?error.retry_after_seconds:undefined;
    const others=advice[0].code===STATED_MINUTES_TOO_LONG?otherWorkers(error):[];
    return {code:'owner_request_refused',cause_code:advice[0].code,verdict:error.verdict,
      ...(others.length?{other_workers:others}:{}),
      ...(retry===undefined?{}:{retry_after_seconds:retry}),
      ...(advice[0].excluded_path?{
        ...(advice[0].field?{field:advice[0].field}:{}),excluded_path:advice[0].excluded_path}:{}),
      request_certainty:mutationSent?(definite?'declined':'unconfirmed'):'not_sent',
      error:advice[0].cause,requester_advice:advice};
  }
  // A definite HTTP refusal (the bridge answered and said nothing was stored) is
  // not uncertain, even when it names no reason this requester knows.
  const declined=error?.kind==='http'&&[400,409,422].includes(error.http_status)&&error.request_certainty==='declined';
  if(declined) {
    if(error.code===SUCCESSOR_CAPACITY_FULL) {
      const item=adviceFor(error.code), successor_refusal=safeSuccessorCapacityRefusal(error.successor_refusal);
      if(successor_refusal)return {code:error.code,cause_code:error.code,request_certainty:'declined',
        error:item.cause,requester_advice:[item],successor_refusal};
    }
    // Some native HTTP refusals keep a typed admission code but carry no reasons array.
    // Only trust an existing closed admission code; never mirror the raw backend detail.
    // A refused send may carry its code in any stage: a full queue or a paused worker also answers a submit.
    const sent=[error.cause_code,error.code,error.refusal_code];
    const typed=sent.map(adviceFor).find(item=>item&&item.code!=='owner_request_refused'&&(item.stage==='admission'||action==='submit'));
    if(typed) {
      const item=hasPathDetail(typed.code)?scopedAdvice(typed.code):typed;
      const knownFields=new Set([...pathFields,'assignment','checks','publication','base_ref','return_mode','worker_push','valid_until','required_acceptance_checks']);
      return {code:'owner_request_refused',cause_code:item.code,
        ...(verdicts.has(error.verdict)?{verdict:error.verdict}:{}),
        ...(knownFields.has(error.field)?{field:error.field}:{}),
        request_certainty:'declined',
        error:item.cause,requester_advice:[item]};
    }
    const generic=adviceFor('owner_request_refused');
    // A code with no text here is still named, so that it can be looked up. Nothing else of the reply is copied.
    const unknown=sent.find(code=>typeof code==='string'&&/^[a-z][a-z0-9_]{0,63}$/.test(code)&&code!=='owner_request_refused');
    const item=action==='submit'?{...generic,cause:unknown?`The bridge declined this offer with the code ${unknown}, which this Dalan has no text for.`:'The bridge declined this offer without a supported reason.',
      fix:'This send was declined. Check the offer against the tool schema or ask the bridge operator for the refusal detail.'}:generic;
    return {code:item.code,cause_code:item.code,request_certainty:'declined',error:item.cause,requester_advice:[item]};
  }
  const code=mutationSent||error?.kind!=='http'?'owner_result_unconfirmed':'owner_request_refused';
  const item=adviceFor(code);
  return {code,cause_code:code,request_certainty:mutationSent?'unconfirmed':'not_sent',error:item.cause,requester_advice:[item]};
}

// A scoped selection refusal is authoritative for this attempt, not an earlier
// submit that may have reached the bridge.
export function nativeSelectionDisposition(error,{priorSubmitUncertain=false}={}) {
  if(!isContinuingSelectionCode(error?.code)) return null;
  const selection=requesterErrorFields(error,{mutationSent:true,action:'submit'});
  if(selection.request_certainty!=='declined'||selection.code!==error.code) return null;
  return priorSubmitUncertain
    ?{clearPending:false,info:requesterErrorFields(null,{mutationSent:true})}
    :{clearPending:true,info:selection};
}

const safeId = value => typeof value === 'string' && /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,127}$/.test(value) ? value : undefined;
const readAdminPosts = new Set(['/submit-preview', '/owner/v1/job/preview-w2', '/owner-states', '/owner-recent-jobs']);
export function adminRequestContext(route,method,payload) {
  const url = new URL(route,'http://admin.invalid');
  const action=({'/owner/v1/job/submit-w2':'submit','/owner/v1/job/preview-w2':'submit-preview'})[url.pathname]??url.pathname.slice(1);
  return {action, requestId:safeId(payload?.assignment?.request_id ?? payload?.id ?? payload?.request_id ?? url.searchParams.get('id')),
    mutation: !['GET','HEAD'].includes(method) && !readAdminPosts.has(url.pathname)};
}
export function requesterTransportFields({action,requestId,mutation}, {mayHaveReachedBridge=true,stopped=false}={}) {
  const uncertain = mutation && mayHaveReachedBridge;
  const reason = uncertain ? 'owner_result_unconfirmed' : 'owner_response_unavailable';
  // Nothing listens on the local socket: say so, instead of blaming a reply that nobody could have given.
  const item = adviceFor(stopped ? 'dalan_not_running' : reason), id=safeId(requestId);
  return {error:item.cause,code:reason,cause_code:reason,acceptable:acceptabilityOf(reason),request_certainty:uncertain?'unconfirmed':'not_sent',
    ...(safeId(action)?{action}:{}),...(id?{request_id:id}:{}),fix:[item.fix],requester_advice:[item]};
}
export const publicOwnerDenial = () => requesterErrorFields({owner_access_unavailable:true});
