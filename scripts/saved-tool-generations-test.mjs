import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {createSavedTools} from '../src/saved-tools.mjs';
import {createLentTools} from '../src/lent-tools.mjs';
import {createToolRegistry} from '../src/tool-registry.mjs';
import {Store} from '../src/store.mjs';

const name='fixture_snapshot', worker='dot', original='req_fixture_saved_original', next='req_fixture_saved_new';
const sentinel='inert fixture text';
const spec=(text=sentinel,saved_limits)=>({name,description:'Inert snapshot fixture',class:'read',
  handler:{kind:'snapshot_read',archive:'test-fixture',files:[{path:'sentinel.txt',text,sha256:createHash('sha256').update(text).digest('hex')}]},
  ...(saved_limits?{saved_limits}:{})});
function setup(t,{lent={},environments={}}={}) {
  const configDir=fs.mkdtempSync(path.join(os.tmpdir(),'saved-grant-fixture-'));
  const s=new Store(':memory:');
  t.after(()=>{s.db.close();fs.rmSync(configDir,{recursive:true,force:true});});
  let now=Date.now();
  const saved=createSavedTools({configDir});
  const tools=createLentTools({store:s,lent,environments,now:()=>now});
  const registry=createToolRegistry({store:s,handlers:tools.handlers,now:()=>now,savedCurrent:saved.current});
  const list=()=>registry.listTools(worker).tools;
  const submit=request_id=>s.submit({schema_version:1,request_id,brief:'inert',execution_scope:'read-only',inputs:[],expected_output:'findings'},{mode:'none'},null,'owner');
  const claim=id=>s.claim(id,'fixture','local-principal',8);
  const prepare=async requestId=>{
    const [picked]=saved.resolve([name],{worker,nowMs:now});
    const prepared=await tools.prepareAttach(registry,[picked.tool],{requestId,worker,savedGenerations:new Map([[name,picked.generation]])});
    return {prepared,expiries:{[name]:picked.expires_at}};
  };
  const commit=(requestId,{prepared,expiries})=>tools.commitAttach(registry,prepared,{requestId,worker,expiries,savedCurrent:(n,g)=>saved.current(n,g,now)});
  const replace=(definition,withdraw=n=>{if(registry.getTool(n)) registry.remove(n);})=>saved.replace(definition,{
    validate:d=>tools.prepareAttach(registry,[d],{requestId:'saved-tool-validation',worker:'saved',validateOnly:true}),withdraw});
  const read=(claim,schema_hash=list()[0]?.schema_hash,p='sentinel.txt')=>registry.callTool({worker,tool:name,class:'read',args:{claim_id:claim.claim_id,action:'read',path:p},schema_hash,context:{subject:'local-principal'}});
  return {s,saved,registry,list,submit,claim,prepare,commit,replace,read,time:t=>{now=t;},now:()=>now};
}

test('validation and interrupted writes leave the original attached grant active',async t=>{
  const f=setup(t);
  f.saved.save(spec());
  f.submit(original); f.commit(original,await f.prepare(original));
  const c=f.claim(original), hash=f.list()[0].schema_hash;
  const invalid=spec(); invalid.handler.files[0].sha256='0'.repeat(64);
  let withdrew=false;
  await assert.rejects(()=>f.replace(invalid,()=>{withdrew=true;}),/matching SHA-256/);
  assert.equal(withdrew,false);
  const rename=fs.renameSync;
  const breakRename=t.mock.method(fs,'renameSync',(a,b)=>String(a).endsWith('.tmp') ? (()=>{throw new Error('fixture rename failure');})() : rename(a,b));
  await assert.rejects(()=>f.replace(spec('different'),()=>{withdrew=true;}),/fixture rename failure/);
  breakRename.mock.restore();
  const sync=fs.fsyncSync;
  let fired=false;
  const breakCommit=t.mock.method(fs,'fsyncSync',fd=>{
    if(!fired&&fs.fstatSync(fd).isDirectory()){fired=true;throw new Error('fixture commit failure');}
    return sync(fd);
  });
  await assert.rejects(()=>f.replace(spec('different'),()=>{withdrew=true;}),/fixture commit failure/);
  breakCommit.mock.restore();
  assert.equal(withdrew,false);
  assert.equal(f.list()[0].schema_hash,hash);
  const result=await f.read(c,hash);
  assert.match(JSON.stringify(result),/inert fixture text/);
});

test('saved generation changes fence queued grants, running-grant calls and pending attachments before database cleanup',async t=>{
  const f=setup(t);
  f.saved.save(spec());
  const stale=await f.prepare(next);
  f.submit(original); f.commit(original,await f.prepare(original));
  assert.equal(f.list().length,1,'queued job had the saved grant');
  await f.replace(spec(),()=>{});
  assert.equal(f.list().length,0,'even an identical re-save invalidates the queued grant');
  const c=f.claim(original);
  await assert.rejects(()=>f.read(c,undefined,'PRIVATE-SENTINEL'),e=>e.code==='tool_unavailable'&&!e.message.includes('PRIVATE-SENTINEL'));
  assert.throws(()=>f.commit(next,stale),/saved tool changed/);
  f.registry.remove(name);
  f.submit(next); f.commit(next,await f.prepare(next));
  const c2=f.claim(next);
  const hash=f.list()[0].schema_hash;
  await assert.doesNotReject(()=>f.read(c2,hash));
  await f.replace(spec('changed'),()=>{
    assert.equal(f.list().length,0,'running job authority is already revoked at successful publication');
    f.registry.remove(name);
  });
  await assert.rejects(()=>f.read(c2,hash),{code:'tool_unavailable'});
});

test('expired, unsaved, tampered and job-ended attachments are unavailable without exposing arguments',async t=>{
  const f=setup(t);
  const early=f.now(), expires_at=new Date(early+3600_000).toISOString();
  f.saved.save(spec(sentinel,{expires_at}));
  f.submit(original); f.commit(original,await f.prepare(original)); const c=f.claim(original);
  const hash=f.list()[0].schema_hash;
  f.time(Date.parse(expires_at));
  await assert.rejects(()=>f.read(c,hash),{code:'tool_unavailable'});
  f.time(early);
  const filename=path.join(f.saved.dir,name+'.json'), bytes=fs.readFileSync(filename);
  fs.writeFileSync(filename,Buffer.concat([bytes,Buffer.from('\n')]));
  await assert.rejects(()=>f.read(c,hash),{code:'tool_unavailable'});
  fs.writeFileSync(filename,bytes);
  await assert.doesNotReject(()=>f.read(c,hash));
  f.s.cancel(original,'fixture ended');
  assert.equal(f.registry.getTool(name),null,'existing one-job-end retirement still applies');
  f.submit(next); f.commit(next,await f.prepare(next)); const c2=f.claim(next);
  const hash2=f.list()[0].schema_hash;
  f.saved.unsave(name);
  await assert.rejects(()=>f.read(c2,hash2,'PRIVATE-SENTINEL'),e=>e.code==='tool_unavailable'&&!e.message.includes('PRIVATE-SENTINEL'));
});


test('a queued command grant is rechecked after preparation without running a command',async t=>{
  let launchGuard;
  const lent={systemd:{available:async()=>true},start:({stillCurrent})=>{
    launchGuard=stillCurrent;
    return {run_id:'0000000000000001',state:'queued'};
  }};
  const f=setup(t,{lent,environments:{hasEnvironment:()=>true}});
  const command={name,description:'Inert saved fixture',class:'write',
    inputSchema:{type:'object',properties:{},additionalProperties:false},
    handler:{kind:'command',argv:['fixture-never-executed']}};
  f.saved.save(command);
  f.submit(original); f.commit(original,await f.prepare(original)); f.claim(original);
  const call=await f.registry.callTool({worker,tool:name,class:'write',args:{},
    schema_hash:f.list().find(row=>row.name===name).schema_hash,idempotency_key:'queued-fixture'});
  assert.equal(call.result.state,'queued');
  assert.equal(launchGuard(),true);
  await f.replace(command,()=>{});
  assert.equal(launchGuard(),false,'pending start may not run under the old generation');
});

for(const [operation,suffix] of [['replace','.tmp'],['replace','.previous'],['unsave','.removed']]){
  test(`committed ${operation} withdraws old attachments despite ${suffix} cleanup failure`,async t=>{
    const f=setup(t);
    f.saved.save(spec());
    f.submit(original);
    // This attachment predates the generation fence, so it remains callable until
    // the route performs its existing registry withdrawal.
    const prepared=await createLentTools({store:f.s}).prepareAttach(f.registry,[spec()],{requestId:original,worker});
    f.commit(original,{prepared,expiries:{}});
    const c=f.claim(original),hash=f.list()[0].schema_hash;
    assert.equal(f.registry.getTool(name).handler.saved_generation,undefined);
    await assert.doesNotReject(()=>f.read(c,hash));
    let cleaned=0,withdrawals=0;
    const rm=fs.rmSync;
    const denied=t.mock.method(fs,'rmSync',(target,opts)=>{
      if(path.dirname(String(target))===f.saved.dir&&String(target).endsWith(suffix)){
        cleaned++;
        throw Object.assign(Error('fixture optional cleanup denied'),{code:'EACCES'});
      }
      return rm(target,opts);
    });
    const withdraw=n=>{assert.equal(n,name);withdrawals++;f.registry.remove(n);return [n];};
    try{
      const output=operation==='replace'
        ?await f.replace(spec('new exact fixture'),withdraw)
        :(()=>{const removed=f.saved.unsave(name);withdraw(removed.name);return removed;})();
      assert.equal(output.name,name);
      assert.equal(withdrawals,1);
      assert.equal(cleaned,1);
      assert.deepEqual(f.saved.names(),operation==='replace'?[name]:[]);
      assert.equal(f.saved.read(name)?.handler.files[0].text,operation==='replace'?'new exact fixture':undefined);
      await assert.rejects(()=>f.read(c,hash),{code:'tool_unavailable'});
    }finally{denied.mock.restore();}
  });
}
