// Usage: node scripts/continuing-requester-reconnect-driver.mjs PLAN.json [--execute]
// Each invocation owns a fresh stdio process. Without --execute, nothing is spawned.
import {spawn,spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {realpathSync,statSync,readFileSync} from 'node:fs';
import path from 'node:path';
import {createInterface} from 'node:readline';

const check=(ok,message)=>{if(!ok)throw new Error(message);};
const request=/^\w[-\w]{7,127}$/,handle=/^sg_[A-Za-z0-9_-]{22,80}$/;
const canonical=(p,kind)=>{
  check(typeof p==='string'&&path.isAbsolute(p)&&realpathSync(p)===p,'expected explicit canonical path');
  check(kind==='dir'?statSync(p).isDirectory():statSync(p).isFile(),'unexpected path type');
  return p;
};
const digest=b=>createHash('sha256').update(b).digest('hex');
async function main(){
  const [planFile,execute,...extra]=process.argv.slice(2);
  check(planFile&&!extra.length&&[undefined,'--execute'].includes(execute),'usage: driver PLAN.json [--execute]');
  const p=JSON.parse(readFileSync(planFile,'utf8')), {mode,request_id,subagent_id,version}=p;
  const binary=canonical(p.binary,'file'),root=canonical(p.context_root,'dir');
  check(/^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][A-Za-z0-9.-]+)?$/.test(version),'explicit expected version missing');
  check(typeof request_id==='string'&&typeof subagent_id==='string'&&request.test(request_id)&&handle.test(subagent_id),'invalid request ID or handle');
  const modes={offer:'dalan_work_offer',recover:'dalan_work_recover',follow:'dalan_work_follow'};
  check(Object.hasOwn(modes,mode),'expected offer, recover or follow');
  let args={request_id,subagent_id};
  const selected=()=>{
    check(typeof p.selection==='string'&&!path.isAbsolute(p.selection)&&/\.(txt|md|markdown)$/i.test(p.selection),'select one relative text file');
    const file=canonical(path.resolve(root,p.selection),'file'),rel=path.relative(root,file);
    check(rel===p.selection&&!rel.startsWith('..'+path.sep)&&rel!=='..','selection must stay inside context root');
    check(statSync(file).size<=4096,'selected file is too large');
    return digest(readFileSync(file));
  };
  if(mode!=='recover'){
    const {assignment}=p;
    check(assignment?.request_id===request_id&&assignment.schema_version===1&&assignment.execution_scope==='read-only'&&Array.isArray(assignment.inputs)&&assignment.inputs.length===0,'expected scoped read-only assignment with no additional inputs');
    check(Object.keys(assignment).sort().join()===
      'brief,execution_scope,expected_output,inputs,request_id,schema_version'&&
      typeof assignment.brief==='string'&&assignment.brief.trim()&&typeof assignment.expected_output==='string'&&assignment.expected_output.trim(),'provide bounded work and expected output');
    args={subagent_id,assignment,local_context_file:p.selection,require_local_context:true};
    if(mode==='follow'){
      check(typeof p.prior_request_id==='string'&&request.test(p.prior_request_id)&&request_id!==p.prior_request_id,'follow-up needs distinct predecessor ID');
      args.prior_request_id=p.prior_request_id;
    }
    check(/^[a-f0-9]{64}$/.test(p.selection_sha256)&&selected()===p.selection_sha256,'selection digest mismatch: do not retry changed bytes');
  }
  if(!execute){console.log(JSON.stringify({dry_run:true,mode,version,request_id,subagent_id}));return;}
  const env={...process.env,DALAN_REQUESTER_CONTEXT_ROOT:root};
  const observed=spawnSync(binary,['--version'],{env,encoding:'utf8',timeout:5000});
  check(observed.status===0&&observed.stdout.trim()===version,'version probe did not match');
  const child=spawn(binary,['mcp'],{env,stdio:['pipe','pipe','ignore']});
  try{
    const reply=await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(new Error('reply unconfirmed; recover exact IDs before retry')),15_000);
      const fail=e=>{clearTimeout(timer);reject(e);};
      child.once('error',fail);child.once('exit',()=>fail(new Error('stdio exited before receipt; recover exact IDs')));
      child.stdin.once('error',fail);
      const lines=createInterface({input:child.stdout,crlfDelay:Infinity});
      const send=f=>child.stdin.write(JSON.stringify({jsonrpc:'2.0',...f})+'\n');
      lines.on('line',line=>{
        try{
          const resp=JSON.parse(line);
          if(resp.id===1){
            check(resp.jsonrpc==='2.0'&&!resp.error&&resp.result?.protocolVersion==='2025-11-25','initialize failed');
            send({method:'notifications/initialized'});
            send({id:2,method:'tools/call',params:{name:modes[mode],arguments:args}});
          }
          if(resp.id!==2)return;
          const v=resp.result?.structuredContent;
          check(resp.jsonrpc==='2.0'&&!resp.error&&!resp.result?.isError&&v?.request_id===request_id&&v?.subagent_id===subagent_id,'unconfirmed receipt or identity mismatch');
          if(mode==='recover'&&p.require_open)check(['queued','claimed'].includes(v.status),'original is not confirmed open');
          if(mode!=='recover')check(selected()===p.selection_sha256,'selection changed during write; recover, do not resend');
          clearTimeout(timer);resolve(v);
        }catch(e){fail(e);}
      });
      send({id:1,method:'initialize',params:{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'continuing-reconnect-driver',version:'1'}}});
    });
    console.log(JSON.stringify(reply,{space:0}));
  }finally{child.stdin.end();child.kill();}
}
main().catch(e=>{console.error(e.message);process.exitCode=1;});
