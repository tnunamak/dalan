// v3 W6 (lines 619, 624, 655): the install records the same-UID opt-in and an unverified origin,
// and `dalan status` / `dalan service status` show both.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { defaultPath } from '../src/paths.mjs';
import * as service from '../src/service.mjs';
import { serviceStatus } from '../src/service-update.mjs';
import { serviceInstallPlanDigest, installPlanBindingMatches } from '../src/service-plan-binding.mjs';
import { readTrustForHome, trustFromReceipt, trustLines, SAME_UID_PLAN_LINE } from '../src/service-trust.mjs';
import { formatStatusSummary } from '../src/status-summary.mjs';
import { createFakeGozar } from '../src/test-support/gozar-fake.mjs';

const scratch = process.env.DOT_BRIDGE_SERVICE_INSTALL_TMP ?? path.join(os.homedir(), '.tmp');
fs.mkdirSync(scratch, { recursive: true, mode: 0o700 });
const root = fs.mkdtempSync(path.join(fs.realpathSync(scratch), 'st-'));
const userHome = path.join(root, 'user');
fs.mkdirSync(userHome, { mode: 0o700 });
const gozarHome = path.join(root, 'gozar-state');
fs.mkdirSync(gozarHome, { mode: 0o700 });
const env = { ...process.env, HOME: userHome, XDG_CONFIG_HOME: path.join(userHome, '.config'), GOZAR_HOME: gozarHome };
const spawn = () => ({ status: 0, stdout: '', stderr: '' });
const makeGozar = () => {
  const gozar = createFakeGozar();
  const ensure = gozar.ensureRoute;
  gozar.ensureRoute = async request => {
    const view = await ensure(request);
    return { ...view, target: view.hostConfiguration.target.value, state: 'usable', published: view.origin,
      hostConfiguration: { target: { known: true, value: view.hostConfiguration.target.value } },
      verification: { ...view.verification, status: 'verified' } };
  };
  return gozar;
};
const seams = (lines, gozar = makeGozar()) => ({ env, platform: 'linux', node: '/usr/bin/node', repo: '/opt/dalan', spawn, waitForSocket: async () => true,
  gozar, consent: async () => true, ...(lines ? { out: text => lines.push(text) } : {}) });
const receiptOf = home => JSON.parse(fs.readFileSync(defaultPath(home, '.config/dot-bridge', 'service-install.json'), 'utf8'));
const writeReceipt = (home, receipt) => fs.writeFileSync(defaultPath(home, '.config/dot-bridge', 'service-install.json'), JSON.stringify(receipt), { mode: 0o600 });

try {
  const home = path.join(root, 'owner-managed');
  const installOptions = { gozar: true, home, origin: 'https://bridge.example.test', port: 8787, target: '127.0.0.1:8787', workers: ['dot'] };

  await test('a new install records the same-UID opt-in and an owner-asserted origin in the receipt and its plan digest (v3 619, 655)', async () => {
    await service.installService(installOptions, seams());
    const receipt = receiptOf(home);
    assert.equal(receipt.isolation, 'same_uid_operator_trusted');
    assert.equal(receipt.operation, 'owner_operated');
    assert.equal(receipt.origin_assurance, 'owner_asserted');
    assert.equal(receipt.install_plan_sha256, serviceInstallPlanDigest(receipt));
    assert.equal(installPlanBindingMatches(receipt), true);
    // The opt-in is inside the digest: changing it breaks the binding.
    assert.equal(installPlanBindingMatches({ ...receipt, isolation: 'tenant_isolated' }), false);
    assert.notEqual(serviceInstallPlanDigest({ ...receipt, operation: 'other' }), receipt.install_plan_sha256);
  });

  await test('the install text states the same-UID, not-tenant-isolated plan (v3 619)', async () => {
    const lines = [];
    await service.serviceMain(['install', '--public-url', 'https://text.example.test', '--port', '8788', '--target', '127.0.0.1:8788',
      '--home', path.join(root, 'text-home'), '--worker', 'dot', '--gozar', '--accept-same-uid'], seams(lines));
    assert.ok(lines.includes(SAME_UID_PLAN_LINE));
    // The four facts the owner accepts, in plain words: the account, who is trusted, what they can reach, and that nobody is kept apart.
    for (const fact of [/run under your account on this computer/, /every other program that runs there, your coding agents included, can use Dalan as you/i, /can read Dalan's owner key/, /does not keep people apart: do not install it on an account that you share/]) assert.match(SAME_UID_PLAN_LINE, fact);
    assert.doesNotMatch(SAME_UID_PLAN_LINE, /same-uid|standalone|operator|tenant|isolated|\bsafe|\bsecure/i);
  });

  await test('the caveat is shown before anything is written and the install is refused without an explicit opt-in (v3 619)', async () => {
    const refusedHome = path.join(root, 'refused-home');
    const args = ['install', '--public-url', 'https://refuse.example.test', '--port', '8790', '--target', '127.0.0.1:8790', '--home', refusedHome, '--worker', 'dot', '--gozar'];
    const lines = [];
    await assert.rejects(service.serviceMain(args, seams(lines)), /can read Dalan's owner key.*Nothing was installed.*--accept-same-uid/);
    assert.equal(lines[0], SAME_UID_PLAN_LINE);
    assert.equal(fs.existsSync(refusedHome), false);
    await assert.rejects(service.serviceMain(args, { ...seams(), sameUidOptIn: async () => false }), /Nothing was installed/);
    assert.equal(fs.existsSync(refusedHome), false);
  });

  await test('the answer is recorded in the receipt and bound into the plan digest (v3 619)', async () => {
    const answered = path.join(root, 'answered-home');
    await service.serviceMain(['install', '--public-url', 'https://answer.example.test', '--port', '8791', '--target', '127.0.0.1:8791', '--home', answered, '--worker', 'dot', '--gozar'],
      { ...seams(), sameUidOptIn: async () => true });
    const receipt = receiptOf(answered);
    assert.equal(receipt.opt_in, 'prompt');
    assert.equal(installPlanBindingMatches(receipt), true);
    assert.equal(installPlanBindingMatches({ ...receipt, opt_in: 'flag' }), false);
    const flagged = receiptOf(path.join(root, 'text-home'));
    assert.equal(flagged.opt_in, 'flag');
  });

  await test('re-running install on an install from before the opt-in keeps it working and reads recorded:false (upgrade)', async () => {
    const legacy = path.join(root, 'legacy');
    const sharedGozar = makeGozar();
    await service.installService({ ...installOptions, home: legacy, origin: 'https://legacy.example.test', port: 8789, target: '127.0.0.1:8789' }, seams(undefined, sharedGozar));
    const receipt = receiptOf(legacy);
    for (const key of ['isolation', 'operation', 'origin_assurance']) delete receipt[key];
    receipt.install_plan_sha256 = serviceInstallPlanDigest(receipt);
    writeReceipt(legacy, receipt);
    assert.equal(installPlanBindingMatches(receipt), true);
    await service.installService({ ...installOptions, home: legacy, origin: 'https://legacy.example.test', port: 8789, target: '127.0.0.1:8789' }, seams(undefined, sharedGozar));
    const after = receiptOf(legacy);
    assert.equal(Object.hasOwn(after, 'isolation'), false, 'an old receipt keeps its original digest scope');
    assert.equal(installPlanBindingMatches(after), true);
    assert.deepEqual(serviceStatus({ home: legacy }).trust,
      { isolation: 'same_uid_operator_trusted', operation: 'owner_operated', origin_assurance: 'unrecorded', recorded: false });
  });

  await test('service status --json carries the three values and the text form prints one line each (v3 624)', async () => {
    const json = [];
    await service.serviceMain(['status', '--home', home, '--json'], { env, out: text => json.push(text) });
    assert.deepEqual(JSON.parse(json[0]).trust,
      { isolation: 'same_uid_operator_trusted', operation: 'owner_operated', origin_assurance: 'owner_asserted', recorded: true });
    const text = [];
    await service.serviceMain(['status', '--home', home], { env, out: line => text.push(line) });
    assert.deepEqual(text.slice(1), trustLines(serviceStatus({ home }).trust));
    assert.equal(text.slice(1).length, 3);
  });

  await test('dalan status reads the same values from the receipt (v3 624)', async () => {
    assert.deepEqual(readTrustForHome(home),
      { isolation: 'same_uid_operator_trusted', operation: 'owner_operated', origin_assurance: 'owner_asserted', recorded: true });
    assert.equal(readTrustForHome(path.join(root, 'no-install')).origin_assurance, 'none');
    assert.equal(readTrustForHome(path.join(root, 'no-install')).recorded, false);
    const summary = formatStatusSummary({ trust: readTrustForHome(home) }, { home });
    assert.match(summary, /^Isolation: same-UID, operator-trusted; not tenant-isolated$/m);
    assert.match(summary, /^Operation: owner-operated only$/m);
    assert.match(summary, /^Origin: origin unverified \(owner-asserted\)$/m);
  });

  await test('an owner-managed or Gozar origin never prints "verified" (v3 655)', async () => {
    for (const assurance of ['owner_asserted', 'gozar_route', 'unrecorded', 'none']) {
      const origin = trustLines({ ...trustFromReceipt(null), origin_assurance: assurance })[2];
      assert.doesNotMatch(origin.replace(/(un|not )verified/g, ''), /verified/i, origin);
    }
    assert.match(trustLines(trustFromReceipt(receiptOf(home)))[2], /^Origin: origin unverified \(owner-asserted\)$/);
    assert.equal(trustFromReceipt({ origin: 'https://x.example.test' }).origin_assurance, 'unrecorded');
  });
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
