import {createHash} from 'node:crypto';

const MAX_PAGE=64;
/** Most parked entries one page lists (v3:411 "bounded"; v3 sets no number). */
export const PARKED_LIST_LIMIT=MAX_PAGE;
const NAT=value=>Number.isSafeInteger(value)&&value>=0;
const pageLimit=value=>Number.isSafeInteger(value)&&value>=1&&value<=MAX_PAGE;
const pageWitness=value=>typeof value==='string'&&/^[0-9a-f]{64}$/u.test(value);

// The page witness still binds the freshly recomputed page. The stored acknowledgement
// commits the echoed tuple as well, so historical replay needs no read of potentially pruned rows.
const acknowledgementWitness=({position,through,limit,witness})=>
  'w2-ack-v1:'+createHash('sha256').update(JSON.stringify([position,through,limit,witness])).digest('hex');
const key=value=>typeof value==='string'&&/^[A-Za-z0-9_-]{1,128}$/.test(value);

/**
 * The disposition ledger vocabulary (v3 W2.3). `queued` is what a page read computes for a visible item; the
 * acknowledging transaction writes `accepted`. A disposition only moves forward along these edges.
 */
export const INBOX_DISPOSITIONS=Object.freeze(['queued','held','parked','suppressed','accepted']);
export const INBOX_DISPOSITION_TRANSITIONS=Object.freeze({
  held:['held','queued','accepted','parked','suppressed'],queued:['queued','accepted','suppressed'],
  parked:['parked'],suppressed:['suppressed'],accepted:['accepted']});
/** Smallest default mapping from a scanned event to its disposition (v3 is silent on the rest). */
export const INBOX_DISPOSITION_MAP=Object.freeze({visible:'queued',acknowledged:'accepted',held:'held',gap:'parked',audienceFiltered:'suppressed',kindFiltered:'suppressed'});

export function migrateW2InboxPositions(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS w2_inbox_positions(
    owner_ref TEXT NOT NULL, installation_ref TEXT NOT NULL, stream_ref TEXT NOT NULL, filter TEXT NOT NULL,
    after_seq INTEGER NOT NULL CHECK(after_seq>=0), last_witness TEXT,
    request_id TEXT REFERENCES w2_return_binding(request_id) ON DELETE CASCADE,
    PRIMARY KEY(owner_ref,installation_ref,stream_ref,filter));
    CREATE TABLE IF NOT EXISTS w2_inbox_dispositions(
      owner_ref TEXT NOT NULL, installation_ref TEXT NOT NULL, stream_ref TEXT NOT NULL, filter TEXT NOT NULL,
      scope_request TEXT NOT NULL DEFAULT '', event_id TEXT NOT NULL, seq INTEGER NOT NULL, request_id TEXT,
      disposition TEXT NOT NULL CHECK(disposition IN ('queued','held','parked','suppressed','accepted')),
      reason TEXT, first_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
      PRIMARY KEY(owner_ref,installation_ref,stream_ref,filter,scope_request,event_id));
    CREATE INDEX IF NOT EXISTS w2_inbox_dispositions_open ON w2_inbox_dispositions(owner_ref,installation_ref,stream_ref,filter,scope_request,disposition,seq);`);
  if(!db.prepare("SELECT 1 FROM pragma_table_info('w2_inbox_positions') WHERE name='held_after_seq'").get())
    db.exec('ALTER TABLE w2_inbox_positions ADD COLUMN held_after_seq INTEGER NOT NULL DEFAULT 0 CHECK(held_after_seq>=0)');
  // No detached position can acquire an assignment binding on upgrade.
  if(!db.prepare("SELECT 1 FROM pragma_table_info('w2_inbox_positions') WHERE name='request_id'").get())
    db.exec('ALTER TABLE w2_inbox_positions ADD COLUMN request_id TEXT REFERENCES w2_return_binding(request_id) ON DELETE CASCADE');
}

/**
 * Detached Store component. The caller must provide exact current authentication and authoritative owner-filtered
 * monotonic events. No transport, parked execution, authority release, or setup side effects are performed here.
 */
export function createW2InboxPositions({db,authorize,readRows,recheck=null,now=Date.now}) {
  // With `recheck` the stream keeps a disposition ledger: a held event no longer stops the page, and comes back at the
  // top of later pages until it settles. Without it, a held event still ends the page (nothing could bring it back).
  const ledger=typeof recheck==='function';
  const lookup=db.prepare('SELECT after_seq,last_witness,held_after_seq FROM w2_inbox_positions WHERE owner_ref=? AND installation_ref=? AND stream_ref=? AND filter=? AND request_id IS ?');
  function binding(scope) {
    const fields=[scope?.owner,scope?.installation,scope?.stream,scope?.filter??'*',scope?.requestId??null];
    if(!fields.slice(0,3).every(key)||!(fields[3]==='*'||key(fields[3]))||(fields[4]!==null&&typeof fields[4]!=='string')||authorize(scope)!==true)
      throw new Error('w2_inbox_not_authorized');
    return fields;
  }
  function validRow(item,seq) {
    if(!NAT(item?.sequence)||item.sequence<=seq||!key(item.kind)||!key(item.eventId)||
      (item.visible!==undefined&&typeof item.visible!=='boolean')||(item.gap!==undefined&&(!key(item.gap)||item.visible!==false))||
      (item.requestId!==undefined&&typeof item.requestId!=='string')||
      (item.held!==undefined&&(!key(item.held)||item.visible!==false||item.gap!==undefined)))
      throw new Error('w2_inbox_bad_source');
  }
  const ledgerKey=(fields)=>[fields[0],fields[1],fields[2],fields[3],fields[4]??''];
  const where='owner_ref=? AND installation_ref=? AND stream_ref=? AND filter=? AND scope_request=?';
  function dispositionOf(fields,r) {
    if(r.held)return [INBOX_DISPOSITION_MAP.held,r.held];
    if(r.gap)return [INBOX_DISPOSITION_MAP.gap,r.gap];
    if(r.visible===false)return [INBOX_DISPOSITION_MAP.audienceFiltered,'audience_filtered'];
    if(fields[3]!=='*'&&r.kind!==fields[3])return [INBOX_DISPOSITION_MAP.kindFiltered,'kind_filtered'];
    return [INBOX_DISPOSITION_MAP.acknowledged,null];
  }
  const project=({sequence,kind,eventId,requestId})=>({sequence,kind,eventId,...(requestId?{requestId}:{})});
  // Pure read: computes the page and the dispositions an acknowledgement of it would write. Advances nothing.
  function scan(scope,fields,row,limit) {
    if(!pageLimit(limit))throw new Error('w2_inbox_invalid_limit');
    const start=row?.after_seq??0;
    const all=readRows(scope,{after:start,limit:limit+1});
    if(!Array.isArray(all)||all.length>limit+1)throw new Error('w2_inbox_bad_source');
    let seq=start;
    for(const item of all) { validRow(item,seq); seq=item.sequence; }
    // Without a ledger a held event ends the page just before it. With one it passes, recorded as held.
    const heldAt=ledger?-1:all.slice(0,limit).findIndex(r=>r.held), held=heldAt<0?null:all[heldAt];
    const offered=all.slice(0,heldAt<0?limit:heldAt);
    // Held entries from earlier pages come back first, re-checked now; those that settled show once as normal items.
    const back=[], standing=[];
    let moreHeld=false, parkedCount=0, heldAfter=row?.held_after_seq??0;
    if(ledger) {
      const heldPage=(op,bound,n)=>db.prepare(`SELECT seq,event_id,request_id FROM w2_inbox_dispositions WHERE ${where}
        AND disposition='held' AND seq ${op} ? ORDER BY seq LIMIT ?`).all(...ledgerKey(fields),bound,n);
      // A permanently held head cannot monopolize a small read. Only ACK
      // advances this separate bounded inspection cursor; ordinary replay order
      // and the sender's action ledger are untouched.
      const kept=heldPage('>',heldAfter,limit+1);
      if(kept.length<=limit&&heldAfter>0) kept.push(...heldPage('<=',heldAfter,limit+1-kept.length));
      moreHeld=kept.length>limit;
      heldAfter=kept.slice(0,limit).at(-1)?.seq??0;
      for(const h of kept.slice(0,limit)) {
        const r=recheck(scope,{sequence:h.seq,eventId:h.event_id,requestId:h.request_id??undefined});
        if(!r||r.sequence!==h.seq||r.eventId!==h.event_id)throw new Error('w2_inbox_bad_source');
        validRow(r,h.seq-1);
        back.push(r);
      }
      // Read at most PARKED_LIST_LIMIT standing candidates. Below, standing and newly parked gaps share one
      // display limit; parked_total counts them all, including entries not shown. Parked events need not hold a job.
      const parkedTotal=db.prepare(`SELECT count(*) AS n FROM w2_inbox_dispositions WHERE ${where} AND disposition='parked'`)
        .get(...ledgerKey(fields)).n;
      const parked=db.prepare(`SELECT seq,event_id,request_id,reason FROM w2_inbox_dispositions WHERE ${where} AND disposition='parked' ORDER BY seq LIMIT ?`)
        .all(...ledgerKey(fields),PARKED_LIST_LIMIT);
      parkedCount=parkedTotal;
      for(const p of parked)
        standing.push({sequence:p.seq,eventId:p.event_id,reason:p.reason,...(p.request_id?{requestId:p.request_id}:{}),standing:true});
    }
    // Reserve space for settled carryovers before advancing over any new rows.
    const rows=offered.slice(0,limit-back.filter(r=>!r.held).length);
    const through=rows.at(-1)?.sequence??start;
    const all2=[...back,...rows];
    const mark=r=>[r.sequence,r.kind,r.eventId,r.visible!==false,...(r.gap?[r.gap]:[]),...(r.held?['held',r.held]:[])];
    const witness=createHash('sha256').update(JSON.stringify([fields,start,limit,rows.map(mark),
      ...(held?[['held',held.sequence,held.eventId,held.held]]:[]),
      ...(ledger?[back.map(mark),standing.map(p=>[p.sequence,p.eventId,p.reason]),parkedCount,heldAfter]:[])])).digest('hex');
    // An event the owner feed cannot project is passed over, never delivered; the page says why.
    // A typed gap is never skipped silently either: it is listed beside the events with its own reason.
    const newlyParked=all2.filter(r=>r.gap).map(({sequence,eventId,gap,requestId})=>({sequence,eventId,reason:gap,...(requestId?{requestId}:{})}));
    const parkedTotal=parkedCount+newlyParked.length;
    // Project only a bounded list, but keep all pending disposition writes
    // in the ACK, including every gap omitted from the visible page.
    const gaps=[...standing,...newlyParked].sort((a,b)=>a.sequence-b.sequence).slice(0,PARKED_LIST_LIMIT);
    // One line per job: a job can hold several events.
    const heldList=[...new Map(all2.filter(r=>r.held).map(r=>[r.requestId+'\0'+r.held,{request_id:r.requestId,reason:r.held}])).values()];
    const writes=ledger?all2.filter(r=>!(back.includes(r)&&r.held)).map(r=>({...project(r),disposition:dispositionOf(fields,r)})).map(w=>({sequence:w.sequence,eventId:w.eventId,requestId:w.requestId,disposition:w.disposition[0],reason:w.disposition[1]})):[];
    const shown=all2.filter(r=>r.visible!==false&&!r.held&&(fields[3]==='*'||r.kind===fields[3]));
    const page={position:start,through,limit,witness,hasMore:rows.length<offered.length||all.length>limit||held!==null||moreHeld,
      skipped:all2.filter(r=>r.visible===false&&!r.gap&&!r.held).map(({sequence})=>({sequence,reason:'w2_inbox_unprojectable_event'})),
      events:shown.map(project),
      ...(gaps.length?{gaps}:{}),
      ...(ledger?{parked_total:parkedTotal,...(parkedTotal>gaps.length?{parked_truncated:true}:{})}:{}),
      ...(held?{held:[{request_id:held.requestId,reason:held.held}]}:heldList.length?{held:heldList}:{})};
    return {page,writes,heldAfter};
  }
  const view=(scope,fields,row,limit)=>scan(scope,fields,row,limit).page;
  // Idempotent and forward-only: a repeated write is a no-op and a backwards edge is ignored.
  function record(fields,w) {
    const at=now(), k=ledgerKey(fields);
    const have=db.prepare(`SELECT disposition FROM w2_inbox_dispositions WHERE ${where} AND event_id=?`).get(...k,w.eventId);
    if(!have) {
      db.prepare('INSERT INTO w2_inbox_dispositions(owner_ref,installation_ref,stream_ref,filter,scope_request,event_id,seq,request_id,disposition,reason,first_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(...k,w.eventId,w.sequence,w.requestId??null,w.disposition,w.reason,at,at);
    } else if(have.disposition!==w.disposition&&INBOX_DISPOSITION_TRANSITIONS[have.disposition]?.includes(w.disposition)) {
      db.prepare(`UPDATE w2_inbox_dispositions SET disposition=?,reason=?,updated_at=? WHERE ${where} AND event_id=?`).run(w.disposition,w.reason,at,...k,w.eventId);
    }
  }
  return {
    read(scope,{limit=MAX_PAGE}={}) {
      const fields=binding(scope);
      return view(scope,fields,lookup.get(...fields),limit);
    },
    acknowledge(scope,receipt) {
      if(!db.isTransaction)throw new Error('w2_transaction_required');
      const fields=binding(scope), row=lookup.get(...fields);
      if(!receipt||!NAT(receipt.position)||!NAT(receipt.through)||receipt.through<receipt.position||
        !pageWitness(receipt.witness))throw new Error('w2_inbox_invalid_receipt');
      if(!pageLimit(receipt.limit))throw new Error('w2_inbox_invalid_limit');
      if(row?.after_seq===receipt.through) {
        if(row.last_witness===acknowledgementWitness(receipt))return {position:row.after_seq,replayed:true};
        // Never upgrade a bare predecessor witness by trusting the caller's echoed start or limit.
        // A fresh read starts at the preserved position and must earn its own acknowledgement.
        if(receipt.position<receipt.through&&row.last_witness===receipt.witness)
          throw new Error('w2_inbox_replay_requires_fresh_read');
      }
      if(receipt.position!==(row?.after_seq??0))throw new Error('w2_inbox_position_changed');
      const current=scan(scope,fields,row,receipt.limit);
      if(current.page.through!==receipt.through||current.page.witness!==receipt.witness)throw new Error('w2_inbox_snapshot_changed');
      // Dispositions commit with the position in the caller's one transaction: a failure below undoes both.
      for(const w of current.writes)record(fields,w);
      // Store an empty-page witness for an existing position. Do not create a
      // position on a first empty ack: the legacy key still aliases request scopes.
      if(row||current.page.through!==current.page.position) {
        const changed=db.prepare(`
        INSERT INTO w2_inbox_positions(owner_ref,installation_ref,stream_ref,filter,request_id,after_seq,last_witness,held_after_seq) VALUES(?,?,?,?,?,?,?,?)
        ON CONFLICT(owner_ref,installation_ref,stream_ref,filter) DO UPDATE
          SET after_seq=excluded.after_seq,last_witness=excluded.last_witness,held_after_seq=excluded.held_after_seq
        WHERE w2_inbox_positions.request_id IS excluded.request_id
        `).run(...fields,current.page.through,acknowledgementWitness(current.page),current.heldAfter);
        if(changed.changes!==1)throw new Error('w2_inbox_position_changed');
      }
      return {position:current.page.through,replayed:false};
    },
  };
}
