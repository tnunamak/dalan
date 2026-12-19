#!/usr/bin/env node
// A directory with more files than one page can be listed in full: each truncated page names the cursor for the next.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { guardedFiles, Workspace } from '../src/workspace.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-list-cursor-'));
try {
  fs.mkdirSync(path.join(dir, 'scripts'));
  for (let i = 0; i < 250; i++) fs.writeFileSync(path.join(dir, 'scripts', `f${String(i).padStart(3, '0')}.mjs`), '');
  fs.mkdirSync(path.join(dir, 'scripts', 'sub'));
  fs.writeFileSync(path.join(dir, 'scripts', 'sub', 'deep.mjs'), '');
  const first = guardedFiles(dir, 'scripts', 200, null);
  assert.equal(first.files.length, 200);
  assert.equal(first.truncated, true);
  const second = guardedFiles(dir, 'scripts', 200, null, first.files.at(-1));
  assert.equal(second.truncated, false);
  assert.equal(second.files.length, 51, 'the second page holds the 50 remaining files and the nested one');
  const all = [...first.files, ...second.files];
  assert.equal(new Set(all).size, 251, 'no file is listed twice or missed');
  assert(all.includes('scripts/sub/deep.mjs'));
  assert.throws(() => guardedFiles(dir, 'scripts', 200, null, 'scripts/missing.mjs'), /cursor not found/);
  fs.mkdirSync(path.join(dir,'withheld'));
  fs.writeFileSync(path.join(dir,'withheld','marker.txt'),'inert omission');
  fs.writeFileSync(path.join(dir,'.GIT'),'inert metadata alias');
  const workspace={ensure:()=>({dir,a:{assignment:{scope_paths:['.'],scope_excluded:[{path:'withheld'}]}}})};
  const list=(start,cursor='')=>Workspace.prototype.list.call(workspace,'fixture','claim','owner',start,300,'worker',cursor);
  for(const start of ['withheld','WITHHELD','withheld/marker.txt']) {
    assert.throws(()=>list(start),/outside scope_paths/);
  }
  assert.throws(()=>list('.GIT'),/invalid project-relative path/);
  assert.throws(()=>Workspace.prototype.read.call(workspace,'fixture','claim','owner','.GIT'),/invalid project-relative path/);
  assert.throws(()=>list('','withheld/marker.txt'),/cursor not found/);
  assert.deepEqual(list('').files,all);
  const deep='only-deep/'+Array.from({length:17},(_,i)=>'d'+i).join('/');
  fs.mkdirSync(path.join(dir,deep),{recursive:true});
  fs.writeFileSync(path.join(dir,deep,'leaf.txt'),'inert depth fixture');
  assert.deepEqual(list('only-deep'),{files:[],truncated:true,depth_limited:true});
  const nested=list('only-deep/d0/d1');
  assert.deepEqual(nested,{files:[deep+'/leaf.txt'],truncated:false});
  fs.writeFileSync(path.join(dir,'only-deep','shallow.txt'),'inert depth fixture');
  assert.deepEqual(list('only-deep'),{files:['only-deep/shallow.txt'],truncated:true,depth_limited:true});
  // Both cutoffs can apply: the shallow cursor does not clear the depth limit.
  fs.writeFileSync(path.join(dir,'only-deep','tail.txt'),'inert second shallow file');
  const mixed=(cursor='')=>Workspace.prototype.list.call(workspace,'fixture','claim','owner','only-deep',1,'worker',cursor);
  assert.deepEqual(mixed(),{files:['only-deep/shallow.txt'],truncated:true,next_cursor:'only-deep/shallow.txt',depth_limited:true});
  assert.deepEqual(mixed('only-deep/shallow.txt'),{files:['only-deep/tail.txt'],truncated:true,depth_limited:true});
  console.log('PASS list_files pages through a 251-file directory with a cursor');
} finally { fs.rmSync(dir, { recursive: true, force: true }); }
