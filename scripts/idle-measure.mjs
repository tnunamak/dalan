// real service on an empty home, no request; counts committed WAL transactions
import fs from 'node:fs'; import path from 'node:path';
const root=process.argv[2], secs=Number(process.argv[3]);
const {startStatusBridge,diskHome,prepareHome,dataDir}=await import(path.join(root,'scripts/lib/status-server.mjs'));
const home=diskHome('quiet-idle-'); prepareHome(home); const b=await startStatusBridge(home);
await new Promise(r=>setTimeout(r,70000));
const f=path.join(dataDir(home),'bridge.db'); const count=()=>{const w=fs.readFileSync(f+'-wal'); const P=w.readUInt32BE(8),salt=w.readBigUInt64BE(16);let fr=0,c=0;for(let o=32;o+24+P<=w.length;o+=24+P){if(w.readBigUInt64BE(o+8)!==salt)break;fr++;if(w.readUInt32BE(o+4))c++;}return {fr,c};};
const a=count(); await new Promise(r=>setTimeout(r,secs*1000)); const z=count();
console.log(root.split('/').pop(),{secs,saves:z.c-a.c,pages:z.fr-a.fr,savesPerMinute:((z.c-a.c)*60/secs).toFixed(1)}); await b.end(); process.exit();
