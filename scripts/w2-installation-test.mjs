import assert from 'node:assert/strict';
import {createPrivateKey,generateKeyPairSync,sign} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {CREDENTIAL_TTL_MS,ISOLATION,KEY_OVERLAP_MS,depairInstallation,describeInstallation,generateReceiptKeyPair,
  migrateW2Installation,pairInstallation,readInstallationState,refreshCredential,rotateReceiptKey,verifyInstallation,
  verifyReceiptSignature,writeInstallationState} from '../src/w2-installation.mjs';

function store(t) {
  const db=new DatabaseSync(':memory:'); t.after(()=>db.close());
  migrateW2Installation(db);
  db.exec('CREATE TABLE fenced(installation_id TEXT, incarnation INTEGER, reason TEXT)');
  const fence=(tx,{installationId,incarnation,reason})=>tx.prepare('INSERT INTO fenced VALUES(?,?,?)').run(installationId,incarnation,reason);
  const tx=fn=>{ db.exec('BEGIN IMMEDIATE'); try { const out=fn(); db.exec('COMMIT'); return out; } catch(e) { db.exec('ROLLBACK'); throw e; } };
  const pair=(keys,now=1000)=>tx(()=>pairInstallation(db,{owner:'owner-1',harness:'claude',receiptPublicKeyPem:keys.publicKeyPem,
    isolation:ISOLATION.isolated,osUid:2001,now,fence}));
  return {db,tx,fence,pair};
}
const signWith=(keys,payload)=>sign(null,payload,createPrivateKey(keys.privateKeyPem)).toString('base64url');

test('pair, then verify the current credential', t => {
  const {db,tx,pair}=store(t);
  const p=pair(generateReceiptKeyPair());
  assert.equal(p.ok,true); assert.equal(p.incarnation,1); assert.equal(p.expiresAt,1000+CREDENTIAL_TTL_MS);
  const v=tx(()=>verifyInstallation(db,{installationId:p.installationId,incarnation:1,credential:p.credential,now:1001}));
  assert.equal(v.ok,true); assert.equal(v.qualified,true);
});

test('re-pair advances the incarnation and fences the predecessor in the same transaction', t => {
  const {db,tx,fence,pair}=store(t);
  const first=pair(generateReceiptKeyPair()), second=pair(generateReceiptKeyPair(),2000);
  assert.equal(second.installationId,first.installationId); assert.equal(second.incarnation,2);
  assert.equal(tx(()=>verifyInstallation(db,{installationId:first.installationId,incarnation:1,credential:first.credential,now:2001})).reason,'incarnation_superseded');
  assert.equal(tx(()=>verifyInstallation(db,{installationId:first.installationId,incarnation:2,credential:first.credential,now:2001})).reason,'incarnation_superseded');
  assert.equal(tx(()=>verifyInstallation(db,{installationId:first.installationId,incarnation:2,credential:second.credential,now:2001})).ok,true);
  assert.deepEqual(db.prepare('SELECT incarnation,reason FROM fenced').all().map(r=>({...r})),[{incarnation:1,reason:'incarnation_superseded'}]);
  // An outer rollback undoes the advance, the revocation and the fence side effect together.
  db.exec('BEGIN IMMEDIATE');
  pairInstallation(db,{owner:'owner-1',harness:'claude',receiptPublicKeyPem:generateReceiptKeyPair().publicKeyPem,isolation:ISOLATION.isolated,now:3000,fence});
  db.exec('ROLLBACK');
  assert.equal(db.prepare('SELECT incarnation FROM w2_installations').get().incarnation,2);
  assert.equal(db.prepare('SELECT count(*) n FROM fenced').get().n,1);
  assert.equal(tx(()=>verifyInstallation(db,{installationId:first.installationId,incarnation:2,credential:second.credential,now:3001})).ok,true);
});

test('a credential expires at exactly its TTL; only the current refresh token mints a new one', t => {
  const {db,tx,pair}=store(t);
  const p=pair(generateReceiptKeyPair()), id=p.installationId;
  assert.equal(tx(()=>verifyInstallation(db,{installationId:id,incarnation:1,credential:p.credential,now:p.expiresAt})).reason,'credential_expired');
  const r=tx(()=>refreshCredential(db,{installationId:id,incarnation:1,refreshToken:p.refreshToken,now:p.expiresAt+60_000}));
  assert.equal(r.ok,true,'refresh after the access credential lapsed');
  assert.equal(tx(()=>verifyInstallation(db,{installationId:id,incarnation:1,credential:r.credential,now:p.expiresAt+60_001})).ok,true);
  assert.equal(tx(()=>refreshCredential(db,{installationId:id,incarnation:1,refreshToken:p.credential,now:1})).reason,'credential_invalid');
  pair(generateReceiptKeyPair(),p.expiresAt+70_000);
  assert.equal(tx(()=>refreshCredential(db,{installationId:id,incarnation:1,refreshToken:p.refreshToken,now:p.expiresAt+70_001})).reason,'incarnation_superseded');
  assert.equal(tx(()=>refreshCredential(db,{installationId:id,incarnation:2,refreshToken:p.refreshToken,now:p.expiresAt+70_001})).reason,'credential_invalid');
});

test('de-pair revokes on the next operation; pairing again makes a new installation', t => {
  const {db,tx,fence,pair}=store(t);
  const p=pair(generateReceiptKeyPair());
  assert.equal(tx(()=>depairInstallation(db,{installationId:p.installationId,now:1500,fence})).ok,true);
  assert.equal(tx(()=>verifyInstallation(db,{installationId:p.installationId,incarnation:1,credential:p.credential,now:1501})).reason,'installation_revoked');
  assert.equal(tx(()=>refreshCredential(db,{installationId:p.installationId,incarnation:1,refreshToken:p.refreshToken,now:1501})).reason,'installation_revoked');
  assert.equal(db.prepare("SELECT reason FROM fenced").get().reason,'depaired');
  const again=pair(generateReceiptKeyPair(),1600);
  assert.notEqual(again.installationId,p.installationId); assert.equal(again.incarnation,1);
});

test('receipts verify only under the current incarnation key, unmodified, within the overlap window', t => {
  const {db,tx,pair}=store(t);
  const oldKeys=generateReceiptKeyPair(), first=pair(oldKeys);
  const payload=Buffer.from('{"effect":"e1","stage":"turn_started"}');
  const check=(keys,kid,incarnation,now,body=payload)=>tx(()=>verifyReceiptSignature(db,{installationId:first.installationId,
    incarnation,kid,payload:body,signature:signWith(keys,body),now}));
  assert.equal(check(oldKeys,first.kid,1,1001).ok,true);
  assert.equal(tx(()=>verifyReceiptSignature(db,{installationId:first.installationId,incarnation:1,kid:first.kid,
    payload:Buffer.from('{"effect":"e2","stage":"turn_started"}'),signature:signWith(oldKeys,payload),now:1001})).reason,'receipt_signature_invalid');
  // Rotation keeps the previous key valid for one overlap window.
  const rotated=generateReceiptKeyPair();
  const rot=tx(()=>rotateReceiptKey(db,{installationId:first.installationId,incarnation:1,credential:first.credential,receiptPublicKeyPem:rotated.publicKeyPem,now:2000}));
  assert.equal(rot.ok,true);
  assert.equal(check(oldKeys,first.kid,1,2000+KEY_OVERLAP_MS-1).ok,true);
  assert.equal(check(oldKeys,first.kid,1,2000+KEY_OVERLAP_MS).reason,'receipt_key_retired');
  assert.equal(check(rotated,rot.kid,1,2000+KEY_OVERLAP_MS).ok,true);
  // Re-pair: the old incarnation's key no longer verifies, even inside its overlap window.
  const newKeys=generateReceiptKeyPair(), second=pair(newKeys,2001+KEY_OVERLAP_MS);
  assert.equal(check(rotated,rot.kid,1,2002+KEY_OVERLAP_MS).reason,'incarnation_superseded');
  assert.equal(check(newKeys,second.kid,2,2002+KEY_OVERLAP_MS).ok,true);
});

test('non-Ed25519 receipt keys are refused', t => {
  const {pair}=store(t);
  const {publicKey}=generateKeyPairSync('ec',{namedCurve:'P-256'});
  assert.equal(pair({publicKeyPem:publicKey.export({type:'spki',format:'pem'}).toString()}).reason,'receipt_key_invalid');
});

test('raw credentials never reach the Store', t => {
  const {db,pair}=store(t);
  const p=pair(generateReceiptKeyPair());
  const dump=JSON.stringify(['w2_installations','w2_installation_keys','w2_installation_credentials','w2_installation_fences']
    .flatMap(name=>db.prepare(`SELECT * FROM ${name}`).all()));
  assert.equal(dump.includes(p.credential),false); assert.equal(dump.includes(p.refreshToken),false);
});

test('same-UID setups are visibly unqualified', t => {
  const {db,tx}=store(t);
  tx(()=>pairInstallation(db,{owner:'owner-1',harness:'claude',receiptPublicKeyPem:generateReceiptKeyPair().publicKeyPem,isolation:ISOLATION.sameUid,now:1}));
  const d=describeInstallation(db,{owner:'owner-1',harness:'claude'});
  assert.equal(d.qualified,false); assert.match(d.qualification,/unqualified: same-UID/);
});

test('owner-only state files: 0700 directory, 0600 file, broader modes refused', t => {
  const base=fs.mkdtempSync(path.join(os.homedir(),'.tmp','w2inst-')); t.after(()=>fs.rmSync(base,{recursive:true,force:true}));
  const dir=path.join(base,'inst');
  writeInstallationState(dir,{installation_id:'x'});
  assert.equal(fs.statSync(dir).mode&0o777,0o700); assert.equal(fs.statSync(path.join(dir,'installation.json')).mode&0o777,0o600);
  assert.deepEqual(readInstallationState(dir),{installation_id:'x'});
  fs.chmodSync(path.join(dir,'installation.json'),0o644);
  assert.throws(()=>readInstallationState(dir),/installation_state_mode_unsafe/);
  fs.chmodSync(path.join(dir,'installation.json'),0o600); fs.chmodSync(dir,0o755);
  assert.throws(()=>readInstallationState(dir),/installation_state_mode_unsafe/);
});

test('every Store function requires a transaction', t => {
  const {db}=store(t);
  assert.throws(()=>verifyInstallation(db,{installationId:'x',incarnation:1,credential:'c',now:1}),/w2_transaction_required/);
  assert.throws(()=>pairInstallation(db,{owner:'o',harness:'claude',receiptPublicKeyPem:'',isolation:ISOLATION.isolated,now:1}),/w2_transaction_required/);
  assert.throws(()=>depairInstallation(db,{installationId:'x',now:1}),/w2_transaction_required/);
});
