#!/usr/bin/env node
// v3 W6.2 / row W6a-26: the owner sees the requester allowance in `dalan status`, including a bad setting.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describeRequesterAllowance } from '../src/requester-allowance.mjs';
import { formatStatusSummary } from '../src/status-summary.mjs';

const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? path.join(os.homedir(), '.tmp'), 'allowance-visibility-'));
const limits = path.join(dir, 'limits.json');
const write = value => fs.writeFileSync(limits, JSON.stringify(value), { mode: 0o600 });
try {
  assert.match(describeRequesterAllowance(path.join(dir, 'missing.json')), /^1 live text job, 3 new per 10 minutes, shared by all requesters without the owner key \(the owner key is exempt\)$/);
  write({ requester_allowance: 'off' });
  assert.match(describeRequesterAllowance(limits), /^off \(the owner lifted the cap\)$/);
  write({ requester_allowance: { max_live: 5, max_per_window: 20, window_minutes: 30 } });
  assert.equal(describeRequesterAllowance(limits), '5 live text jobs, 20 new per 30 minutes, shared by all requesters without the owner key (the owner key is exempt)');
  write({ requester_allowance: { max_live: 0 } });
  assert.match(describeRequesterAllowance(limits), /^unreadable \(invalid requester_allowance\)$/, 'a bad setting is shown, not thrown');

  const text = formatStatusSummary({ requester_allowance: '1 live text job, 3 new per 10 minutes (the owner key is exempt)' }, { home: '/h' });
  assert.match(text, /Requester allowance: 1 live text job, 3 new per 10 minutes \(the owner key is exempt\)/);
  assert.doesNotMatch(formatStatusSummary({}, { home: '/h' }), /Requester allowance/, 'an older bridge says nothing');
  console.log('requester allowance visibility: ok');
} finally { fs.rmSync(dir, { recursive: true, force: true }); }
