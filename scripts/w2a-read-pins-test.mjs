// W2a pins for rows that already hold at base (v3-all.md lines 449, 451 and 478), each broken once by a mutant when written.
//  W2a-17: a signed task handle on finished work reads; it never creates a job, an assignment or a wake effect.
//  W2a-21: recording a terminal result makes no network call, so the finish transaction cannot wait on one.
//  W2a-55: the return projection carries exactly its allowed fields: no path, no report body, no credential.
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {defaultPath,ownerReceiptFile} from '../src/paths.mjs';
import {createTaskRoute} from '../src/mcp-tasks.mjs';
import {Store} from '../src/store.mjs';
import * as journal from '../src/w2-return-journal.mjs';
import {DAY_MS} from '../src/w2-artifact-retention.mjs';

const tokenLike='sk-live-W2aSecretToken0123456789abcdef';
const submitJob=(store,id,owner)=>{
  const payload={schema_version:1,request_id:id,inputs:[],brief:'Fictional read pin job',execution_scope:'read-only',expected_output:'fixture only'};
  const args=[payload,{mode:'none'},null,owner,false,null,'normal',null,payload,null,'dot','worker'];
  args[15]='fixture-submit';
  store.submit(...args);
};
const finishJob=(store,id,summary='done')=>{
  const claim=store.claim(id,'worker-a','sub-a',10);
  store.finish(id,claim.claim_id,'completed',summary,'ok','sub-a',{artifacts:[]},'dot');
};
const tempStore=t=>{
  const root=mkdtempSync(join(tmpdir(),'w2a-read-pins-'));
  const store=new Store(join(root,'store.sqlite'));
  t.after(()=>{store.db.close();rmSync(root,{recursive:true,force:true});});
  return store;
};
const counts=db=>Object.fromEntries(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()
  .map(({name})=>[name,db.prepare(`SELECT count(*) n FROM "${name}"`).get().n]));

// W2a-17
test('W2a-17: every task read path on a finished job'+"'"+'s handle creates no job, assignment or wake effect',async t=>{
  const home=mkdtempSync(join(tmpdir(),'w2a-read-pins-home-'));
  const prior=process.env.DALAN_HOME;process.env.DALAN_HOME=home;
  t.after(()=>{if(prior===undefined)delete process.env.DALAN_HOME;else process.env.DALAN_HOME=prior;rmSync(home,{recursive:true,force:true});});
  const store=tempStore(t),id='w2a17-finished-job',owner='w2a17-owner-token';
  submitJob(store,id,owner);finishJob(store,id);
  const file=ownerReceiptFile(defaultPath(home,'.local/share/dot-bridge/receipts'),id);
  mkdirSync(dirname(file),{recursive:true});writeFileSync(file,JSON.stringify({request_id:id,token:owner}));
  let admissions=0,cancels=0,answers=0,armed=false;
  const route=createTaskRoute({
    // After the explicit delegate call, reaching this would admit real work into the real Store.
    submit:async()=>{
      if(!armed)return {isError:false,value:{request_id:id,duplicate:true,status:'finished'}};
      admissions++;submitJob(store,`w2a17-second-turn-${admissions}`,owner);return {isError:false,value:{request_id:id,duplicate:false,status:'queued'}};
    },
    readJob:async rid=>({isError:false,value:store.get(rid)}),
    readQuestions:async()=>({isError:false,value:{questions:[]}}),
    answer:async()=>{answers++;return {isError:false};},cancel:async()=>{cancels++;return {isError:false};},
    asResult:value=>({content:[{type:'text',text:JSON.stringify(value)}]}),
  });
  // The one explicit delegate call returns the signed handle; every call after it is a read.
  const {taskId}=await route.delegate({assignment:{request_id:id}});
  assert.match(taskId,/^w2a17-finished-job\.[a-f0-9]{32}$/);
  armed=true;
  const handle=taskId;
  const before=counts(store.db);
  assert.equal((await route.request('tasks/get',{taskId:handle},{})).status,'completed');
  await route.request('tasks/update',{taskId:handle,inputResponses:{}},{});
  await route.request('tasks/update',{taskId:handle,inputResponses:{q1:{action:'accept',content:{answer:'late'}}}},{});
  await route.request('tasks/cancel',{taskId:handle},{});
  for(const method of ['tasks/result','tasks/submit','tasks/resume','tasks/start'])await route.request(method,{taskId:handle},{}).catch(()=>{});
  assert.deepEqual([admissions,cancels,answers],[0,0,0]);
  assert.deepEqual(counts(store.db),before,'no row was added to any table, including assignments and wake effects');
});

// W2a-21
const networkStubs=t=>{
  const real={fetch:globalThis.fetch,http:http.request,https:https.request},calls=[];
  const boom=name=>()=>{calls.push(name);throw new Error('network call in terminal transaction: '+name);};
  globalThis.fetch=boom('fetch');http.request=boom('http.request');https.request=boom('https.request');
  t.after(()=>{globalThis.fetch=real.fetch;http.request=real.http;https.request=real.https;});
  return calls;
};

test('W2a-21: recording a terminal result makes no network call',t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  db.exec(`PRAGMA foreign_keys=ON;CREATE TABLE assignments(request_id TEXT PRIMARY KEY,status TEXT NOT NULL DEFAULT 'queued',owner_hash TEXT,cancelled_at TEXT);
    CREATE TABLE owner_submit_commands(request_id TEXT PRIMARY KEY,key_digest TEXT,owner_hash TEXT,receipt TEXT);
    CREATE TABLE artifacts(id TEXT PRIMARY KEY,request_id TEXT,kind TEXT,path TEXT,size INTEGER,sha256 TEXT,sealed INTEGER,retention_until TEXT);
    CREATE TABLE reports(request_id TEXT PRIMARY KEY,receipt_id TEXT NOT NULL UNIQUE,outcome TEXT NOT NULL,created_at TEXT NOT NULL,late INTEGER NOT NULL DEFAULT 0,workspace_evidence TEXT);`);
  journal.migrateW2ReturnJournal(db);
  db.prepare("INSERT INTO assignments(request_id,status) VALUES('w2a21-job','claimed')").run();
  db.exec('BEGIN IMMEDIATE');
  journal.bindW2Return(db,'w2a21-job',journal.defaultW2Horizon(),{explicit:false});
  db.exec('COMMIT');
  const calls=networkStubs(t);
  db.exec('BEGIN IMMEDIATE');
  journal.recordW2Terminal(db,{requestId:'w2a21-job',receiptId:'r1',outcome:'completed',archive:null,at:Date.UTC(2034,0,1)});
  db.exec('COMMIT');
  assert.equal(db.prepare('SELECT count(*) n FROM w2_return_terminal').get().n,1);
  assert.deepEqual(calls,[]);
});

test('W2a-21: the Store finish commits with every network path throwing',t=>{
  const store=tempStore(t),id='w2a21-store-job';
  submitJob(store,id,'w2a21-owner');
  const claim=store.claim(id,'worker-a','sub-a',10);
  const calls=networkStubs(t);
  store.finish(id,claim.claim_id,'completed','done','ok','sub-a',{artifacts:[]},'dot');
  assert.equal(store.get(id).status,'finished');
  assert.equal(store.db.prepare('SELECT count(*) n FROM w2_return_terminal WHERE request_id=?').get(id).n,1);
  assert.deepEqual(calls,[]);
});

// W2a-55
test('W2a-55: the return projection carries exactly its allowed fields, with no path, report body or credential',t=>{
  const body=Buffer.from('exact synthetic owner report\n'),sha=createHash('sha256').update(body).digest('hex');
  const ref={artifact_id:'art_w2a55_report',kind:'owner-report',size:body.length,sha256:sha};
  const privatePath='/home/private-user/.local/share/dalan/artifacts/secret-dir/report.md',at=Date.UTC(2034,0,1);
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  db.exec(`PRAGMA foreign_keys=ON;CREATE TABLE assignments(request_id TEXT PRIMARY KEY,status TEXT NOT NULL DEFAULT 'queued',owner_hash TEXT,cancelled_at TEXT);
    CREATE TABLE owner_submit_commands(request_id TEXT PRIMARY KEY,key_digest TEXT,owner_hash TEXT,receipt TEXT);
    CREATE TABLE artifacts(id TEXT PRIMARY KEY,request_id TEXT,kind TEXT,path TEXT,size INTEGER,sha256 TEXT,sealed INTEGER,retention_until TEXT);
    CREATE TABLE reports(request_id TEXT PRIMARY KEY,receipt_id TEXT NOT NULL UNIQUE,outcome TEXT NOT NULL,created_at TEXT NOT NULL,late INTEGER NOT NULL DEFAULT 0,workspace_evidence TEXT,summary TEXT,result TEXT);`);
  journal.migrateW2ReturnJournal(db);
  const job='w2a55-job',frozen={kind:'owner-report',seconds:30*86400,minimum_seconds:30*86400};
  db.prepare('INSERT INTO assignments(request_id,owner_hash) VALUES(?,?)').run(job,'o');
  db.exec('BEGIN IMMEDIATE');
  journal.bindW2Return(db,job,frozen);
  db.prepare('INSERT INTO owner_submit_commands VALUES(?,?,?,?)').run(job,createHash('sha256').update('c').digest('hex'),'o',
    JSON.stringify({request_id:job,status:'queued',duplicate:false,w2_return:{state:'pending',horizon:frozen}}));
  db.prepare('INSERT INTO artifacts VALUES(?,?,?,?,?,?,1,?)').run(ref.artifact_id,job,'owner-report',privatePath,ref.size,sha,new Date(at+14*DAY_MS).toISOString());
  journal.recordW2Terminal(db,{requestId:job,receiptId:'r55',outcome:'completed',archive:ref,at,reader:()=>Buffer.from(body)});
  db.prepare('INSERT INTO reports VALUES(?,?,?,?,0,?,?,?)').run(job,'r55','completed',new Date(at).toISOString(),
    JSON.stringify({owner_report_artifact:ref}),`log line with ${tokenLike}`,`result with ${tokenLike}`);
  db.prepare("UPDATE assignments SET status='finished' WHERE request_id=?").run(job);
  db.exec('COMMIT');
  const view=journal.readW2Return(db,job,{at,reader:()=>Buffer.from(body)});
  assert.equal(view.artifact.state,'ready');
  assert.deepEqual(Object.keys(view).sort(),['artifact','event_sequence','horizon','occurred_at','outcome','receipt_id','state']);
  assert.deepEqual(Object.keys(view.artifact).sort(),['artifact_id','expires_at','kind','sha256','size','state']);
  assert.deepEqual(Object.keys(view.horizon).sort(),['kind','minimum_seconds','seconds']);
  const text=JSON.stringify(view);
  assert.doesNotMatch(text,/private-user|secret-dir|report\.md/,'no local artifact path');
  assert.ok(!text.includes(tokenLike)&&!/sk-live|log line|result with/.test(text),'no report body, log or credential');
});

// W2a-51: artifact chunks are at most 256 KiB (v3-all.md line 474).
test('W2a-51: a report larger than one chunk is served in pieces of at most 256 KiB that join back to the exact bytes',async()=>{
  const {serveW2ReportProjection,W2_REPORT_CHUNK_BYTES}=await import('../src/w2-owner-inbox.mjs');
  assert.equal(W2_REPORT_CHUNK_BYTES,256*1024);
  const bytes=Buffer.alloc(2*W2_REPORT_CHUNK_BYTES+1234,'a');
  const sha256=createHash('sha256').update(bytes).digest('hex');
  const store={readW2Report:()=>bytes};
  const serve=offset=>{
    const sent={};
    serveW2ReportProjection({store,method:'GET',owner:'owner',
      parameters:new URLSearchParams({id:'art_w2a51_report',w2_job:'w2a51-job-x',w2_receipt:'r51',w2_size:String(bytes.length),w2_sha256:sha256,w2_offset:String(offset)}),
      res:{writeHead:(code,headers)=>{sent.code=code;sent.headers=headers;},end:body=>{sent.body=body;}}});
    return sent;
  };
  const parts=[];
  for(let offset=0;offset<bytes.length;offset+=W2_REPORT_CHUNK_BYTES) {
    const sent=serve(offset);
    assert.equal(sent.code,200);
    assert.ok(sent.body.length<=W2_REPORT_CHUNK_BYTES,`chunk at ${offset} is ${sent.body.length} bytes`);
    assert.equal(sent.headers['content-length'],sent.body.length);
    parts.push(sent.body);
  }
  assert.deepEqual(parts.map(p=>p.length),[262144,262144,1234]);
  assert.ok(Buffer.concat(parts).equals(bytes));
  assert.throws(()=>serve(1000),/invalid W2 report projection/,'an offset inside a chunk is refused');
});

// A host that cannot verify confined descriptors serves no W2 report bytes either; the receipt does not bypass that gate.
test('the receipt-authorized W2 report byte path stops at the confined-descriptor gate before any read',async()=>{
  const {serveW2ReportProjection}=await import('../src/w2-owner-inbox.mjs');
  const bytes=Buffer.from('fixture report'), sha256=createHash('sha256').update(bytes).digest('hex');
  let reads=0, written=false;
  const store={readW2Report:()=>{reads++;return bytes;}};
  const parameters=new URLSearchParams({id:'art_w2_gate_report',w2_job:'w2-gate-job-x',w2_receipt:'rgate',w2_size:String(bytes.length),w2_sha256:sha256,w2_offset:'0'});
  const res={writeHead:()=>{written=true;},end:()=>{written=true;}};
  assert.throws(()=>serveW2ReportProjection({store,method:'GET',owner:'owner',parameters,res,
    authorizeBytes:()=>{throw Object.assign(new Error('confined descriptors unavailable'),{code:'confined_workspace_unavailable'});}}),
    {code:'confined_workspace_unavailable'});
  assert.equal(reads,0);assert.equal(written,false);
});
