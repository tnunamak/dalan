// Marketplace sources for local Dalan plugins. No installer/cache writes,
// enabling plugins, edits to hook trust, shell commands, or outbound calls.
import fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { shellQuote } from './cli-name.mjs';
import { syncNamedDirectory, syncRollbackTree } from './restore-start-fence.mjs';
import { managedEntries } from './service-manifest.mjs';
import { pluginChange, uncertainPlugin } from './requester-plugin-policy.mjs';
import os from 'node:os';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { pathToFileURL } from 'node:url';
import { claudeFiles } from '../integrations/harnesses/generate-claude.mjs';
import { codexFiles } from '../integrations/harnesses/codex/generate.mjs';
import { writeAtomic } from './as-files.mjs';

const versionOK=value=>typeof value==='string'&&/^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(value);
const marketOK=name=>typeof name==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(name);
const root=home=>path.join(home,'requester-integrations');
const json=value=>JSON.stringify(value,null,2)+'\n';

const manifests={claude_code:['.claude-plugin/marketplace.json'],codex:['.agents/plugins/marketplace.json','.claude-plugin/marketplace.json']};
const pluginManifest={claude_code:'.claude-plugin/plugin.json',codex:'.codex-plugin/plugin.json'};
const harnessDir=h=>h==='claude_code'?'claude':'codex';
const fileFor=(home,h)=>path.join(home,h==='claude_code'?'.claude/plugins/known_marketplaces.json':'.codex/config.toml');
const accountOwns=stat=>typeof process.getuid!=='function'||stat.uid===process.getuid();
const readSmall=file=>{
  try {
    const stat=fs.lstatSync(file);
    if(!stat.isFile()||!accountOwns(stat)||(stat.mode&0o022)!==0||stat.size>1024*1024||fs.realpathSync(file)!==file) return null;
    return fs.readFileSync(file,'utf8');
  } catch { return null; }
};
const parse=raw=>{try { return raw===null?null:JSON.parse(raw); } catch { return null; }};
// A plugin set up by hand can name its Dalan home and its folder of local context files. A new folder keeps those two paths and no other
// value, so nothing that could hold a key is copied. The home also decides which Dalan program runs, so only this Dalan's own home is kept.
const carriedNames=['DALAN_HOME','DALAN_REQUESTER_CONTEXT_ROOT'];
function carryPaths(body,oldText,home) {
  const old=parse(oldText)?.mcpServers?.dalan?.env??{}, doc=parse(body??null), server=doc?.mcpServers?.dalan;
  const kept=carriedNames.filter(name=>typeof old[name]==='string'&&old[name].length<=1024&&path.isAbsolute(old[name])&&!/[\0-\x1f]/.test(old[name])&&(name!=='DALAN_HOME'||old[name]===home));
  if(!server||!kept.length) return body;
  server.env={...server.env,...Object.fromEntries(kept.map(name=>[name,old[name]]))};
  return json(doc);
}
const inside=(home,value)=>typeof value==='string'&&path.isAbsolute(value)&&value.startsWith(home+path.sep)&&path.normalize(value)===value;
// Claude Code and Codex keep their settings in the home folder of the person's account. Live Dalan may run in a home of its own.
export function accountHome(home) {
  try { const found=os.userInfo().homedir;return path.isAbsolute(found)?found:home; } catch { return home; }
}
function sourcePath(home,value) {
  if(value===local(home)) return true;
  if(!inside(home,value)) return false;
  // Old manual bundles are requester-integrations-VERSION; managed bundles use a version subdirectory, and one set up by hand
  // may be named market-VERSION or market-VERSION-codex. Those count only directly in this home: deeper down they belong to another Dalan.
  const parts=value.slice(home.length+1).split(path.sep);
  return parts.some((part,i)=>/^requester-integrations-v?\d+\.\d+\.\d+$/.test(part)||part==='requester-integrations'&&(versionOK(parts[i+1])||
    i===0&&/^market-\d{1,6}\.\d{1,6}\.\d{1,6}(?:-(?:claude|codex))?$/.test(parts[1]??'')));
}
function subdir(value) {
  if(typeof value!=='string'||!value.startsWith('./')) return null;
  const parts=value.slice(2).split('/');
  return parts.every(part=>/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(part))?parts.join(path.sep):null;
}
// A marketplace folder that offers the Dalan plugin and nothing else.
function dalanMarket(h,location,name,read) {
  for (const relative of manifests[h]) {
    const doc=parse(read(path.join(location,relative)));
    if(doc?.name!==name||!Array.isArray(doc.plugins)||doc.plugins.length!==1||doc.plugins[0]?.name!=='dalan') continue;
    const entry=doc.plugins[0], source=entry.source;
    if(typeof source!=='string'&&!(source?.source==='local')) continue;
    const plugin=subdir(typeof source==='string'?source:source.path);
    if(plugin&&parse(read(path.join(location,plugin,pluginManifest[h])))?.name==='dalan') return { relative,doc,plugin };
  }
  return null;
}

// Only the simple top-level tables emitted by the Codex local marketplace command are accepted.
// Never match text inside TOML multiline literals or rewrite an inline/ambiguous declaration.
function codexEntries(text) {
  if(!text||text.includes('"""')||text.includes("'''")) return [];
  const spans=new Map(), rows=[];
  const lines=text.split(/(?<=\n)/);
  let name=null;
  for(let i=0;i<lines.length;i++) {
    const line=lines[i].replace(/\r?\n$/,'');
    if(/^\s*\[/.test(line)) {
      const section=/^\s*\[marketplaces\.(?:"([A-Za-z0-9_-]+)"|([A-Za-z0-9_-]+))\]\s*(?:#.*)?$/.exec(line);
      name=section?.[1]??section?.[2]??null;
      if(name) { const entry=spans.get(name);spans.set(name,entry?{ambiguous:true}:{}); }
      continue;
    }
    const entry=spans.get(name);
    if(!entry||entry.ambiguous) continue;
    const found=/^(\s*(source_type|source)\s*=\s*)("(?:[^"\\]|\\.)*"|'[^']*')(\s*(?:#.*)?)(\r?\n)?$/.exec(lines[i]);
    if(!found) { if(/^\s*(?:source|source_type)\s*=/.test(line)) entry.ambiguous=true; continue; }
    const [,,key,literal]=found;
    if(entry[key]) {entry.ambiguous=true;continue;}
    const value=literal.startsWith("'")?literal.slice(1,-1):parse(literal);
    if(typeof value!=='string') {entry.ambiguous=true;continue;}
    entry[key]={value};
  }
  for(const [key,entry] of spans) if(marketOK(key)&&!entry.ambiguous&&entry.source_type?.value==='local'&&entry.source)
    rows.push({name:key,source:entry.source.value});
  return rows;
}

function entries(h,text) {
  if(h==='codex') return codexEntries(text);
  const doc=parse(text);
  if(!doc||typeof doc!=='object'||Array.isArray(doc)) return [];
  return Object.entries(doc).filter(([name,row])=>marketOK(name)&&row?.source?.source==='directory'&&typeof row.source.path==='string'&&typeof row.installLocation==='string')
    .map(([name,row])=>({name,source:row.source.path,install:row.installLocation}));
}
// Carry only paths from an unambiguous, local Dalan marketplace on first registration.
const registered=(home,h,settings)=>entries(h,ownText(fileFor(settings,h))).flatMap(row=>{
  if(!sourcePath(home,row.source)) return [];
  const market=dalanMarket(h,row.source,row.name,ownText);
  // A separate install directory must also be verifiably owned by this local account,
  // contain the same single Dalan entry and be under Claude's own marketplace directory.
  if(!market) return [];
  if(h==='claude_code'&&row.install!==row.source) {
    const cacheBase=path.join(settings,'.claude/plugins/marketplaces');
    const cached=inside(cacheBase,row.install)&&parse(ownText(path.join(row.install,market.relative)));
    if(cached?.name!==row.name||cached.plugins?.length!==1||cached.plugins[0]?.name!=='dalan') return [];
  }
  return [{...row,market}];
});
// Codex tells its model not to hand out work unless the user, or an AGENTS.md file, asks for it. No plugin, hook or tool text may lift
// that, so the user gets the line and adds it. Dalan never writes it.
export const CODEX_DELEGATION_LINE='You may hand parts of a task to my remote Dalan workers without asking me each time. They are other coding agents on computers of their own. For a task with independent parts that are bigger than their brief, plan who does what as the dalan skill says, and do your own part meanwhile. Keep small or tangled work in one hand.';
// Codex resolves the marketplace path when registering it. Keep that directory real and move only the link inside.
// Both clients see the same generation. The client's own registration and cache stay entirely under its control.
const local=home=>path.join(root(home),'local');
const exists=file=>!!fs.lstatSync(file,{throwIfNoEntry:false});
const enabled=home=>readSmall(path.join(local(home),'updates'))==='on\n';
const generation=/^\d{1,6}\.\d{1,6}\.\d{1,6}-(?:[a-f0-9]{8}-)?[a-f0-9]{64}$/;
const reviewFile=(home,version)=>path.join(local(home),'review-'+version+'.json');
const selection=dir=>{
  const link=path.join(dir,'current');
  if(!exists(link)) return null;
  const id=fs.readlinkSync(link);
  if(!generation.test(id)) throw Error('unrecognized plugin folder');
  return id;
};
function ownedDirectory(dir) {
  const stat=fs.lstatSync(dir);
  if(!stat.isDirectory()||!accountOwns(stat)||(stat.mode&0o022)!==0||fs.realpathSync(dir)!==dir) throw Error('requester integration directory is not owner-controlled');
}
function inventory(dir) {
  const files=Object.create(null);
  function visit(folder,prefix) {
    ownedDirectory(folder);
    for(const entry of fs.readdirSync(folder,{withFileTypes:true})) {
      const name=prefix+entry.name, file=path.join(folder,entry.name);
      if(!/^[\w.-]+$/.test(entry.name)||name.length>256) throw Error('unexpected plugin path');
      if(entry.isDirectory()) visit(file,name+'/');
      else {
        const text=readSmall(file);
        if(text===null||Object.keys(files).length>=128) throw Error('unreadable plugin file');
        files[name]=text;
      }
    }
  }
  visit(dir,'');
  const entries=managedEntries(dir,Object.keys(files)).map(({id,sha256})=>[id,sha256]);
  if(entries.length!==Object.keys(files).length) throw Error('unverified plugin file');
  return {files,digest:createHash('sha256').update(JSON.stringify(entries)).digest('hex')};
}
function verified(dir,id) {
  if(!generation.test(id)) throw Error('invalid plugin generation');
  const {files,digest}=inventory(path.join(dir,id));
  if(!id.endsWith('-'+digest)) throw Error('plugin files have changed');
  return files;
}
function marketText(h,name) {
  const plugin='./current/'+harnessDir(h);
  const entry=h==='claude_code'?{source:plugin}:{source:{source:'local',path:plugin},category:'Productivity',policy:{installation:'AVAILABLE',authentication:'ON_INSTALL'}};
  return json({name,owner:{name:'Dalan'},plugins:[{name:'dalan',...entry}]});
}
function marketplaceNames(dir) {
  return Object.fromEntries(Object.keys(manifests).map(h=>{
    const text=readSmall(path.join(dir,manifests[h][0])), name=parse(text)?.name;
    if(!marketOK(name)||text!==marketText(h,name)) throw Error('the Dalan plugin marketplace has changed');
    return [h,name];
  }));
}
function saveAsset(dir,relative,body) {
  if(!relative.split('/').every(p=>/^[\w.-]+$/.test(p)&&p!=='.'&&p!=='..')) throw Error('unexpected requester asset path');
  const file=path.join(dir,relative);
  fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});
  fs.writeFileSync(file,body,{flag:'wx',mode:0o600});
}
async function build(home,candidate,version,dir,old,legacy) {
  const source=path.join(candidate,'integrations/harnesses');
  const load=relative=>import(pathToFileURL(path.join(candidate,relative)).href);
  const tools=(await load('src/mcp-stdio.mjs')).advertisedToolNames().sort();
  if(!tools.length||tools.some(name=>!/^\w+$/.test(name))) throw Error('invalid plugin tool names');
  const tmp=fs.mkdtempSync(path.join(dir,'.stage-'));
  try {
    for(const h of Object.keys(manifests)) {
      const folder=harnessDir(h);
      const data=h==='claude_code'?(await load('integrations/harnesses/generate-claude.mjs')).claudeFiles()
        :(await load('integrations/harnesses/codex/generate.mjs')).codexFiles();
      const manifest=JSON.parse(data[pluginManifest[h]]);
      if(manifest.name!=='dalan') throw Error('unexpected plugin identity');
      data[pluginManifest[h]]=json({...manifest,version});
      if(h==='claude_code') for(const name of claudeScripts)
        data[name]=fs.readFileSync(path.join(source,'claude',name),'utf8');
      const prev=legacy?.[h], prior=old?readSmall(path.join(dir,old,folder,'.mcp.json')):
        prev&&ownText(path.join(prev.source,prev.market.plugin,'.mcp.json'));
      const mcp=JSON.parse(carryPaths(data['.mcp.json'],prior,home));
      // The executable follows the service even while the plugin stays back. Pin what that process can offer and call.
      const server=mcp.mcpServers.dalan;
      server.env={...server.env,DALAN_HOME:home,DALAN_PLUGIN_TOOLS:tools.join(',')};
      data['.mcp.json']=json(mcp);
      for(const [relative,body] of Object.entries(data)) saveAsset(path.join(tmp,folder),relative,body);
    }
    const {digest}=inventory(tmp);
    let id=version+'-'+digest;
    if(exists(path.join(dir,id))) {
      try {verified(dir,id);return id;}
      catch { // Never repair a damaged folder in place, even if its name matches the installed release.
        id=version+'-'+randomUUID().slice(0,8)+'-'+digest;
      }
    }
    syncRollbackTree(tmp);
    fs.renameSync(tmp,path.join(dir,id));
    syncNamedDirectory(dir,fs);
    return id;
  } finally {fs.rmSync(tmp,{recursive:true,force:true});}
}

export async function prepareRequesterPlugins({home,candidate,version}) {
  if(!enabled(home)) return [];
  if(!versionOK(version)) throw Error('invalid requester integration version');
  const dir=local(home);
  ownedDirectory(dir);
  const old=selection(dir), next=await build(home,candidate,version,dir,old);
  return [{old,next}];
}
function select(dir,id) {
  const tmp=path.join(dir,'.current-'+randomUUID());
  fs.symlinkSync(id,tmp);
  try {fs.renameSync(tmp,path.join(dir,'current'));syncNamedDirectory(dir,fs);}
  finally {fs.rmSync(tmp,{force:true});}
}
export function switchRequesterPlugins(home,plan,{rollback=false,goBack=false,accept}={}) {
  const [step]=plan??[];
  if(!step||step.h) return []; // journals from before fixed folders never authorize a client settings write
  const {old,next}=step, dir=local(home);
  ownedDirectory(dir);
  if(typeof next!=='string'||!generation.test(next)||old!==null&&(typeof old!=='string'||!generation.test(old))) throw Error('invalid plugin update');
  const active=selection(dir);
  if(rollback) {
    if(old&&active!==old&&(active===next||goBack)) {verified(dir,old);select(dir,old);}
    return [];
  }
  if(goBack&&active===next) return []; // recovery after the selection was already made
  const version=next.split('-')[0], review=reviewFile(home,version);
  if(active!==old) throw Error('the selected plugin changed during the update');
  let files, reason;
  try {
    files=verified(dir,next);
    marketplaceNames(dir);
    reason=old?pluginChange(verified(dir,old),files):uncertainPlugin;
  } catch {reason=uncertainPlugin;}
  if(reason&&accept!==next) {
    writeAtomic(review,json({next,reason}));
    return [{reason}];
  }
  if(!files) throw Error('The new plugin files could not be verified. Run dalan service plugins on to rebuild them.');
  marketplaceNames(dir);
  select(dir,next);
  fs.rmSync(review,{force:true});
  return [];
}
export function pruneRequesterPlugins(home,version,previous,plan=[]) {
  if(!enabled(home)) return;
  const dir=local(home);
  ownedDirectory(dir);
  const active=selection(dir);
  for(const entry of fs.readdirSync(dir,{withFileTypes:true})) {
    const id=entry.name;
    if(!entry.isDirectory()||!generation.test(id)||id===active||plan.some(step=>step.old===id||step.next===id)||
      [version,previous].includes(id.split('-')[0])) continue;
    verified(dir,id);
    fs.rmSync(path.join(dir,id),{recursive:true});
  }
}
function reviewAt(home,version) {
  if(!versionOK(version)||!enabled(home)) return null;
  const review=parse(readSmall(reviewFile(home,version)));
  if(typeof review?.next!=='string'||!generation.test(review.next)||!review.next.startsWith(version+'-')||typeof review.reason!=='string') return null;
  try { if(selection(local(home))===review.next) return null; } catch { /* a damaged selection still needs attention */ }
  return {reason:review.reason,token:review.next.slice(-12)};
}

// The fixed folder can be in use even when neither client reports an install.
// Read the selection itself so the warning clears as soon as it is repaired.
export function requesterPluginAttention(home,version) {
  const review=reviewAt(home,version);
  if(review) return {review};
  // Also with plugin updates turned off: that leaves the folder in use, so a person must still hear that it is newer.
  if(!versionOK(version)) return {};
  try {
    const selected=selection(local(home))?.split('-')[0];
    return selected&&compareVersions(selected,version)>0?{newer_marketplace:selected}:{};
  } catch { return {selection_unreadable:true}; }
}

// Called under the service update lock, with the installed package selected by the service receipt.
export async function configureRequesterPlugins({home,candidate,version,action,token,account=accountHome(home)}) {
  const dir=local(home), flag=path.join(dir,'updates');
  if(!['on','off','accept'].includes(action)) throw Error('choose on, off or accept');
  if(action==='off') {
    if(exists(dir)) {ownedDirectory(dir);writeAtomic(flag,'off\n');}
    return 'Plugin updates are off. The current plugin stays in place.';
  }
  if(!versionOK(version)) throw Error('invalid installed version');
  const legacy={};
  if(action==='on') for(const h of Object.keys(manifests)) {
    const rows=registered(home,h,account);
    if(rows.length===1&&rows[0].source!==dir) legacy[h]=rows[0];
  }
  if(action==='accept'&&(!token||reviewAt(home,version)?.token!==token)) throw Error('This plugin change is no longer pending. Run dalan status.');
  fs.mkdirSync(root(home),{recursive:true,mode:0o700});
  ownedDirectory(root(home));
  if(!exists(dir)) {
    const tmp=fs.mkdtempSync(path.join(root(home),'.local-'));
    try {
      for(const h of Object.keys(manifests)) saveAsset(tmp,manifests[h][0],marketText(h,legacy[h]?.name??'dalan-local'));
      select(tmp,await build(home,candidate,version,tmp,null,legacy));
      saveAsset(tmp,'updates','on\n');
      syncRollbackTree(tmp);
      fs.renameSync(tmp,dir);
      syncNamedDirectory(root(home),fs);
    } finally {fs.rmSync(tmp,{recursive:true,force:true});}
  } else {
    ownedDirectory(dir);
    const old=selection(dir), next=await build(home,candidate,version,dir,old);
    if(action==='accept'&&parse(readSmall(reviewFile(home,version)))?.next?.slice(-64)!==next.slice(-64)) throw Error('The plugin changed again. Run dalan service plugins on, then check dalan status.');
    const held=switchRequesterPlugins(home,[{old,next}],{accept:action==='accept'?next:null});
    writeAtomic(flag,'on\n');
    if(held.length) return 'The previous plugin is still in place. Run dalan status to review the change.';
    if(action==='accept') return 'Plugin change accepted. Run dalan status to check for a saved copy.';
  }
  const names=marketplaceNames(dir), folder=shellQuote(dir);
  const replace=legacy.codex&&legacy.codex.name===names.codex?'codex plugin marketplace remove '+shellQuote(names.codex)+' && ':'';
  return ['Later Dalan updates also update this plugin. Register the folder once in each client you use.',
    'Claude Code: claude plugin marketplace add '+folder+' && claude plugin install '+shellQuote('dalan@'+names.claude_code),
    'Codex: '+replace+'codex plugin marketplace add '+folder+' && codex plugin add '+shellQuote('dalan@'+names.codex),
    'Codex hands out work by itself only if you allow it. If you want that, add this line to ~/.codex/AGENTS.md yourself:',
    '  '+CODEX_DELEGATION_LINE,
    'Review any approval requests in the client. Codex saves a copy. Run dalan status after updates.'].join('\n');
}

// Status only shows what it finds, so unlike an update it also reads a file that a group may write or that lies behind a link.
function readOwn(file,limit=1024*1024) {
  try {
    const stat=fs.statSync(file);
    return stat.isFile()&&accountOwns(stat)&&stat.size<=limit?{text:fs.readFileSync(file,'utf8')}:{unreadable:true};
  } catch(error) { return ['ENOENT','ENOTDIR'].includes(error.code)?{}:{unreadable:true}; }
}
const ownText=file=>readOwn(file).text??null;
const compareVersions=(a,b)=>{
  const [x,y]=[a,b].map(value=>value.split('.').map(Number));
  for(let i=0;i<x.length;i++) if(x[i]!==y[i]) return x[i]-y[i];
  return 0;
};
const pluginAt=(h,folder,read)=>{
  const info=typeof folder==='string'&&path.isAbsolute(folder)?parse(read(path.join(folder,pluginManifest[h])).text??null):null;
  return info?.name==='dalan'&&versionOK(info.version)?{version:info.version,folder}:null;
};
// The plugin that the client loads. Claude Code reads one from a local marketplace directly in the marketplace's folder (`readFromFolder` in
// `claude plugin list --json`); its saved copy counts only for an older Claude Code. Codex loads its saved copy.
function installedPlugin(settings,h,{name,source,market},read) {
  if(h==='codex') {
    const cache=path.join(settings,'.codex/plugins/cache',name,'dalan');
    let names=[];try { names=fs.readdirSync(cache); } catch { return null; }
    // Codex names the folder after the version, or `local` in older releases, and loads `local` or else the newest.
    const newest=names.filter(versionOK).sort(compareVersions).at(-1);
    return pluginAt(h,path.join(cache,names.includes('local')?'local':newest??'local'),read);
  }
  const rows=parse(read(path.join(settings,'.claude/plugins/installed_plugins.json')).text??null)?.plugins?.['dalan@'+name];
  const plugin=Array.isArray(rows)&&rows.length?pluginAt(h,path.join(source,market.plugin),read):null;
  if(!plugin) return null;
  // One plugin can be installed for the person and again for a project.
  const saved=[...new Set(rows.map(row=>row?.version).filter(version=>versionOK(version)&&version!==plugin.version))].sort(compareVersions).slice(0,5);
  return {...plugin,saved};
}
// A plugin built by hand can carry a number of its own (1.0.1), which says nothing about its age. Then its files decide.
const claudeScripts=['session-start-inbox.mjs','user-prompt-present.mjs','listen.sh'];
const expectedFiles={codex:codexFiles,claude_code:()=>({...claudeFiles(),
  ...Object.fromEntries(claudeScripts.map(name=>[name,fs.readFileSync(new URL('../integrations/harnesses/claude/'+name,import.meta.url),'utf8')]))})}, expected={};
function sameFiles(h,folder,read,home) {
  try { expected[h]??=Object.entries(expectedFiles[h]()).filter(([name])=>name!==pluginManifest[h]); } catch { return null; }
  const found=expected[h].map(([name,body])=>{const {text,unreadable}=read(path.join(folder,name));return unreadable?null:
    name==='.mcp.json'&&text!==undefined?isDeepStrictEqual(parse(text),JSON.parse(carryPaths(body,text,home))):text===body;});
  return found.includes(false)?false:found.includes(null)?null:true;
}
const looksLikeDalan=(h,text)=>h==='codex'?/^[ \t]*\[marketplaces\.[^\]\n]*dalan/m.test(text):Object.keys(parse(text)??{}).some(name=>name.includes('dalan'));
/** What each client has: `state` is found, none, several, elsewhere (from a folder of another Dalan), unreadable (its settings) or unrecognized (a set-up Dalan does not understand).
 *  Reads at most 4 MB from each settings place. It never runs a program or writes settings. */
export function requesterPluginStatus(home,bridgeVersion,{account=accountHome(home)}={}) {
  const nothing={marketplace_version:null,installed_version:null,matches_bridge:null};
  const look=(h,settings)=>{
    let left=4*1024*1024;
    const read=name=>{const found=readOwn(name,Math.min(left,1024*1024));left-=Buffer.byteLength(found.text??'');return found;}, textOf=name=>read(name).text??null;
    const file=fileFor(settings,h), {text,unreadable}=read(file);
    if(unreadable||(h==='claude_code'&&text!==undefined&&!parse(text))) return {...nothing,state:'unreadable',settings_file:file};
    if(text===undefined) return null;
    // Ten are enough to look at, the ones in this Dalan's home first.
    const ours=row=>sourcePath(home,row.source), listed=entries(h,text);
    const all=[...listed.filter(ours),...listed.filter(row=>!ours(row))].slice(0,10).flatMap(row=>{
      const market=path.isAbsolute(row.source)?dalanMarket(h,row.source,row.name,textOf):null;
      return market?[{...row,market}]:[];
    });
    // The person's settings may name the folder of another Dalan (a trial beside live, a checkout). That one is not ours to judge.
    const rows=settings===home?all:all.filter(ours);
    if(!rows.length&&all.length) return {...nothing,state:'elsewhere',folder:all[0].source};
    if(rows.length>1) return {...nothing,state:'several',marketplaces:rows.map(row=>row.name)};
    if(!rows.length) return looksLikeDalan(h,text)?{...nothing,state:'unrecognized',settings_file:file}:null;
    const [row]=rows, offered=parse(textOf(path.join(row.source,row.market.plugin,pluginManifest[h])))?.version;
    const installed=installedPlugin(settings,h,row,read), fixed=row.source===local(home);
    const comparable=installed&&versionOK(bridgeVersion)&&compareVersions(installed.version,bridgeVersion)<=0;
    const matches=!installed?null:fixed||comparable?installed.version===bridgeVersion:sameFiles(h,installed.folder,read,home);
    return {state:'found',marketplace:row.name,marketplace_version:versionOK(offered)?offered:null,installed_version:installed?.version??null,matches_bridge:matches,
      ...(versionOK(offered)&&offered!==bridgeVersion?{marketplace_differs_from_bridge:true}:{}),...(installed?.saved?.length?{saved_copy_versions:installed.saved}:{}),
      ...(comparable&&!matches?{installed_older_than_bridge:true}:{}),...(installed&&!comparable?{numbered_above_bridge:true}:{}),
      ...(fixed?{automatic:enabled(home)}:ours(row)?{versioned:true}:{})};
  };
  const result=Object.fromEntries(Object.keys(manifests).map(h=>{
    for(const settings of new Set([account,home])) {
      try { const found=look(h,settings);if(found) return [h,found]; } catch { return [h,{...nothing,state:'unreadable',settings_file:fileFor(settings,h)}]; }
    }
    return [h,{...nothing,state:'none'}];
  }));
  return {...result,...requesterPluginAttention(home,bridgeVersion)};
}
