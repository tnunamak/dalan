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
