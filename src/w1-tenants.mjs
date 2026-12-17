// W1 tenant condition (audit ruling 12-15 R1; target-architecture-v3 Amendment 1 item 4 and W1.1).
// Amendment 1 defers the hard tenant partitions C_t, the tenant dimension of the fairness domain D and two-principal approval
// "until a second tenant is enrolled". This module builds the CONDITION, not the partition machinery:
//   - one enrolled tenant: behaviour is as today (C_t = K, D = (pool, profile), the owner holds both roles);
//   - two or more enrolled tenants: every fresh grant and pool admission is refused with the typed
//     `tenant_partitions_unbuilt`, failing closed, because the rules that would partition them are not built.
// Held work is not a fresh grant (v3 W1.1), so an exact retry or a held resume of a charged seat is never refused here.
// Rows live in w1_tenants (src/w1-pool.mjs). The pool configuration refuses a second tenant today (enrollTenant), so the
// only way to a second row is a future enrollment path or a raw witnessed write; this check is the guard behind both.

export const TENANT_PARTITIONS_UNBUILT = 'tenant_partitions_unbuilt';

// W1 v3-silent: "enrolled tenant" is counted bridge-wide as distinct tenant names across every pool's w1_tenants rows.
// One owner per bridge is Amendment 1's premise, so a second distinct tenant anywhere ends the single-tenant condition.
export function enrolledTenants(store) {
  return store.db.prepare('SELECT DISTINCT tenant FROM w1_tenants ORDER BY tenant').all().map(row => row.tenant);
}

// M-410: the recorded count (w1_pools.enrolled_tenants, Amendment 1 item 2), not only the computed row count.
// The gate consults the larger of the two, so a recorded second tenant fails closed even before/without a
// second w1_tenants row, and a second row fails closed even if the record was never updated.
export function recordedEnrolledTenantCount(store) {
  return store.db.prepare('SELECT COALESCE(MAX(enrolled_tenants),0) AS n FROM w1_pools').get().n;
}
export function enrolledTenantCount(store) {
  return Math.max(recordedEnrolledTenantCount(store), enrolledTenants(store).length);
}

export const tenantPartitionsBuilt = () => false; // R1: the partitions, the tenant dimension of D and two-principal approval are not built

export function tenantPartitionsUnbuilt(store) {
  const tenants = enrolledTenants(store);
  return enrolledTenantCount(store) > 1 && !tenantPartitionsBuilt() ? tenants : null;
}

export function tenantPartitionsUnbuiltError(tenants, details = {}) {
  const count = Math.max(tenants.length, details.enrolled_tenants ?? 0);
  return Object.assign(new Error(JSON.stringify({
    error: TENANT_PARTITIONS_UNBUILT,
    message: `This bridge has ${count} enrolled tenants. Hard tenant partitions are not built in this release, so no new seat is granted until only one tenant is enrolled. Held work is not affected.`,
    enrolled_tenants: count, tenants, fix: 'no Dalan command removes an enrolled tenant: wait for the release that builds tenant partitions, or restore a database copy from before the second tenant was recorded (dalan restore --list)',
    ...details,
  })), { code: TENANT_PARTITIONS_UNBUILT });
}

// Fail closed for a fresh charge. Throws for two or more tenants; returns for one.
export function assertSingleTenant(store, details = {}) {
  const tenants = tenantPartitionsUnbuilt(store);
  if (tenants) throw tenantPartitionsUnbuiltError(tenants, { enrolled_tenants: enrolledTenantCount(store), ...details });
}
