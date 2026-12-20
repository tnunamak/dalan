// Seeds only a private rehearsal home using the installed previous release's own Store and Workspace.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [packageRoot, database, sizeArg] = process.argv.slice(2);
const home = fs.realpathSync(process.env.HOME);
const actualDb = fs.realpathSync(database);
assert.ok(actualDb.startsWith(home + path.sep), 'fixture database must be inside the scratch home');
const size = Number(sizeArg);
assert.ok(Number.isInteger(size) && size >= 1 && size <= 5000);
const { Store } = await import(pathToFileURL(path.join(packageRoot, 'src/store.mjs')));
const { Workspace } = await import(pathToFileURL(path.join(packageRoot, 'src/workspace.mjs')));
const store = new Store(actualDb, { capacity: 8, limits: { intervalMs: 1, maxCount: size + 20, silenceMs: 60_000, leaseMs: 3_600_000 } });
try {
  const workspace = new Workspace(store, false);
  for (let index = 0; index < size; index++) {
    const id = 'req_rehearsal_history_' + index;
    const payload = { schema_version: 1, request_id: id, brief: 'Historical synthetic completed job.',
      inputs: [], expected_output: 'One report and one artifact.', execution_scope: 'read-only' };
    const args = [payload, { mode: 'none' }, null, 'synthetic-history-seed'];
    args[10] = 'dot';
    args[11] = 'none';
    args[28] = 'owner-digest';
    args[29] = 'Keep the report as rehearsal history.';
    store.submit(...args);
    const assignment = store.db.prepare('SELECT consumer, action FROM assignments WHERE request_id=?').get(id);
    assert.equal(assignment?.consumer,'owner-digest','seeded consumer (Store.submit positional contract changed)');
    assert.equal(assignment?.action,'Keep the report as rehearsal history.','seeded action (Store.submit positional contract changed)');
    const grant = store.claim(id, 'rehearsal-history', 'local-principal', 6);
    assert.ok(grant.claim_id, 'fixture needs an ordinary granted claim');
    const bytes = Buffer.from('Invented report artifact for historical job ' + index + '\n');
    const hash = createHash('sha256').update(bytes).digest('hex');
    workspace.chunk(id, grant.claim_id, 'local-principal', 'art_rehearsal_' + index, 0, bytes.toString('base64'), true, hash);
    const artifacts = store.sealedUploads(id);
    assert.equal(artifacts.length, 1);
    assert.equal(artifacts[0].sha256, hash);
    const finish = store.finish(id, grant.claim_id, 'completed', 'Synthetic history', 'Fixture report', 'local-principal', { artifacts }, 'dot');
    assert.ok(finish.receipt_id, 'previous release stored the fixture report');
  }
} finally {
  store.db.close();
}
