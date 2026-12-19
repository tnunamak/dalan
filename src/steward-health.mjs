import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defaultPath } from './paths.mjs';

// A pass runs every five minutes. The period is fixed here and never read from the file the pass writes.
const PERIOD_SECONDS = 300;
const STALE_PERIODS = 3;
const MAX_ERRORS = 5;
const MAX_TEXT = 300;

function readJson(file, readFile) {
  try {
    const value = JSON.parse(readFile(file, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch { return null; }
}

const clip = value => (typeof value === 'string' ? value.slice(0, MAX_TEXT) : undefined);
function cleanErrors(list) {
  if (!Array.isArray(list)) return [];
  return list.filter(entry => entry && typeof entry === 'object' && !Array.isArray(entry)).slice(0, MAX_ERRORS).map(entry => {
    const clean = {};
    for (const key of ['object', 'message']) if (clip(entry[key]) !== undefined) clean[key] = clip(entry[key]);
    return clean;
  });
}

const unreadableReceipt = () => ({ ...DISABLED, enabled: null, state: 'unknown', code: 'steward_receipt_unreadable', errors: [], refused: [] });
const DISABLED = { enabled: false, last_pass_at: null, age_seconds: null, ok: null, errors: [], refused: [], timer: null, stale: false, failing: false };
// Jobs the last pass ended because their owner checks are absent or failed. Only a short request id and a known reason are kept.
const cleanRefused = list => (Array.isArray(list) ? list : [])
  .filter(entry => /^[-\w]{8,128}$/.test(entry?.object ?? '') && ['check_receipt_absent', 'check_failed'].includes(entry?.reason))
  .slice(0, MAX_ERRORS).map(({ object, reason }) => ({ object, reason }));

// What the bridge knows about the steward schedule: is it on, and did its last pass finish recently and cleanly.
// Two small file reads. The bridge is a separate process from the pass, so it can notice when the pass stops.
// This never throws: a broken read must not stop the other alerts or the status document.
export function stewardHealth({ home = os.homedir(), nowMs = Date.now(), readFile = fs.readFileSync } = {}) {
  try {
    let receipt;
    try { receipt = JSON.parse(readFile(defaultPath(home, '.config/dot-bridge', 'service-install.json'), 'utf8')); }
    catch (error) {
      if (error?.code === 'ENOENT') return { ...DISABLED, errors: [], refused: [] };
      return unreadableReceipt();
    }
    if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt) ||
        (Object.hasOwn(receipt, 'steward') && typeof receipt.steward !== 'boolean')) return unreadableReceipt();
    if (receipt.steward !== true) return { ...DISABLED, errors: [], refused: [] };
    const timer = typeof receipt.unit === 'string' ? `${receipt.unit}-steward.timer` : 'the steward timer';
    const pass = readJson(path.join(defaultPath(home, '.local/share/dot-bridge'), 'steward', 'last-pass.json'), readFile);
    const finished = Date.parse(pass?.finished_at);
    // A pass cannot have finished after the reference clock.
    const valid = Number.isFinite(finished) && finished <= nowMs;
    const lastPassAt = valid ? new Date(finished).toISOString() : null;
    const ageSeconds = valid ? Math.max(0, Math.round((nowMs - finished) / 1000)) : null;
    return {
      enabled: true, last_pass_at: lastPassAt, age_seconds: ageSeconds, ok: valid ? pass.ok === true : null,
      errors: valid ? cleanErrors(pass.errors) : [], refused: valid ? cleanRefused(pass.refused) : [], timer,
      stale: !valid || ageSeconds > STALE_PERIODS * PERIOD_SECONDS,
      failing: valid && pass.ok !== true,
    };
  } catch (error) {
    return unreadableReceipt();
  }
}

// The public shape for `dalan status --json`.
export function stewardStatus(options) {
  const { enabled, last_pass_at, age_seconds, ok, errors, state, code } = stewardHealth(options);
  return { enabled, last_pass_at, age_seconds, ok, errors, ...(code ? { state, code } : {}) };
}
