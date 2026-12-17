import { writeProblem } from './http-problems.mjs';
import {randomUUID} from 'node:crypto';
import {ownerWakeEnvelope} from './owner-wake-envelope.mjs';

export const ownerCloudEventsMediaType='application/cloudevents-batch+json';
const key='owner-cloudevents-source-v1';

function source(db) {
  let value=db.prepare('SELECT value FROM bridge_state WHERE key=?').get(key)?.value;
  if(!value){
    db.prepare('INSERT OR IGNORE INTO bridge_state(key,value) VALUES(?,?)').run(key,randomUUID());
    value=db.prepare('SELECT value FROM bridge_state WHERE key=?').get(key).value;
  }
  return value;
}

export function writeOwnerCloudEventsPage({store,res,requestId,owner,options}) {
  res.setHeader('Cache-Control','no-store');
  res.setHeader('Vary','Accept');
  if(typeof store.continuingEvents!=='function'){
    // The E owner feed is an integration prerequisite, not another exposure.
    writeProblem(res,503,{error:'owner event feed unavailable'});
    return;
  }
  const kind=options.kind;
  // continuingPage filters on the projected kind (raw accepted -> result_accepted), so pass kind through unchanged.
  const page=store.continuingEvents(requestId,owner,options);
  const getKind=store.db.prepare('SELECT kind FROM continuing_events WHERE request_id=? AND seq=?');
  const envelopes=page.events.flatMap(event=>{
    // E's compatibility projection maps both claimed and accepted to accepted.
    // Read only the source kind of an already-authorized event on this page.
    const rawKind=event.kind==='accepted'?getKind.get(requestId,event.seq)?.kind:null;
    if(event.kind==='accepted'&&rawKind!=='accepted'&&rawKind!=='claimed')throw Error('owner_feed_source_kind_unavailable');
    const projected=rawKind==='accepted'?'result_accepted':event.kind;
    if(kind&&kind!==projected)return [];
    return [ownerWakeEnvelope({bridge_scope:source(store.db),event:{...event,kind:projected}})];
  });
  const body=JSON.stringify(envelopes);
  res.writeHead(200,{'content-type':ownerCloudEventsMediaType,'content-length':Buffer.byteLength(body),
    'dalan-next-cursor':String(page.next_cursor),'dalan-has-more':String(page.has_more)}).end(body);
}
