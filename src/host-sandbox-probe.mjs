// Starts bwrap the way a host check does, and says in the owner's words why it did not start. It only reads and runs a
// program that does nothing: it repairs nothing itself, and it never offers a repair that opens the sandbox to more than bwrap.
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';

const BWRAP = '/usr/bin/bwrap';
const PROFILE = '/etc/apparmor.d/bwrap';

// The isolation flags of host-budget-storage.py; scripts/host-sandbox-probe-test.mjs keeps the two alike.
export const sandboxArgv = (exists = fs.existsSync) => ['--unshare-user', '--unshare-pid', '--unshare-net', '--unshare-ipc', '--unshare-uts',
  '--unshare-cgroup', '--disable-userns', '--as-pid-1', '--die-with-parent', '--new-session',
  ...['/usr', '/lib', '/lib64'].filter(exists).flatMap(dir => ['--ro-bind', dir, dir]), '--symlink', 'usr/bin', '/bin',
  '--size', String(1024 * 1024), '--tmpfs', '/budget', '--proc', '/proc', '--', '/usr/bin/true'];

const readFile = file => { try { return fs.readFileSync(file, 'utf8'); } catch { return null; } };

function installCommand(release) {
  const ids = [...(release ?? '').matchAll(/^ID(?:_LIKE)?=(.*)$/gm)].flatMap(m => m[1].replace(/["']/g, '').split(/\s+/));
  if (ids.includes('debian') || ids.includes('ubuntu')) return 'sudo apt-get install -y bubblewrap';
  if (ids.includes('fedora') || ids.includes('rhel')) return 'sudo dnf install -y bubblewrap';
  if (ids.includes('arch')) return 'sudo pacman -S bubblewrap';
  return 'install the bubblewrap package with your package manager';
}

// null when the sandbox starts; otherwise the cause, followed by the commands that repair it where they are known.
export function sandboxRefusal({ run = (cmd, args) => spawnSync(cmd, args, { encoding: 'utf8', timeout: 10_000 }), exists = fs.existsSync, read = readFile } = {}) {
  if (!exists(BWRAP)) return `bubblewrap is not installed (${BWRAP} is missing). To repair:\n  ${installCommand(read('/etc/os-release'))}`;
  const probe = run(BWRAP, sandboxArgv(exists));
  if (probe.status === 0) return null;
  const said = String(probe.stderr ?? '').trim().split('\n')[0] || probe.error?.message || `exit ${probe.status ?? probe.signal}`;
  const cause = `the sandbox does not start (${said.slice(0, 200)})`;
  if (/Unknown option/.test(said)) return `${cause}. Dalan needs a newer bubblewrap (0.8 or later); upgrade it with your system's package manager.`;
  if (/Permission denied|Operation not permitted/.test(said) && read('/proc/sys/kernel/apparmor_restrict_unprivileged_userns')?.trim() === '1') {
    const why = `${cause}. AppArmor on this system does not let bwrap create a user namespace.`;
    if (exists(PROFILE)) return `${why} ${PROFILE} already exists: add the line "userns," inside its profile, then run:\n  sudo apparmor_parser -r ${PROFILE}`;
    return `${why} To allow it for bwrap only, run:\n` +
      `  printf 'abi <abi/4.0>,\\ninclude <tunables/global>\\nprofile bwrap ${BWRAP} flags=(unconfined) {\\n  userns,\\n}\\n' | sudo tee ${PROFILE}\n` +
      `  sudo apparmor_parser -r ${PROFILE}`;
  }
  return `${cause}. A container or a system policy may forbid user namespaces here.`;
}
