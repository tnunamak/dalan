import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defaultPath } from './paths.mjs';

const DEFAULT_PERIOD_SECONDS = 300;
const STALE_PERIODS = 3;

function readJson(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch { return null; }
}

// What the bridge knows about the steward schedule: is it on, and did its last pass finish recently and cleanly.
// Two small file reads. The bridge is a separate process from the pass, so it can notice when the pass stops.
export function stewardHealth({ home = os.homedir(), nowMs = Date.now() } = {}) {
  const receipt = readJson(defaultPath(home, '.config/dot-bridge', 'service-install.json'));
  if (receipt?.steward !== true) return { enabled: false, last_pass_at: null, age_seconds: null, ok: null, errors: [], timer: null, stale: false, failing: false };
  const timer = typeof receipt.unit === 'string' ? `${receipt.unit}-steward.timer` : 'the steward timer';
  const pass = readJson(path.join(defaultPath(home, '.local/share/dot-bridge'), 'steward', 'last-pass.json'));
  const finished = Date.parse(pass?.finished_at);
  const lastPassAt = Number.isFinite(finished) ? new Date(finished).toISOString() : null;
  const ageSeconds = lastPassAt ? Math.max(0, Math.round((nowMs - finished) / 1000)) : null;
  const period = Number.isFinite(pass?.period_seconds) && pass.period_seconds > 0 ? pass.period_seconds : DEFAULT_PERIOD_SECONDS;
  const errors = Array.isArray(pass?.errors) ? pass.errors.slice(0, 5) : [];
  return {
    enabled: true, last_pass_at: lastPassAt, age_seconds: ageSeconds, ok: lastPassAt ? pass.ok === true : null, errors, timer,
    stale: ageSeconds === null || ageSeconds > STALE_PERIODS * period,
    failing: lastPassAt !== null && pass.ok === false,
  };
}

// The public shape for `dalan status --json`.
export function stewardStatus(options) {
  const { enabled, last_pass_at, age_seconds, ok, errors } = stewardHealth(options);
  return { enabled, last_pass_at, age_seconds, ok, errors };
}
