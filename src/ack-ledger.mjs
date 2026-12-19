import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const digest=value=>createHash('sha256').update(value).digest('hex');

// An acknowledgment is identified by event and destination binding (v3 P6); the body hash is evidence only.
const TABLE='event_id TEXT NOT NULL,body_sha256 TEXT NOT NULL,binding_sha256 TEXT NOT NULL,acknowledged_at TEXT NOT NULL,PRIMARY KEY(event_id,binding_sha256)';

// Ledgers made before P6 keyed rows by body too, so a reworded resend could store a second row. Rebuild them
// once under the new key, keeping the earliest acknowledgment of each event on each binding.
function migrateIdentity(db) {
  const bodyInKey=()=>db.prepare('PRAGMA table_info(acknowledgments)').all().some(column=>column.name==='body_sha256'&&column.pk>0);
  if(!bodyInKey()) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    if(bodyInKey()) {
      db.exec(`CREATE TABLE acknowledgments_p6(${TABLE}) WITHOUT ROWID;`);
      db.exec(`INSERT INTO acknowledgments_p6(event_id,body_sha256,binding_sha256,acknowledged_at)
        SELECT event_id,body_sha256,binding_sha256,acknowledged_at FROM (
          SELECT *,ROW_NUMBER() OVER (PARTITION BY event_id,binding_sha256 ORDER BY acknowledged_at,body_sha256) AS rank FROM acknowledgments
        ) WHERE rank=1`);
      db.exec('DROP TABLE acknowledgments; ALTER TABLE acknowledgments_p6 RENAME TO acknowledgments;');
    }
    db.exec('COMMIT');
  } catch(error) { db.exec('ROLLBACK'); throw error; }
}

// This ledger is deliberately outside bridge.db so a main-database rollback
// cannot erase positive transport acknowledgments.
export class AckLedger {
  constructor(file) {
    fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});
    const existed=fs.existsSync(file);
    if(existed&&(fs.statSync(file).mode&0o777)!==0o600) throw new Error('acknowledgment ledger must be mode 0600');
    if(!existed) {
      let fd;
      try { fd=fs.openSync(file,'wx',0o600); }
      catch(error) { if(error?.code!=='EEXIST') throw error; }
      if(fd!==undefined) fs.closeSync(fd);
    }
    if((fs.statSync(file).mode&0o777)!==0o600) throw new Error('acknowledgment ledger must be mode 0600');
    this.db=new DatabaseSync(file);
    try {
      if((fs.statSync(file).mode&0o777)!==0o600) throw new Error('acknowledgment ledger must be mode 0600');
      this.db.exec(`PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS acknowledgments(${TABLE}) WITHOUT ROWID;`);
      migrateIdentity(this.db);
      this.db.exec('CREATE TABLE IF NOT EXISTS acceptance_effects(event_id TEXT NOT NULL,binding_sha256 TEXT NOT NULL,effect_key TEXT NOT NULL,PRIMARY KEY(event_id,binding_sha256)) WITHOUT ROWID');
      if(this.db.prepare('PRAGMA integrity_check').get().integrity_check!=='ok') throw new Error('acknowledgment ledger integrity check failed');
    } catch(error) { this.db.close(); throw new Error(`acknowledgment ledger unavailable: ${error.message}`,{cause:error}); }
  }
  key(eventId,body,binding) {
    return {eventId,bodySha256:digest(body),bindingSha256:digest(binding)};
  }
  // An event is acknowledged once per destination binding (v3 P6). The body is kept as evidence of what was sent, but it is not
  // part of the identity: a resend of the same event with reworded text is the same event and must not be delivered again.
  has(key) {
    return !!this.db.prepare('SELECT 1 FROM acknowledgments WHERE event_id=? AND binding_sha256=?').get(key.eventId,key.bindingSha256);
  }
  // Evidence for the bytes actually acknowledged, stricter than delivery
  // deduplication (which intentionally keys on event and binding alone).
  acknowledgedAt(key) {
    return this.db.prepare(`SELECT acknowledged_at FROM acknowledgments
      WHERE event_id=? AND binding_sha256=? AND body_sha256=?`)
      .get(key.eventId,key.bindingSha256,key.bodySha256)?.acknowledged_at??null;
  }
  exactEffect(key) {
    return this.db.prepare(`SELECT e.effect_key FROM acceptance_effects e JOIN acknowledgments a USING(event_id,binding_sha256)
      WHERE a.event_id=? AND a.binding_sha256=? AND a.body_sha256=?`)
      .get(key.eventId,key.bindingSha256,key.bodySha256)?.effect_key??null;
  }
  hasExactLegacyAck(key) {
    return !!this.db.prepare(`SELECT 1 FROM acknowledgments a LEFT JOIN acceptance_effects e USING(event_id,binding_sha256)
      WHERE a.event_id=? AND a.binding_sha256=? AND a.body_sha256=? AND e.effect_key IS NULL`)
      .get(key.eventId,key.bindingSha256,key.bodySha256);
  }
  record(key,at=new Date().toISOString(),effectKey=null) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const added=this.db.prepare('INSERT INTO acknowledgments(event_id,body_sha256,binding_sha256,acknowledged_at) VALUES(?,?,?,?) ON CONFLICT DO NOTHING')
        .run(key.eventId,key.bodySha256,key.bindingSha256,at).changes===1;
      if(added&&effectKey) this.db.prepare('INSERT INTO acceptance_effects VALUES(?,?,?)').run(key.eventId,key.bindingSha256,effectKey);
      this.db.exec('COMMIT');
    } catch(error) { this.db.exec('ROLLBACK'); throw new Error(`acknowledgment ledger write failed: ${error.message}`,{cause:error}); }
  }
  close() { this.db.close(); }
}

// Positive acceptance is final for the exact event and destination. An uncertain
// notice with no ACK stays held for reconciliation; it is never a new send.
export function observeDeliveryAcceptance(ledger,key,{reconciling=false}={}) {
  return ledger.has(key)?'accepted':reconciling?'hold':'send';
}
