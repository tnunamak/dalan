import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {checkResumeTools,isDalanServer,NOT_PERMITTED,PLUGIN_SERVER,RESUME_TOOL,SERVER_UNKNOWN} from '../src/w2-resume-permissions.mjs';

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
      o.claudeJson({projects:{[o.cwd]:{hasTrustDialogAccepted:false}}});
      const settings={permissions:{[rule]:[pattern]}};
      if(where==='user') o.user({...plugin,permissions:{allow:[RULE],[rule]:[pattern]}});
      if(where==='project') o.project(settings,'settings.local.json');
      if(where==='managed') o.managedSettings(settings,'10-policy.json');
      const out=o.check();
      assert.equal(out.ok,false,`${where} ${rule} ${pattern}`); assert.equal(out.reason,NOT_PERMITTED); assert.match(out.detail,/denies or asks/);
    }
  }
});

test('a project allow counts only in a folder the owner trusted', t => {
  const o=owner(t); o.user(plugin); o.project({permissions:{allow:[RULE]}});
  assert.equal(o.check().ok,false,'untrusted folder');
  o.claudeJson({projects:{[o.cwd]:{hasTrustDialogAccepted:true}}});
  assert.equal(o.check().ok,true,'trusted folder');
  assert.equal(o.check({cwd:null}).ok,false,'the user scope alone has no allow rule');
});

test('allowManagedPermissionRulesOnly ignores user and project allow rules', t => {
  const o=owner(t); o.user({...plugin,permissions:{allow:[RULE]}}); o.managedSettings({allowManagedPermissionRulesOnly:true});
  const out=o.check(); assert.equal(out.ok,false); assert.equal(out.detail,'only managed permission rules apply');
  o.managedSettings({allowManagedPermissionRulesOnly:true,permissions:{allow:[RULE]}});
  assert.equal(o.check().ok,true);
});

test('bypassPermissions as default mode allows it unless managed settings disable bypass mode', t => {
  const o=owner(t); o.user({...plugin,permissions:{defaultMode:'bypassPermissions'}});
  assert.equal(o.check().ok,true);
  o.managedSettings({permissions:{disableBypassPermissionsMode:'disable'}});
  assert.equal(o.check().ok,false);
});

test('a dalan mcp server is found by its name in ~/.claude.json, local project config and an approved .mcp.json', t => {
  const entry={type:'stdio',command:'/usr/local/bin/dalan',args:['mcp']};
  let o=owner(t); o.claudeJson({mcpServers:{dalan:entry}}); o.user({permissions:{allow:['mcp__dalan__dalan_work_recover']}});
  assert.deepEqual(o.check().servers,['dalan']);
  o=owner(t); o.claudeJson({projects:{[o.cwd]:{mcpServers:{'dalan-requester':entry}}}}); o.user({permissions:{allow:['mcp__dalan-requester']}});
  assert.deepEqual(o.check().servers,['dalan-requester']);
  o=owner(t); o.mcpJson({mcpServers:{dl:entry}}); o.user({permissions:{allow:['mcp__dl__*']}});
  o.claudeJson({projects:{[o.cwd]:{hasTrustDialogAccepted:true}}});
  assert.equal(o.check().reason,SERVER_UNKNOWN,'an .mcp.json server the owner never approved is not loaded');
  o.claudeJson({projects:{[o.cwd]:{hasTrustDialogAccepted:true,enabledMcpjsonServers:['dl']}}});
  assert.deepEqual(o.check().servers,['dl']);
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
