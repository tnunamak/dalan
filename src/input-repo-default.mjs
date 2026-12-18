import { mirrorRepoObject } from './w4-inputs.mjs';
import { mirrorPath } from './projects.mjs';

// The repository-object reader a Store uses for pinned inputs when its caller injects none. It lives here, not in
// store.mjs, because the store core must not import the project-configuration module (scripts/design-docs-test.mjs).
export const defaultInputRepoObject = () => mirrorRepoObject((repo, worker) => {
  const paths = [];
  for (const w of [worker, undefined]) { try { paths.push(mirrorPath(repo, { worker: w })); } catch {} }
  return paths;
});
