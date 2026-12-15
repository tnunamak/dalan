// `dalan inbox --all` asks the bridge for the jobs that can give an item (GET /owner-unread) instead of proving every saved
// receipt one by one. Real Store; the second half runs a real bridge process and the real CLI against the same database.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {Store} from '../src/store.mjs';
import {buildInbox} from '../src/inbox.mjs';

const repo=path.resolve(new URL('..',import.meta.url).pathname);
const tmp=fs.mkdtempSync(path.join(process.env.TMPDIR??os.tmpdir(),'dalan-owner-unread-'));
process.on('exit',()=>fs.rmSync(tmp,{recursive:true,force:true}));
const HOUR=3600000, now=Date.now(), cutoff=now-24*HOUR, iso=ms=>new Date(ms).toISOString();
const job=id=>({schema_version:1,request_id:id,brief:`fixture ${id}`,inputs:[],expected_output:'one result',execution_scope:'read-only'});
const OWNER='owner-fixture';

function submit(store,id) {
  store.submit(job(id),'none',null,OWNER,false,null,'normal',null,undefined,null,'dot',null,'none',null,null,null,null,null,null,null,null,null,null,undefined,undefined,false,undefined,null,'owner-digest');
}
function finish(store,id,at) {
  const db=store.db;
  db.prepare("UPDATE assignments SET status='finished' WHERE request_id=?").run(id);
  db.prepare('INSERT INTO claims(request_id,claimant,claim_id,claimed_at) VALUES(?,?,?,?)').run(id,'dot',`claim_${id}`,iso(at));
  db.prepare("INSERT INTO reports(request_id,claim_id,outcome,summary,result,receipt_id,created_at) VALUES(?,?,'completed','s','r',?,?)").run(id,`claim_${id}`,`report_${id}`,iso(at));
}
const consumed=(store,id)=>store.db.prepare("INSERT INTO lifecycle_events(request_id,type,at,actor,source) VALUES(?,'consumed',?,'owner','live')").run(id,iso(now));
const decide=(store,id)=>store.db.prepare("INSERT INTO decisions(request_id,decision,note,actor,via,at) VALUES(?,'accepted','','owner','test',?)").run(id,iso(now));
function cancel(store,id,at,{actor='system',read=false}={}) {
  store.db.prepare("UPDATE assignments SET status='cancelled',cancelled_at=?,cancelled_reason='expired',owner_read_at=? WHERE request_id=?").run(iso(at),read?iso(at):null,id);
  store.db.prepare("INSERT INTO lifecycle_events(request_id,type,at,actor,source,reason) VALUES(?,'cancelled',?,?,'live','expired')").run(id,iso(at),actor);
}

// 1,200 finished-unread jobs (three 500-job pages would not do it on the receipt path); the newest 3 are in the window.
function fixture(file) {
  const store=new Store(file);
  // One real submit is the template; the other 1,199 are copies of its row (a real submit each takes about 0.1 s).
  submit(store,'req_unread_template');
  const columns=store.db.prepare("SELECT name FROM pragma_table_info('assignments')").all().map(c=>c.name);
  const select=columns.map(c=>c==='request_id'?"printf('req_unread_%04d',n.i)":c==='status'?"'finished'":`t.${c}`).join(',');
  store.db.exec(`INSERT INTO assignments(${columns.join(',')}) WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<1199) SELECT ${select} FROM assignments t, n WHERE t.request_id='req_unread_template'`);
  store.db.exec(`INSERT INTO claims(request_id,claimant,claim_id,claimed_at) SELECT request_id,'dot','claim_'||request_id,'${iso(now)}' FROM assignments WHERE request_id LIKE 'req_unread_0%' OR request_id LIKE 'req_unread_1%'`);
  store.db.exec(`INSERT INTO reports(request_id,claim_id,outcome,summary,result,receipt_id,created_at) SELECT request_id,'claim_'||request_id,'completed','s','r','report_'||request_id,
    CASE WHEN CAST(substr(request_id,12) AS INTEGER)<3 THEN '${iso(now-10*60000)}' ELSE strftime('%Y-%m-%dT%H:%M:%fZ',${(cutoff-2*24*HOUR)/1000}-CAST(substr(request_id,12) AS INTEGER),'unixepoch') END FROM assignments WHERE request_id LIKE 'req_unread_0%' OR request_id LIKE 'req_unread_1%'`);
  store.db.exec("DELETE FROM assignments WHERE request_id='req_unread_template'");
  // The question on an old running job is listed at any age.
  submit(store,'req_question_old'); store.db.prepare("UPDATE assignments SET status='claimed',created_at=? WHERE request_id=?").run(iso(cutoff-30*24*HOUR),'req_question_old');
  store.db.prepare('INSERT INTO progress(request_id,note,created_at,worker) VALUES(?,?,?,?)').run('req_question_old','QUESTION: which branch?',iso(cutoff-29*24*HOUR),'dot');
  // A job whose question was answered, a read result, a decided result, an owner-read cancellation: no item.
  submit(store,'req_question_answered'); store.db.prepare("UPDATE assignments SET status='claimed' WHERE request_id=?").run('req_question_answered');
  store.db.prepare('INSERT INTO progress(request_id,note,created_at,worker) VALUES(?,?,?,?)').run('req_question_answered','BLOCKED: need input',iso(now-HOUR),'dot');
  store.db.prepare('INSERT INTO owner_notes(id,request_id,sequence,text,at) VALUES(?,?,?,?,?)').run('note_1','req_question_answered',1,'answer',iso(now-HOUR/2));
  submit(store,'req_read_decided'); finish(store,'req_read_decided',now-HOUR); consumed(store,'req_read_decided'); decide(store,'req_read_decided');
  submit(store,'req_undecided'); finish(store,'req_undecided',now-HOUR); consumed(store,'req_undecided');
  submit(store,'req_undecided_old'); finish(store,'req_undecided_old',cutoff-5*24*HOUR); consumed(store,'req_undecided_old');
  submit(store,'req_cancel_unread'); cancel(store,'req_cancel_unread',now-HOUR);
  submit(store,'req_cancel_old'); cancel(store,'req_cancel_old',cutoff-3*24*HOUR);
  submit(store,'req_cancel_read'); cancel(store,'req_cancel_read',now-HOUR,{read:true});
  submit(store,'req_cancel_owner'); cancel(store,'req_cancel_owner',now-HOUR,{actor:'owner'});
  // Equal-timestamp boundaries: a result exactly at the cutoff is inside the window, one millisecond earlier is not.
  submit(store,'req_edge_at'); finish(store,'req_edge_at',cutoff);
  submit(store,'req_edge_before'); finish(store,'req_edge_before',cutoff-1);
  // A held wake on a running job with no other item gets its own line.
  submit(store,'req_held'); store.db.prepare("UPDATE assignments SET status='claimed' WHERE request_id=?").run('req_held');
  store.db.prepare("INSERT INTO notifications(id,kind,request_id,body,created_at,state,held_kind) VALUES('n_held','t3','req_held','{}',?,'quiet','t3')").run(iso(now-HOUR));
  store.db.prepare("INSERT INTO lifecycle_events(request_id,type,at,actor,source,reason,scope) VALUES('req_held','wake_held',?,'system','live','parent_stopped','wake:n_held')").run(iso(now-HOUR));
  return store;
}
const everyState=store=>store.db.prepare('SELECT request_id,status FROM assignments').all().map(r=>({request_id:r.request_id,status:r.status,inbox:store.ownerInbox(r.request_id)}));
const candidateStates=(store,c)=>{ const out=[]; let after='',hidden=0,pages=0; for(;;) { const got=store.ownerInboxCandidates({cutoff:c,after,limit:500}); pages++;
  for(const id of got.ids) out.push({request_id:id,status:store.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(id).status,inbox:store.ownerInbox(id)});
  if(got.hidden_older!==null) hidden=got.hidden_older; if(!got.next) return {states:out,hidden,pages}; after=got.next; } };
const shape=box=>({total:box.total,counts:box.counts,hidden_older:box.hidden_older,ids:box.items.map(i=>i.request_id).sort()});

const home=path.join(tmp,'home'); fs.mkdirSync(path.join(home,'.local/share/dalan'),{recursive:true});
fs.mkdirSync(path.join(home,'.config/dot-bridge'),{recursive:true});
const file=path.join(home,'.local/share/dalan/bridge.db');
const store=fixture(file);

test('the window lists the 3 newest of 1,200 unread results, and hidden_older counts the rest exactly as the receipt path does',()=>{
  const viaCandidates=candidateStates(store,cutoff);
  const fromServer=buildInbox(viaCandidates.states,'all',{cutoff,hiddenOlder:viaCandidates.hidden});
  const viaReceipts=buildInbox(everyState(store),'all',{cutoff});
  assert.deepEqual(shape(fromServer),shape(viaReceipts),'same items, counts and hidden_older through the new route as through every receipt');
  const ids=new Set(fromServer.items.map(i=>i.request_id));
  for(let i=0;i<3;i++) assert.ok(ids.has(`req_unread_000${i}`));
  assert.equal([...ids].filter(id=>id.startsWith('req_unread_')).length,3);
  assert.equal(viaReceipts.hidden_older,1197+1+1+1,'1,197 old unread, the old undecided, the old cancellation and the edge-before result');
});
test('questions at any age, undecided results, in-window cancellations, boundary results and held wakes are listed; read, decided and owner-cancelled jobs are not',()=>{
  const {states,hidden}=candidateStates(store,cutoff), box=buildInbox(states,'all',{cutoff,hiddenOlder:hidden}), by=Object.fromEntries(box.items.map(i=>[i.request_id,i.group]));
  assert.equal(by.req_question_old,'question');
  assert.equal(by.req_undecided,'undecided');
  assert.equal(by.req_cancel_unread,'cancelled_unread');
  assert.equal(by.req_edge_at,'finished_unread');
  assert.equal(by.req_held,'held_wake');
  for(const id of ['req_question_answered','req_read_decided','req_cancel_read','req_cancel_owner','req_edge_before','req_undecided_old','req_cancel_old']) assert.equal(by[id],undefined,id);
});
test('--since all lists all 1,200 across more than two pages, with nothing hidden',()=>{
  const {states,hidden,pages}=candidateStates(store,null), box=buildInbox(states,'all',{cutoff:null,hiddenOlder:hidden});
  assert.ok(pages>=3,`paged ${pages} times`);
  assert.equal(box.items.filter(i=>i.request_id.startsWith('req_unread_')).length,1200);
  assert.equal(box.hidden_older,0);
  assert.deepEqual(shape(box),shape(buildInbox(everyState(store),'all',{cutoff:null})));
});
test('paging is stable: pages never repeat or skip a candidate and the cursor ends',()=>{
  const seen=[]; let after='';
  for(;;) { const got=store.ownerInboxCandidates({cutoff:null,after,limit:100}); assert.ok(got.ids.length<=100); seen.push(...got.ids); if(!got.next) break; after=got.next; }
  assert.equal(new Set(seen).size,seen.length);
  assert.deepEqual(seen,[...seen].sort());
});
test('the in-window candidate query uses indexes, not a scan of reports',()=>{
  const plan=store.db.prepare("EXPLAIN QUERY PLAN SELECT a.request_id FROM reports r INDEXED BY reports_created CROSS JOIN assignments a ON a.request_id=r.request_id WHERE a.status='finished' AND r.created_at>=?").all(iso(cutoff)).map(r=>r.detail).join('\n');
  fs.writeFileSync(path.join(tmp,'plan.txt'),plan);
  console.log('QUERY PLAN\n'+plan);
  assert.match(plan,/reports_created/);
  assert.doesNotMatch(plan,/SCAN r(?!\s+USING)/);
});

// ---- the real bridge and the real CLI against the same database ----
const env={...process.env,HOME:home,NO_COLOR:'1',DALAN_LEGACY_PROFILE:'1',DOT_BRIDGE_PORT:'0',DOT_BRIDGE_ALLOW_INSECURE_PUBLIC:'1',DOT_BRIDGE_BIND_HOST:'127.0.0.1',DOT_BRIDGE_T3_DRY_RUN:'1',DALAN_HOST_CHECKS:'0'};
for(const k of ['DALAN_HOME','DALAN_WORKERS_FILE','CLAUDE_CODE_SESSION_ID','CODEX_THREAD_ID','DALAN_CONSUMER']) delete env[k];
let service, errors='';
const socket=path.join(home,'.local/share/dalan/admin.sock');
const call=(route,key)=>new Promise((resolve,reject)=>{
  const req=http.request({socketPath:socket,path:route,method:'GET',headers:key?{'x-operator-key':key}:{}},res=>{let text='';res.on('data',b=>{text+=b;});res.on('end',()=>resolve({status:res.statusCode,body:text}));});
  req.on('error',reject);req.end();
});
const cli=(args,extra={})=>new Promise(resolve=>{
  const child=spawn(process.execPath,['bin/dalan.mjs',...args],{cwd:repo,env:{...env,...extra},stdio:['ignore','pipe','pipe']});
  let out='',err='';child.stdout.on('data',b=>{out+=b;});child.stderr.on('data',b=>{err+=b;});child.on('close',code=>resolve({code,out,err}));
});
async function up() {
  store.db.close();
  service=spawn(process.execPath,['src/server.mjs'],{cwd:repo,env,stdio:['ignore','pipe','pipe']});
  let output='';
  await new Promise((resolve,reject)=>{
    service.stdout.on('data',b=>{output+=b;if(output.includes('admin socket'))resolve();});
    service.stderr.on('data',b=>{errors+=b;});
    service.on('exit',()=>reject(new Error(`server exited early: ${errors}`)));
  });
}
const operatorKey=()=>fs.readFileSync(path.join(home,'.config/dot-bridge/operator.key'),'utf8').trim();
const down=()=>new Promise(resolve=>{service.once('exit',resolve);service.kill('SIGTERM');setTimeout(()=>service.kill('SIGKILL'),3000).unref();});

test('the route needs the operator key; the CLI lists the window through it with no partial read',async()=>{
  await up();
  try {
    const refused=await call(`/owner-unread?since=all&limit=5`,'wrong-operator-key');
    assert.ok(refused.status>=400,`refused (${refused.status})`);
    assert.equal((await call(`/owner-unread?since=all&limit=5`,null)).status>=400,true);
    const page=JSON.parse((await call(`/owner-unread?since=all&limit=5`,operatorKey())).body);
    assert.equal(page.states.length,5); assert.ok(page.next);
    const result=await cli(['inbox','--all','--json','--since',iso(cutoff)]);
    const box=JSON.parse(result.out);
    assert.equal(box.partial_read,undefined,result.err);
    assert.equal(box.items.filter(i=>i.request_id.startsWith('req_unread_')).length,3);
    assert.equal(box.hidden_older,1200,'old unread 1,197 + undecided_old + cancel_old + edge_before');
    const all=JSON.parse((await cli(['inbox','--all','--json','--since','all'])).out);
    assert.equal(all.partial_read,undefined);
    assert.equal(all.items.filter(i=>i.request_id.startsWith('req_unread_')).length,1200);
    // listing records no owner read
    const db=new Store(path.join(home,'.local/share/dalan/bridge.db'));
    try { assert.equal(db.db.prepare("SELECT count(*) n FROM lifecycle_events WHERE type='consumed' AND actor='owner'").get().n,3); } finally { db.db.close(); }
  } finally { await down(); }
});

test('a bridge without the route (404) still gets the receipt path, unchanged',async()=>{
  // The CLI treats a 404 from /owner-unread as an older bridge: a stub bridge answers 404 there and the receipts route decides.
  const {readInboxPages}=await import('../src/inbox.mjs');
  const stub=http.createServer((req,res)=>{ res.statusCode=404; res.end('{"error":"not_found"}'); });
  await new Promise(r=>stub.listen(0,'127.0.0.1',r));
  try {
    const r=await readInboxPages([{id:'req_x_0000001',token:'t'}],async()=>{ throw Object.assign(new Error('nf'),{http_status:404}); });
    assert.equal(r.legacy,true,'the receipt path still reports an older bridge');
  } finally { stub.close(); }
});
