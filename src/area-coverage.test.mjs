import assert from 'node:assert/strict';
import test from 'node:test';
import {selectAreaCoverage,normalizeAreaCoverage} from './area-coverage.mjs';
const plan={revision:'one',fullChecks:['full','a','b','c','d'],shared:['shared/**'],areas:[
  {id:'a',paths:['src/**'],checks:['a'],dependsOn:[]},
  {id:'b',paths:['src/core/**','elsewhere/**'],checks:['b'],dependsOn:[]},
  {id:'c',paths:['consumer/**'],checks:['c'],dependsOn:['b','d']},
  {id:'d',paths:['downstream/**'],checks:['d','b'],dependsOn:['c']},
]};
const sealedBase='a'.repeat(40), sealedTree='b'.repeat(40),acceptance=Object.freeze([{id:'required'}]);
const regular=(path,kind='modified_regular')=>({path,kind});
const receipt=(...changes)=>({base:sealedBase,tree:sealedTree,complete:true,planRevision:'one',changes});
const select=(r,override={})=>selectAreaCoverage({plan,sealedBase,sealedTree,receipt:r,acceptance,...override});
test('overlapping areas and dependent cycles take all checks in frozen order',()=>{
  for(const x of [receipt(regular('src/core/file')),receipt(regular('elsewhere/file'),regular('src/file'))]) {
    assert.deepEqual(select(x).checks,['a','b','c','d']);
    assert.equal(select(x).acceptance,acceptance);
  }
});
test('shared paths, unknown paths, deletions, renames and other kinds fail closed to full',()=>{
  assert.equal(select(receipt(regular('shared/file'))).reason,'shared_path');
  assert.equal(select(receipt(regular('irrelevant/file'))).reason,'unmapped_path');
  for(const kind of ['deleted','renamed','copied','modified_symlink','unknown','type_changed'])
    assert.deepEqual(select(receipt(regular('src/file'),regular('src/core/file',kind))).checks,plan.fullChecks);
});
test('incomplete or wrong revision cannot select areas, and no fallback is explicit',()=>{
  const seed=receipt(regular('src/file'));
  for(const r of [undefined,receipt(),{...seed,base:'c'.repeat(40)},{...seed,tree:'c'.repeat(40)},{...seed,complete:false},{...seed,planRevision:'other'}])
    assert.equal(select(r).reason,'incomplete_evidence');
  assert.equal(select(undefined,{plan:{...plan,fullChecks:[],areas:[]}}).mode,'unavailable');
});


test('owner coverage accepts only checks in its full plan and freezes input arrays', () => {
  const full=['a','b','c','d','full'];
  const frozen=normalizeAreaCoverage(plan,full,'r1');
  assert.deepEqual(frozen.fullChecks,full);
  assert.equal(frozen.revision,'r1');
  assert.notEqual(frozen.areas[0].paths,plan.areas[0].paths);
  assert.equal(normalizeAreaCoverage(plan,['full'],'r1'),null);
  assert.equal(normalizeAreaCoverage({...plan,areas:[{...plan.areas[0],dependsOn:['unknown']}]},full,'r1'),null);
});

test('admission freezes a private coverage map but never narrows existing required checks', async () => {
  const {freezeRequirements,publicFrozenRequirements}=await import('./delegated-frozen-requirements.mjs');
  const repo='fixture-owner/fixture-repo';
  const assignment={execution_scope:'implementation',inputs:[{github_repo:repo,base_sha:sealedBase}]};
  const checks=['a','b','c','d','full'];
  const area_coverage={shared:['shared/**'],areas:structuredClone(plan.areas)};
  const ownerConfig={[repo]:{checks:Object.fromEntries(checks.map(id=>[id,{argv:['echo',id]}])),
    verification_plan:{id:'fixture-plan',version:1,checks:[...checks],area_coverage}}};
  const frozen=freezeRequirements(assignment,ownerConfig);
  assert.deepEqual(frozen.plan.checks,checks);
  assert.deepEqual(frozen.areaCoverage.fullChecks,checks);
  assert.ok(!Object.hasOwn(publicFrozenRequirements(frozen),'areaCoverage'));
  area_coverage.areas[0].paths[0]='other/**';
  assert.equal(frozen.areaCoverage.areas[0].paths[0],'src/**');
  area_coverage.areas[0].checks=['not-authorized'];
  const rejectedMap=freezeRequirements(assignment,ownerConfig);
  assert.equal(rejectedMap.areaCoverageUnavailable,'invalid_plan');
  assert.deepEqual(rejectedMap.plan.checks,checks);
});

for(const [label,caseKind,expected] of [
  ['covered',['src/core/file'],['a','b','c','d','full','acceptance']],
  ['delete',['src/core/file','unsupported'],['full','a','b','c','d','acceptance']],
  ['rename outside',['elsewhere/file','unsupported'],['full','a','b','c','d','acceptance']],
  ['shared',['shared/file'],['full','a','b','c','d','acceptance']],
  ['unknown',['unknown/file'],['full','a','b','c','d','acceptance']],
  ['wrong report',['src/core/file'],['full','a','b','c','d','acceptance']],
  ['unsealed',null,['full','a','b','c','d','acceptance']],
]) {
  test('materialized verification prioritizes exact coverage: '+label,async()=>{
    const {verifyMaterializedCandidate}=await import('./delegated-candidate-verifier.mjs');
    const frozen={plan:{id:'area-fixture',version:1,checks:[...plan.fullChecks]},areaCoverage:plan,acceptance:['acceptance']};
    const candidate={request_id:'fixture-job',report_id:'fixture-report',base_sha:sealedBase,git_tree:sealedTree,
      execution_input_sha256:'8'.repeat(64),patch_sha256:'9'.repeat(64),tree_digest:'7'.repeat(64),materialized_path:'/fixture/never-accessed'};
    if(caseKind)candidate.changed_path_receipt={request_id:candidate.request_id,report_id:label==='wrong report'?'not-this-report':candidate.report_id,
      base:sealedBase,tree:sealedTree,patch_sha256:candidate.patch_sha256,tree_digest:candidate.tree_digest,complete:true,planRevision:plan.revision,changes:[regular(...caseKind)]};
    const calls=[];
    const run=async({check_id})=>{
      calls.push(check_id);
      return {state:'exited',exit_code:check_id==='full'?1:0,execution_input_sha256:candidate.execution_input_sha256,evidence:'attested_exit'};
    };
    const result=await verifyMaterializedCandidate({frozen,candidate,stillPermitted:()=>true,readTreeDigest:()=>candidate.tree_digest,runCheck:run});
    assert.deepEqual(calls,expected);
    assert.equal(result.verification.area_routing.mode,label==='covered'?'areas':'full');
    assert.equal(result.verification.area_routing.full_plan_required,true);
    assert.equal(result.verification.state,'failed','an unaffected mandatory check can still prevent a pass');
    assert.deepEqual(result.verification.checks.map(c=>c.check_id),plan.fullChecks);
    assert.deepEqual(result.verification.acceptance.map(c=>c.check_id),['acceptance']);
  });
}

test('raw candidate list recognizes only exact regular-file changes; no path-prefix confusion', async()=>{
  const {parseMaterializedChangeList}=await import('./delegated-materialized-candidate.mjs');
  const zero='0'.repeat(40), old='1'.repeat(40), next='2'.repeat(40);
  const rec=(m,p)=>m+'\0'+p+'\0';
  const raw=Buffer.from(rec(':100644 100644 '+old+' '+next+' M','src/file')+
    rec(':100644 000000 '+old+' '+zero+' D','removed')+rec(':000000 120000 '+zero+' '+next+' A','linked'));
  assert.deepEqual(parseMaterializedChangeList(raw),[
    regular('src/file'),regular('removed','unsupported'),regular('linked','unsupported'),
  ]);
  assert.equal(parseMaterializedChangeList(raw.subarray(0,-1)),null);
  assert.equal(parseMaterializedChangeList(Buffer.from(rec(':100644 100644 '+old+' '+next+' R100','rename'))),null);
  assert.equal(parseMaterializedChangeList(Buffer.concat([raw,raw])),null);
});

test('coverage refuses stale plan receipts and unknown binary evidence at the composed selector',async()=>{
  const {prioritizeMaterializedAreas}=await import('./area-coverage.mjs');
  const frozen={areaCoverage:plan,plan:{checks:plan.fullChecks},acceptance:['acceptance']};
  const required=[...plan.fullChecks,'acceptance'];
  const candidate={request_id:'job',report_id:'report',base_sha:sealedBase,git_tree:sealedTree,tree_digest:'7'.repeat(64),patch_sha256:'9'.repeat(64)};
  const change={...receipt(regular('src/core/file')),request_id:candidate.request_id,report_id:candidate.report_id,tree_digest:candidate.tree_digest,patch_sha256:candidate.patch_sha256};
  assert.equal(prioritizeMaterializedAreas(frozen,{...candidate,changed_path_receipt:change},required).mode,'areas');
  for(const changed_path_receipt of [{...change,planRevision:'stale'},{...change,planRevision:undefined},
      {...change,changes:[regular('src/core/file','binary_or_unknown')]}]){
    const result=prioritizeMaterializedAreas(frozen,{...candidate,changed_path_receipt},required);
    assert.equal(result.mode,'full');
    assert.deepEqual(result.order,required);
  }
});

test('coverage Git is opt-in and exact old/new binary or unknown bytes fail closed',async()=>{
  const {captureMaterializedChanges}=await import('./delegated-materialized-candidate.mjs');
  const old='1'.repeat(40), next='2'.repeat(40), seen=[];
  const list=Buffer.from(':100644 100644 '+old+' '+next+' M\0src/file\0');
  const record=(sha,bytes)=>Buffer.concat([Buffer.from(sha+' blob '+bytes.length+'\n'),bytes,Buffer.from('\n')]);
  let previous=Buffer.from('before\n'), current=Buffer.from('after\n'), truncate=false;
  const run=(bin,args,options)=>{
    assert.equal(bin,'git');
    assert.ok(args.includes('protocol.allow=never'));
    assert.ok(options.timeout<=1500);
    if(args.includes('check-attr')){seen.push('attrs');return {status:0,stdout:Buffer.from(
      ['binary','diff','text'].flatMap(key=>['src/file',key,'unspecified']).join('\0')+'\0')};}
    if(args.includes('--numstat')){seen.push('numstat');return {status:0,stdout:Buffer.from('1\t1\tsrc/file\0')};}
    if(args.includes('diff-tree')){seen.push('raw');return {status:0,stdout:list};}
    assert.ok(args.includes('cat-file'));seen.push('blobs');
    assert.equal(options.input,old+'\n'+next+'\n');
    const all=Buffer.concat([record(old,previous),record(next,current)]);
    return {status:0,stdout:truncate?all.subarray(0,all.length-1):all};
  };
  const route=revision=>captureMaterializedChanges('/not-used',sealedBase,sealedTree,revision,run);
  assert.equal(route(undefined),null);assert.equal(route('invalid/revision'),null);assert.deepEqual(seen,[]);
  assert.deepEqual(route('revision1'),[regular('src/file')]);assert.deepEqual(seen,['raw','blobs','attrs','numstat','attrs','numstat']);
  current=Buffer.from([0x61,0x00]);assert.equal(route('revision1'),null);
  current=Buffer.from('after');previous=Buffer.from([0xff]);assert.equal(route('revision1'),null);
  previous=Buffer.from('before');truncate=true;assert.equal(route('revision1'),null);
});

test('coverage refuses printable PDF, Git binary markers and frozen attribute ambiguity',async()=>{
  const {captureMaterializedChanges}=await import('./delegated-materialized-candidate.mjs');
  const old='1'.repeat(40), next='2'.repeat(40), name='src/child/report.pdf', seen=[];
  const list=Buffer.from(':100644 100644 '+old+' '+next+' M\0'+name+'\0');
  const pdf=['%PDF-1.4\n'], offsets=[0];
  for(const [i,body] of ['<< /Type /Catalog /Pages 2 0 R >>','<< /Type /Pages /Kids [] /Count 0 >>'].entries()) {
    offsets.push(pdf.join('').length);pdf.push((i+1)+' 0 obj\n'+body+'\nendobj\n');
  }
  const xref=pdf.join('').length;
  pdf.push('xref\n0 3\n0000000000 65535 f \n',...offsets.slice(1).map(i=>String(i).padStart(10,'0')+' 00000 n \n'),
    'trailer\n<< /Size 3 /Root 1 0 R >>\nstartxref\n'+xref+'\n%%EOF\n');
  const blob=(oid,value)=>Buffer.from(oid+' blob '+Buffer.byteLength(value)+'\n'+value+'\n');
  let oldValue='text before',newValue=pdf.join(''),attr=null,stat=null;
  const run=(_bin,args,options)=>{
    const cmd=args.find(x=>['diff-tree','check-attr','cat-file'].includes(x));seen.push([cmd,args]);
    assert.ok(options.timeout<=1500);
    if(cmd==='check-attr') {
      assert.equal(options.input,name+'\0');
      const pin=args.find(x=>x.startsWith('--source=')).slice(9);
      assert.ok([sealedBase,sealedTree].includes(pin));
      if(attr?.pin===pin&&attr.bad)return {status:1,stdout:Buffer.alloc(0)};
      const values=['binary','diff','text'].flatMap(key=>[name,key,attr?.pin===pin&&attr.key===key?attr.value:'unspecified']);
      const active=attr?.pin===pin;
      return {status:0,stdout:Buffer.from((active&&attr.short?values.slice(0,-3):values).join('\0')+'\0'),
        ...(active&&attr.warning?{stderr:Buffer.from('warning: malformed ancestor .gitattributes')}: {})};
    }
    if(args.includes('--numstat')) {
      assert.ok(args.includes('--no-textconv')&&args.includes('--no-ext-diff'));
      const pin=args.find(x=>x.startsWith('--attr-source=')).slice(14);
      assert.ok([sealedBase,sealedTree].includes(pin));
      const counts=stat===pin?'-\t-\t':'1\t1\t';
      return {status:0,stdout:Buffer.from(counts+name+'\0')};
    }
    if(cmd==='diff-tree')return {status:0,stdout:list};
    assert.equal(cmd,'cat-file');assert.equal(options.input,old+'\n'+next+'\n');
    return {status:0,stdout:Buffer.concat([blob(old,oldValue),blob(next,newValue)])};
  };
  const capture=revision=>captureMaterializedChanges('/private-fixture',sealedBase,sealedTree,revision,run);
  assert.equal(capture(undefined),null);assert.deepEqual(seen,[]);
  assert.equal(capture('r1'),null,'printable ASCII PDF cannot earn area routing');
  oldValue=pdf.join('');newValue='text after';
  assert.equal(capture('r1'),null,'old binary requires fallback too');
  oldValue='text before';
  assert.deepEqual(capture('r1'),[regular(name)]);
  for(const pin of [sealedBase,sealedTree]) {
    for(const [key,value] of [['binary','set'],['diff','unset'],['text','unset'],['diff','custom']]) {
      attr={pin,key,value};assert.equal(capture('r1'),null);
    }
    for(const ambiguous of [{bad:true},{warning:true},{short:true}]) {
      attr={pin,...ambiguous};assert.equal(capture('r1'),null,'unknown ancestry must not fall back to worktree attrs');
    }
    attr=null;stat=pin;assert.equal(capture('r1'),null,'Git binary indicator must veto printable blobs');stat=null;
  }
});
