import { createHash } from 'node:crypto';

const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const simple=value=>typeof value==='string'&&/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/.test(value);
const kinds=new Set(['blob','history','commit','draft','tree']);
const modes=new Set(['100644','100755']);
const MAX_BYTES=4194304;
const order=(a,b)=>a<b?-1:a>b?1:0;
const filePath=value=>typeof value==='string'&&value.length>0&&value.length<=512&&value.isWellFormed()
  &&!/[\\\u0000-\u001f\u007f]/u.test(value)
  &&value.split('/').every(segment=>segment&&segment!=='.'&&segment!=='..'&&segment.toLowerCase()!=='.git');

// A conservative collision key for case/normalization-insensitive targets. Upcase the prior normalized lowercase key
// so names such as final sigma and ordinary sigma cannot become separate paths on an upcasing filesystem.
const folded=value=>value.normalize('NFD').toLowerCase().normalize('NFD').toUpperCase().normalize('NFD');
// A path collides with another when their folded names are the same, or when one is a directory prefix of the other (a file `A` beside `a/b`).
const collides=names=>{
  const all=new Set(names);
  for(const name of names) {
    const parts=name.split('/');
    for(let n=1;n<parts.length;n++) if(all.has(parts.slice(0,n).join('/'))) return true;
  }
  return false;
};

export function inspectPublicationContent(content) {
  if(content?.closure_complete!==true||content.destination_ancestry!=='complete'||content.hidden_transformations!==false||
     !Array.isArray(content.entries)||content.entries.length<1||content.entries.length>1024) return null;
  const keys=new Set(),paths=new Set(),manifest=[];
  let total=0,commit=null;
  for(const entry of content.entries){
    if(!entry||!simple(entry.key)||keys.has(entry.key)||!kinds.has(entry.kind))return null;
    if(entry.kind==='blob'){
      // Case-only or normalization-only path duplicates collide on case-insensitive filesystems.
      if(!modes.has(entry.mode)||!filePath(entry.path)||paths.has(folded(entry.path)))return null;
      paths.add(folded(entry.path));
    }else if(entry.mode!==null||entry.path!==null)return null;
    const raw=entry.bytes_base64;
    if(typeof raw!=='string'||raw.length>MAX_BYTES*2||raw.length%4!==0)return null;
    const bytes=Buffer.from(raw,'base64');
    if(bytes.toString('base64')!==raw||(total+=bytes.length)>MAX_BYTES)return null;
    if(entry.kind==='blob'&&bytes.subarray(0,128).toString('utf8').startsWith('version https://git-lfs.github.com/spec/v1'))return null;
    const sha256=digest(bytes);
    if(entry.kind==='commit'){
      if(commit!==null||!bytes.length)return null;
      commit=sha256;
    }
    keys.add(entry.key);
    manifest.push([entry.key,entry.kind,entry.mode,entry.path,bytes.length,sha256]);
  }
  if(collides([...paths]))return null;
  manifest.sort((a,b)=>order(a[0],b[0]));
  // Only fingerprints leave the content boundary. No raw canary or selected bytes in diagnostics.
  return {sha256:digest(JSON.stringify(['dalan-outgoing-content/v1',manifest])),commit_sha256:commit};
}

export function publicationContentDigest(content) {
  return inspectPublicationContent(content)?.sha256??null;
}
