// Inert adapter: OLD has no read-only Store constructor. Never instantiate it.
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
const [old,home,at] = process.argv.slice(2);
const {Store,loadRedeliveryLimits}=await import(pathToFileURL(path.join(old,'src/store.mjs')));
const {PullQueue}=await import(pathToFileURL(path.join(old,'src/pull-queue.mjs')));
const {loadWorkers}=await import(pathToFileURL(path.join(old,'src/workers.mjs')));
const db=new DatabaseSync(path.join(home,'.local/share/dalan/bridge.db'),{readOnly:true});
db.exec('PRAGMA query_only=ON');
try {
  const store=Object.create(Store.prototype);
  store.db=db;
  store.workers=loadWorkers(path.join(home,'.config/dalan/workers.json'),{builtin:true});
  store.limits=loadRedeliveryLimits(path.join(home,'.config/dalan/limits.json'));
  store.nowMs=()=>Number(at);
  store.capacity=6;
  store.destinationProfile=null;
  store.pullQueue=Object.create(PullQueue.prototype);
  store.pullQueue.db=db;store.pullQueue.store=store;
  const queues=Object.fromEntries([...store.workers.workers.keys()].map(worker=>[worker,store.listPending(worker,{batch:true})]));
  // Keep job text in the private receipt; stdout is redirected by the caller.
  console.log(JSON.stringify({adapter:'inert OLD exported Store.prototype.listPending; batch:true',at:Number(at),queues,
    counts:db.prepare('SELECT status,count(*) n FROM assignments GROUP BY status ORDER BY status').all(),
    latest:db.prepare("SELECT request_id,status,created_at,payload,payload_hash FROM assignments ORDER BY created_at DESC,request_id DESC LIMIT 1").get(),
    latest_fixture:db.prepare("SELECT request_id,status,created_at,payload,payload_hash FROM assignments WHERE request_id LIKE '%fixture%' ORDER BY created_at DESC LIMIT 1").get()}));
} finally {db.close();}
