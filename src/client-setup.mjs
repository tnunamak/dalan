// `dalan client-config CLIENT`: print or write the MCP config entry that registers Dalan with a local MCP client,
// following the client's capability profile. Writing merges one `dalan` server key into the client's config file and
// never touches the user's other servers: an unreadable or malformed file is refused, not overwritten, and an existing
// `dalan` key is the only key replaced. Nothing here needs a running bridge or a bridge home.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { capabilityFacts, profileFor, serverEntry, toolFit, windsurfConfigPath } from './client-profiles.mjs';

const USAGE = 'usage: dalan client-config CLIENT [--write] [--path FILE] [--json]\nCLIENT is one of: windsurf';

export function parseClientConfigArgs(argv) {
  const out = { client: null, write: false, json: false, path: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--write') out.write = true;
    else if (arg === '--json') out.json = true;
    else if (arg === '--path') { out.path = argv[++i]; if (!out.path) throw new Error('--path needs a file'); }
    else if (arg.startsWith('--path=')) out.path = arg.slice('--path='.length) || (() => { throw new Error('--path needs a file'); })();
    else if (arg.startsWith('--')) throw new Error(`unknown option ${JSON.stringify(arg)}; ${USAGE}`);
    else if (out.client === null) out.client = arg;
    else throw new Error(`unexpected argument ${JSON.stringify(arg)}; ${USAGE}`);
  }
  return out;
}

// Read the client's config file, or return an empty document for a file that does not exist yet.
// Any file that exists but is not a JSON object with an object `mcpServers` map is refused.
export function readConfigDocument(file) {
  if (!fs.existsSync(file)) return { mcpServers: {} };
  let parsed;
  try { parsed = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { throw new Error(`${file} is not valid JSON; fix it or pass --path for another file, then run this again`); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`${file} does not contain a JSON object`);
  if (parsed.mcpServers === undefined) parsed.mcpServers = {};
  if (!parsed.mcpServers || typeof parsed.mcpServers !== 'object' || Array.isArray(parsed.mcpServers))
    throw new Error(`${file} has an "mcpServers" value that is not an object`);
  return parsed;
}

function writeConfigDocument(file, document) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const body = `${JSON.stringify(document, null, 2)}\n`;
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, body, { mode: 0o600 });
  try { fs.renameSync(temporary, file); }
  catch (error) { fs.rmSync(temporary, { force: true }); throw error; }
}

export async function clientConfigMain({ argv = [], out = process.stdout, err = process.stderr, home = os.homedir() } = {}) {
  let options;
  try { options = parseClientConfigArgs(argv); }
  catch (error) { err.write(`dalan: ${error.message}\n`); return 2; }
  const profile = profileFor(options.client);
  if (!profile) {
    const named = options.client ? JSON.stringify(options.client) : '(missing)';
    err.write(`dalan: unknown client ${named}; ${USAGE}\n`);
    return 1;
  }
  const entry = serverEntry();
  if (options.write) {
    const file = options.path ? path.resolve(options.path) : profile.config.filePath(home);
    const document = readConfigDocument(file);
    const previous = Object.hasOwn(document.mcpServers, profile.serverKey) ? document.mcpServers[profile.serverKey] : undefined;
    const action = previous === undefined ? 'added'
      : JSON.stringify(previous) === JSON.stringify(entry) ? 'unchanged' : 'replaced';
    document.mcpServers[profile.serverKey] = entry;
    writeConfigDocument(file, document);
    if (options.json) { out.write(`${JSON.stringify({ client: profile.id, path: file, action, entry })}\n`); return 0; }
    err.write(`dalan: ${action} the "${profile.serverKey}" server in ${file}; the other ${Math.max(0, Object.keys(document.mcpServers).length - 1)} server(s) are untouched. Restart ${profile.name} to load it.\n`);
    return 0;
  }
  if (options.json) {
    const { advertisedTools } = await import('./mcp-stdio.mjs');
    const fit = toolFit(profile, { toolCount: advertisedTools.length });
    out.write(`${JSON.stringify({ client: profile.id, name: profile.name, configPath: profile.config.filePath(home), serverKey: profile.serverKey, entry: { [profile.serverKey]: entry }, features: profile.features, toolLimit: profile.toolLimit, toolCount: advertisedTools.length, toolFit: fit })}\n`);
    return 0;
  }
  const file = options.path ? path.resolve(options.path) : profile.config.filePath(home);
  out.write(`# ${profile.name}: merge this server into the "mcpServers" map of ${file}\n`);
  out.write(`${JSON.stringify({ mcpServers: { [profile.serverKey]: entry } }, null, 2)}\n`);
  out.write(`# Keep the servers already in that file; add only this key. For a \`dalan try\` bridge instead of a service,\n`);
  out.write(`# add "env": { "DALAN_HOME": "<the home the running bridge prints>" } to the entry.\n`);
  out.write('# To merge it for me: dalan client-config windsurf --write\n');
  for (const [label, fact] of capabilityFacts(profile)) out.write(`# ${label}: ${fact}\n`);
  return 0;
}

export async function main(argv) {
  return clientConfigMain({ argv });
}

export { windsurfConfigPath };