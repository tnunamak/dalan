import fs from 'node:fs';

// Writers must not publish a journal that the recovery readers cannot open.
export const UPDATE_JOURNAL_MAX_BYTES = 8 * 1024 * 1024;
export const BACKUP_MIGRATION_JOURNAL_MAX_BYTES = 256 * 1024;
export function encodeUpdateJournal(tx) {
  const text=JSON.stringify(tx);
  const limit=tx.backup_migration==null?UPDATE_JOURNAL_MAX_BYTES:BACKUP_MIGRATION_JOURNAL_MAX_BYTES;
  if (Buffer.byteLength(text)>limit) throw new Error('update transaction exceeds the recovery journal size limit');
  return text;
}

export function readUpdateJournalFile(file,{io=fs,maxBytes=UPDATE_JOURNAL_MAX_BYTES}={}) {
  // Only an absence at the initial name lookup counts as no journal. If a
  // previously observed name disappears while reading, treat it as uncertainty.
  const expected=io.lstatSync(file);
  const privateFile=stat=>stat.isFile()&&!stat.isSymbolicLink()&&(stat.mode&0o7777)===0o600&&
    (typeof process.getuid!=='function'||stat.uid===process.getuid());
  const same=stat=>privateFile(stat)&&stat.dev===expected.dev&&stat.ino===expected.ino&&stat.size===expected.size&&
    stat.ctimeMs===expected.ctimeMs&&stat.mtimeMs===expected.mtimeMs;
  if(!privateFile(expected))throw new Error('update transaction must be a private regular file');
  if(!Number.isSafeInteger(expected.size)||expected.size<0||expected.size>maxBytes)
    throw new Error('update transaction exceeds the recovery read limit');
  let fd;
  try {
    fd=io.openSync(file,io.constants.O_RDONLY|io.constants.O_NOFOLLOW|io.constants.O_NONBLOCK);
    if(!same(io.fstatSync(fd)))throw new Error('update transaction must be the same private regular file');
    const bytes=Buffer.alloc(expected.size);
    for(let offset=0;offset<bytes.length;) {
      const count=io.readSync(fd,bytes,offset,bytes.length-offset,offset);
      if(count<=0)throw new Error('update transaction changed while being read');
      offset+=count;
    }
    if(!same(io.fstatSync(fd))||!same(io.lstatSync(file)))throw new Error('update transaction changed while being read');
    return {text:new TextDecoder('utf-8',{fatal:true}).decode(bytes),stat:expected};
  } catch(error) {
    if(error.code==='ENOENT'||error.code==='ENOTDIR')
      throw new Error('update transaction changed while being read',{cause:error});
    throw error;
  } finally {if(fd!==undefined)io.closeSync(fd);}
}
