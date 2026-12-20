import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {DotBridgeAdapter} from './conformance/adapter-dot-bridge.mjs';
import {fetchForPublicHost} from '../src/test-support/public-host-fetch.mjs';
const fetch=fetchForPublicHost('dot-bridge.example.test');

// Pin the serialized advertised tools, including field order, descriptions and annotations.
// Modern catalogs advertise the 90-second T3 wait bound and the optional test-file selector; the frozen legacy hash stays unchanged.
// The stable and questions-v1 pins include the direct checkpoint tool and the release text that points to it.
// The questions-v1 and protocol-v0 pins include the parked-question wording of the ask and consume tools (678b3aea).
const hashes={
  'stable/t3-0':'c0fd42f47cb7145464dc308d16693646f464f265403863a2c605364e8a2d417b',
  'stable/t3-1':'28e3285a4657e541572ae4c4f04fb578606f1289d5a79b1732529ce7d393e021',
  'questions-v1/t3-0':'435841073a2721b02876be0257db8091a5d426970456f30694e958a27c9615f7',
  'questions-v1/t3-1':'eef936855c1935bfd7eb6f6726d8908a0f9e669605be77e2d5190093e2b7183c',
  'protocol-v0/t3-0':'dbe3f15b8e2644d7a42c4bab47e31065892b7db3abf598684840e3dd329d7ea9',
  'protocol-v0/t3-1':'62fea32d934a08538b6513928282f52d6de10e643fae3a3f410428a044549e74',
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
        usage:{type:'object',description:'Optional: what this job cost you, as you measured it: model, input_tokens, output_tokens, cost_usd, wall_ms. Lets the owner compare cost per accepted result.'},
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
