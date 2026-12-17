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
  const capped = declared.slice(0, MAX_INPUTS);
  return { ecosystem, argv, setup: setupArgv ? { argv: setupArgv, inputs: capped } : null, inputs: capped, note };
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
    if (poms.includes(rel) || poms.length >= MAX_INPUTS || !isFile(dir, rel)) return;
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

function node(dir) {
  const spec = isFile(dir, 'package.json') ? detectFromFiles(dir, 'default') : null;
  if (!spec || !/^(?:\/runtime\/node|npm|pnpm|yarn)$/.test(spec.argv[0])) return null;
  return { ...result('node', spec.argv, null, present(dir, ['package.json', 'package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock']),
    'dependencies come from the existing npm or pnpm preparer'), install_argv: spec.install_argv };
}

function python(dir) {
  const reqs = rootFiles(dir).filter(n => /^requirements[A-Za-z0-9._-]*\.txt$/.test(n) && isFile(dir, n)).sort();
  const hasProject = isFile(dir, 'pyproject.toml');
  if (isFile(dir, 'uv.lock') && hasProject)
    return result('python-uv', ['uv', 'run', '--offline', '--frozen', 'pytest', '-q'], ['uv', 'sync', '--frozen'], present(dir, ['pyproject.toml', 'uv.lock']), 'pytest must be a locked dependency');
  if (!hasProject && !reqs.length) return null;
  const pyproject = text(dir, 'pyproject.toml');
  const installable = isFile(dir, 'setup.py') || /^\s*\[(?:project|build-system)\]/m.test(pyproject);
  const wanted = ['requirements.txt', 'requirements-dev.txt', 'requirements-test.txt'].filter(n => reqs.includes(n));
  const pip = ['/cache/venv/bin/pip install', ...wanted.map(n => `-r ${n}`)].join(' ');
  const steps = ['python3 -m venv /cache/venv', ...(wanted.length ? [pip] : []), ...(installable ? ['/cache/venv/bin/pip install -e .'] : []),
    ...(!wanted.length && !installable ? ['/cache/venv/bin/pip install pytest'] : [])];
  return result('python', ['/cache/venv/bin/python', '-m', 'pytest', '-q'], [SH, '-c', steps.join(' && ')],
    present(dir, [...wanted, 'pyproject.toml', 'setup.py', 'setup.cfg', 'poetry.lock', 'Pipfile.lock']),
    'no uv.lock, so dependencies are not locked; the check needs pytest among the installed packages');
}

function cargo(dir) {
  if (!isFile(dir, 'Cargo.toml')) return null;
  return result('rust', ['cargo', 'test', '--offline'], ['cargo', 'fetch', ...(isFile(dir, 'Cargo.lock') ? ['--locked'] : [])],
    ['Cargo.toml', ...cargoMemberManifests(dir), ...present(dir, ['Cargo.lock'])], null);
}

const golang = dir => isFile(dir, 'go.mod') ? result('go', ['go', 'test', './...'], null, present(dir, ['go.mod', 'go.sum']), 'the existing Go preparer downloads modules') : null;
const maven = dir => isFile(dir, 'pom.xml') ? result('maven', ['mvn', '-B', '-o', 'test'], ['mvn', '-B', 'dependency:go-offline'], mavenModulePoms(dir), null) : null;

function gradle(dir) {
  if (!(isFile(dir, 'build.gradle') || isFile(dir, 'build.gradle.kts')) || !isFile(dir, 'gradlew')) return null;
  return result('gradle', ['./gradlew', '--no-daemon', '--offline', 'test'], ['./gradlew', '--no-daemon', 'dependencies'],
    present(dir, ['build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts', 'gradle.properties', 'gradle/wrapper/gradle-wrapper.properties', 'gradle.lockfile']), null);
}

function bundler(dir) {
  if (!isFile(dir, 'Gemfile.lock')) return null;
  const rake = /Rake::TestTask|^\s*task\s*[(]?\s*(?::test\b|['"]test['"])|^\s*task\s+default\b.*\btest\b/m.test(text(dir, 'Rakefile'));
  const argv = rake ? ['bundle', 'exec', 'rake', 'test'] : isDir(dir, 'spec') ? ['bundle', 'exec', 'rspec'] : null;
  return argv ? result('ruby', argv, ['bundle', 'install'], present(dir, ['Gemfile', 'Gemfile.lock']), null) : null;
}

function dotnet(dir) {
  const projects = rootFiles(dir).filter(n => /\.(?:sln|csproj)$/.test(n) && isFile(dir, n)).sort();
  if (!projects.length) return null;
  return result('dotnet', ['dotnet', 'test', '--no-restore'], ['dotnet', 'restore'],
    [...projects, ...present(dir, ['Directory.Packages.props', 'Directory.Build.props', 'packages.lock.json', 'global.json', 'NuGet.config'])].slice(0, 16), null);
}

const make = dir => /^test:/m.test(text(dir, 'Makefile')) ? result('make', ['make', 'test'], null, ['Makefile'], null) : null;

const DETECTORS = [node, python, cargo, golang, maven, gradle, bundler, dotnet, make];

// `{ecosystem, argv, setup|null, inputs, note}` for the first ecosystem the checkout's root files show, or null.
export function defaultOwnerCheck(dir) {
  for (const detect of DETECTORS) { const found = detect(dir); if (found) return found; }
  return null;
}
