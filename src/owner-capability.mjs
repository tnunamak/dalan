// Reattach capability: HMAC-SHA256(secret, id). The secret is created once (mode 0600, published atomically). The token is
// derived, not stored, so it is the same after a requester restart.
import { OFFER_ACTION } from './consumer.mjs';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// Read the secret, create it on first use. A file that is not exactly 0600 or is too short is an error, never replaced.
export function readOrCreateSecret(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const read = () => {
    const mode = fs.statSync(file).mode & 0o777;
    if (mode !== 0o600) throw Object.assign(new Error(`${file} must be mode 0600 (found ${mode.toString(8)})`), { code: 'state_permissions' });
    const secret = fs.readFileSync(file, 'utf8').trim();
    if (secret.length < 32) throw new Error(`${file} is too short`);
    return secret;
  };
  try { return read(); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  // link() fails with EEXIST when another creator won: the file appears complete or not at all, and the first one is kept.
  // The temp name is random and opened 'wx', so a stale temp from a crashed process (even with a reused pid,
  // keeping its old mode) is never reused. Fsync the temp before linking and the directory after, so a power
  // loss cannot leave a linked-but-empty (torn) secret that read() would then reject forever.
  let tmp, fd;
  for (;;) {
    tmp = `${file}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
    try { fd = fs.openSync(tmp, 'wx', 0o600); break; }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  try {
    try { fs.writeFileSync(fd, randomBytes(32).toString('hex') + '\n'); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    try { fs.linkSync(tmp, file); } catch (error) { if (error.code !== 'EEXIST') throw error; }
    const dirFd = fs.openSync(path.dirname(file), 'r');
    try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
  } finally { fs.rmSync(tmp, { force: true }); }
  return read();
}

export const ownerToken = (secret, id) => createHmac('sha256', secret).update(id).digest('hex');

// Fingerprint the exact wire offer before the server rewrites it for admission.
// The owner key prevents the fingerprint from exposing the contents of the offer.
export function workOfferFingerprint(offer, token) {
  // An offer that names no action is stored with OFFER_ACTION, so saying that very sentence is the same offer. An offer of
  // an earlier version that named no action has the same fingerprint as before.
  const {action,...rest}=offer??{};
  const wire=JSON.stringify(action===OFFER_ACTION?rest:offer,(_key,value)=>value&&typeof value==='object'&&!Array.isArray(value)?
    Object.fromEntries(Object.keys(value).sort().map(key=>[key,value[key]])):value);
  return createHmac('sha256',token).update('dalan:work-offer:v1\0').update(wire).digest('hex');
}

// Read an existing secret without creating one; null when absent or unsafe.
export function readOwnerSecret(file) {
  try {
    if (!file || (fs.statSync(file).mode & 0o777) !== 0o600) return null;
    const secret = fs.readFileSync(file, 'utf8').trim();
    return secret.length >= 32 ? secret : null;
  } catch { return null; }
}

// Every owner token one bridge home's lanes derive for a job from the home
// secret: the ACP/CLI lane derives HMAC(secret, request_id), the continuing-work
// lane derives HMAC(secret, 'ordinary-stdio-work:' + handle), where the default
// handle is sg_ + base64url(sha256(request_id)) and an explicit handle is the
// submitting session's subagent id. All of them prove the same owner, so a
// session presenting any one may act on a job stored under any other.
export function homeOwnerTokens(secret, requestId, handle) {
  const handles = ['sg_' + createHash('sha256').update(requestId).digest('base64url')];
  if (typeof handle === 'string' && handle && !handles.includes(handle)) handles.push(handle);
  return [ownerToken(secret, requestId),
    ...handles.map(h => ownerToken(secret, 'ordinary-stdio-work:' + h))];
}

// A private ACP adapter can ask about the *absence* of a fresh intent only
// after proving the same derived capability used when it submits that ID.
// The native adapter also accepts router-owned dec_ identities. This
// recognizes that bounded namespace only, not arbitrary ordinary job IDs.
export function asFreshAcpIntent({file,requestId,token}) {
  if(typeof token!=='string'||! /^[a-f0-9]{64}$/.test(token)||
    !/^(?:acp-[a-f0-9]{24}(?:_r[2-6])?|dec_[A-Za-z0-9_-]{4,124})$/.test(requestId))return false;
  try {
    if((fs.statSync(file).mode&0o777)!==0o600)return false;
    const secret=fs.readFileSync(file,'utf8').trim();
    return secret.length>=32&&timingSafeEqual(Buffer.from(token,'hex'),Buffer.from(ownerToken(secret,requestId),'hex'));
  } catch {return false;}
}
