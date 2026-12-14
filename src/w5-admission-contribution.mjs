import { evaluateFrozenAdmission } from './delegated-frozen-requirements.mjs';
import { normalizeSetup } from './prepared-env.mjs';

// v3 W5.1 (Amendment 3): W4 owns the admission receipt. W5 only reports which
// owner checks the job will face, how they are prepared, and what is promised.
// Reuses evaluateFrozenAdmission so the plan decision exists in one place.
const NOT_PROMISED = unknown => Object.freeze({
  check_scope: Object.freeze([]), plan: null, dependency_mode: null, qualification: 'unqualified',
  evidence_class: null, readiness: unknown ? 'unknown' : 'known', verification: 'not_promised',
});

export function w5AdmissionContribution(assignment, ownerConfig, execution = 'host') {
  if (ownerConfig === null || typeof ownerConfig !== 'object') return NOT_PROMISED(true);
  try {
    let warned = false;
    const frozen = evaluateFrozenAdmission(assignment, {
      execution, readConfig: () => ownerConfig, onWarning: () => { warned = true; },
    });
    if (!frozen) return NOT_PROMISED(warned);
    const catalog = Object.hasOwn(ownerConfig?.[frozen.repo] ?? {}, 'checks') ? ownerConfig[frozen.repo].checks : {};
    const scope = Object.keys(frozen.checkDigests);
    let setup = false, known = true;
    for (const id of scope) {
      const raw = Object.hasOwn(catalog, id) ? catalog[id]?.setup : undefined;
      if (raw === undefined || raw === null) continue;
      setup = true;
      try { normalizeSetup(raw); } catch { known = false; }
    }
    return Object.freeze({
      check_scope: Object.freeze(scope),
      plan: Object.freeze({ id: frozen.plan.id, version: frozen.plan.version, provenance: 'owner_checks_json' }),
      dependency_mode: setup ? 'owner_setup' : 'none',
      qualification: 'owner_plan',
      // The plan's required class: observed_cases if any check in scope demands it, else attested_exit.
      // V1 has no producer of observed cases, so such a plan never reaches passed (Amendment 3).
      evidence_class: scope.some(id => frozen.plan.min_evidence?.[id] === 'observed_cases') ? 'observed_cases' : 'attested_exit',
      readiness: known ? 'known' : 'unknown',
      verification: 'planned',
    });
  } catch { return NOT_PROMISED(true); }
}
