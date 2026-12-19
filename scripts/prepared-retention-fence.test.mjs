import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { rememberBridgePreparation } from '../src/bridge-prepared-retention.mjs';
import { pruneNodeStore } from '../src/prepared-store-prune.mjs';
import { acquirePrivateLock } from '../src/service-update-lock.mjs';

test('standalone prune and first bridge attribution wait for the same store lock', t => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'dalan-retention-fence-')));
  t.after(()=>fs.rmSync(base,{recursive:true,force:true}));
  const entry = path.join(base,'a'.repeat(64),'b'.repeat(64));
  const tree = path.join(entry,'node_modules');
  fs.mkdirSync(tree,{recursive:true,mode:0o700});
  const marker = path.join(base,'.bridge-prepared-store');
  const release = acquirePrivateLock(path.join(base,'.prepared-retention.sqlite'),'fixture held');
  try {
    const result = pruneNodeStore({base});
    assert.equal(result.reason,'prepared_store_retention_busy');
    assert.deepEqual(result.renamed,[]);
    assert.deepEqual(result.deleted,[]);
    assert.equal(rememberBridgePreparation(tree,'fixture/example'),null);
    assert.equal(fs.existsSync(marker),false);
  } finally {release();}
  assert.ok(rememberBridgePreparation(tree,'fixture/example'));
  assert.equal(fs.existsSync(tree),true);
  assert.equal(pruneNodeStore({base}).held_managed,true);
});
