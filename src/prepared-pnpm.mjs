import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { PlainWord, readYaml } from './strict-yaml.mjs';
import { hasSecretContent } from './redaction.mjs';
import { sensitivePolicyPaths, withheldRepoPath } from './submission-policy.mjs';
import { hash, failure, markUsed, addScratchMountpoints, repairScratchMountpoints, readRegular, checkDirectory, checkParents, validateTree, freezeTree, thawTree, shellQuote, prepareInChild, preparedNodeStore } from './prepared-node-modules.mjs';

// A pnpm repository's dependencies are prepared on the host (with network) from its lock alone, then mounted read-only like an npm
// workspace tree set: the root node_modules plus each importer's own node_modules. `pnpm fetch` fills a stage-private store from
// pnpm-lock.yaml; an offline frozen install with copy import then assembles the trees (copy, not hardlinks: freezeTree must not change
// store inodes). The sandbox has no network and no pnpm. Same trust rule as npm: the key is file hashes, never a worker's edits.
const recovery = source => `dalan prepare-deps ${shellQuote(path.resolve(source))} --pnpm`;
const SAFE_SEGMENT = /^[A-Za-z0-9_@.+-]+$/;
const safeImporter = value => typeof value === 'string' && value.split('/').every(part => SAFE_SEGMENT.test(part) && part !== '.' && part !== '..' && part !== 'node_modules' && part !== '.git');
// Repository files that make pnpm read repo-controlled settings or run repository code during install.
const SETTINGS_FILES = ['.npmrc', '.pnpmfile.cjs', '.pnpmfile.mjs', 'pnpmfile.cjs'];
// pnpm-workspace.yaml is an allow-list, not a deny-list: pnpm reads any top-level key as a setting, and quoted or flow-style spellings of
// registry, pnpmfile or configDependencies keys are real settings that run repository code or reach other hosts. A key that is not here,
// or a YAML form that two parsers may read differently (strict-yaml.mjs), makes the repository unsupported.
// Workspace links/preferences affect resolution only, verifyDepsBeforeRun is not used by fetch/install, and permissions
// accepts build choices (ignored with scripts off) and explicit skill denials; the stage enables no skill links.
// Lifecycle scripts stay disabled for both commands.
const WORKSPACE_KEYS = new Set(['patchedDependencies', 'packages', 'catalog', 'catalogs', 'overrides', 'publicHoistPattern', 'hoistPattern', 'childConcurrency', 'allowBuilds', 'onlyBuiltDependencies', 'ignoredBuiltDependencies', 'neverBuiltDependencies', 'minimumReleaseAge', 'minimumReleaseAgeExclude', 'linkWorkspacePackages', 'preferWorkspacePackages', 'verifyDepsBeforeRun', 'permissions']);
// package.json#pnpm: the same rule for the root manifest's `pnpm` block.
const MANIFEST_PNPM_KEYS = new Set(['patchedDependencies', 'overrides', 'onlyBuiltDependencies', 'ignoredBuiltDependencies', 'neverBuiltDependencies', 'allowBuilds', 'peerDependencyRules']);
const workspaceShapeReason = 'pnpm-workspace.yaml has a shape this reader does not understand';
const workspaceSettingReason = key => 'pnpm-workspace.yaml has an unsupported ' + key + ' setting';
// A rule about a setting takes only a real true or false: the text 'false' counts as true in some versions of pnpm.
const isBoolean = value => value === true || value === false;
// pnpm also looks for packages outside the repository when a glob says so. A group such as `.{.,}/x` can spell `..` too, so a group and a full stop together count.
const leavesRepository = spec => {
  const glob = spec.replace(/^(!?)\.\/(?!\/)/, '$1'); // `./packages/*` is the same as `packages/*`
  return /^!?\s*(?:\/|~|[A-Za-z]:)|\\|\.\./.test(glob) || /[{([]/.test(glob) && glob.includes('.');
};
function parseWorkspaceYaml(yaml) {
  const { docs, error } = readYaml(String(yaml));
  if (error) return { error: workspaceShapeReason + ': ' + error };
  if (docs.length > 1) return { error: 'pnpm-workspace.yaml must contain one document' };
  const workspace = docs[0] ?? new Map();
  if (!(workspace instanceof Map)) return { error: 'pnpm-workspace.yaml must be a mapping of settings' };

  for (const [key, value] of workspace) {
    if (!WORKSPACE_KEYS.has(key)) return { error: 'pnpm-workspace.yaml sets ' + key + ', which is unsupported' };
    if (['verifyDepsBeforeRun', 'preferWorkspacePackages', 'linkWorkspacePackages'].includes(key) &&
        !isBoolean(value) && !(key === 'linkWorkspacePackages' && value === 'deep')) return { error: workspaceSettingReason(key) };
    if (key !== 'permissions' || value === null) continue;
    if (!(value instanceof Map)) return { error: workspaceSettingReason(key) };
    for (const [owner, fields] of value) {
      const error = 'pnpm-workspace.yaml has an unsupported permissions shape';
      if (!PACKAGE_NAME.test(owner)) return { error };
      if (fields === null) continue;
      if (!(fields instanceof Map)) return { error };
      for (const [field, enabled] of fields) {
        if (!['build', 'skills'].includes(field) || !isBoolean(enabled)) return { error };
        if (field === 'skills' && enabled) return { error: 'pnpm-workspace.yaml cannot enable skill linking during preparation' };
      }
    }
  }
  const globs = workspace.get('packages') ?? [];
  if (!Array.isArray(globs) || globs.some(glob => typeof glob !== 'string')) return { error: workspaceSettingReason('packages') };
  if (globs.some(leavesRepository)) return { error: 'pnpm-workspace.yaml names packages outside the repository, or in a form that may reach outside it' };
  return { workspace, globs };
}

export function workspaceYamlReason(yaml) {
  return parseWorkspaceYaml(yaml).error ?? null;
}

const LOCAL = /(?:^|[\s'"(@])file:/i;
const UNSUPPORTED_RESOLUTION = 'local file or directory, git and URL dependencies (and downloaded runtimes) are unsupported';
const PACKAGE_NAME = /^(?:@[A-Za-z0-9_.-]+\/)?[A-Za-z0-9_.-]+$/;
// An importer version or snapshot may append one or more registry peer
// identities. Parse only canonical package@semver groups and never treat
// peer syntax as an archive location or as its integrity declaration.
function stripArchivePeerSuffix(spec) {
  const hit=/\.tgz(?=\()/.exec(spec??'');
  if(!hit) return spec;
  const end=hit.index+4, suffix=spec.slice(end);
  if(!/^(?:\((?:@[A-Za-z0-9_.-]+\/)?[A-Za-z0-9_.-]+@[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?(?:\+[A-Za-z0-9.-]+)?\))+$/.test(suffix))
    throw new Error('unsupported local tarball peer identities');
  return spec.slice(0,end);
}
function localArchive(value, importer = '.', allowPeerSuffix = false) {
  const spec = allowPeerSuffix ? stripArchivePeerSuffix(value) : value;
  const match = /^(?:(.+)@)?file:(\S+)$/.exec(spec ?? '');
  const name = match?.[1] ?? null;
  const suffix = match?.[2]?.replace(/^\.\//, '');
  // An importer's specifier is relative to the importer and may climb to a tarball elsewhere in the repository
  // (`file:../../vendor/x.tgz`); after joining, the path must still be a plain repository-relative path.
  const file = suffix && importer !== '.' && !suffix.startsWith('/') ? path.posix.normalize(importer + '/' + suffix) : suffix;
  if (!file?.endsWith('.tgz') || !safeImporter(file) || name && !isDependencyName(name))
    throw new Error(UNSUPPORTED_RESOLUTION + ': a file: dependency must name a relative in-tree .tgz');
  if (file.split('/').some(part => part.startsWith('.') || part.toLowerCase() === 'node_modules') || withheldRepoPath(file))
    throw new Error('local .tgz archive paths cannot be hidden or sensitive');
  return { name, file };
}
function sha512SRI(value) {
  if (!/^sha512-[A-Za-z0-9+/]{86}==$/.test(value ?? '')) return false;
  const encoded = value.slice(7), bytes = Buffer.from(encoded, 'base64');
  return bytes.length === 64 && bytes.toString('base64') === encoded;
}
function localResolution(heading, resolution) {
  if (!(resolution instanceof Map) || resolution.size !== 2 || typeof resolution.get('tarball') !== 'string' || !sha512SRI(resolution.get('integrity')))
    throw new Error(UNSUPPORTED_RESOLUTION + ': a local .tgz needs one sha512 integrity and no other resolution fields');
  const archive = localArchive(resolution.get('tarball')), declared = localArchive(heading);
  if (archive.name || !declared.name || archive.file !== declared.file) throw new Error('local .tgz package key and tarball resolution disagree');
  return { ...declared, integrity: resolution.get('integrity') };
}
function requireArchive(archives, value, knownName = null) {
  const archive = archives.get(value.file);
  if (!archive || value.name && value.name !== archive.name || knownName && knownName !== archive.name)
    throw new Error('local .tgz reference does not match its pinned package resolution');
  return archive;
}

// The lock is read as YAML values, and each value that says where a package comes from must have one of the forms below. Anything else is
// refused, so a new or misspelt form of a git, URL, runtime, directory or link source stops here instead of reaching pnpm.
const LOCK_KEYS = new Set(['lockfileVersion', 'settings', 'catalogs', 'overrides', 'packageExtensionsChecksum', 'pnpmfileChecksum', 'patchedDependencies', 'ignoredOptionalDependencies', 'importers', 'packages', 'snapshots', 'time']);
const DEPENDENCY_GROUPS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];
const LOCK_BYTES = 8 * 1024 * 1024;
// `1.2.3`, `name@1.2.3` (an alias or a package key), each with the peers it was resolved with: `1.2.3(react@19.0.0(x@1.0.0))`. No colon, so no address.
const REGISTRY_VERSION = /^[0-9]+\.[0-9]+\.[0-9]+[A-Za-z0-9.+-]*(?:\([A-Za-z0-9@/._+~()=-]*\))?$/;
// pnpm makes a directory with the name of each dependency, so a name such as `../x` would be written outside the prepared tree.
const DEPENDENCY_NAME = /^(?:@(?!\.)[A-Za-z0-9_.~-]+\/)?(?![._])[A-Za-z0-9_.~-]+$/;
const isDependencyName = name => DEPENDENCY_NAME.test(name) && !name.split('/').some(part => part.toLowerCase() === 'node_modules');
const checkDependencyName = name => {
  if (!isDependencyName(name)) throw new Error('the pnpm lock has an unsupported dependency name: ' + JSON.stringify(name.slice(0, 80)));
};
const registryKey = value => {
  const at = value.indexOf('@', 1), name = value.slice(0, at);
  return at > 0 && isDependencyName(name) && REGISTRY_VERSION.test(value.slice(at + 1));
};
// The fields that pnpm writes for a package and for a snapshot. pnpm joins the two entries of one package, the snapshot last, so a field in the
// wrong place (a `resolution` in a snapshot, `dependencies` in a package) would replace what was checked here.
const PACKAGE_FIELDS = new Set(['resolution', 'engines', 'cpu', 'os', 'libc', 'hasBin', 'peerDependencies', 'peerDependenciesMeta', 'bundledDependencies', 'deprecated']);
const SNAPSHOT_GROUPS = ['dependencies', 'optionalDependencies'];
const SNAPSHOT_FIELDS = new Set([...SNAPSHOT_GROUPS, 'transitivePeerDependencies', 'optional']);
const checkFields = (entry, allowed, where) => { for (const field of entry.keys()) if (!allowed.has(field)) throw new Error('the pnpm lock has an unsupported ' + field + ' field in a ' + where); };
// Two settings that pnpm copies from a package.json into its importer. `publishDirectory` names a folder inside the package; `built` counts for
// nothing here, because no build script runs. `injected` would copy a workspace package from its folder, so it stays refused.
const importerSettingAllowed = (field, value) => field === 'publishDirectory' ? safeImporter(value) :
  field === 'dependenciesMeta' && value instanceof Map && [...value].every(([name, meta]) => isDependencyName(name) && meta instanceof Map && [...meta].every(([key, on]) => key === 'built' && isBoolean(on)));
// A lock that names one package in `snapshots` and not in `packages` gives no checked source for it.
const checkSnapshotKey = (key, packages) => {
  if (!registryKey(key)) throw new Error(UNSUPPORTED_RESOLUTION);
  if (!packages.has(key.replace(/\(.*$/, ''))) throw new Error('the pnpm lock has a snapshot without its package');
};
const PLAIN_VERSION = /^[0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?$/;
const mapAt = (value, where) => {
  if (value === null || value === undefined) return new Map();
  if (!(value instanceof Map)) throw new Error('the pnpm lock has an unsupported ' + where + ' shape');
  return value;
};
const hasLocal = value => typeof value === 'string' ? LOCAL.test(value) : Array.isArray(value) ? value.some(hasLocal) :
  value instanceof Map && [...value].some(([key, child]) => LOCAL.test(key) || hasLocal(child));
// For the parts of a lock that name no package source: a local path in one of them is a form this reader does not know.
const refuseLocal = value => { if (hasLocal(value)) throw new Error(UNSUPPORTED_RESOLUTION); };
function registryResolution(key, resolution) {
  if (!registryKey(key) || !(resolution instanceof Map) || resolution.size !== 1 || typeof resolution.get('integrity') !== 'string') throw new Error(UNSUPPORTED_RESOLUTION);
}

// pnpm 11 and later put a first document in front of the project's own: the pnpm release that the project pins. pnpm finds the border by the
// text line `---`, not by reading YAML, so the text must show the same border that the reader found.
function projectLock({ docs, text }) {
  const markers = text.split('\n').filter(line => /^(?:---|\.\.\.)/.test(line));
  if (docs.length === 1 && !markers.length) return docs[0];
  if (docs.length !== 2 || markers.length !== 2 || markers.some(line => line !== '---') || !text.startsWith('---\n'))
    throw new Error('pnpm-lock.yaml must hold one document, or the two that pnpm writes');
  const release = mapAt(docs[0], 'first document');
  for (const key of release.keys()) if (!['lockfileVersion', 'importers', 'packages', 'snapshots'].includes(key)) throw new Error('the first document of the pnpm lock has an unsupported ' + key + ' section');
  const checkRelease = (name, version) => {
    // `@pnpm/exe` of pnpm 11 needs `detect-libc` and `@reflink/*`.
    if (!/^(?:pnpm|detect-libc|@(?:pnpm|reflink)\/[a-z0-9][a-z0-9.-]*)$/.test(name) || typeof version !== 'string' || !PLAIN_VERSION.test(version)) throw new Error('the first document of the pnpm lock may name only a release of pnpm and what it needs');
  };
  for (const [name, content] of mapAt(release.get('importers'), 'importers')) {
    const importer = mapAt(content, 'importer');
    if (name !== '.' || mapAt(importer.get('configDependencies'), 'configDependencies').size) throw new Error('configDependencies are unsupported');
    checkFields(importer, new Set(['configDependencies', 'packageManagerDependencies']), 'first document importer');
    for (const [dep, value] of mapAt(importer.get('packageManagerDependencies'), 'packageManagerDependencies')) {
      const entry = mapAt(value, 'dependency');
      checkFields(entry, new Set(['specifier', 'version']), 'pnpm release');
      checkRelease(dep, entry.get('version'));
      if (entry.get('specifier') !== entry.get('version')) throw new Error('the first document of the pnpm lock must pin one exact release of pnpm');
    }
  }
  refuseLocal(release);
  const packages = mapAt(release.get('packages'), 'packages');
  const checkReleaseKey = key => { const at = key.lastIndexOf('@'); checkRelease(key.slice(0, at), key.slice(at + 1)); };
  for (const [key, value] of packages) {
    const entry = mapAt(value, 'package');
    checkReleaseKey(key); checkFields(entry, PACKAGE_FIELDS, 'package'); registryResolution(key, entry.get('resolution'));
  }
  for (const [key, value] of mapAt(release.get('snapshots'), 'snapshots')) {
    const entry = mapAt(value, 'snapshot');
    checkReleaseKey(key); checkSnapshotKey(key, packages); checkFields(entry, SNAPSHOT_FIELDS, 'snapshot');
    for (const group of SNAPSHOT_GROUPS) for (const [dep, version] of mapAt(entry.get(group), group)) checkRelease(dep, version);
  }
  return docs[1];
}

// Match the package before removing a patch qualifier. Neither a peer, an alias nor another package
// with the same digest can supply the match. The usual source checks still see the entire remaining ref.
function patchReferences(lock) {
  const patches = mapAt(lock.get('patchedDependencies'), 'patchedDependencies'), seen = new Set();
  const snapshots = mapAt(lock.get('snapshots'), 'snapshots');
  if (lock.has('patchedDependencies') && !patches.size) throw new Error('empty patchedDependencies are unsupported');
  for (const [key, digest] of patches) {
    const at = key.indexOf('@', 1);
    if (!isDependencyName(at < 0 ? key : key.slice(0, at)) || at >= 0 && !PLAIN_VERSION.test(key.slice(at + 1)) ||
        typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) throw new Error('patchedDependencies are unsupported without a package name and SHA-256 hash');
  }
  const checked = (ref, dependency) => {
    if (typeof ref !== 'string' || !patches.size && !ref.includes('patch_hash=')) return ref;
    const head = ref.split('(', 1)[0], at = head.startsWith('file:') ? -1 : head.indexOf('@', 1);
    const name = at < 0 ? dependency : head.slice(0, at), version = head.slice(at + 1);
    const selector = patches.has(name + '@' + version) ? name + '@' + version : name;
    const suffix = ref.slice(head.length), marker = /^\(patch_hash=([a-f0-9]{64})\)(?=\(|$)/.exec(suffix);
    if (!patches.has(selector) && !suffix.includes('patch_hash=')) return ref;
    if (!marker || marker[1] !== patches.get(selector) || suffix.slice(marker[0].length).includes('patch_hash='))
      throw new Error('patch_hash does not match patchedDependencies for this package');
    if (!snapshots.has(at < 0 ? name + '@' + ref : ref)) throw new Error('patch_hash has no matching snapshot');
    seen.add(selector);
    return head + suffix.slice(marker[0].length);
  };
  return { patches, checked, seen };
}

export function parseLock(lockText) {
  const read = readYaml(String(lockText), { maxBytes: LOCK_BYTES });
  if (read.error) return { error: 'pnpm-lock.yaml has a shape this reader does not understand: ' + read.error };
  const importers = [], links = [], archives = new Map(), requests = [], overrideArchives = new Map(), references = [], importerLinks = new Map(), published = new Map();
  try {
    const lock = projectLock(read);
    if (!(lock instanceof Map)) throw new Error('only pnpm lockfiles of version 9 are supported');
    const version = lock.get('lockfileVersion');
    if (!/^9\.[0-9]+$/.test(version instanceof PlainWord ? version.text : version ?? '')) throw new Error('only pnpm lockfiles of version 9 are supported');
    if (!lock.has('importers')) throw new Error('the pnpm lock has no importers block');
    const patch = patchReferences(lock);
    // Where one dependency comes from: a workspace link and an in-repo archive are collected and checked, the rest must be a registry version.
    const source = (value, importer, dependency) => {
      if (typeof value !== 'string') throw new Error('the pnpm lock has a dependency version that is not text');
      const link = /^(link|portal):(.*)$/.exec(value);
      if (link) links.push({ importer, kind: link[1], target: link[2] });
      else {
        const ref = patch.checked(value, dependency);
        if (LOCAL.test(ref)) { const archive = localArchive(ref, '.', true); references.push({ value: archive, name: archive.name ?? dependency }); }
        else if (!REGISTRY_VERSION.test(ref) && !registryKey(ref)) throw new Error(UNSUPPORTED_RESOLUTION);
      }
    };
    for (const [key, value] of lock) {
      if (!LOCK_KEYS.has(key)) throw new Error('the pnpm lock has an unsupported ' + key + ' section');
      if (!['overrides', 'importers', 'packages', 'snapshots'].includes(key)) refuseLocal(value);
    }
    for (const [name, value] of mapAt(lock.get('overrides'), 'overrides')) {
      if (!hasLocal(value) && !LOCAL.test(name)) continue;
      if (typeof value !== 'string' || !PACKAGE_NAME.test(name)) throw new Error('unsupported local .tgz override');
      overrideArchives.set(name, localArchive(value));
    }
    const packages = mapAt(lock.get('packages'), 'packages');
    for (const [key, value] of packages) {
      const entry = mapAt(value, 'package');
      const { resolution, deprecated, ...rest } = Object.fromEntries(entry);
      if (resolution instanceof Map && resolution.has('gitHosted')) throw new Error('git-hosted dependencies are unsupported; vendor the package as an in-repo .tgz');
      if (key.includes('(patch_hash=')) throw new Error('patch_hash belongs on a snapshot, not a package resolution');
      if (!LOCAL.test(key)) registryResolution(key, resolution);
      // Only a local archive has its version beside it; the key of a registry package says the version.
      checkFields(entry, LOCAL.test(key) ? new Set([...PACKAGE_FIELDS, 'version']) : PACKAGE_FIELDS, 'package');
      refuseLocal(Object.values(rest));
      if (!LOCAL.test(key)) continue;
      const archive = localResolution(key, resolution);
      if (archives.has(archive.file)) throw new Error('more than one local .tgz resolution was declared for one path');
      archives.set(archive.file, archive);
    }
    for (const [importer, content] of mapAt(lock.get('importers'), 'importers')) {
      importers.push(importer);
      for (const [group, dependencies] of mapAt(content, 'importer')) {
        if (importerSettingAllowed(group, dependencies)) {
          if (group === 'publishDirectory') published.set(path.posix.join(importer, dependencies), importer);
          continue;
        }
        if (!DEPENDENCY_GROUPS.includes(group)) throw new Error('the pnpm lock has an unsupported ' + group + ' field in an importer');
        for (const [dep, entry] of mapAt(dependencies, group)) {
          const { specifier, version, ...rest } = Object.fromEntries(mapAt(entry, 'dependency'));
          if (Object.keys(rest).length || typeof specifier !== 'string') throw new Error('the pnpm lock has an unsupported dependency shape');
          checkDependencyName(dep);
          const link = /^(link|portal):(.*)$/.exec(specifier);
          if (link) {
            links.push({ importer, kind: link[1], target: link[2] });
            importerLinks.set(JSON.stringify([importer, group, dep]), specifier);
          }
          if (LOCAL.test(specifier) || typeof version === 'string' && LOCAL.test(version)) requests.push({ importer, group, dep, specifier, version });
          else source(version, importer, dep);
        }
      }
    }
    for (const [rawKey, entry] of mapAt(lock.get('snapshots'), 'snapshots')) {
      const key = patch.checked(rawKey);
      if (LOCAL.test(key)) {
        const value = localArchive(key, '.', true);
        if (!value.name) throw new Error(UNSUPPORTED_RESOLUTION);
        references.push({ value });
      } else checkSnapshotKey(key, packages);
      const snapshot = mapAt(entry, 'snapshot');
      checkFields(snapshot, SNAPSHOT_FIELDS, 'snapshot');
      for (const [field, value] of snapshot) {
        if (!SNAPSHOT_GROUPS.includes(field)) { refuseLocal(value); continue; }
        for (const [dep, target] of mapAt(value, field)) {
          checkDependencyName(dep);
          source(target, '.', dep);
        }
      }
    }
    const target = mapAt(lock.get('settings'), 'settings').get('integrityTarget');
    if (archives.size && target !== undefined && target !== 'resource') throw new Error('local .tgz integrity must pin the compressed resource bytes');
    for (const { value, name } of references) requireArchive(archives, value, name);
    for (const [name, value] of overrideArchives) requireArchive(archives, value, name);
    const importerArchives = new Map();
    for (const row of requests) {
      const localSpec = LOCAL.test(row.specifier);
      if (typeof row.version !== 'string' || !LOCAL.test(row.version) || !PACKAGE_NAME.test(row.dep) || row.importer !== '.' && !safeImporter(row.importer))
        throw new Error('local .tgz importer is missing its pinned resolution or has an unsupported path');
      const version = localArchive(patch.checked(row.version, row.dep), '.', true), archive = requireArchive(archives, version, version.name ?? row.dep);
      if (localSpec) {
        const spec = localArchive(row.specifier, row.importer);
        if (spec.file !== archive.file || spec.name && spec.name !== archive.name) throw new Error('local .tgz importer specifier and version disagree');
      } else if (overrideArchives.get(row.dep)?.file !== archive.file) throw new Error('local .tgz version has no matching specifier or override');
      importerArchives.set(JSON.stringify([row.importer, row.group, row.dep]), { ...archive, importer: row.importer, group: row.group, dep: row.dep, localSpec });
    }
    if (patch.seen.size !== patch.patches.size) throw new Error('patchedDependencies has no matching patch_hash');
    return { importers, links, archives, importerArchives, importerLinks, overrideArchives, published, patches: patch.patches };
  } catch (error) { return { error: error.message }; }
}

// Workspace package directories come from the `packages:` globs of pnpm-workspace.yaml. A workspace package with no dependencies has no
// importer block in the lock, yet others link to it, so the globs (not only the importers) say which directories a link may name.
export function workspaceGlobs(yaml) {
  return parseWorkspaceYaml(yaml).globs ?? [];
}

const globRegex = glob => new RegExp('^' + glob.replace(/^\.\//, '').replace(/\/$/, '').split('/').map(part => part === '**' ? '.*' : part.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]+')).join('/') + '$');
export function inWorkspaceGlobs(globs, target) {
  const include = globs.filter(glob => !glob.startsWith('!')), exclude = globs.filter(glob => glob.startsWith('!'));
  return include.some(glob => globRegex(glob).test(target)) && !exclude.some(glob => globRegex(glob.slice(1)).test(target));
}
// Real (non-link) directories with a package.json under the globs, to a bounded depth.
function workspaceDirectories(root, globs) {
  const found = [], walk = (rel, depth) => {
    if (depth > 4) return;
    let names; try { names = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch { return; }
    for (const entry of names) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || ['node_modules', '.git'].includes(entry.name)) continue;
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (safeImporter(child) && inWorkspaceGlobs(globs, child) && fs.existsSync(path.join(root, child, 'package.json'))) found.push(child);
      walk(child, depth + 1);
    }
  };
  walk('', 0);
  return found;
}

const manager = manifest => { const match = /^pnpm@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:\+.*)?$/.exec(String(JSON.parse(manifest).packageManager ?? '')); return match ? match[1] : null; };
const safeEnv = env => Object.fromEntries(Object.entries(env).filter(([name]) => /^(PATH|HOME|LANG|TMPDIR|XDG_.*|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|(npm|pnpm)_config_(registry|fetch_retries|fetch_retry_.*)|(https?|no)_proxy)$/i.test(name)));
const versions = new Map(), FAILED_VERSION_TTL_MS = 60e3;
// The version `pnpm` reports for a package.json that pins `packageManager` (pnpm switches to the pinned release when it has it). Run in a
// scratch directory, not the repository, so no repository setting is read. null when pnpm is missing or reports another version.
function hostPnpmVersion(pinned, env, timeout = 5000) {
  const key = `${pinned}\0${env.PATH ?? ''}`;
  const known = versions.get(key);
  if (known && (known.reported !== null || Date.now() - known.at < FAILED_VERSION_TTL_MS)) return known.reported;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-pnpm-version-'));
  try {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'v', packageManager: `pnpm@${pinned}` }));
    const run = spawnSync('pnpm', ['--version'], { cwd: dir, env: { ...safeEnv(env), COREPACK_ENABLE_AUTO_PIN: '0' }, encoding: 'utf8', timeout }); // callers on the claim path keep the 5 s default (spawnSync blocks the bridge); `dalan prepare-deps` allows a download. A failure is remembered for a minute only
    const reported = run.status === 0 ? run.stdout.trim() : null;
    versions.set(key, { reported, at: Date.now() });
    return reported;
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function verifyOverride(parsed, name, spec) {
  const value = localArchive(spec);
  requireArchive(parsed.archives, value, name);
  if (parsed.overrideArchives.get(name)?.file !== value.file) throw new Error('local .tgz override does not match the lock');
}
const unsupportedLocalWorkspace = () => new Error('unsupported local .tgz spelling in pnpm-workspace.yaml');
function verifyWorkspaceSpellings(parsed, workspace) {
  for (const [section, contents] of workspace) {
    if (!hasLocal(contents)) continue;
    if (!(contents instanceof Map) || !['overrides', 'allowBuilds'].includes(section)) throw unsupportedLocalWorkspace();
    for (const [key, value] of contents) {
      const localKey = LOCAL.test(key);
      if (!localKey && !hasLocal(value)) continue;
      if (section === 'overrides' && !localKey && typeof value === 'string' && PACKAGE_NAME.test(key)) verifyOverride(parsed, key, value);
      else if (section === 'allowBuilds' && localKey && isBoolean(value)) {
        const archive = localArchive(key);
        if (!archive.name) throw new Error('unsupported local .tgz allowBuilds selector');
        requireArchive(parsed.archives, archive);
      } else throw unsupportedLocalWorkspace();
    }
  }
}

function verifyManifestSpellings(parsed, manifest, importer) {
  for (const group of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
    for (const [name, value] of Object.entries(manifest?.[group] ?? {})) {
      if (typeof value !== 'string') continue;
      // pnpm takes some groups from the manifest and not from the lock, so a link must stand in both, letter for letter.
      if (/^\s*(?:link|portal):/i.test(value) && parsed.importerLinks.get(JSON.stringify([importer, group, name])) !== value) throw new Error('a linked dependency in package.json does not match the importer lock');
      if (!LOCAL.test(value)) continue;
      const pinned = parsed.importerArchives.get(JSON.stringify([importer, group, name])), spec = localArchive(value, importer);
      if (!pinned || pinned.file !== spec.file || spec.name && spec.name !== pinned.name) throw new Error('local .tgz manifest specifier does not match the importer lock');
    }
  }
  for (const row of parsed.importerArchives.values()) {
    if (row.importer !== importer || !row.localSpec) continue;
    const spec = manifest?.[row.group]?.[row.dep];
    if (typeof spec !== 'string' || !LOCAL.test(spec)) throw new Error('local .tgz importer specifier does not match package.json');
  }
  for (const [name, value] of Object.entries(manifest?.pnpm?.overrides ?? {})) if (typeof value === 'string' && LOCAL.test(value)) verifyOverride(parsed, name, value);
}
function verifyArchives(parsed, read) {
  const verified = new Map();
  for (const [file, resolution] of [...parsed.archives.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const input = read(file);
    if (!Buffer.isBuffer(input)) throw failure('dependencies_invalid', 'missing local .tgz: ' + file);
    // Keep the bytes we verified, not a path that will be reopened after validation.
    const bytes = Buffer.from(input);
    if ('sha512-' + createHash('sha512').update(bytes).digest('base64') !== resolution.integrity)
      throw failure('dependencies_invalid', 'local .tgz integrity mismatch: ' + file);
    verified.set(file, bytes);
  }
  return verified;
}

// A syntactically safe link still needs admission against workspace globs or an existing importer.
// pnpm links a workspace package that has a publishDirectory to that folder, which may not exist before a build: the package is its importer.
function workspaceLinkTarget(link, { importers, published }) {
  if(link.kind !== 'link' || path.posix.isAbsolute(link.target) || link.target.includes('\\')) return null;
  const target=path.posix.normalize(path.posix.join(link.importer,link.target));
  if(published.has(target)&&!importers.includes(target)) return published.get(target);
  return target==='.'||safeImporter(target)?target:null;
}
const manifestDirectories = parsed => [...new Set([...parsed.importers,...parsed.links.map(link=>workspaceLinkTarget(link,parsed))])]
  .filter(name=>name!==null&&name!=='.').sort();

// The lock pins hashes, while exactly one root configuration supplies their repository paths.
function patchFiles(parsed, workspace, manifest) {
  const pkg = manifest.pnpm?.patchedDependencies;
  if (!parsed.patches.size && !workspace.has('patchedDependencies') && pkg === undefined) return new Map();
  const invalid = () => new Error('unsupported patchedDependencies: every locked patch needs one plain in-repository file');
  if (pkg !== undefined && (workspace.has('patchedDependencies') || !pkg || typeof pkg !== 'object' || Array.isArray(pkg))) throw invalid();
  const paths = pkg === undefined ? workspace.get('patchedDependencies') : new Map(Object.entries(pkg));
  if (!(paths instanceof Map) || paths.size !== parsed.patches.size || !paths.size) throw invalid();
  const files = new Map();
  for (const [key, expected] of parsed.patches) {
    const file = paths.get(key);
    if (!safeImporter(file) || file.split('/').some(part => part.startsWith('.') || part.toLowerCase() === 'node_modules') ||
        withheldRepoPath(file) || hasSecretContent(file) || files.has(file) || parsed.archives.has(file) ||
        ['package.json', 'package-lock.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml', 'go.mod', 'go.sum', ...SETTINGS_FILES].includes(path.posix.basename(file))) throw invalid();
    files.set(file, expected);
  }
  return files;
}

// One admission model for the pinned offer and the actual checkout. read returns exact file bytes or null.
function inspectPnpm(read) {
  const lock = read('pnpm-lock.yaml');
  if (!lock) return {};
  const manifest = read('package.json');
  if (!manifest) return { unsupported: 'a pnpm lock needs a root package.json' };
  if (read('package-lock.json')) return { unsupported: 'both package-lock.json and pnpm-lock.yaml are present' };
  let pinned, packageJson;
  try { packageJson = JSON.parse(manifest); pinned = manager(manifest); } catch { return { unsupported: 'package.json is not valid JSON' }; }
  if (!pinned) return { unsupported: 'package.json must pin packageManager to an exact pnpm version' };
  // pnpm 11 and later obey this field before `packageManager`, so it may only say the same.
  const engine = packageJson.devEngines?.packageManager;
  if (engine !== undefined && (engine?.name !== 'pnpm' || engine.version !== pinned)) return { unsupported: 'package.json names another package manager in devEngines than in packageManager' };
  const parsed = parseLock(lock.toString('utf8'));
  if (parsed.error) return { unsupported: parsed.error };
  const importers = new Set(parsed.importers);
  if (!importers.has('.')) return { unsupported: 'the pnpm lock has no root importer' };
  for (const name of importers) if (name !== '.' && !safeImporter(name)) return { unsupported: 'an importer path is unsupported' };
  const workspaceYaml = read('pnpm-workspace.yaml');
  const { workspace, globs, error: yamlReason } = parseWorkspaceYaml(workspaceYaml?.toString('utf8') ?? '');
  if (yamlReason) return { unsupported: yamlReason };
  for (const link of parsed.links) {
    const target = workspaceLinkTarget(link, parsed);
    if (!target || !(importers.has(target) || (safeImporter(target) && inWorkspaceGlobs(globs, target)))) return { unsupported: 'link or file dependencies that are not workspace packages are unsupported' };
  }
  for (const name of SETTINGS_FILES) if (read(name)) return { unsupported: 'a repository ' + name + ' is unsupported' };
  for (const name of Object.keys(packageJson.pnpm ?? {})) if (!MANIFEST_PNPM_KEYS.has(name)) return { unsupported: 'package.json sets pnpm.' + name + ', which is unsupported' };
  try {
    verifyWorkspaceSpellings(parsed, workspace); verifyManifestSpellings(parsed, packageJson, '.');
    const patches = patchFiles(parsed, workspace, packageJson);
    return { lock, manifest, workspaceYaml, parsed, pinned, globs, patches };
  } catch (error) { return { unsupported: error.message }; }
}
// Offer callers may supply only a metadata reader (and may have a mutable checkout). Do not use it to open
// newly discovered patch, archive or importer paths; inputs() opens those through the canonical regular-file boundary.
export function pnpmUnsupportedReason(read) {
  return inspectPnpm(read).unsupported ?? null;
}
// For the offer filter: version check included, memoised per packageManager.
export function pnpmUnsupported(read, env = process.env) {
  const reason = pnpmUnsupportedReason(read);
  if (reason || !read('pnpm-lock.yaml')) return reason;
  const pinned = manager(read('package.json'));
  const reported = hostPnpmVersion(pinned, env);
  return reported === pinned ? null : `the host's pnpm (${reported ?? 'missing'}) is not the pinned packageManager pnpm@${pinned}`;
}
// Repository-relative files that must equal the pinned base for a lock to be prepared from it (pnpm-workspace.yaml is optional).
export function pnpmInputFiles(lock, read) {
  const parsed = parseLock(lock.toString('utf8'));
  if (parsed.error) throw failure('dependencies_unsupported', parsed.error);
  if (!parsed.importers.includes('.') || parsed.importers.some(name => name !== '.' && !safeImporter(name)))
    throw failure('dependencies_unsupported', 'an importer path is unsupported');
  let patches = new Map();
  if (parsed.patches.size) {
    if (!read) throw failure('dependencies_unsupported', 'patchedDependencies require the pinned root configuration');
    const yaml = read('pnpm-workspace.yaml'), manifest = read('package.json');
    try {
      const { workspace, error } = parseWorkspaceYaml(String(yaml ?? ''));
      if (error) throw new Error(error);
      patches = patchFiles(parsed, workspace, JSON.parse(manifest));
    } catch (error) { throw failure('dependencies_unsupported', error.message); }
  }
  return [...new Set([...patches.keys(), 'pnpm-lock.yaml', 'package.json', 'pnpm-workspace.yaml', ...manifestDirectories(parsed).map(name => name + '/package.json'), ...parsed.archives.keys()])].sort();
}

function inputs(source, env = process.env, versionTimeoutMs = 5000) {
  const root = path.resolve(source);
  if (fs.realpathSync(root) !== root || !fs.lstatSync(root).isDirectory()) throw failure('dependencies_invalid', 'source directory must be canonical');
  const captured = new Map();
  const read = (name,capBytes=null) => {
    if(captured.has(name)) {
      const previous=captured.get(name);
      if(capBytes!==null&&previous&&previous.length>capBytes)
        throw failure('dependencies_invalid','local tarball exceeds its compressed size limit');
      return previous;
    }
    const file = path.join(root, name), dir = path.dirname(file);
    try {
      if (dir !== root && fs.realpathSync(dir) !== dir) throw failure('dependencies_invalid', 'workspace, patch or tarball path must not contain links');
    } catch (error) {
      if (error.code === 'dependencies_invalid') throw error;
      throw failure('dependencies_invalid', 'cannot resolve workspace input directory: ' + name);
    }
    const bytes = readRegular(file, true, capBytes);
    captured.set(name, bytes);
    return bytes;
  };
  const input = inspectPnpm(read);
  if (input.unsupported) throw failure('dependencies_unsupported', input.unsupported);
  if (!input.lock) return null;
  const { lock, manifest, parsed, pinned } = input;
  const workspaceYaml = input.workspaceYaml ?? Buffer.alloc(0);
  const policy = parsed.archives.size || input.patches.size ? sensitivePolicyPaths() : null;
  if (policy?.error) throw failure('dependencies_invalid', 'local inputs cannot be prepared while the owner path policy is unavailable');
  const maximumLocalArchiveBytes=32*1024*1024;
  let remainingLocalBytes=128*1024*1024;
  const localFiles = verifyArchives(parsed, name => {
    if (withheldRepoPath(name, policy.paths)) throw failure('dependencies_invalid', 'local .tgz is excluded by the owner path policy');
    const file = path.join(root, name);
    try {
      if (fs.realpathSync(file) !== file) throw failure('dependencies_invalid', 'local .tgz path must not contain links: ' + name);
      const archive=read(name,Math.min(maximumLocalArchiveBytes,remainingLocalBytes));
      remainingLocalBytes-=archive?.length??0;
      return archive;
    } catch (error) {
      if (error.code === 'dependencies_invalid') throw error;
      throw failure('dependencies_invalid', 'cannot read regular local .tgz: ' + name);
    }
  });
  // pnpm 12 (patching-config/src/hash.rs) hashes UTF-8 text with CRLF converted to LF.
  // Stage and key the exact bytes, so even a line-ending edit cannot reuse an earlier preparation.
  for (const [file, expected] of input.patches) {
    if (withheldRepoPath(file, policy.paths)) throw failure('dependencies_invalid', 'patch is excluded by the owner path policy');
    const bytes = read(file, Math.min(maximumLocalArchiveBytes, remainingLocalBytes));
    if (!bytes) throw failure('dependencies_invalid', 'missing patch: ' + file);
    const text = bytes.toString('utf8');
    if (hasSecretContent(text)) throw failure('dependencies_invalid', 'patch contains sensitive text');
    if (hash(text.replaceAll('\r\n','\n')) !== expected) throw failure('dependencies_invalid', 'patch hash mismatch: ' + file);
    remainingLocalBytes -= bytes.length;
    localFiles.set(file, bytes);
  }
  const importers = [...new Set(parsed.importers.filter(name => name !== '.'))].sort();
  const files = new Map();
  const manifests = manifestDirectories(parsed);
  for (const name of manifests) {
    const dir = path.join(root, name);
    // A missing importer directory is an invalid input like a missing manifest, not an untyped crash.
    let real;
    try { real = fs.realpathSync(dir); } catch { throw failure('dependencies_invalid', 'cannot resolve importer directory: ' + name); }
    if (real !== dir) throw failure('dependencies_invalid', 'importer path must not contain links');
    for (const settings of SETTINGS_FILES) if (fs.existsSync(path.join(dir, settings))) throw failure('dependencies_unsupported', 'an importer ' + settings + ' is unsupported');
    const bytes = read(name + '/package.json');
    if (!bytes) throw failure('dependencies_invalid', 'cannot read importer package.json: ' + name);
    try { verifyManifestSpellings(parsed, JSON.parse(bytes), name); }
    catch (error) { throw failure('dependencies_invalid', error.message); }
    files.set(name, bytes);
  }
  const reported = hostPnpmVersion(pinned, env, versionTimeoutMs);
  if (reported !== pinned) throw failure('dependencies_unsupported', "the host's pnpm (" + (reported ?? 'missing') + ') is not the pinned packageManager pnpm@' + pinned);
  const linkable = [...new Set([...importers, ...parsed.published.keys(), ...workspaceDirectories(root, input.globs)])].sort();
  const runtime = { node: process.version, pnpm: pinned, platform: process.platform, arch: process.arch };
  const identity = { kind: 'pnpm', lock_sha256: hash(lock), manifest_sha256: hash(manifest), workspace_yaml_sha256: hash(workspaceYaml), workspaces: Object.fromEntries(manifests.map(name => [name, hash(files.get(name))])), runtime };
  if (localFiles.size) identity.local_files = Object.fromEntries([...localFiles].map(([name, bytes]) => [name, hash(bytes)]));
  const key = hash(JSON.stringify({ kind: 'pnpm', runtime, manifest_sha256: identity.manifest_sha256, workspace_yaml_sha256: identity.workspace_yaml_sha256, workspaces: identity.workspaces, local_files: identity.local_files }));
  return { root, lock, manifest, workspaceYaml, hasWorkspaceYaml: input.workspaceYaml !== null, files, localFiles, importers, linkable, identity, key, pinned };
}
const entryPath = (base, input) => path.join(base, input.identity.lock_sha256, input.key);
const placeFor = (input, dir) => ({ dir, workspaces: input.linkable, treeDirs: ['node_modules', ...input.importers.map(name => `${name}/node_modules`)] });
function lookup(input, base) {
  const entry = entryPath(base, input);
  try {
    checkParents(base); checkDirectory(base, true); checkDirectory(path.dirname(entry), true); checkDirectory(entry, true);
    const metaPath = path.join(entry, 'metadata.json'), st = fs.lstatSync(metaPath);
    if (!st.isFile() || st.uid !== process.getuid() || (st.mode & 0o222)) throw new Error('bad metadata');
    const metadata = JSON.parse(readRegular(metaPath));
    if (JSON.stringify(metadata.identity) !== JSON.stringify(input.identity)) throw new Error('identity mismatch');
    const places = [{ dir: '', treePath: path.join(entry, 'node_modules') }, ...(metadata.trees ?? []).map(name => ({ dir: name, treePath: path.join(entry, 'workspaces', name, 'node_modules') }))];
    if (places.slice(1).some(place => !input.importers.includes(place.dir))) throw new Error('unexpected workspace tree');
    for (const place of places) validateTree(place.treePath, placeFor(input, place.dir));
    repairScratchMountpoints(places.map(place => place.treePath));
    markUsed(entry);
    return { treePath: places[0].treePath, workspaceTrees: places.slice(1).map(({ dir, treePath }) => ({ path: dir, treePath })), ...input.identity };
  } catch {
    throw failure('dependencies_unprepared', `missing or invalid preparation; owner recovery: ${recovery(input.root)} --replace-invalid`);
  }
}
export function resolvePreparedPnpm(sourceDir, options = {}) {
  const input = inputs(sourceDir, options.env ?? process.env);
  return input ? lookup(input, preparedNodeStore(options)) : null;
}

export function preparePnpm(sourceDir, options = {}) {
  const env = options.env ?? process.env;
  const input = inputs(sourceDir, env, options.versionTimeoutMs ?? 120000);
  if (!input) throw failure('dependencies_invalid', 'root pnpm-lock.yaml required');
  const base = preparedNodeStore(options);
  fs.mkdirSync(base, { recursive: true, mode: 0o700 });
  checkParents(base); checkDirectory(base, true);
  fs.mkdirSync(path.join(base, input.identity.lock_sha256), { mode: 0o700, recursive: true }); checkDirectory(path.join(base, input.identity.lock_sha256), true);
  const destination = entryPath(base, input);
  if (fs.existsSync(destination)) {
    try { return lookup(input, base); }
    catch (error) { if (!options.replaceInvalid) throw error; }
  }
  const stage = fs.mkdtempSync(path.join(base, `.stage-${process.pid}-`));
  try {
    const work = path.join(stage, 'work'), store = path.join(stage, 'store'), cache = path.join(stage, 'cache');
    for (const dir of [work, store, cache]) fs.mkdirSync(dir, { mode: 0o700 });
    const write = (name, bytes, mode = 0o600) => { fs.mkdirSync(path.dirname(path.join(work, name)), { recursive: true, mode: 0o700 }); fs.writeFileSync(path.join(work, name), bytes, { mode, flag: 'wx' }); };
    write('pnpm-lock.yaml', input.lock); write('package.json', input.manifest);
    if (input.hasWorkspaceYaml) write('pnpm-workspace.yaml', input.workspaceYaml);
    for (const [name, bytes] of input.files) write(`${name}/package.json`, bytes);
    for (const [name, bytes] of input.localFiles) write(name, bytes, 0o400);
    // No repository rc (refused above) and the npm user/global rc are emptied below, but HOME and XDG_* pass through safeEnv (only XDG_CACHE_HOME is overridden), so pnpm can still read the owner's own global pnpm config under HOME/XDG_CONFIG_HOME; that owner config is trusted, it is not a repository setting.
    const empty = path.join(stage, 'empty-npmrc'); fs.writeFileSync(empty, '', { mode: 0o600 });
    // HOME stays the owner's so pnpm finds the pinned release it switches to; the stage-private store and XDG_CACHE_HOME (pnpm's metadata cache) hold everything this install fetches: the offline install reads the package metadata that fetch cached.
    const childEnv = { ...safeEnv(env), XDG_CACHE_HOME: cache, CI: 'true', COREPACK_ENABLE_AUTO_PIN: '0', npm_config_userconfig: empty, npm_config_globalconfig: empty,
      // `pnpm fetch` has no --ignore-scripts flag; a lifecycle or prepare script must not run on the host during fetch either.
      npm_config_ignore_scripts: 'true', pnpm_config_ignore_scripts: 'true' };
    const run = (args, label) => {
      const result = spawnSync('pnpm', args, { cwd: work, stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8', maxBuffer: 1 << 20, timeout: options.timeoutMs ?? 600000, env: childEnv });
      if (result.error || result.status !== 0) {
        const exit = result.error ? `error: ${result.error.message}` : result.signal ? `signal ${result.signal}` : `exit status ${result.status}`;
        const detail = String(result.stderr ?? '').trim().split('\n').slice(-3).join(' ').slice(0, 300);
        throw failure('dependencies_install_failed', `pnpm ${label} failed (${exit}${detail ? `: ${detail}` : ''}); no preparation published`);
      }
    };
    // fetch also fills the virtual store (node_modules/.pnpm), so it needs copy import too: hardlinks there would survive into the published tree.
    run(['fetch', '--ignore-pnpmfile', '--package-import-method=copy', '--store-dir', store], 'fetch');
    run(['install', '--offline', '--frozen-lockfile', '--ignore-scripts', '--ignore-pnpmfile', '--package-import-method=copy', '--store-dir', store], 'install');
    const trees = [];
    fs.mkdirSync(path.join(work, 'node_modules'), { recursive: true, mode: 0o700 });
    fs.renameSync(path.join(work, 'node_modules'), path.join(stage, 'node_modules'));
    for (const name of input.importers) {
      const tree = path.join(work, name, 'node_modules');
      if (!fs.existsSync(tree)) continue;
      fs.mkdirSync(path.join(stage, 'workspaces', name), { recursive: true, mode: 0o700 });
      fs.renameSync(tree, path.join(stage, 'workspaces', name, 'node_modules')); trees.push(name);
    }
    for (const name of ['work', 'store', 'cache']) fs.rmSync(path.join(stage, name), { recursive: true, force: true });
    fs.rmSync(empty, { force: true });
    for (const [dir, tree] of [['', path.join(stage, 'node_modules')], ...trees.map(name => [name, path.join(stage, 'workspaces', name, 'node_modules')])]) { addScratchMountpoints(tree); freezeTree(tree); validateTree(tree, placeFor(input, dir)); }
    fs.writeFileSync(path.join(stage, 'metadata.json'), JSON.stringify({ identity: input.identity, trees }) + '\n', { mode: 0o400 });
    if (fs.existsSync(destination)) {
      try { return lookup(input, base); }
      catch (error) { if (!options.replaceInvalid) throw error; }
      // Keep the old inodes for any running read-only mount; the new bytes go to a new path.
      fs.renameSync(destination, path.join(base, '.replaced-' + randomUUID()));
    }
    try { fs.renameSync(stage, destination); }
    catch (error) { // another publisher won the race: reuse its entry when it is valid, otherwise report the original failure
      try { return lookup(input, base); } catch { throw error; }
    }
    return lookup(input, base);
  } finally {
    if (fs.existsSync(stage)) { thawTree(stage); fs.rmSync(stage, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
  }
}

export function preparePnpmInChild(sourceDir, { timeoutMs = 600000, env = process.env } = {}) {
  const root = fs.realpathSync(sourceDir);
  const input = inputs(root, env);
  if (!input) return Promise.resolve(null);
  return prepareInChild({ root, key: `pnpm:${input.identity.lock_sha256}:${input.key}`, base: preparedNodeStore({}), flags: ['--pnpm'], timeoutMs, env });
}
