import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { isServiceHomeEntry, serviceMain, uninstallService } from '../src/service.mjs';
import { handleFrame } from '../src/mcp-stdio.mjs';
import { pluginChange } from '../src/requester-plugin-policy.mjs';
import { codexFiles } from '../integrations/harnesses/codex/generate.mjs';
import { configureRequesterPlugins, prepareRequesterPlugins, switchRequesterPlugins, pruneRequesterPlugins, requesterPluginStatus, CODEX_DELEGATION_LINE } from '../src/requester-plugins.mjs';

import { formatStatusScreen, formatStatusSummary } from '../src/status-summary.mjs';
import { claudeFiles } from '../integrations/harnesses/generate-claude.mjs';

const candidate=path.resolve(import.meta.dirname,'..');
const fixture=fn=>async()=>{
  const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'dalan-requester-plugin-fixture-')));
  const put=(name,body)=>{const file=path.join(home,name);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,typeof body==='string'?body:JSON.stringify(body),{mode:0o600});return file;};
  const source=h=>path.join(home,'requester-integrations-0.9.86',h);
  try {
    for(const h of ['claude','codex']) {
      const manifest=h==='claude'?'.claude-plugin/marketplace.json':'.agents/plugins/marketplace.json';
      put(path.relative(home,path.join(source(h),manifest)),{name:'dalan-local',plugins:[{name:'dalan',source:h==='claude'?'./dalan':{source:'local',path:'./dalan'}}]});
      put(path.relative(home,path.join(source(h),'dalan',h==='claude'?'.claude-plugin/plugin.json':'.codex-plugin/plugin.json')),{name:'dalan',version:'0.9.86'});
    }
    const claude=put('.claude/plugins/known_marketplaces.json',{'dalan-local':{source:{source:'directory',path:source('claude')},installLocation:source('claude')},elsewhere:{source:{source:'github',repo:'unrelated/plugins'}}});
    const codex=put('.codex/config.toml',`model = "unrelated"\n\n[marketplaces.dalan-local]\nsource_type = "local"\nsource = ${JSON.stringify(source('codex'))} # leave this comment\n\n[plugins."dalan@dalan-local"]\nenabled = false\n`);
    await fn({home,put,source,claude,codex});
  } finally {fs.rmSync(home,{recursive:true,force:true});}
};

test('register once, switch both plugins together, undo and retry, keep old registrations and leave approvals alone',fixture(async({home,source,claude,codex,put})=>{
  const before=[claude,codex].map(file=>fs.readFileSync(file,'utf8'));
  const dir=path.join(home,'requester-integrations/local'), current=path.join(dir,'current');
  fs.symlinkSync(candidate,path.join(home,'current'));
  const version=JSON.parse(fs.readFileSync(path.join(candidate,'package.json'))).version;
  put('.config/dalan/service-install.json',{schema_version:1,home,unit:'fixture',repo:candidate,version});
  const command=async(...args)=>(await serviceMain(['plugins',...args,'--home',home],{account:home,out:()=>{}})).message;
  const message=await command('on');
  assert.match(message,/Later Dalan updates also update this plugin\./);
  assert.ok(message.includes("claude plugin marketplace add '"+dir+"'"));
  assert.ok(message.includes("codex plugin marketplace remove 'dalan-local' && codex plugin marketplace add '"+dir+"'"));
  assert.doesNotMatch(message,/--trust|--yes/);
  assert.deepEqual([claude,codex].map(file=>fs.readFileSync(file,'utf8')),before);
  assert.ok(fs.existsSync(source('claude')));
  assert.ok(!fs.lstatSync(dir).isSymbolicLink());
  assert.ok(isServiceHomeEntry(path.basename(path.dirname(dir))),'reinstall recognizes the plugin folder');
  const plugin=(client)=>JSON.parse(fs.readFileSync(path.join(current,client,'.'+client+'-plugin/plugin.json'))).version;
  assert.equal(plugin('claude'),version);
  assert.equal(fs.readFileSync(path.join(current,'claude/listen.sh'),'utf8'),fs.readFileSync(path.join(candidate,'integrations/harnesses/claude/listen.sh'),'utf8'));
  // The user registered the folder. An older copy is saved by both clients.
  put('.claude/plugins/known_marketplaces.json',{'dalan-local':{source:{source:'directory',path:dir},installLocation:dir}});
  put('.claude/plugins/installed_plugins.json',{version:2,plugins:{'dalan@dalan-local':[{version}]}});
  put('.codex/config.toml',before[1].replace(source('codex'),dir));
  const cache='.codex/plugins/cache/dalan-local/dalan/local/.codex-plugin/plugin.json';
  put(cache,{name:'dalan',version});
  const untouched=[claude,codex].map(file=>fs.readFileSync(file,'utf8'));
  const screen=v=>formatStatusScreen({requester_plugins:requesterPluginStatus(home,v,{account:home})},{home});
  const plan=await prepareRequesterPlugins({home,candidate,version:'1.0.1'});
  const old=fs.realpathSync(current);
  assert.equal(plugin('codex'),version,'preparation never goes live');
  assert.deepEqual(switchRequesterPlugins(home,plan),[]);
  assert.deepEqual([plugin('claude'),plugin('codex')],['1.0.1','1.0.1']);
  assert.match(screen('1.0.1'),/codex plugin add 'dalan@dalan-local'/);
  assert.doesNotMatch(screen('1.0.1'),/claude plugin|marketplace add|--trust/);
  put(cache,{name:'dalan',version:'1.0.1'});
  assert.doesNotMatch(screen('1.0.1'),/plugin add/);
  switchRequesterPlugins(home,plan,{rollback:true});
  switchRequesterPlugins(home,plan,{rollback:true});
  assert.equal(fs.realpathSync(current),old);
  assert.match(screen(version),/codex plugin add/,'a saved copy needs refreshing after rollback too');
  assert.deepEqual([claude,codex].map(file=>fs.readFileSync(file,'utf8')),untouched);
  const retry=await prepareRequesterPlugins({home,candidate,version:'1.0.1'});
  assert.deepEqual(retry,plan);
  switchRequesterPlugins(home,retry);
  pruneRequesterPlugins(home,'1.0.1',version,retry);
  assert.ok(fs.existsSync(old));
  assert.match(await command('off'),/updates are off/);
  assert.deepEqual(await prepareRequesterPlugins({home,candidate,version:'1.0.2'}),[]);
  assert.equal(plugin('claude'),'1.0.1');
  assert.doesNotMatch(screen('1.0.2'),/plugin add|plugins on/);
  assert.ok(fs.existsSync(source('codex')));
}));

test('turning the plugins on shows the line that lets Codex hand out work, and never writes it',fixture(async({home,put})=>{
  put('.codex/AGENTS.md','my own rules\n');
  const said=await configureRequesterPlugins({home,candidate,version:'0.8.0',account:home,action:'on'});
  assert.match(said,/only if you allow it\. If you want that, add this line to ~\/\.codex\/AGENTS\.md yourself:/);
  assert.ok(said.split('\n').includes('  '+CODEX_DELEGATION_LINE));
  assert.match(CODEX_DELEGATION_LINE,/without asking me each time/);
  assert.match(CODEX_DELEGATION_LINE,/Keep small or tangled work in one hand/);
  assert.equal(fs.readFileSync(path.join(home,'.codex/AGENTS.md'),'utf8'),'my own rules\n');
  const guide=fs.readFileSync(path.join(candidate,'docs/clients/codex-cli.md'),'utf8');
  assert.ok(guide.includes(CODEX_DELEGATION_LINE),'the guide shows the same line');
}));

test('new scope waits for acceptance of this installed release, even when on is repeated',fixture(async({home,put})=>{
  const version=JSON.parse(fs.readFileSync(path.join(candidate,'package.json'))).version;
  const first=path.join(home,'first');
  fs.cpSync(path.join(candidate,'integrations/harnesses'),path.join(first,'integrations/harnesses'),{recursive:true});
  fs.copyFileSync(path.join(candidate,'package.json'),path.join(first,'package.json'));
  put('first/src/mcp-stdio.mjs','export const advertisedToolNames=()=>["dalan_wait"];');
  fs.copyFileSync(path.join(candidate,'src/requester-wait-budget.mjs'),path.join(first,'src/requester-wait-budget.mjs'));
  await configureRequesterPlugins({home,candidate:first,version:'0.8.0',account:home,action:'on'});
  const link=path.join(home,'requester-integrations/local/current'), old=fs.realpathSync(link);
  const plan=await prepareRequesterPlugins({home,candidate,version});
  assert.match(switchRequesterPlugins(home,plan)[0].reason,/new tool/);
  assert.equal(fs.realpathSync(link),old);
  fs.symlinkSync(candidate,path.join(home,'current'));
  put('.config/dalan/service-install.json',{schema_version:1,home,unit:'fixture',repo:candidate,version});
  const command=async(...args)=>(await serviceMain(['plugins',...args,'--home',home],{account:home,out:()=>{}})).message;
  const check=()=>requesterPluginStatus(home,version,{account:home});
  const {token}=check().review;
  for(const format of [formatStatusSummary,formatStatusScreen]) {
    const text=format({requester_plugins:check()},{home});
    assert.ok(text.includes('a new tool')&&text.includes('dalan service plugins accept '+token));
    assert.doesNotMatch(text,/codex plugin add/);
  }
  await assert.rejects(command('accept','000000000000'),/no longer pending/);
  assert.match(await command('on'),/previous plugin/);
  assert.equal(fs.realpathSync(link),old);
  assert.match(await command('accept',token),/accepted/);
  assert.equal(check().review,undefined);
  assert.notEqual(fs.realpathSync(link),old);
  switchRequesterPlugins(home,plan,{rollback:true});
  assert.equal(fs.realpathSync(link),old);
  fs.writeFileSync(path.join(link,'claude/.claude-plugin/plugin.json'),'{');
  assert.match(switchRequesterPlugins(home,plan)[0].reason,/could not verify/);
  assert.equal(fs.realpathSync(link),old);
}));

test('a damaged staged plugin waits for approval and only the installed bytes can replace it',fixture(async({home,put})=>{
  const version=JSON.parse(fs.readFileSync(path.join(candidate,'package.json'))).version;
  await configureRequesterPlugins({home,candidate,version:'0.8.0',account:home,action:'on'});
  const dir=path.join(home,'requester-integrations/local'), link=path.join(dir,'current'), old=fs.realpathSync(link);
  const plan=await prepareRequesterPlugins({home,candidate,version});
  fs.writeFileSync(path.join(dir,plan[0].next,'codex/.codex-plugin/plugin.json'),'{');
  assert.match(switchRequesterPlugins(home,plan)[0].reason,/could not verify/);
  assert.equal(fs.realpathSync(link),old);
  const {token}=requesterPluginStatus(home,version,{account:home}).review;
  fs.symlinkSync(candidate,path.join(home,'current'));
  const receipt={schema_version:1,home,unit:'fixture',repo:candidate,version};
  const command=()=>serviceMain(['plugins','accept',token,'--home',home],{account:home,out:()=>{}});
  put('.config/dalan/service-install.json',{...receipt,repo:home});
  await assert.rejects(command(),/disagree/);
  put('.config/dalan/service-install.json',receipt);
  await command();
  assert.equal(JSON.parse(fs.readFileSync(path.join(link,'codex/.codex-plugin/plugin.json'))).version,version);
}));

test('only changes in wording, script repairs and narrower tool lists pass the plugin comparison',()=>{
  const base=Object.fromEntries([...Object.entries(claudeFiles()).map(([k,v])=>['claude/'+k,v]),...Object.entries(codexFiles()).map(([k,v])=>['codex/'+k,v])]);
  base['claude/session-start-inbox.mjs']='old';
  const change=(key,fn)=>pluginChange(base,{...base,[key]:fn(base[key])});
  const edit=fn=>text=>{const value=JSON.parse(text);fn(value);return JSON.stringify(value);};
  assert.equal(pluginChange(base,base),null);
  assert.equal(change('claude/session-start-inbox.mjs',()=> 'repair'),null);
  for(const file of ['claude/agents/dalan.md','codex/.codex/agents/dalan.toml','codex/skills/dalan/SKILL.md','claude/.claude-plugin/plugin.json'])
    assert.equal(change(file,text=>text.replaceAll('Use Dalan','Use this plugin')),null);
  for(const fn of [x=>x.hooks.Stop=x.hooks.SessionStart,x=>x.hooks.SessionStart[0].matcher='*',x=>x.hooks.SessionStart[0].hooks[0].command='other'])
    assert.match(change('claude/hooks/hooks.json',edit(fn)),/hook/);
  for(const fn of [x=>x.mcpServers.more=x.mcpServers.dalan,x=>x.mcpServers.dalan.command='other',x=>x.mcpServers.dalan.args.push('more'),
    x=>x.mcpServers.dalan.env.NEW='private',x=>x.mcpServers.dalan.env_vars.push('NEW'),x=>x.mcpServers.dalan.enabled_tools.push('more'),x=>delete x.mcpServers.dalan.enabled_tools])
    assert.match(change('codex/.mcp.json',edit(fn)),/MCP|tool/);
  assert.equal(change('codex/.mcp.json',edit(x=>x.mcpServers.dalan.enabled_tools.pop())),null);
  assert.match(change('claude/agents/dalan.md',s=>s.replace('tools: ','tools: Bash, ')),/tool Bash/);
  assert.match(change('claude/agents/dalan.md',s=>s.replace(/^tools: .*$/m,'')),/tool list/);
  assert.match(change('codex/skills/dalan/SKILL.md',s=>s.replace('name:', 'allowed-tools: Bash\nname:')),/tool list/);
  assert.match(change('codex/.codex/agents/dalan.toml',s=>s.replace('read-only','workspace-write')),/permissions/);
  assert.match(change('claude/.claude-plugin/plugin.json',edit(x=>x.permissions={allow:['Bash']})),/permissions/);
  assert.match(change('claude/.claude-plugin/plugin.json',()=>'{'),/could not verify/);
  for(const file of ['claude/agents/new.md','codex/skills/new/SKILL.md','claude/settings.json'])
    assert.match(pluginChange(base,{...base,[file]:'new'}),/new plugin file/);
});

test('a held plugin cannot discover or invoke tools added to the local executable',async()=>{
  const ask=(method,params)=>handleFrame({jsonrpc:'2.0',id:1,method,params},{pluginTools:new Set(['dalan_wait'])});
  assert.deepEqual((await ask('tools/list',{})).result.tools.map(t=>t.name),['dalan_wait']);
  assert.match((await ask('tools/call',{name:'dalan_jobs'})).error.message,/not approved/);
});

test('an unrelated or unconfigured marketplace is never enrolled or rewritten',fixture(async({home,put,claude,codex})=>{
  fs.rmSync(claude);
  put('.codex/config.toml','[marketplaces.unrelated]\nsource_type = "git"\nsource = "https://example.invalid/plugins"\n');
  const before=fs.readFileSync(codex,'utf8');
  assert.deepEqual(await prepareRequesterPlugins({home,candidate,version:'0.9.91',account:home}),[]);
  assert.equal(fs.readFileSync(codex,'utf8'),before);
  assert.deepEqual(requesterPluginStatus(home,'0.9.91',{account:home}).codex,{marketplace_version:null,installed_version:null,matches_bridge:null,state:'none'});
}));

test('status says exactly how to check a requester plugin with an unreadable match',()=>{
  const lines=plugins=>formatStatusSummary({requester_plugins:plugins},{home:'/tmp'})
    .split('\n').filter(line=>line.startsWith('Requester plugin '));
  const claude_code={installed_version:null,marketplace_version:'0.9.91',matches_bridge:null};
  const codex={installed_version:'0.9.86',marketplace_version:'0.9.91'};
  assert.deepEqual(lines({claude_code,codex}),[
    "Requester plugin Claude Code: can't tell whether it is up to date. If you use Dalan in Claude Code, open its plugin settings, update Dalan to 0.9.91 if it is older, then start a new session.",
    "Requester plugin Codex: can't tell whether it is up to date. If you use Dalan in Codex, open its plugin settings, update Dalan to 0.9.91 if it is older, then start a new session.",
  ]);
  assert.deepEqual(lines({
    claude_code:{...claude_code,marketplace_version:null},
    codex:{...codex,marketplace_version:'unreadable'},
  }),[
    "Requester plugin Claude Code: can't tell whether it is up to date. If you use Dalan in Claude Code, open its plugin settings, update Dalan if an update is offered, then start a new session.",
    "Requester plugin Codex: can't tell whether it is up to date. If you use Dalan in Codex, open its plugin settings, update Dalan if an update is offered, then start a new session.",
  ]);
  assert.deepEqual(lines({
    claude_code:{installed_version:'0.9.91',marketplace_version:null,matches_bridge:true},
    codex:{installed_version:'0.9.86',marketplace_version:null,matches_bridge:false},
  }),[
    'Requester plugin Claude Code: installed 0.9.91 (matches bridge); available version not readable',
    'Requester plugin Codex: installed 0.9.86 (does not match bridge); available version not readable',
  ]);
});

// Live Dalan runs in a home of its own; Claude Code and Codex keep their settings in the person's home. The folder names are the ones found
// on a real computer.
const byHand=fn=>async()=>{
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'dalan-plugin-by-hand-'))), home=path.join(root,'service'), account=path.join(root,'person');
  const put=(file,body,mode=0o600)=>{fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,typeof body==='string'?body:JSON.stringify(body));fs.chmodSync(file,mode);return file;};
  const bundles=path.join(home,'requester-integrations'), folder={claude:path.join(bundles,'market-0.9.86'),codex:path.join(bundles,'market-0.9.86-codex')};
  fs.mkdirSync(bundles,{recursive:true,mode:0o700});fs.mkdirSync(account);
  put(path.join(folder.claude,'.claude-plugin/marketplace.json'),{name:'dalan-local',owner:{name:'owner'},plugins:[{name:'dalan',source:'./plugins/dalan'}]});
  put(path.join(folder.claude,'plugins/dalan/.claude-plugin/plugin.json'),{name:'dalan',version:'1.0.1'});
  put(path.join(folder.codex,'.agents/plugins/marketplace.json'),{name:'dalan-local',plugins:[{name:'dalan',source:{source:'local',path:'./plugins/dalan'}}]});
  put(path.join(folder.codex,'plugins/dalan/.codex-plugin/plugin.json'),{name:'dalan',version:'0.9.86'});
  const settings={claude:path.join(account,'.claude/plugins/known_marketplaces.json'),installed:path.join(account,'.claude/plugins/installed_plugins.json'),codex:path.join(account,'.codex/config.toml')};
  put(settings.claude,{'dalan-local':{source:{source:'directory',path:folder.claude},installLocation:folder.claude}});
  put(settings.codex,`[marketplaces.dalan-local]\nsource_type = "local"\nsource = ${JSON.stringify(folder.codex)}\n`);
  const cached=(h,version,body={name:'dalan',version})=>{
    const dir=path.join(account,h==='claude'?'.claude':'.codex','plugins/cache/dalan-local/dalan',version);
    put(path.join(dir,h==='claude'?'.claude-plugin/plugin.json':'.codex-plugin/plugin.json'),body);return dir;
  };
  const install=(...versions)=>put(settings.installed,{version:2,plugins:{'dalan@dalan-local':versions.map((version,i)=>({scope:i?'project':'user',version,installPath:cached('claude',version)}))}},0o664);
  const status=(version='0.9.124')=>requesterPluginStatus(home,version,{account});
  const words=(version='0.9.124')=>formatStatusSummary({requester_plugins:status(version)},{home}).split('\n').filter(line=>line.startsWith('Requester plugin ')).map(line=>line.slice(17));
  try { await fn({root,home,account,put,settings,folder,cached,install,status,words,prepare:(version='0.9.124')=>prepareRequesterPlugins({home,candidate,version,account})}); }
  finally { fs.rmSync(root,{recursive:true,force:true}); }
};

test('an update leaves a versioned folder and client settings alone until registration',byHand(async f=>{
  f.install('1.0.1');f.cached('codex','0.9.86');
  const before=[f.settings.claude,f.settings.codex].map(file=>fs.readFileSync(file,'utf8'));
  assert.deepEqual(await f.prepare(),[]);
  assert.deepEqual([f.settings.claude,f.settings.codex].map(file=>fs.readFileSync(file,'utf8')),before);
  for(const line of f.words()) assert.match(line,/versioned folder.*dalan service plugins on/);
  assert.doesNotMatch(formatStatusScreen({requester_plugins:f.status()},{home:f.home}),/marketplace remove|plugin add/);
}));

test('a plugin numbered higher than Dalan is judged by its files, the hook scripts too',byHand(async f=>{
  f.install('1.0.1');const dir=path.join(f.folder.claude,'plugins/dalan'), scripts=['session-start-inbox.mjs','user-prompt-present.mjs','listen.sh'];
  const files={...claudeFiles(),...Object.fromEntries(scripts.map(name=>[name,fs.readFileSync(path.join(candidate,'integrations/harnesses/claude',name),'utf8')]))};
  for(const [name,body] of Object.entries(files)) if(name!=='.claude-plugin/plugin.json') f.put(path.join(dir,name),body);
  assert.equal(f.status().claude_code.matches_bridge,true);
  assert.doesNotMatch(formatStatusScreen({requester_plugins:f.status()},{home:f.home}),/in Claude Code is out of date/);
  f.put(path.join(dir,scripts[0]),'older script');
  assert.equal(f.status().claude_code.matches_bridge,false);
}));

test('Claude Code is judged by the marketplace folder that it loads, not by its saved copy',byHand(async f=>{
  const plugin=path.join(f.folder.claude,'plugins/dalan/.claude-plugin/plugin.json');
  f.put(plugin,{name:'dalan',version:'0.9.124'});f.install('0.9.124','0.9.100');
  assert.equal(f.status().claude_code.matches_bridge,true);
  assert.deepEqual(f.status().claude_code.saved_copy_versions,['0.9.100']);
  assert.doesNotMatch(formatStatusScreen({requester_plugins:f.status()},{home:f.home}),/in Claude Code is out of date/);
  f.install('0.9.124','1.0.1');assert.deepEqual(f.status().claude_code.saved_copy_versions,['1.0.1'],'a project copy with a higher number');
  f.put(plugin,{name:'dalan',version:'0.9.86'});f.install('0.9.124');
  assert.equal(f.status().claude_code.installed_older_than_bridge,true,'an old folder behind a current copy is not silent');
  f.put(f.settings.installed,{version:2,plugins:{}});
  assert.deepEqual([f.status().claude_code.installed_version,f.status().claude_code.matches_bridge],[null,null]);
}));

test('a new folder keeps the Dalan home and the context folder that a plugin set up by hand names, and nothing else of its environment',byHand(async f=>{
  const env={DALAN_HOME:f.home,DALAN_REQUESTER_CONTEXT_ROOT:path.join(f.home,'requester-context')}, more={DALAN_TOOLS:'short',SOME_KEY:'private',DALAN_CONSUMER:'x'};
  for(const [h,plugin] of [['claude','plugins/dalan'],['codex','plugins/dalan']]) f.put(path.join(f.folder[h],plugin,'.mcp.json'),{mcpServers:{dalan:{command:'dalan',args:['mcp'],env:{...env,...more}}}});
  await configureRequesterPlugins({...f,candidate,version:'0.9.124',action:'on'});
  const built=h=>JSON.parse(fs.readFileSync(path.join(f.home,'requester-integrations/local/current',h,'.mcp.json'),'utf8')).mcpServers.dalan;
  for(const h of ['claude','codex']) {const {DALAN_PLUGIN_TOOLS,...kept}=built(h).env;assert.ok(DALAN_PLUGIN_TOOLS.includes('dalan_wait'));assert.deepEqual(kept,{DALAN_TOOLS:'full',...(h==='codex'?{DALAN_CODEX_TOOL_TIMEOUT_SEC:'335'}:{}),...env});}
}));

test('a new folder does not keep the home of another Dalan, which would run that Dalan\'s program',byHand(async f=>{
  const context=path.join(f.home,'requester-context');
  for(const h of ['claude','codex']) f.put(path.join(f.folder[h],'plugins/dalan/.mcp.json'),{mcpServers:{dalan:{command:'dalan',args:['mcp'],env:{DALAN_HOME:path.join(f.account,'another-dalan'),DALAN_REQUESTER_CONTEXT_ROOT:context}}}});
  await configureRequesterPlugins({...f,candidate,version:'0.9.124',action:'on'});
  for(const h of ['claude','codex']) {
    const {DALAN_PLUGIN_TOOLS,...env}=JSON.parse(fs.readFileSync(path.join(f.home,'requester-integrations/local/current',h,'.mcp.json'),'utf8')).mcpServers.dalan.env;
    assert.deepEqual(env,{DALAN_TOOLS:'full',...(h==='codex'?{DALAN_CODEX_TOOL_TIMEOUT_SEC:'335'}:{}),DALAN_HOME:f.home,DALAN_REQUESTER_CONTEXT_ROOT:context});
  }
}));

test('a Dalan whose home is the person\'s home leaves the plugin of another Dalan below it alone',byHand(async f=>{
  const other=path.join(f.account,'.local/share/other/requester-integrations/market-0.9.86');fs.cpSync(f.folder.claude,other,{recursive:true});
  f.put(f.settings.claude,{'dalan-local':{source:{source:'directory',path:other},installLocation:other}});fs.rmSync(f.settings.codex);
  assert.deepEqual(await prepareRequesterPlugins({home:f.account,candidate,version:'0.9.124',account:f.account}),[]);
  const shared=requesterPluginStatus(f.account,'0.9.124',{account:f.account});
  assert.equal(shared.claude_code.versioned,undefined);
  assert.doesNotMatch(formatStatusSummary({requester_plugins:shared},{home:f.account}),/service plugins on/);
}));

test('a long settings file does not slow status down',byHand(async f=>{
  f.put(f.settings.codex,'\n'.repeat(900_000));const start=performance.now();
  assert.equal(f.status().codex.state,'none');
  assert.ok(performance.now()-start<2000);
}));

test('status names which case it is: none, two, unreadable, or one that Dalan does not understand',byHand(async f=>{
  const claude=JSON.parse(fs.readFileSync(f.settings.claude,'utf8')), codex=fs.readFileSync(f.settings.codex,'utf8');
  const second=path.join(f.home,'requester-integrations/market-0.9.85');fs.cpSync(f.folder.claude,second,{recursive:true});
  f.put(path.join(second,'.claude-plugin/marketplace.json'),{name:'dalan-dev',plugins:[{name:'dalan',source:'./plugins/dalan'}]});
  f.put(f.settings.claude,{...claude,'dalan-dev':{source:{source:'directory',path:second},installLocation:second}});
  assert.equal(f.words()[0],"Claude Code: can't tell which one is used, because 2 are set up (dalan-local, dalan-dev). Remove all but one in Claude Code's plugin settings.");
  const other=path.join(f.root,'other/requester-integrations/0.9.86/claude');fs.cpSync(f.folder.claude,other,{recursive:true});
  f.put(f.settings.claude,{'dalan-local':{source:{source:'directory',path:other},installLocation:other}});
  assert.deepEqual(f.words()[0],`Claude Code: set up from ${other}, which does not belong to this Dalan, so this Dalan does not check it.`);
  f.put(f.settings.claude,'{ half a file');
  assert.equal(f.words()[0],`Claude Code: can't tell whether it is up to date, because ${f.settings.claude} could not be read.`);
  f.put(f.settings.claude,{'dalan-github':{source:{source:'github',repo:'example/dalan'},installLocation:'/x'}});
  assert.match(f.words()[0],/is not a folder with only the Dalan plugin\.$/);
  f.put(f.settings.codex,codex+'note = """\nx\n"""\n');
  assert.equal(f.status().codex.state,'unrecognized');
  fs.rmSync(f.settings.codex);fs.mkdirSync(f.settings.codex);
  assert.equal(f.status().codex.state,'unreadable');
  fs.rmdirSync(f.settings.codex);fs.rmSync(f.settings.claude);
  assert.deepEqual(f.words(),['Claude Code: not set up.','Codex: not set up.']);
  f.put(f.settings.codex,'x'.repeat(1024*1024+1));
  assert.equal(f.status().codex.state,'unreadable','a file that is too large is not read');
}));

test('a versioned registration stays put until the person opts in, even in the service home',fixture(async({home,claude,codex})=>{
  const settings=()=>[claude,codex].map(file=>fs.readFileSync(file,'utf8')), before=settings();
  switchRequesterPlugins(home,await prepareRequesterPlugins({home,candidate,version:'0.9.91',account:home}));
  assert.deepEqual(settings(),before);
}));

test('uninstall removes the registered folder with its service, leaving client files alone',byHand(async f=>{
  const {home,account}=f;
  f.put(path.join(home,'.config/dalan/service-install.json'),{schema_version:1,home,unit:'fixture',unit_dir:path.join(account,'units'),repo:candidate});
  fs.symlinkSync(candidate,path.join(home,'current'));
  const before=fs.readFileSync(f.settings.codex,'utf8');
  await serviceMain(['plugins','on','--home',home],{account,out:()=>{}});
  const market=path.join(home,'requester-integrations/local');
  assert.ok(fs.existsSync(path.join(market,'.agents/plugins/marketplace.json')));
  const removed=await uninstallService({home},{env:{HOME:account},platform:'darwin',launchd:{spawn:(_,args)=>({
    status:113,stderr:`Could not find service "${args[1].split('/').pop()}" in domain`
  })}});
  assert.ok(!fs.existsSync(market));
  assert.ok(fs.existsSync(path.join(removed.moved_to,'requester-integrations/local/current')));
  assert.equal(fs.readFileSync(f.settings.codex,'utf8'),before);
}));
