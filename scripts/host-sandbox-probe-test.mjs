#!/usr/bin/env node
// Host checks are only "on" when the sandbox they run in really starts. When it does not, the owner gets the cause and the
// commands that repair it, and a job gets the sandbox's own error instead of "supervisor exited without a receipt".
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sandboxArgv, sandboxRefusal } from '../src/host-sandbox-probe.mjs';
import { supervisorFailure } from '../src/host-budget.mjs';
import { hostChecksStep } from '../src/checks-enable.mjs';
import { unitName } from '../src/service.mjs';

const failed = stderr => () => ({ status: 1, stderr });
const host = (files = {}) => ({ exists: file => file in files || file === '/usr/bin/bwrap', read: file => files[file] ?? null });
const ubuntu = { '/etc/os-release': 'ID=ubuntu\nID_LIKE=debian\n', '/proc/sys/kernel/apparmor_restrict_unprivileged_userns': '1\n' };

// The probe isolates as much as a real check does, so it cannot pass where a check fails.
const supervisor = fs.readFileSync(new URL('../src/host-budget-storage.py', import.meta.url), 'utf8');
const isolation = [...supervisor.matchAll(/'(--(?:unshare-[a-z]+|disable-userns|as-pid-1|die-with-parent|new-session|proc|size|tmpfs))'/g)].map(m => m[1]);
assert(isolation.includes('--unshare-net') && isolation.includes('--disable-userns'), 'the flags were found in the supervisor');
for (const flag of isolation) assert(sandboxArgv(() => true).includes(flag), `the probe passes ${flag}`);

assert.equal(sandboxRefusal({ ...host(), run: () => ({ status: 0, stderr: '' }) }), null);

const missing = sandboxRefusal({ exists: () => false, read: file => ubuntu[file] ?? null, run: () => assert.fail('nothing to start') });
assert.match(missing, /bubblewrap is not installed/);
assert.match(missing, /sudo apt-get install -y bubblewrap/);
assert.match(sandboxRefusal({ exists: () => false, read: () => 'ID=fedora\n', run: () => null }), /sudo dnf install -y bubblewrap/);

const blocked = sandboxRefusal({ ...host(ubuntu), run: failed('bwrap: setting up uid map: Permission denied\n') });
assert.match(blocked, /bwrap: setting up uid map: Permission denied/);
assert.match(blocked, /AppArmor/);
assert.match(blocked, /sudo tee \/etc\/apparmor\.d\/bwrap/);
assert.match(blocked, /sudo apparmor_parser -r \/etc\/apparmor\.d\/bwrap/);
assert.doesNotMatch(blocked, /apparmor_restrict_unprivileged_userns=0|sysctl|chmod u\+s/, 'never the repair that opens user namespaces to every program');
// A profile that is already there is not overwritten.
const profiled = sandboxRefusal({ ...host({ ...ubuntu, '/etc/apparmor.d/bwrap': 'x' }), run: failed('bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted\n') });
assert.match(profiled, /\/etc\/apparmor\.d\/bwrap already exists/);
assert.doesNotMatch(profiled, /sudo tee/);

assert.match(sandboxRefusal({ ...host(), run: failed('bwrap: Unknown option --disable-userns\n') }), /newer bubblewrap/);
const other = sandboxRefusal({ ...host(), run: failed('bwrap: Creating new namespace failed: No space left on device\n') });
assert.match(other, /No space left on device/);
assert.doesNotMatch(other, /sudo/, 'no guessed repair');
console.log('PASS the sandbox probe names the cause and the repair');

// The real sandbox error reaches the job.
assert.equal(supervisorFailure(false, 'bwrap: setting up uid map: Permission denied\n'),
  'host preparation failed: the sandbox did not start (bwrap: setting up uid map: Permission denied); run dalan doctor for the repair');
assert.equal(supervisorFailure(false, 'Traceback\n'), 'host preparation failed: supervisor exited without a receipt');
assert.equal(supervisorFailure(true, ''), 'host preparation failed: invalid supervisor response');
console.log('PASS a sandbox that does not start says why in the job result');

// A sandbox that does not start is never reported as "on", and nothing is written for the service.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-probe-')), unitDir = path.join(home, 'units');
fs.mkdirSync(unitDir);
fs.writeFileSync(path.join(unitDir, `${unitName(home)}.service`), '[Service]\n');
const step = hostChecksStep({ platform: 'linux', home, unitDir, env: {}, prerequisites: () => blocked, run: () => assert.fail('no restart') });
assert.equal(step.state, 'prerequisites_missing');
assert.doesNotMatch(step.message, /host checks are on/);
assert.match(step.message, /sudo apparmor_parser/);
assert.deepEqual(fs.readdirSync(unitDir), [`${unitName(home)}.service`]);
fs.rmSync(home, { recursive: true, force: true });
console.log('PASS host checks are not turned on over a broken sandbox');
