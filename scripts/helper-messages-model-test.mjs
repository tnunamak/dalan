// The rules for helper threads in src/thread-messages.mjs hold in every order of steps (spec/tla/HelperMessages.tla), and each fault put
// into the model is caught by the rule it breaks. Checker: everystate 0.4.2 (EVERYSTATE_BIN, or `npx everystate@0.4.2`).
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import test from 'node:test';

const spec=resolve(dirname(fileURLToPath(import.meta.url)),'../spec/tla/HelperMessages.tla'), dir=mkdtempSync(join(tmpdir(),'helper-messages-model-'));
test.after(()=>rmSync(dir,{recursive:true,force:true}));
const rules=['NamedOnce','OneRoute','OneAtATime','WithinLimit','Excluded','HelpersOff','StoppedAbove','OnlyWhenGone'];
const bin=process.env.EVERYSTATE_BIN, [command,first]=bin?[bin,[]]:['npx',['-y','everystate@0.4.2']];
function check(name,fault,invariants,size={}) {
  const cfg=join(dir,`${name}.cfg`), value={MaxMessages:3,Limit:2,MaxMoves:2,MaxCrashes:1,...size};
  writeFileSync(cfg,`SPECIFICATION Spec\nCONSTANTS\n${Object.entries(value).map(([k,v])=>`  ${k} = ${v}\n`).join('')}  Fault = "${fault}"\n${invariants.map(r=>`INVARIANT ${r}\n`).join('')}CHECK_DEADLOCK FALSE\n`);
  return new Promise(done=>execFile(command,[...first,'-json','-workers','4','-config',cfg,spec],{cwd:dir,encoding:'utf8',timeout:180000,maxBuffer:1<<26},(error,stdout,stderr)=>{
    let result; try { result=JSON.parse(stdout.trim().split('\n').at(-1)); } catch { assert.fail(`no JSON from the checker: ${stdout}${stderr}`.slice(0,2000)); }
    done({code:error?.code??0,result});
  }));
}
test('every rule holds: a helper that stops, goes or comes back, an exclusion, the switch and a restart, in every order',async()=>{
  const {code,result}=await check('all','none',rules); assert.equal(code,0,JSON.stringify(result).slice(0,4000));
});
for(const [fault,rule,size] of [['told-to-helper-only','NamedOnce'],['ignore-above','Excluded'],['ignore-above','StoppedAbove'],['ignore-helper','Excluded'],
  ['no-last-check','HelpersOff'],['up-when-stopped','OnlyWhenGone'],['limit-by-sender','WithinLimit',{Limit:1}],['none','NeverToParent'],['none','NeverToChild'],['ignore-other-route','OneRoute'],['none','NeverOtherRoute']])
  test(`${fault==='none'?'a message is really sent':`the fault "${fault}" is caught`}: ${rule}`,async()=>{
    const {code,result}=await check(`${fault}-${rule}`,fault,[rule],size);
    assert.equal(code,12,`exit ${code}: ${JSON.stringify(result).slice(0,1000)}`); assert.equal(result.name,rule);
  });
