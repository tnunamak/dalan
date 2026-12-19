// Format for already-staged members of an owner-sealed backup. The existing
// snapshot reader/writer authenticates the envelope. No live path discovery,
// apply, or extraction is performed here.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {sealFile,openSealed} from './upgrade-snapshot.mjs';

export const BACKUP_STORES=Object.freeze(['database','keys','receipts','artifacts','acknowledgment_ledger']);
const MAGIC=Buffer.from('DBSET1\n'), MAX_MANIFEST=16*1024*1024, BLOCK=1024*1024;
const bad=message=>Object.assign(new Error('backup_complete_invalid: '+message),{code:'backup_complete_invalid'});
const safe=name=>typeof name==='string'&&name.length>0&&name.length<=4096&&
  name.split('/').every(part=>part&&part!=='.'&&part!=='..'&&!/[\\:\x00-\x1f\x7f]/.test(part));
const openRead=file=>fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
const hash=()=>createHash('sha256');
function stat(fd){
  const s=fs.fstatSync(fd,{bigint:true});
  if(!s.isFile()||s.size>BigInt(Number.MAX_SAFE_INTEGER))throw bad('member is not a bounded regular file');
  return s;
}
const stable=(a,b)=>['dev','ino','size','mtimeNs','ctimeNs'].every(name=>a[name]===b[name]);
function read(fd,buf,at){
  let offset=0;
  while(offset<buf.length){
    const count=fs.readSync(fd,buf,offset,buf.length-offset,at+offset);
    if(!count)break;
    offset+=count;
  }
  return offset;
}
function write(fd,buf){
  let offset=0;
  while(offset<buf.length){
    const count=fs.writeSync(fd,buf,offset,buf.length-offset);
    if(!count)throw bad('staging write did not advance');
    offset+=count;
  }
}
function digest(fd,at,size,target){
  const h=hash(),buffer=Buffer.allocUnsafe(Math.min(BLOCK,size));
  for(let done=0;done<size;){
    const chunk=buffer.subarray(0,Math.min(buffer.length,size-done));
    if(read(fd,chunk,at+done)!==chunk.length)return null;
    h.update(chunk);
    if(target!==undefined)write(target,chunk);
    done+=chunk.length;
  }
  return h.digest('hex');
}
function validate(manifest){
  if(manifest?.version!==1||!Array.isArray(manifest.stores)||manifest.stores.length!==BACKUP_STORES.length)
    throw bad('missing or unrecognized store manifest');
  let size=0;
  for(const [i,store] of manifest.stores.entries()){
    const name=BACKUP_STORES[i];
    if(store?.name!==name||!Array.isArray(store.files))throw bad('missing or unexpected store: '+name);
    if(['database','keys','acknowledgment_ledger'].includes(name)&&!store.files.length)
      throw bad('missing required contents: '+name);
    let previous='';
    const names=new Set();
    for(const file of store.files){
      if(!safe(file?.name)||file.name<=previous||!Number.isSafeInteger(file.size)||file.size<0||!/^[a-f0-9]{64}$/.test(file.sha256??''))
        throw bad('bad or duplicate member in '+name);
      const parts=file.name.split('/');
      if(parts.some((_,j)=>j>0&&names.has(parts.slice(0,j).join('/'))))throw bad('file and directory overlap in '+name);
      names.add(file.name);
      previous=file.name;
      size+=file.size;
      if(!Number.isSafeInteger(size))throw bad('payload length exceeds supported range');
    }
  }
  return size;
}

// staged contains explicit groups of immutable, private copies. A caller must
// stage a consistent SQLite snapshot rather than pass a live database.
export function writeCompletePayload(output,staged){
  if(Object.keys(staged??{}).length!==BACKUP_STORES.length||BACKUP_STORES.some(name=>!Array.isArray(staged?.[name])))
    throw bad('caller must explicitly supply every store');
  const groups=BACKUP_STORES.map(name=>staged[name].map(member=>{
    if(!safe(member?.name)||typeof member.stagedFile!=='string'||!path.isAbsolute(member.stagedFile))
      throw bad('bad staged member in '+name);
    const fd=openRead(member.stagedFile);
    try{
      const first=stat(fd),size=Number(first.size),sha256=digest(fd,0,size);
      if(!sha256||!stable(first,stat(fd)))throw bad('staged member changed in '+name);
      return {name:member.name,file:member.stagedFile,first,size,sha256};
    }finally{fs.closeSync(fd);}
  }).sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0));
  const manifest={version:1,stores:groups.map((group,i)=>({name:BACKUP_STORES[i],files:group.map(({name,size,sha256})=>({name,size,sha256}))}))};
  validate(manifest);
  const header=Buffer.from(JSON.stringify(manifest));
  if(header.length>MAX_MANIFEST)throw bad('store manifest exceeds its size bound');
  const fd=fs.openSync(output,'wx',0o600);
  try{
    const prefix=Buffer.alloc(MAGIC.length+4);
    MAGIC.copy(prefix);prefix.writeUInt32BE(header.length,MAGIC.length);
    write(fd,prefix);write(fd,header);
    for(const group of groups)for(const data of group){
      const src=openRead(data.file);
      try{
        if(!stable(data.first,stat(src))||digest(src,0,data.size,fd)!==data.sha256||!stable(data.first,stat(src)))
          throw bad('a staged member changed during packing');
      }finally{fs.closeSync(src);}
    }
    fs.fsyncSync(fd);
    return manifest;
  }catch(error){
    try{fs.unlinkSync(output);}catch(cleanup){throw new AggregateError([error,cleanup],'complete backup staging cleanup failed');}
    throw error;
  }finally{fs.closeSync(fd);}
}

// The only use of member names is checking/reporting; never extract them.
export function verifyCompletePayload(file){
  const fd=openRead(file);
  try{
    const info=stat(fd),prefix=Buffer.alloc(MAGIC.length+4);
    if(read(fd,prefix,0)!==prefix.length||!prefix.subarray(0,MAGIC.length).equals(MAGIC))throw bad('unrecognized payload');
    const hlen=prefix.readUInt32BE(MAGIC.length);
    if(!hlen||hlen>MAX_MANIFEST)throw bad('invalid manifest size');
    const header=Buffer.alloc(hlen);
    if(read(fd,header,prefix.length)!==hlen)throw bad('manifest is incomplete');
    let manifest;
    try{manifest=JSON.parse(header.toString('utf8'));}catch{throw bad('manifest is not readable');}
    let at=prefix.length+hlen;
    if(!Number.isSafeInteger(at+validate(manifest)))throw bad('payload length exceeds supported range');
    const problems=[];
    for(const store of manifest.stores)for(const entry of store.files){
      const actual=at+entry.size<=Number(info.size)?digest(fd,at,entry.size):null;
      if(actual!==entry.sha256)problems.push({store:store.name,member:entry.name,reason:actual===null?'missing':'digest_mismatch'});
      at+=entry.size;
    }
    if(at<Number(info.size))problems.push({reason:'unexpected_trailing_bytes'});
    if(!stable(info,stat(fd)))throw bad('payload changed during verification');
    return {ok:!problems.length,manifest,problems};
  }finally{fs.closeSync(fd);}
}

export function sealCompletePayload(payload,destination,key,metadata={}){
  if(!verifyCompletePayload(payload).ok)throw bad('cannot seal an incomplete payload');
  sealFile(payload,destination,key,{...metadata,kind:'backup_complete_set',complete_set_version:1});
}
export function verifySealedCompletePayload(file,key,privateScratch){
  const payload=path.join(privateScratch,'complete-set.payload');
  const header=openSealed(file,key,payload);
  try{
    if(header.kind!=='backup_complete_set'||header.complete_set_version!==1)throw bad('not a complete-set backup');
    return {...verifyCompletePayload(payload),header};
  }finally{fs.unlinkSync(payload);}
}
