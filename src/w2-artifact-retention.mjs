import fs from 'node:fs';
import {createHash} from 'node:crypto';

export const DAY_MS=86400000;
const MAX_SECONDS=30*DAY_MS/1000;
const MAX_BYTES=8*1024*1024;
const positive=value=>Number.isSafeInteger(value)&&value>0;

export function normalizeW2Horizon(input) {
  if(input===undefined)return null;
  if(!input||Object.getPrototypeOf(input)!==Object.prototype||
    Object.keys(input).some(key=>!['kind','minimum_seconds','accept_seconds'].includes(key))||
    input.kind!=='owner-report'||!positive(input.minimum_seconds))
    throw new Error('invalid w2_return: expected owner-report and positive minimum_seconds');
  const minimum=input.minimum_seconds;
  const accepted=input.accept_seconds;
  if(accepted!==undefined&&(!positive(accepted)||accepted>MAX_SECONDS||accepted>=minimum))
    throw new Error('invalid w2_return: accept_seconds must be an explicit shorter supported horizon');
  if(minimum>MAX_SECONDS&&accepted===undefined)
    throw new Error('w2_horizon_unavailable: only up to 30 days is supported for owner-report bytes');
  return {kind:'owner-report',seconds:accepted??minimum,minimum_seconds:minimum};
}

function protectedRead(row) {
  const fd=fs.openSync(row.path,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
  try {
    const stat=fs.fstatSync(fd);
    if(!stat.isFile()||stat.size!==row.size)return null;
    const bytes=Buffer.alloc(row.size);let offset=0;
    while(offset<bytes.length) {
      const n=fs.readSync(fd,bytes,offset,bytes.length-offset,offset);
      if(!n)return null;
      offset+=n;
    }
    // The exact byte length and digest must come from the same open descriptor.
    return fs.fstatSync(fd).size===row.size?bytes:null;
  } finally {fs.closeSync(fd);}
}

export function readVerifiedOwnerBytes(row,reader=protectedRead) {
  if(!row||row.kind!=='owner-report'||row.sealed!==1||!positive(row.size)||row.size>MAX_BYTES||
    !/^[0-9a-f]{64}$/.test(row.sha256??''))return null;
  try {
    const bytes=reader(row);
    return Buffer.isBuffer(bytes)&&bytes.length===row.size&&createHash('sha256').update(bytes).digest('hex')===row.sha256
      ? bytes:null;
  } catch {return null;}
}

export function exactOwnerArtifact(db,requestId,ref) {
  if(!ref||ref.kind!=='owner-report'||typeof ref.artifact_id!=='string')return null;
  const row=db.prepare("SELECT * FROM artifacts WHERE id=? AND request_id=? AND kind='owner-report' AND sealed=1")
    .get(ref.artifact_id,requestId);
  return row&&row.size===ref.size&&row.sha256===ref.sha256?row:null;
}
