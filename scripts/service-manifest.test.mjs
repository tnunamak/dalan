#!/usr/bin/env node
// v3 W6.4: the install manifest names the files Dalan manages with their fingerprints; hand edits are never overwritten.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test, after } from 'node:test';
import { installService } from '../src/service.mjs';
import { updateService } from '../src/service-update.mjs';
import { autoUpdateUnits } from '../src/service-auto-update.mjs';
import { setWorkspace } from '../src/service-workspace.mjs';
import { managedEntries, verifyManagedEntries, handEdited } from '../src/service-manifest.mjs';
import { installBox, makeRoot, REPO } from '../src/test-support/service-install-box.mjs';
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

test('repository tools turned on or off later are no hand edit: install and update go on', async () => {
  const box = installBox(root, 'tools-later');
  await installService(box.options(), box.seams);
  const unit = path.join(box.unitDir, `${box.receipt().unit}.service`), turn = enabled =>
    setWorkspace({ home: box.home, enabled }, { platform: 'linux', control: async () => {}, waitForSocket: async () => true });
  await turn(true);
  assert.match(sha(unit), /^Environment=DALAN_ENABLE_WORKSPACE=1$/m);
  assert.equal(verifyManagedEntries(box.receipt()).status, 'ok');
  // The same command again keeps the tools.
  await installService(box.options(), box.seams);
  assert.match(sha(unit), /^Environment=DALAN_ENABLE_WORKSPACE=1$/m);
  assert.equal(box.receipt().enable_workspace, true);
  await turn(false);
  assert.equal(verifyManagedEntries(box.receipt()).status, 'ok');
  const text = sha(unit);
  for (const edited of [`${text}Environment=EXTRA=1\n`, text.replace('DALAN_ENABLE_WORKSPACE=0', 'DALAN_ENABLE_WORKSPACE=2'), text.replace('DALAN_ENABLE_WORKSPACE=0', 'DALAN_ENABLE_WORKSPACE=1').replace('[Service]', '[Service]\nNice=5')]) {
    fs.writeFileSync(unit, edited);
    assert.equal(handEdited(verifyManagedEntries(box.receipt())).length, 1, 'any other change is a hand edit');
  }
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

// Node from nvm, fnm, volta or asdf lives in a folder of its own version, and `npm install -g` puts Dalan inside it. When that
// Node goes away, the units name a program that is gone and `current` leads nowhere. `dalan service install` is the repair.
const nodeFolder = (box, version) => {
  const dir = path.join(box.userHome, 'node', version), node = path.join(dir, 'bin/node'), repo = path.join(dir, 'lib/dalan');
  fs.mkdirSync(path.dirname(node), { recursive: true }); fs.writeFileSync(node, '');
  fs.mkdirSync(path.dirname(repo), { recursive: true }); fs.cpSync(path.join(REPO, 'package.json'), path.join(repo, 'package.json'));
  return { dir, node, repo };
};
const macSeams = box => {
  const loaded = new Set(), log = [];
  const spawn = (_command, [verb, target, file]) => {
    const label = path.basename(verb === 'bootstrap' ? file : target).replace(/\.plist$/, '');
    log.push(`${verb} ${label}`);
    if (verb === 'print') return loaded.has(label) ? { status: 0 } : { status: 113, stderr: `Could not find service "${label}" in domain for user/501` };
    if (verb === 'bootstrap') loaded.add(label);
    if (verb === 'bootout') loaded.delete(label);
    return { status: 0 };
  };
  fs.mkdirSync(path.join(box.userHome, 'Library/LaunchAgents'), { recursive: true, mode: 0o700 });
  return { log, seams: { platform: 'darwin', launchd: { uid: 501, spawn, plistSpawn: () => ({ status: 0 }), env: box.env } } };
};
const unitTexts = receipt => Object.fromEntries(receipt.managed_entries.map(entry => [entry.id, sha(entry.path)]));

for (const platform of ['linux', 'darwin']) test(`${platform}: the same install command repairs a service whose Node and package are gone`, async () => {
  const box = installBox(root, platform === 'linux' ? 'nl' : 'nm'), mac = platform === 'darwin' ? macSeams(box) : null;
  const old = nodeFolder(box, 'v1'), now = nodeFolder(box, 'v2'), options = box.options({ autoUpdate: true });
  const run = (place, extra = {}) => installService(options, { ...box.seams, ...mac?.seams, node: place.node, repo: place.repo, ...extra });
  await run(old);
  const before = box.receipt(), textsBefore = unitTexts(before), kept = ['workers.json', 'env', 'as-jwks.json'].map(name => path.join(path.dirname(box.receiptFile), name)), keptBytes = kept.map(sha);
  assert.ok(Object.values(textsBefore).some(text => text.includes(old.node)));
  fs.rmSync(old.dir, { recursive: true });
  // The run stops after it wrote the files: the service does not answer. The same command must be able to finish the work.
  await assert.rejects(run(now, { waitForSocket: async () => false }), /did not start/);
  box.calls.length = 0; if (mac) mac.log.length = 0;
  const result = await run(now), after = box.receipt();
  assert.equal(result.started, true);
  assert.equal(fs.realpathSync(path.join(box.home, 'current')), now.repo);
  assert.deepEqual([after.node, after.repo, after.enrollment_pending, after.install_phase], [now.node, now.repo, undefined, 'completed']);
  assert.equal(verifyManagedEntries(after).status, 'ok');
  assert.deepEqual(unitTexts(after), Object.fromEntries(Object.entries(textsBefore).map(([name, text]) => [name, text.replaceAll(old.dir, now.dir)])),
    'only the place of Node changed in the files');
  if (mac) assert.ok(mac.log.includes(`kickstart org.dalan.${after.unit}`));
  else assert.ok(box.calls.some(call => call.includes('restart') && call.includes(`${after.unit}.service`)));
  assert.deepEqual(kept.map(sha), keptBytes, 'workers, keys and secrets are the same');
  assert.deepEqual([after.home, after.origin, after.route_handle, after.created_at], [before.home, before.origin, before.route_handle, before.created_at]);
  assert.equal((await run(now)).already_installed, true, 'a further run has nothing to repair');
});

test('a run that stops between two unit files is finished by the next one, also with a third Node', async () => {
  const box = installBox(root, 'ns'), places = ['v1', 'v2', 'v3'].map(version => nodeFolder(box, version));
  const run = place => installService(box.options({ autoUpdate: true }), { ...box.seams, node: place.node, repo: place.repo });
  await run(places[0]);
  const { unit } = box.receipt(), update = path.join(box.unitDir, `${unit}-update.service`), oldUpdate = sha(update);
  fs.rmSync(places[0].dir, { recursive: true });
  await assert.rejects(installService(box.options({ autoUpdate: true }), { ...box.seams, node: places[1].node, repo: places[1].repo, waitForSocket: async () => false }), /did not start/);
  fs.writeFileSync(update, oldUpdate); // as if the run had stopped before it reached this file
  fs.rmSync(places[1].dir, { recursive: true });
  await run(places[2]);
  assert.equal(box.receipt().node, places[2].node);
  for (const name of [`${unit}.service`, `${unit}-update.service`]) assert.ok(sha(path.join(box.unitDir, name)).includes(`ExecStart=${places[2].node} `), name);
});

test('a unit that a person edited is refused after a Node change too, and nothing is written', async () => {
  for (const [name, suffix] of [['ea', ''], ['eb', '-update']]) for (const recorded of [true, false]) {
    const box = installBox(root, `${name}${recorded ? 1 : 0}`), old = nodeFolder(box, 'v1'), now = nodeFolder(box, 'v2');
    await installService(box.options({ autoUpdate: true }), { ...box.seams, node: old.node, repo: old.repo });
    const receipt = box.receipt(), unit = path.join(box.unitDir, `${receipt.unit}${suffix}.service`);
    fs.writeFileSync(unit, sha(unit).replace('[Service]\n', '[Service]\nEnvironment=EXTRA=1\n'));
    if (!recorded) { delete receipt.managed_entries; fs.writeFileSync(box.receiptFile, JSON.stringify(receipt), { mode: 0o600 }); }
    fs.rmSync(old.dir, { recursive: true });
    const edited = sha(unit), stored = sha(box.receiptFile);
    await assert.rejects(installService(box.options({ autoUpdate: true }), { ...box.seams, node: now.node, repo: now.repo }), recorded ? /was changed by hand/ : /already exists with different contents/);
    assert.deepEqual([sha(unit), sha(box.receiptFile), fs.readlinkSync(path.join(box.home, 'current'))], [edited, stored, old.repo]);
  }
});
