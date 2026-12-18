import assert from 'node:assert/strict';
import {createPrivateKey,generateKeyPairSync,randomBytes,sign} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {CREDENTIAL_TTL_MS,ISOLATION,KEY_OVERLAP_MS,authMessage,authenticateInstallation,depairInstallation,describeInstallation,generateReceiptKeyPair,
  migrateW2Installation,pairInstallation,readInstallationState,receiptKeyId,repairInstallation,rotateMessage,rotateReceiptKey,verifyInstallation,
  verifyReceiptSignature,writeInstallationState} from '../src/w2-installation.mjs';

function store(t) {
  const db=new DatabaseSync(':memory:'); t.after(()=>db.close());
  migrateW2Installation(db);
  db.exec('CREATE TABLE fenced(installation_id TEXT, incarnation INTEGER, reason TEXT)');
  const fence=(tx,{installationId,incarnation,reason})=>tx.prepare('INSERT INTO fenced VALUES(?,?,?)').run(installationId,incarnation,reason);
  const tx=fn=>{ db.exec('BEGIN IMMEDIATE'); try { const out=fn(); db.exec('COMMIT'); return out; } catch(e) { db.exec('ROLLBACK'); throw e; } };
  // Key-proof login: the installation signs a fresh bridge nonce with its current key to get a 15-minute credential.
  const auth=(keys,{installationId,incarnation,kid},now,nonce=randomBytes(32).toString('base64url'))=>tx(()=>authenticateInstallation(db,
    {installationId,incarnation,kid,nonce,signature:signWith(keys,authMessage({nonce,installationId,incarnation,kid})),now}));
  const pair=(keys,now=1000)=>{
    const p=tx(()=>pairInstallation(db,{owner:'owner-1',harness:'claude',receiptPublicKeyPem:keys.publicKeyPem,
      isolation:ISOLATION.isolated,osUid:2001,now,fence}));
    return p.ok?{...p,...auth(keys,p,now)}:p;
  };
  return {db,tx,fence,pair,auth};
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

test('a credential expires at exactly its TTL; only a fresh proof by the current key mints a new one', t => {
  const {db,tx,pair,auth}=store(t);
  const keys=generateReceiptKeyPair(), p=pair(keys), id=p.installationId;
  assert.equal(tx(()=>verifyInstallation(db,{installationId:id,incarnation:1,credential:p.credential,now:p.expiresAt})).reason,'credential_expired');
  const r=auth(keys,p,p.expiresAt+60_000);
  assert.equal(r.ok,true,'a new proof after the access credential lapsed');
  assert.equal(tx(()=>verifyInstallation(db,{installationId:id,incarnation:1,credential:r.credential,now:p.expiresAt+60_001})).ok,true);
  assert.equal(auth(generateReceiptKeyPair(),p,1).reason,'receipt_signature_invalid','another key cannot log in');
  const nonce=randomBytes(32).toString('base64url');
  assert.equal(tx(()=>authenticateInstallation(db,{installationId:id,incarnation:1,kid:p.kid,nonce:randomBytes(32).toString('base64url'),
    signature:signWith(keys,authMessage({nonce,installationId:id,incarnation:1,kid:p.kid})),now:2})).reason,'receipt_signature_invalid','proof is bound to its nonce');
  assert.equal(auth(keys,p,3,'short').reason,'auth_nonce_invalid');
  const once=randomBytes(32).toString('base64url');
  assert.equal(auth(keys,p,4,once).ok,true); assert.equal(auth(keys,p,5,once).reason,'auth_nonce_reused','a proof cannot be replayed');
  const next=generateReceiptKeyPair(), second=pair(next,p.expiresAt+70_000);
  assert.equal(auth(keys,p,p.expiresAt+70_001).reason,'incarnation_superseded');
  assert.equal(auth(keys,{...p,incarnation:2},p.expiresAt+70_001).ok,false,'the old key cannot claim the new incarnation');
  assert.equal(auth(next,second,p.expiresAt+70_001).ok,true);
});

test('de-pair revokes on the next operation; pairing again makes a new installation', t => {
  const {db,tx,fence,pair,auth}=store(t);
  const keys=generateReceiptKeyPair(), p=pair(keys);
  assert.equal(tx(()=>depairInstallation(db,{installationId:p.installationId,now:1500,fence})).ok,true);
  assert.equal(tx(()=>verifyInstallation(db,{installationId:p.installationId,incarnation:1,credential:p.credential,now:1501})).reason,'installation_revoked');
  assert.equal(auth(keys,p,1501).reason,'installation_revoked');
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
  const rotNonce=randomBytes(32).toString('base64url');
  const rot=tx(()=>rotateReceiptKey(db,{installationId:first.installationId,incarnation:1,kid:first.kid,nonce:rotNonce,
    signature:signWith(oldKeys,rotateMessage({nonce:rotNonce,installationId:first.installationId,incarnation:1,kid:first.kid,
      newKid:receiptKeyId(rotated.publicKeyPem)})),receiptPublicKeyPem:rotated.publicKeyPem,now:2000}));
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
  const dump=JSON.stringify(['w2_installations','w2_installation_keys','w2_installation_credentials','w2_installation_auth_nonces','w2_installation_fences']
    .flatMap(name=>db.prepare(`SELECT * FROM ${name}`).all()));
  assert.equal(typeof p.credential,'string'); assert.equal(dump.includes(p.credential),false);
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

test('M-043: re-pair in the same isolation fences a copied runner; only the current key can rotate', t => {
  const {db,tx,fence,pair,auth}=store(t);
  const oldKeys=generateReceiptKeyPair(), first=pair(oldKeys), id=first.installationId;
  const rotated=generateReceiptKeyPair();
  const rotate=(signer,kid,now)=>{ const nonce=randomBytes(32).toString('base64url');
    return tx(()=>rotateReceiptKey(db,{installationId:id,incarnation:1,kid,nonce,
      signature:signWith(signer,rotateMessage({nonce,installationId:id,incarnation:1,kid,
        newKid:receiptKeyId(rotated.publicKeyPem)})),receiptPublicKeyPem:rotated.publicKeyPem,now})); };
  assert.equal(tx(()=>rotateReceiptKey(db,{installationId:id,incarnation:1,credential:first.credential,
    receiptPublicKeyPem:rotated.publicKeyPem,now:2000})).reason,'auth_nonce_invalid','a credential alone cannot rotate');
  assert.equal(rotate(generateReceiptKeyPair(),first.kid,2000).reason,'receipt_signature_invalid');
  const rot=rotate(oldKeys,first.kid,2000);
  assert.equal(rot.ok,true); assert.equal(rot.kid,receiptKeyId(rotated.publicKeyPem));
  assert.equal(rotate(oldKeys,first.kid,2001).reason,'receipt_key_retired','overlap key cannot rotate again');
  const restored=generateReceiptKeyPair();
  const again=tx(()=>repairInstallation(db,{owner:'owner-1',harness:'claude',receiptPublicKeyPem:restored.publicKeyPem,
    isolation:ISOLATION.isolated,osUid:2001,now:3000,fence}));
  assert.equal(again.ok,true); assert.equal(again.installationId,id); assert.equal(again.incarnation,2);
  assert.equal(again.rotated,undefined);
  assert.equal(auth(oldKeys,first,3001).reason,'incarnation_superseded','the copied runner is fenced');
  assert.equal(tx(()=>verifyInstallation(db,{installationId:id,incarnation:1,credential:first.credential,now:3001})).reason,
    'incarnation_superseded');
  assert.deepEqual(db.prepare('SELECT incarnation,reason FROM fenced').all().map(r=>({...r})),
    [{incarnation:1,reason:'incarnation_superseded'}]);
});
