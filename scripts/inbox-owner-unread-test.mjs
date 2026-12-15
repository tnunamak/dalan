// `dalan inbox --all` asks the bridge for the jobs that can give an item (GET /owner-unread) instead of proving every saved
// receipt one by one. Real Store; the second half runs a real bridge process and the real CLI against the same database.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {Store,OWNER_INBOX_FINISHED_OLDER_SQL,OWNER_INBOX_FINISHED_OLDER_SETTLED_SQL} from '../src/store.mjs';
import {buildInbox} from '../src/inbox.mjs';
import {defaultPath} from '../src/paths.mjs';
import {adminSocketPath,ensureAdminSocketDir} from '../src/admin-socket.mjs';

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

// ---- hidden_older on a large home: 15,000 finished jobs, about 12,000 unread ----
// The decided design counts every inbox category exactly as buildInbox does. The count used to walk every finished job with six
// correlated subqueries per row (248 ms warm, 5.9 s cold on a 12k-unread home) on the bridge's one event loop.
const DAY=24*HOUR;
let clock=null;
function bigFixture(file) {
  const big=new Store(file,{now:()=>clock??Date.now()});
  submit(big,'req_big_template');
  const columns=big.db.prepare("SELECT name FROM pragma_table_info('assignments')").all().map(c=>c.name);
  const select=columns.map(c=>c==='request_id'?"printf('req_big_%05d',n.i)":c==='status'?"'finished'":`t.${c}`).join(',');
  big.db.exec(`INSERT INTO assignments(${columns.join(',')}) WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<14999) SELECT ${select} FROM assignments t, n WHERE t.request_id='req_big_template'`);
  big.db.exec("DELETE FROM assignments WHERE request_id='req_big_template'");
  const num="CAST(substr(request_id,9) AS INTEGER)";
  big.db.exec(`INSERT INTO claims(request_id,claimant,claim_id,claimed_at) SELECT request_id,'dot','claim_'||request_id,'${iso(now)}' FROM assignments WHERE request_id LIKE 'req_big_%'`);
  // Reported 0 to 60 days ago, spread over the whole range (a few hundred inside the 24 h window).
  big.db.exec(`INSERT INTO reports(request_id,claim_id,outcome,summary,result,receipt_id,created_at) SELECT request_id,'claim_'||request_id,'completed','s','r','report_'||request_id,
    strftime('%Y-%m-%dT%H:%M:%fZ',${now/1000}-((${num}*37)%86400)*60,'unixepoch') FROM assignments WHERE request_id LIKE 'req_big_%'`);
  // A real home keeps a dozen events and a few notices per job; the old count read all of them for every finished job.
  big.db.exec(`INSERT INTO lifecycle_events(request_id,type,at,actor,source) WITH RECURSIVE k(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM k WHERE i<11) SELECT a.request_id,CASE k.i WHEN 0 THEN 'queued' WHEN 1 THEN 'claimed' WHEN 2 THEN 'work_started' WHEN 3 THEN 'completed' WHEN 4 THEN 'delivery_sent' WHEN 5 THEN 'reconciled' ELSE 'working' END,'${iso(now)}','system','live' FROM assignments a, k WHERE a.request_id LIKE 'req_big_%'`);
  big.db.exec(`INSERT INTO notifications(id,kind,request_id,body,created_at,state) SELECT 'e'||k.i||'_'||a.request_id,'event',a.request_id,'{}','${iso(now)}','delivered' FROM assignments a, (SELECT 1 i UNION SELECT 2) k WHERE a.request_id LIKE 'req_big_%'`);
  // Every fifth job is settled, in five ways (3,000 jobs): consumed and decided, decided and noticed, consumed only,
  // decided only, and the legacy rejected event. The other 12,000 are unread.
  const kind=`(${num}/5)%5`, fifth=`${num}%5=4`;
  big.db.exec(`INSERT INTO lifecycle_events(request_id,type,at,actor,source) SELECT request_id,'consumed','${iso(now)}','owner','live' FROM assignments WHERE request_id LIKE 'req_big_%' AND ${fifth} AND ${kind} IN (0,2)`);
  big.db.exec(`INSERT INTO decisions(request_id,decision,note,actor,via,at) SELECT request_id,'accepted','','owner','test','${iso(now)}' FROM assignments WHERE request_id LIKE 'req_big_%' AND ${fifth} AND ${kind} IN (0,1,3)`);
  big.db.exec(`INSERT INTO notifications(id,kind,request_id,body,created_at,state) SELECT 'n_'||request_id,'t3',request_id,'{}','${iso(now)}','delivered' FROM assignments WHERE request_id LIKE 'req_big_%' AND ${fifth} AND ${kind}=1`);
  big.db.exec(`INSERT INTO lifecycle_events(request_id,type,at,actor,source,reason) SELECT request_id,'consumed','${iso(now)}','owner','live','rejected: no' FROM assignments WHERE request_id LIKE 'req_big_%' AND ${fifth} AND ${kind}=4`);
  // A policy-queue order the owner never read, cancelled before the window: hidden_older counts it as buildInbox does.
  clock=cutoff-5*DAY; // a policy order only accepts a deadline in the future of the Store's clock
  const queued={...job('req_big_pull_old'),request_id:'req_big_pull_old'};
  big.pullQueue.submit(queued,queued,{delivery:{mode:'none'},environmentId:'',execution:'worker',review:false,priority:'normal',meta:null},{version:1,allowed_workers:['dot'],deadline_at:iso(cutoff-4*DAY)},{},OWNER);
  big.db.prepare("UPDATE policy_work_orders SET state='cancelled',cancelled_at=?,cancelled_reason='expired' WHERE request_id=?").run(iso(cutoff-3*DAY),'req_big_pull_old');
  clock=now-3*HOUR;
  const fresh={...job('req_big_pull_new'),request_id:'req_big_pull_new'};
  big.pullQueue.submit(fresh,fresh,{delivery:{mode:'none'},environmentId:'',execution:'worker',review:false,priority:'normal',meta:null},{version:1,allowed_workers:['dot'],deadline_at:iso(now-2*HOUR)},{},OWNER);
  big.db.prepare("UPDATE policy_work_orders SET state='cancelled',cancelled_at=?,cancelled_reason='expired' WHERE request_id=?").run(iso(now-HOUR),'req_big_pull_new');
  clock=null;
  return big;
}
const bigFile=path.join(tmp,'big.db');
const big=bigFixture(bigFile);
const bigStates=()=>[
  ...big.db.prepare('SELECT request_id,status FROM assignments').all().map(r=>({request_id:r.request_id,status:r.status,inbox:big.ownerInbox(r.request_id)})),
  ...big.db.prepare('SELECT request_id FROM policy_work_orders WHERE child_request_id IS NULL').all().map(r=>({request_id:r.request_id,status:big.pullQueue.project(big.pullQueue.row(r.request_id)).status,inbox:big.ownerInbox(r.request_id)})),
];
const median=values=>[...values].sort((a,b)=>a-b)[Math.floor(values.length/2)];
// The first page of a windowed read, which carries hidden_older: the call the CLI makes at the start of every session.
const firstPage=()=>big.ownerInboxCandidates({cutoff,after:'',limit:500});

test('hidden_older on 15,000 finished jobs takes under 50 ms warm and equals the count buildInbox makes',()=>{
  assert.equal(big.db.prepare("SELECT count(*) n FROM assignments WHERE status='finished'").get().n,15000);
  const first=firstPage(), times=[];
  for(let i=0;i<5;i++) { const t=performance.now(); firstPage(); times.push(performance.now()-t); }
  const ms=median(times);
  console.log(`hidden_older first page, 15,000 finished jobs: median ${ms.toFixed(1)} ms of 5 warm runs (${times.map(x=>x.toFixed(1)).join(', ')})`);
  const expected=buildInbox(bigStates(),'all',{cutoff}).hidden_older;
  assert.equal(first.hidden_older,expected,'same hidden_older as the receipt path');
  assert.ok(expected>10000,`the fixture hides ${expected}`);
  // 100 ms is the ceiling the design allows; 50 ms keeps the old per-job walk (about 90 ms here, 250 ms on a real 12k-unread home) failing.
  assert.ok(ms<50,`hidden_older took ${ms.toFixed(1)} ms warm; it must stay under 50 ms`);
});

test('a policy-queue order expired before the window counts in hidden_older, one inside the window does not',()=>{
  const states=bigStates();
  const pull=states.filter(s=>s.request_id.startsWith('req_big_pull_'));
  assert.deepEqual(pull.map(s=>s.status),['cancelled','cancelled']);
  const withPull=buildInbox(states,'all',{cutoff}), without=buildInbox(states.filter(s=>!s.request_id.startsWith('req_big_pull_')),'all',{cutoff});
  assert.equal(withPull.hidden_older-without.hidden_older,1,'buildInbox counts the old order');
  assert.ok(withPull.items.some(i=>i.request_id==='req_big_pull_new'));
  assert.equal(firstPage().hidden_older,withPull.hidden_older);
  // the same count without that order, proving the order is what the route adds
  big.db.prepare("UPDATE policy_work_orders SET owner_read_at=? WHERE request_id='req_big_pull_old'").run(iso(now));
  try { assert.equal(firstPage().hidden_older,withPull.hidden_older-1); } finally { big.db.prepare("UPDATE policy_work_orders SET owner_read_at=NULL WHERE request_id='req_big_pull_old'").run(); }
});

test('the real hidden_older and page queries search by index and never scan assignments',()=>{
  const seen=[], prepare=big.db.prepare.bind(big.db);
  big.db.prepare=sql=>{ seen.push(sql); return prepare(sql); };
  try { firstPage(); big.ownerInboxCandidates({cutoff:null,after:'req_big_00100',limit:500}); } finally { big.db.prepare=prepare; }
  assert.ok(seen.includes(OWNER_INBOX_FINISHED_OLDER_SQL)&&seen.includes(OWNER_INBOX_FINISHED_OLDER_SETTLED_SQL),'the exported statements are the ones the code runs');
  const checked=seen.filter(sql=>/FROM (assignments|reports|\()/.test(sql)&&/count\(\*\)|SELECT request_id FROM \(/.test(sql));
  assert.ok(checked.length>=4,`${checked.length} queries checked`);
  for(const sql of checked) {
    const plan=prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map(r=>r.detail).join('\n');
    assert.doesNotMatch(plan,/SCAN (a|assignments)\b(?! USING)/,`no bare scan of assignments in:\n${plan}`);
  }
  const plan=prepare(`EXPLAIN QUERY PLAN ${OWNER_INBOX_FINISHED_OLDER_SQL}`).all().map(r=>r.detail).join('\n');
  console.log('QUERY PLAN hidden_older (finished)\n'+plan+'\n'+prepare(`EXPLAIN QUERY PLAN ${OWNER_INBOX_FINISHED_OLDER_SETTLED_SQL}`).all().map(r=>r.detail).join('\n'));
});

test('--since all pages by request_id cursor: every page costs about its own size and nothing repeats',()=>{
  const time=after=>{ big.ownerInboxCandidates({cutoff:null,after,limit:500}); const t=performance.now(); const got=big.ownerInboxCandidates({cutoff:null,after,limit:500}); return {ms:performance.now()-t,got}; };
  const first=time(''), late=time('req_big_11000');
  console.log(`--since all page: first ${first.ms.toFixed(1)} ms, page after req_big_11000 ${late.ms.toFixed(1)} ms`);
  assert.equal(first.got.ids.length,500); assert.ok(late.got.ids.length>0);
  assert.ok(late.got.ids.every(id=>id>'req_big_11000'));
  // The old query rebuilt the whole candidate union for every page (about 90 ms the first time here, 40 ms later).
  assert.ok(Math.max(first.ms,late.ms)<25,`pages took ${first.ms.toFixed(1)} and ${late.ms.toFixed(1)} ms; each must cost about its own 500 rows`);
  const seen=[]; let after='';
  for(;;) { const got=big.ownerInboxCandidates({cutoff:null,after,limit:500}); seen.push(...got.ids); if(!got.next) break; after=got.next; }
  assert.equal(new Set(seen).size,seen.length);
  const have=new Set(seen), items=buildInbox(bigStates(),'all',{cutoff:null}).items.map(i=>i.request_id);
  assert.ok(items.length>12000);
  assert.deepEqual(items.filter(id=>!have.has(id)),[],'every inbox item is a candidate');
  assert.deepEqual(seen,[...seen].sort());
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
  // An older bridge answers 404 for /owner-unread. The real CLI must fall back to the receipt route (/owner-states) and list
  // normally; without the fallback the 404 reaches the owner as an error. The stub bridge sits on the admin socket of its own home.
  const old=path.join(tmp,'old-home');
  const asked=[];
  const stub=http.createServer((req,res)=>{
    let body=''; req.on('data',b=>{body+=b;}); req.on('end',()=>{
      asked.push(`${req.method} ${req.url.split('?')[0]}`);
      const send=(code,value)=>{ res.statusCode=code; res.setHeader('content-type','application/json'); res.end(JSON.stringify(value)); };
      if(req.url.startsWith('/owner-unread')) return send(404,{error:'not_found'});
      if(req.url==='/owner-states') return send(200,{states:[]});
      if(req.url.startsWith('/owner-inbox')) return send(200,{page:{events:[],gaps:[],held:[],hasMore:false}, states:[]});
      send(404,{error:'not_found'});
    });
  });
  const profile=process.env.DALAN_LEGACY_PROFILE; process.env.DALAN_LEGACY_PROFILE='1'; // the CLI below runs on the legacy profile
  const dataDir=defaultPath(old,'.local/share/dot-bridge'), keyFile=path.join(defaultPath(old,'.config/dot-bridge'),'operator.key');
  if(profile===undefined) delete process.env.DALAN_LEGACY_PROFILE; else process.env.DALAN_LEGACY_PROFILE=profile;
  fs.mkdirSync(dataDir,{recursive:true}); fs.mkdirSync(path.dirname(keyFile),{recursive:true}); fs.writeFileSync(keyFile,'old-bridge-key\n',{mode:0o600});
  const stubSocket=adminSocketPath(dataDir); ensureAdminSocketDir(stubSocket);
  await new Promise(r=>stub.listen(stubSocket,r));
  try {
    const result=await cli(['inbox','--all','--json'],{HOME:old});
    assert.equal(result.code,0,`exit ${result.code}: ${result.err}`);
    const box=JSON.parse(result.out);
    assert.equal(box.total,0); assert.equal(box.partial_read,undefined);
    assert.equal(asked[0],'GET /owner-unread','the new route is tried first');
    assert.ok(asked.includes('POST /owner-states'),`the receipt route answered after the 404 (asked: ${asked.join(', ')})`);
  } finally { await new Promise(r=>stub.close(r)); }
});
