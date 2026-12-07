import {realpathSync,readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';

export function verifyCanary(status,expectedRelease){
  const evidence=status?.worker_instruction_release;
  if(!/^[a-f0-9]{64}$/.test(expectedRelease??'')||evidence?.release_id!==expectedRelease||evidence.activation_bound!==true)
    return {pass:false,reason:'serving_release_unbound_or_mismatch'};
  const needed=['dot','muse'],rows=evidence.workers??[];
  const missing=needed.filter(worker=>{
    const all=rows.filter(row=>row.worker===worker);
    if(all.length!==1||all[0].identity_binding!=='current')return true;
    const sent=Date.parse(all[0].sent_at),ack=Date.parse(all[0].acknowledged_at);
    return !Number.isFinite(sent)||!Number.isFinite(ack)||ack<sent;
  });
  return missing.length?{pass:false,reason:'genuine_worker_acknowledgement_missing',workers:missing}:
    {pass:true,release_id:expectedRelease,workers:needed};
}
const main=()=>{try{return !!process.argv[1]&&pathToFileURL(realpathSync(resolve(process.argv[1]))).href===import.meta.url;}catch{return false;}};
if(main()){
  try{
    const [, , release, filename]=process.argv;
    if(!filename||process.argv.length!==4)throw Error('usage: verify-worker-instruction-canary.mjs RELEASE_ID OWNER_STATUS.json');
    const result=verifyCanary(JSON.parse(readFileSync(filename,'utf8')),release);
    console.log(JSON.stringify(result));process.exitCode=result.pass?0:1;
  }catch(error){console.error(error.message);process.exitCode=1;}
}
