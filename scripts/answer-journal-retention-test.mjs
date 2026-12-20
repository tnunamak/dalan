import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {Store} from '../src/store.mjs';
import {answerContinuingModel,prepare,journalPath} from '../src/answer-journal.mjs';
import {assertJournalAllowed,pruneExpiredAnswerJournals,sweepAnswerJournalRetention} from '../src/answer-journal-retention.mjs';

const root=fs.realpathSync(fs.mkdtempSync(path.join(process.env.DOT_BRIDGE_TEST_TMP??os.tmpdir(),'answer-retention-')));
let now=1800000000000;
const store=new Store(path.join(root,'state.sqlite'),{now:()=>now});
// The receipts folder sits beside a database that already exists; created first it would look like a lost database.
const receiptsDir=path.join(root,'receipts');fs.mkdirSync(receiptsDir,{mode:0o700});
const payload=(id,deadline)=>({schema_version:1,request_id:id,brief:'Offline journal retention',
  inputs:[],scope_paths:[],execution_scope:'read-only',expected_output:'evidence',
  protocol:{profile:'job-v0',source:'source',scope:'scope',policy:'policy',destination:'owner',retain_until_ms:deadline}});
const submit=(id,deadline)=>{
  const p=payload(id,deadline);
  store.submit(p,{mode:'none'},null,'offline-retention-owner',false,null,'normal',null,p,null,'dot','worker');
};
const save=(job,questionId='Q')=>prepare(job,questionId,'synthetic answer only',
  {receiptsDir,readRevision:async()=>store.protocolRevision(job)});
const expire=job=>assert.throws(()=>store.assertProtocolAvailable(job),error=>error.code==='TOMBSTONE'&&error.message==='TOMBSTONE');
try {
  // Native submit/clock expiry pattern: scripts/protocol-retention-test.mjs#submit.
  const live='live-job-001',expired='expired-job-001',linked='linked-job-001';
  for(const id of [live,expired,linked])submit(id,now+(id===live?10000:100));
  const longQuestion='Q'+':'.repeat(127);
  await save(live);await save(expired,'Q.:one');
  const expiredLong=await save(expired,longQuestion);
  assert.match(path.basename(expiredLong.file),/^~[a-f0-9]{64}\.json$/u);
  const handle='sg_'+'m'.repeat(26), modelQuestion='model-fixture';
  await answerContinuingModel({receiptsDir,job:expired,handle,questionId:modelQuestion,text:'synthetic model answer',
    readQuestion:async()=>({request_id:expired,subagent_id:handle,question_id:modelQuestion,epoch:1,model_answer_replay:1,state:'parked',purpose:'clarification'}),
    post:async()=>({request_id:expired,question_id:modelQuestion,answered:true})});
  assert.ok(fs.readdirSync(path.join(receiptsDir,expired+'.answers')).some(n=>n.startsWith('+model+')));
  const outside=path.join(root,'outside');fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside,'Q.json'),'outside sentinel');
  fs.symlinkSync(outside,path.join(receiptsDir,linked+'.answers'),'dir');
  now+=100;expire(expired);expire(linked);
  assert.equal(assertJournalAllowed(store,live),true);
  assert.throws(()=>assertJournalAllowed(store,expired),error=>error.code==='TOMBSTONE'&&error.message==='TOMBSTONE');
  assert.equal(assertJournalAllowed(store,'unknown-job-001'),true,'native legacy/unknown policy remains unchanged');
  const result=pruneExpiredAnswerJournals({store,receiptsDir});
  assert.deepEqual(result.pruned,[expired]);
  assert.deepEqual(result.skipped,[{job:linked,reason:'unsafe_answers_directory'}]);
  assert.equal(fs.existsSync(journalPath(receiptsDir,live,'Q')),true);
  assert.equal(fs.existsSync(path.join(receiptsDir,expired+'.answers')),false);
  assert.equal(fs.lstatSync(path.join(receiptsDir,linked+'.answers')).isSymbolicLink(),true);
  assert.equal(fs.readFileSync(path.join(outside,'Q.json'),'utf8'),'outside sentinel');
  // Repeated cleanup neither reopens the logical fence nor invents a journal.
  assert.ok(pruneExpiredAnswerJournals({store,receiptsDir}).skipped.some(row=>row.job===expired&&row.reason==='journal_missing'));
  assert.throws(()=>assertJournalAllowed(store,expired),{code:'TOMBSTONE'});

  const bad='bad-entry-001',odd='odd-entry-001';
  for(const id of [bad,odd]){submit(id,now+100);await save(id);}
  fs.symlinkSync(path.join(outside,'Q.json'),path.join(receiptsDir,bad+'.answers','Z.json'));
  fs.writeFileSync(path.join(receiptsDir,odd+'.answers','unexpected.tmp'),'keep');
  now+=100;expire(bad);expire(odd);
  const unsafePrune=pruneExpiredAnswerJournals({store,receiptsDir});
  assert.ok(unsafePrune.skipped.some(row=>row.job===bad&&row.reason==='unsafe_journal_entry'));
  assert.ok(unsafePrune.skipped.some(row=>row.job===odd&&row.reason==='unexpected_journal_name'));
  for(const id of [bad,odd])assert.equal(fs.existsSync(journalPath(receiptsDir,id,'Q')),true,'full preflight prevents partial deletion on unsafe entries');
  assert.equal(fs.readFileSync(path.join(outside,'Q.json'),'utf8'),'outside sentinel');
  const mismatched='mismatched-journal',malformed='malformed-journal';
  for(const id of [mismatched,malformed]){submit(id,now+100);await save(id);await save(id,longQuestion);}
  const mismatchedName=journalPath(receiptsDir,mismatched,'Z'+':'.repeat(127));
  fs.renameSync(journalPath(receiptsDir,mismatched,longQuestion),mismatchedName);
  const malformedFile=journalPath(receiptsDir,malformed,longQuestion);
  fs.writeFileSync(malformedFile,'{broken');
  now+=100;expire(mismatched);expire(malformed);
  const invalidHashes=pruneExpiredAnswerJournals({store,receiptsDir});
  assert.ok(invalidHashes.skipped.some(row=>row.job===mismatched&&row.reason==='unexpected_journal_name'));
  assert.ok(invalidHashes.skipped.some(row=>row.job===malformed&&row.reason==='answer_journal_corrupt'));
  for(const id of [mismatched,malformed])assert.equal(fs.existsSync(journalPath(receiptsDir,id,'Q')),true);
  assert.equal(fs.existsSync(mismatchedName),true);
  assert.equal(fs.readFileSync(malformedFile,'utf8'),'{broken');
  const alias=path.join(root,'receipts-alias');fs.symlinkSync(receiptsDir,alias,'dir');
  assert.ok(pruneExpiredAnswerJournals({store,receiptsDir:alias}).skipped.every(row=>row.reason==='unsafe_receipts_directory'));
  assert.equal(fs.existsSync(journalPath(receiptsDir,live,'Q')),true);

  // M-170 (v3:495): the bridge sweep tombstones a protocol job whose retention passed while nothing read it, then
  // prunes its journal. A job still inside its retention keeps its journal.
  const unread='unread-expired-001',retained='unread-live-001';
  submit(unread,now+100);submit(retained,now+100000);await save(unread);await save(retained);
  now+=100;
  assert.equal(store.db.prepare('SELECT 1 FROM job_retention_tombstones WHERE job=?').get(unread),undefined,'nothing read the job');
  const swept=sweepAnswerJournalRetention({store,receiptsDir});
  assert.deepEqual(swept.expired,[unread]);
  assert.deepEqual(swept.failed,[]);
  assert.ok(swept.pruned.includes(unread));
  assert.equal(fs.existsSync(path.join(receiptsDir,unread+'.answers')),false);
  assert.equal(fs.existsSync(journalPath(receiptsDir,retained,'Q')),true);
  assert.throws(()=>assertJournalAllowed(store,unread),{code:'TOMBSTONE'});
  assert.deepEqual(sweepAnswerJournalRetention({store,receiptsDir}).expired,[],'a second sweep tombstones nothing new');
  // The bridge maintenance tick runs the sweep on its own receipts folder (read from the tick's source).
  const server=fs.readFileSync(new URL('../src/server.mjs',import.meta.url),'utf8');
  const fn=name=>{const at=server.indexOf(`function ${name}() {`);assert.ok(at>0,name);return server.slice(at,server.indexOf('\n}\n',at));};
  assert.match(fn('maintain'),/sweepRetention\(\)/);
  assert.match(fn('sweepRetention'),/sweepAnswerJournalRetention\(\{store,receiptsDir:path\.join\(dataDir,'receipts'\)\}\)/);

  // Run the actual command, replacing only HTTP transport in an isolated child.
  // No listening socket or live bridge: every unexpected route fails closed.
  const cliHome=path.join(root,'cli-home');
  const cliReceipts=path.join(cliHome,'.local/share/dalan/receipts');
  fs.mkdirSync(cliReceipts,{recursive:true,mode:0o700});
  const fakeBridge=path.join(root,'fake-bridge.mjs'),callsFile=path.join(root,'calls.jsonl');
  const cliExpired='cli-expired-001',cliLive='cli-live-001',cliMissing='cli-missing-001';
  for(const id of [cliExpired,cliLive,cliMissing])fs.writeFileSync(
    path.join(cliReceipts,createHash('sha256').update(id).digest('hex')+'.json'),
    JSON.stringify({request_id:id,token:'synthetic-offline-owner'}),{mode:0o600});
  fs.writeFileSync(fakeBridge,`
import http from 'node:http';
import {EventEmitter} from 'node:events';
import fs from 'node:fs';
import assert from 'node:assert/strict';
import { withAnswerReceipt } from ${JSON.stringify(new URL('../src/answer-owner-receipt.mjs',import.meta.url).href)};
http.request=(options,callback)=>{
  const req=new EventEmitter();
  req.setTimeout=()=>req;
  req.end=bytes=>queueMicrotask(()=>{
    assert.equal(options.headers['x-owner-capability'],'synthetic-offline-owner');
    const body=bytes?JSON.parse(bytes):null;
    fs.appendFileSync(process.env.FAKE_CALLS,JSON.stringify({method:options.method,path:options.path,body})+'\\n');
    let status=200,value;
    if(options.method==='GET'&&options.path.startsWith('/questions?id=')){
      const id=new URL(options.path,'http://offline.invalid').searchParams.get('id');
      assert.ok(['cli-expired-001','cli-live-001','cli-missing-001'].includes(id));
      if(id==='cli-expired-001'){status=410;value={error:'TOMBSTONE'};}
      else value={questions:id==='cli-live-001'?[{question_id:'Q'}]:[{question_id:'OTHER'}]};
    }else if(options.method==='GET'&&options.path.startsWith('/get?id=')){
      const id=new URL(options.path,'http://offline.invalid').searchParams.get('id');
      assert.ok(['cli-expired-001','cli-live-001','cli-missing-001'].includes(id));
      if(id==='cli-expired-001'){status=410;value={error:'TOMBSTONE'};}
      else value={protocol_revision:7};
    }else if(options.method==='POST'&&options.path==='/answer'){
      // Check write-before-send in the real command, not merely after exit.
      const saved=JSON.parse(fs.readFileSync(process.env.FAKE_RECEIPTS+'/'+body.id+'.answers/Q.json','utf8'));
      assert.equal(saved.state,'prepared');
      assert.equal(saved.text,body.text);
      assert.equal(saved.key,body.command_key);
      assert.equal(saved.expected_revision,body.expected_revision);
      value=withAnswerReceipt({request_id:body.id,question_id:body.question_id,answered:true},body);
    }else throw new Error('unexpected fake bridge route '+options.method+' '+options.path);
    const res=new EventEmitter();res.statusCode=status;callback(res);
    res.emit('data',JSON.stringify(value));res.emit('end');
  });
  return req;
};
`);
  function answerCommand(id){
    fs.writeFileSync(callsFile,'');
    const child=spawnSync(process.execPath,['--import',pathToFileURL(fakeBridge).href,
      fileURLToPath(new URL('../bin/dot-worker.mjs',import.meta.url)),
      'answer',id,'Q','synthetic answer only','--json'],
      {encoding:'utf8',timeout:10000,env:{HOME:cliHome,USERPROFILE:cliHome,
        PATH:process.env.PATH??'',NODE_NO_WARNINGS:'1',FAKE_CALLS:callsFile,FAKE_RECEIPTS:cliReceipts}});
    assert.ifError(child.error);assert.equal(child.signal,null);
    return {...child,calls:fs.readFileSync(callsFile,'utf8').split('\n').filter(Boolean).map(line=>JSON.parse(line))};
  }
  function waitCommand(...args) {
    return spawnSync(process.execPath, [
      fileURLToPath(new URL('../bin/dot-worker.mjs',import.meta.url)), 'wait', ...args, '--json',
    ], {encoding:'utf8',timeout:10000,env:{HOME:cliHome,USERPROFILE:cliHome,PATH:process.env.PATH??'',NODE_NO_WARNINGS:'1'}});
  }
  for (const [flag, value] of [['--producer-thread','test-producer'],['--max-claimed','0'],['--max-queued','0']]) {
    const denied = waitCommand('untouched-fixture',flag,value);
    assert.ifError(denied.error);
    assert.equal(denied.status,1);
    assert.equal(JSON.parse(denied.stderr.trim()).error,flag+' needs --drained');
  }
  const drained = waitCommand('--drained','--producer-thread','test-producer','--max-claimed','0','--max-queued','101');
  assert.ifError(drained.error);
  assert.equal(drained.status,1);
  assert.equal(JSON.parse(drained.stderr.trim()).error,'--max-queued must be an integer from 0 to 100');
  const expiredCommand=answerCommand(cliExpired);
  assert.equal(expiredCommand.status,1);
  assert.match(JSON.parse(expiredCommand.stderr.trim()).error,/Question Q is no longer answerable/);
  assert.equal(fs.existsSync(path.join(cliReceipts,cliExpired+'.answers')),false);
  assert.equal(expiredCommand.calls.length,1);
  assert.equal(expiredCommand.calls[0].method,'GET');
  assert.match(expiredCommand.calls[0].path,/^\/questions\?/);
  const missingCommand=answerCommand(cliMissing);
  assert.equal(missingCommand.status,1);
  assert.match(JSON.parse(missingCommand.stderr.trim()).error,/Question Q is no longer answerable/);
  assert.equal(fs.existsSync(path.join(cliReceipts,cliMissing+'.answers')),false);
  assert.deepEqual(missingCommand.calls.map(call=>call.path),['/questions?id='+cliMissing]);
  const liveCommand=answerCommand(cliLive);
  assert.equal(liveCommand.status,0,liveCommand.stderr);
  assert.equal(JSON.parse(liveCommand.stdout).answered,true);
  assert.deepEqual(liveCommand.calls.map(call=>call.method),['GET','GET','POST']); // availability, revision, then the send
  assert.equal(JSON.parse(fs.readFileSync(journalPath(cliReceipts,cliLive,'Q'),'utf8')).state,'committed');
  console.log('PASS real Store retention fence, live preservation, expired pruning, encoded names, symlink and unexpected-entry refusal');
} finally {
  store.db.close();
  fs.rmSync(root,{recursive:true,force:true});
}
