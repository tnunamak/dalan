import os from 'node:os';
// One queue for the bridge's native check reservations (seats). The first check always starts; another one starts beside it while the
// computer has room (hasRoom). No resource permission is created here. Only the native supervisor proves launch/stop.
// A check waits a little longer than the longest check may run (HOST_BUDGET_CEILINGS.wall_ms), so one long check never pushes others out.
export const CHECKER_QUEUE_LIMITS=Object.freeze({maxWaiting:64,perOwner:32,waitMs:1_830_000});
const RESERVE_BYTES=8*2**30, CORES_PER_CHECK=4;
/** May `job` start beside the checks that hold a seat? Their whole memory allowance counts as used, whatever they use now. */
export function hasRoom(job,active,{free=os.freemem(),cores=os.availableParallelism()}={}) {
  if(![job,...active].every(({memory})=>Number.isSafeInteger(memory)&&memory>0)) return false;
  return active.length<Math.floor(cores/CORES_PER_CHECK)&&free-active.reduce((sum,{memory})=>sum+memory,job.memory)>=RESERVE_BYTES;
}
/** The codes of a check that got no seat. Nothing of it ran, so it is busy and never a failed check. */
export const NO_SEAT=new Set(['checker_wait_expired','checker_queue_full','checker_requester_limit']);
const denied=code=>Object.assign(new Error(code),{code});
const stopped=proof=>proof?.verified===true&&Array.isArray(proof.remaining_pids)&&proof.remaining_pids.length===0;
const safe=(fn,fallback)=>{try{return fn?.()??fallback;}catch{return fallback;}};

export class CheckerLane {
  #seats=new Map(); #buckets=new Map(); #lastOwner=null; #waiting=0;
  constructor({maxWaiting=CHECKER_QUEUE_LIMITS.maxWaiting,perOwner=CHECKER_QUEUE_LIMITS.perOwner,waitMs=CHECKER_QUEUE_LIMITS.waitMs,room=()=>false}={}) {
    this.maxWaiting=maxWaiting; this.perOwner=perOwner; this.waitMs=waitMs; this.room=room;
  }
  get waiting(){return this.#waiting;}
  get active(){return this.#seats.values().next().value?.ticket??null;}
  get running(){return this.#seats.size;}
  offer({owner,now, ...job}) {
    this.advance(now);
    if(safe(job.cancelled,Boolean(job.cancelled))) {job.reject(denied('checker_queued_cancelled'));return;}
    const bucket=this.#buckets.get(owner)??[];
    if(this.#waiting>=this.maxWaiting){job.reject(denied('checker_queue_full'));return;}
    if(bucket.length>=this.perOwner){job.reject(denied('checker_requester_limit'));return;}
    bucket.push({...job,owner,expiry:now+this.waitMs,ticket:{},held:false});
    this.#buckets.set(owner,bucket);
    this.#waiting++;
    this.advance(now);
  }
  advance(now) {
    for(const [owner,bucket] of this.#buckets) {
      for(let i=0;i<bucket.length;) {
        const job=bucket[i];
        const code=safe(job.cancelled,Boolean(job.cancelled))?'checker_queued_cancelled':now>=job.expiry?'checker_wait_expired':null;
        if(!code){i++;continue;}
        bucket.splice(i,1);this.#waiting--;
        job.reject(denied(code));
      }
      if(bucket.length===0)this.#buckets.delete(owner);
    }
    for(const [seat,job] of this.#seats) if(job.held&&stopped(safe(job.verifyStop,null)))this.#seats.delete(seat);
    while(this.#waiting>0&&this.#startNext());
  }
  #startNext() {
    // Use first-seen bucket order, but when a busy owner is first move it
    // behind peers. Moving the chosen bucket to the end gives bounded turns.
    const [first,second]=this.#buckets.keys(), passed=second!==undefined&&first===this.#lastOwner, owner=passed?second:first, bucket=this.#buckets.get(owner);
    // The next check in turn waits for its room. A smaller one behind it does not pass it, or a big check could wait for ever.
    if(this.#seats.size>0&&!safe(()=>this.room(bucket[0],[...this.#seats.values()]),false))return false;
    if(passed) { const previous=this.#buckets.get(first); this.#buckets.delete(first); this.#buckets.set(first,previous); }
    const job=bucket.shift(); let seat=0; while(this.#seats.has(seat))seat++;
    this.#buckets.delete(owner);
    if(bucket.length)this.#buckets.set(owner,bucket);
    this.#waiting--; this.#seats.set(seat,job); this.#lastOwner=owner;
    job.start(job.ticket,seat);
    return true;
  }
  settle(ticket,result,now) {
    const [seat,job]=[...this.#seats].find(([,held])=>ticket&&held.ticket===ticket)??[];
    if(!job||job.held)return false;
    if(result?.notStarted===true||stopped(result?.stop)) this.#seats.delete(seat);
    else job.held=true;
    this.advance(now);
    return true;
  }
}

const lane=new CheckerLane({room:hasRoom});
let timer=null;
function tickQueue() {
  lane.advance(performance.now());
  if(!lane.waiting) {if(timer)clearInterval(timer);timer=null;}
}

export function runInCheckerLane({owner,memory,cancelled,verifyStop,run}) {
  return new Promise((resolve,reject)=>{
    lane.offer({owner,now:performance.now(),memory,cancelled,verifyStop,reject,start:(ticket,seat)=>{
      Promise.resolve().then(()=>{
        if(safe(cancelled,Boolean(cancelled)))throw denied('checker_queued_cancelled');
        return run(seat);
      }).then(result=>{
        lane.settle(ticket,result,performance.now());
        resolve(result);
      },error=>{
        // All pre-launch validation throws leave no host invocation. The
        // backend marks throws after contacting its supervisor as uncertain.
        lane.settle(ticket,{notStarted:error?.hostInvoked!==true},performance.now());
        reject(error);
      });
    }});
    if(lane.waiting&&!timer)timer=setInterval(tickQueue,250);
  });
}
