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
    // How the owner accepted it (flag or prompt) is part of the plan; an install recorded before the explicit opt-in keeps its digest.
    if (Object.hasOwn(receipt, 'opt_in')) { if (!['flag', 'prompt'].includes(receipt.opt_in)) return null; scope.push(receipt.opt_in); }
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
  'worker', 'pairing_ref', 'client_id', 'redirect_uri', 'redirect_origin', 'resource', 'scopes', 'pairing_expires_at',
  'window_id', 'window_expires_at', 'worker_generation', 'replaces_connection', 'repos',
]);

// `replaces_connection` is the worker's active connection id ('' when none): an approval that ends a connection is a different
// plan from one that does not, so the owner who typed the digest also chose whether a connection ends.
export function pairingPlanDigest(facts) {
  if (!['worker', 'pairing_ref', 'client_id', 'redirect_uri', 'redirect_origin', 'resource', 'scopes', 'window_id'].every(key => typeof facts?.[key] === 'string' && facts[key].length > 0) ||
    typeof facts.replaces_connection !== 'string' ||
    !Number.isSafeInteger(facts.pairing_expires_at) || !Number.isSafeInteger(facts.window_expires_at) || !Number.isSafeInteger(facts.worker_generation) ||
    !Array.isArray(facts.repos) || !facts.repos.every(repo => typeof repo === 'string')) return null;
  const scope = ['dalan-pairing-plan-v2', ...pairingPlanFields.map(key => key === 'repos' ? [...new Set(facts.repos)].sort()
    : key === 'scopes' ? facts.scopes.split(' ').sort().join(' ') : facts[key])];
  return createHash('sha256').update(JSON.stringify(scope)).digest('hex');
}
