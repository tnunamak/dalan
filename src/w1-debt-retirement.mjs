// Disabled-plan fixture only. The surrounding synthetic writer owns commits;
// this module has no delivery, Store or provider side effects.
const gate = (status, fields = {}) => ({status, ...fields});
const id = x => typeof x === 'string' && /^fixture-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(x) && x.length <= 80;
const when = x => Number.isSafeInteger(x) && x >= 0;
// R-048: a present windowMs or physicalCeiling must be valid; an invalid one is a refused policy, never a default.
export const validW1FixtureRetirementPolicy = p => !!p &&
  (p.windowMs === undefined || (when(p.windowMs) && p.windowMs > 0)) &&
  (p.physicalCeiling === undefined || when(p.physicalCeiling)) &&
  (p.coolingMs === undefined || when(p.coolingMs));
export const sameW1FixtureAttempt = (r, x) => !!x && r.id === x.id && r.epoch === x.epoch && r.lineage === x.lineage;
const role = (d, r, x, actor) => d?.actor === actor && d.allow === true && d.generation === 1 &&
  d.reviewId === r.id && sameW1FixtureAttempt(x,d);

export function reduceW1FixtureDebt(s, command) {
  const {retirement} = s;
  if (!retirement.enabled || !command || !id(command.id) || !when(command.at)) return gate('review-unavailable');
  if (!validW1FixtureRetirementPolicy(retirement)) return gate('review-unavailable',{reason:'invalid-policy'});
  const x = s.charges.find(c => sameW1FixtureAttempt(c,command.exact));
  if (!x) return gate('review-unavailable');
  const current = s.reviews.find(r=>r.id===command.id && sameW1FixtureAttempt(x,r.exact));
  if (command.kind === 'open') {
    if (current) return current.decision ?? gate('review-open');
    const forAttempt = s.reviews.filter(r=>sameW1FixtureAttempt(x,r.exact));
    const previous = forAttempt.at(-1);
    if (s.reviews.some(r=>r.id===command.id) || x.accounting !== 'charged' ||
      x.terminal?.kind !== 'execution-unknown' || command.at < x.terminal.at ||
      !when(command.at+retirement.reviewMs) || (previous && !previous.decision) ||
      (!previous && command.previous !== undefined) ||
      (previous && (previous.id!==command.previous || previous.decision.status!=='retained' ||
        command.at < previous.decidedAt || command.authorized!==true ||
        !['fixture-new-evidence','fixture-late-consent'].includes(command.reason)))) return gate('review-unavailable');

    s.reviews.push({id:command.id, exact:{id:x.id,epoch:x.epoch,lineage:x.lineage}, prior:previous?.id??null,
      openedAt:command.at, cutoff:command.at+retirement.reviewMs, decision:null, decidedAt:null});
    return gate('review-open');
  }
  if (command.kind!=='decide' || !current || command.at<current.openedAt) return gate('review-unavailable');
  if (current.decision) return current.decision;
  // M-416: the allowance is a rolling window (24h by default, as in the
  // real retirement policy), not a lifetime count, and eligibility is
  // computed from the ledger itself -- caller-supplied condition flags are
  // ignored, so they can neither create nor block eligibility.
  const windowMs = retirement.windowMs ?? 24*3600000;
  // v3:230: the allowance is per pool and tenant. A record with no usable time cannot be placed outside the window,
  // so it keeps counting: an undatable retirement never gives allowance back (v3:230, expiry retires nothing).
  const used = s.retirements.filter(y=>y.tenant===x.tenant && y.pool===x.pool &&
    (!when(y.at) || y.at>command.at-windowMs)).length;
  const others = s.charges.filter(c=>c!==x && c.accounting==='charged');
  // v3:232 (R-046): a retired charge may still be running, so every retirement in the pool (any tenant, any age) and
  // every still-charged charge, this one included, count; the seat this retirement frees takes one more.
  const ceiling = retirement.physicalCeiling ?? Infinity;
  const possiblyRunning = s.charges.filter(c=>c.accounting==='charged' && c.pool===x.pool).length +
    s.retirements.filter(y=>y.pool===x.pool).length;
  // Cooling counts from the later of the last observation and the fence (v3:228).
  const quiet = Math.max(x.lastObservation, when(x.fencedAt) ? x.fencedAt : 0);
  // R-052: the first failed fence by name. R-045: the old epoch's fence and the reconciliation of
  // mediated/shared effects are ledger facts (fence(), reconcileEffects()), not caller flags.
  const fence =
    others.some(c=>c.id===x.id || c.lineage===x.lineage) ? 'lineage-overlap' :
    !when(x.markerAt) ? 'marker-missing' :
    x.terminal?.kind!=='execution-unknown' ? 'terminal-not-unknown' :
    others.some(c=>c.seat===x.seat) ? 'seat-overlap' :
    !when(x.fencedAt) || x.fencedAt>command.at ? 'old-epoch-unfenced' :
    !['none','reconciled'].includes(x.effects) || !when(x.effectsAt) || x.effectsAt<x.lastObservation || x.effectsAt<x.fencedAt || x.effectsAt>command.at ? 'effects-unreconciled' :
    possiblyRunning+1>ceiling ? 'physical-ceiling' : null;
  const reason =
    x.accounting!=='charged' ? 'already-resolved' :
    used>=retirement.allowance ? 'allowance-exhausted' :
    !when(quiet+retirement.coolingMs) || command.at<quiet+retirement.coolingMs ? 'cooling' :
    !role(command.operator,current,x,'fixture-operator') || !role(command.owner,current,x,'fixture-owner') ? 'decision-unverified' :
    fence;
  if (command.at>=current.cutoff) {
    current.decision=gate('retained',{id:current.id,reason:reason??'cutoff-expired'});
  } else if (reason) {
    return gate('review-pending',{reason});
  } else {
    current.decision=gate('accounting-retired',{id:current.id,credit:1,stopEvidence:'unknown',sameLineageBlocked:true});
    x.accounting='accounting-retired';
    s.retirements.push({id:current.id, tenant:x.tenant,pool:x.pool, chargeId:x.id,epoch:x.epoch,at:command.at});
  }
  current.decidedAt=command.at;
  return current.decision;
}
