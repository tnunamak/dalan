// The default owner check for a repository checkout, by ecosystem. `dalan checks enable` shows this and writes it.
// Tool names stay bare: the runtime resolves them on the service PATH. Node repositories keep the existing detection.
import fs from 'node:fs';
import path from 'node:path';
import { detectFromFiles } from './projects.mjs';

const SH = '/usr/bin/sh';
const isFile = (dir, name) => { try { return fs.lstatSync(path.join(dir, name)).isFile(); } catch { return false; } };
const isDir = (dir, name) => { try { return fs.lstatSync(path.join(dir, name)).isDirectory(); } catch { return false; } };
const text = (dir, name) => { try { return isFile(dir, name) ? fs.readFileSync(path.join(dir, name), 'utf8').slice(0, 1048576) : ''; } catch { return ''; } };
const present = (dir, names) => names.filter(name => isFile(dir, name));
const rootFiles = dir => { try { return fs.readdirSync(dir); } catch { return []; } };
const MAX_INPUTS = 16; // the owner-check normalizer rejects more setup inputs than this
const safeRel = rel => {
  const clean = String(rel || '').trim().replace(/^\.\//, '').replace(/\/$/, '');
  return clean && !clean.startsWith('/') && !clean.split('/').includes('..') ? clean : null;
};
// A repository-relative setup argv[0] (e.g. ./gradlew, ./scripts/bootstrap.sh) is itself an
// input: editing it must not reuse a stale prepared environment.
const result = (ecosystem, argv, setupArgv, inputs, note) => {
  const declared = [...inputs];
  const argv0 = setupArgv?.[0];
  if (argv0 && argv0.includes('/') && !argv0.startsWith('/')) {
    const rel = safeRel(argv0);
    if (rel && !declared.includes(rel)) declared.push(rel);
  }
  // Never drop an input silently: a lock file or member manifest left out of the list is one whose edits would reuse a stale prepared environment.
  if (declared.length > MAX_INPUTS)
    return { ecosystem, argv, setup: null, inputs: [], note,
      refused: { reason: 'too_many_setup_inputs', message: `the ${ecosystem} setup reads ${declared.length} files, and an owner check names at most ${MAX_INPUTS}; pass --argv JSON, --setup JSON and --inputs for the files that matter` } };
  return { ecosystem, argv, setup: setupArgv ? { argv: setupArgv, inputs: declared } : null, inputs: declared, note };
};

// Expand one workspace-member pattern (literal path or single-segment * / ? globs) to
// existing member directories, sorted.
function expandMember(dir, pattern) {
  const rel = safeRel(pattern);
  if (!rel) return [];
  let dirs = [''];
  for (const segment of rel.split('/')) {
    const next = [];
    for (const base of dirs) {
      if (!/[*?]/.test(segment)) { next.push(base ? `${base}/${segment}` : segment); continue; }
      const re = new RegExp(`^${segment.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]')}$`);
      for (const name of rootFiles(path.join(dir, base)).sort())
        if (re.test(name) && isDir(dir, base ? `${base}/${name}` : name)) next.push(base ? `${base}/${name}` : name);
    }
    dirs = next;
  }
  return dirs;
}

function cargoMemberManifests(dir) {
  const toml = text(dir, 'Cargo.toml');
  const workspace = toml.match(/^\s*\[workspace\]\s*$([\s\S]*?)(?=^\s*\[|(?![\s\S]))/m)?.[1] || '';
  const list = key => {
    const body = workspace.match(new RegExp(`^\\s*${key}\\s*=\\s*\\[([\\s\\S]*?)\\]`, 'm'))?.[1] || '';
    return [...body.matchAll(/"([^"]+)"|'([^']+)'/g)].map(m => m[1] ?? m[2]);
  };
  const excluded = new Set(list('exclude').flatMap(pattern => expandMember(dir, pattern)));
  const manifests = [];
  for (const pattern of list('members'))
    for (const member of expandMember(dir, pattern)) {
      if (excluded.has(member)) continue;
      const manifest = `${member}/Cargo.toml`;
      if (isFile(dir, manifest) && !manifests.includes(manifest)) manifests.push(manifest);
    }
  return manifests;
}

function mavenModulePoms(dir) {
  const poms = [];
  const visit = rel => {
    if (poms.includes(rel) || poms.length > MAX_INPUTS || !isFile(dir, rel)) return;
    poms.push(rel);
    const base = path.posix.dirname(rel) === '.' ? '' : path.posix.dirname(rel);
    for (const match of text(dir, rel).matchAll(/<module>\s*([^<]+?)\s*<\/module>/g)) {
      const module = safeRel(match[1]);
      if (module) visit(base ? `${base}/${module}/pom.xml` : `${module}/pom.xml`);
    }
  };
  visit('pom.xml');
  return poms;
}

// Most small JavaScript libraries commit no lock file, or one of another tool. Setup installs what package.json names into /cache; the check
// links it, so `node_modules` itself stays writable for tools that keep a cache there. Null: a layout this cannot prepare.
const NPM = '/runtime/node /runtime/npm/bin/npm-cli.js';
function nodeWithoutLock(dir) {
  const { workspaces, scripts, packageManager = '' } = JSON.parse(text(dir, 'package.json'));
  const runs = ['pretest', 'test', 'posttest'].map(name => scripts?.[name] ?? '').join(' && ');
  if (workspaces || isFile(dir, 'pnpm-workspace.yaml') || /(?:^|[\s;&|(])(?:bunx?|deno|yarn|pnpm|pnpx)(?:\s|$)/.test(runs) || /^(?:bun|pnpm)@/.test(packageManager)) return null;
  const setup = `mkdir /cache/npm && cp package.json /cache/npm/ && cd /cache/npm && ${NPM} install --ignore-scripts --package-lock=false --no-audit --no-fund`;
  const check = `if [ -d /cache/npm/node_modules ]; then mkdir -p node_modules && find /cache/npm/node_modules -mindepth 1 -maxdepth 1 -exec ln -s -t node_modules {} + || exit; fi; exec ${NPM} test`;
  return result('node', [SH, '-c', check], [SH, '-c', setup], ['package.json'],
    'no package-lock.json or pnpm-lock.yaml, so versions are not pinned: setup installs the newest ones that package.json allows, and a job that edits package.json is not tested');
}

function node(dir) {
  const spec = isFile(dir, 'package.json') ? detectFromFiles(dir, 'default') : null;
  if (!spec || !/^(?:\/runtime\/node|npm|pnpm|yarn)$/.test(spec.argv[0])) return null;
  const unlocked = spec.install_argv && !spec.install_argv.includes('ci') && spec.install_argv[0] !== 'pnpm' ? nodeWithoutLock(dir) : null;
  if (unlocked) return unlocked;
  // install_argv is retained only so checks-enable can refuse layouts with no preparer (yarn, lockless npm);
  // the note must not claim those dependencies are prepared.
  const prepared = !spec.install_argv || spec.install_argv.includes('ci') || spec.install_argv[0] === 'pnpm';
  const note = !spec.install_argv ? 'no dependencies to prepare'
    : prepared ? 'dependencies come from the existing npm or pnpm preparer'
    : spec.argv[0] === 'yarn' ? 'yarn dependencies are not prepared by Dalan; commit package-lock.json or pnpm-lock.yaml, or pass --argv and --setup'
    : 'no package-lock.json, so npm dependencies are not pinned or prepared by Dalan; commit package-lock.json or pnpm-lock.yaml, or pass --argv and --setup';
  return { ...result('node', spec.argv, null, present(dir, ['package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock']), note), install_argv: spec.install_argv };
}

// The names under a table of pyproject.toml that hold what the tests need, by the usual names.
function testNames(pyproject, table) {
  const body = pyproject.match(new RegExp(`^\\s*\\[${table.replace('.', '\\.')}\\][ \\t]*(?:#.*)?$([\\s\\S]*?)(?=^\\s*\\[[A-Za-z]|(?![\\s\\S]))`, 'm'))?.[1] ?? '';
  return ['test', 'tests', 'testing', 'dev'].filter(name => new RegExp(`^\\s*["']?${name}["']?\\s*=`, 'm').test(body));
}

function python(dir) {
  const reqs = rootFiles(dir).filter(n => /^requirements[A-Za-z0-9._-]*\.txt$/.test(n) && isFile(dir, n)).sort();
  const hasProject = isFile(dir, 'pyproject.toml');
  if (isFile(dir, 'uv.lock') && hasProject)
    return result('python-uv', ['uv', 'run', '--offline', '--frozen', 'pytest', '-q'], ['uv', 'sync', '--frozen'], present(dir, ['pyproject.toml', 'uv.lock']), 'pytest must be a locked dependency');
  if (!hasProject && !reqs.length) return null;
  const pyproject = text(dir, 'pyproject.toml');
  const installable = isFile(dir, 'setup.py') || /^\s*\[(?:project|build-system)\]/m.test(pyproject);
  const preferred = ['requirements.txt', 'requirements-dev.txt', 'requirements-test.txt'].filter(n => reqs.includes(n));
  const wanted = preferred.length ? preferred : reqs.slice(0, MAX_INPUTS - 4);
  // Setup asks for pytest itself: many projects name it only for tox or their CI. A version that the project names wins, because it comes later.
  const pip = '/cache/venv/bin/pip install', extras = testNames(pyproject, 'project.optional-dependencies'), groups = testNames(pyproject, 'dependency-groups');
  const steps = ['python3 -m venv /cache/venv', groups.length ? `${pip} -U pip pytest` : `${pip} pytest`, ...(wanted.length ? [`${pip} ${wanted.map(n => `-r ${n}`).join(' ')}`] : []),
    ...(installable ? [`${pip} -e ${extras.length ? `'.[${extras}]'` : '.'}`] : []), ...(groups.length ? [`${pip} ${groups.map(n => `--group ${n}`).join(' ')}`] : [])];
  return result('python', ['/cache/venv/bin/python', '-m', 'pytest', '-q'], [SH, '-c', steps.join(' && ')],
    present(dir, [...wanted, 'pyproject.toml', 'setup.py', 'setup.cfg', 'poetry.lock', 'Pipfile.lock']),
    'no uv.lock, so dependencies are not locked; setup installs the newest versions that the project allows');
}

function cargo(dir) {
  if (!isFile(dir, 'Cargo.toml')) return null;
  const locked = isFile(dir, 'Cargo.lock');
  return result('rust', ['cargo', 'test', '--offline'], ['cargo', 'fetch', ...(locked ? ['--locked'] : [])],
    ['Cargo.toml', ...cargoMemberManifests(dir), ...present(dir, ['Cargo.lock'])],
    locked ? null : 'no Cargo.lock, so cargo fetch is not pinned to exact crate versions; commit Cargo.lock to pin them');
}

const golang = dir => isFile(dir, 'go.mod') ? result('go', ['go', 'test', './...'], null, present(dir, ['go.mod', 'go.sum']), 'the existing Go preparer downloads modules') : null;
const maven = dir => isFile(dir, 'pom.xml') ? result('maven', ['mvn', '-B', '-o', 'test'], ['mvn', '-B', 'dependency:go-offline'], mavenModulePoms(dir),
  'setup downloads dependencies and plugins over the network; versions not pinned in the pom files may change between setups, after which the check runs offline') : null;

function gradle(dir) {
  if (!(isFile(dir, 'build.gradle') || isFile(dir, 'build.gradle.kts')) || !isFile(dir, 'gradlew')) return null;
  return result('gradle', ['./gradlew', '--no-daemon', '--offline', 'test'], ['./gradlew', '--no-daemon', 'dependencies'],
    present(dir, ['build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts', 'gradle.properties', 'gradle/wrapper/gradle-wrapper.properties', 'gradle.lockfile']),
    isFile(dir, 'gradle.lockfile') ? null : 'no gradle.lockfile, so setup dependency resolution is not pinned to exact versions; enable dependency locking to pin them');
}

function bundler(dir) {
  if (!isFile(dir, 'Gemfile.lock')) return null;
  const rake = /Rake::TestTask|^\s*task\s*[(]?\s*(?::test\b|['"]test['"])|^\s*task\s+default\b.*\btest\b/m.test(text(dir, 'Rakefile'));
  const argv = rake ? ['bundle', 'exec', 'rake', 'test'] : isDir(dir, 'spec') ? ['bundle', 'exec', 'rspec'] : null;
  return argv ? result('ruby', argv, ['bundle', 'install'], present(dir, ['Gemfile', 'Gemfile.lock']),
    'setup runs bundle install over the network against Gemfile.lock; gems or platforms not pinned there may change between setups') : null;
}

function dotnet(dir) {
  const projects = rootFiles(dir).filter(n => /\.(?:slnx?|csproj|fsproj|vbproj)$/.test(n) && isFile(dir, n)).sort();
  if (!projects.length) return null;
  const [project] = projects;
  const presentInputs = present(dir, ['Directory.Packages.props', 'Directory.Build.props', 'Directory.Build.targets', 'packages.lock.json', 'global.json',
    'NuGet.config', 'NuGet.Config', 'nuget.config']);
  const imported = [project, ...presentInputs.filter(n => /\.(?:props|targets)$/.test(n))]
    .some(n => /<(?:ProjectReference|Import)\b/i.test(text(dir,n)));
  if (projects.length !== 1 || !/^[A-Za-z0-9_.-]+\.csproj$/.test(project) ||
      !presentInputs.includes('packages.lock.json') || imported)
    return { ecosystem: 'dotnet', argv: [], setup: null, inputs: [],
      refused: { reason: 'unsupported_check_layout', message: '.NET automatic checks need one root .csproj with packages.lock.json and no explicit imports or project references; pass --argv JSON, --setup JSON and --inputs for a different layout' } };
  // Setup keeps packages, not the staged base checkout's obj files. Recreate
  // assets in the candidate using only the prepared package source; the host
  // check is still offline and test itself cannot initiate another restore.
  const script = 'dotnet restore "$1" --locked-mode --source /cache/nuget -p:NuGetAudit=false && dotnet test "$1" --no-restore';
  return result('dotnet', [SH, '-c', script, 'dalan-dotnet-check', './' + project],
    ['dotnet', 'restore', './' + project, '--locked-mode'], [project, ...presentInputs],
    'setup restores packages from packages.lock.json; the offline check recreates local assets from the prepared packages before testing');
}

const make = dir => /^test:/m.test(text(dir, 'Makefile')) ? result('make', ['make', 'test'], null, ['Makefile'], null) : null;

const DETECTORS = [node, python, cargo, golang, maven, gradle, bundler, dotnet, make];

// `{ecosystem, argv, setup|null, inputs, note}` for the first ecosystem the checkout's root files show, or null. A detection whose setup
// would need more than MAX_INPUTS input files carries `refused: {reason, message}` instead of a cut list.
export function defaultOwnerCheck(dir) {
  for (const detect of DETECTORS) { const found = detect(dir); if (found) return found; }
  return null;
}
