// Finite activation contract model. Assumptions are stated here, not inferred from a service run.
import assert from 'node:assert/strict';
import test from 'node:test';

export const cuts = ['intent','stop-accepted','stop-receipt','candidate-ready','decision','candidate-admission'];
export const deadlineMs = 120_000;
const decisions = cuts.indexOf('decision');

// Model a fair independent recovery owner: a turn takes at most ten seconds
// and one stalled/crashed turn can be replaced. These are model inputs, not a
// measured production bound. A permanently dead recovery owner is a control.
function scenario(cut, fault, broken = {}) {
  const afterDecision = cuts.indexOf(cut) >= decisions;
  const state = {
    chosen: afterDecision ? 'NEW' : 'OLD', intent: true, admission: null,
    oldAcknowledged: 2, oldStored: 2, newAcknowledged: cut === 'candidate-admission' ? 1 : 0, newStored: cut === 'candidate-admission' ? 1 : 0,
  };
  const commit = (generation, seq) => {
    if (!broken.staleCommit && (generation !== state.chosen || generation !== state.admission)) return false;
    if (generation === 'OLD') { state.oldAcknowledged=seq; state.oldStored=seq; }
    else { state.newAcknowledged=seq; state.newStored=seq; }
    return true;
  };
  assert.equal(commit(afterDecision?'OLD':'NEW',3),false,'NoStaleCommit violated');
  // The early safe hold is intentionally not an admission. Delayed StopUnit,
  // candidate-not-ready and a replaced helper all go through recovery itself.
  const attempts = fault === 'helper-replaced' ? 2 : 1;
  for (let turn=0; turn<deadlineMs/10_000; turn++) {
    if (broken.deadRecovery || turn < attempts) continue;
    if (!afterDecision && !broken.markerMeansCommit) {
      state.admission = 'OLD';
      break;
    }
    if (afterDecision && fault !== 'candidate-crash-loop') state.admission='NEW';
  }
  if (!afterDecision) assert.equal(state.admission,'OLD','OLD admission not restored under fair recovery');
  if (afterDecision) {
    assert.notEqual(state.admission,'OLD','candidate decision rolled back');
    if (state.admission==='NEW') assert.equal(commit('NEW',1),true);
  }
  if (broken.rollbackAfterDecision) state.newStored = 0;
  assert.ok(state.oldStored>=state.oldAcknowledged && state.newStored>=state.newAcknowledged,'acknowledged state loss');
}

test('pre-decision faults restore actual OLD admission; committed faults never do',()=>{
  for (const cut of cuts) for (const fault of ['launcher-crash','helper-replaced','delayed-stop','candidate-never-ready','candidate-crash-loop']) scenario(cut,fault);
});
test('negative controls detect marker-as-decision, dead recovery, and stale writer',()=>{
  assert.throws(()=>scenario('candidate-ready','launcher-crash',{markerMeansCommit:true}),/OLD admission not restored/);
  assert.throws(()=>scenario('intent','helper-replaced',{deadRecovery:true}),/OLD admission not restored/);
  assert.throws(()=>scenario('decision','launcher-crash',{staleCommit:true}),/NoStaleCommit/);
  assert.throws(()=>scenario('candidate-admission','candidate-crash-loop',{rollbackAfterDecision:true}),/acknowledged state loss/);
});
