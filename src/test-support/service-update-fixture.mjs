// A Linux service home with a legacy receipt and fake release, probe and control seams, for tests that drive updateService.
import fs from 'node:fs';
import path from 'node:path';

const release = { name: '@tnunamak/dalan', version: '0.7.0', dist: { integrity: 'sha512-test' } };
const catalogs = { codex: [{ name: 'ping', inputSchema: { type: 'object' } }] };

export function updateFixture(root, receiptExtra = {}) {
  const home = path.join(root, Math.random().toString(16).slice(2));
  const config = path.join(home, '.config', 'dot-bridge');
  fs.mkdirSync(config, { recursive: true, mode: 0o700 });
  const repo = path.join(home, 'versions', '0.6.0', 'node_modules', '@tnunamak', 'dalan');
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ version: '0.6.0' }));
  fs.symlinkSync(path.relative(home, repo), path.join(home, 'current'));
  const unitDir = path.join(home, 'units');
  fs.mkdirSync(unitDir, { recursive: true });
  const unit = path.join(unitDir, 'dalan-unit.service');
  fs.writeFileSync(unit, `WorkingDirectory=${repo}\nExecStart=${process.execPath} ${repo}/src/server.mjs\n`, { mode: 0o600 });
  const receiptFile = path.join(config, 'service-install.json');
  fs.writeFileSync(receiptFile, JSON.stringify({ schema_version: 1, home, unit: 'dalan-unit', workers: ['codex'], repo, node: process.execPath, unit_dir: unitDir, auto_update: true, ...receiptExtra }), { mode: 0o600 });
  fs.writeFileSync(path.join(config, 'workers.json'), JSON.stringify({ workers: { codex: { repos: [] } } }), { mode: 0o600 });
  const events = [];
  const seams = {
    latestRelease: async () => release,
    installRelease: async (_home, r) => { events.push('install'); const c = path.join(home, 'versions', r.version, 'node_modules', '@tnunamak', 'dalan'); fs.mkdirSync(c, { recursive: true }); fs.writeFileSync(path.join(c, 'package.json'), JSON.stringify({ name: '@tnunamak/dalan', version: r.version })); return c; },
    probeService: async h => ({ version: JSON.parse(fs.readFileSync(path.join(fs.realpathSync(path.join(h, 'current')), 'package.json'), 'utf8')).version, catalogs, schema_version: 83, issuer_generation: null, enable_workspace: false }),
    probeCandidate: async () => ({ version: '0.7.0', catalogs }),
    controlService: async (_receipt, action) => { events.push(action); },
  };
  return { home, repo, unit, unitDir, receiptFile, events, seams, receipt: () => JSON.parse(fs.readFileSync(receiptFile, 'utf8')) };
}
