// A Linux service-install sandbox with fake systemctl and Gozar, for tests that drive installService end to end.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultPath } from '../paths.mjs';
import { createFakeGozar } from './gozar-fake.mjs';

export const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
// A short root: the admin socket path must stay under the platform limit.
export const makeRoot = () => fs.mkdtempSync(path.join(fs.realpathSync(process.env.TMPDIR ?? path.join(os.homedir(), '.tmp')), 'wsm-'));

export function installBox(root, name, extra = {}) {
  const userHome = path.join(root, name);
  fs.mkdirSync(path.join(userHome, '.config'), { recursive: true, mode: 0o700 });
  const env = { PATH: process.env.PATH, HOME: userHome, XDG_CONFIG_HOME: path.join(userHome, '.config'), GOZAR_HOME: '/' };
  const calls = [];
  const spawn = (cmd, args) => { calls.push([cmd, ...args]); return { status: 0, stdout: args[1] === 'show' ? 'LoadState=loaded\nActiveState=inactive\n' : '', stderr: '' }; };
  const gozar = createFakeGozar({ providerIds: { cand_stable: 'qz-opaque-17' } });
  const ensure = gozar.ensureRoute;
  gozar.ensureRoute = async query => { const view = await ensure(query); return { ...view, verification: { ...(view.verification ?? {}), status: 'verified', method: 'challenge' } }; };
  const seams = { env, platform: 'linux', gozar, node: '/usr/bin/node', repo: REPO, spawn, waitForSocket: async () => true, freePort: async () => 8789, consent: async () => true, ...extra };
  const home = path.join(userHome, '.local/share/dalan-service');
  const options = (more = {}) => ({ home, auto: true, origin: null, port: null, target: null, lanPort: null, enableWorkspace: false, enableT3: false,
    workers: ['muse'], verifyCmd: null, route: 'work', autoUpdate: undefined, writeUnitsOnly: false, json: false, ...more });
  const receiptFile = path.join(defaultPath(home, '.config/dot-bridge'), 'service-install.json');
  return { userHome, env, seams, calls, home, options, receiptFile, unitDir: path.join(userHome, '.config/systemd/user'),
    receipt: () => JSON.parse(fs.readFileSync(receiptFile, 'utf8')) };
}
