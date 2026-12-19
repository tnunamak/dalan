import { writeProblem } from './http-problems.mjs';
import {randomUUID} from 'node:crypto';
import {hasOwnerCloudEventType,ownerWakeEnvelope} from './owner-wake-envelope.mjs';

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
  // Store authentication, verification gate and cursor apply to every scanned row, not just
  // the subset this negotiated format can express. Keep its cursor even on an empty batch.
  const page=store.continuingEvents(requestId,owner,options);
  const envelopes=page.events.filter(event=>hasOwnerCloudEventType(event.kind))
    .map(event=>ownerWakeEnvelope({bridge_scope:source(store.db),event}));
  const body=JSON.stringify(envelopes);
  res.writeHead(200,{'content-type':ownerCloudEventsMediaType,'content-length':Buffer.byteLength(body),
    'dalan-next-cursor':String(page.next_cursor),'dalan-has-more':String(page.has_more),
    ...(page.held?.reason==='verification_pending'?{'dalan-catch-up-held':'verification_pending'}:{})}).end(body);
}
