import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { matchesGlob } from 'node:path';
import { buildTestDependencies, isTestSource, parseNodeInvocation } from './test-dependencies.mjs';

const selectionPolicy = /^scripts\/(?:test-(?:affected|dependencies|performance|segments|qualification|wait-budgets)|check-test-performance)/;

const directTest = /^node[ \t]+(?:--test[ \t]+)?(scripts\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_.-]+\.mjs)$/;

function commandMayRun(command, file) {
  if (command.includes(file)) return true;
  // A command that uses Node discovery can include files it never names.
  const nodeTest = /\bnode\b[^\n;&|]*\s--test(?=\s|$)/;
  for (const part of command.trim().split(/\s+&&\s+/)) {
    if (!nodeTest.test(part)) continue;
    const invocation = parseNodeInvocation(part);
    if (!invocation?.testMode ||
        invocation.patterns.some(pattern => matchesGlob(file, pattern.replace(/^\.\//, '')))) return true;
  }
  const dir = file.slice(0, file.lastIndexOf('/') + 1);
  return command.split(/\s+/).some(word => word.replace(/^['"]?(?:\.\/)?/, '').startsWith(dir) &&
    /[*?\[\]{}]/.test(word));
}

export function planAffectedOrdinals({manifest, manifestSha256, changes, root, reviewedFixtures = []}) {
  const segments = JSON.parse(manifest);
  const full = reason => ({selection:'full', reason, ordinals:segments.map((_, i) => i + 1)});
  if (createHash('sha256').update(manifest).digest('hex') !== manifestSha256) return full('manifest-mismatch');
  if (!changes?.length) return full('no-verified-changes');
  if (changes.every(({status, path}) => status === 'modified' && reviewedFixtures.includes(path))) {
    const ordinals = new Set();
    for (const {path} of changes) {
      const matches = [];
      for (const [i, command] of segments.entries()) {
        if (directTest.exec(command.trim())?.[1] === path) matches.push(i + 1);
        else if (commandMayRun(command, path)) return full('unregistered-or-ambiguous-command');
      }
      if (matches.length === 0) return full('unregistered-or-ambiguous-command');
      for (const ordinal of matches) ordinals.add(ordinal);
    }
    return {selection:'affected', reason:'reviewed-standalone-tests', ordinals:[...ordinals].sort((a,b) => a - b)};
  }
  if (changes.some(({status, path}) =>
    !['modified', 'A', '?'].includes(status) || !isTestSource(path) || selectionPolicy.test(path))) {
    return full('global-or-unknown-input');
  }
  if (!root) return full('dependency-audit-unavailable');
  let graph;
  try { graph = buildTestDependencies(root, segments); }
  catch { return full('unverifiable-dependency-graph'); }
  if (!graph) return full('unverifiable-segment-command');
  const selected = new Set(graph.unresolved);
  for (const {path} of changes) {
    const dependents = graph.byFile.get(path);
    if (!dependents) return full('unknown-source-dependency');
    for (const ordinal of dependents) selected.add(ordinal);
  }
  return {
    selection: selected.size === segments.length ? 'full' : 'affected',
    reason:'source-dependencies', ordinals:[...selected].sort((a,b) => a - b), graph,
  };
}

export function readTestChanges(root, prBase) {
  const git = (...args) => execFileSync('git', args, {
    cwd:root, encoding:'utf8', env:{...process.env, GIT_OPTIONAL_LOCKS:'0'},
    stdio:['ignore','pipe','ignore'],
  });
  try {
    let base;
    if (prBase !== undefined) {
      if (!/^[a-f0-9]{40}$/.test(prBase) || git('rev-parse', 'HEAD^1').trim() !== prBase) return null;
      git('rev-parse', '--verify', 'HEAD^2');
      base = prBase;
    } else {
      // The existing merge gate builds a detached batch checkout. Keep its
      // default full, even if a topic commit elsewhere would be selectable.
      git('symbolic-ref', '--quiet', 'HEAD');
      base = git('merge-base', 'refs/remotes/origin/main', 'HEAD').trim();
    }
    const diff = ['diff', '--no-ext-diff', '--no-renames', '--ignore-submodules=none', '--name-status', '-z'];
    const changes = new Map();
    for (const args of [[base, 'HEAD'], ['--cached', 'HEAD'], []]) {
      const fields = git(...diff, ...args, '--').split('\0');
      for (let i = 0; i < fields.length - 1; i += 2) {
        const status = fields[i] === 'M' ? 'modified' : fields[i];
        if (!changes.has(fields[i + 1]) || status !== 'modified') changes.set(fields[i + 1], status);
      }
    }
    for (const file of git('ls-files', '--others', '--exclude-standard', '-z').split('\0').filter(Boolean)) {
      changes.set(file, '?');
    }
    return [...changes].map(([path, status]) => ({status, path}));
  } catch {
    return null;
  }
}
