import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defaultPath } from './paths.mjs';

// A pass runs every five minutes. The period is fixed here and never read from the file the pass writes.
const PERIOD_SECONDS = 300;
const STALE_PERIODS = 3;
const FUTURE_SKEW_MS = 60_000;
const MAX_ERRORS = 5;
const MAX_REFUSED = 200;
const MAX_TEXT = 300;

function readJson(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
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

const DISABLED = { enabled: false, last_pass_at: null, age_seconds: null, ok: null, errors: [], refused: [], timer: null, stale: false, failing: false };
// Jobs the last pass ended because their owner checks are absent or failed, or because their patch changes files under .github. Only a short request id and a known reason are kept.
const cleanRefused = list => (Array.isArray(list) ? list : [])
  .filter(entry => /^[-\w]{8,128}$/.test(entry?.object ?? '') && ['check_receipt_absent', 'check_failed', 'candidate_root_ancestor_untrusted', 'github_files_changed'].includes(entry?.reason))
  .slice(0, MAX_REFUSED).map(({ object, reason }) => ({ object, reason }));

// What the bridge knows about the steward schedule: is it on, and did its last pass finish recently and cleanly.
// Two small file reads. The bridge is a separate process from the pass, so it can notice when the pass stops.
// This never throws: a broken read must not stop the other alerts or the status document.
export function stewardHealth({ home = os.homedir(), nowMs = Date.now() } = {}) {
  try {
    const receipt = readJson(defaultPath(home, '.config/dot-bridge', 'service-install.json'));
    if (receipt?.steward !== true) return { ...DISABLED, errors: [], refused: [] };
    const timer = typeof receipt.unit === 'string' ? `${receipt.unit}-steward.timer` : 'the steward timer';
    const pass = readJson(path.join(defaultPath(home, '.local/share/dot-bridge'), 'steward', 'last-pass.json'));
    const finished = Date.parse(pass?.finished_at);
    // A time far in the future cannot be a real pass.
    const valid = Number.isFinite(finished) && finished <= nowMs + FUTURE_SKEW_MS;
    const lastPassAt = valid ? new Date(finished).toISOString() : null;
    const ageSeconds = valid ? Math.max(0, Math.round((nowMs - finished) / 1000)) : null;
    return {
      enabled: true, last_pass_at: lastPassAt, age_seconds: ageSeconds, ok: valid ? pass.ok === true : null,
      errors: valid ? cleanErrors(pass.errors) : [], refused: valid ? cleanRefused(pass.refused) : [], timer,
      stale: !valid || ageSeconds > STALE_PERIODS * PERIOD_SECONDS,
      failing: valid && pass.ok !== true,
    };
  } catch (error) {
    return { ...DISABLED, errors: [], refused: [], error: String(error?.message ?? error).slice(0, MAX_TEXT) };
  }
}

// The public shape for `dalan status --json`.
export function stewardStatus(options) {
  const { enabled, last_pass_at, age_seconds, ok, errors, error } = stewardHealth(options);
  return { enabled, last_pass_at, age_seconds, ok, errors, ...(error ? { error } : {}) };
}
