import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';

// A staging file younger than this is never removed: a writer may still be about to publish it (v3 W2, line 352).
export const ARTIFACT_STAGING_HORIZON_MS=60*60*1000;
export const ARTIFACT_STAGING_PREFIX='.stage-';
export const isArtifactStagingName=name=>/^\.stage-art_[a-zA-Z0-9_-]{8,128}-[0-9a-f]{8}$/.test(name);

function syncDirectory(io,directory) {
  const fd=io.openSync(directory,fs.constants.O_RDONLY|fs.constants.O_DIRECTORY);
  try {io.fsyncSync(fd);} finally {io.closeSync(fd);}
}

/** Publish exact bytes at `file` so a later Store commit may cite them: write to a staging name in the same
 * directory, check length and sha256 from disk, sync the file, link it to its final name without overwriting,
 * remove the staging name, then sync the parent directory (and any `alsoSync` directories). Any failure throws
 * and leaves the caller's transaction uncommitted; it removes what it created. `io` is an injectable fs. */
export function writeArtifactDurably({file,bytes,io=fs,alsoSync=[]}) {
  const dir=path.dirname(file),id=path.basename(file);
  const stage=path.join(dir,`${ARTIFACT_STAGING_PREFIX}${id}-${randomUUID().slice(0,8)}`);
  const expected=createHash('sha256').update(bytes).digest('hex');
  let published=false;
  try {
    const fd=io.openSync(stage,'wx',0o600);
    try {
      for(let off=0;off<bytes.length;) off+=io.writeSync(fd,bytes,off,bytes.length-off);
      io.fsyncSync(fd);
    } finally {io.closeSync(fd);}
    const back=io.readFileSync(stage);
    if(back.length!==bytes.length||createHash('sha256').update(back).digest('hex')!==expected)
      throw Object.assign(new Error('artifact_not_durable: staged bytes differ from the authorized bytes; retry the finish'),{code:'artifact_not_durable'});
    io.linkSync(stage,file);
    published=true;
    io.unlinkSync(stage);
    for(const directory of [dir,...alsoSync]) syncDirectory(io,directory);
  } catch(error) {
    try {io.rmSync(stage,{force:true});} catch {}
    if(published) try {io.rmSync(file,{force:true});} catch {}
    throw error;
  }
}
