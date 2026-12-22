import assert from 'node:assert/strict';
import {test} from 'node:test';
import {publisherGitEnv,publisherGhEnv} from './publisher-credential.mjs';
import {buildPublicationBinding,bindingMismatch} from './publication-binding.mjs';
import {judgeTarget} from './publication-target.mjs';
import * as publication from './patch-apply.mjs';

const publisher={dir:'/fixture/publisher',attestation:{principal:'owner-fixture',credential_id:'sha256:0123456789abcdef'}};
const hostileFields={GIT_DIR:'/fixture/other',GIT_WORK_TREE:'/fixture/other',GIT_COMMON_DIR:'/fixture/other',
  GIT_ALTERNATE_OBJECT_DIRECTORIES:'/fixture/other',GIT_EXEC_PATH:'/fixture/other',NODE_OPTIONS:'fixture',HTTP_PROXY:'fixture',
  HTTPS_PROXY:'fixture',ALL_PROXY:'fixture',LD_PRELOAD:'fixture',DYLD_INSERT_LIBRARIES:'fixture',GH_TOKEN:'fixture',
  GIT_SSL_NO_VERIFY:'fixture',PATH:'/fixture/other',BASH_ENV:'/fixture/other',HOME:'/fixture/other'};

test('publisher children receive only a closed environment and HTTPS Git',()=>{
  for(const env of [publisherGitEnv(publisher,hostileFields,'/fixture/bin/gh'),publisherGhEnv(publisher,hostileFields)]) {
    for(const key of Object.keys(hostileFields).filter(key=>key!=='PATH'&&key!=='HOME'))assert.equal(env[key],undefined,key);
    assert.notEqual(env.PATH,hostileFields.PATH);
    assert.equal(env.HOME,publisher.dir);
    assert.equal(env.GH_CONFIG_DIR,publisher.dir);
    assert.equal(env.GH_TELEMETRY,'false');
    assert.equal(env.GH_NO_UPDATE_NOTIFIER,'1');
  }
  assert.equal(publisherGitEnv(publisher,hostileFields).GIT_ALLOW_PROTOCOL,'https');
});

test('private or internal visibility snapshot is no send-time audience enforcement',()=>{
  const read={login:'owner-fixture',repo_id:10,owner_id:20,rules:0,classic_protection:false};
  for(const visibility of ['private','internal']) {
    assert.equal(judgeTarget({...read,visibility},{principal:'owner-fixture',requireEnforceableAudience:true}).code,'publication_audience_unenforced');
  }
  assert.equal(judgeTarget({...read,visibility:'public'},{principal:'owner-fixture',requireEnforceableAudience:true}),null);
});

test('prepared output must name E5 complete tree and parent, not merely well-formed OIDs',()=>{
  const git_tree='a'.repeat(40),base_sha='b'.repeat(40);
  const evidence={git_tree,base_sha};
  assert.equal(publication.preparedCandidateProblem(evidence,{tree:git_tree,parent:base_sha}),null);
  assert.equal(publication.preparedCandidateProblem(evidence,{tree:'c'.repeat(40),parent:base_sha}),'verified_candidate_tree_mismatch');
  assert.equal(publication.preparedCandidateProblem(evidence,{tree:git_tree,parent:'c'.repeat(40)}),'verified_candidate_parent_mismatch');
});

test('reserved binding compares outgoing complete-tree/closure digest and scan version',()=>{
  const target={login:'owner-fixture',repo_id:10,owner_id:20,visibility:'public'};
  const sha=c=>c.repeat(64),oid=c=>c.repeat(40);
  const outgoing={commit:oid('a'),tree:oid('b'),parent:oid('c'),ref:'refs/heads/dalan/v1/'+oid('d'),
    closure_sha256:sha('e'),scope_sha256:sha('f'),draft_sha256:sha('1')};
  const args={repo:'fixture/repo',baseRef:'refs/heads/main',baseOid:outgoing.parent,target,publisher,outgoingDigest:sha('2'),scanEpoch:'fixture.scan',outgoing};
  const binding=buildPublicationBinding(args);
  assert.equal(binding.outgoing.tree,outgoing.tree);
  assert.deepEqual(bindingMismatch(binding,buildPublicationBinding(args)),[]);
  assert.deepEqual(bindingMismatch(binding,buildPublicationBinding({...args,outgoing:{...outgoing,closure_sha256:sha('0')}})),['outgoing']);
  assert.deepEqual(bindingMismatch(binding,buildPublicationBinding({...args,scanEpoch:'fixture.changed'})),['scan']);
});

test('local preparation refuses checked-tree disagreement, unsupported entries, and no-op before reserve',async()=>{
  const {mkdtempSync,writeFileSync,rmSync,symlinkSync,readFileSync,existsSync}=await import('node:fs');
  const {tmpdir}=await import('node:os');
  const path=await import('node:path');
  const {spawnSync}=await import('node:child_process');
  const {createHash}=await import('node:crypto');
  const {bindCheckReceipts}=await import('../scripts/lib/check-receipt-fixture.mjs');
  const {installFixturePublisher,ghTargetStub}=await import('../scripts/lib/publisher-fixture.mjs');
  const {fixtureMaterialize}=await import('../scripts/lib/w4-publication-fixture.mjs');
  const root=mkdtempSync(path.join(tmpdir(),'publication-isolation-'));
  const old={git:process.env.DALAN_GIT,gh:process.env.DALAN_GH};
  const git=(...args)=>{
    const r=spawnSync('git',['-C',root,'-c','user.name=Local fixture','-c','user.email=fixture@example.invalid',...args],{encoding:'utf8'});
    assert.equal(r.status,0,r.stderr);return r.stdout;
  };
  const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
  try {
    const repo='example-owner/example-repo', id='isolated_fixture_job';
    git('init','--template=','-b','main'); writeFileSync(path.join(root,'a.txt'),'red\nblue\n');
    git('add','a.txt');git('commit','-qm','inert baseline'); const base=git('rev-parse','HEAD').trim();
    git('remote','add','origin','https://github.com/'+repo+'.git');
    const makePatch=change=>{
      change();git('add','-A');const diff=Buffer.from(git('diff','--cached','--binary')),tree=git('write-tree').trim();
      git('reset','--hard',base);return {diff,tree};
    };
    const patch=makePatch(()=>writeFileSync(path.join(root,'a.txt'),'red\nteal\n'));
    const link=makePatch(()=>symlinkSync('a.txt',path.join(root,'fixture-link')));
    const attrs=makePatch(()=>writeFileSync(path.join(root,'.gitattributes'),'*.txt text\n'));
    const noChange=Buffer.concat([patch.diff,Buffer.from(patch.diff.toString().replace('-blue\n+teal','-teal\n+blue').replace(/index ([a-f0-9]+)\.\.([a-f0-9]+)/,'index $2..$1'))]);
    const egressLog=path.join(tmpdir(),path.basename(root)+'-egress'), tools=mkdtempSync(path.join(tmpdir(),'publication-isolation-tools-'));
    try {
      process.env.DALAN_GIT=path.join(tools,'git');
      process.env.DALAN_GH=path.join(tools,'gh');
      // Every URL operation is intercepted. Only fetch of the known fake target
      // writes a local private ref to the existing synthetic base object.
      writeFileSync(process.env.DALAN_GIT,'#!'+process.execPath+'\n'+
        "const fs=require('node:fs'),{spawnSync}=require('node:child_process');const a=process.argv.slice(2);"+
        "if(a.includes('ls-remote'))process.exit(0);if(a.includes('push')){fs.appendFileSync("+JSON.stringify(egressLog)+",'unexpected\\n');process.exit(1)}"+
        "if(a.includes('fetch')){const r=/^\\+refs\\/heads\\/main:(refs\\/dalan\\/materialize-base\\/[^ ]+)$/.exec(a.at(-1)); if(!r)process.exit(2);"+
        "const x=spawnSync('git',['update-ref',r[1],"+JSON.stringify(base)+"],{stdio:'inherit'}); process.exit(x.status??1)}"+
        "if(a.some(x=>x.startsWith('https://')))process.exit(2);"+
        "const x=spawnSync('git',a,{stdio:'inherit'});process.exit(x.status??1);",{mode:0o700});
      writeFileSync(process.env.DALAN_GH,'#!'+process.execPath+'\nconst a=process.argv.slice(2);'+ghTargetStub()+
        "if(a[0]==='auth')process.exit(0);process.exit(1);",{mode:0o700});
      const grantFile=path.join(tools,'materialize.json');
      installFixturePublisher(grantFile);
      writeFileSync(grantFile,JSON.stringify({mode:'standing',grant:['repo:'+repo],policy_revision:'fixture', audience: 'public'}),{mode:0o600});
      const sealed=[];
      const run=(diff,tree)=>{
        const row=bindCheckReceipts({request_id:id,status:'finished',publication_authority:{relationship_id:'fixture',ended:false,publish_grant:['repo:'+repo]},
          assignment:{execution_scope:'implementation',scope_paths:['a.txt','fixture-link','.gitattributes'],inputs:[{github_repo:repo,base_sha:base}]},
          report:{outcome:'completed',receipt_id:'fixture_receipt',created_at:'2026-12-18T00:00:00.000Z',
            delegated_result:{requirements:{publication:'branch',pr_base:'main'},verification:{state:'passed',checks:[{check_id:'unit',state:'passed'}]}},
            workspace_evidence:{base_sha:base,patch_artifact:{artifact_id:'fixture_blob',size:diff.length,sha256:sha(diff)}}}},{tree});
        return fixtureMaterialize({id,got:row,dir:root,grantFile,download:async()=>diff,recheck:async()=>row,
          ledger:{peek:()=>({op:null}),reserve(intent){sealed.push(intent);return {ok:false,code:'fixture_no_send'};}},timeoutMs:20000},diff);
      };
      await assert.rejects(run(patch.diff,'0'.repeat(40)),e=>e.refusal==='verified_candidate_tree_mismatch');
      await assert.rejects(run(link.diff,link.tree),e=>e.refusal==='unsupported_entry:symlink');
      await assert.rejects(run(attrs.diff,attrs.tree),e=>e.refusal==='unsupported_entry:attributes');
      await assert.rejects(run(noChange,patch.tree),e=>e.refusal==='no_change');
      assert.deepEqual(sealed,[],'none of the refused candidates reached reserve');
      await assert.rejects(run(patch.diff,patch.tree),/fixture_no_send/);
      assert.equal(sealed.length,1);
      const proof=sealed[0].binding.outgoing;
      assert.equal(proof.tree,patch.tree);
      assert.equal(proof.parent,base);
      assert.equal(proof.commit,sealed[0].fields[10]);
      assert.match(proof.ref,/^refs\/heads\/dalan\/v1\/[a-f0-9]{40}$/);
      assert.match(proof.closure_sha256,/^[a-f0-9]{64}$/);
      assert.equal(existsSync(egressLog),false);
      assert.equal(readFileSync(path.join(root,'a.txt'),'utf8'),'red\nblue\n');
      assert.equal(git('status','--porcelain'),'');
    } finally {rmSync(egressLog,{force:true});rmSync(tools,{recursive:true,force:true});}
  } finally {
    for(const [name,value] of [['DALAN_GIT',old.git],['DALAN_GH',old.gh]]) if(value===undefined)delete process.env[name];else process.env[name]=value;
    rmSync(root,{recursive:true,force:true});
  }
});

test('a modern reservation cannot be replayed by omitting its outgoing evidence',async()=>{
  const {DatabaseSync}=await import('node:sqlite');
  const {createPublicationOperations,migratePublicationOperations,migratePublicationBinding}=await import('./publication-operations.mjs');
  const {encodePublicationRef}=await import('./publication-ref.mjs');
  const db=new DatabaseSync(':memory:');
  const transaction=fn=>{db.exec('BEGIN');try {const value=fn();db.exec('COMMIT');return value;}catch(e){db.exec('ROLLBACK');throw e;}};
  const oid=c=>c.repeat(40),sha=c=>c.repeat(64);
  const request_id='modern_fixture_operation',repo='fixture/repo',parent=oid('b'),commit=oid('c');
  const fields=['fixture','github.com','fixture','repo','fixture','repo','refs/heads/main',parent,request_id,1,commit];
  const ref=encodePublicationRef(fields).ref;
  const binding=buildPublicationBinding({repo,baseRef:fields[6],baseOid:parent,publisher,
    target:{repo_id:1,owner_id:2,visibility:'public'},outgoingDigest:sha('a'),scanEpoch:'fixture',
    outgoing:{commit,tree:oid('d'),parent,ref,closure_sha256:sha('e'),scope_sha256:sha('f'),draft_sha256:sha('1')}});
  try {
    migratePublicationOperations(db);migratePublicationBinding(db);
    const ledger=createPublicationOperations({db,transaction,clock:()=>1000});
    const spec={request_id,repo,fields,stage:'branch'};
    assert.equal(ledger.reserve({...spec,binding:{...binding,outgoing:{...binding.outgoing,ref:'refs/heads/wrong'}}}).code,'intent_invalid');
    assert.equal(ledger.reserve({...spec,binding}).ok,true);
    assert.equal(ledger.reserve({...spec,stage:'draft'}).code,'binding_changed');
    assert.equal(ledger.reserve({...spec,stage:'draft',binding:{...binding,outgoing:{...binding.outgoing,closure_sha256:sha('2')}}}).code,'binding_changed');
  } finally { db.close(); }
});
