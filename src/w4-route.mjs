// W4 whole-route predicate (v3 W4, "one whole-route predicate"). Admission refuses a job whose scope
// or named checks no single route can carry. It never splices a partial route or runs such a job
// as generic work. One refusal code, 'route_unsupported', with a reason that names the first gap.
//
// The predicate is pure: it reads only the request and the route choices already made for it.
// Service health is gated by the settlement reservation (w4-settlement.mjs). Worker capability, host
// readiness and destination approval stay with their own admission checks.
// Not yet here: refusing an inputs entry that is not a pinned GitHub input. Free-form inputs are still an
// accepted requester shape (and a common test fixture), so that rule needs its own contract change.

export const SUPPORTED_SCOPES = Object.freeze(['read-only', 'implementation']);

const refuse = (reason, message) =>
  Object.assign(new Error(`route_unsupported: ${reason}: ${message}`), { code: 'route_unsupported', reason });

// execution: the job's execution after defaults, or undefined when a later admission step will set it.
// requirements: the frozen owner requirements this admission records (null when none).
export function admitWholeRoute(payload, { execution, requirements = null } = {}) {
  const scope = payload?.execution_scope;
  if (!SUPPORTED_SCOPES.includes(scope)) throw refuse('scope_unsupported',
    `execution_scope ${JSON.stringify(scope ?? null)} is not supported. Use read-only or implementation.`);
  // Owner acceptance checks run only on the bridge host. A job on another route could report a patch,
  // but never these checks: ask for the checks in their own job with execution host.
  if (requirements?.acceptance?.length && typeof execution === 'string' && execution !== 'host') throw refuse('checks_need_host',
    `this job names acceptance checks (${requirements.acceptance.join(', ')}) but has execution ${execution}; ` +
    'only execution host runs owner checks. Send the patch without acceptance checks, or ask for the checks in a job with execution host.');
}
