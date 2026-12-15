#!/usr/bin/env node
// Line citations in route records carry the text hash of the line they point at.
//   node qualification/citations.mjs             check every qualification/**/*.json citation
//   node qualification/citations.mjs --rewrite   fill in or refresh the hashes
// A citation is `path:line` or `path:a-b` for a file of this repository, followed by `#` and the first 12 hex digits
// of the sha256 of the cited text: the line trimmed, or for a range each line trimmed and joined with "\n".
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.dirname(HERE);
const FILE = String.raw`[\w@.-]+(?:\/[\w@.-]+)*\.[A-Za-z0-9]+`;
const CITATION = new RegExp(String.raw`(?<![\w./@-])(${FILE}):(\d+)(?:-(\d+))?(?:#([0-9a-f]*))?`, 'g');
const WHOLE_REF = new RegExp(String.raw`^(${FILE}):(\d+)(?:-(\d+))?(?:#([0-9a-f]*))?$`);
const HASH_LENGTH = 12;

export function citationHash(lines) {
  return crypto.createHash('sha256').update(lines.map(line => line.trim()).join('\n')).digest('hex').slice(0, HASH_LENGTH);
}

// An evidence_refs entry that is one whole line citation: {file, from, to, hash}; null for anything else.
export function parseLineRef(ref) {
  const m = WHOLE_REF.exec(ref);
  return m ? {file: m[1], from: Number(m[2]), to: m[3] === undefined ? Number(m[2]) : Number(m[3]), hash: m[4] ?? null} : null;
}

const sourceLines = text => { const lines = text.split('\n'); if (lines.at(-1) === '') lines.pop(); return lines; };
const shorten = text => text.length > 160 ? `${text.slice(0, 157)}...` : text;

// Text such as localhost:8080 or example.com:443 is not a citation: the path must be a file of the repository, or sit in
// one of its top-level directories (so a mistyped or deleted file still fails).
function citesRepository(root, file) {
  if (file.split('/').includes('..')) return false;
  if (fs.existsSync(path.join(root, file))) return true;
  const [top, ...rest] = file.split('/');
  return rest.length > 0 && fs.existsSync(path.join(root, top)) && fs.statSync(path.join(root, top)).isDirectory();
}

// What one citation resolves to: {hash, text} for a readable line, or {problem} saying why it cannot be hashed.
function resolve(root, cache, file, from, to) {
  if (!cache.has(file)) {
    let lines = null;
    try { lines = sourceLines(fs.readFileSync(path.join(root, file), 'utf8')); } catch { /* reported below */ }
    cache.set(file, lines);
  }
  const lines = cache.get(file);
  if (!lines) return {problem: `${file} does not exist`};
  if (from < 1) return {problem: 'line numbers start at 1'};
  if (to < from) return {problem: 'the range ends before it starts'};
  if (to > lines.length) return {problem: `${file} has ${lines.length} lines, so this is past the end of the file`};
  const cited = lines.slice(from - 1, to);
  if (!cited.some(line => line.trim())) return {problem: 'it points at a blank line'};
  return {hash: citationHash(cited), text: shorten(cited.map(line => line.trim()).join(' | ')), lines, from, to};
}

function recordFiles(dir) {
  return fs.readdirSync(dir, {withFileTypes: true}).sort((a, b) => a.name.localeCompare(b.name)).flatMap(entry =>
    entry.isDirectory() ? recordFiles(path.join(dir, entry.name)) : entry.name.endsWith('.json') ? [path.join(dir, entry.name)] : []);
}

// Visits every citation in every record file; `visit(record, citation)` returns the text to put in place of it.
function scan(root, visit) {
  const cache = new Map(), changed = [];
  for (const abs of recordFiles(path.join(root, 'qualification'))) {
    const record = path.relative(root, abs).split(path.sep).join('/');
    const before = fs.readFileSync(abs, 'utf8');
    const after = before.replace(CITATION, (whole, file, from, to, hash) => {
      if (!citesRepository(root, file)) return whole;
      const cite = `${file}:${from}${to === undefined ? '' : `-${to}`}`;
      return visit(record, {whole, cite, stored: hash, ...resolve(root, cache, file, Number(from), Number(to ?? from))});
    });
    if (after !== before) changed.push({record, abs, after});
  }
  return changed;
}

const FIX = 'node qualification/citations.mjs --rewrite';

export function checkCitations({root = REPO_ROOT} = {}) {
  const problems = [];
  scan(root, (record, c) => {
    if (c.problem) problems.push(`${record}: ${c.cite} cannot be checked: ${c.problem}`);
    else if (c.stored === undefined) problems.push(`${record}: ${c.cite} has no hash; the cited text reads "${c.text}". Check it is the line the record means, then run ${FIX}`);
    else if (c.stored !== c.hash) problems.push(`${record}: ${c.cite} no longer matches its hash: stored ${c.stored || '(empty)'}, but the cited text now reads "${c.text}" (hash ${c.hash}). Point the citation at the line the record means, or run ${FIX} if it still is that line`);
    return c.whole;
  });
  return problems;
}

// How far from its old place a moved citation is looked for.
export const RELOCATE_WINDOW = 60;

// Where the text the stored hash was taken from now sits: the nearest same-sized span, within RELOCATE_WINDOW lines of the
// old place, whose hash is the stored one. null when the cited text is gone or the stored hash cannot be matched.
export function relocate({lines, from, to, stored}) {
  if (!stored) return null;
  const size = to - from + 1;
  for (let distance = 1; distance <= RELOCATE_WINDOW; distance++) for (const start of [from + distance, from - distance]) {
    if (start < 1 || start + size - 1 > lines.length) continue;
    if (citationHash(lines.slice(start - 1, start - 1 + size)) === stored) return {from: start, to: start + size - 1};
  }
  return null;
}

// Refreshes hashes. A citation whose stored hash no longer matches first looks for its text nearby: when the same text is
// found, the citation moves to that line and keeps its hash (the code moved, the claim did not). Otherwise it is hashed where it
// stands, which is only right when the line still is the one the record means.
export function rewriteCitations({root = REPO_ROOT} = {}) {
  const problems = [], moved = [];
  const changed = scan(root, (record, c) => {
    if (c.problem) { problems.push(`${record}: ${c.cite} cannot be hashed: ${c.problem}`); return c.whole; }
    if (c.stored && c.stored !== c.hash) {
      const found = relocate({lines: c.lines, from: c.from, to: c.to, stored: c.stored});
      if (found) {
        const file = c.cite.slice(0, c.cite.lastIndexOf(':'));
        const cite = `${file}:${found.from}${found.to === found.from ? '' : `-${found.to}`}`;
        moved.push(`${record}: ${c.cite} moved to ${cite}`);
        return `${cite}#${c.stored}`;
      }
    }
    return `${c.cite}#${c.hash}`;
  });
  for (const {abs, after} of changed) fs.writeFileSync(abs, after);
  return {files: changed.map(f => f.record), problems, moved};
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const flags = process.argv.slice(2);
  if (flags.some(f => f !== '--rewrite')) { console.error('usage: node qualification/citations.mjs [--rewrite]'); process.exit(2); }
  if (flags.length) {
    const {files, problems, moved} = rewriteCitations();
    for (const m of moved) console.log(m);
    console.log(files.length ? `rewrote hashes in ${files.join(', ')}` : 'every citation hash is already current');
    for (const p of problems) console.error(p);
    process.exit(problems.length ? 1 : 0);
  }
  const problems = checkCitations();
  for (const p of problems) console.error(p);
  console.log(problems.length ? `${problems.length} line citation(s) need attention` : 'citations: every line citation still says what it said');
  process.exit(problems.length ? 1 : 0);
}
