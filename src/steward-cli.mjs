// `dalan steward tick|check|status`: wires the pass to this bridge home. The bridge calls, the receipts and the CLI's own submit
// come in through `deps`, so the commands behave exactly like the ones an owner types by hand.
import fs from 'node:fs';
import path from 'node:path';
import { defaultPath, ownerReceiptFile } from './paths.mjs';
import { materialize, materializeDecision, readMaterializeGrant } from './patch-apply.mjs';
import { publicationLedgerOver } from './publication-operations-client.mjs';
import { readPublicationByBranch } from './forge-verification.mjs';
import { isDalanBranch, legacyRequestId } from './publication-ref.mjs';
import { baseAdvanceOf, loadStewardPolicy, repoPolicy } from './steward-policy.mjs';
export { baseAdvanceOf };
import { acquirePassLock, openRecord, readLastPass, sha256, stewardDir, writeLastPass } from './steward-record.mjs';
import { runStewardPass } from './steward.mjs';
import { recordedWithoutPullRequest } from './no-pull-request.mjs';
import { baseTipOrNull, buildFixCommit, changesOnBase, publisherRefusal, remoteForRepo } from './steward-git.mjs';
import { ownerStatuses, scanOwnerReceipts } from './steward-receipts.mjs';
import * as github from './steward-github.mjs';
import { loadOwnerWorkers } from './workers.mjs';
import { PUBLISHER_ATTESTATION_FIELDS, publisherAttestationProblem, readPublisherIdentity, readPublisherCredential } from './publisher-credential.mjs';
import { readEnv } from './env.mjs';
import { excerpt, terminalSafeLine } from './terminal-safe.mjs';

const version = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const usage = 'usage: dalan steward tick [--dry-run] [--json] | check [--json] | status [--json] | adopt OWNER/REPO#N [--json]';
const adoptTarget = /^([A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100})#([1-9]\d{0,8})$/;
// Why `dalan submit --json` failed: the refusal of the bridge with its HTTP status when there was one, so that the steward can tell a
// refused job from one whose answer was lost, and a bridge with too many open jobs from a job it does not want.
export function submitFailure(code, stderr) {
  const lines = String(stderr).trim().split('\n').filter(Boolean);
  try {
    const said = JSON.parse(lines.at(-1));
    if (typeof said?.error === 'string') {
      const kept = ['code', 'subreason', 'request_certainty'].filter(name => typeof said[name] === 'string').map(name => [name, said[name]]);
      return Object.assign(new Error(said.error), Number.isInteger(said.http_status) ? { http_status: said.http_status } : {}, Object.fromEntries(kept));
    }
  } catch {}
  return new Error(`submit failed (exit ${code}): ${lines.slice(-2).join(' ')}`);
}
export const stewardPolicyFile = home => defaultPath(home, '.config/dot-bridge', 'steward.json');

// deps: { home, root, receipts, request(route,method,payload,headers), receiptFor(id), downloadBytes(artifactId, headers), submitFile(payloadText, worker, execution) }
export function createStewardOps(deps, { policy, grantFile = defaultPath(deps.home, '.config/dot-bridge', 'materialize.json'), fetchGithub = github } = {}) {
  const headers = id => ({ 'x-owner-capability': deps.receiptFor(id).token });
  const getJob = id => deps.request('/get?id=' + encodeURIComponent(id) + '&peek=1', 'GET', null, headers(id));
  const remoteFor = (clone, repo) => remoteForRepo(clone, repo);
  const publisherIds = new Map(); // These ops live for one pass, so GitHub is asked for the account's number once in it.
  return {
    scanReceipts: options => scanOwnerReceipts(deps.receipts, options),
    statuses: (items, options) => ownerStatuses((route, method, payload) => deps.request(route, method, payload), items, options),
    getJob,
    owns: id => fs.existsSync(ownerReceiptFile(deps.receipts, id)),
    listPulls() {
      throw Object.assign(new Error('publisher_identity_unverified: automatic pull-request discovery needs independently verified publisher identity. No publisher credential was opened; review the known pull requests yourself.'),{local_code:'publisher_identity_unverified'});
    },
    baseFailures: (repo, branch) => fetchGithub.baseBranchFailures(repo, branch),
    failureBrief: (repo, failed) => fetchGithub.failureBrief(repo, failed),
    getPull: (repo, number) => fetchGithub.pullByNumber(repo, number),
    // The pass supplies only a previously recorded exact repository/number.
    getRecordedPull: (repo, number) => fetchGithub.pullByNumber(repo, number),
    ...(fetchGithub.publisherNumericId && fetchGithub.recordedPullIdentity && fetchGithub.branchActivity ? {
      async recordedPublisherId(repo) {
        const identity = readPublisherIdentity(grantFile);
        if (!identity?.covers(repo)) return null;
        const login = identity.attestation.principal;
        if (!publisherIds.has(login)) publisherIds.set(login, fetchGithub.publisherNumericId(login));
        return publisherIds.get(login);
      },
      async recordedPullIdentity(repo, number) { return fetchGithub.recordedPullIdentity(repo, number); },
      branchActivity: (repo, branch, head) => fetchGithub.branchActivity(repo, branch, head),
    } : {}),
    openPullsOfBranch: (repo, branch) => fetchGithub.openPullsOfBranch(repo, branch),
    baseTip: (repo, entry, base) => baseTipOrNull({ clone: entry.clone, repo, remote: remoteFor(entry.clone, repo), base }),
    changesOnBase: (repo, entry, pull, baseTip) => changesOnBase({ clone: entry.clone, repo, remote: remoteFor(entry.clone, repo), base: pull.base ?? entry.pr_base, baseTip, ...(pull.number ? { number: pull.number } : { branch: pull.head }), headSha: pull.headSha }),
    grantFingerprint() { try { return sha256(fs.readFileSync(grantFile)); } catch { return ''; } },
    previewPublication(options) { return this.materialize({ ...options, dryRun: true }); },
    async materialize({ id, clone, prBase, recordPrepared, dryRun = false, byName = false }) {
      const h = headers(id);
      // Every question and every write of the steward says that no person asked for it.
      const ask = (route, payload) => deps.request(route, 'POST', { ...payload, automatic: true }, h);
      // The Store's proof, as `dalan materialize` asks for it: with every read of the job, so also right before each write.
      let proof = null;
      const readJob = async () => {
        const job = await getJob(id), effect = job?.report?.delegated_result?.requirements?.publication;
        proof = null;
        if (effect === 'branch' || effect === 'draft') {
          const answer = await ask('/publication/proof', { id, effect }).catch(error => {
            // An absent proof can be final; an unavailable bridge has said nothing about the proof.
            if (error?.http_status >= 400 && error.http_status < 500) return null;
            throw error;
          });
          proof = answer?.proof?.effect === effect ? answer.proof : answer?.code ? { refusal: answer.code } : null;
        }
        return job;
      };
      const got = await readJob();
      return materialize({ id, got, grantFile, dir: clone, dryRun, standingOnly: true, automatic: true, byName, defaultPrBase: prBase, recordPrepared, ledger: publicationLedgerOver(ask),
        recheck: readJob, download: art => deps.downloadBytes(art.artifact_id, h) }, { verifyW4: () => proof });
    },
    async readPublicationReceipt(id, operation) {
      const reply=await deps.request('/publication/show?op='+encodeURIComponent(operation)+'&stored=1','GET',null,headers(id));
      return reply?.op ?? null;
    },
    // The job a content-addressed branch was published for, from the publication record.
    requestIdForBranch: (branch, repo) => readPublicationByBranch(grantFile, branch, { repo })?.request_id ?? null,
    // Builds the fix commit and keeps it in the clone. Nothing is written to the remote.
    async buildFix({ clone, repo, branch, expectedSha, originalRequestId, got, art, message }) {
      // The owner's publisher setting is judged before the patch is even downloaded (v3:591): a setting only the owner can change is
      // not retried, and the refusal names which part is missing or invalid.
      const publisher = readPublisherCredential(grantFile);
      if (!publisher) {
        const field = publisherAttestationProblem(grantFile);
        if (field) throw Object.assign(new Error(`steward: publisher_attestation_invalid: publisher.json fails on ${field}, so no fix commit was built. Fix: correct that field in publisher.json (required: ${PUBLISHER_ATTESTATION_FIELDS.filter(name => name !== 'commit_email').join(', ')})`), { local_code: 'publisher_attestation_invalid' });
      }
      if (!publisher || !publisher.covers(repo)) throw publisherRefusal(publisher ? 'publisher_credential_scope' : 'publisher_credential_missing', repo);
      let source;
      try { source = await getJob(originalRequestId); }
      catch { throw Object.assign(new Error('the original job’s writable scope could not be read'), { local_code: 'steward_fix_scope_retry' }); }
      if (source?.request_id !== originalRequestId || typeof source.status !== 'string') {
        throw Object.assign(new Error('the original job’s owner response could not be verified'), { local_code: 'steward_fix_scope_retry' });
      }
      if (source.status !== 'finished' || source.cancellation_requested ||
          source.authority_revoked || source.revised_by || source.publication_authority?.ended === true ||
          (source.required_capabilities != null && (!Array.isArray(source.required_capabilities) || source.required_capabilities.length !== 0))) {
        throw Object.assign(new Error('the original job’s writable scope could not be verified'), { local_code: 'steward_fix_scope_unverified' });
      }
      // An identified, finished reply whose assignment did not survive the read is the same could-not-be-read
      // class as a null reply: retry it. Only a well-formed reply that disproves the authority is terminal.
      if (!Array.isArray(source.assignment?.inputs) || typeof source.report?.outcome !== 'string') {
        throw Object.assign(new Error('the original job’s writable scope could not be read'), { local_code: 'steward_fix_scope_retry' });
      }
      if (source.report.outcome !== 'completed' || source.assignment.inputs.filter(input => typeof input?.github_repo === 'string' && input.github_repo.toLowerCase() === repo.toLowerCase() && /^[a-f0-9]{40}$/.test(input.base_sha)).length !== 1) {
        throw Object.assign(new Error('the original job’s writable scope could not be verified'), { local_code: 'steward_fix_scope_unverified' });
      }
      const bytes = await deps.downloadBytes(art.artifact_id, headers(got.request_id));
      const recorded = got.report?.created_at, ms = Date.parse(recorded);
      return buildFixCommit({ clone, remote: remoteFor(clone, repo), branch, expectedSha, patchBytes: bytes, originalAssignment: source.assignment, message, repo,
        commitDate: Number.isFinite(ms) ? `${Math.floor(ms / 1000)} +0000` : null, publisher });
    },
    submit: ({ payload, worker, execution }) => deps.submitFile(payload, worker, execution),
    decide: (id, decision, note) => deps.request('/decide', 'POST', { id, decision, note }, headers(id)),
    // The owner's own record that the result was used: the merge commit and the pull request URL (Store.integrated).
    integrated: (id, revision, receipt) => deps.request('/lifecycle', 'POST', { id, type: 'integrated', revision, receipt }, deps.operatorHeaders()),
  };
}

const parseDetail = text => { try { return JSON.parse(text) ?? {}; } catch { return {}; } };
const describe = pass => pass.actions.map(item => `${item.object}  ${item.action}  ${item.result}`);

function checkPolicyAgainstHome(policy, deps) {
  const problems = [];
  let workers = null;
  try { workers = loadOwnerWorkers(readEnv('DALAN_WORKERS_FILE') || defaultPath(deps.home, '.config/dot-bridge', 'workers.json')); } catch { /* an unreadable worker list is reported by the bridge itself */ }
  for (const [name, entry] of Object.entries(policy.repos)) {
    if (!fs.existsSync(path.join(entry.clone, '.git'))) problems.push(`repos.${name}.clone: ${entry.clone} is not a git clone. Fix: clone the repository there or correct the path`);
    if (entry.repair && workers && !workers.workers.has(entry.repair.worker)) problems.push(`repos.${name}.repair.worker: this bridge does not know a worker named "${entry.repair.worker}". Fix: use a name from \`dalan status\``);
  }
  return problems;
}

// Returns {result, plain, exitCode}. Errors from the policy are thrown with their fix text.
export async function stewardCommand(args, deps, seams = {}) {
  const [sub, ...rest] = args.filter(arg => arg !== '--json');
  const dryRun = rest.includes('--dry-run');
  if (sub === 'adopt' ? rest.length !== 1 || !adoptTarget.test(rest[0]) : !['tick', 'check', 'status'].includes(sub) || rest.some(arg => arg !== '--dry-run') || (dryRun && sub !== 'tick')) throw new Error(usage);
  const json = args.includes('--json'), file = stewardPolicyFile(deps.home), dir = stewardDir(deps.home);
  const policy = loadStewardPolicy(file);
  if (sub === 'status') return status(dir, policy, json);
  if (!policy) return { result: `no steward policy at ${file}; nothing to do`, plain: true, exitCode: 0 };
  const problems = checkPolicyAgainstHome(policy, deps);
  if (problems.length) throw Object.assign(new Error(`steward policy: ${problems[0]}`), { fix: problems.slice(1) });
  const ops = seams.ops ?? createStewardOps(deps, { policy });
  if (sub === 'adopt') return adopt(rest[0], { policy, ops, dir, json });
  // A preview takes no lock and opens the record read-only: it can write nothing, not even by mistake.
  const preview = sub === 'check' || dryRun;
  const unlock = preview ? () => {} : acquirePassLock(dir);
  const record = openRecord(dir, { dryRun: preview, readOnly: preview });
  const started = new Date();
  try {
    const pass = await runStewardPass({ policy, record, ops, dryRun: preview });
    const ok = pass.errors.length === 0;
    if (!preview) writeLastPass(dir, { started_at: started.toISOString(), finished_at: new Date().toISOString(), version, policy_sha256: policy.policy_sha256, ok, counts: pass.counts, errors: pass.errors, refused: pass.refused ?? [] });
    const exitCode = ok ? 0 : sub === 'check' ? 2 : 1;
    if (json) return { result: { ok, dry_run: preview, policy_sha256: policy.policy_sha256, ...pass }, plain: false, exitCode };
    const lines = [...describe(pass), ...pass.errors.map(error => `error  ${error.object}  ${error.message}`),
      `${preview ? 'Would do' : 'Did'} ${pass.actions.length} action${pass.actions.length === 1 ? '' : 's'}; ${pass.errors.length} error${pass.errors.length === 1 ? '' : 's'}.`];
    if (sub === 'check') lines.unshift(`policy ${file} is valid (${Object.keys(policy.repos).length} repositor${Object.keys(policy.repos).length === 1 ? 'y' : 'ies'})`);
    return { result: lines.join('\n'), plain: true, exitCode };
  } finally { record.close(); unlock(); }
}

// `dalan steward adopt OWNER/REPO#N`: the owner says the head of this pull request is Dalan's, so the steward may repair it. A pull
// request published before the steward ran has a head the steward never pushed and is otherwise treated as a person's.
async function adopt(target, { policy, ops, dir, json }) {
  const [, repoArg, number] = adoptTarget.exec(target), pr = Number(number);
  const refuse = (problem, fix) => { throw new Error(`steward adopt: ${target} ${problem}. Fix: ${fix}`); };
  const entry = repoPolicy(policy, repoArg);
  if (!entry) refuse('is in a repository the steward policy does not list', 'add the repository to steward.json');
  if (!entry.repair) refuse('is in a repository with no repair entry', 'add a repair entry for the repository in steward.json');
  const pull = await ops.getPull(entry.name, pr);
  if (!pull) refuse('does not exist', 'check the number');
  const jobId = legacyRequestId(pull.head) ?? (isDalanBranch(pull.head) ? ops.requestIdForBranch?.(pull.head, entry.name) : null);
  if (!jobId) refuse(`has the branch ${pull.head}, which no Dalan publication record names`, 'the steward only adopts pull requests that Dalan opened');
  if (!(await ops.owns(jobId))) refuse(`belongs to job ${jobId}, and this bridge home holds no receipt for it`, 'run the command in the home that submitted the job');
  if (pull.state !== 'open' || pull.merged) refuse('is not open', 'there is nothing to repair');
  const unlock = acquirePassLock(dir), record = openRecord(dir);
  try {
    record.addPushed(entry.name, pr, pull.headSha);
    const expected=`https://github.com/${entry.name.toLowerCase()}/pull/${pr}`;
    if(pull.number===pr&&String(pull.url).toLowerCase()===expected&&/^[a-f0-9]{40}$/.test(pull.headSha))
      record.note(`adopt:${entry.name}#${pr}`,`${entry.name}#${pr}`,'adopt',JSON.stringify({job:jobId,head:pull.headSha,pr,branch:pull.head,url:pull.url}));
    record.forget(`human_owned:${entry.name}#${pr}`);
    record.forget(`pr:${entry.name}#${pr}`);
  } finally { record.close(); unlock(); }
  const result = { adopted: true, repo: entry.name, pull_request: pr, head: pull.headSha };
  return { result: json ? result : `adopted ${entry.name}#${pr}: its head ${pull.headSha.slice(0, 7)} is recorded locally; automatic repair still requires the original publication and GitHub publisher proof`, plain: !json, exitCode: 0 };
}

function status(dir, policy, json) {
  const last = readLastPass(dir);
  const db = fs.existsSync(path.join(dir, 'steward.sqlite')) ? openRecord(dir, { readOnly: true }) : null;
  try {
    const rows = db?.all() ?? [];
    const observed = new Map(rows.filter(row=>row.action==='pr_observed').map(row=>[row.object,row.detail]));
    const pulls = rows.filter(row => row.action === 'pr_state' && !['merged', 'closed'].includes(row.detail) && !['merged','closed'].includes(observed.get(row.object))).map(row => {
      const refused = rows.filter(r=>r.object===row.object&&r.action==='fix_job'&&parseDetail(r.detail).reason==='fix_not_sent').at(-1);
      // A pending readback is not a confirmed refusal. Show only the latest repair observation
      // for this pull request, not a reason from a superseded repair or another pull request.
      const latest = row.detail === 'fix_waiting' ? rows.filter(r => r.object === row.object && r.action === 'fix_job')
        .reduce((last, r) => !last || r.updated_at >= last.updated_at ? r : last, null) : null;
      const detail = parseDetail(latest?.detail);
      const pending = ['retry', 'intent'].includes(latest?.state) && detail.reason === 'repair_readback_unverified' &&
        typeof detail.message === 'string' && detail.message.trim()
        ? excerpt(terminalSafeLine('Repair status unconfirmed: ' + detail.message.trim()), 300) : null;
      return { pull_request: row.object, state: row.detail, since: row.updated_at, ...(refused&&['fix_not_sent','needs_owner'].includes(row.detail)?{reason:parseDetail(refused.detail).message}:pending?{reason:pending}:{}) };
    });
    const record = db?.stateCounts() ?? {};
    // Jobs the bridge could not give a state for, and the reason, so they are not lost in the record.
    const unreadable = rows.filter(row => row.action === 'ineligible' && /^owner_state_error/.test(parseDetail(row.detail).reason ?? '')).map(row => ({ job: row.object, reason: parseDetail(row.detail).reason, since: row.updated_at }));
    // Every finished change of the last week without a pull request, and why.
    const without = db ? recordedWithoutPullRequest(db, rows) : [];
    const summary = { policy: policy ? { sha256: policy.policy_sha256, repos: Object.keys(policy.repos) } : null, last_pass: last, record, pull_requests: pulls, owner_state_errors: unreadable, without_pull_request: without };
    if (json) return { result: summary, plain: false, exitCode: 0 };
    const lines = [policy ? `policy: ${Object.keys(policy.repos).join(', ')}` : 'policy: none (no steward.json)',
      last ? `last pass: ${last.finished_at} ${last.ok ? 'ok' : 'with errors'}; ${Object.entries(last.counts).map(([key, value]) => `${key.replaceAll('_', ' ')} ${value}`).join(', ')}` : 'last pass: none yet',
      ...(last?.errors ?? []).map(error => `  error ${error.object}: ${error.message}`),
      `record: ${Object.entries(record).map(([key, value]) => `${key} ${value}`).join(', ') || 'empty'}`,
      ...pulls.map(pr => terminalSafeLine(`${pr.pull_request}  ${pr.state.replaceAll('_', ' ')}${pr.reason?': '+pr.reason:''}`)),
      ...unreadable.map(item => `${item.job}  ${item.reason}`),
      ...without.slice(0, 20).map(item => terminalSafeLine(`${item.job}  no pull request: ${item.reason}`)),
      ...(without.length > 20 ? [`and ${without.length - 20} more; all of them: dalan steward status --json`] : [])];
    return { result: lines.join('\n'), plain: true, exitCode: 0 };
  } finally { db?.close(); }
}
