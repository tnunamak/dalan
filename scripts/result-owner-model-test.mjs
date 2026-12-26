// The rules of docs/design/result-owner.md in every order of steps (spec/tla/ResultOwner.tla). Three questions:
//  1. Does each cause of loss that was found in real use fail with the rules of 0.9.130? A model that cannot lose what was lost proves nothing.
//  2. Do all rules together pass each of them, and everything at once?
//  3. Is each new rule needed? Without it, a case that really happened fails again.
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
const invariants=['TypeOK','StartedOnce','UsedOnce','NothingRepeated','NotDropped','OneOwner'], every=[...invariants,'NotLost','StaysThere','SenderTakes','ParentTakes'];
const bin=process.env.EVERYSTATE_BIN, [command,first]=bin?[bin,[]]:['npx',['-y','everystate@0.4.2']];
const set=list=>`{${list.map(x=>`"${x}"`).join(', ')}}`;
let count=0;
function check({rules,events=[],kind='answer',address='agent',switches=0,promises=every}) {
  const cfg=join(dir,`${count++}.cfg`);
  writeFileSync(cfg,`SPECIFICATION Spec\nCONSTANTS\n  Rules = ${set(rules)}\n  Events = ${set(events)}\n  Kind = "${kind}"\n  Address = "${address}"\n  MaxSwitches = ${switches}\n`+
    promises.map(rule=>`${invariants.includes(rule)?'INVARIANT':'PROPERTY'} ${rule}\n`).join('')+'CHECK_DEADLOCK FALSE\n');
  return new Promise(done=>execFile(command,[...first,'-json','-workers','6','-config',cfg,spec],{cwd:dir,encoding:'utf8',timeout:240000,maxBuffer:1<<26},(error,stdout,stderr)=>{
    let result; try { result=JSON.parse(stdout.trim().split('\n').at(-1)); } catch { assert.fail(`no JSON from the checker: ${stdout}${stderr}`.slice(0,2000)); }
    done({code:error?.code??0,result});
  }));
}
const steps=result=>(result.trace??[]).map(step=>step.action).filter(Boolean).join(' > ');
const holds=async options=>{ const {code,result}=await check(options); assert.equal(code,0,`${result.name??result.status}: ${steps(result)}`); };
const breaks=async(options,rule)=>{ const {code,result}=await check({...options,promises:[rule]}); assert.ok(code===12||code===13,`exit ${code}, expected ${rule} to fail`); assert.equal(result.name,rule); };

// What holds in 0.9.130, and what the design adds. first-word: a patch is applied behind a reservation (reserveApply in src/store.mjs).
const today=['one-record','keep-unknown','first-word'], added=['turn-tells','work-address','pass-on','person-list','cancel-tells','reads-count','sender-stored','filing-closes-nothing','own-reads','keeps-place','marks-results','stands-again'], all=[...today,...added];
// Each one happened. [what happened, what the model allows, the rule that ends it, the promise that it broke]
const causes=[
  ['a helper ended its turn before its result came, and nobody told the agent that started it',{events:['rest']},'pass-on','ParentTakes'],
  ['the session that waited has ended',{events:['end']},'person-list','NotLost'],
  ['the sender named another reader, and nobody told the sender, which worked on',{address:'digest'},'sender-stored','SenderTakes'],
  ['Dalan filed a result that nobody had read, and took that for a decision',{events:['rest','filed']},'filing-closes-nothing','NotDropped'],
  ['the sender was idle for a day',{events:['rest']},'person-list','NotLost'],
  ['the sender worked on for hours, and nothing said that its result was there',{},'turn-tells','SenderTakes'],
  ['the sender had used up its starts and began many turns',{events:['start','limit']},'turn-tells','SenderTakes'],
  ['the sender moved to another account',{events:['move']},'work-address','SenderTakes'],
  ['the sender cancelled a queued job and did not know that the worker had asked',{kind:'question',events:['cancel']},'cancel-tells','NotDropped'],
  ['a question for a person went to an agent, which may not answer it',{kind:'question',address:'person'},'person-list','NotLost'],
  ['a start said that nobody had read a result that was read',{events:['start']},'reads-count','NothingRepeated'],
];
for(const [name,scenario,rule,promise] of causes) {
  test(`${name}: happens with the rules of 0.9.130`,()=>breaks({...scenario,rules:today},promise));
  test(`${name}: every promise holds with all rules`,()=>holds({...scenario,rules:all}));
  test(`${name}: happens again without "${rule}"`,()=>breaks({...scenario,rules:all.filter(x=>x!==rule)},promise));
}
// These have no case in the records. They are the ways in which a new design could go wrong, and an earlier try did (#247).
test('a compacted context is told again at its next turn',()=>holds({kind:'patch',events:['compact','new-session'],rules:all}));
test('a look by someone else closes a result when anybody\'s read counts',()=>breaks({events:['rest','look'],rules:all.filter(x=>x!=='own-reads')},'NotDropped'));
test('a patch leaves the person\'s list when a read starts the time anew',()=>breaks({kind:'patch',rules:all.filter(x=>x!=='keeps-place')},'StaysThere'));
test('a mark on a job that still works hides its result when it is kept',()=>breaks({events:['mark'],rules:all.filter(x=>x!=='marks-results')},'NotDropped'));
test('an original stays hidden when its correction is cancelled and nobody looks again',()=>breaks({events:['correct'],rules:all.filter(x=>x!=='stands-again')},'NotDropped'));
for(const kind of ['answer','patch']) test(`marks and corrections, with looks, moves and ends: ${kind}`,()=>holds({kind,events:['mark','correct','look','rest','end','move','person-acts','no-parent'],rules:all}));
test('looks by others and early reads, with starts: no promise breaks',()=>holds({events:['rest','look','start','limit','person-acts'],rules:all}));
test('a start whose answer was lost and that is sent anew starts two turns',()=>breaks({events:['start','answer-lost'],rules:all.filter(x=>x!=='keep-unknown')},'StartedOnce'));
test('two versions with a record of their own start two turns after a downgrade',()=>breaks({events:['start','version'],switches:1,rules:all.filter(x=>x!=='one-record')},'StartedOnce'));
test('two readers after a move both act when the first word does not count',()=>breaks({kind:'patch',events:['move'],rules:all.filter(x=>x!=='first-word')},'UsedOnce'));
test('a sender and its parent both act after a hand-on when the first word does not count',()=>breaks({kind:'patch',rules:all.filter(x=>x!=='first-word')},'UsedOnce'));
const without=['sent-before','no-parent','new-session','compact','move','rest','wake','end','cancel','filed','look','person-acts','version'], starts=['no-parent','rest','end','move','limit','start','answer-lost'];
for(const kind of ['answer','patch','question']) for(const address of kind==='question'?['agent','digest','nobody','person']:['agent','digest','nobody']) {
  const all_at_once=`everything at once, also an update and the way back: ${kind}, for ${address}`;
  // Only a job that names its sender can start an agent (Store in the spec).
  // Early reads are checked with starts above: here a look by someone else would only double the orders.
  if(address==='agent') test(`no start twice, no use twice and one owner, with ${all_at_once}`,()=>holds({kind,address,events:[...new Set([...without,...starts])].filter(x=>x!=='look'),rules:all,switches:2,promises:invariants}));
  // For what is lost, a start does what "an idle agent wakes" and "it is told" do. So these promises are checked without starts, and then with them and no version.
  test(`nothing is lost, with ${all_at_once}`,()=>holds({kind,address,events:without,rules:all,switches:2}));
  test(`nothing is lost, with starts and a full limit: ${kind}, for ${address}`,()=>holds({kind,address,events:starts,rules:all}));
}
