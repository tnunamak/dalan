#!/usr/bin/env node
// W1 pool cap K on the product Store: K defaults to each worker's live job limit, every new charge is refused at K across
// subjects, retries and held claims are not new charges, configuration needs the owner and the current generation, and
// (Amendment 1) a second tenant is always refused in v1 with its reasons named.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { Store } from '../src/store.mjs';
import { fixtureEdit } from '../src/test-support/witnessed-db.mjs';
import { parseWorkers } from '../src/workers.mjs';
import { W1_DEFAULT_POOL_CAP_K } from '../src/w1-pool.mjs';
// The go-live switch is read at call time (w1Live). The proofs above assert W1 caps and order, so they run with it on; the block at the
// end runs with it off, and the switch is put back as it was.
const w1Before=process.env.DALAN_W1_LIVE;
const setW1=on=>{ if(on) process.env.DALAN_W1_LIVE='1'; else delete process.env.DALAN_W1_LIVE; };
setW1(true);

const MIN=60000, LEASE=60*MIN, CAP=10;
const root=join(homedir(),'.tmp'), dir=mkdtempSync(join(root,'dalan-w1-pool-'));
let now=Date.parse('2026-12-14T00:00:00.000Z');
const limits={intervalMs:10*MIN,maxCount:3,silenceMs:20*MIN,leaseMs:LEASE,laneCapacity:CAP};
const open=(name,options={})=>new Store(join(dir,`${name}.db`),{now:()=>now,random:()=>0.5,capacity:CAP,limits,...options});
const payload=id=>({schema_version:1,request_id:id,brief:`pool ${id}`,inputs:[],expected_output:'one result',execution_scope:'read-only'});
const submit=(s,...ids)=>{for(const id of ids){s.submit(payload(id),'thread_fake','env_fake','owner');s.db.prepare("UPDATE notifications SET state='delivered' WHERE request_id=?").run(id);}};
const refused=(code)=>error=>error?.code===code&&JSON.parse(error.message).error===code;
const pool=s=>s.pools().pools.find(p=>p.pool==='dot');
const pass=message=>console.log(`PASS ${message}`);

try {
  {
    const s=open('default');
    assert.equal(W1_DEFAULT_POOL_CAP_K,8);
    const audit=JSON.stringify(s.pools().audit);
    submit(s,'d1');
    s.claim('d1','dot','subject_a',CAP);
    const p=pool(s);
    assert.equal(s.workerClaimLimit('dot'),W1_DEFAULT_POOL_CAP_K,'per-principal lanes do not bound the worker, so K falls back to 8');
    assert.deepEqual([p.cap_k,p.cap_k_source,p.cap_k_configured,p.generation,p.recorded,p.updated_by,p.charges,p.enrolled_tenants],[W1_DEFAULT_POOL_CAP_K,'worker_limit',null,1,true,'default',1,1],
      'the Store records the default row when it opens; K follows the worker job limit');
    assert.equal(JSON.stringify(s.pools().audit),audit,'a claim writes no configuration');
    assert.deepEqual(p.tenants.map(t=>[t.tenant,t.cap_c,t.cap_c_recorded]),[['owner',W1_DEFAULT_POOL_CAP_K,null]],'the bridge owner is the single tenant; C_t = K');
    assert.equal(s.pools().audit[0].kind,'default');
    s.db.close();
  }
  pass('the default K is the worker job limit (8 with per-principal lanes), recorded when the Store opens, with the owner as the one tenant; a claim writes no configuration');

  {
    // Two workers, worker_lane_capacity 8 and max_claimed_outer_assignments 8: K cuts no live capacity.
    const workers=parseWorkers({workers:{dot:{connections:[{issuer:'https://fixture.invalid',subject:'dot-a',client_id:'fixture-client'}]},
      muse:{connections:[{issuer:'https://fixture.invalid',subject:'muse-a',client_id:'fixture-client'}]}}});
    const both=(name,extra={})=>new Store(join(dir,`${name}.db`),{now:()=>now,random:()=>0.5,capacity:8,limits:{...limits,laneCapacity:8,...extra},workers});
    const queue=(s,worker,ids)=>{for(const id of ids){const work=payload(id);s.submit(work,{mode:'none'},'','owner',false,null,'normal',null,work,null,worker);}};
    const s=both('live-limit');
    const ids=worker=>Array.from({length:9},(_,i)=>`${worker}-${i+1}`);
    queue(s,'dot',ids('dot'));queue(s,'muse',ids('muse'));
    for(const worker of ['dot','muse']) for(const id of ids(worker).slice(0,8)) s.claim(id,`${worker}-run`,`${worker}-a`,8,null,worker);
    const view=s.pools().pools;
    assert.deepEqual(['dot','muse'].map(w=>{const p=view.find(x=>x.pool===w);return [p.cap_k,p.cap_k_source,p.charges];}),[[8,'worker_limit',8],[8,'worker_limit',8]],'each worker holds 8 grants at once, 16 in all');
    assert.throws(()=>s.claim('dot-9','dot-run','dot-a',8,null,'dot'),error=>['capacity_full','capacity_unavailable'].includes(JSON.parse(error.message).error),'the ninth grant for one worker is refused');
    assert.equal(s.freeLanes('dot-a','dot'),0);
    s.db.close();
    const capped=both('live-limit-max',{workerMaxClaims:{muse:5}});
    assert.deepEqual(['dot','muse'].map(w=>capped.pools().pools.find(x=>x.pool===w).cap_k),[8,5],'worker_max_claims {muse:5} gives that pool K = 5; the other keeps 8');
    queue(capped,'muse',ids('muse').slice(0,6));
    for(const id of ids('muse').slice(0,5)) capped.claim(id,'muse-run','muse-a',8,null,'muse');
    assert.throws(()=>capped.claim('muse-6','muse-run','muse-a',8,null,'muse'),error=>JSON.parse(error.message).error==='capacity_full','the worker claim cap keeps its own refusal when K equals it');
    capped.db.close();
    // A bridge that raised max_claimed_outer_assignments to 10 but left worker_lane_capacity unset (advice 6) runs 10
    // jobs at once today, so its default K is 10, not 6.
    const wide=new Store(join(dir,'live-limit-wide.db'),{now:()=>now,random:()=>0.5,capacity:10,limits:{...limits,laneCapacity:undefined},workers});
    assert.equal(wide.workerClaimLimit('dot'),10);
    queue(wide,'dot',Array.from({length:10},(_,i)=>`wide-${i+1}`));
    for(let i=1;i<=10;i++) wide.claim(`wide-${i}`,'dot-run','dot-a',10,null,'dot');
    assert.equal(wide.pools().pools.find(x=>x.pool==='dot').charges,10,'all 10 grants a bridge gives today still fit under the default K');
    wide.db.close();
  }
  pass('K defaults to each worker job limit: two workers hold 8 each and the ninth is refused; worker_max_claims sets that pool K alone');

  {
    const s=open('cap');
    submit(s,'a1','a2','b1','b2');
    s.setPoolCap('dot',3,1,'operator');
    const a1=s.claim('a1','dot','subject_a',CAP,null,'dot','run-a');
    s.claim('a2','dot','subject_a',CAP);
    s.claim('b1','other','subject_b',CAP);
    const before=s.db.prepare("SELECT count(*) n FROM claims").get().n;
    assert.throws(()=>s.claim('b2','other','subject_b',CAP),refused('capacity_unavailable'),'K refuses the (K+1)th grant across two subjects');
    assert.equal(s.db.prepare("SELECT count(*) n FROM claims").get().n,before,'a refusal writes no claim');
    assert.equal(s.get('b2').status,'queued');
    assert.equal(s.claim('a1','dot','subject_a',CAP,null,'dot','run-a').claim_id,a1.claim_id,'an exact retry at cap still returns its grant');
    assert.equal(s.claim('a1','dot','subject_a',CAP,null,'dot','run-a').duplicate,true);
    assert.equal(s.freeLanes('subject_b','dot',CAP,CAP),0,'lane advice never invites a claim K refuses');
    s.finish('a1',a1.claim_id,'completed','done','done','subject_a');
    assert.equal(s.claim('b2','other','subject_b',CAP).duplicate,false,'a released seat admits the next grant');
    s.db.close();
  }
  pass('K refuses the (K+1)th grant across subjects; an exact retry at cap succeeds; release admits again');

  {
    const s=open('cut');
    submit(s,'c1','c2','c3','c4');
    const grants=['c1','c2','c3'].map(id=>s.claim(id,'dot','subject_a',CAP));
    const generation=pool(s).generation;
    const cut=s.setPoolCap('dot',1,generation,'operator');
    assert.deepEqual([cut.cap_k,cut.charges,cut.over_cap,cut.generation],[1,3,true,generation+1],'a cap cut below charges is accepted and shown over cap');
    assert.equal(s.db.prepare("SELECT count(*) n FROM claims c JOIN assignments a USING(request_id) WHERE a.status='claimed' AND c.state='active'").get().n,3,'a cap cut frees no lane');
    assert.throws(()=>s.claim('c4','dot','subject_a',CAP),refused('capacity_unavailable'),'over cap refuses fresh grants');
    // W1-06: the cut also stops the list advice at once, and an occupied seat cannot be moved to another pool or tenant.
    assert.equal(s.freeLanes('subject_a','dot'),0,'the advice offers no seat while over cap');
    assert.throws(()=>s.db.prepare("UPDATE claims SET worker='muse' WHERE request_id='c1'").run(),/immutable/,'an occupied seat cannot be transferred to another pool');
    assert.deepEqual({...s.db.prepare("SELECT worker,state FROM claims WHERE request_id='c1'").get()},{worker:'dot',state:'active'});
    s.finish('c1',grants[0].claim_id,'completed','done','done','subject_a');
    assert.throws(()=>s.claim('c4','dot','subject_a',CAP),refused('capacity_unavailable'),'still over cap after one release');
    s.finish('c2',grants[1].claim_id,'completed','done','done','subject_a');
    s.finish('c3',grants[2].claim_id,'completed','done','done','subject_a');
    assert.equal(s.claim('c4','dot','subject_a',CAP).duplicate,false,'under cap admits again');
    s.db.close();
  }
  pass('a cap cut refuses fresh grants until under cap and frees nothing');

  {
    const s=open('witness');
    assert.throws(()=>s.setPoolCap('dot',4,1,'worker:subject_a'),refused('config_authority_required'),'a worker principal cannot set K');
    assert.throws(()=>s.setPoolCap('dot',4,1,'dot'),refused('config_authority_required'));
    s.setPoolCap('dot',4,1,'operator');
    assert.throws(()=>s.setPoolCap('dot',9,1,'operator'),refused('generation_conflict'),'a stale generation is refused');
    assert.throws(()=>s.setPoolCap('dot',9,7,'operator'),refused('generation_conflict'));
    assert.throws(()=>s.setPoolCap('dot',65,2,'operator'),refused('invalid_cap'));
    assert.equal(pool(s).cap_k_source,'configured');
    assert.throws(()=>s.setPoolCap('nobody',4,0,'operator'),refused('invalid_pool'));
    assert.equal(pool(s).cap_k,4);
    // Raw writes outside the Store's configuration transition, deletes, backdating and audit rewrites all abort.
    for(const sql of ["UPDATE w1_pools SET cap_k=64","DELETE FROM w1_pools","INSERT INTO w1_pools VALUES('x',64,1,1,'p','a','t')",
      "DELETE FROM w1_pool_audit","UPDATE w1_pool_audit SET actor='x'","DELETE FROM w1_tenants","UPDATE w1_tenants SET cap_c=64","UPDATE w1_pools SET enrolled_tenants=2"])
      assert.throws(()=>s.db.exec(sql),/requires the pool configuration witness|retained history|append-only|generation must advance/,sql);
    s.withPoolWitness(()=>{
      assert.throws(()=>s.db.exec("UPDATE w1_pools SET generation=generation-1"),/generation must advance/,'generation cannot go back');
      assert.throws(()=>s.db.exec("UPDATE w1_pools SET generation=generation+1,updated_at='2000-01-01T00:00:00.000Z'"),/without backdating/,'updated_at cannot go back');
      assert.throws(()=>s.db.exec("UPDATE w1_pools SET cap_k=64"),/generation must advance/,'a write must take the next generation');
      assert.throws(()=>s.db.exec("UPDATE w1_pools SET enrolled_tenants=0,generation=generation+1"),/CHECK constraint/,'the recorded tenant count stays at least 1 (M-410: it is a recorded count, not the constant 1)');
    });
    s.db.close();
    // A second connection (for example the sqlite3 shell) has no witness at all.
    const raw=new DatabaseSync(join(dir,'witness.db'));
    assert.throws(()=>raw.exec("UPDATE w1_pools SET cap_k=64"),/w1_pool_witness/);
    raw.close();
    const reopened=open('witness');
    assert.equal(pool(reopened).cap_k,4,'K survives reopen');
    const live=reopened.setPoolCap('dot',null,2,'operator');
    assert.deepEqual([live.cap_k,live.cap_k_source],[W1_DEFAULT_POOL_CAP_K,'worker_limit'],'set-cap live returns K to the worker job limit');
    assert.deepEqual(reopened.pools().audit.map(a=>[a.kind,a.generation,a.actor,a.next.cap_k]),[['set_cap',3,'operator',null],['set_cap',2,'operator',4],['default',1,'default',null]]);
    reopened.db.close();
  }
  pass('configuration needs the owner and the current generation; raw, backdated or deleting writes abort');

  {
    const s=open('tenants');
    submit(s,'t1','t2','t3','t4');
    s.setPoolCap('dot',3,1,'operator');
    s.enrollTenant('dot','owner',1,2,'operator');
    assert.deepEqual(pool(s).tenants.map(t=>[t.tenant,t.cap_c,t.cap_c_recorded]),[['owner',3,1]],'a recorded C_t is shown but C_t = K');
    for(const id of ['t1','t2','t3']) s.claim(id,'dot','subject_a',CAP);
    assert.throws(()=>s.claim('t4','dot','subject_b',CAP),refused('capacity_unavailable'),'with one tenant, K is the only cap');
    const before=JSON.stringify(s.pools());
    const second=(capC,generation=3)=>{ try { s.enrollTenant('dot','second',capC,generation,'operator'); } catch(error) { assert.equal(error.code,'tenant_enrollment_refused'); return JSON.parse(error.message); } assert.fail('a second tenant was enrolled'); };
    const gates=['tenant_fairness_domain_not_in_chooser','two_principal_approval_not_enforced'];
    assert.deepEqual(second(null).reasons,['tenant_caps_missing',...gates],'a second tenant without C_t is refused, reason named');
    assert.deepEqual(second(3).reasons,['tenant_caps_exceed_k',...gates],'C_t values with sum > K are refused');
    const refusal=second(2);
    assert.deepEqual(refusal.reasons,gates,'C_t values with sum <= K are still refused: the tenant D and two-principal gates are off');
    assert.equal(refusal.enrolled_tenants,1);
    assert.equal(JSON.stringify(s.pools()),before,'a refused enrollment writes nothing');
    s.db.close();
  }
  pass('with one tenant K is the only cap; a second tenant is refused as tenant_enrollment_refused with its reasons named');

  {
    // R-139: a recorded count that disagrees with the rows is a typed refusal, not a plain Error.
    const s=open('tenant-count');
    s.setPoolCap('dot',3,pool(s).generation,'operator');
    s.withPoolWitness(()=>s.db.exec("UPDATE w1_pools SET enrolled_tenants=2,generation=generation+1 WHERE pool='dot'"));
    const generation=pool(s).generation;
    assert.throws(()=>s.enrollTenant('dot','second',1,generation,'operator'),error=>error?.code==='tenant_enrollment_refused'&&JSON.parse(error.message).reasons.includes('tenant_count_record_mismatch'));
    submit(s,'c1');
    assert.throws(()=>s.claim('c1','dot','subject_a',CAP),error=>error?.code==='tenant_partitions_unbuilt'&&/no Dalan command removes an enrolled tenant/.test(JSON.parse(error.message).fix));
    s.db.close();
  }
  pass('a recorded tenant count that disagrees with the rows is a typed refusal, and the grant refusal names a fix that exists');

  {
    const s=open('conjunctive');
    submit(s,'k1','k2');
    const capped=open('conjunctive-max',{limits:{...limits,workerMaxClaims:{dot:1}}});
    capped.setPoolCap('dot',8,1,'operator');
    submit(capped,'m1','m2');
    capped.claim('m1','dot','subject_a',CAP);
    assert.throws(()=>capped.claim('m2','other','subject_b',CAP),/capacity_full/,'the configured worker claim cap still refuses when K has room');
    capped.db.close();
    const narrow=open('conjunctive-limit',{capacity:1});
    narrow.setPoolCap('dot',8,1,'operator');
    submit(narrow,'n1','n2');
    narrow.claim('n1','dot','subject_a',1);
    assert.throws(()=>narrow.claim('n2','dot','subject_a',1),/capacity_full/,'the existing lane limit still refuses when K has room');
    assert.equal(pool(narrow).charges,1);assert.equal(pool(narrow).cap_k,8);
    narrow.db.close();
    s.setPause('maintenance');
    assert.throws(()=>s.claim('k2','dot','subject_a',CAP),/paus/i,'a paused bridge still refuses when K has room');
    s.setPause(null);
    s.db.close();
  }
  pass('existing worker cap, lane limit and pause refusals still apply when K has room');

  // W1-05 (audit ruling): a retained charge counts exactly once toward K, while its run is held and after its job is
  // cancelled with the stop still unproved. The worker holds a write tool acting outside the claim, so expiry holds.
  {
    const s=open('held-once');
    s.db.prepare("INSERT INTO registered_tools(name,description,input_schema,class,handler,schema_hash,enabled,created_at) VALUES(?,?,?,'write',?,?,1,?)")
      .run('fixture_publish','fixture tool','{}',JSON.stringify({kind:'command'}),'0'.repeat(64),s.stamp());
    s.db.prepare('INSERT INTO tool_grants(tool,worker,granted_at,expires_at,scope) VALUES(?,?,?,?,?)').run('fixture_publish','dot',s.stamp(),null,null);
    s.startedMs=now-LEASE;
    submit(s,'h1','h2','h3');
    s.setPoolCap('dot',2,pool(s).generation,'operator');
    s.claim('h1','dot','subject_a',CAP);
    now+=LEASE+MIN;
    assert.deepEqual(s.sweepStaleLeases().held,['h1'],'expiry holds the run');
    assert.equal(s.db.prepare('SELECT count(*) n FROM stop_unproved_holds WHERE request_id=? AND resolved_at IS NULL').get('h1').n,1);
    assert.equal(pool(s).charges,1,'a held claim with an open hold is one charge, not two');
    s.claim('h2','dot','subject_a',CAP);
    assert.equal(pool(s).charges,2);
    assert.throws(()=>s.claim('h3','dot','subject_b',CAP),refused('capacity_unavailable'),'the held seat still counts toward K');
    s.cancel('h1');
    assert.equal(s.get('h1').status,'cancelled');
    assert.equal(pool(s).charges,2,'cancelled with its stop unproved, the job keeps exactly one charge');
    assert.throws(()=>s.claim('h3','dot','subject_b',CAP),refused('capacity_unavailable'));
    s.db.close();
  }
  pass('a retained charge counts once toward K while held and after cancel without stop proof');

  // W1-05 (audit ruling): K is per pool, so a credential rotation (a new subject), a reconnect (a new run and acquisition
  // under the same subject) or a bridge restart does not reset it.
  {
    const name='rotation';
    let s=open(name);
    submit(s,'r1','r2','r3');
    s.setPoolCap('dot',2,pool(s).generation,'operator');
    s.claim('r1','dot-run-1','subject_a',CAP,null,'dot','run-1');
    s.claim('r2','dot-run-2','subject_rotated',CAP,null,'dot','run-2');
    assert.throws(()=>s.claim('r3','dot-run-3','subject_a',CAP,null,'dot','run-3'),refused('capacity_unavailable'),'a reconnect gets no fresh K');
    assert.throws(()=>s.claim('r3','dot-run-4','subject_next',CAP,null,'dot','run-4'),refused('capacity_unavailable'),'a rotated credential gets no fresh K');
    s.db.close(); s=open(name);
    assert.equal(pool(s).charges,2,'a restart keeps both charges');
    assert.throws(()=>s.claim('r3','dot-run-5','subject_next',CAP,null,'dot','run-5'),refused('capacity_unavailable'),'a restart gets no fresh K');
    s.db.close();
  }
  pass('credential rotation, reconnect and restart do not reset K');

  // W1-05 (v3 W1.1 line 104: "migration/legacy claims and retained charges count"): a claim row written before claims.worker existed
  // carries the column default 'unknown' (the store.mjs migration that added the column). It is still a held seat of the job's pool.
  {
    const s=open('migration-claim');
    submit(s,'g1','g2');
    s.setPoolCap('dot',1,pool(s).generation,'operator');
    s.claim('g1','dot-run-1','subject_a',CAP,null,'dot','run-1');
    const guard=s.db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='claims_worker_immutable'").get().sql;
    s.db.exec('DROP TRIGGER claims_worker_immutable');
    fixtureEdit(s.db,()=>s.db.prepare("UPDATE claims SET worker='unknown' WHERE request_id='g1'").run());
    s.db.exec(guard);
    assert.equal(s.db.prepare("SELECT worker FROM claims WHERE request_id='g1'").get().worker,'unknown');
    assert.equal(pool(s).charges,1,'a migrated claim with no worker counts once against the pool its job targets');
    assert.throws(()=>s.claim('g2','dot-run-2','subject_b',CAP,null,'dot','run-2'),refused('capacity_unavailable'),'the migrated seat still counts toward K');
    s.db.close();
  }
  pass('a migrated claim with no recorded worker counts against the pool its job targets');

  // M-400: a legacy claim whose job has no recorded target (the empty migration default; the column is NOT NULL, so a
  // NULL target cannot be stored) still holds a seat: it counts against the default (first configured) pool, once.
  {
    const s=open('migration-no-target');
    submit(s,'n1','n2');
    s.setPoolCap('dot',1,pool(s).generation,'operator');
    s.claim('n1','dot-run-1','subject_a',CAP,null,'dot','run-1');
    for(const [table,column] of [['claims','worker'],['assignments','target_worker']]) {
      const guard=s.db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?").get(`${table}_${column}_immutable`).sql;
      s.db.exec(`DROP TRIGGER ${table}_${column}_immutable`);
      fixtureEdit(s.db,()=>s.db.prepare(`UPDATE ${table} SET ${column}=? WHERE request_id='n1'`).run(column==='worker'?'unknown':''));
      s.db.exec(guard);
    }
    assert.equal(pool(s).charges,1,'a legacy claim with no recorded target counts once against the default pool');
    assert.throws(()=>s.claim('n2','dot-run-2','subject_b',CAP,null,'dot','run-2'),refused('capacity_unavailable'),'the untargeted legacy seat still counts toward K');
    s.db.close();
  }
  pass('a legacy claim with no recorded target counts against the default pool');

  // M-401: with no finite live limit, K falls back to W1_DEFAULT_POOL_CAP_K instead of becoming Infinity or NaN.
  {
    const s=open('no-live-limit');
    for(const limit of [Infinity,NaN]) {
      s.workerClaimLimit=()=>limit;
      assert.equal(pool(s).cap_k,W1_DEFAULT_POOL_CAP_K,`a ${limit} live limit gives K = ${W1_DEFAULT_POOL_CAP_K}`);
    }
    s.db.close();
  }
  pass('K falls back to the default pool cap when the live limit is not finite');

  // W1 off: the pool cap K is not enforced, so claims keep today's worker limits (the gate is behind w1Live: assertPoolCapacity, poolRoom).
  setW1(false);
  {
    const s=open('pool-off');
    submit(s,'o1','o2');
    s.setPoolCap('dot',1,pool(s).generation,'operator');
    s.claim('o1','dot-run-1','subject_a',CAP,null,'dot','run-1');
    s.claim('o2','dot-run-2','subject_b',CAP,null,'dot','run-2');
    assert.equal(s.db.prepare("SELECT count(*) n FROM claims WHERE state='active'").get().n,2,'a second claim is granted past K=1 while W1 is off');
    s.db.close();
  }
  pass('with W1 off the pool cap does not refuse a claim');

  // R-054: a bridge upgraded from a release whose w1_pools pinned enrolled_tenants=1, with recorded pools and tenants
  // (every live bridge), must still open: the rebuild must not trip the w1_tenants foreign key.
  {
    const file=join(dir,'pre-m410.db');
    const raw=new DatabaseSync(file);
    raw.exec(`PRAGMA foreign_keys=ON;
      CREATE TABLE w1_pools(pool TEXT PRIMARY KEY, cap_k INTEGER CHECK(cap_k IS NULL OR cap_k BETWEEN 0 AND 64),
        enrolled_tenants INTEGER NOT NULL CHECK(enrolled_tenants=1), generation INTEGER NOT NULL CHECK(generation>=1),
        profile TEXT NOT NULL, updated_by TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE w1_tenants(pool TEXT NOT NULL REFERENCES w1_pools(pool), tenant TEXT NOT NULL,
        cap_c INTEGER CHECK(cap_c IS NULL OR cap_c BETWEEN 0 AND 64), generation INTEGER NOT NULL, PRIMARY KEY(pool,tenant));
      INSERT INTO w1_pools VALUES('dot',4,1,2,'worker:dot','operator','2026-12-17T00:00:00.000Z');
      INSERT INTO w1_tenants VALUES('dot','owner',NULL,1);`);
    raw.close();
    const s=new Store(file,{now:()=>now,random:()=>0.5,capacity:CAP,limits});
    assert.equal(pool(s).cap_k,4,'the recorded cap survives the rebuild');
    assert.equal(s.db.prepare("SELECT count(*) n FROM w1_tenants WHERE pool='dot'").get().n,1,'tenant rows survive');
    assert.deepEqual(s.db.prepare('PRAGMA foreign_key_check').all(),[],'no broken foreign keys');
    assert.equal(s.db.prepare('PRAGMA foreign_keys').get().foreign_keys,1,'foreign keys are back on');
    s.db.close();
  }
  pass('R-054 a pre-M-410 pool table with tenants is rebuilt on open');
} finally { if(w1Before===undefined) delete process.env.DALAN_W1_LIVE; else process.env.DALAN_W1_LIVE=w1Before; rmSync(dir,{recursive:true,force:true}); }
