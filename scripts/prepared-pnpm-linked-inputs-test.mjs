import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseLock,pnpmInputFiles,pnpmUnsupportedReason } from '../src/prepared-pnpm.mjs';

const lock = Buffer.from(`lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      helper:
        specifier: workspace:*
        version: link:packages/helper
  packages/w1: {}
packages: {}
snapshots: {}
`);
test('pin input list includes a linked workspace manifest without its own importer',()=>{
  const parsed=parseLock(String(lock));
  assert.equal(parsed.error,undefined);
  assert.deepEqual(parsed.links.filter(link=>link.target==='packages/helper').map(x=>x.importer),['.']);
  assert.deepEqual(pnpmInputFiles(lock),['package.json','packages/helper/package.json','packages/w1/package.json','pnpm-lock.yaml','pnpm-workspace.yaml']);
  const files=new Map([['pnpm-lock.yaml',lock],['package.json',Buffer.from('{"packageManager":"pnpm@10.0.0"}')],
    ['pnpm-workspace.yaml',Buffer.from('packages:\n  - packages/*\n')]]);
  assert.equal(pnpmUnsupportedReason(name=>files.get(name)??null),null);
  assert.match(pnpmUnsupportedReason(name=>name==='pnpm-workspace.yaml'?Buffer.from('packages:\n  - unrelated/*\n'):files.get(name)??null),/not workspace packages/);
});
