import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('/gozar-routes.mjs')) return { format: 'module', shortCircuit: true, source: `
      export const isPublished = view => view?.state === 'published';
      export async function resolveGozar() { return globalThis.__routePublicationStub.runtime; }` };
    if (url.endsWith('/as-files.mjs')) return { format: 'module', shortCircuit: true, source: `
      import fs from 'node:fs';
      export function writeAtomic(file, text) { fs.writeFileSync(file, text); }` };
    return nextLoad(url, context);
  },
});
const { watchServicePublication } = await import('./route-publication.mjs');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const origin = 'https://example.invalid';

function setup(validUntil = { known: false }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'route-publication-'));
  const home = path.join(root, 'home');
  const configDir = path.join(root, 'config');
  fs.mkdirSync(home); fs.mkdirSync(configDir);
  const urlFile = path.join(home, 'resource-url');
  fs.writeFileSync(urlFile, 'stale\n');
  const state = { active: true, calls: 0 };
  globalThis.__routePublicationStub = { runtime: { async routeStatus() {
    state.calls++;
    return { state: 'published', published: origin, verification: { validUntil } };
  } } };
  const watch = () => watchServicePublication({ home, configDir, origin, secret: 's', canWrite: () => state.active });
  return { configDir, state, urlFile, watch };
}

test('withdraws the URL when its config file is gone', async () => {
  const { state, urlFile, watch } = setup();
  watch(); await sleep(60); state.active = false;
  assert.equal(fs.existsSync(urlFile), false);
});

for (const [name, value] of [['unparseable', 'garbage'], ['expired', new Date(Date.now() - 1000).toISOString()]]) {
  test(`withdraws and backs off on ${name} validity`, async () => {
    const { configDir, state, urlFile, watch } = setup({ known: true, value });
    fs.writeFileSync(path.join(configDir, 'route-reference.json'), JSON.stringify({ home: '/gozar', handle: 'h' }));
    watch(); await sleep(120); state.active = false;
    assert.equal(fs.existsSync(urlFile), false);
    assert.ok(state.calls <= 2, `expected backoff, got ${state.calls} routeStatus calls`);
  });
}

test('chooses the target each refresh and withdraws on a reference without home/handle', async () => {
  const { configDir, state, urlFile, watch } = setup();
  fs.writeFileSync(path.join(configDir, 'route-reference.json'), JSON.stringify({ home: '/gozar', handle: 'h' }));
  watch(); await sleep(60);
  assert.equal(fs.existsSync(urlFile), true);
  fs.writeFileSync(path.join(configDir, 'service-install.json'), '{}');
  await sleep(700); state.active = false;
  assert.equal(fs.existsSync(urlFile), false);
});
