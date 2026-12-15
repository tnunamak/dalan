// W2.6 records evidence about a route, not authority to start a requester.
// The caller must still apply the release, policy and effect fences.
import {randomUUID} from 'node:crypto';

export const ROUTE_CERT_MAX_MS=30*24*60*60*1000;
const fields=['release','protocol','permission'];
const text=value=>typeof value==='string'&&value.length>0&&value.length<=512&&value.trim()===value;
const observed=value=>text(value)&&value!=='unknown';
const ms=value=>Number.isSafeInteger(value)&&value>=0;
const verifiedTime=now=>now?.status==='verified'&&ms(now.L)&&ms(now.U)&&now.L<=now.U;
const pairing=installation=>text(installation?.installationId)&&Number.isSafeInteger(installation.incarnation)&&installation.incarnation>0;
const refuse=detail=>({ok:false,reason:'route_unqualified',detail});
const normalize=fingerprint=>Object.fromEntries(fields.map(field=>[field,fingerprint?.[field]??'unknown']));
const hasFields=fingerprint=>fields.every(field=>observed(fingerprint?.[field]));
const readJson=(value,encoding='utf8')=>{
  try { return JSON.parse(Buffer.from(value,encoding).toString('utf8')); } catch { return null; }
};
const firstDrift=(expected,actual)=>fields.find(field=>
  !observed(expected?.[field])||!observed(actual?.[field])||expected[field]!==actual[field]);

export function migrateW2RouteQualification(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS w2_route_certificates(
      certificate_id TEXT PRIMARY KEY, route TEXT NOT NULL, installation_id TEXT NOT NULL,
      incarnation INTEGER NOT NULL, fingerprint_json TEXT NOT NULL, evidence_receipt_id TEXT NOT NULL,
      certified_at_ms INTEGER NOT NULL, expires_at_ms INTEGER NOT NULL, time_source TEXT NOT NULL,
      superseded_by TEXT, CHECK(expires_at_ms>certified_at_ms));
    CREATE UNIQUE INDEX IF NOT EXISTS w2_route_certificate_current
      ON w2_route_certificates(route,installation_id,incarnation) WHERE superseded_by IS NULL;
  `);
}

const current=(db,route,installation)=>db.prepare(`
  SELECT * FROM w2_route_certificates
  WHERE route=? AND installation_id=? AND incarnation=? AND superseded_by IS NULL
`).get(route,installation.installationId,installation.incarnation);
const view=row=>{
  const {fingerprint_json,...metadata}=row;
  return {...metadata,fingerprint:readJson(fingerprint_json)};
};

function write(db,work) {
  if(db.isTransaction) return work();
  db.exec('BEGIN IMMEDIATE');
  try {
    const value=work();
    db.exec('COMMIT');
    return value;
  } catch(error) {
    if(db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

export function certifyRoute(db,{route,installation,fingerprint,evidenceReceiptId,now,timeSource,expiresAtMs}={}) {
  if(!verifiedTime(now)||timeSource!=='settlement.clock') return refuse('time_unknown');
  if(!pairing(installation)) return refuse('other_pairing');
  if(!text(route)||!text(evidenceReceiptId)) return refuse('no_certificate');
  const missing=fields.find(field=>!observed(fingerprint?.[field]));
  if(missing) return refuse(missing+'_drift');
  migrateW2RouteQualification(db);
  return write(db,()=>{
    const receiptTables=db.prepare("SELECT count(*) n FROM sqlite_schema WHERE type='table' AND name IN ('w2_host_receipts','w2_effects','w2_bindings')").get().n;
    if(receiptTables!==3) return refuse('no_certificate');

    // A caller-supplied fingerprint cannot upgrade a versionless turn receipt.
    // The only accepted binding is the one on its already-verified effect.
    const evidence=db.prepare(`
      SELECT r.verified_ms,r.payload_b64 FROM w2_host_receipts r
      JOIN w2_effects e ON e.effect_key=r.effect_key
      JOIN w2_bindings b ON b.binding_id=e.binding_id
      WHERE r.receipt_id=? AND r.installation_id=? AND r.incarnation=?
        AND e.installation_id=r.installation_id AND e.incarnation=r.incarnation
        AND b.route=? AND b.kind='continue' AND e.action_kind='continue'
        AND r.stage='turn_started' AND r.source='receipt'
    `).get(evidenceReceiptId,installation.installationId,installation.incarnation,route);
    if(!evidence||!ms(evidence.verified_ms)||evidence.verified_ms>now.U) return refuse('no_certificate');
    const actual=readJson(evidence.payload_b64,'base64url')?.route_fingerprint;
    if(!hasFields(actual)) return refuse('no_certificate');
    const drift=firstDrift(normalize(fingerprint),actual);
    if(drift) return refuse(drift+'_drift');
    if(expiresAtMs!==undefined&&!ms(expiresAtMs)) return refuse('time_unknown');
    const expiry=Math.min(expiresAtMs??Number.MAX_SAFE_INTEGER,
      now.L+ROUTE_CERT_MAX_MS,evidence.verified_ms+ROUTE_CERT_MAX_MS);
    if(!ms(expiry)||now.U>=expiry) return refuse('expired');
    const prior=current(db,route,installation);
    if(prior?.evidence_receipt_id===evidenceReceiptId)
      return routeQualification(db,{route,installation,fingerprint,now});
    if(prior&&prior.certified_at_ms>now.L) return refuse('time_unknown');
    if(prior) {
      const earlier=db.prepare('SELECT verified_ms FROM w2_host_receipts WHERE receipt_id=?')
        .get(prior.evidence_receipt_id)?.verified_ms??prior.certified_at_ms;
      if(evidence.verified_ms<=earlier) return refuse('no_certificate');
    }
    const id=randomUUID();
    if(prior) db.prepare('UPDATE w2_route_certificates SET superseded_by=? WHERE certificate_id=?')
      .run(id,prior.certificate_id);
    db.prepare('INSERT INTO w2_route_certificates VALUES (?,?,?,?,?,?,?,?,?,NULL)')
      .run(id,route,installation.installationId,installation.incarnation,JSON.stringify(normalize(fingerprint)),
        evidenceReceiptId,now.L,expiry,timeSource);
    return {ok:true,certificate:view(current(db,route,installation))};
  });
}

export function routeQualification(db,{route,installation,fingerprint,now}={}) {
  if(!verifiedTime(now)) return refuse('time_unknown');
  if(!pairing(installation)) return refuse('other_pairing');
  if(!text(route)) return refuse('no_certificate');
  migrateW2RouteQualification(db);
  const row=current(db,route,installation);
  if(!row) {
    const other=db.prepare('SELECT 1 FROM w2_route_certificates WHERE route=? LIMIT 1').get(route);
    return refuse(other?'other_pairing':'no_certificate');
  }
  if(now.L<row.certified_at_ms) return refuse('time_unknown');
  if(now.U>=row.expires_at_ms) return refuse('expired');
  const drift=firstDrift(normalize(fingerprint),readJson(row.fingerprint_json));
  if(drift) return refuse(drift+'_drift');
  return {ok:true,certificate:view(row)};
}

export function describeRouteQualification(db,input={}) {
  const status=routeQualification(db,input);
  if(!text(input.route)||!pairing(input.installation)) return status;
  migrateW2RouteQualification(db);
  const row=current(db,input.route,input.installation);
  if(!row) return status;
  const candidate=normalize(input.fingerprint), prior=readJson(row.fingerprint_json);
  const changed=fields.some(field=>candidate[field]!==prior?.[field]);
  return {...status,time_source:row.time_source,
    ...(changed?{successor:{label:'successor, uncertified',fingerprint:candidate}}:{})};
}
