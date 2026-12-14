// Read-only recovery of one original request. No cursor, installation claim, notification or legacy fallback.
const jobPath='/owner/v1/job';
const projection='w2-inbox';
const kind='w2-owner-inbox';
const exact=(row,fields)=>row&&typeof row==='object'&&!Array.isArray(row)&&
  Object.keys(row).length===fields.length&&fields.every(key=>Object.hasOwn(row,key));
const positive=n=>Number.isSafeInteger(n)&&n>0;
const shortId=s=>typeof s==='string'&&/^[-\w]{1,160}$/.test(s);
const iso=s=>typeof s==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(s);

function validHorizon(h) {
  return exact(h,['kind','seconds','minimum_seconds'])&&h.kind==='owner-report'&&
    positive(h.seconds)&&positive(h.minimum_seconds)&&h.minimum_seconds>=h.seconds;
}
function validArtifact(a) {
  if(a?.state!=='ready')return exact(a,['state'])&&['unavailable','expired','not_applicable'].includes(a.state);
  return exact(a,['state','kind','artifact_id','size','sha256','expires_at'])&&a.kind==='owner-report'&&
    shortId(a.artifact_id)&&positive(a.size)&&typeof a.sha256==='string'&&/^[a-f0-9]{64}$/.test(a.sha256)&&iso(a.expires_at);
}
function validRecovery(w) {
  if(w?.state==='not_requested')return exact(w,['state']);
  if(!validHorizon(w?.horizon))return false;
  if(w.state==='pending')return exact(w,['state','horizon']);
  if(w.state==='gap')return exact(w,['state','reason','horizon'])&&w.reason==='terminal_journal_missing';
  return w.state==='terminal'&&exact(w,['state','horizon','event_sequence','outcome','receipt_id','occurred_at','artifact'])&&
    w.event_sequence===1&&shortId(w.outcome)&&(w.receipt_id===null||shortId(w.receipt_id))&&
    iso(w.occurred_at)&&validArtifact(w.artifact);
}

/** Production owner HTTP branch, before any general-job read/index/consume or artifact response. */
export function serveW2InboxProjection({store,requestId,operation,parameters,owner,res,json}) {
  if(!parameters.has('projection'))return false;
  if(operation?.path!==jobPath||parameters.get('projection')!==projection||
    parameters.getAll('projection').length!==1||parameters.getAll('id').length!==1||
    parameters.get('id')!==requestId||[...parameters.keys()].some(key=>key!=='id'&&key!=='projection'))
    throw new Error('invalid owner inbox projection');
  const recovery=store.readW2Inbox(requestId,owner)??{state:'not_requested'};
  if(!validRecovery(recovery))throw new Error('owner inbox data is unavailable');
  res.setHeader('Cache-Control','no-store');
  json(res,200,{kind,request_id:requestId,w2_return:recovery});
  return true;
}

/** CLI uses the saved original owner receipt already resolved by the caller, never an operator key. */
export async function readW2InboxViaOwner(request,requestId,owner) {
  if(typeof owner!=='string'||!owner)throw new Error('W2 inbox requires the original owner receipt');
  const route=jobPath+'?id='+encodeURIComponent(requestId)+'&projection='+projection;
  const row=await request(route,'GET',null,{'x-owner-capability':owner});
  if(!exact(row,['kind','request_id','w2_return'])||row.kind!==kind||row.request_id!==requestId||!validRecovery(row.w2_return))
    throw new Error('The bridge did not return an exact W2 inbox response; no full job was fetched instead.');
  return row;
}

export function formatW2Inbox({w2_return:row}) {
  if(row.state==='not_requested')return 'W2 inbox: this request has no durable return promise.';
  if(row.state==='pending')return 'W2 inbox: no terminal result has been recorded yet.';
  if(row.state==='gap')return 'W2 inbox: the original request ended, but its durable return receipt is missing.';
  const a=row.artifact;
  const details={
    ready:()=>`verified report bytes available until ${a.expires_at}`,
    expired:()=>'the promised report lifetime ended',
    unavailable:()=>'the report bytes could not be verified',
    not_applicable:()=>'no report artifact was promised for this outcome',
  };
  return `W2 inbox: ${row.outcome}; ${details[a.state]()}.`;
}
