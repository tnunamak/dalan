import { globSync, readFileSync, lstatSync } from 'node:fs';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import { parse } from 'acorn';

const roots = ['bin', 'src', 'scripts', 'packages', 'integrations'];
const executable = /\.(?:[cm]?js|py|sh)$/;

export function isTestSource(file) {
  const parts = file.split('/');
  return parts.length > 1 && roots.includes(parts[0]) && executable.test(file) &&
    parts.every(part => /^[\w.-]+$/.test(part) && !['.', '..', 'node_modules'].includes(part));
}

// A test names this string to declare that it reads sources it finds at run time.
export const readsSourcesFoundAtRunTime = 'dalan-test: reads sources found at run time';

const directoryLiteral = /^(?:\.\.?\/)+(?:[\w.-]+\/)+$/;
const reference = /(?<![\w.-])(?:[\w.-]+\/)*[\w.-]+\.(?:[cm]?js|py|sh)(?![\w.-])/g;

// Accept the manifest's literal Node commands, including the timeout/nice
// prefix, env assignments, --test file globs and && groups. Anything else
// could invoke any test and must widen selection.
const nodeCommand = /^(?:timeout --kill-after=5s \d+s nice -n 10 )?(?:\w+=[\w./:-]+ )*node\s+(.+)$/;
const nodeFlag = /^--(?:test|test-timeout=\d+|test-force-exit)$/;
const scriptPath = /^(?:\.\/)?[\w./*-]+\.[cm]?js$/;

function entryPoints(command, root) {
  if (/[\r\n]/.test(command)) return null;
  const entries = new Set();
  for (const part of command.trim().split(/\s+&&\s+/)) {
    const match = nodeCommand.exec(part);
    if (!match) return null;
    const words = match[1].trim().split(/\s+/);
    const testMode = words.includes('--test');
    while (nodeFlag.test(words[0])) words.shift();
    const patterns = testMode ? words : words.slice(0, 1);
    if (!patterns.length || patterns.some(file => !scriptPath.test(file) || file.split('/').includes('..'))) return null;
    // Only known literal arguments are supported for scripts in the manifest.
    if (!testMode && words.slice(1).some(word => !/^--[\w-]+$/.test(word))) return null;
    for (const pattern of patterns) {
      const matches = globSync(pattern, {cwd: root});
      if (!matches.length) return null;
      for (const file of matches) entries.add(file);
    }
  }
  return entries;
}

function visit(node, fn) {
  fn(node);
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) {
      for (const child of value) if (child?.type) visit(child, fn);
    } else if (value?.type) visit(value, fn);
  }
}

function dependencies(file, root, files, names) {
  const source = readFileSync(path.join(root, file), 'utf8');
  const edges = new Set();
  const directoryReads = new Set();
  let unknown = false;
  const addReference = ref => {
    const relative = path.posix.normalize(path.posix.join(path.posix.dirname(file), ref));
    if (ref.startsWith('.') && files.has(relative)) edges.add(relative);
    else if (files.has(ref)) edges.add(ref);
    // Paths assembled as join(root, 'bin', 'tool.mjs') carry the
    // basename in a separate literal. Include all same-name candidates.
    else {
      for (const candidate of names.get(path.posix.basename(ref)) ?? []) edges.add(candidate);
    }
  };
  const addModule = specifier => {
    if (!/^(?:\.\.?\/|file:|\/)/.test(specifier)) return;
    const url = new URL(specifier, pathToFileURL(path.join(root, file)));
    const target = path.relative(root, fileURLToPath(url));
    if (files.has(target)) edges.add(target);
  };
  const addLiterals = value => {
    for (const [ref] of value.matchAll(reference)) addReference(ref);
  };
  const addDirectory = directory => {
    const prefix = path.posix.normalize(path.posix.join(path.posix.dirname(file), directory));
    if (!roots.includes(prefix.split('/')[0])) return;
    for (const candidate of files) if (candidate.startsWith(prefix)) directoryReads.add(candidate);
  };
  if (!/\.[cm]?js$/.test(file)) {
    addLiterals(source);
    return {edges, directoryReads, unknown};
  }
  try {
    visit(parse(source, {ecmaVersion:'latest', sourceType:'module', allowHashBang:true}), node => {
      if (node.type === 'ImportDeclaration' || node.type === 'ExportNamedDeclaration' ||
          node.type === 'ExportAllDeclaration') {
        if (node.source) addModule(node.source.value);
      }
      if (node.type === 'ImportExpression') {
        const {source} = node;
        if (typeof source.value === 'string') addModule(source.value);
        else if (source.type === 'TemplateLiteral' && !source.expressions.length) {
          addModule(source.quasis[0].value.cooked);
        } else {
          // A dynamic directory with a fixed filename is bounded by the
          // basename, even when the directory is an installed or old copy.
          const call = source.type === 'MemberExpression' && source.property.name === 'href'
            ? source.object : source;
          const join = call.callee?.name === 'pathToFileURL' ? call.arguments[0] : call;
          const tail = join?.arguments?.at(-1)?.value;
          if (join?.callee?.object?.name === 'path' && join.callee.property.name === 'join' &&
              typeof tail === 'string' && executable.test(tail)) addReference(tail);
          else unknown = true;
        }
      }
      if (node.type === 'Literal' && typeof node.value === 'string') {
        // A scan of every tracked file reads sources the graph cannot name, and
        // so does a test that declares it reads sources it finds at run time
        // (a directory listing, the package's command map, paths cited in
        // docs). Treat both like a dynamic import: always selected, never read-traced.
        if (node.value === 'ls-files' || node.value === readsSourcesFoundAtRunTime) unknown = true;
        addLiterals(node.value);
        if (directoryLiteral.test(node.value)) addDirectory(node.value);
      }
      if (node.type === 'TemplateElement') addLiterals(node.value.cooked ?? node.value.raw);
    });
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    unknown = true;
  }
  return {edges, directoryReads, unknown};
}

export function buildTestDependencies(root, segments) {
  const files = new Set(globSync(roots.map(dir => dir + '/**/*'), {
    cwd:root, exclude: ['**/node_modules', '**/node_modules/**', '**/.git', '**/.git/**'],
  }).filter(file => isTestSource(file) && lstatSync(path.join(root, file)).isFile()));
  const names = new Map();
  for (const file of files) {
    const name = path.posix.basename(file);
    if (!names.has(name)) names.set(name, []);
    names.get(name).push(file);
  }

  const byFile = new Map();
  const bySegment = new Map();
  const unresolved = [];
  const cache = new Map();
  for (const [index, command] of segments.entries()) {
    const ordinal = index + 1;
    const entries = entryPoints(command, root);
    if (!entries) return null;
    const reachable = new Set();
    let unknown = false;
    for (const file of entries) {
      if (!files.has(file)) return null;
      reachable.add(file);
      if (!cache.has(file)) cache.set(file, dependencies(file, root, files, names));
      const {edges, directoryReads, unknown: dynamic} = cache.get(file);
      for (const edge of edges) entries.add(edge);
      for (const read of directoryReads) reachable.add(read);
      unknown ||= dynamic;
    }
    bySegment.set(ordinal, reachable);
    if (unknown) unresolved.push(ordinal);
    for (const file of reachable) {
      if (!byFile.has(file)) byFile.set(file, []);
      byFile.get(file).push(ordinal);
    }
  }
  return {byFile, bySegment, unresolved};
}

// -y prints the resolved path beside each opened fd. The original open may
// have used a relative path, an openat directory fd, or a symlink.
export function untrackedTestReads(trace, root, reachable) {
  const missing = new Set();
  for (const [, target] of trace.matchAll(/ = \d+<(\/[^>\n]+)>$/gm)) {
    const file = path.relative(root, target);
    if (isTestSource(file) && !reachable.has(file)) missing.add(file);
  }
  return [...missing].sort();
}
