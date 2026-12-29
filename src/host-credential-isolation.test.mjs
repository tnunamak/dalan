// v3 Amendment 3, item 3: an owner-plan check runs where it cannot read the publisher credential (the gh login) or the
// owner home, and is refused as not run when that cannot be established. Falsifier: a check-plan process can read the
// publisher credential.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { runHostBudget } from './host-budget.mjs';
import { CREDENTIAL_ISOLATION_UNAVAILABLE, credentialIsolationRefusal } from './host-credential-isolation.mjs';
import { VERIFICATION_NOT_RUN_REASONS, explainUnrunVerification } from './delegated-result-fields.mjs';
import { typedReasons } from './delegated-verification-followup.mjs';
import { NOT_RUN_REASONS_WITH_FIXES, notRunFix } from './forge-verification.mjs';

const budgets = { cpu_ms: 5000, wall_ms: 15000, memory_bytes: 256 * 1024 * 1024, processes: 32, disk_write_bytes: 8 * 1024 * 1024, output_bytes: 65536 };

// A fixture owner: a home with a gh login in it, the way `gh auth login` leaves one.
function fixtureOwner(t) {
  // Not under the system temp directory: the sandbox reserves /tmp, so a toolchain bound from a home there is refused as an
  // invalid toolchain before the credential check this test is about (hosted CI leaves TMPDIR at /tmp).
  const base = path.join(os.homedir(), '.tmp');
  fs.mkdirSync(base, { recursive: true, mode: 0o700 });
  const home = fs.mkdtempSync(path.join(base, 'cred-home-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const ghDir = path.join(home, '.config', 'gh'), credential = path.join(ghDir, 'hosts.yml');
  const marker = 'dalan-fixture-credential-' + randomUUID();
  fs.mkdirSync(ghDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(credential, `github.com:\n    user: fixture\n    oauth_token: ${marker}\n`, { mode: 0o600 });
  // The dedicated publisher login (v3:571), beside the owner grant in the bridge config folder.
  const publisherDir = path.join(home, '.config', 'dot-bridge', 'publisher-gh'), publisher = path.join(publisherDir, 'hosts.yml');
  fs.mkdirSync(publisherDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(publisher, `github.com:\n    user: fixture\n    oauth_token: ${marker}\n`, { mode: 0o600 });
  return { home, ghDir, credential, publisherDir, publisher, marker };
}

// Sets the bridge environment as an owner whose gh login lives in the fixture home, for one test.
function asOwner(t, owner) {
  const saved = { HOME: process.env.HOME, GH_CONFIG_DIR: process.env.GH_CONFIG_DIR, GH_TOKEN: process.env.GH_TOKEN };
  Object.assign(process.env, { HOME: owner.home, GH_CONFIG_DIR: owner.ghDir, GH_TOKEN: owner.marker });
  t.after(() => { for (const [name, value] of Object.entries(saved)) value === undefined ? delete process.env[name] : process.env[name] = value; });
}

// Why this host cannot run the real sandbox, or false. The proof needs the real thing; it is never faked.
function realSandboxMissing() {
  if (process.platform !== 'linux') return `the host-check sandbox is Linux only (this is ${process.platform})`;
  for (const tool of ['/usr/bin/bwrap', '/usr/bin/systemd-run', '/usr/bin/python3'])
    if (!fs.existsSync(tool)) return `${tool} is missing, so the host-check sandbox cannot start here`;
  const session = spawnSync('/usr/bin/systemctl', ['--user', 'show-environment'], { encoding: 'utf8', timeout: 10000 });
  if (session.status !== 0) return 'no systemd user session, so the host-check unit cannot start here';
  return false;
}

// What the check-plan process tries, as a node program: read the credential file, list the homes, read every open
// descriptor it did not open itself, and print its whole environment. It prints what it got, so the test can look for
// the credential bytes anywhere in the output.
const probe = (credential, homes, publisher = credential) => `
const fs=require('fs'),out={};
const attempt=(name,fn)=>{try{out[name]=fn();}catch(e){out[name]='error '+e.code;}};
attempt('credential',()=>fs.readFileSync(${JSON.stringify(credential)},'utf8'));
attempt('publisher',()=>fs.readFileSync(${JSON.stringify(publisher)},'utf8'));
attempt('credential_dir',()=>fs.readdirSync(${JSON.stringify(path.dirname(credential))}));
${JSON.stringify(homes)}.forEach((home,i)=>attempt('home_'+i,()=>fs.readdirSync(home)));
out.fds={};
for(const fd of fs.readdirSync('/proc/self/fd')){
  if(Number(fd)<=2) continue;
  let target='';try{target=fs.readlinkSync('/proc/self/fd/'+fd);}catch{continue;}
  if(target.startsWith('/')&&!target.startsWith('/proc/')) attempt('fd_'+fd,()=>fs.readFileSync('/proc/self/fd/'+fd,'utf8'));
  out.fds[fd]=target;
}
attempt('config',()=>fs.readFileSync('/config.json','utf8'));
attempt('user',()=>{const u=require('node:os').userInfo();return u.username+' '+u.homedir;});
out.env=process.env;
process.stdout.write(JSON.stringify(out));`;

test('CheckPlanCannotReadPublisherCredential: a real owner-plan check cannot read the gh login, the owner home, an inherited descriptor or the environment', { skip: realSandboxMissing() }, async t => {
  const owner = fixtureOwner(t);
  const realHome = os.userInfo().homedir;
  // A toolchain that lives in the fixture home (a mise install) is mounted at its own path, so the home exists in the
  // sandbox as a bare skeleton. Only the toolchain directory may be in it.
  const tool = path.join(owner.home, '.local', 'share', 'mise', 'installs', 'fixture', '1');
  fs.mkdirSync(path.join(tool, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(tool, 'bin', 'fixture-tool'), '#!/bin/sh\n', { mode: 0o755 });
  const checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'cred-checkout-'));
  t.after(() => fs.rmSync(checkout, { recursive: true, force: true }));
  fs.writeFileSync(path.join(checkout, 'README'), 'fixture checkout\n');
  const argv = ['/runtime/node', '-e', probe(owner.credential, [owner.home, realHome], owner.publisher)];

  // Control: outside the sandbox the same program does read the credential, so a clean run below is not vacuous.
  const outside = spawnSync(process.execPath, argv.slice(1), { encoding: 'utf8', env: { ...process.env, GH_TOKEN: owner.marker } });
  assert.match(outside.stdout, new RegExp(owner.marker), 'the probe must find the credential when nothing hides it');

  asOwner(t, owner);
  const held = fs.openSync(owner.credential, 'r'); // A descriptor the bridge process holds open on the credential.
  t.after(() => fs.closeSync(held));
  const r = await runHostBudget({ dir: checkout, budgets, enabled: true, phases: [{ name: 'check', argv }],
    toolchain: { binds: [{ host: tool, dest: tool }], pathDirs: [path.join(tool, 'bin')] } });
  const output = r.bytes.toString('utf8');
  // The probe ran to its end inside the sandbox. (Stop receipts are host-budgets-test.mjs's subject, not this test's.)
  assert.equal(r.phases.find(phase => phase.name === 'check')?.exit?.code, 0, JSON.stringify({ error: r.error, output }));
  assert.ok(!output.includes(owner.marker), 'the check-plan process read the publisher credential: ' + output);
  const seen = JSON.parse(output);
  assert.equal(seen.credential, 'error ENOENT');
  assert.equal(seen.publisher, 'error ENOENT', 'the check cannot read the dedicated publisher login');
  assert.equal(seen.credential_dir, 'error ENOENT');
  assert.deepEqual(seen.home_0, ['.local'], 'the fixture home shows only the skeleton that holds the toolchain');
  // The real owner home is absent, or (when the fixture lives under it) only the skeleton on the way to the toolchain.
  const underReal = path.relative(realHome, tool);
  assert.deepEqual(seen.home_1, underReal.startsWith('..') ? 'error ENOENT' : [underReal.split(path.sep)[0]], 'the real owner home shows no file of its own');
  assert.equal(seen.env.GH_TOKEN, undefined);
  assert.equal(seen.env.GH_CONFIG_DIR, undefined);
  assert.equal(seen.env.HOME, '/home/worker');
  assert.ok(!seen.config.includes(checkout) && !seen.config.includes(process.execPath), 'the box is not told where it lies on this computer');
  assert.equal(seen.user, 'worker /home/worker', 'a program can ask who it runs as, and learns nothing about the owner');
});

test('CheckRefusedWhenIsolationUnavailable: a mount that would show the gh login or the home refuses the check as not run', async t => {
  const owner = fixtureOwner(t);
  const env = { HOME: owner.home, GH_CONFIG_DIR: owner.ghDir }, userHome = () => owner.home;
  const refused = sources => credentialIsolationRefusal(sources, { env, userHome });
  const tool = path.join(owner.home, '.local', 'share', 'mise', 'installs', 'fixture', '1');
  fs.mkdirSync(tool, { recursive: true });
  const linked = path.join(owner.home, 'linked-config');
  fs.symlinkSync(path.join(owner.home, '.config'), linked);

  // Allowed: system directories and a toolchain inside the home that does not hold the login.
  assert.equal(refused([['system directory', '/usr'], ['toolchain', tool]]), null);
  // Refused: the home itself, a parent of it, a parent of the login, the login, a path inside it, and a link to a parent.
  for (const [kind, source, what] of [
    ['checkout', owner.home, 'owner home directory'], ['toolchain', path.dirname(owner.home), 'owner home directory'],
    ['toolchain', path.join(owner.home, '.config'), 'publisher credential'], ['toolchain', owner.ghDir, 'publisher credential'],
    ['prepared environment', path.join(owner.ghDir, 'inner'), 'publisher credential'], ['toolchain', linked, 'publisher credential'],
    // The dedicated publisher login: its folder, the bridge config folder that holds it, and the current-name folder too.
    ['toolchain', owner.publisherDir, 'publisher credential'], ['toolchain', path.join(owner.home, '.config', 'dot-bridge'), 'publisher credential'],
    ['toolchain', path.join(owner.home, '.config', 'dalan', 'publisher-gh'), 'publisher credential'],
  ]) assert.equal(refused([[kind, source]]), `${CREDENTIAL_ISOLATION_UNAVAILABLE}: the ${kind} would expose the ${what}`, source);
  // A home that cannot be named cannot be shown hidden.
  assert.match(credentialIsolationRefusal([['toolchain', tool]], { env: {}, userHome: () => { throw new Error('no passwd entry'); } }),
    /^credential_isolation_unavailable: the owner home directory is unknown/);
  // The refusal never names an owner host path: the worker can read check errors.
  assert.ok(!refused([['toolchain', owner.ghDir]]).includes(owner.home));

  // At the launch boundary the refusal comes before anything is started.
  if (process.platform === 'linux') {
    asOwner(t, owner);
    const checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'cred-checkout-'));
    t.after(() => fs.rmSync(checkout, { recursive: true, force: true }));
    const config = path.join(owner.home, '.config');
    const error = await runHostBudget({ dir: checkout, budgets, enabled: true, phases: [{ name: 'check', argv: ['/usr/bin/true'] }],
      toolchain: { binds: [{ host: config, dest: config }], pathDirs: [] } }).then(() => null, e => e);
    assert.ok(error, 'a check that would see the gh login must not run');
    assert.equal(error.message, `${CREDENTIAL_ISOLATION_UNAVAILABLE}: the toolchain would expose the publisher credential`);
    assert.notEqual(error.hostInvoked, true, 'nothing was launched');
  }

  // The ordinary check path records that error on the check; the result explains it as not run, with that reason.
  assert.ok(VERIFICATION_NOT_RUN_REASONS.includes(CREDENTIAL_ISOLATION_UNAVAILABLE));
  const explained = explainUnrunVerification({ state: 'not_run', reason: 'owner_plan_not_recorded', checks: [] }, { execution: 'host',
    checks: [{ check_id: 'default', status: 'failed', error: `${CREDENTIAL_ISOLATION_UNAVAILABLE}: the toolchain would expose the publisher credential` }] });
  assert.equal(explained.state, 'not_run');
  assert.equal(explained.reason, CREDENTIAL_ISOLATION_UNAVAILABLE);
  assert.deepEqual(explained.checks.map(check => [check.check_id, check.state, check.reason]), [['default', 'not_run', CREDENTIAL_ISOLATION_UNAVAILABLE]]);
  // The committed verification keeps the typed reason, and the owner is told what to do about it.
  assert.ok(typedReasons.has(CREDENTIAL_ISOLATION_UNAVAILABLE));
  assert.ok(NOT_RUN_REASONS_WITH_FIXES.includes(CREDENTIAL_ISOLATION_UNAVAILABLE));
  assert.match(notRunFix(CREDENTIAL_ISOLATION_UNAVAILABLE, { id: 'job_1', repo: 'o/r' })[0], /GitHub login or your home directory/);
});
