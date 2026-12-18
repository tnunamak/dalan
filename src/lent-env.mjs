// Lent-run environments: named, owner-side facts a command runs with (variables, secret env files, PATH, limits). A command tool
// names an environment and never carries a value. The file is lent-exec.json next to checks.json. Secret values (from env_files)
// are masked in everything a worker reads back: exact byte match, at least 8 bytes, matched over a window that overlaps the
// previous chunk so a value split across two chunks is still masked.
import fs from 'node:fs';
import os from 'node:os';
import { createHash } from 'node:crypto';

export class LentError extends Error {
  constructor(code, message) { super(message ?? code); this.name = 'LentError'; this.code = code; }
}
export const ENV_NAME = /^[a-z][a-z0-9_-]{0,31}$/;
export const RESOURCE_NAME = /^[a-z][a-z0-9_-]{0,63}$/;
const VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
// systemd-run takes each value for the unit from its own environment (src/lent-run.mjs systemdRunInvocation), so a lent
// variable with one of these names would also change where systemd-run itself connects or how it starts. Refused up front.
export const reservedEnvName = name => /^(XDG_RUNTIME_DIR|DBUS_[A-Z0-9_]*|SYSTEMD_[A-Z0-9_]*|NOTIFY_SOCKET|LISTEN_(FDS|PID|FDNAMES))$/.test(name);
export const SECRET_MIN_BYTES = 8;
const GIB = 1024 ** 3;
// Generous values for a lent run; nice 10 keeps the owner's machine usable.
export const DEFAULT_LIMITS = Object.freeze({ wall_ms: 4 * 3600_000, memory_bytes: 8 * GIB, tasks: 2048, cpu_weight: 100, nice: 10 });
// Isolation defaults to today's behavior: the owner's home is visible and the network is on. An owner opts a lent
// environment into hiding home and/or cutting the network; lent-run maps the choice to systemd-run properties.
export const DEFAULT_ISOLATION = Object.freeze({ home: 'visible', network: 'on' });
const ISOLATION_VALUES = { home: ['hidden', 'visible'], network: ['on', 'off'] };
const LIMIT_RANGES = { wall_ms: [1000, 24 * 3600_000], memory_bytes: [64 * 1024 ** 2, 256 * GIB], tasks: [1, 65536], cpu_weight: [1, 10000], nice: [-20, 19] };

const readJson = file => {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return null; throw new LentError('lent_exec_unreadable', `cannot read ${file}: ${error.code ?? error.message}`); }
  try { return { value: JSON.parse(text), text }; }
  catch (error) { throw new LentError('lent_exec_invalid', `${file} is not valid JSON: ${error.message}`); }
};

function parseDotenv(text) {
  const out = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (!match) continue;
    let value = match[2].trim();
    if (value.length >= 2 && ((value[0] === '"' && value.at(-1) === '"') || (value[0] === "'" && value.at(-1) === "'"))) value = value.slice(1, -1);
    out[match[1]] = value;
  }
  return out;
}

function checkEnvironment(name, spec) {
  const bad = message => { throw new LentError('lent_exec_invalid', `environment "${name}": ${message}`); };
  if (!ENV_NAME.test(name)) bad('name must match [a-z][a-z0-9_-]{0,31}');
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) bad('must be an object');
  for (const key of Object.keys(spec)) if (!['variables', 'env_files', 'path', 'limits', 'isolation'].includes(key)) bad(`unknown key "${key.slice(0, 40)}"`);
  for (const [key, value] of Object.entries(spec.variables ?? {})) if (!VAR_NAME.test(key) || typeof value !== 'string') bad('variables must map names to strings');
  for (const key of Object.keys(spec.variables ?? {})) if (reservedEnvName(key)) bad(`variable ${key} is reserved for the service manager and cannot be lent`);
  if (spec.env_files !== undefined && (!Array.isArray(spec.env_files) || spec.env_files.some(f => typeof f !== 'string' || !f.startsWith('/')))) bad('env_files must be absolute paths');
  if (spec.path !== undefined && typeof spec.path !== 'string') bad('path must be a string');
  if (spec.isolation !== undefined) {
    if (!spec.isolation || typeof spec.isolation !== 'object' || Array.isArray(spec.isolation)) bad('isolation must be an object');
    for (const [key, value] of Object.entries(spec.isolation)) {
      const allowed = ISOLATION_VALUES[key];
      if (!allowed) bad(`unknown isolation key "${key.slice(0, 40)}"`);
      if (!allowed.includes(value)) bad(`isolation ${key} must be one of ${allowed.join(', ')}`);
    }
  }
  for (const [key, value] of Object.entries(spec.limits ?? {})) {
    const range = LIMIT_RANGES[key];
    if (!range) bad(`unknown limit "${key.slice(0, 40)}"`);
    if (!Number.isInteger(value) || value < range[0] || value > range[1]) bad(`limit ${key} must be an integer from ${range[0]} to ${range[1]}`);
  }
}

// Loads the owner's file. A missing file is valid: `default` exists with the shipped limits. Returns a loader whose
// environment() is read from disk each time, so an edit is seen by the next run and the version records which one a run used.
// The account's home from the password database, so lent runs keep the real home when the bridge runs with another
// HOME. An account without a password entry (a sandboxed or container user) falls back to HOME instead of stopping startup.
function accountHome() {
  try { return os.userInfo().homedir; } catch { return os.homedir(); }
}

export function createLentEnvironments({ file, home = accountHome() } = {}) {
  const load = () => {
    const parsed = file ? readJson(file) : null;
    const document = parsed?.value ?? {};
    if (!document || typeof document !== 'object' || Array.isArray(document)) throw new LentError('lent_exec_invalid', 'lent-exec.json must be an object');
    for (const key of Object.keys(document)) if (!['environments', 'resources'].includes(key)) throw new LentError('lent_exec_invalid', `unknown top-level key "${key.slice(0, 40)}"`);
    const environments = document.environments ?? {};
    if (typeof environments !== 'object' || Array.isArray(environments)) throw new LentError('lent_exec_invalid', 'environments must be an object');
    for (const [name, spec] of Object.entries(environments)) checkEnvironment(name, spec);
    const resources = document.resources ?? [];
    if (!Array.isArray(resources) || resources.some(r => typeof r !== 'string' || !RESOURCE_NAME.test(r))) throw new LentError('lent_exec_invalid', 'resources must be a list of names');
    return { environments, resources: new Set(resources), text: parsed?.text ?? '' };
  };
  const secretFile = path => {
    const stat = fs.statSync(path);
    if (stat.mode & 0o077) throw new LentError('env_file_mode', `env file ${path} must not be readable by group or others (chmod 600)`);
    return parseDotenv(fs.readFileSync(path, 'utf8'));
  };
  function environment(name = 'default') {
    const { environments } = load();
    const spec = environments[name] ?? (name === 'default' ? {} : null);
    if (!spec) throw new LentError('environment_unknown', `environment "${String(name).slice(0, 40)}" is not defined by the owner`);
    const secrets = {};
    for (const path of spec.env_files ?? []) {
      try { Object.assign(secrets, secretFile(path)); }
      catch (error) { if (error instanceof LentError) throw error; throw new LentError('env_file_unreadable', `env file ${path} cannot be read: ${error.code ?? 'error'}`); }
    }
    const env = {
      PATH: spec.path ?? '/usr/local/bin:/usr/bin:/bin',
      ...(typeof home === 'string' && home.length > 0 ? { HOME: home } : {}),
      LANG: 'C.UTF-8',
      ...(spec.variables ?? {}), ...secrets,
    };
    for (const key of Object.keys(env)) if (reservedEnvName(key)) throw new LentError('lent_exec_invalid', `environment "${String(name).slice(0, 40)}": variable ${key.slice(0, 40)} is reserved for the service manager and cannot be lent`);
    const limits = { ...DEFAULT_LIMITS, ...(spec.limits ?? {}) };
    const isolation = { ...DEFAULT_ISOLATION, ...(spec.isolation ?? {}) };
    const secretValues = Object.values(secrets).filter(v => Buffer.byteLength(v) >= SECRET_MIN_BYTES);
    // Per environment: editing another environment or the resource list does not change this one's version; rotating its own secrets does.
    const version = createHash('sha256').update(JSON.stringify([name, spec, Object.entries(secrets).sort()])).digest('hex').slice(0, 16);
    return { name, version, env, limits, isolation, secretValues };
  }
  const hasEnvironment = name => { try { const { environments } = load(); return name === 'default' || Object.hasOwn(environments, name); } catch { return false; } };
  const hasResource = name => load().resources.has(name);
  return { environment, hasEnvironment, hasResource, load };
}

// Replaces every occurrence of a secret with '*' of the same byte length, so offsets in the masked bytes equal offsets in the log.
export function maskBuffer(buffer, secretValues) {
  if (!secretValues?.length) return buffer;
  let out = null;
  for (const secret of secretValues) {
    const needle = Buffer.from(secret);
    if (needle.length < SECRET_MIN_BYTES) continue;
    for (let at = buffer.indexOf(needle); at >= 0; at = buffer.indexOf(needle, at + needle.length)) {
      out ??= Buffer.from(buffer);
      out.fill(0x2a, at, at + needle.length);
    }
  }
  return out ?? buffer;
}
export const maxSecretBytes = secretValues => secretValues.reduce((max, s) => Math.max(max, Buffer.byteLength(s)), 0);

// Reads bytes [offset, offset+length) of a file with secrets masked. The read starts maxSecret-1 bytes earlier so a secret that
// straddles the start of the window is still seen whole, and a secret straddling the end is covered by reading that far past it.
export function readMasked(fd, offset, length, secretValues) {
  const overlap = Math.max(0, maxSecretBytes(secretValues) - 1);
  const start = Math.max(0, offset - overlap);
  const buffer = Buffer.alloc(length + 2 * overlap);
  const got = fs.readSync(fd, buffer, 0, buffer.length, start);
  const window = maskBuffer(buffer.subarray(0, got), secretValues);
  return window.subarray(offset - start, Math.min(got, offset - start + length));
}
