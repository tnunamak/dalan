// Inert tests only. No application CLI, server, worker, or provider imports this module.
// The tests using this helper route the fake forge to private temporary fixtures.
import {spawnSync} from 'node:child_process';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {isAbsolute,join,resolve} from 'node:path';
import {materialize} from '../../src/patch-apply.mjs';
import {publicationScopeDigest,publicationSourceWitness} from '../../src/delegated-frozen-requirements.mjs';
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
  const requirements=report.delegated_result.requirements;
  if (!['branch','draft'].includes(requirements?.publication)) return materialize(args);
  const execution=original.execution??'host';
  const delivery=original.delivery_mode??'fixture';
  const relationship=original.publication_authority?.relationship_id??null;
  const assignment={...original.assignment,request_id:original.request_id};
  const frozen={publication:requirements.publication,base_ref:requirements.pr_base??null,
    base_advance:requirements.base_advance,source:{version:1,work_id:original.request_id,
      repository:{name:pin.github_repo,oid:pin.base_sha},scope_sha256:publicationScopeDigest(assignment),
      execution,delivery_mode:delivery,relationship_id:relationship,disclosure:'not_qualified'}};
  const witness=publicationSourceWitness(frozen,assignment,execution,delivery,relationship);
  // Legacy fixture-only sentinel. Do not replace an explicitly sealed tree (including a negative fixture).
  const tree=report.delegated_result.candidate.git_tree==='2'.repeat(40)?observedTree(objectSource,pin.base_sha,body):null;
  const withFixtureReceipt=row=>{
    if(!row?.report?.delegated_result?.candidate||row.report.receipt_id!==report.receipt_id||
      row.report.delegated_result.candidate.git_tree!==report.delegated_result.candidate.git_tree)return row;
    const candidate=row.report.delegated_result.candidate;
    return {...row,assignment:{...row.assignment,request_id:row.assignment.request_id??row.request_id},
      execution:row.execution??execution,publication_source:Object.hasOwn(row,'publication_source')?row.publication_source:witness,
      report:{...row.report,delegated_result:{...row.report.delegated_result,
        candidate:{...candidate,git_tree:tree??candidate.git_tree}}}};
  };
  const proof=Object.freeze({work:original.request_id,repo:pin.github_repo.toLowerCase(),source:pin.base_sha,
    report:report.receipt_id,relationship,execution,delivery,operation:requirements.publication,
    source_sha256:witness.source_sha256,execution_qualified:true,delivery_qualified:true,publication_qualified:true});
  return materialize({...args,got:withFixtureReceipt(original),...(args.recheck?{recheck:async value=>withFixtureReceipt(await args.recheck(value))}:{})},
    {verifyW4:requested=>current()&&Object.keys(requested).every(k=>requested[k]===proof[k])?proof:null});
}

// Legacy stage/race fixtures exercise the local ledger model using expressly fixed synthetic endpoints, not the serving Store gate.
export function fixturePublicationLedger(store,repo) {
  const allowed=new Set([].concat(repo).map(name=>name.toLowerCase()));
  store.publicationLedger=createPublicationOperations({db:store.db,clock:()=>store.nowMs(),transaction:fn=>store.inTransaction(fn),
    writeRefusal:input=>allowed.has(input?.repo?.toLowerCase())&&Array.isArray(input.fields??input.intent_fields)?null:'w4_class_missing'});
  return store;
}
