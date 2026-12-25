// The small shop from the README's film: three files, and two of its three tests fail. A trial puts it in its own home, so
// that the first real job can be a fix that the person sees pass, with no repository and nothing to download.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SOURCE = fileURLToPath(new URL('../.github/readme/example', import.meta.url));

// Returns the folder. One that is there already stays as it is: it may hold the person's fix.
export function placeExample(home, source = SOURCE) {
  const folder = path.join(home, 'example');
  if (!fs.lstatSync(folder, { throwIfNoEntry: false })) fs.cpSync(source, folder, { recursive: true });
  return folder;
}

// What the person is told about the folder before its `cd` line. After a repair its tests pass, so then nothing says that they fail.
export function exampleLine(folder, source = SOURCE) {
  const read = dir => { try { return fs.readFileSync(path.join(dir, 'src/cart.js'), 'utf8'); } catch { return null; } };
  return read(folder) === read(source) ? 'Go to a small example project, where two of three tests fail:'
    : 'The example project is from an earlier trial, so its tests may pass now. For a new one, delete its folder and start the trial again. To go on with this one:';
}
