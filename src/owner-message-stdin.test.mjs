// Inert owner tool transports: no actual bridge, owner receipt, or network.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {test} from 'node:test';

const source=fs.readFileSync(new URL('./mcp-stdio.mjs',import.meta.url),'utf8');
const cli=fs.readFileSync(new URL('../bin/dot-worker.mjs',import.meta.url),'utf8');
function fixture() {
  const seen=[];
  const runSource=source.slice(source.indexOf('function runCli(args,'),source.indexOf('\n}',source.indexOf('function runCli(args,'))+2);
  const spawn=(_program,args,options)=>{
    const child=new EventEmitter();child.stdout=new PassThrough();child.stderr=new PassThrough();
    child.stdin=new EventEmitter();child.kill=()=>true;
    child.stdin.end=input=>{
      seen.push({args,input,model:options.env.DALAN_ANSWERED_BY});
      child.stdout.end(JSON.stringify({request_id:'fixture-job',id:'note_owner_fixture',at:'2026-12-01T00:00:00Z',answered:true}));
      child.stderr.end();child.emit('close',0,null);
    };
    return child;
  };
  const runCli=new Function('spawn','programFile','CLI',runSource+';return runCli;')(spawn,()=>'/fixture','fixture');
  const handlers=source.slice(source.indexOf('  async dalan_answer(args)'),source.indexOf('  async dalan_tools()'));
  const tools=new Function('runCli','fail','MAX_ANSWER_BYTES','submissionLimits','asResult','parseJson','cliError','pick',
    'return ({'+handlers+'})')(runCli,message=>new Error(message),4096,{note:4096},x=>x,JSON.parse,()=>{throw new Error('unexpected error');},
      (value,keys)=>Object.fromEntries(keys.map(k=>[k,value[k]])));
  return {seen,tools};
}
test('owner tools send text as stdin, not subprocess arguments, with established receipts',async()=>{
  const {seen,tools}=fixture(),text='--next line\nrésumé\n';
  const note=await tools.dalan_note({request_id:'fixture-job',text});
  const answer=await tools.dalan_answer({id:'fixture-job',question_id:'question-1',text});
  assert.deepEqual(seen.map(x=>x.args),[
    ['/fixture','note','fixture-job','--stdin','--json'],
    ['/fixture','answer','fixture-job','question-1','--stdin','--json']]);
  assert.deepEqual(seen.map(x=>x.input),[text,text]);
  assert.equal(seen[1].model,'model');
  assert.equal(note.value.receipt.state,'queued');
  assert.equal(answer.value.answered,true);
  await assert.rejects(tools.dalan_note({request_id:'fixture-job',text:'x\u0000y'}),/NUL/);
  await assert.rejects(tools.dalan_answer({id:'fixture-job',question_id:'-bad',text:'ok'}),/question_id/);
});
test('bounded stdin reader keeps flags as literal data and rejects NUL, blank, overflow, invalid UTF8',async()=>{
  const start=cli.indexOf('async function readAnswerStdin('),end=cli.indexOf('\n}',start)+2;
  const read=new Function('Buffer','TextDecoder','MAX_ANSWER_BYTES',cli.slice(start,end)+';return readAnswerStdin;')(Buffer,TextDecoder,4096);
  const text='--json\n--stdin\n';
  assert.equal(await read([Buffer.from(text)],{kind:'note',maxBytes:4096}),text);
  await assert.rejects(read([Buffer.from('x\u0000y')],{kind:'note',maxBytes:4096}),/NUL/);
  await assert.rejects(read([Buffer.alloc(4097,65)],{kind:'note',maxBytes:4096}),/UTF-8 byte limit/);
  await assert.rejects(read([Buffer.from('  ')],{kind:'note',maxBytes:4096}),/blank/);
  await assert.rejects(read([Buffer.from([255])],{kind:'note',maxBytes:4096}),/valid UTF-8/);
});
test('owner tell keeps its target metadata in argv and message in stdin',async()=>{
  const heard=[];
  const start=source.indexOf('  dalan_tell: args =>'),end=source.indexOf('  dalan_untell:',start);
  const tools=new Function('cliMutation','messageWorkerFlags','fail','return ({'+source.slice(start,end)+'})')(
    (command,args,id,options)=>{heard.push({command,args,id,options});return {ok:true};},
    worker=>worker?['--worker',worker]:[],message=>new Error(message));
  const text='--fixture\né';
  assert.deepEqual(await tools.dalan_tell({worker:'fixture',request_id:'fixture-job',text}),{ok:true});
  assert.deepEqual(heard,[{command:'tell',args:['--worker','fixture','--work','fixture-job','--stdin'],id:'fixture-job',options:{input:text}}]);
  assert.throws(()=>tools.dalan_tell({text:'x\u0000y'}),/NUL/);
});
test('CLI note accepts stdin and positional text exclusively with original owner receipt',async()=>{
  const out=[];
  const start=cli.indexOf("case 'note':"),end=cli.indexOf("case 'questions':",start);
  const run=new Function('json','args','readAnswerStdin','process','submissionLimits','positionalRequestId','request','receipt',
    'return (async()=>{let result,endNote;switch("note"){'+cli.slice(start,end)+'}return result;})();');
  const call=args=>run(args.includes('--json'),args,async()=> '--literal\n', {stdin:{},stdout:{isTTY:true}},{note:4096},
    id=>id==='fixture-job',async (...args)=>{out.push(args);return {stored:true};},()=>({token:'fixture-receipt'}));
  assert.deepEqual(await call(['--json','fixture-job','--stdin']),{stored:true});
  assert.deepEqual(out.at(-1),['/note','POST',{id:'fixture-job',text:'--literal\n'},{'x-owner-capability':'fixture-receipt'}]);
  assert.deepEqual(await call(['fixture-job','old','text']),{stored:true});
  assert.equal(out.at(-1)[2].text,'old text');
  await assert.rejects(call(['fixture-job','text','--stdin']),/exactly one/);
  await assert.rejects(call(['fixture-job','--stdin','--stdin']),/exactly one/);
  assert.equal(out.length,2);
});
