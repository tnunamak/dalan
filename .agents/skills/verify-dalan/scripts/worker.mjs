#!/usr/bin/env node
// Fixture worker: no tools, credentials or network. The runner appends the job text.
import { readFileSync, writeFileSync } from 'node:fs';
const brief = process.argv.at(-1) ?? '';
if (brief.includes('VERIFY_FAIL')) { console.error('fixture failure'); process.exit(7); }
const matches = [...new Set(brief.match(/VERIFY_WORD_[A-F0-9]{16}/g) ?? [])];
if (matches.length > 1) throw new Error('ambiguous fixture word');
if (!matches.length) {
  console.log('bridge first report');
} else {
  const before=readFileSync('README.md','utf8');
  if (!before.startsWith('# Hello from the Dalan demo repository')) throw new Error('not the synthetic trial repo');
  writeFileSync('README.md',matches[0]+'\n');
  console.log('Fixture report '+matches[0]);
}
