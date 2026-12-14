// `dalan steward tick|check|status`: wires the pass to this bridge home. The bridge calls, the receipts and the CLI's own submit
// come in through `deps`, so the commands behave exactly like the ones an owner types by hand.
import fs from 'node:fs';
import path from 'node:path';
import { defaultPath, ownerReceiptFile } from './paths.mjs';
import { materialize, materializeDecision, readMaterializeGrant } from './patch-apply.mjs';
import { loadStewardPolicy, repoPolicy } from './steward-policy.mjs';
import { acquirePassLock, openRecord, readLastPass, sha256, stewardDir, writeLastPass } from './steward-record.mjs';
import { runStewardPass } from './steward.mjs';
import { applySealedPatchToBranch, conflictingPaths, remoteForRepo } from './steward-git.mjs';
import * as github from './steward-github.mjs';
import { recentJobOptions, recentReceiptProofs } from './recent-requester-jobs.mjs';
import { loadOwnerWorkers } from './workers.mjs';
import { readEnv } from './env.mjs';

const version = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const usage = 'usage: dalan steward tick [--dry-run] [--json] | check [--json] | status [--json]';
export const stewardPolicyFile = home => defaultPath(home, '.config/dot-bridge', 'steward.json');

// deps: { home, root, receipts, request(route,method,payload,headers), receiptFor(id), downloadBytes(artifactId, headers), submitFile(payloadText, worker, execution) }
export function createStewardOps(deps, { policy, grantFile = defaultPath(deps.home, '.config/dot-bridge', 'materialize.json'), fetchGithub = github } = {}) {
  const headers = id => ({ 'x-owner-capability': deps.receiptFor(id).token });
  const getJob = id => deps.request('/get?id=' + encodeURIComponent(id) + '&peek=1', 'GET', null, headers(id));
  const remoteFor = (clone, repo) => remoteForRepo(clone, repo);
  return {
    // The newest owner receipts in this home, which is where a job finished since the last pass shows up.
    async listOwned() {
      const { items } = recentReceiptProofs(deps.receipts);
      const jobs = [];
      for (let i = 0; i < items.length; i += 40) {
        const page = await deps.request('/owner-recent-jobs', 'POST', { ...recentJobOptions(50, ''), items: items.slice(i, i + 40) });
        jobs.push(...page.jobs.map(job => ({ id: job.request_id, status: job.status })));
      }
      return jobs;
    },
    getJob,
    owns: id => fs.existsSync(ownerReceiptFile(deps.receipts, id)),
    listPulls: repo => fetchGithub.listDalanPulls(repo),
    baseFailures: (repo, branch) => fetchGithub.baseBranchFailures(repo, branch),
    failureBrief: (repo, failed) => fetchGithub.failureBrief(repo, failed),
    conflictPaths: (repo, entry, pull) => conflictingPaths({ clone: entry.clone, remote: remoteFor(entry.clone, repo), base: pull.base, branch: pull.head }),
    grantFingerprint() { try { return sha256(fs.readFileSync(grantFile)); } catch { return ''; } },
    async materialize({ id, clone, prBase }) {
      const got = await getJob(id), h = headers(id);
      return materialize({ id, got, grantFile, dir: clone, standingOnly: true, fetchBase: true, prBase,
        recheck: () => getJob(id), download: art => deps.downloadBytes(art.artifact_id, h) });
    },
    // The grant that lets materialize publish this repository also lets the steward push a fix onto the branch it published.
    authorizeFix(got, repo) {
      const decision = materializeDecision(readMaterializeGrant(grantFile), repo, got.request_id, got.publication_authority);
      return { push: decision.push, reason: decision.reason };
    },
    async applyFix({ clone, repo, branch, expectedSha, got, art, message, beforePush }) {
      const bytes = await deps.downloadBytes(art.artifact_id, headers(got.request_id));
      const recorded = got.report?.created_at, ms = Date.parse(recorded);
      return applySealedPatchToBranch({ clone, remote: remoteFor(clone, repo), branch, expectedSha, patchBytes: bytes, message,
        commitDate: Number.isFinite(ms) ? `${Math.floor(ms / 1000)} +0000` : null, beforePush });
    },
    submit: ({ payload, worker, execution }) => deps.submitFile(payload, worker, execution),
    decide: (id, decision, note) => deps.request('/decide', 'POST', { id, decision, note }, headers(id)),
  };
}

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
  if (!['tick', 'check', 'status'].includes(sub) || rest.some(arg => arg !== '--dry-run') || (dryRun && sub !== 'tick')) throw new Error(usage);
  const json = args.includes('--json'), file = stewardPolicyFile(deps.home), dir = stewardDir(deps.home);
  const policy = loadStewardPolicy(file);
  if (sub === 'status') return status(dir, policy, json);
  if (!policy) return { result: `no steward policy at ${file}; nothing to do`, plain: true, exitCode: 0 };
  const problems = checkPolicyAgainstHome(policy, deps);
  if (problems.length) throw Object.assign(new Error(`steward policy: ${problems[0]}`), { fix: problems.slice(1) });
  const ops = seams.ops ?? createStewardOps(deps, { policy });
  const preview = sub === 'check' || dryRun;
  const unlock = preview ? () => {} : acquirePassLock(dir);
  const record = openRecord(dir, { dryRun: preview });
  const started = new Date();
  try {
    const pass = await runStewardPass({ policy, record, ops, dryRun: preview });
    const ok = pass.errors.length === 0;
    if (!preview) writeLastPass(dir, { started_at: started.toISOString(), finished_at: new Date().toISOString(), version, policy_sha256: policy.policy_sha256, ok, counts: pass.counts, errors: pass.errors });
    const exitCode = ok ? 0 : sub === 'check' ? 2 : 1;
    if (json) return { result: { ok, dry_run: preview, policy_sha256: policy.policy_sha256, ...pass }, plain: false, exitCode };
    const lines = [...describe(pass), ...pass.errors.map(error => `error  ${error.object}  ${error.message}`),
      `${preview ? 'Would do' : 'Did'} ${pass.actions.length} action${pass.actions.length === 1 ? '' : 's'}; ${pass.errors.length} error${pass.errors.length === 1 ? '' : 's'}.`];
    if (sub === 'check') lines.unshift(`policy ${file} is valid (${Object.keys(policy.repos).length} repositor${Object.keys(policy.repos).length === 1 ? 'y' : 'ies'})`);
    return { result: lines.join('\n'), plain: true, exitCode };
  } finally { record.close(); unlock(); }
}

function status(dir, policy, json) {
  const last = readLastPass(dir);
  const db = fs.existsSync(path.join(dir, 'steward.sqlite')) ? openRecord(dir, { dryRun: true }) : null;
  try {
    const rows = db?.all() ?? [];
    const pulls = rows.filter(row => row.action === 'pr_state' && !['merged', 'closed'].includes(row.detail)).map(row => ({ pull_request: row.object, state: row.detail, since: row.updated_at }));
    const record = db?.stateCounts() ?? {};
    const summary = { policy: policy ? { sha256: policy.policy_sha256, repos: Object.keys(policy.repos) } : null, last_pass: last, record, pull_requests: pulls };
    if (json) return { result: summary, plain: false, exitCode: 0 };
    const lines = [policy ? `policy: ${Object.keys(policy.repos).join(', ')}` : 'policy: none (no steward.json)',
      last ? `last pass: ${last.finished_at} ${last.ok ? 'ok' : 'with errors'}; ${Object.entries(last.counts).map(([key, value]) => `${key.replaceAll('_', ' ')} ${value}`).join(', ')}` : 'last pass: none yet',
      ...(last?.errors ?? []).map(error => `  error ${error.object}: ${error.message}`),
      `record: ${Object.entries(record).map(([key, value]) => `${key} ${value}`).join(', ') || 'empty'}`,
      ...pulls.map(pr => `${pr.pull_request}  ${pr.state.replaceAll('_', ' ')}`)];
    return { result: lines.join('\n'), plain: true, exitCode: 0 };
  } finally { db?.close(); }
}
