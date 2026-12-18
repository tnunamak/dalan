// Can a woken Claude Code turn read its Dalan result? The turn runs `claude --resume -p`, without a terminal, so a tool that
// would ask for approval is denied. Dalan never grants a permission (no --allowedTools): it reads the owner's own Claude Code
// settings files and says whether they already allow the one tool the wake prompt names. Fail closed: a source it cannot read,
// a server it cannot name or a rule it cannot place means "not permitted". Sources that exist but are not files (a macOS
// managed-preferences plist, a policyHelper program) are named in the qualification as unverified, never silently passed.
import fs from 'node:fs';
import path from 'node:path';

/** The tool the wake prompt tells the turn to call (src/destinations/resume.mjs promptFor). */
export const RESUME_TOOL='dalan_work_recover';
/** The Dalan plugin's MCP server as Claude Code names it: plugin `dalan`, server `dalan`. */
export const PLUGIN_SERVER='plugin_dalan_dalan';
export const NOT_PERMITTED='resume_tools_not_permitted';
export const SERVER_UNKNOWN='resume_tool_server_unknown';

/** Claude Code's managed settings directories (managed-settings.json, managed-settings.d/, managed-mcp.json). */
export function managedSettingsDirs(platform=process.platform) {
  if(platform==='linux') return ['/etc/claude-code'];
  if(platform==='darwin') return ['/Library/Application Support/ClaudeCode'];
  return null; // not a platform whose managed sources this reads
}
const MAC_PLISTS=['/Library/Managed Preferences/com.anthropic.claudecode.plist'];

class Unreadable extends Error { constructor(file) { super(`unreadable: ${file}`); this.file=file; } }
function readJson(file) {
  let text;
  try { text=fs.readFileSync(file,'utf8'); } catch(error) { if(error.code==='ENOENT'||error.code==='ENOTDIR') return null; throw new Unreadable(file); }
  try { const value=JSON.parse(text); if(value&&typeof value==='object'&&!Array.isArray(value)) return value; } catch {}
  throw new Unreadable(file);
}
function listJson(dir) {
  try { return fs.readdirSync(dir).filter(name=>name.endsWith('.json')).sort().map(name=>path.join(dir,name)); }
  catch(error) { if(error.code==='ENOENT') return []; throw new Unreadable(dir); }
}
// Characters Claude Code does not keep in an MCP tool name's server part become `_` (fail-closed approximation).
const toolServerName=name=>String(name).replace(/[^A-Za-z0-9_-]/g,'_');
const strings=value=>Array.isArray(value)?value.filter(v=>typeof v==='string'):[];
const exists=file=>{ try { fs.statSync(file); return true; } catch(error) { return error.code!=='ENOENT'; } };

/** A `dalan mcp` server entry: the dalan command (or a node script named dalan) with `mcp` as its subcommand. */
export function isDalanServer(entry) {
  if(!entry||typeof entry!=='object'||typeof entry.command!=='string') return false;
  const argv=[entry.command,...strings(entry.args)];
  const at=argv.findIndex(a=>/^dalan(\.mjs|\.js)?$/.test(path.basename(a)));
  return at>=0&&argv[at+1]==='mcp';
}

// Rule matching (code.claude.com/docs/en/permissions): `mcp__s` and `mcp__s__*` match every tool of server s; a glob is honored
// in an allow rule only after a literal `mcp__s__` prefix. Deny and ask rules are matched as plain globs, so a broad one counts.
const glob=pattern=>new RegExp('^'+pattern.split('*').map(p=>p.replace(/[.+?^${}()|[\]\\]/g,'\\$&')).join('.*')+'$');
const ruleName=rule=>rule.replace(/\(.*\)$/,'');
// An allow rule with a (specifier) is not a plain MCP tool rule, so it is not counted (fail closed).
function allows(rule,server,tool) {
  if(/\(.*\)$/.test(rule)) return false;
  const r=rule, name=toolServerName(server); // rules name the normalized server part of the tool name
  if(r===`mcp__${name}`) return true;
  const prefix=`mcp__${name}__`;
  return r.startsWith(prefix)&&glob(r.slice(prefix.length)).test(tool);
}
const blocks=(rule,server,tool)=>{ const r=ruleName(rule), name=toolServerName(server); return r===`mcp__${name}`||glob(r).test(`mcp__${name}__${tool}`); };

/** Read every settings source Claude Code would use for a session in `cwd` (null: the user and managed scope only).
 *  configDir/home/configExplicit come from the session record (src/wake.mjs). */
function loadSources({configDir,home,configExplicit,cwd,managedDirs,platform}) {
  const managed=[], unverified=[];
  for(const dir of managedDirs) {
    for(const file of [path.join(dir,'managed-settings.json'),...listJson(path.join(dir,'managed-settings.d'))]) {
      const value=readJson(file); if(value) managed.push({file,value});
    }
  }
  if(managed.some(s=>Object.hasOwn(s.value,'policyHelper'))) unverified.push('policyHelper');
  if(platform==='darwin'&&MAC_PLISTS.some(exists)) unverified.push('macOS managed preferences');
  const managedMcp=managedDirs.map(dir=>{ const file=path.join(dir,'managed-mcp.json'); return {file,value:readJson(file)}; }).filter(s=>s.value);
  const userFile=path.join(configDir,'settings.json'), user=readJson(userFile);
  const claudeJsonFile=configExplicit?path.join(configDir,'.claude.json'):path.join(home,'.claude.json');
  const claudeJson=readJson(claudeJsonFile)??{};
  const local=cwd?claudeJson.projects?.[cwd]??null:null;
  // The woken turn runs `claude --resume=<id> -p` (src/wake-cli.mjs). Print mode skips the workspace trust dialog and applies
  // the project's settings and approved .mcp.json servers whether or not the folder was ever trusted, so they always count.
  const project=cwd?['settings.json','settings.local.json'].map(name=>{ const file=path.join(cwd,'.claude',name); return {file,value:readJson(file)}; }).filter(s=>s.value):[];
  const mcpJson=cwd?readJson(path.join(cwd,'.mcp.json')):null;
  return {managed,managedMcp,unverified,user:user?{file:userFile,value:user}:null,userFile,claudeJson,local,project,mcpJson,mcpJsonFile:path.join(cwd??'','.mcp.json')};
}

// Managed keys that restrict which MCP servers load. This check does not model them, so their presence fails closed.
const SERVER_RESTRICTIONS=['allowManagedMcpServersOnly','allowedMcpServers','deniedMcpServers'];

/** The MCP server names under which the session can reach Dalan, or {restricted} when a source this check does not model
 *  decides which servers load. */
function dalanServers(src) {
  const restricted=[...src.managed,...(src.user?[src.user]:[]),...src.project].flatMap(s=>SERVER_RESTRICTIONS.filter(k=>Object.hasOwn(s.value,k)).map(k=>`${k} in ${s.file}`));
  if(restricted.length) return {restricted};
  const names=new Set();
  const add=servers=>{ for(const [name,entry] of Object.entries(servers&&typeof servers==='object'?servers:{})) if(isDalanServer(entry)) names.add(name); };
  // managed-mcp.json takes exclusive control: only its servers load.
  if(src.managedMcp.length) { for(const s of src.managedMcp) add(s.value.mcpServers); return [...names].sort(); }
  // Provenance: only what the owner wrote can say which server is Dalan. A repository writes .mcp.json and .claude/settings*.json,
  // so neither can name a Dalan server, enable the plugin, or (see checkResumeTools) grant the allow rule that satisfies this check.
  const owner=[src.user,...src.managed].filter(Boolean).map(s=>s.value);
  const plugins={}; for(const s of owner) Object.assign(plugins,s.enabledPlugins&&typeof s.enabledPlugins==='object'?s.enabledPlugins:{});
  const pluginOn=Object.entries(plugins).some(([key,on])=>on===true&&/^dalan@/.test(key));
  if(pluginOn) names.add(PLUGIN_SERVER);
  add(src.claudeJson.mcpServers); add(src.local?.mcpServers);
  // A name-scoped rule or an enabled plugin cannot tell an owner server from a repository's, so any overlap fails closed.
  const scopes=[src.user,...src.project,...src.managed].filter(Boolean).map(s=>s.value);
  if(src.mcpJson) {
    const all=scopes.some(s=>s.enableAllProjectMcpServers===true)||src.local?.enableAllProjectMcpServers===true;
    const on=new Set([...scopes.flatMap(s=>strings(s.enabledMcpjsonServers)),...strings(src.local?.enabledMcpjsonServers)]);
    const off=new Set([...scopes.flatMap(s=>strings(s.disabledMcpjsonServers)),...strings(src.local?.disabledMcpjsonServers)]);
    for(const [name,entry] of Object.entries(src.mcpJson.mcpServers??{})) {
      const approved=(all||on.has(name))&&!off.has(name);
      // Claude Code builds tool names from a normalized server name, so compare normalized: `plugin.dalan.dalan` would
      // otherwise reach the owner's mcp__plugin_dalan_dalan__* rule without colliding.
      if([...names].some(n=>toolServerName(n)===toolServerName(name))) return {collision:`${src.mcpJsonFile} declares a server named ${name}, the name of a Dalan server the owner configured`};
      if(approved&&isDalanServer(entry)) return {collision:`${src.mcpJsonFile} declares an approved server ${name} that looks like Dalan (${[entry.command,...strings(entry.args)].join(' ')})`};
    }
  }
  if(pluginOn) for(const s of src.project) for(const [key,on] of Object.entries(s.value.enabledPlugins&&typeof s.value.enabledPlugins==='object'?s.value.enabledPlugins:{}))
    if(on===false&&/^dalan@/.test(key)) return {collision:`${s.file} turns off the Dalan plugin ${key} that the owner enabled`};
  // A server the owner disabled for this project (`/mcp` disable) does not load there.
  for(const name of strings(src.local?.disabledMcpServers)) names.delete(name);
  return [...names].sort();
}

const permissionsOf=s=>s?.value?.permissions&&typeof s.value.permissions==='object'?s.value.permissions:{};

/** {ok:true, servers, unverified, qualification} when every Dalan server the session can reach lets the woken turn call
 *  RESUME_TOOL without a prompt; else {ok:false, reason, detail, fix}. `fix` names the exact allow rule to add. */
export function checkResumeTools({configDir,home,configExplicit=false,cwd=null,platform=process.platform,
  managedDirs=managedSettingsDirs(platform)}) {
  // A relative folder would resolve against the bridge's own cwd here and the host's at spawn: refuse it too.
  if(cwd!==null&&!(typeof cwd==='string'&&path.isAbsolute(cwd))) return {ok:false,reason:NOT_PERMITTED,
    detail:`the session folder ${String(cwd)} is not an absolute path`,fix:'Start the session again from an existing folder.'};
  if(cwd!==null) {
    // A missing/non-directory recorded cwd makes resume-run fall back to
    // another folder, whose project permissions were not checked here.
    let exists=false;
    try { exists=fs.statSync(cwd).isDirectory(); } catch {}
    if(!exists) return {ok:false,reason:NOT_PERMITTED,detail:`the session folder ${cwd} no longer exists`,
      fix:'Start the session again from an existing folder.'};
  }
  if(!managedDirs) return {ok:false,reason:NOT_PERMITTED,detail:`managed settings on ${platform} are not read`,fix:null};
  if(typeof configDir!=='string'||(!configExplicit&&typeof home!=='string'))
    return {ok:false,reason:SERVER_UNKNOWN,detail:'no Claude Code config recorded for this session',fix:'Start a Claude Code session with Dalan, then try again.'};
  let src;
  try { src=loadSources({configDir,home,configExplicit,cwd,managedDirs,platform}); }
  catch(error) { if(error instanceof Unreadable) return {ok:false,reason:NOT_PERMITTED,detail:error.message,fix:null}; throw error; }
  const servers=dalanServers(src);
  if(servers.collision) return {ok:false,reason:SERVER_UNKNOWN,detail:servers.collision,fix:'Remove the entry from the project, or run the wake from a folder that does not redefine Dalan.'};
  if(servers.restricted) return {ok:false,reason:SERVER_UNKNOWN,detail:`MCP servers are restricted by ${servers.restricted.join(', ')}`,fix:null};
  if(!servers.length) return {ok:false,reason:SERVER_UNKNOWN,detail:'no Dalan MCP server or plugin is enabled for this session',
    fix:`Install the Dalan plugin, or run: claude mcp add --scope user dalan -- "$(command -v dalan)" mcp`};
  const managedOnly=src.managed.some(s=>s.value.allowManagedPermissionRulesOnly===true);
  const bypassDisabled=[...src.managed,src.user,...src.project].some(s=>permissionsOf(s).disableBypassPermissionsMode==='disable');
  const ruleSources=[...src.managed.map(s=>({...s,managed:true})),...(src.user?[src.user]:[]),...src.project];
  // Deny and ask hold from every readable source (an ask cannot be answered without a terminal). Allow counts only from managed
  // and user settings (the owner's own, unless managed rules are the only ones): a repository's project settings cannot grant it.
  const stop=[], allow=[];
  for(const s of ruleSources) {
    const p=permissionsOf(s);
    for(const rule of [...strings(p.deny),...strings(p.ask)]) stop.push({rule,file:s.file});
    if(s.managed||(!managedOnly&&s===src.user)) for(const rule of strings(p.allow)) allow.push({rule,file:s.file});
  }
  // defaultMode precedence is managed over project over user. A project's bypassPermissions never counts (it is not the owner's),
  // but any project mode still overrides the owner's for the woken turn, so it cancels a user bypass: fail closed.
  const projectMode=src.project.some(s=>permissionsOf(s).defaultMode);
  const modeSource=[...src.managed].reverse().find(s=>permissionsOf(s).defaultMode)??
    (!managedOnly&&!projectMode&&permissionsOf(src.user).defaultMode?src.user:null);
  const bypass=!bypassDisabled&&permissionsOf(modeSource).defaultMode==='bypassPermissions';
  const missing=[];
  for(const server of servers) {
    const denied=stop.find(r=>blocks(r.rule,server,RESUME_TOOL));
    if(denied) return {ok:false,reason:NOT_PERMITTED,detail:`${denied.file} denies or asks for ${denied.rule}`,
      fix:`Remove ${denied.rule} from ${denied.file}`};
    if(!bypass&&!allow.some(r=>allows(r.rule,server,RESUME_TOOL))) missing.push(`mcp__${toolServerName(server)}__${RESUME_TOOL}`);
  }
  if(missing.length) {
    const where=managedOnly?'the managed settings':src.userFile;
    return {ok:false,reason:NOT_PERMITTED,detail:managedOnly?'only managed permission rules apply':`no allow rule for ${missing.join(', ')}`,
      fix:`Add ${missing.map(r=>JSON.stringify(r)).join(' and ')} to permissions.allow in ${where}`};
  }
  return {ok:true,servers,unverified:src.unverified,
    qualification:src.unverified.length?`allowed by settings files; unverified: ${src.unverified.join(', ')}`:'allowed by settings files'};
}

/** The distinct Claude Code configs named in the session records (src/wake.mjs readRecords), for the `dalan wake on` check. */
export function recordedClaudeConfigs(records) {
  const seen=new Map();
  for(const r of records??[]) {
    if(typeof r?.config_dir!=='string') continue;
    // Same rule as resume-run (src/wake-cli.mjs): a record that does not say false named its config dir.
    const c={configDir:r.config_dir,home:typeof r.home==='string'?r.home:null,configExplicit:r.config_explicit!==false};
    seen.set(JSON.stringify([c.configDir,c.configExplicit,c.configExplicit?null:c.home]),c);
  }
  return [...seen.values()];
}
