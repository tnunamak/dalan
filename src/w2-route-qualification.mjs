import {routeDecision} from '../qualification/route-decision.mjs';
// W2.6 records evidence about a route, not authority to start a requester.
// The caller must still apply the release, policy and effect fences.
import {createHash,randomUUID} from 'node:crypto';
import {DALAN_VERSION} from './contract-versions.mjs';
import {W2_HOST_RECEIPT_PROTOCOL_VERSION} from './w2-host-receipt.mjs';

export const ROUTE_CERT_MAX_MS=30*24*60*60*1000;
const fields=['release','protocol','permission'];
const text=value=>typeof value==='string'&&value.length>0&&value.length<=512&&value.trim()===value;
const observed=value=>text(value)&&value!=='unknown';
const ms=value=>Number.isSafeInteger(value)&&value>=0;
const verifiedTime=now=>now?.status==='verified'&&ms(now.L)&&ms(now.U)&&now.L<=now.U;
const pairing=installation=>text(installation?.installationId)&&Number.isSafeInteger(installation.incarnation)&&installation.incarnation>0;
const refuse=detail=>({ok:false,reason:'route_unqualified',detail});
const normalize=fingerprint=>Object.fromEntries(fields.map(field=>[field,fingerprint?.[field]??'unknown']));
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
    CREATE TABLE IF NOT EXISTS w2_w24_receipts(
      part TEXT PRIMARY KEY CHECK(part IN ('host_receipt','installation','quiet_hours')),
      evidence_ref TEXT NOT NULL CHECK(length(evidence_ref) BETWEEN 1 AND 512), recorded_at_ms INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS w2_w24_binding_receipts(
      scope TEXT NOT NULL, part TEXT NOT NULL, evidence_ref TEXT NOT NULL,
      recorded_at_ms INTEGER NOT NULL, release_version TEXT NOT NULL, protocol_version TEXT NOT NULL,
      UNIQUE(part,evidence_ref));
    CREATE INDEX IF NOT EXISTS w2_w24_binding_lookup ON w2_w24_binding_receipts(scope,part);
  `);
  addPairedRoute(db);
  addW24Versions(db);
}

/** v3 Amendment 5 items 2 and 5 (v3:60, v3:63): a session binding may start a turn only once host receipt, installation and
 *  incarnation, and quiet hours have passed their W2.4 rows. The owner records one row per part when a W2.4 run passes
 *  (`dalan wake w24 record`); the bridge never writes one by itself. Until all three count no session certificate is issued or
 *  honoured. A row counts only under the release and host-receipt protocol it was recorded under (W2.4 P3: a certification is
 *  void on release or protocol drift), so an upgrade asks for a new pass. */
export const W24_PARTS=Object.freeze(['host_receipt','installation','quiet_hours']);
export const W24_RECEIPT_MISSING='w24_receipt_missing';
export const W24_RECEIPT_STALE_RELEASE='w24_receipt_stale_release';
export const W24_RECEIPT_STALE_PROTOCOL='w24_receipt_stale_protocol';
/** True for any W2.4 refusal reason (missing, or recorded under another release or protocol). */
export const isW24Refusal=reason=>typeof reason==='string'&&reason.startsWith('w24_receipt_');
/** The versions a W2.4 pass is bound to: this bridge's running release and its host-receipt protocol. */
export const W24_CURRENT=Object.freeze({release:DALAN_VERSION,protocol:`w2-host-receipt-v${W2_HOST_RECEIPT_PROTOCOL_VERSION}`});
// Rows from before the versions were recorded read '' for both, so they count as stale and never as passed.
const addW24Versions=db=>{
  for(const column of ['release_version','protocol_version'])
    if(!db.prepare("SELECT 1 FROM pragma_table_info('w2_w24_receipts') WHERE name=?").get(column))
      db.exec(`ALTER TABLE w2_w24_receipts ADD COLUMN ${column} TEXT NOT NULL DEFAULT ''`);
};
/** Each part's recorded pass and whether it counts under `current`. Never throws. */
export function w24Parts(db,current=W24_CURRENT,{readOnly=false}={}) {
  let rows=[];
  try { if(!readOnly) migrateW2RouteQualification(db); rows=db.prepare('SELECT part,evidence_ref,recorded_at_ms,release_version,protocol_version FROM w2_w24_receipts').all(); } catch { rows=[]; }
  return W24_PARTS.map(part=>{
    const row=rows.find(r=>r.part===part&&text(r.evidence_ref));
    if(!row) return {part,counts:false,reason:W24_RECEIPT_MISSING};
    const reason=row.release_version!==current.release?W24_RECEIPT_STALE_RELEASE:row.protocol_version!==current.protocol?W24_RECEIPT_STALE_PROTOCOL:null;
    return {...row,counts:reason===null,...(reason?{reason}:{})};
  });
}
/** The recorded W2.4 passes. `ok` only when every part has a row made under the current release and protocol; otherwise the
 *  first reason (missing before stale release before stale protocol) and the parts it names, in order. Never throws. */
export function w24Receipt(db,current=W24_CURRENT,options) {
  const parts=w24Parts(db,current,options);
  const reason=[W24_RECEIPT_MISSING,W24_RECEIPT_STALE_RELEASE,W24_RECEIPT_STALE_PROTOCOL].find(r=>parts.some(p=>p.reason===r));
  if(reason) return {ok:false,reason,...(reason===W24_RECEIPT_MISSING?{missing:parts.filter(p=>p.reason===reason).map(p=>p.part)}:{stale:parts.filter(p=>p.reason===reason).map(p=>p.part)})};
  return {ok:true,receipts:parts.map(({part,evidence_ref,recorded_at_ms})=>({part,evidence_ref,recorded_at_ms}))};
}
/** What `dalan wake status` shows: the versions a pass must match, and each part's record and whether it counts. */
export function describeW24Receipts(db,current=W24_CURRENT,options) {
  const passed=w24Receipt(db,current,options);
  return {ok:passed.ok,...(passed.ok?{}:{reason:passed.reason}),release_version:current.release,protocol_version:current.protocol,parts:w24Parts(db,current,options)};
}
// An old unscoped record remains readable but cannot stand in for observed
// evidence from a named installed route, edition and incarnation.
export const W24_UNSCOPED='w24_receipt_unscoped';
export const W24_EXPIRED='w24_receipt_expired';
const scopeKey=scope=>text(scope?.route)&&pairing(scope.installation)&&
  fields.every(field=>observed(scope.fingerprint?.[field]))?
  JSON.stringify([scope.route,scope.installation.installationId,scope.installation.incarnation,normalize(scope.fingerprint)]):null;
const evidenceExpiry=receipts=>Math.min(...receipts.map(r=>r.recorded_at_ms+ROUTE_CERT_MAX_MS));
const w24Digest=receipts=>createHash('sha256').update(JSON.stringify(receipts.map(r=>[r.part,r.evidence_ref,r.recorded_at_ms]))).digest('hex');
export function scopedW24Receipt(db,scope,now,current=W24_CURRENT,{readOnly=false}={}) {
  if(!verifiedTime(now)) return {ok:false,reason:'time_unknown'};
  const key=scopeKey(scope);
  if(!key)return {ok:false,reason:'supervisor_edition_unqualified'};
  if(!readOnly) migrateW2RouteQualification(db);
  const parts=W24_PARTS.map(part=>{
    const row=db.prepare(`SELECT part,evidence_ref,recorded_at_ms,release_version,protocol_version FROM w2_w24_binding_receipts
      WHERE scope=? AND part=? ORDER BY rowid DESC LIMIT 1`).get(key,part);
    if(!row)return {part,counts:false,reason:W24_RECEIPT_MISSING};
    const reason=row.release_version!==current.release?W24_RECEIPT_STALE_RELEASE:
      row.protocol_version!==current.protocol?W24_RECEIPT_STALE_PROTOCOL:
      now.L<row.recorded_at_ms?'time_unknown':now.U>=row.recorded_at_ms+ROUTE_CERT_MAX_MS?W24_EXPIRED:null;
    return {...row,counts:reason===null,...(reason?{reason}:{})};
  });
  const problem=parts.find(part=>!part.counts);
  if(problem) {
    const unscoped=parts.every(part=>part.reason===W24_RECEIPT_MISSING)&&w24Parts(db,current).some(part=>part.evidence_ref);
    return {ok:false,reason:unscoped?W24_UNSCOPED:problem.reason,parts};
  }
  return {ok:true,parts,receipts:parts,expires_at_ms:evidenceExpiry(parts)};
}
/** Record the admitted evidence without ever renewing a reused reference. */
export function recordW24Receipt(db,{part,evidenceRef,now,scope,release=W24_CURRENT.release,protocol=W24_CURRENT.protocol}={}) {
  if(!W24_PARTS.includes(part)) throw new Error(`part must be one of ${W24_PARTS.join(', ')}`);
  if(!text(evidenceRef)) throw new Error('evidenceRef must name the passing W2.4 run');
  if(!ms(now)) throw new Error('now must be a time in milliseconds');
  if(!observed(release)||!observed(protocol)) throw new Error('release and protocol must name the versions the pass ran under');
  migrateW2RouteQualification(db);
  if(scope!==undefined){
    const key=scopeKey(scope);
    if(!key)throw Object.assign(new Error('a passing W2.4 run needs an exact installed route and edition'),{code:'supervisor_edition_unqualified'});
    return write(db,()=>{
      if(db.prepare('SELECT 1 FROM w2_w24_receipts WHERE part=? AND evidence_ref=?').get(part,evidenceRef))
        throw Object.assign(new Error('unscoped evidence cannot be reused as a scoped pass'),{code:W24_UNSCOPED});
      const held=db.prepare('SELECT scope,release_version,protocol_version FROM w2_w24_binding_receipts WHERE part=? AND evidence_ref=?').get(part,evidenceRef);
      if(held&&(held.scope!==key||held.release_version!==release||held.protocol_version!==protocol))
        throw Object.assign(new Error('this W2.4 evidence belongs to a different binding or version'),{code:'w24_receipt_other_binding'});
      if(!held)db.prepare('INSERT INTO w2_w24_binding_receipts VALUES(?,?,?,?,?,?)').run(key,part,evidenceRef,now,release,protocol);
      return scopedW24Receipt(db,scope,{status:'verified',L:now,U:now},{release,protocol});
    });
  }
  db.prepare(`INSERT INTO w2_w24_receipts(part,evidence_ref,recorded_at_ms,release_version,protocol_version) VALUES (?,?,?,?,?)
    ON CONFLICT(part) DO UPDATE SET evidence_ref=excluded.evidence_ref,recorded_at_ms=excluded.recorded_at_ms,
      release_version=excluded.release_version,protocol_version=excluded.protocol_version`).run(part,evidenceRef,now,release,protocol);
  return describeW24Receipts(db,{release,protocol});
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

/** What a certificate says, and no more (v3 "Route records and live proof"): the T3 child route is proven for this worker on this
 *  release by passing live receipts. It does not say a wake was observed. */
export const ROUTE_CERT_MEANING='this T3 child route is proven for this worker on this release by its route record; no wake was observed';

/** What a session certificate says: the host receipt of this paired installation, at the host values recorded when it was issued. */
export const SESSION_CERT_MEANING='this session binding is certified by its paired installation\'s host receipt at the recorded host version; no route record is involved';
export const SESSION_PAIRED_ROUTE='host-receipt';

// The route-record decision belongs to the route records owner (qualification/route-decision.mjs). It never throws; with no
// receipts for the exact route and release it answers unqualified, so a route can only become qualified by its records.
const loadedDecision=routeDecision;
export const DECISION_UNAVAILABLE=Object.freeze({qualified:false,reasons:['route_decision_unavailable'],receipt_refs:[]});
/** The decision for one route and pairing on one serving release. Never throws. */
export function decideRoute(input,decide=loadedDecision) {
  if(typeof decide!=='function') return DECISION_UNAVAILABLE;
  try { const result=decide(input); return result&&typeof result==='object'?result:DECISION_UNAVAILABLE; } catch { return DECISION_UNAVAILABLE; }
}
const refsDigest=refs=>createHash('sha256').update(JSON.stringify(refs.map(r=>[r.receipt_id,r.scenario,r.work_id,r.attempt_id,r.evidence_ref]).sort())).digest('hex');
const validRefs=refs=>Array.isArray(refs)&&refs.length>0&&refs.every(r=>r&&typeof r==='object'&&text(r.receipt_id)&&text(r.scenario)&&text(r.work_id)&&(text(r.attempt_id)||(r.scenario==='submit'&&r.attempt_id===null))&&text(r.evidence_ref));
const releasePart=release=>typeof release==='string'?release.split('/')[0]:'';

const addPairedRoute=db=>{
  if(!db.prepare("SELECT 1 FROM pragma_table_info('w2_route_certificates') WHERE name='paired_route'").get())
    db.exec("ALTER TABLE w2_route_certificates ADD COLUMN paired_route TEXT NOT NULL DEFAULT ''");
};

/** A certificate is issued only from a passing route-record decision for this exact route, pairing and serving release. */
export function certifyRoute(db,{route,installation,paired_route,serving_release_id,fingerprint,decision,now,timeSource,expiresAtMs}={}) {
  if(!verifiedTime(now)||timeSource!=='settlement.clock') return refuse('time_unknown');
  if(!pairing(installation)) return refuse('other_pairing');
  if(!text(route)||!text(paired_route)) return refuse('no_certificate');
  if(decision?.qualified!==true||!validRefs(decision.receipt_refs)) return refuse('no_certificate');
  const missing=fields.find(field=>!observed(fingerprint?.[field]));
  if(missing) return refuse(missing+'_drift');
  if(!observed(serving_release_id)||serving_release_id!==releasePart(fingerprint.release)) return refuse('release_drift');
  if(expiresAtMs!==undefined&&!ms(expiresAtMs)) return refuse('time_unknown');
  migrateW2RouteQualification(db);
  return write(db,()=>{
    const expiry=Math.min(expiresAtMs??Number.MAX_SAFE_INTEGER,now.L+ROUTE_CERT_MAX_MS);
    if(!ms(expiry)||now.U>=expiry) return refuse('expired');
    const evidence='decision:'+refsDigest(decision.receipt_refs);
    const prior=current(db,route,installation);
    const used=db.prepare('SELECT * FROM w2_route_certificates WHERE evidence_receipt_id=? ORDER BY rowid LIMIT 1').get(evidence);
    if(used&&(used.route!==route||used.paired_route!==paired_route||used.installation_id!==installation.installationId||
      used.incarnation!==installation.incarnation))return refuse('other_pairing');
    if(used&&!prior)return refuse('no_certificate');
    if(prior&&prior.evidence_receipt_id===evidence)
      return routeQualification(db,{route,installation,paired_route,fingerprint,now});
    if(used){
      const drift=firstDrift(readJson(used.fingerprint_json),normalize(fingerprint));
      return refuse(drift?drift+'_drift':'evidence_already_used');
    }
    if(prior&&prior.certified_at_ms>now.L) return refuse('time_unknown');
    const id=randomUUID();
    if(prior) db.prepare('UPDATE w2_route_certificates SET superseded_by=? WHERE certificate_id=?').run(id,prior.certificate_id);
    db.prepare('INSERT INTO w2_route_certificates(certificate_id,route,installation_id,incarnation,fingerprint_json,evidence_receipt_id,certified_at_ms,expires_at_ms,time_source,superseded_by,paired_route) VALUES (?,?,?,?,?,?,?,?,?,NULL,?)')
      .run(id,route,installation.installationId,installation.incarnation,JSON.stringify(normalize(fingerprint)),evidence,now.L,expiry,timeSource,paired_route);
    return {ok:true,certificate:view(current(db,route,installation))};
  });
}

/** A valid unexpired matching certificate answers at once. Otherwise one decision is read and a certificate is issued only if it passes. */
export function qualifyRoute(db,{route,decisionRouteId=route,record_route_id=decisionRouteId,installation,paired_route,serving_release_id,fingerprint,now,timeSource='settlement.clock',decide}={}) {
  const first=routeQualification(db,{route,installation,paired_route,fingerprint,now});
  if(first.ok||!text(paired_route)||!pairing(installation)||!verifiedTime(now)) return first;
  const decision=decideRoute({route_id:record_route_id,paired_route,serving_release_id},decide);
  if(decision.qualified!==true) return {...refuse(first.detail==='no_certificate'?'no_certificate':first.detail),decision:{qualified:false,reasons:decision.reasons??[]}};
  // A decision cannot see the harness permission, the protocol or the clock: it only passes again on the same receipts. Those receipts
  // were seen under the fingerprint and time the certificate holds, so they cannot re-issue it after a drift or after 30 days. A
  // new certificate needs new evidence (a different receipt set), such as the receipts of the next release.
  const prior=current(db,route,installation);
  if(prior&&prior.evidence_receipt_id==='decision:'+refsDigest(decision.receipt_refs||[])) return first;
  const certified=certifyRoute(db,{route,installation,paired_route,serving_release_id,fingerprint,decision,now,timeSource});
  return certified.ok?routeQualification(db,{route,installation,paired_route,fingerprint,now}):certified;
}

/** A requester's own session wake (ruling 12-15): no route record, no routeDecision. The certificate comes from the binding's host
 *  receipt: the paired installation (id, incarnation) and the host values observed now (`fingerprint`, from the host-receipt protocol
 *  and the installation). Changed edition or permissions require a successor,
 *  not a replacement of the original. A still-matching binding may renew only
 *  against newly recorded, unexpired scoped passes. */
export function qualifySessionRoute(db,{route,installation,fingerprint,w24Fingerprint=fingerprint,now,qualificationRoute=route,timeSource='settlement.clock'}={}) {
  const input={route,installation,paired_route:SESSION_PAIRED_ROUTE,fingerprint,w24Fingerprint,now,qualificationRoute};
  const first=routeQualification(db,input);
  if(first.ok||first.detail?.endsWith('_drift')||!text(route)||!pairing(installation)||!verifiedTime(now)||timeSource!=='settlement.clock') return first;
  return write(db,()=>{
    const passed=scopedW24Receipt(db,{route:qualificationRoute,installation,fingerprint:w24Fingerprint},now);
    if(!passed.ok) return first.detail==='other_pairing'?first:refuse(passed.reason);
    const prior=current(db,route,installation);
    const evidence=`host-receipt:${installation.installationId}:${installation.incarnation};w24:${w24Digest(passed.receipts)}`;
    if(prior) {
      if(prior.paired_route!==SESSION_PAIRED_ROUTE||prior.evidence_receipt_id===evidence) return first;
      const drift=firstDrift(normalize(fingerprint),readJson(prior.fingerprint_json));
      if(drift) return refuse(drift+'_drift');
      if(prior.certified_at_ms>now.L) return refuse('time_unknown');
    }
    const id=randomUUID(), expiry=passed.expires_at_ms;
    if(prior) db.prepare('UPDATE w2_route_certificates SET superseded_by=? WHERE certificate_id=?').run(id,prior.certificate_id);
    db.prepare('INSERT INTO w2_route_certificates(certificate_id,route,installation_id,incarnation,fingerprint_json,evidence_receipt_id,certified_at_ms,expires_at_ms,time_source,superseded_by,paired_route) VALUES (?,?,?,?,?,?,?,?,?,NULL,?)')
      .run(id,route,installation.installationId,installation.incarnation,JSON.stringify(normalize(fingerprint)),
        evidence,now.L,expiry,timeSource,SESSION_PAIRED_ROUTE);
    return routeQualification(db,input);
  });
}

export function routeQualification(db,{route,installation,paired_route,fingerprint,w24Fingerprint=fingerprint,now,qualificationRoute=route}={},{readOnly=false}={}) {
  if(!verifiedTime(now)) return refuse('time_unknown');
  if(!pairing(installation)) return refuse('other_pairing');
  if(!text(route)) return refuse('no_certificate');
  if(!readOnly) migrateW2RouteQualification(db);
  // A session certificate counts only while the W2.4 passes are recorded, so one issued before that rule is not honoured (v3:63).
  const row=current(db,route,installation);
  if(row&&row.paired_route!==paired_route)return refuse('other_pairing');
  const drift=row?firstDrift(normalize(fingerprint),readJson(row.fingerprint_json)):null;
  if(drift)return refuse(drift+'_drift');
  const passed=paired_route===SESSION_PAIRED_ROUTE?scopedW24Receipt(db,{route:qualificationRoute,installation,fingerprint:w24Fingerprint},now,W24_CURRENT,{readOnly}):null;
  if(passed&&!passed.ok){
    if(!row&&db.prepare('SELECT 1 FROM w2_route_certificates WHERE route=? LIMIT 1').get(route))return refuse('other_pairing');
    return refuse(passed.reason);
  }
  if(!row) {
    const other=db.prepare('SELECT 1 FROM w2_route_certificates WHERE route=? LIMIT 1').get(route);
    return refuse(other?'other_pairing':'no_certificate');
  }
  if(row.paired_route!==paired_route) return refuse('other_pairing');
  if(now.L<row.certified_at_ms) return refuse('time_unknown');
  if(now.U>=row.expires_at_ms||row.expires_at_ms-row.certified_at_ms>ROUTE_CERT_MAX_MS) return refuse('expired');
  if(passed&&(row.evidence_receipt_id!==`host-receipt:${installation.installationId}:${installation.incarnation};w24:${w24Digest(passed.receipts)}`||
    row.expires_at_ms>passed.expires_at_ms))return refuse('w24_receipt_changed');
  return {ok:true,certificate:view(row)};
}

export function describeRouteQualification(db,input={},options={}) {
  const status=routeQualification(db,input,options);
  if(!text(input.route)||!pairing(input.installation)) return status;
  if(!options.readOnly) migrateW2RouteQualification(db);
  const row=current(db,input.route,input.installation);
  const candidate=normalize(input.fingerprint);
  if(!row) return status.detail==='other_pairing'?{...status,successor:{label:'successor, uncertified',fingerprint:candidate}}:status;
  const prior=readJson(row.fingerprint_json);
  const changed=fields.some(field=>candidate[field]!==prior?.[field]);
  return {...status,time_source:row.time_source,meaning:ROUTE_CERT_MEANING,
    ...(changed?{successor:{label:'successor, uncertified',fingerprint:candidate}}:{})};
}
