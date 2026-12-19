import {observeBackground,runBackground,withdrawLocalHandoff} from './background-result.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { writeAtomic } from './as-files.mjs';
import { isPublished, resolveGozar } from './gozar-routes.mjs';

// A service may outlive the installer. Recheck the retained handle and withdraw
// the private handoff whenever the SDK no longer publishes the configured origin.
export function watchServicePublication({ home, configDir, origin, secret, canWrite, onState=()=>{},
  io=fs, schedule=setTimeout, cancel=clearTimeout, write=writeAtomic }) {
  const urlFile = path.join(home, 'resource-url');
  const serviceFile = path.join(configDir, 'service-install.json');
  const workerFile = path.join(configDir, 'route-reference.json');
  let runtime, runtimeKey, expires, lease, delay = 1000;
  const identity = file => {
    try {
      const stat=io.lstatSync(file,{bigint:true});
      const id=[stat.dev,stat.ino,stat.birthtimeNs,stat.ctimeNs,stat.mtimeNs,stat.size];
      if(!stat.isFile()||id.some(part=>typeof part!=='bigint'))throw new Error('handoff identity unavailable');
      return id.join(':');
    } catch(error) { if(error.code==='ENOENT')return null;throw error; }
  };
  const snapshot = file => {
    const id=identity(file);
    if(id===null)return null;
    const text=io.readFileSync(file,'utf8');
    if(identity(file)!==id)throw new Error('handoff observation changed');
    return {id,text};
  };
  const same = (left,right) => left===null||right===null
    ?left===right:left.id===right.id&&left.text===right.text;
  const routeSnapshot = () => {
    const service=snapshot(serviceFile);
    return service!==null?{target:serviceFile,record:service}:{target:workerFile,record:snapshot(workerFile)};
  };
  const current = observed => {
    if(!canWrite())return false;
    const route=routeSnapshot();
    return route.target===observed.route.target&&same(route.record,observed.route.record)&&
      same(snapshot(urlFile),observed.handoff);
  };
  const withdraw = (observed, expectedLease = null) => {
    if(!observed?.handoff||(expectedLease!==null&&lease!==expectedLease)||!current(observed))return;
    // A new handoff with equal bytes is still a distinct inode/generation.
    // Revalidate immediately before the synchronous local removal.
    const result=withdrawLocalHandoff(()=>io.rmSync(urlFile,{force:true}));
    if(result.code)observeBackground(onState,result);
    else { cancel(expires); lease=null; }
  };
  const refresh = async () => {
    let observed;
    try {
      if (!canWrite()) return;
      observed={route:routeSnapshot(),handoff:snapshot(urlFile)};
      const {target,record}=observed.route;
      const value=record===null?null:JSON.parse(record.text);
      const ref=target===serviceFile&&value?{home:value.gozar_home,handle:value.route_handle,custody:value.route_custody}:value;
      if (!ref?.home || !ref.handle) { withdraw(observed); return; }
      const key = JSON.stringify([ref.home, ref.custody]);
      if (key !== runtimeKey) {
        runtime = await resolveGozar({ home: ref.home, custody: ref.custody });
        runtimeKey = key;
      }
      const view = await runtime.routeStatus({ home: ref.home, handle: ref.handle });
      if (!current(observed)) return;
      if (!isPublished(view) || view.published !== origin) { withdraw(observed); return; }
      const validity = view.verification.validUntil;
      const remaining = validity?.known ? Date.parse(validity.value) - Date.now() : 1000;
      if (validity?.known && !(remaining > 0)) { withdraw(observed); delay = 5000; return; }
      const url = `${view.published}/${secret}/mcp\n`;
      if (url !== observed.handoff?.text) write(urlFile, url);
      const qualified={route:observed.route,handoff:snapshot(urlFile)};
      if(!qualified.handoff||!current(qualified)) return;
      cancel(expires);
      const generation={};
      lease=generation;
      expires = schedule(() => runBackground(()=>withdraw(qualified,generation),unconfirmed), Math.max(0, remaining));
      expires.unref();
      delay = Math.max(250, Math.min(5000, remaining / 2));
    } catch {
      if(observed)withdraw(observed);
      else unconfirmed();
    } finally { schedule(tick,delay).unref(); }
  };
  const unconfirmed=()=>observeBackground(onState,{state:'unconfirmed',code:'stale_handoff'});
  const tick=()=>runBackground(refresh,unconfirmed);
  return tick();
}
