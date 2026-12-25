// A suspend-inclusive elapsed clock for the W4 authority clock (M-500). CLOCK_MONOTONIC stops while the host sleeps, so on
// its own it cannot tell a laptop suspend from a forward wall-clock step. CLOCK_BOOTTIME keeps counting through suspend
// and, like CLOCK_MONOTONIC, never follows wall-clock steps: wall minus boottime stays constant across a sleep and jumps on
// a step (how systemd and chrony tell the two apart). Linux reports it in /proc/uptime (first field, 10 ms resolution).
//
// Other platforms return null and the authority clock compares the wall clock with process.hrtime alone. On macOS that is
// enough for a sleep by the source of the libuv in Node 24, whose uv__hrtime reads mach_continuous_time, which counts it; a
// real Mac has not confirmed it here. Elsewhere hrtime may stop during a sleep, and that rule cannot tell a step from it.
// macOS kern.boottime is not usable here: the kernel moves it when the wall clock is set, so it follows steps.
import { readFileSync } from 'node:fs';

export function suspendInclusiveClock({ platform = process.platform, read = () => readFileSync('/proc/uptime', 'utf8') } = {}) {
  if (platform !== 'linux') return null;
  // A failed read returns NaN. Against an anchor that has a reading, the authority clock then refuses to requalify on that
  // sample (fail closed); the next readable sample decides.
  const now = () => { try { return Number.parseFloat(read()) * 1000; } catch { return NaN; } };
  return Number.isFinite(now()) ? now : null;
}
