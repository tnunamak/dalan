// The rules of docs/design/result-owner.md in every order of steps (spec/tla/ResultOwner.tla). Three questions:
//  1. Does each cause of loss that was found in real use fail with the rules of 0.9.130? A model that cannot lose a result proves nothing.
//  2. Do all rules together pass each of them, and everything at once?
//  3. Is each new rule needed? Without it, its scenario fails again.
// Checker: everystate 0.4.2 (EVERYSTATE_BIN, or `npx everystate@0.4.2`).
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import test from 'node:test';

const spec=resolve(dirname(fileURLToPath(import.meta.url)),'../spec/tla/ResultOwner.tla'), dir=mkdtempSync(join(tmpdir(),'result-owner-model-'));
test.after(()=>rmSync(dir,{recursive:true,force:true}));
const invariants=['TypeOK','StartedOnce','UsedOnce','OneLivingOwner'], every=[...invariants,'NotLost'];
const bin=process.env.EVERYSTATE_BIN, [command,first]=bin?[bin,[]]:['npx',['-y','everystate@0.4.2']];
const set=list=>`{${list.map(x=>`"${x}"`).join(', ')}}`;
let count=0;
function check({rules,events,kind='result',switches=0,promises=every}) {
  const cfg=join(dir,`${count++}.cfg`);
  writeFileSync(cfg,`SPECIFICATION Spec\nCONSTANTS\n  Rules = ${set(rules)}\n  Events = ${set(events)}\n  Kind = "${kind}"\n  MaxSwitches = ${switches}\n`+
    promises.map(rule=>`${invariants.includes(rule)?'INVARIANT':'PROPERTY'} ${rule}\n`).join('')+'CHECK_DEADLOCK FALSE\n');
  return new Promise(done=>execFile(command,[...first,'-json','-workers','4','-config',cfg,spec],{cwd:dir,encoding:'utf8',timeout:240000,maxBuffer:1<<26},(error,stdout,stderr)=>{
    let result; try { result=JSON.parse(stdout.trim().split('\n').at(-1)); } catch { assert.fail(`no JSON from the checker: ${stdout}${stderr}`.slice(0,2000)); }
    done({code:error?.code??0,result});
  }));
}
const steps=result=>(result.trace??[]).map(step=>step.action).filter(Boolean).join(' > ');
const holds=async options=>{ const {code,result}=await check(options); assert.equal(code,0,`${result.name}: ${steps(result)}`); };
const breaks=async(options,rule)=>{ const {code,result}=await check({...options,promises:[rule]}); assert.ok(code===12||code===13,`exit ${code}, expected ${rule} to fail`); assert.equal(result.name,rule); };

// What holds in 0.9.130, and what the design adds.
const today=['one-record','keep-unknown','first-word']; // first-word: a patch is applied behind a reservation (reserveApply in src/store.mjs)
const added=['work-address','mark-per-context','owner-read','until-done','next-in-line','questions-too'];
const all=[...today,...added];
const scenarios=[
  ['the thread moved to another account',{events:['move']},'work-address','NotLost'],
  ['the context was compacted after it was told',{events:['compact','again']},'mark-per-context','NotLost'],
  ['another agent listed the inbox first',{events:['again','other-lists']},'mark-per-context','NotLost'],
  ['another agent read the result first',{events:['again','other-reads']},'owner-read','NotLost'],
  ['the agent was killed after it read the result and before it did anything',{events:['kill','again']},'until-done','NotLost'],
  ['the helper that asked has ended',{events:['helper-ends','again']},'next-in-line','NotLost'],
  ['a question waits and the agent begins a new context',{events:['again'],kind:'question'},'questions-too','NotLost'],
];
for(const [name,scenario,rule,promise] of scenarios) {
  test(`${name}: fails with the rules of 0.9.130`,()=>breaks({...scenario,rules:today},promise));
  test(`${name}: holds with all rules`,()=>holds({...scenario,rules:all}));
  test(`${name}: fails again without "${rule}"`,()=>breaks({...scenario,rules:all.filter(x=>x!==rule)},promise));
}
const everything=['move','compact','kill','again','other-lists','other-reads','helper-ends','thread-ends','two-readers','start','answer-lost','version'];
test('every promise holds with everything at once, also an update and the way back',()=>holds({events:everything,rules:all,switches:2}));
test('every promise holds with everything at once for a question',()=>holds({events:everything,kind:'question',rules:all,switches:1}));
test('a start whose answer was lost and that is sent anew starts two turns',()=>breaks({events:['again','start','answer-lost'],rules:all.filter(x=>x!=='keep-unknown')},'StartedOnce'));
test('two versions with a record of their own start two turns after a downgrade',()=>breaks({events:['again','start','version'],switches:1,rules:all.filter(x=>x!=='one-record')},'StartedOnce'));
test('two readers after a move both act when the first word does not count',()=>breaks({events:['move','two-readers'],rules:all.filter(x=>x!=='first-word')},'UsedOnce'));
