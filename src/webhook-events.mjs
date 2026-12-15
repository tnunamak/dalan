import { refusalText } from './requester-advice.mjs';

// A worker's wake subscription carries a notice that work exists, never the work's content.
// The closed set below is every body the bridge puts on one today: the verification challenge
// and the assignment.available wake, which may count the worker's free lanes. Anything else is refused before it reaches sendWebhook.
const idPattern=/^[-\w]{8,128}$/;
const TITLE_MAX=256;
const only=(object,keys)=>object&&typeof object==='object'&&!Array.isArray(object)&&Object.keys(object).every(key=>keys.includes(key));

function allowedBody(body) {
  if(only(body,['type','challenge'])&&body.type==='verification')
    return typeof body.challenge==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(body.challenge);
  if(!only(body,['eventId','name','timestamp','data','cursor'])||body.name!=='assignment.available') return false;
  if(typeof body.eventId!=='string'||!/^evt_[-\w]{8,128}$/.test(body.eventId)||typeof body.timestamp!=='string'||body.cursor!==null) return false;
  const data=body.data;
  if(!only(data,['request_id','message_id','title','free_lanes'])) return false;
  if(data.free_lanes!==undefined&&!(Number.isSafeInteger(data.free_lanes)&&data.free_lanes>=0&&data.free_lanes<=1000)) return false;
  const ids=['request_id','message_id'].filter(key=>data[key]!==undefined);
  return ids.length===1&&typeof data[ids[0]]==='string'&&idPattern.test(data[ids[0]])
    &&(data.title===undefined||typeof data.title==='string'&&data.title.length<=TITLE_MAX);
}

/** Returns a typed refusal for a body a worker subscription may not carry, or null when it is a worker wake notice. */
export function workerWakeBodyRefusal(raw) {
  let body;
  try { body=JSON.parse(raw); } catch { body=null; }
  return allowedBody(body)?null
    :refusalText('recipient_not_registered','A worker subscription carries only wake notices, never a result, report, artifact or credential.');
}
