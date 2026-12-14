// Local same-home continuity for the installer. A matching observation is
// neither portable restore evidence nor proof of authority or readiness.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function serviceHomeDirectoryDigest(home, config) {
  if (!path.isAbsolute(home) || ![path.join(home, '.config', 'dalan'), path.join(home, '.config', 'dot-bridge')].includes(config) ||
      typeof process.getuid !== 'function') return null;
  try {
    const owner = BigInt(process.getuid());
    const root = fs.lstatSync(home, { bigint: true });
    const selected = fs.lstatSync(config, { bigint: true });
    if (!root.isDirectory() || !selected.isDirectory() || root.uid !== owner || selected.uid !== owner ||
        fs.realpathSync(home) !== home || fs.realpathSync(config) !== config) return null;
    const scope = ['dalan-install-home-v1', home, config, owner, root.dev, root.ino, selected.dev, selected.ino].map(String);
    return createHash('sha256').update(JSON.stringify(scope)).digest('hex');
  } catch {
    return null;
  }
}

export function matchesStoredServiceHome(receipt, observed) {
  return !Object.hasOwn(receipt, 'install_home_sha256') ||
    (observed !== null && receipt.install_home_sha256 === observed);
}
