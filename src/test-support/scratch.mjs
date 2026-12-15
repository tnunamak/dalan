// A test's scratch folder, removed when the test process exits (pass or fail). Tests that made a folder with mkdtemp and
// never removed it left gigabytes behind in the shared temporary directory over repeated full-suite runs.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const made = [];
let hooked = false;
export function scratchDir(prefix) {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), prefix));
  made.push(dir);
  if (!hooked) {
    hooked = true;
    process.on('exit', () => { for (const d of made) { try { rmSync(d, { recursive: true, force: true }); } catch { /* best effort at exit */ } } });
  }
  return dir;
}
