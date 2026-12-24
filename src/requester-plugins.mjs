// Marketplace sources for already-enrolled local Dalan plugins. No installer/cache writes,
// enabling plugins, edits to hook trust, shell commands, or outbound calls.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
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
function sourcePath(home,value) {
  if(!inside(home,value)) return false;
  // Old manual bundles are requester-integrations-VERSION; managed bundles use a version subdirectory.
  const parts=value.slice(home.length+1).split(path.sep);
  return parts.some((part,i)=>/^requester-integrations-v?\d+\.\d+\.\d+$/.test(part)||part==='requester-integrations'&&versionOK(parts[i+1]));
}
function subdir(value) {
  if(typeof value!=='string'||!value.startsWith('./')) return null;
  const parts=value.slice(2).split('/');
  return parts.every(part=>/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(part))?parts.join(path.sep):null;
}
function marketAt(home,h,location,name) {
  if(!sourcePath(home,location)) return null;
  for (const relative of manifests[h]) {
    const doc=parse(readSmall(path.join(location,relative)));
    if(doc?.name!==name||!Array.isArray(doc.plugins)||doc.plugins.length!==1||doc.plugins[0]?.name!=='dalan') continue;
    const entry=doc.plugins[0], source=entry.source;
    if(typeof source!=='string'&&!(source?.source==='local')) continue;
    const plugin=subdir(typeof source==='string'?source:source.path);
    if(plugin&&parse(readSmall(path.join(location,plugin,pluginManifest[h])))?.name==='dalan') return { relative,doc,plugin };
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
const registered=(home,h)=>entries(h,readSmall(fileFor(home,h))).flatMap(row=>{
  const market=marketAt(home,h,row.source,row.name);
  // Only repoint an already local marketplace; a separate install directory must also be verifiably owned by this local account,
  // contain the same single Dalan entry and be under Claude's own marketplace directory.
  if(!market) return [];
  if(h==='claude_code'&&row.install!==row.source) {
    const cacheBase=path.join(home,'.claude/plugins/marketplaces');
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

export async function prepareRequesterPlugins({home,candidate,version}) {
  if(!versionOK(version)) throw Error('invalid requester integration version');
  const targets=Object.keys(manifests).flatMap(h=>{
    const rows=registered(home,h);
    return rows.length===1?[{h,row:rows[0]}]:[]; // ambiguity never makes an enrollment
  });
  if(!targets.length) return [];
  const source=path.join(candidate,'integrations/harnesses');
  const treeRoot=root(home), final=path.join(treeRoot,version);
  fs.mkdirSync(treeRoot,{recursive:true,mode:0o700});
  ownedDirectory(treeRoot);
  const tmp=fs.mkdtempSync(path.join(treeRoot,'.stage-'));
  const plan=[];
  try {
    for(const {h,row} of targets) {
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
      plan.push({h,name:row.name,old:{source:row.source,install:row.install},next:{source:to,install:h==='claude_code'?to:null}});
    }
    asset(tmp,marker,json({version,bundles:plan.map(({h,name})=>({h,name}))}));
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
export function pruneRequesterPlugins(home,version,previous,plan=[]) {
  const treeRoot=root(home);
  if(!fs.existsSync(treeRoot)) return;
  ownedDirectory(treeRoot);
  for(const entry of fs.readdirSync(treeRoot,{withFileTypes:true})) {
    if(!entry.isDirectory()||!versionOK(entry.name)||entry.name===version||entry.name===previous) continue;
    const dir=path.join(treeRoot,entry.name);
    if(plan.some(({old})=>inside(dir,old?.source))) continue;
    if(Object.keys(manifests).some(h=>entries(h,readSmall(fileFor(home,h))).some(row=>inside(dir,row.source)||inside(dir,row.install)))) continue;
    if(parse(readSmall(path.join(dir,marker)))?.version===entry.name) fs.rmSync(dir,{recursive:true,force:true});
  }
}

function installedVersion(home,h,name) {
  const manifestAt=location=>{
    const info=inside(home,location)?parse(readSmall(path.join(location,pluginManifest[h]))):null;
    return info?.name==='dalan'&&versionOK(info.version)?info.version:null;
  };
  if(h==='codex') return manifestAt(path.join(home,'.codex/plugins/cache',name,'dalan/local'));
  const registry=parse(readSmall(path.join(home,'.claude/plugins/installed_plugins.json')));
  const rows=registry?.plugins?.['dalan@'+name];
  if(!Array.isArray(rows)||rows.length!==1) return null;
  const seen=manifestAt(rows[0]?.installPath);
  return seen===rows[0]?.version?seen:null;
}
function olderVersion(installed,bridge) {
  if(!versionOK(installed)||!versionOK(bridge)) return false;
  const a=installed.split('.').map(Number), b=bridge.split('.').map(Number);
  for(let i=0;i<a.length;i++) if(a[i]!==b[i]) return a[i]<b[i];
  return false;
}
export function requesterPluginStatus(home,bridgeVersion) {
  return Object.fromEntries(Object.keys(manifests).map(h=>{
    const rows=registered(home,h), row=rows.length===1?rows[0]:null;
    const offered=row?parse(readSmall(path.join(row.source,row.market.plugin,pluginManifest[h])))?.version:null;
    const installed=row?installedVersion(home,h,row.name):null;
    return [h,{marketplace_version:versionOK(offered)?offered:null,installed_version:installed,
      matches_bridge:installed===null?null:installed===bridgeVersion,
      ...(olderVersion(installed,bridgeVersion)?{installed_older_than_bridge:true}:{})}];
  }));
}
