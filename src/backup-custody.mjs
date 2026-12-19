import fs from 'node:fs';
import path from 'node:path';

export function syncBackupDirectory(directory,io=fs) {
  const fd=io.openSync(directory,'r');
  try {io.fsyncSync(fd);} finally {io.closeSync(fd);}
}

// sealFile has synced the bytes. Persist the exact destination name before a
// checkpoint can refer to it. A failure here cannot authorize unlink.
export function checkpointBackupCopy(file,write,{io=fs}={}) {
  try {
    const before=io.lstatSync(file,{bigint:true});
    if(!before.isFile())throw new Error('backup destination is not a regular file');
    syncBackupDirectory(path.dirname(file),io);
    const after=io.lstatSync(file,{bigint:true});
    if(!after.isFile()||['dev','ino','size','mtimeNs','ctimeNs'].some(key=>before[key]!==after[key]))
      throw new Error('backup destination changed before checkpoint');
    return write();
  }
  catch(cause) {
    throw Object.assign(new Error(`Backup custody for ${file} must be reconciled. The copy was not removed; verify the exact copy and checkpoint before relying on them.`,{cause}),
      {code:'backup_copy_reconciliation_required',copy:file});
  }
}
