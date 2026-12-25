// Two equal sends can overlap: a program that got no answer asks again. The way a send is decided waits several times between its first
// look at the stored jobs and the moment it stores its own, so the second one would decide about a new job while the first one stores it,
// and could be told that its job conflicts with itself. Sends with one key therefore take turns: the second one starts when the first
// one has ended, finds the stored job and is an ordinary repeat. Sends with other keys never wait.
// A send that hangs holds the next one no longer than this; that one is then decided as if it came alone. A sender waits 30 seconds
// for its answer, so half of that is left to decide.
const LONGEST_WAIT_MS=15_000;
export function createSubmitTurns({longestWaitMs=LONGEST_WAIT_MS}={}) {
  const last=new Map(); // key -> the end of the newest send; empty when no send runs
  const take=async key=>{
    const before=last.get(key);
    let end; const mine=new Promise(resolve=>{end=resolve;});
    last.set(key,mine);
    if(before) {
      let timer;
      await Promise.race([before,new Promise(resolve=>{timer=setTimeout(resolve,longestWaitMs);})]);
      clearTimeout(timer);
    }
    return ()=>{ end(); if(last.get(key)===mine) last.delete(key); };
  };
  return {take,get size(){return last.size;}};
}
