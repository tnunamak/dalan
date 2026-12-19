// Host stop observer for a held epoch (v3 amendment 6, lines 118/120/203/483; P4 at line 140).
// v3 names no observer for a job whose only outside effects are host command runs, so this one is Dalan's own. The bridge is
// the only executor of a command tool, and it records every systemd unit it starts in lent_runs (a direct call_tool_write
// reaches lent.start through the command handler and nothing else starts one). That record, read again from the systemd
// manager after the hold began, is independent positive host evidence for this issuer and this class only (line 203).
//
// It writes one thing: the hold's stop_proved resolution, with the run ids and the observation time. The stop request
// (lent cancel_requested_at), the revocation (the fence, fenced_call_refusals) and this observed stop stay separate records.
import { TERMINAL } from './lent-run.mjs';

export const HOST_LENT_STOP_OBSERVER = 'host-lent-runs';
// The only handler kind whose effects this observer can see. Any other outside-effect tool keeps the hold.
export const HOST_STOP_TOOL_KIND = 'command';
const UNIT_STOPPED = new Set(['inactive', 'failed']);
// These bridge-authored dispositions occur only before a unit was assigned.
const NEVER_LAUNCHED = new Set(['cancelled_while_queued','cancelled_before_launch','restarted_before_launch',
  'source_changed','source_unreachable','environment_changed','prepare_failed','launch_failed']);

// A lent run has ended when the run record says so (the existing terminal check of lent-run.mjs) and carries its end time.
export const runEnded = run => TERMINAL.has(run.state) && !!run.ended_at;
// Missing or unknown fields never prove stop. A gone unit also needs the
// manager's explicit inactive state.
export const unitStopped = shown => shown?.LoadState === 'loaded' ? UNIT_STOPPED.has(shown.ActiveState)
  : shown?.LoadState === 'not-found' && shown.ActiveState === 'inactive';

export function createHostLentStopObserver({ store, systemd, log = () => {}, runEnded: ended = runEnded }) {
  const db = store.db;
  // A held epoch's job: still claimed, or cancelled with the hold kept: ended as execution_unknown at its W4 deadline (W1-23), or
  // cancelled by its owner (a stop request only; chargesWithoutStopProof keeps charging the lane). Proof for a cancelled job frees
  // its lane; the job stays ended.
  const heldJob = `a.status IN ('claimed','cancelled')`;
  const hasRuns = () => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='lent_runs'").get();
  // The claim an open hold belongs to, only while it is still the job's current active epoch.
  const currentClaim = hold => db.prepare(`SELECT c.* FROM claims c JOIN assignments a USING(request_id)
    WHERE c.request_id=? AND c.claim_id=? AND c.epoch=? AND c.state='active' AND ${heldJob}`).get(hold.request_id, hold.claim_id, hold.epoch);
  // Every host-run record of this epoch. A row with no claim recorded (made before the columns existed) cannot be placed in an
  // epoch, so it counts for every epoch of its job.
  const epochRuns = claim => hasRuns() ? db.prepare('SELECT * FROM lent_runs WHERE request_id=? AND (claim_id=? OR claim_id IS NULL OR claim_epoch IS NULL) ORDER BY created_at, id')
    .all(claim.request_id, claim.claim_id) : [];
  // W1-22: the tools the epoch was exposed to are the live ones plus the ones the Store marked when it disclosed them (a grant
  // revoked or expired since is still an authority the epoch used). A tool counts as a host command only on evidence: the kind the
  // mark recorded when it marked the tool and the kind it has in the registry now must both be 'command' for every one that exists.
  // A tool removed since the mark is judged by the recorded kind alone. A marked tool with no recorded kind (an older mark, or an
  // unreadable handler) is indeterminate: the kind it has now is not evidence of the kind it had when it was exposed, so the current
  // classification is never borrowed for it and it keeps the hold. A recorded 'mixed' or 'unknown' is never a command.
  const onlyHostCommands = claim => {
    const mark = store.exposureMark(claim);
    const tools = [...new Set([...store.outsideEffectTools(claim), ...(mark?.basis.tools ?? [])])];
    if (!tools.length) return false;
    return tools.every(name => {
      if (mark?.basis.tools.includes(name) && mark.basis.kinds[name] === undefined) return false;
      const known = [mark?.basis.kinds[name], store.registeredToolKind(name)].filter(kind => kind !== undefined && kind !== null);
      return known.length > 0 && known.every(kind => kind === HOST_STOP_TOOL_KIND);
    });
  };
  const hostChecksOpen = id => !!db.prepare("SELECT 1 FROM check_jobs WHERE request_id=? AND (status='running' OR stop_verified IS NOT 1) LIMIT 1").get(id);
  // Outside effects the host cannot see (v3 lines 69-70, 223; Amendment 12 item 3): a job given worker push guidance may still push, and a
  // worker that has not declared unmediated_effects may act on its own. Host runs stopping proves nothing about those, so this observer
  // gives no stop proof for such a job, and the fence cannot free it either (Store.fenceRefusal refuses the same two cases): its held
  // lane is freed only by the explicit retirement of v3 line 120. This is deliberate, not a gap; docs/operations.md says so.
  const unseenEffects = claim => store.workerPushGuided(claim.request_id) || typeof store.workerUnmediatedEffects(claim.worker) !== 'boolean';
  // A worker that declares unmediated effects can still act outside Dalan after its host runs stop: the same residual
  // recordFencedRecovery records for a fenced release.
  const residualOf = claim => store.workerUnmediatedEffects(claim.worker) === true ? 'worker_unmediated_effects_possible' : null;
  // Whether the hold may be resolved from these runs and these unit readings. Pure: no write, so it can run twice.
  const provable = (claim, hold, runs, readings) => {
    if (hold.fence_refused?.startsWith('native_protocol_job') || store.isProtocolJob(claim.request_id)) return false;
    if (!onlyHostCommands(claim) || unseenEffects(claim) || hostChecksOpen(claim.request_id)) return false;
    // The absence of a record (including a restored or aged journal) is
    // not a nonstart witness. Unattributed legacy rows may be this epoch's
    // work, but cannot supply affirmative epoch-specific evidence.
    return runs.length>0 && runs.every(run=>run.worker===claim.worker&&run.claim_id===claim.claim_id&&run.claim_epoch===claim.epoch&&
      run.state!=='lost' && ended(run) && (run.unit ? readings.has(run.unit)&&unitStopped(readings.get(run.unit))
        : !run.started_at&&NEVER_LAUNCHED.has(run.cause)));
  };

  // One pass over the open holds. The CROSS JOIN fixes the order: the open holds come first (a partial index), then each one's job by key.
  // Without it the planner walks every cancelled job (9,000 live, 8.5 KB rows) twice a second to find the few that are held.
  // Returns the request ids it resolved. Each pass reads the next 50 open holds after the cursor and wraps to the oldest once
  // a page comes back short, so holds the observer cannot prove never keep a newer one from being read (v3 line 236).
  const PAGE = 50;
  const START = { held_at: '', request_id: '', claim_id: '' };
  let cursor = START;
  async function sweep() {
    const resolved = [];
    const holds = db.prepare(`SELECT h.* FROM stop_unproved_holds h CROSS JOIN assignments a ON a.request_id=h.request_id
      WHERE h.resolved_at IS NULL AND ${heldJob} AND (h.held_at,h.request_id,h.claim_id)>(?,?,?) ORDER BY h.held_at,h.request_id,h.claim_id LIMIT ${PAGE}`)
      .all(cursor.held_at, cursor.request_id, cursor.claim_id);
    cursor = holds.length < PAGE ? START : holds.at(-1);
    for (const first of holds) {
      try {
        const claim = currentClaim(first);
        if (!claim || !onlyHostCommands(claim) || unseenEffects(claim)) continue;
        // Read the manager now, after the hold began; the decision below uses only these readings.
        const readings = new Map();
        const observedRuns = epochRuns(claim);
        for (const run of observedRuns) if (run.unit && !readings.has(run.unit)) readings.set(run.unit, await systemd.show(run.unit));
        const observedAt = store.stamp();
        if (store.transaction(() => {
          const hold = store.stopUnprovedHold(first.request_id, first.claim_id);
          const live = hold && hold.epoch === first.epoch ? currentClaim(hold) : null;
          if (!live || hold.held_at!==first.held_at || !(Date.parse(observedAt) > Date.parse(hold.held_at))) return false;
          const runs = epochRuns(live);
          // A changing journal is not proof about the same run set.
          if (runs.length!==observedRuns.length || runs.some((run,i)=>run.id!==observedRuns[i].id)) return false;
          if (!provable(live, hold, runs, readings)) return false;
          const by = `observer:${HOST_LENT_STOP_OBSERVER}: at ${observedAt}: ${runs.map(run => run.id).join(',') || 'none'}`;
          // Set while the hold is open: a resolved hold is immutable (w1_holds_transition).
          db.prepare('UPDATE stop_unproved_holds SET residual=? WHERE request_id=? AND claim_id=? AND resolved_at IS NULL').run(residualOf(live), hold.request_id, hold.claim_id);
          if (!store.resolveStopUnprovedInTransaction(hold.request_id, hold.claim_id, 'stop_proved', by)) return false;
          // W1-22: the disposition is the resolved hold plus this append-only event naming the evidence. W1 v3-silent: no
          // lifecycle type names an observed stop, so it is the revocation's control type with outcome 'confirmed'.
          store.lifecycle(hold.request_id, 'revoke_grant', `observer:${HOST_LENT_STOP_OBSERVER}`, `stop_proved: ${by}`, live,
            { scope: `claim:${hold.claim_id}@${hold.epoch}`, outcome: 'confirmed' });
          return true;
        })) resolved.push(first.request_id);
      } catch (error) { log({ kind: 'host_lent_stop_observer_failed', request_id: first.request_id, reason: String(error?.message).slice(0, 200) }); }
    }
    return resolved;
  }
  return { sweep };
}
