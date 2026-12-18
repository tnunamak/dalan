import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { followTarget } from '../src/follow-current.mjs';

// No filesystem state comes from or is written under the invoking user's home.
const scratch = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'follow-current-test-'));
const cli = fileURLToPath(new URL('../bin/dalan.mjs', import.meta.url));
try {
  const home = path.join(scratch, 'chosen bridge');
  const otherHome = path.join(scratch, 'recorded bridge');
  const config = path.join(scratch, 'config');
  const ownBin = path.join(scratch, 'installed', 'bin', 'dalan.mjs');
  const target = path.join(home, 'current', 'bin', 'dalan.mjs');
  const otherTarget = path.join(otherHome, 'current', 'bin', 'dalan.mjs');
  for (const file of [target, otherTarget, ownBin]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '// synthetic entry, never executed\n');
  }
  for (const selected of [home, otherHome]) fs.mkdirSync(path.join(selected, '.config'));
  fs.mkdirSync(path.join(config, 'dalan'), { recursive: true });
  fs.writeFileSync(path.join(config, 'dalan', 'home'), otherHome + '\n');
  const local = { HOME: scratch, XDG_CONFIG_HOME: config };
  const env = { ...local, DALAN_HOME: home };
  assert.equal(followTarget({ ownBin, env,
    argv: ['status', '--', '--home', "the owner's local check"] }),
  fs.realpathSync(target), 'positional --home must not prevent following current');
  assert.equal(followTarget({ ownBin, env: local, argv: ['status'] }), fs.realpathSync(otherTarget));
  assert.equal(followTarget({ ownBin, env, argv: ['--home', home, 'status'] }), fs.realpathSync(target),
    'explicit --home equal to the selected home still follows current');
  assert.equal(followTarget({ ownBin, env: local, argv: [`--home=${otherHome}`, 'status'] }), fs.realpathSync(otherTarget),
    'explicit --home equal to the default home still follows current');

  // The chosen pointer exists but has no entry. A healthy package in another recorded home must not be used.
  fs.unlinkSync(target);
  const unavailable = [];
  for (const argv of [['status'], ['submit', '--dry-run']]) {
    assert.throws(() => followTarget({ ownBin, env, argv }), error => {
      assert.equal(error.code, 'DALAN_CURRENT_UNAVAILABLE');
      unavailable.push({ message: error.message, target });
      return true;
    });
  }
  for (const argv of [['--version'], ['--help'], ['status', '--help'], ['doctor', '--readiness'], ['--json', 'doctor'], ['service', '--help'], ['setup', '--help']]) {
    assert.equal(followTarget({ ownBin, env, argv }), null, `broken current must leave ${argv.join(' ')} usable`);
  }
  // -v and --version identify the package only in command position; elsewhere they are ordinary arguments.
  for (const argv of [['submit', 'job', '-v'], ['submit', '--version'], ['status', 'x', '-v']]) {
    assert.throws(() => followTarget({ ownBin, env, argv }), { code: 'DALAN_CURRENT_UNAVAILABLE' }, `${argv.join(' ')} is not a repair command`);
  }
  assert.throws(() => followTarget({ ownBin, env, argv: ['nonesuch', '--help'] }), { code: 'DALAN_CURRENT_UNAVAILABLE' },
    'a help request that does not resolve is not a repair command');
  assert.equal(followTarget({ ownBin, env, argv: ['--home', home, '-v'] }), null, '-v after --home is still in command position');
  assert.equal(followTarget({ ownBin, env,
    argv: ['status', '--home', "the owner's local check"] }),
  null, 'explicit --home keeps the installed package');
  assert.equal(followTarget({ ownBin, env, argv: ['--home=/x', 'status'] }),
    null, 'explicit --home= keeps the installed package');
  assert.equal(followTarget({ ownBin, env: { ...env, DALAN_NO_FOLLOW: '1' },
    argv: ['submit', '--dry-run'] }),
  null, 'explicit DALAN_NO_FOLLOW is still honored for a deliberate operator decision');
  assert.equal(followTarget({ ownBin, env: { ...env, DALAN_FOLLOWED: '1' }, argv: ['status'] }), null);

  // The actual CLI sees only this disposable home. A regression cannot talk to a bridge, provider or child service.
  const guard = path.join(scratch, 'offline-guard.mjs');
  fs.writeFileSync(guard, `
    import net from 'node:net';
    import cp from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    const refuse = () => { throw new Error('fixture attempted an external action'); };
    globalThis.fetch = refuse;
    net.connect = net.createConnection = net.Socket.prototype.connect = refuse;
    cp.spawn = cp.spawnSync = cp.execFile = cp.execFileSync = refuse;
    syncBuiltinESMExports();
  `);
  const run = (argv, selected = env) => spawnSync(process.execPath, ['--import', guard, cli, ...argv],
    { env: selected, cwd: scratch, encoding: 'utf8', timeout: 10000 });
  const blockedStatus = run(['status']);
  assert.equal(blockedStatus.status, 1, blockedStatus.stderr);
  assert.equal(blockedStatus.stdout, '');
  unavailable.push({ message: blockedStatus.stderr, target });

  // Break the default pointer too, without setting DALAN_HOME.
  fs.unlinkSync(otherTarget);
  const blockedSubmit = run(['submit', '--dry-run'], local);
  assert.equal(blockedSubmit.status, 1, blockedSubmit.stderr);
  assert.equal(blockedSubmit.stdout, '');
  unavailable.push({ message: blockedSubmit.stderr, target: otherTarget });

  const doctor = run(['doctor', '--readiness', '--json'], local);
  assert.equal(doctor.status, 0, doctor.stderr);
  assert.equal(JSON.parse(doctor.stdout).reason, 'installer-record-missing');
  assert.equal(JSON.parse(doctor.stdout).runtime, 'not-checked');
  const repair = run(['service', '--help']);
  assert.equal(repair.status, 0, repair.stderr);
  assert.match(repair.stdout, /dalan service/);
  const identify = run(['--version']);
  assert.equal(identify.status, 0, identify.stderr);
  assert.match(identify.stdout, /^\d+\.\d+\.\d+/u);

  for (const { message, target: expectedPath } of unavailable) {
    assert.match(message, /dalan doctor --readiness/);
    assert.match(message, /dalan service --help/);
    assert(message.includes(JSON.stringify(expectedPath)), 'the diagnosis names the exact selected current CLI');
    assert.doesNotMatch(message, /DALAN_NO_FOLLOW|attempted an external action/);
  }

  // A dangling pointer is different from no recorded current pointer at all.
  fs.renameSync(path.join(home, 'current'), path.join(home, 'parked'));
  fs.symlinkSync(path.join(home, 'absent-version'), path.join(home, 'current'), 'dir');
  assert.throws(() => followTarget({ ownBin, env, argv: ['status'] }), { code: 'DALAN_CURRENT_UNAVAILABLE' });
  fs.unlinkSync(path.join(home, 'current'));
  assert.equal(followTarget({ ownBin, env, argv: ['status'] }), null);

  // A signal sent to the parent pid alone must reach the real CLI (R-092). Standard streams are pipes, as under a supervisor.
  const logFile = path.join(scratch, 'child-signals.log');
  const childEntry = path.join(scratch, 'signal-child.mjs');
  fs.writeFileSync(childEntry, `
    import fs from 'node:fs';
    for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => { fs.appendFileSync(${JSON.stringify(logFile)}, s + '\\n'); if (s !== 'SIGHUP') process.exit(0); });
    fs.writeFileSync(${JSON.stringify(logFile + '.ready')}, 'ready');
    setInterval(() => {}, 1000);
  `);
  const parentEntry = path.join(scratch, 'signal-parent.mjs');
  fs.writeFileSync(parentEntry, `
    import { handOver } from ${JSON.stringify(new URL('../src/follow-current.mjs', import.meta.url).href)};
    handOver(${JSON.stringify(childEntry)}, { argv: [], env: process.env });
  `);
  const waitFor = async (check, what) => { for (let i = 0; i < 200; i++) { if (check()) return; await new Promise(r => setTimeout(r, 50)); } assert.fail(what); };
  for (const signal of ['SIGHUP', 'SIGTERM', 'SIGINT']) {
    fs.rmSync(logFile, { force: true }); fs.rmSync(logFile + '.ready', { force: true });
    const parent = spawn(process.execPath, [parentEntry], { stdio: 'pipe' });
    const exited = new Promise(resolve => parent.on('exit', (code, sig) => resolve({ code, sig })));
    await waitFor(() => fs.existsSync(logFile + '.ready'), 'child started');
    parent.kill(signal);
    await waitFor(() => fs.existsSync(logFile) && fs.readFileSync(logFile, 'utf8').includes(signal), `${signal} reached the child`);
    if (signal === 'SIGHUP') { parent.kill('SIGTERM'); }
    await exited;
    assert.equal(fs.readFileSync(logFile, 'utf8').split('\n').filter(l => l === signal).length, 1, `${signal} is delivered to the child once`);
  }
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
}
console.log('follow-current tests passed');
