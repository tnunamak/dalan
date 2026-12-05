import assert from 'node:assert/strict';
import {createA2aOwnerWorker} from '../src/a2a-owner-worker.mjs';
import {createApprovedA2aClient} from '../src/a2a-worker-adapter.mjs';
import {parseWorkers,destinationDisclosure} from '../src/workers.mjs';

const worker='outbound-fixture',endpoint='https://inert-worker.invalid/a2a';
const profiles=parseWorkers({default_execution:'none',workers:{
  'existing-fixture':{},
  [worker]:{repos:[],destination:{operator:'fixture',provider:endpoint}}
}},{builtin:true,builtinConnectionIds:()=>['fixture-connection']});
const job={schema_version:1,request_id:'fixture-config-check',brief:'text-only',inputs:[],execution_scope:'read-only',expected_output:'text'};
const disclosure=destinationDisclosure(profiles,worker,'worker',job);
assert.equal(disclosure.declaration.provider,endpoint);
assert.equal(profiles.workers.has('existing-fixture'),true);
const card={name:'fixture',description:'inert',version:'1',capabilities:{pushNotifications:false},
  skills:[],supportedInterfaces:[{url:endpoint,protocolBinding:'JSONRPC',protocolVersion:'1.0'}]};
const config={worker,subject:'fixture-worker',connection_id:'fixture-connection',endpoint,card};
const noIO=()=>{throw Error('metadata contract must not make a request');};
assert.equal(createA2aOwnerWorker({}),null);
assert.equal(typeof createA2aOwnerWorker({config,connectionLive:()=>false,authenticatedFetch:noIO}),'function');
assert.throws(()=>createA2aOwnerWorker({config:{...config,card:{...card,capabilities:{pushNotifications:true}}},
  connectionLive:()=>false,authenticatedFetch:noIO}),{code:'a2a_route_unqualified'});
assert.throws(()=>createApprovedA2aClient(card,{endpoint:'https://different.invalid/a2a',authenticatedFetch:noIO}),
  {code:'unsupported_a2a_negotiation'});
console.log('PASS inert A2A config: exact destination and JSON-RPC 1.0; push or changed endpoint refused; no request made');
