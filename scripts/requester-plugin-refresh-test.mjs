import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { prepareRequesterPlugins, switchRequesterPlugins, pruneRequesterPlugins, requesterPluginStatus } from '../src/requester-plugins.mjs';

import { formatStatusSummary } from '../src/status-summary.mjs';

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
  const plans=await prepareRequesterPlugins({home,candidate,version:'0.9.91'});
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
  const first=await prepareRequesterPlugins({home,candidate,version:'0.9.91'});
  switchRequesterPlugins(home,first);
  put('.codex/plugins/cache/dalan-local/dalan/local/.codex-plugin/plugin.json',{name:'dalan',version:'0.9.86'});
  const installed=put('.claude/plugins/cache/dalan-local/dalan/0.9.91/.claude-plugin/plugin.json',{name:'dalan',version:'0.9.91'});
  put('.claude/plugins/installed_plugins.json',{version:2,plugins:{'dalan@dalan-local':[{scope:'user',version:'0.9.91',installPath:path.dirname(path.dirname(installed))}]}});
  const status=requesterPluginStatus(home,'0.9.91');
  assert.deepEqual(status.codex,{marketplace_version:'0.9.91',installed_version:'0.9.86',matches_bridge:false,installed_older_than_bridge:true});
  assert.deepEqual(status.claude_code,{marketplace_version:'0.9.91',installed_version:'0.9.91',matches_bridge:true});
  const summary=formatStatusSummary({requester_plugins:status},{home});
  assert.match(summary,/Codex: installed 0\.9\.86 \(older than bridge\); marketplace 0\.9\.91\. Update the Dalan plugin in Codex, then start a new session\./);
  // The folder the plugin installs from is as old as the plugin: "check for an update" would find nothing.
  const stale=formatStatusSummary({requester_plugins:{claude_code:{marketplace_version:'0.9.86',installed_version:'0.9.86',matches_bridge:false,installed_older_than_bridge:true}}},{home});
  assert.match(stale,/Claude Code: installed 0\.9\.86 \(older than bridge\); marketplace 0\.9\.86\. An update there finds nothing newer: point Claude Code's Dalan marketplace at this version's plugin folder/);
  // Not readable is not the same as nothing newer.
  const unread=formatStatusSummary({requester_plugins:{codex:{installed_version:'0.9.86',matches_bridge:false,installed_older_than_bridge:true}}},{home});
  assert.match(unread,/available version not readable\. Update the Dalan plugin in Codex, then start a new session\. If the update finds nothing newer, point/);
  assert.match(summary,/Claude Code: installed 0\.9\.91 \(matches bridge\); marketplace 0\.9\.91/);
  for(const [version,previous] of [['0.9.92','0.9.91'],['0.9.93','0.9.92']]) {
    switchRequesterPlugins(home,await prepareRequesterPlugins({home,candidate,version}));
    pruneRequesterPlugins(home,version,previous);
  }
  assert.deepEqual(fs.readdirSync(path.join(home,'requester-integrations')).sort(),['0.9.92','0.9.93']);
}));

test('an unrelated or unconfigured marketplace is never enrolled or rewritten',fixture(async({home,put,claude,codex})=>{
  fs.rmSync(claude);
  put('.codex/config.toml','[marketplaces.unrelated]\nsource_type = "git"\nsource = "https://example.invalid/plugins"\n');
  const before=fs.readFileSync(codex,'utf8');
  assert.deepEqual(await prepareRequesterPlugins({home,candidate,version:'0.9.91'}),[]);
  assert.equal(fs.readFileSync(codex,'utf8'),before);
  assert.deepEqual(requesterPluginStatus(home,'0.9.91').codex,{marketplace_version:null,installed_version:null,matches_bridge:null});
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
  const first=await prepareRequesterPlugins({home,candidate,version:'0.9.91'});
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
