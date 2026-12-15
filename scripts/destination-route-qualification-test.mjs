// Delivery routes declare compatibility vs qualified and their readback; routes without turn readback are notification only.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {spawn,spawnSync} from 'node:child_process';
import {readFileSync,mkdtempSync,rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {mkdtemp,rm} from 'node:fs/promises';
import {get} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';
import {registerDestination,routeQualification,routeQualifications} from '../src/destinations/index.mjs';
import {formatStatusSummary} from '../src/status-summary.mjs';
import {t3ConsumerReachable,routeDecision} from '../qualification/route-decision.mjs';
import {loadRouteRecords} from '../qualification/route-records.mjs';
import {writeRouteRecords} from '../src/test-support/route-records-fixture.mjs';

const root=new URL('../',import.meta.url);

test('every registered destination declares both fields and only turn readback proves a turn',()=>{
  const all=routeQualifications();
  assert.deepEqual(all.map(r=>r.name),['none','t3','resume']);
  for(const r of all) {
    assert.ok(['qualified','compatibility'].includes(r.qualification),r.name);
    assert.ok(['none','transport','turn'].includes(r.readback),r.name);
    assert.equal(r.notification_only,r.readback!=='turn');
  }
});

test('none is the qualified inbox floor; t3 and resume are notification-only compatibility routes',()=>{
  assert.deepEqual(routeQualification('none'),{name:'none',form:'none',qualification:'qualified',readback:'none',notification_only:true,
    summary:'inbox only: the result waits in your inbox, nothing is sent'});
  for(const name of ['t3','resume']) {
    const r=routeQualification(name);
    assert.equal(r.qualification,'compatibility');
    assert.equal(r.readback,'transport');
    assert.equal(r.notification_only,true);
  }
  assert.deepEqual(routeQualification('t3',{workers:['dot','muse']}).pairings,[
    {worker:'dot',route_id:'t3-child-worker-a',decision:'unqualified'},
    {worker:'muse',route_id:'t3-child-worker-b',decision:'unqualified'},
  ]);
  assert.equal(routeQualification('nope'),null);
});

test('the t3 route lists pairings only for workers the owner configured',()=>{
  const none=routeQualification('t3');
  assert.deepEqual(none.pairings,[],'no configured workers named: no pairings');
  assert.equal(none.qualification,'compatibility','an empty set of pairings is not qualified');
  for(const workers of [[],['assistant'],['assistant','reviewer']]){
    const r=routeQualification('t3',{workers,records:loadRouteRecords(),serving_release_id:'a'.repeat(64)});
    assert.deepEqual(r.pairings,[],`workers ${workers.join(',')||'none'}`);
    assert.equal(r.qualification,'compatibility');
    assert.doesNotMatch(JSON.stringify(routeQualifications({workers})),/"dot"|"muse"|chatgpt-dots|muse-hosted/,'a bridge with other workers names none of the hosted ones');
  }
  assert.deepEqual(routeQualification('t3',{workers:['assistant','muse']}).pairings.map(p=>p.worker),['muse']);
});

test('the t3 route reads qualified only when both pairings are proven on the named release',()=>{
  const RELEASE='a'.repeat(64), W=['dot','muse'];
  const dir=mkdtempSync(path.join(process.env.DOT_BRIDGE_TEST_TMP||os.homedir()+'/.tmp','t3-route-'));
  try {
    const records=callers=>loadRouteRecords(new URL(`file://${writeRouteRecords(path.join(dir,callers.join('-')||'none'),{callers:['cli',...callers],requesters:callers})}/`));
    const both=records(['t3-child-worker-a','t3-child-worker-b']);
    assert.equal(routeQualification('t3',{workers:W,records:both}).qualification,'compatibility','no release named: unqualified');
    assert.equal(routeQualification('t3',{workers:W,records:both,serving_release_id:'b'.repeat(64)}).qualification,'compatibility','another release');
    const named=routeQualification('t3',{workers:W,records:both,serving_release_id:RELEASE});
    assert.deepEqual(named.pairings.map(p=>p.decision),['qualified','qualified']);
    assert.equal(named.qualification,'qualified');
    const onlyDot=routeQualification('t3',{workers:W,records:records(['t3-child-worker-a']),serving_release_id:RELEASE});
    assert.deepEqual(onlyDot.pairings.map(p=>p.decision),['qualified','unqualified']);
    assert.equal(onlyDot.qualification,'compatibility','one pairing is not enough');
    assert.equal(t3ConsumerReachable('dot',records(['t3-child-worker-a']),{serving_release_id:RELEASE}),true);
    assert.equal(t3ConsumerReachable('muse',records(['t3-child-worker-a']),{serving_release_id:RELEASE}),false);
    // Two-sided: a requester record that is qualified while the worker side is not proven for that requester says no.
    const oneSided=loadRouteRecords(new URL(`file://${writeRouteRecords(path.join(dir,'one-sided'),{callers:['cli'],requesters:['t3-child-worker-a','t3-child-worker-b']})}/`));
    assert.equal(t3ConsumerReachable('dot',oneSided,{serving_release_id:RELEASE}),false,'the worker side has no receipts for the t3 caller');
    assert.equal(routeQualification('t3',{workers:W,records:oneSided,serving_release_id:RELEASE}).qualification,'compatibility');
    // The worker side must be on the same release as the one asked about.
    const skewed=both.map(r=>r.route.route_id==='chatgpt-dots'?{...r,route:{...r.route,serving_release_id:'c'.repeat(64)}}:r);
    assert.equal(t3ConsumerReachable('dot',skewed,{serving_release_id:RELEASE}),false,'the worker side is on another release');
    const named2=routeDecision({route_id:'t3-child-worker-a',paired_route:'chatgpt-dots',serving_release_id:RELEASE,records:both});
    assert.ok(named2.receipt_refs.length>5,'receipt refs name the worker-side receipts too');
    assert.equal(t3ConsumerReachable('someone-else',both,{serving_release_id:RELEASE}),false,'a worker no route names has no t3 route');
    assert.equal(t3ConsumerReachable('dot',loadRouteRecords(),{serving_release_id:RELEASE}),false,'committed records qualify nothing');
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

test('a registration without a declared qualification or readback is refused',()=>{
  const base={parse:()=>null,load:()=>({})};
  assert.throws(()=>registerDestination('undeclared-a',base),TypeError);
  assert.throws(()=>registerDestination('undeclared-b',{...base,qualification:'qualified'}),/qualification.*readback/);
  assert.throws(()=>registerDestination('undeclared-c',{...base,readback:'turn'}),TypeError);
  assert.throws(()=>registerDestination('undeclared-d',{...base,qualification:'proven',readback:'turn'}),TypeError);
  assert.equal(routeQualification('undeclared-a'),null);
});

test('the human status prints one line per route',()=>{
  const text=formatStatusSummary({routes:routeQualifications(),by_worker:{}},{home:'/h'});
  assert.match(text,/Route t3: compatibility route, notification only: shows the message was sent, never that a turn started/);
  assert.match(text,/Route none: qualified route, inbox only/);
});

test('submit --json reports the route qualification for the job delivery',()=>{
  const out=spawnSync(process.execPath,['--input-type=module','-e',
    `import {parseDelivery,routeQualification} from './src/destinations/index.mjs';
     console.log(JSON.stringify(['none','t3:thread-12345678'].map(d=>routeQualification(parseDelivery(d).mode))))`],
    {cwd:fileURLToPath(root),encoding:'utf8'});
  const [none,t3]=JSON.parse(out.stdout);
  assert.equal(none.qualification,'qualified');
  assert.equal(t3.notification_only,true);
  assert.match(readFileSync(new URL('bin/dot-worker.mjs',root),'utf8'),/route_qualification:routeQualification\(parseDelivery\(delivery\)\.mode\)/);
});

test('the running bridge /status JSON includes routes',async()=>{
  const home=await mkdtemp(join(tmpdir(),'dalan-routes-'));
  const child=spawn(process.execPath,[fileURLToPath(new URL('src/server.mjs',root))],{cwd:root,
    env:{HOME:home,USERPROFILE:home,PATH:process.env.PATH,NODE_ENV:'test',DALAN_PORT:'0',DALAN_BIND_HOST:'127.0.0.1',
      DALAN_DEV_ALLOW_UNAUTHENTICATED:'1',DALAN_LEGACY_PROFILE:'1',DALAN_LOOPBACK_PROBE_MS:'0'},stdio:['ignore','pipe','pipe']});
  const lines=createInterface({input:child.stdout});
  try {
    const socketPath=await new Promise((resolve,reject)=>{
      const t=setTimeout(()=>reject(new Error('admin socket did not start')),20_000);
      child.once('exit',code=>reject(new Error('server exited '+code)));
      lines.on('line',l=>{if(l.startsWith('admin socket ')){clearTimeout(t);resolve(l.slice(13));}});
    });
    const status=await new Promise((resolve,reject)=>{
      get({socketPath,path:'/status',signal:AbortSignal.timeout(5_000)},res=>{let b='';res.setEncoding('utf8');
        res.on('data',c=>{b+=c;});res.on('end',()=>{try{resolve(JSON.parse(b));}catch(e){reject(e);}});}).on('error',reject);
    });
    assert.deepEqual(status.routes,routeQualifications({workers:Object.keys(status.by_worker??{})}));
    for(const pair of status.routes.find(r=>r.name==='t3').pairings) assert.ok(Object.hasOwn(status.by_worker??{},pair.worker),'a pairing names a worker this bridge has');
  } finally {
    lines.close();child.kill('SIGTERM');
    await new Promise(r=>{child.once('close',r);setTimeout(()=>{child.kill('SIGKILL');r();},3000);});
    await rm(home,{recursive:true,force:true});
  }
});
