// Composed lent-run fixture: no shell, Git materialization, manager, host check, or provider is invoked.
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {createLentEnvironments} from './lent-env.mjs';
import {createLentRuns} from './lent-run.mjs';
import {createLentSource} from './lent-source.mjs';
import {createLentTools,FOLLOW} from './lent-tools.mjs';

const sha=value=>createHash('sha256').update(value).digest('hex');
const T=1_800_000_000_000;
const marker='fixture-only-masking-marker';
const fixtureCommit='a'.repeat(40), fixtureTree='b'.repeat(40);
const immediate=()=>new Promise(resolve=>setImmediate(resolve));

function fixture(t,{duringMaterialize=()=>{}}={}) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'lent-receipts-'));
  const db=new DatabaseSync(path.join(root,'fixture.db'));
  t.after(()=>{db.close();fs.rmSync(root,{recursive:true,force:true});});
  const config=path.join(root,'lent-exec.json'), markers=path.join(root,'mask-fixture');
  fs.writeFileSync(markers,'FIXTURE_MASK='+marker+'\n',{mode:0o600});
  fs.writeFileSync(config,JSON.stringify({resources:['fixture_rig','other_rig'],environments:{fixture:{
    env_files:[markers],limits:{wall_ms:2300,memory_bytes:134217728,tasks:13,cpu_weight:37,nice:8},
  }}}),{mode:0o600});
  const environments=createLentEnvironments({file:config,home:root});
  const frozen=createLentSource({mirrorFor:()=>assert.fail('fixture cannot open a mirror')});
  const seen=[], launches=[], units=new Map();
  const source={...frozen,async materialize(input,dest) {
    seen.push(frozen.record(input));
    fs.mkdirSync(dest,{recursive:true});
    duringMaterialize();
    return {repo:input.repo,base_sha:input.base_sha??input.sha,head_sha:input.sha??'c'.repeat(40),
      tree_sha:fixtureTree,...(input.kind==='claim'?{patch_sha256:sha(input.patch)}:{})};
  }};
  const systemd={unitName:id=>`dalan-run-fixture-${id}.service`,
    launch:async plan=>{launches.push(plan);units.set(plan.unit,{LoadState:'loaded',ActiveState:'active',Result:'success'});},
    show:async unit=>units.get(unit)??{LoadState:'not-found',ActiveState:'inactive'},
    stop:async()=>assert.fail('fixture cannot stop a unit'),resetFailed:async()=>{},
  };
  const options={store:{db},root:path.join(root,'runs'),environments,source,systemd,now:()=>T};
  const make=(connection=db)=>createLentRuns({...options,store:{db:connection}}), lent=make();
  const reopen=()=>new DatabaseSync(path.join(root,'fixture.db'));
  const tools=()=>createLentTools({store:{db},lent,environments,source,now:()=>T});
  const advance=async()=>{await lent.advance();await immediate();};
  const end=async id=>{
    const row=lent.row(id);
    fs.writeFileSync(path.join(row.dir,'exit.json'),JSON.stringify({code:0,signal:null,ended_at:new Date(T).toISOString()}));
    units.delete(row.unit);
    await lent.reconcile(id);await advance();
  };
  return {db,lent,tools,advance,end,launches,seen,source,make,reopen};
}

const start=(lent,over={})=>lent.start({worker:'fixture-worker',requestId:'req_lent_fixture',tool:'fixture_tool',schemaHash:'schema',
  key:'receipt-1',argsDigest:'args',argv:['fixture-not-an-executable'],resources:['fixture_rig'],envName:'fixture',...over});

test('frozen source facts, fake manager limits, masked output, purged receipt and exact retry agree',async t=>{
  const f=fixture(t);
  const claim={claim_id:'claim_fixture',epoch:7};
  const sources={pinned:f.source.freezeRepo({repo:'example/fixture',sha:fixtureCommit}),
    patched:f.source.freezeClaim({repo:'example/fixture',request_id:'req_lent_fixture',...claim,base_sha:fixtureCommit,
      patch:'inert patch bytes',mirror:'/fixture/never-open'})};
  const input={claim,sources,sourceFacts:Object.fromEntries(Object.entries(sources).map(([k,v])=>[k,f.source.digestOf(v)]))};
  const {run_id:id}=start(f.lent,input);
  const accepted=f.lent.row(id);
  assert.equal(accepted.claim_id,claim.claim_id);
  assert.equal(accepted.claim_epoch,claim.epoch);
  assert.equal(JSON.parse(accepted.sources).patched.patch_sha256,sha('inert patch bytes'));
  assert.equal(JSON.parse(accepted.sources).pinned.sha,fixtureCommit);
  assert.ok(!Object.hasOwn(JSON.parse(accepted.sources).patched,'patch'));

  await f.advance();
  assert.equal(f.lent.row(id).state,'working');
  assert.deepEqual(f.seen,[f.source.record(sources.pinned),f.source.record(sources.patched)]);
  assert.equal(f.launches.length,1);
  const launch=f.launches[0];
  assert.match(launch.unit,/^dalan-run-fixture-/);
  for(const p of ['RuntimeMaxSec=3','MemoryMax=134217728','TasksMax=13','CPUWeight=37','Nice=8','KillMode=control-group'])
    assert.ok(launch.properties.includes(p),p);
  assert.ok(!launch.properties.some(p=>p.startsWith('CPUQuota=')||p.startsWith('ExecStopPost=')),
    'lent resource limits are not the host-check profile or a host-check stop receipt');

  const blocked=start(f.lent,{key:'same-resource'}), independent=start(f.lent,{key:'other-resource',resources:['other_rig']});
  await f.advance();
  assert.equal(f.lent.row(blocked.run_id).state,'queued');
  assert.equal(f.lent.row(independent.run_id).state,'working');
  await f.end(independent.run_id);

  const log=path.join(accepted.dir,'out.log');
  const prefix='x'.repeat(FOLLOW.chunkBytes-4);
  const firstPiece=prefix+marker.slice(0,7);
  fs.writeFileSync(log,firstPiece);
  const partial=await f.tools().follow(f.lent.row(id));
  assert.ok(partial.next_offset<=Buffer.byteLength(prefix),'live trailing bytes are withheld across a partial marker');
  assert.ok(!partial.chunk.includes(marker.slice(0,7)));
  fs.appendFileSync(log,marker.slice(7)+'\npublic line\n');
  fs.writeFileSync(path.join(accepted.dir,'out','receipt.txt'),'inert output');
  await f.end(id);
  const tools=f.tools(), done=f.lent.row(id);
  const a=await tools.follow(done), b=await tools.follow(done,{offset:a.next_offset});
  assert.equal(a.chunk+b.chunk,prefix+'*'.repeat(marker.length)+'\npublic line\n');
  assert.equal(b.next_offset,fs.statSync(log).size);
  const old=tools.owner.get(id), manifest=fs.readFileSync(path.join(done.dir,'manifest.json'));
  assert.equal(done.manifest_sha256,sha(manifest));
  assert.equal(old.manifest.sources.patched.epoch,7);
  assert.equal(old.manifest.sources.patched.measured.patch_sha256,sha('inert patch bytes'));
  assert.equal(old.manifest.sources.pinned.measured.tree_sha,fixtureTree);
  assert.deepEqual(old.manifest.files.map(row=>row.path),['receipt.txt']);
  await f.end(blocked.run_id);
  assert.equal(f.lent.row(blocked.run_id).state,'succeeded','queued same-resource run reaches terminal after the first run');
  assert.ok(f.lent.purge({force:true}).includes(id));
  assert.equal(tools.owner.get(id).bytes,'purged');
  assert.equal(fs.existsSync(path.join(done.dir,'out','receipt.txt')),false,'purge removes the output bytes');
  assert.equal(fs.existsSync(log),false,'purge removes the run log');
  assert.deepEqual(tools.owner.get(id).manifest,old.manifest);
  assert.deepEqual(fs.readFileSync(path.join(done.dir,'manifest.json')),manifest);

  const starts=f.launches.length, rows=f.db.prepare('SELECT count(*) n FROM lent_runs').get().n;
  const reopened=f.reopen();
  try {
    const replay=f.make(reopened);
    assert.deepEqual(start(replay,input),{run_id:id,state:'succeeded',replayed:true});
    assert.throws(()=>start(replay,{...input,sourceFacts:{...input.sourceFacts,patched:'different frozen source'}}),
      {code:'idempotency_conflict'});
  } finally { reopened.close(); }
  await immediate();
  assert.equal(f.launches.length,starts);
  assert.equal(f.db.prepare('SELECT count(*) n FROM lent_runs').get().n,rows);
});

test('a generation change during fixture preparation refuses the run before fake launch',async t=>{
  let current=7;
  const f=fixture(t,{duringMaterialize:()=>{current=8;}});
  const frozen=f.source.freezeClaim({repo:'example/fixture',request_id:'req_lent_fixture',claim_id:'claim_fixture',
    epoch:7,base_sha:fixtureCommit,patch:'inert patch bytes',mirror:'/fixture/never-open'});
  const {run_id:id}=start(f.lent,{claim:{claim_id:frozen.claim_id,epoch:7},sources:{patched:frozen},
    sourceFacts:{patched:f.source.digestOf(frozen)},stillCurrent:()=>current===frozen.epoch});
  await f.advance();
  assert.deepEqual([f.lent.row(id).state,f.lent.row(id).cause],['failed','source_changed']);
  assert.equal(f.launches.length,0);
});
