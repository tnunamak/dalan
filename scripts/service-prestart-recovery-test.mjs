import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { recoverService } from '../src/service-update.mjs';
import { updateWindowOpen } from '../src/service-update-gate.mjs';
import { serviceMain } from '../src/service.mjs';

function fixture(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-prestart-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

test('a failed automatic pre-start recovery leaves a held journal and does not run again', async t => {
  const home = fixture(t), journal = path.join(home, 'update-transaction.json');
  const malformed = JSON.stringify({ phase: 'prepared', home });
  fs.writeFileSync(journal, malformed, { mode: 0o600 });
  const seen = [];
  assert.equal((await serviceMain(['recover', '--home', home, '--quiet'], { err: text => seen.push(text) })).outcome, 'held');
  assert.match(seen[0], /recovery is held/);
  const marker = path.join(home, 'update-backup', 'recovery-attempt');
  const observed = fs.readFileSync(marker, 'utf8'), mtime = fs.statSync(marker).mtimeMs;
  assert.equal(recoverService({ home, automatic: true }).outcome, 'held');
  assert.equal(fs.readFileSync(marker, 'utf8'), observed);
  assert.equal(fs.statSync(marker).mtimeMs, mtime);
  assert.equal(fs.readFileSync(journal, 'utf8'), malformed);
  assert.equal(updateWindowOpen(home, { onAbandoned: () => assert.fail('must not restart again') }), true);
  assert.throws(() => recoverService({ home }), /invalid interrupted update transaction/);
});

test('a verified cleanup can resume after the fallback is partly or entirely gone', t => {
  for (const phase of ['committed', 'switched']) {
    for (const residue of ['partial-snapshot', 'journal-only']) {
      const home=fixture(t), snapshot=path.join(home,'update-backup','snapshot');
      const journal=path.join(home,'update-transaction.json');
      const selected=path.join(home,phase==='committed'?'new':'old');
      fs.mkdirSync(selected);
      fs.symlinkSync(selected,path.join(home,'current'));
      if(residue==='partial-snapshot') {
        fs.mkdirSync(snapshot,{recursive:true,mode:0o700});
        fs.writeFileSync(path.join(snapshot,'partly-removed'),'fixture');
      }
      fs.writeFileSync(journal,JSON.stringify({home,phase,snapshot,cleanup_confirmed:true,backup_migration:null,
        oldReceipt:{home,schema_version:1,unit:'fixture',platform:'darwin'},unitFile:null,
        oldRepo:path.join(home,'old'),oldVersion:'fixture-old',oldCatalogs:{}}),{mode:0o600});
      assert.equal(recoverService({home,automatic:true}).outcome,'recovered');
      assert.equal(fs.existsSync(journal),false);
      assert.equal(fs.existsSync(snapshot),false);
      assert.equal(fs.realpathSync(path.join(home,'current')),selected);
    }
  }
  const unrelated=fixture(t), snapshot=path.join(unrelated,'update-backup','snapshot');
  fs.mkdirSync(snapshot,{recursive:true,mode:0o700});
  assert.equal(recoverService({home:unrelated,automatic:true}).outcome,'held');
  assert.equal(fs.existsSync(snapshot),true);
});

test('recovery cleans only recognizable private saved-read scratch under the update lock', t => {
  const home = fixture(t), backup = path.join(home, 'update-backup');
  fs.mkdirSync(backup, { mode: 0o700 });
  const scratch = fs.mkdtempSync(path.join(backup, 'saved-read-'));
  const kept = fs.mkdtempSync(path.join(backup, 'saved-read-'));
  fs.writeFileSync(path.join(kept, 'unrecognized'), 'leave this alone');
  for (const name of ['bridge.db', 'bridge.db-wal', 'bridge.db-shm']) fs.writeFileSync(path.join(scratch, name), 'fixture');
  assert.equal(recoverService({ home }).outcome, 'nothing_pending');
  assert.equal(fs.existsSync(scratch), false);
  assert.equal(fs.readFileSync(path.join(kept, 'unrecognized'), 'utf8'), 'leave this alone');
});
