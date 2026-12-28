#!/usr/bin/env node
// ACC-01: a session's start-of-session `dalan inbox --all --since 7d` on a host with thousands of old receipts.
// A fixture bridge on the admin socket answers; the test counts the owner-state reads it receives.
import assert from 'node:assert/strict';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {mkdtemp,mkdir,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {ownerReceiptFile} from '../src/paths.mjs';
import {INBOX_READ_HARD_CAP_MS,INBOX_NOTICE_READ_BUDGET_MS,INBOX_SLOW_EMPTY_NOTICE,inboxNoticeOutcome,noticeAfterRead} from '../src/inbox.mjs';

const repo=resolve(new URL('..',import.meta.url).pathname);
const OLD_RECEIPTS=5000, TIME_BUDGET_MS=5000, MAX_OWNER_STATE_READS=3;
// The silent-recent notice must land at the hard cap, not merely inside the hook's 10 s kill: cap plus slack
// for process start and printing. A regression to about 9 s fails this.
const SILENT_RECENT_BUDGET_MS=INBOX_READ_HARD_CAP_MS+1500;
const DAY=86400000, now=Date.now();
const session='595cb45e-a67f-4ec0-8c62-727ae9870028',consumer='session:claude:'+session;
const recentId='req_recent_unread_job', staleId='req_older_than_window_job', badPageId='req_recent_on_failing_page';
const jobs=new Map([[recentId,now-3600000],[staleId,now-8*DAY]]);
const parent=await mkdtemp(join(process.env.TMPDIR??tmpdir(),'wi-'));
const home=join(parent,'home'), dir=join(home,'.local/share/dot-bridge'), receipts=join(dir,'receipts');
await mkdir(receipts,{recursive:true,mode:0o700}); await mkdir(join(home,'.config/dot-bridge'),{recursive:true,mode:0o700});
await writeFile(join(home,'.config/dot-bridge/operator.key'),'fixture-operator-key\n',{mode:0o600});
const receipt=id=>writeFile(ownerReceiptFile(receipts,id),JSON.stringify({request_id:id,token:'cap-'+id,producer:'p'}),{mode:0o600});
for(let i=0;i<OLD_RECEIPTS;i++) await receipt('req_old_resolved_'+i);
for(const id of jobs.keys()) await receipt(id);
const state=(id,at)=>({request_id:id,status:'finished',inbox:{target_worker:'dot',brief:'fixture '+id,finished_at:new Date(at).toISOString(),delivered_t3:false,consumed:false,decision:null}});

let reads, recentCalls, ackCalls=0, recentStatus=200, failPagesWithout=null, hangPages=false, hangRecent=false, legacyPages=false, oldRecent=false;
const faux=http.createServer((req,res)=>{
  let data=''; req.on('data',c=>data+=c);
  req.on('end',()=>{
    const url=new URL(req.url,'http://x'), send=(code,body)=>{res.writeHead(code,{'content-type':'application/json'}).end(JSON.stringify(body));};
    if(url.pathname==='/owner-inbox/recent'&&req.method==='GET') {
      recentCalls++; if(hangRecent) return; if(recentStatus!==200) return send(recentStatus,{error:'fixture'});
      if(req.headers['x-operator-key']!=='fixture-operator-key') return send(401,{error:'operator key'});
      const since=Number(url.searchParams.get('since'));
      const scope=url.searchParams.get('consumer');
      if(scope!==null&&scope!==consumer) return send(200,{ids:[],more:false});
      return send(200,{...(scope?{consumer:scope}:{}),...(url.searchParams.get('unfinished')==='1'&&!oldRecent?{unfinished:true}:{}),ids:[...jobs].filter(([,at])=>at>=since).map(([id])=>id),more:false});
    }
    if(url.pathname==='/owner-states') {
      reads++;
      if(hangPages) return;
      if(legacyPages) return send(404,{error:'no such route'});
      const {items,notice_consumer}=JSON.parse(data);
      if(notice_consumer!==undefined&&notice_consumer!==consumer) return send(200,{states:[],refill:{}});
      if(failPagesWithout&&!items.some(i=>i.id===failPagesWithout)) return send(503,{error:'fixture page failed'});
      return send(200,{states:items.map(i=>jobs.has(i.id)?{...state(i.id,jobs.get(i.id)),...(notice_consumer===consumer?{notice_consumer}:{})}:{request_id:i.id,status:'finished',inbox:{target_worker:'dot',brief:'old',finished_at:new Date(now-90*DAY).toISOString(),consumed:true,decision:'accepted'}}),refill:{}});
    }
    if(url.pathname==='/owner-mark-read'||url.pathname==='/owner-inbox/ack') ackCalls++;
    send(404,{error:'not found'});
  });
});
await new Promise((ok,bad)=>{faux.once('error',bad);faux.listen(join(dir,'admin.sock'),ok);});
const env={...process.env,HOME:home,DALAN_HOME:home,NODE_ENV:'test'};
for(const k of ['CODEX_THREAD_ID','DALAN_CONSUMER']) delete env[k];
env.CLAUDE_CODE_SESSION_ID=session;
const cli=(...argv)=>new Promise(r=>{const t=performance.now(),c=spawn(process.execPath,['bin/dalan.mjs',...argv],{cwd:repo,env,stdio:['ignore','pipe','pipe']});const deadline=setTimeout(()=>c.kill(),10000);deadline.unref();let stdout='',stderr='';c.stdout.on('data',b=>stdout+=b);c.stderr.on('data',b=>stderr+=b);c.on('close',code=>{clearTimeout(deadline);r({code,stdout,stderr,ms:performance.now()-t});});});
const reset=()=>{reads=0;recentCalls=0;recentStatus=200;failPagesWithout=null;hangPages=false;hangRecent=false;legacyPages=false;oldRecent=false;};
// The notice deadline decisions, deterministically on an injected clock: a synchronous receipt walk that
// crosses the cap with nothing owned still prints the timeout notice, and a bare ETIMEDOUT before the cap
// (a connect timeout, not the wall timer) does not.
assert.equal(inboxNoticeOutcome({nowMs:INBOX_READ_HARD_CAP_MS,ownedSize:0}),'timeout');
// W2b-73: with no read origin (0) the read budget is the nearer limit, so "within budget" is just under it.
assert.equal(inboxNoticeOutcome({nowMs:INBOX_NOTICE_READ_BUDGET_MS-1,ownedSize:0}),'empty');
assert.equal(inboxNoticeOutcome({nowMs:INBOX_NOTICE_READ_BUDGET_MS,ownedSize:0}),'timeout');
assert.equal(inboxNoticeOutcome({nowMs:0,ownedSize:1,error:Object.assign(new Error('connect timed out'),{code:'ETIMEDOUT'})}),'error');
assert.equal(inboxNoticeOutcome({nowMs:0,ownedSize:1,error:Object.assign(new Error('wall timer'),{code:'ETIMEDOUT',[Symbol.for('dalan.admin_timed_out')]:true})}),'timeout');
assert.equal(inboxNoticeOutcome({nowMs:INBOX_READ_HARD_CAP_MS,ownedSize:1,error:new Error('late page error')}),'timeout');
// A legacy bridge (no error object) or a thrown local-read error after the cap is a timeout too; within
// budget the legacy outcome and the ordinary error are unchanged.
assert.equal(inboxNoticeOutcome({nowMs:INBOX_READ_HARD_CAP_MS,ownedSize:1,legacy:true}),'timeout');
assert.equal(inboxNoticeOutcome({nowMs:INBOX_NOTICE_READ_BUDGET_MS-1,ownedSize:1,legacy:true}),'legacy');
assert.equal(inboxNoticeOutcome({nowMs:INBOX_READ_HARD_CAP_MS,ownedSize:1,error:new Error('late local read failed')}),'timeout');
// A read that succeeds but ends past the cap with nothing new is not silent: the session is told the check was
// slow and found nothing new, in the timeout notice's voice. Within the cap an empty read stays quiet, and a slow
// read that did find a job still announces the job.
assert.match(INBOX_SLOW_EMPTY_NOTICE,/inbox check was slow and found nothing new.*dalan inbox/i);
assert.deepEqual(noticeAfterRead([],{nowMs:INBOX_READ_HARD_CAP_MS}),{notice:INBOX_SLOW_EMPTY_NOTICE,items:[]});
assert.deepEqual(noticeAfterRead([],{nowMs:INBOX_READ_HARD_CAP_MS+2500}),{notice:INBOX_SLOW_EMPTY_NOTICE,items:[]});
assert.deepEqual(noticeAfterRead([],{nowMs:INBOX_NOTICE_READ_BUDGET_MS-1}),{notice:null,items:[]});
const slowFound=noticeAfterRead([{request_id:'req_slow_but_found',status:'finished',title:'fixture slow',updated_at:'2026-01-01T00:00:00.000Z',group:'finished_unread'}],{nowMs:INBOX_READ_HARD_CAP_MS});
assert.match(slowFound.notice,/^Dalan: 1 finished job you have not read: req_slow_but_found/);
assert.deepEqual(slowFound.items,[{request_id:'req_slow_but_found',status:'finished',title:'fixture slow',updated_at:'2026-01-01T00:00:00.000Z'}]);
try {
  // 0. The session-start notice (`inbox --notice`) is bounded the same way and stays under the hook's 10 s kill.
  // It runs first: a listing by `inbox` marks a job announced, which the notice then skips.
  reset();
  let r=await cli('inbox','--notice','--json');
  assert.equal(r.code,0,r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).items.map(i=>i.request_id),[recentId]);
  assert.ok(recentCalls>=1,'the notice asks the bridge for the recent window');
  assert.ok(reads<=MAX_OWNER_STATE_READS,`notice owner-state reads ${reads} must not grow with ${OLD_RECEIPTS} receipts`);
  assert.ok(r.ms<TIME_BUDGET_MS,`notice took ${Math.round(r.ms)} ms`);
  // 1. The windowed inbox answers quickly and reads a bounded number of owner-state pages.
  reset();
  r=await cli('inbox','--all','--since','7d','--json');
  assert.equal(r.code,0,r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).items.map(i=>i.request_id),[recentId]);
  assert.ok(reads<=MAX_OWNER_STATE_READS,`owner-state reads ${reads} must not grow with ${OLD_RECEIPTS} receipts`);
  assert.ok(r.ms<TIME_BUDGET_MS,`inbox took ${Math.round(r.ms)} ms`);
  // 3. An eight-day-old receipt-only unread result (the fresh-session dalan_inbox default window) is not fetched,
  // so it must not vanish silently: the windowed inbox carries an unchecked, actionable continuation, and listing
  // it again still marks/acks nothing. It shows, still unread, under --since all, with no continuation there.
  assert.ok(!r.stdout.includes(staleId));
  const windowed=JSON.parse(r.stdout);
  assert.equal(windowed.hidden_older,0,'the older result was never fetched, so it cannot be counted as hidden');
  assert.equal(windowed.older_unread_continuation?.checked,false);
  assert.equal(windowed.older_unread_continuation?.next,'dalan inbox --all --since all');
  assert.match(windowed.older_unread_continuation?.note??'',/dalan_inbox with since all.*Nothing was marked read/);
  r=await cli('inbox','--all','--since','7d','--json');
  assert.equal(JSON.parse(r.stdout).older_unread_continuation?.next,'dalan inbox --all --since all','a fresh listing repeats the continuation');
  assert.equal(ackCalls,0,'listing the windowed inbox marks and acks nothing');
  reset();
  r=await cli('inbox','--all','--since','all','--json');
  const all=JSON.parse(r.stdout);
  assert.ok(all.items.some(i=>i.request_id===staleId&&i.result_consumed===false),'plain --all still lists the older result unread');
  assert.equal(all.older_unread_continuation,undefined,'an unbounded listing needs no continuation');
  assert.equal(ackCalls,0,'listing every unread result marks and acks nothing');
  // 2. A bridge without the recent route (older bridge) is walked in pages; a failing page does not fail the call.
  reset(); recentStatus=404; failPagesWithout=recentId;
  r=await cli('inbox','--all','--since','7d','--json');
  const got=JSON.parse(r.stdout);
  assert.deepEqual(got.items.map(i=>i.request_id),[recentId]);
  assert.ok(got.partial_read?.failed_pages.length>0,'the failed pages are named in a typed marker');
  assert.equal(r.code,1);
  // 5. A silent recent-ID read shares the deadline with the subsequent page reads.
  reset(); hangRecent=true;
  r=await cli('inbox','--notice','--json');
  assert.equal(r.code,0,r.stderr);
  assert.ok(r.ms<SILENT_RECENT_BUDGET_MS,`notice with a silent recent route took ${Math.round(r.ms)} ms`);
  assert.match(JSON.parse(r.stdout).notice,/inbox could not be read in time.*dalan inbox/i);
  assert.deepEqual(JSON.parse(r.stdout).items,[]);
  assert.equal(recentCalls,1);
  assert.equal(reads,0,'the slow recent route exhausted the shared budget');
  // The earlier notice already announced this job; a session that never saw it needs a fresh announcement ledger.
  await rm(join(dir,'inbox-noticed'),{recursive:true,force:true});
  // 4. Owner-state pages that never answer: the notice process still prints its JSON and exits inside the hook's 10 s kill.
  reset(); hangPages=true;
  r=await cli('inbox','--notice','--json');
  assert.ok(r.ms<10000,`notice with a silent bridge took ${Math.round(r.ms)} ms`);
  const silent=JSON.parse(r.stdout);
  assert.match(silent.notice,/inbox could not be read in time.*dalan inbox/i); assert.ok(silent.error,'the silent bridge is named, not shown as an empty inbox');
  assert.ok(reads>=1);
  // 7. A session's own inbox opens the receipts the bridge names, not every receipt on the host, and shows only its own.
  const sessionJob='req_recent_job_of_this_session', touched=join(parent,'touched');
  await writeFile(ownerReceiptFile(receipts,sessionJob),JSON.stringify({request_id:sessionJob,token:'cap-'+sessionJob,producer:session}),{mode:0o600});
  jobs.set(sessionJob,now-7200000);
  const spy=join(parent,'spy.mjs');
  await writeFile(spy,`import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';let n=0;
for(const name of ['readFileSync','lstatSync']) {const real=fs[name];fs[name]=(...a)=>{if(String(a[0]).includes('/receipts/')) n++;return real(...a);};}
syncBuiltinESMExports();process.on('exit',()=>fs.writeFileSync(${JSON.stringify(touched)},String(n)));`);
  env.NODE_OPTIONS=[process.env.NODE_OPTIONS,'--import='+spy].filter(Boolean).join(' ');
  reset();
  r=await cli('inbox','--json');
  assert.equal(r.code,0,r.stderr);
  assert.deepEqual(JSON.parse(r.stdout).items.map(i=>i.request_id),[sessionJob]);
  assert.equal(recentCalls,1); assert.equal(reads,1);
  assert.ok(Number(await readFile(touched,'utf8'))<=2*jobs.size,`${await readFile(touched,'utf8')} receipt files were looked at for ${jobs.size} recent jobs`);
  // A bridge that cannot name every unfinished job is not trusted for one session: the receipts are walked as before.
  reset(); oldRecent=true;
  r=await cli('inbox','--json');
  assert.deepEqual(JSON.parse(r.stdout).items.map(i=>i.request_id),[sessionJob]);
  assert.ok(Number(await readFile(touched,'utf8'))>OLD_RECEIPTS,'the older bridge costs the whole walk');
  if(process.env.NODE_OPTIONS===undefined) delete env.NODE_OPTIONS; else env.NODE_OPTIONS=process.env.NODE_OPTIONS;
  // 6. A legacy bridge within budget keeps its exact notice output: no notice, the predates error.
  reset(); legacyPages=true;
  r=await cli('inbox','--notice','--json');
  assert.equal(r.code,0,r.stderr);
  assert.deepEqual(JSON.parse(r.stdout),{notice:null,items:[],error:'bridge predates dalan inbox'});
  console.log('PASS inbox window: bounded reads, partial page failure, window honoured');
} finally { faux.closeAllConnections?.(); await new Promise(r=>faux.close(r)); await rm(parent,{recursive:true,force:true}); }
