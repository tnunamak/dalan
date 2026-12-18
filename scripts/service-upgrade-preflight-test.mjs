import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { updateService, recoverService, serviceStatus } from '../src/service-update.mjs';

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-preflight-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const config = path.join(home, '.config', 'dot-bridge');
  const units = path.join(home, 'units');
  const repo = path.join(home, 'versions', '0.9.89', 'node_modules', '@tnunamak', 'dalan');
  for (const dir of [config, units, repo]) fs.mkdirSync(dir, { recursive: true });
  const receipt = { schema_version: 1, home, unit: 'dalan-unit', unit_dir: units, repo, node: process.execPath, workers: ['codex'] };
  fs.writeFileSync(path.join(config, 'service-install.json'), JSON.stringify(receipt), { mode: 0o600 });
  fs.writeFileSync(path.join(config, 'workers.json'), '{"workers":{"codex":{"repos":[]}}}', { mode: 0o600 });
  fs.writeFileSync(path.join(repo, 'package.json'), '{"version":"0.9.89"}');
  fs.symlinkSync(repo, path.join(home, 'current'));
  return { home, config, units, repo, receipt };
}

test('an incompatible managed capacity fails before install, drain or service control', async t => {
  const f = fixture(t);
  const events = [];
  const release = { name: '@tnunamak/dalan', version: '0.9.90', dist: { integrity: 'sha512-test' } };
  const effect = name => async () => { events.push(name); throw new Error('unexpected ' + name); };
  for (const capacity of [1, 2]) {
    fs.writeFileSync(path.join(f.config, 'limits.json'), JSON.stringify({ settlement_capacity: capacity }), { mode: 0o600 });
    await assert.rejects(updateService({ home: f.home }, {
      latestRelease: async () => release,
      installRelease: effect('install'), controlService: effect('control'), sealServiceRestart: effect('drain'),
    }), /settlement_capacity.*(?:raise|remove)/i);
  }
  const status = serviceStatus({ home: f.home });
  assert.equal(status.last_result.outcome, 'invalid_settlement_capacity');
  assert.match(status.last_result.message, /Raise or remove settlement_capacity.*running service was not stopped/i);
  assert.equal(status.failed_release, null);
  assert.deepEqual(events, []);
  assert.equal(fs.realpathSync(path.join(f.home, 'current')), fs.realpathSync(f.repo));
});

test('an unsealed legacy snapshot leaves current selection, settings and journal untouched', t => {
  const f = fixture(t);
  const snapshot = path.join(f.home, 'update-backup', 'snapshot');
  const journal = path.join(f.home, 'update-transaction.json');
  const settings = path.join(f.config, 'fixture-current.json');
  fs.mkdirSync(path.join(snapshot, '.config'), { recursive: true });
  fs.writeFileSync(settings, 'current fixture');
  fs.writeFileSync(path.join(snapshot, '.snapshot-complete.json'), JSON.stringify({ complete: true, roots: { '.config': true, '.local': false } }));
  fs.writeFileSync(journal, JSON.stringify({
    home: f.home, phase: 'switched', oldReceipt: f.receipt, oldVersion: '0.9.89',
    oldRepo: f.repo, oldCatalogs: {}, unitFile: path.join(f.units, 'dalan-unit.service'), snapshot,
  }), { mode: 0o600 });
  assert.throws(() => recoverService({ home: f.home }), /integrity.*--archive OUT.*not restore this snapshot/i);
  assert.equal(fs.readFileSync(settings, 'utf8'), 'current fixture');
  assert.equal(fs.realpathSync(path.join(f.home, 'current')), fs.realpathSync(f.repo));
  assert.equal(fs.existsSync(journal), true);
  assert.equal(recoverService({ home: f.home, automatic: true }).outcome, 'held');
  const pending = serviceStatus({ home: f.home }).pending_update;
  assert.equal(pending.recovery_held, true);
  assert.match(pending.remedy, /retrying the service will not fix it/);
});
