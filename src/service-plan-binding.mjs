// Canonical scope of an install receipt. This is a local consistency check,
// not a signature, external provenance, or proof of an authorization decision.
import { createHash } from 'node:crypto';

export const installPlanFields = Object.freeze([
  'schema_version', 'home', 'origin', 'port', 'target', 'enable_workspace', 'enable_t3', 'unit', 'workers',
]);

const trustFields = Object.freeze(['isolation', 'operation', 'origin_assurance']);

export function serviceInstallPlanDigest(receipt) {
  if (receipt?.schema_version !== 1 || !['home', 'origin', 'target', 'unit'].every(key =>
    typeof receipt[key] === 'string' && receipt[key].length > 0) ||
    !Number.isSafeInteger(receipt.port) || receipt.port < 1024 || receipt.port > 65535 ||
    typeof receipt.enable_workspace !== 'boolean' || typeof receipt.enable_t3 !== 'boolean' ||
    !Array.isArray(receipt.workers) || receipt.workers.length === 0 ||
    !receipt.workers.every(worker => typeof worker === 'string' && worker.length > 0) ||
    new Set(receipt.workers).size !== receipt.workers.length) return null;
  const scope = ['dalan-install-scope-v1', ...installPlanFields.map(key => receipt[key])];
  // The same-UID opt-in is part of the approved plan when recorded; receipts from before it keep their original digest.
  if (Object.hasOwn(receipt, 'isolation')) {
    if (!trustFields.every(key => typeof receipt[key] === 'string' && receipt[key].length > 0)) return null;
    scope.push(trustFields.map(key => receipt[key]));
  }
  return createHash('sha256').update(JSON.stringify(scope)).digest('hex');
}

export function installPlanBindingMatches(receipt) {
  if (!Object.hasOwn(receipt, 'install_plan_sha256')) return true; // Existing unbound receipts remain readable.
  const expected = serviceInstallPlanDigest(receipt);
  return expected !== null && receipt.install_plan_sha256 === expected;
}

// The facts an owner approves when a worker's client pairs: one digest, recomputed from current state when the approval is consumed.
// A local consistency check like the install digest above, not a signature.
export const pairingPlanFields = Object.freeze([
  'worker', 'client_id', 'redirect_origin', 'scopes', 'window_id', 'window_expires_at', 'worker_generation', 'repos',
]);

export function pairingPlanDigest(facts) {
  if (!['worker', 'client_id', 'redirect_origin', 'scopes', 'window_id'].every(key => typeof facts?.[key] === 'string' && facts[key].length > 0) ||
    !Number.isSafeInteger(facts.window_expires_at) || !Number.isSafeInteger(facts.worker_generation) ||
    !Array.isArray(facts.repos) || !facts.repos.every(repo => typeof repo === 'string')) return null;
  const scope = ['dalan-pairing-plan-v1', ...pairingPlanFields.map(key => key === 'repos' ? [...new Set(facts.repos)].sort()
    : key === 'scopes' ? facts.scopes.split(' ').sort().join(' ') : facts[key])];
  return createHash('sha256').update(JSON.stringify(scope)).digest('hex');
}
