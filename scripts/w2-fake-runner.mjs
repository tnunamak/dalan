// A stand-in for the isolated wake runner (src/w2-wake-runner.mjs) for bridge-side tests: it plays the runner's exact
// JSON-lines protocol in-process. `w` gives {installation:{installationId,incarnation,kid}, keys, clock}.
import {createPrivateKey,randomBytes,sign} from 'node:crypto';
import {authMessage,generateReceiptKeyPair} from '../src/w2-installation.mjs';

const canonical=v=>Array.isArray(v)?`[${v.map(canonical).join(',')}]`:v&&typeof v==='object'?
  `{${Object.keys(v).filter(k=>v[k]!==undefined).sort().map(k=>`${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`:JSON.stringify(v);
export const signed=(keys,kid,payload)=>{ const bytes=Buffer.from(canonical(payload));
  return {payload_b64:bytes.toString('base64url'),signature:sign(null,bytes,createPrivateKey(keys.privateKeyPem)).toString('base64url'),kid}; };

/** A stand-in for the installation runner: it plays the exact JSON-lines protocol of src/w2-wake-runner.mjs `start`/`query`. */
export function fakeRunner(w,{owner='delivered',before={},dieAt=null,receiptKeys=null,queryStage=null,pairUid=996}={}) {
  const calls={talks:0,ownerTurns:0,queries:0};
  const talk=async(command,args,handle)=>{
    calls.talks++;
    const a={}; for(let i=1;i<args.length;i+=2) a[args[i].slice(2)]=args[i+1];
    if(args[0]==='pair') {
      const keys=generateReceiptKeyPair();
      const reply=handle({op:'pair_request',receipt_public_key_pem:keys.publicKeyPem,os_uid:pairUid,harness:a.harness,isolation:a.isolation});
      if(reply?.op!=='paired') return {final:{op:'error',error:'pair_refused',reason:reply?.reason},code:3};
      w.keys=keys; w.installation={installationId:reply.installation_id,incarnation:reply.incarnation,kid:reply.kid};
      return {final:{op:'done',installation_id:reply.installation_id,incarnation:reply.incarnation,kid:reply.kid},code:0};
    }
    const {installation:inst,keys}=w;
    if(args[0]==='query') {
      calls.queries++;
      if(!queryStage) return {final:null,code:2};
      const accepted=w.fixtureAcceptance?.get(a['effect-key']);
      return {final:signed(keys,inst.kid,{v:1,query_id:a['query-id'],installation_id:inst.installationId,incarnation:inst.incarnation,kid:inst.kid,
        effect_key:a['effect-key'],generation:Number(a.generation),body_digest:a['body-digest'],stage:queryStage,session_id:a.session,acceptance_seq:accepted,
        ...(queryStage==='turn_started'?{execution:{kind:'host_run',run_id:'fixture-run'}}:{})}),code:0};
    }
    if(dieAt==='hello') return {final:null,code:null};
    const challenge=handle({op:'hello',installation_id:inst.installationId,incarnation:inst.incarnation,kid:inst.kid,effect_key:a['effect-key'],...before.hello});
    if(challenge?.op!=='challenge') return {final:{op:'done',stage:'refused',reason:challenge?.reason},code:3};
    const msg=authMessage({nonce:challenge.nonce,installationId:inst.installationId,incarnation:inst.incarnation,kid:inst.kid});
    const cred=handle({op:'auth',signature:sign(null,msg,createPrivateKey(keys.privateKeyPem)).toString('base64url')});
    if(cred?.op!=='credential') return {final:{op:'done',stage:'refused',reason:cred?.reason},code:3};
    before.accept?.();
    const accept=handle({op:'accept',credential:cred.credential,effect_key:a['effect-key'],generation:Number(a.generation),body_digest:a['body-digest'],
      session_id:a.session,stop_generation:a['stop-generation']});
    if(accept.ok) (w.fixtureAcceptance??=new Map()).set(a['effect-key'],accept.acceptance_seq);
    if(dieAt==='after-accept') return {final:null,code:null};
    const receipt=stage=>{
      before.receipt?.();
      const r=handle({op:'receipt',...signed(receiptKeys??keys,inst.kid,{v:1,installation_id:inst.installationId,incarnation:inst.incarnation,kid:inst.kid,
        effect_key:a['effect-key'],generation:Number(a.generation),body_digest:a['body-digest'],stage,session_id:a.session,observed_at_ms:w.clock.now+(w.wallOffset??0),
        receipt_id:randomBytes(16).toString('base64url'),acceptance_seq:accept.acceptance_seq,
        ...(stage==='turn_started'?{execution:{kind:'host_run',run_id:'fixture-run'}}:{})})});
      return {final:{op:'done',stage,receipt_result:r},code:stage==='turn_started'?0:2};
    };
    if(!accept.ok) return receipt('preaccept_rejected');
    calls.ownerTurns++;
    return receipt(owner==='delivered'?'turn_started':'uncertain');
  };
  return {talk,calls};
}


export const fakeSupervisorEdition='fixture-supervisor-edition';
export const fakeSupervisorProof=(sessionFingerprint,states={})=>async({sessionId,installation,stopGeneration,route,requestNonce})=>({
  ...installation,sessionId,stopGeneration,route,requestNonce,release:sessionFingerprint(installation,fakeSupervisorEdition).release,
  state:'stopped',durable:true,...states,
});
