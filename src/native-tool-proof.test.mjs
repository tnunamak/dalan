import assert from 'node:assert/strict';
import { test } from 'node:test';
import {createToolProof,matchesPublicTools} from './native-tool-proof.mjs';

const route={id:'fixture-worker',realm:'public-fixture',generation:1,adapterRevision:'adapter-fixture',catalogRevision:'catalog-fixture'};
const search='web_search', fetch='web_fetch', both=[search,fetch];
test('plain jobs need no proof; the production-shaped issuerless record cannot verify a declared tool',async()=>{
  const p=createToolProof();
  assert.equal(matchesPublicTools([],p,route,[]),true);
  assert.equal(matchesPublicTools([search],p,route,both),false);
  assert.equal((await p.observe(route,search,both)).state,'unverified');
  assert.equal(p.state(route,fetch,[search]).state,'undeclared');
});

test('a fixture witness is bounded, exact-route, specific to the tool and not restored by a declaration',async()=>{
  let tick=10;
  const p=createToolProof({now:()=>tick,ttlMs:20,nonce:()=>`fixture-${tick}`,issuer:async c=>({...c,markerVerified:true,origin:'synthetic'})});
  const result=await p.observe(route,search,both);
  assert.equal(result.state,'verified_until');assert.equal(result.until,30);
  assert.equal(p.state({...route,generation:2},search,both).state,'unverified');
  assert.equal(matchesPublicTools(both,p,route,both),false);
  await p.observe(route,fetch,both);
  assert.equal(matchesPublicTools(both,p,route,both),true);
  assert.equal(createToolProof().state(route,search,both).state,'unverified');
  tick=30;
  assert.equal(matchesPublicTools(both,p,route,both),false);
});

test('later exact proof is not overwritten by late observations or cooled down by stale faults',async()=>{
  let now=10, completeFirst, count=0;
  const p=createToolProof({now:()=>now,ttlMs:100,nonce:()=>`fixture-${count}`,issuer:async c=>{
    const answer={...c,markerVerified:true,origin:'synthetic'};
    if(++count===1)return new Promise(resolve=>{completeFirst=()=>resolve(answer);});
    return answer;
  }});
  const old=p.observe(route,search,both);
  ++now;
  const newer=await p.observe(route,search,both);
  completeFirst();
  await old;
  assert.equal(p.state(route,search,both).sequence,newer.sequence);
  assert.equal(p.invalidate(route,search,newer.sequence-1,10),false);
  assert.equal(p.invalidate(route,search,newer.sequence,10),true);
  assert.equal(p.invalidate(route,search,newer.sequence,10),false);
  assert.equal(p.state(route,search,both).state,'cooldown');
  assert.equal(p.state(route,fetch,both).state,'unverified');
});
