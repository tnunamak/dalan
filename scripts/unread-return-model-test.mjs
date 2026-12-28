// The rules of src/unread-return.mjs in every order of steps (spec/tla/UnreadReturn.tla): two results, a stop in the middle, a full message limit, a
// sender that no message reaches, an update and the way back. All promises hold with all rules, and without any one of them a promise breaks.
// Checker: everystate 0.4.2 (EVERYSTATE_BIN, or `npx everystate@0.4.2`).
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import test from 'node:test';

const spec=resolve(dirname(fileURLToPath(import.meta.url)),'../spec/tla/UnreadReturn.tla'), dir=mkdtempSync(join(tmpdir(),'unread-return-model-'));
test.after(()=>rmSync(dir,{recursive:true,force:true}));
const bin=process.env.EVERYSTATE_BIN, [command,first]=bin?[bin,[]]:['npx',['-y','everystate@0.4.2']];
const every=['filing-settles-nothing','store-first','one-a-day'];
const check=(name,rules,promises)=>new Promise(done=>{
  const cfg=join(dir,`${name}.cfg`);
  writeFileSync(cfg,`SPECIFICATION Spec\nCONSTANTS\n  Rules = {${rules.map(rule=>`"${rule}"`).join(', ')}}\n  Results = {r1, r2}\n`+
    promises.map(promise=>`${promise==='PersonHears'?'PROPERTY':'INVARIANT'} ${promise}\n`).join('')+'CHECK_DEADLOCK FALSE\n');
  execFile(command,[...first,'-json','-workers','4','-config',cfg,spec],{cwd:dir,encoding:'utf8',timeout:240000,maxBuffer:1<<26},(error,stdout,stderr)=>{
    let result; try { result=JSON.parse(stdout.trim().split('\n').at(-1)); } catch { assert.fail(`no JSON from the checker: ${stdout}${stderr}`.slice(0,2000)); }
    done({code:error?.code??0,result});
  });
});
test('with all rules every promise holds',async()=>{
  const {code,result}=await check('all',every,['CountedUntilRead','OnceEach','OnePersonMessageADay','SenderFirst','PersonHears']); assert.equal(code,0,`${result.name??result.status}`);
});
for(const [rule,promise] of [['filing-settles-nothing','CountedUntilRead'],['filing-settles-nothing','PersonHears'],['store-first','OnceEach'],['one-a-day','OnePersonMessageADay']])
  test(`without "${rule}" ${promise} breaks`,async()=>{ const {code,result}=await check(`${rule}-${promise}`,every.filter(x=>x!==rule),[promise]); assert.ok([12,13].includes(code),`exit ${code}`); if(code===12) assert.equal(result.name,promise); });
