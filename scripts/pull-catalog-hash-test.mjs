import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {DotBridgeAdapter} from './conformance/adapter-dot-bridge.mjs';
import {fetchForPublicHost} from '../src/test-support/public-host-fetch.mjs';
const fetch=fetchForPublicHost('dot-bridge.example.test');

// Pin the serialized advertised tools, including field order, descriptions and annotations.
// Modern catalogs advertise the 90-second T3 wait bound and the optional test-file selector; the frozen legacy hash stays unchanged.
const hashes={
  'stable/t3-0':'9d507e81438065405aa507a80ec31ab02851ed6ad8bc4f8027a226e4a0933283',
  'stable/t3-1':'1295012a35125dea25aae9aae2517149e50b11ad9608223cd828d97de2d00d4f',
  'questions-v1/t3-0':'3dbbeb2b27699bc1a514c5a620660ec9ed6d5bfa550f0267a357d1070d3eabef',
  'questions-v1/t3-1':'c0339539a1f3d96fd615b85ae7e22ac5d5fc895778d3a338405ea2cef33900bc',
  'protocol-v0/t3-0':'f9a6456fb0e7ec80bed28b985cab1b4585b645f1ed0111f5338e8cd5737486b5',
  'protocol-v0/t3-1':'a9f93e24d2c6f13a0e8211b01ebe4b472045012fc82b2c4a55cf776bf97efb44',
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
