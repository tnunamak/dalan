// Marketplace sources for already-enrolled local Dalan plugins. No installer/cache writes,
// enabling plugins, edits to hook trust, shell commands, or outbound calls.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { claudeFiles } from '../integrations/harnesses/generate-claude.mjs';
import { codexFiles } from '../integrations/harnesses/codex/generate.mjs';
import { writeAtomic } from './as-files.mjs';

const versionOK=value=>typeof value==='string'&&/^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(value);
const marketOK=name=>typeof name==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(name);
const root=home=>path.join(home,'requester-integrations');
const json=value=>JSON.stringify(value,null,2)+'\n';
const marker='.dalan-requester-generation.json';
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
const inside=(home,value)=>typeof value==='string'&&path.isAbsolute(value)&&value.startsWith(home+path.sep)&&path.normalize(value)===value;
// Claude Code and Codex keep their settings in the home folder of the person's account. Live Dalan may run in a home of its own.
export function accountHome(home) {
  try { const found=os.userInfo().homedir;return path.isAbsolute(found)?found:home; } catch { return home; }
}
function sourcePath(home,value) {
  if(!inside(home,value)) return false;
  // Old manual bundles are requester-integrations-VERSION; managed bundles use a version subdirectory, and one set up by hand
  // may be named market-VERSION or market-VERSION-codex.
  const parts=value.slice(home.length+1).split(path.sep);
  return parts.some((part,i)=>/^requester-integrations-v?\d+\.\d+\.\d+$/.test(part)||part==='requester-integrations'&&/^(?:market-)?\d{1,6}\.\d{1,6}\.\d{1,6}(?:-(?:claude|codex))?$/.test(parts[i+1]??''));
}
function subdir(value) {
  if(typeof value!=='string'||!value.startsWith('./')) return null;
  const parts=value.slice(2).split('/');
  return parts.every(part=>/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(part))?parts.join(path.sep):null;
}
const marketAt=(home,h,location,name)=>sourcePath(home,location)?dalanMarket(h,location,name,readSmall):null;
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
    const [,prefix,key,literal,suffix,newline='']=found;
    if(entry[key]) {entry.ambiguous=true;continue;}
    const value=literal.startsWith("'")?literal.slice(1,-1):parse(literal);
    if(typeof value!=='string') {entry.ambiguous=true;continue;}
    entry[key]={value,i,prefix,suffix,newline};
  }
  for(const [key,entry] of spans) if(marketOK(key)&&!entry.ambiguous&&entry.source_type?.value==='local'&&entry.source)
    rows.push({name:key,source:entry.source.value,install:null,rewrite:to=>{
      const {i,prefix,suffix,newline}=entry.source, updated=[...lines];
      updated[i]=prefix+JSON.stringify(to.source)+suffix+newline;
      return updated.join('');
    }});
  return rows;
}

function entries(h,text) {
  if(h==='codex') return codexEntries(text);
  const doc=parse(text);
  if(!doc||typeof doc!=='object'||Array.isArray(doc)) return [];
  return Object.entries(doc).filter(([name,row])=>marketOK(name)&&row?.source?.source==='directory'&&typeof row.source.path==='string'&&typeof row.installLocation==='string')
    .map(([name,row])=>({name,source:row.source.path,install:row.installLocation,rewrite:to=>json({...doc,[name]:{...row,source:{...row.source,path:to.source},installLocation:to.install}})}));
}
// The registrations in the settings under `settings` whose marketplace folder belongs to the Dalan in `home`.
const registered=(home,h,settings=home)=>entries(h,readSmall(fileFor(settings,h))).flatMap(row=>{
  const market=marketAt(home,h,row.source,row.name);
  // Only repoint an already local marketplace; a separate install directory must also be verifiably owned by this local account,
  // contain the same single Dalan entry and be under Claude's own marketplace directory.
  if(!market) return [];
  if(h==='claude_code'&&row.install!==row.source) {
    const cacheBase=path.join(settings,'.claude/plugins/marketplaces');
    const cached=inside(cacheBase,row.install)&&parse(readSmall(path.join(row.install,market.relative)));
    if(cached?.name!==row.name||cached.plugins?.length!==1||cached.plugins[0]?.name!=='dalan') return [];
  }
  return [{...row,market}];
});
const pathParts=(home,version,h)=>path.join(root(home),version,harnessDir(h));
const asset=(directory,relative,body)=>{
  if(!relative.split('/').every(p=>/^[A-Za-z0-9._-]+$/.test(p)&&p!=='.'&&p!=='..')) throw Error('unexpected requester asset path');
  const file=path.join(directory,...relative.split('/'));
  fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});
  fs.writeFileSync(file,body,{mode:0o600,flag:'wx'});
};
function ownedDirectory(dir) {
  const stat=fs.lstatSync(dir);
  if(!stat.isDirectory()||!accountOwns(stat)||(stat.mode&0o022)!==0||fs.realpathSync(dir)!==dir) throw Error('requester integration directory is not owner-controlled');
}

/** Builds the plugin folders of the new release in Dalan's own home. The returned plan repoints only settings in that same home; for a
 *  plugin registered in the settings of the person's account it only builds the folder that `dalan status` then names. */
export async function prepareRequesterPlugins({home,candidate,version,account=accountHome(home)}) {
  if(!versionOK(version)) throw Error('invalid requester integration version');
  const targets=Object.keys(manifests).flatMap(h=>{
    const rows=registered(home,h);
    if(rows.length===1) return [{h,row:rows[0],repoint:true}]; // ambiguity never makes an enrollment
    const theirs=rows.length||account===home?[]:registered(home,h,account);
    return theirs.length===1?[{h,row:theirs[0],repoint:false}]:[];
  });
  if(!targets.length) return [];
  const source=path.join(candidate,'integrations/harnesses');
  const treeRoot=root(home), final=path.join(treeRoot,version);
  fs.mkdirSync(treeRoot,{recursive:true,mode:0o700});
  ownedDirectory(treeRoot);
  const tmp=fs.mkdtempSync(path.join(treeRoot,'.stage-'));
  const plan=[], bundles=[];
  try {
    for(const {h,row,repoint} of targets) {
      const {market}=row, loc=path.join(tmp,harnessDir(h)), plugin=path.join(loc,market.plugin);
      const module=await import(pathToFileURL(path.join(source,h==='claude_code'?'generate-claude.mjs':'codex/generate.mjs')).href);
      const data=h==='claude_code'?module.claudeFiles():module.codexFiles();
      const manifest=JSON.parse(data[pluginManifest[h]]);
      if(manifest.name!=='dalan') throw Error('authenticated requester integration plugin identity differs');
      data[pluginManifest[h]]=json({...manifest,version});
      if(h==='claude_code') for(const name of ['session-start-inbox.mjs','user-prompt-present.mjs'])
        data[name]=fs.readFileSync(path.join(source,'claude',name),'utf8');
      for(const [relative,body] of Object.entries(data)) asset(plugin,relative,body);
      const oldEntry=market.doc.plugins[0];
      asset(loc,market.relative,json({...market.doc,plugins:[{...oldEntry,...(Object.hasOwn(oldEntry,'version')?{version}:{})}]}));
      const to=pathParts(home,version,h);
      bundles.push({h,name:row.name});
      if(repoint) plan.push({h,name:row.name,old:{source:row.source,install:row.install},next:{source:to,install:h==='claude_code'?to:null}});
    }
    asset(tmp,marker,json({version,bundles}));
    if(fs.existsSync(final)) {
      ownedDirectory(final);
      // An earlier attempt may have completed staging but not switched. Reuse only the exact same built bytes.
      const compare=(dir,other)=>{
        const files=fs.readdirSync(dir).sort();
        if(JSON.stringify(files)!==JSON.stringify(fs.readdirSync(other).sort())) throw Error('requester generation differs from authenticated assets');
        for(const name of files) {
          const a=path.join(dir,name), b=path.join(other,name);
          if(fs.lstatSync(a).isDirectory()) {ownedDirectory(b);compare(a,b);}
          else if(readSmall(a)!==readSmall(b)||readSmall(b)==null) throw Error('requester generation differs from authenticated assets');
        }
      };
      compare(tmp,final);
    } else {
      fs.renameSync(tmp,final);
      const fd=fs.openSync(treeRoot,'r');
      try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    }
    return plan;
  } finally {fs.rmSync(tmp,{recursive:true,force:true});}
}

const same=(a,b)=>a.source===b.source&&a.install===b.install;
// Plans journal just enrollment pointers, never settings files, credentials, or policy.
export function switchRequesterPlugins(home,plan,{rollback=false}={}) {
  const skipped=[];
  for(const {h,name,old,next} of plan??[]) {
    const identified=Object.hasOwn(manifests,h)&&marketOK(name);
    const skip=reason=>skipped.push({...(identified?{h,name}:{}),reason});
    if(!identified||!sourcePath(home,old?.source)||!sourcePath(home,next?.source)||
      (h==='claude_code'&&(!inside(home,old.install)||next.install!==next.source))) {
      skip('invalid_plan'); continue;
    }
    const [from,to]=rollback?[next,old]:[old,next];
    const file=fileFor(home,h), raw=readSmall(file), row=entries(h,raw).find(entry=>entry.name===name);
    // Do not clobber a registration changed by the harness or the owner during a switch or rollback.
    if(!row) { skip('registration_unavailable'); continue; }
    if(!same(row,from)) { skip('registration_changed'); continue; }
    if(!marketAt(home,h,to.source,name)) { skip('marketplace_unverified'); continue; }
    const updated=row.rewrite(to), current=readSmall(file);
    if(raw!==current) { skip('registration_changed'); continue; }
    writeAtomic(file,updated,{mode:fs.lstatSync(file).mode&0o777});
  }
  return skipped;
}
export function pruneRequesterPlugins(home,version,previous,plan=[],account=accountHome(home)) {
  const treeRoot=root(home);
  if(!fs.existsSync(treeRoot)) return;
  ownedDirectory(treeRoot);
  for(const entry of fs.readdirSync(treeRoot,{withFileTypes:true})) {
    if(!entry.isDirectory()||!versionOK(entry.name)||entry.name===version||entry.name===previous) continue;
    const dir=path.join(treeRoot,entry.name);
    if(plan.some(({old})=>inside(dir,old?.source))) continue;
    if([home,account].some(settings=>Object.keys(manifests).some(h=>entries(h,readOwn(fileFor(settings,h)).text??null).some(row=>inside(dir,row.source)||inside(dir,row.install))))) continue;
    if(parse(readSmall(path.join(dir,marker)))?.version===entry.name) fs.rmSync(dir,{recursive:true,force:true});
  }
}

// Status only shows what it finds, so unlike an update it also reads a file that a group may write or that lies behind a link.
function readOwn(file) {
  try {
    const stat=fs.statSync(file);
    return stat.isFile()&&accountOwns(stat)&&stat.size<=1024*1024?{text:fs.readFileSync(file,'utf8')}:{unreadable:true};
  } catch(error) { return ['ENOENT','ENOTDIR'].includes(error.code)?{}:{unreadable:true}; }
}
const ownText=file=>readOwn(file).text??null;
const compareVersions=(a,b)=>{
  const [x,y]=[a,b].map(value=>value.split('.').map(Number));
  for(let i=0;i<x.length;i++) if(x[i]!==y[i]) return x[i]-y[i];
  return 0;
};
const pluginAt=(h,folder)=>{
  const info=typeof folder==='string'&&path.isAbsolute(folder)?parse(ownText(path.join(folder,pluginManifest[h]))):null;
  return info?.name==='dalan'&&versionOK(info.version)?{version:info.version,folder}:null;
};
// The copy of the plugin that the client loads.
function installedPlugin(settings,h,name) {
  if(h==='codex') {
    const cache=path.join(settings,'.codex/plugins/cache',name,'dalan');
    let names=[];try { names=fs.readdirSync(cache); } catch { return null; }
    // Codex names the folder after the version, or `local` in older releases, and loads `local` or else the newest.
    const newest=names.filter(versionOK).sort(compareVersions).at(-1);
    return pluginAt(h,path.join(cache,names.includes('local')?'local':newest??'local'));
  }
  const rows=parse(ownText(path.join(settings,'.claude/plugins/installed_plugins.json')))?.plugins?.['dalan@'+name];
  if(!Array.isArray(rows)||!rows.length||rows.length>20) return null;
  // One plugin can be installed for the person and again for a project. The oldest copy is the one to report.
  const found=rows.map(row=>{const plugin=pluginAt(h,row?.installPath);return plugin?.version===row?.version?plugin:null;});
  return found.includes(null)?null:found.sort((a,b)=>compareVersions(a.version,b.version))[0];
}
// A plugin built by hand can carry a number of its own (1.0.1), which says nothing about its age. Then its files decide.
const expectedFiles={claude_code:()=>claudeFiles(),codex:()=>codexFiles()}, expected={};
function sameFiles(h,folder) {
  try { expected[h]??=Object.entries(expectedFiles[h]()).filter(([name])=>name!==pluginManifest[h]); } catch { return null; }
  return expected[h].every(([name,body])=>ownText(path.join(folder,name))===body);
}
const looksLikeDalan=(h,text)=>h==='codex'?/^\s*\[marketplaces\.[^\]\n]*dalan/m.test(text):Object.keys(parse(text)??{}).some(name=>name.includes('dalan'));
/** What each client has: `state` is found, none, several, elsewhere (from a folder of another Dalan), unreadable (its settings) or unrecognized (a set-up Dalan does not understand).
 *  Reads a few small files, never runs a program and never throws. */
export function requesterPluginStatus(home,bridgeVersion,{account=accountHome(home)}={}) {
  const nothing={marketplace_version:null,installed_version:null,matches_bridge:null};
  const look=(h,settings)=>{
    const file=fileFor(settings,h), {text,unreadable}=readOwn(file);
    if(unreadable||(h==='claude_code'&&text!==undefined&&!parse(text))) return {...nothing,state:'unreadable',settings_file:file};
    if(text===undefined) return null;
    const all=entries(h,text).slice(0,50).flatMap(row=>{
      const market=path.isAbsolute(row.source)?dalanMarket(h,row.source,row.name,ownText):null;
      return market?[{...row,market}]:[];
    });
    // The person's settings may name the folder of another Dalan (a trial beside live, a checkout). That one is not ours to judge.
    const rows=settings===home?all:all.filter(row=>sourcePath(home,row.source));
    if(!rows.length&&all.length) return {...nothing,state:'elsewhere',folder:all[0].source};
    if(rows.length>1) return {...nothing,state:'several',marketplaces:rows.map(row=>row.name)};
    if(!rows.length) return looksLikeDalan(h,text)?{...nothing,state:'unrecognized',settings_file:file}:null;
    const [row]=rows, offered=parse(ownText(path.join(row.source,row.market.plugin,pluginManifest[h])))?.version;
    const installed=installedPlugin(settings,h,row.name), target=pathParts(home,bridgeVersion,h);
    const comparable=installed&&versionOK(bridgeVersion)&&compareVersions(installed.version,bridgeVersion)<=0;
    const matches=!installed?null:comparable?installed.version===bridgeVersion:sameFiles(h,installed.folder);
    return {state:'found',marketplace:row.name,marketplace_version:versionOK(offered)?offered:null,installed_version:installed?.version??null,matches_bridge:matches,
      ...(comparable&&!matches?{installed_older_than_bridge:true}:{}),...(installed&&!comparable?{numbered_above_bridge:true}:{}),
      // The folder of this release, when the update has built it: refresh from there.
      ...(row.source!==target&&dalanMarket(h,target,row.name,ownText)?{refresh_folder:target}:{})};
  };
  return Object.fromEntries(Object.keys(manifests).map(h=>{
    for(const settings of new Set([account,home])) {
      try { const found=look(h,settings);if(found) return [h,found]; } catch { return [h,{...nothing,state:'unreadable',settings_file:fileFor(settings,h)}]; }
    }
    return [h,{...nothing,state:'none'}];
  }));
}
