import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test, after } from 'node:test';
import { execFileSync } from 'node:child_process';
import { autoUpdateUnits, setAutoUpdate } from '../src/service-auto-update.mjs';
import { managedEntries, verifyManagedEntries } from '../src/service-manifest.mjs';
import { makeRoot } from '../src/test-support/service-install-box.mjs';
import { updateFixture } from '../src/test-support/service-update-fixture.mjs';
import { updateService } from '../src/service-update.mjs';

const root = makeRoot();
after(() => fs.rmSync(root, { recursive: true, force: true }));
const textOf = file => fs.readFileSync(file, 'utf8');

test('the daily update starts recovery only when a transaction is still open', () => {
  const f = updateFixture(root), text = autoUpdateUnits(f.receipt()).files['dalan-unit-update.service'];
  assert.match(text, /^TimeoutStartSec=33min$/m);
  const hook = text.match(/^ExecStopPost=\/bin\/sh -c '(.+)'$/m)?.[1];
  assert.match(hook, /systemctl --user --no-block start dalan-unit\.service/);
  const run = () => execFileSync('/bin/sh', ['-c',hook.replace('systemctl ', 'echo ')], {encoding:'utf8',env:{PATH:''}}).trim();
  assert.equal(run(), '', 'leave a stopped service alone');
  fs.writeFileSync(path.join(f.home,'update-transaction.json'),'{}');
  assert.equal(run(), '--user --no-block start dalan-unit.service');
});

test('an update without an installed service changes nothing in the home, so that an install still takes it', async () => {
  const home = path.join(root, 'no-service');
  await assert.rejects(updateService({ home }, {}), /no Dalan service is installed/);
  assert.equal(fs.existsSync(home), false);
  fs.mkdirSync(home, { mode: 0o700 });
  await assert.rejects(updateService({ home }, {}), /no Dalan service is installed/);
  assert.deepEqual(fs.readdirSync(home), []);
});

test('only enabling the timer replaces an older unit and refreshes its fingerprint', async () => {
  for (const minutes of [18,20]) {
    const f = updateFixture(root), name = 'dalan-unit-update.service', file = path.join(f.unitDir,name);
    const current = autoUpdateUnits(f.receipt()).files[name];
    const older = current.replace(/^ExecStopPost=.*\n/m,'').replace(/^TimeoutStartSec=.*$/m,`TimeoutStartSec=${minutes}min`);
    fs.writeFileSync(file,older);
    fs.writeFileSync(f.receiptFile,JSON.stringify({...f.receipt(),manifest_schema:1,managed_entries:managedEntries(f.unitDir,[name])}));
    const toggle = enabled => setAutoUpdate({home:f.home,enabled},{platform:'linux',spawn:()=>({status:0})});
    assert.equal((await updateService({home:f.home},f.seams)).outcome,'updated');
    assert.equal(textOf(file),older);
    await toggle(false);
    assert.equal(textOf(file),older);
    await toggle(true);
    assert.equal(textOf(file),current);
    assert.equal(verifyManagedEntries(f.receipt()).status,'ok');
    fs.writeFileSync(file,older+'# changed\n');
    await assert.rejects(toggle(true),/refusing to replace/);
    assert.equal(textOf(file),older+'# changed\n');
  }
});
