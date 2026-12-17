// W2.2 paired installation: the principal that receives owner events and starts sessions for the owner, separate from the
// owner's own capability (docs/design/target-architecture-v3.md:346,366,373,374). One active incarnation per (owner, harness).
// Re-pairing advances the incarnation and fences the predecessor in the same transaction; de-pairing revokes on the next
// Store operation. The installation's only standing secret is its Ed25519 key, which never leaves its own account; it proves
// possession over a bridge nonce to get a 15-minute access credential, stored here only as a hash. Receipts use the same key.
import {createHash,createPublicKey,generateKeyPairSync,randomBytes,verify as verifySignature} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const CREDENTIAL_TTL_MS=15*60*1000;
/** One declared verification-overlap window for a rotated receipt key (v3:374, proposed max 15 minutes). */
export const KEY_OVERLAP_MS=15*60*1000;
/** v3:374: an isolated owner OS account is the qualified default; a same-UID shared setup is visibly unqualified for
 *  protected automatic dispatch: a wake for a job whose grant carries an outside effect (src/w2-wake-service.mjs
 *  jobGrantCarriesOutsideEffect, ruling recorded next to v3:490). */
export const ISOLATION=Object.freeze({isolated:'isolated-account',sameUid:'same-uid'});

const NAT=value=>Number.isSafeInteger(value)&&value>=0;
const NAME=/^[A-Za-z0-9_.:@-]{1,128}$/;
const HARNESS=/^[a-z][a-z0-9-]{0,31}$/;
const sha=value=>createHash('sha256').update(value).digest('hex');
const noFence=()=>{};

function requireTransaction(db) { if(!db.isTransaction) throw new Error('w2_transaction_required'); }

export function migrateW2Installation(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS w2_installations(
      installation_id TEXT PRIMARY KEY, owner_ref TEXT NOT NULL, harness TEXT NOT NULL,
      incarnation INTEGER NOT NULL CHECK(incarnation>=1), state TEXT NOT NULL CHECK(state IN ('active','revoked')),
      isolation TEXT NOT NULL CHECK(isolation IN ('isolated-account','same-uid')), os_uid INTEGER,
      paired_at_ms INTEGER NOT NULL, revoked_at_ms INTEGER);
    CREATE UNIQUE INDEX IF NOT EXISTS w2_installations_single_active ON w2_installations(owner_ref,harness) WHERE state='active';
    CREATE TABLE IF NOT EXISTS w2_installation_keys(
      installation_id TEXT NOT NULL, incarnation INTEGER NOT NULL, kid TEXT NOT NULL, public_key_pem TEXT NOT NULL,
      valid_from_ms INTEGER NOT NULL, retired_at_ms INTEGER, PRIMARY KEY(installation_id,kid));
    CREATE TABLE IF NOT EXISTS w2_installation_credentials(
      credential_hash TEXT PRIMARY KEY, installation_id TEXT NOT NULL, incarnation INTEGER NOT NULL,
      issued_at_ms INTEGER NOT NULL, expires_at_ms INTEGER NOT NULL, revoked_at_ms INTEGER);
    CREATE TABLE IF NOT EXISTS w2_installation_auth_nonces(
      nonce_hash TEXT PRIMARY KEY, installation_id TEXT NOT NULL, used_at_ms INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS w2_installation_fences(
      installation_id TEXT NOT NULL, incarnation INTEGER NOT NULL, reason TEXT NOT NULL, fenced_at_ms INTEGER NOT NULL,
      PRIMARY KEY(installation_id,incarnation));
    CREATE TABLE IF NOT EXISTS w2_installation_holds(
      installation_id TEXT PRIMARY KEY, reason TEXT NOT NULL, effect_key TEXT, held_ms INTEGER NOT NULL);
  `);
  // The key that proved the credential. A credential outlives no key: it dies when its key retires (W2a-50, v3:490).
  if(!db.prepare('PRAGMA table_info(w2_installation_credentials)').all().some(c=>c.name==='kid'))
    db.exec('ALTER TABLE w2_installation_credentials ADD COLUMN kid TEXT');
}

function receiptKey(pem) {
  try {
    const key=createPublicKey(pem);
    if(key.asymmetricKeyType!=='ed25519') return null;
    const der=key.export({type:'spki',format:'der'});
    return {pem:key.export({type:'spki',format:'pem'}).toString(),kid:sha(der).slice(0,16)};
  } catch { return null; }
}

function issueCredential(db,installationId,incarnation,now,kid) {
  // A key in its overlap window has a retire time; a credential it mints never outlives that time.
  const retiresAt=db.prepare('SELECT retired_at_ms FROM w2_installation_keys WHERE installation_id=? AND kid=?').get(installationId,kid)?.retired_at_ms??null;
  const credential=randomBytes(32).toString('base64url'), expiresAt=retiresAt===null?now+CREDENTIAL_TTL_MS:Math.min(now+CREDENTIAL_TTL_MS,retiresAt);
  db.prepare('INSERT INTO w2_installation_credentials(credential_hash,installation_id,incarnation,issued_at_ms,expires_at_ms,revoked_at_ms,kid) VALUES(?,?,?,?,?,NULL,?)')
    .run(sha(credential),installationId,incarnation,now,expiresAt,kid);
  return {credential,expiresAt};
}

function fenceIncarnation(db,row,reason,now,fence) {
  db.prepare('UPDATE w2_installation_credentials SET revoked_at_ms=? WHERE installation_id=? AND incarnation<=? AND revoked_at_ms IS NULL')
    .run(now,row.installation_id,row.incarnation);
  db.prepare('UPDATE w2_installation_keys SET retired_at_ms=? WHERE installation_id=? AND incarnation<=? AND (retired_at_ms IS NULL OR retired_at_ms>?)')
    .run(now,row.installation_id,row.incarnation,now);
  db.prepare('INSERT OR IGNORE INTO w2_installation_fences VALUES(?,?,?,?)').run(row.installation_id,row.incarnation,reason,now);
  fence(db,{installationId:row.installation_id,incarnation:row.incarnation,reason});
}

const activeRow=(db,owner,harness)=>db.prepare(
  "SELECT * FROM w2_installations WHERE owner_ref=? AND harness=? AND state='active'").get(owner,harness);

/** Pair a new installation, or re-pair (restore) the active one: advance its incarnation and fence the predecessor's
 *  credentials, keys and unaccepted permits (through `fence`) in this same transaction. */
export function pairInstallation(db,{owner,harness,receiptPublicKeyPem,isolation,osUid=null,now,fence=noFence}) {
  requireTransaction(db);
  if(typeof owner!=='string'||!NAME.test(owner)||typeof harness!=='string'||!HARNESS.test(harness)||!NAT(now)||
    !Object.values(ISOLATION).includes(isolation)||(osUid!==null&&!NAT(osUid))) throw new Error('w2_installation_invalid_input');
  const key=receiptKey(receiptPublicKeyPem);
  if(!key) return {ok:false,reason:'receipt_key_invalid'};
  const prior=activeRow(db,owner,harness);
  let installationId, incarnation;
  if(prior) {
    fenceIncarnation(db,prior,'incarnation_superseded',now,fence);
    installationId=prior.installation_id; incarnation=prior.incarnation+1;
    db.prepare('UPDATE w2_installations SET incarnation=?,isolation=?,os_uid=?,paired_at_ms=? WHERE installation_id=?')
      .run(incarnation,isolation,osUid,now,installationId);
  } else {
    installationId=randomBytes(16).toString('base64url'); incarnation=1;
    db.prepare(`INSERT INTO w2_installations(installation_id,owner_ref,harness,incarnation,state,isolation,os_uid,paired_at_ms)
      VALUES(?,?,?,?,'active',?,?,?)`)
      .run(installationId,owner,harness,incarnation,isolation,osUid,now);
  }
  if(db.prepare('SELECT 1 FROM w2_installation_keys WHERE installation_id=? AND kid=?').get(installationId,key.kid))
    return rollbackRefusal('receipt_key_reused');
  db.prepare('INSERT INTO w2_installation_keys VALUES(?,?,?,?,?,NULL)').run(installationId,incarnation,key.kid,key.pem,now);
  return {ok:true,installationId,incarnation,kid:key.kid,isolation};
}
// A reused key after fencing must not leave a half-advanced incarnation: throw so the caller's transaction rolls back.
function rollbackRefusal(reason) { const error=new Error(reason); error.code=reason; throw error; }

/** Exact checks in a fixed order. Writes nothing. Every ack, reserve, accept and protected read calls this. */
export function verifyInstallation(db,{installationId,incarnation,credential,now,needCredential=true}) {
  requireTransaction(db);
  const row=typeof installationId==='string'?db.prepare('SELECT * FROM w2_installations WHERE installation_id=?').get(installationId):null;
  if(!row) return {ok:false,reason:'installation_unknown'};
  if(row.state!=='active') return {ok:false,reason:'installation_revoked'};
  if(incarnation!==row.incarnation) return {ok:false,reason:'incarnation_superseded'};
  // A retry is scheduled between two attempts, when no credential is held; the next attempt proves the key again.
  if(!needCredential) return {ok:true,installationId,owner:row.owner_ref,harness:row.harness,incarnation:row.incarnation,isolation:row.isolation,
    qualified:row.isolation===ISOLATION.isolated};
  const cred=typeof credential==='string'?db.prepare('SELECT * FROM w2_installation_credentials WHERE credential_hash=?').get(sha(credential)):null;
  if(!cred||cred.installation_id!==installationId) return {ok:false,reason:'credential_invalid'};
  if(cred.incarnation!==row.incarnation) return {ok:false,reason:'incarnation_superseded'};
  if(cred.revoked_at_ms!==null) return {ok:false,reason:'credential_invalid'};
  if(!NAT(now)||now>=cred.expires_at_ms) return {ok:false,reason:'credential_expired'};
  // Whatever its own expiry, a credential minted with a key that has retired is refused.
  // A credential from before the kid column has none: the key that proved it is the newest one valid when it was issued.
  const kid=cred.kid??db.prepare('SELECT kid FROM w2_installation_keys WHERE installation_id=? AND incarnation=? AND valid_from_ms<=? ORDER BY valid_from_ms DESC LIMIT 1')
    .get(installationId,cred.incarnation,cred.issued_at_ms)?.kid??null;
  if(kid!==null&&db.prepare('SELECT 1 FROM w2_installation_keys WHERE installation_id=? AND kid=? AND retired_at_ms IS NOT NULL AND retired_at_ms<=?').get(installationId,kid,now))
    return {ok:false,reason:'receipt_key_retired'};
  return {ok:true,installationId,owner:row.owner_ref,harness:row.harness,incarnation:row.incarnation,isolation:row.isolation,
    qualified:row.isolation===ISOLATION.isolated};
}

/** The exact bytes an installation signs to prove it holds its current receipt key for one bridge-issued nonce. */
export const authMessage=({nonce,installationId,incarnation,kid})=>
  Buffer.from(`dalan-w2-auth\n${nonce}\n${installationId}\n${incarnation}\n${kid}`,'utf8');

/** Mint a 15-minute access credential for an installation that proves possession of its current-incarnation key over a
 *  fresh bridge nonce. No standing secret leaves the installation's own account: the key never does. Only an active
 *  installation of the current incarnation gets one (v3:374 "refresh only on an active route"). */
export function authenticateInstallation(db,{installationId,incarnation,kid,nonce,signature,now}) {
  requireTransaction(db);
  if(typeof nonce!=='string'||!/^[A-Za-z0-9_-]{32,128}$/.test(nonce)) return {ok:false,reason:'auth_nonce_invalid'};
  const proof=verifyReceiptSignature(db,{installationId,incarnation,kid,payload:authMessage({nonce,installationId,incarnation,kid}),
    signature,now});
  if(!proof.ok) return proof;
  // Each nonce mints at most one credential, so a proof seen on the wire cannot be replayed.
  if(db.prepare('INSERT OR IGNORE INTO w2_installation_auth_nonces VALUES(?,?,?)').run(sha(nonce),installationId,now).changes!==1)
    return {ok:false,reason:'auth_nonce_reused'};
  return {ok:true,installationId,incarnation,...issueCredential(db,installationId,incarnation,now,kid)};
}

export function depairInstallation(db,{installationId,now,fence=noFence}) {
  requireTransaction(db);
  const row=db.prepare('SELECT * FROM w2_installations WHERE installation_id=?').get(installationId);
  if(!row) return {ok:false,reason:'installation_unknown'};
  if(row.state!=='active') return {ok:true,already:true};
  db.prepare("UPDATE w2_installations SET state='revoked',revoked_at_ms=? WHERE installation_id=?").run(now,installationId);
  fenceIncarnation(db,row,'depaired',now,fence);
  return {ok:true};
}

// The one rotation: the old key keeps verifying for the declared overlap window and then stops; the new key verifies at once.
function rotateKey(db,{installationId,incarnation,receiptPublicKeyPem,now}) {
  const key=receiptKey(receiptPublicKeyPem);
  if(!key) return {ok:false,reason:'receipt_key_invalid'};
  if(db.prepare('SELECT 1 FROM w2_installation_keys WHERE installation_id=? AND kid=?').get(installationId,key.kid))
    return {ok:false,reason:'receipt_key_reused'};
  db.prepare(`UPDATE w2_installation_credentials SET expires_at_ms=min(expires_at_ms,?) WHERE installation_id=? AND incarnation=? AND (kid IS NULL
      OR kid IN (SELECT kid FROM w2_installation_keys WHERE installation_id=? AND incarnation=? AND retired_at_ms IS NULL))`)
    .run(now+KEY_OVERLAP_MS,installationId,incarnation,installationId,incarnation);
  db.prepare(`UPDATE w2_installation_keys SET retired_at_ms=? WHERE installation_id=? AND incarnation=? AND retired_at_ms IS NULL`)
    .run(now+KEY_OVERLAP_MS,installationId,incarnation);
  db.prepare('INSERT INTO w2_installation_keys VALUES(?,?,?,?,?,NULL)').run(installationId,incarnation,key.kid,key.pem,now);
  return {ok:true,kid:key.kid};
}

export const receiptKeyId=pem=>receiptKey(pem)?.kid??null;
/** Exact bytes the current key signs to authorise rotating to one named new key (M-043): a credential alone never rotates. */
export const rotateMessage=({nonce,installationId,incarnation,kid,newKid})=>
  Buffer.from(`dalan-w2-rotate-key\n${nonce}\n${installationId}\n${incarnation}\n${kid}\n${newKid}`,'utf8');
/** The separate `wake rotate-key` command: only the holder of the current (non-retired) key, proving it over a fresh
 *  single-use nonce bound to the new kid, gets the overlap window. A copied/restored runner holding only a credential,
 *  or an old key already in its overlap window, cannot rotate. */
export function rotateReceiptKey(db,{installationId,incarnation,kid,nonce,signature,receiptPublicKeyPem,now}) {
  requireTransaction(db);
  if(typeof nonce!=='string'||!/^[A-Za-z0-9_-]{32,128}$/.test(nonce)) return {ok:false,reason:'auth_nonce_invalid'};
  const newKid=receiptKeyId(receiptPublicKeyPem);
  if(!newKid) return {ok:false,reason:'receipt_key_invalid'};
  const current=db.prepare('SELECT retired_at_ms FROM w2_installation_keys WHERE installation_id=? AND kid=?').get(installationId,kid);
  if(current&&current.retired_at_ms!==null) return {ok:false,reason:'receipt_key_retired'};
  const proof=verifyReceiptSignature(db,{installationId,incarnation,kid,
    payload:rotateMessage({nonce,installationId,incarnation,kid,newKid}),signature,now});
  if(!proof.ok) return proof;
  if(db.prepare('INSERT OR IGNORE INTO w2_installation_auth_nonces VALUES(?,?,?)').run(sha(nonce),installationId,now).changes!==1)
    return {ok:false,reason:'auth_nonce_reused'};
  return rotateKey(db,{installationId,incarnation,receiptPublicKeyPem,now});
}

/** The owner's `wake pair` (v3:374,482,490; M-043). Pairing is always a new incarnation, same isolation included:
 *  the bridge cannot tell a restored/copied runner from a routine re-pair, so pairInstallation fences the predecessor's
 *  credentials, keys and permits at once and no overlap is granted here. The overlap window exists only through the
 *  separate current-key-authenticated rotateReceiptKey above. De-pair and a lost machine never get an overlap. */
export function repairInstallation(db,{owner,harness,receiptPublicKeyPem,isolation,osUid=null,now,fence=noFence}) {
  return pairInstallation(db,{owner,harness,receiptPublicKeyPem,isolation,osUid,now,fence});
}

/** Verify a receipt signed by the installation's current-incarnation key over the exact payload bytes. */
export function verifyReceiptSignature(db,{installationId,incarnation,kid,payload,signature,now}) {
  requireTransaction(db);
  const row=db.prepare('SELECT * FROM w2_installations WHERE installation_id=?').get(installationId);
  if(!row) return {ok:false,reason:'installation_unknown'};
  if(row.state!=='active') return {ok:false,reason:'installation_revoked'};
  const key=db.prepare('SELECT * FROM w2_installation_keys WHERE installation_id=? AND kid=?').get(installationId,kid);
  if(!key) return {ok:false,reason:'receipt_key_unknown'};
  if(key.incarnation!==row.incarnation||incarnation!==row.incarnation) return {ok:false,reason:'incarnation_superseded'};
  if(!NAT(now)||(key.retired_at_ms!==null&&key.retired_at_ms<=now)) return {ok:false,reason:'receipt_key_retired'};
  let good=false;
  try { good=Buffer.isBuffer(payload)&&verifySignature(null,payload,createPublicKey(key.public_key_pem),Buffer.from(signature,'base64url')); }
  catch { good=false; }
  return good?{ok:true}:{ok:false,reason:'receipt_signature_invalid'};
}

// --- host side: the installation's own owner-only state ------------------------------------------------------------------
export function generateReceiptKeyPair() {
  const {publicKey,privateKey}=generateKeyPairSync('ed25519');
  return {publicKeyPem:publicKey.export({type:'spki',format:'pem'}).toString(),
    privateKeyPem:privateKey.export({type:'pkcs8',format:'pem'}).toString()};
}

const STATE_FILE='installation.json';
export function writeInstallationState(dir,state) {
  fs.mkdirSync(dir,{recursive:true,mode:0o700});
  fs.chmodSync(dir,0o700);
  const file=path.join(dir,STATE_FILE), tmp=`${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  const fd=fs.openSync(tmp,'wx',0o600);
  try { fs.writeFileSync(fd,JSON.stringify(state)+'\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp,file);
  const dfd=fs.openSync(dir,'r'); try { fs.fsyncSync(dfd); } finally { fs.closeSync(dfd); }
}

export function readInstallationState(dir) {
  const file=path.join(dir,STATE_FILE);
  let dirStat, fileStat;
  try { dirStat=fs.statSync(dir); fileStat=fs.statSync(file); }
  catch(error) { if(error.code==='ENOENT') return null; throw error; }
  if((dirStat.mode&0o077)!==0||(fileStat.mode&0o077)!==0||(typeof process.getuid==='function'&&fileStat.uid!==process.getuid())) {
    const error=new Error('installation_state_mode_unsafe'); error.code='installation_state_mode_unsafe'; throw error;
  }
  return JSON.parse(fs.readFileSync(file,'utf8'));
}

/** Hold an installation unqualified after evidence that its wakes do not work (the first reason is kept). Wakes stop until the
 *  owner runs `dalan wake on` again, which clears the hold. */
export function holdInstallation(db,{installationId,reason,effectKey=null,now}) {
  requireTransaction(db);
  return db.prepare('INSERT OR IGNORE INTO w2_installation_holds VALUES(?,?,?,?)').run(installationId,reason,effectKey,now).changes===1;
}
export function clearInstallationHold(db,{installationId}) {
  requireTransaction(db);
  return db.prepare('DELETE FROM w2_installation_holds WHERE installation_id=?').run(installationId).changes===1;
}
export const installationHold=(db,installationId)=>db.prepare('SELECT * FROM w2_installation_holds WHERE installation_id=?').get(installationId)??null;

/** What `dalan wake status` prints for an installation. */
export function describeInstallation(db,{owner,harness}) {
  const row=activeRow(db,owner,harness);
  if(!row) return {paired:false};
  const hold=installationHold(db,row.installation_id);
  const isolated=row.isolation===ISOLATION.isolated;
  return {paired:true,installation_id:row.installation_id,incarnation:row.incarnation,isolation:row.isolation,
    qualified:isolated&&!hold,
    qualification:hold?`unqualified: ${hold.reason}${hold.effect_key?` (${hold.effect_key})`:''}; wakes stop until dalan wake on`:
      isolated?'qualified: isolated owner OS account':
      'unqualified: same-UID shared setup (v3:374); a wake for a job given push guidance or a write tool is refused, other wakes run',
    ...(hold?{hold:{reason:hold.reason,effect_key:hold.effect_key,held_ms:hold.held_ms}}:{})};
}
