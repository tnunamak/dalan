import fs from 'node:fs';
import path from 'node:path';
import { ownerReceiptFile } from './paths.mjs';
import { redactSinkText } from './redaction.mjs';
import { verificationOpen } from './w2-return-journal.mjs';

export const recentJobLimit = 50;
const receiptLimit = 80, lineProbe = 513, previewLimit = 160;
// Time and entry count bound the scan: a home with 69,000 receipts scans in about 1 s.
const receiptScanMs = 5_000, receiptScanEntries = 50_000;
export const recentJobsPartialWarning = 'recent jobs scan stopped at its budget; this list is partial (newest first among scanned receipts) and may miss jobs in this home. No match here does not prove an older job never existed.';
const requestId = /^[-\w]{8,128}$/;
const capability = /^[a-f0-9]{64}$/;
const receiptName = /^[a-f0-9]{64}\.json$/;

export function recentJobOptions(limit=15, filter='') {
  if(!Number.isInteger(limit)||limit<1||limit>recentJobLimit) throw new Error('recent jobs limit must be an integer from 1 to 50');
  if(typeof filter!=='string'||filter.length>80||/[\u0000-\u001f\u007f-\u009f]/u.test(filter)) throw new Error('recent jobs filter must be one line of at most 80 characters');
  return {limit,filter:filter.trim().toLowerCase()};
}

export function recentJobCliOptions(args) {
  let limit, filter;
  const seen=new Set();
  for(let i=0;i<args.length;i++) {
    const option=args[i];
    if(option==='--json') continue;
    if((option!=='--limit'&&option!=='--filter')||seen.has(option)) throw new Error('use recent-jobs [--limit N] [--filter TEXT] [--json]');
    seen.add(option);
    const value=args[++i];
    if(typeof value!=='string'||(option==='--limit'&&!value)||value.startsWith('--')) throw new Error('recent jobs option needs a value');
    if(option==='--limit') {
      if(!/^\d+$/.test(value)) throw new Error('recent jobs limit must be an integer from 1 to 50');
      limit=Number(value);
    } else filter=value;
  }
  return recentJobOptions(limit,filter);
}

const privateFile=(stat,uid)=>stat.isFile()&&stat.uid===uid&&(stat.mode&0o777)===0o600;
const readBytes=(fd,count)=>{
  const buffer=Buffer.alloc(count);
  let size=0;
  while(size<count) {
    const read=fs.readSync(fd,buffer,size,count-size,null);
    if(!read) return null;
    size+=read;
  }
  return buffer.toString('latin1');
};

// Both local receipt writers put these fields first. Stop at the token's
// closing quote: the rest of the file may contain the complete submission.
function readReceiptHeader(directory,file,uid) {
  let fd;
  try {
    fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
    if(!privateFile(fs.fstatSync(fd),uid)) return null;
    const header='{"request_id":"', separator=',"token":"';
    if(readBytes(fd,header.length)!==header) return null;
    let id='';
    for(let i=0;i<=128;i++) {
      const next=readBytes(fd,1);
      if(next==='"') break;
      if(!next||!/^[-\w]$/.test(next)||i===128) return null;
      id+=next;
    }
    if(!requestId.test(id)||ownerReceiptFile(directory,id)!==file||readBytes(fd,separator.length)!==separator) return null;
    const token=readBytes(fd,64);
    return capability.test(token??'')&&readBytes(fd,1)==='"'?{id,capability:token}:null;
  } catch(error) {
    if(['ENOENT','ELOOP','EACCES'].includes(error.code)) return null;
    throw error;
  } finally { if(fd!==undefined) fs.closeSync(fd); }
}

// Only the current private OS home. Keep the newest valid proofs, not the
// newest filenames. Never read the rest of a receipt. When the scan budget
// is exhausted, return the newest proofs scanned so far, marked partial,
// instead of failing outright in a large home.
export function recentReceiptProofs(directory,{scanMs=receiptScanMs,maxEntries=receiptScanEntries}={}) {
  const uid=process.getuid();
  let folder;
  try { folder=fs.lstatSync(directory); }
  catch(error) { if(error.code==='ENOENT') return {items:[],partial:false}; throw error; }
  if(!folder.isDirectory()||folder.uid!==uid||(folder.mode&0o077)!==0) throw new Error('recent jobs requires a private receipt directory owned by this user');
  const latest=[];
  const deadline=performance.now()+scanMs;
  let partial=false, scanned=0;
  const dir=fs.opendirSync(directory);
  try {
    for(let entry;(entry=dir.readSync());) {
      if(scanned++>=maxEntries||performance.now()>=deadline) { partial=true; break; }
      if(!receiptName.test(entry.name)) continue;
      const file=path.join(directory,entry.name);
      let stat;
      try { stat=fs.lstatSync(file); }
      catch(error) { if(error.code==='ENOENT') continue; throw error; }
      if(!privateFile(stat,uid)) continue;
      // Insert in descending order without re-sorting the bounded window.
      let lo=0,hi=latest.length;
      while(lo<hi) {
        const mid=(lo+hi)>>1, previous=latest[mid];
        if(stat.mtimeMs>previous.time||(stat.mtimeMs===previous.time&&file.localeCompare(previous.file)>0)) hi=mid;
        else lo=mid+1;
      }
      if(lo>=receiptLimit) continue;
      const proof=readReceiptHeader(directory,file,uid);
      if(!proof) continue;
      latest.splice(lo,0,{file,time:stat.mtimeMs,proof});
      if(latest.length>receiptLimit) latest.pop();
    }
  } finally { dir.closeSync(); }
  if(!partial&&performance.now()>=deadline) partial=true;
  return {items:latest.map(({proof})=>proof),partial,...(partial?{warning:recentJobsPartialWarning}:{})};
}

// No full brief ever crosses the database interface. A long first line is
// omitted rather than redacting a clipped secret fragment.
const oneLine = head => {
  if(typeof head!=='string'||head.length>512||/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(head)) return null;
  const safe=redactSinkText(head).replace(/[\r\n\u2028\u2029]/gu,' ').trim();
  let bytes=0, preview='';
  for(const char of safe) {
    bytes+=Buffer.byteLength(char);
    if(bytes>previewLimit) break;
    preview+=char;
  }
  return preview||null;
};

// The owner endpoint sees only the supplied proofs; it cannot attest that a client scanned the full home.
// Publish only the fixed scope, never receipt counts, proof values, rejected IDs or inferred history.
function recentResult(jobs) {
  return {jobs,search:{scope:'supplied_recent_owner_receipts',max_receipts:receiptLimit,exhaustive_history:false,
    ...(!jobs.length?{empty_result:'no_match_in_checked_receipts'}:{})}};
}

export function recentOwnedJobs(store,{items,limit,filter}={}) {
  const options=recentJobOptions(limit,filter);
  if(!Array.isArray(items)||items.length>receiptLimit||items.some(x=>!x||typeof x.id!=='string'||!requestId.test(x.id)||typeof x.capability!=='string'||!capability.test(x.capability))) {
    throw new Error('recent jobs requires up to 80 valid owner receipt proofs');
  }
  if(!items.length) return recentResult([]);
  const select=store.db.prepare(
    'SELECT a.request_id,a.status,COALESCE(c.worker,a.target_worker) AS worker,a.created_at FROM assignments a LEFT JOIN claims c USING(request_id) WHERE a.request_id=?'
  );
  const pending=store.db.prepare(
    "SELECT request_id,CASE WHEN state='queued' AND json_extract(routing,'$.deadline_at')<=? THEN 'cancelled' ELSE state END AS status,worker,created_at "+
    'FROM policy_work_orders WHERE request_id=? AND child_request_id IS NULL'
  );
  const summarySql=table=>store.db.prepare(
    "WITH first_chunk(head) AS (SELECT substr(CASE WHEN json_valid(payload) THEN COALESCE(CASE WHEN json_type(payload,'$.brief')='text' THEN NULLIF(json_extract(payload,'$.brief'),'') END,CASE WHEN json_type(payload,'$.objective')='text' THEN json_extract(payload,'$.objective') END) END,1,?) FROM "+table+" WHERE request_id=?) "+
    "SELECT substr(head,1,min(COALESCE(NULLIF(instr(head,char(13)),0),length(head)+1),COALESCE(NULLIF(instr(head,char(10)),0),length(head)+1),COALESCE(NULLIF(instr(head,char(8232)),0),length(head)+1),COALESCE(NULLIF(instr(head,char(8233)),0),length(head)+1))-1) AS first_line FROM first_chunk"
  );
  const summary=summarySql('assignments'), pendingSummary=summarySql('policy_work_orders');
  // The branch the requester selected for publication (M-509): frozen with an admitted job, or the pinned input's base_ref of an
  // order not yet admitted. null: the job named none.
  const frozenTarget=store.db.prepare("SELECT json_extract(fields,'$.base_ref') AS target FROM frozen_publication WHERE request_id=?");
  const orderTarget=store.db.prepare("SELECT CASE WHEN count(*)=1 THEN max(json_extract(value,'$.base_ref')) END AS target FROM policy_work_orders, "+
    "json_each(CASE WHEN json_valid(payload) THEN json_extract(payload,'$.inputs') END) WHERE request_id=? AND json_extract(value,'$.github_repo') IS NOT NULL");
  const targetOf=(row,statement)=>{
    const target=(statement===summary?frozenTarget:orderTarget).get(row.request_id)?.target;
    return typeof target==='string'?target:null;
  };
  const seen=new Set(), owned=[], now=new Date(store.nowMs()).toISOString();
  for(const item of items) {
    if(seen.has(item.id)) continue;
    try { store.owner(item.id,item.capability); }
    catch(error) { if(error?.owner_access_unavailable===true||error?.code==='TOMBSTONE') continue; throw error; }
    seen.add(item.id);
    const row=select.get(item.id);
    if(row) owned.push({row,statement:summary});
    else {
      const offer=pending.get(now,item.id);
      if(offer) owned.push({row:offer,statement:pendingSummary});
    }
  }
  owned.sort((a,b)=>b.row.created_at.localeCompare(a.row.created_at)||b.row.request_id.localeCompare(a.row.request_id));
  const jobs=[];
  for(const {row,statement} of owned) {
    const preview=oneLine(statement.get(lineProbe,row.request_id)?.first_line);
    const status=row.status==='finished'&&verificationOpen(store.db,row.request_id)?'checking':row.status;
    if(options.filter&&![row.request_id,status,row.worker,row.created_at,preview].some(part=>part?.toLowerCase().includes(options.filter))) continue;
    // A job whose worker waits for an answer is queued again: say so, or it reads as a job that nobody took.
    const waiting=statement===summary?store.waitingOnOwnerAnswer?.(row.request_id):null;
    jobs.push({...row,status,summary:preview,target_branch:targetOf(row,statement),...(waiting?{waiting_on_answer:waiting}:{})});
    if(jobs.length===options.limit) break;
  }
  return recentResult(jobs);
}

// Only an explicit null means the job has no target branch; a row without the field, or with an empty or whitespace-only one, is not known (R-201).
export const recentJobTargetText = job => job.target_branch === null ? 'none' : typeof job.target_branch === 'string' && job.target_branch.trim() ? job.target_branch : 'unknown';

// The steward reads every receipt header itself (it cannot rely on the newest-80 window above).
export { readReceiptHeader };
