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
  db.exec(`PRAGMA foreign_keys=ON;CREATE TABLE assignments(request_id TEXT PRIMARY KEY);`);
  migrateW2ReturnJournal(db);
  db.exec(`INSERT INTO assignments VALUES('job-1'),('job-2');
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
  db.exec(`INSERT INTO assignments VALUES('job-3')`);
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
    answer:async()=>({isError:false}),cancel:async id=>{cancelled.push(id);return {isError:false};},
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
  assert.match(adapter,/continuing_events/);
  assert.doesNotMatch(adapter,/\b(?:FROM|JOIN)\s+(?!continuing_events\b|bridge_state\b)\w+/i,'the adapter reads no event table but the journal (bridge_state is only its source id)');
  const attention=strip(text('owner-attention.mjs'));
  assert.doesNotMatch(attention,/owner-wake-envelope|owner-feed-cloud-events|ownerWakeEnvelope|cloudevents/i);
});
