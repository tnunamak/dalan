// Background diagnostics have no authority to change the operation's receipt
// or to prevent its next tick. Consume both throws and rejected observations.
export function observeBackground(inform,value) {
  try { void Promise.resolve(inform(value)).catch(()=>{}); } catch { /* diagnostic only */ }
}
export function runBackground(work,onFailure=()=>{}) {
  return Promise.resolve().then(work).catch(error=>{ observeBackground(onFailure,error); });
}

// Local handoff withdrawal is not proof of remote route revocation.
export function withdrawLocalHandoff(remove) {
  try { remove(); return {state:'removed'}; }
  catch { return {state:'unconfirmed',code:'stale_handoff'}; }
}
