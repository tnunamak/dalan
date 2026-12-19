import assert from 'node:assert/strict';
import test from 'node:test';
import {serviceUsesRouteProvider} from '../src/service.mjs';
import {createStewardOps} from '../src/steward-cli.mjs';

test('a provided owner address never implicitly opens retained provider state',()=>{
  assert.equal(serviceUsesRouteProvider({external:true}),false);
  assert.equal(serviceUsesRouteProvider({external:true,gozar:true,previous:{route_handle:'fixture-only'}}),true);
  assert.equal(serviceUsesRouteProvider({external:false}),true);
  for(const conflict of [{previous:{route_handle:'fixture-only'}},{pending:{operationId:'fixture-only'}}])
    assert.throws(()=>serviceUsesRouteProvider({external:true,...conflict}),/Resolve that exact route separately/);
});

test('read-only steward discovery refuses visibly without consulting the provider or a login',()=>{
  const ops=createStewardOps({home:'/fixture-only'},{grantFile:'/fixture-only/materialize.json',fetchGithub:{
    listDalanPulls:()=>assert.fail('a read without publisher identity must not reach the forge'),
  }});
  assert.throws(()=>ops.listPulls('fixture/repo'),error=>error.local_code==='publisher_identity_unverified');
});
