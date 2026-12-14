// Zed settings presentation only; all client profiles live in the requester catalog.
import { homedir } from 'node:os';
import path from 'node:path';

export { requesterProfileMetadata as profileFor, listRequesterProfileMetadata as listProfiles } from './requester-client-profile.mjs';

const deepFreeze = value => {
  if (value && typeof value === 'object') { Object.values(value).forEach(deepFreeze); Object.freeze(value); }
  return value;
};

// The Zed "context_servers" value for Dalan. Zed starts a local server from `command` with
// `args` and an optional `env` object; a GUI app may not see the folder npm installs into, so
// setup passes the absolute Node executable and the absolute path of bin/dalan.mjs.
export function zedSettingsEntry({ command = 'dalan', args = ['mcp'], env = {} } = {}) {
  if (typeof command !== 'string' || command.length === 0) throw new Error('the Zed entry needs a command');
  if (!Array.isArray(args) || args.some(arg => typeof arg !== 'string')) throw new Error('the Zed entry needs string args');
  if (!env || typeof env !== 'object' || Array.isArray(env)) throw new Error('the Zed entry env must be an object');
  return deepFreeze({ command, args: [...args], env: { ...env } });
}

// The paste-ready settings block for one server id. Pure text; the caller shows it to the user.
export function renderZedSettings(id, entry) {
  if (typeof id !== 'string' || !/^[\w.-]{1,64}$/.test(id)) throw new Error('invalid server id');
  return JSON.stringify({ context_servers: { [id]: entry } }, null, 2);
}

// Merge one server into an existing Zed settings file without touching anything else. Every
// other top-level key and every other context server survives; only this id is replaced.
// Returns {ok:true,text,replaced} or {ok:false,error}; the caller decides whether to write.
export function mergeZedSettings(existingText, { id = 'dalan', entry } = {}) {
  const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  let settings = {};
  const text = String(existingText ?? '').trim();
  if (text) {
    try { settings = JSON.parse(text); }
    catch (error) { return { ok: false, error: `the settings file is not plain JSON (${error.message}); add the entry by hand` }; }
    if (!isObject(settings)) return { ok: false, error: 'the settings file is not a JSON object; add the entry by hand' };
  }
  const servers = settings.context_servers;
  if (servers !== undefined && !isObject(servers)) return { ok: false, error: '"context_servers" is not an object; add the entry by hand' };
  const replaced = servers !== undefined && Object.hasOwn(servers, id);
  const next = { ...settings, context_servers: { ...(servers ?? {}), [id]: structuredClone(entry) } };
  return { ok: true, text: `${JSON.stringify(next, null, 2)}\n`, replaced };
}

// Where Zed keeps its settings file: %APPDATA%/Zed on Windows, ~/.config/zed elsewhere.
// `env` and `platform` are injectable so tests never read the real home.
export function zedSettingsPath({ env = process.env, platform = process.platform } = {}) {
  if (platform === 'win32') {
    const appData = env.APPDATA ?? path.join(env.HOME ?? homedir(), 'AppData', 'Roaming');
    return path.join(appData, 'Zed', 'settings.json');
  }
  return path.join(env.HOME ?? homedir(), '.config', 'zed', 'settings.json');
}