// The durable provider has one rule store, shared across processes and package versions.
// Each version loads its own adapter code, as it would after an npm update.
import fs from 'node:fs';
import path from 'node:path';
import { ensureDurableRoute } from '../src/gozar-routes.mjs';

export async function fixture(testing, query, directory, previousStore) {
  const readContext = { ...testing.fakeReadContext({ home: query.home }) };
  if (query.origin) return { gozar: testing.createRouteApi({ readContext }) };
  const { manifest, root } = await testing.fakeRegistry({ id: 'edge', kinds: ['durable'], reach: 'internet', dir: directory });
  const folder = path.join(root, 'providers', 'edge');
  const store = path.join(folder, 'store.json');
  if (previousStore) fs.copyFileSync(previousStore, store);
  // Like the bundled adapters, keep consent tied to the behavior across changes to the module files.
  const file = path.join(folder, 'definition.json');
  const definition = JSON.parse(fs.readFileSync(file));
  definition.adapter.operationalRevision = 1;
  definition.adapter.capabilities.needsAccount = true;
  fs.writeFileSync(file, JSON.stringify(definition));
  // An account switch hides the other account's rules. Version 0.7.6 remembers only the computer name.
  const adapter = path.join(folder, 'index.mjs');
  fs.renameSync(adapter, path.join(folder, 'edge.mjs'));
  fs.writeFileSync(adapter, `
    import edge from './edge.mjs';
    export default { ...edge, durable: { ...edge.durable,
      async observe(ctx) {
        const seen = await edge.durable.observe(ctx);
        return { ...seen, account: seen.identity };
      },
      hasAccount: async () => true, hasOtherAccount: async () => true,
    } };
  `);
  const gozar = testing.createRouteApi({ manifest, root, registryLineage: { id: 'dalan-upgrade', replaces: [] }, readContext });
  return { gozar, store, readContext };
}

if (process.argv[1] === import.meta.filename) {
  const [directory, input, mode] = process.argv.slice(2);
  const query = JSON.parse(input);
  const { gozar, store, readContext } = await fixture(await import('gozar-0.7.6/testing'), query, directory);
  if (mode === 'empty') {
    await gozar.catalogRoutes(query);
    process.send({ store });
  } else {
    const saved = await ensureDurableRoute({ gozar, query, external: !!query.origin, consent: async () => true, remember() {} });
    const config = path.join(process.env.HOME, '.config', 'dalan');
    fs.mkdirSync(config, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(config, 'service-install.json'), JSON.stringify({
      origin: saved.origin, target: query.target, route_handle: saved.handle, gozar_home: query.home,
    }), { mode: 0o600 });
    if (mode === 'kill') {
      // Die during the next check, while the old process still holds its reservation.
      readContext.verifyChallenge = async () => {
        process.send({ saved, store });
        await new Promise(resolve => process.once('message', resolve));
      };
      await gozar.ensureRoute(query);
      throw new Error('The old process should have been killed during verification');
    }
    process.send({ saved, store });
  }
}
