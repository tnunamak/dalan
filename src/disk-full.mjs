// A full disk reaches the user as "ENOSPC" from a file or as "database or disk is full" from SQLite. One plain sentence for both.
const FULL = /\bENOSPC\b|\bEDQUOT\b|no space left on device|database or disk is full/i;

export const isDiskFull = text => FULL.test(String(text ?? ''));

// The same failure in plain words, with the raw text kept for whoever searches for it; any other text comes back unchanged.
export function plainDiskFull(message) {
  if (!isDiskFull(message)) return message;
  return `the disk is full, so Dalan could not finish. Free some space on it, then run the command again. (${message})`;
}
