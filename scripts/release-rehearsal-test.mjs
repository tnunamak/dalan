// Run with a trusted, locally cached previous .tgz for a real packaged upgrade:
// DALAN_RELEASE_PREVIOUS_TGZ=/absolute/path/to/previous.tgz node --test scripts/release-rehearsal-test.mjs
// Without the tarball, this proves the live admission path in a synthetic managed switch, not a prior-schema packaged upgrade.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import process from 'node:process';

const env = { ...process.env, DALAN_RELEASE_ADMISSION_PROOF: '1' };
delete env.NODE_TEST_CONTEXT; // A child test run must not inherit the parent node:test worker marker.
const child = spawnSync(process.execPath, [fileURLToPath(new URL('./service-update-journey-test.mjs', import.meta.url))], {
  env,
  stdio: 'inherit', timeout: 310_000,
});
if (child.error) console.error('FAIL rehearsal subprocess: ' + child.error.message);
process.exitCode = child.status ?? 1;
