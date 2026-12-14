// OpenCode's capability profile and the `dalan setup --client` output: the profile declares exactly what OpenCode
// supports (no Tasks, no push, questions through the tools, a shell), setup prints the mergeable mcp.dalan entry, and
// --write merges only that key into an existing opencode.json. Offline: no bridge, no Gozar, real CLI in a temp HOME.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { configEntryFor, delegationNoteFor, listProfiles, profileFor, writeConfigEntry } from '../src/client-profiles.mjs';

const repo = path.resolve(new URL('..', import.meta.url).pathname);
const cli = (args, env) => spawnSync(process.execPath, ['bin/dalan.mjs', ...args],
  { cwd: repo, env: { ...process.env, DALAN_NO_FOLLOW: '1', ...env }, encoding: 'utf8', timeout: 60000 });
const tempHome = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-opencode-'));

test('the OpenCode profile declares exactly what OpenCode supports', () => {
  const profile = profileFor('opencode');
  assert.ok(profile, 'the OpenCode profile exists');
  assert.equal(profile.name, 'OpenCode');
  assert.deepEqual(profile.capabilities, {
    delegate: true, nativeTasks: false, push: false, questions: 'tools', hostTools: true, chaining: true, messaging: true,
  });
  assert.deepEqual(profile.mcpEntry, { type: 'local', command: ['dalan', 'mcp'], enabled: true, timeout: 305000 });
  assert.equal(profileFor('no-such-client'), null);
  assert.ok(listProfiles().some((c) => c.id === 'opencode'), 'the profile is listed');
});

test('a known no-Tasks client gets the plain-tools delegation note; every other client keeps the Tasks note', () => {
  assert.match(delegationNoteFor({ name: 'opencode' }), /dalan_submit/);
  assert.doesNotMatch(delegationNoteFor({ name: 'OpenCode' }), /dalan_delegate/);
  assert.match(delegationNoteFor({ name: 'some-other-client' }), /dalan_delegate/);
  assert.match(delegationNoteFor(undefined), /dalan_delegate/);
});

test('setup prints the OpenCode entry without writing anything', () => {
  const home = tempHome();
  const printed = cli(['setup', '--client', 'opencode', '--json'], { HOME: home });
  assert.equal(printed.status, 0, printed.stderr);
  const info = JSON.parse(printed.stdout);
  assert.equal(info.client, 'opencode');
  assert.deepEqual(info.entry, configEntryFor('opencode').entry);
  assert.equal(info.configFile.name, 'opencode.json');
  const human = cli(['setup', '--client', 'opencode'], { HOME: home });
  assert.equal(human.status, 0, human.stderr);
  assert.match(human.stdout, /opencode\.json/);
  assert.match(human.stdout, /dalan setup --client opencode --write/);
  assert.equal(fs.existsSync(path.join(home, '.config/opencode/opencode.json')), false, 'printing writes no config');
  const unknown = cli(['setup', '--client', 'nope'], { HOME: home });
  assert.equal(unknown.status, 0, unknown.stderr);
  assert.match(unknown.stdout, /Unknown client "nope"/);
});

test('setup --write merges only mcp.dalan and keeps the other servers and settings', () => {
  const home = tempHome();
  const file = path.join(home, '.config/opencode/opencode.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ theme: 'dark', mcp: { other: { type: 'remote', url: 'https://example.test/mcp' } } }, null, 2));
  const first = cli(['setup', '--client', 'opencode', '--write'], { HOME: home });
  assert.equal(first.status, 0, first.stderr);
  const written = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(written.theme, 'dark', 'other settings survive');
  assert.deepEqual(written.mcp.other, { type: 'remote', url: 'https://example.test/mcp' }, 'other servers survive');
  assert.deepEqual(written.mcp.dalan, { type: 'local', command: ['dalan', 'mcp'], enabled: true, timeout: 305000 });
  const second = cli(['setup', '--client', 'opencode', '--write'], { HOME: home });
  assert.equal(second.status, 0, second.stderr);
  const again = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(Object.keys(again.mcp).sort(), ['dalan', 'other'], 'a second run replaces the one dalan key, not the block');
});

test('a config that is not a JSON object is refused and left untouched', () => {
  const home = tempHome();
  const file = path.join(home, '.config/opencode/opencode.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{ this is not json');
  const run = cli(['setup', '--client', 'opencode', '--write'], { HOME: home });
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /not valid JSON/);
  assert.equal(fs.readFileSync(file, 'utf8'), '{ this is not json');
  assert.throws(() => writeConfigEntry('opencode', { env: { HOME: home }, configPath: file }), /not valid JSON/);
});