import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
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
// or any YAML shape this line reader does not understand, makes the repository unsupported.
// Workspace links/preferences affect resolution only, verifyDepsBeforeRun is not used by fetch/install, and permissions
// accepts build choices (ignored with scripts off) and explicit skill denials; the stage enables no skill links.
// Lifecycle scripts stay disabled for both commands.
const WORKSPACE_KEYS = new Set(['packages', 'catalog', 'catalogs', 'overrides', 'publicHoistPattern', 'hoistPattern', 'childConcurrency', 'allowBuilds', 'onlyBuiltDependencies', 'ignoredBuiltDependencies', 'neverBuiltDependencies', 'minimumReleaseAge', 'minimumReleaseAgeExclude', 'linkWorkspacePackages', 'preferWorkspacePackages', 'verifyDepsBeforeRun', 'permissions']);
// package.json#pnpm: the same rule for the root manifest's `pnpm` block.
const MANIFEST_PNPM_KEYS = new Set(['overrides', 'onlyBuiltDependencies', 'ignoredBuiltDependencies', 'neverBuiltDependencies', 'allowBuilds', 'peerDependencyRules']);
function workspaceSetting(line) {
  const key = /^(?:'([^']+)'|"([^"]+)"|([A-Za-z][A-Za-z0-9_]*))\s*:(?:\s+(.*)|$)/.exec(line);
  return key ? [key[1] ?? key[2] ?? key[3], key[4] ?? ''] : null;
}
// These readers match literal text. A YAML double-quoted escape (`"tar\u0062all"`) is decoded by pnpm but not by them, so a
// backslash anywhere in the lock or pnpm-workspace.yaml fails closed; pnpm itself never writes one.
const YAML_ESCAPE_REASON = 'escape sequences in pnpm-lock.yaml or pnpm-workspace.yaml are unsupported';
// Inspect token starts, not characters inside a quoted string, comment or plain scalar (such as packages/*).
// Apply the same narrow guard to the block layout and the inline collections in pnpm's output.
const YAML_FEATURE_REASON = 'a YAML shape this reader does not understand: YAML anchors, aliases, tags, explicit keys and block scalars are unsupported';
// The line readers split on LF (and CRLF). YAML also breaks lines on a bare CR, NEL, LS and PS, which would hide a key from them.
const YAML_BREAK_REASON = 'line breaks other than LF or CRLF in pnpm-lock.yaml or pnpm-workspace.yaml are unsupported';
function yamlFeatureReason(text) {
  if (text.includes('\\')) return YAML_ESCAPE_REASON;
  if (/\r(?!\n)|[\u0085\u2028\u2029]/.test(text)) return YAML_BREAK_REASON;
  let flowDepth = 0, jsonKey = false;
  for (const rawLine of text.split(/\r\n?|\n/)) {
    const line = rawLine.replace(/^\uFEFF/, '').replace(/^---(?=\s|$)/, '');
    let nodeStart = true;
    if (!flowDepth) jsonKey = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i], next = line[i + 1] ?? '';
      if (/\s/.test(ch)) continue;
      if (ch === '#' && (nodeStart || /\s/.test(line[i - 1] ?? ''))) break;
      if (nodeStart) {
        const separated = !next || /\s/.test(next);
        if ('&*!|>'.includes(ch) || ch === '?' && (separated || flowDepth && /[\[\]{},]/.test(next))) return YAML_FEATURE_REASON;
        if (ch === '-' && separated) continue;
        if (ch === "'" || ch === '"') {
          while (++i < line.length) {
            if (line[i] !== ch) continue;
            if (ch === "'" && line[i + 1] === "'") { i++; continue; }
            break;
          }
          if (i === line.length) return 'a YAML shape this reader does not understand: multiline quoted scalars are unsupported';
          nodeStart = false; jsonKey = true; continue;
        }
        if (ch === '{' || ch === '[') { flowDepth++; jsonKey = false; continue; }
      }
      if (flowDepth && (ch === '}' || ch === ']')) { flowDepth--; nodeStart = false; jsonKey = true; continue; }
      if (ch === ':' && (!next || /\s/.test(next) || flowDepth && (jsonKey || /[\[\]{},]/.test(next))) ||
          flowDepth && ch === ',') {
        nodeStart = true; jsonKey = false; continue;
      }
      nodeStart = false; jsonKey = false;
    }
  }
  return null;
}
export function workspaceYamlReason(yaml) {
  const text = String(yaml), feature = yamlFeatureReason(text);
  if (feature) return feature;
  let current, permission, hasRoot = false;
  const permissionKeys = new Set();
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*(#|$)/.test(line)) continue;
    if (/^---\s*$/.test(line)) {
      current = permission = undefined; hasRoot = false; permissionKeys.clear(); continue;
    }
    if (/^[ \t]/.test(line) || /^-(\s|$)/.test(line)) {
      if (!hasRoot) return 'pnpm-workspace.yaml must start with an unindented mapping key';
      if (current !== 'permissions') continue;
      const owner = /^ {2}\S/.test(line) ? mapping(line.slice(2)) : null;
      if (owner && PACKAGE_NAME.test(owner[0]) && !owner[1] && !permissionKeys.has(owner[0])) {
        permission = owner[0]; permissionKeys.add(permission);
        continue;
      }
      const field = /^ {4}(build|skills):\s*(true|false)\s*$/.exec(line);
      if (field?.[1] === 'skills' && field[2] !== 'false') return 'pnpm-workspace.yaml cannot enable skill linking during preparation';
      if (field && permission && !permissionKeys.has(permission + ':' + field[1])) {
        permissionKeys.add(permission + ':' + field[1]); continue;
      }
      return 'pnpm-workspace.yaml has an unsupported permissions shape';
    }
    const setting = workspaceSetting(line);
    if (!setting) return 'pnpm-workspace.yaml has a shape this reader does not understand';
    hasRoot = true;
    const [key, value] = setting;
    if (!WORKSPACE_KEYS.has(key)) return 'pnpm-workspace.yaml sets ' + key + ', which is unsupported';
    if ((key === 'verifyDepsBeforeRun' || key === 'preferWorkspacePackages') && !/^(true|false)$/.test(value) ||
        key === 'linkWorkspacePackages' && !/^(true|false|deep)$/.test(value) ||
        key === 'permissions' && value && value !== '{}') return 'pnpm-workspace.yaml has an unsupported ' + key + ' setting';
    current = key === 'permissions' && value === '{}' ? null : key;
    permission = null;
  }
  return null;
}

const LOCAL = /(?:^|[\s'"@])file:/i;
const OTHER_RESOLUTION = /(?:^|[\s{,])['"]?(?:tarball|directory|repo|commit|url)['"]?\s*:\s|\btype\s*:\s*['"]?(?:git|directory|binary|variations)\b/;
const UNSUPPORTED_RESOLUTION = 'local file or directory, git and URL dependencies (and downloaded runtimes) are unsupported';
const PACKAGE_NAME = /^(?:@[A-Za-z0-9_.-]+\/)?[A-Za-z0-9_.-]+$/;
const scalar = value => {
  const v = value.trim();
  if (v.startsWith("'") || v.startsWith('"')) {
    if (v.at(-1) !== v[0]) return null;
    const body = v.slice(1, -1);
    return body.includes(v[0]) || body.includes('\\') ? null : body;
  }
  return v;
};
const mapping = text => {
  // pnpm leaves a key unquoted when it can, so `tiny@file:vendor/tiny.tgz:` is one key: an unquoted key ends at the first colon followed by space or end of line.
  const entry = /^(?:'([^']+)'|"([^"]+)"|([^\s'":#].*?)):(?:\s+(.*)|\s*$)/.exec(text);
  return entry ? [entry[1] ?? entry[2] ?? entry[3], entry[4] ?? ''] : null;
};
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
  const raw = scalar(value);
  const spec = allowPeerSuffix ? stripArchivePeerSuffix(raw) : raw;
  const match = /^(?:(.+)@)?file:(\S+)$/.exec(spec ?? '');
  const name = match?.[1] ?? null;
  const suffix = match?.[2]?.replace(/^\.\//, '');
  // An importer's specifier is relative to the importer and may climb to a tarball elsewhere in the repository
  // (`file:../../vendor/x.tgz`); after joining, the path must still be a plain repository-relative path.
  const file = suffix && importer !== '.' && !suffix.startsWith('/') ? path.posix.normalize(importer + '/' + suffix) : suffix;
  if (!file?.endsWith('.tgz') || !safeImporter(file) || name && !PACKAGE_NAME.test(name))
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
  const fields = new Map();
  for (const entry of resolution) {
    const parsed = mapping(entry);
    if (!parsed || fields.has(parsed[0])) throw new Error(UNSUPPORTED_RESOLUTION);
    fields.set(...parsed);
  }
  if (fields.size !== 2 || !fields.has('tarball') || !sha512SRI(scalar(fields.get('integrity') ?? '')))
    throw new Error(UNSUPPORTED_RESOLUTION + ': a local .tgz needs one sha512 integrity and no other resolution fields');
  const archive = localArchive(fields.get('tarball')), declared = localArchive(heading);
  if (archive.name || !declared.name || archive.file !== declared.file) throw new Error('local .tgz package key and tarball resolution disagree');
  return { ...declared, integrity: scalar(fields.get('integrity')) };
}
function requireArchive(archives, value, knownName = null) {
  const archive = archives.get(value.file);
  if (!archive || value.name && value.name !== archive.name || knownName && knownName !== archive.name)
    throw new Error('local .tgz reference does not match its pinned package resolution');
  return archive;
}

// Only pnpm's explicit v9 forms are accepted: importer specifiers are relative to the importer; versions,
// overrides, package/resolution and snapshot references are relative to the repository. Unknown local forms refuse.
// Until a pinned YAML 1.2 parser is available, decline spellings that
// the line-based admission reader cannot unambiguously re-report. This is
// a temporary narrowing guard, not a YAML parser.
function unsupportedCriticalLockKey(line) {
  const trimmed=line.trimStart();
  const key=/^(?:'([A-Za-z]+)'|"([A-Za-z]+)"|([A-Za-z]+))[ \t]*:(?=\s|$)/.exec(trimmed);
  const name=key?.[1]??key?.[2]??key?.[3];
  if(['specifier','version','patchedDependencies','integrityTarget','settings'].includes(name) && key[0]!==name+':')
    return 'pnpm lock uses a non-canonical '+name+' key';
  if(name==='settings' && /^\s*\{/.test(trimmed.slice(key[0].length)))
    return 'inline pnpm lock settings are unsupported';
  return null;
}

export function parseLock(lockText) {
  const raw = String(lockText).replace(/^\uFEFF/u, ''), feature = yamlFeatureReason(raw);
  if (feature) return { error: feature };
  const critical=raw.split(/\r?\n/).map(unsupportedCriticalLockKey).find(Boolean);
  if(critical) return {error:critical};
  const text = raw.replace(/\r\n/g, '\n'), divider = text.lastIndexOf('\n---\n');
  const environment = divider < 0 ? '' : text.slice(0, divider);
  const lines = text.slice(divider + 1).split('\n');
  const version = lines.find(line => /^lockfileVersion:/.test(line));
  if (!version || !/^lockfileVersion:\s*['"]?9\.\d+['"]?\s*$/.test(version)) return { error: 'only pnpm lockfiles of version 9 are supported' };
  if (!lines.some(line => /^importers:\s*$/.test(line))) return { error: 'the pnpm lock has no importers block' };
  if (/\bgitHosted\b/.test(text)) return { error: 'git-hosted dependencies are unsupported; vendor the package as an in-repo .tgz' };
  if (environment.split('\n').some(line => LOCAL.test(line) || OTHER_RESOLUTION.test(line))) return { error: UNSUPPORTED_RESOLUTION };
  const importers = [], links = [], archives = new Map(), requests = new Map(), overrideArchives = new Map(), references = [];
  let section = '', current = null, group = null, requested = null;
  try {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (/^\S/.test(line)) {
        section = /^([A-Za-z][A-Za-z0-9_]*):/.exec(line)?.[1] ?? '';
        current = group = requested = null;
      }
      if(section==='settings'&&line.trimStart().startsWith('{')) throw new Error('inline pnpm lock settings are unsupported');
      const item = /^ {2}\S/.test(line) ? mapping(line.slice(2)) : null;
      if (section === 'importers') {
        if (item && /^(?:\{\s*\})?$/.test(item[1])) { current = item[0]; importers.push(current); group = requested = null; continue; }
        if (/^ {4}\S/.test(line)) { group = /^ {4}(dependencies|devDependencies|optionalDependencies|peerDependencies):\s*$/.exec(line)?.[1] ?? null; requested = null; }
        if (/^ {6}\S/.test(line)) {
          const dep = mapping(line.slice(6));
          requested = current && group && dep && !dep[1] && PACKAGE_NAME.test(dep[0]) ? { importer: current, group, dep: dep[0] } : null;
        }
        const field = /^ {8}(specifier|version):\s*(.*)$/.exec(line);
        const spec = /^\s+(?:version|specifier):\s*['"]?(link|portal):(\S*?)['"]?\s*$/.exec(line);
        if (spec && current !== null) links.push({ importer: current, kind: spec[1], target: spec[2] });
        if (field && requested) {
          const key = JSON.stringify([current, group, requested.dep]), row = requests.get(key) ?? requested;
          if (Object.hasOwn(row, field[1])) throw new Error('duplicate pnpm importer dependency field');
          row[field[1]] = field[2]; requests.set(key, row);
          if (LOCAL.test(line)) continue;
        }
      }
      if (section === 'packages' && item) {
        current = item[0];
        if (LOCAL.test(line)) {
          if (item[1]) throw new Error(UNSUPPORTED_RESOLUTION);
          const declared = localArchive(current);
          if (!declared.name) throw new Error(UNSUPPORTED_RESOLUTION);
          references.push({ value: declared });
          continue;
        }
      }
      if (section === 'packages' && /^ {4}resolution:/.test(line) && current && LOCAL.test(current)) {
        const inline = /^ {4}resolution:\s*\{([^{}]*)\}\s*$/.exec(line);
        const entries = [];
        if (inline) entries.push(...inline[1].split(',').map(v => v.trim()));
        else if (/^ {4}resolution:\s*$/.test(line)) {
          while (/^ {6}\S/.test(lines[i + 1] ?? '')) entries.push(lines[++i].slice(6));
        } else throw new Error(UNSUPPORTED_RESOLUTION);
        const archive = localResolution(current, entries);
        if (archives.has(archive.file)) throw new Error('more than one local .tgz resolution was declared for one path');
        archives.set(archive.file, archive);
        continue;
      }
      if (section === 'overrides' && item && LOCAL.test(item[1])) {
        const [name, value] = item;
        if (!PACKAGE_NAME.test(name) || overrideArchives.has(name)) throw new Error('unsupported local .tgz override');
        overrideArchives.set(name, localArchive(value));
        continue;
      }
      if (section === 'snapshots' && /^ {6}\S/.test(line)) {
        const dependency = mapping(line.slice(6)), value = dependency ? scalar(dependency[1]) : null;
        const link = /^(link|portal):(\S+)$/.exec(value ?? '');
        if (link) links.push({ importer: '.', kind: link[1], target: link[2] });
      }
      if (section === 'snapshots' && LOCAL.test(line)) {
        // A snapshot with no dependencies is written `key: {}`.
        if (item && /^(?:\{\s*\})?$/.test(item[1])) {
          const value = localArchive(item[0],'.',true);
          if (value.name) { references.push({ value }); continue; }
        }
        const dep = /^ {6}\S/.test(line) ? mapping(line.slice(6)) : null;
        if (dep && PACKAGE_NAME.test(dep[0]) && LOCAL.test(dep[1])) {
          const value = localArchive(dep[1],'.',true);
          references.push({ value, name: value.name ?? dep[0] });
          continue;
        }
      }
      if (LOCAL.test(line) || OTHER_RESOLUTION.test(line)) throw new Error(UNSUPPORTED_RESOLUTION);
    }
    if (archives.size && lines.some(line => {
      const value = /^\s*integrityTarget:\s*(.*)$/.exec(line);
      return value && scalar(value[1]) !== 'resource';
    }))
      throw new Error('local .tgz integrity must pin the compressed resource bytes');
    for (const { value, name } of references) requireArchive(archives, value, name);
    for (const [name, value] of overrideArchives) requireArchive(archives, value, name);
    const importerArchives = new Map();
    for (const row of requests.values()) {
      const localSpec = LOCAL.test(row.specifier ?? ''), localVersion = LOCAL.test(row.version ?? '');
      if (!localSpec && !localVersion) continue;
      if (!localVersion || row.importer !== '.' && !safeImporter(row.importer)) throw new Error('local .tgz importer is missing its pinned resolution or has an unsupported path');
      const version = localArchive(row.version,'.',true), archive = requireArchive(archives, version, version.name ?? row.dep);
      if (localSpec) {
        const spec = localArchive(row.specifier, row.importer);
        if (spec.file !== archive.file || spec.name && spec.name !== archive.name) throw new Error('local .tgz importer specifier and version disagree');
      } else if (overrideArchives.get(row.dep)?.file !== archive.file) throw new Error('local .tgz version has no matching specifier or override');
      importerArchives.set(JSON.stringify([row.importer, row.group, row.dep]), { ...archive, importer: row.importer, group: row.group, dep: row.dep, localSpec });
    }
    return { importers, links, archives, importerArchives, overrideArchives, patched: lines.some(line => /^patchedDependencies:/.test(line)) };
  } catch (error) { return { error: error.message }; }
}

// Workspace package directories come from the `packages:` globs of pnpm-workspace.yaml. A workspace package with no dependencies has no
// importer block in the lock, yet others link to it, so the globs (not only the importers) say which directories a link may name.
export function workspaceGlobs(yaml) {
  const globs = [], lines = String(yaml).split('\n');
  const start = lines.findIndex(line => /^packages:\s*$/.test(line));
  if (start < 0) return globs;
  for (const line of lines.slice(start + 1)) {
    if (/^\S/.test(line)) break;
    const item = /^\s+-\s*(?:'([^']*)'|"([^"]*)"|([^\s#]+))\s*(?:#.*)?$/.exec(line);
    if (item) globs.push(item[1] ?? item[2] ?? item[3]);
  }
  return globs;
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
function verifyWorkspaceSpellings(parsed, yaml) {
  let current;
  for (const line of yaml.split(/\r?\n/)) {
    if (/^\s*(#|$)/.test(line)) continue;
    if (/^\S/.test(line) && !line.startsWith('-')) current = workspaceSetting(line)?.[0];
    if (!LOCAL.test(line)) continue;
    const entry = /^ {2}\S/.test(line) ? mapping(line.slice(2)) : null;
    if (current === 'overrides' && entry && LOCAL.test(entry[1]) && PACKAGE_NAME.test(entry[0])) verifyOverride(parsed, ...entry);
    else if (current === 'allowBuilds' && entry && LOCAL.test(entry[0]) && /^(true|false)$/.test(entry[1])) {
      const value = localArchive(entry[0]);
      if (!value.name) throw new Error('unsupported local .tgz allowBuilds selector');
      requireArchive(parsed.archives, value);
    } else throw new Error('unsupported local .tgz spelling in pnpm-workspace.yaml');
  }
}
function verifyManifestSpellings(parsed, manifest, importer) {
  for (const group of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
    for (const [name, value] of Object.entries(manifest?.[group] ?? {})) {
      if (typeof value !== 'string' || !LOCAL.test(value)) continue;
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
  const parsed = parseLock(lock.toString('utf8'));
  if (parsed.error) return { unsupported: parsed.error };
  if (parsed.patched) return { unsupported: 'patchedDependencies are unsupported' };
  const importers = new Set(parsed.importers);
  if (!importers.has('.')) return { unsupported: 'the pnpm lock has no root importer' };
  for (const name of importers) if (name !== '.' && !safeImporter(name)) return { unsupported: 'an importer path is unsupported' };
  const workspaceYaml = read('pnpm-workspace.yaml'), yaml = workspaceYaml?.toString('utf8') ?? '';
  const yamlReason = workspaceYamlReason(yaml);
  if (yamlReason) return { unsupported: yamlReason };
  const globs = workspaceGlobs(yaml);
  for (const link of parsed.links) {
    const target = link.kind === 'link' && !path.posix.isAbsolute(link.target) && !link.target.includes('\\')
      ? path.posix.normalize(path.posix.join(link.importer, link.target)) : null;
    if (!target || !(importers.has(target) || (safeImporter(target) && inWorkspaceGlobs(globs, target)))) return { unsupported: 'link or file dependencies that are not workspace packages are unsupported' };
  }
  for (const name of SETTINGS_FILES) if (read(name)) return { unsupported: 'a repository ' + name + ' is unsupported' };
  for (const name of Object.keys(packageJson.pnpm ?? {})) if (!MANIFEST_PNPM_KEYS.has(name)) return { unsupported: 'package.json sets pnpm.' + name + ', which is unsupported' };
  try { verifyWorkspaceSpellings(parsed, yaml); verifyManifestSpellings(parsed, packageJson, '.'); }
  catch (error) { return { unsupported: error.message }; }
  return { lock, manifest, workspaceYaml, parsed, pinned };
}
// Offer callers may supply only a metadata reader (and may have a mutable checkout). Do not use it to open
// newly discovered archive or importer paths; inputs() opens those through the canonical regular-file boundary.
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
export function pnpmInputFiles(lock) {
  const parsed = parseLock(lock.toString('utf8'));
  if (parsed.error) throw failure('dependencies_unsupported', parsed.error);
  if (!parsed.importers.includes('.') || parsed.importers.some(name => name !== '.' && !safeImporter(name)))
    throw failure('dependencies_unsupported', 'an importer path is unsupported');
  return [...new Set(['pnpm-lock.yaml', 'package.json', ...parsed.importers.filter(name => name !== '.').map(name => name + '/package.json'), ...parsed.archives.keys()])].sort();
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
      if (dir !== root && fs.realpathSync(dir) !== dir) throw failure('dependencies_invalid', 'workspace or tarball path must not contain links');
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
  const policy = parsed.archives.size ? sensitivePolicyPaths() : null;
  if (policy?.error) throw failure('dependencies_invalid', 'local .tgz cannot be prepared while the owner path policy is unavailable');
  const maximumLocalArchiveBytes=32*1024*1024;
  let remainingLocalArchiveBytes=128*1024*1024;
  const archives = verifyArchives(parsed, name => {
    if (withheldRepoPath(name, policy.paths)) throw failure('dependencies_invalid', 'local .tgz is excluded by the owner path policy');
    const file = path.join(root, name);
    try {
      if (fs.realpathSync(file) !== file) throw failure('dependencies_invalid', 'local .tgz path must not contain links: ' + name);
      const archive=read(name,Math.min(maximumLocalArchiveBytes,remainingLocalArchiveBytes));
      remainingLocalArchiveBytes-=archive?.length??0;
      return archive;
    } catch (error) {
      if (error.code === 'dependencies_invalid') throw error;
      throw failure('dependencies_invalid', 'cannot read regular local .tgz: ' + name);
    }
  });
  const importers = [...new Set(parsed.importers.filter(name => name !== '.'))].sort();
  const files = new Map();
  for (const name of importers) {
    const dir = path.join(root, name);
    if (fs.realpathSync(dir) !== dir) throw failure('dependencies_invalid', 'importer path must not contain links');
    for (const settings of SETTINGS_FILES) if (fs.existsSync(path.join(dir, settings))) throw failure('dependencies_unsupported', 'an importer ' + settings + ' is unsupported');
    const bytes = read(name + '/package.json');
    if (!bytes) throw failure('dependencies_invalid', 'cannot read importer package.json: ' + name);
    try { verifyManifestSpellings(parsed, JSON.parse(bytes), name); }
    catch (error) { throw failure('dependencies_invalid', error.message); }
    files.set(name, bytes);
  }
  const reported = hostPnpmVersion(pinned, env, versionTimeoutMs);
  if (reported !== pinned) throw failure('dependencies_unsupported', "the host's pnpm (" + (reported ?? 'missing') + ') is not the pinned packageManager pnpm@' + pinned);
  const linkable = [...new Set([...importers, ...workspaceDirectories(root, workspaceGlobs(workspaceYaml.toString('utf8')))])].sort();
  const runtime = { node: process.version, pnpm: pinned, platform: process.platform, arch: process.arch };
  const identity = { kind: 'pnpm', lock_sha256: hash(lock), manifest_sha256: hash(manifest), workspace_yaml_sha256: hash(workspaceYaml), workspaces: Object.fromEntries(importers.map(name => [name, hash(files.get(name))])), runtime };
  if (archives.size) identity.local_files = Object.fromEntries([...archives].map(([name, bytes]) => [name, hash(bytes)]));
  const key = hash(JSON.stringify({ kind: 'pnpm', runtime, manifest_sha256: identity.manifest_sha256, workspace_yaml_sha256: identity.workspace_yaml_sha256, workspaces: identity.workspaces, local_files: identity.local_files }));
  return { root, lock, manifest, workspaceYaml, hasWorkspaceYaml: input.workspaceYaml !== null, files, archives, importers, linkable, identity, key, pinned };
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
    for (const [name, bytes] of input.archives) write(name, bytes, 0o400);
    // Settings come from the host environment only: an empty user and global rc, no repository rc (refused above).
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
