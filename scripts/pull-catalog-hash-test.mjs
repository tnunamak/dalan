import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {DotBridgeAdapter} from './conformance/adapter-dot-bridge.mjs';
import {fetchForPublicHost} from '../src/test-support/public-host-fetch.mjs';
const fetch=fetchForPublicHost('dot-bridge.example.test');

// Pin the serialized advertised tools, including field order, descriptions and annotations.
// Modern catalogs advertise the 90-second T3 wait bound and the optional test-file selector; frozen legacy and qualified protocol hashes stay unchanged.
const hashes={
  'stable/t3-0':'a924448ff9602b2fca4265fecd8a1826589be057528fba2257e1714a8943b893',
  'stable/t3-1':'90848a2cdd3ca87d33d05db0e92ab445a5f9e54fe3d53656cb7a9a3834d4df16',
  'questions-v1/t3-0':'bad04a26dc893457511511e16f7d20598f93afa8452ad0ca892b69c255a497b2',
  'questions-v1/t3-1':'f5999b97a9e0e8a29c7d33bdcc523092904619ee8b5a2df1b08fed15602dece9',
  'protocol-v0/t3-0':'a7dff975bf96b3cb6fb0436ae3c597db5543e6cb4cca5b9874f551f2e88f0b12',
  'protocol-v0/t3-1':'285a609615b623870c525616456a52c28ab698c7cf1679c1fa3be28dcf680fd8',
  'legacy-v46/t3-0':'0cbbaf9ab90346d0e06fb1413f62f8e834cd6d61010a48b52d3c6e2b2d8d3cbc',
  'legacy-v46/t3-1':'0cbbaf9ab90346d0e06fb1413f62f8e834cd6d61010a48b52d3c6e2b2d8d3cbc',
};
// Qualification reads one observed fingerprint and supplies its own expected value.
const observedKey=process.argv[2];
if(observedKey!==undefined)assert(Object.hasOwn(hashes,observedKey),'unknown catalog profile and T3 key');
for(const key of observedKey===undefined?Object.keys(hashes):[observedKey]) {
  const [profile,t3]=key.split('/t3-');
  const adapter=new DotBridgeAdapter({serverEnv:{DOT_BRIDGE_CATALOG_PROFILE:profile,DOT_BRIDGE_ENABLE_T3_TOOLS:t3}});
  try {
    await adapter.init();await adapter.reset();
    const response=await fetch(`http://127.0.0.1:${adapter.port}/${adapter.secret}/mcp`,{method:'POST',headers:{'content-type':'application/json',authorization:`Bearer ${adapter.token('W1')}`},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list',params:{}})});
    const reply=await response.json();assert.ok(!reply.error,JSON.stringify(reply.error));
    const tools=reply.result.tools;
    // Opt-in profiles advertise the optional worker evidence. Check its exact
    // shape, then compare every other field against the released digest.
    if(profile==='questions-v1'||profile==='protocol-v0') {
      const {properties,required}=tools.find(tool=>tool.name==='finish').inputSchema;
      for(const [field,schema] of Object.entries({
        runs:{type:'array',maxItems:8,items:{type:'object'},description:'Worker run receipts: command, exit_code, optional output_tail and source_pin. Set kind to check for an actual verification command, or source_validation for checkout validation alone.'},
        session:{type:'object'},
        run_limit:{type:'string',maxLength:1024},
      })) {
        assert.deepEqual(properties[field],schema,`${profile} finish evidence ${field}`);
        assert(!required.includes(field),`${profile} finish evidence ${field} must be optional`);
        delete properties[field];
      }
    }
    const hash=createHash('sha256').update(JSON.stringify(tools)).digest('hex');
    if(observedKey!==undefined)console.log(hash);
    else assert.equal(hash,hashes[key],`advertised catalog changed: ${key}`);
  } finally {await adapter.close();}
}
if(observedKey===undefined)console.log('PASS advertised tools/list SHA256 pinned for every catalog profile with T3 off/on');
