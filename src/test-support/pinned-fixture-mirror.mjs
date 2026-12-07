import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

// Direct Store fixtures bypass the submission scan that normally prepares this mirror.
export function seedPinnedFixtureMirror(origin, workspace, worker, repository) {
  const mirror=path.join(workspace,'mirrors','workers',worker,...repository.split('/'))+'.git';
  fs.mkdirSync(path.dirname(mirror),{recursive:true});
  execFileSync('git',['clone','--quiet','--mirror','--no-hardlinks',origin,mirror],{stdio:'pipe'});
  return mirror;
}
