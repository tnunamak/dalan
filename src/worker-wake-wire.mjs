export const workerWakeCloudEventsMediaType='application/cloudevents+json';
const wakeType='dev.dalan.worker.assignment.available';
const defaultType='application/json';
const namespace=/^[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/;

// Only trusted service configuration calls this parser. Subscription requests
// cannot select a format, callback, source, or binding through worker RPC.
export function parseWorkerWakeCloudEvents(value) {
  if(value===undefined||value==='') return null;
  const fail=()=>{throw Error('invalid_worker_wake_cloudevents_config');};
  let config;
  try { config=JSON.parse(value); } catch { return fail(); }
  if(!config||Object.keys(config).sort().join(',')!=='connection_id,source,subscription_id'||
     !/^sub_[a-f0-9]{32}$/.test(config.subscription_id)||
     typeof config.connection_id!=='string'||config.connection_id.length<1||config.connection_id.length>256||
     !/^[A-Za-z0-9_.:-]+$/.test(config.connection_id)||
     typeof config.source!=='string'||!namespace.test(config.source))return fail();
  return Object.freeze(config);
}

export function serializeWorkerWake(event,{profile,sub,connection}={}) {
  if(!profile||profile.subscription_id!==sub?.id||!sub.verified_at||
     !connection||connection.local||profile.connection_id!==connection.connection_id)return JSON.stringify(event);
  // This transport event has its own identity; a re-wake does not represent
  // a second owner event. Keep the existing worker-visible data projection.
  return JSON.stringify({specversion:'1.0',id:event.eventId,source:'urn:dalan:worker-wake:'+profile.source,
    type:wakeType,time:event.timestamp,datacontenttype:defaultType,data:event.data});
}

export function workerWakeContentType(item) {
  if(item.wake_kind!=='submit'&&item.wake_kind!=='rewake')return defaultType;
  let envelope;
  try { envelope=JSON.parse(item.body); } catch { return defaultType; }
  return envelope?.specversion==='1.0'&&envelope.id===item.id&&envelope.type===wakeType
    ?workerWakeCloudEventsMediaType:defaultType;
}
