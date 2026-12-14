import { createHash } from 'node:crypto';

// This module models only supplied fixture facts. Nothing wires it to service,
// identity, routing, capacity or persistence. Actor IDs are not credentials.
const REFUSED = Object.freeze({ status:'refused' });
const DISABLED = Object.freeze({ status:'disabled' });
const INTERRUPTED = Object.freeze({ status:'interrupted' });
const MAX_INVITATION_MS = 600_000;
const MAX_CLOCK_ERROR_MS = 30_000;
const text = value => typeof value === 'string' && value.length > 0;
const tick = value => Number.isSafeInteger(value) && value >= 0;
const key = (...items) => JSON.stringify(items);
const generation = value => tick(value) && value > 0;
const validPlanShape = p => p && [p.tenant,p.home,p.defaultWorker,p.role,p.recipient].every(text)
  && generation(p.generation) && tick(p.validUntil);
const planDigest = (p,owner,worker,recipient) => createHash('sha256').update(key('w6-fixture-plan-v1',p.tenant,p.home,
  p.defaultWorker,worker.generation,p.role,p.recipient,recipient.generation,owner.id,owner.generation,
  p.generation,p.validUntil)).digest('hex');
const invitationBinding = p => key(p.ref,p.tenant,p.home,p.issuedBy,p.intended,p.intendedGeneration ?? p.generation,
  p.role,p.pool,p.generation,p.issuedAt,p.expiresAt);

function unique(rows, field) {
  const result = new Map();
  for (const row of structuredClone(rows)) {
    if (!text(row?.[field]) || result.has(row[field])) throw new TypeError('Ambiguous enrollment fixture');
    result.set(row[field],row);
  }
  return result;
}

export function createFixtureJournal() {
  let state = { highWater:-1,pairings:new Map(),pools:new Map(),results:new Map(),revocations:new Set() };
  return Object.freeze({
    view: () => structuredClone(state),
    transact(reduce,cut) {
      const draft = structuredClone(state);
      const outcome = reduce(draft);
      if (cut === 'before-commit') return INTERRUPTED;
      state = draft;
      return cut === 'after-commit' ? INTERRUPTED : structuredClone(outcome);
    },
  });
}

function trustedTick(state, clock) {
  if (clock?.trusted !== true || !tick(clock.now) || !Number.isSafeInteger(clock.offset)
      || !tick(clock.uncertainty) || Math.abs(clock.offset)+clock.uncertainty > MAX_CLOCK_ERROR_MS
      || clock.now < state.highWater) return false;
  state.highWater = clock.now;
  return true;
}

export function createEnrollmentFixture(config, { enabled = false,journal = createFixtureJournal() } = {}) {
  const homes = unique(config.homes,'tenant'), actors = unique(config.actors,'id'), invites = unique(config.invitations,'ref');
  const shared = (h, field) => !text(h[field]) || [...homes.values()].some(other =>
    other.tenant !== h.tenant && other[field] === h[field]);
  const sharedHome = h => shared(h,'home') || shared(h,'osPrincipal') || shared(h,'supervisor');

  const sameActor = (expected, supplied) => expected && supplied
    && ['id','tenant','home','role','generation'].every(field => expected[field] === supplied[field]);
  const revoked = (actor, state) => state.revocations.has(key(actor.id,actor.generation));
  function known(supplied, tenant, state, roles) {
    if (!roles.length) return false;
    const actor = actors.get(supplied?.id), h = homes.get(tenant);
    return Boolean(h && sameActor(actor,supplied) && generation(actor.generation) && actor.tenant === tenant &&
      actor.home === h.home && roles.includes(actor.role) && !revoked(actor,state) && (actor.role !== 'owner' || actor.id === h.owner));
  }
  const isOwner = (actor, tenant, state) => known(actor,tenant,state,['owner']);

  function currentPlan(actor, p, state) {
    if (!validPlanShape(p) || !isOwner(actor,p.tenant,state)) return false;
    const home = homes.get(p.tenant), recipient = actors.get(p.recipient),worker = actors.get(p.defaultWorker);
    return !sharedHome(home) && p.home === home.home && p.generation === home.generation &&
      p.defaultWorker === home.defaultWorker && p.role === 'requester' &&
      known(recipient,p.tenant,state,['recipient']) && known(worker,p.tenant,state,['worker']);
  }

  function intended(actor, invitation, state) {
    if (!invitation || !known(actor,invitation.tenant,state,['pool-operator'])) return false;
    const home = homes.get(invitation.tenant);
    const issuingOwner = actors.get(invitation.issuedBy);
    return !sharedHome(home) && isOwner(issuingOwner,invitation.tenant,state)
      && invitation.home === home.home && invitation.generation === home.generation
      && actor.id === invitation.intended && actor.role === invitation.role
      && actor.generation === (invitation.intendedGeneration ?? invitation.generation) && text(invitation.pool);
  }

  function scopedResult(actor, row, state) {
    const home = homes.get(row.tenant);
    if (!home || home.home !== row.home || sharedHome(home)) return false;
    if (isOwner(actor,row.tenant,state)) return true;
    if (home.generation !== row.homeGeneration || !known(actor,row.tenant,state,['requester','recipient'])) return false;
    return actor.role === 'requester'
      ? actor.id === row.requester && actor.generation === row.requesterGeneration
      : actor.id === row.recipient && actor.generation === row.recipientGeneration;
  }

  const inspectDigest = (actor,p) => planDigest(p,actor,actors.get(p.defaultWorker),actors.get(p.recipient));

  return Object.freeze({
    status(actor, tenant) {
      if (!enabled) return DISABLED;
      if (!known(actor,tenant,journal.view(),['owner','operator'])) return REFUSED;
      return { status:actor.role === 'operator' ? 'report-only' : 'fixture-ready',
        isolation:sharedHome(homes.get(tenant)) ? 'unisolated' : 'separate-principal' };
    },
    inspect(actor, p) {
      if (!enabled) return DISABLED;
      return currentPlan(actor,p,journal.view()) ? { status:'inspected',digest:inspectDigest(actor,p) } : REFUSED;
    },
    commit(actor,p,digest,clock,workers) {
      if (!enabled) return DISABLED;
      return journal.transact(state => {
        if (!currentPlan(actor,p,state) || digest !== inspectDigest(actor,p) || !trustedTick(state,clock)
            || clock.now >= p.validUntil) return REFUSED;
        const matches = Array.isArray(workers) ? workers.filter(row => row?.id === p.defaultWorker) : [];
        if (matches.length !== 1) return REFUSED;
        const [worker] = matches;
        // A synthetic availability observation does not qualify by name alone.
        // Bind it to the currently inspected actor and plan; it is not a grant.
        if (!sameActor(actors.get(p.defaultWorker),worker) || worker.homeGeneration !== p.generation ||
            worker.inspectedDigest !== digest || !tick(worker.observedAt) || !tick(worker.validUntil) ||
            worker.observedAt > clock.now || clock.now >= worker.validUntil || worker.validUntil > p.validUntil) return REFUSED;
        if (worker.status === 'asleep') return { status:'wait',worker:p.defaultWorker,validUntil:worker.validUntil };
        if (worker.status !== 'ready') return REFUSED;
        return { status:'recorded-preview',worker:p.defaultWorker,validUntil:worker.validUntil };
      });
    },
    accept(actor,ref,clock,cut) {
      if (!enabled) return DISABLED;
      return journal.transact(state => {
        const invite = invites.get(ref);
        if (!intended(actor,invite,state)) return REFUSED;
        const prior = state.pairings.get(ref);
        if (prior) return prior.binding === invitationBinding(invite) ? prior.receipt : REFUSED;
        if (!trustedTick(state,clock) || !tick(invite.issuedAt) || !tick(invite.expiresAt) ||
            invite.expiresAt-invite.issuedAt > MAX_INVITATION_MS || clock.now < invite.issuedAt ||
            clock.now >= invite.expiresAt || state.pools.has(invite.pool)) return REFUSED;
        const receipt = { status:'fixture-paired',ref,tenant:invite.tenant,home:invite.home,
          role:invite.role,actor:actor.id,generation:invite.generation };
        state.pools.set(invite.pool,invite.tenant);
        state.pairings.set(ref,{ binding:invitationBinding(invite),receipt });
        return receipt;
      },cut);
    },
    pairing(actor,ref) {
      if (!enabled) return DISABLED;
      const state = journal.view();
      const invite = invites.get(ref), prior = state.pairings.get(ref);
      return intended(actor,invite,state) && prior?.binding === invitationBinding(invite) ? prior.receipt : REFUSED;
    },
    revoke(actor,tenant,id,clock) {
      if (!enabled) return DISABLED;
      return journal.transact(state => {
        const target = actors.get(id);
        if (!isOwner(actor,tenant,state) || !target || target.tenant !== tenant ||
            target.home !== homes.get(tenant).home || target.role === 'owner' || !trustedTick(state,clock)) return REFUSED;
        state.revocations.add(key(target.id,target.generation));
        return { status:'revoked' };
      });
    },
    recordResult(actor, row, clock) {
      if (!enabled) return DISABLED;
      return journal.transact(state => {
        if (!row || !known(actor,row.tenant,state,['worker']) || !text(row.id) || typeof row.body !== 'string') return REFUSED;
        const home = homes.get(row.tenant), requester = actors.get(row.requester), recipient = actors.get(row.recipient);
        if (sharedHome(home) || row.home !== home.home || row.generation !== home.generation ||
            !known(requester,row.tenant,state,['requester']) || !known(recipient,row.tenant,state,['recipient']) ||
            !trustedTick(state,clock)) return REFUSED;
        const resultKey = key(row.tenant,row.id);
        const receipt = { status:'recorded-fixture-result',id:row.id,tenant:row.tenant,body:row.body };
        const previous = state.results.get(resultKey);
        if (previous) {
          return previous.receipt.body === row.body && previous.issuer === actor.id &&
            previous.issuerGeneration === actor.generation && previous.homeGeneration === row.generation &&
            previous.requester === requester.id && previous.requesterGeneration === requester.generation &&
            previous.recipient === recipient.id && previous.recipientGeneration === recipient.generation
            ? previous.receipt : REFUSED;
        }
        state.results.set(resultKey,{ tenant:row.tenant,home:row.home,homeGeneration:row.generation,
          issuer:actor.id,issuerGeneration:actor.generation,receipt,
          requester:requester.id,requesterGeneration:requester.generation,
          recipient:recipient.id,recipientGeneration:recipient.generation });
        return receipt;
      });
    },
    result(actor,tenant,id) {
      if (!enabled) return DISABLED;
      const state = journal.view(), row = state.results.get(key(tenant,id));
      return row && scopedResult(actor,row,state) ? row.receipt : REFUSED;
    },
  });
}
