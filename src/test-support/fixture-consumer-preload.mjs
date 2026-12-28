// Test-only preload (node --import), set by scripts/test-runner-env.mjs (the shared test environment) for every test process: when src/store.mjs loads,
// name the consumer of fixture submits and isolate Git commands from the invoking worktree.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';

Object.defineProperty(globalThis,Symbol.for('dalan.fixture.runtime'),{value:true});

// Tests commonly spawn Git in disposable repositories. An inherited repository
// override beats their working directory, and a global write must stay disposable.
for (const key of ['GIT_DIR','GIT_WORK_TREE','GIT_INDEX_FILE','GIT_OBJECT_DIRECTORY','GIT_COMMON_DIR','GIT_PREFIX',
  'GIT_CONFIG_COUNT','GIT_CONFIG_PARAMETERS'])
  delete process.env[key];
// Numbered config pairs (GIT_CONFIG_KEY_n/GIT_CONFIG_VALUE_n) carry caller config too.
for (const key of Object.keys(process.env))
  if (/^GIT_CONFIG_(KEY|VALUE)_\d+$/.test(key)) delete process.env[key];
// Many tests make their folders in ~/.tmp, and a new computer does not have it. A home that a test made itself stays as it is.
if (homedir() === userInfo().homedir) mkdirSync(join(homedir(), '.tmp'), { recursive: true, mode: 0o700 });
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
// A scratch bridge has no real supervisor, edition or recorded worker-route pass to observe, so a bridge process
// (src/server.mjs or the conformance bootstrap as the entry) is given fixed ones; without them no wake could ever be turned on in a bridge test.
// Unit tests build their own wake service and are not touched.
const isWakeService = url => url.startsWith('file:') && url.endsWith('/src/w2-wake-service.mjs') && /[\\/](src[\\/]server|scripts[\\/]conformance[\\/]service-bootstrap)\.mjs$/.test(process.argv[1] ?? '');
const realObservers = 'routeDecide,servingReleaseId=null,observeSessionFingerprint=inst=>sessionFingerprint(inst),observeSupervisor=null,';
const fixtureObservers = `routeDecide=()=>({qualified:true,reasons:[],receipt_refs:[{receipt_id:'fixture-r1',scenario:'submit',work_id:'req_fixture_1',attempt_id:'run_fixture_1',evidence_ref:'fixture-ref-1'}]}),
  servingReleaseId=null,observeSessionFingerprint=inst=>sessionFingerprint(inst,'fixture-supervisor-edition'),
  observeSupervisor=async({sessionId,installation,stopGeneration,route,requestNonce})=>({...installation,sessionId,stopGeneration,route,requestNonce,
    release:sessionFingerprint(installation,'fixture-supervisor-edition').release,state:'stopped',durable:true}),`;
registerHooks({
  load(url, context, nextLoad) {
    const result = nextLoad(url, context);
    if (isWakeService(url)) {
      const text = result.source == null ? readFileSync(fileURLToPath(url), 'utf8')
        : typeof result.source === 'string' ? result.source : new TextDecoder().decode(result.source);
      if (!text.includes(realObservers)) throw new Error('fixture preload: the wake service default observers moved');
      return { ...result, format: result.format ?? 'module', source: text.replace(realObservers, fixtureObservers) };
    }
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
  // Share within the suite's own scratch; a direct fixture process uses its own cleaned scratch.
  const root = process.env.DOT_BRIDGE_TEST_TMP === process.env.TMPDIR && process.env.TMPDIR
    ? path.join(os.tmpdir(), 'dalan-test-route-records') : path.join(gitRoot, 'route-records');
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
