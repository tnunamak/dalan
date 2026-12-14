// Capability profiles for the MCP clients that run `dalan mcp` (OpenCode and any future client with its own config form).
//
// This layer decides nothing about trust: client-approval.mjs still owns pairing, and client-convenience.mjs still owns
// labels. A profile only records what its client supports, so setup can print the exact config entry and Dalan can say
// which features that client gets: native MCP Tasks vs plain tools, push vs wait, elicitation vs the questions tools.
// The runtime never trusts a profile: `dalan mcp` still negotiates from the capabilities the client declares on each
// frame, and this module only shapes what is printed. Unknown clients keep today's behavior; a profile that says a
// client lacks Tasks only swaps the delegation sentence, it never removes a tool.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const readJson = (name) => JSON.parse(fs.readFileSync(fileURLToPath(new URL(name, import.meta.url)), 'utf8'));
const CATALOG = readJson('./client-profiles.json');

const CAPABILITY_KEYS = ['delegate', 'nativeTasks', 'push', 'questions', 'hostTools', 'chaining', 'messaging'];
const QUESTION_MODES = ['tools', 'elicitation', 'owner-terminal'];
const isRealDate = (s) => { const d = new Date(`${s}T00:00:00Z`); return typeof s === 'string' && !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s; };

function validate(catalog) {
  const errors = [];
  if (catalog.schemaVersion !== 1) errors.push('schemaVersion must be 1');
  if (!Array.isArray(catalog.clients) || catalog.clients.length === 0) errors.push('clients must be a non-empty array');
  const ids = new Set();
  for (const c of catalog.clients ?? []) {
    const id = c.id ?? '(none)';
    if (typeof id !== 'string' || !/^[a-z][a-z0-9-]{1,63}$/.test(id)) errors.push(`${id}: bad id`);
    if (ids.has(id)) errors.push(`duplicate id ${id}`);
    ids.add(id);
    if (typeof c.name !== 'string' || !c.name) errors.push(`${id}: missing name`);
    if (!c.configFile || typeof c.configFile.name !== 'string' || typeof c.configFile.key !== 'string' || typeof c.configFile.globalRelPath !== 'string') errors.push(`${id}: incomplete configFile`);
    const caps = c.capabilities ?? {};
    for (const key of CAPABILITY_KEYS) {
      const value = caps[key];
      if (key === 'questions') { if (!QUESTION_MODES.includes(value)) errors.push(`${id}: questions must be one of ${QUESTION_MODES.join(', ')}`); }
      else if (typeof value !== 'boolean') errors.push(`${id}: ${key} must be a boolean`);
    }
    for (const key of Object.keys(caps)) if (!CAPABILITY_KEYS.includes(key)) errors.push(`${id}: unknown capability ${key}`);
    const entry = c.mcpEntry;
    if (!entry || !['local', 'remote'].includes(entry.type) || !Array.isArray(entry.command) || entry.command.length === 0 || !entry.command.every((part) => typeof part === 'string' && part) || entry.enabled !== true) errors.push(`${id}: mcpEntry must be an enabled local or remote entry with a command list`);
    if (!Array.isArray(c.featureNotes) || c.featureNotes.length === 0 || !c.featureNotes.every((note) => typeof note === 'string' && note)) errors.push(`${id}: featureNotes must be a non-empty string list`);
    if (!Array.isArray(c.setupHints) || c.setupHints.length === 0 || !c.setupHints.every((hint) => typeof hint === 'string' && hint)) errors.push(`${id}: setupHints must be a non-empty string list`);
    const evidence = c.evidence ?? {};
    if (typeof evidence.sourceUrl !== 'string' || !/^https:\/\//.test(evidence.sourceUrl)) errors.push(`${id}: evidence needs an https sourceUrl`);
    if (!isRealDate(evidence.checkedAt)) errors.push(`${id}: evidence needs an impossible-to-miss checkedAt date`);
    if (typeof evidence.runtimeTested !== 'boolean') errors.push(`${id}: evidence needs runtimeTested`);
  }
  return errors;
}

function deepFreeze(v) {
  if (v && typeof v === 'object') { Object.values(v).forEach(deepFreeze); Object.freeze(v); }
  return v;
}

const errors = validate(CATALOG);
if (errors.length) throw new Error(`invalid client profiles: ${errors[0]}`);
const clients = deepFreeze(structuredClone(CATALOG.clients));
const byId = new Map(clients.map((c) => [c.id, c]));

export function knownProfileIds() { return clients.map((c) => c.id); }

export function listProfiles() {
  return clients.map((c) => ({ id: c.id, name: c.name, capabilities: { ...c.capabilities } }));
}

export function profileFor(id) {
  return typeof id === 'string' ? byId.get(id) ?? null : null;
}

// The full setup description for one client: the config entry, its file, the capability record and the curated hints.
export function configEntryFor(id) {
  const c = profileFor(id);
  if (!c) return null;
  return {
    client: c.id, name: c.name, configFile: { ...c.configFile }, entry: structuredClone(c.mcpEntry),
    capabilities: { ...c.capabilities }, featureNotes: [...c.featureNotes], setupHints: [...c.setupHints],
  };
}

// The global OpenCode config: $XDG_CONFIG_HOME/opencode/opencode.json, else ~/.config/opencode/opencode.json.
export function defaultConfigPath(env = process.env) {
  const xdg = typeof env.XDG_CONFIG_HOME === 'string' ? env.XDG_CONFIG_HOME.trim() : '';
  const home = typeof env.HOME === 'string' && env.HOME.trim() ? env.HOME.trim() : os.homedir();
  return path.join(xdg || path.join(home, '.config'), 'opencode', 'opencode.json');
}

// Merges only the mcp.dalan key into the client's config file. Every other server and every other setting keeps its
// place; an existing dalan entry is the one key this replaces. The write is atomic and refuses, untouched, a file it
// cannot parse.
export function writeConfigEntry(id, { env = process.env, configPath } = {}) {
  const c = profileFor(id);
  if (!c) return null;
  const target = configPath ?? (id === 'opencode' ? defaultConfigPath(env) : null);
  if (!target) throw new Error(`no config path is known for client ${id}`);
  let existing = {};
  const existed = fs.existsSync(target);
  if (existed) {
    let parsed;
    try { parsed = JSON.parse(fs.readFileSync(target, 'utf8')); }
    catch { throw new Error(`${target} is not valid JSON; fix it, then run this again`); }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`${target} must contain a JSON object`);
    existing = parsed;
  }
  const mcp = existing.mcp ?? {};
  if (typeof mcp !== 'object' || Array.isArray(mcp)) throw new Error(`${target}: "mcp" must be a JSON object`);
  const next = { ...existing, mcp: { ...mcp, dalan: structuredClone(c.mcpEntry) } };
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temp = path.join(path.dirname(target), `.${path.basename(target)}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`);
  let fd;
  try {
    fd = fs.openSync(temp, 'wx', 0o600);
    fs.writeFileSync(fd, `${JSON.stringify(next, null, 2)}\n`);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(temp, target);
  } catch (error) {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
    try { fs.rmSync(temp, { force: true }); } catch {}
    throw error;
  }
  return { path: target, created: !existed };
}

const normalize = (value) => (typeof value === 'string' ? value.trim().toLowerCase() : '');
const TASKS_NOTE = 'Use dalan_delegate to follow a job as an MCP task when the client supports the Tasks extension.';
const WAIT_NOTE = 'This client does not follow MCP Tasks: queue jobs with dalan_submit, then read them with dalan_wait and dalan_result.';

// The delegation sentence for one clientInfo. A known profile without Tasks gets the plain-tools sentence; every other
// client, known or not, keeps the Tasks sentence, because the runtime only enables dalan_delegate when the client
// declares the extension on its own frames.
export function delegationNoteFor(clientInfo) {
  const name = normalize(clientInfo?.name);
  for (const c of clients) {
    if (name && (name === c.id || name === normalize(c.name))) return c.capabilities.nativeTasks ? TASKS_NOTE : WAIT_NOTE;
  }
  return TASKS_NOTE;
}