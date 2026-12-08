import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const extension = 'integrations/harnesses/pi/dalan.mjs';
const expectedFiles = [
  'bin/dalan.mjs',
  extension,
  'integrations/harnesses/shared/contract.json',
  'integrations/harnesses/shared/SKILL.md',
];

function run(command, args, options) {
  const result = spawnSync(command, args, {
    encoding: 'utf8', timeout: 30_000, maxBuffer: 1024 * 1024, ...options,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `${command} ${args[0]} exited unsuccessfully (${result.signal ?? result.status})`);
  return result.stdout;
}

function pack(directory) {
  const output = run('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', directory], { cwd: root });
  const [packed] = JSON.parse(output);
  assert.equal(packed.name, '@tnunamak/dalan');
  const included = new Set(packed.files.map(file => file.path));
  for (const file of expectedFiles) assert.ok(included.has(file), `packed release is missing ${file}`);
  return path.join(directory, packed.filename);
}

function scratch(t) {
  const directory = mkdtempSync(path.join(tmpdir(), 'dalan-pi-release-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test('the release tarball contains the Pi extension and its canonical sibling inputs', t => {
  assert.ok(existsSync(pack(scratch(t))));
});

test('the installed Pi host activates the extension from the release tarball without a model call', t => {
  const binary = process.env.DALAN_NATIVE_PI_BIN;
  if (!binary) return t.skip('Pi native activation is unqualified: set DALAN_NATIVE_PI_BIN to an installed Pi executable');
  assert.ok(path.isAbsolute(binary), 'supply the absolute path to the installed Pi executable');

  const directory = scratch(t);
  const archive = pack(directory);
  run('tar', ['-xzf', archive, '-C', directory], { cwd: directory });
  const observer = path.join(directory, 'observer.mjs');
  const receipt = path.join(directory, 'activation.json');
  // The observer reads the actual host registry; it does not register a replacement
  // Dalan tool, call a provider, or load the caller's normal settings.
  writeFileSync(observer, `import { writeFileSync } from 'node:fs';
export default function observe(pi) {
  pi.on('session_start', () => {
    const names = pi.getAllTools().filter(tool => tool.name === 'dalan').map(tool => tool.name);
    writeFileSync(${JSON.stringify(receipt)}, JSON.stringify(names));
  });
}
`);
  const env = {
    PATH: process.env.PATH,
    HOME: directory,
    USERPROFILE: directory,
    PI_CODING_AGENT_DIR: path.join(directory, 'agent'),
    XDG_CONFIG_HOME: path.join(directory, 'config'),
    XDG_DATA_HOME: path.join(directory, 'data'),
    XDG_CACHE_HOME: path.join(directory, 'cache'),
    NO_COLOR: '1',
  };
  const version = run(binary, ['--version'], { cwd: directory, env }).trim();
  assert.ok(version, 'native Pi binary must report its version');
  t.diagnostic(`Pi host version: ${version}`);
  const stdout = run(binary, [
    '--mode', 'rpc', '--no-session', '-e', path.join(directory, 'package', extension), '-e', observer,
  ], {
    cwd: directory,
    env,
    input: JSON.stringify({ id: 'dalan-pi-release-state', type: 'get_state' }) + '\n',
  });
  const replies = stdout.split('\n').flatMap(line => {
    try { return [JSON.parse(line)]; } catch { return []; }
  });
  assert.ok(replies.some(reply => reply.type === 'response' && reply.id === 'dalan-pi-release-state' && reply.success),
    'the installed Pi RPC session did not answer get_state');
  assert.ok(existsSync(receipt), 'the installed Pi session did not observe the tool registry');
  assert.deepEqual(JSON.parse(readFileSync(receipt, 'utf8')), ['dalan']);
});
