import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectPublicationContent } from '../src/publication-content.mjs';
import { assessOfflinePublicationRoute } from '../src/publication-authority.mjs';

const expected={route:'fixture-route',route_version:2,namespace:'fixture-namespace',principal:'fixture-principal',
  credential_epoch:7,transport_class:'inert-fixture/v1',binding_sha256:'a'.repeat(64),policy_sha256:'b'.repeat(64),operation:'branch'};
const fixture=()=>({
  simulation_only:true,enabled:true,now_ms:10,qualification:{...expected,identity:'independent-route-qualification',
    served_version:expected.route_version,expires_ms:24,old_credential_rejected:true,fork_supported:true,
    object_format:'sha1',rollback_proved:true,readback_proved:true},expected,
  current_grant:{...expected,live:true,expires_ms:20,owner_selected:true},
  seams:{w2:'qualified-fixture',w4:'qualified-fixture',w5:'qualified-fixture'},receipt:{state:'effect_unknown',id:'fixture-receipt'},
});
test('PatchOnlyUnlessExactRouteQualified',()=>{
  const x=fixture(),ready=assessOfflinePublicationRoute(x);
  assert.equal(ready.state,'simulation-ready');
  assert.equal(ready.authorized_to_publish,false);
  for(const change of [
    y=>{delete y.enabled},y=>{delete y.qualification},y=>{y.qualification.namespace='foreign'},
    y=>{y.qualification.principal='other'},y=>{y.qualification.route_version=1},y=>{y.qualification.expires_ms=10},
    y=>{y.qualification.old_credential_rejected=false},y=>{y.qualification.fork_supported=false},
    y=>{y.qualification.object_format='sha256'},y=>{y.expected.operation='draft'},y=>{delete y.seams.w5},
    y=>{delete y.seams.w2},y=>{delete y.seams.w4},y=>{y.current_grant.transport_class='different'},
    y=>{y.current_grant.owner_selected=false}, y=>{y.simulation_only=false},
  ]) { const y=structuredClone(x);change(y);const out=assessOfflinePublicationRoute(y);assert.equal(out.state,'patch-only');assert.equal(out.authorized_to_publish,false); }
  assert.equal(assessOfflinePublicationRoute({...x,transport:()=>{throw new Error('transport is not part of simulation');}}).state,'simulation-ready');
});
test('RollbackPreservesUnknownAndNoBypass',()=>{
  for(const state of ['branch-attributed','effect_unknown']){
    const x=fixture(); x.enabled=false; x.receipt.state=state; x.legacy_enabled=true;
    const out=assessOfflinePublicationRoute(x);
    assert.equal(out.state,'patch-only');
    assert.deepEqual(out.prior_receipt,x.receipt);
    assert.equal(out.authorized_to_publish,false);
    assert.equal(Object.hasOwn(out,'start_legacy'),false);
  }
});

test('publication content rejects paths whose Greek sigma variants upcase to one name',()=>{
  const blob=(key,path)=>({key,path,kind:'blob',mode:'100644',bytes_base64:'YQ=='});
  const content=entries=>({closure_complete:true,destination_ancestry:'complete',hidden_transformations:false,entries});
  assert.equal(inspectPublicationContent(content([blob('a','σ.txt'),blob('b','ς.TXT')])),null);
  assert.ok(inspectPublicationContent(content([blob('a','σ.txt'),blob('b','β.txt')])));
});
