import fs from 'node:fs';
import path from 'node:path';
import { writeAtomic } from './as-files.mjs';
import { isPublished, resolveGozar } from './gozar-routes.mjs';
import { addressProblem, addressReport, isRemovedAddress, readAddress } from './service-address.mjs';

// A short time without a proof is normal, for example around a restart or when the proof ran out. One that lasts is told.
export const UNCONFIRMED_AFTER_MS = 5 * 60_000;

// A service may outlive the installer. Recheck the retained handle and withdraw
// the private handoff whenever the SDK no longer publishes the configured origin.
// Returns a reader of what was last seen: {state,origin}, where the state is 'open' or a problem from service-address.mjs. The service goes on without the address.
export function watchServicePublication({ home, configDir, origin, secret, canWrite, clock = () => performance.now() }) {
  const urlFile = path.join(home, 'resource-url');
  const serviceFile = path.join(configDir, 'service-install.json');
  const workerFile = path.join(configDir, 'route-reference.json');
  let runtime, runtimeKey, expires, delay = 1000, seen = null, unconfirmedSince = null;
  const read = () => {
    const target = fs.existsSync(serviceFile) ? serviceFile : workerFile;
    const value = JSON.parse(fs.readFileSync(target, 'utf8'));
    return target === serviceFile ? { home: value.gozar_home, handle: value.route_handle, custody: value.route_custody, target: value.target } : value;
  };
  const withdraw = () => {
    clearTimeout(expires);
    fs.rmSync(urlFile, { force: true });
  };
  const refresh = async () => {
    let ref;
    try {
      if (!canWrite()) return;
      ref = read();
      if (!ref.home || !ref.handle) { withdraw(); return; }
      const key = JSON.stringify([ref.home, ref.custody]);
      if (key !== runtimeKey) {
        runtime = await resolveGozar({ home: ref.home, custody: ref.custody });
        runtimeKey = key;
      }
      let view;
      try { view = await readAddress(runtime, { ...ref, origin }); }
      catch (error) {
        if (!isRemovedAddress(error, ref.handle)) {
          if (canWrite() && JSON.stringify(read()) === JSON.stringify(ref) && ref.handle.kind === 'durable') {
            unconfirmedSince ??= clock();
            if (clock() - unconfirmedSince >= UNCONFIRMED_AFTER_MS && [undefined,'open','unconfirmed'].includes(seen?.state)) seen = { state: 'unconfirmed', origin };
          }
          throw error;
        }
      }
      if (!canWrite() || JSON.stringify(read()) !== JSON.stringify(ref)) return;
      // An address that Gozar cannot look at just now is neither open nor closed: what was seen last stays.
      const problem = view ? addressProblem(view, ref.target) : 'closed';
      if (problem || isPublished(view)) unconfirmedSince = null;
      else if (view.state === 'unverified') unconfirmedSince ??= clock();
      if (problem) seen = addressReport(problem, { ...ref, origin });
      else if (isPublished(view)) seen = { state: 'open', origin };
      else if (unconfirmedSince !== null && clock() - unconfirmedSince >= UNCONFIRMED_AFTER_MS) seen = { state: 'unconfirmed', origin };
      // Opened again but not proved yet: what was wrong before does not hold any more.
      else if (view.state === 'unverified' && !['open', 'unconfirmed'].includes(seen?.state)) seen = null;
      if (problem || !isPublished(view) || view.published !== origin) { withdraw(); return; }
      const validity = view.verification.validUntil;
      const remaining = validity?.known ? Date.parse(validity.value) - Date.now() : 1000;
      if (validity?.known && !(remaining > 0)) { withdraw(); delay = 5000; return; }
      const url = `${view.published}/${secret}/mcp\n`;
      let current;
      try { current = fs.readFileSync(urlFile, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (url !== current) writeAtomic(urlFile, url);
      clearTimeout(expires);
      expires = setTimeout(() => { if (canWrite()) withdraw(); }, Math.max(0, remaining));
      expires.unref();
      delay = Math.max(250, Math.min(5000, remaining / 2));
    } catch (error) {
      if (canWrite() && (error?.code === 'ENOENT' || fs.existsSync(serviceFile) || fs.existsSync(workerFile))) withdraw();
    } finally { setTimeout(refresh, delay).unref(); }
  };
  void refresh();
  return () => seen;
}
