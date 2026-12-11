// Learned lane count for one worker, kept in memory only (a restart starts again at the owner's ceiling).
//
// The owner's configured lane capacity is a hard ceiling: the learned value only tightens it. Decrease is one lane per
// expiry, not a halving, so one bad claim cannot collapse a healthy worker. Increase is additive, one lane
// after each `effective` consecutive good finishes, like TCP congestion avoidance (v2 section 6.1, amendment 2 part D).
// Replaceable: Store only calls effective(), expired(), finished() and view().
export const BURST_MS=60000;
export const floorFor=ceiling=>Math.min(ceiling,Math.max(2,Math.ceil(ceiling/4)));

export class AdaptiveLanes {
  constructor({onChange=()=>{}}={}) { this.onChange=onChange; this.state=new Map(); }
  #of(worker) {
    if(!this.state.has(worker)) this.state.set(worker,{effective:null,streak:0,lastDecreaseMs:-Infinity,last:null});
    return this.state.get(worker);
  }
  // The learned value never exceeds the ceiling, even if the owner lowered the ceiling after it was learned.
  effective(worker,ceiling) {
    const s=this.state.get(worker);
    return Math.min(ceiling,s?.effective??ceiling);
  }
  #move(worker,s,ceiling,to,reason,nowMs) {
    const from=this.effective(worker,ceiling);
    s.effective=to;
    s.last={at:new Date(nowMs).toISOString(),reason,from,to};
    this.onChange({worker,...s.last,ceiling});
  }
  // A lease or silence expiry. Expiries within BURST_MS of the last decrease come from one dead session: they do not
  // decrease again, but they do restart the success count. So does a claim whose newest activity (activityMs) came before the
  // last decrease: it was already dead when the bridge last reacted, so it belongs to the same incident. A claim that was
  // active after that decrease is a new death and decreases again.
  expired(worker,ceiling,nowMs,reason='claim_expired',{activityMs=null}={}) {
    const s=this.#of(worker);
    s.streak=0;
    if(nowMs-s.lastDecreaseMs<BURST_MS) return;
    if(activityMs!==null&&activityMs<s.lastDecreaseMs) return;
    const from=this.effective(worker,ceiling), to=Math.max(floorFor(ceiling),from-1);
    s.lastDecreaseMs=nowMs;
    if(to!==from) this.#move(worker,s,ceiling,to,reason,nowMs);
  }
  // A successful finish while the worker held `held` claims (counting the one that finished).
  finished(worker,ceiling,held,nowMs) {
    const from=this.effective(worker,ceiling);
    if(from>=ceiling||held<from-1) return;
    const s=this.#of(worker);
    if(++s.streak<from) return;
    s.streak=0;
    this.#move(worker,s,ceiling,Math.min(ceiling,from+1),'successful_finishes',nowMs);
  }
  view(worker,ceiling) {
    const s=this.state.get(worker);
    return {effective_lanes:this.effective(worker,ceiling),ceiling,last_adjustment:s?.last??null};
  }
}
