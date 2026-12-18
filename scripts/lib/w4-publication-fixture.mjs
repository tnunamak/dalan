// Inert tests only. No application CLI, server, worker, or provider imports this module.
// The tests using this helper route the fake forge to private temporary fixtures.
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {isAbsolute,join,resolve} from 'node:path';
import {materialize} from '../../src/patch-apply.mjs';
import {createPublicationOperations} from '../../src/publication-operations.mjs';

function observedTree(dir,base,body) {
  const scratch=mkdtempSync(join(tmpdir(),'fixture-w4-index-'));
  try {
    const env={...process.env,GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_SYSTEM:'/dev/null',GIT_CONFIG_NOSYSTEM:'1',
      GIT_ALLOW_PROTOCOL:'',GIT_INDEX_FILE:join(scratch,'index')};
    const invoke=(cwd,args,input,extra={})=>spawnSync('git',['-C',cwd,'-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false',...args],
      {input,encoding:'utf8',env:{...env,...extra}});
    const common=invoke(dir,['rev-parse','--git-common-dir']);
    if(common.status!==0||!common.stdout.trim()||invoke(scratch,['init','--quiet','--template=']).status!==0)return null;
    const gitdir=common.stdout.trim(), objects=join(isAbsolute(gitdir)?gitdir:resolve(dir,gitdir),'objects');
    const git=(args,input)=>invoke(scratch,args,input,{GIT_ALTERNATE_OBJECT_DIRECTORIES:objects});
    if(git(['read-tree',base]).status!==0||git(['apply','--cached','--whitespace=nowarn','-'],body).status!==0)return null;
    const out=git(['write-tree']);
    return out.status===0?out.stdout.trim():null;
  } finally { rmSync(scratch,{recursive:true,force:true}); }
}

export function fixtureMaterialize(args,body,{current=()=>true,objectSource=args.dir}={}) {
  const original=args.got, pin=original.assignment?.inputs?.[0], report=original.report;
  if(!pin?.github_repo||!report?.delegated_result?.candidate)return materialize(args);
  const tree=observedTree(objectSource,pin.base_sha,body);
  const withTree=row=>{
    if(!tree||!row?.report?.delegated_result?.candidate||row.report.receipt_id!==report.receipt_id||
      row.report.delegated_result.candidate.git_tree!==report.delegated_result.candidate.git_tree)return row;
    return {...row,report:{...row.report,delegated_result:{...row.report.delegated_result,
      candidate:{...row.report.delegated_result.candidate,git_tree:tree}}}};
  };
  const proof=Object.freeze({work:original.request_id,repo:pin.github_repo.toLowerCase(),source:pin.base_sha,
    report:report.receipt_id,relationship:original.publication_authority?.relationship_id??null,
    execution:original.assignment.execution_scope,delivery:original.delivery_mode??null,
    scope_sha256:createHash('sha256').update(JSON.stringify([original.assignment.scope_paths??[],original.assignment.output_paths??[],original.assignment.scope_text??null])).digest('hex'),
    operation:report.delegated_result.requirements.publication,execution_qualified:true,delivery_qualified:true,publication_qualified:true});
  return materialize({...args,got:withTree(original),...(args.recheck?{recheck:async value=>withTree(await args.recheck(value))}:{})},
    {verifyW4:requested=>current()&&Object.keys(requested).every(k=>requested[k]===proof[k])?proof:null});
}

// Legacy stage/race fixtures exercise the local ledger model using expressly fixed synthetic endpoints, not the serving Store gate.
export function fixturePublicationLedger(store,repo) {
  const allowedRepo=repo.toLowerCase();
  store.publicationLedger=createPublicationOperations({db:store.db,clock:()=>store.nowMs(),transaction:fn=>store.inTransaction(fn),
    writeRefusal:input=>input?.repo?.toLowerCase()===allowedRepo&&Array.isArray(input.fields??input.intent_fields)?null:'w4_class_missing'});
  return store;
}
