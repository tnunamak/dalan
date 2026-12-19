// One queue for the bridge's one existing native check reservation. No resource
// permission is created here. Only the native supervisor proves launch/stop.
export const CHECKER_QUEUE_LIMITS=Object.freeze({maxWaiting:32,perOwner:4,waitMs:120_000});
const denied=code=>Object.assign(new Error(code),{code});
const stopped=proof=>proof?.verified===true&&Array.isArray(proof.remaining_pids)&&proof.remaining_pids.length===0;
const safe=(fn,fallback)=>{try{return fn?.()??fallback;}catch{return fallback;}};

export class CheckerLane {
  #active=null; #buckets=new Map(); #lastOwner=null; #waiting=0;
  constructor({maxWaiting=CHECKER_QUEUE_LIMITS.maxWaiting,perOwner=CHECKER_QUEUE_LIMITS.perOwner,waitMs=CHECKER_QUEUE_LIMITS.waitMs}={}) {
    this.maxWaiting=maxWaiting; this.perOwner=perOwner; this.waitMs=waitMs;
  }
  get waiting(){return this.#waiting;}
  get active(){return this.#active?.ticket??null;}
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
    if(this.#active?.held&&stopped(safe(this.#active.verifyStop,null)))this.#active=null;
    if(this.#active||this.#waiting===0)return;
    // Use first-seen bucket order, but when a busy owner is first move it
    // behind peers. Moving the chosen bucket to the end gives bounded turns.
    if(this.#buckets.size>1&&this.#buckets.keys().next().value===this.#lastOwner) {
      const previous=this.#buckets.get(this.#lastOwner);
      this.#buckets.delete(this.#lastOwner);
      this.#buckets.set(this.#lastOwner,previous);
    }
    const owner=this.#buckets.keys().next().value;
    const bucket=this.#buckets.get(owner),job=bucket.shift();
    this.#buckets.delete(owner);
    if(bucket.length)this.#buckets.set(owner,bucket);
    this.#waiting--; this.#active=job; this.#lastOwner=owner;
    job.start(job.ticket);
  }
  settle(ticket,result,now) {
    if(!ticket||this.#active?.ticket!==ticket||this.#active.held)return false;
    if(result?.notStarted===true||stopped(result?.stop)) this.#active=null;
    else this.#active.held=true;
    this.advance(now);
    return true;
  }
}

const lane=new CheckerLane();
let timer=null;
function tickQueue() {
  lane.advance(performance.now());
  if(!lane.waiting) {if(timer)clearInterval(timer);timer=null;}
}

export function runInCheckerLane({owner,cancelled,verifyStop,run}) {
  return new Promise((resolve,reject)=>{
    lane.offer({owner,now:performance.now(),cancelled,verifyStop,reject,start:ticket=>{
      Promise.resolve().then(()=>{
        if(safe(cancelled,Boolean(cancelled)))throw denied('checker_queued_cancelled');
        return run();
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
