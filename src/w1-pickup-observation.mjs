// Disabled, synthetic W1 observation fixture. No delivery destination, polling
// transport, real Store, or externally effectful monitor is reachable here.
const out=(status,extra={})=>({status,...extra});
const int=n=>Number.isSafeInteger(n)&&n>=0;
const key=x=>typeof x==='string'&&x.startsWith('fixture-')&&x.trim()===x&&x.length<=80&&/^[a-z0-9-]+$/.test(x);
const scopes=(a,b)=>!!b&&a.tenant===b.tenant&&a.id===b.id&&a.epoch===b.epoch;
const issuerFor={
  eligibility:'fixture-admission',capacity:'fixture-allocator',grant:'fixture-allocator',
  poll:'fixture-poller',transport:'fixture-transport',substantive:'fixture-work-observer',
  recovered:'fixture-qualified-monitor',terminal:'fixture-w4',
};

export function createW1PickupObservationFixture({enabled=false,threshold=180_000,rows:persistedRows=[]}={}) {
  if(enabled!==true) return {status:'disabled'};
  if(!int(threshold)||threshold===0) throw new Error('invalid fixture threshold');
  if(!Array.isArray(persistedRows)) throw new Error('invalid fixture rows');
  // Caller-owned persisted rows survive fixture re-creation (restart).
  const rows=persistedRows;
  // R-062: a persisted row is restored caller state. A row of the wrong shape is never used: every operation on its scope
  // answers 'unavailable' instead of failing later inside advance() or due().
  const nullableInt=n=>n===null||int(n);
  const sound=r=>!!r&&typeof r==='object'&&[r.tenant,r.id,r.audience].every(key)&&int(r.epoch)&&r.epoch>=1&&
    ['poll-only','verified-push'].includes(r.route)&&int(r.cutoff)&&int(r.lastAt)&&typeof r.ready==='boolean'&&
    typeof r.armed==='boolean'&&[r.eligibleWait,r.confirmedCapacityWait,r.episode,r.episodeWait].every(int)&&
    [r.lastPoll,r.grantedAt,r.firstWorkAt,r.episodeStartedAt,r.recoveredAt].every(nullableInt)&&
    (r.transport===null||['ack','lost'].includes(r.transport))&&
    (r.capacity===null||!!r.capacity&&typeof r.capacity==='object'&&int(r.capacity.available)&&int(r.capacity.until)&&
      typeof r.capacity.held==='boolean')&&
    Array.isArray(r.intents)&&r.intents.every(n=>!!n&&typeof n==='object'&&!Array.isArray(n)&&
      Object.keys(n).length===6&&int(n.episode)&&n.episode>=1&&n.episode<=r.episode&&(n.stage===1||n.stage===2)&&
      n.audience===r.audience&&n.kind==='fixture-eligible-wait'&&n.transportUse==='unverified'&&
      n.id===JSON.stringify([r.tenant,r.id,r.epoch,r.audience,'pickup',n.episode,n.stage]))&&
    new Set(r.intents.map(n=>`${n.episode}:${n.stage}`)).size===r.intents.length;
  const scoped=x=>rows.find(r=>!!r&&typeof r==='object'&&scopes(r,x));
  const find=x=>{const r=scoped(x);return sound(r)?r:null;};
  function advance(r,at) {
    const end=Math.min(at,r.cutoff), full=Math.max(0,end-r.lastAt);
    if(r.ready&&r.firstWorkAt===null) {
      r.eligibleWait+=full;
      r.episodeWait+=full;
      if(r.capacity&&r.capacity.available>0&&!r.capacity.held) {
        r.confirmedCapacityWait+=Math.max(0,Math.min(end,r.capacity.until)-r.lastAt);
      }
    }
    r.lastAt=at;
  }
  function valid(r,e) {
    if(!r||!e||!Object.hasOwn(issuerFor,e.kind)||issuerFor[e.kind]!==e.issuer||
      !int(e.at)||e.at<r.lastAt||e.at>=r.cutoff) return false;
    switch(e.kind) {
      case 'eligibility':
        // A recovery and a new stall need strictly ordered observations.
        return typeof e.ready==='boolean' && (!e.ready || r.armed || r.recoveredAt===null || e.at>r.recoveredAt);
      case 'capacity':return int(e.available)&&int(e.until)&&e.until>e.at&&typeof e.held==='boolean';
      case 'transport':return ['ack','lost'].includes(e.state);
      case 'recovered':
        // Recovery is a decision about this exact stall, not the whole attempt.
        return e.cause==='pickup'&&r.armed&&r.firstWorkAt===null&&e.episode===r.episode&&e.at>r.episodeStartedAt;
      case 'substantive':return r.grantedAt!==null&&e.at>=r.grantedAt&&r.firstWorkAt===null;
      case 'grant':return r.grantedAt===null&&r.firstWorkAt===null;
      default:return true;
    }
  }
  return Object.freeze({
    status:'fixture',
    begin(x) {
      if(!x||![x.tenant,x.id,x.audience].every(key)||!int(x.epoch)||x.epoch<1||
        x.issuer!=='fixture-admission'||!int(x.cutoff)||x.cutoff===0||
        !['poll-only','verified-push'].includes(x.route)) return out('unavailable');
      const old=scoped(x);
      if(old&&!sound(old)) return out('unavailable');
      if(old) return out(old.cutoff===x.cutoff&&old.audience===x.audience&&old.route===x.route?'tracked':'unavailable');
      rows.push({tenant:x.tenant,id:x.id,epoch:x.epoch,audience:x.audience,route:x.route,
        cutoff:x.cutoff,lastAt:0,lastPoll:null,ready:false,capacity:null,transport:null,grantedAt:null,firstWorkAt:null,
        eligibleWait:0,confirmedCapacityWait:0,episode:0,episodeWait:0,episodeStartedAt:null,
        recoveredAt:null,armed:false,intents:[]});
      return out('tracked');
    },
    record(exact,e) {
      const r=find(exact);
      if(!valid(r,e))return out('unavailable');
      advance(r,e.at);
      switch(e.kind) {
        case 'eligibility':
          if(e.ready&&!r.armed) {
            r.episode++;
            r.episodeStartedAt=e.at;
            r.episodeWait=0;
            r.armed=true;
          }
          r.ready=e.ready;
          break;
        case 'capacity':r.capacity={available:e.available,held:e.held,until:e.until};break;
        case 'poll':r.lastPoll=e.at;break;
        case 'transport':r.transport=e.state;break;
        case 'grant':r.grantedAt=e.at;break;
        case 'substantive':r.firstWorkAt=e.at;break;
        case 'recovered':
          r.recoveredAt=e.at;
          r.armed=false;
          // Recovery closes the episode, not eligibility: eligible wait (A) keeps accruing while ready.
          r.episodeWait=0;
          r.capacity=null;
          break;
        case 'terminal':r.cutoff=e.at;break;
      }
      return out('recorded');
    },
    read(exact,at) {
      const r=find(exact);
      if(!r||!int(at)||at<r.lastAt)return out('unavailable');
      const snapshot=structuredClone(r);
      advance(snapshot,at);
      return out('tracked',{
        route:snapshot.route,eligibleWait:snapshot.eligibleWait,confirmedCapacityWait:snapshot.confirmedCapacityWait,
        lastPoll:snapshot.lastPoll,transport:snapshot.transport,grantedAt:snapshot.grantedAt,
        firstWorkAt:snapshot.firstWorkAt,episode:snapshot.episode,episodeStartedAt:snapshot.episodeStartedAt,
        recoveredAt:snapshot.recoveredAt,intents:snapshot.intents,
      });
    },
    due(exact,x) {
      const r=find(exact);
      if(!r||!int(x?.at)||x.at<r.lastAt||
        !['fixture-store-drain','fixture-store-read','fixture-monitor'].includes(x.source)||
        x.source==='fixture-monitor'&&x.monitor!==true) return out('unavailable');
      if(x.at>=r.cutoff||r.firstWorkAt!==null||!r.armed)return out('not-due');
      advance(r,x.at);
      // R-059: nothing is due for a job that is no longer eligible, even when this episode already holds an intent.
      if(!r.ready)return out('not-due');
      // Two eligible-stage thresholds: threshold (default 180s) and twice it (360s).
      const stage=r.episodeWait>=threshold*2?2:r.episodeWait>=threshold?1:0;
      if(stage===0)return out('not-due');
      // R-058 (v3:244): each threshold passed upserts its own scoped intent, in order, even when the first check
      // comes after both thresholds. notice is the highest stage reached; notices lists every stage reached.
      for(let s=1;s<=stage;s++) {
        if(r.intents.some(n=>n.episode===r.episode&&n.stage===s))continue;
        // Stable outbox intent only. No transport operation or recipient change;
        // receipt/ack/use would be separate qualified W2 facts.
        r.intents.push({id:JSON.stringify([r.tenant,r.id,r.epoch,r.audience,'pickup',r.episode,s]),episode:r.episode,stage:s,
          audience:r.audience,kind:'fixture-eligible-wait',transportUse:'unverified'});
      }
      const notices=r.intents.filter(n=>n.episode===r.episode&&n.stage<=stage).sort((a,b)=>a.stage-b.stage);
      return out('intent',{notice:structuredClone(notices.at(-1)),notices:structuredClone(notices)});
    },
  });
}
