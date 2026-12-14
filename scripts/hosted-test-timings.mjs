#!/usr/bin/env node
// Refresh scripts/test-hosted-timings.json from the log of a passing hosted Tests run:
//   gh run view RUN_ID --log | node scripts/hosted-test-timings.mjs > scripts/test-hosted-timings.json
// Timings only balance the hosted lanes; a missing or stale timing never skips a segment.
import { readFileSync } from 'node:fs';

export function parseHostedTimings(log, commands) {
  const seconds = {};
  for (const [, ordinal, total, value] of
    log.matchAll(/=== SEGMENT (\d+)\/(\d+): (?:PASS|SKIP)[^=\n]* === ([\d.]+)s/g)) {
    if (Number(total) !== commands.length) throw new Error('log is from a different test manifest');
    const command = commands[Number(ordinal) - 1];
    // The same command can appear at several ordinals. Keep the slowest.
    seconds[command] = Math.max(seconds[command] ?? 0, Math.max(0.1, Math.round(Number(value) * 10) / 10));
  }
  return Object.fromEntries(Object.entries(seconds).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
}

if (import.meta.main) {
  const commands = JSON.parse(readFileSync(new URL('./test-segments.json', import.meta.url), 'utf8'));
  const timings = parseHostedTimings(readFileSync(0, 'utf8'), commands);
  const missing = commands.filter(command => !Object.hasOwn(timings, command));
  if (missing.length) console.error(`${missing.length} command(s) have no timing in this log and keep the 3 s default`);
  process.stdout.write(JSON.stringify(timings, null, 2) + '\n');
}
