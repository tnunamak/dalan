// Positive, scoped evidence is required. Installer records, TCP, callback challenges,
// ordinary wake timestamps and self-checks are deliberately not readiness receipts.
const ARTIFACT=/^sha512-[A-Za-z0-9+/]{86}==$/;
const FRESH_MS=30*60_000, HANDSHAKE_MS=5*60_000, MAX_CALLERS=128;
const WHOLE=n=>Number.isSafeInteger(n)&&n>=0;
const valid=value=>typeof value==='string'&&value.length>0&&value.length<=256;
const inTime=(now,at,max=FRESH_MS)=>WHOLE(now)&&WHOLE(at)&&at<=now&&now-at<=max;
const fields=['home','issuer','release','schema','adapter','catalog'];
const matches=(a,b,keys)=>!!a&&!!b&&keys.every(k=>a[k]!==undefined&&a[k]!==null&&a[k]===b[k]);
const tupleOk=scope=>fields.every(k=>k==='schema'?WHOLE(scope?.[k]):valid(scope?.[k]));

export function evaluateInstallReadiness({now,scope,pinnedArtifact,artifact,worker,requester,rolePins,origin,wake,restore,independentReceipt}={}) {
  const verifiedArtifact=tupleOk(scope)&&typeof pinnedArtifact==='string'&&ARTIFACT.test(pinnedArtifact)&&artifact?.integrity===pinnedArtifact&&artifact.independentlyVerified===true
    &&matches(artifact,scope,fields)&&inTime(now,artifact.at);
  const verifyRole=(row,role)=>tupleOk(scope)&&row?.role===role&&row.authenticated===true&&row.confirmedMcp===true
    &&matches(row,scope,fields)&&valid(rolePins?.[role])&&row.authority===rolePins[role]&&inTime(now,row.at);
  const workerVerified=verifyRole(worker,'worker'), requesterVerified=verifyRole(requester,'requester')
    &&rolePins?.worker!==rolePins?.requester;
  const originVerified=origin?.verified===true&&matches(origin,scope,fields)&&inTime(now,origin.at);
  const observedWake=observeWakeChain({now,scope,authority:rolePins?.worker,stages:wake?.stages,mode:wake?.mode});
  const wakeVerified=observedWake.qualified;
  // Restore and an independent receipt are separate authoritative observations:
  // diagnostics that cannot supply them must label readiness unqualified, never infer them.
  const extraVerified=row=>tupleOk(scope)&&row?.verified===true&&row.independentlyVerified===true&&matches(row,scope,fields)&&inTime(now,row.at);
  const restoreVerified=extraVerified(restore), receiptVerified=extraVerified(independentReceipt);
  return {
    managed_readiness:verifiedArtifact&&workerVerified&&requesterVerified&&originVerified&&wakeVerified&&restoreVerified&&receiptVerified?'verified':'unqualified',
    artifact:verifiedArtifact?'verified':valid(pinnedArtifact)?'pin_recorded_not_verified':'pin_not_observed',
    worker_mcp:workerVerified?'confirmed':worker?.serverObserved===true?'server_observed':'not_observed',
    requester_mcp:requesterVerified?'confirmed':'not_observed',
    origin:originVerified?'verified':'not_verified',
    wake:wakeVerified?(observedWake.unattended?'qualified_push':'qualified_pull_only'):'not_qualified',
    restore_witness:restoreVerified?'verified':'not_verified',
    independent_receipt:receiptVerified?'verified':'not_verified',
  };
}

export function observeWakeChain({now,scope,authority,stages,mode='push'}={}) {
  const no={qualified:false,unattended:false};
  if(!['push','pull_only'].includes(mode))return no;
  const sequence=mode==='push'?['event_accepted','authorized_host_run','authenticated_pull','grant','substantive_start']
    :['authenticated_pull','grant','substantive_start'];
  if(!tupleOk(scope)||!valid(authority)||!Array.isArray(stages)||stages.length!==sequence.length||
      !stages.every((item,i)=>item?.stage===sequence[i]&&item.independentlyVerified===true&&item.authority===authority
        &&inTime(now,item.at)&&matches(item,scope,fields)&&valid(item.run)&&valid(item.job)&&matches(item,stages[0],['run','job'])
        &&(mode==='pull_only'||(valid(item.event)&&item.event===stages[0].event))
        &&(i===0||item.at>=stages[i-1].at)))return no;
  const [pull,grant,start]=stages.slice(-3);
  if(mode==='pull_only'&&(!valid(pull.reservedSlot)||grant.reservedSlot!==pull.reservedSlot))return no;
  if(!valid(grant.job)||!valid(grant.claim)||!WHOLE(grant.epoch)||grant.epoch<1||!matches(grant,start,['job','claim','epoch']))return no;
  return {qualified:true,unattended:mode==='push'};
}

// In-process and bounded. No credentials, caller IDs, paths, payloads, or job content are
// returned. Discard old authority observations at readback; never promote to client confirmation.
export function createWorkerMcpObservations({clock=()=>Math.floor(performance.now())}={}) {
  const rows=new Map();
  return {
    record({principal,method,tool,reply,httpFinished,session=null}) {
      if(httpFinished!==true||principal?.builtin!==true||principal.local===true||!principal.scopes?.has('dalan.work')
          ||!principal.scopes?.has('dalan.read')||!valid(principal.connection_id)||!valid(principal.client_id)
          ||!valid(principal.worker)||reply?.error||!reply?.result||reply.result.isError===true)return;
      let row=rows.get(principal.connection_id);
      const now=clock();
      if(!WHOLE(now))return;
      if(!row||row.worker!==principal.worker||row.client!==principal.client_id)
        row={worker:principal.worker,client:principal.client_id,minutes:[],hello:-1};
      if(method==='initialize'||method==='server/discover') {if(row.session!==session)delete row.list;row.hello=now;row.session=session;}
      if(method==='tools/list'&&Array.isArray(reply.result.tools)&&row.session===session&&inTime(now,row.hello,HANDSHAKE_MS))row.list=now;
      if(method==='tools/call'&&tool==='list_pending') {
        const minute=Math.floor(now/60000);
        if(row.minutes.at(-1)!==minute)row.minutes=[...row.minutes.slice(-2),minute];
      }
      rows.delete(principal.connection_id); rows.set(principal.connection_id,row);
      if(rows.size>MAX_CALLERS)rows.delete(rows.keys().next().value);
    },
    read({live=()=>false}={}) {
      const now=clock(), workers=[];
      for(const [id,row] of rows) {
        if(live(id,row.worker)!==true)continue;
        const min=Math.floor(now/60000),m=row.minutes;
        const poll=m.length===3&&m[0]<m[1]&&m[1]<m[2]&&m[1]-m[0]<=10&&m[2]-m[1]<=10&&m[2]<=min&&min-m[2]<=30;
        if(poll||inTime(now,row.list))workers.push({worker:row.worker,mcp:inTime(now,row.list)?'server_observed':'not_observed',
          authenticated_pull:poll?'spaced_pulls_observed':'not_observed',timer:'not_observed',unattended:false});
      }
      return workers.sort((a,b)=>a.worker.localeCompare(b.worker)).slice(0,16);
    },
  };
}
