import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {DatabaseSync} from 'node:sqlite';
import {createLentRuns} from './lent-run.mjs';

const active={LoadState:'loaded',ActiveState:'active',Result:'success'};
const inactive={LoadState:'loaded',ActiveState:'inactive',Result:'success'};
const held=()=>Promise.withResolvers();
const flush=()=>new Promise(resolve=>setImmediate(resolve));
function fakeScheduler(t) {
  const timers=new Set();
  const add=(kind,fn,ms)=>{
    const h={kind,fn,ms,unref(){return this;}};timers.add(h);return h;
  };
  const clear=h=>timers.delete(h);
  const scheduler={setInterval:(...args)=>add('interval',...args),setTimeout:(...args)=>add('timeout',...args),
    clearInterval:clear,clearTimeout:clear};
  // The before-image has no injected scheduler. No fixture may create a real timer.
  for(const [name,implementation] of Object.entries(scheduler))t.mock.method(globalThis,name,implementation);
  const list=(kind,ms)=>[...timers].filter(h=>h.kind===kind&&(ms===undefined||h.ms===ms));
  const fire=h=>{assert(timers.has(h));if(h.kind==='timeout')timers.delete(h);h.fn();};
  return {scheduler,list,fire};
}
function fixture(t) {
  const raw=new DatabaseSync(':memory:');
  const root=fs.mkdtempSync(path.join(tmpdir(),'lent-timer-fixture-'));
  const time=Date.parse('2026-12-19T00:00:00Z');
  const calls={show:[],stop:[],reset:[],purgeReads:0};
  const behavior={show:async()=>active,stop:async()=>true};
  const scheduler=fakeScheduler(t);
  const lent=createLentRuns({store:{db:{exec:sql=>raw.exec(sql),prepare:sql=>{
    if(sql.includes('purged_at IS NULL ORDER BY ended_at'))calls.purgeReads++;
    return raw.prepare(sql);
  }}},root,now:()=>time,environments:{},source:{},scheduler:scheduler.scheduler,reconcileMs:30000,
  systemd:{show:unit=>{calls.show.push(unit);return behavior.show(unit);},
    stop:unit=>{calls.stop.push(unit);return behavior.stop(unit);},
    resetFailed:async unit=>{calls.reset.push(unit);}}});
  t.after(()=>{lent.stopTimer();raw.close();fs.rmSync(root,{recursive:true,force:true});});
  const seed=(id)=>{
    const dir=path.join(root,id);fs.mkdirSync(dir);
    raw.prepare(`INSERT INTO lent_runs(id,worker,request_id,tool,schema_hash,idempotency_key,inputs_digest,args_digest,argv,env_name,
      unit,dir,state,resources,wall_ms,sources,plan,created_at) VALUES(?,'worker','fixture','fixture','h','k','in','args','[]','default',?,?,'working',
      '[]',60000,'{}','{}',?)`).run(id,'unit-'+id,dir,new Date(time).toISOString());
    return id;
  };
  return {lent,raw,calls,behavior,seed,...scheduler};
}
test('repeated cancellation owns one watcher pair; terminal settlement clears both immediately',async t=>{
  const f=fixture(t), id=f.seed('repeat');
  await Promise.all([f.lent.cancel(id),f.lent.cancel(id),f.lent.cancel(id)]);
  assert.equal(f.list('interval',500).length,1);
  assert.equal(f.list('timeout',60000).length,1);
  const stale=f.list('interval',500)[0];
  f.behavior.show=async()=>inactive;
  assert.equal((await f.lent.reconcile(id)).state,'cancelled');
  assert.deepEqual(f.list('interval'),[]);
  assert.deepEqual(f.list('timeout'),[]);
  f.calls.show.length=0;stale.fn();await flush();
  assert.deepEqual(f.calls.show,[],'a queued cleared callback cannot reenter reconciliation');
});
test('deadline clears a held watcher, and stopped owners cannot recreate it after a late cancel response',async t=>{
  const f=fixture(t), id=f.seed('deadline');
  await f.lent.cancel(id);
  const observing=held();f.behavior.show=()=>observing.promise;
  const watch=f.list('interval',500)[0];
  f.fire(watch);f.fire(watch);f.fire(watch);await flush();
  assert.deepEqual(f.calls.show,['unit-deadline']);
  f.fire(f.list('timeout',60000)[0]);
  assert.deepEqual(f.list('interval'),[]);
  assert.deepEqual(f.list('timeout'),[]);
  observing.resolve(active);await flush();
  watch.fn();await flush();
  assert.deepEqual(f.calls.show,['unit-deadline']);
  const delayed=held();f.behavior.stop=()=>delayed.promise;
  const cancelling=f.lent.cancel(id);
  f.lent.stopTimer();
  delayed.resolve(true);await cancelling;
  assert.deepEqual(f.list('interval'),[]);
  assert.deepEqual(f.list('timeout'),[]);
});
test('per-run reconciliation is single flight and keeps new cancel intent but discards a changed target',async t=>{
  const f=fixture(t), id=f.seed('held');
  const show=held();f.behavior.show=()=>show.promise;
  const a=f.lent.reconcile(id), b=f.lent.reconcile(id);
  await flush();
  assert.strictEqual(a,b);
  assert.deepEqual(f.calls.show,['unit-held']);
  await f.lent.cancel(id);
  show.resolve(active);
  assert.equal((await a).state,'stopping');
  assert.deepEqual(f.calls.stop,['unit-held','unit-held'],'reconciler observes the cancel recorded during show');
  const next=held();f.behavior.show=()=>next.promise;
  const stale=f.lent.reconcile(id);await flush();
  f.raw.prepare('UPDATE lent_runs SET unit=? WHERE id=?').run('unit-new',id);
  next.resolve(inactive);
  assert.equal((await stale).unit,'unit-new');
  assert.equal(f.lent.row(id).state,'stopping');
  assert.deepEqual(f.calls.reset,[]);
  f.behavior.show=()=>Promise.reject(Error('fake unavailable'));
  await assert.rejects(f.lent.reconcile(id),/fake unavailable/);
  f.behavior.show=async()=>active;
  assert.equal((await f.lent.reconcile(id)).unit,'unit-new','failed flight is cleared for the next read');
});
test('periodic ticks are single flight across stop and restart; retired rounds never purge',async t=>{
  const f=fixture(t);f.seed('one');f.seed('two');
  const delayed=held();f.behavior.show=()=>delayed.promise;
  f.lent.startTimer();f.lent.startTimer();
  assert.equal(f.list('interval',30000).length,1);
  const old=f.list('interval',30000)[0];
  f.fire(old);f.fire(old);f.fire(old);await flush();
  assert.deepEqual(f.calls.show,['unit-one']);
  f.lent.stopTimer();f.lent.startTimer();
  const current=f.list('interval',30000)[0];
  old.fn();f.fire(current);await flush();
  assert.deepEqual(f.calls.show,['unit-one']);
  delayed.resolve(active);await flush();
  assert.equal(f.calls.purgeReads,0);
  assert.deepEqual(f.calls.show,['unit-one'],'retired round never begins the next unit');
  f.behavior.show=async()=>active;
  f.fire(current);await flush();
  assert.deepEqual(f.calls.show,['unit-one','unit-one','unit-two']);
  assert.equal(f.calls.purgeReads,1);
});

test('a retired periodic observation cannot settle, stamp or reset a unit after its await',async t=>{
  const f=fixture(t), id=f.seed('retired');
  const pending=held();f.behavior.show=()=>pending.promise;
  f.lent.startTimer();f.fire(f.list('interval',30000)[0]);await flush();
  assert.deepEqual(f.calls.show,['unit-retired']);
  f.lent.stopTimer();
  pending.resolve({...inactive,Result:'timeout'});await flush();
  const row=f.lent.row(id);
  assert.equal(row.state,'working');
  assert.equal(row.manager_result,null);
  assert.equal(row.ended_at,null);
  assert.deepEqual(f.calls.reset,[]);
  assert.equal(f.calls.purgeReads,0);
});

test('retiring the last cancel watcher before show resolves cannot reissue stop',async t=>{
  const f=fixture(t), id=f.seed('held-watch');
  await f.lent.cancel(id);
  const pending=held();f.behavior.show=()=>pending.promise;
  f.fire(f.list('interval',500)[0]);await flush();
  assert.deepEqual(f.calls.show,['unit-held-watch']);
  f.lent.stopTimer();
  pending.resolve(active);await flush();
  assert.deepEqual(f.calls.stop,['unit-held-watch'],'only the explicitly requested stop before shutdown');
  assert.equal(f.lent.row(id).state,'stopping');
});

test('an explicit reconciliation participating in the shared observation can still settle after the timer stops',async t=>{
  const f=fixture(t), id=f.seed('explicit');
  const pending=held();f.behavior.show=()=>pending.promise;
  f.lent.startTimer();f.fire(f.list('interval',30000)[0]);await flush();
  assert.deepEqual(f.calls.show,['unit-explicit']);
  f.lent.stopTimer();
  const explicit=f.lent.reconcile(id);
  pending.resolve({...inactive,Result:'timeout'});
  assert.equal((await explicit).state,'timed_out');
  assert.deepEqual(f.calls.show,['unit-explicit'],'the qualified explicit read shares the original observation');
  assert.deepEqual(f.calls.reset,['unit-explicit']);
  assert.equal(f.calls.purgeReads,0);
});
