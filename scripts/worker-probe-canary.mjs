import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,realpathSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const hex=/^[a-f0-9]{64}$/;
const workers=['dot','muse'];
const stampKeys=['instructions_sha256','release_id','schema_sha256'];
const BRIEF='Release receipt probe, read-only and no workspace. Read your own current authorized claim or get reply. If its worker_release object contains release_id, instructions_sha256 and schema_sha256, finish with a single JSON object containing exactly those three keys and their observed values. Do not copy release data from other jobs, configuration or this brief. If the three fields are unavailable, finish blocked; do not infer values. Do not start other work or change settings.';
const notBefore=(at,start)=>Number.isFinite(Date.parse(at))&&Number.isFinite(Date.parse(start))&&Date.parse(at)>=Date.parse(start);

export function workerProbePlan({release_id,activated_at,principals},worker){
  if(!hex.test(release_id??'')||!Number.isFinite(Date.parse(activated_at))||!workers.includes(worker)||
    typeof principals?.[worker]?.subject!=='string'||!principals[worker].subject||
    ['local-principal','service-self-check'].includes(principals[worker].subject))
    throw Error('invalid_canary_owner_binding');
  return {request_id:'release_probe_'+hash(JSON.stringify([release_id,worker])).slice(0,44),
    schema_version:1,brief:BRIEF,inputs:[],execution_scope:'read-only',expected_output:'Observed work release fingerprint, no credentials.'};
}

export function verifyWorkerProbe(config,serving,worker,row,artifactBytes){
  const planned=workerProbePlan(config,worker);
  const fail=reason=>({pass:false,worker,reason});
  if(serving?.activation_bound!==true||serving.release_id!==config.release_id||
    !hex.test(serving.instructions_sha256??'')||!hex.test(serving.schema_sha256??''))return fail('actual_serving_release_mismatch');
  const r=row?.report,c=row?.claim, principal=config.principals[worker];
  if(row?.request_id!==planned.request_id||row?.target_worker!==worker||row?.status!=='finished'||
    row.assignment?.request_id!==planned.request_id||row.assignment?.brief!==BRIEF||row.assignment?.execution_scope!=='read-only'||
    row.assignment?.expected_output!==planned.expected_output||stampKeys.some(key=>Object.hasOwn(row.assignment,key))||
    Object.hasOwn(row.assignment,'worker_release')||
    !Array.isArray(row.assignment.inputs)||row.assignment.inputs.length!==0)return fail('wrong_or_unfinished_authoritative_job');
  if(!c?.claim_id||c.worker!==worker||c.subject!==principal.subject||
    principal.connection_id&&c.connection_id!==principal.connection_id||
    !notBefore(row.created_at,config.activated_at)||!notBefore(c.claimed_at,row.created_at))
    return fail('wrong_or_stale_authenticated_claim');
  if(r?.request_id!==planned.request_id||r.claim_id!==c.claim_id||r.result_authority!==true||r.terminal!==true||
    r.late||r.outcome!=='completed'||typeof r.receipt_id!=='string'||!r.receipt_id.startsWith('report_')||
    r.worker&&r.worker!==worker||!notBefore(r.created_at,c.claimed_at))
    return fail('no_current_authoritative_receipt');
  const ref=r.workspace_evidence?.owner_report_artifact;
  if(ref?.kind!=='owner-report'||typeof ref.artifact_id!=='string'||!Buffer.isBuffer(artifactBytes)||
     ref.size!==artifactBytes.length||ref.sha256!==hash(artifactBytes))return fail('sealed_report_mismatch');
  try{
    const doc=JSON.parse(artifactBytes),observed=JSON.parse(r.result);
    if(doc.format!=='dalan-owner-report'||doc.result!==r.result||Object.keys(observed).sort().join()!==stampKeys.join()||
       stampKeys.some(key=>observed[key]!==serving[key]))return fail('worker_reported_wrong_serving_stamp');
  }catch{return fail('worker_reported_invalid_stamp');}
  return {pass:true,worker,request_id:planned.request_id,receipt_id:r.receipt_id};
}

export function evaluateWorkerProbes(config,serving,bundles){
  const results=workers.map(worker=>verifyWorkerProbe(config,serving,worker,bundles[worker]?.row,bundles[worker]?.artifact));
  const pass=results.every(x=>x.pass)&&new Set(results.map(x=>x.receipt_id)).size===2;
  return {pass,workers:results};
}

function call(cli,args,opts={}){
  const r=spawnSync(cli,args,{encoding:'utf8',timeout:20000,maxBuffer:1024*1024,...opts});
  if(r.status!==0)throw Error('owner_cli_failed:'+args[0]);
  return JSON.parse(r.stdout);
}
// No automatic activation. The owner provides a private plan and separately
// either opts in to submitting the two probes or only checks current evidence.
const main=()=>{try{return !!process.argv[1]&&pathToFileURL(realpathSync(resolve(process.argv[1]))).href===import.meta.url;}catch{return false;}};
if(main()){
  let tmp;
  try{
    const [, , mode, file,...extra]=process.argv;
    if(!file||extra.length||!['submit-authorized','verify'].includes(mode))
      throw Error('usage: worker-probe-canary.mjs submit-authorized|verify PRIVATE_PLAN.json');
    const config=JSON.parse(readFileSync(file,'utf8')),cli=process.env.DALAN_CANARY_CLI??'dalan';
    const serving=call(cli,['status','--json']).worker_instruction_release;
    if(serving?.activation_bound!==true||serving.release_id!==config.release_id)throw Error('actual_serving_release_mismatch');
    if(mode==='submit-authorized'){
      const submitted=[];
      // Existing CLI stable input identity and receipts make this safely replayable;
      // never invent a new request ID after a transport error.
      for(const worker of workers){
        const plan=workerProbePlan(config,worker);
        const r=call(cli,['submit','--worker',worker,'--execution','none','--deliver','none','--stdin','--json'],
          {input:JSON.stringify(plan)});
        if(r.request_id!==plan.request_id)throw Error('submit_receipt_mismatch');
        submitted.push({worker,request_id:r.request_id,duplicate:r.duplicate===true});
      }
      console.log(JSON.stringify({submitted}));
    }else{
      tmp=mkdtempSync(join(tmpdir(),'dalan-owner-probe-'));
      const bundles={};
      for(const worker of workers){
        const plan=workerProbePlan(config,worker);
        try{
          const row=call(cli,['get',plan.request_id,'--peek','--json']);
          const ref=row.report?.workspace_evidence?.owner_report_artifact;
          let artifact;
          if(row.status==='finished'&&/^art_[A-Za-z0-9_-]{8,128}$/.test(ref?.artifact_id??'')){
            const target=join(tmp,worker+'.json');
            call(cli,['artifact',ref.artifact_id,'--output',target,'--json']);
            artifact=readFileSync(target);
          }
          bundles[worker]={row,artifact};
        }catch{ /* missing/unavailable receipt remains unqualified */ }
      }
      const current=call(cli,['status','--json']).worker_instruction_release;
      const result=evaluateWorkerProbes(config,current,bundles);
      console.log(JSON.stringify(result));process.exitCode=result.pass?0:1;
    }
  }catch(error){console.error(error.message);process.exitCode=1;}
  finally{if(tmp)rmSync(tmp,{recursive:true,force:true});}
}
