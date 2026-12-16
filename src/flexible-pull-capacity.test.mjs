import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Store} from './store.mjs';
import {parseWorkers} from './workers.mjs';
import {routingPolicy} from './pull-queue.mjs';

test('an explicitly authorized flexible unstarted offer can use the idle peer without moving its pinned sibling',()=>{
  const workers=parseWorkers({workers:{alpha:{},beta:{},gamma:{}},default_execution:'worker'},{builtin:true});
  const store=new Store(':memory:',{workers,capacity:1,destinationProfile:()=>workers});
  const owner='fixture-owner';
  const options={delivery:{mode:'none'},environmentId:'',execution:'worker',review:false,priority:'normal',meta:null,consumer:'owner-digest'};
  const assignment=request_id=>({schema_version:1,request_id,brief:'Inspect fixture.',inputs:[],execution_scope:'read-only',
    expected_output:'One result.',valid_until:new Date(Date.now()+3600000).toISOString()});
  const put=(id,workers)=>{const a=assignment(id);return store.pullQueue.submit(a,a,options,
    routingPolicy({version:1,allowed_workers:workers,fan_out:1},a),{},owner);};
  const admit=worker=>{if(worker==='gamma')throw new Error('required fixture check capability unavailable');};
  const acquire=(request,worker)=>store.pullQueue.acquire(request,{worker,subject:worker,connectionId:null,claimant:worker,
    acquisitionId:'fixture_'+worker,capacity:1,preflight:null,admit});
  const flex='fixture_flexible_work',pin='fixture_alpha_only',busy='fixture_alpha_busy';
  try {
    put(busy,['alpha']);const held=acquire(busy,'alpha');
    put(flex,['alpha','beta','gamma']);put(pin,['alpha']);
    assert.equal(store.pullQueue.list('beta',admit).items.some(x=>x.request_id===pin),false);
    assert.equal(store.pullQueue.list('gamma',admit).items.some(x=>x.request_id===flex),false);
    assert.throws(()=>acquire(flex,'alpha'),/capacity_full/);
    assert.equal(store.hasAssignment(flex),false);
    const offer=store.pullQueue.list('beta',admit).items.find(x=>x.request_id===flex);
    assert.ok(offer);
    const granted=acquire(flex,'beta');
    assert.equal(granted.work_order_id,offer.work_order_id);
    assert.equal(acquire(flex,'beta').claim_id,granted.claim_id);
    store.finish(busy,held.claim_id,'completed','Busy fixture ended','Busy fixture ended','alpha',null,'alpha');
    assert.throws(()=>acquire(flex,'alpha'),/already acquired/);
    assert.equal(store.get(flex).target_worker,'beta');
    assert.equal(store.get(flex).work_order_id,offer.work_order_id);
    store.finish(flex,granted.claim_id,'completed','Read','Authorized peer result','beta',null,'beta');
    assert.equal(store.get(flex).report.result,'Authorized peer result');
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM assignments WHERE request_id=?').get(flex).n,1);
    assert.ok(acquire(pin,'alpha').claim_id);
  } finally {store.db.close();}
});
