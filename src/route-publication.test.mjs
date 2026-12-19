import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('/gozar-routes.mjs')) return { format: 'module', shortCircuit: true, source: `
      export const isPublished = view => view?.state === 'published';
      export async function resolveGozar() { return globalThis.__routePublicationStub.runtime; }` };
    if (url.endsWith('/as-files.mjs')) return { format: 'module', shortCircuit: true, source: `
      import fs from 'node:fs';
      export function writeAtomic(file, text) { fs.writeFileSync(file, text); }` };
    return nextLoad(url, context);
  },
});
const { watchServicePublication } = await import('./route-publication.mjs');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const origin = 'https://example.invalid';

function setup(validUntil = { known: false }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'route-publication-'));
  const home = path.join(root, 'home');
  const configDir = path.join(root, 'config');
  fs.mkdirSync(home); fs.mkdirSync(configDir);
  const urlFile = path.join(home, 'resource-url');
  fs.writeFileSync(urlFile, 'stale\n');
  const state = { active: true, calls: 0 };
  globalThis.__routePublicationStub = { runtime: { async routeStatus() {
    state.calls++;
    return { state: 'published', published: origin, verification: { validUntil } };
  } } };
  const watch = () => watchServicePublication({ home, configDir, origin, secret: 's', canWrite: () => state.active });
  return { configDir, state, urlFile, watch };
}

test('withdraws the URL when its config file is gone', async () => {
  const { state, urlFile, watch } = setup();
  watch(); await sleep(60); state.active = false;
  assert.equal(fs.existsSync(urlFile), false);
});

for (const [name, value] of [['unparseable', 'garbage'], ['expired', new Date(Date.now() - 1000).toISOString()]]) {
  test(`withdraws and backs off on ${name} validity`, async () => {
    const { configDir, state, urlFile, watch } = setup({ known: true, value });
    fs.writeFileSync(path.join(configDir, 'route-reference.json'), JSON.stringify({ home: '/gozar', handle: 'h' }));
    watch(); await sleep(120); state.active = false;
    assert.equal(fs.existsSync(urlFile), false);
    assert.ok(state.calls <= 2, `expected backoff, got ${state.calls} routeStatus calls`);
  });
}

test('chooses the target each refresh and withdraws on a reference without home/handle', async () => {
  const { configDir, state, urlFile, watch } = setup();
  fs.writeFileSync(path.join(configDir, 'route-reference.json'), JSON.stringify({ home: '/gozar', handle: 'h' }));
  watch(); await sleep(60);
  assert.equal(fs.existsSync(urlFile), true);
  fs.writeFileSync(path.join(configDir, 'service-install.json'), '{}');
  await sleep(700); state.active = false;
  assert.equal(fs.existsSync(urlFile), false);
});

// These isolated source seams retain the exact production bodies and supply
// only fake dependencies. Loading server.mjs or the hosted CLI would bind
// listeners or start the real supervisor.
function backgroundSeam(file,start,end,injected) {
  const full=fs.readFileSync(new URL(file,import.meta.url),'utf8');
  const at=full.indexOf(start),until=full.indexOf(end,at);
  assert(at>=0&&until>at);
  const symbol={
    'export function watchServicePublication':'watchServicePublication',
    'export function createRecoveryPointGate':'createRecoveryPointGate',
    'let releasingFollowups=false;':'releaseFollowups',
    '  const markRouteLost = reason => {':'markRouteLost',
  }[start];
  const body=full.slice(at,until+(symbol==='watchServicePublication'?2:0)).replace(/^export /,'');
  return Function(...Object.keys(injected),body+'\nreturn '+symbol+';')(...Object.values(injected));
}
const fakeRegular = (generation=1n) => ({isFile:()=>true,dev:1n,ino:generation,
  birthtimeNs:generation,ctimeNs:generation,mtimeNs:generation,size:1n});
const noEntry=()=>Object.assign(new Error('missing fixture file'),{code:'ENOENT'});
const backgroundFixture=async()=>{
  // Keep the exact baseline runnable before the new helper exists.
  const known=new URL('./background-result.mjs',import.meta.url);
  return fs.existsSync(known)?import(known):{};
};

test('background custody handles expiry removal faults without claiming route revocation',async()=>{
  const helpers=await backgroundFixture(), observed=[], timers=[];
  let removalFails=true, url='handed-off';
  const io={
    existsSync:()=>false,
    lstatSync(file){if(file.endsWith('service-install.json')||file.endsWith('resource-url')&&url===null)throw noEntry();return fakeRegular();},
    readFileSync(file){return file.endsWith('resource-url')?url:'{"home":"/fixture","handle":"test"}';},
    rmSync(){if(removalFails)throw new Error('fixture removal fault');url=null;},
  };
  const schedule=(fn,delay)=>{const tick={fn,delay,unref:()=>{}};timers.push(tick);return tick;};
  const readStatus=async()=>({state:'published',published:origin,verification:{validUntil:{known:false}}});
  const fn=backgroundSeam('./route-publication.mjs','export function watchServicePublication','\n}',{
    ...helpers,fs:io,path,setTimeout:schedule,clearTimeout:()=>{},writeAtomic:()=>{},
    resolveGozar:async()=>({routeStatus:readStatus}),isPublished:view=>view.state==='published',
  });
  const watch=fn;
  await watch({home:'/fiction',configDir:'/fiction',origin,secret:'fixture',canWrite:()=>true,
    io,schedule,cancel:()=>{},write:()=>{},onState:value=>{observed.push(value);throw new Error('fixture log unavailable');}});
  await Promise.resolve();await Promise.resolve();
  const expiry=timers.find(tick=>tick.delay===1000);
  assert(expiry);
  await expiry.fn();
  assert.deepEqual(observed,[{state:'unconfirmed',code:'stale_handoff'}]);
  assert.equal(url,'handed-off');
  removalFails=false;
  await expiry.fn();
  assert.equal(url,null);
});

test('background custody keeps held recovery retry scheduled when state observer throws',async()=>{
  const helpers=await backgroundFixture(), timers=[];
  let checks=0;
  const create=backgroundSeam('./service-recovery-point.mjs','export function createRecoveryPointGate','\nif(process.argv', {
    ...helpers,path,RECOVERY_POINT_REQUIRED:'recovery_point_unverified',recoveryDiskEstimate:()=>null,remedy:'fixture hold',
  });
  const gate=create({}, {required:true,canCheck:()=>true,check:async()=>{
    if(++checks===1)throw new Error('fixture check fault');
    return {state:{witness:'fixture'},file:'/fixture/copy'};
  },confirm:()=>true,schedule:(fn,ms)=>timers.push({fn,ms}),onState(){throw new Error('fixture log fault');}});
  await gate.attempt();
  assert.equal(gate.status().state,'held');
  assert.equal(timers[0].ms,15000);
  await timers[0].fn();
  assert.equal(checks,2);
  assert.equal(gate.status().state,'verified');
});

test('background custody keeps held-followup scan retryable after a preflight read fault',async()=>{
  let scans=0, ledgerScans=0;
  const compiled=backgroundSeam('./server.mjs','let releasingFollowups=false;','\nconst runDrain=',{
    sealing:()=>false,updateWindowOpen:()=>false,store:{db:{}},
    anyHeld(){if(++scans===1)throw new Error('fixture scan fault');return true;},
    dueFollowups(){ledgerScans++;return [];},
    log:()=>{},
  });
  await compiled();
  assert.equal(ledgerScans,0);
  await compiled();
  assert.equal(scans,2);
  assert.equal(ledgerScans,1);
});

test('background custody resolves hosted route-loss wait when local removal fails',async()=>{
  const helpers=await backgroundFixture(), stopResult={};
  let signals=0;
  const mark=backgroundSeam('./try-hosted.mjs','  const markRouteLost = reason => {','\n  // The trial', {
    ...helpers,fs:{rmSync(){throw new Error('fixture handoff removal fault');}},path,home:'/fiction',routeDied:false,routeLossReason:null,
    resolveRouteGone(){signals++;},stopResult,
  });
  mark('rotated'); mark('rotated');
  assert.equal(signals,1);
  assert.deepEqual(stopResult.handoffWithdrawal,{state:'unconfirmed',code:'stale_handoff'});
});

test('background custody keeps publication refresh scheduled after withdrawal and observer fault',async()=>{
  const helpers=await backgroundFixture(), observed=[], timers=[];
  let canWrite=false, failed=true;
  let present=true;
  const io={existsSync:()=>true,readFileSync:()=>'{}',
    lstatSync(file){if(file.endsWith('resource-url')&&!present)throw noEntry();return fakeRegular();},
    rmSync(){if(failed)throw new Error('fixture refresh removal fault');present=false;}};
  const schedule=(fn,delay)=>{const tick={fn,delay,unref(){}};timers.push(tick);return tick;};
  const watch=backgroundSeam('./route-publication.mjs','export function watchServicePublication','\n}',{
    ...helpers,fs:io,path,setTimeout:schedule,clearTimeout:()=>{},writeAtomic:()=>{},
  });
  await watch({home:'/fiction',configDir:'/fiction',origin,secret:'fixture',canWrite:()=>canWrite,
    io,schedule,cancel:()=>{},onState:async value=>{observed.push(value);throw new Error('fixture async log fault');}});
  canWrite=true;
  await timers.shift().fn();
  assert.deepEqual(observed,[{state:'unconfirmed',code:'stale_handoff'}]);
  assert.equal(timers.length,1);
  failed=false;
  await timers.shift().fn();
  assert.equal(timers.length,1);
  assert.equal(observed.length,1);
});

test('an equal-byte handoff replacement survives an old expiry and a failed async observation',async()=>{
  const helpers=await backgroundFixture(),timers=[],observed=[];
  let handoff=4n, route=8n, pending=null, removals=0;
  const io={existsSync:file=>!file.endsWith('service-install.json'),
    lstatSync(file){
      if(file.endsWith('service-install.json'))throw noEntry();
      return fakeRegular(file.endsWith('resource-url')?handoff:route);
    },
    readFileSync:file=>file.endsWith('resource-url')?`${origin}/fixture/mcp\n`:'{"home":"/fixture","handle":"fixture"}',
    rmSync(){removals++;}
  };
  const schedule=(fn,delay)=>{const entry={fn,delay,unref(){}};timers.push(entry);return entry;};
  const watch=backgroundSeam('./route-publication.mjs','export function watchServicePublication','\n}',{
    ...helpers,fs:io,path,setTimeout:schedule,clearTimeout:()=>{},writeAtomic:()=>{},
    resolveGozar:async()=>({routeStatus:()=>pending??{state:'published',published:origin,verification:{validUntil:{known:false}}}}),
    isPublished:view=>view.state==='published',
  });
  await watch({home:'/fiction',configDir:'/fiction',origin,secret:'fixture',canWrite:()=>true,
    io,schedule,cancel:()=>{},onState:value=>observed.push(value)});
  handoff++;
  await timers[0].fn();
  assert.equal(removals,0,'expiry cannot remove an equal-byte newer handoff');
  let fail;
  pending=new Promise((_,reject)=>{fail=reject;});
  const refresh=timers[1].fn();
  await Promise.resolve();
  route++;
  fail(new Error('fixture old observation failed'));
  await refresh;
  assert.equal(removals,0,'the failed observation cannot remove a newer route generation');
  assert.deepEqual(observed,[]);
});
