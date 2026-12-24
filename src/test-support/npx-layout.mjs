import fs from 'node:fs';
import path from 'node:path';

// Model the actual package layout without invoking npm or fetching a package.
export function npxLayout(root, launcher) {
  const modules = path.join(root, '.npm', '_npx', '0a1b', 'node_modules');
  const bin = path.join(modules, '.bin');
  const packageDir = path.join(modules, '@tnunamak', 'dalan');
  const script = path.join(packageDir, 'bin', 'dalan.mjs');
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
  fs.copyFileSync(launcher, script);
  const repo = path.dirname(path.dirname(launcher));
  // The CLI loads sibling launchers and source modules relative to its installed location.
  // Copy the executable modules so import.meta also observes the cached package location.
  if (path.basename(launcher) === 'dalan.mjs' && fs.existsSync(path.join(repo, 'src'))) {
    fs.cpSync(path.dirname(launcher), path.dirname(script), { recursive: true });
    fs.cpSync(path.join(repo, 'src'), path.join(packageDir, 'src'), { recursive: true });
  }
  for (const name of ['package.json', 'node_modules', 'docs', 'packages', 'integrations', 'qualification', 'contracts', 'systemd', 'scripts']) {
    const source = path.join(repo, name);
    if (fs.existsSync(source)) fs.symlinkSync(source, path.join(packageDir, name));
  }
  fs.symlinkSync(script, path.join(bin, 'dalan'));
  return { bin, script };
}
