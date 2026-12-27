import fs from 'node:fs';
import path from 'node:path';
import {syncNamedDirectory,syncRollbackTree} from './restore-start-fence.mjs';

// Make the release tree durable before publishing its directory name. The
// caller has already checked the release; this does not validate its contents.
// Reusing that name after an interrupted or failed parent sync needs the same
// durability check, without renaming or deleting it again.
export function persistReleaseDirectory(source,destination,io=fs) {
  syncRollbackTree(source,io);
  if(source!==destination)io.renameSync(source,destination);
  syncNamedDirectory(path.dirname(destination),io);
}
