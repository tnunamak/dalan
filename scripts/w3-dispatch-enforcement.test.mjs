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
