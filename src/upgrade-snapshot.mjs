// The sealed pre-upgrade copy of the bridge database. The copy is encrypted to a key only the owner holds, and every chunk is authenticated, so
// a changed, cut-short or foreign file is refused instead of read. Nothing here writes a plain copy: with no usable key the caller gets the typed
// `owner_key_required` refusal and must not go on to change the database.
//
// File layout: MAGIC | u32 header length | header JSON | chunks. Each chunk is u32 length | AES-256-GCM ciphertext | 16-byte tag.
// The header is public (schema, who sealed it, the history digest) but is bound into every chunk as additional data. The chunk counter and a
// "last chunk" flag are bound too, so reordering or truncating chunks fails authentication.
import fs from 'node:fs';
import path from 'node:path';
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';

const MAGIC = Buffer.from('DALANSNAP1\n');
const CHUNK = 1 << 20;
const TAG = 16;
const INFO = 'dalan pre-upgrade snapshot v1';

export const ownerKeyRequired = detail => Object.assign(new Error(`owner_key_required: ${detail} The pre-upgrade copy is encrypted to the owner's storage key, so Dalan will not make or open one without it, and will not fall back to a plain copy. Restore bridge.db.secrets/storage.key from your key backup (see docs/operations.md#backup-and-operational-rollback), then try again. Nothing was changed.`), { code: 'owner_key_required' });

// The key file the database's subscription storage already keeps: 32 random bytes, mode 0600, beside the database in `<file>.secrets/`.
export function readOwnerKey(dbFile) {
  const dir = path.join(fs.realpathSync(path.dirname(path.resolve(dbFile))), `${path.basename(dbFile)}.secrets`), keyFile = path.join(dir, 'storage.key');
  let stat;
  try { stat = fs.lstatSync(keyFile); } catch { throw ownerKeyRequired(`the storage key ${keyFile} is missing.`); }
  if (!stat.isFile() || (stat.mode & 0o777) !== 0o600 || (typeof process.getuid === 'function' && stat.uid !== process.getuid())) throw ownerKeyRequired(`the storage key ${keyFile} must be a regular file with mode 0600 that you own.`);
  const key = fs.readFileSync(keyFile);
  if (key.length !== 32) throw ownerKeyRequired(`the storage key ${keyFile} is not 32 bytes.`);
  return key;
}

// A separate key for this one purpose, so the storage key itself never encrypts a second kind of data.
export const snapshotKey = storageKey => Buffer.from(hkdfSync('sha256', storageKey, Buffer.alloc(0), INFO, 32));
const keyId = key => createHash('sha256').update('key id\n').update(key).digest('hex').slice(0, 16);

const corrupt = file => Object.assign(new Error(`restore_unreadable: ${file} is a sealed copy that failed its authentication check (it was changed, cut short or is damaged); nothing was changed. Try an older copy: dalan restore --list`), { code: 'restore_unreadable' });

export function readSealedHeader(file,{noFollow=false}={}) {
  let fd;
  try {
    fd = fs.openSync(file, noFollow ? fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK : 'r');
    const head = Buffer.alloc(MAGIC.length + 4);
    if (fs.readSync(fd, head, 0, head.length, 0) !== head.length || !head.subarray(0, MAGIC.length).equals(MAGIC)) return null;
    const length = head.readUInt32BE(MAGIC.length);
    if (length > 65536) return null;
    const raw = Buffer.alloc(length);
    if (fs.readSync(fd, raw, 0, length, head.length) !== length) return null;
    return { header: JSON.parse(raw.toString('utf8')), raw, offset: head.length + length };
  } catch { return null; } finally { if (fd !== undefined) fs.closeSync(fd); }
}
export const isSealed = file => readSealedHeader(file) !== null;

const aad = (headerHash, counter, final) => { const out = Buffer.alloc(37); headerHash.copy(out); out.writeUInt32BE(counter, 32); out[36] = final ? 1 : 0; return out; };
const ivOf = (prefix, counter) => { const out = Buffer.alloc(12); prefix.copy(out); out.writeUInt32BE(counter, 8); return out; };

const snapshotIOError=cause=>Object.assign(new Error('Snapshot write or exact byte readback was not confirmed.',{cause}),{code:'snapshot_write_unconfirmed'});
function readExactly(io,fd,bytes,position) {
  for(let offset=0;offset<bytes.length;) {
    const count=io.readSync(fd,bytes,offset,bytes.length-offset,position+offset);
    if(!Number.isSafeInteger(count)||count<=0||count>bytes.length-offset)throw snapshotIOError();
    offset+=count;
  }
  return bytes;
}
function writeChecked(io,fd,bytes,position) {
  try {
    for(let offset=0;offset<bytes.length;) {
      const count=io.writeSync(fd,bytes,offset,bytes.length-offset,position+offset);
      if(!Number.isSafeInteger(count)||count<=0||count>bytes.length-offset)throw snapshotIOError();
      offset+=count;
    }
    if(!bytes.equals(readExactly(io,fd,Buffer.alloc(bytes.length),position)))throw snapshotIOError();
  } catch(error) {
    if(error?.code==='snapshot_write_unconfirmed')throw error;
    throw snapshotIOError(error);
  }
  return position+bytes.length;
}
const sameSnapshot=(a,b)=>a.dev===b.dev&&a.ino===b.ino&&a.size===b.size&&a.mtimeMs===b.mtimeMs&&a.ctimeMs===b.ctimeMs;
function syncSnapshotDirectory(io,parent) {
  const directory=io.openSync(parent,'r');
  try {io.fsyncSync(directory);} finally {io.closeSync(directory);}
}
function publishSnapshot(dest,io,produce,verify=null) {
  const stage=`${dest}.snapshot-${process.pid}-${randomBytes(8).toString('hex')}.tmp`;
  const parent=path.dirname(dest);
  let fd,created=false,linkAttempted=false;
  try {
    fd=io.openSync(stage,'wx+',0o600);created=true;
    let length=0;
    const result=produce(bytes=>{length=writeChecked(io,fd,bytes,length);});
    io.fchmodSync(fd,0o600);
    io.fsyncSync(fd);
    const complete=io.fstatSync(fd);
    if(!complete.isFile()||complete.size!==length)throw snapshotIOError();
    const close=fd;fd=undefined;io.closeSync(close);
    // A sealed writer also runs the existing authenticated frame reader on its
    // completed private output before exposing the final filename.
    if(verify)verify(stage);
    if(!sameSnapshot(complete,io.lstatSync(stage)))throw snapshotIOError();
    linkAttempted=true;
    io.linkSync(stage,dest); // exclusive switch; never replace a previous copy
    syncSnapshotDirectory(io,parent);
    const named=io.lstatSync(dest);
    if(named.dev!==complete.dev||named.ino!==complete.ino||named.size!==length||!named.isFile())throw snapshotIOError();
    io.unlinkSync(stage);created=false;
    syncSnapshotDirectory(io,parent);
    const retained=io.lstatSync(dest);
    if(!retained.isFile()||retained.dev!==complete.dev||retained.ino!==complete.ino||
        retained.size!==length||retained.mtimeMs!==complete.mtimeMs)throw snapshotIOError();
    return result;
  } catch(cause) {
    if(linkAttempted&&cause?.code!=='EEXIST')
      throw Object.assign(new Error(`Snapshot publication at ${dest} was not confirmed. A visible destination was not removed; verify its custody before relying on it.`,{cause}),
        {code:'snapshot_publication_unconfirmed',copy:dest});
    throw cause;
  } finally {
    if(fd!==undefined)try {io.closeSync(fd);} catch { /* preserve the primary failure */ }
    if(created)try {io.unlinkSync(stage);} catch { /* only this writer's private stage; never unlink the destination */ }
  }
}

// Encrypt the private source into a private sibling, then publish a complete
// copy at the requested name. The v1 header and frame encoding are unchanged.
export function sealFile(plainFile,destFile,key,meta,{io=fs,noFollow=false,expected=null}={}) {
  return sealSnapshot(destFile,key,meta,io,consume=>{
    const input=io.openSync(plainFile,noFollow?fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK:'r');
    let primary;
    try {
      const before=io.fstatSync(input),size=before.size;
      if(!before.isFile()||(noFollow&&before.nlink!==1))throw snapshotIOError();
      consume(size,(buffer,length,position)=>{
        const read=io.readSync(input,buffer,0,length,position);
        if(read===0&&position<size)throw new Error(`sealFile: ${plainFile} shrank during the read (ended before ${size} bytes, at ${position}); the sealed copy was not finished.`);
        return read;
      });
      const after=io.fstatSync(input);
      if(!sameSnapshot(before,after))
        throw new Error(`sealFile: ${plainFile} changed during the read (size ${before.size} to ${after.size}); the sealed copy was not finished.`);
    } catch(error) {primary=error;throw error;}
    finally {try {io.closeSync(input);} catch(error) {if(!primary)throw error;}}
  },expected);
}

// Small manifests stay in memory: the custody volume never holds a plaintext manifest.
export function sealSnapshotBytes(bytes,destFile,key,meta,{io=fs}={}) {
  if(!Buffer.isBuffer(bytes))throw new TypeError('snapshot input must be bytes');
  return sealSnapshot(destFile,key,meta,io,consume=>{
    consume(bytes.length,(buffer,length,position)=>bytes.copy(buffer,0,position,position+length));
  });
}

function sealSnapshot(destFile,key,meta,io,source,expected=null) {
  const prefix=randomBytes(8);
  const raw=Buffer.from(JSON.stringify({...meta,v:1,key_id:keyId(key),chunk:CHUNK,nonce_prefix:prefix.toString('base64')}));
  const headerHash=createHash('sha256').update(raw).digest();
  return publishSnapshot(destFile,io,write=>{
    const front=Buffer.alloc(4);
    front.writeUInt32BE(raw.length);
    write(Buffer.concat([MAGIC,front,raw]));
    source((size,read)=>{
      const buffer=Buffer.alloc(CHUNK);
      let position=0,counter=0;
      do {
        const want=Math.min(CHUNK,size-position);
        const length=read(buffer,want,position);
        if(!Number.isSafeInteger(length)||length<0||length>want||(length===0&&position<size))throw snapshotIOError();
        position+=length;
        const final=position>=size;
        const cipher=createCipheriv('aes-256-gcm',key,ivOf(prefix,counter));
        cipher.setAAD(aad(headerHash,counter,final));
        const body=Buffer.concat([cipher.update(buffer.subarray(0,length)),cipher.final()]);
        const lead=Buffer.alloc(4);lead.writeUInt32BE(body.length);
        write(Buffer.concat([lead,body,cipher.getAuthTag()]));
        counter+=1;
        if(final)break;
      } while(true);
    });
  },stage=>verifySealedFile(stage,key,{io,expected}));
}

// The same v1 authenticated reader serves normal opens and no-output integrity
// checks. A completed header alone cannot stand in for all authenticated frames.
function readAuthenticatedSnapshot(file,key,io,consume,noFollow) {
  const input=io.openSync(file,noFollow?fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK:'r');
  try {
    const before=io.fstatSync(input),size=before.size;
    if(!before.isFile())throw corrupt(file);
    let header,raw,position;
    try {
      const head=readExactly(io,input,Buffer.alloc(MAGIC.length+4),0);
      if(!head.subarray(0,MAGIC.length).equals(MAGIC))throw corrupt(file);
      const length=head.readUInt32BE(MAGIC.length);
      if(length>65536)throw corrupt(file);
      raw=readExactly(io,input,Buffer.alloc(length),head.length);
      header=JSON.parse(raw.toString('utf8'));position=head.length+length;
    } catch {throw corrupt(file);}
    if(header.v!==1||header.key_id!==keyId(key))throw ownerKeyRequired(`this copy was sealed with a different key than the one in this home (${header.key_id??'unknown'}).`);
    const headerHash=createHash('sha256').update(raw).digest(),prefix=Buffer.from(String(header.nonce_prefix),'base64');
    let counter=0,done=false;
    while(position<size) {
      let plain;
      try {
        const lead=readExactly(io,input,Buffer.alloc(4),position);
        const length=lead.readUInt32BE(0);
        if(length>header.chunk||length>CHUNK||position+4+length+TAG>size)throw corrupt(file);
        const body=readExactly(io,input,Buffer.alloc(length+TAG),position+4);
        position+=4+body.length;
        const decipher=createDecipheriv('aes-256-gcm',key,ivOf(prefix,counter));
        decipher.setAAD(aad(headerHash,counter,position>=size));
        decipher.setAuthTag(body.subarray(length));
        plain=Buffer.concat([decipher.update(body.subarray(0,length)),decipher.final()]);
      } catch {throw corrupt(file);}
      consume(plain);
      counter+=1;
      if(position>=size)done=true;
    }
    if(!done||!sameSnapshot(before,io.fstatSync(input)))throw corrupt(file);
    return header;
  } finally {io.closeSync(input);}
}
export function verifySealedFile(file,key,{io=fs,expected=null}={}) {
  if(expected===null)return readAuthenticatedSnapshot(file,key,io,()=>{},true);
  const h=createHash('sha256');let size=0;
  const header=readAuthenticatedSnapshot(file,key,io,bytes=>{h.update(bytes);size+=bytes.length;},true);
  if(size!==expected.size||h.digest('hex')!==expected.sha256)throw snapshotIOError();
  return header;
}

// The authenticated plaintext is written completely to an exclusive sibling;
// nothing reaches the requested name until all chunks and final size verify.
export function openSealed(file,key,outFile,{io=fs,noFollow=false}={}) {
  return publishSnapshot(outFile,io,write=>readAuthenticatedSnapshot(file,key,io,write,noFollow));
}

export function readSnapshotBytes(file,key,maxBytes,{io=fs}={}) {
  let size=0;
  const parts=[];
  const header=readAuthenticatedSnapshot(file,key,io,part=>{
    size+=part.length;
    if(size>maxBytes)throw snapshotIOError();
    parts.push(part);
  },true);
  return {header,bytes:Buffer.concat(parts,size)};
}
