// Disabled-plan fixture only. The surrounding synthetic writer owns commits;
// this module has no delivery, Store or provider side effects.
const gate = (status, fields = {}) => ({status, ...fields});
const id = x => typeof x === 'string' && /^fixture-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(x) && x.length <= 80;
const when = x => Number.isSafeInteger(x) && x >= 0;
export const sameW1FixtureAttempt = (r, x) => !!x && r.id === x.id && r.epoch === x.epoch && r.lineage === x.lineage;
const role = (d, r, x, actor) => d?.actor === actor && d.allow === true && d.generation === 1 &&
  d.reviewId === r.id && sameW1FixtureAttempt(x,d);

export function reduceW1FixtureDebt(s, command) {
  const {retirement} = s;
  if (!retirement.enabled || !command || !id(command.id) || !when(command.at)) return gate('review-unavailable');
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
  const windowMs = when(retirement.windowMs) && retirement.windowMs>0 ? retirement.windowMs : 24*3600000;
  const used = s.retirements.filter(y=>y.tenant===x.tenant && y.pool===x.pool &&
    (!when(y.at) || y.at>command.at-windowMs)).length;
  const others = s.charges.filter(c=>c!==x && c.accounting==='charged');
  const ceiling = when(retirement.physicalCeiling) ? retirement.physicalCeiling : Infinity;
  const eligible = x.accounting==='charged' &&
    !others.some(c=>c.id===x.id || c.lineage===x.lineage) &&
    x.markerAt!==null && x.terminal?.kind==='execution-unknown' &&
    when(x.lastObservation+retirement.coolingMs) && command.at>=x.lastObservation+retirement.coolingMs &&
    !others.some(c=>c.seat===x.seat) &&
    s.charges.filter(c=>c.accounting==='charged' && c.pool===x.pool).length+used<=ceiling;
  let reason =
    x.accounting!=='charged' ? 'already-resolved' :
    used>=retirement.allowance ? 'allowance-exhausted' :
    !when(x.lastObservation+retirement.coolingMs) || command.at<x.lastObservation+retirement.coolingMs ? 'cooling' :
    !role(command.operator,current,x,'fixture-operator') || !role(command.owner,current,x,'fixture-owner') ? 'decision-unverified' :
    !eligible ? 'fences-unverified' : null;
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
