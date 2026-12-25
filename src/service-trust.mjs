// Trust facts an install records and `dalan status` shows (v3 W6.1). Labels, not proof:
// nothing here verifies an origin or isolates a tenant.
import fs from 'node:fs';
import { defaultPath } from './paths.mjs';

export const SAME_UID_ISOLATION = 'same_uid_operator_trusted';
export const OWNER_OPERATION = 'owner_operated';
// What the owner accepts before an install, in their words. It must not sound safer than it is: same user account, no isolation.
export const SAME_UID_PLAN_LINE = "Dalan will run under your account on this computer. Every other program that runs there, your coding agents included, can use Dalan as you, because it can read Dalan's owner key. That is normal on a personal computer. Dalan is for one person and does not keep people apart: do not install it on an account that you share.";

// A --public-url address is owner-managed; a Gozar-allocated route is Gozar's. Dalan verifies neither.
export function installTrust({ local = false, ownerManagedOrigin, optIn }) {
  return { ...(optIn ? { opt_in: optIn } : {}), isolation: SAME_UID_ISOLATION, operation: OWNER_OPERATION, origin_assurance: local ? 'loopback' : ownerManagedOrigin ? 'owner_asserted' : 'gozar_route' };
}

// A receipt without the fields predates the opt-in: same values, recorded:false.
export function trustFromReceipt(receipt) {
  const recorded = typeof receipt?.isolation === 'string' && typeof receipt?.operation === 'string' && typeof receipt?.origin_assurance === 'string';
  // The old receipt cannot tell an owner-managed address from a Gozar route, so it claims neither.
  const origin = receipt?.origin ? 'unrecorded' : 'none';
  return recorded
    ? { isolation: receipt.isolation, operation: receipt.operation, origin_assurance: receipt.origin_assurance, recorded: true }
    : { isolation: SAME_UID_ISOLATION, operation: OWNER_OPERATION, origin_assurance: origin, recorded: false };
}

export function trustLines(trust) {
  const origin = {
    owner_asserted: 'origin unverified (owner-asserted)',
    gozar_route: 'origin unverified (Gozar route, not verified by Dalan)',
    loopback: 'this computer only; no public address',
    none: 'no remote origin recorded',
    unrecorded: 'origin unverified (install predates this record)',
  }[trust.origin_assurance] ?? `origin unverified (${trust.origin_assurance})`;
  return [
    `Isolation: ${trust.isolation === SAME_UID_ISOLATION ? 'same-UID, operator-trusted; not tenant-isolated' : trust.isolation}${trust.recorded ? '' : ' (install predates this record)'}`,
    `Operation: ${trust.operation === OWNER_OPERATION ? 'owner-operated only' : trust.operation}`,
    `Origin: ${origin}`,
  ];
}

// Best effort for `dalan status`: no readable receipt means no service install, so no remote origin.
export function readTrustForHome(home) {
  try {
    const receipt = JSON.parse(fs.readFileSync(defaultPath(home, '.config/dot-bridge', 'service-install.json'), 'utf8'));
    return trustFromReceipt(receipt);
  } catch { return trustFromReceipt(null); }
}
