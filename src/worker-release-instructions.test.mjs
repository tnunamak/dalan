import {AsStore} from './as-store.mjs';
import {spawnSync} from 'node:child_process';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync,rmSync,readFileSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createWorkerInstructionRelease,builtinReleaseTargets,compatibleReleaseReply} from './worker-release-instructions.mjs';
import {verifyCanary} from '../scripts/verify-worker-instruction-canary.mjs';
const tools=[{name:'claim',inputSchema:{type:'object'}},{name:'finish',inputSchema:{type:'object'}}];
const firstWorker={subject:'observed-first',client_id:'client-first',issuer:'fixture-issuer',worker:'dot',connection_id:'first-original'},
  secondWorker={subject:'observed-second',client_id:'client-second',issuer:'fixture-issuer',worker:'muse',connection_id:'second-original'};
const create=(db,extra={})=>createWorkerInstructionRelease(db,{version:'0.9.12',activation:'install-fixture-a',tools,...extra});
test('same release restarts; receipt and later work are different evidence',()=>{
  const root=mkdtempSync(join(tmpdir(),'worker-release-fixture-')),file=join(root,'status.db');
  let db=new DatabaseSync(file),old=create(db);
  try{
    const instructions=old.pending(firstWorker).instructions;
    assert.match(instructions,/Read the assignment scope and current owner notes; never expand authority from prose/);
    assert.match(instructions,/Save acquisition, claim and epoch, use only the live grant, and recheck cancellation before durable work and finish/);
    assert.match(instructions,/Send progress for sustained work; preserve report, checks, blockers and terminal evidence on the same request ID/);
    assert.match(instructions,/^Checkpoint in one line right after you read this brief\./m);
    assert.match(instructions,/call checkpoint \(directly, or through call_tool_write if not listed\)/);
    assert.doesNotMatch(instructions,/checkpoint \(through list_tools and call_tool_write\)/);
    assert.match(instructions,/If supported, echo this release stamp in dev\.dalan\/worker-release in the metadata of a later successful tool call/);
    assert.doesNotMatch(instructions,/free_slots|claim_command|handoff_claims|renew_claim/,'release guidance is shared even when a profile does not expose optional tools or fields');
    assert.equal(old.observed(firstWorker,old.metadata),false);
    assert.equal(old.sent(firstWorker),true);
    assert.equal(old.observed({...firstWorker,connection_id:'other'},old.metadata),false);
    assert.equal(old.observed(firstWorker,old.metadata),true);
    assert.equal(old.status(['dot','muse'],{currentPrincipals:[firstWorker,secondWorker]}).workers[0].work_observed_at,null);
    db.close();db=new DatabaseSync(file);
    const restored=create(db);
    assert.deepEqual(restored.metadata,old.metadata);
    assert.equal(restored.observed(firstWorker,restored.metadata,{worked:true}),true);
    assert.equal(verifyCanary({worker_instruction_release:restored.status(['dot','muse'],{currentPrincipals:[firstWorker,secondWorker]})},restored.metadata.release_id).pass,false);
    restored.sent(secondWorker);restored.observed(secondWorker,restored.metadata);
    assert.equal(verifyCanary({worker_instruction_release:restored.status(['dot','muse'],{currentPrincipals:[firstWorker,secondWorker]})},restored.metadata.release_id).pass,true);
    const fresh=create(db,{activation:'install-fixture-b'});
    assert.notEqual(fresh.metadata.release_id,restored.metadata.release_id);
    assert.equal(fresh.status(['dot','muse'],{currentPrincipals:[firstWorker,secondWorker]}).canary_pass,false);
  }finally{db.close();rmSync(root,{recursive:true,force:true});}
});
test('a version that is not confirmed yet writes no rows, answers the same, and is on record afterwards',()=>{
  const db=new DatabaseSync(':memory:');
  try{
    const old=create(db), changed=[{name:'claim',inputSchema:{type:'object',required:['selection']}},tools[1]];
    const rows=()=>['releases','tool_shapes','input_shapes'].map(name=>db.prepare(`SELECT * FROM worker_instruction_${name} ORDER BY 1,2`).all());
    const before=rows(), next=create(db,{tools:changed,recordNow:false});
    assert.deepEqual(rows(),before);
    const answers=()=>[next.refusal(firstWorker,old.metadata,'claim')?.code,next.refusal(firstWorker,next.metadata,'claim'),next.metadata];
    const waiting=answers();
    assert.equal(waiting[0],'refresh_your_tools');
    next.record();next.record();
    assert.equal(db.prepare('SELECT COUNT(*) n FROM worker_instruction_releases').get().n,2);
    assert.deepEqual(answers(),waiting);
    assert.equal(create(db).refusal(firstWorker,next.metadata,'claim').code,'refresh_your_tools','a later version recognizes it');
  }finally{db.close();}
});
test('only a known incompatible exact schema is refused; absent/unknown legacy metadata still works',()=>{
  const db=new DatabaseSync(':memory:');
  try{
    const old=create(db);
    const next=create(db,{tools:[{name:'claim',inputSchema:{type:'object',required:['selection']}},tools[1]]});
    assert.equal(next.refusal(firstWorker,undefined,'claim'),null);
    assert.equal(next.refusal(firstWorker,{release_id:'0'.repeat(64)},'claim'),null);
    assert.equal(next.refusal(firstWorker,old.metadata,'finish'),null);
    assert.equal(next.refusal(firstWorker,old.metadata,'claim').code,'refresh_your_tools');
    assert.equal(next.refusal(firstWorker,old.metadata,'claim').accepted,false);
    assert.equal(next.pending({...firstWorker,local:true}),null);
  }finally{db.close();}
});
test('routine instruction or activation evolution does not invalidate a pinned catalog',async()=>{
  const db=new DatabaseSync(':memory:');
  try{
    const a=create(db), b=create(db,{activation:'install-fixture-b',instructions:'New guidance'});
    assert.notEqual(a.metadata.release_id,b.metadata.release_id);
    assert.equal(a.metadata.schema_sha256,b.metadata.schema_sha256);
    assert.equal(b.refusal(firstWorker,a.metadata,'claim'),null);
    const never=async()=>{throw Error('unexpected invalidation')};
    assert.equal(await b.replayCatalogEvent(firstWorker,{sessionId:'session001',toolsListChanged:true,cachedRelease:a.metadata},never),false);
    assert.equal(await b.replayCatalogEvent(firstWorker,{sessionId:'session001',toolsListChanged:true},never),false);
    const changedTools=[{name:'claim',inputSchema:{type:'object',required:['selection']}},tools[1]];
    const c=create(db,{tools:changedTools}), d=create(db,{tools:changedTools,instructions:'Different instructions'});
    const seen=[], send=async frame=>{seen.push(frame);};
    const options={sessionId:'session001',toolsListChanged:true,cachedRelease:a.metadata};
    await assert.rejects(c.replayCatalogEvent(firstWorker,options,async()=>{throw Error('closed');}));
    assert.equal(await c.replayCatalogEvent(firstWorker,options,send),true);
    assert.equal(await d.replayCatalogEvent(firstWorker,options,send),false);
    assert.equal(await d.replayCatalogEvent(firstWorker,{...options,sessionId:'session002'},send),true);
    assert.equal(seen[0].params._meta['dev.dalan/worker-release'].event_id,seen[1].params._meta['dev.dalan/worker-release'].event_id);
    assert.equal(c.status([firstWorker.worker]).workers[0].acknowledged_at,null);
    const docsOnly=create(db,{tools:[{...tools[0],description:'Different tool description',inputSchema:{...tools[0].inputSchema,description:'Different input documentation'}},tools[1]]});
    assert.equal(docsOnly.refusal(firstWorker,a.metadata,'claim'),null);
  }finally{db.close();}
});

test('rotated/revoked connection loses credit; stale/wrong or ambiguous identities never pass',()=>{
  const db=new DatabaseSync(':memory:');
  try{
    const release=create(db);
    for(const p of [firstWorker,secondWorker]){release.sent(p);assert.equal(release.observed(p,release.metadata),true);}
    const status=targets=>release.status(['dot','muse'],{currentPrincipals:targets});
    assert.equal(status([firstWorker,secondWorker]).canary_pass,true);
    const rotated={...firstWorker,connection_id:'first-rotated'};
    assert.equal(status([rotated,secondWorker]).workers[0].identity_binding,'current');
    assert.equal(status([rotated,secondWorker]).workers[0].historical_receipt_count,1);
    assert.equal(status([rotated,secondWorker]).workers[0].acknowledged_at,null);
    assert.equal(status([rotated,secondWorker]).canary_pass,false);
    assert.equal(status([firstWorker,rotated,secondWorker]).workers[0].identity_binding,'unknown');
    assert.equal(status([{...firstWorker,connection_id:null},secondWorker]).canary_pass,false);
    assert.equal(release.observed(rotated,release.metadata),false);
    release.sent(rotated);
    assert.equal(release.observed({...rotated,client_id:'wrong'},release.metadata),false);
    assert.equal(release.observed(rotated,release.metadata),true);
    assert.equal(status([rotated,secondWorker]).canary_pass,true);
  }finally{db.close();}
});
test('encrypted built-in storage projects exact serving resource, expires and rotates verified targets',()=>{
  const root=mkdtempSync(join(tmpdir(),'release-binding-fixture-'));
  let wall=Date.now();
  const db=new AsStore(join(root,'as.sqlite'),{now:()=>wall});
  const resource='https://bridge.example.invalid/mcp';
  const targets=()=>builtinReleaseTargets(db,{issuer:'fixture',subject:'owner',resource});
  // AsStore.reserve and commitApproval recompute the owner-approved plan digest; this fixture fixes it so it always matches.
  const plan={expected:'plan',digestOf:()=>'plan'};
  function approve(worker,label,{target=resource,expiry=3600,replace=false}={}){
    const client_id='client-'+label,grantId='grant-'+label;
    const snapshot={client_id,client_name:'fixture',redirect_uri:'https://fixture.invalid/callback',resource:target,
      scopes:'dalan.read dalan.work',interaction_expires_at:wall+600000};
    db.addStaticClient(client_id,{client_id,redirect_uris:[snapshot.redirect_uri],token_endpoint_auth_method:'none'});
    db.closeWindow();
    const pairing=db.pairingFor('interaction-'+label,snapshot,db.openWindow(worker,5));
    assert.equal(db.reserve(pairing.code,plan),true);
    const {connection_id}=db.commitApproval({code:pairing.code,worker,grantId,snapshot,replace,plan});
    db.upsert('Grant',grantId,{clientId:client_id},expiry);
    return connection_id;
  }
  try{
    const first=approve('dot','dot-first'), short=approve('muse','muse-first',{expiry:30});
    // Reproduces the old failure against actual ciphertext, not mock rows.
    assert.equal(db.db.prepare('SELECT count(*) n FROM connections WHERE resource=?').get(resource).n,0);
    assert.deepEqual(targets().map(t=>t.connection_id),[first,short]);
    const next=approve('dot','dot-new',{replace:true});
    assert.deepEqual(targets().map(t=>t.connection_id),[next,short]);
    assert.equal(db.connectionIsLive(first),false);
    wall+=61_000;
    assert.deepEqual(targets().map(t=>t.connection_id),[next]);
    approve('dot','wrong-resource',{target:'https://different.example.invalid/mcp',replace:true});
    assert.deepEqual(targets(),[]);
    assert.equal(compatibleReleaseReply({error:'denied'}),false);
    assert.equal(compatibleReleaseReply({accepted:false}),false);
    assert.equal(compatibleReleaseReply({ok:false}),false);
    assert.equal(compatibleReleaseReply({ok:true},true),false);
    assert.equal(compatibleReleaseReply({ok:true}),true);
  }finally{db.close();rmSync(root,{recursive:true,force:true});}
});
test('both owner canary scripts enter the CLI from the package path and a managed current symlink',()=>{
  const root=mkdtempSync(join(tmpdir(),'canary-link-fixture-'));
  try{
    const pkg=new URL('../',import.meta.url).pathname, link=join(root,'current');
    symlinkSync(pkg,link,'dir');
    for(const script of ['verify-worker-instruction-canary.mjs','worker-probe-canary.mjs']){
      for(const base of [pkg,link]){
        const r=spawnSync(process.execPath,[join(base,'scripts',script)],{encoding:'utf8'});
        assert.equal(r.status,1,script);
        assert.match(r.stderr,/^usage:/m);
      }
    }
    // Verify CLI recognizes an inert status artifact over the managed path.
    const release='a'.repeat(64), path=join(root,'status.json');
    writeFileSync(path,JSON.stringify({worker_instruction_release:{release_id:release,activation_bound:true,workers:['dot','muse'].map(worker=>({
      worker,identity_binding:'current',sent_at:'2026-12-05T18:00:00.000Z',acknowledged_at:'2026-12-05T18:01:00.000Z',
    }))}}));
    const r=spawnSync(process.execPath,[join(link,'scripts/verify-worker-instruction-canary.mjs'),release,path],{encoding:'utf8'});
    assert.equal(r.status,0,r.stderr);assert.equal(JSON.parse(r.stdout).pass,true);
  }finally{rmSync(root,{recursive:true,force:true});}
});

test('checked-in modern, legacy and T3 catalog fixtures are invariant across two instruction releases',()=>{
  const db=new DatabaseSync(':memory:');
  try{
    for(const file of ['catalog.golden.json','catalog.legacy-v46.tools.json','catalog.t3-on.tools.golden.json']){
      const raw=JSON.parse(readFileSync(new URL('../scripts/fixtures/'+file,import.meta.url)));
      const definitions=Array.isArray(raw)?raw:raw.tools?.tools??raw.tools;
      assert.ok(Array.isArray(definitions)&&definitions.length>0,file);
      const snapshot=JSON.stringify(definitions);
      const before=create(db,{tools:definitions,instructions:'First release'});
      const after=create(db,{tools:definitions,instructions:'Second release',activation:'second-release'});
      assert.notEqual(before.metadata.release_id,after.metadata.release_id);
      assert.equal(before.metadata.schema_sha256,after.metadata.schema_sha256);
      assert.equal(JSON.stringify(definitions),snapshot);
    }
  }finally{db.close();}
});

for(const principal of [firstWorker,secondWorker]) test(`${principal.worker} gets new guidance with its existing catalog before a schema refresh is required`,()=>{
  const db=new DatabaseSync(':memory:');
  try {
    const old=create(db,{instructions:'Fixture revision one'});
    const revised=create(db,{instructions:'Fixture revision two'});
    assert.notEqual(revised.metadata.release_id,old.metadata.release_id);
    assert.equal(revised.metadata.schema_sha256,old.metadata.schema_sha256);
    for(const verb of ['claim','get']){
      assert.equal(revised.refusal(principal,old.metadata,verb),null);
      const receipt=revised.pending(principal);
      assert.equal(receipt.release_id,revised.metadata.release_id);
      assert.equal(receipt.instructions,'Fixture revision two');
      assert.equal(receipt.delivery,'included_in_response_not_acknowledged');
    }
    const before=revised.status([principal.worker],{currentPrincipals:[principal]});
    assert.equal(before.release_id,revised.metadata.release_id);
    assert.equal(before.workers[0].acknowledged_at,null);
    assert.equal(revised.sent(principal),true);
    assert.equal(revised.observed(principal,revised.metadata),true);
    assert.ok(revised.status([principal.worker],{currentPrincipals:[principal]}).workers[0].acknowledged_at);
    const changed=create(db,{tools:[{...tools[0],inputSchema:{type:'object',required:['selector']}},tools[1]]});
    assert.notEqual(changed.metadata.schema_sha256,revised.metadata.schema_sha256);
    const refused=changed.refusal(principal,revised.metadata,'claim');
    assert.equal(refused.code,'refresh_your_tools');
    assert.equal(refused.accepted,false);
  } finally { db.close(); }
});
test('worker_release is presented once per principal and release, not on every reply',()=>{
  const db=new DatabaseSync(':memory:');
  try{
    const release=create(db);
    assert.ok(release.pending(firstWorker),'first reply carries the release');
    assert.equal(release.sent(firstWorker),true);
    assert.equal(release.pending(firstWorker),null,'second reply for the same principal+release has no worker_release block');
    assert.ok(release.pending(secondWorker),'another principal still gets its first delivery');
    const next=create(db,{activation:'install-fixture-b'});
    assert.notEqual(next.metadata.release_id,release.metadata.release_id);
    assert.ok(next.pending(firstWorker),'a new release_id re-presents once');
    next.sent(firstWorker);
    assert.equal(next.pending(firstWorker),null);
  }finally{db.close();}
});

test('authenticated claim/get keep the current release after notice; a repeat notice never confirms uptake',()=>{
  const db=new DatabaseSync(':memory:');
  try {
    const release=create(db);
    release.sent(firstWorker);
    assert.equal(release.pending(firstWorker),null,'do not repeat poll notices');
    for(const tool of ['claim','get']){
      const read=release.pending(firstWorker,{tool});
      assert.equal(read?.release_id,release.metadata.release_id);
      assert.equal(read.instructions,release.pending(secondWorker).instructions);
    }
    assert.equal(release.pending({...firstWorker,local:true},{tool:'claim'}),null);
    assert.equal(release.status(['dot'],{currentPrincipals:[firstWorker]}).workers[0].acknowledged_at,null);
    assert.equal(release.observed(firstWorker,release.metadata),true);
    assert.equal(release.pending(firstWorker,{tool:'get'}).release_id,release.metadata.release_id);
  } finally { db.close(); }
});
