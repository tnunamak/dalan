// Run the real offline candidate installer. A previous archive is optional for the synthetic smoke.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { makeWritable } from './lib/offline-rehearsal-package.mjs';
import { disposeFixtureGroup, signalFixtureGroup } from './lib/release-rehearsal-process.mjs';

const scratch = path.join(fs.realpathSync(os.homedir()), '.tmp');
fs.mkdirSync(scratch,{recursive:true});
const root = fs.mkdtempSync(path.join(scratch,'dalan-rehearsal-'));
const env = {...process.env,DALAN_RELEASE_ADMISSION_PROOF:'1',DALAN_RELEASE_SCRATCH_ROOT:root};
delete env.NODE_TEST_CONTEXT;
const child = spawn(process.execPath, [fileURLToPath(new URL('./service-update-journey-test.mjs', import.meta.url))], {
  env, stdio:'inherit', detached:true,
});
const group = child.pid;
const signalGroup = signal => group ? signalFixtureGroup(group,signal) : false;
let interrupted = null, hardStop;
function terminate(reason) {
  if(interrupted)return;
  interrupted = reason;
  try { signalGroup('SIGTERM'); } catch(error) {console.error(error.message);}
  hardStop = setTimeout(()=>{
    try { signalGroup('SIGKILL'); } catch(error) {console.error(error.message);}
  },2500);
}
const onTerm=()=>terminate('SIGTERM'), onInt=()=>terminate('SIGINT');
process.on('SIGTERM',onTerm);
process.on('SIGINT',onInt);
const timeout = setTimeout(()=>terminate('timeout'),310_000);
try {
  const status = await new Promise((resolve,reject)=>{
    child.once('error',reject);
    child.once('exit',(code,signal)=>resolve({code,signal}));
  });
  if(interrupted) console.error('FAIL rehearsal stopped: '+interrupted);
  process.exitCode = interrupted ? 1 : (status.code??1);
} catch(error) {
  console.error('FAIL rehearsal subprocess: '+error.message);
  process.exitCode = 1;
} finally {
  const cleanup=[];
  clearTimeout(timeout); clearTimeout(hardStop);
  process.off('SIGTERM',onTerm); process.off('SIGINT',onInt);
  try {
    // Reap remaining fixture grandchildren even if the journey exited before its finally block.
    await disposeFixtureGroup(group);
  } catch(error) { cleanup.push(error); }
  try { makeWritable(root); fs.rmSync(root,{recursive:true,force:true}); }
  catch(error) {cleanup.push(error);}
  if(cleanup.length) {
    console.error('FAIL rehearsal cleanup: '+cleanup.map(error=>error.message).join('; '));
    process.exitCode=1;
  }
}
