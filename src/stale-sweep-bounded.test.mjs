import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Store} from './store.mjs';

test('ordinary stale sweep bounds examined active rows and reaches an eligible tail',t=>{
  const s=new Store(':memory:'); t.after(()=>s.db.close());
  s.clockAllowsRelease=()=>true;
  const job=s.db.prepare("INSERT INTO assignments(request_id,payload_hash,payload,created_at,status,thread_id,environment_id,target_worker) VALUES(?,?,'{}',?,'claimed','','','dot')");
  const claim=s.db.prepare("INSERT INTO claims(request_id,claimant,claim_id,claimed_at,state,worker) VALUES(?,'fixture',?,?,?,?)");
  s.transaction(()=>{
    const at='2020-01-01T00:00:00.000Z';
    for(let i=0;i<8000;i++){
      const id='history-'+String(i).padStart(5,'0');
      job.run(id,id,at); claim.run(id,id,at,'abandoned','dot');
    }
    for(let i=0;i<130;i++){
      const id='active-'+String(i).padStart(3,'0');
      job.run(id,id,at); claim.run(id,id,at,'active',i===129?'other':'dot');
    }
  });
  let examined=[];
  s.heldAfterStart=c=>{examined.push(c.request_id); return c.request_id!=='active-129';};
  s.fenceReleases=()=>true;
  s.leaseExpired=()=>true;
  s.abandon=id=>{s.db.prepare("UPDATE claims SET state='abandoned' WHERE request_id=?").run(id);return {};};
  const all=[];
  for(let pass=0;pass<3;pass++){
    examined=[];
    const before=s.db.prepare('SELECT total_changes() AS changes').get().changes;
    all.push(...s.sweepStaleLeases());
    assert.ok(examined.length<=64,'examined '+examined.length+' active candidates');
    if(pass<2)assert.equal(s.db.prepare('SELECT total_changes() AS changes').get().changes,before,'discovery alone writes no restore fact');
    assert.equal(examined.filter(id=>id.startsWith('history')).length,0);
  }
  assert.deepEqual(all,['active-129']);
  examined=[];
  assert.deepEqual(s.sweepStaleLeases(),[]);
  assert.equal(examined[0],'active-000','a wrapped pass revisits the held prefix');
});

test('ordinary stale sweep page has two active-index seeks, not a history scan or sort',t=>{
  const s=new Store(':memory:');t.after(()=>s.db.close());
  const activity='COALESCE(last_claim_activity_at,claimed_at)';
  for(const [condition,order] of [[`${activity}=? AND claim_id>?`,'claim_id'],[`${activity}>? AND ${activity}<=?`,`${activity},claim_id`]]){
    const plan=s.db.prepare(`EXPLAIN QUERY PLAN SELECT *,${activity} AS activity
      FROM claims INDEXED BY claims_active_sweep_order WHERE state='active' AND ${condition}
      ORDER BY ${order} LIMIT ?`).all('2020','2021',64).map(row=>row.detail).join(' ');
    assert.match(plan,/SEARCH claims USING INDEX claims_active_sweep_order/);
    assert.doesNotMatch(plan,/SCAN |TEMP B-TREE/);
  }
});
