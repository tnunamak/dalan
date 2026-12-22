// The rules of src/thread-messages.mjs hold in every order of steps (spec/tla/ThreadMessages.tla), and each fault put into the
// model is caught by the rule it breaks. Checker: everystate 0.4.2 (EVERYSTATE_BIN, or `npx everystate@0.4.2`).
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import test from 'node:test';

const spec=resolve(dirname(fileURLToPath(import.meta.url)),'../spec/tla/ThreadMessages.tla'), dir=mkdtempSync(join(tmpdir(),'thread-messages-model-'));
test.after(()=>rmSync(dir,{recursive:true,force:true}));
const invariants=['TypeOK','ShownOnce','NamedOnce','OneMessageAtATime','StartsWithinLimit','StartsAreCounted'], properties=['NoSendToStopped','NothingFromBefore','NoSecondSend','OffMeansOff','NothingForgotten'];
const bin=process.env.EVERYSTATE_BIN, [command,first]=bin?[bin,[]]:['npx',['-y','everystate@0.4.2']];
function check(name,fault,size,rules) {
  const cfg=join(dir,`${name}.cfg`), value={Items:'{i1, i2}',MaxMessages:2,MaxSends:2,Limit:1,MaxCrashes:1,MaxLosses:1,MaxStops:1,...size};
  writeFileSync(cfg,`SPECIFICATION Spec\nCONSTANTS\n${Object.entries(value).map(([k,v])=>`  ${k} = ${v}\n`).join('')}  Fault = "${fault}"\n`+
    `${rules.filter(r=>invariants.includes(r)).map(r=>`INVARIANT ${r}\n`).join('')}${rules.filter(r=>properties.includes(r)).map(r=>`PROPERTY ${r}\n`).join('')}CHECK_DEADLOCK FALSE\n`);
  return new Promise(done=>execFile(command,[...first,'-json','-workers','4','-config',cfg,spec],{cwd:dir,encoding:'utf8',timeout:240000,maxBuffer:1<<26},(error,stdout,stderr)=>{
    let result; try { result=JSON.parse(stdout.trim().split('\n').at(-1)); } catch { assert.fail(`no JSON from the checker: ${stdout}${stderr}`.slice(0,2000)); }
    done({code:error?.code??0,result});
  }));
}
test('every rule holds: a stop, an off switch, a lost answer, a lost frame and an update in the middle, in every order',async()=>{
  const {code,result}=await check('all','none',{},[...invariants,...properties]);
  assert.equal(code,0,JSON.stringify(result).slice(0,4000));
});
test('every rule holds when the owner turns it off and on again',async()=>{
  const {code,result}=await check('again','none',{Items:'{i1}',MaxStops:2},[...invariants,...properties]);
  assert.equal(code,0,JSON.stringify(result).slice(0,4000));
});
for(const [fault,size,rule] of [
  ['no-limit',{},'StartsWithinLimit'],
  ['new-id',{Limit:2},'NamedOnce'],
  ['store-after-send',{Limit:2},'NamedOnce'],
  ['resend-to-stopped',{},'NoSendToStopped'],
  ['t3-forgets-ids',{},'ShownOnce'],
  ['no-last-check',{},'OffMeansOff'],
  ['count-when-shown',{},'StartsAreCounted'],
  ['joined-at-once',{},'StartsAreCounted'],
  ['resend-accepted',{},'NoSecondSend'],
  ['no-last-check',{Items:'{i1}',MaxStops:2},'NothingFromBefore'],
]) test(`the fault "${fault}" is caught by ${rule}`,async()=>{
  const {code,result}=await check(fault,fault,size,[rule]);
  assert.ok(code===12||code===13,`exit ${code}: ${JSON.stringify(result).slice(0,1000)}`); assert.equal(result.name,rule);
});
