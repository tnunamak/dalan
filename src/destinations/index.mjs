import { createNoneDestination } from './none.mjs';
import { refusalText } from '../requester-advice.mjs';
import { t3Pairings } from '../../qualification/route-decision.mjs';

const t3ThreadIdPattern = /^[A-Za-z0-9._:%-]+$/;
export const maxT3ThreadIdLength = 1024;

// T3 uses UUIDs, `mcp:<uuid>`, and opaque delegated/provider IDs.  Keep this
// deliberately bounded while accepting the characters present in those forms.
export function validT3ThreadId(value) {
  return typeof value === 'string'
    && value.length >= 8
    && value.length <= maxT3ThreadIdLength
    && t3ThreadIdPattern.test(value);
}

const destinations=new Map();
const split=value=>{
  const colon=value.indexOf(':');
  return colon<0?[value,undefined]:[value.slice(0,colon),value.slice(colon+1)];
};

// Every route declares how far it is proven (v3 W2: keep compatibility routes visibly distinct from new qualifications)
// and what it can read back. Only a route with turn readback may prove a turn; every other route is notification only.
export const ROUTE_QUALIFICATIONS=Object.freeze(['qualified','compatibility']);
export const ROUTE_READBACKS=Object.freeze(['none','transport','turn']);

export function registerDestination(name,{parse,load,version='1',qualification,readback,...builtIn}={}) {
  if(typeof name!=='string'||!/^[a-z][a-z0-9-]*$/.test(name)||typeof parse!=='function'||typeof load!=='function'||typeof version!=='string'||!/^\S{1,64}$/.test(version))
    throw new TypeError('invalid destination registration');
  if(!ROUTE_QUALIFICATIONS.includes(qualification)||!ROUTE_READBACKS.includes(readback))
    throw new TypeError(`destination ${name} must declare qualification (${ROUTE_QUALIFICATIONS.join('|')}) and readback (${ROUTE_READBACKS.join('|')})`);
  if(destinations.has(name)) throw new Error(`destination already registered: ${name}`);
  destinations.set(name,{parse,load,version,qualification,readback,...builtIn});
}

const routeSummary={none:'inbox only: the result waits in your inbox, nothing is sent',
  transport:'notification only: shows the message was sent, never that a turn started',
  turn:'turn readback: shows the receiving turn started'};
// A destination that is a set of caller pairings lists them through `adapter.pairings` and reads qualified only when every pairing is
// proven on the serving release the caller names in `evidence` ({serving_release_id, db, records, workers}), listing only the owner's configured workers; otherwise it stays the visible
// compatibility route, with each pairing's state listed.
const qualificationRecord=(name,adapter,evidence)=>{
  // A route whose proof depends on live evidence (the W2 resume host receipt) declares it through
  // `readbackFor(evidence)`; without that evidence it keeps its static, lesser readback, so a legacy
  // compatibility route is never silently upgraded to turn proof (v3:455,486).
  let readback=adapter.readback;
  try { const live=adapter.readbackFor?.(evidence); if(ROUTE_READBACKS.includes(live)) readback=live; } catch { /* keep static readback */ }
  const result={name,form:adapter.form??`${name}:<address>`,qualification:adapter.qualification,
    readback,notification_only:readback!=='turn',summary:routeSummary[readback]};
  if(!adapter.pairings) return result;
  const pairings=adapter.pairings(evidence);
  return {...result,qualification:pairings.length>0&&pairings.every(pair=>pair.decision==='qualified')?'qualified':'compatibility',pairings};
};
export const routeQualification=(name,evidence)=>destinations.has(name)?qualificationRecord(name,destinations.get(name),evidence):null;
export const routeQualifications=evidence=>[...destinations].map(([name,adapter])=>qualificationRecord(name,adapter,evidence));

export const destinationVersion=name=>destinations.get(name)?.version;

registerDestination('none',{
  version:'1',form:'none', bare:true, qualification:'qualified', readback:'none',
  routeLabel:'inbox',
  routes:(value,address)=>address===undefined,
  parse:address=>address===undefined?{mode:'none',threadId:null}:null,
  load:createNoneDestination,
});
const legacyThreadDestination='t3';
// Translate the persisted legacy mute flag at the destination boundary.
export const assignmentDeliveryMuted=row=>Boolean(row?.[`${legacyThreadDestination}_muted`]);

registerDestination(legacyThreadDestination,{
  version:'1', qualification:'compatibility', readback:'transport',
  form:'t3:<thread-id>',
  // This destination can prove a bound host ACK for a legacy terminal result.
  // Its terminal notifications carry its own name as their kind, plus 'wait'.
  boundResultAck:true, terminalNotificationKinds:['wait'],
  // Persisted rows predate strict admission parsing and can carry an opaque short ID.
  routes:(value,address)=>typeof value==='string'?(address===undefined||/^.+$/.test(address)):validT3ThreadId(value?.threadId),
  parse:address=>validT3ThreadId(address)?{mode:'t3',threadId:address}:null,
  pairings:evidence=>t3Pairings(evidence?.records,evidence),
  // deps.w2Wake (src/w2-wake-service.mjs) gates every turn this route starts; without it the route starts none.
  load:deps=>deps.loadT3?deps.loadT3():import('./t3.mjs').then(({createT3Destination})=>createT3Destination(deps)),
});

// A session id is passed to a harness command line: never a flag, and a Claude Code id is always a UUID.
const claudeSessionId=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const validResumeSession=(harness,id)=>validT3ThreadId(id)&&id.length<=128&&!id.startsWith('-')&&(harness!=='claude'||claudeSessionId.test(id));

// The Store keeps a resume route whole in its delivery column ('resume:<harness>:<session>') and leaves thread_id empty
// (store deliveryColumns), so a stored row names its session only through delivery_mode. Returns '<harness>:<session>' or null.
export const resumeRouteOf=row=>{ const value=String(row?.delivery_mode??''); return value.startsWith('resume:')&&value.length>7?value.slice(7):null; };
export function parseResumeAddress(address) {
  if(typeof address!=='string'||address.length>1057) return null;
  const [harness,sessionId]=split(address);
  if(!/^[a-z][a-z0-9-]{0,31}$/.test(harness)||!validResumeSession(harness,sessionId)) return null;
  return {mode:'resume',address,harness,sessionId,threadId:address};
}

registerDestination('resume',{
  version:'1', qualification:'compatibility', readback:'transport',form:'resume:<harness>:<session-id>',
  // The legacy resume runner only proves the message was sent. The W2 host receipt (src/w2-host-receipt.mjs) verifies a signed
  // turn_started for the exact effect, so this route reads back a turn, not merely a notification (M-241), only when the
  // caller that owns the wake service supplies `evidence.resumeQualification`: the qualification() answer (a value, or a
  // function returning it) for the CURRENT paired (owner,harness) installation, including its hold/release and route
  // certificate state for the serving release. Receipt existence alone is not evidence: another owner/harness's receipt,
  // or this installation's old receipt after it is held or its certificate stops qualifying, must not upgrade readback.
  // Without that answer the route keeps its static 'transport' readback (fail closed, never silently upgraded).
  readbackFor:evidence=>{
    try {
      const answer=typeof evidence?.resumeQualification==='function'?evidence.resumeQualification():evidence?.resumeQualification;
      if(answer?.ok!==true) return 'transport';
      const certificate=answer.certificate??answer.installation??answer;
      const installationId=certificate?.installation_id??certificate?.installationId;
      const incarnation=certificate?.incarnation;
      if(typeof installationId!=='string'||!installationId||!Number.isSafeInteger(incarnation)) return 'transport';
      // The qualified installation itself (still active, same incarnation, not held) must hold the verified receipt.
      return evidence?.db?.prepare(`SELECT 1 AS one FROM w2_host_receipts r
        JOIN w2_installations i ON i.installation_id=r.installation_id AND i.incarnation=r.incarnation AND i.state='active'
        WHERE r.stage='turn_started' AND r.installation_id=? AND r.incarnation=?
          AND NOT EXISTS (SELECT 1 FROM w2_installation_holds h WHERE h.installation_id=i.installation_id)
        LIMIT 1`).get(installationId,incarnation)?'turn':'transport';
    } catch { return 'transport'; }
  },
  // Store routes use the bare mode for loading and retain the complete address as thread_id.
  routes:(value,address)=>value==='resume'||!!parseResumeAddress(typeof value==='string'?address:value?.address),
  parse:parseResumeAddress,
  load:deps=>import('./resume.mjs').then(({createResumeDestination})=>createResumeDestination(deps)),
});

// Report classification for a persisted route, without loading any adapter:
// a registered destination reports under its route label (its name unless it
// declares one); the non-destination read routes keep their own names.
export function destinationRouteKind(route,fallback) {
  const kind=typeof route==='string'?route.split(':',1)[0]:undefined;
  const adapter=destinations.get(kind);
  if(adapter) return adapter.routeLabel??kind;
  return ['mcp','a2a','cli'].includes(kind)?kind:fallback;
}

// Destinations whose legacy terminal results can carry a bound host ACK, with
// the notification kinds that count as that destination's terminal delivery.
export function boundAckDestinations() {
  return [...destinations].filter(([,adapter])=>adapter.boundResultAck)
    .map(([name,adapter])=>({name,terminalNotificationKinds:[name,...(adapter.terminalNotificationKinds??[])]}));
}

function parseAddress(mode,adapter,address) {
  if(!adapter.bare&&(typeof address!=='string'||!address)) return null;
  try {
    const parsed=adapter.parse(address);
    return parsed?.mode===mode?parsed:null;
  } catch { return null; } // Do not include opaque addresses in parser diagnostics.
}

export function parseDelivery(value) {
  if(typeof value==='string') {
    const [mode,address]=split(value), adapter=destinations.get(mode);
    const parsed=adapter&&parseAddress(mode,adapter,address);
    if(parsed) return parsed;
  }
  const forms=[...destinations].map(([name,adapter])=>adapter.form??`${name}:<address>`);
  const expected=`invalid delivery; expected ${forms.join(' or ')}`;
  // A mode no adapter registered is not a recipient the owner selected; it never reaches a sender.
  const mode=typeof value==='string'?split(value)[0]:value?.mode;
  throw new Error(destinations.has(mode)?expected:refusalText('recipient_not_registered',expected+'.'));
}

export const destinationName=delivery=>{
  if(delivery===undefined) return 'none';
  const [mode,address]=typeof delivery==='string'?split(delivery):[delivery?.mode,undefined];
  const adapter=destinations.get(mode);
  if(adapter&&(adapter.routes?adapter.routes(delivery,address):parseAddress(mode,adapter,typeof delivery==='string'?address:delivery?.address))) return mode;
  const error=new Error('invalid delivery mode');
  error.code='INVALID_DELIVERY_MODE';
  throw error;
};

// A destination is an adapter with this interface. Besides send and reconcile it has three methods for the parent it wakes:
//   capture(delivery)          -> string|null  what to record at submit about the parent. One opaque string: the Store keeps
//                                              it in assignments.parent_generation and never parses it.
//   readGeneration(row)        -> object|null  that string, read back by the destination that wrote it (null if none or bad).
//   canAdmitContinuation(row)  -> {ok,reason}  whether the parent may be woken now. Best effort: a read, and the send follows.
// validate(delivery) returns {environmentId,generation}, where generation is what capture would return from the same read.
export function createDestinations(deps) {
  const none=destinations.get('none').load(deps), loaded=new Map();
  return {none,for:async delivery=>{
    const name=destinationName(delivery);
    if(name==='none') return none;
    if(!loaded.has(name)) loaded.set(name,Promise.resolve().then(()=>destinations.get(name).load(deps)).catch(error=>{
      loaded.delete(name);
      throw error;
    }));
    return loaded.get(name);
  }};
}
