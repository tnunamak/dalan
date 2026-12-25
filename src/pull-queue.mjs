import {createHash, timingSafeEqual, randomBytes,createCipheriv,createDecipheriv} from 'node:crypto';
import {scanInProgressError,w1Live,w1ServiceOrder,w1IsLegacyRow,w1LegacyAdmissionClosed} from './w1-chooser.mjs';

const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const canonical=value=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])])):value;
export const PULL_PAGE_PREFIX='pullpage_';
const MAX_PAGE_ITEMS=50, MAX_PAGE_SCAN=200;
const ownerRouteCauses=['relationship_unavailable','worker_policy_unavailable','repository_unavailable',
  'destination_unavailable','repository_not_ready','unknown'];
const ownerRouteCauseSet=new Set(ownerRouteCauses);
// A W1 page cursor pins the sequences of the page-one heads (one per pull domain, one domain per execution kind), so
// every head must fit: the cap is a loud failure bound, not a truncation point (w1List throws past it rather than
// listing a head on page one and again on a later page). W1_CURSOR_MAX_CHARS covers the worst case it admits:
// 3+64 safe integers (16 digits each) encode to at most 1140 JSON bytes, plus the 28-byte nonce and tag, which is
// at most 1560 base64url characters; 2048 bounds the cursor a reader will decrypt with margin to spare.
const W1_CURSOR_HEADS=64, W1_CURSOR_MAX_CHARS=2048;
const priorityRank="CASE priority WHEN 'normal' THEN 0 ELSE 1 END";
const absoluteTime=/^(\d{4}-\d\d-\d\d)T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
function parseDeadline(value) {
  const day=typeof value==='string'&&absoluteTime.exec(value)?.[1];
  if(!day) return NaN;
  const midnight=new Date(day+'T00:00:00Z');
  if(!Number.isFinite(midnight.getTime())||midnight.toISOString().slice(0,10)!==day) return NaN;
  return Date.parse(value);
}
export function routingPolicy(value,assignment) {
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(key=>!['version','allowed_workers','fan_out','deadline_at'].includes(key))) throw new Error('invalid routing policy: supported fields are version, allowed_workers, fan_out, deadline_at');
  if(value.version!==1||value.fan_out!==undefined&&value.fan_out!==1) throw new Error('routing v1 supports version=1 and fan_out=1 only');
  const names=value.allowed_workers;
  if(!Array.isArray(names)||!names.length||names.length>100||names.some(name=>typeof name!=='string'||!(/^[a-z][a-z0-9_-]{0,31}$/).test(name))||new Set(names).size!==names.length) throw new Error('routing requires 1-100 distinct explicit allowed_workers');
  if(assignment.execution_scope!=='read-only'||Object.hasOwn(assignment,'protocol')) throw new Error('routing v1 supports read-only assignments without protocol only');
  const deadline=parseDeadline(value.deadline_at??assignment.valid_until);
  if(!Number.isFinite(deadline)) throw new Error('routing requires an explicit RFC3339 deadline_at or assignment.valid_until');
  const assignmentDeadline=assignment.valid_until===undefined?null:parseDeadline(assignment.valid_until);
  if(assignmentDeadline!==null&&!Number.isFinite(assignmentDeadline))throw new Error('invalid assignment valid_until');
  return {version:1,allowed_workers:[...names].sort(),fan_out:1,deadline_at:new Date(Math.min(deadline,assignmentDeadline??Infinity)).toISOString()};
}
export function migratePullQueue(db) {
  db.exec(`CREATE TABLE policy_work_orders (
    work_order_id TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE, intent_digest TEXT NOT NULL,
    owner_hash TEXT NOT NULL, payload TEXT NOT NULL, options TEXT NOT NULL, routing TEXT NOT NULL,
    approvals TEXT NOT NULL, created_at TEXT NOT NULL, priority TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'queued', owner_read_at TEXT, cancelled_at TEXT, cancelled_reason TEXT,
    child_request_id TEXT UNIQUE REFERENCES assignments(request_id),
    receipt TEXT, worker TEXT, subject TEXT, connection_id TEXT, acquisition_id TEXT
  ); CREATE INDEX policy_work_backlog ON policy_work_orders(state,priority,created_at);
  CREATE TRIGGER policy_work_intent_immutable BEFORE UPDATE OF work_order_id,request_id,intent_digest,owner_hash,payload,options,routing,approvals,created_at,priority ON policy_work_orders BEGIN SELECT RAISE(ABORT,'policy work intent is immutable'); END;`);
}

// W1 ruling (2b), v3 W1.1 line 191: "For a first grant this sequence is the original enqueue sequence." A routed order
// is admitted long before any worker acquires it, so it reserves its service sequence at admission, from the same counter
// as queued assignments (w1_service_counter, src/w1-chooser.mjs). Its one execution child takes that sequence at
// acquisition. A database trigger reserves it, so every writer's admission gets one. Additive and idempotent, like
// migrateW1Chooser, which must run first (it creates the counter). Queued orders admitted before this keep their rowid order.
export function migrateW1PullOrders(db) {
  if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='policy_work_orders'").get())return;
  if(!db.prepare("SELECT 1 FROM pragma_table_info('policy_work_orders') WHERE name='service_sequence'").get())
    db.exec('ALTER TABLE policy_work_orders ADD COLUMN service_sequence INTEGER');
  const bump=db.prepare('UPDATE w1_service_counter SET last=last+1 WHERE singleton=1 RETURNING last');
  const set=db.prepare('UPDATE policy_work_orders SET service_sequence=? WHERE rowid=?');
  for(const {rowid} of db.prepare("SELECT rowid FROM policy_work_orders WHERE state='queued' AND service_sequence IS NULL ORDER BY rowid").all())set.run(bump.get().last,rowid);
  db.exec(`CREATE TRIGGER IF NOT EXISTS w1_service_sequence_order_admit AFTER INSERT ON policy_work_orders BEGIN
      UPDATE w1_service_counter SET last=last+1 WHERE singleton=1;
      UPDATE policy_work_orders SET service_sequence=(SELECT last FROM w1_service_counter WHERE singleton=1) WHERE rowid=new.rowid; END;
    CREATE INDEX IF NOT EXISTS policy_work_w1_service ON policy_work_orders(state,service_sequence);`);
}

// W1 ruling (2b): an order's turn may be refused in favour of an older order. Unlike an ordinary job, the head is named:
// it is a work order this same worker may list and take (v3:191 "without disclosing another request unless separately
// authorized"), and naming it is what keeps "claim the first listed" from refusing again.
export const orderTurnError=(id,head)=>Object.assign(new Error(JSON.stringify({error:'allocation_order',request_id:id,head_request_id:head,
  message:`Work order ${id} is waiting for its turn: work order ${head}, which you may also take, is older in the same queue, so ${id} was not granted and nothing was charged. ${id} keeps its place. Claim ${head} first; list_pending shows the orders you may take in the order they are served.`})),{code:'allocation_order'});

// A work order reserves the submitted request ID. Its one execution child takes
// that ID at acquisition, so the owner's durable capability and wait path survive.
export class PullQueue {
  constructor(store) {
    this.store=store;this.db=store.db;
    // The secondary index orders a single rank by rowid, so paging need not sort all queued rows.
    this.db.exec(`CREATE INDEX IF NOT EXISTS policy_work_scan ON policy_work_orders(state,(${priorityRank}));
      CREATE INDEX IF NOT EXISTS policy_work_stranded_legacy ON policy_work_orders(state,created_at,request_id) WHERE child_request_id IS NULL;`);
    this.db.prepare("INSERT OR IGNORE INTO bridge_state(key,value) VALUES('pull_cursor_key',?)").run(randomBytes(32).toString('hex'));
    this.cursorKey=Buffer.from(this.db.prepare("SELECT value FROM bridge_state WHERE key='pull_cursor_key'").get().value,'hex');
  }
  cursor(worker,value) {
    const nonce=randomBytes(12),cipher=createCipheriv('aes-256-gcm',this.cursorKey,nonce);cipher.setAAD(Buffer.from(worker));
    const encrypted=Buffer.concat([cipher.update(JSON.stringify(value)),cipher.final()]);
    return PULL_PAGE_PREFIX+Buffer.concat([nonce,cipher.getAuthTag(),encrypted]).toString('base64url');
  }
  readCursor(worker,cursor) {
    try {
      // The nonce, tag and three safe integers encode to 47–87 base64url characters; a W1 page cursor also carries the page-one
      // heads' sequences (at most W1_CURSOR_HEADS), which is what the longer bound allows.
      if(typeof cursor!=='string'||!cursor.startsWith(PULL_PAGE_PREFIX)||cursor.length>PULL_PAGE_PREFIX.length+W1_CURSOR_MAX_CHARS) throw new Error();
      const encoded=cursor.slice(PULL_PAGE_PREFIX.length);
      if(!new RegExp(`^[A-Za-z0-9_-]{47,${W1_CURSOR_MAX_CHARS}}$`).test(encoded)) throw new Error();
      const bytes=Buffer.from(encoded,'base64url');
      if(bytes.toString('base64url')!==encoded) throw new Error();
      const decipher=createDecipheriv('aes-256-gcm',this.cursorKey,bytes.subarray(0,12));
      decipher.setAAD(Buffer.from(worker));decipher.setAuthTag(bytes.subarray(12,28));
      const value=JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)),decipher.final()]).toString());
      if(!Array.isArray(value)||value.length<3||value.length>3+W1_CURSOR_HEADS||value.some(n=>!Number.isSafeInteger(n)||n<0)||value[1]>1||value[2]>value[0])throw new Error();
      return value;
    }catch{throw new Error('assignment not found');}
  }
  row(id) { return this.db.prepare('SELECT rowid AS sequence,* FROM policy_work_orders WHERE request_id=?').get(id); }
  ownerRow(id) { return this.db.prepare('SELECT owner_hash FROM policy_work_orders WHERE request_id=?').get(id); }
  inbox(id) {
    const row=this.row(id);if(!row||row.child_request_id)return null;
    const projected=this.project(row);
    // A reason supplied by the owner can also say "expired". The deadline distinguishes an earlier cancellation.
    const expired=projected.cancelled_reason==='expired'&&(row.state==='queued'||row.cancelled_at>=projected.valid_until);
    const ownerCancelled=row.state==='cancelled'&&!expired;
    return {target_worker:null,work_order_id:row.work_order_id,brief:projected.assignment.brief,created_at:row.created_at,finished_at:null,outcome:null,consumed:false,decision:null,delivered_t3:false,
      cancelled_at:projected.cancelled_at,cancelled_reason:projected.cancelled_reason,cancelled_by_owner:ownerCancelled,read:row.owner_read_at!==null,failure_type:expired?'expired':ownerCancelled?'owner_cancelled':null,failure_type_source:expired||ownerCancelled?'bridge_observed_transition':null,unanswered_blocker:null};
  }
  consume(id) {
    const row=this.row(id);if(!row||row.child_request_id)return;
    if(this.project(row).status==='cancelled')this.db.prepare('UPDATE policy_work_orders SET owner_read_at=COALESCE(owner_read_at,?) WHERE request_id=?').run(this.store.stamp(),id);
  }
  assertOwner(row,token) {
    const got=createHash('sha256').update(token??'').digest();
    if(!row||!timingSafeEqual(got,Buffer.from(row.owner_hash,'hex'))) throw new Error('invalid owner capability');
  }
  project(row) {
    const assignment=JSON.parse(row.payload),routing=JSON.parse(row.routing),options=JSON.parse(row.options);
    const expired=row.state==='queued'&&Date.parse(routing.deadline_at)<=this.store.nowMs();
    return {request_id:row.request_id,work_order_id:row.work_order_id,child_request_id:row.child_request_id,
      status:expired?'cancelled':row.state,assignment,routing,created_at:row.created_at,
      target_worker:null,execution:options.execution,delivery_mode:options.delivery.mode==='t3'?`t3:${options.delivery.threadId}`:'none',
      thread_id:options.delivery.threadId??null,environment_id:options.environmentId??null,
      valid_until:routing.deadline_at,cancelled_at:row.cancelled_at,cancelled_reason:row.cancelled_reason??(expired?'expired':null),
      claim:null,report:null,progress:[],owner_notes:[],delivery:[],lifecycle_events:[],required_capabilities:[]};
  }
  submit(payload,identity,options,routing,approvals,ownerToken,{dryRun=false}={}) {
    const ownerHash=createHash('sha256').update(ownerToken).digest('hex');
    const intent=digest(canonical({identity,options,routing,approvals}));
    return this.store.inTransaction(()=>{
      const old=this.row(payload.request_id);
      if(old) {
        this.assertOwner(old,ownerToken);
        if(old.intent_digest!==intent) throw new Error('request_id conflict');
        const savedOptions=JSON.parse(old.options);
        // Pre-snapshot orders did not pass today's gate. Do not claim that
        // their unchanged submission is admissible if acquisition would refuse.
        if(!old.child_request_id&&!Object.hasOwn(savedOptions,'acceptedFrozenRequirements'))
          this.store.verificationRequirements(JSON.parse(old.payload),savedOptions.execution,{warn:false});
        return {request_id:old.request_id,work_order_id:old.work_order_id,status:old.child_request_id?this.store.get(old.child_request_id).status:this.project(old).status,duplicate:true,...(dryRun?{dry_run:true,stored:false,verdict:'admissible'}:{})};
      }
      if(this.store.hasAssignment(payload.request_id)) throw new Error('request_id conflict');
      if(Date.parse(routing.deadline_at)<=this.store.nowMs()) throw new Error('routing deadline expired');
      const workId='work_'+digest(payload.request_id).slice(0,32);
      // The gate is part of policy admission, not a worker's later claim.
      // The private snapshot is not part of the public offer or caller intent.
      const acceptedFrozenRequirements=this.store.verificationRequirements(payload,options.execution,{warn:!dryRun});
      if(!dryRun) this.db.prepare('INSERT INTO policy_work_orders(work_order_id,request_id,intent_digest,owner_hash,payload,options,routing,approvals,created_at,priority) VALUES(?,?,?,?,?,?,?,?,?,?)').run(workId,payload.request_id,intent,ownerHash,JSON.stringify(payload),JSON.stringify({...options,acceptedFrozenRequirements}),JSON.stringify(routing),JSON.stringify(approvals),this.store.stamp(),options.priority);
      return {request_id:payload.request_id,work_order_id:workId,status:'queued',duplicate:false,...(dryRun?{dry_run:true,stored:false,verdict:'admissible'}:{})};
    });
  }
  // This read-only explanation is not an offer or a promise to grant a slot.
  // A modern order records a relationship key only for workers admitted at
  // submission (a null value is admitted without a bound relationship).
  ownerQueueBlocker(id,token,admit) {
    try {
      if(typeof token!=='string'||!token)return null;
      const row=this.row(id);
      this.assertOwner(row,token);
      if(row.state!=='queued'||row.child_request_id)return null;
      const routing=JSON.parse(row.routing), options=JSON.parse(row.options);
      if(!Number.isFinite(Date.parse(routing.deadline_at))||Date.parse(routing.deadline_at)<=this.store.nowMs())return null;
      if(!Array.isArray(routing.allowed_workers)||!routing.allowed_workers.length||routing.allowed_workers.length>100||
          routing.allowed_workers.some(worker=>typeof worker!=='string'))return null;
      const hasSnapshot=Object.hasOwn(options,'relationships'), links=options.relationships;
      if(hasSnapshot&&(!links||typeof links!=='object'||Array.isArray(links)))return null;
      const candidates=routing.allowed_workers.filter(worker=>!hasSnapshot||Object.hasOwn(links,worker));
      if(!candidates.length)return null;
      const causes=new Set();
      for(const worker of candidates) {
        let cause='unknown';
        if(this.eligible(row,worker,admit,value=>{ if(ownerRouteCauseSet.has(value))cause=value; }))return null;
        causes.add(cause);
      }
      return {code:'policy_routes_blocked',
        message:'None of the routes originally approved for this work can currently accept it. The work is still queued.',
        causes:ownerRouteCauses.filter(cause=>causes.has(cause))};
    } catch { return null; } // inaccessible or malformed work has no owner projection
  }
  eligible(row,worker,admit,diagnose=null) {
    if(!row||!JSON.parse(row.routing).allowed_workers.includes(worker)) return false;
    try {
      const options=JSON.parse(row.options),bound=options.relationships?.[worker]??null;
      // A worker that was left out when the job was sent has no entry here, and is not offered the job.
      if(options.relationships&&!Object.hasOwn(options.relationships,worker)) return false;
      if(bound&&!this.db.prepare('SELECT 1 FROM relationships WHERE relationship_id=? AND counterpart_ref=? AND ended_at IS NULL').get(bound,worker)){
        diagnose?.('relationship_unavailable');
        return false;
      }
      const args=[worker,JSON.parse(row.payload),options.execution,JSON.parse(row.approvals)[worker]];
      if(diagnose)admit(...args,diagnose);else admit(...args);
      return true;
    } catch { return false; }
  }
  // W1 discovery (ruling 2b): the queued orders this worker may be offered in one pull domain (worker, execution), in service
  // order, between a cursor and a high-water. Rows carry the fields the chooser classifies and orders by; the routing and
  // admission checks stay in w1OrderSelectable, so the costly admission check runs only for rows discovery reaches.
  w1Orders(worker,execution,after,high,limit) {
    return this.db.prepare(`SELECT rowid AS sequence,* FROM policy_work_orders WHERE state='queued' AND service_sequence>? AND service_sequence<=?
      AND json_extract(options,'$.execution')=? AND EXISTS(SELECT 1 FROM json_each(routing,'$.allowed_workers') WHERE value=?)
      ORDER BY service_sequence,request_id LIMIT ?`).all(after,high,execution,worker,limit).map(row=>this.w1OrderRow(row,worker));
  }
  w1OrderHighWater(worker,execution) {
    return this.db.prepare(`SELECT max(service_sequence) n FROM policy_work_orders WHERE state='queued'
      AND json_extract(options,'$.execution')=? AND EXISTS(SELECT 1 FROM json_each(routing,'$.allowed_workers') WHERE value=?)`).get(execution,worker).n??0;
  }
  w1Order(id,worker) { const row=this.row(id); return row&&row.state==='queued'&&row.child_request_id===null?this.w1OrderRow(row,worker):null; }
  w1OrderRow(row,worker) {
    return {request_id:row.request_id,priority:row.priority,service_sequence:row.service_sequence,target_worker:worker,
      execution:JSON.parse(row.options).execution,required_capabilities:null,work_order:true,order:row};
  }
  // The same rules get() applies before it offers an order: queued, deadline not passed, routed to this worker, admitted. Plus the one
  // lasting refusal acquire() would meet: an order stored before the verification gate ran carries no accepted requirements, so the
  // child's insert checks them against today's owner plan. An order that plan refuses can never be granted, so it is not a head that
  // holds younger orders back. Likewise an order admitted with no consumer (unnamed-legacy) once the contract-v1 cutover has passed:
  // its child insert is refused consumer_required (R-13), so it is skipped exactly as Store.w1Selection skips a legacy ordinary row.
  w1OrderSelectable(candidate,worker,admit) {
    const row=candidate.order;
    return row.state==='queued'&&Date.parse(JSON.parse(row.routing).deadline_at)>this.store.nowMs()&&this.eligible(row,worker,admit)&&
      !(w1LegacyAdmissionClosed(this.store.w1Release)&&((JSON.parse(row.options).consumer??null)==null||w1IsLegacyRow({consumer:JSON.parse(row.options).consumer})))&&
      this.requirementsGrantable(row);
  }
  requirementsGrantable(row) {
    const options=JSON.parse(row.options);
    if(options.acceptedFrozenRequirements!==undefined) return true;
    try { this.store.verificationRequirements(JSON.parse(row.payload),options.execution,{warn:false}); return true; } catch { return false; }
  }
  get(id,worker,admit) {
    const row=this.row(id);
    if(!row||row.state!=='queued'||Date.parse(JSON.parse(row.routing).deadline_at)<=this.store.nowMs()||!this.eligible(row,worker,admit)) throw new Error('assignment not found');
    const offer=this.project(row);
    if(offer.status!=='queued') throw new Error('assignment not found');
    return {...offer,guidance:'Claim this request_id with a fresh acquisition_id. The receipt names the immutable execution child; use its request_id and claim_id for all later tools.'};
  }
  list(worker,admit,cursor=null) {
    if(w1Live())return this.w1List(worker,admit,cursor);
    let after=0,rank=0,snapshot;
    if(cursor!==null) [snapshot,rank,after]=this.readCursor(worker,cursor);
    else snapshot=this.db.prepare('SELECT COALESCE(max(rowid),0) n FROM policy_work_orders').get().n;
    const query=this.db.prepare(`SELECT rowid AS sequence,* FROM policy_work_orders
      WHERE state='queued' AND (${priorityRank})=? AND rowid>? AND rowid<=? ORDER BY rowid LIMIT ?`);
    const items=[];let scanned=0,last=null,next=null;
    pages: for(;rank<=1;rank++,after=0) {
      for(const row of query.iterate(rank,after,snapshot,MAX_PAGE_SCAN-scanned+1)) {
        if(scanned===MAX_PAGE_SCAN||items.length===MAX_PAGE_ITEMS) {
          next=this.cursor(worker,last);
          break pages;
        }
        scanned++;
        last=[snapshot,rank,row.sequence];
        const {deadline_at}=JSON.parse(row.routing);
        if(Date.parse(deadline_at)<=this.store.nowMs()||!this.eligible(row,worker,admit)) continue;
        items.push({request_id:row.request_id,work_order_id:row.work_order_id,title:JSON.parse(row.payload).brief.slice(0,160),created_at:row.created_at,priority:row.priority,deadline_at,remaining_result_slots:1});
      }
    }
    return {items,next_page_request_id:next,guidance:'Use get with next_page_request_id to read the next page. Use claim with an offered request_id and fresh acquisition_id to acquire its single result slot. Capacity limits claims, not this backlog.'};
  }
  // W1 ruling (2b): with W1 on, orders are listed in the order the chooser serves them: pages follow the reserved service
  // sequence (both priorities together), and within a page each pull domain's orders follow its H,H,H,L pointer, so the
  // first listed order of a domain is that domain's head. The cursor keeps its format: [high-water, 0, last sequence].
  // M-496 (v3 line 210, Amendment 6 item 2): a page lists only the orders acquire() grants when they are acquired in listing
  // order (w1OfferRefused). M-279: every page is judged from the queue as it is now, not after the earlier pages' grants, so a
  // later page leaves out the orders of a pull domain whose head is on an earlier page (they wait behind it). A page lists a
  // domain's orders only when none on an earlier page come before them, so the stored pointer is their true start. What is
  // left out is listed, in chooser order, once the orders before it are acquired. M-501: page one leads with each pull domain's
  // next grant even when it lies beyond the orders one page scans, so a worker that never pages still finds it.
  w1List(worker,admit,cursor=null) {
    let after=0,snapshot,pinned=[];
    if(cursor!==null) { const value=this.readCursor(worker,cursor); [snapshot,,after]=value; pinned=value.slice(3); }
    else snapshot=this.db.prepare("SELECT COALESCE(max(service_sequence),0) n FROM policy_work_orders WHERE state='queued'").get().n;
    const rows=this.db.prepare(`SELECT rowid AS sequence,* FROM policy_work_orders WHERE state='queued' AND service_sequence>? AND service_sequence<=?
      ORDER BY service_sequence,request_id LIMIT ?`).all(after,snapshot,MAX_PAGE_SCAN+1);
    const more=rows.length>MAX_PAGE_SCAN;
    // M-501: page one starts with each pull domain's next grant (Store.w1PullHeads), wherever it lies in the queue, so a worker
    // that reads only page one always finds it. A later page leaves it out: it is listed on page one.
    // R-120: the heads are read once, on page one, and their sequences ride in the cursor, so a later page skips exactly the orders
    // page one listed even when a head was claimed between the two reads (the order that became head then is listed on this page).
    const heads=cursor===null?this.store.w1PullHeads(worker,admit):[];
    if(cursor===null) {
      // Pin every distinct head: a head left out of the cursor is listed again when its row falls in a later page's
      // scan. Duplicates share one slot. Past the cursor's capacity, fail loudly instead of truncating silently.
      pinned=[...new Set(heads.map(c=>c.service_sequence).filter(n=>Number.isSafeInteger(n)&&n>=0))];
      if(pinned.length>W1_CURSOR_HEADS)throw new Error(`w1 pull heads exceed cursor capacity: ${pinned.length} distinct heads, cursor pins at most ${W1_CURSOR_HEADS}`);
    }
    const headSequences=new Set(pinned);
    const offered=[...heads];let last=null,next=null;
    for(const row of rows.slice(0,MAX_PAGE_SCAN)) {
      if(offered.length===MAX_PAGE_ITEMS){next=this.cursor(worker,[snapshot,0,last,...pinned]);break;}
      last=row.service_sequence;
      if(headSequences.has(row.service_sequence))continue;
      const candidate=this.w1OrderRow(row,worker);
      if(this.w1OrderSelectable(candidate,worker,admit))offered.push(candidate);
    }
    if(next===null&&more)next=this.cursor(worker,[snapshot,0,last,...pinned]);
    const domains=new Map();
    const slots=offered.map(candidate=>{
      const key=this.store.w1PullDomain(worker,candidate.execution);
      if(!domains.has(key))domains.set(key,[]);
      domains.get(key).push(candidate);
      return key;
    });
    const ordered=new Map([...domains].map(([key,list])=>[key,w1ServiceOrder(list,this.store.w1Pointer(key)).map(x=>x.row)]));
    const listing=slots.map(key=>ordered.get(key).shift()), refused=this.w1OfferRefused(listing,worker,admit);
    const items=listing.filter(candidate=>!refused.has(candidate.request_id)).map(({order:row})=>{
      const {deadline_at}=JSON.parse(row.routing);
      return {request_id:row.request_id,work_order_id:row.work_order_id,title:JSON.parse(row.payload).brief.slice(0,160),created_at:row.created_at,priority:row.priority,deadline_at,remaining_result_slots:1};
    });
    return {items,next_page_request_id:next,guidance:'Use get with next_page_request_id to read the next page. Use claim with an offered request_id and fresh acquisition_id to acquire its single result slot; within one kind of work, claim the first listed order first. A later page leaves out orders that wait behind an earlier page\'s orders; they are listed once those are claimed. Capacity limits claims, not this backlog.'};
  }
  // M-496: the request_ids of listed orders that acquire() would refuse with a W1 chooser refusal when acquired in listing order.
  // An order's acquisition decides in Store.w1GateInTransaction, which hands a work order to w1PullGateInTransaction with the
  // admission check in hand (w1WithOrderAdmit); each order is judged after the grants of the orders listed before it, and a grant
  // takes its order out of the queue, all rolled back (Store.w1SimulatedRefusals). acquire() hands the gate the child it has just
  // inserted at the order's reserved sequence; the gate reads only these fields of it. (A consumer-less order after the legacy
  // cutover never reaches here: w1OrderSelectable leaves it out.)
  w1OfferRefused(candidates,worker,admit) {
    const grant=this.db.prepare("UPDATE policy_work_orders SET state='acquired' WHERE request_id=?");
    return this.store.w1WithOrderAdmit(admit,()=>this.store.w1SimulatedRefusals(candidates,{
      domainOf:c=>this.store.w1PullDomain(worker,c.execution),
      gate:c=>this.store.w1GateInTransaction({request_id:c.request_id,status:'queued',priority:c.priority,service_sequence:c.service_sequence,
        execution:c.execution,consumer:JSON.parse(c.order.options).consumer??null},worker),
      grant:c=>grant.run(c.request_id)}));
  }
  contended(id,run) { return w1Live()?this.store.w1Contended(id,run):run(); }
  acquire(id,{worker,subject,connectionId,claimant,acquisitionId,leaseMs,capacity,preflight,admit}) {
    if(typeof acquisitionId!=='string'||!(/^[A-Za-z0-9_-]{1,128}$/).test(acquisitionId)) throw new Error('policy work requires a fresh acquisition_id');
    // W1-13: a lost write race is the typed allocation_contended (nothing charged, the order keeps its place), as on the claim route.
    const acquired=this.contended(id,()=>this.store.transaction(()=>{
      const row=this.row(id);
      if(!row||!JSON.parse(row.routing).allowed_workers.includes(worker)) throw new Error('assignment not found');
      if(row.child_request_id) {
        if(row.worker!==worker||row.subject!==subject||row.connection_id!==(connectionId??null)||row.acquisition_id!==acquisitionId) throw new Error('work order already acquired');
        const status=this.store.get(id).status;
        if(status==='queued')throw new Error('assignment hold ended; job is queued again. Check the current queue for an authorized offer.');
        if(status!=='claimed')throw new Error('assignment finished or cancelled');
        const receipt=JSON.parse(row.receipt),held=this.db.prepare('SELECT * FROM claims WHERE request_id=?').get(id);
        if(held?.claimant!==claimant||held?.lease_ms!==this.store.cappedClaimLeaseMs(leaseMs??this.store.limits.leaseMs,worker))throw new Error('acquisition_id conflict');
        this.store.assertClaim(id,receipt.claim_id,subject,worker);
        this.store.assertRetryConnection(id,held,worker,connectionId);
        return {...receipt,duplicate:true};
      }
      if(row.state!=='queued') throw new Error('assignment cancelled');
      const payload=JSON.parse(row.payload),options=JSON.parse(row.options),routing=JSON.parse(row.routing),approval=JSON.parse(row.approvals)[worker];
      if(Date.parse(routing.deadline_at)<=this.store.nowMs()) throw new Error('routing deadline expired');
      admit(worker,payload,options.execution,approval);
      // Both insert and ordinary claim join this transaction. A failed capacity,
      // destination or preflight check leaves no child and no consumed slot.
      this.db.exec('SAVEPOINT pull_child');
      let claimed;
      try {
        this.store.submitInTransaction({...payload,valid_until:routing.deadline_at},options.delivery,options.environmentId,'',options.review,preflight,options.priority,options.meta,payload,null,worker,options.execution,options.execution,null,null,null,null,approval??null,row.owner_hash,null,null,null,null,undefined,undefined,false,options.acceptedFrozenRequirements,null,options.consumer??null,options.action??null);
        // W1 ruling (2b): the child keeps the place its order reserved at admission, not the tail sequence its own insert just took.
        if(row.service_sequence!=null)this.db.prepare('UPDATE assignments SET service_sequence=? WHERE request_id=?').run(row.service_sequence,id);
        this.store.assertPoolCapacity(id,worker,subject,capacity);
        // The chooser's discovery reads the orders this worker may take with the same admission check as list and get.
        claimed=this.store.w1WithOrderAdmit(admit,()=>this.store.claimInTransaction(id,claimant,subject,capacity,preflight,worker,acquisitionId,leaseMs??this.store.limits.leaseMs,connectionId));
      } catch(error) { this.db.exec('ROLLBACK TO pull_child; RELEASE pull_child'); throw error; }
      if(claimed.w1_scan_in_progress) {
        // v3:191: a progressing discovery slice is durable, but the child it searched for is not created yet. Keep the
        // persisted scan rows, drop the child, and tell the caller to call again (scan_in_progress, nothing charged).
        const scans=this.db.prepare('SELECT * FROM w1_scan').all();
        this.db.exec('ROLLBACK TO pull_child; RELEASE pull_child');
        const keep=this.db.prepare(`INSERT INTO w1_scan(domain,high_water,cursor,best_h,best_l,slices,pass_started_at) VALUES(@domain,@high_water,@cursor,@best_h,@best_l,@slices,@pass_started_at)
          ON CONFLICT(domain) DO UPDATE SET high_water=excluded.high_water,cursor=excluded.cursor,best_h=excluded.best_h,best_l=excluded.best_l,slices=excluded.slices,pass_started_at=excluded.pass_started_at`);
        for(const scan of scans)keep.run(scan);
        return claimed;
      }
      this.db.exec('RELEASE pull_child');
      if(!claimed.claim_id) throw new Error('policy child admission refused');
      const held=this.db.prepare('SELECT * FROM claims WHERE request_id=?').get(id);
      const receipt={...claimed,lease_expires_at:this.store.leaseExpiresAt(held),work_order_id:row.work_order_id,child_request_id:id};
      this.db.prepare("UPDATE policy_work_orders SET state='acquired',child_request_id=?,receipt=?,worker=?,subject=?,connection_id=?,acquisition_id=? WHERE request_id=?").run(id,JSON.stringify(receipt),worker,subject,connectionId??null,acquisitionId,id);
      return receipt;
    }));
    if(acquired?.w1_scan_in_progress) throw scanInProgressError(id,acquired.w1_scan_in_progress);
    return acquired;
  }
  cancel(id,reason=null,at=this.store.stamp()) {
    return this.store.inTransaction(()=>{
      const row=this.row(id);if(!row||row.child_request_id) return null;
      const expired=row.state==='queued'&&JSON.parse(row.routing).deadline_at<=at;
      this.db.prepare("UPDATE policy_work_orders SET state='cancelled',cancelled_at=COALESCE(cancelled_at,?),cancelled_reason=COALESCE(cancelled_reason,?) WHERE request_id=?").run(at,expired?'expired':reason,id);
      return {request_id:id,status:'cancelled',cancellation_requested:true,authority_revoked:true,compute_stopped:false};
    });
  }
  sweepExpired(limit=100) {
    return this.store.inTransaction(()=>{
      const at=this.store.stamp();
      const rows=this.db.prepare("SELECT request_id FROM policy_work_orders WHERE state='queued' AND json_extract(routing,'$.deadline_at')<=? ORDER BY json_extract(routing,'$.deadline_at'),rowid LIMIT ?").all(at,limit);
      for(const row of rows)this.cancel(row.request_id,'expired',at);
      return rows.map(row=>row.request_id);
    });
  }
}
