import http from 'node:http';
import fs from 'node:fs';
import { adminSocketPathError } from './admin-socket.mjs';

// These are the assignment states Store.status groups, not worker readiness or dispatch states.
const queueStates = new Set(['queued', 'claimed', 'finished', 'cancelled']);
const invalidBridgeEvidence = () => new Error('invalid bridge health evidence');
const count = value => Number.isSafeInteger(value) && value >= 0;

function validBridgeEvidence(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value) ||
      !Array.isArray(value.counts) || value.counts.length > queueStates.size ||
      typeof value.paused !== 'boolean' || !count(value.claimed_outer_count)) return false;
  const seen = new Set();
  for (const row of value.counts) {
    if (row === null || typeof row !== 'object' || Array.isArray(row) ||
        !queueStates.has(row.status) || seen.has(row.status) || !count(row.count)) return false;
    seen.add(row.status);
  }
  return true;
}

export async function bridgeHealth({ socketPath, drainerFile, now = Date.now() }) {
  const socketPathError = adminSocketPathError(socketPath);
  if (socketPathError) throw socketPathError;
  const status = await new Promise((resolve, reject) => {
    const req = http.get({ socketPath, path: '/status' }, res => {
      let body = '';
      res.on('data', bytes => {
        body += bytes;
        if (Buffer.byteLength(body) > 1024 * 1024) req.destroy(new Error('status response too large'));
      });
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(new Error('bridge status unavailable'));
        try { resolve(JSON.parse(body)); }
        catch { reject(invalidBridgeEvidence()); }
      });
      res.on('error', reject);
      res.on('aborted', () => reject(new Error('bridge status response aborted')));
    });
    const deadline = setTimeout(() => req.destroy(new Error('bridge status timeout')), 5000);
    req.on('close', () => clearTimeout(deadline));
    req.on('error', reject);
  });
  if (!validBridgeEvidence(status)) throw invalidBridgeEvidence();
  if (drainerFile) {
    const drainer = JSON.parse(fs.readFileSync(drainerFile, 'utf8'));
    const observed = typeof drainer?.observed_at === 'string' ? Date.parse(drainer.observed_at) : NaN;
    if (drainer?.healthy !== true || !Number.isFinite(observed) || now - observed > 150000 || observed > now + 30000) throw new Error('drainer evidence unhealthy or stale');
  }
  // Idle supply, ordinary policy refusals and intentional pause are healthy. This is not pickup evidence.
  return { healthy: true, observed_at: new Date(now).toISOString() };
}
