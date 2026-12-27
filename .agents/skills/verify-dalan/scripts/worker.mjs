#!/usr/bin/env node
// Fixture worker: no tools, credentials or network. The runner appends the job text.
import { readFileSync, writeFileSync } from 'node:fs';
const brief = process.argv.at(-1) ?? '';
if (brief.includes('VERIFY_FAIL')) { console.error('fixture failure'); process.exit(7); }
// Dalan adds the result of the round before below this line. The report names the word found there, so that a lost result shows.
const [own, earlier = ''] = brief.split('--- prior-result.md');
const matches = [...new Set(own.match(/VERIFY_WORD_[A-F0-9]{16}/g) ?? [])], before = earlier.match(/Fixture report (VERIFY_WORD_[A-F0-9]{16})/)?.[1];
if (matches.length > 1) throw new Error('ambiguous fixture word');
if (!matches.length) {
  console.log('bridge first report');
} else {
  const old=readFileSync('README.md','utf8');
  if (!/^(# Hello from the Dalan demo repository|VERIFY_WORD_)/.test(old)) throw new Error('not the synthetic trial repo');
  writeFileSync('README.md',matches[0]+'\n');
  console.log('Fixture report '+matches[0]+(before ? ' after '+before : ''));
}
