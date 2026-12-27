// Spaced owner digest of the 180 s / 360 s pickup notices: one page per (worker, stage) per spacing window naming every waiting job.
// Per-job notice rows (pickup_notice_episodes) are written by PickupEvidence and never change here; this module only decides when
// to page, what to print and which rows to mark alerted. A page is a durable attempt (AUTOINCREMENT id) whose key is never reused,
// so a lost acknowledgement can never send the same page twice. Rows are marked only for the ids a settled page printed.

export const DIGEST_SPACING_MS = 600_000;
export const DIGEST_CHUNK_IDS = 40;
export const DIGEST_CHUNK_BYTES = 3500;
const RETENTION_MS = 7*86_400_000, DAY_MS = 86_400_000;
const AUDIENCE='owner', FAMILY='pickup';

export function migratePickupDigest(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS pickup_digest (
      worker TEXT NOT NULL,
      stage TEXT NOT NULL,
      last_paged_at TEXT,
      PRIMARY KEY(worker,stage)
    );
    CREATE TABLE IF NOT EXISTS pickup_digest_attempts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      worker TEXT NOT NULL,
      stage TEXT NOT NULL,
      created_at TEXT NOT NULL,
      members TEXT NOT NULL,
      text TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('pending','sent','uncertain','abandoned')),
      disposition TEXT,
      settled_at TEXT
    );
    CREATE INDEX IF NOT EXISTS pickup_digest_attempts_pending ON pickup_digest_attempts(worker,stage) WHERE state='pending';
    CREATE INDEX IF NOT EXISTS pickup_notice_unsent ON pickup_notice_episodes(stage,pickup_id) WHERE alerted_at IS NULL AND closed_at IS NULL;`);
}

// What a settled owner-attention result means for one attempt key.
//   sent       the page was accepted (a replay of an accepted key included).
//   uncertain  the page may have been delivered: mark, never resend that key. A replayed `reserved` row (crash between
//              reserve and markSending) also lands here, so such a page's jobs are marked though it may never have been sent.
//   retry      definite non-send: the same key may be tried again.
//   abandon    this key can never send: drop it unmarked; a fresh attempt pages the still-open rows.
export function classifyDisposition({ok,disposition}) {
  if(ok) return 'sent';
  // Owner attention reports a ledger refusal as `${state}:${reason}`; a cap reason already starts with its state
  // ('suppressed:suppressed:attention_cap_owner'), so fold the repeated state once.
  const d=String(disposition??'').replace(/^([a-z_]+):\1:/,'$1:');
  if(['uncertain','sending','reserved','not_sending'].includes(d)||/^(uncertain|sending|reserved):/.test(d)) return 'uncertain';
  if(['no_channel','delivery_paused','rejected_before_accept','suppressed','unconfirmed','refused:retry_backoff'].includes(d)||
    d.startsWith('suppressed:attention_cap')||d.startsWith('inbox_only:')) return 'retry';
  return 'abandon';
}

// W1-38: an episode stays open on a row that closed as not_eligible until the job is woken again (PickupEvidence.resume
// moves it to the new row), so only rows still open are paged.
const OPEN_UNSENT=`FROM pickup_notice_episodes e JOIN pickup_deadlines p ON p.id=e.pickup_id AND p.closed_at IS NULL
  WHERE e.audience='${AUDIENCE}' AND e.family='${FAMILY}' AND e.closed_at IS NULL AND e.alerted_at IS NULL`;
const keyOf=m=>[m.pickup_id,m.audience,m.family,m.stage,m.episode];
const bytes=text=>Buffer.byteLength(text);

function scanCapped(db) {
  try { return JSON.parse(db.prepare("SELECT value FROM bridge_state WHERE key='pickup_scan'").get()?.value??'null')?.capped===true; }
  catch { return false; }
}

function pageText({worker,stage,total,capped,since,part,parts,created,ids}) {
  const count=`${capped?'at least ':''}${total} job${total===1?'':'s'}`;
  return `pickup_stall ${stage}: ${count} waiting on worker ${worker} for pickup (${since}${parts>1?`; page ${part} of ${parts}`:''}). Waiting at ${created}: ${ids.join(', ')}. Inspect with dalan status --json.`;
}

// Split the distinct request ids into pages of at most DIGEST_CHUNK_IDS ids and DIGEST_CHUNK_BYTES bytes.
function chunkIds(ids,fixed) {
  const room=DIGEST_CHUNK_BYTES-bytes(pageText({...fixed,part:99,parts:99,ids:[]}));
  const chunks=[];
  let current=[],used=0;
  for(const id of ids) {
    const cost=bytes(id)+2;
    if(current.length&&(current.length>=DIGEST_CHUNK_IDS||used+cost>room)) {chunks.push(current);current=[];used=0;}
    current.push(id);used+=cost;
  }
  if(current.length) chunks.push(current);
  return chunks;
}

class Digests {
  constructor(store,send,log) { this.store=store;this.db=store.db;this.send=send;this.log=log; }
  now() { return this.store.nowMs(); }
  isDue(worker,stage) {
    // A page the owner's policy will not deliver (held, suppressed, refused) still spaces the next try: without this a fresh
    // attempt, and a new action-ledger row, would be written every tick for as long as the hold lasts.
    const blocked=this.db.prepare(`SELECT settled_at FROM pickup_digest_attempts WHERE worker=? AND stage=? AND state='abandoned'
      AND disposition!='closed_before_send' ORDER BY id DESC LIMIT 1`).get(worker,stage);
    const tried=Date.parse(blocked?.settled_at??'');
    if(Number.isFinite(tried)&&this.now()>=tried&&this.now()<tried+DIGEST_SPACING_MS) return false;
    const row=this.db.prepare('SELECT last_paged_at FROM pickup_digest WHERE worker=? AND stage=?').get(worker,stage);
    if(!row) return true;
    const last=Date.parse(row.last_paged_at);
    if(!Number.isFinite(last)) return true;
    const now=this.now();
    if(now>=last+DIGEST_SPACING_MS||now<last) return true;
    // An earlier digest of this stall is still open only while some of its rows are: otherwise this is a fresh stall.
    return !this.db.prepare(`SELECT 1 FROM pickup_notice_episodes e JOIN pickup_deadlines p ON p.id=e.pickup_id
      WHERE p.worker=? AND e.stage=? AND e.audience=? AND e.family=? AND e.closed_at IS NULL AND e.alerted_at IS NOT NULL LIMIT 1`).get(worker,stage,AUDIENCE,FAMILY);
  }
  // One transaction: snapshot the open unsent rows of the group and write one pending attempt per page.
  createAttempts(worker,stage) {
    return this.store.inTransaction(()=>{
      const rows=this.db.prepare(`SELECT e.pickup_id,e.audience,e.family,e.stage,e.episode,e.request_id ${OPEN_UNSENT} AND p.worker=? AND e.stage=?
        ORDER BY e.opened_at,e.pickup_id,e.episode`).all(worker,stage);
      if(!rows.length) return [];
      const ids=[...new Set(rows.map(r=>r.request_id))];
      const last=this.db.prepare('SELECT last_paged_at FROM pickup_digest WHERE worker=? AND stage=?').get(worker,stage)?.last_paged_at;
      const created=this.store.stamp();
      const fixed={worker,stage,total:ids.length,capped:scanCapped(this.db),since:last?`since the page at ${last}`:'first page',created};
      const chunks=chunkIds(ids,fixed);
      const insert=this.db.prepare(`INSERT INTO pickup_digest_attempts(worker,stage,created_at,members,text,state) VALUES(?,?,?,?,?,'pending')`);
      return chunks.map((chunk,i)=>{
        const set=new Set(chunk);
        const members=rows.filter(r=>set.has(r.request_id)).map(keyOf);
        const text=pageText({...fixed,part:i+1,parts:chunks.length,ids:chunk});
        const id=Number(insert.run(worker,stage,created,JSON.stringify(members),text).lastInsertRowid);
        return {id,members,text};
      });
    });
  }
  liveMember(key) {
    return !!this.db.prepare(`SELECT 1 ${OPEN_UNSENT} AND e.pickup_id=? AND e.audience=? AND e.family=? AND e.stage=? AND e.episode=?`).get(...key);
  }
  // The owner's daily limit can hold a page back for a day. Pages that surely never went out are dropped together once one of the
  // jobs they name no longer waits: the next page then names the jobs that wait now. 'unconfirmed' proves nothing about a send.
  dropOutdated(pending) {
    const groups=new Map();
    for(const attempt of pending) {
      if(!attempt.disposition||attempt.disposition==='unconfirmed') continue;
      const key=JSON.stringify([attempt.worker,attempt.stage]);
      groups.set(key,[...(groups.get(key)??[]),attempt]);
    }
    const dropped=new Set();
    for(const pages of groups.values()) {
      if(pages.every(page=>JSON.parse(page.members).every(key=>this.liveMember(key)))) continue;
      // All pages or none: one page left alone would hold back the jobs of the others.
      this.store.inTransaction(()=>{for(const page of pages) this.settle(page,{ok:false,disposition:'closed_before_send'});});
      for(const page of pages) dropped.add(page.id);
    }
    return pending.filter(attempt=>!dropped.has(attempt.id));
  }
  settle(attempt,result) {
    const kind=classifyDisposition(result), disposition=String(result.disposition??'');
    this.store.inTransaction(()=>{
      if(this.db.prepare('SELECT state FROM pickup_digest_attempts WHERE id=?').get(attempt.id)?.state!=='pending') return;
      const at=this.store.stamp();
      if(kind==='retry') {
        this.db.prepare('UPDATE pickup_digest_attempts SET disposition=? WHERE id=?').run(disposition,attempt.id);
        return;
      }
      if(kind==='abandon') {
        this.db.prepare("UPDATE pickup_digest_attempts SET state='abandoned',disposition=?,settled_at=? WHERE id=?").run(disposition,at,attempt.id);
        return;
      }
      // Exactly the printed rows, even those that closed during the send: their ids were in the page.
      const mark=this.db.prepare(`UPDATE pickup_notice_episodes SET alerted_at=? WHERE pickup_id=? AND audience=? AND family=? AND stage=?
        AND episode=? AND alerted_at IS NULL`);
      for(const key of JSON.parse(attempt.members)) mark.run(at,...key);
      this.db.prepare('UPDATE pickup_digest_attempts SET state=?,disposition=?,settled_at=? WHERE id=?').run(kind==='sent'?'sent':'uncertain',disposition,at,attempt.id);
      this.db.prepare(`INSERT INTO pickup_digest(worker,stage,last_paged_at) VALUES(?,?,?)
        ON CONFLICT(worker,stage) DO UPDATE SET last_paged_at=excluded.last_paged_at`).run(attempt.worker,attempt.stage,at);
    });
    return kind;
  }
  // Send one pending attempt unless nothing it names is still waiting. Returns the settlement kind, or 'closed'.
  async deliver(attempt) {
    if(!JSON.parse(attempt.members).some(key=>this.liveMember(key))) {
      this.settle(attempt,{ok:false,disposition:'closed_before_send'});
      return 'closed';
    }
    // A valid past miss remains open; never send its page while that worker's places are all held.
    if(this.store.allDeadlineLanesStarted(attempt.worker)) return 'held';
    // What the last try found says nothing about this one: after a crash during the send the page may have arrived.
    if(attempt.disposition) this.db.prepare("UPDATE pickup_digest_attempts SET disposition=NULL WHERE id=? AND state='pending'").run(attempt.id);
    return this.settle(attempt,await this.send('Dalan attention',attempt.text,`alert:pickup-digest:${attempt.id}`,{routine:true}));
  }
  async run() {
    const now=this.now();
    this.db.prepare("DELETE FROM pickup_digest_attempts WHERE state!='pending' AND settled_at<?").run(new Date(now-RETENTION_MS).toISOString());
    // While the owner has paused handing out jobs nobody can take one: a notice opened before the pause waits for its end.
    if(this.store.paused()) return;
    for(const attempt of this.dropOutdated(this.db.prepare("SELECT * FROM pickup_digest_attempts WHERE state='pending' ORDER BY id").all())) {
      try { await this.deliver(attempt); }
      catch(error) { this.log({kind:'pickup_digest_error',attempt:attempt.id,reason:String(error?.message??error)}); }
    }
    const groups=this.db.prepare(`SELECT DISTINCT p.worker,e.stage ${OPEN_UNSENT} ORDER BY p.worker,e.stage`).all();
    for(const {worker,stage} of groups) {
      try {
        if(this.db.prepare("SELECT 1 FROM pickup_digest_attempts WHERE worker=? AND stage=? AND state='pending'").get(worker,stage)) continue;
        if(this.store.allDeadlineLanesStarted(worker)) continue;
        if(!this.isDue(worker,stage)) continue;
        for(const made of this.createAttempts(worker,stage)) {
          const attempt=this.db.prepare('SELECT * FROM pickup_digest_attempts WHERE id=?').get(made.id);
          if(await this.deliver(attempt)==='retry') break;
        }
      } catch(error) { this.log({kind:'pickup_digest_error',worker,stage,reason:String(error?.message??error)}); }
    }
  }
}

// `send(title,text,key)` resolves {ok,disposition} (owner attention's effect result).
export function runPickupDigests(store,send,log=()=>{}) { return new Digests(store,send,log).run(); }

// Owner-facing readback for one worker.
export function pickupDigestView(db,worker,nowMs) {
  const since=new Date(nowMs-DAY_MS).toISOString();
  const out={};
  const stages=new Set(db.prepare('SELECT stage FROM pickup_digest WHERE worker=?').all(worker).map(r=>r.stage));
  for(const {stage} of db.prepare('SELECT DISTINCT stage FROM pickup_digest_attempts WHERE worker=?').all(worker)) stages.add(stage);
  for(const {stage} of db.prepare(`SELECT DISTINCT e.stage ${OPEN_UNSENT} AND p.worker=?`).all(worker)) stages.add(stage);
  const capped=scanCapped(db), orphans=orphanUnsent(db);
  if(orphans&&!stages.size) for(const stage of ['180s','360s']) stages.add(stage);
  for(const stage of [...stages].sort()) {
    const pending=db.prepare("SELECT id,disposition FROM pickup_digest_attempts WHERE worker=? AND stage=? AND state='pending' ORDER BY id LIMIT 1").get(worker,stage);
    out[stage]={
      last_paged_at:db.prepare('SELECT last_paged_at FROM pickup_digest WHERE worker=? AND stage=?').get(worker,stage)?.last_paged_at??null,
      open_unsent:db.prepare(`SELECT count(DISTINCT e.request_id) n ${OPEN_UNSENT} AND p.worker=? AND e.stage=?`).get(worker,stage).n,
      pending_attempt:pending?{id:pending.id,disposition:pending.disposition}:null,
      uncertain_attempts_24h:db.prepare("SELECT count(*) n FROM pickup_digest_attempts WHERE worker=? AND stage=? AND state='uncertain' AND settled_at>=?").get(worker,stage,since).n,
      unpaged_closed_24h:db.prepare(`SELECT count(*) n FROM pickup_notice_episodes e JOIN pickup_deadlines p ON p.id=e.pickup_id
        WHERE p.worker=? AND e.stage=? AND e.audience=? AND e.family=? AND e.alerted_at IS NULL AND e.closed_at>=?`).get(worker,stage,AUDIENCE,FAMILY,since).n,
      scan_capped:capped,orphan_unsent:orphans};
  }
  return out;
}
// The notice episodes the next digest would page (open episodes of open pickup rows, not yet sent), oldest first.
export function openUnsentEpisodes(db) {
  return db.prepare(`SELECT e.* ${OPEN_UNSENT} ORDER BY e.opened_at,e.pickup_id,e.stage`).all();
}
// Notices whose pickup row is gone are never silently dropped from the readback.
export function orphanUnsent(db) {
  return db.prepare(`SELECT count(*) n FROM pickup_notice_episodes e WHERE e.audience=? AND e.family=? AND e.closed_at IS NULL AND e.alerted_at IS NULL
    AND NOT EXISTS(SELECT 1 FROM pickup_deadlines p WHERE p.id=e.pickup_id)`).get(AUDIENCE,FAMILY).n;
}
