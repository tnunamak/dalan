// POSIX fixture process-group evidence. A dead but unreaped child is not a running writer.
import { execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

function validGroup(group) {
  if (!Number.isSafeInteger(group) || group < 2) throw new Error('invalid fixture process group');
}
export function signalFixtureGroup(group, signal) {
  validGroup(group);
  try { process.kill(-group, signal); return true; }
  catch (error) { if(error.code==='ESRCH')return false; throw error; }
}
export function parseActiveFixturePids(report, group) {
  validGroup(group);
  const active = [];
  for (const line of report.trim().split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s*$/.exec(line);
    if (!m) throw new Error('fixture process table could not be verified');
    if (Number(m[2])===group && !/^[ZX]/i.test(m[3])) active.push(Number(m[1]));
  }
  return active;
}
export function activeFixturePids(group) {
  const table = execFileSync('ps',['-axo','pid=,pgid=,stat='],{
    env:{...process.env,LC_ALL:'C'},encoding:'utf8',timeout:3000,maxBuffer:4*1024*1024,
  });
  return parseActiveFixturePids(table, group);
}
export async function disposeFixtureGroup(group) {
  if (!group) return; // Spawn did not allocate a PID.
  if (!signalFixtureGroup(group,'SIGKILL')) return;
  for (let i=0;i<80;i++) {
    if (!activeFixturePids(group).length) return;
    await sleep(50);
  }
  throw new Error('fixture process group has running members after SIGKILL');
}
