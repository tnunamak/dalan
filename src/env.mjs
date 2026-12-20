import { isMainThread } from 'node:worker_threads';
// Keep compatibility at the read boundary: callers never need to copy or mutate secrets.
let warned=false;
function warnLegacy() {
  if(isMainThread&&!warned) {warned=true;console.error('DOT_BRIDGE_* environment settings are deprecated; use DALAN_* instead.');}
}
// Submission scanners use worker threads; only the main thread emits notices.
export function readEnv(name, env=process.env) {
  const suffix=name.startsWith('DOT_BRIDGE_')?name.slice(11):name.startsWith('DALAN_')?name.slice(6):null;
  if(suffix===null) return env[name];
  const current=`DALAN_${suffix}`,legacy=`DOT_BRIDGE_${suffix}`;
  // An empty auth template must not mask an existing authenticated deployment.
  if(env[current]!==undefined && !(suffix==='AUTH_MODE'&&env[current]==='')) return env[current];
  if(env[legacy]!==undefined && !(suffix==='AUTH_MODE'&&env[legacy]==='')) {
    warnLegacy();
    return env[legacy];
  }
  return undefined;
}

// Test preloads install these in-process capabilities. Environment variables
// express a fixture's choice, but cannot authorize that capability by themselves.
export const fixtureRuntimeEnabled = (env=process.env) =>
  process.env.NODE_ENV!=='production' && env.NODE_ENV!=='production' &&
  globalThis[Symbol.for('dalan.fixture.runtime')]===true;

export function readFixtureEnv(name, env=process.env) {
  return fixtureRuntimeEnabled(env)?readEnv(name,env):undefined;
}

// Both external and built-in OAuth share this test-only HTTP exception.
export const fixtureOAuthHttpAllowed = (env=process.env) => readFixtureEnv('DALAN_TEST_OAUTH',env)==='1';

export function fixtureClockOptions(env=process.env) {
  if(!fixtureRuntimeEnabled(env))return undefined;
  const elapsedNow=globalThis[Symbol.for('dalan.fixture.clock')];
  return typeof elapsedNow==='function'?{elapsedNow,bootId:'conformance-clock'}:undefined;
}

// Fixture mode is not a delivery acknowledgment. Share the switch at selection and effect boundaries.
export const t3DeliveryDryRun=(env=process.env)=>readEnv('DALAN_T3_DRY_RUN',env)==='1';
