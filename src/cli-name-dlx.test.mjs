import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {packageInNpxCache} from './cli-name.mjs';

test('temporary package instances are refused without refusing global pnpm packages', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-dlx-fixture-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const key = 'a'.repeat(64);
  const create = (...parts) => {
    const dir = path.join(root, ...parts);
    fs.mkdirSync(dir, {recursive: true});
    return dir;
  };
  const linux = create('.cache', 'pnpm', 'dlx', key, '123a-abc', 'node_modules', '.pnpm', 'example', 'node_modules', 'example');
  const mac = create('Library', 'Caches', 'pnpm', 'dlx', key, '123a-abc', 'node_modules', 'example');
  const custom = create('custom-cache', 'dlx', key, 'pkg', 'node_modules', 'example');
  assert.equal(packageInNpxCache(linux), true);
  assert.equal(packageInNpxCache(mac), true);
  assert.equal(packageInNpxCache(custom), true);
  assert.equal(packageInNpxCache(create('.npm', '_npx', '1234', 'node_modules', 'example')), true);
  assert.equal(packageInNpxCache(create('.local', 'share', 'pnpm', 'global', '5', 'node_modules', '.pnpm', 'example', 'node_modules', 'example')), false);
  assert.equal(packageInNpxCache(create('Library', 'pnpm', 'global', '5', 'node_modules', 'example')), false);
  // An alias resolves to the actual package; do not run or install anything.
  const alias = path.join(root, 'package-alias');
  fs.symlinkSync(linux, alias, 'dir');
  assert.equal(packageInNpxCache(alias), true);
});
