// Test-only preload (node --import) for the W6a outbound-recipient tests. It adds no product seam:
// it maps the fixture host names in W6A_DNS_NAMES to loopback for the bridge's own resolver and appends
// one line per resolution to W6A_DNS_LOG, so a test can count how often a destination was resolved.
import dns from 'node:dns/promises';
import fs from 'node:fs';

const names = new Set(String(process.env.W6A_DNS_NAMES ?? '').split(',').filter(Boolean));
const logFile = process.env.W6A_DNS_LOG;
const real = dns.lookup;
dns.lookup = async (hostname, options) => {
  if (!names.has(hostname)) return real(hostname, options);
  if (logFile) fs.appendFileSync(logFile, hostname + '\n');
  return [{ address: '127.0.0.1', family: 4 }];
};
