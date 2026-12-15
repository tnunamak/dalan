// A real publication ledger for tests that publish but are not about the ledger itself. The ledger is mandatory (W3-31):
// materialize refuses ledger_missing without one. Each call returns a fresh in-memory ledger with the same schema and code
// as the bridge's Store, reached through a JSON round trip like the owner routes, so a test that publishes twice behaves as it
// did before the ledger became mandatory. Tests about the ledger build their own over a real Store (publication-operations-test).
import { DatabaseSync } from 'node:sqlite';
import { createPublicationOperations, migratePublicationBinding, migratePublicationOperations } from '../../src/publication-operations.mjs';

export function testLedger({ clock = () => Date.now() } = {}) {
  const db = new DatabaseSync(':memory:');
  migratePublicationOperations(db);
  migratePublicationBinding(db);
  const transaction = fn => {
    db.exec('BEGIN IMMEDIATE');
    try { const out = fn(); db.exec('COMMIT'); return out; } catch (error) { db.exec('ROLLBACK'); throw error; }
  };
  const ops = createPublicationOperations({ db, clock, transaction });
  const call = name => async payload => JSON.parse(JSON.stringify(ops[name](payload)));
  // Every method the bridge's owner routes expose, so a test reaches the same calls the live client does (reserve, check, peek, ...).
  return Object.fromEntries(Object.keys(ops).filter(name => typeof ops[name] === 'function').map(name => [name, call(name)]));
}
