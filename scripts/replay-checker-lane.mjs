#!/usr/bin/env node
// Standalone E4/P3 synthetic replay. No traces were supplied; this is an explicitly
// modeled day, not historical data or a measurement of actual CPU, disk or host throughput.
import { CheckerLane } from '../src/checker-lane.mjs';

const lane=new CheckerLane(), events=[], began=[], denied=Object.create(null);
let time=0, id=0, high=0, checked=0, failed=0, canceled=0, lateStops=0, maxActive=0, active=0;
const schedule=(when,run)=>events.push({when,run});
const seed=0x5ed901;let state=seed;
const random=max=>{state=(Math.imul(state,1664525)+1013904223)>>>0;return state%max;};
const fmt=(arr,p)=>[...arr].sort((a,b)=>a-b)[Math.ceil(arr.length*p)-1]??null;
const queue=(owner,cold,multi,willCancel,willFail)=>{
  const arrival=time, request=++id;
  let canceledBeforeOrDuring=false, proof=null;
  const modeledCheckMs=(multi?65_000:13_000)+random(multi?35_000:32_000);
  const modeledColdMs=cold?106_000+random(85_001):0;
  const modeledMs=modeledCheckMs+modeledColdMs;
  if(willCancel)schedule(time+4000+random(35001),()=>{canceledBeforeOrDuring=true;lane.advance(time);});
  lane.offer({owner,now:time,cancelled:()=>canceledBeforeOrDuring,verifyStop:()=>proof,
    reject:err=>{denied[err.code]=(denied[err.code]??0)+1;},
    start:ticket=>{
      active++;maxActive=Math.max(maxActive,active);
      const start=time;
      const finish=()=>{
        const wasCancelled=canceledBeforeOrDuring;
        if(wasCancelled)canceled++; else if(willFail)failed++; else checked++;
        const stop={verified:true,remaining_pids:[]};
        began.push({queue:start-arrival,wall:time-start,total:time-arrival,cold,multi,state:wasCancelled?'cancelled':willFail?'failed':'completed'});
        if(wasCancelled&&request%4===0) {
          lateStops++;
          lane.settle(ticket,{stop:null},time);
          schedule(time+12_000,()=>{active--;proof=stop;lane.advance(time);});
        } else {active--;lane.settle(ticket,{stop},time);}
      };
      schedule(time+modeledMs,finish);
    }});
  high=Math.max(high,lane.waiting);
};

// Place 730 arrivals in 24h. 73 groups of 10 cluster active periods; different
// owners compete while the occasional same-owner burst hits the per-owner cap.
for(let batch=0;batch<73;batch++){
  const base=Math.floor(batch*86_400_000/73);
  for(let j=0;j<10;j++){
    const owner=j<5?'busy-'+batch%3:'other-'+(batch+j)%11;
    const arrival=base+(j<6?random(18_000):40_000*j+random(30_000));
    const number=batch*10+j;
    schedule(arrival,()=>queue(owner,number%8===0,number%12===0,number%17===0,number%13===0));
  }
}
while(events.length) {
  events.sort((a,b)=>a.when-b.when);
  const event=events.shift();
  time=event.when;lane.advance(time);event.run();lane.advance(time);
}
lane.advance(time+lane.waitMs);
if(lane.active||lane.waiting||active||maxActive!==1||began.length+Object.values(denied).reduce((a,b)=>a+b,0)!==730)
  throw new Error('bad accounting or unsettled synthetic reservations');
const distribution=key=>Object.fromEntries([['p50',.5],['p95',.95]].map(([q,p])=>[q,fmt(began.map(row=>row[key]),p)]));
const total=distribution('total');
console.log(JSON.stringify({
  source:'synthetic deterministic fixture; no observed or installed host activity',seed,
  attempted:id,started:began.length,checked,failed,canceled,denied,lateStops,maxActive,peakWaiting:high,
  coldStarts:began.filter(row=>row.cold).length,multiAreaStarts:began.filter(row=>row.multi).length,
  startedOnlyMs:{queue:distribution('queue'),modeledWall:distribution('wall'),queuePlusModeledWall:total},
  target_p95_5_min_started_only:total.p95<=300_000,
  target_verify_all_attempted:checked===id,
  cpu_disk_cross_job_isolation:'not measured by this scheduler replay',
},null,2));
