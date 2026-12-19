// This record is process-scoped. Restart invalidates positive evidence. No
// worker payload, declared catalog entry or bridge web request can issue it.
export const PUBLIC_TOOL_REQUIREMENTS=Object.freeze(['web_search','web_fetch']);
const names=new Set(PUBLIC_TOOL_REQUIREMENTS);
export const publicToolRequirements=required=>(required??[]).filter(name=>names.has(name));

// A stored required_capabilities row, read defensively. Well-formed rows are a
// JSON list of strings. Anything else is malformed: the public tools it still
// names (as entries, or in the raw text) are reported so callers can fail
// closed for those alone, while a malformed row naming no public tool never
// hides or refuses a job by itself. Malformed is shown/logged separately.
export function parseCapabilityRow(raw) {
  if(raw===null||raw===undefined||raw==='')return {required:[],malformed:false,publicTools:[]};
  let value=raw;
  if(typeof raw==='string'){try{value=JSON.parse(raw);}catch{value=undefined;}}
  if(Array.isArray(value)&&value.every(name=>typeof name==='string'))
    return {required:value,malformed:false,publicTools:publicToolRequirements(value)};
  const entries=Array.isArray(value)?value.filter(name=>typeof name==='string'):[];
  const text=typeof raw==='string'?raw:JSON.stringify(raw)??'';
  const publicTools=PUBLIC_TOOL_REQUIREMENTS.filter(name=>entries.includes(name)||text.includes(name));
  return {required:[...new Set([...entries,...publicTools])],malformed:true,publicTools};
}

export function createToolProof({now=Date.now, issuer=null, nonce, ttlMs=900_000}={}) {
  const records=new Map(), challenges=new Map();
  let sequence=0;
  const field=x=>typeof x==='string'&&x.length>0&&x.length<=160;
  const key=(route,capability)=>{
    if(!route||!names.has(capability)||![route.id,route.realm,route.adapterRevision,route.catalogRevision].every(field)||
      !Number.isSafeInteger(route.generation)||route.generation<=0)return null;
    return JSON.stringify([route.id,route.generation,route.realm,route.adapterRevision,route.catalogRevision,capability]);
  };
  const state=(route,capability,declared)=>{
    const k=key(route,capability);
    if(!k||!declared?.includes(capability))return {state:'undeclared'};
    const time=now(), r=records.get(k);
    if(!Number.isSafeInteger(time)||!r)return {state:'unverified'};
    if(time>=r.at&&time<r.cooldownUntil)return {state:'cooldown',until:r.cooldownUntil};
    if(time>=r.at&&time<r.until)return {state:'verified_until',until:r.until, sequence:r.sequence};
    return {state:'unverified'};
  };
  // The only future issuer seam. No production caller supplies one today.
  async function observe(route, capability, declared) {
    const k=key(route,capability), issuedAt=now();
    if(!k||!declared?.includes(capability)||typeof issuer!=='function'||typeof nonce!=='function'||
        !Number.isSafeInteger(issuedAt)||!Number.isSafeInteger(ttlMs)||ttlMs<=0)
      return {state:'unverified'};
    const challenge={identity:k,capability,nonce:nonce(),issuedAt,sequence:++sequence};
    challenges.set(k,challenge);
    try {
      const answer=await issuer(Object.freeze({...challenge}));
      const at=now();
      if(challenges.get(k)!==challenge||!Number.isSafeInteger(at)||at<issuedAt||at-issuedAt>=Math.min(ttlMs,60_000)||
        answer?.identity!==k||answer.nonce!==challenge.nonce||answer.markerVerified!==true||!field(answer.origin))
        return state(route,capability,declared);
      const old=records.get(k);
      if(old&&old.sequence>=challenge.sequence)return state(route,capability,declared);
      records.set(k,{at,until:at+ttlMs,sequence:challenge.sequence,origin:answer.origin});
      return state(route,capability,declared);
    } catch {return state(route,capability,declared);}
    finally {if(challenges.get(k)===challenge)challenges.delete(k);}
  }
  // Caller validates the live claim and passes its captured proof sequence.
  // A stale report cannot invalidate a newer successful observation.
  function invalidate(route,capability,sequence,delayMs) {
    const k=key(route,capability),r=records.get(k),at=now();
    if(!r||r.sequence!==sequence||r.cooldownUntil!==undefined||!Number.isSafeInteger(at)||at<r.at||
      !Number.isSafeInteger(delayMs)||delayMs<=0||delayMs>3_600_000)return false;
    records.set(k,{...r,at,until:at,cooldownUntil:at+delayMs});return true;
  }
  return Object.freeze({state,observe,invalidate});
}

export function matchesPublicTools(required, proof, route, declared) {
  return publicToolRequirements(required).every(name=>proof.state(route,name,declared).state==='verified_until');
}

const FIX='Keep the original job and deadline. Ask the bridge owner about verification for this pinned worker and tool; do not change the destination automatically.';
export function requiredToolRefusal(capabilities) {
  const code='required_tool_unavailable';
  const message='The pinned worker does not currently have verified '+capabilities.join(' and ')+'.';
  const reason={code,field:'required_capabilities',message,fix:FIX};
  return Object.assign(new Error(message),{code,required_tools:capabilities,fix:FIX,verdict:'reject',reasons:[reason]});
}

// Installed code supplies no issuer and no route resolver. An inert harness may
// inject both for local verification. Caller arguments are never proof inputs.
//
// The connection argument names whose proof counts, one contract everywhere:
// - undefined (submit, owner status, wake): the worker's CURRENT route only.
//   routeFor(worker, undefined) must return that current route or null, never
//   another generation's route, so a job whose only proof belongs to a stale
//   generation is refused at submit instead of queueing unclaimable, and the
//   owner status shows the same current-route verdict a claim would meet.
// - a generation key (list, claim, queued get, batch room): that exact
//   connection's route only; another generation's proof does not count.
// - null or false: no verified principal, so no route and no proof.
export function createNativeToolAdmission({proof=createToolProof(),routeFor=()=>null,declaredFor=()=>[]}={}) {
  const status=(worker,required,connection=undefined)=>{
    const tools=publicToolRequirements(required);
    if(!tools.length)return [];
    const route=connection===null||connection===false?null:routeFor(worker,connection);
    const declared=[...(declaredFor(worker)??[])];
    return tools.map(capability=>{
      const verdict=proof.state(route,capability,declared);
      const state=declared.includes(capability)&&!route?'unverified':verdict.state;
      return {capability,state,...(verdict.until===undefined?{}:{until_ms:verdict.until})};
    });
  };
  const assert=(worker,required,connection=undefined)=>{
    const absent=status(worker,required,connection).filter(x=>x.state!=='verified_until').map(x=>x.capability);
    if(absent.length)throw requiredToolRefusal(absent);
  };
  return Object.freeze({status,assert});
}
