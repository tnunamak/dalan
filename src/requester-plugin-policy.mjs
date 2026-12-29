// Compare the generated formats, never a summary supplied by the new release. Unknown changes need a decision.
// Keep arguments, commands and environment values out of status and the update journal.
import { isDeepStrictEqual as same } from 'node:util';
import { readYaml } from './strict-yaml.mjs';

const check=condition=>{if(!condition) throw Error('unknown plugin format');};
const object=value=>{check(value&&typeof value==='object'&&!Array.isArray(value));return value;};
const names=value=>{check(Array.isArray(value)&&value.every(name=>typeof name==='string'&&name.length));return value;};
const label=name=>/^[\w.-]{1,100}$/.test(name)?' '+name:'';
function additions(old,next) {
  const prior=new Set(names(old));
  return names(next).filter(name=>!prior.has(name));
}

function hooks(doc) {
  const {description,hooks,...other}=object(doc);
  check(!Object.keys(other).length);
  const rows=[];
  for(const [event,groups] of Object.entries(object(hooks))) {
    check(Array.isArray(groups));
    for(const {hooks:actions,...group} of groups) {
      check(Array.isArray(actions));
      for(const action of actions) {
        check(action.type==='command'&&typeof action.command==='string');
        rows.push({event,group,action});
      }
    }
  }
  return rows;
}
function servers(doc) {
  const {mcpServers,...rest}=object(doc);
  check(!Object.keys(rest).length);
  return object(mcpServers);
}
function serverChanges(old,next,changes) {
  for(const [name,server] of Object.entries(next)) {
    const reason='a new or changed MCP server'+label(name);
    if(!Object.hasOwn(old,name)) {changes.add(reason);continue;}
    const details=value=>{
      const {env={},env_vars=[],enabled_tools,...launch}=object(value);
      check(typeof launch.command==='string');
      const {DALAN_PLUGIN_TOOLS,...vars}=object(env);
      return {launch,vars,pass:names(env_vars),tools:enabled_tools,pin:DALAN_PLUGIN_TOOLS?.split(',')};
    };
    const a=details(old[name]), b=details(server);
    if(!same(a.launch,b.launch)) changes.add(reason);
    const pass=additions(a.pass,b.pass), keys=new Set([...pass,...Object.keys(a.vars),...Object.keys(b.vars)]);
    for(const key of keys) if(pass.includes(key)||!Object.hasOwn(a.vars,key)||a.vars[key]!==b.vars[key])
      changes.add('a new or changed MCP environment variable'+label(key));
    for(const field of ['tools','pin']) {
      if(a[field]===undefined&&b[field]===undefined) continue;
      if(!a[field]||!b[field]) {changes.add('a changed tool list for'+label(name));continue;}
      for(const tool of additions(a[field],b[field])) changes.add('a new tool'+label(tool));
    }
  }
}
function frontMatter(text) {
  const {docs}=readYaml(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)?.[1]);
  check(docs?.length===1&&docs[0] instanceof Map);
  const {description,tools,'allowed-tools':allowed,...rest}=Object.fromEntries(docs[0]);
  check(typeof rest.name==='string');
  const list=value=>typeof value==='string'?value.split(',').map(s=>s.trim()):value;
  return {rest,tools:list(tools),allowed:list(allowed)};
}
// The generated agent is a short TOML header followed by exactly one final multiline instruction.
function agentHeader(text) {
  const match=/^name = "(\w+)"\ndescription = "[^"\\\n]*"\nsandbox_mode = "([\w-]+)"\ndeveloper_instructions = """\n((?:(?!""")[^\\])*)"""\n?$/.exec(text);
  check(match);
  return match.slice(1,3);
}

export const uncertainPlugin='a plugin change Dalan could not verify';
export function pluginChange(before,after) {
  const changes=new Set();
  try {
    for(const [file,text] of Object.entries(after)) {
      const old=before[file];
      if(old===undefined) {changes.add('a new plugin file '+file);continue;}
      if(file.endsWith('/hooks/hooks.json')) {
        const prior=hooks(JSON.parse(old));
        for(const row of hooks(JSON.parse(text))) {
          const i=prior.findIndex(item=>same(item,row));
          if(i<0) changes.add('a new or changed hook for'+label(row.event));
          else prior.splice(i,1);
        }
      } else if(file.endsWith('/.mcp.json')) {
        serverChanges(servers(JSON.parse(old)),servers(JSON.parse(text)),changes);
      } else if(file.endsWith('/plugin.json')) {
        const manifest=body=>{
          const {description,version,...rest}=object(JSON.parse(body));
          check(rest.name==='dalan'&&typeof version==='string');
          return rest;
        };
        if(!same(manifest(old),manifest(text))) changes.add('a change to plugin permissions or settings in '+file);
      } else if(file.endsWith('.md')&&/\/(agents|skills)\//.test(file)) {
        const a=frontMatter(old), b=frontMatter(text);
        if(!same(a.rest,b.rest)) changes.add('changed permissions or settings in '+file);
        for(const key of ['tools','allowed']) {
          if(a[key]===undefined&&b[key]===undefined) continue;
          if(!a[key]||!b[key]) {changes.add('a changed tool list in '+file);continue;}
          for(const tool of additions(a[key],b[key])) changes.add('a new tool'+label(tool)+' in '+file);
        }
      } else if(file==='codex/.codex/agents/dalan.toml') {
        if(!same(agentHeader(old),agentHeader(text))) changes.add('changed Codex agent permissions');
      } else if(!['claude/session-start-inbox.mjs','claude/user-prompt-present.mjs'].includes(file)&&text!==old)
        changes.add('changed plugin settings in '+file);
    }
    // Removing a file can also remove a restriction or turn automatic discovery back on.
    if(Object.keys(before).some(file=>!Object.hasOwn(after,file))) changes.add(uncertainPlugin);
  } catch { changes.add(uncertainPlugin); }
  if(changes.size>6) return [...changes].slice(0,6).join(', ')+` and ${changes.size-6} more changes`;
  return [...changes].join(', ')||null;
}
