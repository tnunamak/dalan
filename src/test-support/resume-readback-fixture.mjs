// Inert Store rows for route readback tests. No runner or external session is launched.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {MASTER_ROUTE,sessionFingerprint,WAKE_HARNESS} from '../w2-wake-service.mjs';
import {qualifySessionRoute,recordW24Receipt,W24_PARTS} from '../w2-route-qualification.mjs';

export const resumeReadbackSession='595cb45e-a67f-4ec0-8c62-727ae9870028';
export const resumeReadbackRoute="resume:claude:"+resumeReadbackSession;
export const resumeReadbackInstallation={installationId:'fixture-readback-installation',incarnation:1,isolation:'same-uid'};
// The wire fixture's bridge observes this edition through fixture-consumer-preload.
export const resumeReadbackFingerprint=installation=>sessionFingerprint(installation,'fixture-supervisor-edition');

export function recordedResumeFixture(db,{now,qualified=true}={}) {
  const inst=resumeReadbackInstallation,id=inst.installationId;
  db.prepare("INSERT INTO w2_installations(installation_id,owner_ref,harness,incarnation,state,isolation,paired_at_ms) VALUES(?,'owner',?,1,'active','same-uid',?)")
    .run(id,WAKE_HARNESS,now);
  db.prepare("INSERT INTO w2_installation_keys(installation_id,incarnation,kid,public_key_pem,valid_from_ms) VALUES(?,1,'fixture-kid','fixture only',?)").run(id,now);
  db.prepare("INSERT INTO w2_bindings(binding_id,owner_ref,kind,route,generation,enabled,max_unit_cost,created_ms,updated_ms) VALUES('fixture-readback-binding','owner','continue',?,1,1,1,?,?)")
    .run(resumeReadbackRoute,now,now);
  db.prepare("INSERT INTO w2_effects(effect_key,owner_ref,request_id,revision,event_id,action_kind,binding_id,generation,body_digest,root_ref,caller,installation_id,incarnation,session_id,cost,state,ready_ms,expires_ms,reserved_ms,updated_ms) VALUES('fixture-readback-effect','owner','fixture-request',0,'fixture-event','continue','fixture-readback-binding',1,'fixture-body','fixture-root','receiver',?,1,?,1,'turn_started',?,?,?,?)")
    .run(id,resumeReadbackSession,now,now+60_000,now,now);
  db.prepare("INSERT INTO w2_host_receipts(receipt_id,effect_key,installation_id,incarnation,kid,stage,source,payload_b64,signature,verified_ms) VALUES('fixture-readback-receipt','fixture-readback-effect',?,1,'fixture-kid','turn_started','receipt','','',?)")
    .run(id,now);
  for(const part of W24_PARTS) recordW24Receipt(db,{part,evidenceRef:"fixture-w24-"+part,now});
  if(qualified) qualifyResumeReadbackFixture(db,now);
  return inst;
}

export function qualifyResumeReadbackFixture(db,now,{servingReleaseId=null}={}) {
  const installation=resumeReadbackInstallation;
  const w24Fingerprint=resumeReadbackFingerprint(installation);
  const scope={route:MASTER_ROUTE,installation,fingerprint:w24Fingerprint};
  for(const part of W24_PARTS) recordW24Receipt(db,{part,evidenceRef:'fixture-scoped-w24-'+part,now,scope});
  const fingerprint=servingReleaseId===null?w24Fingerprint:{...w24Fingerprint,
    release:'catalog-bound:'+createHash('sha256').update(JSON.stringify([w24Fingerprint.release,servingReleaseId])).digest('hex')};
  for(const route of [MASTER_ROUTE,resumeReadbackRoute]) {
    const got=qualifySessionRoute(db,{route,installation,fingerprint,w24Fingerprint,qualificationRoute:MASTER_ROUTE,
      now:{status:'verified',L:now,U:now}});
    assert.equal(got.ok,true,JSON.stringify(got));
  }
}
