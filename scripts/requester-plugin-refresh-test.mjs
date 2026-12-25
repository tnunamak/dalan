import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { prepareRequesterPlugins, switchRequesterPlugins, pruneRequesterPlugins, requesterPluginStatus } from '../src/requester-plugins.mjs';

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

test('authenticated generated assets repoint only enrolled Dalan marketplaces and rollback only those pointers',fixture(async({home,source,claude,codex})=>{
  const plans=await prepareRequesterPlugins({home,candidate,version:'0.9.91',account:home});
  assert.equal(plans.length,2);
  const before=fs.readFileSync(codex,'utf8');
  assert.match(before,/requester-integrations-0.9.86/,'prepare does not point live settings at a partially built tree');
  switchRequesterPlugins(home,plans);
  const newConfig=fs.readFileSync(codex,'utf8');
  assert.match(newConfig,/requester-integrations\/0\.9\.91\/codex/);
  assert.match(newConfig,/# leave this comment/);
  assert.match(newConfig,/enabled = false/);
  const registered=JSON.parse(fs.readFileSync(claude,'utf8'));
  assert.equal(registered.elsewhere.source.repo,'unrelated/plugins');
  assert.equal(registered['dalan-local'].installLocation,registered['dalan-local'].source.path);
  assert.match(fs.readFileSync(path.join(registered['dalan-local'].installLocation,'dalan','hooks','hooks.json'),'utf8'),/SessionStart/);
  assert.ok(fs.existsSync(source('claude')),'the previous marketplace is retained');
  assert.ok(fs.existsSync(path.join(home,'requester-integrations','0.9.91','codex','dalan','skills','dalan','SKILL.md')));
  fs.writeFileSync(codex,newConfig.replace('model = "unrelated"','model = "owner edit"'));
  switchRequesterPlugins(home,plans,{rollback:true});
  assert.equal(fs.readFileSync(codex,'utf8'),before.replace('model = "unrelated"','model = "owner edit"'));
}));

test('status distinguishes installed cache from offered version and keeps one previous managed release',fixture(async({home,put})=>{
  const first=await prepareRequesterPlugins({home,candidate,version:'0.9.91',account:home});
  switchRequesterPlugins(home,first);
  put('.codex/plugins/cache/dalan-local/dalan/local/.codex-plugin/plugin.json',{name:'dalan',version:'0.9.86'});
  const installed=put('.claude/plugins/cache/dalan-local/dalan/0.9.91/.claude-plugin/plugin.json',{name:'dalan',version:'0.9.91'});
  put('.claude/plugins/installed_plugins.json',{version:2,plugins:{'dalan@dalan-local':[{scope:'user',version:'0.9.91',installPath:path.dirname(path.dirname(installed))}]}});
  const status=requesterPluginStatus(home,'0.9.91',{account:home});
  assert.deepEqual(status.codex,{state:'found',marketplace:'dalan-local',marketplace_version:'0.9.91',installed_version:'0.9.86',matches_bridge:false,installed_older_than_bridge:true,update_builds_folder:true});
  assert.deepEqual(status.claude_code,{state:'found',marketplace:'dalan-local',marketplace_version:'0.9.91',installed_version:'0.9.91',matches_bridge:true,update_builds_folder:true});
  const summary=formatStatusSummary({requester_plugins:status},{home});
  assert.match(summary,/Codex: installed 0\.9\.86 \(older than bridge\); marketplace 0\.9\.91\. Run codex plugin add 'dalan@dalan-local', then start a new session\./);
  // The folder the plugin installs from is as old as the plugin: "check for an update" would find nothing.
  const stale=formatStatusSummary({requester_plugins:{claude_code:{marketplace_version:'0.9.86',installed_version:'0.9.86',matches_bridge:false,installed_older_than_bridge:true}}},{home});
  assert.match(stale,/Claude Code: installed 0\.9\.86 \(older than bridge\); marketplace 0\.9\.86\. An update there does not bring this release: point Claude Code's Dalan marketplace at this version's plugin folder/);
  // Not readable is not the same as nothing newer.
  const unread=formatStatusSummary({requester_plugins:{codex:{installed_version:'0.9.86',matches_bridge:false,installed_older_than_bridge:true}}},{home});
  assert.match(unread,/available version not readable\. Update the Dalan plugin in Codex, then start a new session\. If the update finds nothing newer, point/);
  assert.match(summary,/Claude Code: installed 0\.9\.91 \(matches bridge\); marketplace 0\.9\.91/);
  for(const [version,previous] of [['0.9.92','0.9.91'],['0.9.93','0.9.92']]) {
    switchRequesterPlugins(home,await prepareRequesterPlugins({home,candidate,version,account:home}));
    pruneRequesterPlugins(home,version,previous,[],home);
  }
  assert.deepEqual(fs.readdirSync(path.join(home,'requester-integrations')).sort(),['0.9.92','0.9.93']);
}));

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

test('each failed revalidation reports its plan without rewriting that registration',fixture(async({home,claude,codex})=>{
  const first=await prepareRequesterPlugins({home,candidate,version:'0.9.91',account:home});
  const claudePlan=first.find(({h})=>h==='claude_code');
  const codexPlan=first.find(({h})=>h==='codex');
  const edits=fs.readFileSync(codex,'utf8').replace(codexPlan.old.source,codexPlan.old.source+'-owner-edit');
  fs.writeFileSync(codex,edits);
  fs.rmSync(path.join(claudePlan.next.source,'.claude-plugin/marketplace.json'));
  const untouched=fs.readFileSync(claude,'utf8');
  assert.deepEqual(switchRequesterPlugins(home,first),[
    {h:'claude_code',name:'dalan-local',reason:'marketplace_unverified'},
    {h:'codex',name:'dalan-local',reason:'registration_changed'},
  ]);
  assert.equal(fs.readFileSync(claude,'utf8'),untouched);
  assert.equal(fs.readFileSync(codex,'utf8'),edits);
  fs.rmSync(codex);
  assert.deepEqual(switchRequesterPlugins(home,[codexPlan]),[
    {h:'codex',name:'dalan-local',reason:'registration_unavailable'},
  ]);
}));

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

test('a plugin set up by hand in the person\'s home is found, and an update builds its new folder but changes no setting there',byHand(async f=>{
  f.install('1.0.1','1.0.1');f.cached('codex','0.9.70');f.cached('codex','0.9.86');
  const before=[f.settings.claude,f.settings.codex].map(file=>fs.readFileSync(file,'utf8'));
  assert.deepEqual(f.status().codex,{state:'found',marketplace:'dalan-local',marketplace_version:'0.9.86',installed_version:'0.9.86',marketplace_differs_from_bridge:true,matches_bridge:false,installed_older_than_bridge:true,update_builds_folder:true});
  assert.deepEqual(f.status().claude_code,{state:'found',marketplace:'dalan-local',marketplace_version:'1.0.1',marketplace_differs_from_bridge:true,installed_version:'1.0.1',matches_bridge:false,numbered_above_bridge:true,update_builds_folder:true});
  assert.match(f.words()[1],/An update there does not bring this release.*The next Dalan update builds that folder\./);
  assert.deepEqual(await f.prepare(),[],'nothing to repoint');
  assert.deepEqual([f.settings.claude,f.settings.codex].map(file=>fs.readFileSync(file,'utf8')),before);
  const at=h=>path.join(f.home,'requester-integrations/0.9.124',h);
  assert.deepEqual(f.words(),[
    `Claude Code: installed 1.0.1 (a higher number than Dalan, and other files than this release); marketplace 1.0.1. Run claude plugin marketplace add '${at('claude')}' && claude plugin update 'dalan@dalan-local', then start a new session.`,
    `Codex: installed 0.9.86 (older than bridge); marketplace 0.9.86. Run codex plugin marketplace remove 'dalan-local' && codex plugin marketplace add '${at('codex')}' && codex plugin add 'dalan@dalan-local', then start a new session.`,
  ]);
  const screen=formatStatusScreen({requester_plugins:f.status()},{home:f.home});
  assert.match(screen,/The Dalan plugin in Claude Code is out of date \(1\.0\.1\)\. Refresh it: claude plugin marketplace add /);
  assert.match(screen,/The Dalan plugin in Codex is out of date \(0\.9\.86\)\. Refresh it: codex plugin marketplace remove /);
  // The person ran the commands: the settings name the folder now, so the next cleaning keeps it.
  f.put(f.settings.codex,`[marketplaces.dalan-local]\nsource_type = "local"\nsource = ${JSON.stringify(at('codex'))}\n`);f.cached('codex','0.9.124');
  assert.equal(f.words()[1],'Codex: installed 0.9.124 (matches bridge); marketplace 0.9.124');
  assert.doesNotMatch(formatStatusScreen({requester_plugins:f.status()},{home:f.home}),/in Codex is out of date/);
  await f.prepare('0.9.125');await f.prepare('0.9.126');pruneRequesterPlugins(f.home,'0.9.126','0.9.125',[],f.account);
  assert.ok(fs.existsSync(at('codex')),'a folder that a client still installs from stays');
  assert.equal(f.words('0.9.126')[1].includes("add '"+path.join(f.home,'requester-integrations/0.9.126/codex')),true);
}));

test('a plugin numbered higher than Dalan is judged by its files, the hook scripts too',byHand(async f=>{
  f.install('1.0.1');const dir=path.join(f.folder.claude,'plugins/dalan'), scripts=['session-start-inbox.mjs','user-prompt-present.mjs'];
  const files={...claudeFiles(),...Object.fromEntries(scripts.map(name=>[name,fs.readFileSync(path.join(candidate,'integrations/harnesses/claude',name),'utf8')]))};
  for(const [name,body] of Object.entries(files)) if(name!=='.claude-plugin/plugin.json') f.put(path.join(dir,name),body);
  assert.equal(f.words()[0],'Claude Code: installed 1.0.1 (a higher number than Dalan, but the files of this release); marketplace 1.0.1');
  assert.doesNotMatch(formatStatusScreen({requester_plugins:f.status()},{home:f.home}),/in Claude Code is out of date/);
  f.put(path.join(dir,scripts[0]),'older script');
  assert.equal(f.status().claude_code.matches_bridge,false);
}));

test('Claude Code is judged by the marketplace folder that it loads, not by its saved copy',byHand(async f=>{
  const plugin=path.join(f.folder.claude,'plugins/dalan/.claude-plugin/plugin.json');
  f.put(plugin,{name:'dalan',version:'0.9.124'});f.install('0.9.124','0.9.100');
  assert.equal(f.status().claude_code.matches_bridge,true);
  assert.equal(f.words()[0],"Claude Code: installed 0.9.124 (matches bridge); marketplace 0.9.124. Claude Code also saved 0.9.100, and an older Claude Code loads that copy. To refresh it, run claude plugin update 'dalan@dalan-local'; for a copy saved for one project, run it in that project's folder");
  assert.doesNotMatch(formatStatusScreen({requester_plugins:f.status()},{home:f.home}),/in Claude Code is out of date/);
  f.install('0.9.124','1.0.1');assert.deepEqual(f.status().claude_code.saved_copy_versions,['1.0.1'],'a project copy with a higher number');
  f.put(plugin,{name:'dalan',version:'0.9.86'});f.install('0.9.124');
  assert.equal(f.status().claude_code.installed_older_than_bridge,true,'an old folder behind a current copy is not silent');
  f.put(f.settings.installed,{version:2,plugins:{}});
  assert.deepEqual([f.status().claude_code.installed_version,f.status().claude_code.matches_bridge],[null,null]);
}));

test('status never prints a command that installs an older version',byHand(async f=>{
  f.cached('codex','0.9.122');
  assert.match(f.words()[1],/^Codex: installed 0\.9\.122 \(older than bridge\); marketplace 0\.9\.86\. An update there does not bring this release: point /);
}));

test('an update also builds the folder when a group may write the old files or the settings are a link',byHand(async f=>{
  for(const file of [path.join(f.folder.claude,'plugins/dalan/.claude-plugin/plugin.json'),path.join(f.folder.codex,'plugins/dalan/.codex-plugin/plugin.json')]) fs.chmodSync(file,0o664);
  const real=path.join(f.account,'config-elsewhere.toml');fs.renameSync(f.settings.codex,real);fs.symlinkSync(real,f.settings.codex);
  const before=fs.readFileSync(real,'utf8');
  assert.deepEqual(await f.prepare(),[]);
  assert.deepEqual(fs.readdirSync(path.join(f.home,'requester-integrations/0.9.124')).sort(),['.dalan-requester-generation.json','claude','codex']);
  assert.equal(fs.readFileSync(real,'utf8'),before);
}));

test('a new folder keeps the Dalan home and the context folder that a plugin set up by hand names, and nothing else of its environment',byHand(async f=>{
  const env={DALAN_HOME:f.home,DALAN_REQUESTER_CONTEXT_ROOT:path.join(f.home,'requester-context')}, more={DALAN_TOOLS:'short',SOME_KEY:'private',DALAN_CONSUMER:'x'};
  for(const [h,plugin] of [['claude','plugins/dalan'],['codex','plugins/dalan']]) f.put(path.join(f.folder[h],plugin,'.mcp.json'),{mcpServers:{dalan:{command:'dalan',args:['mcp'],env:{...env,...more}}}});
  await f.prepare();
  const built=h=>JSON.parse(fs.readFileSync(path.join(f.home,'requester-integrations/0.9.124',h,'plugins/dalan/.mcp.json'),'utf8')).mcpServers.dalan;
  for(const h of ['claude','codex']) assert.deepEqual(built(h).env,{DALAN_TOOLS:'full',...env});
  // Those two paths alone do not make the files of a plugin numbered by hand differ from this release.
  f.install('1.0.1');const made=path.join(f.home,'requester-integrations/0.9.124/claude/plugins/dalan');
  fs.rmSync(path.join(f.folder.claude,'plugins/dalan'),{recursive:true});fs.cpSync(made,path.join(f.folder.claude,'plugins/dalan'),{recursive:true});
  f.put(path.join(f.folder.claude,'plugins/dalan/.claude-plugin/plugin.json'),{name:'dalan',version:'1.0.1'});
  assert.equal(f.status().claude_code.matches_bridge,true);
}));

test('a new folder does not keep the home of another Dalan, which would run that Dalan\'s program',byHand(async f=>{
  const context=path.join(f.home,'requester-context');
  for(const h of ['claude','codex']) f.put(path.join(f.folder[h],'plugins/dalan/.mcp.json'),{mcpServers:{dalan:{command:'dalan',args:['mcp'],env:{DALAN_HOME:path.join(f.account,'another-dalan'),DALAN_REQUESTER_CONTEXT_ROOT:context}}}});
  await f.prepare();
  for(const h of ['claude','codex']) assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.home,'requester-integrations/0.9.124',h,'plugins/dalan/.mcp.json'),'utf8')).mcpServers.dalan.env,{DALAN_TOOLS:'full',DALAN_REQUESTER_CONTEXT_ROOT:context});
}));

test('status does not promise a folder when the update cannot tell which plugin in Dalan\'s own home is used',byHand(async f=>{
  assert.equal(f.status().claude_code.update_builds_folder,true);
  const second=path.join(f.home,'requester-integrations/market-0.9.85');fs.cpSync(f.folder.claude,second,{recursive:true});
  f.put(path.join(second,'.claude-plugin/marketplace.json'),{name:'dalan-dev',plugins:[{name:'dalan',source:'./plugins/dalan'}]});
  const row=folder=>({source:{source:'directory',path:folder},installLocation:folder});
  f.put(path.join(f.home,'.claude/plugins/known_marketplaces.json'),{'dalan-local':row(f.folder.claude)});
  assert.equal(f.status().claude_code.update_builds_folder,true,'one in each place: the update builds the folder for the one in its own home');
  f.put(path.join(f.home,'.claude/plugins/known_marketplaces.json'),{'dalan-local':row(f.folder.claude),'dalan-dev':row(second)});
  await f.prepare();
  assert.deepEqual(fs.readdirSync(path.join(f.home,'requester-integrations/0.9.124')).filter(name=>!name.startsWith('.')),['codex'],'the update builds none for Claude Code');
  assert.equal(f.status().claude_code.update_builds_folder,undefined);
  assert.equal(f.status().codex.update_builds_folder,true);
}));

test('a folder that cannot be built for the person\'s settings is a warning; for Dalan\'s own home it stops the update',byHand(async f=>{
  const warnings=[], build=(home,account)=>prepareRequesterPlugins({home,candidate,version:'0.9.124',account,warn:text=>warnings.push(text)});
  fs.chmodSync(path.join(f.home,'requester-integrations'),0o775);
  assert.deepEqual(await build(f.home,f.account),[]);
  assert.deepEqual(warnings,['the new folder for the Dalan plugin was not built: requester integration directory is not owner-controlled']);
  for(const name of ['.claude/plugins/known_marketplaces.json','.codex/config.toml']) f.put(path.join(f.home,name),fs.readFileSync(path.join(f.account,name),'utf8'));
  await assert.rejects(build(f.home,f.account),/not owner-controlled/);
}));

test('cleaning keeps every folder that settings name or that unreadable settings may name',byHand(async f=>{
  const claude=fs.readFileSync(f.settings.claude,'utf8'), codex=fs.readFileSync(f.settings.codex,'utf8');
  await f.prepare();const built=path.join(f.home,'requester-integrations/0.9.124');
  const clean=()=>{pruneRequesterPlugins(f.home,'0.9.126','0.9.125',[],f.account);return fs.existsSync(built);};
  f.put(f.settings.codex,codex.replace(f.folder.codex,path.join(built,'codex'))+'note = \"\"\"\nx\n\"\"\"\n');
  assert.equal(clean(),true,'named in a file whose tables Dalan does not read');
  f.put(f.settings.codex,codex);f.put(f.settings.claude,'{ half a file');
  assert.equal(clean(),true,'settings that are not JSON');
  fs.rmSync(f.settings.claude);fs.mkdirSync(f.settings.claude);
  assert.equal(clean(),true,'settings that cannot be read');
  fs.rmdirSync(f.settings.claude);f.put(f.settings.claude,claude);
  assert.equal(clean(),false,'no settings name it');
}));

test('a Dalan whose home is the person\'s home leaves the plugin of another Dalan below it alone',byHand(async f=>{
  const other=path.join(f.account,'.local/share/other/requester-integrations/market-0.9.86');fs.cpSync(f.folder.claude,other,{recursive:true});
  f.put(f.settings.claude,{'dalan-local':{source:{source:'directory',path:other},installLocation:other}});fs.rmSync(f.settings.codex);
  assert.deepEqual(await prepareRequesterPlugins({home:f.account,candidate,version:'0.9.124',account:f.account}),[]);
  const shared=requesterPluginStatus(f.account,'0.9.124',{account:f.account});
  assert.equal(shared.claude_code.update_builds_folder,undefined);
  assert.doesNotMatch(formatStatusSummary({requester_plugins:shared},{home:f.account}),/The next Dalan update builds/);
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
