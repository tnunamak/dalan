import fs from 'node:fs';
import path from 'node:path';
import { defaultPath } from './paths.mjs';
import { acquireUpdateLock } from './service-update-lock.mjs';
import { writeAtomic } from './as-files.mjs';
import { serviceInstallPlanDigest, installPlanBindingMatches } from './service-plan-binding.mjs';
import { serviceHomeDirectoryDigest, matchesStoredServiceHome } from './service-home-binding.mjs';
import { launchdLabels } from './service-launchd.mjs';
import { controlService } from './service-update-runtime.mjs';
import { setWorkspaceAllowed } from './workers.mjs';

const fail = message => { throw new Error(message); };

// Turn repository tools on or off for an installed service, keeping its home, workers, grants and jobs. The setting lives in four
// places that must agree: the service unit, the install receipt, the receipt's plan digest and each worker's profile. Every step is
// safe to repeat, so an interrupted run is finished by running the command again.
export async function setWorkspace({ home, enabled }, seams = {}) {
  const platform = seams.platform ?? process.platform;
  if (!['linux', 'darwin'].includes(platform)) fail('dalan service workspace needs Linux with a systemd user manager or macOS with launchd');
  if (typeof enabled !== 'boolean') fail('workspace requires on or off');
  home = path.resolve(home);
  if (fs.realpathSync(home) !== home) fail('service home must not use a symlink');
  const release = acquireUpdateLock(home);
  try {
    const config = defaultPath(home, '.config/dot-bridge');
    const receiptFile = path.join(config, 'service-install.json');
    const info = fs.lstatSync(receiptFile);
    if (!info.isFile() || info.isSymbolicLink() || (info.mode & 0o777) !== 0o600) fail('service receipt must be a private regular file');
    const receipt = JSON.parse(fs.readFileSync(receiptFile, 'utf8'));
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
    const pendingFile=path.join(config,'workspace-restart-pending.json');
    let pending;
    const marker=fs.lstatSync(pendingFile,{throwIfNoEntry:false});
    if(marker) {
      if(!marker.isFile()||marker.isSymbolicLink()||(marker.mode&0o777)!==0o600)
        fail('workspace restart record is not a private regular file');
      pending=JSON.parse(fs.readFileSync(pendingFile,'utf8'));
      if(pending?.version!==1||pending.home_scope!==observed||pending.unit!==receipt.unit||
        pending.platform!==platform||typeof pending.enabled!=='boolean')
        fail('workspace restart record does not match this service home');
    }
    const reconcile=!unitChanged&&receipt.enable_workspace===enabled&&!!pending;
    if (!unitChanged && receipt.enable_workspace === enabled && !pending) return { home, workspace: enabled, changed: false };
    // Keep the exact runtime obligation separate from the install receipt. A
    // successful file write is not proof the manager applied the new setting.
    if(!pending||pending.enabled!==enabled)
      writeAtomic(pendingFile,JSON.stringify({version:1,home_scope:observed,unit:receipt.unit,platform,enabled})+'\n');
    // Grant first, so a service that starts with the tools never has a worker that is refused for lack of a profile flag.
    const workers = enabled ? setWorkspaceAllowed(path.join(config, 'workers.json')) : { workers: [] };
    if (unitChanged) {
      const mode = fs.statSync(unitFile).mode & 0o777;
      if (mac) await (seams.control ?? controlService)(receipt, 'stop', seams.controlOptions);
      writeAtomic(unitFile, after, { mode });
    }
    const next = { ...receipt, enable_workspace: enabled };
    if (Object.hasOwn(next, 'install_plan_sha256')) next.install_plan_sha256 = serviceInstallPlanDigest(next) ?? fail('could not bind the changed install plan');
    writeAtomic(receiptFile, `${JSON.stringify(next, null, 2)}\n`);
    await (seams.control ?? controlService)(next, 'daemon-reload', seams.controlOptions);
    await (seams.control ?? controlService)(next, 'restart', seams.controlOptions);
    fs.unlinkSync(pendingFile);
    return { home, workspace: enabled, changed: true, ...(reconcile?{reconciled_restart:true}:{}), workers_granted: workers.workers };
  } finally { release(); }
}
