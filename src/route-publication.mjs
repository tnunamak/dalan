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
  let runtime, runtimeKey, expires, delay = 1000;
  const read = () => {
    const target = io.existsSync(serviceFile) ? serviceFile : workerFile;
    const value = JSON.parse(io.readFileSync(target, 'utf8'));
    return target === serviceFile ? { home: value.gozar_home, handle: value.route_handle, custody: value.route_custody } : value;
  };
  const withdraw = () => {
    cancel(expires);
    const result=withdrawLocalHandoff(()=>io.rmSync(urlFile,{force:true}));
    if(result.code)observeBackground(onState,result);
  };
  const refresh = async () => {
    try {
      if (!canWrite()) return;
      const ref = read();
      if (!ref.home || !ref.handle) { withdraw(); return; }
      const key = JSON.stringify([ref.home, ref.custody]);
      if (key !== runtimeKey) {
        runtime = await resolveGozar({ home: ref.home, custody: ref.custody });
        runtimeKey = key;
      }
      const view = await runtime.routeStatus({ home: ref.home, handle: ref.handle });
      if (!canWrite() || JSON.stringify(read()) !== JSON.stringify(ref)) return;
      if (!isPublished(view) || view.published !== origin) { withdraw(); return; }
      const validity = view.verification.validUntil;
      const remaining = validity?.known ? Date.parse(validity.value) - Date.now() : 1000;
      if (validity?.known && !(remaining > 0)) { withdraw(); delay = 5000; return; }
      const url = `${view.published}/${secret}/mcp\n`;
      let current;
      try { current = io.readFileSync(urlFile, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (url !== current) write(urlFile, url);
      cancel(expires);
      expires = schedule(() => runBackground(()=>{ if (canWrite()) withdraw(); },unconfirmed), Math.max(0, remaining));
      expires.unref();
      delay = Math.max(250, Math.min(5000, remaining / 2));
    } catch (error) {
      if (canWrite() && (error?.code === 'ENOENT' || io.existsSync(serviceFile) || io.existsSync(workerFile))) withdraw();
    } finally { schedule(tick,delay).unref(); }
  };
  const unconfirmed=()=>observeBackground(onState,{state:'unconfirmed',code:'stale_handoff'});
  const tick=()=>runBackground(refresh,unconfirmed);
  return tick();
}
