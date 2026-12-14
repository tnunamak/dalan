import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {Store} from '../src/store.mjs';

const scratch=path.join(os.homedir(),'.tmp');fs.mkdirSync(scratch,{recursive:true});
const root=fs.mkdtempSync(path.join(scratch,'lease-migrated-null-'));
const file=path.join(root,'store.sqlite'),start=Date.parse('2026-11-05T12:00:00Z'),id='pre-v56-active-claim';
let now=start,store;
try {
  store=new Store(file,{now:()=>now,limits:{leaseMs:60000,workerRecoverWithoutStopProof:{dot:true}}});
  const payload={schema_version:1,request_id:id,brief:'legacy active claim',inputs:[],expected_output:'result',execution_scope:'read-only'};
  store.submit(payload,{mode:'none'},null,'owner');
  store.claim(id,'worker','subject',1,null,'dot',null,60000);
  store.db.prepare('UPDATE claims SET lease_deadline_at=NULL WHERE request_id=?').run(id);
  // A claim with no stored deadline cannot prove its lease is live, so it counts as expired and the sweep returns it
  // to the queue at once (dot opts into recovery without stop proof; by default the sweep would hold it) (writes under it are refused too; see t3-job-scope-e2e).
  now=start+1;
  assert.equal(store.leaseExpired(store.db.prepare('SELECT * FROM claims WHERE request_id=?').get(id)),true,'a NULL deadline is expired');
  assert.deepEqual(store.sweepStaleLeases(),[id],'a claim with a NULL deadline sweeps on the next pass');
  assert.equal(store.get(id).status,'queued');
} finally {store?.db.close();fs.rmSync(root,{recursive:true,force:true});}
console.log('PASS a claim with no stored lease deadline is treated as expired');
