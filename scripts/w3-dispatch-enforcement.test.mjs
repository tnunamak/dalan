import test from 'node:test';
import assert from 'node:assert/strict';
import * as publication from '../src/publication-target.mjs';

const base = Object.freeze({stage:'branch',repo_id:123,owner_id:456,visibility:'public',
  ref:'refs/heads/dalan/fixture',base_ref:'refs/heads/main',tree:'fixture-tree',commit:'fixture-head',parent:'fixture-parent',
  closure:'fixture-closure',scope:'fixture-scope',scan_rules:'fixture-rules',scan_epoch:'fixture-epoch',
  draft_body:null,route:'fixture-route'});
const proof = tuple => ({provider_enforced:true,binding:{...tuple}});

test('unrepresentable numeric forge identities do not become rounded identities', () => {
  const gh = ([,route]) => route==='repos/example/fixture'?'public 9007199254740993 123':
    route.includes('/rules/')?'0':route==='user'?'fixture-bot':'false';
  assert.equal(publication.readPublicationTarget(gh,{repo:'example/fixture',branch:'dalan/fixture'}).problem?.code,'namespace_unavailable');
});

test('the final publication cut reads after the awaited claim and refuses any drift',async()=>{
  const evaluate=publication.publicationDispatchCut;
  for(const stage of ['branch','draft']) {
    const expected={...base,stage,...(stage==='draft'?{draft_body:'fixture-body'}:{})};
    for(const [field,value,code] of [
      ['repo_id',999,'repository_identity_changed'],['owner_id',999,'repository_identity_changed'],
      ['visibility','private','visibility_changed'],['closure','changed','publication_payload_changed'],
      ['scan_epoch','changed','publication_payload_changed'],['route','changed','publication_payload_changed'],
      ['scope','changed','publication_payload_changed'],['base_ref','refs/heads/elsewhere','publication_payload_changed'],
      ...(stage==='draft'?[['draft_body','changed','publication_payload_changed']]:[]),
    ]) {
      let current={...expected};
      const checkClaim=async()=>{await Promise.resolve();current[field]=value;};
      assert.equal((await evaluate({expected,checkClaim,readCurrent:()=>current,
        provider:proof(expected)}))?.code,code,stage+': '+field);
    }
    for(const provider of [null,{binding:expected},proof({...expected,repo_id:789}),proof({...expected,closure:'other'})]) {
      assert.equal((await evaluate({expected,checkClaim:async()=>{},readCurrent:()=>({...expected}),provider}))?.code,
        'publication_dispatch_unenforced');
    }
    await assert.rejects(evaluate({expected,checkClaim:async()=>{throw new Error('claim refused');},
      readCurrent:()=>assert.fail('refused claim must never proceed'),provider:proof(expected)}),/claim refused/);
    assert.equal(await evaluate({expected,checkClaim:async()=>{},readCurrent:()=>({...expected}),provider:proof(expected)}),null,
      'a completely injected inert capability only validates the exact fixture tuple');
  }
});

test('native publication refuses an explicit write before offering it or touching fixture I/O',async()=>{
  const { materialize, materializeDecision, publicationReasonHelp }=await import('../src/patch-apply.mjs');
  const id='fixture_publication',repo='example/fixture',base_sha='a'.repeat(40);
  const unexpected=()=>assert.fail('native refusal must not inspect the forge or prepare a patch');
  const grant={mode:'standing',grant:['repo:'+repo],draft:true};
  const authority={relationship_id:'fixture',publish_grant:['repo:'+repo]};
  for(const publication of ['branch','draft']) {
    const got={request_id:id,status:'finished',publication_authority:authority,
      assignment:{inputs:[{github_repo:repo,base_sha}]},
      report:{outcome:'completed',delegated_result:{requirements:{publication}},
        workspace_evidence:{patch_artifact:{artifact_id:'fixture_patch',size:1,sha256:'b'.repeat(64)}}}};
    for(const options of [{dryRun:true},{approve:true},{standingOnly:true},{branchOnly:true},{requireDraft:true}]) {
      const result=await materialize({id,got,dir:'/unused',grantFile:'/unused',download:unexpected,
        recheck:unexpected,routeQualified:unexpected,...options});
      assert.equal(result.outcome,'refused_before_write');
      assert.equal(result.refusal,'publication_dispatch_unenforced');
      assert.equal(result.decision.push,false);
      assert.equal(result.decision.draft_pr,false);
      assert.equal(result.decision.needs_approval,false);
      assert.equal(result.patch_available,true);
      assert.equal(result.published,false);
    }
    assert.equal(materializeDecision(grant,repo,id,authority,unexpected,publication).reason,'publication_dispatch_unenforced');
  }
  for(const reason of ['publication_dispatch_unenforced','draft_route_unfenced','draft_not_requested','base_moved_archive_only']) {
    const help=publicationReasonHelp(reason,id);
    assert.match(help,/dalan apply/);
    assert.doesNotMatch(help,/--branch-only|dalan materialize/);
  }
});
