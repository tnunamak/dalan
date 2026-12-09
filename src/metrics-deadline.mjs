// Metrics have their own deadline, separate from short admin requests. Bound it
// so a client that cannot see the bridge's environment can still wait longer.
export const defaultMetricsDeadlineMs = 10 * 60_000;
export const maxMetricsDeadlineMs = 30 * 60_000;
// At most eight queued reports and one already running; a full queue refuses new work.
export const maxQueuedReports = 8;
export const metricsClientTimeoutMs = (maxQueuedReports + 1) * maxMetricsDeadlineMs + 30_000;

export function metricsDeadlineFromEnv(value = process.env.DALAN_METRICS_DEADLINE_MS) {
  if (typeof value !== 'string' || !/^\d+$/.test(value.trim())) return defaultMetricsDeadlineMs;
  const ms = Number(value);
  return Number.isSafeInteger(ms) && ms >= 1000 && ms <= maxMetricsDeadlineMs ? ms : defaultMetricsDeadlineMs;
}
