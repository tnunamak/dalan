// The attempt ledger's rules. Evidence, consent and route facts must be obtained from a trusted writer,
// not copied from a request. This module cannot dispatch or release a lane.
const str = x => typeof x === 'string' && x.length > 0;
const nat = x => Number.isSafeInteger(x) && x > 0;
const fail = code => Object.assign(new Error(code), {code});
const sameGrant = (a,b) => !!a && !!b && str(a.claim) && a.claim===b.claim &&
  nat(a.epoch) && a.epoch===b.epoch && a.worker===b.worker;
const sameRoute = (a,b) => !!a && !!b &&
  ['worker','relationship','repoGrant','scope','reader','execution','capabilities'].every(k => str(a[k]) && a[k]===b[k]);
const samePlacementScope = (a,b) => ['relationship','scope','reader','execution','capabilities'].every(k => a[k]===b[k]);
const current = s => s.attempts.at(-1);
// One end reason per attempt (Amendment 13 item 3). None of them proves a stop.
export const ATTEMPT_END_REASONS = ['tool_unavailable','worker_dark','handed_back','declined','refused'];
const endReasonOf = r => {
  if(r===undefined) return {};
  if(!r||!ATTEMPT_END_REASONS.includes(r.type)||(r.type==='tool_unavailable'&&!str(r.tool))) throw fail('attempt_end_reason_invalid');
  // said: the worker's own words for why it ended. partial: the report it wrote, for the sender to read; it is not the job's
  // result. unfenced: the worker can act outside Dalan and may still have done so.
  return {endReason:r.type,...(r.type==='tool_unavailable'?{endTool:r.tool}:{}),
    ...(str(r.said)?{said:r.said}:{}),...(str(r.partial)?{partial:r.partial}:{}),...(r.unfenced===true?{unfenced:true}:{})};
};
// The old attempt may end only with durable never-disclosed evidence, exact non-start evidence, or an accepted release basis.
function assertOldAttemptReleased(old,job,retirement) {
  if(!retirement||retirement.job!==job||retirement.number!==old.number)throw fail('attempt_release_unproved');
  const neverDisclosed=old.stage==='queued'&&!old.disclosed&&retirement.kind==='durable_never_disclosed';
  const offeredNonStart=old.stage==='offered'&&retirement.kind==='verified_non_start'&&
    str(old.offer)&&old.offer===retirement.offer;
  const grantedRelease=['claimed','running','held'].includes(old.stage)&&
    sameGrant(old.grant,retirement.grant)&&retirement.kind==='accepted_release'&&
    ['verified_stop','verified_non_start','qualified_no_outside_effect'].includes(retirement.basis);
  if(!neverDisclosed&&!offeredNonStart&&!grantedRelease)throw fail('attempt_release_unproved');
}

export function openAttemptLedger({enabled=false,job,revision,deadline,cap,routes,writesFenced=false,ownerConsent=false,externalActions,attachments,pinned,handOver=true,firstRoute}={}) {
  if(enabled!==true||ownerConsent!==true||writesFenced!==true||externalActions!==false||attachments!==false||
      !str(job)||!nat(revision)||!nat(deadline)||!nat(cap)||!Array.isArray(routes)||!sameRoute(firstRoute,firstRoute)||
      !routes.some(r=>sameRoute(firstRoute,r))||routes.some(r=>!sameRoute(r,r)||!samePlacementScope(firstRoute,r))||(pinned!==undefined&&pinned!==firstRoute.worker))
    throw fail('attempt_scope_not_approved');
  return structuredClone({job,revision,deadline,cap,routes,pinned,handOver,attempts:[{number:1,route:firstRoute,stage:'queued'}]});
}

// A move creates the next attempt at queue tail, never a claim or authority.
// Old offered work is retired only by durable never-disclosed or exact non-start evidence.
// Held/granted work takes a separate, already accepted qualified release basis.
export function planNextAttempt(s,{job,revision,now,consent,route,available,generation,observation,retirement,reason}={}) {
  if(!s||job!==s.job||revision!==s.revision||consent!==true||!nat(now)||now>=s.deadline||
      s.terminal||s.pinned!==undefined||s.handOver!==true||s.attempts.length>=s.cap||available!==true||
      !str(generation)||generation!==observation?.generation||observation.ready!==true||
      !nat(observation.checkedAt)||!nat(observation.validThrough)||observation.checkedAt>now||now>observation.validThrough||
      !sameRoute(route,observation.route)||!s.routes.some(r=>sameRoute(route,r))||
      s.attempts.some(a=>a.route.worker===route.worker)) throw fail('attempt_route_not_approved');
  const old=current(s);
  const ended=endReasonOf(reason);
  assertOldAttemptReleased(old,job,retirement);
  if(!nat(s.revision+1))throw fail('attempt_revision_exhausted');
  const next={number:old.number+1,route,stage:'queued'};
  return structuredClone({...s,revision:s.revision+1,attempts:[...s.attempts.slice(0,-1),{...old,stage:'ended',retirement,...ended},next]});
}

// The cap is spent or no verified untried worker is left: the job ends once as tool_unavailable and names the verified workers.
// Like a move, it needs an accepted release of the old attempt; the deadline and an expiry alone never end it.
export function exhaustAttempts(s,{job,revision,tool,verifiedWorkers,retirement}={}) {
  if(!s||job!==s.job||revision!==s.revision||s.terminal||!str(tool)||!Array.isArray(verifiedWorkers)||verifiedWorkers.some(w=>!str(w)))
    throw fail('attempt_route_not_approved');
  const old=current(s);
  assertOldAttemptReleased(old,job,retirement);
  if(!nat(s.revision+1))throw fail('attempt_revision_exhausted');
  return structuredClone({...s,revision:s.revision+1,terminal:true,outcome:'tool_unavailable',tool,verifiedWorkers,
    attempts:[...s.attempts.slice(0,-1),{...old,stage:'ended',retirement,endReason:'tool_unavailable',endTool:tool}]});
}

// A terminal job outcome (result or cancel) closes the ledger: nothing moves and no later report is authoritative.
export function settleAttemptLedger(s) {
  if(s.terminal)return s;
  if(!nat(s.revision+1))throw fail('attempt_revision_exhausted');
  return structuredClone({...s,revision:s.revision+1,terminal:true});
}

export function assertCurrentAttemptGrant(s,{job,attempt,grant,revision,now,currentAuthority}={}) {
  const a=s&&current(s);
  if(!a||s.terminal||job!==s.job||revision!==s.revision||!nat(now)||now>=s.deadline||
      attempt!==a.number||currentAuthority!==true||!['claimed','running'].includes(a.stage)||
      a.expired===true||a.grant?.worker!==a.route.worker||!sameGrant(a.grant,grant))
    throw fail('stale_attempt_authority');
}

// Uses exactly the selected epoch. The writer may fence that grant, but this
// records no stop proof, refunds no allocation, and cannot create a successor.
export function fenceAttemptExpiry(s,{job,attempt,grant,revision,qualifiedSignal}={}) {
  const a=s&&current(s);
  if(!a||job!==s.job||revision!==s.revision||attempt!==a.number||
      s.terminal||!['claimed','running','held'].includes(a.stage)||!sameGrant(a.grant,grant)||
      !['claim_work_silence','lease_or_run_end'].includes(qualifiedSignal)) throw fail('stale_attempt_authority');
  if(a.expired===true)return s;
  if(!nat(s.revision+1))throw fail('attempt_revision_exhausted');
  return structuredClone({...s,revision:s.revision+1,attempts:[...s.attempts.slice(0,-1),
    {...a,stage:'held',expired:true,expirySignal:qualifiedSignal}]});
}

// The trusted embedding owns this private table and reads current authority in
// the same writer transaction. This cannot send an offer, grant or release.
export function moveAttemptInTransaction(db,{job,expectedRevision,readFacts}={}) {
  if(db?.isTransaction!==true||typeof readFacts!=='function')throw fail('attempt_writer_required');
  const row=db.prepare('SELECT revision,body FROM same_job_attempt_ledgers WHERE job=?').get(job);
  if(!row||row.revision!==expectedRevision)throw fail('attempt_revision_changed');
  const ledger=JSON.parse(row.body);
  if(ledger.job!==job||ledger.revision!==row.revision)throw fail('attempt_ledger_invalid');
  const next=planNextAttempt(ledger,{...readFacts({job,revision:row.revision}),job,revision:row.revision});
  const {changes}=db.prepare('UPDATE same_job_attempt_ledgers SET revision=?,body=? WHERE job=? AND revision=?')
    .run(next.revision,JSON.stringify(next),job,row.revision);
  if(changes!==1)throw fail('attempt_revision_changed');
  return next;
}
