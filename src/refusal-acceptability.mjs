// One closed answer to "could this work have been accepted?" for every typed requester refusal code.
//   yes_after_fix  the same work is admissible once the named fix is applied (or the named wait ends)
//   no             this work can never be admitted on this route; the fix changes what is being asked for
//   unknown        the bridge cannot tell (transport uncertain, outcome unread); never paired with a retry hint
// A code missing here serializes as "unknown" and fails scripts/refusal-acceptability-test.mjs, so a new code must be classified.
const classes = {
  yes_after_fix: ['admission_deferred','send_not_stored','implementation_untested','t3_metadata_timeout','missing_scope','missing_inputs','pinned_source_unavailable','invalid_field','invalid_schema','invalid_acceptance_checks','invalid_path','invalid_output_paths',
    'unknown_scope_path','ambiguous_path','unknown_path','undeclared_path','contradictory_scope','diff_outside_scope','sensitive_path','task_hidden','authority_claim',
    'scope_too_wide','brief_too_large','expected_output_too_large','instructions_too_large','missing_test_scope','invalid_valid_until',
    'head_sha_unsupported','validity_expired','expired','worker_pin_required','no_eligible_worker','agent_not_connected','continuing_worker_conflict','worker_paused',
    'worker_break','usage_break','usage_cap','queue_depth','queue_full','background_capacity_full','capacity_full','capability_unsupported','capability_unavailable',
    'host_checks_unrunnable','check_prerequisites_unmet','check_metadata_unreadable','unknown_request','relationship_not_found','relationship_ended',
    'capability_not_enabled','dalan_not_running','sensitive_policy_unavailable','rate_limited','requester_rate_limit','requester_live_text_job','systemd_unavailable',
    'context_too_large','context_not_plain_text','context_invalid_selection','context_unsupported_document','context_unsupported_file',
    'context_selection_changed','context_absolute_metadata','context_invalid_utf8','context_requires_literal_brief','context_selection_required','context_root_unavailable',
    'invalid_work_assignment','implementation_worker_required','implementation_source_required','implementation_writable_scope_required',
    'invalid_repository_inputs','multiple_repository_inputs','invalid_repo','invalid_base','base_unresolved','request_incomplete','build_input_unpublished','working_tree_read_only','working_tree_unavailable','input_patch_too_large','w1_configuration_unverified',
    'invalid_publication','note_too_large','output_paths_in_review','output_paths_with_patch','output_path_taken','invalid_input_patch','symlink_in_scope','unknown_override',
    'work_offer_conflict','owner_approval_required','input_ref_required','input_unverified','immutable_input_unsupported',
    'worker_authority_revoked','confirmation_required','confirmation_stale','recipient_not_registered','settlement_capacity_full','successor_settlement_capacity_full','settlement_service_unverified','clock_unverified','settlement_version_unverified','principal_unverified',
    'human_confirmation_required','pairing_plan_changed','pairing_window_too_long','pairing_window_open',
    'action_required','invalid_action','consumer_required','invalid_consumer','consumer_changed','action_changed','consumer_unreachable',
    'publication_binding_unavailable','publication_route_unqualified','invalid_arguments','invalid_acceptance_checks','work_contract_version_unsupported','invalid_attempt_controls','invalid_submit_controls','stated_minutes_too_long',
    'invalid_named_check','scope_representation_limit','return_mode_unsupported','return_mode_invalid','return_mode_requires_native_tasks','return_mode_conflict','worker_push_invalid','worker_push_not_requester','worker_push_not_owner','worker_push_changed','worker_push_misplaced','worker_push_route_unsupported','patch_artifact_mismatch','deleted','bridge_quiescing','work_artifact_slow','confined_workspace_unavailable'],
  no: ['stale_question','withdrawal_key_conflict','sensitive_path_hard','secret_content','output_path_sensitive','provider_refused','provider_refusal','guardian_denied','owner_access_unavailable','owner_cancelled',
    'input_scope_revoked','input_bytes_unavailable',
    'context_sensitive_content_withheld','context_path_withheld','context_local_requester_required',
    'bounded_archive_read_unqualified','bounded_archive_read_scope_unknown','deadline_unverified','settlement_deadline','confirmation_declined','blocked_binding_changed','worker_run_cannot_send','work_artifact_changed','artifact_held_files'],
  unknown: ['skipped_by_bridge','check_failed','worker_blocked','no_work_visible','transport_error','adapter_error','lease_expired','delivery_unconfirmed','delivery_failed','owner_response_unavailable',
    'owner_result_unconfirmed','owner_request_refused','refused','cli_deadline','cli_exec_failed','wait_interrupted','wait_reply_invalid',
    'wait_identity_mismatch','work_offer_unverified','work_receipt_unconfirmed','work_artifact_unavailable','work_artifact_inline_limit',
    'owner_work_capability_unavailable','active_correction_unavailable','context_limit_unavailable','context_policy_unavailable',
    'context_selection_unavailable','context_invalid_manifest','context_digest_mismatch','offer_inspection_unavailable','note_reply_invalid','not_published','successor_refusal_unconfirmed','settlement_fault','eligibility_unverified'],
};
export const REFUSAL_ACCEPTABILITY = Object.freeze(Object.fromEntries(
  Object.entries(classes).flatMap(([cls, codes]) => codes.map(code => [code, cls]))));
export const ACCEPTABLE_CLASSES = Object.freeze(Object.keys(classes));
export const acceptabilityOf = code => (typeof code === 'string' && Object.hasOwn(REFUSAL_ACCEPTABILITY, code)) ? REFUSAL_ACCEPTABILITY[code] : 'unknown';

// A retry instruction in prose or fields. Only a yes_after_fix refusal may carry one.
export const retryWord = /\b(retry|retrying|resend|resubmit|resubmitted|again|repeat|repeating)\b/i;
export const carriesRetryHint = body => body?.retry_after_seconds !== undefined || body?.retryable === true && body?.request_certainty !== 'not_sent' ||
  [].concat(body?.fix ?? []).some(text => typeof text === 'string' && retryWord.test(text));

// Stamp the class on a refusal body; a refusal that is not yes_after_fix never carries a retry field.
export function withAcceptability(body, code = body?.code, given) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return body;
  const acceptable = given ?? acceptabilityOf(code);
  if (acceptable === 'yes_after_fix') return { ...body, acceptable };
  // A read that sent nothing may stay marked retryable even when the class is unknown: repeating it cannot repeat an effect.
  const readOnlyRetry = acceptable === 'unknown' && body.request_certainty === 'not_sent';
  const { retry_after_seconds, retryable, ...rest } = body;
  return { ...rest, ...(readOnlyRetry && retryable !== undefined ? { retryable } : {}), acceptable };
}
