import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ghConfigDirs } from './gh-env.mjs';
import { publisherCredentialDirs } from './publisher-credential.mjs';

// v3 Amendment 3, item 3: an owner-plan run executes the candidate where it cannot read the publisher credential or the
// owner's home; otherwise it is refused as not run. The host-check sandbox (host-budget-storage.py) starts from an empty
// root, adds only the paths host-budget.mjs names, clears the environment and closes inherited descriptors. So the only way
// the credential or the home can reach a check is a named mount (or the copied checkout) that is, contains or lies inside
// one of them. This finds that before anything launches. A source inside the home (a toolchain, a prepared tree) is allowed
// unless it is or holds the credential: only that one directory goes in, never its parent.
export const CREDENTIAL_ISOLATION_UNAVAILABLE = 'credential_isolation_unavailable';

// A path as written and as resolved, so a symbolic link cannot hide that two paths are the same.
const forms = value => {
  const absolute = path.resolve(value);
  let real = null;
  try { real = fs.realpathSync(absolute); } catch {}
  return real && real !== absolute ? [absolute, real] : [absolute];
};
const within = (child, parent) => child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);

// sources: [kind, absolute host path] for every path the sandbox mounts or copies. Returns the refusal, or null.
// The refusal names only the kind of source, never an owner host path, because the worker can read check errors.
export function credentialIsolationRefusal(sources, { env = process.env, userHome = () => os.userInfo().homedir } = {}) {
  const refuse = detail => `${CREDENTIAL_ISOLATION_UNAVAILABLE}: ${detail}`;
  let owner = null;
  try { owner = userHome(); } catch {}
  const homes = [env.HOME, owner].filter(home => typeof home === 'string' && path.isAbsolute(home));
  if (!homes.length) return refuse('the owner home directory is unknown, so the check cannot be shown to hide it');
  const homeForms = homes.flatMap(forms), credentialForms = [...ghConfigDirs(env, () => owner), ...publisherCredentialDirs(env, () => owner)].flatMap(forms);
  for (const [kind, source] of sources) {
    if (typeof source !== 'string' || !path.isAbsolute(source)) return refuse(`the ${kind} has no absolute path`);
    for (const form of forms(source)) {
      if (homeForms.some(home => within(home, form))) return refuse(`the ${kind} would expose the owner home directory`);
      if (credentialForms.some(dir => within(dir, form) || within(form, dir))) return refuse(`the ${kind} would expose the publisher credential`);
    }
  }
  return null;
}
