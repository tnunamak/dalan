// W2 return record and read-authority pins (v3 W2 lines 337, 345, 350, 370).
// A job's return record cannot change after admission, and no read, handle or owner event creates authority.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdirSync,mkdtempSync,readdirSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {defaultPath,ownerReceiptFile} from '../src/paths.mjs';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {W2_RETURN_IMMUTABLE,migrateW2ReturnJournal} from '../src/w2-return-journal.mjs';
import {createTaskRoute} from '../src/mcp-tasks.mjs';
import {Store} from '../src/store.mjs';

const src=new URL('../src/',import.meta.url);

function journal(t) {
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  db.exec(`PRAGMA foreign_keys=ON;CREATE TABLE assignments(request_id TEXT PRIMARY KEY, owner_hash TEXT);`);
  migrateW2ReturnJournal(db);
  db.exec(`INSERT INTO assignments(request_id) VALUES('job-1'),('job-2');
    INSERT INTO w2_return_binding(request_id,seconds,minimum_seconds) VALUES('job-1',60,60),('job-2',60,60);
    INSERT INTO w2_return_terminal VALUES('job-1','r1','completed',1000,NULL,NULL,NULL,NULL);`);
  return db;
}

test('an admitted return binding and terminal record cannot be edited',t=>{
  const db=journal(t);
  assert.throws(()=>db.prepare('UPDATE w2_return_binding SET seconds=120 WHERE request_id=?').run('job-1'),/w2_return_binding_immutable/);
  assert.throws(()=>db.prepare('UPDATE w2_return_binding SET minimum_seconds=120').run(),/w2_return_binding_immutable/);
  assert.throws(()=>db.prepare("UPDATE w2_return_terminal SET outcome='cancelled'").run(),/w2_return_terminal_immutable/);
  assert.deepEqual({...db.prepare('SELECT seconds FROM w2_return_binding WHERE request_id=?').get('job-1')},{seconds:60});
  assert.equal(W2_RETURN_IMMUTABLE,'w2_return_binding_immutable');
});

test('a binding or terminal record is not deleted while its owner still exists',t=>{
  const db=journal(t);
  assert.throws(()=>db.prepare('DELETE FROM w2_return_binding WHERE request_id=?').run('job-2'),/w2_return_binding_immutable/);
  assert.throws(()=>db.prepare('DELETE FROM w2_return_terminal WHERE request_id=?').run('job-1'),/w2_return_terminal_immutable/);
  assert.equal(db.prepare('SELECT count(*) n FROM w2_return_binding').get().n,2);
});

test('retention removing the job still cascades through the binding to the terminal record',t=>{
  const db=journal(t);
  db.prepare('DELETE FROM assignments WHERE request_id=?').run('job-1');
  assert.equal(db.prepare("SELECT count(*) n FROM w2_return_binding WHERE request_id='job-1'").get().n,0);
  assert.equal(db.prepare("SELECT count(*) n FROM w2_return_terminal WHERE request_id='job-1'").get().n,0);
  assert.equal(db.prepare("SELECT count(*) n FROM w2_return_binding WHERE request_id='job-2'").get().n,1);
});

test('admission inserts, an added column and a repeated migration are not blocked',t=>{
  const db=journal(t);
  migrateW2ReturnJournal(db);
  db.exec(`ALTER TABLE w2_return_binding ADD COLUMN later_column TEXT`);
  db.exec(`INSERT INTO assignments(request_id) VALUES('job-3')`);
  db.prepare('INSERT INTO w2_return_binding(request_id,seconds,minimum_seconds,later_column) VALUES(?,?,?,?)').run('job-3',60,60,'kept');
  assert.equal(db.prepare('SELECT later_column FROM w2_return_binding WHERE request_id=?').get('job-3').later_column,'kept');
  assert.throws(()=>db.prepare("UPDATE w2_return_binding SET later_column='changed'").run(),/w2_return_binding_immutable/);
});

// Read paths: an owner read of a W2 job never writes.
function dumpAll(db) {
  const hash=createHash('sha256'),tables=db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
  const counts={};
  for(const {name} of tables) {
    const rows=db.prepare(`SELECT * FROM "${name}"`).all().map(row=>JSON.stringify(row,(k,v)=>typeof v==='bigint'?String(v):v)).sort();
    counts[name]=rows.length;hash.update(name+'\0'+rows.join('\n')+'\0');
  }
  return {counts,digest:hash.digest('hex')};
}

test('W2 reads write nothing to any table',t=>{
  const root=mkdtempSync(join(tmpdir(),'w2-return-pins-'));
  const store=new Store(join(root,'store.sqlite'),{now:()=>Date.UTC(2034,0,1)});
  t.after(()=>{store.db.close();rmSync(root,{recursive:true,force:true});});
  const id='w2-pin-job-a',token='owner-pin-token';
  const payload={schema_version:1,request_id:id,inputs:[],brief:'Fictional pin job',execution_scope:'read-only',expected_output:'fixture only'};
  const args=[payload,{mode:'none'},null,token,false,null,'normal',null,payload,null,'dot','worker'];
  args[15]='fixture-submit';args[27]={kind:'owner-report',seconds:60,minimum_seconds:60};
  store.submit(...args);
  const before=dumpAll(store.db);
  assert.ok(before.counts.w2_return_binding>=1);
  for(const name of ['w2_offline_effects','w2_offline_effect_budget'])
    if(name in before.counts)assert.equal(typeof before.counts[name],'number');
  const binding={installation:'install-1',harness:'fixture-harness'};
  store.readW2Admission(id,token);
  store.readW2Inbox(id,token);
  store.readW2Report(id,token,{receiptId:'r',artifactId:'a',size:1,sha256:'0'.repeat(64)});
  store.readW2InboxPage(id,token,binding,{limit:5});
  store.readW2InboxPage(id,token,binding);
  const after=dumpAll(store.db);
  assert.deepEqual(after.counts,before.counts);
  assert.equal(after.digest,before.digest);
});

// A task handle reads, answers existing questions and cancels. It never admits a job.
test('an MCP task handle can read, update and cancel but never admit a job or start a turn',async t=>{
  const home=mkdtempSync(join(tmpdir(),'w2-return-pins-home-'));
  const priorHome=process.env.DALAN_HOME;process.env.DALAN_HOME=home;
  t.after(()=>{if(priorHome===undefined)delete process.env.DALAN_HOME;else process.env.DALAN_HOME=priorHome;rmSync(home,{recursive:true,force:true});});
  let admissions=0;const cancelled=[];
  const row={request_id:'task-pin-0001',status:'queued',created_at:'2034-01-01T00:00:00.000Z',target_worker:'worker'};
  const file=ownerReceiptFile(defaultPath(home,'.local/share/dot-bridge/receipts'),row.request_id);
  mkdirSync(dirname(file),{recursive:true});
  writeFileSync(file,JSON.stringify({request_id:row.request_id,token:'task-pin-owner-token'}));
  const route=createTaskRoute({
    submit:async()=>{admissions++;return {isError:false,value:{request_id:row.request_id,duplicate:false,status:'queued'}};},
    readJob:async()=>({isError:false,value:row}),readQuestions:async()=>({isError:false,value:{questions:[]}}),
    answer:async()=>({isError:false}),cancel:async()=>{throw new Error('tasks/cancel must not stop work');},
    withdraw:async id=>{cancelled.push(id);return {structuredContent:{request_id:id,cancelled:true,disposition:'withdrawn_while_queued'}};},
    asResult:value=>({content:[{type:'text',text:JSON.stringify(value)}]}),
  });
  const handle=(await route.delegate({assignment:{request_id:row.request_id}})).taskId;
  assert.ok(handle,'delegate returns a task handle');
  assert.equal(admissions,1,'only the explicit delegate call admits work');
  assert.equal((await route.request('tasks/get',{taskId:handle},{})).status,'working');
  await route.request('tasks/update',{taskId:handle,inputResponses:{}},{});
  await route.request('tasks/cancel',{taskId:handle},{});
  for(const method of ['tasks/delegate','tasks/submit','tasks/start','tasks/resume','tasks/result'])
    await route.request(method,{taskId:handle},{}).catch(()=>{});
  assert.equal(admissions,1,'a handle never reaches submit');
  assert.deepEqual(cancelled,[row.request_id]);
  // The handler that takes a handle holds no admission seam in its source.
  const source=readFileSync(new URL('mcp-tasks.mjs',src),'utf8');
  assert.doesNotMatch(source.slice(source.indexOf('async request(')),/\bsubmit\s*\(/);
});

// tasks/update and tasks/cancel against a fake bridge: every reply is checked, nothing is assumed applied.
function taskFixture(t,{status='claimed',questions=[],answerReply,withdrawReply,declineReply,bridgeOffsetMs,leaseMs=3_600_000}={}) {
  const home=mkdtempSync(join(tmpdir(),'w2-return-pins-tasks-'));
  const priorHome=process.env.DALAN_HOME;process.env.DALAN_HOME=home;
  t.after(()=>{if(priorHome===undefined)delete process.env.DALAN_HOME;else process.env.DALAN_HOME=priorHome;rmSync(home,{recursive:true,force:true});});
  const lease=new Date(Date.now()+(bridgeOffsetMs??0)+leaseMs).toISOString();
  const row={request_id:'task-pin-0002',status,created_at:'2034-01-01T00:00:00.000Z',target_worker:'worker',
    ...(status==='claimed'?{claim:{state:'active',claim_id:'c1',epoch:1,lease_expires_at:lease}}:{})};
  const file=ownerReceiptFile(defaultPath(home,'.local/share/dot-bridge/receipts'),row.request_id);
  mkdirSync(dirname(file),{recursive:true});
  writeFileSync(file,JSON.stringify({request_id:row.request_id,token:'task-pin-owner-token-2'}));
  const calls={answer:[],decline:[],withdraw:[],cancel:[],asResult:[],read:[]};
  const route=createTaskRoute({
    submit:async()=>({isError:false,value:{request_id:row.request_id,duplicate:true,status:row.status}}),
    readJob:async(_id,options)=>{calls.read.push(options?.peek??false);return {isError:false,value:row};},
    readQuestions:async()=>({isError:false,value:{...(bridgeOffsetMs===undefined?{}:{bridge_time:new Date(Date.now()+bridgeOffsetMs).toISOString()}),questions:questions.map(q=>({claim_id:'c1',epoch:1,answer:null,answered_at:null,...q}))}}),
    answer:async args=>{calls.answer.push(args);return answerReply?.(args)??{structuredContent:{request_id:row.request_id,question_id:args.question_id,answered:true}};},
    decline:async(id,questionId)=>{calls.decline.push([id,questionId]);return declineReply?.(id,questionId)??{structuredContent:{request_id:id,question_id:questionId,disposition:'declined'}};},
    withdraw:async id=>{calls.withdraw.push(id);return withdrawReply?.(id)??{structuredContent:{request_id:id,cancelled:true,disposition:'withdrawn_while_queued'}};},
    cancel:async id=>{calls.cancel.push(id);return {isError:false};},
    asResult:args=>{calls.asResult.push(args);return {content:[{type:'text',text:JSON.stringify(args.value)}],structuredContent:args.value};},
  });
  return {row,route,calls,ready:async()=>(await route.delegate({assignment:{request_id:row.request_id}})).taskId};
}
const accept=answer=>({action:'accept',content:{answer}});

// M-047 (v3:64, T7): a stale or conflicting answer is not acknowledged as applied.
test('tasks/update refuses to acknowledge an answer the bridge did not apply',async t=>{
  const stale=taskFixture(t,{questions:[{question_id:'q1',text:'Which?'}],
    answerReply:args=>({structuredContent:{request_id:'task-pin-0002',question_id:args.question_id,disposition:'stale'}})});
  const handle=await stale.ready();
  await assert.rejects(stale.route.request('tasks/update',{taskId:handle,inputResponses:{q1:accept('yes')}},{}),
    error=>error.code===-32603&&/not applied/.test(error.message)&&/stale/.test(error.message));
  const applied=taskFixture(t,{questions:[{question_id:'q1',text:'Which?'}]});
  assert.deepEqual(await applied.route.request('tasks/update',{taskId:await applied.ready(),inputResponses:{q1:accept('yes')}},{}),{resultType:'complete'});
  assert.deepEqual(applied.calls.answer,[{id:'task-pin-0002',question_id:'q1',text:'yes'}]);
});

// R-113: the lease deadline is a bridge timestamp; a client whose clock runs 10 minutes ahead still answers a question
// whose claim has 8 minutes left on the bridge's clock.
test('tasks/update judges a claim lease by the bridge time of the questions reply, not the client clock',async t=>{
  const f=taskFixture(t,{questions:[{question_id:'q1',text:'Which?'}],bridgeOffsetMs:-600_000,leaseMs:480_000});
  assert.deepEqual(await f.route.request('tasks/update',{taskId:await f.ready(),inputResponses:{q1:accept('yes')}},{}),{resultType:'complete'});
  assert.deepEqual(f.calls.answer,[{id:'task-pin-0002',question_id:'q1',text:'yes'}],'the answer was applied');
});

// M-172: a declined form ends the question, a dismissed form says so, and an unknown question ID is refused before any effect.
test('tasks/update maps decline, reports cancel and refuses question IDs that are not open',async t=>{
  const f=taskFixture(t,{questions:[{question_id:'q1',text:'Which?'},{question_id:'q2',text:'Where?'},
    {question_id:'old',text:'Before?',answer:'kept',answered_at:'2034-01-01T00:00:01.000Z'}]});
  const taskId=await f.ready();
  assert.deepEqual(await f.route.request('tasks/update',{taskId,inputResponses:{q1:{action:'decline'}}},{}),{resultType:'complete'});
  assert.deepEqual(f.calls.decline,[['task-pin-0002','q1']]);
  const dismissed=await f.route.request('tasks/update',{taskId,inputResponses:{q2:{action:'cancel'}}},{});
  assert.equal(dismissed.resultType,'complete');
  assert.match(dismissed.statusMessage,/q2/);assert.match(dismissed.statusMessage,/open/);
  await assert.rejects(f.route.request('tasks/update',{taskId,inputResponses:{q2:accept('here'),ghost:accept('x')}},{}),error=>error.code===-32602&&/ghost/.test(error.message));
  await assert.rejects(f.route.request('tasks/update',{taskId,inputResponses:{old:accept('different')}},{}),error=>error.code===-32602&&/old/.test(error.message));
  // The same answer sent again after a lost reply is acknowledged without a second write.
  assert.deepEqual(await f.route.request('tasks/update',{taskId,inputResponses:{old:accept('kept')}},{}),{resultType:'complete'});
  assert.deepEqual(f.calls.answer,[],'a refused update applied nothing');
  assert.equal(f.calls.decline.length,1);
  const refused=taskFixture(t,{questions:[{question_id:'q1',text:'Which?'}],declineReply:()=>({isError:true,content:[{type:'text',text:'no ordinary clarification'}]})});
  await assert.rejects(refused.route.request('tasks/update',{taskId:await refused.ready(),inputResponses:{q1:{action:'decline'}}},{}),error=>error.code===-32603);
});

// M-173 (v3:406, v3:409): withdraw only unaccepted work; accepted work names wait and stop and is never reported cancelled.
test('tasks/cancel withdraws queued work and leaves accepted work to an explicit wait or stop',async t=>{
  const queued=taskFixture(t,{status:'queued'});
  assert.deepEqual(await queued.route.request('tasks/cancel',{taskId:await queued.ready()},{}),{resultType:'complete'});
  assert.deepEqual([queued.calls.withdraw,queued.calls.cancel],[['task-pin-0002'],[]]);
  for(const [status,withdrawReply] of [['claimed',undefined],['queued',id=>({structuredContent:{request_id:id,cancelled:false,disposition:'already_accepted'}})]]) {
    const f=taskFixture(t,{status,withdrawReply});
    const reply=await f.route.request('tasks/cancel',{taskId:await f.ready()},{});
    assert.equal(reply.status,'working',status);
    assert.match(reply.statusMessage,/wait/);assert.match(reply.statusMessage,/dalan_cancel/);
    assert.match(reply.statusMessage,/not cancelled/);
    assert.deepEqual(f.calls.cancel,[],'tasks/cancel never stops accepted work by itself');
  }
});

// M-112 (v3:405, v3:407): the completed result uses the owner-exact read dalan_result uses.
test('tasks/get returns the completed result with owner-exact authority',async t=>{
  const f=taskFixture(t,{status:'queued'});
  const taskId=await f.ready();
  Object.assign(f.row,{status:'finished',owner_report_exact:true,report:{summary:'done',result:'exact',created_at:'2034-01-01T00:00:02.000Z'}});
  const task=await f.route.request('tasks/get',{taskId},{});
  assert.equal(task.status,'completed');
  assert.equal(f.calls.asResult.at(-1).allowOwnerExact,true);
});

// Owner events and worker wakes are different producers, audiences and keys.
test('owner events never reach worker wakes and worker wakes never use owner event modules',()=>{
  const files=readdirSync(src).filter(f=>f.endsWith('.mjs')&&!/\.test\.mjs$/.test(f));
  const text=name=>readFileSync(new URL(name,src),'utf8');
  const ownerModules=['owner-wake-envelope.mjs','owner-feed-cloud-events.mjs'];
  const importers=module=>files.filter(f=>new RegExp(`from\\s+['"]\\./${module.replace('.','\\.')}['"]`).test(text(f)));
  assert.deepEqual(importers('owner-wake-envelope.mjs'),['owner-feed-cloud-events.mjs']);
  // server.mjs is the one composition root: it serves the owner feed route and the worker event route separately.
  assert.deepEqual(importers('owner-feed-cloud-events.mjs'),['server.mjs']);
  for(const m of ownerModules) {
    assert.doesNotMatch(text(m),/assignment\.available/,`${m} must not name the worker wake event`);
    assert.doesNotMatch(text(m),/from\s+['"]\.\/(store|wake|signal|w2-wake-runner|worker-push-status)\.mjs['"]/,`${m} must not import worker wake code`);
  }
  for(const m of ['store.mjs','wake.mjs','signal.mjs','w2-wake-runner.mjs','worker-push-status.mjs'])
    assert.doesNotMatch(text(m),/dev\.dalan\.owner\./,`${m} must not name an owner event type`);
  assert.match(text('store.mjs'),/assignment\.available/,'the worker wake producer this pin guards is still in the store');
});

// W2a-43: the owner event comes from the result journal (continuing_events) and from nowhere else; owner alerts never send one.
test('owner events are built only by the journal adapter and owner-attention is never a sender',()=>{
  const files=readdirSync(src).filter(f=>f.endsWith('.mjs')&&!/\.test\.mjs$/.test(f));
  const text=name=>readFileSync(new URL(name,src),'utf8');
  const strip=code=>code.replace(/\/\*[\s\S]*?\*\//g,'').replace(/^\s*\/\/.*$/gm,'');
  const importers=files.filter(f=>/from\s+['"]\.\/owner-wake-envelope\.mjs['"]/.test(text(f)));
  assert.deepEqual(importers,['owner-feed-cloud-events.mjs'],'only the adapter imports the envelope');
  const adapter=strip(text('owner-feed-cloud-events.mjs'));
  assert.match(adapter,/store\.continuingEvents\(/,'the adapter reads the journal page');
  // R-180: the adapter takes the projected kind from the journal page itself, so it issues no SQL of its own; any table it names must be the journal.
  assert.doesNotMatch(adapter,/\b(?:FROM|JOIN)\s+(?!continuing_events\b|bridge_state\b)\w+/i,'the adapter reads no event table but the journal (bridge_state is only its source id)');
  const attention=strip(text('owner-attention.mjs'));
  assert.doesNotMatch(attention,/owner-wake-envelope|owner-feed-cloud-events|ownerWakeEnvelope|cloudevents/i);
});

test('native polling stays a peek even when a terminal reply is lost; no host acceptance or turn is implied',async t=>{
  const f=taskFixture(t,{status:'queued'});
  const taskId=await f.ready();
  assert.deepEqual(f.calls.read,[true]);
  f.row.status='checking';
  const checking=await f.route.request('tasks/get',{taskId},{});
  assert.equal(checking.status,'working');
  assert.equal(checking.result,undefined);
  assert.deepEqual(f.calls.read,[true,true]);
  f.row.status='finished';
  f.row.report={outcome:'completed',summary:'Fictional result.',result:'One label'};
  f.row.w2_return={state:'verification_pending'};
  const held=await f.route.request('tasks/get',{taskId},{});
  assert.equal(held.status,'working');
  assert.equal(held.result,undefined);
  assert.deepEqual(f.calls.read,[true,true,true]);
  delete f.row.w2_return;
  // Drop a readable reply as if transport lost it. Preparing bytes is not an explicit result read.
  await f.route.request('tasks/get',{taskId},{});
  assert.deepEqual(f.calls.read,[true,true,true,true]);
  const read=await f.route.request('tasks/get',{taskId},{});
  assert.equal(read.status,'completed');
  assert.equal(read.result.structuredContent.report.result,'One label');
  assert.deepEqual(f.calls.read,[true,true,true,true,true]);
  assert.deepEqual(read.result.structuredContent.native_return,{
    result_readback:'prepared_for_caller',host_acceptance:'not_observed',turn_start:'not_observed',automatic_resume:'not_armed'});
  // The fake client, not the bridge's readback, owns separately observed native stages.
  const client={received:null,accepted:false,observedTurn:null,
    receive(payload){this.received=payload;},
    accept(){assert.equal(this.received.report.result,'One label');this.accepted=true;},
    observeTurn(id){assert(this.accepted);this.observedTurn=id;}
  };
  client.receive(read.result.structuredContent);
  assert.deepEqual([client.accepted,client.observedTurn],[false,null]);
  client.accept(); assert.equal(client.observedTurn,null);
  client.observeTurn('fixture-native-turn'); assert.equal(client.observedTurn,'fixture-native-turn');
  assert.equal(read.result.structuredContent.native_return.turn_start,'not_observed');
  const reopened=await f.route.request('tasks/get',{taskId},{});
  assert.equal(reopened.result.structuredContent.report.result,'One label');
  assert.equal(reopened.result.structuredContent.native_return.host_acceptance,'not_observed');
  assert.deepEqual(f.calls.read,[true,true,true,true,true,true]);
});
