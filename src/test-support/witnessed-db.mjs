// A test fixture that edits a Store database from outside the Store (to age a lease, or to rebuild an old schema) needs the
// connection-local witness the Store registers (src/w1-store-witness.mjs). Production code never uses this: a second
// connection without the witness is refused on purpose, and the tests of that refusal open a plain DatabaseSync.
import { DatabaseSync } from 'node:sqlite';
import { registerStoreWitness } from '../w1-store-witness.mjs';

export function openWitnessedDb(file) {
  const db=new DatabaseSync(file);
  registerStoreWitness(db,{stamp:()=>new Date().toISOString()});
  return db;
}

const GUARD_TRIGGERS=/^(w1_witness_|w1_claims_|w1_holds_|w1_clock_|w1_store_witness_log_|w1_debt_reviews_decision_time|w1_retirement_policy_|w1_exchanges_|w1_domain_pointer_)/;
// A fixture that must rewrite protected history (move a hold to another epoch, delete a claim row, reset the clock
// high-water) suspends the guard triggers around exactly that edit and restores them from their stored SQL.
export function fixtureEdit(db,edit) {
  const saved=db.prepare("SELECT name,sql FROM sqlite_master WHERE type='trigger'").all().filter(row=>GUARD_TRIGGERS.test(row.name));
  for(const {name} of saved) db.exec(`DROP TRIGGER ${name}`);
  try { return edit(); } finally { for(const {sql} of saved) db.exec(sql); }
}
