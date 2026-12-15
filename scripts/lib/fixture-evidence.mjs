// A fixture that wants its run recorded as route-wave evidence calls this once, before it deletes its temp home.
// With DALAN_FIXTURE_EVIDENCE_OUT unset it does nothing, so the fixtures behave as before.
import fs from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {attemptRef} from '../../src/continuing-events.mjs';

/** scenarios maps a packet scenario to the request id the fixture used for it. */
export function emitFixtureEvidence({fixture, dbFile, scenarios}) {
  const out = process.env.DALAN_FIXTURE_EVIDENCE_OUT;
  if (!out) return;
  const copy = `${out}.db`;
  fs.rmSync(copy, {force: true});
  const db = new DatabaseSync(dbFile, {readOnly: true});
  try {
    db.prepare('VACUUM INTO ?').run(copy);
    const attempt = id => {
      const row = db.prepare('SELECT claim_id, epoch FROM continuing_events WHERE request_id=? AND claim_id IS NOT NULL ORDER BY seq LIMIT 1').get(id);
      return row ? attemptRef(id, row.epoch, row.claim_id) : null;
    };
    const evidence = {fixture, db_copy: copy, scenarios: Object.fromEntries(
      Object.entries(scenarios).map(([name, id]) => [name, {work_id: id, attempt_id: attempt(id)}]))};
    fs.writeFileSync(out, JSON.stringify(evidence, null, 2) + '\n');
  } finally { db.close(); }
}
