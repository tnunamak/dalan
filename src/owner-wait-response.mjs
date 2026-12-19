// A foreground observer has no authority to mutate its job. A fresh owner
// check at each response/settlement boundary also fences already-open waits.
export function createOwnerWaitResponses({authorize,denied}) {
  const bindings=new WeakMap();
  function bind(res,requestId,credential) { bindings.set(res,{requestId,credential}); }
  function current(res,requestId) {
    const binding=bindings.get(res);
    if(binding?.requestId!==requestId) return false;
    try { return authorize(requestId,binding.credential)===true; } catch { return false; }
  }
  function check(res,requestId) {
    if(res.destroyed||res.writableEnded) return false;
    if(current(res,requestId)) return true;
    denied(res);
    return false;
  }
  return {bind,current,check};
}
