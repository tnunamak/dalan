#!/usr/bin/env node
// v3 W6.4: the install manifest names the files Dalan manages with their fingerprints; hand edits are never overwritten.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test, after } from 'node:test';
import { installService } from '../src/service.mjs';
import { updateService } from '../src/service-update.mjs';
import { autoUpdateUnits } from '../src/service-auto-update.mjs';
import { managedEntries, verifyManagedEntries, handEdited } from '../src/service-manifest.mjs';
import { installBox, makeRoot } from '../src/test-support/service-install-box.mjs';
import { updateFixture } from '../src/test-support/service-update-fixture.mjs';

const root = makeRoot();
after(() => fs.rmSync(root, { recursive: true, force: true }));
const sha = file => fs.readFileSync(file, 'utf8');

test('install records managed entries, a manifest schema and an operation id', async () => {
  const box = installBox(root, 'record');
  await installService(box.options(), box.seams);
  const receipt = box.receipt();
  assert.equal(receipt.manifest_schema, 1);
  assert.match(receipt.operation_id, /^[0-9a-f-]{36}$/);
  const unit = `${receipt.unit}.service`;
  assert.ok(receipt.managed_entries.some(entry => entry.id === unit && entry.path === path.join(box.unitDir, unit) && /^[0-9a-f]{64}$/.test(entry.sha256)));
  assert.equal(verifyManagedEntries(receipt).status, 'ok');
  assert.ok(receipt.managed_entries.every(entry => !entry.path.includes('.service.d') && !entry.path.endsWith('.conf')));
  await installService(box.options(), box.seams);
  assert.notEqual(box.receipt().operation_id, receipt.operation_id, 'each install run has its own operation id');
});

test('a hand-edited unit refuses re-install and stays byte-identical', async () => {
  const box = installBox(root, 'edited');
  await installService(box.options(), box.seams);
  const unit = path.join(box.unitDir, `${box.receipt().unit}.service`);
  fs.writeFileSync(unit, `${sha(unit)}Environment=EXTRA=1\n`);
  const edited = fs.readFileSync(unit), receipt = fs.readFileSync(box.receiptFile), calls = box.calls.length;
  await assert.rejects(installService(box.options(), box.seams), error => error.message.startsWith(`managed_entry_drift: ${unit} was changed by hand; restore it or remove it, then run install again`));
  assert.deepEqual(fs.readFileSync(unit), edited);
  assert.deepEqual(fs.readFileSync(box.receiptFile), receipt);
  assert.equal(box.calls.length, calls, 'nothing was started or reloaded');
});

test('drop-in files are ignored by install and verification', async () => {
  const box = installBox(root, 'dropin');
  await installService(box.options(), box.seams);
  const unit = box.receipt().unit;
  const dropIn = path.join(box.unitDir, `${unit}.service.d`, 'override.conf');
  fs.mkdirSync(path.dirname(dropIn), { recursive: true });
  fs.writeFileSync(dropIn, '[Service]\nEnvironment=A=1\n');
  await installService(box.options(), box.seams);
  fs.writeFileSync(dropIn, '[Service]\nEnvironment=A=2\n');
  assert.equal(verifyManagedEntries(box.receipt()).status, 'ok');
  assert.deepEqual(managedEntries(box.unitDir, [`${unit}.service.d/override.conf`, 'x.conf']), []);
  await installService(box.options(), box.seams);
});

test('a legacy receipt installs as before and is unrecorded, never drift', async () => {
  const box = installBox(root, 'legacy');
  await installService(box.options(), box.seams);
  const receipt = box.receipt();
  const legacy = { ...receipt }; delete legacy.managed_entries; delete legacy.manifest_schema; delete legacy.operation_id;
  fs.writeFileSync(box.receiptFile, JSON.stringify(legacy, null, 2), { mode: 0o600 });
  assert.equal(verifyManagedEntries(box.receipt()).status, 'unrecorded');
  const unit = path.join(box.unitDir, `${receipt.unit}.service`);
  assert.equal((await installService(box.options(), box.seams)).already_installed, true);
  assert.equal(box.receipt().managed_entries.length > 0, true);
  assert.equal(sha(unit).includes('ExecStart='), true);
});

test('update refuses a hand-edited unit before switching', async () => {
  const f = updateFixture(root);
  const names = ['dalan-unit.service'];
  fs.writeFileSync(f.receiptFile, JSON.stringify({ ...f.receipt(), manifest_schema: 1, operation_id: 'old', managed_entries: managedEntries(f.unitDir, names) }), { mode: 0o600 });
  fs.appendFileSync(f.unit, 'Environment=HAND=1\n');
  const edited = fs.readFileSync(f.unit);
  const result = await updateService({ home: f.home }, f.seams);
  assert.equal(result.outcome, 'managed_entry_drift');
  assert.match(result.message, /managed_entry_drift: .*dalan-unit\.service was changed by hand/);
  assert.deepEqual(f.events, [], 'nothing was installed, stopped or switched');
  assert.deepEqual(fs.readFileSync(f.unit), edited);
  assert.equal(fs.realpathSync(path.join(f.home, 'current')), f.repo);
});

test('a committed update refreshes the unit fingerprint and the operation id', async () => {
  const f = updateFixture(root);
  fs.writeFileSync(f.receiptFile, JSON.stringify({ ...f.receipt(), manifest_schema: 1, operation_id: 'old', managed_entries: managedEntries(f.unitDir, ['dalan-unit.service']) }), { mode: 0o600 });
  const before = f.receipt();
  assert.equal((await updateService({ home: f.home }, f.seams)).outcome, 'updated');
  const after = f.receipt();
  assert.notEqual(after.operation_id, 'old');
  assert.notEqual(after.managed_entries[0].sha256, before.managed_entries[0].sha256, 'the rewritten unit has a new fingerprint');
  assert.equal(verifyManagedEntries(after).status, 'ok');
  assert.equal(after.version, '0.7.0'); assert.equal(after.release_integrity, 'sha512-test');
});

test('a legacy receipt updates as before and gets its manifest at commit', async () => {
  const f = updateFixture(root);
  // The timer and service units: one exactly as this release generates, one hand-changed.
  const units = autoUpdateUnits({ home: f.home, unit: 'dalan-unit', node: process.execPath }).files;
  const [exact, changed] = Object.keys(units);
  fs.writeFileSync(path.join(f.unitDir, exact), units[exact]);
  fs.writeFileSync(path.join(f.unitDir, changed), `${units[changed]}# edited\n`);
  const result = await updateService({ home: f.home }, f.seams);
  assert.equal(result.outcome, 'updated');
  const receipt = f.receipt();
  assert.equal(receipt.manifest_schema, 1);
  assert.ok(receipt.operation_id);
  assert.deepEqual(receipt.managed_entries.map(entry => entry.id).sort(), ['dalan-unit.service', exact].sort());
  assert.deepEqual(receipt.managed_entries_unrecorded, [path.join(f.unitDir, changed)]);
  assert.equal(verifyManagedEntries(receipt).status, 'ok');
});

test('a recorded entry whose file was removed is drift in the doctor view but does not block install', async () => {
  const box = installBox(root, 'removed');
  await installService(box.options(), box.seams);
  const timer = box.receipt().managed_entries.find(entry => entry.id.endsWith('.timer'));
  fs.rmSync(timer.path);
  const check = verifyManagedEntries(box.receipt());
  assert.equal(check.status, 'drift'); assert.equal(check.drifted[0].actual, null);
  await installService(box.options(), box.seams);
  assert.equal(verifyManagedEntries(box.receipt()).status, 'ok');
});

test('a link or folder in place of a managed file is drift, not "removed"; a missing file stays fine', async () => {
  const box = installBox(root, 'nonregular');
  await installService(box.options(), box.seams);
  const unit = path.join(box.unitDir, `${box.receipt().unit}.service`), saved = fs.readFileSync(unit);
  fs.rmSync(unit);
  assert.deepEqual(handEdited(verifyManagedEntries(box.receipt())), [], 'a removed file is not a hand edit');
  fs.symlinkSync('/etc/hostname', unit);
  assert.equal(handEdited(verifyManagedEntries(box.receipt())).length, 1);
  await assert.rejects(installService(box.options(), box.seams), /managed_entry_drift: .* was changed by hand/);
  fs.rmSync(unit); fs.mkdirSync(unit);
  assert.equal(handEdited(verifyManagedEntries(box.receipt())).length, 1);
  fs.rmdirSync(unit); fs.writeFileSync(unit, saved);
});
