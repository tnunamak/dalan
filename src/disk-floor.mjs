import { fixtureRuntimeEnabled, readEnv } from './env.mjs';
// Free space below which the bridge refuses to prepare a workspace. Doctor reuses it as the point where disk is named a blocker.
export const MIN_FREE_BYTES_DEFAULT=30*2**30;

let warned=false;
export function workspaceDiskFloor(env=process.env,{warn=message=>console.error(message)}={}) {
  const raw=readEnv('DALAN_MIN_FREE_BYTES',env);
  if(raw===undefined)return MIN_FREE_BYTES_DEFAULT;
  const bytes=typeof raw==='string'&&/^[0-9]+$/.test(raw)?Number(raw):NaN;
  if(Number.isSafeInteger(bytes)&&(bytes>0||bytes===0&&fixtureRuntimeEnabled(env)))return bytes;
  if(!warned) {
    warned=true;
    warn('DALAN_MIN_FREE_BYTES must be a positive safe decimal integer; using the default disk floor.');
  }
  return MIN_FREE_BYTES_DEFAULT;
}
