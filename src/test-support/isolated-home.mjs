// Import before product modules that choose their paths at load time.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { scratchDir } from './scratch.mjs';

export const testHome = scratchDir('dalan-test-home-');
const paths = {
  HOME: testHome, USERPROFILE: testHome,
  TMPDIR: join(testHome, 'tmp'), TEMP: join(testHome, 'tmp'), TMP: join(testHome, 'tmp'),
  XDG_CONFIG_HOME: join(testHome, '.config'), XDG_DATA_HOME: join(testHome, '.local/share'),
  XDG_STATE_HOME: join(testHome, '.local/state'), XDG_CACHE_HOME: join(testHome, '.cache'),
  XDG_RUNTIME_DIR: join(testHome, 'runtime'),
};
for (const dir of new Set([...Object.values(paths), join(testHome, '.tmp')]))
  mkdirSync(dir, { recursive: true, mode: 0o700 });
// A direct test must not inherit the invoking bridge's explicit folders.
for (const key of ['DALAN_HOME','DOT_BRIDGE_HOME','DALAN_WORKSPACE_ROOT','DOT_BRIDGE_WORKSPACE_ROOT']) delete process.env[key];
Object.assign(process.env, paths);
