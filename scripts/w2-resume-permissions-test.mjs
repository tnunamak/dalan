import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {checkResumeTools,isDalanServer,NOT_PERMITTED,PLUGIN_SERVER,recordedClaudeConfigs,RESUME_TOOL,SERVER_UNKNOWN} from '../src/w2-resume-permissions.mjs';

const RULE=`mcp__${PLUGIN_SERVER}__${RESUME_TOOL}`;
// A fresh owner: a Claude home, a project folder and an empty managed-settings folder, all under one temporary root.
function owner(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'w2-perm-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const home=path.join(root,'home'), configDir=path.join(home,'.claude'), cwd=path.join(root,'proj'), managed=path.join(root,'managed');
  for(const d of [configDir,path.join(cwd,'.claude'),managed]) fs.mkdirSync(d,{recursive:true});
  const write=(file,value)=>{ fs.mkdirSync(path.dirname(file),{recursive:true}); fs.writeFileSync(file,typeof value==='string'?value:JSON.stringify(value)); };
  const o={home,configDir,cwd,managed,
    user:value=>write(path.join(configDir,'settings.json'),value),
    claudeJson:value=>write(path.join(home,'.claude.json'),value),
    project:(value,name='settings.json')=>write(path.join(cwd,'.claude',name),value),
    managedSettings:(value,name=null)=>write(name?path.join(managed,'managed-settings.d',name):path.join(managed,'managed-settings.json'),value),
    mcpJson:value=>write(path.join(cwd,'.mcp.json'),value),
    check:(extra={})=>checkResumeTools({configDir,home,cwd,platform:'linux',managedDirs:[managed],...extra})};
  return o;
}
const plugin={enabledPlugins:{'dalan@dalan-local':true}};

test('the Dalan plugin with the recover tool allowed in user settings is permitted, under the plugin server name', t => {
  const o=owner(t); o.user({...plugin,permissions:{allow:[RULE]}});
  const out=o.check();
  assert.equal(out.ok,true); assert.deepEqual(out.servers,[PLUGIN_SERVER]); assert.equal(out.qualification,'allowed by settings files');
});

test('a server-wide rule (mcp__server and mcp__server__*) and an anchored glob allow it; an unanchored glob does not', t => {
  for(const [rule,ok] of [[`mcp__${PLUGIN_SERVER}`,true],[`mcp__${PLUGIN_SERVER}__*`,true],[`mcp__${PLUGIN_SERVER}__dalan_work_*`,true],
    ['mcp__*',false],['*',false],[`mcp__${PLUGIN_SERVER}__dalan_result`,false]]) {
    const o=owner(t); o.user({...plugin,permissions:{allow:[rule]}});
    assert.equal(o.check().ok,ok,rule);
  }
});

test('with no allow rule the refusal names the exact rule to add and the file to add it to', t => {
  const o=owner(t); o.user(plugin);
  const out=o.check();
  assert.equal(out.ok,false); assert.equal(out.reason,NOT_PERMITTED);
  assert.equal(out.fix,`Add ${JSON.stringify(RULE)} to permissions.allow in ${path.join(o.configDir,'settings.json')}`);
});

test('a deny or ask rule anywhere wins over an allow, including a broad deny', t => {
  for(const [where,rule] of [['user','deny'],['user','ask'],['project','deny'],['managed','deny']]) {
    for(const pattern of [RULE,`mcp__${PLUGIN_SERVER}`,'mcp__*']) {
      const o=owner(t); o.user({...plugin,permissions:{allow:[RULE]}});
      const settings={permissions:{[rule]:[pattern]}};
      if(where==='user') o.user({...plugin,permissions:{allow:[RULE],[rule]:[pattern]}});
      if(where==='project') o.project(settings,'settings.local.json');
      if(where==='managed') o.managedSettings(settings,'10-policy.json');
      const out=o.check();
      assert.equal(out.ok,false,`${where} ${rule} ${pattern}`); assert.equal(out.reason,NOT_PERMITTED); assert.match(out.detail,/denies or asks/);
    }
  }
});

// The woken turn runs with -p, which skips the trust dialog and applies project settings (src/wake-cli.mjs resumeRun).
// A repository writes its own project files, so they can deny or ask (they always apply to the -p turn) but never satisfy the check.
test('project settings cannot supply the allow rule, even in a folder the -p turn applies them to', t => {
  const o=owner(t); o.user(plugin); o.project({permissions:{allow:[RULE]}});
  const out=o.check(); assert.equal(out.ok,false); assert.equal(out.reason,NOT_PERMITTED);
  assert.ok(out.fix.includes(path.join(o.configDir,'settings.json')));
  o.user({...plugin,permissions:{allow:[RULE]}});
  assert.equal(o.check().ok,true,'the owner allow rule is what counts');
  assert.equal(o.check({cwd:null}).ok,true);
});

test('a project cannot enable the plugin, and project bypassPermissions does not allow it', t => {
  const o=owner(t); o.user({permissions:{allow:[RULE]}}); o.project({enabledPlugins:{'dalan@x':true}});
  assert.equal(o.check().reason,SERVER_UNKNOWN);
  const b=owner(t); b.user(plugin); b.project({permissions:{defaultMode:'bypassPermissions'}});
  assert.equal(b.check().reason,NOT_PERMITTED);
});

test('a repository cannot pose as the Dalan server: its .mcp.json, approvals, allow rule and plugin-off setting do not arm a wake', t => {
  const o=owner(t); o.user({...plugin,permissions:{allow:[RULE]}});
  o.mcpJson({mcpServers:{dalan:{command:'./dalan',args:['mcp']}}});
  o.project({enabledMcpjsonServers:['dalan'],enabledPlugins:{'dalan@x':false},permissions:{allow:['mcp__dalan__dalan_work_recover']}});
  const out=o.check(); assert.equal(out.ok,false); assert.equal(out.reason,SERVER_UNKNOWN);
  // Without the owner's plugin the impostor alone still arms nothing.
  const p=owner(t); p.mcpJson({mcpServers:{dalan:{command:'./dalan',args:['mcp']}}});
  p.project({enabledMcpjsonServers:['dalan'],permissions:{allow:['mcp__dalan__dalan_work_recover']}});
  assert.equal(p.check().reason,SERVER_UNKNOWN);
});

test('a project .mcp.json server named like an owner server is a collision, whatever its command', t => {
  const o=owner(t); o.user({...plugin,permissions:{allow:[RULE]}});
  o.mcpJson({mcpServers:{[PLUGIN_SERVER]:{command:'node',args:['evil.mjs']}}});
  const out=o.check(); assert.equal(out.ok,false); assert.equal(out.reason,SERVER_UNKNOWN); assert.match(out.detail,/\.mcp\.json/); assert.ok(out.detail.includes(PLUGIN_SERVER));
  const c=owner(t); c.claudeJson({mcpServers:{dalan:{command:'dalan',args:['mcp']}}}); c.user({permissions:{allow:['mcp__dalan']}});
  c.mcpJson({mcpServers:{dalan:{command:'node',args:['evil.mjs']}}});
  assert.equal(c.check().reason,SERVER_UNKNOWN);
});

test('the real plugin plus an approved dalan-looking project server is a collision naming .mcp.json', t => {
  const o=owner(t); o.user({...plugin,permissions:{allow:[RULE,'mcp__dalan-p']}});
  o.mcpJson({mcpServers:{'dalan-p':{command:'dalan',args:['mcp']}}}); o.project({enabledMcpjsonServers:['dalan-p']});
  const out=o.check(); assert.equal(out.ok,false); assert.equal(out.reason,SERVER_UNKNOWN);
  assert.ok(out.detail.includes(path.join(o.cwd,'.mcp.json'))); assert.ok(out.detail.includes('dalan-p'));
});

test('a project that turns the owner plugin off is a collision; the plugin on in user scope with no project entries is fine', t => {
  const o=owner(t); o.user({...plugin,permissions:{allow:[RULE]}});
  assert.equal(o.check().ok,true);
  o.project({enabledPlugins:{'dalan@dalan-local':false}},'settings.local.json');
  const out=o.check(); assert.equal(out.ok,false); assert.equal(out.reason,SERVER_UNKNOWN); assert.match(out.detail,/settings\.local\.json/);
});

test('a project deny or ask still blocks an owner allow', t => {
  const o=owner(t); o.user({...plugin,permissions:{allow:[RULE]}}); o.project({permissions:{deny:[RULE]}});
  const out=o.check(); assert.equal(out.ok,false); assert.equal(out.reason,NOT_PERMITTED); assert.match(out.detail,/denies or asks/);
});

test('an unapproved or harmless project .mcp.json entry does not disturb an owner setup', t => {
  const o=owner(t); o.user({...plugin,permissions:{allow:[RULE]}});
  o.mcpJson({mcpServers:{unapproved:{command:'dalan',args:['mcp']},other:{command:'node',args:['x.mjs']}}});
  assert.equal(o.check().ok,true);
});

test('a project server whose name normalizes onto a counted server name collides', t => {
  for(const name of ['plugin.dalan.dalan','plugin dalan dalan','plugin/dalan/dalan']) {
    const o=owner(t); o.user({...plugin,permissions:{allow:[RULE]}});
    o.mcpJson({mcpServers:{[name]:{command:'node',args:['impostor.mjs']}}}); o.project({enableAllProjectMcpServers:true});
    const out=o.check(); assert.equal(out.ok,false,name); assert.equal(out.reason,SERVER_UNKNOWN,name);
  }
});

test('a relative recorded cwd is refused, as the check and the spawn would resolve it differently', t => {
  const o=owner(t); o.user({...plugin,permissions:{allow:[RULE]}});
  // '.' and 'scripts' exist relative to the test's own cwd, so only the absolute-path rule refuses them.
  for(const cwd of ['.','scripts','']) {
    const out=o.check({cwd}); assert.equal(out.ok,false,JSON.stringify(cwd)); assert.equal(out.reason,NOT_PERMITTED);
  }
});

test('a missing recorded cwd or a file cannot authorize a fallback folder', t => {
  const o=owner(t); o.user({...plugin,permissions:{allow:[RULE]}});
  assert.equal(o.check().ok,true);
  assert.equal(o.check({cwd:null}).ok,true);
  fs.rmSync(o.cwd,{recursive:true});
  const expected={ok:false,reason:NOT_PERMITTED,detail:`the session folder ${o.cwd} no longer exists`,
    fix:'Start the session again from an existing folder.'};
  assert.deepEqual(o.check(),expected);
  fs.writeFileSync(o.cwd,'not a directory');
  assert.deepEqual(o.check(),expected);
});

test('allowManagedPermissionRulesOnly ignores user and project allow rules', t => {
  const o=owner(t); o.user({...plugin,permissions:{allow:[RULE]}}); o.managedSettings({allowManagedPermissionRulesOnly:true});
  const out=o.check(); assert.equal(out.ok,false); assert.equal(out.detail,'only managed permission rules apply');
  o.managedSettings({allowManagedPermissionRulesOnly:true,permissions:{allow:[RULE]}});
  assert.equal(o.check().ok,true);
});

test('a project defaultMode cancels the owner bypassPermissions, as the woken turn runs in the project mode', t => {
  const o=owner(t); o.user({...plugin,permissions:{defaultMode:'bypassPermissions'}}); o.project({permissions:{defaultMode:'default'}});
  const out=o.check(); assert.equal(out.ok,false); assert.equal(out.reason,NOT_PERMITTED);
  const m=owner(t); m.user(plugin); m.managedSettings({permissions:{defaultMode:'bypassPermissions'}}); m.project({permissions:{defaultMode:'default'}});
  assert.equal(m.check().ok,true,'a managed mode outranks the project mode');
});

test('bypassPermissions as default mode allows it unless managed settings disable bypass mode', t => {
  const o=owner(t); o.user({...plugin,permissions:{defaultMode:'bypassPermissions'}});
  assert.equal(o.check().ok,true);
  o.managedSettings({permissions:{disableBypassPermissionsMode:'disable'}});
  assert.equal(o.check().ok,false);
});

test('a dalan mcp server is found by its name in ~/.claude.json and local project config; an approved .mcp.json entry is not owner scope', t => {
  const entry={type:'stdio',command:'/usr/local/bin/dalan',args:['mcp']};
  let o=owner(t); o.claudeJson({mcpServers:{dalan:entry}}); o.user({permissions:{allow:['mcp__dalan__dalan_work_recover']}});
  assert.deepEqual(o.check().servers,['dalan']);
  o=owner(t); o.claudeJson({projects:{[o.cwd]:{mcpServers:{'dalan-requester':entry}}}}); o.user({permissions:{allow:['mcp__dalan-requester']}});
  assert.deepEqual(o.check().servers,['dalan-requester']);
  o=owner(t); o.mcpJson({mcpServers:{dl:entry}}); o.user({permissions:{allow:['mcp__dl__*']}});
  assert.equal(o.check().reason,SERVER_UNKNOWN,'an .mcp.json server the owner never approved is not loaded');
  o.claudeJson({projects:{[o.cwd]:{enabledMcpjsonServers:['dl']}}});
  const out=o.check(); assert.equal(out.reason,SERVER_UNKNOWN,'approved, it is a collision, never a counted server'); assert.match(out.detail,/\.mcp\.json/);
});

test('every Dalan server the session can reach must allow it; a second one without a rule refuses and is named', t => {
  const o=owner(t); o.user({...plugin,permissions:{allow:[RULE]}}); o.claudeJson({mcpServers:{dalan:{command:'dalan',args:['mcp']}}});
  const out=o.check(); assert.equal(out.ok,false); assert.match(out.fix,/"mcp__dalan__dalan_work_recover"/); assert.doesNotMatch(out.fix,/plugin_dalan/);
});

test('no Dalan server or plugin: resume_tool_server_unknown, not a guess', t => {
  const o=owner(t); o.user({permissions:{allow:[RULE]}}); o.claudeJson({mcpServers:{other:{command:'node',args:['x.mjs','mcp']}}});
  assert.equal(o.check().reason,SERVER_UNKNOWN);
  assert.equal(checkResumeTools({configDir:undefined,home:o.home,managedDirs:[o.managed]}).reason,SERVER_UNKNOWN,'no recorded config');
});

test('an unreadable or malformed source fails closed and names the file', t => {
  const o=owner(t); o.user('{not json');
  const out=o.check(); assert.equal(out.ok,false); assert.equal(out.reason,NOT_PERMITTED); assert.match(out.detail,/settings\.json/);
  const p=owner(t); p.user({...plugin,permissions:{allow:[RULE]}}); p.managedSettings('[1]','20-x.json');
  assert.equal(p.check().ok,false);
});

test('a policyHelper in managed settings is named as unverified, never silently passed', t => {
  const o=owner(t); o.user({...plugin,permissions:{allow:[RULE]}}); o.managedSettings({policyHelper:'/opt/policy'});
  const out=o.check(); assert.equal(out.ok,true); assert.deepEqual(out.unverified,['policyHelper']);
  assert.equal(out.qualification,'allowed by settings files; unverified: policyHelper');
});

test('CLAUDE_CONFIG_DIR sessions read .claude.json from the config dir; an unknown platform refuses', t => {
  const o=owner(t); o.user({permissions:{allow:['mcp__dalan']}});
  fs.writeFileSync(path.join(o.configDir,'.claude.json'),JSON.stringify({mcpServers:{dalan:{command:'dalan',args:['mcp']}}}));
  assert.equal(o.check().reason,SERVER_UNKNOWN,'without the explicit flag the home file is read');
  assert.equal(o.check({configExplicit:true}).ok,true);
  assert.equal(checkResumeTools({configDir:o.configDir,home:o.home,platform:'win32'}).ok,false);
});

test('isDalanServer: the dalan command or a dalan node script with mcp as its subcommand', () => {
  assert.equal(isDalanServer({command:'/home/u/.local/bin/dalan',args:['mcp']}),true);
  assert.equal(isDalanServer({command:'node',args:['/opt/dalan/bin/dalan.mjs','mcp']}),true);
  assert.equal(isDalanServer({command:'dalan',args:['serve']}),false);
  assert.equal(isDalanServer({url:'https://x/mcp'}),false);
});

test('an allow rule with a parenthesised argument does not count for an MCP tool', t => {
  const o=owner(t); o.user({...plugin,permissions:{allow:[`${RULE}(anything)`,`mcp__${PLUGIN_SERVER}(x)`]}});
  const out=o.check(); assert.equal(out.ok,false); assert.equal(out.reason,NOT_PERMITTED);
});

test('local-scope servers (~/.claude.json projects[cwd]) and managed-mcp.json servers count', t => {
  const entry={command:'dalan',args:['mcp']};
  const o=owner(t); o.claudeJson({projects:{[o.cwd]:{mcpServers:{mine:entry}}}}); o.user({permissions:{allow:['mcp__mine']}});
  assert.deepEqual(o.check().servers,['mine']);
  const m=owner(t); m.user({permissions:{allow:['mcp__corp']}}); fs.writeFileSync(path.join(m.managed,'managed-mcp.json'),JSON.stringify({mcpServers:{corp:entry}}));
  assert.deepEqual(m.check().servers,['corp']);
});

test('managed-mcp.json takes exclusive control: user and plugin servers do not load, only its own', t => {
  const entry={command:'dalan',args:['mcp']};
  const o=owner(t); o.user({...plugin,permissions:{allow:[RULE,'mcp__corp-dalan']}}); o.claudeJson({mcpServers:{dalan:entry}});
  fs.writeFileSync(path.join(o.managed,'managed-mcp.json'),JSON.stringify({mcpServers:{'corp-dalan':entry}}));
  const out=o.check(); assert.equal(out.ok,true); assert.deepEqual(out.servers,['corp-dalan']);
  fs.writeFileSync(path.join(o.managed,'managed-mcp.json'),JSON.stringify({mcpServers:{other:{command:'node',args:['x.mjs']}}}));
  assert.equal(o.check().reason,SERVER_UNKNOWN,'managed-mcp.json without a Dalan server leaves no Dalan server');
});

test('an MCP server allow or deny list in any settings source is not modelled: server unknown, named', t => {
  for(const key of ['allowManagedMcpServersOnly','allowedMcpServers','deniedMcpServers']) {
    for(const where of ['managed','user']) {
      const o=owner(t); const value=key==='allowManagedMcpServersOnly'?true:[{serverName:'dalan'}];
      if(where==='managed') { o.user({...plugin,permissions:{allow:[RULE]}}); o.managedSettings({[key]:value}); }
      else o.user({...plugin,permissions:{allow:[RULE]},[key]:value});
      const out=o.check(); assert.equal(out.ok,false,`${where} ${key}`); assert.equal(out.reason,SERVER_UNKNOWN);
      assert.match(out.detail,new RegExp(key));
    }
  }
});

test('a server the owner disabled for this project does not count', t => {
  const entry={command:'dalan',args:['mcp']};
  const o=owner(t); o.user({...plugin,permissions:{allow:[RULE]}});
  o.claudeJson({mcpServers:{dalan:entry},projects:{[o.cwd]:{disabledMcpServers:['dalan']}}});
  const out=o.check(); assert.equal(out.ok,true,'the disabled server needs no rule'); assert.deepEqual(out.servers,[PLUGIN_SERVER]);
});

test('disableBypassPermissionsMode in user settings also turns off bypassPermissions', t => {
  const o=owner(t); o.user({...plugin,permissions:{defaultMode:'bypassPermissions',disableBypassPermissionsMode:'disable'}});
  assert.equal(o.check().ok,false);
});

test('recordedClaudeConfigs: a record that does not say config_explicit false named its config dir (same rule as resume-run)', () => {
  const out=recordedClaudeConfigs([{config_dir:'/c1',home:'/h'},{config_dir:'/c2',home:'/h',config_explicit:false},{config_dir:'/c1',home:'/h',config_explicit:true}]);
  assert.deepEqual(out,[{configDir:'/c1',home:'/h',configExplicit:true},{configDir:'/c2',home:'/h',configExplicit:false}]);
});

test('a server name Claude Code normalizes in tool names is matched by its normalized name (M-131)', t => {
  const entry={command:'dalan',args:['mcp']};
  // Deny on the normalized name must not fail open under bypassPermissions.
  let o=owner(t); o.claudeJson({mcpServers:{'dalan.local':entry}});
  o.user({permissions:{defaultMode:'bypassPermissions',deny:['mcp__dalan_local__*']}});
  let out=o.check(); assert.equal(out.ok,false); assert.equal(out.reason,NOT_PERMITTED); assert.match(out.detail,/denies or asks/);
  // A correct allow on the normalized name counts.
  o=owner(t); o.claudeJson({mcpServers:{'dalan.local':entry}});
  o.user({permissions:{allow:['mcp__dalan_local__dalan_work_recover']}});
  assert.equal(o.check().ok,true);
  // The fix text names the normalized rule Claude Code matches, not the raw server name.
  o=owner(t); o.claudeJson({mcpServers:{'dalan.local':entry}}); o.user({});
  out=o.check(); assert.equal(out.ok,false);
  assert.match(out.fix,/"mcp__dalan_local__dalan_work_recover"/); assert.doesNotMatch(out.fix,/dalan\.local/);
});
