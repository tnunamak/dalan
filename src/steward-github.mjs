// Read-only GitHub questions the steward asks through `gh`: which pull requests Dalan opened, which checks failed and why, and
// which checks already fail on the base branch. Everything is parsed here into plain shapes so the pass never sees gh output.
import { spawnSync } from 'node:child_process';
import { ghEnv } from './gh-env.mjs';
import { redactSinkText } from './redaction.mjs';
import { checkKey } from './steward.mjs';
import { isDalanBranch } from './publication-ref.mjs';

export const MAX_EXCERPT_LINES_PER_CHECK = 25;
export const MAX_EXCERPT_CHARS = 7000;

function gh(args, { timeout = 60000, env = ghEnv() } = {}) {
  const result = spawnSync(process.env.DALAN_GH || 'gh', args, { encoding: 'utf8', env: { ...env, GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1' }, timeout, maxBuffer: 32 * 1024 * 1024, killSignal: 'SIGKILL' });
  if (result.error || result.status !== 0) throw new Error(`gh ${args.slice(0, 2).join(' ')} failed${result.status == null ? '' : ` (exit ${result.status})`}: ${String(result.stderr ?? result.error?.message ?? '').trim().split('\n').pop().slice(0, 200)}`);
  return result.stdout;
}
const json = (args, options) => JSON.parse(gh(args, options) || 'null');

// A cancelled run is not a failure: a newer run took its place, or someone stopped it.
const failedConclusions = new Set(['FAILURE', 'TIMED_OUT', 'STARTUP_FAILURE', 'ACTION_REQUIRED', 'ERROR']);
const okConclusions = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);

// A check run or a commit status, as {name, workflow, state: passed|failed|pending|cancelled, detailsUrl, jobId}.
export function normalizeCheck(item) {
  if (item?.__typename === 'StatusContext' || item?.context) {
    const state = String(item.state ?? '').toUpperCase();
    return { name: item.context, workflow: null, state: state === 'SUCCESS' ? 'passed' : ['FAILURE', 'ERROR'].includes(state) ? 'failed' : 'pending', detailsUrl: item.targetUrl ?? null, jobId: jobIdFromUrl(item.targetUrl) };
  }
  const status = String(item?.status ?? '').toUpperCase(), conclusion = String(item?.conclusion ?? '').toUpperCase();
  const state = status !== 'COMPLETED' ? 'pending' : okConclusions.has(conclusion) ? 'passed' : failedConclusions.has(conclusion) ? 'failed' : conclusion === 'CANCELLED' ? 'cancelled' : 'pending';
  return { name: item?.name ?? '', workflow: item?.workflowName || null, state, detailsUrl: item?.detailsUrl ?? null, jobId: jobIdFromUrl(item?.detailsUrl) };
}
const jobIdFromUrl = url => /\/job\/(\d+)/.exec(String(url ?? ''))?.[1] ?? null;

export function normalizePull(raw) {
  return { number: raw.number, head: raw.headRefName, headSha: raw.headRefOid, base: raw.baseRefName, state: String(raw.state).toLowerCase(),
    merged: raw.mergedAt != null || String(raw.state).toUpperCase() === 'MERGED',
    mergeCommit: /^[a-f0-9]{40}$/.test(raw.mergeCommit?.oid ?? '') ? raw.mergeCommit.oid : null, mergeable: String(raw.mergeable ?? 'UNKNOWN').toLowerCase(), url: raw.url,
    author: raw.author?.login ?? null, headRepositoryOwner: raw.headRepositoryOwner?.login ?? null, isCrossRepository: raw.isCrossRepository === true,
    checks: (raw.statusCheckRollup ?? []).map(normalizeCheck).filter(check => check.name) };
}

const LIST_FIELDS = 'number,headRefName,headRefOid,baseRefName,state,mergedAt,mergeCommit,url,headRepositoryOwner,isCrossRepository,author';
const PULL_FIELDS = `${LIST_FIELDS},mergeable,statusCheckRollup`;

// One pull request by number, whoever opened it, or null when there is none.
export function pullByNumber(repo, number) {
  try { return normalizePull(json(['pr', 'view', String(number), '--repo', repo, '--json', PULL_FIELDS])); }
  catch (error) { if (/Could not resolve|no pull requests found|not found/i.test(error.message)) return null; throw error; }
}

// Resolve the attested account without opening its credential. The exact
// number-scoped PR REST read already exists in publication/preflight code.
export function publisherNumericId(login) {
  if (typeof login !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}(\[bot\])?$/.test(login)) return null;
  const user = json(['api', 'users/'+encodeURIComponent(login)]);
  return user?.login?.toLowerCase() === login.toLowerCase() && Number.isSafeInteger(user.id) && user.id > 0 ? user.id : null;
}
export function recordedPullIdentity(repo, number) {
  const raw = json(['api', 'repos/'+repo+'/pulls/'+number]);
  return { number: raw?.number, url: raw?.html_url, head: raw?.head?.ref, headSha: raw?.head?.sha,
    authorId: raw?.user?.id, headRepo: raw?.head?.repo?.full_name, baseRepo: raw?.base?.repo?.full_name,
    isCrossRepository: !(Number.isSafeInteger(raw?.head?.repo?.id) && raw.head.repo.id > 0 && raw.head.repo.id === raw?.base?.repo?.id) };
}
// Every move of a branch, the newest first, back to the push of `head`: the caller must see who made each later one. GitHub gives a
// hundred at a time. A branch with more than MAX_ACTIVITY_PAGES pages of later moves stays without that push, and so unproven.
export const MAX_ACTIVITY_PAGES = 10;
export function branchActivity(repo, branch, head) {
  const route = 'repos/'+repo+'/activity?ref='+encodeURIComponent('refs/heads/'+branch)+'&per_page=100', moves = [];
  for (let page = 0, after = ''; page < MAX_ACTIVITY_PAGES; page++) {
    const [headers, body] = gh(['api', '--include', '--method', 'GET', route + after]).split(/\r?\n\r?\n([\s\S]*)/);
    const rows = JSON.parse(body || 'null');
    if (!Array.isArray(rows)) return rows;
    moves.push(...rows);
    if (rows.some(row => row?.after === head)) break;
    // Only the cursor is taken from the answer, never its address.
    const next = /<[^<>]*[?&]after=([^&<>]+)[^<>]*>;\s*rel="next"/.exec(/^link:.*$/im.exec(headers)?.[0] ?? '')?.[1];
    if (!next) break;
    after = '&after=' + encodeURIComponent(decodeURIComponent(next));
  }
  return moves;
}

// The numbers of the open pull requests of one exact branch. Asked when Dalan never learned whether its own draft was opened.
export const openPullsOfBranch = (repo, branch) => json(['pr', 'list', '--repo', repo, '--head', branch, '--state', 'open', '--limit', '10', '--json', 'number']).map(row => row.number);

// Every open pull request whose branch Dalan names, however many are open, and the recently closed or merged ones (for decisions,
// which need no checks). `gh` counts a merged pull request apart from a closed one.
export function listDalanPulls(repo, verifiedPublisherLogin = null) {
  // The caller must supply separately verified identity; discovery cannot
  // consult the publisher token or infer identity from a branch or display name.
  const login=typeof verifiedPublisherLogin==='string'&&/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(verifiedPublisherLogin)
    ? verifiedPublisherLogin.toLowerCase() : '';
  if (!login) return [];
  const owner = String(repo).split('/')[0].toLowerCase();
  const own = row => isDalanBranch(row.headRefName) && row.isCrossRepository === false && login !== '' &&
    String(row.headRepositoryOwner?.login ?? '').toLowerCase() === owner &&
    String(row.author?.login ?? '').toLowerCase() === login;
  const ask = (state, limit, fields) => json(['pr', 'list', '--repo', repo, '--state', state, '--limit', String(limit), '--json', fields], { timeout: 180000 }) ?? [];
  const byNumber = new Map();
  for (const row of [...ask('open', 1000, PULL_FIELDS), ...ask('closed', 200, LIST_FIELDS), ...ask('merged', 200, LIST_FIELDS)]) {
    if (own(row) && !byNumber.has(row.number)) byNumber.set(row.number, normalizePull(row));
  }
  return [...byNumber.values()];
}

export const defaultBranch = repo => gh(['repo', 'view', repo, '--json', 'defaultBranchRef', '--jq', '.defaultBranchRef.name']).trim();

// The checks that failed in the latest completed run of each workflow on the base branch, as checkKey(workflow, job name). A job
// name alone is not enough: two workflows can each have a job called `test`.
export function baseBranchFailures(repo, branch) {
  const base = branch ?? defaultBranch(repo);
  const runs = json(['run', 'list', '--repo', repo, '--branch', base, '--status', 'completed', '--limit', '60', '--json', 'databaseId,workflowName,conclusion,createdAt']);
  const latest = new Map();
  for (const run of [...runs].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))) if (!latest.has(run.workflowName)) latest.set(run.workflowName, run);
  const keys = new Set();
  for (const run of latest.values()) {
    if (!failedConclusions.has(String(run.conclusion).toUpperCase())) continue;
    const view = json(['run', 'view', String(run.databaseId), '--repo', repo, '--json', 'jobs']);
    for (const job of view?.jobs ?? []) if (failedConclusions.has(String(job.conclusion).toUpperCase())) keys.add(checkKey(run.workflowName, job.name));
  }
  return keys;
}

const absolutePath = /(?<![\w./~:@-])((?:\/[\w.@+=-]+){2,})/g;
// A log names files by where the runner kept them. The worker needs the repository path, not the runner's directory layout: a path
// inside the checkout becomes repository-relative, and any other absolute path keeps only its file name.
export function stripAbsolutePaths(text) {
  return String(text)
    .replace(/\/(?:home\/runner\/work|__w|github\/workspace)\/[^/\s]+(?:\/[^/\s]+)?\//g, '')
    .replace(/\b[A-Za-z]:\\a\\[^\\\s]+\\[^\\\s]+\\/g, '')
    .replace(/\b[A-Za-z]:\\(?:[^\\\s:*?"<>|]+\\)*([^\\\s:*?"<>|]+)/g, '$1')
    .replace(absolutePath, match => match.split('/').pop());
}

// NAME=value and NAME: value where the name says it holds a secret.
// A name may be quoted, as in JSON: "token": "abc".
const secretPair = /\b([A-Za-z0-9_.-]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API[_-]?KEY|PRIVATE|CREDENTIAL)[A-Za-z0-9_.-]*)(["']?\s*[=:]\s*)("[^"\n]*"|'[^'\n]*'|[^\s"',;]+)/gi;
const authorizationHeader = /\b(Authorization["']?\s*[=:]\s*["']?)(?:[A-Za-z][\w-]*\s+)?[^\s"',;]+/gi;
const bearerValue = /\bBearer\s+[A-Za-z0-9._~+\/=-]+/gi;
const urlUserinfo = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s\/@]+@/gi;
// Secrets, then runner paths. The one place any text from a log or from `gh` is cleaned for a worker.
export function cleanLogText(text) {
  return stripAbsolutePaths(redactSinkText(String(text)
    .replace(urlUserinfo, '$1[redacted]@').replace(authorizationHeader, '$1[redacted]').replace(bearerValue, 'Bearer [redacted]')
    .replace(secretPair, '$1$2[redacted]')));
}

const interesting = /\b(error|errors|fail|failed|failure|assert|assertion|expected|panic|exception|cannot|unable|not ok|✗|✖)\b/i;
// Up to MAX_EXCERPT_LINES_PER_CHECK matching lines of one failed log, without timestamps, runner paths or secrets.
export function failureExcerpt(log, limit = MAX_EXCERPT_LINES_PER_CHECK) {
  const lines = String(log).split(/\r?\n/).map(line => line.replace(/^\S+\t[^\t]*\t/, '').replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z\s*/, '').trimEnd());
  const picked = lines.filter(line => line && interesting.test(line)).slice(0, limit);
  return cleanLogText(picked.join('\n'));
}

const STAND_IN = /^\((?:no log is available|the log could not be read|the log has no error lines)/;
// A line that stands in for a log excerpt that could not be had. It tells a worker nothing about the failure.
export const isStandIn = excerpt => STAND_IN.test(String(excerpt).trim());

export function checkLogExcerpt(repo, check) {
  if (!check.jobId) return '(no log is available for this check)';
  try { return failureExcerpt(gh(['run', 'view', '--repo', repo, '--job', check.jobId, '--log-failed'], { timeout: 120000 })) || '(the log has no error lines)'; }
  catch (error) { return `(the log could not be read: ${cleanLogText(error.message).slice(0, 120)})`; }
}

// Excerpts for every failed check, newest information first, within MAX_EXCERPT_CHARS in total.
// Returns {text, evidence}: `evidence` is true when at least one check has a real excerpt, not a stand-in.
export function failureBrief(repo, failed, readExcerpt = check => checkLogExcerpt(repo, check)) {
  const parts = [];
  let used = 0, evidence = false;
  for (const check of failed) {
    const room = MAX_EXCERPT_CHARS - used;
    if (room < 200) { parts.push(`${check.name}: (log omitted to keep this brief short)`); continue; }
    const excerpt = readExcerpt(check);
    if (!isStandIn(excerpt)) evidence = true;
    const text = `### ${check.name}\n${excerpt.slice(0, room - check.name.length - 10)}`;
    parts.push(text);
    used += text.length;
  }
  return { text: parts.join('\n\n'), evidence };
}
