import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn,spawnSync} from 'node:child_process';
import {sign,randomUUID} from 'node:crypto';
import {Store} from '../src/store.mjs';
import {parseWorkers} from '../src/workers.mjs';
import {routingPolicy} from '../src/pull-queue.mjs';
import {fixtureEnv} from '../src/test-support/fixture-env.mjs';
import {DotBridgeAdapter} from './conformance/adapter-dot-bridge.mjs';
import {w1Live} from '../src/w1-chooser.mjs';

const root=fs.mkdtempSync(path.join(os.homedir(),'.tmp','pull-queue-'));
const profile=parseWorkers({workers:{alpha:{unmediated_effects:false,repos:['acme/repo']},beta:{unmediated_effects:false,repos:['acme/repo']},stranger:{unmediated_effects:false,repos:[]}},default_execution:'worker'},{builtin:true});
const assignment=id=>({schema_version:1,request_id:id,brief:'Inspect the supplied text.',inputs:[],expected_output:'One report.',execution_scope:'read-only',valid_until:new Date(Date.now()+3600000).toISOString()});
const policy={version:1,allowed_workers:['alpha','beta'],fan_out:1};
const options={delivery:{mode:'none'},environmentId:'',execution:'worker',review:false,priority:'normal',meta:null,consumer:'owner-digest'};
const owner=randomUUID();
let store;
const put=(id,extra={},opts=options)=>{const payload={...assignment(id),...extra};return store.pullQueue.submit(payload,payload,opts,routingPolicy(policy,payload),{},owner);};
const admit=(worker,payload)=>{for(const input of payload.inputs)if(input.github_repo&&!profile.allowsRepo(worker,input.github_repo))throw new Error('repository denied');};
const acquire=(id,worker='alpha',extra={})=>store.pullQueue.acquire(id,{worker,subject:worker,connectionId:null,claimant:worker,acquisitionId:'acq_'+worker,capacity:50,preflight:null,admit,...extra});
const count=()=>store.db.prepare('SELECT count(*) n FROM assignments').get().n;
try {
  store=new Store(path.join(root,'store.db'),{workers:profile,capacity:50,destinationProfile:()=>profile});
  {
    const isolated=new Store(path.join(root,'policy-frozen.db'),{workers:profile,destinationProfile:()=>profile,
      readOwnerVerificationConfig:()=>({}),capacity:50});
    try {
      const request=id=>({...assignment(id),inputs:[{github_repo:'acme/repo',base_sha:'a'.repeat(40)}]});
      const putPolicy=(payload,dryRun=false)=>isolated.pullQueue.submit(payload,payload,options,routingPolicy(policy,payload),{},owner,{dryRun});
      const rejected={...request('req_policy_unapproved'),required_acceptance_checks:['unit']};
      assert.throws(()=>putPolicy(rejected,true),{code:'acceptance_check_not_authorized'});
      assert.throws(()=>putPolicy(rejected),{code:'acceptance_check_not_authorized'});
      assert.equal(isolated.pullQueue.row(rejected.request_id),undefined);
      const legacy={...request('req_legacy_gate'),required_acceptance_checks:['unit']};
      // Seed the row as old submitters could: before the gate had run.
      const gate=isolated.verificationRequirements;
      try { isolated.verificationRequirements=()=>null;putPolicy(legacy); }
      finally { isolated.verificationRequirements=gate; }
      // A row written before the gate has no snapshot key at all. The immutability
      // trigger is lifted only to write that historical shape, then restored.
      const trigger=isolated.db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='policy_work_intent_immutable'").get().sql;
      isolated.db.exec('DROP TRIGGER policy_work_intent_immutable');
      try { isolated.db.prepare("UPDATE policy_work_orders SET options=json_remove(options,'$.acceptedFrozenRequirements') WHERE request_id=?").run(legacy.request_id); }
      finally { isolated.db.exec(trigger); }
      const prior=isolated.pullQueue.row(legacy.request_id);
      assert.throws(()=>putPolicy(legacy,true),{code:'acceptance_check_not_authorized'});
      assert.throws(()=>putPolicy(legacy),{code:'acceptance_check_not_authorized'});
      assert.throws(()=>isolated.pullQueue.acquire(legacy.request_id,{worker:'alpha',subject:'alpha',connectionId:null,
        claimant:'alpha',acquisitionId:'legacy-unapproved',capacity:50,preflight:null,admit}),
        {code:'acceptance_check_not_authorized'});
      assert.deepEqual(isolated.pullQueue.row(legacy.request_id),prior);
      assert.equal(isolated.hasAssignment(legacy.request_id),false);

      const good=request('req_policy_unplanned');
      const preview=putPolicy(good,true);
      assert.equal(preview.verdict,'admissible');
      assert.equal(preview.stored,false);
      assert.equal(isolated.pullQueue.row(good.request_id),undefined);
      assert.equal(isolated.hasAssignment(good.request_id),false);
      const admitted=putPolicy(good);
      assert.equal(admitted.status,'queued');
      assert.equal(putPolicy(good).work_order_id,admitted.work_order_id);
      assert.equal(isolated.pullQueue.project(isolated.pullQueue.row(good.request_id)).acceptedFrozenRequirements,undefined);
      const grant=isolated.pullQueue.acquire(good.request_id,{worker:'alpha',subject:'alpha',connectionId:null,
        claimant:'alpha',acquisitionId:'policy-unplanned',capacity:50,preflight:null,admit});
      assert.ok(grant.claim_id);
      assert.equal(isolated.db.prepare('SELECT fields FROM frozen_requirements WHERE request_id=?').get(good.request_id),undefined);
    } finally {isolated.db.close();}
  }
  for(const failure of ['removed','revoked']) {
    const live={alpha:[randomUUID()],beta:[randomUUID()]};
    const connections={alpha:live.alpha[0],beta:live.beta[0]},owner=randomUUID();
    const profile=parseWorkers({workers:{alpha:{unmediated_effects:false},beta:{unmediated_effects:false}},default_execution:'worker'},{builtin:true,builtinConnectionIds:worker=>live[worker]??[]});
    let now=Date.now();
    const store=new Store(path.join(root,'manual-'+failure+'.db'),{workers:profile,destinationProfile:()=>profile,connectionIsLive:id=>Object.values(live).flat().includes(id),now:()=>now});
    const admit=worker=>{if(!profile.workers.has(worker)||!live[worker]?.length)throw new Error('worker unavailable');};
    const options={delivery:{mode:'none'},environmentId:'',execution:'worker',review:false,priority:'normal',meta:null,consumer:'owner-digest'};
    const create=(id,allowed)=>{
      const payload={schema_version:1,request_id:id,brief:'Read supplied text.',inputs:[],execution_scope:'read-only',expected_output:'One report.'};
      const routing=routingPolicy({version:1,allowed_workers:allowed,deadline_at:new Date(now+3600000).toISOString()},payload);
      return store.pullQueue.submit(payload,payload,options,routing,{},owner);
    };
    const acquire=(id,worker)=>store.pullQueue.acquire(id,{worker,subject:worker,connectionId:connections[worker],claimant:worker,acquisitionId:randomUUID(),capacity:10,leaseMs:1000,admit});
    try {
      const original='req_'+randomUUID(),replacement='req_'+randomUUID();create(original,['alpha','beta']);
      const first=acquire(original,'alpha');
      if(failure==='removed')profile.workers.delete('alpha');
      live.alpha=[];now+=1001;
      // A removed worker no longer declares unmediated_effects, so its quiet job is held, not freed (v3 Amendment 6).
      if(failure==='removed') assert.deepEqual(store.sweepStaleLeases().held,[original]);
      else assert.ok(store.sweepStaleLeases().includes(original));
      assert.ok(!store.pullQueue.list('beta',admit).items.some(item=>item.request_id===original),'lease expiry must not reallocate the acquired v1 order');
      assert.throws(()=>acquire(original,'beta'),/work order already acquired/);
      store.owner(original,owner);store.cancel(original,'Owner replaces unavailable worker');
      assert.throws(()=>store.progress(original,first.claim_id,'Late progress','alpha',false,'alpha',null,null,connections.alpha),/invalid claim/);
      assert.throws(()=>store.finish(original,first.claim_id,'completed','Late','Late','alpha',null,'alpha',null,null,connections.alpha),/invalid claim/);
      create(replacement,['beta']);store.owner(replacement,owner);
      assert.ok(store.pullQueue.list('beta',admit).items.some(item=>item.request_id===replacement));
      const second=acquire(replacement,'beta');
      store.finish(replacement,second.claim_id,'completed','Read supplied text','Read supplied text','beta',null,'beta',null,null,connections.beta);
      assert.equal(store.get(original).status,'cancelled');assert.equal(store.get(original).report,null);
      assert.equal(store.get(replacement).status,'finished');
      store.decide(replacement,'accepted');assert.equal(store.ownerInbox(replacement).decision,'accepted');
      assert.equal(store.db.prepare('SELECT count(*) n FROM reports').get().n,1);
      console.log(`PASS ${failure} holder: owner cancels old order; fresh beta order completes once; old grant denied`);
    } finally {store.db.close();}
  }
  put('req_pull_basic');assert.equal(count(),0);
  assert.equal(store.pullQueue.list('stranger',admit).items.length,0);
  assert.throws(()=>store.pullQueue.get('req_pull_basic','stranger',admit),/assignment not found/);
  assert.throws(()=>acquire('req_pull_basic','stranger'),/assignment not found/);
  store.owner('req_pull_basic',owner);assert.throws(()=>store.owner('req_pull_basic','wrong'),/invalid owner/);
  assert.equal(store.get('req_pull_basic').status,'queued');
  const grant=acquire('req_pull_basic');assert.ok(grant.claim_id);assert.equal(grant.child_request_id,'req_pull_basic');
  assert.equal(store.get('req_pull_basic').target_worker,'alpha');assert.equal(store.get('req_pull_basic').work_order_id,grant.work_order_id);
  assert.equal(acquire('req_pull_basic').claim_id,grant.claim_id);
  assert.throws(()=>acquire('req_pull_basic','alpha',{claimant:'changed'}),/conflict/);
  assert.throws(()=>acquire('req_pull_basic','alpha',{leaseMs:5}),/conflict/);
  assert.throws(()=>acquire('req_pull_basic','beta'),/already acquired/);
  store.owner('req_pull_basic',owner);
  store.finish('req_pull_basic',grant.claim_id,'completed','Inspected.','Inspected.','alpha',null,'alpha');
  assert.throws(()=>acquire('req_pull_basic'),/invalid claim|finished|active|lease/);
  assert.equal(store.get('req_pull_basic').report.summary,'Inspected.');
  store.decide('req_pull_basic','accepted');
  assert.equal(store.ownerInbox('req_pull_basic').decision,'accepted');
  assert.equal(store.get('req_pull_basic').work_order_id,grant.work_order_id);
  assert.throws(()=>store.submit(assignment('req_pull_basic'),{mode:'none'},'',owner),/reserved/);
  put('req_pull_rollback');const before=count(),original=store.claimInTransaction;
  store.claimInTransaction=()=>{throw new Error('injected after child insertion');};
  assert.throws(()=>acquire('req_pull_rollback'),/injected/);store.claimInTransaction=original;
  assert.equal(count(),before);assert.equal(store.pullQueue.row('req_pull_rollback').state,'queued');
  assert.throws(()=>acquire('req_pull_rollback','alpha',{capacity:0}),/capacity_full/);assert.equal(count(),before);
  const originalUpdate=store.db.prepare.bind(store.db);
  store.db.prepare=sql=>sql.startsWith('UPDATE policy_work_orders SET state=')?{run(){throw new Error('injected before slot receipt');}}:originalUpdate(sql);
  assert.throws(()=>acquire('req_pull_rollback'),/injected/);store.db.prepare=originalUpdate;
  assert.equal(count(),before);assert.equal(store.db.prepare('SELECT count(*) n FROM claims WHERE request_id=?').get('req_pull_rollback').n,0);
  // Done with it: with the W1 chooser on, a still-waiting older order would rightly hold the younger orders below behind it.
  store.cancel('req_pull_rollback','rollback checks done');
  // Kill a real writer with uncommitted child/claim/parent changes. Reopening
  // SQLite must recover the entire transaction, including its winner binding.
  const crashFile=path.join(root,'crash.mjs');
  fs.writeFileSync(crashFile,`import {Store} from ${JSON.stringify(new URL('../src/store.mjs',import.meta.url).href)};import {parseWorkers} from ${JSON.stringify(new URL('../src/workers.mjs',import.meta.url).href)};const mode=process.argv[2],id=process.argv[3],profile=parseWorkers({workers:{alpha:{unmediated_effects:false},beta:{unmediated_effects:false}}},{builtin:true}),s=new Store(${JSON.stringify(path.join(root,'store.db'))},{workers:profile,destinationProfile:()=>profile});const kill=()=>process.kill(process.pid,'SIGKILL');if(mode==='child'){const submit=s.submitInTransaction.bind(s);s.submitInTransaction=(...args)=>{submit(...args);kill();};}if(mode==='parent'){const prepare=s.db.prepare.bind(s.db);s.db.prepare=sql=>{const stmt=prepare(sql);return sql.startsWith("UPDATE policy_work_orders SET state='acquired'")?{run(...args){stmt.run(...args);kill();}}:stmt;};}s.pullQueue.acquire(id,{worker:'alpha',subject:'alpha',connectionId:null,claimant:'alpha',acquisitionId:'acq_alpha',capacity:50,preflight:null,admit:()=>{}});if(mode==='committed')kill();`);
  for(const mode of ['child','parent','committed']) {
    const id='req_pull_crash_'+mode;put(id);
    const child=spawnSync(process.execPath,[crashFile,mode,id],{timeout:10000});assert.equal(child.signal,'SIGKILL',child.stderr?.toString());
    store.settlement.drain();store.db.close();store=new Store(path.join(root,'store.db'),{workers:profile,capacity:50,destinationProfile:()=>profile});
    const row=store.pullQueue.row(id);
    if(mode==='committed') {
      const receipt=JSON.parse(row.receipt),retry=acquire(id);
      assert.equal(retry.duplicate,true);assert.equal(retry.claim_id,receipt.claim_id);
      assert.equal(retry.child_request_id,receipt.child_request_id);
    } else {
      assert.equal(row.state,'queued');assert.equal(row.child_request_id,null);
      assert.equal(store.hasAssignment(id),false);
      assert.equal(store.db.prepare('SELECT count(*) n FROM claims WHERE request_id=?').get(id).n,0);
      assert.ok(acquire(id,'beta').claim_id);
    }
    assert.equal(store.db.prepare('SELECT count(*) n FROM assignments WHERE request_id=?').get(id).n,1);
  }
  put('req_pull_cancel');store.cancel('req_pull_cancel','owner stopped');assert.throws(()=>acquire('req_pull_cancel'),/cancelled/);
  put('req_pull_repo',{inputs:[{github_repo:'acme/repo',base_sha:'a'.repeat(40)}]});
  profile.workers.get('alpha').repos=[];
  assert.ok(!store.pullQueue.list('alpha',admit).items.some(item=>item.request_id==='req_pull_repo'));
  assert.throws(()=>store.pullQueue.get('req_pull_repo','alpha',admit),/not found/);
  assert.throws(()=>acquire('req_pull_repo'),/repository denied/);profile.workers.get('alpha').repos=['acme/repo'];
  for(let i=0;i<105;i++)put(`req_pull_page_${String(i).padStart(3,'0')}`,{}, {...options,priority:i===0?'background':'normal'});
  let page=store.pullQueue.list('alpha',admit),all=[...page.items];assert.equal(page.items.length,50);assert.ok(page.next_page_request_id);
  assert.throws(()=>store.pullQueue.list('beta',admit,page.next_page_request_id),/not found/);
  assert.throws(()=>store.pullQueue.list('alpha',admit,page.next_page_request_id.slice(0,-3)+'bad'),/not found/);
  put('req_pull_late_page');
  while(page.next_page_request_id){page=store.pullQueue.list('alpha',admit,page.next_page_request_id);all.push(...page.items);}
  assert.equal(new Set(all.map(item=>item.request_id)).size,all.length);assert.ok(!all.some(item=>item.request_id==='req_pull_late_page'));
  // Before W1 the listing serves by priority, so the one background order comes last. With the W1 chooser it gets the ring's
  // fourth turn (H,H,H,L), so it is listed among the first four instead of behind 104 normal orders.
  if(w1Live())assert.ok(all.findIndex(item=>item.priority==='background')<4,'background order gets its ring turn');
  else assert.equal(all.at(-1).priority,'background');
  // True contention: independent Node processes and SQLite connections start on
  // one signal file, and both acquire the same durable work order.
  // The listing orders above are done; cancel them so the race order is the head the W1 chooser would grant next.
  for(const {request_id} of store.db.prepare("SELECT request_id FROM policy_work_orders WHERE state='queued'").all())store.cancel(request_id,'listing checks done');
  {
    // Page one pins every head in the cursor, however many pull domains there are: with more heads than the old
    // 8-head slice, the heads past the eighth were listed on page one and again when their rows fell in a later
    // page's scan. The heads sit behind a full page of fillers, so only the pin keeps them off the later pages.
    for(let i=0;i<60;i++)put(`req_pull_pin_fill_${String(i).padStart(2,'0')}`);
    const headIds=Array.from({length:12},(_,i)=>`req_pull_pin_head_${String(i).padStart(2,'0')}`);
    headIds.forEach((id,i)=>put(id,{},{...options,execution:`pin-kind-${i}`}));
    const pullHeads=store.w1PullHeads;
    store.w1PullHeads=()=>headIds.map(id=>store.pullQueue.w1OrderRow(store.pullQueue.row(id),'alpha'));
    try {
      let pinPage=store.pullQueue.w1List('alpha',admit);const pinAll=[...pinPage.items];
      while(pinPage.next_page_request_id){pinPage=store.pullQueue.w1List('alpha',admit,pinPage.next_page_request_id);pinAll.push(...pinPage.items);}
      assert.equal(new Set(pinAll.map(item=>item.request_id)).size,pinAll.length,'no order is listed on two pages: '+JSON.stringify(pinAll.map(item=>item.request_id)));
      for(const id of headIds)assert.equal(pinAll.filter(item=>item.request_id===id).length,1,`${id} is listed exactly once`);
    } finally {store.w1PullHeads=pullHeads;}
    for(const {request_id} of store.db.prepare("SELECT request_id FROM policy_work_orders WHERE state='queued'").all())store.cancel(request_id,'pin checks done');
    console.log('PASS w1 page-one heads past the old eight-head cursor slice are pinned and listed exactly once');
    // With no order waiting for the worker, page one asks for no write lock: a list must not wait for another process's write.
    const takenBack=store.takenBack;let locks=0;
    store.takenBack=function(fn){locks++;return takenBack.call(this,fn);};
    try {
      assert.deepEqual(store.w1PullHeads('alpha',admit),[]);assert.equal(locks,0,'no order waits, so nothing is locked');
      put('req_pull_one_head');
      assert.deepEqual(store.w1PullHeads('alpha',admit).map(row=>row.request_id),['req_pull_one_head']);assert.equal(locks,1);
    } finally {store.takenBack=takenBack;}
    store.cancel('req_pull_one_head','lock check done');
  }
  put('req_pull_race');
  const signal=path.join(root,'go'),workerFile=path.join(root,'racer.mjs');
  fs.writeFileSync(workerFile,`import fs from 'node:fs';import {Store} from ${JSON.stringify(new URL('../src/store.mjs',import.meta.url).href)};import {parseWorkers} from ${JSON.stringify(new URL('../src/workers.mjs',import.meta.url).href)};const worker=process.argv[2],profile=parseWorkers({workers:{alpha:{unmediated_effects:false},beta:{unmediated_effects:false}}},{builtin:true}),s=new Store(${JSON.stringify(path.join(root,'store.db'))},{workers:profile,destinationProfile:()=>profile});while(!fs.existsSync(${JSON.stringify(signal)}))await new Promise(r=>setTimeout(r,5));try{const g=s.pullQueue.acquire('req_pull_race',{worker,subject:worker,connectionId:null,claimant:worker,acquisitionId:'race_'+worker,capacity:50,preflight:null,admit:()=>{}});console.log(JSON.stringify({won:true,claim_id:g.claim_id}));}catch(e){console.log(JSON.stringify({won:false,error:e.message}));}finally{s.db.close();}`);
  const race=worker=>new Promise((resolve,reject)=>{const child=spawn(process.execPath,[workerFile,worker]);let out='',err='';child.stdout.on('data',b=>out+=b);child.stderr.on('data',b=>err+=b);child.on('error',reject);child.on('close',code=>{try{assert.equal(code,0,err);resolve(JSON.parse(out));}catch(e){reject(e);}});});
  const p1=race('alpha'),p2=race('beta');fs.writeFileSync(signal,'go');const results=await Promise.all([p1,p2]);assert.equal(results.filter(r=>r.won).length,1);assert.match(results.find(r=>!r.won).error,/already acquired/);
  assert.equal(store.db.prepare('SELECT count(*) n FROM claims WHERE request_id=?').get('req_pull_race').n,1);
  console.log('PASS policy queue transaction rollback, true two-process contention, immutable child, replay fencing, owner lifecycle, visibility, grants, priority and pagination');
} finally {store?.db.close();fs.rmSync(root,{recursive:true,force:true});}

const adapter=new DotBridgeAdapter({serverEnv:{DOT_BRIDGE_CATALOG_PROFILE:'stable'}});
try {
  await adapter.init();await adapter.reset();await adapter.killServer();
  const workers={workers:Object.fromEntries(['W1','W2','W3'].map((subject,i)=>[['alpha','beta','stranger'][i],{unmediated_effects:false,connections:[{issuer:`http://127.0.0.1:${adapter.jwksPort}/realms/fake`,subject,client_id:'pull-test'}],repos:[]}]))};
  const workerFile=path.join(adapter.home,'.config/dot-bridge/workers.json');fs.writeFileSync(workerFile,JSON.stringify(workers),{mode:0o600});
  adapter.token=subject=>{const head=Buffer.from(JSON.stringify({alg:'RS256',kid:'conf',typ:'JWT'})).toString('base64url'),body=Buffer.from(JSON.stringify({iss:`http://127.0.0.1:${adapter.jwksPort}/realms/fake`,aud:'https://dot-bridge.example.test',exp:Math.floor(Date.now()/1000)+3600,sub:subject,azp:'pull-test',scope:'dot-bridge.read dot-bridge.work'})).toString('base64url'),input=`${head}.${body}`;return `${input}.${sign('RSA-SHA256',Buffer.from(input),adapter.privateKey).toString('base64url')}`;};
  await adapter.startServer();
  const payload=assignment('req_pull_http'),body={consumer:'owner-digest',assignment:payload,routing:policy,owner_token:owner,delivery:'none',execution:'worker'};
  let r=await adapter.admin('POST','/submit',body);assert.ok(r.value,r.error);assert.ok(r.value.work_order_id);
  assert.equal((await adapter.admin('POST','/submit',body)).value.duplicate,true);
  assert.equal((await adapter.admin('GET','/get?id='+payload.request_id,undefined,owner)).value.status,'queued');
  assert.equal((await adapter.mcp('W3','list_pending',{})).value.policy_work.items.length,0);
  assert.match((await adapter.mcp('W3','get',{request_id:payload.request_id})).error,/not found/);
  assert.equal((await adapter.mcp('W1','list_pending',{})).value.policy_work.items[0].request_id,payload.request_id);
  assert.equal((await adapter.mcp('W1','get',{request_id:payload.request_id})).value.assignment.brief,payload.brief);
  const rivals=await Promise.all(['W1','W2'].map(worker=>adapter.mcp(worker,'claim',{request_id:payload.request_id,claimant:worker,acquisition_id:'http_'+worker})));
  assert.equal(rivals.filter(r=>r.value).length,1,JSON.stringify(rivals));
  const index=rivals.findIndex(r=>r.value),subject=['W1','W2'][index],grant=rivals[index].value;
  r=await adapter.mcp(subject,'progress',{request_id:grant.request_id,claim_id:grant.claim_id,note:'Inspected supplied text.'});assert.ok(r.value,r.error);
  r=await adapter.mcp(subject,'finish',{request_id:grant.request_id,claim_id:grant.claim_id,outcome:'completed',summary:'Inspected.',result:'Inspected.'});assert.ok(r.value,r.error);
  const got=(await adapter.admin('GET','/get?id='+payload.request_id,undefined,owner)).value;assert.equal(got.report.summary,'Inspected.');
  r=await adapter.admin('POST','/decide',{id:payload.request_id,decision:'accepted'},owner);assert.ok(r.value,r.error);
  // Legacy jobs still route to exactly one named worker.
  const legacy=assignment('req_pull_legacy');r=await adapter.admin('POST','/submit',{consumer:'owner-digest',assignment:legacy,worker:'alpha',owner_token:owner,delivery:'none',execution:'worker'});assert.ok(r.value,r.error);
  assert.ok(!(await adapter.mcp('W2','list_pending',{})).value.assignments.some(item=>item.request_id===legacy.request_id));
  assert.match((await adapter.mcp('W2','claim',{request_id:legacy.request_id,claimant:'rival'})).error,/not found/);
  assert.ok((await adapter.mcp('W1','claim',{request_id:legacy.request_id,claimant:'legacy'})).value);
  const recoveryPayload=assignment('req_pull_http_recovery');r=await adapter.admin('POST','/submit',{consumer:'owner-digest',...body,assignment:recoveryPayload});assert.ok(r.value,r.error);
  const firstEpoch=(await adapter.mcp('W1','claim',{request_id:recoveryPayload.request_id,claimant:'first-run',acquisition_id:'initial-recovery',lease_ms:1000})).value;assert.ok(firstEpoch);
  await adapter.control({op:'advance',to:2001});
  const secondEpoch=await adapter.mcp('W1','claim',{request_id:recoveryPayload.request_id,claimant:'second-run',acquisition_id:'new-recovery',lease_ms:1000});assert.ok(secondEpoch.value,secondEpoch.error);assert.equal(secondEpoch.value.epoch,2);assert.notEqual(secondEpoch.value.claim_id,firstEpoch.claim_id);
  assert.equal(adapter.q1('SELECT child_request_id FROM policy_work_orders WHERE request_id=?',recoveryPayload.request_id).child_request_id,recoveryPayload.request_id);
  const deadlinePayload={...assignment('req_pull_wait_deadline'),valid_until:new Date(adapter.baseMs+10000).toISOString()};
  r=await adapter.admin('POST','/submit',{consumer:'owner-digest',...body,assignment:deadlinePayload});assert.ok(r.value,r.error);
  const deadlineWait=adapter.admin('GET','/wait?id='+deadlinePayload.request_id+'&timeout=3',undefined,owner);
  for(let i=0;i<100;i++) {
    if((await adapter.admin('GET','/status')).value.owner_waiter_count===1)break;
    await new Promise(resolve=>setTimeout(resolve,10));
  }
  assert.equal((await adapter.admin('GET','/status')).value.owner_waiter_count,1);
  await adapter.control({op:'advance',to:10001});await adapter.tick();
  let wakeDeadline;
  const expiredWait=await Promise.race([deadlineWait,new Promise((_,reject)=>{
    wakeDeadline=setTimeout(()=>reject(new Error('expiry sweep did not wake the owner before wait timeout')),1000);
  })]).finally(()=>clearTimeout(wakeDeadline));
  assert.equal(expiredWait.value.status,'cancelled');assert.equal(expiredWait.value.cancelled_reason,'expired');
  assert.equal(adapter.q1('SELECT state FROM policy_work_orders WHERE request_id=?',deadlinePayload.request_id).state,'cancelled');
  const timeoutPayload={...assignment('req_pull_wait_boundary'),valid_until:new Date(adapter.baseMs+11000).toISOString()};
  r=await adapter.admin('POST','/submit',{consumer:'owner-digest',...body,assignment:timeoutPayload});assert.ok(r.value,r.error);
  const boundaryWait=adapter.admin('GET','/wait?id='+timeoutPayload.request_id+'&timeout=1',undefined,owner);
  for(let i=0;i<100;i++) {
    if((await adapter.admin('GET','/status')).value.owner_waiter_count===1)break;
    await new Promise(resolve=>setTimeout(resolve,10));
  }
  assert.equal((await adapter.admin('GET','/status')).value.owner_waiter_count,1);
  await adapter.control({op:'advance',to:11001});
  assert.equal((await boundaryWait).value.status,'cancelled');
  // The adapter captures maintenance timers; without tick(), the parent remains
  // unswept. Only the real wait timeout can return its projected terminal state.
  assert.equal(adapter.q1('SELECT state FROM policy_work_orders WHERE request_id=?',timeoutPayload.request_id).state,'queued');
  // Exercise the owner CLI against the real private socket, including the
  // durable receipt used before and after materialization.
  const cli=(...args)=>new Promise((resolve,reject)=>{const child=spawn(process.execPath,['bin/dalan.mjs',...args],{env:fixtureEnv(adapter.home)});let stdout='',stderr='';child.stdout.on('data',b=>stdout+=b);child.stderr.on('data',b=>stderr+=b);child.on('error',reject);child.on('close',code=>resolve({code,stdout,stderr}));});
  const cliPayload=assignment('req_pull_cli'),jobFile=path.join(adapter.home,'job.json');fs.writeFileSync(jobFile,JSON.stringify(cliPayload));
  let output=await cli('submit','--file',jobFile,'--eligible','alpha,beta','--execution','worker','--json');assert.equal(output.code,0,output.stderr);assert.ok(JSON.parse(output.stdout).work_order_id);
  output=await cli('get',cliPayload.request_id,'--json');assert.equal(output.code,0,output.stderr);assert.equal(JSON.parse(output.stdout).status,'queued');
  output=await cli('inbox','--all','--json');assert.equal(output.code,0,output.stderr);
  output=await cli('wait',cliPayload.request_id,'--timeout','1','--json');assert.equal(output.code,124,output.stderr);
  let states=await adapter.admin('POST','/owner-states',{items:[{id:cliPayload.request_id,capability:JSON.parse(fs.readFileSync(path.join(adapter.home,'.local/share/dot-bridge/receipts', (await import('node:crypto')).createHash('sha256').update(cliPayload.request_id).digest('hex')+'.json'),'utf8')).token}]});assert.ok(states.value,states.error);assert.equal(states.value.states[0].status,'queued');
  output=await cli('cancel',cliPayload.request_id,'--json');assert.equal(output.code,0,output.stderr);
  output=await cli('wait',cliPayload.request_id,'--timeout','1','--json');assert.equal(output.code,4,output.stderr);
  output=await cli('inbox','--mark-read',cliPayload.request_id,'--json');assert.equal(output.code,0,output.stderr);
  const declaration={provider:'Fixture provider',operator:'Fixture owner',data_categories:['assignment'],retention:'one day',training:'none',terms:'v1'};
  workers.workers.alpha.destination=declaration;workers.workers.beta.destination=declaration;fs.writeFileSync(workerFile,JSON.stringify(workers),{mode:0o600});
  const approvedPayload={...assignment('req_policy_file_cli')};delete approvedPayload.valid_until;
  const approvedPolicy={version:1,allowed_workers:['alpha','beta'],deadline_at:new Date(Date.now()+3600000).toISOString()};
  const preview=await adapter.admin('POST','/submit-preview',{consumer:'owner-digest',assignment:approvedPayload,routing:approvedPolicy,owner_token:owner,delivery:'none',execution:'worker'});assert.ok(preview.value,preview.error);assert.equal(preview.value.stored,false);
  const revisions=Object.fromEntries(Object.entries(preview.value.destination_disclosures).map(([worker,snapshot])=>[worker,snapshot.revision]));
  fs.writeFileSync(jobFile,JSON.stringify(approvedPayload));const policyFile=path.join(adapter.home,'policy.json');fs.writeFileSync(policyFile,JSON.stringify({routing:approvedPolicy,destination_revisions:revisions}));
  output=await cli('submit','--file',jobFile,'--policy',policyFile,'--execution','worker','--dry-run','--json');
  // A dry run cannot check the open bridge, so its verdict is a conditional defer (exit 4) that stores nothing.
  assert.equal(output.code,4,output.stderr+output.stdout);assert.equal(JSON.parse(output.stdout).dry_run,true);assert.equal(JSON.parse(output.stdout).stored,false);
  output=await cli('submit','--file',jobFile,'--policy',policyFile,'--execution','worker','--json');assert.equal(output.code,0,output.stderr);
  workers.workers.beta.destination={...declaration,provider:'Changed provider'};fs.writeFileSync(workerFile,JSON.stringify(workers),{mode:0o600});
  assert.ok(!(await adapter.mcp('W2','list_pending',{})).value.policy_work.items.some(item=>item.request_id===approvedPayload.request_id));
  assert.match((await adapter.mcp('W2','claim',{request_id:approvedPayload.request_id,claimant:'beta',acquisition_id:'drift'})).error,/not found/);
  assert.ok((await adapter.mcp('W1','claim',{request_id:approvedPayload.request_id,claimant:'alpha',acquisition_id:'approved'})).value);
  output=await cli('cancel',approvedPayload.request_id,'--json');assert.equal(output.code,0,output.stderr);
  r=await adapter.admin('POST','/submit',{consumer:'owner-digest',...body,assignment:{...assignment('req_bad_policy_schema'),schema_version:3}});assert.match(r.error,/schema_version 3 is not supported/);
  r=await adapter.admin('POST','/submit',{consumer:'owner-digest',...body,assignment:{...assignment('req_bad_policy_scope'),execution_scope:'implementation'}});assert.match(r.error,/read-only/);
  r=await adapter.admin('POST','/submit',{consumer:'owner-digest',...body,assignment:assignment('req_bad_policy_host'),execution:'host'});assert.match(r.error,/none or worker/);
  const deniedPayload={...assignment('req_denied_policy_repo'),inputs:[{github_repo:'acme/denied',base_sha:'a'.repeat(40)}],scope_paths:['README.md']};fs.writeFileSync(jobFile,JSON.stringify(deniedPayload));
  output=await cli('submit','--file',jobFile,'--eligible','alpha,beta','--execution','worker','--json');assert.equal(output.code,1);assert.match(output.stderr,/not allowed/);
  console.log('PASS CLI eligible and policy-file submissions, preview/exact candidate approvals, drift refusal, owner get/wait/inbox/cancel and repo denial');
  console.log('PASS HTTP existing list/get/claim/progress/finish, owner report/decision, pool race and unchanged single-target routing');
} finally {await adapter.close();}
