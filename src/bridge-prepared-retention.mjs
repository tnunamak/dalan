import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { acquirePreparedRetention } from './prepared-retention-lock.mjs';
import { checkDirectory, checkParents, readRegular, thawTree } from './prepared-node-modules.mjs';

const HEX=/^[a-f0-9]{64}$/;
const REPO=/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const ENTRY=/^[a-f0-9]{64}\/[a-f0-9]{64}$/;
const HOUR=3600e3;
const sidecar='.bridge-repositories.json';
const markerPrefix='.bridge-repository-';
const markerName=repo=>markerPrefix+createHash('sha256').update(repo).digest('hex');
const none=()=>({renamed:[],deleted:[],live_bytes:0,unattributed_entries:0,over_cap:false});

function ownerJson(file) {
  try {
    const st=fs.lstatSync(file);
    if(!st.isFile()||st.uid!==process.getuid()||(st.mode&0o077)!==0 || st.size>65536) return null;
    return JSON.parse(readRegular(file));
  } catch {return null;}
}
function baseAttribution(entry) {
  const result=ownerJson(path.join(entry,sidecar));
  return Number.isSafeInteger(result?.size)&&result.size>=0&&Array.isArray(result.repos)&&
    result.repos.length>0&&result.repos.every(repo=>typeof repo==='string'&&REPO.test(repo)) ? result : null;
}
function attribution(entry) {
  const recorded=baseAttribution(entry);
  if(!recorded) return null;
  // Additions are independent, write-once records. Concurrent attribution
  // cannot replace a shared JSON array or erase another repository.
  const names=new Set();
  for(const repo of recorded.repos) { if(names.size>=64) break; names.add(repo); }
  // Concurrent attribution can push an entry past 64 repositories (two
  // bridges each adding a different 64th marker). Cap to the 64 oldest
  // markers instead of failing: an over-limit entry stays attributed and
  // prunable rather than unattributed forever.
  const markers=fs.readdirSync(entry).filter(name=>name.startsWith(markerPrefix))
    .map(name=>{try{return{name,mtimeMs:fs.lstatSync(path.join(entry,name)).mtimeMs};}catch{return{name,mtimeMs:0};}})
    .sort((a,b)=>a.mtimeMs-b.mtimeMs||a.name.localeCompare(b.name));
  for(const {name} of markers) {
    if(names.size>=64) break;
    const repo=ownerJson(path.join(entry,name))?.repo;
    if(typeof repo!=='string'||!REPO.test(repo)||markerName(repo)!==name) return null;
    names.add(repo);
  }
  return {size:recorded.size,repos:[...names].sort()};
}
function writeAttributionOnce(entry,dest,record) {
  const temporary=path.join(entry,'.bridge-usage-'+randomUUID());
  try {
    fs.writeFileSync(temporary,JSON.stringify(record),{mode:0o600,flag:'wx'});
    // Publish the whole file without replacement, including on an
    // existing entry at the exact moment another bridge is writing.
    try {fs.linkSync(temporary,path.join(entry,dest));}
    catch(error) {if(error.code!=='EEXIST') throw error;}
  } finally {try {fs.unlinkSync(temporary);} catch {}}
}

function entryParts(treePath) {
  if(typeof treePath!=='string'||!path.isAbsolute(treePath)||!['node_modules','modcache'].includes(path.basename(treePath))) return null;
  const entry=path.dirname(treePath),lock=path.dirname(entry),base=path.dirname(lock);
  const key=path.join(path.basename(lock),path.basename(entry));
  if(!ENTRY.test(key)) return null;
  for(const d of [base,lock,entry]) { checkDirectory(d,true); }
  checkParents(base);
  return {base,entry,key};
}

/** Associate one verified local preparation with the repository that used it. */
export function rememberBridgePreparation(treePath, repo, {allowInitialize=true}={}) {
  if(typeof repo!=='string'||!REPO.test(repo)) return null;
  const item=entryParts(treePath);
  if(!item) return null;
  const release = acquirePreparedRetention(item.base);
  if (!release) return null;
  try {
    // A prune could have won immediately before we acquired the lock.
    if (!fs.lstatSync(item.entry,{throwIfNoEntry:false})?.isDirectory()) return null;
    return rememberPreparedLocked(item,repo,allowInitialize);
  } finally { release(); }
}

function rememberPreparedLocked(item,repo,allowInitialize) {
  writeAttributionOnce(item.base,'.bridge-prepared-store',{version:1});
  let known=attribution(item.entry);
  const sidecarPath=path.join(item.entry,sidecar);
  if(!known) {
    if(!allowInitialize || fs.existsSync(sidecarPath)) return null;
    writeAttributionOnce(item.entry,sidecar,{repos:[repo],size:treeBytes(item.entry)});
    known=attribution(item.entry);
    if(!known) return null;
  }
  if(known.repos.includes(repo)) return item;
  if(known.repos.length>=64) return null; // typed refusal: entry is at the repository limit
  writeAttributionOnce(item.entry,markerName(repo),{repo});
  if(!attribution(item.entry)?.repos.includes(repo)) return null;
  return item;
}

function treeBytes(root) {
  let entries=0;
  const measure=file=>{
    if(++entries>500000) throw new Error('prepared entry too large to measure');
    const st=fs.lstatSync(file);
    let size=st.blocks*512;
    if(st.isDirectory()) for(const name of fs.readdirSync(file)) size+=measure(path.join(file,name));
    return size;
  };
  return measure(root);
}

/**
 * Evicts known, cold entries by rename, then deletes old renamed entries
 * on a later pass. The caller calls this only while no other host check
 * may be using the store; it does not hold a check lock during pruning.
 * defaults maps each repo to owner-confirmed lock/key entries it depends on.
 * Without owner defaults require a newer kept environment in the same store for every attributed repository.
 * An unattributed entry or an unproved replacement stays on disk, even under pressure.
 */
export function pruneBridgePreparedStore({base,bases=base?[base]:[],defaults={},defaultsReadable=true,capBytes,keep=3,now=Date.now(),mayEvict=()=>false}={}) {
  if(!bases.length||!Number.isSafeInteger(capBytes)||capBytes<1||!Number.isSafeInteger(keep)||keep<1||keep>32) return none();
  const result=none();
  const entries=[], doomed=[];
  const identity=(root,key)=>root+'\u0000'+key;
  for(const root of new Set(bases)) {
    checkParents(root);checkDirectory(root,true);
    for(const name of fs.readdirSync(root)) {
      const dir=path.join(root,name);
      if(/^\.bridge-pruned-[a-f0-9-]{36}$/.test(name)) {
        try {checkDirectory(dir,true);if(now-fs.lstatSync(dir).ctimeMs>=HOUR) doomed.push(dir);}catch{}
      }
      if(!HEX.test(name)) continue;
      try {checkDirectory(dir,true);}catch{continue;}
      for(const slot of fs.readdirSync(dir)) {
        if(!HEX.test(slot)) continue;
        const entry=path.join(dir,slot);
        let meta;
        try {
          checkDirectory(entry,true);
          meta=fs.lstatSync(path.join(entry,'metadata.json'));
          if(!meta.isFile()||meta.uid!==process.getuid()||(meta.mode&0o222)!==0) continue;
        } catch {continue;}
        const known=attribution(entry);
        if(!known) {result.unattributed_entries++;continue;}
        const key=name+'/'+slot;
        result.live_bytes+=known.size;
        entries.push({root,entry,key,identity:identity(root,key),meta,size:known.size,repos:known.repos});
      }
    }
  }
  const byKey=new Map(entries.map(entry=>[entry.identity,entry]));
  const ownerSlotsFor=repo=>{
    if(!Object.hasOwn(defaults,repo)) return [];
    const pins=defaults[repo];
    return Array.isArray(pins)&&pins.every(value=>typeof value==='string'&&ENTRY.test(value)) ? pins : [];
  };
  const newest=[...entries].sort((a,b)=>b.meta.mtimeMs-a.meta.mtimeMs||a.key.localeCompare(b.key));
  const kept=new Map(),lockOf=row=>row.key.split('/')[0];
  for(const row of newest) for(const repo of row.repos) {
    const scope=identity(row.root,repo),locks=kept.get(scope)??new Map();
    const lock=lockOf(row);
    if(locks.size<keep&&!locks.has(lock)) {locks.set(lock,row);kept.set(scope,locks);}
  }
  const hasNewerKept=(row,repo)=>{
    for(const candidate of kept.get(identity(row.root,repo))?.values()??[]) {
      if(candidate.meta.mtimeMs<=row.meta.mtimeMs||!byKey.has(candidate.identity)) continue;
      try {
        checkDirectory(candidate.entry,true);
        const meta=fs.lstatSync(path.join(candidate.entry,'metadata.json'));
        if(!meta.isFile()||meta.uid!==process.getuid()||(meta.mode&0o222)!==0||
          meta.dev!==candidate.meta.dev||meta.ino!==candidate.meta.ino||meta.mtimeMs!==candidate.meta.mtimeMs) continue;
        if(!attribution(candidate.entry)?.repos.includes(repo)) continue;
        if(['node_modules','modcache'].some(name=>{
          try {checkDirectory(path.join(candidate.entry,name),true);return true;} catch {return false;}
        })) return true;
      } catch { /* An unproved replacement cannot justify eviction. */ }
    }
    return false;
  };
  for(const row of [...newest].reverse()) {
    if(!defaultsReadable || !row.repos.length) continue;
    // A default pin protects its slot even if attribution to that repo has
    // not yet been observed (lock-identical environments may be shared).
    if(Object.keys(defaults).some(repo=>ownerSlotsFor(repo).includes(row.key))) continue;
    const fallback=row.repos.some(repo=>!Object.hasOwn(defaults,repo));
    const minAge=fallback?24*HOUR:HOUR;
    const recent=row.repos.some(repo=>kept.get(identity(row.root,repo))?.has(lockOf(row)));
    if(now-row.meta.mtimeMs<minAge||(recent&&(fallback||result.live_bytes<=capBytes))) continue;
    if(!mayEvict()) break;
    try {
      const ownerView=attribution(row.entry);
      if(!ownerView||ownerView.repos.join('\n')!==row.repos.join('\n')) continue;
      const before=fs.lstatSync(path.join(row.entry,'metadata.json'));
      if(!before.isFile()||before.uid!==process.getuid()||(before.mode&0o222)!==0||
        before.ino!==row.meta.ino||before.dev!==row.meta.dev||before.mtimeMs!==row.meta.mtimeMs) continue;
      if(row.repos.some(repo=>Object.hasOwn(defaults,repo)
        ?!ownerSlotsFor(repo).some(key=>byKey.has(identity(row.root,key)))
        :!hasNewerKept(row,repo))) continue;
      fs.renameSync(row.entry,path.join(row.root,'.bridge-pruned-'+randomUUID()));
      byKey.delete(row.identity);
      result.live_bytes-=row.size;
      result.renamed.push(row.key);
    } catch { /* active/disappeared/incomplete: retain on disk */ }
  }
  for(const entry of doomed) {
    if(!mayEvict()) break;
    try {thawTree(entry);fs.rmSync(entry,{recursive:true,force:false});result.deleted.push(path.basename(entry));}catch{}
  }
  result.over_cap=result.live_bytes>capBytes;
  return result;
}

/** Private owner config at the bridge's launch boundary; never inferred from a brief. */
export function bridgePreparedRetentionOptions(env=process.env) {
  let capBytes=20*2**30;
  if(env.DALAN_PREPARED_BYTE_CAP!==undefined) {
    const parsed=Number(env.DALAN_PREPARED_BYTE_CAP);
    // A non-integer cap (e.g. "20G") would otherwise disable pruning
    // silently: pruneBridgePreparedStore refuses a non-integer capBytes.
    if(Number.isSafeInteger(parsed)&&parsed>=1) capBytes=parsed;
    else console.error('DALAN_PREPARED_BYTE_CAP is not a positive safe integer; using the default prepared-store byte cap');
  }
  let defaults={}, defaultsReadable=true;
  try {
    const raw=env.DALAN_PREPARED_DEFAULTS_JSON;
    if(raw!==undefined) {
      const parsed=typeof raw==='string'&&raw.length<=65536?JSON.parse(raw):null;
      defaultsReadable=!!parsed&&typeof parsed==='object'&&!Array.isArray(parsed)&&
        Object.entries(parsed).every(([repo,pins])=>REPO.test(repo)&&Array.isArray(pins)&&
          pins.every(value=>typeof value==='string'&&ENTRY.test(value)));
      if(defaultsReadable) defaults=parsed;
    }
  } catch {defaultsReadable=false;}
  return {capBytes,defaults,...(defaultsReadable?{}:{defaultsReadable:false})};
}

/** Preparation itself and the automatic post-publication pass share this chain. */
export function afterBridgePreparation(prepared, repo, options={}) {
  const item=rememberBridgePreparation(prepared?.treePath,repo);
  if(!item) return none();
  const sibling={'prepared-node-modules':'prepared-go-modules','prepared-go-modules':'prepared-node-modules'}[path.basename(item.base)];
  const counterpart=sibling?path.join(path.dirname(item.base),sibling):null;
  const bases=[item.base,...(counterpart&&fs.existsSync(counterpart)?[counterpart]:[])];
  return pruneBridgePreparedStore({...options,bases});
}
