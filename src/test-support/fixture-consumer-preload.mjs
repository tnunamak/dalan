// Test-only preload (node --import), set by scripts/test-runner-env.mjs (the shared test environment) for every test process: when src/store.mjs loads,
// name the consumer of fixture submits and isolate Git commands from the invoking worktree.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';

// Tests commonly spawn Git in disposable repositories. An inherited repository
// override beats their working directory, and a global write must stay disposable.
for (const key of ['GIT_DIR','GIT_WORK_TREE','GIT_INDEX_FILE','GIT_OBJECT_DIRECTORY','GIT_COMMON_DIR','GIT_PREFIX',
  'GIT_CONFIG_COUNT','GIT_CONFIG_PARAMETERS'])
  delete process.env[key];
// Numbered config pairs (GIT_CONFIG_KEY_n/GIT_CONFIG_VALUE_n) carry caller config too.
for (const key of Object.keys(process.env))
  if (/^GIT_CONFIG_(KEY|VALUE)_\d+$/.test(key)) delete process.env[key];
const gitRoot = mkdtempSync(join(tmpdir(), 'dalan-fixture-git-'));
const gitConfig = join(gitRoot, 'config');
writeFileSync(gitConfig, '', {mode:0o600});
Object.assign(process.env, {
  GIT_CONFIG_GLOBAL:gitConfig, GIT_CONFIG_NOSYSTEM:'1',
  GIT_AUTHOR_NAME:'Dalan Fixture', GIT_AUTHOR_EMAIL:'dalan-fixture@example.invalid',
  GIT_COMMITTER_NAME:'Dalan Fixture', GIT_COMMITTER_EMAIL:'dalan-fixture@example.invalid',
});
process.once('exit', () => { try { rmSync(gitRoot, {recursive:true,force:true}); } catch {} });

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

// Fixture bridges submit t3: consumers, and a bridge admits one only while every T3 caller route is qualified for the facade
// it ships (src/caller-route-status.mjs). The committed records are live evidence for one facade build and fail closed for any
// other, so a test bridge reads fixture records instead: every T3 requester route qualified against this checkout's facade.
// A test that sets DALAN_TEST_ROUTE_RECORDS_DIR itself (for example to see the refusal) keeps its own.
if (process.env.NODE_ENV !== 'production' && !process.env.DALAN_TEST_ROUTE_RECORDS_DIR) {
  const { default: os } = await import('node:os');
  const { default: fs } = await import('node:fs');
  const { default: path } = await import('node:path');
  const { shippedFacadeFingerprint } = await import('../caller-route-status.mjs');
  const { writeRouteRecords } = await import('./route-records-fixture.mjs');
  const { loadRouteRecords } = await import('../../qualification/route-records.mjs');
  const root = path.join(os.homedir(), '.tmp', 'dalan-test-route-records');
  const dir = path.join(root, `${shippedFacadeFingerprint() ?? 'no-facade'}-${process.pid}`);
  const shared = path.join(root, shippedFacadeFingerprint() ?? 'no-facade');
  if (!fs.existsSync(path.join(shared, '.complete'))) {
    const requesters = loadRouteRecords().map(r => r.route.route_id).filter(id => id.startsWith('t3-'));
    writeRouteRecords(dir, { requesters });
    fs.writeFileSync(path.join(dir, '.complete'), '');
    try { fs.renameSync(dir, shared); } catch { fs.rmSync(dir, { recursive: true, force: true }); }
  }
  process.env.DALAN_TEST_ROUTE_RECORDS_DIR = shared;
}
