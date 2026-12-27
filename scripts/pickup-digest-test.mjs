// The former sender is retired. Keep a regression for its read-only historical
// status surface and the disposition classifier still used by other alerts.
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {migrateDispatchDeadlines} from '../src/dispatch-deadlines.mjs';
import {pickupDigestView,classifyDisposition} from '../src/pickup-digest.mjs';
const db=new DatabaseSync(':memory:');migrateDispatchDeadlines(db);
const at='2026-12-01T00:00:00.000Z';
db.prepare("INSERT INTO pickup_digest_attempts(worker,stage,created_at,members,text,state,disposition) VALUES('dot','180s',?,'[]','historical','pending',NULL)").run(at);
const view=pickupDigestView(db,'dot',Date.parse(at));
assert.equal(view['180s'].retired,true);
assert.equal(view['180s'].pending_attempt.retired,true);
assert.equal(view['180s'].pending_attempt.id,1);
assert.equal(classifyDisposition({ok:false,disposition:'uncertain'}),'uncertain');
assert.equal(classifyDisposition({ok:false,disposition:'suppressed:attention_cap_owner'}),'retry');
assert.equal(classifyDisposition({ok:true}),'sent');
db.close();
console.log('pickup-digest historical status and disposition checks passed; adaptive sender has separate tests');
