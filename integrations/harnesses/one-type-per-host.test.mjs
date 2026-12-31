import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readdirSync,readFileSync,statSync,existsSync} from 'node:fs';
import {join,relative} from 'node:path';
import {claudeFiles} from './generate-claude.mjs';
import {portableFiles} from './generate-portable.mjs';
import {codexFiles} from './codex/generate.mjs';
import register from './pi/dalan.mjs';

// CS-32: each target host gets exactly one Dalan type, built from the shared
// skill and contract. Every definition file is generator output (or a named
// runtime reader of shared/), no host hooks into native subagent calls, and
// every host talks to the one "dalan" MCP server with no host credential.
const root=import.meta.dirname;
const shared=join(root,'shared');
const contract=JSON.parse(readFileSync(join(shared,'contract.json'),'utf8'));
const HOSTS=['amp','claude','codex','copilot','cursor','factory','gemini','goose','kiro','opencode','pi'];

// path (relative to harnesses/) -> bytes, for every host. Codex output is
// written at install time, so its files are generated but not checked in.
const generated={...portableFiles()};
for(const [file,body] of Object.entries(claudeFiles()))generated['claude/'+file]=body;
const codexGenerated={};
for(const [file,body] of Object.entries(codexFiles()))codexGenerated['codex/'+file]=body;

// Files that are not definitions: docs, tests, and the Claude/Codex helper
// scripts. Anything else in a host directory must be generator output.
const NOT_DEFINITIONS=new Set([
  'amp/README.md','amp/QUALIFICATION.md','claude/README.md','claude/hold-runbook.md','claude/hold-observation.mjs',
  'claude/session-start-inbox.mjs','claude/user-prompt-present.mjs','claude/listen.sh','codex/README.md','codex/generate.mjs','codex/hold-receipt.mjs',
  'copilot/README.md','copilot/QUALIFICATION.md','cursor/README.md','factory/README.md','gemini/README.md','gemini/QUALIFICATION.md',
  'goose/README.md','kiro/README.md','opencode/README.md','opencode/QUALIFICATION.md','pi/README.md','pi/QUALIFICATION.md']);
// Hand-written but reads shared/contract.json and shared/SKILL.md at load time.
const RUNTIME_FROM_SHARED=new Set(['pi/dalan.mjs']);

function walk(dir){
  return readdirSync(dir).flatMap(name=>{
    const full=join(dir,name);
    return statSync(full).isDirectory()?walk(full):[relative(root,full)];
  });
}
const filesOf=host=>walk(join(root,host)).filter(file=>!/\.test\.mjs$/.test(file));
const text=file=>readFileSync(join(root,file),'utf8');
const frontMatter=body=>body.startsWith('---\n')?body.split('---\n')[1]:'';
const keyed=(obj,fn,path='')=>{
  if(Array.isArray(obj))obj.forEach((x,i)=>keyed(x,fn,path+'['+i+']'));
  else if(obj&&typeof obj==='object')for(const [k,v] of Object.entries(obj)){fn(k,path+'.'+k);keyed(v,fn,path+'.'+k);}
};

// The one native Dalan profile per host. amp has no named subagent type; its
// package is the skill plus the MCP entry, and the test pins that as zero.
const PROFILE={
  amp:[],
  claude:['claude/agents/dalan.md'],
  codex:['codex/.codex/agents/dalan.toml'],
  copilot:['copilot/.github/agents/dalan.agent.md'],
  cursor:['cursor/.cursor/agents/dalan.md'],
  factory:['factory/.factory/droids/dalan.md'],
  gemini:['gemini/dalan.md'],
  goose:['goose/dalan.yaml'],
  kiro:['kiro/agents/dalan.json'],
  opencode:['opencode/dalan.md'],
  pi:['pi/dalan.mjs'],
};
// MCP server tables per host: [file, how to reach the server-name map].
const MCP={
  amp:[['amp/skills/dalan/mcp.json',j=>j]],
  claude:[['claude/.mcp.json',j=>j.mcpServers]],
  codex:[['codex/.mcp.json',j=>j.mcpServers]],
  copilot:[['copilot/config/mcp-config.json',j=>j.mcpServers]],
  cursor:[['cursor/.cursor/mcp.json',j=>j.mcpServers]],
  factory:[['factory/.factory/mcp.json',j=>j.mcpServers]],
  kiro:[['kiro/agents/dalan.json',j=>j.mcpServers]],
  opencode:[['opencode/mcp.example.json',j=>j.mcp.servers]],
};
// Only inbox, presence and the session listener. None touches Agent/Task.
const listener='sh "${CLAUDE_PLUGIN_ROOT}/listen.sh"';
const ALLOWED_CLAUDE_HOOKS={
  SessionStart:['node "${CLAUDE_PLUGIN_ROOT}/session-start-inbox.mjs"',listener],
  Stop:[listener],
  UserPromptSubmit:['node "${CLAUDE_PLUGIN_ROOT}/user-prompt-present.mjs"'],
};
// The one credential reference: Gemini's remote card names an environment
// variable for the requester bearer of the same Dalan bridge (no value shipped).
const ALLOWED_CREDENTIAL={file:'gemini/dalan.md',line:'  token: $DALAN_A2A_REQUESTER_BEARER'};

test('host directories are exactly the eleven target hosts',()=>{
  const dirs=readdirSync(root).filter(name=>statSync(join(root,name)).isDirectory()&&name!=='shared').sort();
  assert.deepEqual(dirs,[...HOSTS].sort());
});

test('(a) every definition file is generator output; no hand-edited or orphan definition',()=>{
  for(const host of HOSTS){
    for(const file of filesOf(host)){
      if(NOT_DEFINITIONS.has(file))continue;
      if(RUNTIME_FROM_SHARED.has(file)){
        assert.match(text(file),/shared\('contract\.json'\)/,file+' must read shared/contract.json');
        assert.match(text(file),/shared\('SKILL\.md'\)/,file+' must read shared/SKILL.md');
        continue;
      }
      const hosted=host==='claude'||host==='codex'?{...generated,...codexGenerated}:generated;
      assert.ok(file in hosted,file+' is a hand-written or orphan definition: no generator emits it. Move it under generate-portable.mjs.');
      assert.equal(text(file),hosted[file],file+' differs from generator output; regenerate, never hand-edit');
    }
  }
  for(const [file,body] of Object.entries(generated)){
    assert.ok(existsSync(join(root,file)),file+' is generated but not checked in; run the generator');
    assert.equal(text(file),body);
  }
  for(const [file,body] of Object.entries(codexGenerated))if(existsSync(join(root,file)))assert.equal(text(file),body);
  // The shared skill is the one source: it reaches each skill/profile copy verbatim.
  const skill=readFileSync(join(shared,'SKILL.md'),'utf8');
  assert.equal(claudeFiles()['skills/dalan/SKILL.md'],skill);
  assert.equal(codexGenerated['codex/skills/dalan/SKILL.md'],skill);
  assert.ok(generated['goose/dalan.yaml'].includes(skill.split('\n')[5]));
  assert.ok(JSON.parse(generated['kiro/agents/dalan.json']).prompt.includes(skill.replace(/\n$/,'')));
});

test('(b) exactly one Dalan agent/type/profile per host, named dalan',()=>{
  const entries=[];
  register({registerTool:entry=>entries.push(entry)});
  for(const host of HOSTS){
    const hostFiles=new Set([...filesOf(host),...Object.keys(codexGenerated).filter(f=>f.startsWith(host+'/'))]);
    const isProfile=file=>/(^|\/)(agents|droids)\/[^/]+$|dalan\.agent\.md$|^goose\/[^/]+\.ya?ml$|^(gemini|opencode)\/[^/]+\.md$|^pi\/dalan\.mjs$/.test(file);
    const found=[...hostFiles].filter(file=>isProfile(file)&&!NOT_DEFINITIONS.has(file)).sort();
    assert.deepEqual(found,PROFILE[host],host+' must carry exactly '+PROFILE[host].length+' profile file(s)');
    for(const file of found){
      const body=file in codexGenerated?codexGenerated[file]:text(file);
      if(file.endsWith('.json'))assert.equal(JSON.parse(body).name,'dalan',file);
      else if(file.endsWith('.toml'))assert.match(body,/^name = "dalan"$/m,file);
      else if(file.endsWith('.yaml'))assert.equal((body.match(/^id: dalan$/gm)||[]).length,1,file);
      else if(file.endsWith('.mjs'))assert.deepEqual(entries.map(entry=>entry.name),['dalan']);
      else if(/^name:/m.test(frontMatter(body)))assert.match(frontMatter(body),/^name: dalan$/m,file);
      else assert.equal(file.split('/').at(-1),'dalan.md',file+' is named by its file name');
    }
  }
  assert.equal(entries.length,1,'Pi registers one tool');
  assert.equal(contract.type,'dalan');
});

test('(c) no redirect hook: only the Claude inbox, presence and listener hooks exist',()=>{
  assert.deepEqual(contract.tools.filter(tool=>/hook/.test(tool)),[]);
  const hooks=JSON.parse(generated['claude/hooks/hooks.json']).hooks;
  assert.deepEqual(Object.keys(hooks).sort(),Object.keys(ALLOWED_CLAUDE_HOOKS).sort());
  for(const [event,commands] of Object.entries(ALLOWED_CLAUDE_HOOKS)){
    assert.equal(hooks[event].length,1);
    assert.deepEqual(hooks[event][0].hooks.map(hook=>hook.command),commands);
    assert.equal(hooks[event][0].matcher,undefined,event+' hook must not match a tool or subagent name');
  }
  for(const host of HOSTS){
    for(const file of filesOf(host)){
      if(file==='claude/hooks/hooks.json')continue;
      const body=file in generated?generated[file]:text(file);
      if(/\.(json|mjs)$/.test(file)&&!file.endsWith('mcp.example.json')||/\.(md|ya?ml|toml)$/.test(file)){
        const isDoc=/(README|QUALIFICATION)\.md$|runbook\.md$/.test(file);
        if(isDoc)continue;
        assert.doesNotMatch(body,/PreToolUse|PostToolUse|SubagentStart|SubagentStop|BeforeTool|tool\.execute\.before|permissionMode/,file+' must not hook or intercept native subagent calls');
        if(/\.md$/.test(file))assert.doesNotMatch(frontMatter(body),/^hooks:/m,file+' profile must not carry hooks');
        if(file.endsWith('.json')){keyed(JSON.parse(body),(key,path)=>assert.ok(key!=='hooks',file+path+' must not declare hooks'));}
      }
    }
  }
  // The Claude scripts only observe: they never read or rewrite a tool call.
  for(const script of ['claude/session-start-inbox.mjs','claude/user-prompt-present.mjs','claude/listen.sh'])
    assert.doesNotMatch(text(script),/tool_input|tool_name|updatedInput|permissionDecision|decision/,script);
  const plugin=JSON.parse(generated['claude/.claude-plugin/plugin.json']);
  assert.equal(plugin.hooks,undefined);
  assert.equal(plugin.name,'dalan');
});

test('(d) one harness, one identity: only the dalan MCP server and no host credential',()=>{
  const credentialKey=/^(env|envVars|url|httpUrl|headers|token|apiKey|api_key|auth|authorization|credentials?|bearer|secret|password)$/i;
  for(const host of Object.keys(MCP)){
    for(const [file,servers] of MCP[host]){
      const body=file in codexGenerated?codexGenerated[file]:file in generated?generated[file]:text(file);
      const json=JSON.parse(body);
      assert.deepEqual(Object.keys(servers(json)),['dalan'],file+' must name only the dalan server');
      // These agents need the full list. Codex also passes its tool timeout to the server.
      const setting=file.startsWith('opencode/')?'environment':'env', {[setting]:env,...entry}=servers(json).dalan;
      assert.deepEqual(env,{DALAN_TOOLS:'full',...(host==='codex'?{DALAN_CODEX_TOOL_TIMEOUT_SEC:String(entry.tool_timeout_sec)}:{})},file);
      servers(json).dalan=entry;
      keyed(json,(key,path)=>assert.doesNotMatch(key,credentialKey,file+path+' is a host credential or worker identity'));
    }
  }
  const goose=generated['goose/dalan.yaml'];
  assert.deepEqual([...goose.matchAll(/^ {4}name: (.*)$/gm)].map(match=>match[1]),['dalan']);
  assert.match(goose,/^ {4}envs:\n {6}DALAN_TOOLS: full\n {4}\S/m);
  assert.doesNotMatch(goose,/^ {4}(env|env_keys|uri):/m);
  // Codex's TOML manifest names the same single server.
  assert.deepEqual([...codexGenerated['codex/config/dalan.mcp.toml'].matchAll(/^\[mcp_servers\.([^\]]+)\]$/gm)].map(match=>match[1]),['dalan']);
  // Any credential-looking line in a host file is the one named Gemini placeholder.
  for(const host of HOSTS){
    for(const file of filesOf(host)){
      if(/(README|QUALIFICATION)\.md$|runbook\.md$|\.mjs$/.test(file))continue;
      const body=file in generated?generated[file]:text(file);
      const bad=body.split('\n').filter(line=>/^\s*(token|api[_-]?key|authorization|bearer|secret|password|env):/i.test(line));
      const allowed=file===ALLOWED_CREDENTIAL.file?[ALLOWED_CREDENTIAL.line]:[];
      assert.deepEqual(bad,allowed,file+' carries a credential or identity line');
    }
  }
  // Claude and Codex agents reach only dalan tools.
  const tools=generated['claude/agents/dalan.md'].match(/^tools: (.*)$/m)[1].split(', ');
  assert.deepEqual(tools,contract.tools.map(tool=>'mcp__plugin_dalan_dalan__'+tool));
});
