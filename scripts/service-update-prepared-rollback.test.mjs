import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { adoptCandidate, configWriterPostimage, updateService } from '../src/service-update.mjs';

test('forward retention retry keeps the exact journal inode linked to its fallback', () => {
  const home='/fixture/home', candidate='/fixture/candidate', snapshot=path.join(home,'update-backup','snapshot');
  const rel=path.join('dot-bridge','service-install.json');
  const oldReceipt={repo:'/fixture/previous',version:'1.0.0'};
  const newReceipt={repo:candidate,version:'1.0.1',release_integrity:'fixture-integrity'};
  const row=value=>({type:'file',...configWriterPostimage(JSON.stringify(value))});
  for(const mode of ['first adoption','exact resume','contradictory updater resume','owner-edited resume']) {
    const first=mode==='first adoption', exact=mode==='exact resume', contradiction=mode==='contradictory updater resume';
    const tx={candidate,snapshot,candidate_integrity:'fixture-integrity',config_postimages:{}};
    const current=first?oldReceipt:exact?newReceipt:{...newReceipt,repo:'/fixture/other'};
    if(!first)tx.config_postimages[rel]=row(contradiction?current:newReceipt);
    const writes=[];
    const attempt=()=>adoptCandidate(home,tx,{
      io:{readFileSync:()=>JSON.stringify({version:'1.0.1'}), lstatSync:()=>({nlink:first?1:2})},
      leaf:(root,file)=>file!==rel?undefined:root===path.join(snapshot,'.config')?(first?row(oldReceipt):undefined):row(current),
      receiptFor:()=>({file:path.join(home,'.config',rel),value:{...current}}),
      saveManifest:()=>writes.push('manifest'),
      savePostimage:()=>writes.push('journal'),
      writeAtomic:()=>writes.push('receipt'),
      exists:()=>first,
    });
    if(contradiction)assert.throws(attempt,error=>error.code==='restore_recovery_required'&&/disagree/.test(error.message),mode);
    else {
      const notice=attempt();
      if(first||exact)assert.equal(notice,'',mode);
      else assert.match(notice,/did not confirm updating service-install.json/,mode);
    }
    assert.deepEqual(writes,first?['manifest','journal','receipt']:[],mode);
  }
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
