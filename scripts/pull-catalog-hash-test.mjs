import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {DotBridgeAdapter} from './conformance/adapter-dot-bridge.mjs';
import {fetchForPublicHost} from '../src/test-support/public-host-fetch.mjs';
const fetch=fetchForPublicHost('dot-bridge.example.test');

// Pin the serialized advertised tools, including field order, descriptions and annotations.
// Modern catalogs advertise the 90-second T3 wait bound and the optional test-file selector; the frozen legacy hash stays unchanged.
// The stable and questions-v1 pins include the direct checkpoint tool and the release text that points to it.
// The questions-v1 and protocol-v0 pins include the parked-question wording of the ask and consume tools (678b3aea).
// The stable, questions-v1 and protocol-v0 pins include progress's optional expected_end argument and its sentence (R-19b/c/d).
const hashes={
  'stable/t3-0':'386c4475945031ec48da3ca0706c66b2f1784446e8a87f578ff1e9957a706a74',
  'stable/t3-1':'127546e16c12811d77129fb817dbbeb1d7d5d7f948996c4e806af2a4edb4e0e6',
  'questions-v1/t3-0':'adfb39d7e829db96e56ab64dc7fd18d3ae103a25ea55aac2c6914053c61df30e',
  'questions-v1/t3-1':'067c20978848af327ecdad5c39d049fa9a103f10aca933b232cf4c1ae796a053',
  'protocol-v0/t3-0':'7aa779de45cc1940c39895296575b69c794e349be39c3a1bf2d0f00530e93d3d',
  'protocol-v0/t3-1':'be53b8094f1bc327f9728a89612c821fc47d3874c22f9835e0c3e661a79bbad4',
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
