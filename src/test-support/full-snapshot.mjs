// Test oracle for "a refusal changed nothing": every row of every table that belongs to one assignment, plus the
// files the bridge keeps for it. Built from the live schema, so a table added later is covered automatically.
// A table that has neither a request_id nor a job column must be listed below on purpose; otherwise the
// snapshot throws instead of silently skipping it.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';

// Not scoped to one assignment, and written by background timers or by call accounting that runs before any claim
// check. An authenticated call can record activity and end its own worker's break even if the claim is refused.
// ordinary_rewake_capacity is keyed by worker, subject and connection, and gets pruned independently of jobs.
// worker_starvation_intervals is keyed by worker and written by the background starvation sampler.
// w2_installation_auth_nonces records each nonce a signed installation call spends, before any claim check, so an
// authenticated call that is then refused still spends its nonce. w2_owner_presence is the owner-surface heartbeat
// (observed_at_ms/expires_at_ms), written by presence reports and not by any assignment call.
// settlement_retries, settlement_clock, settlement_profile and settlement_incidents are the settlement drain's own
// bookkeeping (retry backoff, trusted-clock state, profile version, clock incidents), rewritten each drain pass or
// clock check and never by an assignment call. worker_modes is refreshed from every list_pending call (store.mjs
// worker evidence), which is call accounting that runs before any claim check. worker_pauses is the same accounting, and worker_watch is when the alert check last ran.
// transport_sessions records each MCP transport session when it is issued or ends (transport-sessions.mjs), keyed by
// session, worker and subject; the lifecycle of a connection, not of any assignment call.
// settlement_service is the single service-progress row the background settlement drain rewrites each pass
// (opportunity_seq, cutoff_ms, at); the per-job deadline rows are in settlement_envelopes, which has request_id.
// w1_holds is a global allocator table whose rows the background maintenance timer marks expired at their own
// deadline (expireAllocatorHolds), so a deadline passing mid-test is not a refused call's change.
// owner_agents says when a session of the owner was last seen, which every look by such a session writes.
const unscopedIgnored=new Set(['owner_agents','alert_cursors','alert_episodes','break_notices','bridge_state','worker_breaks','scoped_worker_breaks','integration_verifications',
  'learned_limits','lifecycle_daily','lifecycle_retention','ordinary_rewake_capacity','operator_state','protocol_delivery_attempts','schema_migrations','admission_record_migrations','executor_readiness','worker_response_meters','workspace_mirror_generations',
  'subscription_storage_meta','thread_parents','work_owner_since','work_owner_scan','unread_counts','unread_person_messages','unread_turns','worker_activity','worker_calls','worker_pauses','worker_watch','worker_starvation_intervals','w1_holds','settlement_service','transport_sessions','settlement_retries','settlement_clock','settlement_profile','settlement_incidents','worker_modes','w2_installation_auth_nonces','w2_owner_presence','w2_clarify_optin','pickup_digest','pickup_digest_attempts']);
// Not scoped to one assignment, but a refused bound call must not change them.
// hosted_run_caps is keyed by the outer acquisition, which can cover multiple jobs
// and outlive an individual claim. Compare it globally rather than ignoring it.
const unscopedCompared=new Set(['status_assignment_counts','w1_config_generations','w2_approved_attention_routes','w1_exchange_run_starts','publication_observations','relationships','continuing_subagents','hosted_run_caps','messages','agent_messages','subscriptions','t3_audit','registered_tools','tool_grants','tool_registry_log',
  'tool_outbox','tool_idempotency','tool_post_log','tool_registry_meta','worker_sessions',
  'worker_instruction_releases','worker_instruction_input_shapes','worker_instruction_tool_shapes',
  'worker_instruction_receipts','worker_instruction_session_events','w2_bindings','w2_owner_policy','w2_installations','w2_installation_keys','w2_installation_credentials','w2_installation_fences','w2_installation_holds','w2_w24_receipts','w2_w24_binding_receipts','w2_route_certificates','w1_retirement_policy',
  // W1.1 chooser state is per fairness domain: a refusal, preview or contention never moves the pointer,
  // the service counter or the discovery pass.
  'w1_domain_pointer','w1_service_counter','w1_scan',
  // W1 pool configuration changes only through the owner's witnessed writes, never through a claim or its refusal.
  'w1_pools','w1_tenants','w1_pool_audit','w1_route_widths','w1_route_width_audit',
  // Messages to waiting threads, and the owner's switch and limits for them: no worker call writes them.
  'thread_messages','thread_message_settings',
  // The bell for the owner's agents: a refused call rings nobody and moves no message.
  'agent_calls','agent_call_items','agent_call_settings']);

// Only these attachment tables use work as the assignment foreign identity.
const workScoped=new Set(['local_attachment_bindings','local_attachment_manifests','local_attachment_receipts','local_attachment_verifications','local_attachment_refusals']);

// These w2 tables are keyed by effect_key; w2_effects maps an effect to its request_id.
const effectScoped=new Set(['w2_attempts','w2_host_acceptances','w2_host_receipts','w2_host_attempts','w2_resume_fetch_watch']);

// A retiring upload can outlive its artifact metadata row. A durable charge
// names its exact generation; existing metadata can also tie the same ID and path
// to a job. Include both bindings if inconsistent, so the oracle never hides a
// bad attributable row. Completely unattributed cleanup has no owning work.
const retirementScoped=new Set(['workspace_artifact_retirements','workspace_orphan_retirement_charges']);

export function fullSnapshot(db,id) {
  const out={};
  const quote=name=>'"'+name.replaceAll('"','""')+'"';
  const tables=db.prepare("SELECT name,sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
  for(const {name,sql} of tables) {
    const info=db.prepare(`PRAGMA table_info(${quote(name)})`).all();
    const columns=info.map(column=>column.name);
    const order=/WITHOUT\s+ROWID/i.test(sql??'')
      ?info.filter(column=>column.pk>0).sort((a,b)=>a.pk-b.pk).map(column=>quote(column.name)).join(',')
      :'rowid';
    const key=columns.includes('request_id')?'request_id':columns.includes('job')?'job':workScoped.has(name)&&columns.includes('work')?'work':null;
    if(key) { out[name]=db.prepare(`SELECT * FROM ${quote(name)} WHERE ${key}=? ORDER BY ${order}`).all(id); continue; }
    if(name==='input_artifact_generations'||name==='input_artifact_revocations') {
      out[name]=db.prepare(`SELECT g.* FROM ${quote(name)} g
        WHERE EXISTS(SELECT 1 FROM artifacts a WHERE a.request_id=? AND a.id=g.artifact_id)
        ORDER BY ${order}`).all(id);
      continue;
    }
    if(effectScoped.has(name)) {
      out[name]=db.prepare(`SELECT * FROM ${quote(name)} WHERE effect_key IN (SELECT effect_key FROM w2_effects WHERE request_id=?) ORDER BY ${order}`).all(id);
      continue;
    }
    if(retirementScoped.has(name)) {
      out[name]=db.prepare(`SELECT r.* FROM ${quote(name)} r WHERE
        EXISTS(SELECT 1 FROM workspace_upload_retirement_charges c WHERE c.request_id=?1
          AND c.artifact_id=r.artifact_id AND c.path=r.path AND c.file_identity=r.file_identity)
        OR EXISTS(SELECT 1 FROM artifacts a WHERE a.request_id=?1 AND a.id=r.artifact_id AND a.path=r.path)
        ORDER BY ${order}`).all(id);
      continue;
    }
    if(name==='delegated_landing_corrections') {
      out[name]=db.prepare(`SELECT c.* FROM ${quote(name)} c
        WHERE EXISTS(SELECT 1 FROM delegated_results d WHERE d.report_id=c.report_id AND d.request_id=?)
        ORDER BY ${order}`).all(id);
      continue;
    }
    if(name==='delegated_verification_attempt_runs') {
      out[name]=db.prepare(`SELECT r.* FROM ${quote(name)} r
        WHERE r.attempt_id IN (SELECT attempt_id FROM delegated_verification_attempts WHERE request_id=?)
        ORDER BY ${order}`).all(id);
      continue;
    }
    if(name==='forge_publication_links') {
      out[name]=db.prepare(`SELECT l.* FROM ${quote(name)} l
        WHERE l.op_id IN (SELECT op_id FROM publication_operations WHERE request_id=?)
        ORDER BY ${order}`).all(id);
      continue;
    }
    if(name==='note_ack_carriers') {
      out[name]=db.prepare(`SELECT c.* FROM ${quote(name)} c
        WHERE c.claim_id IN (SELECT claim_id FROM claims WHERE request_id=?)
        ORDER BY ${order}`).all(id);
      continue;
    }
    if(name==='note_correction_kind') {
      out[name]=db.prepare(`SELECT * FROM ${quote(name)} WHERE revises_request_id=?1 OR corrected_by=?1 ORDER BY ${order}`).all(id);
      continue;
    }
    if(name==='note_finish_ack_results') {
      out[name]=db.prepare(`SELECT * FROM ${quote(name)} WHERE receipt_id IN (SELECT receipt_id FROM reports WHERE request_id=?) ORDER BY ${order}`).all(id);
      continue;
    }
    if(name==='successor_capacity_refusals') {
      out[name]=db.prepare(`SELECT * FROM ${quote(name)} WHERE prior_id=? ORDER BY ${order}`).all(id);
      continue;
    }
    if(name==='workspace_upload_stage_owners'||name==='workspace_upload_stage_files') {
      out[name]=db.prepare(`SELECT s.* FROM ${quote(name)} s
        WHERE EXISTS(SELECT 1 FROM artifacts a WHERE a.request_id=? AND a.id=s.artifact_id)
        ORDER BY ${order}`).all(id);
      continue;
    }
    if(unscopedCompared.has(name)) { out[name]=db.prepare(`SELECT * FROM ${quote(name)} ORDER BY ${order}`).all(); continue; }
    if(!unscopedIgnored.has(name)) throw new Error(`full snapshot cannot scope table ${name}: add a request_id/job column or list it`);
  }
  return out;
}

// Relative path and sha256 of every file that belongs to the assignment under `root`: any path with a segment equal to
// the request id, or starting with `<id>.`. Everything below a matching directory counts.
export function fileSnapshot(root,id) {
  const out={};
  const walk=(dir,inside)=>{
    let entries;try {entries=fs.readdirSync(dir,{withFileTypes:true});} catch(error) {if(error.code==='ENOENT')return;throw error;}
    for(const entry of entries.sort((a,b)=>a.name<b.name?-1:1)) {
      const full=path.join(dir,entry.name),matches=inside||entry.name===id||entry.name.startsWith(id+'.');
      if(entry.isDirectory()) walk(full,matches);
      else if(matches) {
        // Background cleanup after an accepted call may remove a file between
        // readdir and read. A vanished file is left out, so it still differs
        // from a snapshot that recorded it.
        try {
          out[path.relative(root,full)]=entry.isSymbolicLink()?'symlink:'+fs.readlinkSync(full):
            createHash('sha256').update(fs.readFileSync(full)).digest('hex');
        } catch(error) {if(error.code!=='ENOENT')throw error;}
      }
    }
  };
  walk(root,false);
  return out;
}

// Names of the columns that differ between two rows (or [] when equal).
export function changedColumns(before,after) {
  return Object.keys({...before,...after}).filter(key=>
    Object.hasOwn(before??{},key)!==Object.hasOwn(after??{},key)||!isDeepStrictEqual(before?.[key],after?.[key]));
}
