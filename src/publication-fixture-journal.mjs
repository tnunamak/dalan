import { DatabaseSync } from 'node:sqlite';
import { advanceFixturePublication, createFixturePublicationLedger } from './publication-ledger.mjs';

const rejected = disposition => Object.freeze({ disposition, revision: null, reservationWitness: null, effect: null });

// This journal is an executable reference for transaction cuts, not Dalan's real Store or dispatch transport.
// Reject file-backed or attached inputs before preparing any writable statement.
export function createFixturePublicationJournal(db) {
  if (!(db instanceof DatabaseSync)) throw new TypeError('fixture SQLite connection required');
  const schemas = db.prepare('PRAGMA database_list').all();
  if (schemas.length !== 1 || schemas[0].name !== 'main' || schemas[0].file !== ''
      || db.prepare('PRAGMA journal_mode').get().journal_mode !== 'memory') {
    throw new TypeError('private in-memory fixture database required');
  }
  db.exec(`CREATE TABLE IF NOT EXISTS offline_publication_journal (
    id TEXT PRIMARY KEY NOT NULL, revision INTEGER NOT NULL, snapshot TEXT NOT NULL
  ) STRICT`);
  const insert = db.prepare('INSERT INTO offline_publication_journal VALUES (?, 0, ?) ON CONFLICT(id) DO NOTHING');
  const lookup = db.prepare('SELECT revision, snapshot FROM offline_publication_journal WHERE id = ?');
  const update = db.prepare('UPDATE offline_publication_journal SET revision = revision + 1, snapshot = ? WHERE id = ? AND revision = ?');
  // Positive reservation receipts are local, unforgeable fixture object identities.
  // A persisted reservation alone never supplies this evidence, including after a reconnect.
  const witnesses = new WeakMap();
  const view = (revision, ledger) => Object.freeze({
    revision, phase: ledger.phase, attempts: ledger.attempts,
    clock_high_ms: ledger.clock_high_ms, effect_id: ledger.effect?.id ?? null,
  });

  function create(intent, now) {
    const initial = createFixturePublicationLedger(intent, now);
    return insert.run(initial.intent.id, JSON.stringify(initial)).changes === 1 ? view(0, initial) : null;
  }

  function read(id) {
    const row = lookup.get(id);
    return row ? view(row.revision, JSON.parse(row.snapshot)) : null;
  }

  function advance(id, expectedRevision, event, fault = null) {
    if (![null, 'before_commit', 'after_commit_before_reply'].includes(fault)) {
      return rejected('unknown_fixture_cut');
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      const row = lookup.get(id);
      if (!row || row.revision !== expectedRevision) {
        db.exec('ROLLBACK');
        return rejected('revision_stale');
      }
      const prior = JSON.parse(row.snapshot);
      if (event?.type === 'ack') {
        const observed = witnesses.get(event.witness);
        if (observed?.id !== id || observed.revision !== expectedRevision || observed.claim !== event.claim) {
          db.exec('ROLLBACK');
          return rejected('reservation_witness_unavailable');
        }
      }

      const advanceEvent = event?.type === 'ack' ? { ...event, positive: true } : event;
      const transition = advanceFixturePublication(prior, advanceEvent);
      const snapshot = JSON.stringify(transition.ledger);
      const changed = snapshot !== row.snapshot;
      if (changed && update.run(snapshot, id, expectedRevision).changes !== 1) {
        db.exec('ROLLBACK');
        return rejected('revision_stale');
      }
      if (fault === 'before_commit') {
        db.exec('ROLLBACK');
        return rejected('fixture_rolled_back');
      }

      db.exec('COMMIT');
      // A committed but unacknowledged order remains uncertain in the journal. The reader API
      // deliberately cannot obtain the effect descriptor again; it only exposes its identity.
      if (fault === 'after_commit_before_reply') return rejected('commit_acknowledgement_unknown');
      const revision = row.revision + Number(changed);
      let reservationWitness = null;
      if (transition.disposition === 'claim_reserved') {
        reservationWitness = Object.freeze({});
        witnesses.set(reservationWitness, { id, revision, claim: transition.ledger.claim });
      }
      if (transition.disposition === 'dispatch_acknowledged') witnesses.delete(event.witness);
      return Object.freeze({ disposition: transition.disposition, revision, reservationWitness, effect: transition.effect });
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  }

  return Object.freeze({ create, read, advance });
}
