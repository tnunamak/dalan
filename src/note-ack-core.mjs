// This module uses an existing Store transaction. It neither grants authority nor extends a lease.
export const NOTE_ACK_SCHEMA = `
CREATE TABLE IF NOT EXISTS note_ack_carriers (
  note_id TEXT NOT NULL, claim_id TEXT NOT NULL, epoch INTEGER NOT NULL,
  PRIMARY KEY (note_id,claim_id,epoch)
);
CREATE TABLE IF NOT EXISTS note_acks (
  note_id TEXT PRIMARY KEY, request_id TEXT NOT NULL, revision_seq INTEGER NOT NULL,
  disposition TEXT NOT NULL CHECK(disposition IN ('seen','applied','not_applied')),
  reason_code TEXT, epoch INTEGER NOT NULL, claim_id TEXT NOT NULL, acked_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS note_correction_kind (
  note_id TEXT PRIMARY KEY, revises_request_id TEXT NOT NULL, corrected_by TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS note_finish_ack_results (
  receipt_id TEXT PRIMARY KEY, ack_results TEXT NOT NULL
);`;

const outcomes = new Set(['seen','applied','not_applied']);
const reasons = new Set(['superseded_by_newer_note','conflicts_with_brief','already_past_that_step','cannot_comply','other']);

export function rememberNoteCarrier(db, noteId, claimId, epoch) {
  db.prepare('INSERT OR IGNORE INTO note_ack_carriers(note_id,claim_id,epoch) VALUES(?,?,?)').run(noteId,claimId,epoch);
}

export function noteAcksInTransaction(db, { requestId, claimId, epoch, status, live, at }, items) {
  const result = items.map(item => {
    const id = typeof item?.note_id === 'string' && item.note_id.length <= 128 ? item.note_id : '';
    const reject = reason_code => ({ note_id:id, outcome:'rejected', reason_code });
    if (status === 'finished' || status === 'cancelled') return reject('note_ack_job_ended');
    if (!live) return reject('note_ack_stale_claim');
    const note = db.prepare('SELECT sequence FROM owner_notes WHERE id=? AND request_id=?').get(id,requestId);
    if (!note) return reject('note_ack_unknown_note');
    if (note.sequence !== item.revision_seq) return reject('note_ack_revision_mismatch');
    const carried = db.prepare('SELECT 1 FROM note_ack_carriers WHERE note_id=? AND claim_id=? AND epoch=?').get(id,claimId,epoch);
    if (!carried) return reject('note_ack_not_delivered');
    const { disposition, reason_code:reason=null } = item;
    if (!outcomes.has(disposition) || (disposition === 'not_applied' ? !reasons.has(reason) : reason !== null))
      return reject('note_ack_reason_required');
    const prior = db.prepare('SELECT disposition,reason_code FROM note_acks WHERE note_id=?').get(id);
    if (prior?.disposition === disposition && prior.reason_code === reason) return { note_id:id, outcome:'duplicate' };
    if (prior && prior.disposition !== 'seen') return reject('note_ack_already_terminal');
    db.prepare(`INSERT INTO note_acks(note_id,request_id,revision_seq,disposition,reason_code,epoch,claim_id,acked_at)
      VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(note_id) DO UPDATE SET disposition=excluded.disposition,
      reason_code=excluded.reason_code,epoch=excluded.epoch,claim_id=excluded.claim_id,acked_at=excluded.acked_at
      WHERE note_acks.disposition='seen'`).run(id,requestId,item.revision_seq,disposition,reason,epoch,claimId,at);
    return { note_id:id, outcome:'recorded' };
  });
  return result;
}

export function validateNoteAckBatch(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 16) throw new Error('note_acks must be a list of at most 16 entries');
  return value;
}
