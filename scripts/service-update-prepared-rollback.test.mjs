import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { updateService } from '../src/service-update.mjs';

test('the durable update receipt sanitizes nested lower-layer error text before it is written',async()=>{
  const {registerSecret,redactOutput}=await import('../src/redaction.mjs');
  const marker='ordinary private fixture phrase';
  registerSecret(marker);
  const source=fs.readFileSync(new URL('../src/service-update.mjs',import.meta.url),'utf8');
  const start=source.indexOf('function recordResult('),end=source.indexOf('\n// A pre-update probe',start);
  assert.ok(start>=0&&end>start);
  const writes=[];
  const persist=new Function('atomic','readResultStamp','redactOutput',source.slice(start,end)+'\nreturn recordResult;')(
    (_f,text)=>writes.push(text),()=>null,redactOutput);
  assert.equal(persist('/inert-receipt',{outcome:'failed',error:marker,rollback_receipt:{note:marker}},1),true);
  assert.equal(writes.length,1);
  assert(!writes[0].includes(marker));
  assert.equal(JSON.parse(writes[0]).outcome,'failed');
});

test('a prepared update abort preserves the unit edit and original selection', async t => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-prepared-rollback-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const config = path.join(home, '.config/dot-bridge');
  const unitDir = path.join(home, 'systemd/user');
  const oldRepo = path.join(home, 'old');
  const candidate = path.join(home, 'versions/1.0.1/node_modules/@tnunamak/dalan');
  for (const dir of [config, unitDir, oldRepo, candidate]) fs.mkdirSync(dir, { recursive: true });
  const writeJson = (file, value) => fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
  writeJson(path.join(oldRepo, 'package.json'), { name: '@tnunamak/dalan', version: '1.0.0' });
  writeJson(path.join(candidate, 'package.json'), { name: '@tnunamak/dalan', version: '1.0.1' });
  const current = path.join(home, 'current');
  fs.symlinkSync('old', current);
  const currentInode = fs.lstatSync(current).ino;
  const unit = path.join(unitDir, 'dalan-fixture.service');
  const originalUnit = '[Service]\nExecStart=/fixture/node /fixture/src/server.mjs\n';
  fs.writeFileSync(unit, originalUnit, { mode: 0o600 });
  const receiptFile = path.join(config, 'service-install.json');
  writeJson(receiptFile, {
    schema_version: 1, home, repo: oldRepo, version: '1.0.0',
    unit: 'dalan-fixture', unit_dir: unitDir, platform: 'linux', node: process.execPath,
  });
  const workers = path.join(config, 'workers.json');
  writeJson(workers, { workers: { w: {} } });
  // Independent verifier: it reads the install receipt bytes and the selected
  // package directly from disk, without reusing any update internals, so a
  // receipt/selection disagreement cannot be hidden by shared parsing code.
  const readInstallState = () => {
    const receiptBytes = fs.readFileSync(receiptFile);
    const receipt = JSON.parse(receiptBytes.toString('utf8'));
    const selectedRepo = fs.realpathSync(current);
    const selectedVersion = JSON.parse(fs.readFileSync(path.join(selectedRepo, 'package.json'), 'utf8')).version;
    return { receiptBytes, receipt, selectedRepo, selectedVersion };
  };
  const verifyReceiptMatchesSelection = (expectedReceiptBytes, expectedVersion) => {
    const state = readInstallState();
    assert.deepEqual(state.receiptBytes, expectedReceiptBytes, 'install receipt bytes changed');
    assert.equal(state.selectedVersion, expectedVersion, 'selected version changed');
    assert.equal(state.receipt.version, state.selectedVersion, 'receipt version disagrees with the selected executable');
    assert.equal(fs.realpathSync(state.receipt.repo), state.selectedRepo, 'receipt repo disagrees with the selected executable');
  };
  const before = readInstallState();
  assert.equal(before.selectedVersion, '1.0.0');
  verifyReceiptMatchesSelection(before.receiptBytes, before.selectedVersion);
  const catalogs = { w: [] }, serviceCalls = [], controlReceipts = [];
  const seams = {
    latestRelease: async () => ({ name: '@tnunamak/dalan', version: '1.0.1', dist: { integrity: 'sha512-fixture' } }),
    installRelease: async () => candidate,
    probeService: async () => ({ version: '1.0.0', catalogs }),
    probeCandidate: async () => ({ version: '1.0.1', catalogs }),
    controlService: async (receipt, action) => {
      serviceCalls.push(action);
      // Snapshot at call time: the receipt object is mutated in place on a
      // successful switch, so a stored reference could not prove which
      // version each control operation actually acted on.
      controlReceipts.push({ action, repo: receipt.repo, version: receipt.version });
      if (serviceCalls.length === 1 && action === 'stop') {
        fs.appendFileSync(unit, '# operator edit\n');
        // The digest covers workers.json, not the service unit.
        writeJson(workers, { workers: { w: { fixtureEdit: true } } });
      }
    },
  };
  await assert.rejects(updateService({ home }, seams), /configuration changed while stopping/);
  assert.equal(fs.readFileSync(unit, 'utf8'), originalUnit + '# operator edit\n');
  assert.equal(fs.lstatSync(current).ino, currentInode, 'the selection symlink was never replaced');
  assert.equal(fs.realpathSync(current), oldRepo);
  assert.deepEqual(serviceCalls, ['stop', 'stop', 'daemon-reload', 'restart']);
  // No control operation ever acted on the candidate: the recovery replay
  // (stop, daemon-reload, restart) ran against the original receipt, so
  // there was no successful candidate activation to roll back from.
  assert.ok(controlReceipts.every(call => call.repo === oldRepo && call.version === '1.0.0'),
    'a control operation acted on the candidate receipt');
  assert.notEqual(fs.realpathSync(current), candidate, 'the candidate was selected');
  // After that replay, the receipt is byte-for-byte the pre-update receipt
  // and still agrees with the original selection.
  verifyReceiptMatchesSelection(before.receiptBytes, before.selectedVersion);
  // Seeded failing control: demanding the candidate version from the same
  // verifier must fail, proving the comparison above is not vacuous. The
  // receipt-bytes assertion passes first; the selected-version assertion is
  // the first one to fail.
  assert.throws(() => verifyReceiptMatchesSelection(before.receiptBytes, '1.0.1'),
    /selected version changed/);
});
