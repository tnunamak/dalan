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

export const tenantPartitionsBuilt = () => false; // R1: the partitions, the tenant dimension of D and two-principal approval are not built

export function tenantPartitionsUnbuilt(store) {
  const tenants = enrolledTenants(store);
  return tenants.length > 1 && !tenantPartitionsBuilt() ? tenants : null;
}

export function tenantPartitionsUnbuiltError(tenants, details = {}) {
  return Object.assign(new Error(JSON.stringify({
    error: TENANT_PARTITIONS_UNBUILT,
    message: `This bridge has ${tenants.length} enrolled tenants. Hard tenant partitions are not built in this release, so no new seat is granted until only one tenant is enrolled. Held work is not affected.`,
    enrolled_tenants: tenants.length, tenants, fix: 'remove the extra tenant enrollment, or wait for the release that builds tenant partitions',
    ...details,
  })), { code: TENANT_PARTITIONS_UNBUILT });
}

// Fail closed for a fresh charge. Throws for two or more tenants; returns for one.
export function assertSingleTenant(store, details = {}) {
  const tenants = tenantPartitionsUnbuilt(store);
  if (tenants) throw tenantPartitionsUnbuiltError(tenants, details);
}
