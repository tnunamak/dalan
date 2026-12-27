import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cliCommand, onlyThroughNpx } from '../src/cli-name.mjs';
import { dalanCommand } from '../src/connect-cli.mjs';
import { npxLayout } from '../src/test-support/npx-layout.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-cli-path-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const selfDir = path.join(root, 'S');
  const newDir = path.join(root, 'NEW');
  const oldDir = path.join(root, 'OLD');
  for (const dir of [selfDir, newDir, oldDir]) fs.mkdirSync(dir);
  const selfPath = path.join(selfDir, 'self.mjs');
  fs.writeFileSync(selfPath, '#!/usr/bin/env node\n', { mode: 0o755 });
  fs.writeFileSync(path.join(oldDir, 'dalan'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.symlinkSync(selfPath, path.join(newDir, 'dalan'));
  return { root, selfPath, newDir, oldDir };
}

test('first PATH entry resolves to this CLI', t => {
  const { selfPath, newDir, oldDir } = fixture(t);
  assert.equal(cliCommand(selfPath, { PATH: [newDir, oldDir].join(path.delimiter) }), 'dalan');
});

test('an earlier different CLI requires the absolute node fallback', t => {
  const { selfPath, newDir, oldDir } = fixture(t);
  const command = cliCommand(selfPath, { PATH: [oldDir, newDir].join(path.delimiter) });
  const quotedSelf = "'" + fs.realpathSync(selfPath).replaceAll("'", "'\\''") + "'";
  assert.notEqual(command, 'dalan');
  assert.equal(command, 'node ' + quotedSelf);
});

test('empty and missing PATH directories are skipped', t => {
  const { root, selfPath, newDir } = fixture(t);
  assert.equal(cliCommand(selfPath, {
    PATH: ['', path.join(root, 'missing'), newDir].join(path.delimiter),
  }), 'dalan');
});

test('real npx keeps its npx rerun command', t => {
  const { root, selfPath, oldDir } = fixture(t);
  const { bin, script } = npxLayout(root, selfPath);
  assert.equal(cliCommand(script, { PATH: bin, npm_command: 'exec' }), 'npx @tnunamak/dalan');
  assert.equal(onlyThroughNpx(script, { PATH: bin, npm_command: 'exec' }), true);
  assert.equal(cliCommand(script, { PATH: [bin, oldDir].join(path.delimiter), npm_command: 'exec' }), 'npx @tnunamak/dalan');
  assert.equal(onlyThroughNpx(script, { PATH: [bin, oldDir].join(path.delimiter), npm_command: 'exec' }), false);
});

test('an installed CLI inside npm exec still names itself dalan', t => {
  const { selfPath, newDir } = fixture(t);
  const env = { PATH: newDir, npm_command: 'exec' };
  assert.equal(cliCommand(selfPath, env), 'dalan');
  assert.equal(onlyThroughNpx(selfPath, env), false);
});

test('npm exec with a project-local package never advises a bare dalan, which only npm finds there', t => {
  const { root } = fixture(t);
  const modules = path.join(root, 'project', 'node_modules');
  const localBin = path.join(modules, '.bin');
  const script = path.join(modules, '@tnunamak', 'dalan', 'bin', 'dalan.mjs');
  fs.mkdirSync(path.dirname(script), { recursive: true });
  fs.mkdirSync(localBin, { recursive: true });
  fs.writeFileSync(script, '#!/usr/bin/env node\n', { mode: 0o755 });
  fs.symlinkSync(script, path.join(localBin, 'dalan'));
  const env = { PATH: localBin, npm_command: 'exec' };
  assert.equal(cliCommand(script, env), `node '${fs.realpathSync(script)}'`);
  assert.equal(onlyThroughNpx(script, env), true);
  assert.equal(dalanCommand({ HOME: root, ...env }, script), 'npx @tnunamak/dalan', 'advice that the own shell can run');
});

test('the version that the service runs still calls itself dalan when the dalan on PATH handed over to it', t => {
  const { root, selfPath, newDir, oldDir } = fixture(t);
  const pkg = path.join(root, 'lib', 'node_modules', '@tnunamak', 'dalan'), bin = path.join(root, 'bin'), script = path.join(pkg, 'bin', 'dalan.mjs');
  fs.mkdirSync(path.dirname(script), { recursive: true }); fs.mkdirSync(bin);
  fs.writeFileSync(path.join(pkg, 'package.json'), '{"name":"@tnunamak/dalan"}'); fs.writeFileSync(script, '#!/usr/bin/env node\n', { mode: 0o755 });
  fs.symlinkSync(script, path.join(bin, 'dalan'));
  assert.equal(cliCommand(selfPath, { PATH: bin, DALAN_FOLLOWED: '1' }), 'dalan');
  const quoted = `node '${fs.realpathSync(selfPath)}'`;
  assert.equal(cliCommand(selfPath, { PATH: bin }), quoted, 'without a hand-over the name would start another version');
  assert.equal(cliCommand(selfPath, { PATH: oldDir, DALAN_FOLLOWED: '1' }), quoted, 'another program with that name');
  assert.equal(cliCommand(selfPath, { PATH: newDir, DALAN_FOLLOWED: '1' }), 'dalan');
});
