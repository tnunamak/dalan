// W4 whole-route predicate (v3 W4, "one whole-route predicate"). Admission refuses a job whose scope
// or named checks no single route can carry. It never splices a partial route or runs such a job
// as generic work. One refusal code, 'route_unsupported', with a reason that names the first gap.
//
// The predicate is pure: it reads only the request and the route choices already made for it.
// Service health is gated by the settlement reservation (w4-settlement.mjs). Worker capability, host
// readiness and destination approval stay with their own admission checks.
//
// admitInputKinds is the input half (v3 Continuing subagents amendment, "Portable context"; W4.3 "Manifest and
// confinement"): a job carries only typed immutable inputs, and an unknown input type is unavailable, not trusted
// from its name. In `inputs` the one kind built today is the repository pin {github_repo, base_sha} (optionally
// head_sha, pr_number, input_patch). Selected text travels in the brief or a local context file, a prior result by
// follows, and repository files and sealed artifacts in input_files (w4-inputs.mjs). A job with no inputs, where the
// brief alone is the context, is admitted. Refusal: immutable_input_unsupported, reason input_untyped (an entry that
// is not a repository pin) or mutable_ref (a pin with no commit, or whose commit is a branch, tag or short name).

import { hasSecretContent, redactOutput } from './redaction.mjs';
import { isCommitSha, validRepo } from './assignment-input.mjs';

export const SUPPORTED_SCOPES = Object.freeze(['read-only', 'implementation']);

const refuse = (reason, message) =>
  Object.assign(new Error(`route_unsupported: ${reason}: ${message}`), { code: 'route_unsupported', reason });

// execution: the job's execution after defaults. An undefined or otherwise unknown execution is not
// assumed to become host later: with named acceptance checks it is refused like any non-host route.
// requirements: the frozen owner requirements this admission records (null when none).
export function admitWholeRoute(payload, { execution, requirements = null } = {}) {
  const scope = payload?.execution_scope;
  if (!SUPPORTED_SCOPES.includes(scope)) throw refuse('scope_unsupported',
    `execution_scope ${JSON.stringify(scope ?? null)} is not supported. Use read-only or implementation.`);
  // Owner acceptance checks run only on the bridge host. A job on another route could report a patch,
  // but never these checks: ask for the checks in their own job with execution host.
  if (requirements?.acceptance?.length && execution !== 'host') throw refuse('checks_need_host',
    `this job names acceptance checks (${requirements.acceptance.join(', ')}) but ` +
    `${typeof execution === 'string' ? `has execution ${execution}` : 'has no known execution'}; ` +
    'only execution host runs owner checks. Send the patch without acceptance checks, or ask for the checks in a job with execution host.');
}

export const PIN_SHAPE = '{"github_repo": "owner/name", "base_sha": "<full 40-character commit SHA>"}';
const inputRefusal = (reason, subject, detail, fix) => Object.assign(
  new Error(`immutable_input_unsupported: ${reason}: ${subject} ${detail} Fix: ${fix}`),
  { code: 'immutable_input_unsupported', reason, field: 'inputs', detail: `${subject} ${detail}`, fix });
// Echo a requester value only when it is a plain repository or ref name and not secret-shaped; otherwise name it generically.
const PLAIN = /^[A-Za-z0-9][A-Za-z0-9._/:-]{0,99}$/;
const named = value => typeof value === 'string' && PLAIN.test(value) && !hasSecretContent(value) && redactOutput(value) === value
  ? JSON.stringify(value) : null;

export function admitInputKinds(payload) {
  const inputs = payload?.inputs;
  if (inputs === undefined) return;
  if (!Array.isArray(inputs)) throw inputRefusal('input_untyped', 'inputs', 'is not a list.',
    `send "inputs" as a list: [] when the brief alone is the context, or [${PIN_SHAPE}] for a repository.`);
  inputs.forEach((entry, i) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw inputRefusal('input_untyped', `inputs[${i}]`, 'is not a typed input.',
      `send a repository as ${PIN_SHAPE}; put text in the brief, and bind files or artifacts in input_files.`);
    if (typeof entry.github_repo !== 'string') {
      const repo = entry.repo ?? entry.repository, ref = entry.ref ?? entry.branch ?? entry.revision ?? entry.commit ?? entry.sha;
      if (typeof repo === 'string') {
        const shownRepo = named(repo) ?? '"owner/name"', shownRef = named(ref);
        throw inputRefusal('input_untyped', `inputs[${i}]`,
          `names a repository in a shape the bridge does not carry (it reads github_repo and base_sha), so the job would run with no repository.`,
          typeof ref === 'string' && isCommitSha(ref.toLowerCase()) ? `send {"github_repo": ${shownRepo}, "base_sha": "${ref.toLowerCase()}"}.`
            : `send {"github_repo": ${shownRepo}, "base_sha": "<full commit SHA>"}${shownRef ? ` with the commit that ${shownRef} names now` : ''}: send the commit SHA, not a branch or tag name. dalan submit and the MCP offer tools resolve a branch name to its commit SHA for you.`);
      }
      throw inputRefusal('input_untyped', `inputs[${i}]`, 'is not a typed input: it has no github_repo.',
        `send a repository as ${PIN_SHAPE}; put text in the brief, and bind files or artifacts in input_files; send "inputs": [] when the brief alone is the context.`);
    }
    // The repository name itself must be owner/name: an empty or malformed github_repo names no
    // repository a worker could read, so the pin is not a typed input however good its commit is.
    if (!validRepo(entry.github_repo)) throw inputRefusal('input_untyped', `inputs[${i}]`,
      `github_repo${named(entry.github_repo) ? ` ${named(entry.github_repo)}` : ''} is not an owner/name repository.`,
      `send github_repo as "owner/name": ${PIN_SHAPE}.`);
    // A pin with no commit names whatever the default branch is when the worker reads it, so it is not immutable.
    if (entry.base_sha === undefined) throw inputRefusal('mutable_ref', `inputs[${i}]`,
      'has no base_sha, so it names whatever the default branch holds when the worker reads it.',
      `send the commit SHA: set base_sha to the full 40-character commit SHA. dalan submit and the MCP offer tools pin the default branch's commit for you.`);
    for (const field of ['base_sha', 'head_sha']) {
      const value = entry[field];
      if (value === undefined) continue;
      // A pin is a string; null, 0 or false does not mean "no head" here (v3:385 typed immutable inputs).
      if (typeof value !== 'string') throw inputRefusal('input_untyped', `inputs[${i}]`, `${field} is not a string.`,
        `send ${field} as the full 40-character commit SHA in a string${field === 'head_sha' ? ', or leave head_sha out when the base is the commit to read' : ''}.`);
      if (isCommitSha(value.toLowerCase()) && !isCommitSha(value)) throw inputRefusal('input_untyped', `inputs[${i}]`,
        `${field} is a commit SHA in uppercase; the bridge carries commit SHAs in lowercase only.`,
        `set ${field} to "${value.toLowerCase()}". dalan submit and the MCP offer tools lowercase it for you.`);
      if (!isCommitSha(value)) throw inputRefusal('mutable_ref', `inputs[${i}]`,
        `${field}${named(value) ? ` ${named(value)}` : ''} is not a full commit SHA; a branch, tag or short name can move or be ambiguous.`,
        `send the commit SHA: set ${field} to the full 40-character commit SHA${named(value) && !/^[a-f0-9]{4,}$/i.test(value) ? ` that ${named(value)} names now` : ''}. dalan submit and the MCP offer tools resolve a branch name to its commit SHA for you.`);
    }
  });
}
