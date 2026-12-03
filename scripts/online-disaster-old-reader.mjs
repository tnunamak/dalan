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
  const queues=Object.fromEntries([...store.workers.workers.keys()].map(worker=>{
    const pending=store.listPending(worker,{batch:true});
    return [worker,{count:Array.isArray(pending)?pending.length:0}];
  }));
  console.log(JSON.stringify({adapter:'inert OLD exported Store.prototype.listPending; batch:true',at:Number(at),queues,
    counts:db.prepare('SELECT status,count(*) n FROM assignments GROUP BY status ORDER BY status').all()}));
} finally {db.close();}
