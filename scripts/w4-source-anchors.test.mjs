// W4 design text cites runtime source. A cited line number drifts on the next commit and then
// silently points at unrelated code (v3 W4.3 "Gate 4 must re-baseline them on its exact source pin").
// The W4 documents therefore cite source by text anchor, `src/<file>.mjs#<literal text>`, and this test
// fails as soon as a cited text no longer appears in that file, or a line-number anchor comes back.
import assert from 'node:assert/strict';
import {existsSync, readFileSync} from 'node:fs';
import {test} from 'node:test';

const root = new URL('../', import.meta.url);
const read = file => readFileSync(new URL(file, root), 'utf8');

// The W4 part of the v3 design runs from its heading to the next top-level section.
export function w4Section(v3) {
  const start = v3.indexOf('\n## W4:');
  assert.ok(start >= 0, 'v3 has a W4 section');
  const end = v3.indexOf('\n## ', start + 1);
  return v3.slice(start, end < 0 ? undefined : end);
}

const W4_DOCS = () => [
  ['docs/design/target-architecture-v3.md#W4', w4Section(read('docs/design/target-architecture-v3.md'))],
  ['docs/design/build-plan-w4.md', read('docs/design/build-plan-w4.md')],
];

// Every code span that cites a repository source file with an anchor.
export function sourceAnchors(text) {
  const anchors = [];
  for (const [, span] of text.matchAll(/`([^`\n]+)`/g)) {
    const match = /^((?:src|bin|scripts)\/[\w./-]+\.mjs)([#:])(.+)$/.exec(span);
    if (match) anchors.push({span, file: match[1], kind: match[2] === '#' ? 'text' : 'line', anchor: match[3]});
  }
  return anchors;
}

export function anchorProblems(text, {exists = file => existsSync(new URL(file, root)), source = read} = {}) {
  const problems = [];
  for (const {span, file, kind, anchor} of sourceAnchors(text)) {
    if (kind === 'line') problems.push(`line-number anchor drifts; cite text instead: ${span}`);
    else if (!exists(file)) problems.push(`cited file is missing: ${span}`);
    else if (!source(file).includes(anchor)) problems.push(`cited text no longer in ${file}: ${anchor}`);
  }
  return problems;
}

test('every source anchor in the W4 documents resolves in current source', () => {
  let total = 0;
  for (const [name, text] of W4_DOCS()) {
    total += sourceAnchors(text).length;
    assert.deepEqual(anchorProblems(text), [], name);
  }
  // The Gate 4 re-baseline names five runtime claims; losing the anchors would make this test vacuous.
  assert.ok(total >= 6, `W4 documents cite ${total} source anchors`);
});

test('a drifted text anchor or a line-number anchor fails', () => {
  const fake = {exists: file => file !== 'src/gone.mjs', source: () => 'export const CAPABILITY_NAMES = []'};
  assert.deepEqual(anchorProblems('`src/execution.mjs#export const CAPABILITY_NAMES`', fake), []);
  assert.match(anchorProblems('`src/execution.mjs#export const OLD_NAMES`', fake)[0], /no longer in src\/execution\.mjs/);
  assert.match(anchorProblems('`src/server.mjs:1853–1855`', fake)[0], /line-number anchor drifts/);
  assert.match(anchorProblems('`src/gone.mjs#anything`', fake)[0], /cited file is missing/);
  // A plain file citation (a file a later gate creates) is not an anchor.
  assert.deepEqual(sourceAnchors('`src/w4-artifact-horizon.mjs`'), []);
});
