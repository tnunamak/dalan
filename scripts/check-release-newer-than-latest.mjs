#!/usr/bin/env node
// Copyright The Dalan Contributors
// SPDX-License-Identifier: Apache-2.0
// Every release publishes to npm `latest`, which installed managed updaters read.
// Refuse a candidate that is not strictly newer than the current `latest`, so an
// older maintenance or main tag can never move every updater backwards.
import { fileURLToPath } from 'node:url';

const parse = version => {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(version ?? '').trim());
  if (!match) throw new Error(`not a stable release version: ${JSON.stringify(version)}`);
  return match.slice(1).map(Number);
};
export function newerThanLatest(candidate, latest) {
  const a = parse(candidate), b = parse(latest);
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
  return false;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [candidate, latest] = process.argv.slice(2);
  try {
    if (!newerThanLatest(candidate, latest)) {
      console.error(`Release ${candidate} is not newer than npm latest ${latest}; publishing it would move every managed updater backwards. No release.`);
      process.exit(1);
    }
    console.log(`Release ${candidate} is newer than npm latest ${latest}.`);
  } catch (error) { console.error(`${error.message}; no release.`); process.exit(1); }
}
