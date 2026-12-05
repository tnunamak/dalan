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
const validQuestionID=id=>/^(?!-)[A-Za-z0-9_.:-]{1,128}$/.test(id);
const workerName=/^[a-z][a-z0-9_-]{0,31}$/;
const digest=b=>createHash('sha256').update(b).digest('hex');
async function main(){
  const [planFile,execute,...extra]=process.argv.slice(2);
  check(planFile&&!extra.length&&[undefined,'--execute'].includes(execute),'usage: driver PLAN.json [--execute]');
  const p=JSON.parse(readFileSync(planFile,'utf8')), {mode,request_id,subagent_id,version,worker}=p;
  const binary=canonical(p.binary,'file'),root=canonical(p.context_root,'dir');
  const home=canonical(p.dalan_home,'dir');
  check(typeof worker==='string'&&workerName.test(worker)&&!['pool','unknown'].includes(worker),'explicit worker profile required');
  check(/^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][A-Za-z0-9.-]+)?$/.test(version),'explicit expected version missing');
  check(typeof request_id==='string'&&typeof subagent_id==='string'&&request.test(request_id)&&handle.test(subagent_id),'invalid request ID or handle');
  const modes={offer:'dalan_work_offer',recover:'dalan_work_recover',follow:'dalan_work_follow',questions:'dalan_work_questions',answer:'dalan_work_answer'};
  check(Object.hasOwn(modes,mode),'expected offer, recover or follow');
  const hasSelection=mode==='offer'||mode==='follow';
  let args={request_id,subagent_id};
  const selected=()=>{
    check(typeof p.selection==='string'&&!path.isAbsolute(p.selection)&&/\.(txt|md|markdown)$/i.test(p.selection),'select one relative text file');
    const file=canonical(path.resolve(root,p.selection),'file'),rel=path.relative(root,file);
    check(rel===p.selection&&!rel.startsWith('..'+path.sep)&&rel!=='..','selection must stay inside context root');
    check(statSync(file).size<=4096,'selected file is too large');
    return digest(readFileSync(file));
  };
  if(hasSelection){
    const {assignment}=p;
    check(assignment?.request_id===request_id&&assignment.schema_version===1&&assignment.execution_scope==='read-only'&&Array.isArray(assignment.inputs)&&assignment.inputs.length===0,'expected scoped read-only assignment with no additional inputs');
    check(Object.keys(assignment).sort().join()===
      'brief,execution_scope,expected_output,inputs,request_id,schema_version'&&
      typeof assignment.brief==='string'&&assignment.brief.trim()&&typeof assignment.expected_output==='string'&&assignment.expected_output.trim(),'provide bounded work and expected output');
    args={subagent_id,assignment,worker,execution:'none',local_context_file:p.selection,require_local_context:true};
    if(mode==='follow'){
      check(typeof p.prior_request_id==='string'&&request.test(p.prior_request_id)&&request_id!==p.prior_request_id,'follow-up needs distinct predecessor ID');
      args.prior_request_id=p.prior_request_id;
    }
    check(/^[a-f0-9]{64}$/.test(p.selection_sha256)&&selected()===p.selection_sha256,'selection digest mismatch: do not retry changed bytes');
  }
  if(mode==='answer'){
    check(typeof p.question_id==='string'&&validQuestionID(p.question_id)&&typeof p.text==='string'&&p.text.trim()&&Buffer.byteLength(p.text)<=4096&&!p.text.includes('\0'),'explicit ordinary question ID and answer required');
    args={...args,question_id:p.question_id,text:p.text};
  }
  if(!execute){console.log(JSON.stringify({dry_run:true,mode,version,worker,request_id,subagent_id}));return;}
  // No inherited owner socket, secret file, profile override, Node flags, or CLI handoff.
  const env={HOME:home,DALAN_HOME:home,DALAN_NO_FOLLOW:'1',DALAN_REQUESTER_CONTEXT_ROOT:root,
    PATH:[path.dirname(process.execPath),'/usr/bin','/bin'].join(path.delimiter),LANG:'C.UTF-8'};
  const observed=spawnSync(binary,['--version'],{env,encoding:'utf8',timeout:5000});
  check(observed.status===0&&observed.stdout.trim()===version,'version probe did not match');
  const child=spawn(binary,['mcp'],{cwd:home,env,stdio:['pipe','pipe','ignore']});
  try{
    const reply=await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(new Error('reply unconfirmed; recover exact IDs before retry')),15_000);
      const fail=e=>{clearTimeout(timer);reject(e);};
      child.once('error',fail);child.once('exit',()=>fail(new Error('stdio exited before receipt; recover exact IDs')));
      child.stdin.once('error',fail);
      const lines=createInterface({input:child.stdout,crlfDelay:Infinity});
      const send=f=>child.stdin.write(JSON.stringify({jsonrpc:'2.0',...f})+'\n');
      let phase=1;
      const call=(id,name,args)=>send({id,method:'tools/call',params:{name,arguments:args}});
      lines.on('line',line=>{
        try{
          const resp=JSON.parse(line);
          if(phase===0||resp.id!==phase)return;
          check(resp.jsonrpc==='2.0'&&!resp.error&&!resp.result?.isError,'bridge reply unconfirmed; recover exact IDs before retry');
          if(phase===1){
            check(resp.result?.protocolVersion==='2025-11-25','initialize failed');
            phase=2;
            send({method:'notifications/initialized'});
            call(2,'dalan_status',{});
            return;
          }
          const v=resp.result?.structuredContent;
          if(phase===2){
            check(v?.version===version,'serving bridge version did not match');
            check(v?.by_worker&&Object.hasOwn(v.by_worker,worker),'worker is not in the serving bridge profile');
            phase=3;
            if(mode==='answer')call(3,modes.questions,{request_id,subagent_id});
            else call(3,modes[mode],args);
            return;
          }
          if(mode==='answer'&&phase===3){
            check(v?.request_id===request_id&&Array.isArray(v.questions)&&v.questions.some(q=>q.question_id===args.question_id&&!q.answered_at&&(q.purpose===undefined||q.purpose==='clarification')),'ordinary open question not confirmed');
            phase=4;call(4,modes.answer,args);return;
          }
          check(v?.request_id===request_id&&(!['offer','recover','follow'].includes(mode)||v?.subagent_id===subagent_id),'unconfirmed receipt or identity mismatch');
          if(mode==='recover'&&p.require_open)check(['queued','claimed'].includes(v.status),'original is not confirmed open');
          if(hasSelection)check(selected()===p.selection_sha256,'selection changed during write; recover, do not resend');
          const projected={mode,worker,version,request_id,subagent_id};
          if(mode==='questions'){
            check(Array.isArray(v.questions),'unconfirmed questions response');
            projected.questions=v.questions.filter(q=>typeof q.question_id==='string'&&validQuestionID(q.question_id)&&(q.purpose===undefined||q.purpose==='clarification'))
              .map(q=>({question_id:q.question_id,answered:!!q.answered_at}));
          }else if(mode==='answer'){
            check(v.question_id===args.question_id&&v.answered===true,'unconfirmed answer receipt');
            projected.question_id=v.question_id;projected.answered=true;
          }else{
            if(['queued','claimed','finished','cancelled'].includes(v.status))projected.status=v.status;
            if(['saved','unavailable'].includes(v.cli_receipt))projected.cli_receipt=v.cli_receipt;
            if(typeof v.report?.result==='string')projected.result_sha256=digest(Buffer.from(v.report.result,'utf8'));
          }
          phase=0;clearTimeout(timer);resolve(projected);
        }catch(e){phase=0;fail(e instanceof SyntaxError ? new Error('invalid bridge frame; recover exact IDs before retry') : e);}
      });
      send({id:1,method:'initialize',params:{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'continuing-reconnect-driver',version:'1'}}});
    });
    console.log(JSON.stringify(reply,{space:0}));
  }finally{child.stdin.end();child.kill();}
}
main().catch(e=>{console.error(e.code ? 'local file or process unavailable' : e.message);process.exitCode=1;});
