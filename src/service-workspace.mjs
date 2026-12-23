import fs from 'node:fs';
import path from 'node:path';
import { defaultPath } from './paths.mjs';
import { acquireUpdateLock } from './service-update-lock.mjs';
import { writeAtomic } from './as-files.mjs';
import { serviceInstallPlanDigest, installPlanBindingMatches } from './service-plan-binding.mjs';
import { serviceHomeDirectoryDigest, matchesStoredServiceHome } from './service-home-binding.mjs';
import { launchdLabels } from './service-launchd.mjs';
import { controlService } from './service-update-runtime.mjs';
import { adminSocketPath } from './admin-socket.mjs';
import { socketIsReady } from './service.mjs';
import { setWorkspaceAllowed } from './workers.mjs';

const fail = message => { throw new Error(message); };

// Turn repository tools on or off for an installed service, keeping its home, workers, grants and jobs. The setting lives in four
// places that must agree: the service unit, the install receipt, the receipt's plan digest and each worker's profile. Every step is
// safe to repeat. A run that fails puts back all that it set and starts the service as it was, so the next run sees the work left.
export async function setWorkspace({ home, enabled }, seams = {}) {
  const platform = seams.platform ?? process.platform;
  if (!['linux', 'darwin'].includes(platform)) fail('dalan service workspace needs Linux with a systemd user manager or macOS with launchd');
  if (typeof enabled !== 'boolean') fail('workspace requires on or off');
  home = path.resolve(home);
  if (!fs.lstatSync(path.join(defaultPath(home, '.config/dot-bridge'), 'service-install.json'), { throwIfNoEntry: false }))
    fail(`No Dalan service is installed in ${home}, so nothing was changed: a trial (dalan try) already has repository tools, and for a bridge that you start by hand, set DALAN_ENABLE_WORKSPACE=1 and "workspaceAllowed": true for the worker in workers.json, then start it again.`);
  if (fs.realpathSync(home) !== home) fail('service home must not use a symlink');
  const release = acquireUpdateLock(home);
  try {
    const config = defaultPath(home, '.config/dot-bridge');
    const receiptFile = path.join(config, 'service-install.json');
    const info = fs.lstatSync(receiptFile);
    if (!info.isFile() || info.isSymbolicLink() || (info.mode & 0o777) !== 0o600) fail('service receipt must be a private regular file');
    const receiptText = fs.readFileSync(receiptFile, 'utf8'), receipt = JSON.parse(receiptText);
    if (receipt.home !== home || !receipt.unit_dir || !receipt.node || typeof receipt.enable_workspace !== 'boolean') fail(`no Dalan service is installed for ${home}`);
    const observed = serviceHomeDirectoryDigest(home, config);
    if (!observed || !matchesStoredServiceHome(receipt, observed) || !installPlanBindingMatches(receipt)) fail('the service receipt no longer matches this home; refusing to change it');
    const mac = platform === 'darwin';
    const unitFile = path.join(receipt.unit_dir, mac ? `${launchdLabels(receipt.unit).service}.plist` : `${receipt.unit}.service`);
    const flag = enabled ? '1' : '0';
    const pattern = mac ? /(<key>DALAN_ENABLE_WORKSPACE<\/key>\s*<string>)[01](<\/string>)/ : /^(Environment=DALAN_ENABLE_WORKSPACE=)[01]$/m;
    const before = fs.readFileSync(unitFile, 'utf8');
    if (!pattern.test(before)) fail(`${unitFile} has no workspace setting; reinstall the service with the current release`);
    const after = before.replace(pattern, `$1${flag}${mac ? '$2' : ''}`);
    const unitChanged = after !== before;
    const same = !unitChanged && receipt.enable_workspace === enabled, unchanged = { home, workspace: enabled, changed: false };
    if (same && !enabled) return unchanged;
    // Grant first, so a service that starts with the tools never has a worker that is refused for lack of a profile flag.
    const workers = enabled ? setWorkspaceAllowed(path.join(config, 'workers.json')) : { workers: [] };
    // A worker that was added while the tools were on gets them now; the service reads that at its start.
    if (same && !workers.workers.length) return unchanged;
    const mode = fs.statSync(unitFile).mode & 0o777, control = (state, action) => (seams.control ?? controlService)(state, action, seams.controlOptions);
    try {
      if (unitChanged) {
        if (mac) await control(receipt, 'stop');
        writeAtomic(unitFile, after, { mode });
      }
      const next = { ...receipt, enable_workspace: enabled };
      if (Object.hasOwn(next, 'install_plan_sha256')) next.install_plan_sha256 = serviceInstallPlanDigest(next) ?? fail('could not bind the changed install plan');
      writeAtomic(receiptFile, `${JSON.stringify(next, null, 2)}\n`);
      await control(next, 'daemon-reload');
      await control(next, 'restart');
      // As the install does: the next command must find a service that answers.
      if (!await (seams.waitForSocket ?? socketIsReady)(adminSocketPath(defaultPath(home, '.local/share/dot-bridge')), seams.socketTimeoutMs ?? 30000))
        fail(`Dalan did not answer after the restart, so repository tools were not turned ${enabled ? 'on' : 'off'}. Look at: ${mac ? `tail ${path.join(home, 'logs', 'bridge.err.log')}` : `systemctl --user status ${receipt.unit}.service`}. Then run this command again.`);
    } catch (error) {
      // All that this run set goes back, so that the next run sees the whole of the work, and the service starts as it was.
      if (workers.workers.length) setWorkspaceAllowed(path.join(config, 'workers.json'), workers.workers);
      if (unitChanged) writeAtomic(unitFile, before, { mode });
      writeAtomic(receiptFile, receiptText);
      try { await control(receipt, 'daemon-reload'); await control(receipt, 'restart'); }
      catch { error.message += '. Dalan could not be started again, so it may be stopped. Run this command again.'; }
      throw error;
    }
    return { home, workspace: enabled, changed: true, workers_granted: workers.workers };
  } finally { release(); }
}
