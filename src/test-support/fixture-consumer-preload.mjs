// Test-only preload (node --import), set by scripts/test-runner-env.mjs (the shared test environment) for every test process: when src/store.mjs loads,
// name the consumer of fixture submits (see fixture-consumer.mjs). Nothing else is loaded or changed.
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';

// Any checkout's src/store.mjs: a test may run a copy of the repository (for example one with no git).
const isStore = url => url.startsWith('file:') && url.endsWith('/src/store.mjs');
const patch = new URL('./fixture-consumer.mjs', import.meta.url).href;
registerHooks({
  load(url, context, nextLoad) {
    const result = nextLoad(url, context);
    if (!isStore(url)) return result;
    // Another loader in the chain may leave the source to be read later; read it here so the patch is not lost.
    const source = result.source == null ? readFileSync(fileURLToPath(url), 'utf8')
      : typeof result.source === 'string' ? result.source : new TextDecoder().decode(result.source);
    return { ...result, format: result.format ?? 'module',
      source: `${source}\nimport { nameFixtureConsumer as __nameFixtureConsumer } from ${JSON.stringify(patch)};\n__nameFixtureConsumer(Store);\n` };
  },
});
