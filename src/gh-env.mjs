// A bridge home runs with HOME set to the home directory of the bridge, which has no GitHub CLI login.
// When the real user's gh config exists and nothing else tells gh where to look, point gh at it, so the
// credential stays where the user logged in and is never copied or passed on.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function ghEnv(env = process.env, userHome = () => os.userInfo().homedir) {
  const home = ghLoginHome(env, userHome);
  return home ? { ...env, GH_CONFIG_DIR: path.join(home, '.config', 'gh') } : env;
}

// The home of the real user when their gh login is the one to use, else null: a login chosen for the bridge comes first.
export function ghLoginHome(env = process.env, userHome = () => os.userInfo().homedir) {
  if (env.GH_TOKEN || env.GITHUB_TOKEN || env.GH_CONFIG_DIR || env.XDG_CONFIG_HOME) return null;
  let home;
  try { home = userHome(); } catch { return null; }
  if (!home || path.resolve(home) === path.resolve(env.HOME || '')) return null;
  if (env.HOME && fs.existsSync(path.join(env.HOME, '.config', 'gh', 'hosts.yml'))) return null;
  return fs.existsSync(path.join(home, '.config', 'gh', 'hosts.yml')) ? home : null;
}

// Every directory gh may read a login from, in the order ghEnv above consults them: GH_CONFIG_DIR,
// $XDG_CONFIG_HOME/gh, then ~/.config/gh of the bridge home and of the real user. This login is the
// publisher credential; host-credential-isolation.mjs keeps every one of these out of a host check.
export function ghConfigDirs(env = process.env, userHome = () => os.userInfo().homedir) {
  let home = null;
  try { home = userHome(); } catch {}
  return [env.GH_CONFIG_DIR, env.XDG_CONFIG_HOME && path.join(env.XDG_CONFIG_HOME, 'gh'),
    env.HOME && path.join(env.HOME, '.config', 'gh'), home && path.join(home, '.config', 'gh')]
    .filter(dir => typeof dir === 'string' && path.isAbsolute(dir));
}
