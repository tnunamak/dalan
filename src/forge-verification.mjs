// Who checked a finished job's change, and with what result (docs/design/forge-verification.md).
// Each label is set by the one function that reads its source, so a weaker source can never be shown as a stronger one:
// bridge_verified from the bridge's delegated result, forge_ci from the forge for the exact published head SHA,
// worker_attested from the worker's own runs. not_run carries every reason with its fix.
import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ghEnv } from './gh-env.mjs';
import { FORGE_OBSERVATION_CONTRACT_VERSION } from './contract-versions.mjs';
import { redactSinkText } from './redaction.mjs';
import { normalizeForgeObservation } from './forge-observation.mjs';

// Same file and line format as the materialize audit log of PR #945, so both write one record.
export const PUBLICATION_LOG = 'materialize-audit.jsonl';
// GitHub usually creates check runs within a minute of a push; after this long, none means the repository has no CI for it.
export const FORGE_START_GRACE_MS = 10 * 60 * 1000;
const repoPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, sha40 = /^[a-f0-9]{40}$/, sha256 = /^[a-f0-9]{64}$/;
const text = (value, max = 200) => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, max) : null;
export const prNumber = (url, repo) => { const prefix = 'https://github.com/' + repo.toLowerCase() + '/pull/', tail = String(url).toLowerCase().startsWith(prefix) ? String(url).slice(prefix.length) : '';
  return /^[1-9]\d{0,9}$/.test(tail) ? Number(tail) : null; };
const githubUrl = value => typeof value === 'string' && /^https:\/\/github\.com\/[^\s]{1,400}$/.test(value) ? value : null;

function readLog(file) {
  try {
    const entry = fs.lstatSync(file);
    if (!entry.isFile() || entry.isSymbolicLink()) return [];
    return fs.readFileSync(file, 'utf8').split('\n').flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
  } catch { return []; }
}

// One line per confirmed draft: the binding from job and sealed patch to the head SHA Dalan verified on the forge.
// A publication on a base that moved also records where the base was, where it was at publication and how far behind (v3:479 receipt);
// the head is still the original verified commit. archive_only marks it stale.
export function recordPublication(grantFile, { request_id, repo, patch_sha256, branch, pr_url, head_sha, generation, visibility, base_moved, stale }, now = new Date()) {
  const log = path.join(path.dirname(grantFile), PUBLICATION_LOG);
  if (readLog(log).some(row => row?.request_id === request_id && row.pr_url === pr_url && row.head_sha === head_sha)) return;
  fs.appendFileSync(log, JSON.stringify({ at: now.toISOString(), request_id, repo, patch_sha256, branch, pr_url, head_sha, ...(Number.isSafeInteger(generation) ? { generation } : {}), ...(['public', 'private', 'internal'].includes(visibility) ? { visibility } : {}), ...(base_moved ? { base_moved, ...(stale === true ? { stale: true } : {}) } : {}) }) + '\n', { mode: 0o600 });
}

// M-140: the generation of a publication is the ledger's (publication-operations.mjs), never counted from this log; a record here only
// repeats the generation the ledger gave.

// The newest record for this job and, when known, this exact repository and sealed patch. A record for another patch is not this result.
export function readPublication(grantFile, requestId, { repo = null, patchSha256 = null } = {}) {
  const valid = row => row?.request_id === requestId && typeof row.repo === 'string' && repoPattern.test(row.repo) &&
    sha40.test(row.head_sha ?? '') && sha256.test(row.patch_sha256 ?? '') &&
    prNumber(row.pr_url, row.repo) !== null &&
    (!repo || row.repo.toLowerCase() === repo.toLowerCase()) && (!patchSha256 || row.patch_sha256 === patchSha256);
  return readLog(path.join(path.dirname(grantFile), PUBLICATION_LOG)).filter(valid).at(-1) ?? null;
}

// The job a branch was published for. A branch Dalan named after the job (dalan/<id>) says so itself; a content-addressed one
// (dalan/v1/<hash>) says nothing, so only the publication record can answer, and a branch with no record belongs to no known job.
export function readPublicationByBranch(grantFile, branch, { repo = null } = {}) {
  const found = readLog(path.join(path.dirname(grantFile), PUBLICATION_LOG)).filter(row => row?.branch === branch && typeof row.request_id === 'string'
    && (!repo || String(row.repo).toLowerCase() === repo.toLowerCase())).at(-1);
  return found ? { request_id: found.request_id, repo: found.repo, patch_sha256: found.patch_sha256, head_sha: found.head_sha, generation: found.generation ?? null } : null;
}

// One read of the forge with the requester's own gh. Throws a forge_ci_unreadable error with gh's (redacted) words.
function forgeApi(route, { gh, timeoutMs }) {
  const r = spawnSync(gh, ['api', '-H', 'Accept: application/vnd.github+json', route], { env: { ...ghEnv(), GH_HOST: 'github.com' },
    encoding: 'utf8', timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 8 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  if (r.error || r.status !== 0) {
    const said = redactSinkText(String(r.stderr || r.error?.message || '').trim()).replace(/\s+/g, ' ').slice(-300);
    throw Object.assign(new Error('forge_ci_unreadable: gh api ' + route + ' failed' + (said ? ': ' + said : '')), { code: 'forge_ci_unreadable' });
  }
  try { return JSON.parse(r.stdout); }
  catch { throw Object.assign(new Error('forge_ci_unreadable: gh api ' + route + ' did not return JSON'), { code: 'forge_ci_unreadable' }); }
}

// Two reads by commit SHA with the requester's own gh.
export function readForgeChecks({ repo, headSha, gh = process.env.DALAN_GH || 'gh', timeoutMs = 10000 }) {
  const api = route => forgeApi(route, { gh, timeoutMs });
  return { checkRuns: api(`repos/${repo}/commits/${headSha}/check-runs?filter=latest&per_page=100`), status: api(`repos/${repo}/commits/${headSha}/status?per_page=100`) };
}

// Abortable owner follow: never outlive the poll or hold its deadline with
// synchronous subprocess work. The checked repo/head come from the owner ledger.
export async function readForgeChecksBounded({repo,headSha,signal,gh=process.env.DALAN_GH||'gh'}) {
  const api=route=>new Promise((resolve,reject)=>{
    execFile(gh,['api','-H','Accept: application/vnd.github+json',route],
      {env:{...ghEnv(),GH_HOST:'github.com'},encoding:'utf8',timeout:9500,signal,killSignal:'SIGKILL',maxBuffer:8*1024*1024},
      (error,stdout)=>{if(error)return reject(error);try{resolve(JSON.parse(stdout));}catch(error){reject(error);}});
  });
  const checks=await api(`repos/${repo}/commits/${headSha}/check-runs?filter=latest&per_page=100`);
  signal?.throwIfAborted();
  const status=await api(`repos/${repo}/commits/${headSha}/status?per_page=100`);
  return {checkRuns:checks,status};
}

// Where the published branch is now (v3:480: a link is today's observation, not the published candidate). Returns the head SHA.
export function readPublishedHead({ repo, branch, gh = process.env.DALAN_GH || 'gh', timeoutMs = 10000 }) {
  const sha = forgeApi(`repos/${repo}/git/ref/heads/${branch}`, { gh, timeoutMs })?.object?.sha;
  if (!sha40.test(sha ?? '')) throw Object.assign(new Error('forge_ci_unreadable: the branch ref had no commit'), { code: 'forge_ci_unreadable' });
  return sha;
}

// Compare the published head with the branch's head now. Never "verified": current, stale (it moved or is gone) or unknown (not readable).
export function headObservation(publication, readHead, now = Date.now()) {
  const base = { published: publication.head_sha, branch: publication.branch ?? null, observed_at: new Date(now).toISOString() };
  if (typeof publication.branch !== 'string' || !publication.branch) return { state: 'unknown', ...base, detail: 'no branch is recorded for this publication' };
  let current;
  try { current = readHead({ repo: publication.repo, branch: publication.branch }); }
  catch (error) {
    // A branch the forge says is gone has moved on from the published head; any other failure only means Dalan could not look.
    return /HTTP 404|Not Found/i.test(String(error?.message)) ? { state: 'stale', ...base, current: null, detail: 'the branch is gone' }
      : { state: 'unknown', ...base, detail: String(error?.message ?? error).slice(0, 200) };
  }
  return current === publication.head_sha ? { state: 'current', ...base, current } : { state: 'stale', ...base, current };
}

const PASSED = new Set(['success']), SKIPPED = new Set(['neutral', 'skipped', 'stale']);
// The forge's answer for one commit. Only entries that name this exact SHA count; everything else is ignored, never reused.
export function forgeVerdict({ checkRuns, status }, { publication, now = Date.now() }) {
  const headSha = publication.head_sha;
  const runs = Array.isArray(checkRuns?.check_runs) ? checkRuns.check_runs.filter(run => run?.head_sha === headSha) : [];
  const statuses = status?.sha === headSha && Array.isArray(status.statuses) ? status.statuses : [];
  const checks = [
    ...runs.map(run => ({ name: text(run.name), kind: 'check_run', conclusion: text(run.conclusion, 40), url: githubUrl(run.html_url),
      state: run.status !== 'completed' ? 'pending' : PASSED.has(run.conclusion) ? 'passed' : SKIPPED.has(run.conclusion) ? 'skipped' : 'failed' })),
    ...statuses.map(row => ({ name: text(row?.context), kind: 'status', conclusion: text(row?.state, 40), url: githubUrl(row?.target_url),
      state: row?.state === 'success' ? 'passed' : row?.state === 'pending' ? 'pending' : 'failed' })),
  ];
  const incompleteRuns = Number.isSafeInteger(checkRuns?.total_count) && checkRuns.total_count > (checkRuns.check_runs?.length ?? 0);
  const incompleteStatuses = status?.sha === headSha && Number.isSafeInteger(status?.total_count) && status.total_count > statuses.length;
  const incomplete = incompleteRuns || incompleteStatuses;
  const has = state => checks.some(check => check.state === state);
  const state = has('failed') ? 'failed' : incomplete ? null : has('pending') ? 'pending' : has('passed') ? 'passed' : null;
  const base = { head_sha: headSha, pr_url: publication.pr_url, repo: publication.repo, observed_at: new Date(now).toISOString() };
  if (state) return { entry: { label: 'forge_ci', state, by: `${publication.repo} CI on ${headSha.slice(0, 12)} (${publication.pr_url})`, ...base, checks } };
  if (incomplete) return { reason: 'forge_ci_unreadable', detail: incompleteRuns ? `more than ${checkRuns.check_runs?.length ?? 0} check runs; Dalan read only the first page` : `more than ${statuses.length} statuses; Dalan read only the first page`, ...base };
  const age = now - Date.parse(publication.at);
  // Nothing has reported yet on a fresh draft: CI may not have started. Say pending, not "no CI".
  if (!checks.length && Number.isFinite(age) && age >= 0 && age < FORGE_START_GRACE_MS)
    return { entry: { label: 'forge_ci', state: 'pending', by: `${publication.repo} CI on ${headSha.slice(0, 12)} (${publication.pr_url})`, ...base, checks, note: 'no check has started yet' } };
  return { reason: 'forge_ci_none', ...base };
}

// Every reason a change can stay unchecked, with what to do about it. Placeholders: {id}, {repo}.
const publish = 'Have the repository\'s CI check it: dalan materialize {id} --dir CHECKOUT (or dalan_publish), then dalan get {id}.';
const hostPlan = 'Or check it on your computer: dalan checks enable {repo}, add a verification_plan for {repo} in checks.json, and submit with --execution host.';
const hostCouldNotRun = reason => ['The owner host could not run the verification plan (' + reason + '); see dalan get {id} --json.', publish];
const FIXES = {
  owner_plan_not_recorded: [publish, hostPlan],
  bridge_verification_not_recorded: [publish, hostPlan],
  owner_plan_empty: ['The owner verification_plan for {repo} lists no checks; add check IDs to it.', publish],
  owner_plan_invalid: ['The owner verification_plan for {repo} is invalid; fix it in checks.json.', publish],
  grant_ended_before_finish: ['This result arrived after the job\'s deadline. The bridge kept the report and its change as a sealed patch, but applied and checked nothing.', publish],
  host_execution_not_used: ['The job ran without owner host execution; resubmit with --execution host to use owner checks.', publish],
  worker_started_check_only: ['Only the worker ran checks, which Dalan does not count as verification.', publish, hostPlan],
  dependency_preparation_timed_out: ['The owner host ran out of time preparing dependencies; run dalan prepare-deps on a checkout of {repo}, then resubmit.', publish],
  dependency_preparation_failed: ['The owner host could not prepare the check\'s dependencies (its setup command or a tool failed); this is not a test failure. Read the setup output with dalan get {id}, fix the setup entry for {repo} in checks.json, then resubmit.', publish],
  scope_paths_read_isolation_unavailable: ['A check needs to read the whole checkout; grant a repository-wide read for {repo} if you mean to.', publish],
  // {worker_check} names the worker's check only when one ran on the delivered change (v3 Amendment 3 item 4).
  owner_verification_sensitive_paths_present: ['Owner verification can\'t run while the repository tracks files marked sensitive; remove them from the tree{worker_check_or}remove them from your sensitive-paths policy if they aren\'t secret{worker_check}.', publish],
  credential_isolation_unavailable: ['The owner host did not run the check: a directory the check would see holds your GitHub login or your home directory (for example a toolchain on DALAN_TOOL_PATH). Move it out, then resubmit.', publish],
  no_check_for_changed_paths: ['No owner check covers the changed files; add one for {repo} (dalan checks enable {repo} --check CHECK --argv JSON).', publish],
  check_not_allowlisted: ['The check is not allowed on the owner host; allow it with dalan checks enable {repo}.', publish],
  inputs_withheld: ['The worker\'s checkout lacked files withheld as sensitive, so its check could not test the change; the owner\'s check or the repository\'s CI checks the sealed result.', publish],
  host_busy: ['The owner host was busy, so the owner check did not run for this result. Resubmit, or publish for forge CI.', publish],
  companion_declaration_missing: ['The owner check for {repo} names a companion declaration that is not in the job\'s base commit, so no setup or command ran. Commit the declaration at the approved path, or update the check\'s companion entry in checks.json, then resubmit.', publish],
  companion_digest_mismatch: ['The companion declaration in the job\'s base commit differs from the digest the owner approved, so no setup or command ran. If the change is expected, approve the new digest in the check\'s companion entry for {repo} in checks.json, then resubmit.', publish],
  // R-094: one entry for both moments: at submit (no check plan was frozen) and on the owner host (the check did not run).
  owner_verification_config_unavailable: ['The owner\'s checks.json could not be read, when this job was submitted (so no check plan was frozen for it) or by the owner host (so the owner check did not run). Make the file readable (owner-only, mode 0600) and valid for {repo}, then resubmit.', publish],
  setup_cancelled: ['The owner check\'s setup was stopped before it finished, so the check did not run for this result; this is not a test failure. Resubmit, or publish for forge CI.', publish],
  sensitive_policy_unavailable: ['The owner host could not read your sensitive-paths policy, so the owner check did not run. Restore a valid mode-0600 submission policy, then resubmit.', publish],
  verification_permission_changed: ['The owner\'s check permissions changed while the check ran, so Dalan did not use its result. If you mean the check to run, allow it with dalan checks enable {repo}, then resubmit.', publish],
  verification_permission_unavailable: ['Dalan could not read the owner\'s check permissions when the check finished, so it did not use its result. Fix checks.json and the host check allowlist for {repo}, then resubmit.', publish],
  no_tests_ran: ['The check exited 0 but ran no tests, so it did not check the change; this is not a test failure. Make the owner check for {repo} in checks.json run the tests, then resubmit.', publish],
  evidence_below_minimum: ['The check ran and did not fail, but the owner plan requires observed test cases and this version of Dalan cannot observe them yet. To accept this check, lower the minimum to attested exit in the verification_plan for {repo}.', publish],
  check_still_running: ['A host check was still running when the worker finished, so its result is not part of this report.', publish],
  ...Object.fromEntries(['host_execution_not_admitted', 'verification_install_unsupported', 'verification_definition_changed', 'host_execution_input_mismatch',
    'host_immutable_snapshot_unavailable', 'host_stop_unverified', 'host_execution_unavailable', 'candidate_changed', 'required_checks_not_run',
    'bridge_check_missing', 'candidate_not_recorded', 'candidate_identity_not_recorded', 'verification_interrupted', 'verification_interrupted_unconfirmed',
    'verification_materialization_interrupted', 'verification_materialization_not_scheduled', 'verification_materialization_unavailable', 'verification_not_settled', 'verification_session_lost', 'verification_lease_expired_repeatedly',
    'owner_requirements_invalid', 'verifier_unavailable', 'candidate_digest_unavailable'].map(reason => [reason, hostCouldNotRun(reason)])),
  // The sealed patch could not be turned into a tree to check (v3 Amendment 3 item 4): nothing ran, and it is not a test failure.
  patch_does_not_apply: ['The sealed patch does not apply to the job\'s base commit, so the owner check had no changed tree to run on; this is not a test failure. Read the report with dalan get {id}.', publish],
  ...Object.fromEntries(['candidate_materialization_failed', 'sealed_patch_unavailable', 'sealed_patch_invalid', 'candidate_root_not_private', 'candidate_checkout_unavailable',
    'candidate_base_unavailable', 'candidate_tree_unavailable'].map(reason => [reason, ['Dalan could not build the changed tree from the sealed patch (' + reason + '), so the owner check did not run for this result; this is not a test failure. Read the report with dalan get {id}.', publish]])),
  not_published: [publish],
  forge_ci_none: ['The repository\'s CI ran no check on the published commit; add a workflow that runs on pull_request, or use owner host checks.', hostPlan],
  forge_ci_unreadable: ['Dalan could not read the forge\'s checks; check gh auth status --hostname github.com, then dalan get {id}.'],
  no_change_to_check: ['Nothing to check: the job made no change. If you expected one, read the report with dalan get {id}.'],
};
export const NOT_RUN_REASONS_WITH_FIXES = Object.freeze(Object.keys(FIXES));
export function notRunFix(reason, { id = 'ID', repo = 'OWNER/REPO', workerChecked = false } = {}) {
  const fix = Object.hasOwn(FIXES, reason) ? FIXES[reason] : null;
  const lines = fix ?? ['Dalan did not check it (' + reason + ').', publish];
  return lines.map(line => {
    const filled = fix && reason === 'owner_verification_sensitive_paths_present'
      ? line.replaceAll('{worker_check_or}', workerChecked ? ', ' : ', or ')
        .replaceAll('{worker_check}', workerChecked ? ', or rely on the worker\'s verified check' : '')
      : line;
    return filled.replaceAll('{repo}', repo || 'OWNER/REPO').replaceAll('{id}', id || 'ID');
  });
}

function checkEvidence(value) {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return null; }
}

// Only a passing check on the delivered change is something an owner can rely on. The latest run of each check
// on that change decides: a pass followed by a failure of the same check is not something to rely on.
export const workerCheckedDelivered = job => {
  const patch = jobPatchSha256(job);
  if (!patch) return false;
  const passed = row => {
    const evidence = checkEvidence(row?.evidence);
    const phase = row?.phase ?? evidence?.phase;
    return row?.status === 'completed' && phase === 'check' && row.exit_code === 0 &&
      !row.timed_out && !row.cancelled && !row.skipped_segments &&
      !evidence?.timed_out && !evidence?.cancelled && !evidence?.skipped_segments;
  };
  const rows = [job?.report?.workspace_evidence?.checks, job?.checks].flatMap(list => Array.isArray(list) ? list : []);
  const latest = new Map();
  for (const row of rows) if (row?.diff_sha256 === patch) latest.set(row.check_id ?? '', passed(row));
  return [...latest.values()].some(Boolean);
};

// The bridge's own verdict, only from the bridge-derived delegated result (issuer bridge_finish).
function bridgeEntry(verification) {
  if (!verification) return null;
  const pending = verification.state === 'not_run' && verification.reason === 'verification_pending';
  if (!['passed', 'failed'].includes(verification.state) && !pending) return null;
  const plan = verification.plan?.id ? ` (plan ${verification.plan.id} v${verification.plan.version})` : '';
  return { label: pending ? 'bridge_pending' : 'bridge_verified', state: pending ? 'pending' : verification.state, by: 'owner host checks' + plan,
    checks: (verification.checks ?? []).map(check => ({ name: check.check_id, state: check.state, ...(check.reason ? { reason: check.reason } : {}) })) };
}
// What the worker said it ran. Data from the worker, labelled so, never the answer to "was it checked".
function workerEntry(job) {
  const runs = (Array.isArray(job?.worker_runs) ? job.worker_runs : []).filter(run => Number.isInteger(run?.exit_code));
  return runs.length ? { label: 'worker_attested', state: 'reported', by: 'the worker (not checked by Dalan)',
    runs: runs.map(run => ({ command: text(run.command, 300), exit_code: run.exit_code })) } : null;
}

export const jobRepo = job => { const repo = job?.assignment?.inputs?.[0]?.github_repo; return typeof repo === 'string' && repoPattern.test(repo) ? repo : null; };
export const jobPatchSha256 = job => { const sha = job?.report?.workspace_evidence?.patch_artifact?.sha256; return sha256.test(sha ?? '') ? sha : null; };

// Convert the exact forge verdict, not a caller-supplied assurance label.
export function observationFromVerdict(publication,verdict,now=Date.now()) {
  const observed=verdict?.entry??verdict;
  if(!observed||observed.head_sha!==publication.head_sha||observed.pr_url!==publication.pr_url)
    return null;
  const state=verdict.entry?.state??(verdict.reason==='forge_ci_none'?'none':verdict.reason==='forge_ci_unreadable'?'unreadable':null);
  if(!['passed','failed','pending','none','unreadable'].includes(state))return null;
  const checks=verdict.entry?.checks??[];
  // Bounded storage must never truncate a pass into existence. If a full
  // set exceeds the recording contract, do not emit a partial observation.
  if(!Array.isArray(checks)||checks.length>100)return null;
  return {contract_version:FORGE_OBSERVATION_CONTRACT_VERSION,request_id:publication.request_id,
    patch_sha256:publication.patch_sha256,repo:publication.repo,head_sha:publication.head_sha,pr_url:publication.pr_url,
    state,checks,reason:verdict.reason??(state==='pending'?'forge_ci_pending':null),
    observed_at:observed.observed_at??new Date(now).toISOString()};
}

// Only pass an observation projected from the Store after binding it to the
// server's current owner publication. Never use a report payload as this input.
export function storedForgeEntry(row,job) {
  if(!row||job?.status!=='finished'||row.patch_sha256!==jobPatchSha256(job)||
     row.repo!==jobRepo(job)||!sha40.test(row.head_sha??'')||prNumber(row.pr_url,row.repo)===null)return null;
  const base={head_sha:row.head_sha,pr_url:row.pr_url,repo:row.repo,observed_at:row.observed_at,recorded_at:row.recorded_at};
  if(['passed','failed','pending'].includes(row.state))return {entry:{label:'forge_ci',state:row.state,
    by:`${row.repo} CI on ${row.head_sha.slice(0,12)} (${row.pr_url})`,...base,checks:row.checks}};
  return {reason:row.reason,...base};
}

const pickForge = forge => Object.fromEntries(['detail', 'head_sha', 'pr_url'].filter(key => forge[key]).map(key => [key, forge[key]]));
/** The answer for one finished job. forge is the result of forgeVerdict, or {reason} when no forge read applies. */
export function verificationEvidence(job, { forge = null, repo = jobRepo(job), publication = null, recordedForge = null } = {}) {
  const id = job?.request_id ?? 'ID';
  const verification = job?.report?.delegated_result?.verification ?? null;
  forge ??= storedForgeEntry(recordedForge,job);
  // The published head is always the verified candidate (a moved base is never rebased), so the bridge's verdict is this head's.
  const evidence = [bridgeEntry(verification), forge?.entry ?? null, workerEntry(job)].filter(Boolean);
  const decisive = evidence.find(entry => entry.label === 'bridge_verified')
    ?? evidence.find(entry => entry.label === 'forge_ci')
    ?? evidence.find(entry => entry.label === 'bridge_pending');
  if (decisive) return { label: decisive.label, state: decisive.state, by: decisive.by, evidence };
  const reasons = [];
  if (!jobPatchSha256(job)) reasons.push('no_change_to_check');
  else {
    reasons.push(verification ? verification.reason : 'bridge_verification_not_recorded');
    if (forge?.reason) reasons.push(forge.reason);
  }
  return { label: 'not_run', state: 'not_run', by: null,
    reasons: [...new Set(reasons.filter(Boolean))].map(reason => ({ reason, ...(forge?.reason === reason ? pickForge(forge) : {}), fix: notRunFix(reason, { id, repo, workerChecked: workerCheckedDelivered(job) }) })),
    evidence };
}

// Legacy local evidence is permitted only when the bridge lacks this read
// capability. A negotiated negative answer or a denied/uncertain read is not
// permission to use an unrelated local publication as the current one.
const forgeRouteUnavailable='forge_observation_route_unavailable';
export function forgeObservationHttpErrorFields(status,value) {
  return status===404&&value?.code===forgeRouteUnavailable?{code:forgeRouteUnavailable}:{};
}
export function forgeObservationRouteMissing(error) {
  return error?.http_status===404&&error?.code===forgeRouteUnavailable;
}
const recordObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const canonicalTime = value => typeof value === 'string' && Number.isFinite(Date.parse(value))
  && new Date(Date.parse(value)).toISOString() === value;
const invalidOwnerReply = (code='forge_observation_response_invalid') =>
  Object.assign(new Error(code), {code});

// Validate the fenced projection before showing evidence or observing CI.
export function decodeOwnerForgeEvidence(reply,job) {
  if(!recordObject(reply)||!Object.hasOwn(reply,'generation_fence'))throw invalidOwnerReply();
  if(reply.generation_fence!==1)throw invalidOwnerReply('forge_observation_version_unsupported');
  const {binding,current}=reply;
  const lastAttempt=Object.hasOwn(reply,'last_attempt')?reply.last_attempt:null;
  if(binding===null&&current===null&&lastAttempt===null)return {binding:null,current:null};
  const repo=jobRepo(job),patch=jobPatchSha256(job);
  if(!recordObject(binding)||job?.status!=='finished'||binding.job_status!=='finished'||
    typeof job.request_id!=='string'||!job.request_id||binding.request_id!==job.request_id||
    !repo||binding.repo!==repo||!patch||binding.patch_sha256!==patch||
    typeof binding.head_sha!=='string'||!sha40.test(binding.head_sha)||
    typeof binding.pr_url!=='string'||!binding.pr_url.startsWith('https://github.com/'+repo+'/pull/')||
    prNumber(binding.pr_url,repo)===null||typeof binding.branch!=='string'||!binding.branch.trim()||
    !Number.isSafeInteger(binding.generation)||binding.generation<1||!canonicalTime(binding.published_at))
    throw invalidOwnerReply();
  const decodeRow = row => {
    if(row===null)return null;
    if(!recordObject(row)||!canonicalTime(row.recorded_at)||!canonicalTime(row.observed_at)||
      !Object.hasOwn(row,'reason')||(row.reason!==null&&typeof row.reason!=='string')||
      !['repo','patch_sha256','head_sha','pr_url'].every(key=>row[key]===binding[key]))
      throw invalidOwnerReply();
    try {
      const {state,checks,reason,observed_at}=normalizeForgeObservation({
        contract_version:FORGE_OBSERVATION_CONTRACT_VERSION,request_id:binding.request_id,
        patch_sha256:row.patch_sha256,repo:row.repo,head_sha:row.head_sha,pr_url:row.pr_url,
        state:row.state,checks:row.checks,reason:row.reason,observed_at:row.observed_at},
      binding,Date.parse(row.recorded_at));
      return {state,checks,reason,observed_at,recorded_at:row.recorded_at,
        patch_sha256:row.patch_sha256,repo:row.repo,head_sha:row.head_sha,pr_url:row.pr_url};
    } catch { throw invalidOwnerReply(); }
  };
  if(decodeRow(lastAttempt)!==null&&current===null)throw invalidOwnerReply();
  return {binding,current:decodeRow(current)};
}

export async function resolveOwnerJobVerification(job,{readOwnerEvidence, fallback=readJobVerification}={}) {
  if(job?.status!=='finished'||!jobPatchSha256(job)||!jobRepo(job)||typeof readOwnerEvidence!=='function')return fallback(job);
  let reply;
  try {reply=await readOwnerEvidence(job.request_id);}
  catch(error) {
    if(forgeObservationRouteMissing(error))return fallback(job);
    return verificationEvidence(job,{forge:{reason:'forge_ci_unreadable'}});
  }
  try {
    const {binding,current}=decodeOwnerForgeEvidence(reply,job);
    if(binding===null)return verificationEvidence(job,{forge:{reason:'not_published'}});
    return verificationEvidence(job,{recordedForge:current});
  } catch {
    return verificationEvidence(job,{forge:{reason:'forge_ci_unreadable'}});
  }
}

/** CLI entry: bind to the local publication record, read the forge for that SHA, and answer. Never throws. */
export function readJobVerification(job, options = {}) {
  try { return answerJob(job, options); }
  catch { return null; } // A malformed record must not cost the requester the result it is reading.
}
function answerJob(job, { grantFile, read = readForgeChecks, readHead = readPublishedHead, now = Date.now() }) {
  if (job?.status !== 'finished') return null;
  const patch = jobPatchSha256(job), repo = jobRepo(job);
  if (!patch) return verificationEvidence(job, { repo });
  const publication = grantFile ? readPublication(grantFile, job.request_id, { repo, patchSha256: patch }) : null;
  if (!publication) return verificationEvidence(job, { forge: { reason: 'not_published' }, repo });
  let forge;
  try { forge = forgeVerdict(read({ repo: publication.repo, headSha: publication.head_sha }), { publication, now }); }
  catch (error) { forge = { reason: 'forge_ci_unreadable', detail: String(error?.message ?? error).slice(0, 400), head_sha: publication.head_sha, pr_url: publication.pr_url }; }
  return { ...verificationEvidence(job, { forge, repo, publication }), published_head: headObservation(publication, readHead, now) };
}

// The terminal lines of `dalan get`: who checked it, or why nobody did and what to do.
export function verificationLines(view) {
  // A job with no change (a question, a review) has nothing to check; the JSON still says so.
  if (!view || view.label === 'not_run' && view.reasons.every(r => r.reason === 'no_change_to_check')) return [];
  const lines = [];
  if (view.label === 'not_run') {
    lines.push('Checked: not_run (' + view.reasons.map(r => r.reason).join(', ') + ')');
    for (const fix of [...new Set(view.reasons.flatMap(r => r.fix))]) lines.push('  Fix: ' + fix);
  } else {
    const decisive = view.evidence.find(entry => entry.label === view.label);
    const counts = ['passed', 'failed', 'pending', 'skipped'].map(state => [state, decisive.checks.filter(c => c.state === state).length]).filter(([, n]) => n);
    lines.push(`Checked: ${view.label} ${view.state} by ${view.by}${counts.length ? ': ' + counts.map(([s, n]) => n + ' ' + s).join(', ') : ''}`);
    for (const check of decisive.checks.filter(c => c.state === 'failed').slice(0, 5)) lines.push(`  failed: ${check.name}${check.url ? ' ' + check.url : ''}`);
  }
  // The published link is today's observation of a branch, not the candidate Dalan verified, and never a merge check.
  const head = view.published_head;
  if (head?.state === 'current') lines.push('Published head: still ' + head.published.slice(0, 12) + ' (a draft link, not a merge check)');
  else if (head?.state === 'stale') lines.push('Published head: stale; ' + (head.current ? 'the branch is now at ' + head.current.slice(0, 12) + ', not the published ' + head.published.slice(0, 12) : 'the branch is gone') + '; the checks above describe the published head only');
  else if (head) lines.push('Published head: unknown (' + head.detail + '); the checks above describe the published head only');
  // Worker runs already print above with their own worker_reported label (src/worker-runs.mjs).
  return lines;
}
