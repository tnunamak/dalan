import { safeGithubFailure } from './github-fetch-failure.mjs';
import { NO_WORK_YET } from './worker-signs.mjs';
import {SUCCESSOR_CAPACITY_FULL,safeSuccessorCapacityRefusal} from './w4-successor-capacity.mjs';
import { ownerActionProblem } from './owner-http-problems.mjs';
import { secretContentRule } from './redaction.mjs';
import { checkedHeldPlace, checkedSecretPlace, secretPlaceText } from './secret-place.mjs';
import { STATED_MINUTES_TOO_LONG, otherWorkers, validStatedMinutes } from './stated-minutes.mjs';
import { acceptabilityOf, retryWord, withAcceptability } from './refusal-acceptability.mjs';
import { safeHiddenLabel, taskHiddenFix, taskHiddenMessage } from './hidden-text.mjs';

export const HOST_CHECK_SCOPE_FIX = 'For a tested change with a narrow scope, ask the owner to set check_read_scope "repository" for this repository in checks.json; its checks then read the whole repository. Or set scope_paths to ["."] and name the allowed edits in the brief. Do not switch to --execution worker or none to get past this: neither runs the owner\'s checks.';
// The code and certainty stay unchanged. The detail is a closed fact, never provider prose.
export function notStoredAdvice(failure) {
  const item=adviceFor('send_not_stored');
  const detail={
    rate_limit:["GitHub's rate limit has been reached.", 'Run `gh auth login` as the bridge service user for a higher limit, or wait until the limit resets.'],
    auth:['GitHub did not accept the sign-in or cannot show this repository.', 'Run `gh auth status` and `gh auth login` as the bridge service user with access.'],
    network:['The connection to GitHub failed.', 'Check the bridge service computer’s internet connection, then send the same request_id.'],
    unknown:['GitHub did not provide the code. Dalan cannot tell whether the repository is inaccessible or the download failed.', 'Check access and the connection on the bridge service computer before trying again.'],
  }[safeGithubFailure(failure)];
  if(!detail) return item;
  return {...item,cause:`Dalan could not get this job ready, so nothing was sent and no job exists. ${detail[0]}`,fix:detail[1]};
}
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
  refused:['admission','Dalan refused this job and gave no reason that can be shown.','Nothing was queued. Compare each field with the tool schema and change what differs. If nothing differs, tell your user and show them `dalan status`.'],
  invalid_named_check:['admission','A named check in the job is not written correctly.','Write each named check as the tool schema shows it. If it cannot be written that way, ask your user whether to go without it.'],
  scope_representation_limit:['admission','The repository is too large to send with its sensitive files left out.','Name the files or directories the job needs in scope_paths.'],
  invalid_submit_controls:['admission','A submit option has a value that is not accepted.','Compare execution, worker, priority_class, requirements and minutes with the tool schema.'],
  invalid_attempt_controls:['admission','assignment.attempts is not accepted.','Leave out assignment.attempts, or give only pin (a worker name), opt_out (true or false) and allow (a list of worker names).'],
  work_contract_version_unsupported:['admission','This Dalan does not support the work contract version that was sent.','Leave out the work contract version. If the job is refused without it too, ask your user to update Dalan and its plugin together.'],
  return_mode_unsupported:['admission','That return mode is not supported for this job.','Ask your user whether the result may go to their inbox instead; then leave the return mode out.'],
  return_mode_invalid:['admission','That return mode is not supported for this job.','Ask your user whether the result may go to their inbox instead; then leave the return mode out.'],
  return_mode_requires_native_tasks:['admission','That return mode needs a client with MCP Tasks.','Ask your user whether the result may go to their inbox instead; then leave the return mode out.'],
  return_mode_conflict:['admission','The return mode does not agree with where the result was asked to go.','Ask your user whether the result may go to their inbox instead; then leave the return mode out.'],
  work_offer_conflict:['admission','A different job already has this request ID.','Read the first job by its ID, or send this one under a new request_id.'],
  patch_artifact_mismatch:['admission','The patch that was sent does not match the named stored patch.','Read the stored patch again and send its exact ID and digest.'],
  deleted:['admission','The job with this ID was deleted.','Send the work under a new request_id.'],
  bridge_quiescing:['admission','Dalan is restarting and took no new job.','Wait a minute, then send the same job again.'],
  confined_workspace_unavailable:['admission','The protected workspace that this job needs is not available on the computer that runs Dalan.','Ask your user to set up the workspace (`dalan status` shows what is missing), or ask your user whether to go without it.'],
  successor_refusal_unconfirmed:['admission','Dalan cannot tell whether it refused the linked job.','Look for the job by its ID with dalan_jobs or dalan_result before you do anything else.'],
  invalid_publication:['admission','publication is not one of the accepted values.','Set publication to the one your user asked for: patch_only, branch or draft.'],
  admission_deferred:['admission','No worker can take this job now, so Dalan did not queue it.','Wait for retry_after_seconds if the reply gives it, or a few minutes, then send the same job. If it is refused again, ask your user to look at `dalan status`.'],
  implementation_untested:['admission','Dalan will not run tests on this change.','For a tested change, send it with execution host if your user has set up a check for this repository. Otherwise ask your user who will test it.'],
  t3_metadata_timeout:['admission','Dalan could not check the T3 destination in time, so it queued nothing.','Wait a minute, then send the same job. If it is refused again, ask your user to check T3.'],
  agent_not_connected:['admission','The agent that was named is not connected to this trial.','Tell your user which agent is connected, and ask whether it may have the job. Do not send it there without asking.'],
  missing_scope:['admission','The job does not say which files of the repository it may use.','Add the permitted repository-relative files or directories to scope_paths.'],
  missing_inputs:['admission','The job names files but no exact repository revision.','Add the permitted repository and exact base revision, or remove the repository scope. For code in no GitHub repository, put the code in brief and leave out execution_scope.'],
  pinned_source_unavailable:['admission','The worker cannot get the exact revision that this job names.','No job was created. Pin a base_sha that is pushed to the repository. If it is pushed, ask your user whether the worker may read this repository. Do not use another revision instead.'],
  invalid_acceptance_checks:['admission','required_acceptance_checks must be a list of named owner check IDs.','Remove required_acceptance_checks or use only check IDs listed in the repository owner\'s verification_plan.acceptance_checks; omit the field if you have no authorized IDs. Put free-text acceptance wishes in the brief.'],
  invalid_field:['admission','A field of the job has the wrong type.','Compare each field with the tool schema and correct its type, then send the job.'],
  invalid_schema:['admission','The job has fields that are not valid.','Compare each field with the tool schema, correct what differs, then send the job.'],
  invalid_path:['admission','A scope path is not repository-relative.','Use explicit repository-relative file or directory paths.'],
  invalid_output_paths:['admission','The requested output paths are invalid.','Name each new file by its path in the repository, and only new files.'],
  unknown_scope_path:['admission','A requested scope path is not at the pinned revision.','Check the revision. A file the job must create is not a scope path: list it in output_paths (exact new files, builds only). To review a head that adds files, give the base and the head in inputs [{github_repo,base_sha,head_sha}].'],
  // The next three come only from an older Dalan: a name in the text no longer stops a job.
  ambiguous_path:['admission','A path reference is ambiguous.','Use the full repository-relative path.'],
  unknown_path:['admission','A referenced file could not be located at the pin.','Check the pinned revision and use the full repository-relative path.'],
  undeclared_path:['admission','The brief contains an invalid path, or one with `..`.','Remove the reference or use a permitted repository-relative path.'],
  contradictory_scope:['admission','The fields of this job that list files disagree.','Use the same files in scope_paths, output_paths and the brief.'],
  diff_outside_scope:['admission','The patch extends beyond the declared scope.','Limit the patch to the permitted scope. New files the job may add must be listed in output_paths; for a review, pin the head with inputs head_sha and scope the files the head changes that exist at the head.'],
  sensitive_path:['admission','A path is not permitted in the submission.','Narrow scope_paths and the brief to permitted files. To read a whole directory or repository, name the directory or leave scope_paths out: Dalan leaves secret files out and tells you which. For a build, name only permitted files in scope_paths.'],
  sensitive_path_hard:['admission','The job names a file that Dalan never sends, such as a key or a credential file.','Remove that path and its contents from scope_paths and the brief.'],
  secret_content:['admission','A part of the job text looks like a password or a key, so Dalan did not take the job.','Take the secret out and refer to it by name. If it is made up, write it so that it says so, for example with EXAMPLE in it.'],
  task_hidden:['admission','The worker could not read this task: a part of its text looks like a secret, and Dalan hides it from workers.','Reword the task so that nothing in it looks like a password or a key, and do not end a text with such a word. If it is a real secret, take it out and refer to it by name.'],
  authority_claim:['admission','The job text says that something is approved, and Dalan cannot confirm that.','Take that sentence out. If the approval is needed, ask your user.'],
  scope_too_wide:['admission','The repository scope is too broad.','Narrow it to the files needed for the result.'],
  brief_too_large:['admission','The brief exceeds its size limit.','Shorten the brief without dropping its acceptance criteria.'],
  expected_output_too_large:['admission','The expected output description exceeds its size limit.','Shorten expected_output.'],
  instructions_too_large:['admission','The texts of this job are too long together.','Shorten the brief and the other texts, or name fewer files.'],
  missing_test_scope:['admission','The job asks for tests, but no test file is among its files.','Add the test path to scope_paths, or take the request for tests out of the brief.'],
  invalid_valid_until:['admission','The requested deadline is invalid.','Set valid_until to a future time such as 2030-01-31T12:00:00Z, or leave it out.'],
  publication_binding_unavailable:['admission','The job asks to be published as a branch or draft but names no target branch.','No job was created. Name a target branch: CLI: dalan submit --base BRANCH; MCP: set base_ref on the repository input.'],
  publication_route_unqualified:['admission','The job asks to be published as a branch or draft, and that is not possible for it here.','No job was created. Send it with publication patch_only: you then get the change back, and your user can publish it. To have Dalan publish it, ask your user to permit that for this repository in materialize.json (with "draft": true for a draft and "audience": "public"); the job must then start from that one GitHub repository alone: no inline diff, attached file or earlier job.'],
  head_sha_unsupported:['admission','A change starts from one revision, and this job gives head_sha as well.','Set base_sha to the revision to start from and leave out head_sha. To have a head_sha read, send the job as a review.'],
  validity_expired:['activation','The deadline of this job has passed.','If your user still wants the work, send a new job with a later valid_until and current inputs.'],
  expired:['activation','The job reached its deadline before it was finished.','Read the job with dalan_result. If your user still wants the work, send a new job with current inputs.'],
  owner_cancelled:['activation','The job was cancelled.','Read it with dalan_result: it may have started before it was cancelled. Ask your user before you send a new one.'],
  worker_authority_revoked:['activation','The worker that had this job may no longer work for this Dalan.','This job will not be picked up again. If the worker had started, it may have done part of it. Send the work as a new job to another worker that your user allows.'],
  skipped_by_bridge:['activation','Dalan stopped offering this job to workers.','Read the job with dalan_result, then tell your user. Do not send a second one before that.'],
  worker_pin_required:['admission','This job must name its worker.','Set worker to the one your user chose. If you do not know it, ask your user.'],
  no_eligible_worker:['admission','No worker may take this job.','If the reply has a detail field, it says why for each worker: change what it names. If a worker is not allowed for the repository, ask your user to run `dalan worker allow NAME OWNER/REPO`.'],
  continuing_worker_conflict:['admission','Another worker already has this job.','Leave worker out, or name the one that already has this job. Keep the same subagent_id.'],
  stated_minutes_too_long:['admission','The stated time is longer than the longest job this worker is given.','Leave the worker out or name another one, or cut the job into shorter parts and state the time of each part.'],
  worker_paused:['activation','Dalan is paused, so no worker takes jobs now.','Wait: the pause ends by itself (`dalan status` shows when). To end it now, ask your user to run `dalan resume`.'],
  worker_break:['activation','The worker is on a usage break.','Wait with the same request_id, and do not send a second job.'],
  usage_cap:['activation','The worker has used up its allowance.','Wait until the allowance is renewed, or ask your user whether another worker may have the work.'],
  provider_refusal:['runner','The service that runs the worker refused the work.','Read the refusal with dalan_result and tell your user. Do not send the same work to another worker to get around it.'],
  guardian_denied:['runner','A safety review refused the work.','Read the refusal with dalan_result and tell your user. Do not send the same work to another worker to get around it.'],
  transport_error:['runner','The connection to the worker failed while it ran the job.','Read the job with dalan_result, then tell your user. The worker may have done part of it.'],
  adapter_error:['runner','The program that runs the worker failed during the job.','Read the job with dalan_result, then tell your user. The worker may have done part of it.'],
  usage_break:['activation','The worker is on a usage break.','Wait with the same request_id, and do not send a second job.'],
  queue_depth:['activation','More jobs wait in the queue than this job allows, so Dalan did not queue it.','Wait for other jobs to end, then send the same job.'],
  queue_full:['activation','The queue is full, so Dalan did not take this job.','Wait for other jobs to end, then send the same job.'],
  background_capacity_full:['activation','All places for background jobs are taken, so Dalan did not take this job.','Wait for other jobs to end, then send the same job.'],
  capability_unsupported:['runner','The job asks for something that this worker or this way of running cannot do.','Take that requirement out if the work does not need it. Otherwise ask your user which worker can do it.'],
  capability_unavailable:['runner','The job asks for something that is not ready on the computer that runs Dalan.','Ask your user to run `dalan doctor`, which shows what is missing.'],
  host_checks_unrunnable:['admission','Dalan cannot run the checks with only the files that this job names.',HOST_CHECK_SCOPE_FIX],
  check_prerequisites_unmet:['runner','The checks for this job cannot start: something they need is missing.','Ask your user to run `dalan doctor`, which shows what is missing.'],
  check_metadata_unreadable:['runner','Dalan could not read how the checks for this repository are set up.','Ask your user to look at the checks they set up for this repository.'],
  check_failed:['runner','A check failed.','Read the result with dalan_result and tell your user which check failed.'],
  no_work_visible:['runner','No work of the agent is visible yet. The job still runs.','Tell your user, then keep waiting with dalan_wait. Or cancel it with dalan_cancel, and after that do the task yourself or send it to another worker.'],
  worker_blocked:['runner','The worker says that it cannot go on.','Read its report with dalan_result: it says what is missing. Then tell your user.'],
  provider_refused:['runner','The service that runs the worker refused the work.','Read the refusal with dalan_result and tell your user. Do not send the same work to another worker to get around it.'],
  lease_expired:['runner','The worker stopped answering before it finished.','Do not send a second job. Read this one with dalan_result: if it is queued, wait with dalan_wait; if it has ended, tell your user.'],
  delivery_unconfirmed:['delivery','Dalan cannot tell whether the result was delivered.','Read it with dalan_result. Do not send the job a second time.'],
  delivery_failed:['delivery','Dalan could not deliver the result.','Read it with dalan_result. Do not send the job a second time.'],
  unknown_request:['response','Dalan has no job with this ID, so nothing was queued.','Send the same job with the same request_id (and subagent_id, if it had one).'],
  owner_access_unavailable:['response','Dalan has no job with this ID that you can read. The ID may be wrong, or somebody else may have sent the job.','Check the ID with dalan_jobs. If it is right, ask your user to look with `dalan get ID`.'],
  owner_response_unavailable:['response','Dalan did not answer, so this request changed nothing.','Call dalan_status. If that fails too, tell your user that Dalan does not answer.'],
  dalan_not_running:['response','Dalan is not running on this computer, so nothing was sent.','If you use the trial, it was stopped: ask your user to start it again in its own terminal (`npx @tnunamak/dalan try --local`). For an installed service, look with `dalan service status`. If neither is there, tell your user; do not install it yourself. Try again when Dalan runs.'],
  owner_result_unconfirmed:['response','Dalan did not confirm this request. It may have arrived.','Look with dalan_result and the same request_id, or with dalan_jobs, before you send anything.'],
  send_not_stored:['response','Dalan could not get this job ready, so nothing was sent and no job exists. Dalan cannot tell what prevented the job from being prepared.','Wait a minute, then send the same job with the same request_id. If it fails three times, tell your user.'],
  owner_request_refused:['response','Dalan refused this request and gave no reason that can be shown.','If this was about a job, read it with dalan_result (or `dalan get ID`). If that does not explain it, tell your user and show them `dalan status`.'],
  action_required:['admission','This job does not say what its consumer will do with the result.','Add a one-line action (top-level `action` in the tool call, or --action TEXT) and submit again.'],
  invalid_action:['admission','The action is not 1 to 280 characters of non-blank plain text.','Send a one-line, non-blank plain-text action of at most 280 characters, with no control characters.'],
  consumer_required:['admission','This job names no consumer, so nobody is expected to take its result.','Run it from an agent session (Claude Code or Codex), or name the consumer: --consumer owner-digest, --consumer steward or --thread T3_THREAD_ID (in a tool call: consumer t3:THREAD_ID, subagent:HANDLE, steward or owner-digest; an agent session is written as three words joined by colons: session, then claude or codex, then its ID).'],
  invalid_consumer:['admission','The consumer name is not one Dalan knows.','Name the consumer as t3:THREAD_ID, subagent:HANDLE, steward or owner-digest; an agent session is written as three words joined by colons: session, then claude or codex, then its ID.'],
  consumer_changed:['admission','This request ID was already used with a different consumer.','If this is another job, use a new request_id. If it is the same job, send it with the same consumer as before.'],
  action_changed:['admission','This request ID was already used with a different action.','If this is another job, use a new request_id. If it is the same job, send it with the same action as before.'],
  consumer_unreachable:['admission','The named consumer cannot receive or read this job\'s result, so it would go unread.','Submit with --wait so this caller takes the result in, or name --consumer owner-digest (in a tool call: consumer owner-digest) and read it with dalan_result or `dalan get ID`.'],
  input_ref_required:['admission','The brief names an input that the job does not attach.','For each [[input:ALIAS]] in the brief, name the exact repository file or stored file in input_files, then send the job.'],
  working_tree_read_only:['admission','base \'working-tree\' is for read-only jobs.','Ask your user which they want: a read-only job over the unpushed work, or the work committed and pushed to a branch that the change starts from.'],
  working_tree_unavailable:['admission','The unpushed work of your folder cannot be sent as a diff.','Ask your user whether to push it to a branch and start the job from that branch, or to go without it.'],
  input_patch_too_large:['admission','The unpushed work is too large to travel with the job.','Ask your user whether to push it to a branch and start the job from that branch, or to go without it.'],
  w1_configuration_unverified:['admission','Dalan cannot check one of its own settings, so it took no job.','Ask your user to look at `dalan status` and restart Dalan. The job can be sent unchanged after that.'],
  build_input_unpublished:['admission','The local folder has work that the pushed revision may not have.','Ask your user which they want: the job from a published revision that you name, without the local work, or the local work pushed first.'],
  input_unverified:['admission','An attached input is not the file that the job describes, or it is not kept long enough for the job\'s deadline.','Prepare the input again (a new upload, or the exact file at the named revision) and send the job with the exact fields that you get back.'],
  immutable_input_unsupported:['admission','An input of the job can still change, or is of a kind that Dalan does not take.','Use a full commit ID, or upload the input as a file of a supported type, and send the job with that.'],
  invalid_arguments:['runner','The arguments of this read are not valid.','Correct the entry name, offset or max_bytes, then call again.'],
  bounded_archive_read_unqualified:['runner','This Dalan cannot read archives safely, so it reads none.','Tell your user that this Dalan cannot read archive inputs, or ask for the files without an archive.'],
  bounded_archive_read_scope_unknown:['runner','You can read an archive only while you hold a job that names it.','Read only an archive that your current job names, by its alias.'],
  input_scope_revoked:['activation','An input of this job was withdrawn or replaced after the job was sent, so the job will not start.','Send a new job that names the current input. This one ends at its deadline.'],
  input_bytes_unavailable:['activation','A file that this job needs is gone or has changed, so the job will not start.','Upload the file as a new input and send a new job that names it. This one ends at its deadline.'],
  successor_settlement_capacity_full:['admission','Dalan has too many open jobs to take the linked job. The earlier job and its result are unchanged.','Wait for open jobs to end, then send the same linked job.'],
  settlement_capacity_full:['admission','Dalan has as many open jobs as it may have, so it did not take this one.','Wait for open jobs to end, then send the same job. If that takes too long, tell your user: the limit is settlement_capacity in limits.json.'],
  settlement_service_unverified:['activation','Dalan is not ending overdue jobs on time, so it takes no new work now.','Wait a few minutes, then make the same request. If it is refused again, ask your user to look at `dalan status`.'],
  settlement_fault:['activation','Dalan could not end this job cleanly, so it holds the job for repair.','Read the job with `dalan get ID`, then tell your user that it needs repair. Other jobs are not affected.'],
  clock_unverified:['activation','Dalan cannot be sure of the time yet, so it did nothing with this request. This is normal for about a minute after the computer slept or restarted.','Wait 90 seconds, then make the same request, with the same request_id if it has one. If that is refused too, ask your user to look at `dalan status`.'],
  settlement_version_unverified:['admission','A newer version of Dalan has used this data, so this version takes no new job.','Ask your user to run the newer Dalan, or to run `dalan settlement reconcile-version`.'],
  deadline_unverified:['activation','The job is too close to its deadline to start.','Let this job end. If your user still wants the work, send a new job with a later deadline.'],
  blocked_binding_changed:['activation','The worker that had this job was connected anew, so it cannot go on with the job.','Send the work as a new job. This one ends at its deadline, or cancel it.'],
  eligibility_unverified:['activation','Dalan could not yet check that the worker may go on with this job.','Wait with dalan_wait: Dalan checks it when the worker asks for work. If there is no time left, the job ends at its deadline.'],
  principal_unverified:['activation','Dalan cannot tell which worker is asking.','Ask your user to connect the worker on its own (`dalan connect --worker NAME`), then ask for work again.'],
  settlement_deadline:['activation','The job reached its deadline before it finished.','Read what happened with dalan_result. If your user still wants the work, send a new job with a later deadline.'],
  capacity_full:['activation','This worker already has as many jobs as it may hold.','Wait for a running job to finish. If that takes too long, tell your user: the limit is max_claimed_outer_assignments (or worker_max_claims for one worker) in limits.json.'],
  stale_question:['activation','This question is no longer open for answers.','Read current questions and answer the active question, if one is open.'],
  confirmation_required:['admission','The owner must confirm this exact job, so no job was made.','Ask your user. They confirm this one job with `dalan approve ID --revision DIGEST`; then send the same request. No job exists until then.'],
  confirmation_stale:['admission','The job changed after your user was asked about it, so the approval does not count.','Ask your user to look at the job as it is now and to confirm it with `dalan approve ID --revision DIGEST`.'],
  confirmation_declined:['admission','The owner declined this exact job, so no job was created.','Ask your user what to change. They are not asked about this exact job a second time.'],
  relationship_not_found:['admission','Dalan has no connection to a worker with that ID.','Look at the current ones with `dalan relationships`. To add one, ask your user to run `dalan connect --worker NAME`.'],
  relationship_ended:['admission','This worker is no longer connected to Dalan.','Ask your user to run `dalan connect --worker NAME` (or `dalan connect start --worker NAME`, when the agent uses the private link) and to approve the pairing.'],
  capability_not_enabled:['runner','Repository tools are off for this worker, so it can only answer from the text of the job.','Ask your user to run `dalan service workspace on`, then `dalan worker allow NAME OWNER/REPO`.'],
  sensitive_policy_unavailable:['runner','Dalan cannot use the file that lists the secret paths: it is missing, unreadable or open to other accounts.','Ask your user to restore ~/.config/dot-bridge/submission-policy.json and to run `chmod 600 ~/.config/dot-bridge/submission-policy.json`.'],
  recipient_not_registered:['admission','Dalan may not send results to that destination: your user has not registered it.','Send the job with delivery none and read the result with dalan_result, or ask your user to register the destination.'],
  human_confirmation_required:['admission','Approval is recorded only by a person at a terminal, and this command has no terminal.','Ask your user to run the same command in a terminal and to type the first six characters of the digest it shows. Do not do this for them.'],
  pairing_plan_changed:['admission','The pairing facts changed after the preview, so the approval was not applied.','Your user must read the fresh preview (dalan connect approve CODE --worker NAME --preview), compare it, then approve it again.'],
  pairing_window_too_long:['admission','A pairing window may last at most 10 minutes.','Ask your user to run `dalan connect --worker NAME` with their worker name for a new ten-minute window.'],
  pairing_window_open:['admission','A pairing window is already open and cannot be extended.','Sign in now, wait for it to end, or ask your user to run `dalan connect stop`. To start again, they run the same command as before: `dalan connect --worker NAME`, or `dalan connect start --worker NAME` when the agent uses the private link.'],
  requester_rate_limit:['admission','Agents have started as many jobs without a repository as this Dalan allows for now. All agents without the owner key share that limit.','Wait for retry_after_seconds, then send the same job again. If the limit is too low, ask your user whether they want to raise requester_allowance in limits.json.'],
  requester_live_text_job:['admission','Another job without a repository is still running for an agent, and this Dalan allows only a few at a time. All agents without the owner key share that limit.','Wait for that job to finish, then send the same job again. If the limit is too low, ask your user whether they want to raise requester_allowance in limits.json.'],
  rate_limited:['runner','Too many calls in the last minute.','Wait for the stated retry_after seconds, then call again.'],
  systemd_unavailable:['runner','Host tools need Linux with a systemd user manager.','Tell your user: these tools work only where Dalan runs on Linux and `systemctl --user` works. They do not work on macOS or Windows.'],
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
export const safeSecretPlace=place=>checkedSecretPlace(place,safeExcludedScopePath);
// A file name of a finished patch, which may hold blanks, brackets and other letters than a scope path may.
const safePatchFile=name=>typeof name==='string'&&name.length>0&&name.length<=300&&!/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u.test(name)&&!secretContentRule(name)?name:null;
export const safeHeldPlace=place=>checkedHeldPlace(place,safePatchFile);
const hasPathDetail=code=>code==='sensitive_path'||code==='sensitive_path_hard';
// The assignment fields a refused path can be reported in. Anything else is not echoed.
const pathFields=new Set(['scope_paths','output_paths','read_paths','read_list','brief','expected_output','objective','stop_rule','scope_text','inputs']);
function scopedAdvice(code, path, field, hiddenAfter, secretPlace) {
  const secret_place=code==='secret_content'?safeSecretPlace(secretPlace):null;
  if(secret_place) return {...adviceFor(code),field:secret_place.field,secret_place,cause:`${secretPlaceText(secret_place)} Dalan did not take the job.`};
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
// A reason with no code of its own (`refused`) can still name one at the start of its message. The code that programs read
// stays; the text says the real cause. Only texts of this file are used, and none that tells a sender to send again.
function namedCause(raw) {
  const named=raw?.code==='refused'&&typeof raw.message==='string'?adviceFor(/^([a-z][a-z0-9_]{2,63}): /.exec(raw.message)?.[1]):null;
  return named&&!retryWord.test(named.fix)?{cause:named.cause,fix:named.fix}:{};
}
// The limit and the workers that could take the job, both checked. No free text of the bridge goes in.
function statedMinutesAdvice(item,raw) {
  const limit=raw?.worker_limit_minutes;
  if(item.code!==STATED_MINUTES_TOO_LONG||!validStatedMinutes(limit)) return item;
  const checked=Array.isArray(raw.workers), others=otherWorkers({reasons:[raw]}), parts=`cut the job into parts of at most ${limit} minute${limit===1?'':'s'}`;
  return {...item,worker_limit_minutes:limit,
    cause:`This worker takes jobs of at most ${limit} minute${limit===1?'':'s'}, and the stated time is longer.${checked&&!others.length?' No other worker that may take this job accepts that length.':''}`,
    fix:others.length?`Name another worker (${others.join(', ')}), or ${parts}.`:`${parts[0].toUpperCase()}${parts.slice(1)}.`};
}
function reasonsToAdvice(items,max) {
  const picked=new Map();
  for(const raw of items.slice(0,max)) {
    const found=scopedAdvice(raw?.code,raw?.excluded_path,raw?.field,raw?.hidden_after,raw?.secret_place);
    const advice=found&&statedMinutesAdvice({...found,...namedCause(raw)},raw);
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
  if(row?.status==='blocker')codes.push(row.note===NO_WORK_YET?'no_work_visible':'worker_blocked');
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
  no_eligible_worker:facts.get('no_eligible_worker')[1],
  worker_pin_required:facts.get('worker_pin_required')[1],
  continuing_worker_conflict:facts.get('continuing_worker_conflict')[1],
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
      fix:`Ask your user to run \`dalan connect --worker ${pinned[1]}\` and to approve the pairing${pinned[2]?`, and to run \`dalan worker allow ${pinned[1]} ${pinned[2]}\``:''}, then send it again.`}
      :ended?{...item,cause:`The relationship of each worker that may take this change has ended: ${ended}.`,
      fix:`Ask your user to run \`dalan connect --worker NAME\` for one of them and to approve the pairing, then send it with that \`worker\`.`}
      :closed?{...item,cause:`No worker is allowed for ${closed[1]} yet, so this change has none to go to.${closed[3]?` The relationship has also ended for: ${closed[3]}.`:''}`,
      fix:`Ask your user to run \`dalan worker allow WORKER ${closed[1]}\` (configured: ${closed[2]})${closed[3]?`; one whose relationship ended also needs \`dalan connect --worker WORKER\``:''}, then send it with that \`worker\`.`}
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
      error:'Dalan is restarting and took nothing. Wait a minute, then send the same request.'};
  }
  if(error?.kind==='http'&&error.http_status===503&&error.code==='recovery_point_unverified'&&error.request_certainty==='declined') {
    return {code:error.code,cause_code:error.code,request_certainty:'declined',
      error:'Dalan takes no new work until a backup is checked. Ask your user to run `dalan backup`; Dalan then checks it by itself.'};
  }
  if(error?.kind==='http'&&error.action==='submit'&&error.request_certainty==='declined') {
    const metadata=error.http_status===503&&['t3_metadata_timeout','send_not_stored'].includes(error.code);
    const deferred=error.http_status===409&&error.code==='admission_deferred'&&error.verdict==='defer';
    if(metadata||deferred) {
      const item=error.code==='send_not_stored'?notStoredAdvice(error.github_failure):adviceFor(error.code);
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
      ...(advice[0].worker_limit_minutes===undefined?{}:{worker_limit_minutes:advice[0].worker_limit_minutes}),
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
      const knownFields=new Set([...pathFields,'assignment','checks','publication','base_ref','return_mode','valid_until','required_acceptance_checks']);
      return {code:'owner_request_refused',cause_code:item.code,
        ...(verdicts.has(error.verdict)?{verdict:error.verdict}:{}),
        ...(knownFields.has(error.field)?{field:error.field}:{}),
        request_certainty:'declined',
        error:item.cause,requester_advice:[item]};
    }
    const generic=adviceFor('owner_request_refused');
    // A code with no text here is still named, so that it can be looked up. Nothing else of the reply is copied.
    const unknown=sent.find(code=>typeof code==='string'&&/^[a-z][a-z0-9_]{0,63}$/.test(code)&&code!=='owner_request_refused');
    const item=action==='submit'?{...generic,cause:unknown?`Dalan refused this job with the code ${unknown}, which this version has no text for.`:'Dalan refused this job and gave no reason that can be shown.',
      fix:facts.get('refused')[2].replace('Nothing was queued.','This send was declined.')}:generic;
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
