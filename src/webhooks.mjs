import { readEnv } from './env.mjs';
import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns/promises';
import net from 'node:net';
import tls from 'node:tls';
import { createHmac } from 'node:crypto';

function publicIp(ip) {
  if (readEnv('DALAN_ALLOW_PRIVATE_WEBHOOKS') === '1') return true;
  if (net.isIP(ip) === 4) {
    const x = ip.split('.').map(Number);
    return !(x[0] === 0 || x[0] === 10 || x[0] === 127 || x[0] >= 224 ||
      x[0] === 169 && x[1] === 254 || x[0] === 172 && x[1] >= 16 && x[1] <= 31 ||
      x[0] === 192 && x[1] === 168 || x[0] === 100 && x[1] >= 64 && x[1] <= 127 ||
      x[0] === 192 && x[1] === 0 || x[0] === 198 && x[1] >= 18 && x[1] <= 19);
  }
  const s = ip.toLowerCase();
  return !(s === '::1' || s === '::' || s.startsWith('fc') || s.startsWith('fd') ||
    s.startsWith('fe8') || s.startsWith('fe9') || s.startsWith('fea') ||
    s.startsWith('feb') || s.startsWith('::ffff:'));
}

export const WEBHOOK_TRANSPORT_UNSUPPORTED = 'WEBHOOK_TRANSPORT_UNSUPPORTED';
function unsupported(reason) {
  return Object.assign(new Error(reason), { code: WEBHOOK_TRANSPORT_UNSUPPORTED });
}

// Only a name mismatch is a transport this code cannot qualify. Chain-validity failures (expired,
// not yet valid, unknown issuer, self-signed, revoked) and DNS failures can clear on their own, so
// they stay ordinary errors and the delivery is retried with the usual backoff.
const unqualifiedTls = new Set(['ERR_TLS_CERT_ALTNAME_INVALID']);

// The one URL shape that cannot be name-bound: an https address with no DNS name to carry SNI.
export function httpsIpLiteral(raw) {
  try { const url = new URL(raw); return url.protocol === 'https:' && net.isIP(url.hostname.replace(/^\[|\]$/g, '')) !== 0; }
  catch { return false; }
}
export const HTTPS_IP_LITERAL_REASON = 'unsupported: https IP literal cannot be name-bound; re-subscribe with a hostname';

// Only the transport may mark an interruption as possibly dispatched.
const acceptanceUnconfirmed = new WeakSet();
export function webhookFailureState(error,{ordinary=false,positiveAckObserved=false,ackDurablyRecorded=false}={}) {
  if(ackDurablyRecorded)return 'delivered';
  if(positiveAckObserved||acceptanceUnconfirmed.has(error))return 'uncertain';
  if(error?.code===WEBHOOK_TRANSPORT_UNSUPPORTED)return 'suppressed';
  return ordinary?'uncertain':'failed';
}

// Ordinary wakes retain event-and-destination dedupe. A nonordinary event
// with only a stable ID match must not claim acceptance or become a resend.
export function observeWebhookAcceptance(ledger,key,{ordinary=false,reconciling=false}={}) {
  if(ledger.has(key))return ordinary||ledger.acknowledgedAt(key)!=null?'accepted':'hold';
  return reconciling?'hold':'send';
}

async function destination(raw) {
  let url;
  try { url = new URL(raw); } catch { throw unsupported('invalid callback URL'); }
  if (url.protocol !== 'https:' && !(readEnv('DALAN_ALLOW_PRIVATE_WEBHOOKS') === '1' && url.protocol === 'http:')) throw unsupported('HTTPS required');
  if (url.username || url.password) throw unsupported('URL credentials forbidden');
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const literalFamily = net.isIP(hostname);
  // TLS SNI is a DNS name, not an IP address; don't claim the required binding for a literal.
  if (url.protocol === 'https:' && literalFamily) throw unsupported('HTTPS callback requires a DNS hostname');
  const addresses = literalFamily ? [{ address: hostname }] : await dns.lookup(hostname, { all: true });
  if (!addresses.length || addresses.some(a => !net.isIP(a.address) || !publicIp(a.address))) throw new Error('non-public callback address');
  return { url, hostname, address: addresses[0].address };
}

export function validSecret(secret) {
  if (typeof secret !== 'string' || !/^whsec_[A-Za-z0-9+/]+={0,2}$/.test(secret)) return false;
  const bytes = Buffer.from(secret.slice(6), 'base64');
  return bytes.length >= 24 && bytes.length <= 64;
}

export function signature(secret, id, timestamp, body) {
  return 'v1,' + createHmac('sha256', Buffer.from(secret.slice(6), 'base64'))
    .update(`${id}.${timestamp}.${body}`).digest('base64');
}

// `timeout` below is socket inactivity only: a receiver that sends one byte every few seconds never trips it.
// The deadline bounds the whole request, response body included, because delivery drains subscribers one at a time.
export const WEBHOOK_DEADLINE_MS = 15000;

export async function sendWebhook(rawUrl, secret, id, subId, body, { deadlineMs = WEBHOOK_DEADLINE_MS, testOnlyCa } = {}) {
  // The deadline also covers the DNS lookup, whose hostname the subscriber controls.
  const started = Date.now();
  let lookupTimer;
  const dest = await Promise.race([
    destination(rawUrl),
    new Promise((_, fail) => { lookupTimer = setTimeout(() => fail(new Error('timeout')), deadlineMs); })
  ]).finally(() => clearTimeout(lookupTimer));
  const timestamp = String(Math.floor(Date.now() / 1000));
  const headers = {
    'content-type': 'application/json', 'content-length': Buffer.byteLength(body),
    'webhook-id': id, 'Idempotency-Key': id, 'webhook-timestamp': timestamp,
    'webhook-signature': signature(secret, id, timestamp, body),
    'X-MCP-Subscription-Id': subId
  };
  return new Promise((resolve, reject) => {
    let deadline, mayHaveDispatched=false;
    const secure = dest.url.protocol === 'https:';
    const lib = secure ? https : http;
    // Never inherit either global agent or its configured environment proxy.
    const agent = new lib.Agent({ keepAlive: false });
    let settled=false;
    const settle = fn => value => {
      if (settled) return;
      settled=true; clearTimeout(deadline); fn(value); agent.destroy();
    };
    resolve = settle(resolve); reject = settle(reject);
    const failTransport = error => {
      if(mayHaveDispatched && error && typeof error==='object' && error.code!==WEBHOOK_TRANSPORT_UNSUPPORTED)
        acceptanceUnconfirmed.add(error);
      reject(error);
    };
    const req = lib.request(dest.url, {
      method: 'POST', headers: { ...headers, host: dest.url.host }, timeout: 10000, agent,
      ...(secure && { servername: dest.hostname, rejectUnauthorized: true, ca: testOnlyCa,
        checkServerIdentity: (_hostname, cert) => tls.checkServerIdentity(dest.hostname, cert)
          ? unsupported('callback TLS identity does not match the approved origin') : undefined }),
      lookup: (hostname, opts, cb) => {
        if (hostname !== dest.hostname) return cb(unsupported('callback connection did not use the approved hostname'));
        const family = net.isIP(dest.address);
        if (opts?.all) return cb(null, [{ address: dest.address, family }]);
        cb(null, dest.address, family);
      },
    }, res => {
      mayHaveDispatched=true;
      // Node's request does not follow redirects. Settle these from the original headers.
      if (res.statusCode >= 300 && res.statusCode < 400) {
        resolve({ status: res.statusCode, body: '' });
        return;
      }
      const chunks = []; let size = 0;
      res.on('data', c => { size += c.length; if (size <= 8192) chunks.push(c); });
      res.once('aborted', () => failTransport(new Error('callback response interrupted')));
      res.once('error', failTransport);
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.once('socket', socket => {
      // A TCP connect alone is not sufficient for HTTPS: don't promote
      // certificate, DNS or other definite pre-write failures to unknown.
      if(secure?socket.authorized===true:!socket.connecting&&!!socket.remoteAddress)mayHaveDispatched=true;
      else socket.once(secure?'secureConnect':'connect', () => { mayHaveDispatched=true; });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    deadline = setTimeout(() => {
      const error = new Error('timeout');
      failTransport(error);
      req.destroy(error);
    }, Math.max(0, deadlineMs - (Date.now() - started)));
    req.on('error', error => failTransport(unqualifiedTls.has(error.code)
      ? unsupported('callback TLS identity could not be verified') : error));
    try { req.end(body); } catch(error) { failTransport(error); }
  });
}
