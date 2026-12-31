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
  'stable/t3-0':'3035199ce2a7902b111d19179698043a185e132cd01b5d38aff2c967f50c0d48',
  'stable/t3-1':'76b1402c63b8244700f9a65f8cecd4b1e30be2f9cdefd73b34cc73bd007bc7e3',
  'questions-v1/t3-0':'f2409bd9950164a873ec687720758a370b8eeed57afb6c9814e78c29a1c5fea5',
  'questions-v1/t3-1':'124fad9a75caf4a97884fab7775fb0f1f617264e341d9e07969f412a54d70fd4',
  'protocol-v0/t3-0':'5faa967310fd1f23a188621d64d3effdce85a81dc1cea7312c1a086f60bfbf96',
  'protocol-v0/t3-1':'b7abf082d934c473df4330a8aabce0ac72e50b6bb462de88bf9bb98cd29a73c3',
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
