// v3 W6.1 revocation: "a bound queued job with no other already approved eligible route settles `worker_authority_revoked`".
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {Store} from '../src/store.mjs';
import {AsStore} from '../src/as-store.mjs';
import {refusalText} from '../src/requester-advice.mjs';

const delivery={mode:'none'};
const fixture=t=>{
  const store=new Store(':memory:');
  t.after(()=>store.db.close());
  const queue=(id,worker)=>{
    const assignment={request_id:id,schema_version:1,brief:'Pick a label.',inputs:[],expected_output:'One label',execution_scope:'read-only'};
    store.submit(assignment,delivery,null,`owner-${id}`,false,null,'normal',null,assignment,null,worker,null,'none');
    return id;
  };
  return {store,queue};
};

test('queued job for a removed worker settles worker_authority_revoked and is never offered again',t=>{
  const {store,queue}=fixture(t);
  const id=queue('job-removed','gone');
  assert.deepEqual(store.settleRevokedWorkerJobs({worker:'gone'}),[id]);
  const view=store.get(id);
  assert.equal(view.status,'cancelled');
  assert.equal(view.cancelled_reason,'worker_authority_revoked');
  assert.ok(view.lifecycle_events.some(e=>e.type==='cancelled'&&e.reason==='worker_authority_revoked'&&e.actor==='system'),'requester-visible cancel event carries the reason');
  assert.throws(()=>store.claim(id,'gone-claimant'));
  assert.deepEqual(store.settleRevokedWorkerJobs({worker:'gone'}),[],'a second settle is a no-op');
  assert.match(refusalText('worker_authority_revoked'),/^worker_authority_revoked: .+ .+/);
});

test('a job queued for another worker is untouched',t=>{
  const {store,queue}=fixture(t);
  const gone=queue('job-gone','gone'),kept=queue('job-kept','stays');
  assert.deepEqual(store.settleRevokedWorkerJobs({worker:'gone'}),[gone]);
  assert.equal(store.get(kept).status,'queued');
  assert.equal(store.get(kept).cancelled_reason,null);
});

test('a connection revoke without removal leaves the job queued',t=>{
  const {store,queue}=fixture(t);
  const id=queue('job-paired','stays');
  const dir=fs.mkdtempSync(path.join(process.env.DOT_BRIDGE_TEST_TMP??path.join(os.homedir(),'.tmp'),'w6a-as-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const auth=new AsStore(path.join(dir,'auth.db'));
  t.after(()=>auth.db.close());
  auth.revokeGrant('grant-of-stays','owner_revoked');
  assert.equal(store.get(id).status,'queued','connection revoke is a separate store and never settles jobs');
  // The worker is still in workers.json at the next start, so the sweep keeps its job.
  assert.deepEqual(store.settleRevokedWorkerJobs({keep:['stays']}),[]);
  assert.equal(store.get(id).status,'queued');
});

test('the start-time sweep settles a job left queued for a worker removed while the service was stopped',t=>{
  const {store,queue}=fixture(t);
  const orphan=queue('job-orphan','removed-offline'),kept=queue('job-ok','stays');
  assert.deepEqual(store.settleRevokedWorkerJobs({keep:['stays']}),[orphan]);
  assert.equal(store.get(orphan).cancelled_reason,'worker_authority_revoked');
  assert.equal(store.get(kept).status,'queued');
});

// Falsifier for a boot crash loop: the bridge settles removed workers' jobs at every start. A job whose cancel throws
// must stay queued and be reported, never undo the other settlements or throw out of the settle (which would stop the boot).
test('a queued job that cannot settle stays queued and is reported, and the others still settle',t=>{
  const {store,queue}=fixture(t);
  const good=queue('req_revoked_settles','gone'), bad=queue('req_revoked_cannot_cancel','gone'), kept=queue('req_kept_worker','kept');
  const cancel=store.cancelInTransaction.bind(store);
  store.cancelInTransaction=(id,...rest)=>{ if(id===bad) throw new Error('fixture cancel refused'); return cancel(id,...rest); };
  let report;
  assert.doesNotThrow(()=>{ report=store.settleRevokedWorkerJobsReport({keep:['kept']}); });
  assert.deepEqual(report.settled,[good]);
  assert.deepEqual(report.held.map(h=>[h.request_id,h.worker]),[[bad,'gone']]);
  assert.match(report.held[0].error,/fixture cancel refused/);
  const status=id=>store.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(id).status;
  assert.equal(status(good),'cancelled');
  assert.equal(status(bad),'queued','the job that could not settle stays queued for the owner');
  assert.equal(status(kept),'queued');
  assert.deepEqual(store.settleRevokedWorkerJobs({keep:['kept']}),[],'the array form never throws either');
});
